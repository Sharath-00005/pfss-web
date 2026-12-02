// Public Force: fills the Inbox of the tool from your Titan mailbox(es) WITHOUT forwarding (no paid Titan plan needed).
// It runs on GitHub's free scheduler (.github/workflows/titan-sync.yml): it signs in to the mailbox over IMAP, READ-ONLY (it cannot
// change, mark, move or delete anything in Titan), copies the emails that are new since the last run into the tool's database
// ("receivedEmails"), keeps their attachments in the private storage "received-mail", and remembers how far it has read.
//
// Secrets (GitHub > Settings > Secrets and variables > Actions):
//   IMAP_USER, IMAP_PASS                   the mailbox address and its password (for a second mailbox: IMAP_USER_2, IMAP_PASS_2 ... up to _5)
//   SUPABASE_URL, SUPABASE_SERVICE_KEY     the same two the monthly backup uses
//   optional: IMAP_HOST (if you set it, only that server is used; if you leave it out the script tries imap.secureserver.net, which GoDaddy gives for
//             Professional Email powered by Titan, and then imap.titan.email), IMAP_PORT (default 993),
//             BACKFILL_DAYS (how many days of old mail to copy the first time, default 7), MAX_PER_RUN (default 40),
//             RESET_DAYS (a ONE-TIME look further back: how many days of older mail to copy, ignoring where the last run stopped; set by the
//             "Run workflow" button of GitHub, see the README), INCLUDE_OWN_MAIL (set to 1 to ALSO copy emails sent from your own mailbox address: by default they are skipped, because the tool's
//             "send me a copy" puts a copy of every invoice, rate card and reminder you send in your own mailbox, and those are not mail received from clients)
// Only COUNTS are written to the log of the run: never a sender, a subject or any text of an email (the repository is public).
import { createHash, randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const MAX_TEXT = 100000, MAX_HTML = 200000, MAX_FILES = 10, MAX_FILE_BYTES = 10 * 1024 * 1024, MAX_MSG_BYTES = 25 * 1024 * 1024, BUCKET = 'received-mail';
const safeName = (n) => String(n || 'attachment').replace(/[^A-Za-z0-9._ -]+/g, '_').replace(/\.{2,}/g, '.').replace(/^[. ]+/, '').slice(-90) || 'attachment';
const sha = (s) => createHash('sha1').update(String(s)).digest('hex');
// Supabase's older keys (service_role, starting eyJ) go in both headers; the newer secret keys (sb_secret_...) are not tokens and go in the apikey header only
const keyHeaders = (k) => (String(k).startsWith('eyJ') ? { apikey: k, Authorization: 'Bearer ' + k } : { apikey: k });

export function readConfig(env) {
  const accounts = [];
  for (let i = 1; i <= 5; i++) { const u = String(env[i === 1 ? 'IMAP_USER' : 'IMAP_USER_' + i] || '').trim(), p = env[i === 1 ? 'IMAP_PASS' : 'IMAP_PASS_' + i]; if (u && p) accounts.push({ user: u, pass: String(p) }); else if (u || p) throw new Error((i === 1 ? 'IMAP_USER and IMAP_PASS' : 'IMAP_USER_' + i + ' and IMAP_PASS_' + i) + ' must both be set.'); }
  const missing = ['SUPABASE_URL', 'SUPABASE_SERVICE_KEY'].filter((k) => !String(env[k] || '').trim());
  if (!accounts.length) missing.unshift('IMAP_USER', 'IMAP_PASS');
  if (missing.length) throw new Error('Missing settings: ' + missing.join(', ') + '. Add them under Settings > Secrets and variables > Actions.');
  return { accounts, hosts: String(env.IMAP_HOST || '').trim() ? [String(env.IMAP_HOST).trim()] : ['imap.secureserver.net', 'imap.titan.email'], port: Number(env.IMAP_PORT) || 993, backfillDays: Math.max(1, Number(env.BACKFILL_DAYS) || 7), maxPerRun: Math.min(300, Math.max(1, Number(env.MAX_PER_RUN) || 40)), resetDays: Math.max(0, Math.min(3650, Number(env.RESET_DAYS) || 0)), includeOwn: /^(1|true|yes)$/i.test(String(env.INCLUDE_OWN_MAIL || '')),
    base: String(env.SUPABASE_URL).replace(/\/+$/, ''), key: String(env.SUPABASE_SERVICE_KEY) };
}

export async function syncAll({ env, ImapFlow, simpleParser, fetchFn = fetch, now = () => Date.now(), log = () => {} }) {
  const cfg = readConfig(env);
  const supa = async (path, opt) => { const r = await fetchFn(cfg.base + path, Object.assign({}, opt, { headers: Object.assign(keyHeaders(cfg.key), (opt && opt.headers) || {}) })); if (!r.ok) throw new Error('The database said ' + r.status + ' for ' + path.split('?')[0]); return r; };
  const stateId = (user) => 'imap-' + sha(user.toLowerCase()).slice(0, 16);
  const getState = async (user) => { const rows = await (await supa('/rest/v1/documents?collection=eq.mailSync&id=eq.' + stateId(user) + '&select=data')).json(); return rows[0] ? rows[0].data : null; };
  const putState = (user, st) => supa('/rest/v1/documents?on_conflict=collection,id', { method: 'POST', headers: { 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify([{ collection: 'mailSync', id: stateId(user), data: Object.assign({}, st, { at: now() }) }]) });
  const hasEmail = async (id) => { const rows = await (await supa('/rest/v1/documents?collection=eq.receivedEmails&id=eq.' + encodeURIComponent(id) + '&select=id')).json(); return Array.isArray(rows) && rows.length > 0; };
  const putEmail = (id, data) => supa('/rest/v1/documents?on_conflict=collection,id', { method: 'POST', headers: { 'Content-Type': 'application/json', Prefer: 'resolution=ignore-duplicates,return=minimal' }, body: JSON.stringify([{ collection: 'receivedEmails', id, data }]) });
  async function keepFile(docId, a) {
    const entry = { name: String(a.filename || 'attachment'), size: Number(a.size) || (a.content ? a.content.length : 0), type: a.contentType || '' };
    try {
      if (!a.content) { entry.error = 'no content'; return entry; }
      if (a.content.length > MAX_FILE_BYTES) { entry.error = 'too large to keep (over 10 MB)'; return entry; }
      const path = docId + '/' + randomBytes(3).toString('hex') + '-' + safeName(entry.name);
      await supa('/storage/v1/object/' + BUCKET + '/' + path.split('/').map(encodeURIComponent).join('/'), { method: 'POST', headers: { 'Content-Type': entry.type || 'application/octet-stream', 'x-upsert': 'true' }, body: a.content });
      entry.path = path;
    } catch (e) { entry.error = 'could not be saved'; delete entry.path; }
    return entry;
  }
  const addr = (v) => (v && v.value ? v.value : []);
  async function fileMessage(user, uv, uid, mail, internalDate) {
    const mid = mail.messageId ? String(mail.messageId) : '';
    const id = 'm-' + sha(mid ? user.toLowerCase() + '|' + mid : user.toLowerCase() + '|' + uv + '|' + uid).slice(0, 28);
    if (await hasEmail(id)) return 'dup';   // already in the Inbox: nothing is saved again
    const from = addr(mail.from)[0] || {}, text = String(mail.text || '');
    if (!cfg.includeOwn && cfg.accounts.some((a) => a.user.toLowerCase() === String(from.address || '').toLowerCase())) return 'own';   // a copy of something sent from this mailbox, not mail received
    const files = (mail.attachments || []).filter((a) => a && a.filename && !a.related).slice(0, MAX_FILES);
    const kept = []; for (const a of files) kept.push(await keepFile(id, a));
    const data = { fromName: from.name || '', fromEmail: from.address || '', to: addr(mail.to).map((x) => x.address).filter(Boolean).join(', '), cc: addr(mail.cc).map((x) => x.address).filter(Boolean).join(', '),
      subject: String(mail.subject || '').slice(0, 500), text: text.slice(0, MAX_TEXT), receivedAt: (mail.date && mail.date.getTime && mail.date.getTime()) || (internalDate && internalDate.getTime && internalDate.getTime()) || now(),
      read: false, attachments: kept, messageId: mid, via: 'imap', mailbox: user };
    if (!data.text.trim() && mail.html) data.html = String(mail.html).slice(0, MAX_HTML);
    const rt = addr(mail.replyTo)[0]; if (rt && rt.address) data.replyTo = rt.address;
    await putEmail(id, data);
    return 'filed';
  }
  async function fileTooBig(user, uv, uid, env0, internalDate, size) {
    const from = (env0 && env0.from && env0.from[0]) || {}, mid = (env0 && env0.messageId) ? String(env0.messageId) : '';
    const id = 'm-' + sha(mid ? user.toLowerCase() + '|' + mid : user.toLowerCase() + '|' + uv + '|' + uid).slice(0, 28);   // the same id as the email itself would get: it is not filed twice if Titan renumbers the mailbox
    await putEmail(id, { fromName: from.name || '', fromEmail: from.address || '', to: user, cc: '', subject: String((env0 && env0.subject) || '').slice(0, 500), text: 'This email is larger than 25 MB (' + Math.round(size / 1048576) + ' MB), so it was not copied here. Open it in Titan Webmail.', receivedAt: (internalDate && internalDate.getTime && internalDate.getTime()) || now(), read: false, attachments: [], messageId: mid, via: 'imap', mailbox: user });
  }

  const result = { mailboxes: [], failed: 0, total: 0 };
  for (const acct of cfg.accounts) {
    const out = { mailbox: acct.user, filed: 0, skippedBig: 0, skippedOwn: 0, already: 0, error: '' }; result.mailboxes.push(out);
    let client;
    try {
      let lastErr = null, authRefused = false;
      for (const h of cfg.hosts) {   // the first server that lets the mailbox in is used
        const c = new ImapFlow({ host: h, port: cfg.port, secure: true, auth: { user: acct.user, pass: acct.pass }, logger: false });
        try { await c.connect(); client = c; out.host = h; break; }
        catch (e) { lastErr = e; if (e && (e.authenticationFailed || /auth|login|credential|password/i.test(String(e.message)))) authRefused = true; try { await c.logout(); } catch (e3) { /* never connected */ } }
      }
      if (!client) { const e = lastErr || new Error('could not connect'); e.authRefused = authRefused; throw e; }
      const lock = await client.getMailboxLock('INBOX', { readOnly: true });   // EXAMINE: nothing can be changed
      try {
        const uv = String(client.mailbox.uidValidity), uidNext = Number(client.mailbox.uidNext) || 1;
        let st = await getState(acct.user), uids;
        if (cfg.resetDays || !st || String(st.uidValidity) !== uv) { st = { uidValidity: uv, lastUid: 0, fresh: true }; uids = await client.search({ since: new Date(now() - (cfg.resetDays || cfg.backfillDays) * 86400000) }, { uid: true }); }   // a first run, a renumbered mailbox, or a one-time reset
        else uids = await client.search({ uid: (Number(st.lastUid) + 1) + ':*' }, { uid: true });
        uids = (Array.isArray(uids) ? uids : []).map(Number).filter((u) => u > Number(st.lastUid || 0)).sort((a, b) => a - b);
        if (!uids.length) { if (st.fresh) st.lastUid = uidNext - 1; delete st.fresh; await putState(acct.user, st); continue; }
        const batch = uids.slice(0, cfg.maxPerRun), metas = new Map();
        for await (const m of client.fetch(batch.join(','), { uid: true, size: true, envelope: true, internalDate: true }, { uid: true })) metas.set(Number(m.uid), m);
        let last = Number(st.lastUid || 0);
        try {
          for (let i = 0; i < batch.length; i += 10) {   // 10 emails at a time keeps the memory small
            const part = batch.slice(i, i + 10), sources = new Map();
            const smallPart = part.filter((u) => metas.get(u) && Number(metas.get(u).size) <= MAX_MSG_BYTES);
            if (smallPart.length) for await (const m of client.fetch(smallPart.join(','), { uid: true, source: true, internalDate: true }, { uid: true })) sources.set(Number(m.uid), m);
            for (const uid of part) {
              const meta = metas.get(uid);
              if (!meta) { last = uid; continue; }
              if (Number(meta.size) > MAX_MSG_BYTES) { if (!(await hasEmail('m-' + sha(meta.envelope && meta.envelope.messageId ? acct.user.toLowerCase() + '|' + meta.envelope.messageId : acct.user.toLowerCase() + '|' + uv + '|' + uid).slice(0, 28)))) { await fileTooBig(acct.user, uv, uid, meta.envelope, meta.internalDate, Number(meta.size)); out.skippedBig++; } }
              else { const src = sources.get(uid); if (!src || !src.source) throw new Error('an email could not be read'); const res = await fileMessage(acct.user, uv, uid, await simpleParser(src.source), src.internalDate || meta.internalDate); if (res === 'own') out.skippedOwn++; else if (res === 'dup') out.already++; else out.filed++; }
              last = uid;
            }
          }
        } finally { delete st.fresh; st.lastUid = last; st.uidValidity = uv; await putState(acct.user, st); }   // progress is kept even when a later email fails
      } finally { lock.release(); }
    } catch (e) {
      out.error = (e && e.authRefused) || (e && e.authenticationFailed) || /auth|login|credential|password/i.test(String(e && e.message)) ? 'sign-in refused: check the mailbox password, that third-party access is on and that two-factor is off' : String((e && e.message) || e).replace(/[\r\n]+/g, ' ').slice(0, 160);
      result.failed++;
    } finally { try { if (client) await client.logout(); } catch (e2) { /* already closed */ } }
    result.total += out.filed;
    log('Mailbox ' + (result.mailboxes.indexOf(out) + 1) + (out.host ? ' (server ' + out.host + ')' : '') + ': ' + out.filed + ' new email(s)' + (out.skippedBig ? ', ' + out.skippedBig + ' too large to copy' : '') + (out.skippedOwn ? ', ' + out.skippedOwn + ' copy(ies) of your own sent mail skipped' : '') + (out.already ? ', ' + out.already + ' already in the Inbox' : '') + (cfg.resetDays ? ' [one-time look back of ' + cfg.resetDays + ' days]' : '') + (out.error ? ', PROBLEM: ' + out.error : '') + '.');
  }
  return result;
}

async function main() {
  const { ImapFlow } = await import('imapflow'); const mp = await import('mailparser');
  const res = await syncAll({ env: process.env, ImapFlow, simpleParser: mp.simpleParser || mp.default.simpleParser, log: (m) => console.log(m) });
  console.log('Done: ' + res.total + ' new email(s) in ' + res.mailboxes.length + ' mailbox(es)' + (res.failed ? '; ' + res.failed + ' mailbox(es) had a problem.' : '.'));
  process.exit(res.failed ? 1 : 0);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((e) => { console.error(String(e && e.message || e)); process.exit(1); });
