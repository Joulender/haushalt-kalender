// Offline-Unterstützung: zuerst Netzwerk, sonst Cache. Dateien unter lib/ zuerst aus dem Cache.
const CACHE = 'hk-v80';
const SHELL = ['./', 'index.html', 'style.css', 'theme.js', 'i18n.js', 'config.js', 'db.js', 'holidays.js', 'app.js', 'sync.js', 'sb.js', 'gm.js', 'extras.js', 'mcp.js', 'extras.css', 'datenschutz.html', 'lib/leaflet.js', 'lib/leaflet.css', 'lib/world.json', 'manifest.webmanifest', 'icons/icon.svg', 'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL.map(u => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE && k !== 'hk-remind').map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  // Nur Seitenaufrufe bekommen ersatzweise die Startseite, nie fehlende Skripte, Bilder oder Daten
  const fromCache = () => caches.match(req, { ignoreSearch: true }).then(r => r || (req.mode === 'navigate' ? caches.match('index.html') : undefined));
  // Bibliotheken und Länderdaten ändern sich nur mit neuer Cache-Version: direkt aus dem Speicher
  if (new URL(req.url).pathname.includes('/lib/')) {
    // Die Kartenbibliothek wird erst beim ersten Öffnen der Karte geladen und dann gespeichert
    e.respondWith(caches.match(req, { ignoreSearch: true }).then(r => r || fetch(req).then(res => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
      return res;
    })));
    return;
  }
  const net = fetch(req).then(res => {
    if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
    return res;
  });
  // Bei schlechtem Netz nach 4 Sekunden auf die gespeicherte Version ausweichen
  const timeout = new Promise(r => setTimeout(r, 4000));
  e.respondWith(
    Promise.race([net, timeout])
      .then(res => res || fromCache().then(r => r || net))
      .catch(() => fromCache())
  );
});

// Tipp auf eine Erinnerung: die offene App holen und den Eintrag zeigen, sonst die App damit starten
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const d = e.notification.data || {};
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(cs => {
    const c = cs.find(x => 'focus' in x);
    if (c) { c.postMessage({ type: 'hk-open', ...d }); return c.focus(); }
    const q = new URLSearchParams({ open: d.noteId || '', e: d.eid || '', p: d.pid || '' });
    return self.clients.openWindow(`./?${q}`);
  }));
});

// Erinnerung per Push: Die Nachricht ist leer. Woran erinnert wird, hat die App im Cache „hk-remind“ abgelegt.
self.addEventListener('push', e => { e.waitUntil(remindPush()); });
async function remindPush() {
  const c = await caches.open('hk-remind'), now = Date.now();
  let shownAny = false, fallback = null;
  for (const req of await c.keys()) {
    const d = await (await c.match(req))?.json().catch(() => null);
    if (!d) continue;
    fallback = fallback || d.fallback;
    let changed = false;
    for (const it of d.items || []) {
      if (it.at > now + 90000 || now > it.until || d.shown?.[it.key]) continue;
      await self.registration.showNotification(it.title, { body: it.body, tag: it.key, data: it.data, icon: 'icons/icon-192.png', badge: 'icons/icon-192.png' });
      (d.shown ||= {})[it.key] = now;
      changed = shownAny = true;
    }
    if (changed) await c.put(req, new Response(JSON.stringify(d), { headers: { 'Content-Type': 'application/json' } }));
  }
  // Safari verlangt zu jeder Push-Nachricht eine Mitteilung
  if (!shownAny && !(await self.registration.getNotifications()).length) {
    const [t, b] = fallback || ['Erinnerung', 'Öffne die App, um sie zu sehen.'];
    await self.registration.showNotification(t, { body: b, tag: 'hk-push', icon: 'icons/icon-192.png' });
  }
}
