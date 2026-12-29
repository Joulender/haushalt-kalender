'use strict';
// Gemeinsam: Gruppen mit einem geteilten Tagebuch und gemeinsamen Seiten (Server: die g_*-Funktionen in schema.sql).
// Abgleich beim Öffnen, jede Minute solange der Bereich offen ist, und beim Herunterziehen. Kein Echtzeit-Abgleich.
// Was hier auf dem Gerät liegt, ist nur ein Zwischenspeicher (eigene IndexedDB „hk-gemeinsam“): Lesen geht offline,
// Beiträge, Reaktionen und Seiten warten in einer Warteschlange, bis wieder Internet da ist.

const GM_MAX = 200 * 1048576;
const GM_REC_MAX = 180;
const GM_EMOJI = ['❤️', '😂', '😮', '😢', '👍', '🙏'];
const GM_PICK = ['🏖️', '🎉', '🍕', '⚽', '🎄', '📚', '💼', '🏠', '❤️', '✈️', '🎸', '🌱'];
const GM = { pid: null, st: null, gid: null, sec: store.get('hk.gmSec', 'groups') === 'friends' ? 'friends' : 'groups', tab: 'diary', err: '', lastSync: 0, urls: [], fresh: new Set(), rec: null, dirty: false };

/* ---------- Speicher auf dem Gerät ---------- */

let gmDbP = null;
function gmDb() {
  if (!gmDbP) gmDbP = new Promise((res, rej) => {
    const r = indexedDB.open('hk-gemeinsam', 1);
    r.onupgradeneeded = () => { r.result.createObjectStore('state'); r.result.createObjectStore('blobs'); };
    r.onsuccess = () => { r.result.onclose = () => { gmDbP = null; }; r.result.onversionchange = () => { r.result.close(); gmDbP = null; }; res(r.result); };
    r.onerror = () => { gmDbP = null; rej(r.error); };
  });
  return gmDbP;
}
const gmTx = (name, mode, fn) => gmDb().then(db => new Promise((res, rej) => {
  let t;
  try { t = db.transaction(name, mode); } catch (e) { gmDbP = null; throw e; }
  let out;
  const r = fn(t.objectStore(name));
  if (r) r.onsuccess = () => { out = r.result; };
  t.oncomplete = () => res(out);
  t.onerror = () => rej(t.error);
  t.onabort = () => rej(t.error);
}));
const gmGet = (name, k) => gmTx(name, 'readonly', s => s.get(k));
const gmPut = (name, k, v) => gmTx(name, 'readwrite', s => s.put(v, k));
const gmDel = (name, k) => gmTx(name, 'readwrite', s => s.delete(k));

const gmBadgeKey = pid => `hk.gm.badge.${pid}`;
// Stumm geschaltete Gruppen gelten nur auf diesem Gerät: keine Glocke, keine Zahl am Reiter
const gmMuteKey = pid => `hk.gm.mute.${pid}`;
// Einträge: Gruppen-ID (für immer) oder { gid, until } (bis zu diesem Zeitpunkt)
const gmMuteUntil = (gid, pid = GM.pid || S.profile?.id) => {
  if (!pid) return 0;
  const e = store.get(gmMuteKey(pid), []).find(x => (x?.gid || x) === gid);
  const u = !e ? 0 : typeof e === 'string' ? Infinity : e.until;
  return u > Date.now() ? u : 0;
};
const gmMuted = (gid, pid) => !!gmMuteUntil(gid, pid);
// ms: Dauer (Infinity = immer), 0 = aufheben
function gmSetMute(gid, ms) {
  const on = !!ms;
  const pid = GM.pid, l = store.get(gmMuteKey(pid), []).filter(x => (x?.gid || x) !== gid && (typeof x === 'string' || x.until > Date.now()));
  if (on) l.push(ms === Infinity ? gid : { gid, until: Date.now() + ms });
  store.set(gmMuteKey(pid), l);
  if (on) {
    const b = store.get(bellKey(pid), null);
    if (b?.items) { b.items = b.items.filter(x => !(x.kind === 'gposts' && x.gid === gid)); store.set(bellKey(pid), b); if (typeof updateBell === 'function') updateBell(); }
  }
  gmBadgeSave();
  gmRefresh();
}
const gmEmpty = () => ({ since: null, groups: {}, posts: {}, pages: {}, queue: [], seen: {}, init: {}, dels: {} });

async function gmLoad(pid) {
  if (GM.pid === pid && GM.st) return GM.st;
  // Ein Lesefehler ist nicht dasselbe wie „leer“: Sonst würde Ungesendetes überschrieben
  const st = await gmGet('state', pid);
  GM.pid = pid;
  GM.st = { ...gmEmpty(), ...(st || {}) };
  GM.gid = null;
  return GM.st;
}
const gmSave = () => (GM.pid && GM.st ? gmPut('state', GM.pid, GM.st).catch(e => console.warn(e)) : Promise.resolve());

// Abmelden oder Profil löschen: Zwischenspeicher dieses Profils entfernen (auf dem Server bleibt alles)
async function gmWipe(pid) {
  const st = await gmGet('state', pid).catch(() => null);
  for (const p of Object.values(st?.posts || {})) for (const m of p.media || []) await gmDel('blobs', `${p.group}/${m.id}`).catch(() => {});
  await gmDel('state', pid).catch(() => {});
  await gmDel('state', `gk:${pid}`).catch(() => {});
  if (GK.pid === pid) Object.assign(GK, { pid: null, me: null, keys: {}, ok: null, okAt: 0 });
  store.del(gmBadgeKey(pid));
  store.del(gmMuteKey(pid));
  if (GM.pid === pid) { GM.pid = null; GM.st = null; GM.gid = null; }
}

/* ---------- Ende-zu-Ende-Verschlüsselung für Gruppen ---------- */
// Jedes Gerät hat ein eigenes Schlüsselpaar (ECDH P-256). Der private Schlüssel ist nicht exportierbar und bleibt in der IndexedDB dieses Geräts.
// Pro Gruppe gibt es einen zufälligen Gruppenschlüssel (AES-GCM) in Versionen. Ein Gerät, das ihn hat, verpackt ihn für jedes Gerät
// der anderen Mitglieder einzeln (ECDH + HKDF). Wird jemand entfernt oder verlässt die Gruppe, erzeugt der Ersteller eine neue Version.
// Verschlüsselt werden Beitragstexte, Titel und Text der Seiten, Fotos und Sprachmemos. Name, Mitglieder, Tage, Reaktionen und Dateigrößen nicht.
const GK_PRE = 'hke1:';
const GK_MAGIC = [0x48, 0x4b, 0x47, 0x31]; // „HKG1“
const GK = { pid: null, me: null, keys: {}, ok: null, okAt: 0 }; // keys[gid][ver] = CryptoKey; ok: Server kennt die Verschlüsselung (null = unbekannt)

async function gkLoad(pid) {
  if (GK.pid === pid) return GK;
  const r = await gmGet('state', `gk:${pid}`);
  Object.assign(GK, { pid, me: r?.me || null, keys: r?.keys || {}, ok: r?.ok ?? null, okAt: r?.okAt || 0, told: null });
  return GK;
}
const gkSave = () => (GK.pid ? gmPut('state', `gk:${GK.pid}`, { me: GK.me, keys: GK.keys, ok: GK.ok, okAt: GK.okAt }).catch(e => console.warn(e)) : Promise.resolve());
const gkIsEnc = s => typeof s === 'string' && s.startsWith(GK_PRE);
const gkOn = gid => (gmGroup(gid)?.e2e || 0) > 0;
const gkCan = () => GK.pid === GM.pid && GK.ok === true;

// Dieses Gerät: Schlüsselpaar erzeugen und beim Server anmelden (nur der öffentliche Teil geht hin)
async function gkDevice(pid) {
  await gkLoad(pid);
  for (let i = 0; i < 2; i++) {
    if (!GK.me) {
      const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
      const j = await crypto.subtle.exportKey('jwk', kp.publicKey);
      GK.me = { dev: uid(), priv: kp.privateKey, pub: { kty: 'EC', crv: 'P-256', x: j.x, y: j.y }, reg: false };
      await gkSave();
    }
    // Einmal je App-Start melden: Wurde das Gerät zwischendurch abgemeldet, kennt der Server es sonst nicht mehr
    if (GK.me.reg && GK.told === GK.me.dev) return GK.me;
    const r = await sbRpc(pid, 'dk_put', { p_device: GK.me.dev, p_pub: GK.me.pub });
    if (r?.error === 'taken') { GK.me = null; continue; }
    if (r?.error) throw new CloudError(T('Die Verschlüsselung ließ sich auf diesem Gerät nicht einrichten.'), 400);
    GK.me.reg = true;
    GK.told = GK.me.dev;
    await gkSave();
    return GK.me;
  }
  throw new CloudError(T('Die Verschlüsselung ließ sich auf diesem Gerät nicht einrichten.'), 400);
}

async function gkKek(pubJwk, info) {
  const pub = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: pubJwk.x, y: pubJwk.y, ext: true }, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const bits = await crypto.subtle.deriveBits({ name: 'ECDH', public: pub }, GK.me.priv, 256);
  const hk = await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: textBytes(info) }, hk, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
const gkInfo = (gid, ver, dev) => `hk-gruppe|${gid}|${ver}|${dev}`;
const gkJoin = (...parts) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out; };

async function gkWrap(gid, ver, key, user, dev, pub) {
  // Ein kaputter Geräteschlüssel darf die Verteilung an alle anderen nicht aufhalten: dieses Gerät geht leer aus
  try { return await gkWrap1(gid, ver, key, user, dev, pub); } catch (e) { if (dev === GK.me?.dev) throw e; console.warn(e); return { user, device: dev, wrapped: '' }; }
}
async function gkWrap1(gid, ver, key, user, dev, pub) {
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', key));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await gkKek(pub, gkInfo(gid, ver, dev)), raw));
  return { user, device: dev, wrapped: bytesToB64(gkJoin(iv, ct)) };
}
async function gkUnwrap(gid, ver, wrapped, byPub) {
  const b = b64ToBytes(wrapped);
  const raw = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b.subarray(0, 12) }, await gkKek(byPub, gkInfo(gid, ver, GK.me.dev)), b.subarray(12));
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', true, ['encrypt', 'decrypt']);
}

// Aktuelle Version des Gruppenschlüssels auf diesem Gerät (oder null)
const gkCur = gid => { const v = gmGroup(gid)?.e2e || 0; return v && GK.keys[gid]?.[v] ? { ver: v, key: GK.keys[gid][v] } : null; };

async function gkSeal(gid, text) {
  if (!text) return text;
  const k = gkCur(gid);
  if (!k) throw gkWait(gid);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: textBytes(gid) }, k.key, textBytes(text)));
  return `${GK_PRE}${k.ver}:${bytesToB64(gkJoin(iv, ct))}`;
}
// Klartext bleibt Klartext; null, wenn der Schlüssel fehlt oder der Text nicht passt
async function gkOpen(gid, s) {
  if (!gkIsEnc(s)) return s;
  const m = /^hke1:(\d+):(.+)$/s.exec(s);
  const key = m && GK.keys[gid]?.[m[1]];
  if (!key) return null;
  try {
    const b = b64ToBytes(m[2]);
    return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b.subarray(0, 12), additionalData: textBytes(gid) }, key, b.subarray(12)));
  } catch (e) { console.warn(e); return null; }
}
async function gkSealBlob(gid, blob) {
  const k = gkCur(gid);
  if (!k) throw gkWait(gid);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ver = new Uint8Array(4); new DataView(ver.buffer).setUint32(0, k.ver);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: textBytes(gid) }, k.key, new Uint8Array(await blob.arrayBuffer())));
  return new Blob([gkJoin(new Uint8Array(GK_MAGIC), ver, iv, ct)], { type: 'application/octet-stream' });
}
// Datei vom Server: verschlüsselt (HKG1) → entschlüsseln; sonst unverändert. null, wenn der Schlüssel fehlt.
async function gkOpenBlob(gid, blob, mime) {
  const b = new Uint8Array(await blob.arrayBuffer());
  if (b.length < 32 || !GK_MAGIC.every((x, i) => b[i] === x)) return blob;
  const key = GK.keys[gid]?.[new DataView(b.buffer, b.byteOffset + 4, 4).getUint32(0)];
  if (!key) return null;
  try {
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b.subarray(8, 20), additionalData: textBytes(gid) }, key, b.subarray(20));
    return new Blob([pt], { type: mime || '' });
  } catch (e) { console.warn(e); return null; }
}
// Senden wartet auf den Schlüssel: die Warteschlange hält an, der Abgleich läuft weiter
function gkWait(gid, serverSaysOn = false) {
  const g = gmGroup(gid);
  if (serverSaysOn && g) g.e2e = Math.max(g.e2e || 0, 1);
  const e = new CloudError(T('In „{g}“ fehlt diesem Gerät noch der Schlüssel. Er kommt, sobald ein anderes Mitglied die App offen hat. Dann wird gesendet.', { g: g?.name || '' }), 0);
  e.wait = true;
  return e;
}

// Abgleich der Schlüssel: eigene holen, fehlende für andere Geräte verpacken, nach dem Entfernen erneuern
async function gkSync(pid) {
  await gkLoad(pid);
  if (GK.ok === false && Date.now() - GK.okAt < 6 * 3600e3) return;
  let r, me0;
  try {
    const me = me0 = await gkDevice(pid);
    r = await sbRpc(pid, 'g_keys', { p_device: me.dev });
  } catch (e) {
    // Server ohne Verschlüsselung (Migration noch nicht eingespielt): später noch einmal nachsehen
    if (e instanceof CloudError && (e.status === 404 || e.status === 400)) { GK.ok = false; GK.okAt = Date.now(); await gkSave(); return; }
    throw e;
  }
  GK.ok = true; GK.okAt = Date.now();
  for (const k of r?.mine || []) {
    if (GK.keys[k.group]?.[k.ver]) continue;
    try { (GK.keys[k.group] ||= {})[k.ver] = await gkUnwrap(k.group, k.ver, k.wrapped, k.by_pub); } catch (e) {
      // Unbrauchbar: wegwerfen, damit ein anderes Mitglied ihn neu verpacken kann
      console.warn('Gruppenschlüssel passt nicht', e);
      await sbRpc(pid, 'g_key_drop', { p_group: k.group, p_ver: k.ver, p_device: me0.dev }).catch(() => {});
    }
  }
  for (const g of r?.groups || []) {
    if (!g.ver) continue;
    const mine = GK.keys[g.id] || {};
    const loc = gmGroup(g.id);
    if (loc) loc.e2e = Math.max(loc.e2e || 0, g.ver);
    // Jemand mit dem aktuellen Schlüssel ist nicht mehr dabei: neue Version (nur der Ersteller)
    if (g.stale && mine[g.ver] && loc && gmOwner(loc)) { await gkNewVer(pid, g.id, g.ver, g.devices).catch(e => console.warn(e)); continue; }
    const vers = Object.keys(mine).map(Number).filter(v => v <= g.ver);
    for (const v of vers) {
      const rows = [];
      // Mitglieder ohne ältere Beiträge bekommen erst die Schlüssel ab ihrem Beitritt (d.from)
      for (const d of g.devices || []) if (!(d.vers || []).includes(v) && v >= (d.from || 1)) rows.push(await gkWrap(g.id, v, mine[v], d.user, d.device, d.pub));
      if (rows.length) await sbRpc(pid, 'g_key_put', { p_group: g.id, p_ver: v, p_new: false, p_by: GK.me.dev, p_rows: rows }).catch(e => console.warn(e));
    }
  }
  await gkSave();
}

// Neue Version des Gruppenschlüssels: einschalten (cur = 0) oder erneuern
async function gkNewVer(pid, gid, cur, devices) {
  const me = await gkDevice(pid);
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  const ver = cur + 1, rows = [];
  for (const d of devices || []) rows.push(await gkWrap(gid, ver, key, d.user, d.device, d.pub));
  if (!(devices || []).some(d => d.device === me.dev)) rows.push(await gkWrap(gid, ver, key, acct(pid).uid, me.dev, me.pub));
  const r = await sbRpc(pid, 'g_key_put', { p_group: gid, p_ver: ver, p_new: true, p_by: me.dev, p_rows: rows });
  if (r?.error) return false;
  (GK.keys[gid] ||= {})[ver] = key;
  const g = gmGroup(gid);
  if (g) g.e2e = ver;
  await gkSave();
  return true;
}

// Verschlüsselung für eine Gruppe einschalten (Ersteller). Bisherige Beiträge bleiben, wie sie sind.
async function gkTurnOn(pid, gid) {
  await gkLoad(pid);
  await gkDevice(pid);
  const r = await sbRpc(pid, 'g_keys', { p_device: GK.me.dev });
  const g = (r?.groups || []).find(x => x.id === gid);
  if (!g) return false;
  if (g.ver) { await gkSync(pid); return true; }
  return gkNewVer(pid, gid, 0, g.devices);
}

// Nach dem Abgleich: verschlüsselte Texte öffnen. Ohne Schlüssel bleiben sie gesperrt (locked) und werden später erneut versucht.
async function gkOpenAll() {
  const st = GM.st;
  if (!st) return;
  const open = async (o, f) => {
    if (gkIsEnc(o[f])) { o.enc = { ...(o.enc || {}), [f]: o[f] }; o[f] = ''; }
    const c = o.enc?.[f];
    if (c === undefined) return;
    const t = await gkOpen(o.group, c);
    if (t === null) { o.locked = true; return; }
    o[f] = t;
    delete o.enc[f];
  };
  for (const o of [...Object.values(st.posts), ...Object.values(st.pages)]) {
    if (o.pending) continue;
    await open(o, 'text');
    if ('title' in o) await open(o, 'title');
    if (o.enc && !Object.keys(o.enc).length) { delete o.enc; delete o.locked; }
  }
}

/* ---------- Hilfen ---------- */

const gmMe = () => acct(GM.pid)?.uid || null;
const gmGroup = id => GM.st?.groups[id] || null;
const gmGroups = () => Object.values(GM.st?.groups || {}).filter(g => g.status === 'accepted' && !g.hidden).sort((a, b) => (gmLastAt(b) - gmLastAt(a)) || a.name.localeCompare(b.name, 'de'));
const gmInvites = () => Object.values(GM.st?.groups || {}).filter(g => g.status === 'pending' && !g.hidden);
const gmPosts = gid => Object.values(GM.st?.posts || {}).filter(p => p.group === gid && !p.hidden);
const gmPages = gid => Object.values(GM.st?.pages || {}).filter(p => p.group === gid && !p.deleted && !p.hidden).sort((a, b) => (gmAt(b.updated_at) - gmAt(a.updated_at)) || a.title.localeCompare(b.title, 'de'));
const gmAt = s => Date.parse(s) || 0;
const gmLastAt = g => Math.max(gmAt(g.created_at), ...gmPosts(g.id).map(p => gmAt(p.created_at)));
const gmOwner = g => g && g.owner === gmMe();
const gmMember = (g, uid) => (g?.members || []).find(m => m.uid === uid) || null;
const gmName = (g, uid, fallback = '') => (uid === gmMe() ? T('Du') : gmMember(g, uid)?.name || fallback || T('Gelöschtes Konto'));
const gmColor = c => (COLORS.some(x => x[0] === c) ? colorOf(c) : 'var(--muted)');
const gmIsNew = p => p.author !== gmMe() && !p.pending && gmAt(p.created_at) > (GM.st.seen[p.group] || 0);
const gmNewCount = gid => gmPosts(gid).filter(gmIsNew).length;
const gmMB = b => (b > 0 && b < 104858 ? `< ${(0.1).toLocaleString(LOC())}` : (b / 1048576).toLocaleString(LOC(), { maximumFractionDigits: b < 10485760 ? 1 : 0 }));
const gmTime = s => new Date(s).toLocaleTimeString(LOC(), { hour: '2-digit', minute: '2-digit' });
// Uhrzeit nur, wenn der Beitrag am selben Tag geschrieben wurde; sonst „nachgetragen am …“
const gmWhen = p => (iso(new Date(p.created_at)) === p.day ? gmTime(p.created_at) : T('nachgetragen am {d}', { d: fmt(iso(new Date(p.created_at)), { day: 'numeric', month: 'short' }) }));
const gmPath = (gid, id) => `${gid}/${id}`;
const gmAvatar = (g, size = '') => `<span class="gm-av ${size}" style="--c:${gmColor(g.color)}" aria-hidden="true">${g.emoji ? esc(g.emoji) : esc((g.name || '?').slice(0, 1).toUpperCase())}</span>`;
const gmOnline = () => navigator.onLine;

// Zahl am Reiter und offene Einladungen, ohne den Zwischenspeicher laden zu müssen (Glocke, Reiterleiste)
function gmBadgeSave() {
  if (!GM.pid || !GM.st) return;
  const inv = gmInvites().map(g => ({ id: g.id, name: g.name, emoji: g.emoji, color: g.color, owner_name: g.owner_name, invited_at: g.invited_at }));
  const n = gmGroups().filter(g => !gmMuted(g.id)).reduce((s, g) => s + gmNewCount(g.id), 0);
  store.set(gmBadgeKey(GM.pid), { inv, n });
  // Läuft eine Stummschaltung ab, Anzeige zu diesem Zeitpunkt auffrischen
  clearTimeout(GM.muteT);
  const next = Math.min(...gmGroups().map(g => gmMuteUntil(g.id)).filter(u => u && u !== Infinity));
  if (next < Infinity) GM.muteT = setTimeout(() => { gmBadgeSave(); gmRefresh(); if (typeof gmTabBadge === 'function') gmTabBadge(); }, Math.min(2 ** 31 - 1, next - Date.now() + 500));
}
const gmBadge = (pid = S.profile?.id) => (pid && acct(pid) ? store.get(gmBadgeKey(pid), { inv: [], n: 0 }) : { inv: [], n: 0 });
const gmInviteList = pid => gmBadge(pid).inv;
function gmTabBadge() {
  const tab = $('.tab[data-tab="shared"]');
  if (!tab) return;
  const b = gmBadge(), n = b.n + b.inv.length;
  tab.querySelector('.tab-n')?.remove();
  if (n) tab.insertAdjacentHTML('beforeend', `<b class="tab-n" aria-hidden="true">${n > 99 ? '99+' : n}</b>`);
  tab.setAttribute('aria-label', n ? T('Gemeinsam, {n} neu', { n }) : T('Gemeinsam'));
}

/* ---------- Server ---------- */

async function gmStorage(pid, method, path, blob) {
  const p = path.split('/').map(encodeURIComponent).join('/');
  for (let i = 0; i < 2; i++) {
    const tok = await sbToken(pid);
    const res = await sbFetch(method === 'GET' ? `/storage/v1/object/authenticated/gmedia/${p}` : `/storage/v1/object/gmedia/${p}`, {
      method,
      headers: { Authorization: `Bearer ${tok}`, ...(blob ? { 'Content-Type': blob.type || 'application/octet-stream', 'x-upsert': 'true' } : {}) },
      ...(blob ? { body: blob } : {}),
    });
    if (res.status === 401 && i === 0) { patchAcct(pid, { exp: 0 }); continue; }
    if ((method === 'GET' || method === 'DELETE') && (res.status === 404 || res.status === 400)) return null;
    if (!res.ok) throw new CloudError(sbErrText(res.status), res.status);
    return method === 'GET' ? await res.blob() : true;
  }
  throw new CloudError(sbErrText(401), 401);
}

// Dateien aus dem Speicher löschen und danach beim Server abmelden (gibt den Platz frei)
async function gmFilesGone(pid, gid, paths) {
  if (!paths?.length) return;
  const done = [];
  for (const p of paths) { try { await gmStorage(pid, 'DELETE', p); done.push(p); } catch (e) { console.warn(e); } await gmDel('blobs', p).catch(() => {}); }
  if (done.length) await sbRpc(pid, 'g_files_gone', { p_group: gid, p_paths: done }).catch(e => console.warn(e));
}

let gmSyncing = null, gmSyncPid = null;
async function gmSync(pid = S.profile?.id, { loud = false } = {}) {
  if (!pid || !acct(pid) || acct(pid).needLogin) return false;
  // Läuft noch der Abgleich eines anderen Profils: abwarten, dann selbst abgleichen
  while (gmSyncing && gmSyncPid !== pid) await gmSyncing.catch(() => {});
  if (gmSyncing) return gmSyncing;
  const run = (async () => {
    const st = await gmLoad(pid);
    if (!gmOnline()) { GM.err = sbErrText(0); return false; }
    try {
      await gkLoad(pid);
      // Neue Fotos oder Sprachmemos erst senden, wenn klar ist, ob die Gruppe inzwischen verschlüsselt ist
      const later = st.queue.some(o => o.type === 'post' && !gkOn(o.gid) && (o.media || []).some(m => !m.up));
      let wait = later || await gmFlush(pid);
      // Löschungen, deren Rückgängig-Zeit abgelaufen ist, während die App zu war
      for (const [k, d] of Object.entries(st.dels)) if (Date.now() - d.at > 12000) await gmDoDel(pid, k);
      const known = Object.keys(st.init).filter(id => st.groups[id]?.status === 'accepted');
      const r = await sbRpc(pid, 'g_sync', { p_since: st.since, p_known: known });
      if (GM.pid !== pid || GM.st !== st) return false;
      const open = gmApply(pid, r, new Set(known));
      st.since = r.now;
      // Darf ich jetzt auch ältere Beiträge sehen, einmal alles aus dieser Gruppe holen
      if (open.length) {
        const k2 = Object.keys(st.init).filter(id => st.groups[id]?.status === 'accepted' && !open.includes(id));
        const r2 = await sbRpc(pid, 'g_sync', { p_since: st.since, p_known: k2 });
        if (GM.pid !== pid || GM.st !== st) return false;
        gmApply(pid, r2, new Set([...k2, ...open]), new Set(open));
        st.since = r2.now;
      }
      // Schlüssel abgleichen, verschlüsselte Texte öffnen, und was auf einen Schlüssel gewartet hat, jetzt senden
      await gkSync(pid).catch(e => console.warn(e));
      await gkOpenAll();
      if (wait && GM.st === st) wait = await gmFlush(pid);
      GM.err = wait || '';
      GM.lastSync = Date.now();
      await gmSave();
      return true;
    } catch (e) {
      GM.err = e instanceof CloudError ? e.message : T('Der Abgleich ist fehlgeschlagen. Er wird später erneut versucht.');
      if (loud) toast(GM.err);
      return false;
    }
  })();
  gmSyncing = run;
  gmSyncPid = pid;
  try { return await run; } finally { gmSyncing = null; if (GM.pid === pid) { gmBadgeSave(); gmRefresh(); } }
}

// Ergebnis des Abgleichs einarbeiten und Neues für die Glocke sammeln
function gmApply(pid, r, known, silent = null) {
  const st = GM.st, me = acct(pid).uid, notes = [], open = [];
  const present = new Set();
  for (const g of r.groups || []) {
    present.add(g.id);
    const old = st.groups[g.id];
    if (g.deleted || !['pending', 'accepted'].includes(g.status)) {
      if (old?.status === 'accepted' && !old.byMe) {
        if (g.deleted && g.owner !== me) notes.push({ kind: 'gdeleted', key: `gd:${g.id}`, who: g.owner_name || '', title: old.name, at: Date.now() });
        else if (g.status === 'removed') notes.push({ kind: 'gremoved', key: `gr:${g.id}:${g.updated_at}`, who: g.owner_name || '', title: old.name, at: Date.now() });
      }
      gmDrop(g.id);
      continue;
    }
    // Jemand hat meine Einladung angenommen
    if (old && g.owner === me) for (const m of g.members || []) {
      const was = gmMember(old, m.uid);
      if (was?.status === 'pending' && m.status === 'accepted' && !gmMuted(g.id, pid)) notes.push({ kind: 'gjoined', key: `gj:${g.id}:${m.uid}:${m.joined_at}`, who: m.name, title: g.name, gid: g.id, at: Date.now() });
    }
    if (known.has(g.id) && gmMember(old, me)?.history === false && gmMember(g, me)?.history === true) open.push(g.id);
    st.groups[g.id] = { ...g, hidden: !!st.dels[`g:${g.id}`] || (old?.hidden && old.status === g.status ? old.hidden : false) };
    if (g.status === 'accepted' && !known.has(g.id)) {
      st.init[g.id] = true;
      // Was schon vor dem ersten Laden da war, gilt als gelesen
      if (!st.seen[g.id]) st.seen[g.id] = gmAt(r.now);
    }
  }
  for (const id of Object.keys(st.groups)) if (!present.has(id)) gmDrop(id);
  const added = new Map();
  for (const p of r.posts || []) {
    const loc = st.posts[p.id];
    if (p.deleted) { if (loc) gmDropPost(loc); continue; }
    if (loc?.pending || loc?.failed) continue; // eigene, noch nicht gesendete Änderung gilt, bis sie gesendet ist
    // Ein anderes Gerät hat Fotos aus dem Beitrag entfernt: Zwischenspeicher aufräumen
    if (loc) for (const m of loc.media || []) if (!(p.media || []).some(x => x.id === m.id)) gmDel('blobs', gmPath(p.group, m.id)).catch(() => {});
    st.posts[p.id] = { ...p, hidden: !!st.dels[`p:${p.id}`] || loc?.hidden || false };
    if (!loc && known.has(p.group) && p.author !== me && st.groups[p.group] && !silent?.has(p.group)) {
      const k = `${p.group}|${p.author}|${p.day}`;
      added.set(k, (added.get(k) || 0) + 1);
    }
  }
  for (const [k, n] of added) {
    const [gid, author, day] = k.split('|');
    const g = st.groups[gid];
    if (gmMuted(gid, pid)) continue;
    notes.push({ kind: 'gposts', key: `gp:${k}`, who: gmName(g, author), title: g.name, n, day, gid, bundle: true, at: Date.now() });
  }
  for (const p of r.pages || []) {
    const loc = st.pages[p.id];
    if (p.deleted) { delete st.pages[p.id]; continue; }
    if (st.queue.some(o => o.type === 'page' && o.id === p.id)) continue;
    st.pages[p.id] = { ...p, hidden: loc?.hidden || false };
  }
  gmNotify(pid, notes);
  return open;
}

function gmDrop(gid) {
  const st = GM.st;
  for (const p of Object.values(st.posts)) if (p.group === gid) gmDropPost(p);
  for (const p of Object.values(st.pages)) if (p.group === gid) delete st.pages[p.id];
  st.queue = st.queue.filter(o => o.gid !== gid);
  delete st.groups[gid];
  delete st.init[gid];
  delete st.seen[gid];
  if (GM.gid === gid) GM.gid = null;
}
function gmDropPost(p) {
  for (const m of p.media || []) gmDel('blobs', gmPath(p.group, m.id)).catch(() => {});
  delete GM.st.posts[p.id];
}

// Glocke: Beiträge gebündelt pro Person, Gruppe und Tag
function gmNotify(pid, list) {
  if (!list.length) return;
  const b = store.get(bellKey(pid), { seen: 0, items: [], keys: [] });
  if (!b.started) return; // erster Abgleich auf diesem Gerät: alte Ereignisse nicht melden
  const keys = new Set(b.keys || []);
  for (const n of list) {
    const i = n.bundle ? b.items.findIndex(x => x.key === n.key) : -1;
    if (i >= 0) { const x = b.items.splice(i, 1)[0]; n.n += x.at > b.seen ? x.n || 0 : 0; }
    else if (keys.has(n.key)) continue;
    b.items.unshift(n);
    keys.add(n.key);
  }
  b.items = b.items.sort((x, y) => y.at - x.at).slice(0, 30);
  b.keys = [...keys].slice(-300);
  store.set(bellKey(pid), b);
  if (typeof updateBell === 'function') updateBell();
}

/* ---------- Warteschlange ---------- */

function gmQueue(op) {
  const q = GM.st.queue;
  // Mehrere Änderungen an derselben Seite oder demselben Beitrag: nur die letzte senden (Stand davor bleibt die Basis)
  const i = q.findIndex(o => o.type === op.type && o.id === op.id && op.type !== 'react');
  if (i >= 0) q[i] = { ...q[i], ...op, base: q[i].base };
  else q.push(op);
}

// Neuere Fassung desselben Beitrags oder derselben Seite, die während des Sendens dazukam
const gmNewer = (st, op) => (op.type === 'react' ? null : st.queue.find(o => o !== op && o.type === op.type && o.id === op.id));
const gmNetErr = e => e instanceof CloudError && (e.status === 0 || e.status === 401 || e.status === 429 || e.status >= 500);
async function gmFlush(pid) {
  const st = GM.st;
  while (st.queue.length && GM.st === st) {
    const op = st.queue[0];
    try { await gmRun(pid, op); }
    catch (e) { if (e.wait) return e.message; if (gmNetErr(e)) throw e; console.warn(e); if (!gmNewer(st, op)) gmFail(op); }
    // Wurde während des Sendens weitergeschrieben, steht an dieser Stelle schon die neuere Fassung: die bleibt
    const i = st.queue.indexOf(op);
    if (i >= 0) st.queue.splice(i, 1);
    await gmSave();
  }
}

// Ein Auftrag scheitert dauerhaft (kein Netzfehler): sichtbar machen statt still verwerfen
function gmFail(op) {
  const st = GM.st;
  if (op.type === 'post' && st.posts[op.id]) { st.posts[op.id].pending = false; st.posts[op.id].failed = op; }
  else if (op.type === 'page' && st.pages[op.id]) { st.pages[op.id].pending = false; toast(T('Die Seite „{t}“ ließ sich nicht speichern. Öffne sie und versuch es noch einmal.', { t: op.title || T('Ohne Titel') })); }
}
async function gmRetry(id) {
  const p = GM.st.posts[id];
  if (!p?.failed) return;
  gmQueue(p.failed);
  delete p.failed;
  p.pending = true;
  await gmSave();
  gmRefresh();
  gmSync(S.profile.id, { loud: true });
}

async function gmRun(pid, op) {
  const st = GM.st;
  if (op.type === 'react') {
    await sbRpc(pid, 'g_react', { p_post: op.id, p_emoji: op.emoji, p_on: op.on });
    return;
  }
  if (op.type === 'post') {
    const post = st.posts[op.id];
    let full = false;
    const enc = gkOn(op.gid);
    if (enc && !gkCur(op.gid)) throw gkWait(op.gid);
    for (const m of op.media) {
      if (m.up) continue;
      const path = gmPath(op.gid, m.id);
      const blob = (await gmGet('blobs', path))?.blob;
      // Nie still ohne Foto oder Sprachmemo senden: Der Beitrag bleibt als „Nicht gesendet“ stehen
      if (!blob) throw new Error('Datei fehlt: ' + path);
      const up = blob && enc ? await gkSealBlob(op.gid, blob) : blob;
      const r = !full ? await sbRpc(pid, 'g_file_add', { p_group: op.gid, p_path: path, p_bytes: up.size }) : { error: 'gone' };
      if (r?.error) { if (r.error === 'full') full = true; m.drop = true; continue; }
      await gmStorage(pid, 'POST', path, up);
      m.up = true;
      await gmSave();
    }
    // Inzwischen gelöscht (und die Rückgängig-Zeit ist vorbei): nicht mehr senden
    const gone = () => !st.queue.includes(op) && !gmNewer(st, op);
    if (gone()) return;
    const media = op.media.filter(m => !m.drop).map(({ id, type, mime, duration, bytes }) => ({ id, type, mime, duration, bytes }));
    if (full) toast(T('Die Gruppe „{g}“ hat keinen Platz mehr. Der Beitrag wurde ohne einige Fotos oder Sprachmemos gesendet.', { g: gmGroup(op.gid)?.name || '' }));
    const r = await sbRpc(pid, 'g_post_put', { p_id: op.id, p_group: op.gid, p_day: op.day, p_text: enc ? await gkSeal(op.gid, op.text) : op.text, p_media: media });
    if (r?.error === 'e2e') {
      // Die Gruppe ist inzwischen verschlüsselt: auch schon hochgeladene Dateien noch einmal, diesmal verschlüsselt
      for (const m of op.media) m.up = false;
      throw gkWait(op.gid, true);
    }
    if (r?.error === 'gone') { if (post) gmDropPost(post); return; }
    if (r?.error) {
      // Text und Fotos behalten, der Beitrag steht als „Nicht gesendet“ da
      toast(T('Ein Beitrag in „{g}“ ließ sich nicht senden.', { g: gmGroup(op.gid)?.name || '' }));
      throw new Error(`g_post_put: ${r.error}`);
    }
    // Während des Sendens gelöscht: auf dem Server auch wieder entfernen
    if (gone()) { const d = await sbRpc(pid, 'g_post_delete', { p_id: op.id }); await gmFilesGone(pid, op.gid, d?.paths || []); return; }
    if (post) post.local = false;
    const newer = gmNewer(st, op);
    if (newer) for (const m of newer.media) { if (op.media.some(x => x.id === m.id && x.up)) m.up = true; }
    else if (post) { post.pending = false; post.media = media; }
    await gmFilesGone(pid, op.gid, r.gone);
    return;
  }
  if (op.type === 'page') {
    const enc = gkOn(op.gid);
    if (enc && !gkCur(op.gid)) throw gkWait(op.gid);
    for (let i = 0; i < 4; i++) {
      const r = await sbRpc(pid, 'g_page_put', { p_id: op.id, p_group: op.gid, p_title: enc ? await gkSeal(op.gid, op.title) : op.title, p_text: enc ? await gkSeal(op.gid, op.text) : op.text, p_rev: op.base.rev });
      if (r?.error === 'e2e') throw gkWait(op.gid, true);
      if (r?.conflict) {
        if (gmNewer(st, op)) return; // die neuere Fassung führt gleich selbst zusammen
        // Die Fassung vom Server kann verschlüsselt sein
        const rt = await gkOpen(op.gid, r.title), rx = await gkOpen(op.gid, r.text);
        if (rt === null || rx === null) throw gkWait(op.gid);
        r.title = rt; r.text = rx;
        // Jemand war schneller: eigene Änderungen auf seinen Stand übertragen
        const title = op.title !== op.base.title ? op.title : r.title;
        const text = mergeLines(op.base.text, op.text, r.text);
        op.base = { title: r.title, text: r.text, rev: r.rev };
        op.title = title;
        op.text = text;
        const pg = st.pages[op.id];
        if (pg) Object.assign(pg, { title, text, rev: r.rev });
        GM.merged = op.id;
        continue;
      }
      if (r?.error) {
        if (r.error === 'gone') { delete st.pages[op.id]; toast(T('Die Seite „{t}“ wurde inzwischen gelöscht.', { t: op.title })); return; }
        throw new Error(`g_page_put: ${r.error}`);
      }
      const pg = st.pages[op.id], newer = gmNewer(st, op);
      if (newer) { newer.base = { title: op.title, text: op.text, rev: r.rev }; if (pg) pg.rev = r.rev; }
      else if (pg) Object.assign(pg, { rev: r.rev, pending: false, title: op.title, text: op.text });
      return;
    }
    // Viermal war jemand schneller: Auftrag behalten, der nächste Abgleich versucht es wieder
    throw new CloudError(T('Der Abgleich ist fehlgeschlagen. Er wird später erneut versucht.'), 0);
  }
}

/* ---------- Ansicht ---------- */

function gmRefresh() {
  gmTabBadge();
  if (typeof updateBell === 'function') updateBell();
  if (S.screen !== 'app' || S.view !== 'shared') return;
  const el = $('#view');
  // Läuft gerade ein Sprachmemo oder wird getippt: nicht neu aufbauen
  if (!el || [...document.querySelectorAll('audio')].some(a => !a.paused)) { GM.dirty = true; return; }
  if (el.contains(document.activeElement) && document.activeElement.matches('input, textarea')) { GM.dirty = true; return; }
  renderGm(el);
  if (!modalLayer.hidden) gmModalRefresh?.();
}
let gmModalRefresh = null;

async function renderGm(el) {
  const pid = S.profile.id;
  GM.urls.forEach(u => URL.revokeObjectURL(u));
  GM.urls = [];
  GM.dirty = false;
  if (!hasAcct()) { el.innerHTML = gmNoAcctHTML(); return; }
  await gmLoad(pid);
  if (S.view !== 'shared' || S.profile?.id !== pid) return;
  const g = GM.gid && gmGroup(GM.gid);
  if (GM.gid && (!g || g.status !== 'accepted' || g.hidden)) GM.gid = null;
  if (!GM.gid && GM.sec === 'friends') {
    frFrom = 'gm';
    await friendsSync(pid).catch(() => {});
    if (S.view !== 'shared' || S.profile?.id !== pid) return;
  }
  const y = window.scrollY;
  el.innerHTML = GM.gid ? gmGroupHTML(g) : gmListHTML();
  if (!GM.gid && GM.sec === 'friends') friendsBind(el);
  window.scrollTo(0, y);
  const fs = $('#fab-slot');
  if (fs) fs.innerHTML = fabHTML();
  gmHydrate(el);
  $('#gm-pick', el)?.addEventListener('click', () => gmCal(GM.gid));
  const day = $('.gm-day', el);
  if (day) {
    // Wischen nach links oder rechts blättert zum nächsten oder vorigen Tag mit Beiträgen
    let sx = null, sy = null;
    day.addEventListener('touchstart', e => { sx = e.touches[0].clientX; sy = e.touches[0].clientY; }, { passive: true });
    day.addEventListener('touchend', e => {
      if (sx == null) return;
      const dx = e.changedTouches[0].clientX - sx, dy = e.changedTouches[0].clientY - sy;
      sx = null;
      if (Math.abs(dx) < 70 || Math.abs(dx) < Math.abs(dy) * 1.5 || e.target.closest('textarea, input, audio, .photos')) return;
      $(`.gm-dnav-in [data-action=gm-day]:${dx < 0 ? 'last' : 'first'}-child:not([disabled])`, el)?.click();
    }, { passive: true });
  }
  // Beim Öffnen abgleichen (höchstens alle 20 Sekunden)
  if (Date.now() - GM.lastSync > 20000 && !gmSyncing && gmOnline()) { GM.lastSync = Date.now(); gmSync(pid); }
}

function gmNoAcctHTML() {
  return `<section class="gm-intro empty-card">
    <span class="gm-intro-ic" aria-hidden="true">${ICON.people}</span>
    <h1>${T('Gemeinsam schreiben')}</h1>
    <p>${T('Hier führst du mit Freunden, Familie oder Kollegen ein gemeinsames Tagebuch: Jede Person schreibt eigene Beiträge mit Text, Fotos und Sprachmemos. Dazu kommen Seiten, die alle zusammen bearbeiten, zum Beispiel eine Packliste.')}</p>
    <p>${T('Dafür brauchst du ein Konto, denn die Beiträge laufen über den Server der App. Dein eigenes Tagebuch bleibt davon getrennt und privat.')}</p>
    ${sbReady() ? `<button class="btn primary" data-action="gm-acct">${T('Konto einrichten')}</button>` : `<p class="help">${T('Auf diesem Gerät ist kein Server eingerichtet.')}</p>`}
  </section>`;
}

function gmSyncLine() {
  const q = GM.st.queue.length;
  const off = !gmOnline();
  const parts = [];
  if (off) parts.push(T('Offline: Du siehst den letzten Stand.'));
  else if (GM.err) parts.push(GM.err);
  if (q) parts.push(T(q === 1 ? '1 Änderung wird gesendet, sobald du online bist.' : '{n} Änderungen werden gesendet, sobald du online bist.', { n: q }));
  const when = GM.lastSync && !off ? T('Abgeglichen um {t}', { t: new Date(GM.lastSync).toLocaleTimeString(LOC(), { hour: '2-digit', minute: '2-digit' }) }) : '';
  return `<p class="gm-sync ${off || GM.err ? 'warn' : ''}" role="status"><span>${esc([...parts, when].filter(Boolean).join(' '))}</span>${off ? '' : `<button type="button" class="btn link sm" data-action="gm-sync">${T('Jetzt abgleichen')}</button>`}</p>`;
}

function gmListHTML() {
  return `<div class="gm">
    <div class="gm-top">
      <h1 class="gm-h sr">${T('Gemeinsam')}</h1>
      ${gmSecHTML()}
      <span class="gm-topb">
        ${GM.sec === 'friends' ? `<button class="btn soft sm" data-action="fcat-manage">${T('Kategorien')}</button>` : `<button class="btn primary sm" data-action="gm-new">${ICON.plus}${T('Neue Gruppe')}</button>`}
      </span>
    </div>
    ${GM.sec === 'friends' ? `<section class="gm-friends" aria-label="${T('Freunde')}">${friendsBodyHTML()}</section>` : gmGroupsHTML()}
    ${gmSyncLine()}
  </div>`;
}

// Umschalter im Reiter „Gemeinsam“: Gruppen oder Freunde
// Offene Einladungen stehen als Zahl an „Gruppen“, damit man sie auch im Bereich Freunde sieht
function gmSecHTML() {
  const inv = gmInvites().length;
  return `<div class="seg gm-sec" role="group" aria-label="${T('Bereich')}">${[['groups', 'Gruppen'], ['friends', 'Freunde']].map(([k, t]) => `<button type="button" data-action="gm-sec" data-s="${k}" aria-pressed="${GM.sec === k}">${T(t)}${k === 'groups' && inv ? `<span class="gm-new" aria-hidden="true">${inv}</span><span class="sr">${esc(T(inv === 1 ? '1 Einladung' : '{n} Einladungen', { n: inv }))}</span>` : ''}</button>`).join('')}</div>`;
}

function gmGroupsHTML() {
  const inv = gmInvites(), groups = gmGroups();
  return `
    ${inv.length ? `<section class="gm-invs" aria-label="${T('Einladungen')}">${inv.map(g => `
      <div class="gm-inv">
        ${gmAvatar(g)}
        <p><b>${esc(g.owner_name || '')}</b> ${T('lädt dich in die Gruppe ein:')} „${esc(g.name)}“</p>
        ${gmPrivacy(true, g)}
        <div class="gm-inv-act">
          <button class="btn soft sm" data-action="gm-answer" data-id="${g.id}" data-a="0">${T('Ablehnen')}</button>
          <button class="btn primary sm" data-action="gm-answer" data-id="${g.id}" data-a="1">${T('Annehmen')}</button>
        </div>
      </div>`).join('')}</section>` : ''}
    ${groups.length ? `<ul class="gm-list">${groups.map(g => {
      const n = gmNewCount(g.id), mute = gmMuted(g.id);
      const who = (g.members || []).filter(m => m.status === 'accepted').map(m => (m.uid === gmMe() ? T('Du') : m.name)).join(', ');
      const inv = (g.members || []).filter(m => m.status === 'pending').length;
      return `<li><button class="gm-row" data-action="gm-open" data-id="${g.id}" aria-label="${esc(g.name)}${mute ? esc(T(', stumm geschaltet')) : ''}${n ? esc(T(', {n} neu', { n })) : ''}">
        ${gmAvatar(g)}
        <span class="gm-row-tx"><b>${esc(g.name)}</b><small>${mute ? `<span class="gm-muted">${ICON.bellOff}${T('stumm')}</span> ` : ''}${esc(who)}${inv ? esc(T(inv === 1 ? ' · 1 eingeladen' : ' · {n} eingeladen', { n: inv })) : ''}</small></span>
        ${n ? `<span class="gm-new${mute ? ' quiet' : ''}" aria-hidden="true">${n}</span>` : ''}
        <span class="gm-chev" aria-hidden="true">${ICON.right}</span>
      </button></li>`;
    }).join('')}</ul>` : `<section class="gm-empty empty-card">
      <span class="gm-intro-ic" aria-hidden="true">${ICON.people}</span>
      <p><b>${T('Noch keine Gruppe')}</b></p>
      <p>${T('Leg eine Gruppe an und lade Personen aus deiner Freundesliste ein. Dann schreibt ihr zusammen Tagebuch und sammelt Seiten, zum Beispiel für einen Urlaub.')}</p>
    </section>`}`;
}

function gmGroupHTML(g) {
  const used = g.used || 0;
  return `<div class="gm" data-gid="${g.id}">
    <div class="gm-ghead">
      <button type="button" class="icon-btn" data-action="gm-back" aria-label="${T('Zurück zu allen Gruppen')}">${ICON.left}</button>
      ${gmAvatar(g, 'lg')}
      <h1 class="gm-gname">${esc(g.name)}${gmMuted(g.id) ? `<span class="gm-muted" title="${T('stumm geschaltet')}">${ICON.bellOff}<span class="sr">${T('stumm geschaltet')}</span></span>` : ''}</h1>
      <button type="button" class="icon-btn" data-action="gm-menu" aria-label="${T('Gruppe: Personen und Einstellungen')}">${ICON.dots}</button>
    </div>
    <div class="seg gm-seg" role="tablist" aria-label="${T('Ansicht')}">
      ${[['diary', 'Tagebuch'], ['pages', 'Seiten']].map(([k, t]) => `<button role="tab" data-action="gm-tab" data-t="${k}" aria-selected="${GM.tab === k}">${T(t)}</button>`).join('')}
    </div>
    ${used >= GM_MAX * 0.8 ? `<p class="gm-warn" role="status">${T('Der Speicher der Gruppe ist fast voll: {u} von {m} MB belegt. Lösche alte Fotos oder Sprachmemos, um Platz zu schaffen.', { u: gmMB(used), m: 200 })}</p>` : ''}
    ${GM.tab === 'pages' ? gmPagesHTML(g) : gmDiaryHTML(g)}
    ${gmSyncLine()}
  </div>`;
}

const gmDays = gid => {
  const m = new Map();
  for (const p of gmPosts(gid)) { if (!m.has(p.day)) m.set(p.day, []); m.get(p.day).push(p); }
  for (const l of m.values()) l.sort((a, b) => gmAt(a.created_at) - gmAt(b.created_at));
  return [...m.entries()].sort((a, b) => (a[0] < b[0] ? 1 : -1));
};

// Gezeigter Tag gilt nur für die Gruppe, in der er gewählt wurde; sonst heute
const gmCurDay = gid => (GM.dayGid === gid && GM.day && GM.day < todayIso() ? GM.day : todayIso());

// Tagebuch Tag für Tag: Pfeile springen zum vorigen/nächsten Tag mit Beiträgen, das Datum wählt jeden Tag
function gmDiaryHTML(g) {
  const today = todayIso(), all = gmDays(g.id), days = all.map(([x]) => x);
  if (!all.length) return `<section class="gm-none gm-first gm-card"><p>${T('Noch keine Beiträge. Schreib den ersten: Was habt ihr heute erlebt?')}</p><button class="btn primary" data-action="gm-write">${ICON.plus}${T('Beitrag schreiben')}</button></section>`;
  const day = gmCurDay(g.id);
  const list = all.find(([x]) => x === day)?.[1] || [];
  const older = days.find(x => x < day), newer = [...days].reverse().find(x => x > day) || (day < today ? today : '');
  const fresh = list.some(p => GM.fresh.has(p.id));
  // Grüner Punkt, sobald es in dieser Richtung irgendwo Neues gibt
  const freshDays = all.filter(([x, l]) => x !== day && l.some(p => GM.fresh.has(p.id))).map(([x]) => x);
  const freshOlder = freshDays.some(x => x < day), freshNewer = freshDays.some(x => x > day);
  const short = x => fmt(x, { day: 'numeric', month: 'long' });
  const jumps = [older && `<button type="button" class="btn soft sm" data-action="gm-day" data-day="${older}">${ICON.left}${T(day === today ? 'Zum letzten Eintrag ({d})' : 'Früherer Eintrag ({d})', { d: short(older) })}</button>`,
    newer && newer !== today && `<button type="button" class="btn soft sm" data-action="gm-day" data-day="${newer}">${T('Späterer Eintrag ({d})', { d: short(newer) })}${ICON.right}</button>`].filter(Boolean).join('');
  return `<nav class="diary-nav gm-dnav-in" aria-label="${T('Tage im Gruppentagebuch')}">
      <button type="button" class="icon-btn" data-action="gm-day" data-day="${older || ''}" aria-label="${T('Vorheriger Tag mit Beiträgen')}" ${older ? '' : 'disabled'}>${ICON.left}${older && freshOlder ? '<i class="gm-dot"></i>' : ''}</button>
      <button type="button" class="diary-date" id="gm-pick" data-day="${day}" aria-haspopup="dialog" aria-label="${esc(T('Tag wählen, gerade {d}', { d: fmtLong(day) }))}"><span class="diary-rel">${relLabel(day)}</span><b>${esc(fmtLong(day))}<span class="gm-pickic">${ICON.cal || ICON.down}</span></b></button>
      <button type="button" class="icon-btn" data-action="gm-day" data-day="${newer}" aria-label="${T(newer === today && !days.includes(today) ? 'Zu heute' : 'Nächster Tag mit Beiträgen')}" ${newer ? '' : 'disabled'}>${ICON.right}${newer && freshNewer ? '<i class="gm-dot"></i>' : ''}</button>
    </nav>
    <p class="sr" id="gm-ann" aria-live="polite"></p>
    ${day !== today && newer !== today ? `<p class="gm-totoday"><button type="button" class="btn link sm" data-action="gm-day" data-day="${today}">${T('Zurück zu heute')}</button></p>` : ''}
    <section class="gm-day" aria-labelledby="gmd-${day}" data-day="${day}">
      <h2 id="gmd-${day}" class="gm-dayh sr">${esc(fmtLong(day))}</h2>
      ${fresh ? `<p class="gm-newnote"><i class="gm-dot"></i>${T('Neue Beiträge an diesem Tag')}</p>` : ''}
      ${list.length ? list.map(p => gmPostHTML(g, p)).join('') : `<div class="gm-none"><p>${T(day === today ? 'Heute hat noch niemand geschrieben.' : 'An diesem Tag hat niemand geschrieben.')}</p>
        <button type="button" class="btn primary sm gm-dwrite" data-action="gm-write" data-day="${day}">${ICON.plus}${T(day === today ? 'Beitrag für heute' : 'Beitrag für diesen Tag')}</button>
        ${jumps ? `<div class="gm-jumps">${jumps}</div>` : ''}</div>`}
    </section>`;
}

// Text mit Abhaklisten und Stichpunkten zeigen (wie im eigenen Tagebuch)
const gmText = t => esc(t || '');

function gmPostHTML(g, p) {
  const mine = p.author === gmMe();
  // Was gerade entfernt wird (Rückgängig läuft noch), erscheint nicht mehr
  const media = (p.media || []).filter(m => !GM.st.dels[`m:${p.id}/${m.id}`]);
  const photos = media.filter(m => m.type === 'photo'), memos = media.filter(m => m.type === 'audio');
  const who = gmName(g, p.author, p.author_name);
  const col = mine ? S.profile.color : gmMember(g, p.author)?.color || p.author_color;
  const reacts = GM_EMOJI.map(e => [e, (p.reactions || {})[e] || []]).filter(([, l]) => l.length);
  return `<article class="gm-post${GM.fresh.has(p.id) ? ' fresh' : ''}" data-id="${p.id}">
    <header class="gm-ph">
      <span class="gm-pav" style="--c:${gmColor(col)}" aria-hidden="true">${esc(((mine ? S.profile.name : who) || '?').slice(0, 1).toUpperCase())}</span>
      <b>${esc(who)}</b>
      <small>${p.failed ? `<span class="gm-fail">${T('Nicht gesendet')}</span>` : p.pending ? T('wird gesendet') : esc(gmWhen(p))}</small>
      ${mine ? `<button type="button" class="icon-btn sm" data-action="gm-post-menu" data-id="${p.id}" aria-label="${T('Eigenen Beitrag bearbeiten oder löschen')}">${ICON.dots}</button>` : ''}
    </header>
    ${p.failed ? `<p class="gm-failbar"><span>${T('Der Beitrag ließ sich nicht senden.')}</span><button type="button" class="btn soft sm" data-action="gm-retry" data-id="${p.id}">${T('Erneut senden')}</button></p>` : ''}
    ${p.text ? `<p class="gm-ptext">${gmText(p.text)}</p>` : ''}
    ${p.locked ? gmLockedHTML() : ''}
    ${photos.length ? `<div class="photos gm-photos">${photos.map((m, i) => `<button type="button" class="photo" data-action="gm-photo" data-path="${gmPath(p.group, m.id)}" aria-label="${T('Foto {n} von {w} öffnen', { n: i + 1, w: esc(who) })}"><img data-gpath="${gmPath(p.group, m.id)}" alt=""></button>`).join('')}</div>` : ''}
    ${memos.length ? `<ul class="memos">${memos.map((m, i) => `<li class="memo"><span class="memo-label">${ICON.mic}${T('Sprachmemo {n}', { n: i + 1 })}<small>${fmtDur(m.duration || 0)}</small></span><audio controls preload="metadata" data-gpath="${gmPath(p.group, m.id)}"></audio></li>`).join('')}</ul>` : ''}
    <div class="gm-reacts">
      ${reacts.map(([e, l]) => `<button type="button" class="gm-rc" data-action="gm-react" data-id="${p.id}" data-e="${e}" aria-pressed="${l.includes(gmMe())}" aria-label="${esc(T('{e} von {n}', { e, n: l.map(u => (u === gmMe() ? T('dir') : gmName(g, u))).join(', ') }))}"><span aria-hidden="true">${e}</span><small aria-hidden="true">${l.length}</small></button>`).join('')}
      <button type="button" class="gm-rc add" data-action="gm-react-pick" data-id="${p.id}" aria-label="${T('Reagieren und sehen, wer reagiert hat')}">${ICON.smile}</button>
    </div>
  </article>`;
}

function gmPagesHTML(g) {
  const days = gmDays(g.id), pages = gmPages(g.id);
  return `<section class="gm-psec">
      <div class="gm-psh"><h2>${T('Freie Seiten')}</h2><button class="btn soft sm" data-action="gm-page-new">${ICON.plus}${T('Neue Seite')}</button></div>
      ${pages.length ? `<ul class="gm-plist">${pages.map(pg => { const pr = listProgress(pg.text); return `<li><button class="gm-prow" data-action="gm-page" data-id="${pg.id}" aria-label="${esc(T('Seite {t} öffnen', { t: pg.title || T('Ohne Titel') }))}${pr.total ? esc(T(', {d} von {n} erledigt', { d: pr.done, n: pr.total })) : ''}">
        <span class="gm-pic" aria-hidden="true">${ICON.note}</span>
        <span class="gm-row-tx"><b>${esc(pg.title || T(pg.locked ? 'Verschlüsselte Seite' : 'Ohne Titel'))}</b><small>${esc(T('Zuletzt: {w}', { w: gmName(g, pg.edited_by || pg.author) }))}${pg.pending ? ` · ${T('wird gesendet')}` : ''}</small></span>
        ${pr.total ? `<span class="gm-prog" aria-hidden="true">${pr.done}/${pr.total}</span>` : ''}
        <span class="gm-chev" aria-hidden="true">${ICON.right}</span></button></li>`; }).join('')}</ul>`
        : `<p class="gm-none">${T('Seiten bearbeitet ihr alle zusammen, zum Beispiel eine Gesamtnotiz, eine Packliste oder Ideen.')}</p>`}
    </section>
    <section class="gm-psec">
      <h2>${T('Tagesseiten')}</h2>
      ${days.length ? `<ul class="gm-plist">${days.map(([day, list]) => `<li><button class="gm-prow" data-action="gm-daypage" data-day="${day}">
        <span class="gm-pday" aria-hidden="true"><b>${parse(day).getDate()}</b><small>${esc(MONTH_SHORT[parse(day).getMonth()])}</small></span>
        <span class="gm-row-tx"><b>${esc(fmtLong(day))}</b><small>${esc(T(list.length === 1 ? '1 Beitrag' : '{n} Beiträge', { n: list.length }))} · ${esc([...new Set(list.map(p => gmName(g, p.author, p.author_name)))].join(', '))}</small></span>
        ${list.some(p => GM.fresh.has(p.id)) ? `<i class="gm-dot" title="${T('Neu')}"></i>` : ''}
        <span class="gm-chev" aria-hidden="true">${ICON.right}</span></button></li>`).join('')}</ul>`
        : `<p class="gm-none">${T('Für jeden Tag mit Beiträgen entsteht hier eine Seite.')}</p>`}
    </section>`;
}

// Fotos und Sprachmemos nachladen: erst vom Gerät, sonst vom Server (und dann auf dem Gerät behalten)
async function gmBlob(path) {
  const c = await gmGet('blobs', path).catch(() => null);
  if (c?.blob) return c.blob;
  if (!gmOnline() || !GM.pid) return null;
  const raw = await gmStorage(GM.pid, 'GET', path).catch(() => null);
  if (!raw) return null;
  const [gid, mid] = path.split('/');
  const m = Object.values(GM.st?.posts || {}).flatMap(p => (p.group === gid ? p.media || [] : [])).find(x => x.id === mid);
  const b = await gkOpenBlob(gid, raw, m?.mime);
  if (b) await gmPut('blobs', path, { blob: b, pid: GM.pid }).catch(() => {});
  return b;
}
function gmHydrate(root) {
  root.querySelectorAll('[data-gpath]').forEach(async el => {
    const b = await gmBlob(el.dataset.gpath);
    if (!b || !el.isConnected) { if (!b) el.closest('.photo, .memo')?.classList.add('missing'); return; }
    const u = URL.createObjectURL(b);
    GM.urls.push(u);
    el.src = u;
  });
}

/* ---------- Gruppen ---------- */

// Hinweis zur Verschlüsselung: beim Anlegen, in der Einladung und im Gruppenmenü
const gmPrivacy = (short = false, g = null) => (g?.e2e > 0 ? `<p class="gm-privacy on">${ICON.lock}<span>${T(short ? 'Ende-zu-Ende verschlüsselt: Beiträge, Seiten, Fotos und Sprachmemos können nur die Mitglieder lesen.' : 'Ende-zu-Ende verschlüsselt: Beiträge, Seiten, Fotos und Sprachmemos können nur die Mitglieder lesen, nicht der Server der App. Sichtbar bleiben der Name der Gruppe, wer dabei ist, an welchen Tagen etwas geschrieben wurde, Reaktionen und Dateigrößen.')}</span></p>` : `<p class="gm-privacy">${ICON.lock}<span>${T(short ? 'Nicht verschlüsselt: Beiträge, Fotos und Sprachmemos liegen in dieser Version lesbar auf dem Server der App.' : 'Gut zu wissen: Beiträge, Fotos und Sprachmemos der Gruppe liegen in dieser Version unverschlüsselt auf dem Server der App. Alle in der Gruppe sehen alles, was in der Gruppe steht. Dein eigenes Tagebuch bleibt davon getrennt.')}</span></p>`);
const gmLockedHTML = () => `<p class="gm-locked">${ICON.lock}<span>${T('Verschlüsselt. Wird lesbar, sobald ein anderes Mitglied die App offen hat.')}</span></p>`;

// Ersteller schaltet die Verschlüsselung für eine bestehende Gruppe ein
async function gmE2eOn(gid) {
  const pid = S.profile.id, g = gmGroup(gid);
  if (!g || !gmOwner(g)) return;
  if (!gmOnline()) { toast('Zum Einschalten brauchst du Internet.'); return; }
  const ok = await confirmDialog({
    title: 'Verschlüsselung einschalten?',
    text: 'Ab jetzt können nur die Mitglieder Beiträge, Seiten, Fotos und Sprachmemos lesen, nicht der Server der App. Freie Seiten und deine eigenen Beiträge werden gleich neu verschlüsselt. Beiträge der anderen und Fotos, die schon da sind, bleiben wie bisher. Alle brauchen die neueste Version der App. Das lässt sich nicht wieder ausschalten.',
    ok: 'Einschalten',
  });
  if (!ok) return;
  try {
    if (!(await gkTurnOn(pid, gid))) throw new Error();
  } catch (e) { toast(T('Die Verschlüsselung ließ sich nicht einschalten. Versuch es später noch einmal.')); return; }
  // Seiten und eigene Beiträge noch einmal senden, jetzt verschlüsselt
  for (const pg of Object.values(GM.st.pages)) if (pg.group === gid && !pg.deleted && !pg.locked) gmQueue({ type: 'page', id: pg.id, gid, title: pg.title, text: pg.text, base: { title: pg.title, text: pg.text, rev: pg.rev } });
  for (const p of Object.values(GM.st.posts)) if (p.group === gid && p.author === gmMe() && !p.pending && !p.locked && p.text) gmQueue({ type: 'post', id: p.id, gid, day: p.day, text: p.text, media: (p.media || []).map(m => ({ ...m, up: true })) });
  await gmSave();
  closeModal();
  toast(T('„{g}“ ist jetzt Ende-zu-Ende verschlüsselt', { g: g.name }));
  await gmSync(pid);
}

// Beim Anlegen: Schalter, wenn der Server die Verschlüsselung kennt
const gmE2eField = () => (gkCan() ? `<label class="check-row gm-e2e"><input type="checkbox" name="e2e" checked><span><b>${T('Ende-zu-Ende verschlüsseln')}</b><small>${T('Beiträge, Seiten, Fotos und Sprachmemos können dann nur die Mitglieder lesen, nicht der Server der App. Alle brauchen dafür die neueste Version der App.')}</small></span></label>` : gmPrivacy());
const gmColorField = sel => `<fieldset class="field"><legend>${T('Farbe')}</legend>${swatches(sel)}</fieldset>`;
const gmEmojiField = cur => `<div class="field"><label for="gm-emoji">${T('Emoji (optional)')}</label>
  <div class="gm-emo-row"><input id="gm-emoji" name="emoji" maxlength="8" autocomplete="off" value="${esc(cur || '')}" placeholder="🙂" class="gm-emo-in">
  ${GM_PICK.map(e => `<button type="button" class="gm-emo" data-emo="${e}" aria-pressed="${e === cur}" aria-label="${T('Emoji {e} wählen', { e })}">${e}</button>`).join('')}</div></div>`;
const gmWireEmoji = () => {
  const i = $('#gm-emoji', modalLayer), mark = () => modalLayer.querySelectorAll('[data-emo]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.emo === i.value.trim())));
  modalLayer.querySelectorAll('[data-emo]').forEach(b => b.addEventListener('click', () => { i.value = i.value === b.dataset.emo ? '' : b.dataset.emo; mark(); }));
  i.addEventListener('input', mark);
};
// Ein Emoji (ein Schriftzeichen), keine Buchstaben
const gmEmojiOk = e => !e || (/\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(e) && !/[A-Za-z0-9]/.test(e) && [...new Intl.Segmenter().segment(e)].length === 1);

function gmFriendPicks(g) {
  const taken = new Set((g?.members || []).filter(m => ['pending', 'accepted'].includes(m.status)).map(m => m.uid));
  const all = typeof friendList === 'function' ? friendList() : [], list = all.filter(f => !taken.has(f.id));
  if (!list.length) return `<p class="help">${T(all.length ? 'Alle aus deiner Freundesliste sind schon in der Gruppe.' : 'In deiner Freundesliste ist noch niemand. Lade unten mit der öffentlichen ID ein oder trag Freunde unter „Freunde verwalten“ ein.')}</p>`;
  return `<fieldset class="field gm-friends"><legend>${T('Personen einladen')}</legend>${list.map(f => `
    <label class="gm-fr"><input type="checkbox" name="who" value="${f.id}" aria-label="${esc(T('{n} einladen', { n: fname(f) }))}"><i style="--c:${gmColor(f.color)}"></i><span>${esc(fname(f))}</span></label>`).join('')}</fieldset>`;
}
const gmSlots = g => 10 - (g?.members || []).filter(m => ['pending', 'accepted'].includes(m.status)).length;

// Einladen auch ohne Freundesliste: mit der öffentlichen ID der Person
const gmIdField = () => `<div class="field"><label for="gm-hid">${T('Oder mit öffentlicher ID einladen')}</label><input id="gm-hid" name="handle" maxlength="${ID_MAX * 34}" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="${T('z. B. K7MQ-49TX')}" aria-describedby="gm-hid-h"><small class="help" id="gm-hid-h">${T('Die ID steht bei der Person im Profilmenü unter „Öffentliche ID (zum Teilen)“.')} ${T('Mehrere IDs mit Komma trennen.')}</small></div>
  <label class="check-row gm-addfr"><input type="checkbox" name="addfriend" checked><span><b>${T('Auch zu meinen Freunden hinzufügen')}</b><small>${T('Gilt für Personen, die du per ID einlädst.')}</small></span></label>`;
// Prüft die IDs; gibt eine Fehlermeldung zurück oder legt die gefundenen Personen in box.found ab
async function gmCheckId(pid, fd, box, g) {
  box.found = [];
  const hs = splitIds(fd.get('handle'));
  if (!hs.length) return '';
  const bad = msg => ({ field: 'handle', msg });
  if (hs.length > ID_MAX) return bad(T('Höchstens {n} IDs auf einmal.', { n: ID_MAX }));
  if (!navigator.onLine) return bad('Zum Prüfen der ID brauchst du Internet.');
  // Beim zweiten Tipp (Bestätigen) dieselben IDs nicht noch einmal suchen
  const key = hs.join('|');
  if (box.key === key) { box.found = box.last; return ''; }
  const found = [], blocks = await sbRpc(pid, 'my_blocks', {}).catch(() => []);
  for (const h of hs) {
    let r;
    try { r = await sbRpc(pid, 'find_person', { p_handle: h }); } catch (e) { return bad(e.message); }
    if (r?.error === 'self') return bad('Das ist deine eigene öffentliche ID.');
    if (r?.error === 'rate') return bad('Du hast in kurzer Zeit sehr viele IDs gesucht. Versuch es in einer Stunde wieder.');
    if (r?.error || !r?.uid) return bad(T('Niemand hat die öffentliche ID „{h}“. Die Person findet ihre ID in ihrem Profilmenü.', { h }));
    if ((g?.members || []).some(m => m.uid === r.uid && ['pending', 'accepted'].includes(m.status))) return bad(T('{n} ist schon in der Gruppe oder eingeladen.', { n: r.name || r.handle }));
    // Selbst gesperrt: gleich sagen, statt die Einladung später scheitern zu lassen
    if ((blocks || []).some(b => b.uid === r.uid)) return bad(T('Du hast {n} gesperrt. Entsperren kannst du im Profilmenü unter „Gesperrte Personen“.', { n: r.name || r.handle }));
    if (!found.some(x => x.uid === r.uid)) found.push(r);
  }
  // Erst zeigen, wer gefunden wurde: ein Tippfehler in der ID soll niemand Fremden einladen
  box.key = key; box.last = found;
  return { field: 'handle', note: true, msg: T('Gefunden: {n}. Stimmt das? Dann tippe noch einmal auf „{b}“.', { n: found.map(r => `${r.name || r.handle} (${r.handle})`).join(', '), b: T(box.btn) }) };
}
const gmWho = (fd, box) => [...new Set([...fd.getAll('who'), ...(box.found || []).map(r => r.uid)])];
// Per ID Eingeladene auf Wunsch gleich in die Freundesliste
async function gmAddFriends(fd, box) {
  if (!fd.get('addfriend') || typeof saveFriend !== 'function') return;
  for (const r of box.found || []) if (!friendById(r.uid) && friendList().length < FRIENDS_MAX) await saveFriend({ id: r.uid, handle: r.handle, name: r.name, color: r.color, cats: [], edit: false }).catch(e => console.warn(e));
}

async function gmNewGroup() {
  const pid = S.profile.id;
  if (!gmOnline()) { toast('Zum Anlegen einer Gruppe brauchst du Internet.'); return; }
  if (typeof friendsSync === 'function') await friendsSync(pid);
  const box = { btn: 'Gruppe anlegen' };
  const dlg = formDialog({
    title: 'Neue Gruppe',
    ok: 'Gruppe anlegen',
    body: `<div class="field"><label for="gm-name">${T('Name')}</label><input id="gm-name" name="name" maxlength="40" required autocomplete="off" placeholder="${T('z. B. Urlaub Italien')}"></div>
      ${gmEmojiField('')}
      ${gmColorField('himmel')}
      ${gmFriendPicks(null)}
      ${gmIdField()}
      ${gmE2eField()}`,
    validate: async fd => {
      if (!gmEmojiOk(String(fd.get('emoji') || '').trim())) return 'Wähle ein einzelnes Emoji oder lass das Feld leer.';
      const bad = await gmCheckId(pid, fd, box, null);
      if (bad) return bad;
      if (gmWho(fd, box).length > 9) return 'Eine Gruppe hat höchstens 10 Personen, du eingeschlossen.';
      return '';
    },
  });
  gmWireEmoji();
  const fd = await dlg;
  if (!fd) return;
  const id = uid();
  try {
    const r = await sbRpc(pid, 'g_create', { p_id: id, p_name: String(fd.get('name')).trim(), p_color: fd.get('color') || '', p_emoji: String(fd.get('emoji') || '').trim() });
    if (r?.error) throw new Error(T(r.error === 'many' ? 'Du hast schon sehr viele Gruppen angelegt.' : 'Die Gruppe ließ sich nicht anlegen.'));
    let encFail = false;
    if (fd.get('e2e')) { await gmSync(pid); encFail = !(await gkTurnOn(pid, id).catch(e => { console.warn(e); return false; })); }
    const fails = await gmInviteAll(pid, id, gmWho(fd, box));
    await gmAddFriends(fd, box);
    GM.gid = id;
    GM.tab = 'diary';
    await gmSync(pid);
    toast(encFail ? T('Gruppe angelegt, aber die Verschlüsselung ließ sich nicht einschalten. Du kannst sie im Gruppenmenü einschalten.')
      : fails ? T('Gruppe angelegt. {n} Person(en) ließen sich nicht einladen.', { n: fails }) : T('Gruppe „{g}“ angelegt', { g: String(fd.get('name')).trim() }));
  } catch (e) { toast(e.message || T('Die Gruppe ließ sich nicht anlegen.')); }
}

async function gmInviteAll(pid, gid, ids, noHistory = false) {
  let fails = 0;
  for (const u of ids) {
    const r = await sbRpc(pid, 'g_invite', { p_group: gid, p_user: u }).catch(() => ({ error: 'net' }));
    if (r?.error) { fails++; continue; }
    // Ältere Beiträge ja oder nein: gleich festlegen, bevor die Person annimmt (sonst gälte bei Wiedereingeladenen die alte Wahl)
    await sbRpc(pid, 'g_member_history', { p_group: gid, p_user: u, p_on: !noHistory }).catch(e => console.warn(e));
  }
  return fails;
}

// Beim Einladen: dürfen Neue sehen, was vorher geschrieben wurde? (pro Person später im Gruppenmenü änderbar)
const gmHistField = () => `<label class="check-row"><input type="checkbox" name="hist" checked><span><b>${T('Ältere Beiträge sehen')}</b><small>${T('Neue sehen auch, was vor ihrem Beitritt geschrieben wurde. Aus: nur Beiträge ab dem Beitritt. Lässt sich pro Person im Gruppenmenü ändern.')}</small></span></label>`;

async function gmSetHistory(gid, user, on, el) {
  const pid = S.profile.id, m = gmMember(gmGroup(gid), user);
  const back = () => { if (el) el.checked = !on; };
  if (!gmOnline()) { back(); toast('Dafür brauchst du Internet.'); return; }
  const r = await sbRpc(pid, 'g_member_history', { p_group: gid, p_user: user, p_on: on }).catch(e => ({ error: e.status === 404 ? 'old' : 'net' }));
  if (r?.error) { back(); toast(T(r.error === 'old' ? 'Das geht erst, wenn der Server aktualisiert ist.' : 'Das hat nicht geklappt. Versuch es noch einmal.')); return; }
  if (m) m.history = on;
  toast(T(on ? '{n} sieht jetzt auch ältere Beiträge' : '{n} sieht nur noch Beiträge ab dem Beitritt', { n: m?.name || '' }));
  gmSync(pid).catch(() => {});
}

async function gmAnswer(gid, accept) {
  const pid = S.profile.id;
  await gmLoad(pid);
  const g = gmGroup(gid);
  if (!gmOnline()) { toast('Zum Antworten brauchst du Internet.'); return; }
  try {
    const r = await sbRpc(pid, 'g_respond', { p_group: gid, p_accept: accept });
    if (r?.error) { toast(T(r.error === 'full' ? 'Die Gruppe ist schon voll (10 Personen).' : 'Diese Einladung gibt es nicht mehr.')); await gmSync(pid); return; }
  } catch (e) { toast(e.message); return; }
  if (accept) { GM.gid = gid; GM.tab = 'diary'; }
  await gmSync(pid);
  if (accept) {
    if (S.view !== 'shared') { S.view = 'shared'; store.set('hk.view', S.view); renderApp(); }
    toast(T('Du bist jetzt in „{g}“', { g: g?.name || '' }));
  } else toast(T('Einladung zu „{g}“ abgelehnt', { g: g?.name || '' }), async () => {
    await sbRpc(pid, 'g_respond', { p_group: gid, p_accept: null }).catch(() => {});
    await gmSync(pid);
  });
}

function gmMenu() {
  const g = gmGroup(GM.gid), me = gmMe();
  if (!g) return;
  const own = gmOwner(g);
  const people = (g.members || []).filter(m => ['pending', 'accepted'].includes(m.status));
  const render = () => `
    <h2 class="m-title" id="gm-m-title">${gmAvatar(g)} ${esc(g.name)}</h2>
    <h3 class="gm-mh">${T('Personen')} <small>${people.length}/10</small></h3>
    <ul class="gm-ml">${people.map(m => `
      <li class="gm-m"><span class="gm-pav" style="--c:${gmColor(m.color)}" aria-hidden="true">${esc((m.name || '?').slice(0, 1).toUpperCase())}</span>
        <span class="gm-mw"><b>${esc(m.uid === me ? T('Du') : m.name || m.handle || '')}</b><small>${esc(m.uid === g.owner ? T('verwaltet die Gruppe') : m.status === 'pending' ? T('eingeladen, hat noch nicht angenommen') : T('Mitglied'))}${m.history === false && m.uid !== g.owner ? ` · ${esc(T('sieht Beiträge ab dem Beitritt'))}` : ''}</small></span>
        ${own && m.uid !== me ? `<button type="button" class="btn soft sm" data-gm-remove="${m.uid}" aria-label="${esc(T(m.status === 'pending' ? 'Einladung an {n} zurückziehen' : '{n} entfernen', { n: m.name || '' }))}">${T(m.status === 'pending' ? 'Einladung zurückziehen' : 'Entfernen')}</button>` : ''}
        ${own && m.uid !== me && 'history' in m ? `<label class="gm-hist switch-row"><span>${T('Ältere Beiträge sehen')}<small class="msub">${T('Auch, was vor dem Beitritt geschrieben wurde')}</small></span><input type="checkbox" role="switch" class="switch" data-gm-hist="${m.uid}" aria-label="${esc(T('{n} darf ältere Beiträge sehen', { n: m.name || '' }))}"${m.history === false ? '' : ' checked'}></label>` : ''}
      </li>`).join('')}</ul>
    ${own && gmSlots(g) > 0 ? `<button type="button" class="btn soft wide" data-gm-act="invite">${ICON.plus}${T('Personen einladen')}</button>` : ''}
    ${gmPrivacy(true, g)}
    ${own && gkCan() && !(g.e2e > 0) ? `<button type="button" class="btn soft wide" data-gm-act="e2e">${ICON.lock}${T('Ende-zu-Ende-Verschlüsselung einschalten')}</button>` : ''}
    <div class="gm-mute">${gmMuteHTML(g)}</div>
    <p class="help gm-space">${T('Speicher der Gruppe: {u} von {m} MB belegt', { u: gmMB(g.used || 0), m: 200 })}</p>
    <div class="gm-store" hidden></div>
    <button type="button" class="btn soft wide" data-gm-act="files">${T('Fotos und Sprachmemos aufräumen')}</button>
    <div class="gm-macts">
      ${own ? `<button type="button" class="btn soft" data-gm-act="edit">${T('Name, Emoji und Farbe ändern')}</button>` : ''}
      <button type="button" class="btn soft" data-gm-act="export">${ICON.download || ''}${T('Gruppe als ZIP sichern')}</button>
    </div>
    <div class="gm-mdanger">
      <button type="button" class="btn soft" data-gm-act="leave">${T('Gruppe verlassen')}</button>
      ${own ? `<button type="button" class="btn danger" data-gm-act="delete">${ICON.trash}${T('Gruppe löschen')}</button>` : ''}
    </div>
    <div class="m-actions"><button type="button" class="btn primary" data-action="close-modal">${T('Fertig')}</button></div>`;
  openModal(render(), { label: 'gm-m-title' });
  gmStoreLoad(g);
  const muteBox = $('.gm-mute', modalLayer);
  muteBox?.addEventListener('click', ev => {
    const b = ev.target.closest('[data-gm-mute]');
    if (!b) return;
    const ms = Number(b.dataset.gmMute);
    if (!ms && Date.now() - (muteBox._at || 0) < 800) return; // versehentlicher zweiter Tipp
    muteBox._at = Date.now();
    gmSetMute(g.id, ms);
    muteBox.innerHTML = gmMuteHTML(g);
    (ms ? $('.gm-mute-st', muteBox) : $('button', muteBox))?.focus();
    toast(T(ms ? '„{g}“ stumm geschaltet' : 'Hinweise für „{g}“ wieder an', { g: g.name }));
  });
  modalLayer.querySelectorAll('[data-gm-remove]').forEach(b => b.addEventListener('click', () => gmRemove(g.id, b.dataset.gmRemove)));
  modalLayer.querySelectorAll('[data-gm-hist]').forEach(b => b.addEventListener('change', () => gmSetHistory(g.id, b.dataset.gmHist, b.checked, b)));
  modalLayer.querySelectorAll('[data-gm-act]').forEach(b => b.addEventListener('click', () => ({ invite: gmInvite, edit: gmEdit, leave: gmLeave, delete: gmDeleteGroup, export: gmExport, e2e: gmE2eOn, files: gmFiles })[b.dataset.gmAct](g.id)));
}

// Wer belegt wie viel vom Speicher der Gruppe? Kommt vom Server; kann er das noch nicht, bleibt die Zeile weg.
async function gmStoreLoad(g) {
  const box = $('.gm-store', modalLayer);
  if (!box || !gmOnline()) return;
  const r = await sbRpc(S.profile.id, 'g_storage', { p_group: g.id }).catch(() => null);
  if (!r?.people?.length || !box.isConnected) return;
  const sum = r.people.reduce((n, p) => n + p.bytes, 0) || 1;
  box.innerHTML = `<ul class="gm-sl" aria-label="${T('Speicher pro Person')}">${r.people.map(p => `<li><span class="gm-sl-n">${esc(p.uid === gmMe() ? T('Du') : p.uid ? gmName(g, p.uid) : T('Gelöschtes Konto'))}</span><span class="gm-sl-b" aria-hidden="true"><i style="width:${Math.max(2, Math.round(p.bytes / sum * 100))}%"></i></span><small>${gmMB(p.bytes)} MB</small></li>`).join('')}</ul>`;
  box.hidden = false;
}

// Alle Fotos und Sprachmemos einer Gruppe, die größten zuerst. Eigene darf jede Person entfernen, der Ersteller auch die der anderen.
function gmFiles(gid) {
  const g = gmGroup(gid), me = gmMe(), own = gmOwner(g);
  const list = Object.values(GM.st.posts).filter(p => p.group === gid && !p.hidden && !p.pending)
    .flatMap(p => (p.media || []).filter(m => !GM.st.dels[`m:${p.id}/${m.id}`]).map(m => ({ p, m })))
    .sort((a, b) => (b.m.bytes || 0) - (a.m.bytes || 0));
  const shown = list.slice(0, 60);
  openModal(`
    <h2 class="m-title" id="gm-f-title">${T('Fotos und Sprachmemos aufräumen')}</h2>
    <p class="help">${T(own ? 'Die größten stehen oben. Als Ersteller der Gruppe kannst du auch Dateien der anderen entfernen. Der Text des Beitrags bleibt.' : 'Die größten stehen oben. Du kannst deine eigenen Dateien entfernen. Der Text des Beitrags bleibt.')}</p>
    ${shown.length ? `<ul class="gm-fl">${shown.map(({ p, m }) => {
    const who = p.author === me ? T('Du') : gmName(g, p.author, p.author_name), what = T(m.type === 'photo' ? 'Foto' : 'Sprachmemo'), can = own || p.author === me;
    return `<li><span class="gm-fth photo">${m.type === 'photo' ? `<img data-gpath="${esc(gid)}/${esc(m.id)}" alt="">` : ICON.mic}</span><span class="gm-ftx"><b>${esc(what)}</b><small>${gmMB(m.bytes || 0)} MB · ${esc(who)} · ${esc(fmtShort(p.day))}</small></span>${can ? `<button type="button" class="btn soft sm" data-gf="${esc(p.id)}/${esc(m.id)}" aria-label="${esc(T('{w} von {n} vom {d} entfernen', { w: what, n: who, d: fmtShort(p.day) }))}">${T('Entfernen')}</button>` : ''}</li>`; }).join('')}</ul>
    ${list.length > shown.length ? `<p class="help">${T('Es werden die {n} größten von {m} gezeigt.', { n: shown.length, m: list.length })}</p>` : ''}` : `<p class="help">${T('In dieser Gruppe gibt es noch keine Fotos oder Sprachmemos.')}</p>`}
    <div class="m-actions"><button type="button" class="btn primary" data-gf-back>${T('Fertig')}</button></div>`, { label: 'gm-f-title' });
  gmHydrate(modalLayer);
  $('[data-gf-back]', modalLayer).addEventListener('click', () => { closeModal(); gmMenu(); });
  modalLayer.querySelectorAll('[data-gf]').forEach(b => b.addEventListener('click', () => gmFileRemove(gid, ...b.dataset.gf.split('/'))));
}

async function gmFileRemove(gid, pid0, mid) {
  const pid = S.profile.id, g = gmGroup(gid), p = GM.st.posts[pid0], m = p?.media?.find(x => x.id === mid);
  if (!m) return;
  if (!gmOnline()) { toast('Zum Löschen brauchst du Internet.'); return; }
  const mine = p.author === gmMe(), n = gmName(g, p.author, p.author_name);
  const ok = await confirmDialog({ title: T(m.type === 'photo' ? 'Foto entfernen?' : 'Sprachmemo entfernen?'), text: mine ? T('Es verschwindet für alle in der Gruppe. Der Text deines Beitrags bleibt.') : T('Es gehört zu einem Beitrag von {n} und verschwindet für alle in der Gruppe. Der Text bleibt.', { n }), ok: 'Entfernen' });
  if (!ok) { gmFiles(gid); return; }
  const key = `m:${pid0}/${mid}`;
  GM.st.dels[key] = { at: Date.now() };
  await gmSave();
  gmRefresh();
  gmFiles(gid);
  toast(m.type === 'photo' ? 'Foto entfernt' : 'Sprachmemo entfernt', async () => { await gmUndoDel(key); if ($('#gm-f-title', modalLayer)) gmFiles(gid); }, () => gmDoDel(pid, key));
}

// Stumm schalten für 8 Stunden, 1 Woche oder immer; ist es an, steht dort bis wann
function gmMuteHTML(g) {
  const u = gmMuteUntil(g.id);
  // Aufheben steht unter dem Hinweis, nicht dort, wo eben noch „1 Woche“ war (ein Doppeltipp schaltet sonst gleich wieder laut)
  if (u) return `<p class="gm-mute-st" tabindex="-1">${ICON.bellOff}<span>${u === Infinity ? T('Stumm geschaltet') : esc(T('Stumm bis {d}', { d: new Date(u).toLocaleString(LOC(), { weekday: 'short', day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' }) }))}</span></p>
    <p class="help">${T('Neue Beiträge erscheinen hier nicht in der Glocke und nicht als Zahl am Reiter. Gilt nur auf diesem Gerät.')}</p>
    <button type="button" class="btn soft wide" data-gm-mute="0">${ICON.bell}<span>${T('Stummschaltung aufheben')}</span></button>`;
  return `<p class="gm-mute-h" id="gm-mute-h">${ICON.bellOff}<span>${T('Stumm schalten')}</span></p>
    <div class="gm-mute-opts" role="group" aria-labelledby="gm-mute-h">
      <button type="button" class="btn soft" data-gm-mute="${8 * 3600e3}">${T('8 Stunden')}</button>
      <button type="button" class="btn soft" data-gm-mute="${7 * 864e5}">${T('1 Woche')}</button>
      <button type="button" class="btn soft" data-gm-mute="Infinity">${T('Immer')}</button>
    </div>
    <p class="help">${T('Keine Hinweise in der Glocke und keine Zahl am Reiter für diese Gruppe. Gilt nur auf diesem Gerät.')}</p>`;
}

async function gmInvite(gid) {
  const pid = S.profile.id, g = gmGroup(gid);
  if (!gmOnline()) { closeModal(); toast('Zum Einladen brauchst du Internet.'); return; }
  const box = { btn: 'Einladen' };
  const fd = await formDialog({
    title: 'Personen einladen', ok: 'Einladen',
    body: `${gmFriendPicks(g)}${gmIdField()}${(g?.members || []).some(m => 'history' in m) ? gmHistField() : ''}<p class="help">${T('Noch {n} Plätze frei. Eingeladene sehen die Gruppe, sobald sie annehmen.', { n: gmSlots(g) })}</p>`,
    validate: async fd => {
      const bad = await gmCheckId(pid, fd, box, g);
      if (bad) return bad;
      const n = gmWho(fd, box).length;
      return !n ? 'Wähle mindestens eine Person aus oder gib eine öffentliche ID ein.' : n > gmSlots(g) ? 'So viele Plätze sind nicht mehr frei. Eine Gruppe hat höchstens 10 Personen.' : '';
    },
  });
  if (!fd) return;
  const ids = gmWho(fd, box);
  const fails = await gmInviteAll(pid, gid, ids, !fd.get('hist'));
  await gmAddFriends(fd, box);
  await gmSync(pid);
  toast(fails ? T('{n} Person(en) ließen sich nicht einladen.', { n: fails }) : T(ids.length === 1 ? '1 Person eingeladen' : '{n} Personen eingeladen', { n: ids.length }));
}

async function gmEdit(gid) {
  const pid = S.profile.id, g = gmGroup(gid);
  if (!gmOnline()) { closeModal(); toast('Dafür brauchst du Internet.'); return; }
  const p = formDialog({
    title: 'Gruppe bearbeiten', ok: 'Speichern',
    body: `<div class="field"><label for="gm-name">${T('Name')}</label><input id="gm-name" name="name" maxlength="40" required autocomplete="off" value="${esc(g.name)}"></div>${gmEmojiField(g.emoji)}${gmColorField(g.color || 'himmel')}`,
    validate: fd => (gmEmojiOk(String(fd.get('emoji') || '').trim()) ? '' : 'Wähle ein einzelnes Emoji oder lass das Feld leer.'),
  });
  gmWireEmoji();
  const fd = await p;
  if (!fd) return;
  const r = await sbRpc(pid, 'g_update', { p_group: gid, p_name: String(fd.get('name')).trim(), p_color: fd.get('color') || '', p_emoji: String(fd.get('emoji') || '').trim() }).catch(e => ({ error: e.message }));
  if (r?.error) { toast(T('Die Änderung ließ sich nicht speichern.')); return; }
  await gmSync(pid);
  toast('Gespeichert');
}

async function gmRemove(gid, user) {
  const pid = S.profile.id, g = gmGroup(gid), m = gmMember(g, user);
  if (!gmOnline()) { closeModal(); toast('Dafür brauchst du Internet.'); return; }
  const pend = m?.status === 'pending', n = m?.name || '';
  const ok = await confirmDialog(pend
    ? { title: T('Einladung an {n} zurückziehen?', { n }), text: T('{n} kann der Gruppe dann nicht mehr beitreten.', { n }), ok: 'Zurückziehen' }
    : { title: T('{n} aus der Gruppe entfernen?', { n }), text: T('{n} sieht die Gruppe danach nicht mehr. Was {n} geschrieben hat, bleibt in der Gruppe.', { n }), ok: 'Entfernen' });
  if (!ok) return;
  const r = await sbRpc(pid, 'g_remove', { p_group: gid, p_user: user, p_undo: false }).catch(e => ({ error: e.message }));
  if (r?.error) { toast(T('Das hat nicht geklappt. Versuch es noch einmal.')); return; }
  await gmSync(pid);
  toast(T(pend ? 'Einladung an {n} zurückgezogen' : '{n} entfernt', { n }), async () => {
    await sbRpc(pid, 'g_remove', { p_group: gid, p_user: user, p_undo: true }).catch(() => {});
    await gmSync(pid);
  });
}

async function gmLeave(gid) {
  const pid = S.profile.id, g = gmGroup(gid);
  if (!gmOnline()) { closeModal(); toast('Dafür brauchst du Internet.'); return; }
  const alone = !(g.members || []).some(m => m.uid !== gmMe() && m.status === 'accepted');
  if (alone) {
    const ok = await confirmDialog({ title: T('„{g}“ verlassen?', { g: g.name }), text: T('Du bist die letzte Person in der Gruppe. Wenn du sie verlässt, wird die Gruppe mit allen Beiträgen, Fotos und Seiten gelöscht.'), ok: 'Gruppe löschen' });
    if (ok) gmDeleteGroup(gid, true);
    return;
  }
  let saved = false, ok;
  for (;;) {
    ok = await confirmDialog({
      title: T('„{g}“ verlassen?', { g: g.name }),
      text: T('Du siehst die Gruppe danach nicht mehr. Deine Beiträge bleiben für die anderen sichtbar.') + (gmOwner(g) ? ' ' + T('Die Gruppe übernimmt die Person, die am längsten dabei ist.') : '') + (saved ? ' ' + T('Gesichert ✓') : ''),
      ok: 'Verlassen', extra: saved ? 'Nochmal sichern' : 'Erst sichern',
    });
    if (ok !== 'extra') break;
    saved = (await gmExport(gid)) || saved;
  }
  if (!ok) return;
  const g2 = gmGroup(gid) || g;
  g2.byMe = true;
  const r = await sbRpc(pid, 'g_leave', { p_group: gid }).catch(e => ({ error: e.message }));
  if (r?.error === 'last') { gmDeleteGroup(gid, true); return; }
  if (r?.error) { g2.byMe = false; toast(T('Das hat nicht geklappt. Versuch es noch einmal.')); return; }
  GM.gid = null;
  await gmSync(pid);
  toast(T('Du hast „{g}“ verlassen', { g: g.name }), async () => {
    const was = gmOwner(g);
    await sbRpc(pid, 'g_rejoin', { p_group: gid }).catch(() => {});
    GM.gid = gid;
    await gmSync(pid);
    const g3 = gmGroup(gid);
    if (was && g3 && !gmOwner(g3)) toast(T('Du bist wieder in „{g}“. Verwaltet wird die Gruppe jetzt von {n}.', { g: g3.name, n: gmMember(g3, g3.owner)?.name || '?' }));
  });
}

// Löschen erst nach der Rückgängig-Zeit; bis dahin ist die Gruppe nur hier ausgeblendet
async function gmDeleteGroup(gid, asked = false) {
  const pid = S.profile.id, name = gmGroup(gid)?.name || '';
  if (!gmGroup(gid)) return;
  if (!gmOnline()) { closeModal(); toast('Dafür brauchst du Internet.'); return; }
  // Vor dem Löschen anbieten, alles als ZIP zu sichern
  let saved = false;
  for (;;) {
    const ok = await confirmDialog({ title: T('„{g}“ löschen?', { g: name }), text: saved ? T('Gesichert ✓ Die Gruppe verschwindet für alle. Alle Beiträge, Fotos, Sprachmemos und Seiten werden gelöscht.') : T(asked ? 'Vorher kannst du alles als ZIP-Datei sichern: Beiträge, Seiten, Fotos und Sprachmemos.' : 'Die Gruppe verschwindet für alle. Alle Beiträge, Fotos, Sprachmemos und Seiten werden gelöscht. Vorher kannst du alles als ZIP-Datei sichern.'), ok: 'Gruppe löschen', extra: saved ? 'Nochmal sichern' : 'Erst sichern' });
    if (ok === 'extra') { saved = (await gmExport(gid)) || saved; continue; }
    if (!ok) return;
    break;
  }
  // Während der Rückfrage kann ein Abgleich die Gruppe ersetzt haben: frisch holen
  const g = gmGroup(gid);
  if (!g) return;
  g.hidden = true;
  g.byMe = true;
  GM.st.dels[`g:${gid}`] = { at: Date.now() };
  if (GM.gid === gid) GM.gid = null;
  await gmSave();
  gmRefresh();
  toast(T('„{g}“ gelöscht', { g: name }), () => gmUndoDel(`g:${gid}`), () => gmDoDel(pid, `g:${gid}`));
}

// Gruppe als ZIP sichern: Tagebuch und Seiten als Text, Fotos und Sprachmemos als Dateien
async function gmExport(gid) {
  try { return await gmExportRun(gid); } catch (e) { console.warn(e); toast('Die Sicherung hat nicht geklappt. Versuch es noch einmal.'); return false; }
}
async function gmExportRun(gid) {
  const g = gmGroup(gid);
  if (!g) return false;
  toast('Sicherung wird erstellt …');
  const cnt = new Map();
  const files = [], enc = new TextEncoder(), miss = [];
  const safe = t => String(t || '').replace(/[\\/:*?"<>|\n\r]+/g, ' ').trim().slice(0, 60) || T('Ohne Titel');
  const ext = m => ({ 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3' })[(m || '').split(';')[0]] || ((m || '').startsWith('audio') ? 'm4a' : 'jpg');
  const who = p => (p.author === gmMe() ? S.profile.name : gmName(g, p.author, p.author_name));
  const lines = [`${g.name}`, T('Gesichert am {d}', { d: fmtLong(todayIso()) }), ''];
  for (const [day, list] of [...gmDays(gid)].reverse()) {
    lines.push(`== ${fmtLong(day)} ==`, '');
    for (const p of list) {
      lines.push(`${who(p)}, ${gmWhen(p)}`);
      if (p.text) lines.push(p.text);
      for (const m of p.media || []) {
        // Zähler pro Tag und Person: zwei Beiträge am selben Tag überschreiben sich sonst
        const base = `${day}_${safe(who(p))}`, n = (cnt.get(base) || 0) + 1;
        cnt.set(base, n);
        const fn = `${T('Medien')}/${base}_${n}.${ext(m.mime)}`;
        const b = await gmBlob(gmPath(gid, m.id));
        if (b) { files.push([fn, new Uint8Array(await b.arrayBuffer())]); lines.push(`[${fn}]`); } else miss.push(fn);
      }
      const rx = Object.entries(p.reactions || {}).filter(([, l]) => l.length).map(([e, l]) => `${e} ${l.length}`).join('  ');
      if (rx) lines.push(rx);
      lines.push('');
    }
  }
  files.unshift([`${T('Tagebuch')}.txt`, enc.encode(lines.join('\n'))]);
  const used = new Set();
  for (const pg of gmPages(gid)) {
    let fn = `${T('Seiten')}/${safe(pg.title)}`;
    for (let i = 2; used.has(fn); i++) fn = `${T('Seiten')}/${safe(pg.title)} (${i})`;
    used.add(fn);
    files.push([`${fn}.txt`, enc.encode(`${pg.title || ''}\n\n${pg.text || ''}`)]);
  }
  const blob = zipStore(files), name = `${safe(g.name)}.zip`;
  const file = new File([blob], name, { type: 'application/zip' });
  if (navigator.canShare?.({ files: [file] }) && matchMedia('(pointer: coarse)').matches) {
    try { await navigator.share({ files: [file], title: g.name }); toast(miss.length ? T('Gesichert. {n} Fotos oder Memos fehlen, weil sie gerade nicht erreichbar sind.', { n: miss.length }) : 'Gruppe gesichert'); return true; } catch (e) { if (e.name === 'AbortError') return false; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  toast(miss.length ? T('Gesichert. {n} Fotos oder Memos fehlen, weil sie gerade nicht erreichbar sind.', { n: miss.length }) : 'Gruppe gesichert');
  return true;
}

// Einfache ZIP-Datei ohne Komprimierung (Fotos und Memos sind schon komprimiert)
function zipStore(files) {
  const crcT = zipStore.t || (zipStore.t = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; }));
  const crc = d => { let c = 0xffffffff; for (let i = 0; i < d.length; i++) c = crcT[(c ^ d[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const enc = new TextEncoder(), parts = [], cen = [];
  const now = new Date(), dt = ((now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)) & 0xffff, dd = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xffff;
  let off = 0;
  for (const [path, data] of files) {
    const nm = enc.encode(path), c = crc(data);
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint16(8, 0, true);
    h.setUint16(10, dt, true); h.setUint16(12, dd, true); h.setUint32(14, c, true); h.setUint32(18, data.length, true); h.setUint32(22, data.length, true);
    h.setUint16(26, nm.length, true); h.setUint16(28, 0, true);
    parts.push(h, nm, data);
    const e = new DataView(new ArrayBuffer(46));
    e.setUint32(0, 0x02014b50, true); e.setUint16(4, 20, true); e.setUint16(6, 20, true); e.setUint16(8, 0x0800, true); e.setUint16(10, 0, true);
    e.setUint16(12, dt, true); e.setUint16(14, dd, true); e.setUint32(16, c, true); e.setUint32(20, data.length, true); e.setUint32(24, data.length, true);
    e.setUint16(28, nm.length, true); e.setUint32(42, off, true);
    cen.push(e, nm);
    off += 30 + nm.length + data.length;
  }
  const size = cen.reduce((s, x) => s + x.byteLength, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true); end.setUint32(12, size, true); end.setUint32(16, off, true);
  return new Blob([...parts, ...cen, end], { type: 'application/zip' });
}

// Ausstehende Löschung (gespeichert, damit sie auch nach dem Schließen der App ausgeführt wird)
async function gmUndoDel(key) {
  delete GM.st.dels[key];
  const [kind, id] = [key.slice(0, 1), key.slice(2)];
  if (kind === 'm') { await gmSave(); gmRefresh(); return; }
  const x = kind === 'g' ? gmGroup(id) : GM.st.posts[id];
  if (x) { x.hidden = false; x.byMe = false; }
  await gmSave();
  gmRefresh();
}
async function gmDoDel(pid, key) {
  const st = GM.st;
  if (!st?.dels[key] || GM.pid !== pid) return;
  const [kind, id] = [key.slice(0, 1), key.slice(2)];
  if (kind === 'g') {
    const r = await sbRpc(pid, 'g_delete', { p_group: id }).catch(e => (gmNetErr(e) ? { net: true } : { error: e.message }));
    if (r?.net) return; // später erneut
    delete st.dels[key];
    if (r?.error) { await gmUndoDel(key); toast(T('„{g}“ ließ sich nicht löschen. Versuch es noch einmal.', { g: gmGroup(id)?.name || '' })); return; }
    await gmFilesGone(pid, id, r.paths);
    gmDrop(id);
  } else if (kind === 'm') {
    const [post, mid] = id.split('/'), p = st.posts[post];
    const r = await sbRpc(pid, 'g_media_remove', { p_post: post, p_media: mid }).catch(e => (gmNetErr(e) ? { net: true } : { error: e.status === 404 ? 'old' : e.message }));
    if (r?.net) return; // später erneut
    delete st.dels[key];
    if (r?.error && r.error !== 'gone') { await gmUndoDel(key); toast(T(r.error === 'old' ? 'Das geht erst, wenn der Server aktualisiert ist.' : 'Das hat nicht geklappt. Versuch es noch einmal.')); return; }
    if (p) {
      p.media = (p.media || []).filter(m => m.id !== mid);
      await gmFilesGone(pid, p.group, r?.paths || []);
      if (!p.media.length && !p.text && !p.enc) gmDropPost(p);
    }
    gmSync(pid).catch(() => {});
  } else {
    const p = st.posts[id];
    st.queue = st.queue.filter(o => !(o.type === 'post' && o.id === id));
    if (p && !p.local) {
      const r = await sbRpc(pid, 'g_post_delete', { p_id: id }).catch(e => (gmNetErr(e) ? { net: true } : { error: e.message }));
      if (r?.net) return;
      delete st.dels[key];
      if (r?.error && r.error !== 'forbidden') { await gmUndoDel(key); toast('Der Beitrag ließ sich nicht löschen. Versuch es noch einmal.'); return; }
      await gmFilesGone(pid, p.group, r?.paths || []);
    } else delete st.dels[key];
    if (p) gmDropPost(p);
  }
  await gmSave();
  gmRefresh();
}

/* ---------- Beiträge ---------- */

const GMC = { items: [], gone: [] }; // Entwurf im Fenster „Beitrag schreiben“

async function gmWrite(postId = null, day = null, ret = gmDpDay()) {
  const g = gmGroup(GM.gid);
  if (!g) return;
  const p = postId ? GM.st.posts[postId] : null;
  if (p && p.author !== gmMe()) return;
  if (p?.locked) { toast(T('Dieser Beitrag ist verschlüsselt. Er wird lesbar, sobald ein anderes Mitglied die App offen hat.')); return; }
  const today = todayIso();
  GMC.items = (p?.media || []).map(m => ({ ...m, old: true }));
  GMC.gone = [];
  GMC.gid = g.id;
  const ds = p?.day || day || today;
  openModal(`
    <form class="m-form gm-compose" novalidate>
      <h2 class="m-title" id="gm-c-title">${T(p ? 'Beitrag bearbeiten' : 'Beitrag schreiben')}</h2>
      <p class="help">${esc(g.emoji || '')} ${esc(g.name)}</p>
      <div class="field"><label for="gm-day">${T('Für welchen Tag?')}</label><input type="date" id="gm-day" name="day" value="${ds}" max="${today}" required></div>
      <div class="field"><label for="gm-text">${T('Text')}</label>${listBar('gm-text', { checks: false })}<textarea id="gm-text" name="text" class="lt-ta" rows="5" maxlength="20000" placeholder="${T('Was war los? Alle in der Gruppe können es lesen.')}">${esc(p?.text || '')}</textarea></div>
      <div id="gm-media"></div>
      <input id="gm-mcount" class="sr" tabindex="-1" aria-hidden="true" value="${GMC.items.map(m => m.id).join(',')}">
      <input type="file" id="gm-file" accept="image/*" multiple hidden>
      <p class="m-error" role="alert"></p>
      <div class="m-actions">
        <button type="button" class="btn soft" data-cancel data-esc>${T('Abbrechen')}</button>
        <button class="btn primary">${T(p ? 'Speichern' : 'Beitrag teilen')}</button>
      </div>
    </form>`, { label: 'gm-c-title', onClose: () => { gmRecStop(true); gmBackTo(ret); } });
  const form = $('.gm-compose', modalLayer), box = $('.modal', modalLayer);
  gmComposeMedia();
  // Nicht aus Versehen verwerfen: Abbrechen, Escape und Tippen daneben fragen nach, wenn schon etwas drinsteht
  const tryClose = () => (modalDirty(box) || GM.rec ? askDiscard(box) : closeModal());
  $('[data-cancel]', form).addEventListener('click', tryClose);
  const bd = $('.backdrop', modalLayer);
  bd.removeAttribute('data-action');
  bd.addEventListener('click', tryClose);
  $('#gm-text', form).focus({ preventScroll: true });
  $('#gm-file', form).addEventListener('change', async ev => {
    const files = [...ev.target.files];
    ev.target.value = '';
    for (const f of files) {
      if (GMC.items.length >= 12) { toast('Höchstens 12 Fotos und Sprachmemos pro Beitrag.'); break; }
      let blob;
      try { blob = await compressImage(f); } catch { toast(T('Ein Foto konnte nicht gelesen werden. Versuch es mit einem JPEG- oder PNG-Bild.')); continue; }
      GMC.items.push({ id: uid(), type: 'photo', mime: blob.type, duration: 0, bytes: blob.size, blob });
    }
    gmComposeMedia();
  });
  form.addEventListener('submit', async ev => {
    ev.preventDefault();
    await gmRecStop();
    const fd = new FormData(form), err = $('.m-error', form);
    const text = String(fd.get('text') || '').trim(), dday = fd.get('day');
    const fresh = GMC.items.filter(m => !m.old);
    const need = fresh.reduce((s, m) => s + m.bytes, 0);
    let msg = '';
    if (!dday || !isDay(dday)) msg = 'Wähle einen Tag aus.';
    else if (dday > todayIso()) msg = 'Beiträge gibt es nur für heute und vergangene Tage.';
    else if (!text && !GMC.items.length) msg = 'Schreib etwas oder füge ein Foto oder Sprachmemo hinzu.';
    else if ((g.used || 0) + need > GM_MAX) msg = T('Dafür ist in der Gruppe nicht mehr genug Platz ({u} von {m} MB belegt). Lösche alte Fotos oder Sprachmemos.', { u: gmMB(g.used || 0), m: 200 });
    if (msg) { err.textContent = T(msg); return; }
    if (form.dataset.busy) return;
    form.dataset.busy = '1';
    // Fotos und Sprachmemos zuerst sicher ablegen. Klappt das nicht, bleibt das Fenster mit allem offen.
    try { for (const m of GMC.items) if (m.blob) await gmPut('blobs', gmPath(g.id, m.id), { blob: m.blob, pid: S.profile.id }); }
    catch (e) { delete form.dataset.busy; err.textContent = saveErrorText(e, T('Der Beitrag')); return; }
    modalClose = null;
    closeModal();
    await gmSavePost(g, p, dday, text);
    if (!ret) { GM.day = dday; GM.dayGid = g.id; } // das Tagebuch zeigt danach den Tag des Beitrags
    gmBackTo(ret ? dday : null); // zur Tagesseite des (evtl. neuen) Tages
  });
}

function gmComposeMedia() {
  const el = $('#gm-media', modalLayer);
  if (!el) return;
  const mc = $('#gm-mcount', modalLayer);
  if (mc) mc.value = GMC.items.map(m => m.id).join(',');
  const photos = GMC.items.filter(m => m.type === 'photo'), memos = GMC.items.filter(m => m.type === 'audio');
  el.innerHTML = `
    ${photos.length ? `<div class="photos gm-cphotos">${photos.map((m, i) => `<span class="photo gm-cph"><img data-cid="${m.id}" alt="${T('Foto {n}', { n: i + 1 })}"><button type="button" class="icon-btn sm gm-cx" data-cx="${m.id}" aria-label="${T('Foto {n} entfernen', { n: i + 1 })}">${ICON.x}</button></span>`).join('')}</div>` : ''}
    ${memos.length ? `<ul class="memos">${memos.map((m, i) => `<li class="memo"><span class="memo-label">${ICON.mic}${T('Sprachmemo {n}', { n: i + 1 })}<small>${fmtDur(m.duration || 0)}</small></span><audio controls preload="metadata" data-cid="${m.id}"></audio><button type="button" class="icon-btn sm" data-cx="${m.id}" aria-label="${T('Sprachmemo {n} entfernen', { n: i + 1 })}">${ICON.x}</button></li>`).join('')}</ul>` : ''}
    ${GM.rec ? `<div class="recbar" role="status"><span class="rec-dot" aria-hidden="true"></span><span class="rec-time" id="gm-rec-time">0:00</span><span class="rec-max">${T('von {t}', { t: fmtDur(GM_REC_MAX) })}</span><button type="button" class="btn danger sm" data-gm-rec="stop">${T('Aufnahme beenden')}</button></div>`
      : `<div class="media-actions"><button type="button" class="btn soft" data-gm-photo>${ICON.camera}${T('Foto hinzufügen')}</button><button type="button" class="btn soft" data-gm-rec="start">${ICON.mic}${T('Sprachmemo aufnehmen')}</button></div>`}`;
  el.querySelectorAll('[data-cid]').forEach(async x => {
    const m = GMC.items.find(i => i.id === x.dataset.cid);
    const b = m.blob || await gmBlob(gmPath(GMC.gid, m.id));
    if (b && x.isConnected) { const u = URL.createObjectURL(b); GM.urls.push(u); x.src = u; }
  });
  el.querySelectorAll('[data-cx]').forEach(b => b.addEventListener('click', () => {
    const m = GMC.items.find(i => i.id === b.dataset.cx);
    GMC.items = GMC.items.filter(i => i !== m);
    if (m?.old) GMC.gone.push(m);
    gmComposeMedia();
  }));
  $('[data-gm-photo]', el)?.addEventListener('click', () => $('#gm-file', modalLayer)?.click());
  $('[data-gm-rec="start"]', el)?.addEventListener('click', gmRecStart);
  $('[data-gm-rec="stop"]', el)?.addEventListener('click', () => gmRecStop());
}

async function gmRecStart() {
  if (GM.rec) return;
  if (GMC.items.length >= 12) { toast('Höchstens 12 Fotos und Sprachmemos pro Beitrag.'); return; }
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) { toast('Sprachmemos funktionieren hier nicht. Die App braucht dafür eine sichere Verbindung (HTTPS) und einen aktuellen Browser.'); return; }
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); } catch { toast('Kein Zugriff aufs Mikrofon. Erlaube den Zugriff in den Einstellungen und versuch es nochmal.'); return; }
  const mime = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm'].find(t => MediaRecorder.isTypeSupported?.(t));
  const mr = new MediaRecorder(stream, mime ? { mimeType: mime, audioBitsPerSecond: 48000 } : { audioBitsPerSecond: 48000 });
  const chunks = [];
  let done;
  const wait = new Promise(r => { done = r; });
  mr.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
  mr.onstop = () => {
    stream.getTracks().forEach(t => t.stop());
    const rec = GM.rec;
    clearInterval(rec?.timer);
    GM.rec = null;
    const blob = new Blob(chunks, { type: mr.mimeType || mime || 'audio/mp4' });
    if (blob.size && !rec?.discard) GMC.items.push({ id: uid(), type: 'audio', mime: blob.type, duration: Math.min(GM_REC_MAX, (Date.now() - rec.start) / 1000), bytes: blob.size, blob });
    gmComposeMedia();
    done();
  };
  mr.start(1000);
  GM.rec = { mr, start: Date.now(), wait, timer: setInterval(() => {
    const sec = (Date.now() - GM.rec.start) / 1000, t = $('#gm-rec-time');
    if (t) t.textContent = fmtDur(sec);
    if (sec >= GM_REC_MAX) { gmRecStop(); toast('Die Aufnahme wurde nach 3 Minuten automatisch beendet.'); }
  }, 250) };
  gmComposeMedia();
}
function gmRecStop(discard = false) {
  if (!GM.rec) return Promise.resolve();
  GM.rec.discard = discard;
  const { mr, wait } = GM.rec;
  if (mr.state !== 'inactive') mr.stop();
  return wait;
}

async function gmSavePost(g, old, day, text) {
  const pid = S.profile.id;
  const id = old?.id || uid();
  const media = GMC.items.map(({ id: mid, type, mime, duration, bytes }) => ({ id: mid, type, mime, duration, bytes }));
  const prev = GM.st.queue.find(o => o.type === 'post' && o.id === id);
  const opMedia = media.map(m => ({ ...m, up: !!(old?.media || []).some(x => x.id === m.id) && !(prev?.media || []).some(x => x.id === m.id && !x.up) }));
  const now = new Date().toISOString();
  GM.st.posts[id] = { ...(old || {}), id, group: g.id, author: gmMe(), author_name: S.profile.name, author_color: S.profile.color, day, text, media, reactions: old?.reactions || {}, created_at: old?.created_at || now, updated_at: now, pending: true, edited: !!old };
  gmQueue({ type: 'post', id, gid: g.id, day, text, media: opMedia });
  for (const m of GMC.gone) gmDel('blobs', gmPath(g.id, m.id)).catch(() => {});
  await gmSave();
  gmRefresh();
  if (old && old.day !== day) toastAct(T('Beitrag verschoben auf {d}', { d: fmtLong(day) }), 'Anzeigen', () => gmDayPage(day));
  else toast(old ? 'Beitrag gespeichert' : gmOnline() ? 'Beitrag geteilt' : 'Beitrag gespeichert. Er wird gesendet, sobald du online bist.');
  gmSync(pid);
}

// Von einer Tagesseite aus geöffnet: danach dorthin zurück (außer es öffnet sich gleich ein anderes Fenster)
const gmDpDay = () => $('.gm-dpage', modalLayer)?.dataset.day || null;
const gmBackTo = day => { if (day) setTimeout(() => { if (modalLayer.hidden && GM.gid) gmDayPage(day); }, 0); };

function gmPostMenu(id) {
  const p = GM.st.posts[id], ret = gmDpDay();
  if (!p || p.author !== gmMe()) return;
  openModal(`
    <h2 class="m-title" id="gm-pm-title">${T('Dein Beitrag')}</h2>
    <p class="m-text">${esc(fmtLong(p.day))}${p.text ? ` · ${esc(p.text.slice(0, 60))}${p.text.length > 60 ? '…' : ''}` : ''}</p>
    <div class="gm-macts">
      <button type="button" class="btn primary" data-pm="edit">${T('Bearbeiten')}</button>
      <button type="button" class="btn danger" data-pm="del">${ICON.trash}${T('Beitrag löschen')}</button>
      <button type="button" class="btn soft" data-action="close-modal">${T('Abbrechen')}</button>
    </div>`, { label: 'gm-pm-title', onClose: () => gmBackTo(ret) });
  $('[data-pm="edit"]', modalLayer).addEventListener('click', () => gmWrite(id, null, ret));
  $('[data-pm="del"]', modalLayer).addEventListener('click', () => gmDeletePost(id, ret));
}

async function gmDeletePost(id, ret = null) {
  const pid = S.profile.id, p = GM.st.posts[id];
  if (!p) return;
  const queued = GM.st.queue.find(o => o.type === 'post' && o.id === id);
  const sent = !(queued && !(p.created_at !== p.updated_at || p.edited));
  if (sent && !gmOnline()) { closeModal(); toast('Zum Löschen brauchst du Internet.'); return; }
  const ok = await confirmDialog({ title: 'Beitrag löschen?', text: 'Der Beitrag verschwindet für alle in der Gruppe, mit seinen Fotos und Sprachmemos.', ok: 'Beitrag löschen' });
  gmBackTo(ret);
  if (!ok) return;
  const cur = GM.st.posts[id];
  if (!cur) return;
  cur.hidden = true;
  cur.local = !sent; // noch nie gesendet: nur hier wegwerfen
  GM.st.dels[`p:${id}`] = { at: Date.now() };
  await gmSave();
  gmRefresh();
  toast('Beitrag gelöscht', () => gmUndoDel(`p:${id}`), () => gmDoDel(pid, `p:${id}`));
}

async function gmReact(id, emoji, on) {
  const p = GM.st.posts[id], me = gmMe();
  if (!p || p.pending) { toast('Reagieren geht, sobald der Beitrag gesendet ist.'); return; }
  const l = (p.reactions[emoji] || []).filter(u => u !== me);
  if (on ?? !(p.reactions[emoji] || []).includes(me)) l.push(me);
  p.reactions = { ...p.reactions, [emoji]: l };
  const want = l.includes(me);
  GM.st.queue = GM.st.queue.filter(o => !(o.type === 'react' && o.id === id && o.emoji === emoji));
  gmQueue({ type: 'react', id, gid: p.group, emoji, on: want });
  await gmSave();
  gmRefresh();
  gmSync(S.profile.id);
}

function gmReactPick(id) {
  const p = GM.st.posts[id], g = p && gmGroup(p.group), ret = gmDpDay();
  if (!p) return;
  const me = gmMe();
  const render = () => {
    const who = Object.entries(p.reactions || {}).filter(([, l]) => l.length);
    return `<h2 class="m-title" id="gm-r-title">${T('Reagieren')}</h2>
      <p class="help">${T('Tipp: Zweimal schnell auf einen Beitrag tippen gibt ein ❤️.')}</p>
      <div class="gm-rpick" role="group" aria-label="${T('Reaktionen')}">${GM_EMOJI.map(e => `<button type="button" class="gm-rp" data-e="${e}" aria-pressed="${(p.reactions[e] || []).includes(me)}" aria-label="${esc(T('{e} setzen oder wegnehmen', { e }))}">${e}</button>`).join('')}</div>
      <h3 class="gm-mh">${T('Wer hat reagiert?')}</h3>
      ${who.length ? `<ul class="gm-rwho">${who.map(([e, l]) => `<li><span aria-hidden="true">${e}</span><span>${esc(l.map(u => gmName(g, u)).join(', '))}</span></li>`).join('')}</ul>` : `<p class="help">${T('Noch niemand.')}</p>`}
      <div class="m-actions"><button type="button" class="btn primary" data-action="close-modal">${T('Fertig')}</button></div>`;
  };
  // Eine Auswahl genügt: Reaktion setzen (oder wegnehmen) und schließen
  openModal(render(), { label: 'gm-r-title', onClose: () => gmBackTo(ret) });
  modalLayer.querySelectorAll('.gm-rp').forEach(b => b.addEventListener('click', () => { closeModal(); gmReact(id, b.dataset.e); }));
}

function gmViewPhoto(path) {
  gmBlob(path).then(b => {
    if (!b) { toast('Das Foto ist gerade nicht erreichbar. Versuch es mit Internet noch einmal.'); return; }
    const u = URL.createObjectURL(b);
    openModal(`<div class="lightbox"><img src="${u}" alt="${T('Foto')}"><div class="lb-actions"><button class="btn soft" data-action="close-modal">${T('Schließen')}</button></div></div>`, { wide: true, onClose: () => URL.revokeObjectURL(u) });
  });
}

/* ---------- Seiten ---------- */

// Tagesseite: alle Beiträge eines Tages, mit Blättern zum vorigen und nächsten Tag
function gmDayPage(day) {
  const g = gmGroup(GM.gid);
  if (!g) return;
  let cur = day;
  const inner = d => {
    const all = gmDays(g.id), days = all.map(([x]) => x);
    const i = days.indexOf(d), list = all.find(([x]) => x === d)?.[1] || [];
    const older = days[i + 1], newer = i > 0 ? days[i - 1] : undefined;
    return `<div class="gm-dnav">
        <button type="button" class="icon-btn" data-dp="${older || ''}" aria-label="${T('Vorheriger Tag mit Beiträgen')}" ${older ? '' : 'disabled'}>${ICON.left}</button>
        <div class="gm-dtitle"><b>${esc(fmtLong(d))}</b><small>${i < 0 ? '' : T('Seite {n} von {m}', { n: days.length - i, m: days.length })}</small></div>
        <button type="button" class="icon-btn" data-dp="${newer || ''}" aria-label="${T('Nächster Tag mit Beiträgen')}" ${newer ? '' : 'disabled'}>${ICON.right}</button>
      </div>
      ${list.map(p => gmPostHTML(g, p)).join('') || `<p class="gm-none">${T('An diesem Tag gibt es keine Beiträge mehr.')}</p>`}
      <button type="button" class="btn soft" data-dp-write>${ICON.plus}${T('Beitrag für diesen Tag')}</button>`;
  };
  // Blättern tauscht nur den Inhalt, die Seite selbst bleibt stehen
  const draw = d => {
    const el = $('.gm-dpage', modalLayer);
    if (!el) return;
    cur = d;
    el.dataset.day = d;
    el.innerHTML = inner(d);
    gmHydrate(el);
    el.querySelectorAll('[data-dp]').forEach(b => b.addEventListener('click', () => b.dataset.dp && draw(b.dataset.dp)));
    $('[data-dp-write]', el).addEventListener('click', () => gmWrite(null, d));
  };
  openModal(`
    <header class="page-head">
      <button class="page-back" data-action="close-modal">${ICON.left}<span>${T('Zurück')}</span></button>
      <h2 id="page-title">${esc(g.name)}</h2>
    </header>
    <div class="menu gm-dpage" data-day="${day}"></div>`, { page: true, onClose: () => { gmModalRefresh = null; } });
  draw(day);
  const box = $('.modal', modalLayer);
  // Wischen nach links oder rechts blättert
  let sx = null, sy = null;
  box.addEventListener('touchstart', e => { sx = e.touches[0].clientX; sy = e.touches[0].clientY; }, { passive: true });
  box.addEventListener('touchend', e => {
    if (sx == null) return;
    const dx = e.changedTouches[0].clientX - sx, dy = e.changedTouches[0].clientY - sy;
    sx = null;
    if (Math.abs(dx) < 70 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
    $(`.gm-dnav [data-dp]:${dx < 0 ? 'last' : 'first'}-child:not([disabled])`, box)?.click();
  }, { passive: true });
  gmModalRefresh = () => draw(cur);
}

// Pfeiltasten blättern auf der Tagesseite
document.addEventListener('keydown', e => {
  if (!['ArrowLeft', 'ArrowRight'].includes(e.key) || !$('.gm-dpage', modalLayer) || e.target.matches?.('input, textarea')) return;
  $(`.gm-dnav [data-dp]:${e.key === 'ArrowRight' ? 'last' : 'first'}-child:not([disabled])`, modalLayer)?.click();
});

let gmPageT = 0;
function gmPage(id = null) {
  const g = gmGroup(GM.gid);
  if (!g) return;
  const isNew = !id;
  id = id || uid();
  const pg = GM.st.pages[id] || { id, group: g.id, author: gmMe(), title: '', text: '', rev: 0 };
  if (pg.locked) { toast(T('Diese Seite ist verschlüsselt. Sie wird lesbar, sobald ein anderes Mitglied die App offen hat.')); return; }
  if (isNew && gkOn(g.id) && !gkCur(g.id)) { toast(T('Neue Seiten gehen, sobald dieses Gerät den Schlüssel der Gruppe hat. Er kommt, sobald ein anderes Mitglied die App offen hat.')); return; }
  const canDel = !isNew && (pg.author === gmMe() || gmOwner(g));
  let base = { title: pg.title, text: pg.text, rev: pg.rev };
  openModal(`
    <header class="page-head">
      <button class="page-back" data-action="close-modal" aria-label="${esc(T('Zurück zu {g}', { g: g.name }))}">${ICON.left}<span>${T('Zurück')}</span></button>
      <h2 id="page-title" class="sr">${esc(pg.title || T('Neue Seite'))}</h2>
      <button class="page-done" data-action="close-modal">${T('Fertig')}</button>
    </header>
    <form class="menu gm-pageed" novalidate>
      <div class="gm-pe-head">
        <label class="sr" for="gm-pt">${T('Titel')}</label>
        <input id="gm-pt" class="gm-pt" maxlength="80" placeholder="${T('Titel, z. B. Gesamtnotiz')}" value="${esc(pg.title)}" autocomplete="off">
      </div>
      <p class="help gm-pe-meta">${isNew ? T('Neue Seite: Alle in der Gruppe können sie bearbeiten.') : esc(T('Zuletzt geändert von {w}', { w: gmName(g, pg.edited_by || pg.author) }))}</p>
      ${listBar('gm-ptx')}
      <label class="sr" for="gm-ptx">${T('Text')}</label>
      <textarea id="gm-ptx" class="lt-ta gm-ptx" data-live rows="12" maxlength="50000" placeholder="${T('Schreib los. Kästchen zum Abhaken fügst du über die Leiste oben ein.')}">${esc(pg.text)}</textarea>
      <p class="saved" id="gm-psaved" aria-live="polite"></p>
      ${canDel ? `<button type="button" class="btn danger" data-pg-del>${ICON.trash}${T('Seite löschen')}</button>` : ''}
    </form>`, { page: true, onClose: () => { clearTimeout(gmPageT); flush(); gmModalRefresh = null; } });
  const t = $('#gm-pt', modalLayer), x = $('#gm-ptx', modalLayer), saved = $('#gm-psaved', modalLayer);
  const flush = () => {
    const title = t.value.trim(), text = x.value;
    if (title === base.title && text === base.text) return;
    if (isNew && !title && !text.trim()) return;
    const cur = GM.st.pages[id];
    GM.st.pages[id] = { ...(cur || pg), title, text, edited_by: gmMe(), updated_at: new Date().toISOString(), pending: true };
    gmQueue({ type: 'page', id, gid: g.id, title, text, base: { ...base } });
    base = { title, text, rev: base.rev };
    gmSave();
    saved.textContent = T(gmOnline() ? 'Gespeichert' : 'Gespeichert, wird gesendet, sobald du online bist');
    const meta = $('.gm-pe-meta', modalLayer);
    if (meta) meta.textContent = T('Zuletzt geändert von {w}', { w: T('Du') });
    gmSync(S.profile.id).then(() => {
      if (GM.merged === id && $('.gm-pageed', modalLayer) && document.activeElement !== x && !x._live?.contains(document.activeElement)) { GM.merged = null; const p2 = GM.st.pages[id]; if (p2) { x.value = p2.text; t.value = p2.title; ltShow(x); base = { title: p2.title, text: p2.text, rev: p2.rev }; saved.textContent = T('Jemand hat gleichzeitig geändert. Beide Änderungen sind jetzt drin.'); } }
    });
  };
  const soon = () => { saved.textContent = ''; clearTimeout(gmPageT); gmPageT = setTimeout(flush, 1500); };
  const h2 = $('#page-title', modalLayer);
  t.addEventListener('input', () => { h2.textContent = t.value.trim() || T('Neue Seite'); soon(); });
  x.addEventListener('input', soon);
  // Abhaken in der Liste sofort speichern, damit „Zuletzt geändert“ gleich stimmt
  x.addEventListener('lt-tick', () => { clearTimeout(gmPageT); flush(); });
  // Tippen auf ☐ bzw. ☑ am Zeilenanfang hakt ab (oder wieder auf)
  x.addEventListener('click', () => {
    const v = x.value, s = x.selectionStart;
    if (s !== x.selectionEnd) return;
    const a = lineStartOf(v, s);
    if (s - a > 1 || !isChk(lineKind(v.slice(a)))) return;
    const i = v.slice(0, a).split('\n').length - 1;
    const nv = toggleLineText(v, i);
    if (nv === v) return;
    x.value = nv;
    x.setSelectionRange(a, a);
    fireInput(x);
  });
  $('.gm-pageed', modalLayer).addEventListener('submit', e => e.preventDefault());
  $('[data-pg-del]', modalLayer)?.addEventListener('click', () => { clearTimeout(gmPageT); flush(); gmModalRefresh = null; gmDeletePage(id); });
  // Neue Fassung von anderen übernehmen, solange hier nichts ungespeichert ist
  gmModalRefresh = () => {
    const p2 = GM.st.pages[id];
    if (!p2 || p2.pending || !$('.gm-pageed', modalLayer) || [t, x].includes(document.activeElement) || x._live?.contains(document.activeElement)) return;
    if (t.value.trim() !== base.title || x.value !== base.text) return;
    if (p2.rev !== base.rev) { t.value = p2.title; x.value = p2.text; ltShow(x); base = { title: p2.title, text: p2.text, rev: p2.rev }; }
  };
  if (isNew) t.focus();
}

async function gmDeletePage(id) {
  const pid = S.profile.id, pg = GM.st.pages[id];
  if (!pg) { closeModal(); return; }
  if (!gmOnline()) { toast('Zum Löschen brauchst du Internet.'); return; }
  const ok = await confirmDialog({ title: T('„{t}“ löschen?', { t: pg.title || T('Ohne Titel') }), text: T('Die Seite verschwindet für alle in der Gruppe.'), ok: 'Seite löschen' });
  if (!ok) return;
  // Erst die eigenen ungesendeten Änderungen senden, damit „Rückgängig“ den letzten Stand zurückholt
  await gmSync(pid);
  const r = await sbRpc(pid, 'g_page_delete', { p_id: id, p_undo: false }).catch(e => ({ error: e.message }));
  if (r?.error) { toast(T('Die Seite ließ sich nicht löschen.')); return; }
  delete GM.st.pages[id];
  await gmSave();
  gmRefresh();
  toast('Seite gelöscht', async () => {
    await sbRpc(pid, 'g_page_delete', { p_id: id, p_undo: true }).catch(() => {});
    GM.st.pages[id] = pg;
    await gmSync(pid);
  });
}

/* ---------- Öffnen, Neu-Markierung, Abgleich-Takt ---------- */

function gmOpen(gid) {
  GM.gid = gid;
  GM.tab = 'diary';
  // Start: der neueste Tag mit neuen Beiträgen, sonst heute (oder der letzte Tag mit Beiträgen)
  GM.day = gmPosts(gid).filter(gmIsNew).map(p => p.day).sort().pop() || null;
  GM.dayGid = gid;
  // Neu ist, was seit dem letzten Öffnen von anderen kam. Die Markierung bleibt sichtbar, bis man die Gruppe verlässt.
  GM.fresh = new Set(gmPosts(gid).filter(gmIsNew).map(p => p.id));
  GM.st.seen[gid] = Math.max(GM.st.seen[gid] || 0, gmAt(GM.st.since) || Date.now(), ...gmPosts(gid).map(p => gmAt(p.created_at)));
  gmSave();
  gmBadgeSave();
  renderGm($('#view'));
  gmTabBadge();
  window.scrollTo(0, 0);
}

// Aus der Glocke: Gruppe öffnen und, wenn ein Tag dabei ist, gleich dessen Tagesseite
async function gmOpenFromBell(gid, day) {
  await gmLoad(S.profile.id);
  if (S.view !== 'shared') { if (sheetOpen) closeSheet(); if (S.view === 'diary') leaveDiaryView(); S.view = 'shared'; store.set('hk.view', S.view); renderApp(); }
  if (!gmGroup(gid) || gmGroup(gid).status !== 'accepted') { toast('Diese Gruppe gibt es für dich nicht mehr.'); return; }
  gmOpen(gid);
  if (day && gmPosts(gid).some(p => p.day === day)) gmGoDay(day);
}

// Im Tagebuch zu einem Tag springen (mit kurzer Blätter-Bewegung wie im eigenen Tagebuch)
// Monatskalender zum Springen: Punkte zeigen Tage mit Beiträgen, Zukunft ist gesperrt. Pfeiltasten wandern durch die Tage.
function gmCal(gid) {
  const g = gmGroup(gid);
  if (!g) return;
  const today = todayIso(), cur = gmCurDay(gid);
  const cnt = new Map(gmDays(gid).map(([d, l]) => [d, l.length]));
  let ym = cur.slice(0, 7);
  const wd = [...Array(7)].map((_, i) => new Date(2024, 0, 1 + i)); // 1.1.2024 war ein Montag
  const grid = (focus = cur) => {
    const [y, m] = ym.split('-').map(Number);
    const first = new Date(y, m - 1, 1), n = new Date(y, m, 0).getDate(), lead = (first.getDay() + 6) % 7;
    const cells = [...Array(lead).fill(''), ...[...Array(n)].map((_, i) => iso(new Date(y, m - 1, i + 1)))];
    while (cells.length % 7) cells.push('');
    const tabDay = focus.startsWith(ym) && focus <= today ? focus : cells.find(d => d && d <= today);
    const rows = [];
    for (let i = 0; i < cells.length; i += 7) rows.push(`<tr>${cells.slice(i, i + 7).map(d => {
      if (!d) return '<td></td>';
      const c = cnt.get(d) || 0, fut = d > today;
      const lbl = `${fmtLong(d)}${c ? ', ' + T(c === 1 ? '1 Beitrag' : '{n} Beiträge', { n: c }) : ''}`;
      return `<td><button type="button" class="gmc-d${c ? ' has' : ''}${d === today ? ' today' : ''}${d === cur ? ' sel' : ''}" data-d="${d}" tabindex="${d === tabDay ? 0 : -1}" aria-label="${esc(lbl)}"${d === cur ? ' aria-pressed="true"' : ''}${d === today ? ' aria-current="date"' : ''}${fut ? ' disabled' : ''}>${Number(d.slice(8))}${c ? '<i aria-hidden="true"></i>' : ''}</button></td>`;
    }).join('')}</tr>`);
    $('.gmc-m', modalLayer).textContent = first.toLocaleDateString(LOC(), { month: 'long', year: 'numeric' });
    $('[data-gmc=next]', modalLayer).disabled = ym >= today.slice(0, 7);
    $('.gmc tbody', modalLayer).innerHTML = rows.join('');
    return tabDay;
  };
  openModal(`
    <h2 class="m-title" id="gmc-t">${T('Tag wählen')}</h2>
    <div class="gmc-head">
      <button type="button" class="icon-btn" data-gmc="prev" aria-label="${T('Voriger Monat')}">${ICON.left}</button>
      <b class="gmc-m" id="gmc-m" aria-live="polite"></b>
      <button type="button" class="icon-btn" data-gmc="next" aria-label="${T('Nächster Monat')}">${ICON.right}</button>
    </div>
    <table class="gmc" aria-labelledby="gmc-m">
      <thead><tr>${wd.map(d => `<th scope="col" abbr="${esc(d.toLocaleDateString(LOC(), { weekday: 'long' }))}">${esc(d.toLocaleDateString(LOC(), { weekday: 'short' }).replace('.', '').slice(0, 2))}</th>`).join('')}</tr></thead>
      <tbody></tbody>
    </table>
    <p class="help gmc-key"><i aria-hidden="true"></i>${T('Tage mit Beiträgen')}</p>
    <div class="m-actions">
      <button type="button" class="btn soft" data-gmc="today">${T('Heute')}</button>
      <button type="button" class="btn soft" data-action="close-modal">${T('Abbrechen')}</button>
    </div>`, { label: 'gmc-t' });
  const box = $('.modal', modalLayer);
  const focusDay = d => $(`.gmc-d[data-d="${d}"]`, box)?.focus();
  focusDay(grid());
  const pick = d => { closeModal(); gmGoDay(d, true); };
  const shift = (d, k) => { const x = parse(d); x.setDate(x.getDate() + k); return iso(x); };
  box.addEventListener('click', ev => {
    const b = ev.target.closest('.gmc-d, [data-gmc]');
    if (!b || b.disabled) return;
    if (b.dataset.d) { pick(b.dataset.d); return; }
    const a = b.dataset.gmc;
    if (a === 'today') { pick(today); return; }
    const [y, m] = ym.split('-').map(Number);
    ym = iso(new Date(y, m - 1 + (a === 'next' ? 1 : -1), 1)).slice(0, 7);
    grid();
    if (b.disabled) $('[data-gmc=prev]', box).focus();
  });
  box.addEventListener('keydown', ev => {
    const b = ev.target.closest('.gmc-d');
    const k = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[ev.key];
    if (!b || !k) return;
    ev.preventDefault();
    let d = shift(b.dataset.d, k);
    if (d > today) d = today;
    if (!d.startsWith(ym)) { ym = d.slice(0, 7); grid(d); }
    else box.querySelectorAll('.gmc-d').forEach(x => { x.tabIndex = x.dataset.d === d ? 0 : -1; });
    focusDay(d);
  });
}

function gmGoDay(ds, focusPick = false) {
  const today = todayIso();
  if (ds > today) ds = today;
  const dir = ds < gmCurDay(GM.gid) ? -1 : 1;
  // Fokus bleibt auf dem Pfeil, mit dem man geblättert hat
  const nb = document.activeElement?.closest?.('.gm-dnav-in [data-action=gm-day]');
  const side = nb ? (nb.matches(':first-child') ? 'first' : 'last') : '';
  GM.day = ds === today ? null : ds;
  GM.dayGid = GM.gid;
  GM.tab = 'diary';
  const el = $('#view');
  renderGm(el).then(() => {
    const sec = $('.gm-day', el);
    if (sec && typeof slideIn === 'function') slideIn(sec, dir);
    const nav = $('.gm-dnav-in', el);
    if (nav && nav.getBoundingClientRect().top < 0) nav.scrollIntoView({ block: 'start' });
    if (side) ($(`.gm-dnav-in [data-action=gm-day]:${side}-child:not([disabled])`, el) || $('#gm-pick', el))?.focus({ preventScroll: true });
    else if (focusPick) $('#gm-pick', el)?.focus({ preventScroll: true });
    const ann = $('#gm-ann', el);
    if (ann) ann.textContent = `${relLabel(gmCurDay(GM.gid))} ${fmtLong(gmCurDay(GM.gid))}`.trim();
  });
}

setInterval(() => {
  if (S.screen === 'app' && S.view === 'shared' && !document.hidden && hasAcct()) gmSync(S.profile.id);
}, 60000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && S.screen === 'app' && S.view === 'shared' && hasAcct() && Date.now() - GM.lastSync > 20000) gmSync(S.profile.id);
});
window.addEventListener('online', () => { if (S.screen === 'app' && hasAcct()) gmSync(S.profile.id); });
window.addEventListener('offline', () => gmRefresh());
// Ein offener Abgleich, der wegen Tippens oder Abspielen warten musste, wird nachgeholt
document.addEventListener('focusout', () => setTimeout(() => { if (GM.dirty && S.view === 'shared') gmRefresh(); }, 0));
document.addEventListener('pause', () => { if (GM.dirty && S.view === 'shared') gmRefresh(); }, true);

// Herunterziehen am oberen Rand gleicht ab
(() => {
  let p = null;
  document.addEventListener('touchstart', e => {
    p = null;
    if (S.screen !== 'app' || S.view !== 'shared' || !modalLayer.hidden || window.scrollY > 0 || e.touches.length !== 1) return;
    if (!e.target.closest('#view') || e.target.closest('input, textarea, audio')) return;
    p = { y: e.touches[0].clientY, x: e.touches[0].clientX, dy: 0 };
  }, { passive: true });
  document.addEventListener('touchmove', e => {
    if (!p) return;
    p.dy = e.touches[0].clientY - p.y;
    if (Math.abs(e.touches[0].clientX - p.x) > Math.abs(p.dy)) { p = null; return; }
    const v = $('.gm', $('#view'));
    if (v) { v.style.transform = `translateY(${Math.min(70, Math.max(0, p.dy) / 2)}px)`; v.classList.toggle('pulling', p.dy > 110); }
  }, { passive: true });
  document.addEventListener('touchend', async () => {
    if (!p) return;
    const go = p.dy > 110;
    p = null;
    const v = $('.gm', $('#view'));
    if (v) { v.style.transition = 'transform .2s'; v.style.transform = ''; v.classList.remove('pulling'); setTimeout(() => { v.style.transition = ''; }, 220); }
    if (go) { toast(gmOnline() ? 'Wird abgeglichen …' : 'Offline: Du siehst den letzten Stand.'); if (await gmSync(S.profile.id, { loud: true })) toast('Alles abgeglichen'); }
  }, { passive: true });
})();

Object.assign(actions, {
  'gm-acct': () => acctSetupDialog(),
  'gm-sync': async () => { if (await gmSync(S.profile.id, { loud: true })) toast('Alles abgeglichen'); },
  'gm-new': gmNewGroup,
  'gm-answer': el => gmAnswer(el.dataset.id, el.dataset.a === '1'),
  'gm-open': el => gmOpen(el.dataset.id),
  'gm-sec': el => { GM.sec = el.dataset.s === 'friends' ? 'friends' : 'groups'; store.set('hk.gmSec', GM.sec); renderGm($('#view')).then(() => $(`[data-action="gm-sec"][data-s="${GM.sec}"]`)?.focus({ preventScroll: true })); },
  'gm-back': () => { GM.gid = null; GM.fresh = new Set(); renderGm($('#view')); window.scrollTo(0, 0); },
  'gm-tab': el => { GM.tab = el.dataset.t; renderGm($('#view')); $(`[data-action="gm-tab"][data-t="${GM.tab}"]`)?.focus({ preventScroll: true }); },
  'gm-menu': gmMenu,
  'gm-write': el => gmWrite(null, el.dataset.day || (GM.tab === 'diary' && GM.gid ? gmCurDay(GM.gid) : null) || null),
  'gm-day': el => { if (el.dataset.day) gmGoDay(el.dataset.day); },
  'gm-post-menu': el => gmPostMenu(el.dataset.id),
  'gm-react': el => gmReact(el.dataset.id, el.dataset.e),
  'gm-react-pick': el => gmReactPick(el.dataset.id),
  'gm-retry': el => gmRetry(el.dataset.id),
  'gm-photo': el => gmViewPhoto(el.dataset.path),
  'gm-daypage': el => gmDayPage(el.dataset.day),
  'gm-page': el => gmPage(el.dataset.id),
  'gm-page-new': () => gmPage(),
});

// Doppeltippen auf Text oder Foto eines Beitrags gibt ein ❤️ (wie bei Instagram; nimmt es nie weg).
// Das Foto öffnet sich beim einfachen Tipp erst nach kurzer Pause, damit ein zweiter Tipp noch zählt.
(() => {
  let last = null, photoT = 0;
  const heart = (post, x, y) => {
    const id = post.dataset.id, p = GM.st.posts[id];
    if (!p || p.pending) return;
    if (!(p.reactions?.['❤️'] || []).includes(gmMe())) gmReact(id, '❤️', true);
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const r = post.getBoundingClientRect(), h = document.createElement('span');
    h.className = 'gm-heart';
    h.setAttribute('aria-hidden', 'true');
    h.textContent = '❤️';
    h.style.left = `${x - r.left}px`;
    h.style.top = `${y - r.top}px`;
    post.append(h);
    setTimeout(() => h.remove(), 800);
  };
  document.addEventListener('click', e => {
    const post = e.target.closest?.('.gm-post[data-id]');
    if (!post || e.detail === 0) return;
    const ph = e.target.closest('.gm-photos .photo');
    if (e.target.closest('button, a, audio, input, textarea') && !ph) { last = null; return; }
    const now = Date.now();
    if (last && last.post === post && now - last.t < 320 && Math.hypot(e.clientX - last.x, e.clientY - last.y) < 40) {
      e.preventDefault(); e.stopPropagation();
      clearTimeout(photoT);
      last = null;
      const sel = getSelection();
      if (sel && !sel.isCollapsed && post.contains(sel.anchorNode)) sel.removeAllRanges();
      heart(post, e.clientX, e.clientY);
      return;
    }
    last = { post, t: now, x: e.clientX, y: e.clientY };
    // Mit der Maus öffnet sich das Foto sofort (Doppelklick auf den Text gibt weiter ein ❤️)
    if (ph && e.pointerType !== 'mouse') {
      e.preventDefault(); e.stopPropagation();
      photoT = setTimeout(() => gmViewPhoto(ph.dataset.path), 320);
    }
  }, true);
  // Doppelklick markiert im Beitrag kein Wort
  document.addEventListener('mousedown', e => {
    if (e.detail > 1 && e.target.closest?.('.gm-post[data-id]') && !e.target.closest('input, textarea, [contenteditable]')) e.preventDefault();
  }, true);
})();

// Lange auf eine Reaktion drücken zeigt, wer reagiert hat
(() => {
  let t = 0;
  document.addEventListener('pointerdown', e => {
    const b = e.target.closest('.gm-rc[data-id]');
    clearTimeout(t);
    if (!b) return;
    t = setTimeout(() => { swallowClick = Date.now(); gmReactPick(b.dataset.id); }, 550);
  });
  ['pointerup', 'pointercancel', 'pointerleave', 'scroll'].forEach(ev => document.addEventListener(ev, () => clearTimeout(t), true));
})();
