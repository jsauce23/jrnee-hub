// JRNEE Website Hub — private back office.
// Runs as a Render Web Service. No npm packages needed.
//
// Environment variables (set in Render → Environment):
//   ADMIN_PASSWORD          your JRNEE password — opens the full client list
//   CLIENT_PASSWORDS        one password per client, e.g.  marco:Marco1234, nextclient:TheirPass
//   REP_PASSWORDS           one password per sales rep, e.g.  rep1:TheirPass, rep2:TheirPass
//                             rep ids come from reps.json
//   SESSION_SECRET          any long random string (keeps you logged in across restarts)
//   GOOGLE_SERVICE_ACCOUNT  the whole Google service-account JSON key, pasted in
//   NETLIFY_TOKEN           a Netlify personal access token (for form leads)
//   GHL_TOKENS              GoHighLevel private integration tokens, one per client:
//                             clientid:pit-xxxxxxxx
//   API_KEYS                read-only API access, one per client:
//                             marco:jrnee_live_xxxxx          (numbers only)
//                             marco:jrnee_live_xxxxx:leads    (numbers + lead details)

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const NETLIFY_TOKEN = process.env.NETLIFY_TOKEN || '';
const SESSION_HOURS = 12;

const CLIENTS = JSON.parse(fs.readFileSync(path.join(__dirname, 'clients.json'), 'utf8'));
const REPS = JSON.parse(fs.readFileSync(path.join(__dirname, 'reps.json'), 'utf8'));
/* Entries marked billingOnly are invoiced but have no website to report on,
   so they stay out of the dashboard, the client list and reports. */
const SITE_CLIENTS = CLIENTS.filter(c => !c.billingOnly);
const APP = fs.readFileSync(path.join(__dirname, 'app.html'), 'utf8');
const LOGIN = fs.readFileSync(path.join(__dirname, 'login.html'), 'utf8');
const DOCS = fs.readFileSync(path.join(__dirname, 'api-docs.html'), 'utf8');
const REPORTS = require('./reports.js');
const ASK = require('./ask.js');
const INVOICES = require('./invoices.js');
const INVOICE_PDF = require('./invoice-pdf.js');
const LEADS = require('./leads.js');
const NOMS = require('./nominations.js');
const DEALS = require('./commissions.js');
const NOTIFY = require('./notify.js');
const ALERTS = require('./alerts.js');

// jrnee.ai is a static site on a different origin, so its forms post here.
const ASSETS = {
  '/manifest.webmanifest':  { file: 'manifest.webmanifest',  type: 'application/manifest+json' },
  '/icon-192.png':          { file: 'icon-192.png',          type: 'image/png' },
  '/icon-512.png':          { file: 'icon-512.png',          type: 'image/png' },
  '/icon-maskable-512.png': { file: 'icon-maskable-512.png', type: 'image/png' },
  '/apple-touch-icon.png':  { file: 'apple-touch-icon.png',  type: 'image/png' },
  '/sw.js':                 { file: 'sw.js',                 type: 'text/javascript' }
};

const LEAD_ORIGINS = (process.env.LEAD_ORIGINS || 'https://jrnee.ai,https://www.jrnee.ai')
  .split(',').map(s => s.trim()).filter(Boolean);
const SA = loadServiceAccount();
const CLIENT_PW = loadClientPasswords();
const REP_PW = loadRepPasswords();
const API_KEYS = loadApiKeys();
const GHL_TOKENS = loadPairs('GHL_TOKENS');

function loadPairs(name) {
  const raw = (process.env[name] || '').trim();
  const map = {};
  if (!raw) return map;
  raw.split(/[\n,]+|\s+(?=[\w-]+:)/).forEach(p => {
    const i = p.indexOf(':');
    if (i > 0) { const k = p.slice(0, i).trim(), v = p.slice(i + 1).trim(); if (k && v) map[k] = v; }
  });
  return map;
}

function loadApiKeys() {
  const raw = (process.env.API_KEYS || '').trim();
  const map = {};
  if (!raw) return map;
  raw.split(/[\n,]+/).forEach(entry => {
    const p = entry.split(':').map(x => x.trim());
    const [id, key, scope] = p;
    if (!id || !key) return;
    if (!CLIENTS.some(c => c.id === id)) { console.error(`API_KEYS has "${id}" but clients.json has no client with that id`); return; }
    if (key.length < 20) console.error(`API key for "${id}" is short — use something long and random`);
    map[key] = { id, leads: (scope || '').toLowerCase() === 'leads' };
  });
  return map;
}

function loadClientPasswords() {
  const raw = (process.env.CLIENT_PASSWORDS || '').trim();
  const map = {};
  if (!raw) return map;
  if (raw.startsWith('{')) {
    try { Object.assign(map, JSON.parse(raw)); } catch (e) { console.error('CLIENT_PASSWORDS is not valid JSON'); }
  } else {
    // commas or new lines separate entries; a space before "id:" also starts a new one (forgiving a missed comma)
    raw.split(/[\n,]+|\s+(?=[\w-]+:)/).forEach(pair => {
      const i = pair.indexOf(':');
      if (i > 0) { const id = pair.slice(0, i).trim(), pw = pair.slice(i + 1).trim(); if (id && pw) map[id] = pw; }
    });
  }
  Object.keys(map).forEach(id => { if (!CLIENTS.some(c => c.id === id)) console.error(`CLIENT_PASSWORDS has "${id}" but clients.json has no client with that id`); });
  return map;
}

function loadRepPasswords() {
  const map = loadPairs('REP_PASSWORDS');
  Object.keys(map).forEach(id => {
    if (!REPS.some(r => r.id === id)) console.error(`REP_PASSWORDS has "${id}" but reps.json has no rep with that id`);
  });
  return map;
}

function loadServiceAccount() {
  const raw = process.env.GOOGLE_SERVICE_ACCOUNT;
  if (!raw) return null;
  try {
    const txt = raw.trim().startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8');
    const j = JSON.parse(txt);
    if (j.private_key) j.private_key = j.private_key.replace(/\\n/g, '\n');
    if (!j.client_email || !j.private_key) throw new Error('missing fields');
    return j;
  } catch (e) {
    console.error('GOOGLE_SERVICE_ACCOUNT could not be read — paste the full JSON key file contents.');
    return null;
  }
}

/* ---------------- sessions ---------------- */
const sign = v => crypto.createHmac('sha256', SESSION_SECRET).update(v).digest('base64url');
// session = expiry . role . random . signature   (role is "admin" or "c:<clientId>")
function makeSession(role) {
  const v = String(Date.now() + SESSION_HOURS * 3600e3) + '.' + role + '.' + crypto.randomBytes(8).toString('hex');
  return v + '.' + sign(v);
}
function sessionRole(tok) {
  if (!tok) return null;
  const i = tok.lastIndexOf('.');
  if (i < 0) return null;
  const v = tok.slice(0, i), s = tok.slice(i + 1), good = sign(v);
  if (s.length !== good.length || !crypto.timingSafeEqual(Buffer.from(s), Buffer.from(good))) return null;
  const [exp, role] = v.split('.');
  if (!(Number(exp) > Date.now())) return null;
  if (role === 'admin') return role;
  if (role && role.startsWith('c:')) {
    const id = role.slice(2);
    if (CLIENTS.some(c => c.id === id) && CLIENT_PW[id]) return role;   // password removed = locked out
  }
  if (role && role.startsWith('r:')) {
    const id = role.slice(2);
    if (REPS.some(r => r.id === id) && REP_PW[id]) return role;
  }
  return null;
}
function cookies(req) {
  const o = {};
  (req.headers.cookie || '').split(';').forEach(p => {
    const i = p.indexOf('=');
    if (i > 0) o[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return o;
}
const sha = x => crypto.createHash('sha256').update(String(x)).digest();
function roleForPassword(p) {
  const h = sha(p);
  let role = null;
  if (ADMIN_PASSWORD && crypto.timingSafeEqual(h, sha(ADMIN_PASSWORD))) role = 'admin';
  // check every client, even after a match, so response time doesn't reveal anything
  for (const [id, pw] of Object.entries(CLIENT_PW)) {
    if (!/^[\w-]+$/.test(id) || !CLIENTS.some(c => c.id === id)) continue;
    if (crypto.timingSafeEqual(h, sha(pw)) && !role) role = 'c:' + id;
  }
  for (const [id, pw] of Object.entries(REP_PW)) {
    if (!/^[\w-]+$/.test(id) || !REPS.some(r => r.id === id)) continue;
    if (crypto.timingSafeEqual(h, sha(pw)) && !role) role = 'r:' + id;
  }
  return role;
}

/* login throttling: 10 wrong tries per 15 minutes per address */
const tries = new Map();
function attempts(ip) {
  const now = Date.now();
  const r = tries.get(ip) || { n: 0, t: now };
  if (now - r.t > 15 * 60e3) { r.n = 0; r.t = now; }
  tries.set(ip, r);
  if (tries.size > 5000) tries.clear();
  return r;
}

/* ---------------- Google auth (service account, signed JWT) ---------------- */
let gTok = null, gExp = 0;
const b64u = s => Buffer.from(s).toString('base64url');
async function readJson(r) { const t = await r.text(); try { return JSON.parse(t); } catch (e) { return { error: { message: 'Unexpected response (' + r.status + ')' } }; } }
async function googleToken() {
  try { return await googleTokenInner(); } catch (e) { throw new Error(/fetch failed/i.test(e.message) ? 'Could not reach Google. Try again in a minute.' : e.message); }
}
async function googleTokenInner() {
  if (!SA) throw new Error('Google is not connected on the server yet.');
  if (gTok && Date.now() < gExp - 60e3) return gTok;
  const now = Math.floor(Date.now() / 1000);
  const head = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64u(JSON.stringify({
    iss: SA.client_email,
    scope: 'https://www.googleapis.com/auth/analytics.readonly https://www.googleapis.com/auth/webmasters.readonly',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now, exp: now + 3600
  }));
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(head + '.' + claim);
  const sig = signer.sign(SA.private_key).toString('base64url');
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: head + '.' + claim + '.' + sig })
  });
  const j = await readJson(r);
  if (!r.ok) throw new Error('Google sign-in failed: ' + (j.error_description || (j.error && (j.error.message || j.error)) || r.status));
  gTok = j.access_token;
  gExp = Date.now() + j.expires_in * 1000;
  return gTok;
}

/* ---------------- Google Analytics 4 ---------------- */
async function ga(prop, body) {
  const t = await googleToken();
  const r = await fetch(`https://analyticsdata.googleapis.com/v1beta/properties/${prop}:runReport`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const j = await readJson(r);
  if (!r.ok) throw new Error(friendlyGoogleError(j, 'Google Analytics'));
  return j;
}
function ranges(n) {
  return {
    cur: { startDate: `${n}daysAgo`, endDate: 'yesterday' },
    prev: { startDate: `${2 * n}daysAgo`, endDate: `${n + 1}daysAgo` }
  };
}
const num = x => Number(x || 0);

async function gaReport(prop, n) {
  const { cur, prev } = ranges(n);
  const M = ['activeUsers', 'sessions', 'screenPageViews', 'averageSessionDuration', 'engagementRate'];
  const totals = async dr => {
    const j = await ga(prop, { dateRanges: [dr], metrics: M.map(name => ({ name })) });
    const v = j.rows?.[0]?.metricValues || [];
    const o = {}; M.forEach((k, i) => o[k] = num(v[i]?.value)); return o;
  };
  const series = async dr => {
    const j = await ga(prop, { dateRanges: [dr], dimensions: [{ name: 'nthDay' }], metrics: [{ name: 'activeUsers' }], limit: 1000 });
    const a = new Array(n).fill(0);
    (j.rows || []).forEach(r => { const i = parseInt(r.dimensionValues[0].value, 10); if (i >= 0 && i < n) a[i] = num(r.metricValues[0].value); });
    return a;
  };
  const keyEvents = async dr => {
    try {
      const j = await ga(prop, { dateRanges: [dr], metrics: [{ name: 'keyEvents' }] });
      return num(j.rows?.[0]?.metricValues?.[0]?.value);
    } catch (e) { return null; }
  };
  const [tc, tp, sc, sp, kc, kp, ch, pg, dv] = await Promise.all([
    totals(cur), totals(prev), series(cur), series(prev), keyEvents(cur), keyEvents(prev),
    ga(prop, { dateRanges: [cur], dimensions: [{ name: 'sessionDefaultChannelGroup' }], metrics: [{ name: 'sessions' }],
      orderBys: [{ metric: { metricName: 'sessions' }, desc: true }], limit: 10 }),
    ga(prop, { dateRanges: [cur], dimensions: [{ name: 'pagePath' }],
      metrics: [{ name: 'screenPageViews' }, { name: 'activeUsers' }, { name: 'userEngagementDuration' }],
      orderBys: [{ metric: { metricName: 'screenPageViews' }, desc: true }], limit: 10 }),
    ga(prop, { dateRanges: [cur], dimensions: [{ name: 'deviceCategory' }], metrics: [{ name: 'sessions' }],
      orderBys: [{ metric: { metricName: 'sessions' }, desc: true }] })
  ]);
  return {
    totals: { cur: tc, prev: tp },
    series: { cur: sc, prev: sp },
    keyEvents: { cur: kc, prev: kp },
    channels: (ch.rows || []).map(r => ({ name: r.dimensionValues[0].value, sessions: num(r.metricValues[0].value) })),
    pages: (pg.rows || []).map(r => {
      const users = num(r.metricValues[1].value), eng = num(r.metricValues[2].value);
      return { path: r.dimensionValues[0].value, views: num(r.metricValues[0].value), avgTime: users ? eng / users : 0 };
    }),
    devices: (dv.rows || []).map(r => ({ name: r.dimensionValues[0].value, sessions: num(r.metricValues[0].value) }))
  };
}

/* ---------------- Search Console ---------------- */
async function gsc(site, body) {
  const t = await googleToken();
  const r = await fetch(`https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(site)}/searchAnalytics/query`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const j = await readJson(r);
  if (!r.ok) throw new Error(friendlyGoogleError(j, 'Search Console'));
  return j;
}
const ymd = d => d.toISOString().slice(0, 10);
function daysAgo(k) { const d = new Date(); d.setUTCDate(d.getUTCDate() - k); return ymd(d); }

async function gscReport(site, n) {
  const lag = 3; // Search Console data trails real time by 2–3 days
  const cur = { startDate: daysAgo(lag + n - 1), endDate: daysAgo(lag) };
  const prev = { startDate: daysAgo(lag + 2 * n - 1), endDate: daysAgo(lag + n) };
  const totals = async r => {
    const j = await gsc(site, { ...r, rowLimit: 1 });
    const x = j.rows?.[0] || {};
    return { clicks: x.clicks || 0, impressions: x.impressions || 0, ctr: x.ctr || 0, position: x.position || 0 };
  };
  const [tc, tp, q, p] = await Promise.all([
    totals(cur), totals(prev),
    gsc(site, { ...cur, dimensions: ['query'], rowLimit: 10 }),
    gsc(site, { ...cur, dimensions: ['page'], rowLimit: 8 })
  ]);
  return {
    range: cur,
    totals: { cur: tc, prev: tp },
    queries: (q.rows || []).map(r => ({ query: r.keys[0], clicks: r.clicks, impressions: r.impressions, ctr: r.ctr, position: r.position })),
    pages: (p.rows || []).map(r => ({ page: r.keys[0], clicks: r.clicks, impressions: r.impressions, position: r.position }))
  };
}

function friendlyGoogleError(j, product) {
  const m = (j.error && j.error.message) || '';
  if (/permission|PERMISSION_DENIED|User does not have/i.test(m))
    return `${product} hasn't given the hub access yet. Add the hub's service-account email as a viewer on this site.`;
  if (/not found|NOT_FOUND/i.test(m)) return `${product} can't find that property. Check the ID in clients.json.`;
  if (/has not been used|is disabled|SERVICE_DISABLED/i.test(m)) return `The ${product} API is switched off in Google Cloud. Enable it and try again.`;
  return `${product}: ${m || 'request failed'}`;
}

/* "All time" is a real option on the leads list, because a client logging
   in to see their enquiries should not hit a three month wall.

   Google will not serve analytics that far back, though: GA4 keeps 14
   months by default and Search Console 16. So the analytics halves are
   clamped to what Google actually has, and the client view says so rather
   than quietly showing a shorter period under an "All time" heading. */
const ALL_DAYS = 3650;
const GA_MAX = 365, GSC_MAX = 480;
const isAll = n => n >= ALL_DAYS;
function parseDays(v) {
  if (String(v) === 'all') return ALL_DAYS;
  const n = parseInt(v, 10);
  return [7, 28, 90].includes(n) ? n : 28;
}

/* ---------------- Netlify form leads ---------------- */
async function netlifyLeads(siteId, n) {
  if (!NETLIFY_TOKEN) throw new Error('Netlify is not connected on the server yet.');
  const since = Date.now() - 2 * n * 864e5;
  let all = [];
  // 5 pages was a 500 submission ceiling. On an all time view that silently
  // truncated a busy client's history, so page until Netlify runs out.
  const maxPages = isAll(n) ? 60 : 5;
  for (let page = 1; page <= maxPages; page++) {
    const r = await fetch(`https://api.netlify.com/api/v1/sites/${encodeURIComponent(siteId)}/submissions?per_page=100&page=${page}`,
      { headers: { Authorization: 'Bearer ' + NETLIFY_TOKEN } });
    if (r.status === 401) throw new Error('The Netlify token was rejected. Create a new one and update NETLIFY_TOKEN.');
    if (r.status === 404) throw new Error("Netlify can't find that site. Check the site ID in clients.json.");
    if (!r.ok) throw new Error('Netlify request failed (' + r.status + ').');
    const a = await r.json();
    all = all.concat(a);
    if (a.length < 100 || new Date(a[a.length - 1].created_at).getTime() < since) break;
  }
  const cutoff = Date.now() - n * 864e5;
  const t = s => new Date(s.created_at).getTime();
  const cur = all.filter(s => t(s) >= cutoff);
  const prev = all.filter(s => t(s) < cutoff && t(s) >= since);
  return {
    count: { cur: cur.length, prev: prev.length },
    leads: cur.slice(0, isAll(n) ? 600 : 50).map(s => {
      const d = s.data || {};
      return {
        id: s.id,
        when: s.created_at,
        form: s.form_name || '',
        name: d.name || [d.first_name, d.last_name].filter(Boolean).join(' ') || s.name || '',
        email: d.email || s.email || '',
        phone: d.phone || d.telephone || d.tel || '',
        message: d.message || d.comments || d.details || s.summary || ''
      };
    })
  };
}

/* ---------------------------------------------------------------------------
   Form exports (business cards and anything else with custom fields).

   netlifyLeads() flattens every submission down to name/email/phone/message,
   which is right for a lead but throws away everything else. A business card
   order carries job title, credentials, direct line, whatever the form asks
   for, and those are exactly the fields the printer needs. So this keeps the
   raw data object and works out the columns from the submissions themselves.
--------------------------------------------------------------------------- */
async function netlifyAllSubmissions(siteId) {
  if (!NETLIFY_TOKEN) throw new Error('Netlify is not connected on the server yet.');
  let all = [];
  for (let page = 1; page <= 60; page++) {
    const r = await fetch(`https://api.netlify.com/api/v1/sites/${encodeURIComponent(siteId)}/submissions?per_page=100&page=${page}`,
      { headers: { Authorization: 'Bearer ' + NETLIFY_TOKEN } });
    if (r.status === 401) throw new Error('The Netlify token was rejected. Create a new one and update NETLIFY_TOKEN.');
    if (r.status === 404) throw new Error("Netlify can't find that site. Check the site ID in clients.json.");
    if (!r.ok) throw new Error('Netlify request failed (' + r.status + ').');
    const a = await r.json();
    all = all.concat(a);
    if (a.length < 100) break;
  }
  return all;
}

/* Netlify's own bookkeeping, never anything the employee typed. */
const SKIP_FIELD = /^(ip|user_agent|referrer|form_name|form_id|site_url|honeypot|bot-field|g-recaptcha-response|_[a-z]+)$/i;
const prettyField = k => k.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim()
  .replace(/^./, c => c.toUpperCase());

/** Every submission for a site, grouped by which form it came from. */
async function formGroups(siteId) {
  const all = await netlifyAllSubmissions(siteId);
  const byForm = new Map();
  for (const s of all) {
    const form = s.form_name || 'Unnamed form';
    if (!byForm.has(form)) byForm.set(form, []);
    const d = s.data || {};
    const row = { _id: s.id, _when: s.created_at };
    for (const [k, v] of Object.entries(d)) {
      if (SKIP_FIELD.test(k)) continue;
      if (v === null || v === undefined || v === '') continue;
      row[k] = Array.isArray(v) ? v.join(', ') : String(v);
    }
    byForm.get(form).push(row);
  }
  return [...byForm.entries()].map(([name, rows]) => {
    rows.sort((a, b) => new Date(b._when) - new Date(a._when));
    // columns in the order they first appear, so the form's own order survives
    const fields = [];
    for (const r of rows) for (const k of Object.keys(r))
      if (k[0] !== '_' && !fields.includes(k)) fields.push(k);
    return { name, count: rows.length, fields, rows };
  }).sort((a, b) => b.count - a.count);
}

/** Forms that look like a business card order, so the right tab opens by default. */
const looksLikeCards = n => /card/i.test(n) && !/credit|gift/i.test(n);

function toCsv(fields, rows) {
  const q = v => {
    const s = v === undefined || v === null ? '' : String(v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const head = ['Submitted', ...fields.map(prettyField)];
  // the timestamp carries a comma of its own, so it needs quoting like any value
  const body = rows.map(r => [
    q(new Date(r._when).toLocaleString('en-US', { timeZone: 'America/Chicago' })),
    ...fields.map(f => q(r[f]))
  ].join(','));
  // BOM so Excel opens accented characters correctly
  return '﻿' + [head.map(q).join(','), ...body].join('\r\n') + '\r\n';
}

async function netlifyLeadsRange(siteId, period) {
  if (!NETLIFY_TOKEN) throw new Error('Netlify is not connected on the server yet.');
  const from = new Date(period.prevStart + 'T00:00:00Z').getTime();
  let all = [];
  for (let page = 1; page <= 8; page++) {
    const r = await fetch(`https://api.netlify.com/api/v1/sites/${encodeURIComponent(siteId)}/submissions?per_page=100&page=${page}`,
      { headers: { Authorization: 'Bearer ' + NETLIFY_TOKEN } });
    if (r.status === 401) throw new Error('The Netlify token was rejected.');
    if (r.status === 404) throw new Error("Netlify can't find that site.");
    if (!r.ok) throw new Error('Netlify request failed (' + r.status + ').');
    const a = await r.json();
    all = all.concat(a);
    if (a.length < 100 || new Date(a[a.length - 1].created_at).getTime() < from) break;
  }
  const inRange = (s, a, b) => {
    const t = new Date(s.created_at).getTime();
    return t >= new Date(a + 'T00:00:00Z').getTime() && t <= new Date(b + 'T23:59:59Z').getTime();
  };
  const cur = all.filter(s => inRange(s, period.start, period.end));
  const prev = all.filter(s => inRange(s, period.prevStart, period.prevEnd));
  return { count: { cur: cur.length, prev: prev.length },
    items: cur.slice(0, 40).map(s => { const d = s.data || {};
      return { when:s.created_at, form:s.form_name || '',
        name:d.name || [d.first_name,d.last_name].filter(Boolean).join(' ') || s.name || '',
        email:d.email || s.email || '', phone:d.phone || d.telephone || '', message:d.message || d.comments || '' }; }) };
}

function reportIO(c) {
  return {
    gaId: gaId(c) || null,
    gscSite: c.gscSiteUrl || null,
    netlifySite: hasLeadSource(c) ? (c.netlifySiteId || c.ghlLocationId) : null,
    ga: body => ga(gaId(c), body),
    gsc: body => gsc(c.gscSiteUrl, body),
    leads: period => leadsForPeriod(c, period)
  };
}

/* ---------------- GoHighLevel leads ---------------- */
const GHL_BASE = 'https://services.leadconnectorhq.com';
const ghlHeaders = token => ({ Authorization:'Bearer ' + token, Version:'2021-07-28',
  'Content-Type':'application/json', Accept:'application/json' });

/** Contacts added between two dates. Tries the search endpoint, falls back to the list one. */
async function ghlContacts(c, startISO, endISO, allTime = false) {
  const token = GHL_TOKENS[c.id];
  if (!token) throw new Error(`No GoHighLevel token for "${c.id}" — add it to GHL_TOKENS in Render.`);
  const loc = c.ghlLocationId;
  const from = new Date(startISO).getTime(), to = new Date(endISO).getTime();

  const search = async () => {
    const r = await fetch(`${GHL_BASE}/contacts/search`, { method:'POST', headers:ghlHeaders(token),
      body: JSON.stringify({ locationId: loc, pageLimit: 100,
        filters: [{ field:'dateAdded', operator:'range', value:{ gte:startISO, lte:endISO } }],
        sort: [{ field:'dateAdded', direction:'desc' }] }) });
    if (!r.ok) throw new Error('search ' + r.status);
    const j = await r.json();
    return j.contacts || j.data || [];
  };
  const list = async () => {
    let all = [], startAfter = null, startAfterId = null;
    for (let page = 0; page < (allTime ? 60 : 6); page++) {
      const qs = new URLSearchParams({ locationId: loc, limit: '100' });
      if (startAfter) { qs.set('startAfter', startAfter); qs.set('startAfterId', startAfterId); }
      const r = await fetch(`${GHL_BASE}/contacts/?` + qs, { headers: ghlHeaders(token) });
      if (r.status === 401) throw new Error('GoHighLevel rejected the token. Create a new private integration token.');
      if (!r.ok) throw new Error('GoHighLevel request failed (' + r.status + ').');
      const j = await r.json();
      const batch = j.contacts || [];
      all = all.concat(batch);
      const meta = j.meta || {};
      startAfter = meta.startAfter; startAfterId = meta.startAfterId;
      if (!batch.length || !startAfter) break;
      const oldest = new Date(batch[batch.length - 1].dateAdded).getTime();
      if (oldest < from) break;
    }
    return all;
  };

  let rows;
  try { rows = await search(); } catch (e) { rows = await list(); }

  // only count what the website actually produced, if the client's account is mixed
  const wantSource = (c.ghlSource || '').toLowerCase();
  const wantTags = (c.ghlTags || []).map(t => String(t).toLowerCase());
  const keep = x => {
    if (wantSource) {
      const src = [x.source, x.attributionSource?.sessionSource, x.attributions?.[0]?.sessionSource]
        .filter(Boolean).join(' ').toLowerCase();
      if (!src.includes(wantSource)) return false;
    }
    if (wantTags.length) {
      const tags = (x.tags || []).map(t => String(t).toLowerCase());
      if (!wantTags.some(t => tags.includes(t))) return false;
    }
    return true;
  };

  return rows.filter(keep).map(x => ({
    when: x.dateAdded,
    form: x.source || x.attributionSource?.sessionSource || '',
    name: x.contactName || [x.firstName, x.lastName].filter(Boolean).join(' ') || '',
    email: x.email || '', phone: x.phone || '',
    message: x.notes || ''
  })).filter(l => { const t = new Date(l.when).getTime(); return t >= from && t <= to; });
}

async function ghlLeads(c, startISO, endISO, prevStartISO, prevEndISO, allTime = false) {
  const [cur, prev] = await Promise.all([
    ghlContacts(c, startISO, endISO, allTime),
    ghlContacts(c, prevStartISO, prevEndISO, allTime)
  ]);
  cur.sort((a, b) => new Date(b.when) - new Date(a.when));
  return { count:{ cur:cur.length, prev:prev.length },
           leads:cur.slice(0, allTime ? 600 : 50), items:cur.slice(0, 40) };
}

/** Whichever source this client uses. */
const usesGhl = c => !!c.ghlLocationId;
function leadsForDays(c, n) {
  const end = new Date(), start = new Date(Date.now() - n * 864e5);
  const pStart = new Date(Date.now() - 2 * n * 864e5);
  return usesGhl(c)
    ? ghlLeads(c, start.toISOString(), end.toISOString(), pStart.toISOString(), start.toISOString(), isAll(n))
    : netlifyLeads(c.netlifySiteId, n);
}
function leadsForPeriod(c, period) {
  return usesGhl(c)
    ? ghlLeads(c, period.start + 'T00:00:00Z', period.end + 'T23:59:59Z',
               period.prevStart + 'T00:00:00Z', period.prevEnd + 'T23:59:59Z')
    : netlifyLeadsRange(c.netlifySiteId, period);
}
const hasLeadSource = c => usesGhl(c) || !!c.netlifySiteId;


/* Turn the live dashboard figures into the shape Ask JRNEE expects, so the
   chatbot answers the same way whether it's a saved report or today's numbers. */
function liveToReport(c, live, days) {
  const ga = live.ga, gs = live.gsc, ld = live.leads;
  /* These strings go into Ask JRNEE's prompt, so on All time they must not
     say "the last 3650 days" — it would answer the client in those words. */
  const period = isAll(days)
    ? { id:'live', kind:'all', label:'All time', span:'the whole time the site has been live',
        days, phrase:'since the site went live', prevPhrase:'before that',
        vs:'the period before', nextLabel:'next' }
    : { id:'live', kind:'range', label:`The last ${days} days`,
        span:`the last ${days} days`, days,
        phrase:`over the last ${days} days`, prevPhrase:`in the ${days} days before`,
        vs:`the ${days} days before`, nextLabel:'next' };
  const numbers = {
    connected: { analytics: !!ga, search: !!gs, leads: !!ld },
    notes: live.errors || {}
  };
  if (ga) {
    numbers.visitors = { cur: Math.round(ga.totals.cur.activeUsers), prev: Math.round(ga.totals.prev.activeUsers) };
    numbers.visits   = { cur: Math.round(ga.totals.cur.sessions),    prev: Math.round(ga.totals.prev.sessions) };
    numbers.pageviews= { cur: Math.round(ga.totals.cur.screenPageViews), prev: Math.round(ga.totals.prev.screenPageViews) };
    numbers.visitLen = { cur: Math.round(ga.totals.cur.averageSessionDuration), prev: Math.round(ga.totals.prev.averageSessionDuration) };
    numbers.keyEvents= ga.keyEvents ? { cur: Math.round(ga.keyEvents.cur), prev: Math.round(ga.keyEvents.prev) } : null;
    numbers.channels = ga.channels; numbers.devices = ga.devices; numbers.pages = ga.pages;
    const today = new Date();
    numbers.series = (ga.series.cur || []).map((v, i) => {
      const d = new Date(today.getTime() - (ga.series.cur.length - i) * 864e5);
      return { date: d.toISOString().slice(0,10).replace(/-/g,''), v };
    });
    numbers.seriesPrev = (ga.series.prev || []).map((v, i) => ({ date:String(i), v }));
  }
  if (gs) {
    numbers.clicks      = { cur: Math.round(gs.totals.cur.clicks), prev: Math.round(gs.totals.prev.clicks) };
    numbers.impressions = { cur: Math.round(gs.totals.cur.impressions), prev: Math.round(gs.totals.prev.impressions) };
    numbers.position    = { cur: +(gs.totals.cur.position || 0).toFixed(1), prev: +(gs.totals.prev.position || 0).toFixed(1) };
    numbers.queries     = (gs.queries || []).map(q => ({ q:q.query, clicks:q.clicks, impressions:q.impressions, ctr:q.ctr, position:q.position }));
    numbers.queriesPrev = [];
  }
  if (ld) { numbers.leads = ld.count; numbers.leadItems = ld.items || ld.leads || []; }

  const n = REPORTS.buildNarrative(numbers, period);   // same plans the monthly report would give
  const month = new Date().toLocaleDateString('en-US', { month:'long', year:'numeric' });
  return {
    id: 'live-' + new Date().toISOString().slice(0,7),
    clientId: c.id, status:'published', client: publicClient(c), period, numbers,
    liveTitle: `Dashboard · ${month}`,
    content: { headline:n.headline, summary:n.summary, groups:[], moved:n.moved, room:n.room,
               next:n.suggested, highlights:n.highlights, keywords:n.keywords, explain:n.explain }
  };
}

async function askTarget(cid, reportId, days) {
  const c = CLIENTS.find(x => x.id === cid);
  if (!c) return null;
  if (reportId && reportId !== 'live') return REPORTS.getReport(cid, reportId);
  const n = parseDays(days);
  const live = await cached(`r:${c.id}:${n}`, () => buildReport(c, n));   // same data the dashboard is showing
  return liveToReport(c, live, n);
}


/* The bottom-of-dashboard summary. Rebuilt from live figures on every load,
   so it moves as the numbers move. */
function liveBrief(c, live, days) {
  const rep = liveToReport(c, live, days);
  const n = rep.numbers, nar = rep.content;
  const lead = n.leads || n.keyEvents;
  const pc = (a, b) => (b ? Math.round((a - b) / b * 100) : null);
  const good = [], watch = [];

  if (lead && lead.prev != null) {
    const d = pc(lead.cur, lead.prev);
    (d >= 0 ? good : watch).push(d >= 0
      ? `${lead.cur} ${lead.cur === 1 ? 'person has' : 'people have'} got in touch, ${d > 0 ? `up ${d}% on` : 'level with'} the ${days} days before`
      : `enquiries are running ${Math.abs(d)}% behind the ${days} days before`);
  }
  if (n.visitors && n.visitors.prev) {
    const d = pc(n.visitors.cur, n.visitors.prev);
    (d >= 0 ? good : watch).push(d >= 0
      ? `${n.visitors.cur.toLocaleString()} people have visited, up ${d}% on the previous stretch`
      : `visits are ${Math.abs(d)}% down on the previous stretch`);
  }
  if (n.clicks && n.clicks.prev) {
    const d = pc(n.clicks.cur, n.clicks.prev);
    if (d >= 0) good.push(`Google sent ${n.clicks.cur.toLocaleString()} clicks, up ${d}%`);
    else watch.push(`clicks from Google are ${Math.abs(d)}% lower`);
  }
  if (nar.keywords && nar.keywords.pageOne) good.push(`${nar.keywords.pageOne} of your searches sit on page one`);

  const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
  let state;
  if (good.length && !watch.length) state = `${cap(good.slice(0, 2).join(', and '))}. A good stretch, and the work behind it keeps running.`;
  else if (good.length && watch.length) state = `${cap(good[0])}. At the same time ${watch[0]} — we can see it, and it's already on the list below.`;
  else if (watch.length) state = `It's been a quieter stretch: ${watch.slice(0, 2).join(', and ')}. Nothing here is a surprise to us, and the work below is aimed squarely at it.`;
  else state = `We're still gathering enough data to call a trend. Everything below is what we're working on in the meantime.`;

  const focuses = REPORTS.buildFocuses(n, nar, Date.now());

  return {
    asOf: new Date().toISOString(),
    state,
    focuses,
    closing: lead && lead.cur
      ? `Someone reaching out is the whole point of all of this — reply quickly and the rest takes care of itself.`
      : `Everything above feeds the same goal: more of the right people finding you, and finding it easy to get in touch.`
  };
}

/* ---------------- report assembly + cache ---------------- */
const publicClient = c => ({ id: c.id, name: c.name, legal: c.legal || c.name, domain: c.domain || '', initials: c.initials || c.name.slice(0, 2).toUpperCase(), status: c.status || '' });
const gaId = c => String(c.ga4PropertyId || '').replace(/\D/g, '');

async function buildReport(c, n) {
  const out = { client: publicClient(c), days: n, generated: new Date().toISOString(), ga: null, gsc: null, leads: null, errors: {} };
  const jobs = [];
  if (isAll(n)) { out.allTime = true; out.gaDays = GA_MAX; out.gscDays = GSC_MAX; }
  if (gaId(c)) jobs.push(gaReport(gaId(c), Math.min(n, GA_MAX)).then(v => out.ga = v, e => out.errors.ga = e.message)); else out.errors.ga = 'not_connected';
  if (c.gscSiteUrl) jobs.push(gscReport(c.gscSiteUrl, Math.min(n, GSC_MAX)).then(v => out.gsc = v, e => out.errors.gsc = e.message)); else out.errors.gsc = 'not_connected';
  if (hasLeadSource(c)) jobs.push(leadsForDays(c, n).then(v => out.leads = v, e => out.errors.leads = e.message)); else out.errors.leads = 'not_connected';
  await Promise.all(jobs);
  return out;
}

async function summary(c, n = 28) {
  const o = { visitors: null, prevVisitors: null, leads: null, prevLeads: null, problems: [], recent: [],
    hasPassword: !!CLIENT_PW[c.id],
    connected: { ga: !!gaId(c), gsc: !!c.gscSiteUrl, netlify: hasLeadSource(c) } };
  const jobs = [];
  if (gaId(c)) jobs.push((async () => {
    const { cur, prev } = ranges(n);
    const q = dr => ga(gaId(c), { dateRanges: [dr], metrics: [{ name: 'activeUsers' }] }).then(j => num(j.rows?.[0]?.metricValues?.[0]?.value));
    [o.visitors, o.prevVisitors] = await Promise.all([q(cur), q(prev)]);
  })().catch(e => o.problems.push(e.message)));
  if (hasLeadSource(c)) jobs.push(leadsForDays(c, n)
    .then(v => { o.leads = v.count.cur; o.prevLeads = v.count.prev; o.recent = v.leads.slice(0, 25); })
    .catch(e => o.problems.push(e.message)));
  await Promise.all(jobs);
  return o;
}

function buildDashboard(clients) {
  const alerts = [];
  const add = (sev, c, title, body) => alerts.push({ sev, client: c.id, clientName: c.name, title, body });
  let visitors = 0, prevVisitors = 0, leads = 0, prevLeads = 0, anyGa = false, anyLeads = false;
  const inbox = [];
  const setup = [];

  clients.forEach(c => {
    const on = c.connected;
    if (c.visitors != null) { visitors += c.visitors; prevVisitors += c.prevVisitors || 0; anyGa = true; }
    if (c.leads != null) { leads += c.leads; prevLeads += c.prevLeads || 0; anyLeads = true; }
    (c.recent || []).forEach(l => inbox.push({ ...l, client: c.id, clientName: c.name }));

    (c.problems || []).forEach(p => add('error', c, 'A connection is failing', p));

    const today = (c.recent || []).filter(l => Date.now() - new Date(l.when).getTime() < 864e5).length;
    if (today) add('lead', c, today === 1 ? 'New lead in the last 24 hours' : `${today} new leads in the last 24 hours`, 'Open the lead inbox below to follow up.');

    if (c.visitors != null && c.prevVisitors >= 50 && c.visitors <= c.prevVisitors * 0.75)
      add('warn', c, 'Visitors dropped sharply', `${Math.round((1 - c.visitors / c.prevVisitors) * 100)}% fewer visitors than the 28 days before.`);
    if (c.leads != null && c.prevLeads >= 5 && c.leads <= c.prevLeads * 0.7)
      add('warn', c, 'Leads dropped sharply', `${c.leads} leads, down from ${c.prevLeads} the 28 days before.`);

    const missing = [];
    if (!on.ga) missing.push('Google Analytics');
    if (!on.gsc) missing.push('Search Console');
    if (!on.netlify) missing.push('Netlify leads');
    if (missing.length) add('setup', c, 'Not fully connected', 'Missing: ' + missing.join(', ') + '.');
    if (!c.hasPassword) add('setup', c, 'No client password set', `They can't sign in to their report until CLIENT_PASSWORDS includes "${c.id}".`);

    setup.push({ id: c.id, name: c.name, ga: on.ga, gsc: on.gsc, netlify: on.netlify, password: c.hasPassword,
      ok: on.ga && on.gsc && on.netlify && c.hasPassword && !(c.problems || []).length });
  });

  const order = { error: 0, lead: 1, warn: 2, setup: 3 };
  alerts.sort((a, b) => order[a.sev] - order[b.sev]);
  inbox.sort((a, b) => new Date(b.when) - new Date(a.when));

  return {
    totals: {
      clients: clients.length,
      visitors: anyGa ? visitors : null, prevVisitors: anyGa ? prevVisitors : null,
      leads: anyLeads ? leads : null, prevLeads: anyLeads ? prevLeads : null,
      attention: alerts.filter(a => a.sev !== 'setup').length
    },
    alerts,
    inbox: inbox.slice(0, 60),
    setup
  };
}

const cache = new Map();
const TTL = 10 * 60e3;
const isFresh = hit => !!hit && Date.now() - hit.t < TTL;
/* Read-only: returns what is already cached or nothing, never fetches. */
const cachePeek = key => { const hit = cache.get(key); return isFresh(hit) ? hit.v : null; };

async function cached(key, fn, fresh) {
  const hit = cache.get(key);
  if (!fresh && isFresh(hit)) return hit.v;
  const v = await fn();
  cache.set(key, { t: Date.now(), v });
  return v;
}

/* ---------------- read-only public API (/v1) ---------------- */
const apiHits = new Map();
function apiAllowed(key) {
  const now = Date.now();
  const r = apiHits.get(key) || { n: 0, t: now };
  if (now - r.t > 3600e3) { r.n = 0; r.t = now; }
  r.n++; apiHits.set(key, r);
  if (apiHits.size > 5000) apiHits.clear();
  return r.n <= 120;                     // 120 requests an hour per key
}
function dayStamp(n, i) { const d = new Date(); d.setUTCDate(d.getUTCDate() - (n - i)); return d.toISOString().slice(0, 10); }

function shapeReport(r, days, includeLeads) {
  const ga = r.ga, gs = r.gsc, ld = r.leads;
  const pair = (a, b) => ({ current: a, previous: b });
  const out = {
    client: { id: r.client.id, name: r.client.name, domain: r.client.domain },
    range: { days, start: dayStamp(days, 0), end: dayStamp(days, days - 1) },
    generated: r.generated,
    connected: { analytics: !!ga, searchConsole: !!gs, leads: !!ld },
    traffic: ga ? {
      visitors: pair(Math.round(ga.totals.cur.activeUsers), Math.round(ga.totals.prev.activeUsers)),
      visits: pair(Math.round(ga.totals.cur.sessions), Math.round(ga.totals.prev.sessions)),
      pageviews: pair(Math.round(ga.totals.cur.screenPageViews), Math.round(ga.totals.prev.screenPageViews)),
      averageVisitSeconds: Math.round(ga.totals.cur.averageSessionDuration),
      engagementRate: +(ga.totals.cur.engagementRate || 0).toFixed(4),
      daily: ga.series.cur.map((v, i) => ({ date: dayStamp(days, i), visitors: v }))
    } : null,
    sources: ga ? ga.channels.map(c => ({ channel: c.name, visits: c.sessions })) : null,
    devices: ga ? ga.devices.map(d => ({ device: d.name, visits: d.sessions })) : null,
    topPages: ga ? ga.pages.map(p => ({ path: p.path, views: p.views, averageSeconds: Math.round(p.avgTime) })) : null,
    search: gs ? {
      clicks: pair(gs.totals.cur.clicks, gs.totals.prev.clicks),
      impressions: pair(gs.totals.cur.impressions, gs.totals.prev.impressions),
      ctr: +(gs.totals.cur.ctr || 0).toFixed(4),
      averagePosition: pair(+gs.totals.cur.position.toFixed(2), +gs.totals.prev.position.toFixed(2)),
      dataThrough: gs.range.endDate,
      topQueries: gs.queries.map(q => ({ query: q.query, clicks: q.clicks, impressions: q.impressions, position: +q.position.toFixed(2) })),
      topPages: gs.pages.map(p => ({ url: p.page, clicks: p.clicks, impressions: p.impressions, position: +p.position.toFixed(2) }))
    } : null,
    leads: ld ? { count: pair(ld.count.cur, ld.count.prev) } : null
  };
  if (ld && includeLeads) out.leads.items = ld.leads.map(l => ({
    id: l.id, receivedAt: l.when, form: l.form, name: l.name, email: l.email, phone: l.phone, message: l.message
  }));
  const notes = {};
  Object.entries(r.errors || {}).forEach(([k, v]) => { if (v && v !== 'not_connected') notes[k] = v; });
  if (Object.keys(notes).length) out.notes = notes;
  return out;
}

async function apiV1(req, res, u) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, X-API-Key, Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  if (u.pathname === '/v1' || u.pathname === '/v1/' || u.pathname === '/v1/docs') return html(res, 200, DOCS);
  if (req.method !== 'GET') return json(res, 405, { error: 'Use GET.' });

  const auth = req.headers.authorization || '';
  const key = (auth.toLowerCase().startsWith('bearer ') ? auth.slice(7) : req.headers['x-api-key'] || '').trim();
  const grant = key && API_KEYS[key];
  if (!grant) return json(res, 401, { error: 'Missing or invalid API key. Send it as: Authorization: Bearer YOUR_KEY' });
  if (!apiAllowed(key)) return json(res, 429, { error: 'Rate limit reached — 120 requests an hour. Try again shortly.' });

  const c = CLIENTS.find(x => x.id === grant.id);
  if (!c) return json(res, 404, { error: 'That client no longer exists.' });

  const days = parseDays(u.searchParams.get('days'));

  if (u.pathname === '/v1/ping') return json(res, 200, { ok: true, client: { id: c.id, name: c.name }, leadsAccess: grant.leads });

  if (u.pathname === '/v1/report') {
    const r = await cached(`r:${c.id}:${days}`, () => buildReport(c, days));
    return json(res, 200, shapeReport(r, days, grant.leads));
  }

  if (u.pathname === '/v1/leads') {
    if (!grant.leads) return json(res, 403, { error: 'This key can read numbers but not lead details.' });
    const r = await cached(`r:${c.id}:${days}`, () => buildReport(c, days));
    if (!r.leads) return json(res, 200, { client: { id: c.id, name: c.name }, count: null, items: [], note: r.errors.leads === 'not_connected' ? 'Leads are not connected for this client.' : r.errors.leads });
    return json(res, 200, {
      client: { id: c.id, name: c.name },
      range: { days, start: dayStamp(days, 0), end: dayStamp(days, days - 1) },
      count: { current: r.leads.count.cur, previous: r.leads.count.prev },
      items: r.leads.leads.map(l => ({ id: l.id, receivedAt: l.when, form: l.form, name: l.name, email: l.email, phone: l.phone, message: l.message }))
    });
  }

  return json(res, 404, { error: 'Unknown endpoint. Try /v1/report, /v1/leads or /v1/ping.' });
}

/* ---------------- http ---------------- */
function headers(res) {
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Cache-Control', 'no-store');
}
const send = (res, code, type, body) => { res.writeHead(code, { 'Content-Type': type }); res.end(body); };
/* ---------------- Netlify outgoing webhooks ----------------
   Netlify signs each call with a JWS: an HS256 JWT in X-Webhook-Signature
   whose payload carries a sha256 of the body. Checking the signature alone
   would let anyone replay one captured call forever, so the body hash is
   checked too — that is what ties the signature to this particular lead. */
const NETLIFY_HOOK_SECRET = process.env.NETLIFY_HOOK_SECRET || '';

function verifyNetlifyHook(header, rawBody) {
  try {
    if (!header || !NETLIFY_HOOK_SECRET) return false;
    const [h, p, s] = String(header).split('.');
    if (!h || !p || !s) return false;
    const expect = crypto.createHmac('sha256', NETLIFY_HOOK_SECRET).update(h + '.' + p).digest('base64url');
    const a = Buffer.from(s), b = Buffer.from(expect);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
    const claims = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
    if (claims.iss && claims.iss !== 'netlify') return false;
    if (claims.sha256) {
      const got = crypto.createHash('sha256').update(rawBody).digest('hex');
      if (got !== String(claims.sha256).toLowerCase()) return false;
    }
    return true;
  } catch (e) { console.error('HOOK verify threw', e.message); return false; }
}

// A submission payload puts the typed fields under `data`, with names that
// vary site to site. Same shape the dashboard already builds for a lead.
function leadFromNetlifyHook(body) {
  const d = body.data || body || {};
  const pick = (...keys) => { for (const k of keys) if (d[k]) return String(d[k]).trim(); return ''; };
  return {
    id: body.id || null,
    name: pick('name', 'full_name', 'fullname', 'first_name') || body.name || '',
    email: pick('email', 'email_address') || body.email || '',
    phone: pick('phone', 'telephone', 'phone_number', 'tel'),
    message: pick('message', 'comments', 'details', 'description', 'how_can_we_help', 'summary'),
    form: body.form_name || '',
    when: body.created_at || new Date().toISOString()
  };
}

/* Twilio signs an inbound webhook with HMAC-SHA1 over the full URL followed
   by every POST field, sorted by name. PUBLIC_URL has to match what is typed
   into the Twilio console exactly, or the signature will never agree. */
const PUBLIC_URL = (process.env.PUBLIC_URL || 'https://reports.jrnee.ai').replace(/\/$/, '');
function verifyTwilioHook(req, raw) {
  try {
    const token = process.env.TWILIO_TOKEN;
    const given = req.headers['x-twilio-signature'];
    if (!token || !given) return false;
    const p = new URLSearchParams(raw);
    const keys = [...new Set([...p.keys()])].sort();
    let data = PUBLIC_URL + req.url;
    for (const k of keys) data += k + p.get(k);
    const expect = crypto.createHmac('sha1', token).update(Buffer.from(data, 'utf8')).digest('base64');
    const a = Buffer.from(String(given)), b = Buffer.from(expect);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch (e) { console.error('TWILIO verify threw', e.message); return false; }
}

// A burst of hook calls for one client is either a form flood or a replay.
// Either way it should not be allowed to send unbounded texts.
const hookHits = new Map();
function hookAllowed(cid, perHour = 30) {
  const now = Date.now();
  const hits = (hookHits.get(cid) || []).filter(t => now - t < 3600e3);
  if (hits.length >= perHour) { hookHits.set(cid, hits); return false; }
  hits.push(now); hookHits.set(cid, hits);
  return true;
}

const html = (res, code, body) => send(res, code, 'text/html; charset=utf-8', body);
const json = (res, code, obj) => send(res, code, 'application/json', JSON.stringify(obj));
const sleep = ms => new Promise(r => setTimeout(r, ms));
function readBody(req, limit = 300000) {
  return new Promise((resolve, reject) => {
    let d = '';
    req.on('data', c => { d += c; if (d.length > limit) { req.destroy(); reject(new Error('too big')); } });
    req.on('end', () => resolve(d));
    req.on('error', reject);
  });
}
const loginPage = msg => LOGIN.replace('<!--MSG-->', msg ? `<p class="err">${msg}</p>` : '');

http.createServer(async (req, res) => {
  headers(res);
  const u = new URL(req.url, 'http://local');
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || 'x';
  try {
    if (u.pathname === '/health') return send(res, 200, 'text/plain', 'ok');
    /* ---- installable-app files: reachable logged out, since the login
           screen is the first thing a phone sees ---- */
    if (ASSETS[u.pathname]) {
      const a = ASSETS[u.pathname];
      let buf;
      try { buf = fs.readFileSync(path.join(__dirname, a.file)); }
      catch (e) { return send(res, 404, 'text/plain', 'Not found'); }
      res.writeHead(200, { 'Content-Type': a.type, 'Cache-Control': 'public, max-age=604800' });
      return res.end(buf);
    }

    if (u.pathname === '/v1' || u.pathname.startsWith('/v1/')) return apiV1(req, res, u);

    /* ---- public lead capture, before the login gate ---- */
    if (u.pathname === '/lead') {
      const origin = req.headers.origin || '';
      if (LEAD_ORIGINS.includes(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
      }
      if (req.method === 'OPTIONS') {
        res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Requested-With');
        res.setHeader('Access-Control-Max-Age', '86400');
        return send(res, 204, 'text/plain', '');
      }
      if (req.method !== 'POST') return json(res, 405, { error: 'Use POST.' });

      // Browsers that ran the JS get JSON back; a no-JS form post gets sent
      // back to the page with ?sent=1 so the person still sees a thank-you.
      const wantsJson = req.headers['x-requested-with'] === 'fetch';
      const site = LEAD_ORIGINS[0] || '';
      // More than one page posts here now, so a form may name the page to
      // come back to. Set once the body is parsed, and only ever to a path
      // on our own site: accepting a full URL here would be an open redirect
      // for anyone able to craft a form post.
      let landing = '/consult/';
      const fail = (code, msg) => wantsJson
        ? json(res, code, { ok: false, error: msg })
        : (res.writeHead(303, { Location: site + landing + '?error=1' }), res.end());

      const a = attempts('lead:' + ip);
      if (a.n >= 12) return fail(429, 'Too many submissions from this connection. Try again shortly.');
      a.n++;

      let fields;
      try {
        const raw = await readBody(req, 20000);
        fields = Object.fromEntries(new URLSearchParams(raw));
      } catch (e) { return fail(400, 'That submission was too large.'); }

      if (/^\/(?!\/)[A-Za-z0-9/_-]*$/.test(fields['return'] || '')) landing = fields['return'];
      const back = site + landing + '?sent=1';

      // Honeypot: real people never fill this in.
      if ((fields['website-url'] || '').trim()) {
        if (wantsJson) return json(res, 200, { ok: true });      // let the bot think it worked
        res.writeHead(303, { Location: back }); return res.end();
      }

      const lead = LEADS.normalise(fields);
      const problem = LEADS.problemWith(lead);
      if (problem) return fail(400, problem);

      let saved;
      try {
        saved = LEADS.save(lead, { ip, ua: req.headers['user-agent'] || '', ref: req.headers.referer || '' });
      } catch (e) {
        console.error('LEAD SAVE FAILED', e);           // never silently swallow a lead
        return fail(500, "We couldn't save that. Please call or email us instead.");
      }
      console.log('LEAD', saved.id, saved.name, saved.email || saved.phone, '|', saved.topic);
      // After the write, never before: a notification problem must not cost
      // us the lead. announce() swallows its own failures.
      try { NOTIFY.announce(saved); } catch (e) { console.error('NOTIFY threw', e); }
      if (wantsJson) return json(res, 200, { ok: true, id: saved.id });
      res.writeHead(303, { Location: back });
      return res.end();
    }

    // Giveaway nominations from jrnee.ai/giveaway/. Same plumbing as /lead,
    // but a separate store: a nomination is not a sales lead and must never
    // land on the Leads screen.
    if (u.pathname === '/nominate') {
      const origin = req.headers.origin || '';
      if (LEAD_ORIGINS.includes(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
      }
      if (req.method === 'OPTIONS') {
        res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Requested-With');
        res.setHeader('Access-Control-Max-Age', '86400');
        return send(res, 204, 'text/plain', '');
      }
      if (req.method !== 'POST') return json(res, 405, { error: 'Use POST.' });

      const wantsJson = req.headers['x-requested-with'] === 'fetch';
      const site = LEAD_ORIGINS[0] || '';
      const fail = (code, msg) => wantsJson
        ? json(res, code, { ok: false, error: msg })
        : (res.writeHead(303, { Location: site + '/giveaway/?error=' + encodeURIComponent(msg) }), res.end());

      // A nomination is one per family, not a form someone hammers.
      const a = attempts('nom:' + ip);
      if (a.n >= 8) return fail(429, 'That is a lot of nominations from one connection. Try again a little later.');
      a.n++;

      let fields;
      try {
        const raw = await readBody(req, 20000);
        fields = Object.fromEntries(new URLSearchParams(raw));
      } catch (e) { return fail(400, 'That nomination was too long.'); }

      if ((fields['website-url'] || '').trim()) {           // honeypot
        if (wantsJson) return json(res, 200, { ok: true });
        res.writeHead(303, { Location: site + '/giveaway/?sent=1' }); return res.end();
      }

      const nom = NOMS.normalise(fields);
      const problem = NOMS.problemWith(nom);
      if (problem) return fail(400, problem);

      let saved;
      try {
        saved = NOMS.save(nom, { ip, ua: req.headers['user-agent'] || '', ref: req.headers.referer || '' });
      } catch (e) {
        console.error('NOMINATION SAVE FAILED', e);      // never silently lose one
        return fail(500, "We couldn't save that. Please try again, or email joel@jrnee.ai.");
      }
      console.log('NOMINATION', saved.id, saved.name, '->', saved.family);
      // After the write, never before. A notification problem must not cost
      // us the nomination.
      try {
        NOTIFY.sms(`New Spurs giveaway nomination: ${saved.family}` +
                   (saved.area ? ` (${saved.area})` : '') + ` — from ${saved.name}`);
      } catch (e) { console.error('NOTIFY threw', e); }
      if (wantsJson) return json(res, 200, { ok: true, id: saved.id });
      res.writeHead(303, { Location: site + '/giveaway/?sent=1' });
      return res.end();
    }

    /* ---- Netlify tells us a form was submitted ---------------------------
       Unauthenticated by necessity — Netlify has no session with us — so the
       JWS signature is the whole of the security here, and an unsigned or
       badly signed call is dropped without a word. Every accepted call can
       spend money on SMS, so it is also rate limited per client, on top of
       the daily cap inside alerts.js.
       Set the same secret as NETLIFY_HOOK_SECRET in Render and as the JWS
       secret on each site's outgoing webhook. */
    if (u.pathname.startsWith('/api/hook/netlify/') && req.method === 'POST') {
      const cid = u.pathname.slice('/api/hook/netlify/'.length);
      const c = CLIENTS.find(x => x.id === cid);
      const raw = await readBody(req, 200000);
      if (!c) { console.error('HOOK unknown client', cid); return json(res, 404, { error: 'Unknown.' }); }
      if (!hookAllowed(cid)) { console.error('HOOK rate limited', cid); return json(res, 429, { error: 'Slow down.' }); }
      if (!NETLIFY_HOOK_SECRET) { console.error('HOOK arrived but NETLIFY_HOOK_SECRET is not set'); return json(res, 503, { error: 'Not configured.' }); }
      if (!verifyNetlifyHook(req.headers['x-webhook-signature'], raw)) {
        console.error('HOOK bad signature for', cid);
        return json(res, 401, { error: 'Bad signature.' });
      }
      let lead;
      try { lead = leadFromNetlifyHook(JSON.parse(raw)); }
      catch (e) { console.error('HOOK unreadable body', e.message); return json(res, 400, { error: 'Bad body.' }); }

      // Answer Netlify immediately. A slow Twilio call must not make Netlify
      // think the hook failed and retry it, which would text people twice.
      json(res, 200, { ok: true });
      ALERTS.notifyNewLead(c, lead, (text, to) => NOTIFY.sms(text, to))
        .then(r => console.log('ALERT', cid, JSON.stringify(r)))
        .catch(e => console.error('ALERT threw', cid, e.message));
      return;
    }

    /* ---- somebody replied to one of our texts ---------------------------
       Twilio already stops delivering to a number that replies STOP, so this
       changes nothing about what the carrier does. It records the opt-out on
       our side so the client's own screen explains why that number is quiet,
       instead of looking like the feature is broken. */
    if (u.pathname === '/api/hook/twilio' && req.method === 'POST') {
      const raw = await readBody(req, 20000);
      if (!verifyTwilioHook(req, raw)) { console.error('TWILIO hook bad signature'); return json(res, 401, { error: 'Bad signature.' }); }
      const p = new URLSearchParams(raw);
      const from = ALERTS.toE164(p.get('From'));
      const word = String(p.get('Body') || '').trim().toUpperCase();
      if (from) {
        if (/^(STOP|STOPALL|UNSUBSCRIBE|CANCEL|END|QUIT)$/.test(word)) {
          console.log('TWILIO opt-out', ALERTS.mask(from), 'rows:', ALERTS.markStopped(from, true));
        } else if (/^(START|UNSTOP|YES)$/.test(word)) {
          console.log('TWILIO opt-in', ALERTS.mask(from), 'rows:', ALERTS.markStopped(from, false));
        }
      }
      // Twilio sends its own compliance reply; ours would be a second text.
      res.writeHead(204, { 'Content-Type': 'text/xml' });
      return res.end();
    }

    if (u.pathname === '/login' && req.method === 'POST') {
      const a = attempts(ip);
      if (a.n >= 10) return html(res, 429, loginPage('Too many attempts. Try again in 15 minutes.'));
      const b = new URLSearchParams(await readBody(req));
      const role = roleForPassword(b.get('password') || '');
      if (role) {
        tries.delete(ip);
        res.writeHead(303, {
          'Set-Cookie': `jh=${makeSession(role)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_HOURS * 3600}`,
          Location: '/'
        });
        return res.end();
      }
      a.n++;
      await sleep(700);
      return html(res, 401, loginPage('That password isn&rsquo;t right.'));
    }

    if (u.pathname === '/logout') {
      res.writeHead(303, { 'Set-Cookie': 'jh=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0', Location: '/' });
      return res.end();
    }

    const role = sessionRole(cookies(req).jh);
    if (!role) {
      if (u.pathname.startsWith('/api/')) return json(res, 401, { error: 'unauthorized' });
      return html(res, 200, loginPage(ADMIN_PASSWORD ? '' : 'ADMIN_PASSWORD is not set on the server yet.'));
    }
    const isAdmin = role === 'admin';
    const isRep = role.startsWith('r:');
    const ownId = isAdmin ? null : role.slice(2);
    const ownRep = isRep ? REPS.find(r => r.id === ownId) : null;

    if (u.pathname === '/' || u.pathname === '/index.html') {
      let hub;
      if (isAdmin) hub = { role: 'admin' };
      else if (isRep) hub = { role: 'rep', id: ownId, name: ownRep ? ownRep.name : '' };
      else {
        const own = CLIENTS.find(c => c.id === ownId);
        hub = { role: 'client', id: ownId, name: own ? own.name : '' };
      }
      return html(res, 200, APP.replace('__HUB__', JSON.stringify(hub).replace(/</g, '\u003c')));
    }

    /* ---------- commissions ---------- */
    // A rep sees their own board and nothing else; JRNEE sees every rep.
    if (u.pathname === '/api/deals') {
      if (!isAdmin && !isRep) return json(res, 403, { error: 'Not allowed.' });

      if (req.method === 'POST') {
        const b = JSON.parse(await readBody(req) || '{}');
        const act = String(b.action || 'create');

        // Who the deal belongs to. A rep can only ever act on their own.
        const target = act === 'create'
          ? (isRep ? ownId : String(b.repId || ''))
          : (DEALS.get(String(b.id || '')) || {}).repId;
        if (!target) return json(res, 404, { error: 'No deal with that id.' });
        if (!REPS.some(r => r.id === target)) return json(res, 400, { error: 'Unknown rep.' });
        if (isRep && target !== ownId) return json(res, 403, { error: 'Not allowed.' });

        if (act === 'create') {
          const deal = DEALS.normalise(b);
          const bad = DEALS.problemWith(deal);
          if (bad) return json(res, 400, { error: bad });
          const rec = DEALS.create(target, deal);
          console.log('DEAL new', rec.id, target, '|', rec.business);
          return json(res, 200, { ok: true, deal: rec });
        }

        if (act === 'edit') {
          const deal = DEALS.normalise(b);
          const bad = DEALS.problemWith(deal);
          if (bad) return json(res, 400, { error: bad });
          const rec = DEALS.edit(String(b.id), deal);
          if (!rec) return json(res, 404, { error: 'No deal with that id.' });
          if (rec.locked) return json(res, 409, { error: 'That one is already closed, so it can no longer be edited.' });
          return json(res, 200, { ok: true, deal: rec });
        }

        // Everything below decides what someone gets paid, so it is JRNEE's alone.
        if (!isAdmin) return json(res, 403, { error: 'Only JRNEE can do that.' });

        if (act === 'stage') {
          const rec = DEALS.setStage(String(b.id), String(b.stage || ''), { closedAt: b.closedAt, reason: b.reason });
          if (!rec) return json(res, 404, { error: 'No deal with that id, or an unknown stage.' });
          console.log('DEAL', rec.stage, rec.id, rec.repId, '|', rec.business);
          return json(res, 200, { ok: true, deal: rec });
        }
        if (act === 'ended') {
          const rec = DEALS.setEnded(String(b.id), b.endedAt === null ? null : b.endedAt);
          if (!rec) return json(res, 404, { error: 'That deal is not closed.' });
          return json(res, 200, { ok: true, deal: rec });
        }
        if (act === 'delete') {
          return json(res, 200, { ok: DEALS.remove(String(b.id)) });
        }
        return json(res, 400, { error: 'Unknown action.' });
      }

      const now = new Date();
      if (isRep) {
        const s = DEALS.summary(ownRep, DEALS.list(ownId), now);
        return json(res, 200, { rep: { id: ownId, name: ownRep.name }, ...s });
      }
      const all = DEALS.list();
      return json(res, 200, {
        reps: REPS.map(r => ({
          id: r.id, name: r.name, initials: r.initials || '',
          hasPassword: !!REP_PW[r.id],
          ...DEALS.summary(r, all.filter(d => d.repId === r.id), now)
        })),
        orphans: all.filter(d => !REPS.some(r => r.id === d.repId)).length
      });
    }

    // A rep's whole hub is the board above. Nothing else here is theirs.
    if (isRep) {
      if (u.pathname.startsWith('/api/')) return json(res, 403, { error: 'Not allowed.' });
      return send(res, 404, 'text/plain', 'Not found');
    }

    /* ---- text alerts, owned by the client ------------------------------
       Every route here acts on the signed-in client's own file and nowhere
       else: an admin viewing a client's dashboard reads but does not change,
       because the opt-in has to be the client's own act for the carrier
       registration to mean anything. */
    if (u.pathname === '/api/alerts' && req.method === 'GET') {
      const cid = isAdmin ? (u.searchParams.get('client') || '') : ownId;
      if (!cid || !CLIENTS.some(c => c.id === cid)) return json(res, 400, { error: 'No client.' });
      return json(res, 200, ALERTS.publicState(cid, NOTIFY.twilioReady()));
    }

    if (u.pathname === '/api/alerts/add' && req.method === 'POST') {
      if (!ownId) return json(res, 403, { error: 'Sign in as the client to add a number.' });
      if (!NOTIFY.twilioReady()) return json(res, 503, { error: 'Text alerts are not switched on yet.' });
      const b = JSON.parse(await readBody(req) || '{}');
      const phone = ALERTS.toE164(b.phone);
      if (!phone) return json(res, 400, { error: 'That does not look like a mobile number.' });
      if (!ALERTS.maySendCode(phone)) return json(res, 429, { error: 'Too many codes for that number. Try again in an hour.' });

      const added = ALERTS.addRecipient(ownId, phone, b.label);
      if (added.error) return json(res, 400, { error: added.error });
      const code = ALERTS.startVerify(ownId, phone);
      try {
        await NOTIFY.sms(`${code} is your code to turn on JRNEE lead alerts. Reply STOP to opt out.`, phone);
        ALERTS.noteCodeSent(phone);
      } catch (e) {
        ALERTS.removeRecipient(ownId, added.recipient.id);   // do not leave a dead row behind
        console.error('ALERT code send failed', e.message);
        return json(res, 502, { error: 'Could not text that number. Check it and try again.' });
      }
      return json(res, 200, { ok: true, id: added.recipient.id, masked: ALERTS.mask(phone) });
    }

    if (u.pathname === '/api/alerts/verify' && req.method === 'POST') {
      if (!ownId) return json(res, 403, { error: 'Not allowed.' });
      const b = JSON.parse(await readBody(req) || '{}');
      const phone = ALERTS.toE164(b.phone);
      if (!phone) return json(res, 400, { error: 'No number.' });
      const r = ALERTS.checkCode(ownId, phone, b.code);
      if (!r.ok) return json(res, 400, { error: r.reason });
      ALERTS.markVerified(ownId, phone);
      return json(res, 200, { ok: true });
    }

    if (u.pathname === '/api/alerts/remove' && req.method === 'POST') {
      if (!ownId) return json(res, 403, { error: 'Not allowed.' });
      const b = JSON.parse(await readBody(req) || '{}');
      return json(res, 200, { ok: ALERTS.removeRecipient(ownId, String(b.id || '')) });
    }

    if (u.pathname === '/api/alerts/toggle' && req.method === 'POST') {
      if (!ownId) return json(res, 403, { error: 'Not allowed.' });
      const b = JSON.parse(await readBody(req) || '{}');
      ALERTS.setEnabled(ownId, !!b.on);
      return json(res, 200, ALERTS.publicState(ownId, NOTIFY.twilioReady()));
    }

    if (u.pathname === '/api/push/key') {
      return json(res, 200, { key: NOTIFY.publicKey() || null });
    }

    if (u.pathname === '/api/push/subscribe' && req.method === 'POST') {
      if (!isAdmin) return json(res, 403, { error: 'Not allowed.' });
      const b = JSON.parse(await readBody(req) || '{}');
      if (!b.endpoint) return json(res, 400, { error: 'No endpoint.' });
      const id = NOTIFY.saveSub(b);
      console.log('PUSH subscribed', id);
      return json(res, 200, { ok: true, id });
    }

    if (u.pathname === '/api/push/test' && req.method === 'POST') {
      if (!isAdmin) return json(res, 403, { error: 'Not allowed.' });
      const push = await NOTIFY.pushAll();
      let sms = null;
      try { sms = await NOTIFY.sms('JRNEE Hub test alert — notifications are working.'); }
      catch (e) { sms = { error: e.message }; }
      return json(res, 200, { push, sms });
    }

    if (u.pathname === '/api/push/status') {
      if (!isAdmin) return json(res, 403, { error: 'Not allowed.' });
      return json(res, 200, {
        vapid: !!NOTIFY.publicKey(),
        subscriptions: NOTIFY.listSubs().length,
        twilio: !!(process.env.TWILIO_SID && process.env.TWILIO_TOKEN &&
                   process.env.TWILIO_FROM && process.env.ALERT_SMS_TO)
      });
    }

    if (u.pathname === '/api/leads') {
      if (!isAdmin) return json(res, 403, { error: 'Not allowed.' });
      if (req.method === 'POST') {
        const b = JSON.parse(await readBody(req) || '{}');
        const rec = LEADS.setStatus(String(b.id || ''), String(b.status || ''));
        if (!rec) return json(res, 404, { error: 'No lead with that id.' });
        return json(res, 200, { ok: true, lead: rec });
      }
      return json(res, 200, { leads: LEADS.list(200) });
    }

    if (u.pathname === '/api/nominations') {
      if (!isAdmin) return json(res, 403, { error: 'Not allowed.' });
      if (req.method === 'POST') {
        const b = JSON.parse(await readBody(req) || '{}');
        const rec = NOMS.setStatus(String(b.id || ''), String(b.status || ''));
        if (!rec) return json(res, 404, { error: 'No nomination with that id, or an unknown status.' });
        return json(res, 200, { ok: true, nomination: rec });
      }
      return json(res, 200, { nominations: NOMS.list(500) });
    }

    /* Form exports. Admin only: these carry staff personal details. */
    if (u.pathname === '/api/forms' || u.pathname === '/api/forms.csv') {
      if (!isAdmin) return json(res, 403, { error: 'Not allowed.' });
      const cid = String(u.searchParams.get('client') || '');
      const c = CLIENTS.find(x => x.id === cid);
      if (!c) return json(res, 404, { error: 'No client with that id.' });
      if (!c.netlifySiteId) return json(res, 400, { error: `${c.name} has no Netlify site connected, so there are no form submissions to export.` });

      let groups;
      try { groups = await cached('f:' + c.id, () => formGroups(c.netlifySiteId), u.searchParams.has('refresh')); }
      catch (e) { return json(res, 502, { error: e.message }); }

      if (u.pathname === '/api/forms.csv') {
        const want = String(u.searchParams.get('form') || '');
        const g = groups.find(x => x.name === want);
        if (!g) return json(res, 404, { error: 'No form by that name on this site.' });
        const slug = s => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        const name = `${slug(c.name)}-${slug(g.name)}-${ymd(new Date())}.csv`;
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="${name}"`,
          'Cache-Control': 'no-store'
        });
        return res.end(toCsv(g.fields, g.rows));
      }

      return json(res, 200, {
        client: publicClient(c),
        // the picker opens on the card form when there is one
        suggested: (groups.find(g => looksLikeCards(g.name)) || groups[0] || {}).name || '',
        forms: groups
      });
    }

    if (u.pathname === '/api/clients') {
      if (!isAdmin) return json(res, 403, { error: 'Not allowed.' });
      const fresh = u.searchParams.has('refresh');
      const list = await Promise.all(SITE_CLIENTS.map(c => cached('s:' + c.id, () => summary(c), fresh)));
      return json(res, 200, {
        clients: SITE_CLIENTS.map((c, i) => { const { recent, ...rest } = list[i]; return { ...publicClient(c), ...rest }; }),
        config: { google: !!SA, netlify: !!NETLIFY_TOKEN || !!Object.keys(GHL_TOKENS).length, ask: ASK.hasModel(), serviceAccount: SA ? SA.client_email : null }
      });
    }

    if (u.pathname === '/api/dashboard') {
      if (!isAdmin) return json(res, 403, { error: 'Not allowed.' });
      const fresh = u.searchParams.has('refresh');
      const list = await Promise.all(SITE_CLIENTS.map(c => cached('s:' + c.id, () => summary(c), fresh)));
      const clients = SITE_CLIENTS.map((c, i) => ({ ...publicClient(c), ...list[i] }));
      return json(res, 200, {
        ...buildDashboard(clients),
        generated: new Date().toISOString(),
        config: { google: !!SA, netlify: !!NETLIFY_TOKEN || !!Object.keys(GHL_TOKENS).length, ask: ASK.hasModel(), serviceAccount: SA ? SA.client_email : null }
      });
    }

    /* ---------- ask jrnee ---------- */
    if (u.pathname === '/api/ask' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req) || '{}');
      const cid = isAdmin ? body.client : ownId;
      if (!cid) return json(res, 400, { error: 'Which client?' });
      if (!isAdmin && body.client && body.client !== ownId) return json(res, 403, { error: 'Not allowed.' });

      const rep = await askTarget(cid, body.report, body.days);
      if (!rep) return json(res, 404, { error: 'That report no longer exists.' });
      if (!isAdmin && rep.status !== 'published') return json(res, 403, { error: 'Not allowed.' });

      const question = String(body.question || '').trim().slice(0, 600);
      if (!question) return json(res, 400, { error: 'Ask a question first.' });

      const prior = (ASK.getThread(cid, rep.id) || {}).entries || [];
      const a = await ASK.answer(question, rep, prior, cid);
      const entry = { at: new Date().toISOString(), section: String(body.section || '').slice(0, 40),
        question, answer: a.text, routed: !!a.routed, flagged: !!a.flagged,
        reason: a.reason || null, engine: a.engine || 'rules',
        askedBy: isAdmin ? 'jrnee (preview)' : 'client', seen: isAdmin };
      try { ASK.appendAsk(cid, rep.id, entry, rep.liveTitle || (rep.period && rep.period.label)); }
      catch (e) { /* a failed transcript must never block the answer */ }
      return json(res, 200, { answer: a.text, routed: !!a.routed, flagged: !!a.flagged });
    }

    if (u.pathname === '/api/ask/suggestions') {
      const cid = isAdmin ? u.searchParams.get('c') : ownId;
      const rep = await askTarget(cid, u.searchParams.get('report'), u.searchParams.get('days'));
      if (!rep) return json(res, 404, { error: 'Not found.' });
      if (!isAdmin && rep.status !== 'published') return json(res, 403, { error: 'Not allowed.' });
      return json(res, 200, { suggestions: ASK.suggestions(u.searchParams.get('section'), rep) });
    }

    if (u.pathname === '/api/ask/health') {
      if (!isAdmin) return json(res, 403, { error: 'Not allowed.' });
      return json(res, 200, await ASK.health());
    }

    if (u.pathname === '/api/asks') {
      if (!isAdmin) return json(res, 403, { error: 'Not allowed.' });
      const threads = ASK.listThreads().map(t => {
        const c = CLIENTS.find(x => x.id === t.clientId);
        return { ...t, clientName: c ? c.name : t.clientId, initials: c ? c.initials : '??' };
      });
      return json(res, 200, { threads });
    }

    if (u.pathname === '/api/asks/thread') {
      if (!isAdmin) return json(res, 403, { error: 'Not allowed.' });
      const cid = u.searchParams.get('c'), rid = u.searchParams.get('report');
      const t = ASK.getThread(cid, rid);
      if (!t) return json(res, 404, { error: 'No questions on that report yet.' });
      if (u.searchParams.get('seen') === '1') ASK.markSeen(cid, rid);
      const c = CLIENTS.find(x => x.id === cid);
      return json(res, 200, { ...t, clientName: c ? c.name : cid });
    }

    /* ---------- invoices (admin only) ---------- */
    if (u.pathname.startsWith('/api/invoice')) {
      if (!isAdmin) return json(res, 403, { error: 'Not allowed.' });

      if (u.pathname === '/api/invoices') {
        const month = u.searchParams.get('month') || INVOICES.currentMonth();
        let rows;
        try { rows = INVOICES.listMonth(CLIENTS, month); }
        catch (e) { return json(res, 400, { error: e.message }); }
        return json(res, 200, {
          month,
          monthLabel: INVOICES.monthParts(month).label,
          currentMonth: INVOICES.currentMonth(),
          months: INVOICES.knownMonths(),
          nextNumber: INVOICES.peekNumber(),
          from: INVOICES.FROM,
          rows
        });
      }

      if (u.pathname === '/api/invoice/item') {
        const inv = INVOICES.getInvoice(u.searchParams.get('c'), u.searchParams.get('month'));
        if (!inv) return json(res, 404, { error: 'That invoice has not been generated yet.' });
        return json(res, 200, inv);
      }

      if (u.pathname === '/api/invoice/pdf') {
        const inv = INVOICES.getInvoice(u.searchParams.get('c'), u.searchParams.get('month'));
        if (!inv) return json(res, 404, { error: 'That invoice has not been generated yet.' });
        let pdf;
        try { pdf = INVOICE_PDF.invoicePdf(inv); }
        catch (e) { return json(res, 500, { error: 'Could not build the PDF: ' + e.message }); }
        const name = INVOICE_PDF.fileName(inv);
        res.writeHead(200, {
          'Content-Type': 'application/pdf',
          'Content-Length': pdf.length,
          'Content-Disposition': `attachment; filename="${name.replace(/"/g, '')}"; ` +
            `filename*=UTF-8''${encodeURIComponent(name)}`,
          'Cache-Control': 'no-store'
        });
        return res.end(pdf);
      }

      if (u.pathname === '/api/invoice/ledger') {
        return json(res, 200, { invoices: INVOICES.listAll() });
      }

      if (req.method === 'POST') {
        const body = JSON.parse(await readBody(req) || '{}');
        const month = body.month || INVOICES.currentMonth();

        if (u.pathname === '/api/invoice/create') {
          const c = CLIENTS.find(x => x.id === body.client);
          if (!c) return json(res, 404, { error: 'Unknown client.' });
          try {
            const r = INVOICES.build(c, month, { rebuild: !!body.rebuild });
            return json(res, 200, { invoice: r.invoice, created: r.created });
          } catch (e) { return json(res, 400, { error: e.message }); }
        }

        if (u.pathname === '/api/invoice/create-all') {
          try { return json(res, 200, INVOICES.buildAll(CLIENTS, month, { rebuild: !!body.rebuild })); }
          catch (e) { return json(res, 400, { error: e.message }); }
        }

        if (u.pathname === '/api/invoice/lines') {
          try {
            const inv = INVOICES.setLines(body.client, month, body.lines);
            if (!inv) return json(res, 404, { error: 'That invoice has not been generated yet.' });
            return json(res, 200, { invoice: inv });
          } catch (e) { return json(res, 400, { error: e.message }); }
        }

        if (u.pathname === '/api/invoice/status') {
          const inv = INVOICES.setStatus(body.client, month, body.status);
          if (!inv) return json(res, 404, { error: 'Not found.' });
          return json(res, 200, { ok: true, status: inv.status });
        }

        if (u.pathname === '/api/invoice/delete') {
          return json(res, 200, { ok: INVOICES.deleteInvoice(body.client, month) });
        }
      }
    }

    /* ---------- reports ---------- */
    if (u.pathname === '/api/reports') {
      const asked = u.searchParams.get('c');
      if (!isAdmin && asked && asked !== ownId) return json(res, 403, { error: 'Not allowed.' });
      const id = isAdmin ? asked : ownId;
      if (!id) return json(res, 400, { error: 'Which client?' });
      return json(res, 200, { reports: REPORTS.listReports(id, !isAdmin) });
    }

    if (u.pathname === '/api/report/item') {
      const cid = isAdmin ? u.searchParams.get('c') : ownId;
      if (!isAdmin && cid !== ownId) return json(res, 403, { error: 'Not allowed.' });
      const rep = REPORTS.getReport(cid, u.searchParams.get('id'));
      if (!rep) return json(res, 404, { error: 'That report no longer exists.' });
      if (!isAdmin && rep.status !== 'published') return json(res, 403, { error: 'Not allowed.' });
      return json(res, 200, rep);
    }

    if (u.pathname.startsWith('/api/report/') && req.method === 'POST') {
      if (!isAdmin) return json(res, 403, { error: 'Not allowed.' });
      const body = JSON.parse(await readBody(req) || '{}');

      if (u.pathname === '/api/report/prepare') {
        const c = CLIENTS.find(x => x.id === body.client);
        if (!c) return json(res, 404, { error: 'Unknown client.' });
        let period;
        try { period = REPORTS.resolvePeriod(body.period, body.start, body.end); }
        catch (e) { return json(res, 400, { error: e.message }); }
        const numbers = await REPORTS.gatherNumbers(c, period, reportIO(c));
        const n = REPORTS.buildNarrative(numbers, period);
        return json(res, 200, {
          id: REPORTS.newId(), clientId: c.id, status: 'draft',
          client: publicClient(c), period, numbers,
          content: { headline:n.headline, summary:n.summary, groups:[], moved:n.moved, room:n.room,
                     next:n.suggested, highlights:n.highlights, keywords:n.keywords },
          work: '', plans: '', suggested: n.suggested,
          createdAt: new Date().toISOString(), publishedAt: null
        });
      }

      if (u.pathname === '/api/report/group') {
        return json(res, 200, { groups: REPORTS.groupWork(body.work) });
      }

      if (u.pathname === '/api/report/save' || u.pathname === '/api/report/publish') {
        const rep = body.report;
        if (!rep || !rep.id || !CLIENTS.some(x => x.id === rep.clientId)) return json(res, 400, { error: 'Bad report.' });
        if (u.pathname === '/api/report/publish') {
          rep.status = 'published';
          rep.publishedAt = rep.publishedAt || new Date().toISOString();
        }
        rep.savedAt = new Date().toISOString();
        REPORTS.saveReport(rep);
        return json(res, 200, { ok: true, id: rep.id, status: rep.status });
      }

      if (u.pathname === '/api/report/unpublish') {
        const rep = REPORTS.getReport(body.client, body.id);
        if (!rep) return json(res, 404, { error: 'Not found.' });
        rep.status = 'draft';
        REPORTS.saveReport(rep);
        return json(res, 200, { ok: true });
      }

      if (u.pathname === '/api/report/delete') {
        return json(res, 200, { ok: REPORTS.deleteReport(body.client, body.id) });
      }
    }

    if (u.pathname === '/api/report') {
      let id = u.searchParams.get('c');
      if (!isAdmin) {
        if (id && id !== ownId) return json(res, 403, { error: 'Not allowed.' });   // a client can only ever see their own report
        id = ownId;
      }
      const c = CLIENTS.find(x => x.id === id);
      if (!c) return json(res, 404, { error: 'That client isn’t in clients.json.' });
      const n = parseDays(u.searchParams.get('days'));
      const r = await cached(`r:${c.id}:${n}`, () => buildReport(c, n), u.searchParams.has('refresh'));
      let brief = null;
      /* The brief is prose about where things stand, and it leans on
         cur-vs-prev. On All time the prior window is outside what Google
         keeps, so prev comes back near zero and the brief would announce
         growth that is really missing data. Use the 28-day figures, which
         are nearly always already cached; if they are not, leave the card
         out rather than print something untrue. */
      const briefSrc = isAll(n) ? cachePeek(`r:${c.id}:28`) : r;
      if (briefSrc) { try { brief = liveBrief(c, briefSrc, isAll(n) ? 28 : n); } catch (e) { brief = null; } }
      return json(res, 200, { ...r, brief });
    }

    send(res, 404, 'text/plain', 'Not found');
  } catch (e) {
    console.error(e);
    json(res, 500, { error: 'Something went wrong on the server.' });
  }
}).listen(PORT, () => console.log('JRNEE Hub listening on ' + PORT));
