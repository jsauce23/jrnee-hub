// Texting a client when a lead lands on their site.
//
// Every number here belongs to somebody who did not ask JRNEE for anything —
// they are a client's staff, and the only reason we have the number is that
// somebody typed it into a box. So the rules are strict on purpose:
//
//   * nothing is sent to a number that has not confirmed a code
//   * nothing is sent to a number that has replied STOP
//   * there is a ceiling on texts per client per day, because a form flood or
//     a replayed webhook spends real money
//   * every send is written to a log, so a runaway bill is visible before it
//     arrives
//
// None of this lives in clients.json. That file is committed to a PUBLIC
// repository; a staff mobile number in it would be public the moment it was
// pushed. Recipients live on the Render disk only.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DIR = path.join(DATA_DIR, 'alerts');
const LOG = path.join(DIR, '_sends.jsonl');

const MAX_RECIPIENTS = 4;        // per client
const DAILY_CAP = 40;            // texts per client per day
const CODE_TTL_MS = 10 * 60e3;
const CODE_TRIES = 5;
const CODE_SENDS_PER_HOUR = 3;   // per number, so this is not an SMS pump

/* ---------------- numbers ---------------- */
// US-centric on purpose: every client is a San Antonio business. A number we
// cannot confidently turn into E.164 is rejected rather than guessed at.
function toE164(raw) {
  const d = String(raw || '').replace(/[^\d]/g, '');
  if (d.length === 10) return '+1' + d;
  if (d.length === 11 && d[0] === '1') return '+' + d;
  if (String(raw).trim().startsWith('+') && d.length >= 11 && d.length <= 15) return '+' + d;
  return null;
}
const mask = e164 => e164 ? '•••• ' + e164.slice(-4) : '';

/* ---------------- store ---------------- */
function file(clientId) { return path.join(DIR, path.basename(clientId) + '.json'); }

function load(clientId) {
  try { return JSON.parse(fs.readFileSync(file(clientId), 'utf8')); }
  catch (e) { return { enabled: false, recipients: [] }; }
}
function save(clientId, state) {
  fs.mkdirSync(DIR, { recursive: true });
  const f = file(clientId);
  fs.writeFileSync(f + '.tmp', JSON.stringify(state, null, 2));
  fs.renameSync(f + '.tmp', f);
  return state;
}

// What the client's own screen is allowed to see: never the full number back,
// so a shoulder-surfer on a shared login learns nothing.
function publicState(clientId, twilioReady) {
  const s = load(clientId);
  return {
    enabled: !!s.enabled,
    ready: !!twilioReady,
    max: MAX_RECIPIENTS,
    recipients: (s.recipients || []).map(r => ({
      id: r.id,
      label: r.label || '',
      masked: mask(r.phone),
      verified: !!r.verified,
      stopped: !!r.stopped,
      added: r.added
    }))
  };
}

/* ---------------- verification ---------------- */
// Codes stay in memory. A restart loses any half-finished verification, which
// costs the client one more tap and costs us nothing.
const pending = new Map();                 // phone -> {code, exp, tries, clientId}
const codeSends = new Map();               // phone -> [timestamps]

function maySendCode(phone) {
  const now = Date.now();
  const hits = (codeSends.get(phone) || []).filter(t => now - t < 3600e3);
  codeSends.set(phone, hits);
  return hits.length < CODE_SENDS_PER_HOUR;
}
function noteCodeSent(phone) {
  const hits = codeSends.get(phone) || [];
  hits.push(Date.now());
  codeSends.set(phone, hits);
}
function startVerify(clientId, phone) {
  const code = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
  pending.set(phone, { code, exp: Date.now() + CODE_TTL_MS, tries: 0, clientId });
  return code;
}
function checkCode(clientId, phone, given) {
  const p = pending.get(phone);
  if (!p || p.clientId !== clientId) return { ok: false, reason: 'Ask for a new code.' };
  if (Date.now() > p.exp) { pending.delete(phone); return { ok: false, reason: 'That code expired. Ask for a new one.' }; }
  if (++p.tries > CODE_TRIES) { pending.delete(phone); return { ok: false, reason: 'Too many tries. Ask for a new code.' }; }
  const a = Buffer.from(String(given || '').trim());
  const b = Buffer.from(p.code);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, reason: 'That code does not match.' };
  pending.delete(phone);
  return { ok: true };
}

/* ---------------- recipients ---------------- */
function addRecipient(clientId, phone, label) {
  const s = load(clientId);
  s.recipients = s.recipients || [];
  if (s.recipients.some(r => r.phone === phone)) return { error: 'That number is already on the list.' };
  if (s.recipients.length >= MAX_RECIPIENTS) return { error: `Up to ${MAX_RECIPIENTS} numbers.` };
  const r = { id: crypto.randomBytes(6).toString('hex'), phone, label: String(label || '').slice(0, 40),
              verified: false, stopped: false, added: new Date().toISOString() };
  s.recipients.push(r);
  save(clientId, s);
  return { recipient: r };
}
function markVerified(clientId, phone) {
  const s = load(clientId);
  const r = (s.recipients || []).find(x => x.phone === phone);
  if (!r) return false;
  r.verified = true; r.stopped = false; r.verifiedAt = new Date().toISOString();
  if (!s.enabled) s.enabled = true;          // confirming a code is the opt-in
  save(clientId, s);
  return true;
}
function removeRecipient(clientId, id) {
  const s = load(clientId);
  const before = (s.recipients || []).length;
  s.recipients = (s.recipients || []).filter(r => r.id !== id);
  save(clientId, s);
  return s.recipients.length < before;
}
function setEnabled(clientId, on) {
  const s = load(clientId);
  s.enabled = !!on;
  return save(clientId, s);
}

// A STOP reply arrives at Twilio, not at us, and Twilio stops delivering on
// its own. We still record it, so the client's screen tells the truth about
// why that number went quiet instead of looking broken.
function markStopped(phone, stopped) {
  if (!fs.existsSync(DIR)) return 0;
  let n = 0;
  for (const f of fs.readdirSync(DIR)) {
    if (!f.endsWith('.json') || f.startsWith('_')) continue;
    const id = f.replace(/\.json$/, '');
    const s = load(id);
    let touched = false;
    (s.recipients || []).forEach(r => { if (r.phone === phone) { r.stopped = stopped; touched = true; n++; } });
    if (touched) save(id, s);
  }
  return n;
}

/* ---------------- spend control ---------------- */
function appendLog(row) {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    fs.appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), ...row }) + '\n');
  } catch (e) { console.error('ALERT log failed', e.message); }
}
function sentToday(clientId) {
  try {
    const day = new Date().toISOString().slice(0, 10);
    return fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean).reduce((n, line) => {
      try { const r = JSON.parse(line); return n + (r.client === clientId && r.ok && String(r.at).startsWith(day) ? 1 : 0); }
      catch (e) { return n; }
    }, 0);
  } catch (e) { return 0; }
}

/* ---------------- the message ---------------- */
// Written to be useful on a lock screen: who, how to reach them, and the first
// line of what they said. No link shortener, no tracking, nothing that makes a
// carrier treat it as spam.
function leadSms(clientName, lead) {
  const who = (lead.name || 'Someone').trim();
  const how = [lead.phone, lead.email].filter(Boolean).join(' · ');
  const gist = String(lead.message || '').replace(/\s+/g, ' ').trim().slice(0, 110);
  return [
    `New website lead for ${clientName}`,
    who + (how ? ' — ' + how : ''),
    gist || null,
    'reports.jrnee.ai'
  ].filter(Boolean).join('\n');
}

/* ---------------- send ---------------- */
// sendSms is injected rather than imported so this module stays testable
// without a Twilio account, and so a failure for one recipient never stops
// the others.
async function notifyNewLead(client, lead, sendSms) {
  const s = load(client.id);
  if (!s.enabled) return { skipped: 'off' };
  const to = (s.recipients || []).filter(r => r.verified && !r.stopped);
  if (!to.length) return { skipped: 'no verified recipients' };

  const already = sentToday(client.id);
  if (already >= DAILY_CAP) {
    appendLog({ client: client.id, ok: false, error: 'daily cap', cap: DAILY_CAP });
    console.error('ALERT daily cap hit for', client.id);
    return { skipped: 'daily cap' };
  }

  const body = leadSms(client.name, lead);
  const out = [];
  for (const r of to) {
    try {
      await sendSms(body, r.phone);
      appendLog({ client: client.id, to: mask(r.phone), ok: true, lead: lead.id || null });
      out.push({ to: mask(r.phone), ok: true });
    } catch (e) {
      appendLog({ client: client.id, to: mask(r.phone), ok: false, error: e.message });
      console.error('ALERT send failed', client.id, mask(r.phone), e.message);
      out.push({ to: mask(r.phone), ok: false, error: e.message });
    }
  }
  return { sent: out.filter(x => x.ok).length, results: out };
}

module.exports = {
  toE164, mask, load, save, publicState,
  maySendCode, noteCodeSent, startVerify, checkCode,
  addRecipient, markVerified, removeRecipient, setEnabled, markStopped,
  leadSms, notifyNewLead, sentToday, appendLog,
  MAX_RECIPIENTS, DAILY_CAP
};
