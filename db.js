'use strict';
// Lokale Datenbank (IndexedDB). Alle Daten bleiben auf dem Gerät.
const DB_NAME = 'haushalt-kalender';
const DB_VERSION = 1;
let dbPromise;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore('profiles', { keyPath: 'id' });
      const notes = db.createObjectStore('notes', { keyPath: 'id' });
      notes.createIndex('profile', 'profileId');
      const entries = db.createObjectStore('entries', { keyPath: 'id' });
      entries.createIndex('profile', 'profileId');
      const diary = db.createObjectStore('diary', { keyPath: 'id' });
      diary.createIndex('profile', 'profileId');
      const media = db.createObjectStore('media', { keyPath: 'id' });
      media.createIndex('profile', 'profileId');
      media.createIndex('profileDate', ['profileId', 'date']);
    };
    req.onsuccess = () => {
      const db = req.result;
      // Schließt der Browser die Verbindung, beim nächsten Zugriff neu öffnen
      db.onclose = () => { dbPromise = null; };
      db.onversionchange = () => { db.close(); dbPromise = null; };
      resolve(db);
    };
    req.onerror = () => { dbPromise = null; reject(req.error); };
  });
  return dbPromise;
}

// Transaktion öffnen. Ist die gemerkte Verbindung schon zu (kommt auf iPhones vor), einmal neu verbinden.
async function openTx(stores, mode) {
  try { return (await openDB()).transaction(stores, mode); }
  catch (err) {
    if (err?.name !== 'InvalidStateError') throw err;
    dbPromise = null;
    return (await openDB()).transaction(stores, mode);
  }
}

// Anderen Tabs Bescheid geben, dass sich etwas geändert hat (sync.js lädt dort neu)
const tabChan = typeof BroadcastChannel === 'function' ? new BroadcastChannel('hk-tabs') : null;
const tellTabs = () => { try { tabChan?.postMessage(1); } catch { /* egal */ } };

function tx(store, mode, fn) {
  return openTx(store, mode).then(t => new Promise((resolve, reject) => {
    const s = t.objectStore(store);
    let out;
    const r = fn(s);
    if (r) r.onsuccess = () => { out = r.result; };
    t.oncomplete = () => { if (mode === 'readwrite') tellTabs(); resolve(out); };
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}

const DB = {
  all: store => tx(store, 'readonly', s => s.getAll()),
  get: (store, id) => tx(store, 'readonly', s => s.get(id)),
  byProfile: (store, pid) => tx(store, 'readonly', s => s.index('profile').getAll(pid)),
  keysByProfile: (store, pid) => tx(store, 'readonly', s => s.index('profile').getAllKeys(pid)),
  mediaFor: (pid, date) => tx('media', 'readonly', s => s.index('profileDate').getAll([pid, date])),
  put: (store, obj) => tx(store, 'readwrite', s => s.put(obj)),
  del: (store, id) => tx(store, 'readwrite', s => s.delete(id)),
  // Ersetzt alle Daten eines Profils in EINER Transaktion: entweder alles oder nichts.
  replaceProfileData: (pid, data = {}) => openTx(['notes', 'entries', 'diary', 'media'], 'readwrite').then(t => new Promise((resolve, reject) => {
    const stores = ['notes', 'entries', 'diary', 'media'];
    for (const st of stores) {
      const s = t.objectStore(st);
      const r = s.index('profile').getAllKeys(pid);
      r.onsuccess = () => {
        r.result.forEach(k => s.delete(k));
        (data[st] || []).forEach(o => s.put(o));
      };
    }
    t.oncomplete = () => { tellTabs(); resolve(); };
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  })),
  snapshotProfile: async pid => {
    const [notes, entries, diary, media] = await Promise.all(['notes', 'entries', 'diary', 'media'].map(st => DB.byProfile(st, pid)));
    return { notes, entries, diary, media };
  },
  bulk: (store, { put = [], del = [] }) => tx(store, 'readwrite', s => {
    put.forEach(o => s.put(o));
    del.forEach(k => s.delete(k));
  }),
};
