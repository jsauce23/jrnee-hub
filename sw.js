/* JRNEE Hub service worker — notifications only, no offline caching.
   The push arrives with no payload on purpose (see notify.js), so this
   fetches the lead itself and builds the notification from real data. */

self.addEventListener('install', e => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

/* Two kinds of device subscribe to this worker: JRNEE's own, which care
   about jrnee.ai's lead inbox, and a client's, which care only about their
   own website. Whichever endpoint answers is the one this device is entitled
   to, because both are scoped by the session cookie the browser sends. */
async function newestLead() {
  // A client's own lead first; /api/leads is admin-only and 403s for them.
  try {
    const r = await fetch('/api/alerts/latest', { credentials: 'same-origin' });
    if (r.ok) {
      const d = await r.json();
      if (d.lead) return { lead: d.lead, who: d.client };
    }
  } catch (e) { /* fall through */ }
  try {
    const r = await fetch('/api/leads', { credentials: 'same-origin' });
    if (!r.ok) return null;
    const d = await r.json();
    const lead = (d.leads || []).find(l => l.status !== 'done');
    return lead ? { lead, who: null } : null;
  } catch (e) { return null; }
}

self.addEventListener('push', event => {
  event.waitUntil((async () => {
    const got = await newestLead();
    const lead = got && got.lead;
    // Falls back to a plain nudge if the session has expired — better to say
    // "something came in" than to stay silent.
    const title = lead ? `New lead — ${lead.name || 'someone'}` : 'New lead';
    const bits = lead
      ? [got.who, lead.company,
         lead.topic || (lead.message || lead.details || '').slice(0, 70),
         lead.phone || lead.email].filter(Boolean)
      : ['Open the hub to see it'];
    await self.registration.showNotification(title, {
      body: bits.join('\n'),
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      tag: lead && lead.id ? 'lead-' + lead.id : 'lead',   // one lead, one notification
      renotify: true,
      requireInteraction: true,                  // stays until it's dealt with
      data: { url: got && got.who ? '/#/' : '/#/leads' }
    });
  })());
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/#/leads';
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) {
      if (c.url.includes(self.location.origin)) { await c.focus(); return c.navigate(url).catch(() => {}); }
    }
    return self.clients.openWindow(url);
  })());
});
