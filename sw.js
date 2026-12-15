// Offline-Unterstützung: zuerst Netzwerk, sonst Cache. Dateien unter lib/ zuerst aus dem Cache.
const CACHE = 'hk-v61';
const SHELL = ['./', 'index.html', 'style.css', 'theme.js', 'i18n.js', 'config.js', 'db.js', 'holidays.js', 'app.js', 'sync.js', 'sb.js', 'gm.js', 'datenschutz.html', 'lib/leaflet.js', 'lib/leaflet.css', 'lib/world.json', 'manifest.webmanifest', 'icons/icon.svg', 'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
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
