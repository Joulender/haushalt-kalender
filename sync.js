'use strict';
// Online-Sicherung: legt jedes Profil automatisch in einem privaten GitHub-Repository ab.
// Pro Profil: profiles/<id>/data.json (Text) und profiles/<id>/media/<id>.<ext> (jede Datei nur einmal).
// Optional mit eigenem Passwort verschlüsselt (AES-GCM, Schlüssel per PBKDF2 aus dem Passwort).

const CLOUD_DEFAULT_REPO = 'Racccoooooon/haushalt-backups';
const CLOUD_DELAY_MS = 8000;

const cloudCfg = () => store.get('hk.cloud', { token: '', repo: CLOUD_DEFAULT_REPO });
const setCloudCfg = c => store.set('hk.cloud', c);
const cloudApi = () => store.get('hk.cloud.api', 'https://api.github.com');
const pcfgKey = pid => `hk.cloud.${pid}`;
const pCloud = pid => store.get(pcfgKey(pid), null);
const setPCloud = (pid, c) => store.set(pcfgKey(pid), c);

/* ---------- Base64 & Krypto ---------- */

function bytesToB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function b64ToBytes(b64) {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}
const textBytes = t => new TextEncoder().encode(t);

async function sha256Hex(bytes) {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...h].map(b => b.toString(16).padStart(2, '0')).join('');
}

const KDF_ITER = 600000;
async function deriveKey(password, saltB64, iterations = KDF_ITER) {
  const base = await crypto.subtle.importKey('raw', textBytes(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: b64ToBytes(saltB64), iterations }, base, 256);
  return bytesToB64(new Uint8Array(bits));
}
const aesKey = rawB64 => crypto.subtle.importKey('raw', b64ToBytes(rawB64), 'AES-GCM', false, ['encrypt', 'decrypt']);

async function encryptBytes(rawB64, bytes) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(rawB64), bytes));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv);
  out.set(ct, 12);
  return out;
}
async function decryptBytes(rawB64, bytes) {
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(0, 12) }, await aesKey(rawB64), bytes.subarray(12)));
}

/* ---------- GitHub-Zugriff ---------- */

class CloudError extends Error {
  constructor(msg, status) { super(msg); this.status = status; }
}

function cloudErrorText(status) {
  if (status === 401) return T('Der Zugangsschlüssel ist ungültig oder abgelaufen. Leg auf GitHub einen neuen an und trag ihn hier ein.');
  if (status === 403) return T('Der Zugangsschlüssel darf in diesem Speicher nichts ändern. Gib ihm auf GitHub das Recht „Contents: Read and write“.');
  if (status === 429) return T('GitHub bremst gerade, weil viel auf einmal gesichert wird. Die Sicherung läuft in ein paar Minuten von selbst weiter.');
  if (status === 404) return T('Der Speicherort wurde nicht gefunden, oder der Zugangsschlüssel hat keinen Zugriff darauf.');
  if (status === 0) return T('Keine Verbindung zu GitHub. Die Sicherung wird nachgeholt, sobald du online bist.');
  return T('GitHub hat die Sicherung abgelehnt (Fehler {s}). Sie wird später erneut versucht.', { s: status });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// GitHub erlaubt mit einem persönlichen Zugangsschlüssel etwa 5000 Anfragen pro Stunde, Schreibzugriffe zusätzlich
// nur gebremst (ungefähr 80 pro Minute, 500 pro Stunde). Fotos werden einzeln hochgeladen: Bei vielen auf einmal
// greift das Ratenlimit unten, und der Rest geht in der nächsten Runde hoch.
async function gh(method, path, opts = {}) {
  for (let attempt = 0; ; attempt++) {
    try { return await ghOnce(method, path, opts); } catch (err) {
      // Ratenlimit: kurz warten und erneut versuchen, längere Sperren der nächsten Runde überlassen
      if (err.status === 429 && err.wait <= 60000 && attempt < 3) { await sleep(err.wait); continue; }
      throw err;
    }
  }
}

async function ghOnce(method, path, { body, raw = false, cfg = cloudCfg() } = {}) {
  const enc = path.split('/').map(encodeURIComponent).join('/');
  let res;
  try {
    res = await fetch(`${cloudApi()}/repos/${cfg.repo}/contents/${enc}`, {
      method,
      cache: 'no-store',
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        Accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github.object+json',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new CloudError(cloudErrorText(0), 0);
  }
  if (res.status === 404 && method === 'GET') return null;
  if (!res.ok) {
    const limited = res.status === 429 || (res.status === 403 && (res.headers.get('x-ratelimit-remaining') === '0' || res.headers.has('retry-after')));
    if (limited) {
      const reset = Number(res.headers.get('x-ratelimit-reset')) * 1000;
      const err = new CloudError(cloudErrorText(429), 429);
      err.wait = Number(res.headers.get('retry-after')) * 1000 || (reset ? reset - Date.now() : 60000);
      throw err;
    }
    const err = new CloudError(cloudErrorText(res.status), res.status);
    if (res.status === 422) { try { err.detail = (await res.json()).message || ''; } catch { err.detail = ''; } }
    throw err;
  }
  if (raw) return new Uint8Array(await res.arrayBuffer());
  return res.json();
}

async function checkRepo(cfg) {
  let res;
  try {
    res = await fetch(`${cloudApi()}/repos/${cfg.repo}`, { cache: 'no-store', headers: { Authorization: `Bearer ${cfg.token}`, Accept: 'application/vnd.github+json' } });
  } catch { throw new CloudError(cloudErrorText(0), 0); }
  if (!res.ok) throw new CloudError(cloudErrorText(res.status), res.status);
  const info = await res.json();
  if (info.private === false) throw new CloudError(T('Dieser Speicher ist öffentlich. Nimm ein privates Repository, sonst könnte jeder deine Daten lesen.'), 400);
  if (info.permissions && info.permissions.push === false) throw new CloudError(cloudErrorText(403), 403);
}

// Für Formulare: Fehlertext statt Ausnahme, damit das Fenster offen bleibt
async function checkRepoMsg(cfg) {
  const err = $('.m-form .m-error');
  if (err) err.textContent = T('Verbindung wird geprüft …');
  try { await checkRepo(cfg); return ''; } catch (e) { return e.message; }
}

async function putFile(path, bytes, message, sha) {
  return gh('PUT', path, { body: { message, content: bytesToB64(bytes), ...(sha ? { sha } : {}) } });
}

/* ---------- Sichern ---------- */

const extOf = m => (m.type === 'audio' ? (m.mime?.includes('webm') ? 'webm' : m.mime?.includes('ogg') ? 'ogg' : 'm4a') : 'jpg');
const mediaPath = (pid, m, encrypted) => `profiles/${pid}/media/${m.id}.${encrypted ? 'bin' : extOf(m)}`;

// „Heute beim Öffnen zeigen“: Wert und Zeitstempel, nur wenn beides gültig ist. Zeiten aus der Zukunft (falsche Uhr) zählen als jetzt.
const todayOf = p => (typeof p?.today === 'boolean' && Number.isFinite(p.todayAt) && p.todayAt > 0 ? { today: p.today, todayAt: Math.min(p.todayAt, Date.now()) } : {});

function cloudDoc(profile, snap) {
  return {
    app: 'haushalt-kalender', version: 1, kind: 'online-backup',
    profile: { id: profile.id, name: profile.name, color: profile.color, ...(profile.lang ? { lang: profile.lang } : {}), ...todayOf(profile), metaAt: profile.metaAt || 0, pin: profile.pin || null, createdAt: profile.createdAt, ...(profile.travel ? { travel: profile.travel } : {}), ...(profile.tpls?.length ? { tpls: profile.tpls } : {}), ...(profile.friends?.length ? { friends: profile.friends } : {}), ...(profile.fcats?.length ? { fcats: profile.fcats } : {}) },
    notes: snap.notes, entries: snap.entries,
    diary: snap.diary.map(d => ({ ...d })),
    media: snap.media.map(m => ({ id: m.id, date: m.date, type: m.type, mime: m.mime, duration: m.duration || 0, createdAt: m.createdAt, ...(m.updatedAt ? { updatedAt: m.updatedAt } : {}) })),
    deleted: tombs(profile.id),
  };
}

/* ---------- Gelöscht-Markierungen und Zusammenführen ---------- */

// Damit ein zweites Gerät Gelöschtes nicht wieder zurückbringt, merkt sich jedes Profil, was wann gelöscht wurde.
const TOMB_DAYS = 365;
const tombKey = pid => `hk.cloud.tomb.${pid}`;
function tombs(pid) {
  const t = store.get(tombKey(pid), {});
  const min = Date.now() - TOMB_DAYS * 86400000;
  for (const k of Object.keys(t)) if (t[k] < min) delete t[k];
  return t;
}
function addTombs(pid, ids, stamps = {}) {
  if (!pid || !ids.length || !(pCloud(pid)?.enabled || (typeof acct === 'function' && acct(pid)))) return;
  const t = tombs(pid);
  // Nie älter als die gelöschte Fassung, auch wenn die Uhr eines anderen Geräts vorgeht
  ids.forEach(id => { t[id] = Math.max(Date.now(), stamps[id] || 0); });
  store.set(tombKey(pid), t);
}

const stamp = o => o.updatedAt || o.createdAt || 0;

// Felder mit eigenem Zeitstempel. Ändern zwei Geräte gleichzeitig verschiedene Felder (z. B. Text hier, Ort dort),
// gewinnt pro Feld die neuere Änderung statt des ganzen Objekts.
const FIELD_STAMPS = { diary: [['text', 'textAt'], ['loc', 'locAt']], entries: [['date', 'dateAt'], ['end', 'dateAt'], ['rtime', 'dateAt'], ['loc', 'locAt'], ['time', 'timeAt'], ['status', 'statusAt'], ['details', 'detailsAt'], ['sdetails', 'sdetailsAt'], ['dShare', 'dShareAt']], notes: [['title', 'titleAt'], ['text', 'textAt']] };
// Diese Zeitstempel setzt das Speichern selbst, wenn sich das Feld geändert hat
const AUTO_STAMPS = { entries: { dateAt: ['date', 'end', 'rtime'] }, notes: { titleAt: ['title'], textAt: ['text'] } };
// Langer Text, auf zwei Geräten geändert, bevor sie sich abgleichen konnten: beides behalten, statt einen still zu verwerfen
const LONG_TEXT = { diary: ['text', 'textAt'], notes: ['text', 'textAt'], entries: ['details', 'detailsAt'] };
function joinTexts(a, b) {
  const key = l => l.replace(/^[☐☑] /, '').trim();
  const have = new Set(a.split('\n').map(key));
  const miss = b.split('\n').filter(l => key(l) && !have.has(key(l)));
  return miss.length ? `${a.replace(/\s+$/, '')}\n${miss.join('\n')}` : a;
}
// Übersprungene Wiederholungstage: pro Tag gewinnt die neuere Wahl (skipAt), egal welche Fassung sonst gewinnt
function mergeSkips(out, other) {
  const at = other.skipAt || {};
  const newer = Object.keys(at).filter(d => at[d] > (out.skipAt?.[d] || 0));
  if (!newer.length) return;
  if (out.recur) out.recur = { ...out.recur, skips: [...(out.recur.skips || [])] };
  out.recurPast = (out.recurPast || []).map(r => ({ ...r, skips: [...(r.skips || [])] }));
  out.skipAt = { ...(out.skipAt || {}) };
  for (const d of newer) {
    const on = !!ruleFor(other, d)?.skips?.includes(d), r = ruleFor(out, d);
    if (r) r.skips = on ? [...new Set([...r.skips, d])] : r.skips.filter(x => x !== d);
    out.skipAt[d] = at[d];
  }
}
function mergeFields(st, base, other) {
  const out = { ...base };
  if (st === 'notes') mergeSkips(out, other);
  for (const [f, at] of FIELD_STAMPS[st] || []) {
    if ((other[at] || 0) <= (base[at] || 0)) continue;
    if (other[f] === undefined) delete out[f]; else out[f] = other[f];
    out[at] = other[at];
  }
  return out;
}
// „Wo war ich“: pro Land und Hauptstadt gewinnt die neuere Änderung, auch ein Abwählen
function mergeTravel(a, b) {
  const out = { c: {}, k: {} };
  for (const m of ['c', 'k']) for (const src of [a?.[m], b?.[m]]) {
    for (const [iso, v] of Object.entries(src && typeof src === 'object' ? src : {})) {
      if (!/^[A-Z]{2}$/.test(iso) || !v || !Number.isFinite(v.at)) continue;
      const o = out[m][iso], x = v.x === true && !v.v;
      // x (automatisch Erkanntes ausgeschaltet) kennt eine ältere App-Version nicht: bei gleichem Stand bleibt es erhalten
      if (!o || v.at > o.at || (v.at === o.at && x && !o.v)) out[m][iso] = { v: !!v.v, at: v.at, ...(x ? { x: true } : {}) };
    }
  }
  return out;
}
// Vorlagen: pro Vorlage gewinnt die neuere Änderung, auch ein Löschen (del)
function cleanTpl(t) {
  if (t.del) return { id: t.id, del: true, updatedAt: t.updatedAt };
  return {
    id: t.id, name: String(t.name || '').trim().slice(0, 30) || '?', color: COLORS.some(c => c[0] === t.color) ? t.color : COLORS[0][0],
    type: ['task', 'event', 'note'].includes(t.type) ? t.type : 'note', range: !!t.range, pause: !!t.pause,
    text: typeof t.text === 'string' ? t.text.slice(0, DETAILS_MAX) : '', updatedAt: t.updatedAt,
    // Titel neuer Einträge; ältere Vorlagen haben keinen und nehmen den Namen
    ...(typeof t.title === 'string' && t.title.trim() ? { title: t.title.trim().slice(0, 60) } : {}),
  };
}
function mergeTpls(a, b) {
  const out = new Map();
  for (const src of [a, b]) for (const t of Array.isArray(src) ? src : []) {
    if (!t || typeof t.id !== 'string' || !/^[\w:.-]{1,80}$/.test(t.id) || !Number.isFinite(t.updatedAt)) continue;
    const o = out.get(t.id);
    if (!o || t.updatedAt > o.updatedAt) out.set(t.id, cleanTpl(t));
  }
  return [...out.values()];
}
const sameTpls = (a, b) => { const k = l => JSON.stringify(mergeTpls(l, []).sort((x, y) => x.id.localeCompare(y.id))); return k(a) === k(b); };

// Freunde und ihre Kategorien: wie bei den Vorlagen gewinnt pro Eintrag die neuere Änderung, auch ein Löschen
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function cleanFriend(f) {
  if (f.del) return { id: f.id, del: true, updatedAt: f.updatedAt };
  return {
    id: f.id, handle: String(f.handle || '').slice(0, 32), name: String(f.name || '').slice(0, 40),
    color: COLORS.some(c => c[0] === f.color) ? f.color : '', nick: String(f.nick || '').trim().slice(0, 40),
    cats: [...new Set((Array.isArray(f.cats) ? f.cats : []).filter(c => typeof c === 'string' && c))].slice(0, 30),
    edit: !!f.edit, updatedAt: f.updatedAt,
  };
}
function cleanFcat(c) {
  if (c.del) return { id: c.id, del: true, updatedAt: c.updatedAt };
  return { id: c.id, name: String(c.name || '').trim().slice(0, 30) || '?', color: COLORS.some(x => x[0] === c.color) ? c.color : COLORS[0][0], updatedAt: c.updatedAt };
}
function mergeList(a, b, clean, ok = () => true) {
  const out = new Map();
  for (const src of [a, b]) for (const t of Array.isArray(src) ? src : []) {
    if (!t || typeof t.id !== 'string' || !t.id || !Number.isFinite(t.updatedAt) || !ok(t)) continue;
    const o = out.get(t.id);
    if (!o || t.updatedAt > o.updatedAt) out.set(t.id, clean(t));
  }
  return [...out.values()];
}
const mergeFriends = (a, b) => mergeList(a, b, cleanFriend, f => UUID_RE.test(f.id));
const mergeFcats = (a, b) => mergeList(a, b, cleanFcat);
const sameList = (a, b, m) => { const k = l => JSON.stringify(m(l, []).sort((x, y) => x.id.localeCompare(y.id))); return k(a) === k(b); };
const sameTravel = (a, b) => ['c', 'k'].every(m => { const x = a?.[m] || {}, y = b?.[m] || {}; return Object.keys(x).length === Object.keys(y).length && Object.keys(x).every(k => y[k] && y[k].v === x[k].v && y[k].at === x[k].at && !!y[k].x === !!x[k].x); });

const sameObj = (a, b) => eq(a, b); // Reihenfolge der Felder egal, auch in der Tiefe (sb.js)

// Führt die Online-Fassung eines anderen Geräts in die lokalen Daten ein. Neueres gewinnt, Gelöschtes bleibt gelöscht.
// getMedia(m) liefert die Bytes einer fehlenden Datei, markDone(ids) merkt sie als vorhanden
async function mergeRemote(pid, remote, pc, getMedia, markDone) {
  // Pro Eintrag zählt die spätere Löschung
  const deleted = { ...(remote.deleted || {}) };
  for (const [id, at] of Object.entries(tombs(pid))) deleted[id] = Math.max(at, Number(deleted[id]) || 0);
  store.set(tombKey(pid), deleted);
  let travelChanged = false, profChanged = false, tplChanged = false;
  // Name und Farbe: die neuere Änderung gewinnt. Die PIN bleibt je Gerät.
  const rp = remote.profile;
  if (rp && Number.isFinite(rp.metaAt) && typeof rp.name === 'string' && rp.name.trim()) {
    const prof = await DB.get('profiles', pid);
    const rl = rp.lang === 'en' || rp.lang === 'de' ? rp.lang : null;
    if (prof && rp.metaAt > (prof.metaAt || 0) && (rp.name !== prof.name || rp.color !== prof.color || (rl && rl !== (prof.lang || 'de')))) {
      const next = { ...prof, name: rp.name.trim().slice(0, 40), color: COLORS.some(c => c[0] === rp.color) ? rp.color : prof.color, ...(rl ? { lang: rl } : {}), metaAt: rp.metaAt };
      await rawPut('profiles', next);
      if (S.profile?.id === pid) { Object.assign(S.profile, { name: next.name, color: next.color, lang: next.lang, metaAt: next.metaAt }); setLang(next.lang || 'de'); }
      await loadProfiles();
      profChanged = true;
    }
  }
  // „Heute“-Fenster an oder aus: eigener Zeitstempel, damit es Name und Farbe nicht überschreibt
  const rt = todayOf(rp);
  if (rt.todayAt) {
    const prof = await DB.get('profiles', pid);
    if (prof && rt.todayAt > (prof.todayAt || 0)) {
      await rawPut('profiles', { ...prof, ...rt });
      if (S.profile?.id === pid) Object.assign(S.profile, rt);
      await loadProfiles();
    }
  }
  if (remote.profile?.travel) {
    const prof = await DB.get('profiles', pid);
    // Auch was gerade erst in dieser Sitzung eingetragen wurde, mit hineinnehmen
    const t = prof && mergeTravel(mergeTravel(prof.travel, S.profile?.id === pid ? S.profile.travel : null), remote.profile.travel);
    if (t && !sameTravel(t, prof.travel)) {
      await rawPut('profiles', { ...prof, travel: t });
      if (S.profile?.id === pid) S.profile.travel = t;
      travelChanged = true;
    }
  }
  if (Array.isArray(remote.profile?.tpls)) {
    const prof = await DB.get('profiles', pid);
    const t = prof && mergeTpls(mergeTpls(prof.tpls, S.profile?.id === pid ? S.profile.tpls : null), remote.profile.tpls);
    if (t && !sameTpls(t, prof.tpls)) {
      await rawPut('profiles', { ...prof, tpls: t });
      if (S.profile?.id === pid) S.profile.tpls = t;
      tplChanged = true;
    }
  }
  for (const [key, m] of [['friends', mergeFriends], ['fcats', mergeFcats]]) {
    if (!Array.isArray(remote.profile?.[key])) continue;
    const prof = await DB.get('profiles', pid);
    const t = prof && m(m(prof[key], S.profile?.id === pid ? S.profile[key] : null), remote.profile[key]);
    if (t && !sameList(t, prof[key], m)) {
      await rawPut('profiles', { ...prof, [key]: t });
      if (S.profile?.id === pid) S.profile[key] = t;
      tplChanged = true;
    }
  }
  // KI-Konnektor: Die jüngste Verbindung (oder Trennung) gilt auf allen Geräten
  if (typeof mcpMerge === 'function' && remote.profile?.mcp) {
    const prof = await DB.get('profiles', pid);
    const m = prof && mcpMerge(prof.mcp, remote.profile.mcp);
    if (m && m.at !== prof.mcp?.at) {
      await rawPut('profiles', { ...prof, mcp: m });
      if (S.profile?.id === pid) S.profile.mcp = m;
    }
  }
  // Medien: fehlende vom anderen Gerät herunterladen. Das kann dauern, deshalb vor der Momentaufnahme:
  // Was währenddessen geändert oder gelöscht wird, darf der alte Stand nicht überschreiben
  const revive = list => { for (const o of list || []) if (deleted[o.id] && stamp(o) > deleted[o.id]) delete deleted[o.id]; };
  revive(remote.media);
  const haveMedia = new Set(await DB.keysByProfile('media', pid));
  let mput = [];
  const lost = [];
  for (const m of remote.media || []) {
    if (haveMedia.has(m.id) || deleted[m.id]) continue;
    let bytes;
    if (getMedia) bytes = await getMedia(m);
    else {
      bytes = await gh('GET', mediaPath(pid, m, pc.encrypted), { raw: true });
      if (bytes && pc.encrypted) bytes = await decryptBytes(pc.key, bytes);
    }
    if (!bytes) { lost.push(m); continue; }
    mput.push({ ...m, profileId: pid, blob: new Blob([bytes], { type: m.mime || '' }) });
  }
  if (getMedia) patchAcct(pid, { mediaLost: lost });
  const snap = await DB.snapshotProfile(pid);
  // Was seit dem Start gelöscht oder zurückgeholt wurde, gilt (ab hier bis zum Schreiben wird nicht mehr gewartet)
  const fresh = tombs(pid);
  for (const id of Object.keys(deleted)) if (!fresh[id]) delete deleted[id];
  Object.assign(deleted, fresh);
  revive(remote.media);
  mput = mput.filter(m => !deleted[m.id]);
  const changes = {};
  // Nach dem Löschen geändert oder zurückgeholt (Rückgängig, neu geschrieben, wieder angenommen): dann gilt das Neuere
  for (const st of ['notes', 'entries', 'diary', 'media']) { revive(remote[st]); revive(snap[st]); }
  store.set(tombKey(pid), deleted);
  const since = (typeof acct === 'function' && acct(pid)?.mergedAt) || 0;
  let joined = 0;
  for (const st of ['notes', 'entries', 'diary']) {
    const local = new Map(snap[st].map(o => [o.id, o]));
    const put = [], del = [];
    for (const o of remote[st] || []) {
      if (deleted[o.id]) continue;
      const l = local.get(o.id);
      if (!l) { put.push({ ...o, profileId: pid }); continue; }
      const m = stamp(o) > stamp(l) ? mergeFields(st, o, l) : mergeFields(st, l, o);
      const next = st === 'diary' ? { ...m, profileId: pid, mediaCount: l.mediaCount } : { ...m, profileId: pid };
      const [f, at] = LONG_TEXT[st], la = l[at] || stamp(l), oa = o[at] || stamp(o), now = Date.now();
      if (since && la > since && oa > since && la <= now && typeof l[f] === 'string' && typeof o[f] === 'string' && l[f].trim() && o[f].trim() && l[f] !== o[f]) {
        const both = joinTexts(next[f] || '', next[f] === l[f] ? o[f] : l[f]);
        if (both !== next[f]) { next[f] = both; next[at] = next.updatedAt = Math.max(now, la, oa) + 1; joined++; }
      }
      if (!sameObj(next, l)) put.push(next);
    }
    for (const o of snap[st]) if (deleted[o.id]) del.push(o.id);
    if (put.length || del.length) changes[st] = { put, del };
  }
  // Zwei Geräte haben offline dieselbe Notiz am selben Tag zur selben Uhrzeit eingetragen: nur einen behalten
  const ec = changes.entries || { put: [], del: [] };
  const finalE = new Map(snap.entries.map(o => [o.id, o]));
  ec.del.forEach(id => finalE.delete(id));
  ec.put.forEach(o => finalE.set(o.id, o));
  const groups = new Map();
  for (const o of finalE.values()) {
    if (o.end && o.end > o.date) continue;
    const k = `${o.noteId}|${o.date}|${validTime(o.time)?.from || ''}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(o);
  }
  const dupes = new Set();
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    // Auf beiden Geräten dieselbe Wahl: erledigt vor geplant, dann die kleinere id
    g.sort((a, b) => (a.status === 'done' ? 0 : 1) - (b.status === 'done' ? 0 : 1) || (a.id < b.id ? -1 : 1));
    g.slice(1).forEach(o => dupes.add(o.id));
  }
  // Ein Gerät hat offline „ohne Uhrzeit“ eingetragen, das andere denselben Tag mit Uhrzeit: der Eintrag mit Uhrzeit
  // ist der genauere. Nur wenn beide unabhängig entstanden sind (je nur auf einer Seite vorhanden).
  const localIds = new Set(snap.entries.map(o => o.id)), remoteIds = new Set((remote.entries || []).map(o => o.id));
  const oneSide = o => localIds.has(o.id) !== remoteIds.has(o.id);
  const byDay = new Map();
  for (const o of finalE.values()) {
    if ((o.end && o.end > o.date) || dupes.has(o.id) || o.occ) continue;
    const k = `${o.noteId}|${o.date}`;
    if (!byDay.has(k)) byDay.set(k, []);
    byDay.get(k).push(o);
  }
  for (const g of byDay.values()) {
    const timed = g.filter(o => validTime(o.time)), plain = g.filter(o => !validTime(o.time));
    if (timed.length !== 1 || !plain.length || !oneSide(timed[0])) continue;
    for (const o of plain) {
      if (!oneSide(o) || localIds.has(o.id) === localIds.has(timed[0].id)) continue;
      if (o.status === 'done' && timed[0].status !== 'done') continue;
      dupes.add(o.id);
    }
  }
  if (dupes.size) {
    dupes.forEach(id => { deleted[id] = Date.now(); });
    store.set(tombKey(pid), deleted);
    ec.put = ec.put.filter(o => !dupes.has(o.id));
    ec.del = [...new Set([...ec.del, ...[...dupes].filter(id => snap.entries.some(o => o.id === id))])];
    changes.entries = ec;
  }
  const mdel = snap.media.filter(m => deleted[m.id]).map(m => m.id);
  if (mput.length || mdel.length) changes.media = { put: mput, del: mdel };
  if (!Object.keys(changes).length) {
    if (travelChanged && S.profile?.id === pid && S.screen === 'app' && S.view === 'map') refreshTravel();
    if (profChanged && (S.screen === 'profiles' || (S.profile?.id === pid && S.screen === 'app'))) render();
    else if (tplChanged && S.profile?.id === pid && S.screen === 'app') renderView();
    return travelChanged || profChanged || tplChanged;
  }
  for (const [st, c] of Object.entries(changes)) await rawBulk(st, c);
  // Medienanzahl je Tag neu zählen
  const media = await DB.byProfile('media', pid);
  const counts = new Map();
  media.forEach(m => counts.set(m.date, (counts.get(m.date) || 0) + 1));
  const diary = await DB.byProfile('diary', pid);
  const fix = diary.filter(d => (d.mediaCount || 0) !== (counts.get(d.date) || 0)).map(d => ({ ...d, mediaCount: counts.get(d.date) || 0 }));
  for (const [date, n] of counts) if (!diary.some(d => d.date === date)) fix.push({ id: `${pid}|${date}`, profileId: pid, date, text: '', mediaCount: n, updatedAt: 0 });
  if (fix.length) await rawBulk('diary', { put: fix });
  if (markDone) markDone(mput.map(m => m.id));
  else setPCloud(pid, { ...pCloud(pid), mediaDone: [...new Set([...(pCloud(pid).mediaDone || []), ...mput.map(m => m.id)])] });
  if (profChanged && S.screen === 'profiles') render();
  if (S.profile?.id === pid && S.screen === 'app') {
    await reloadOpenProfile();
    if (profChanged) renderApp();
    renderView();
    if (S.selected) renderDayTasks();
    toast(joined ? 'Auf zwei Geräten gleichzeitig geändert: Beide Texte wurden zusammengefügt.' : 'Änderungen von einem anderen Gerät übernommen');
  }
  return true;
}

// Neu laden, was sich außerhalb dieses Fensters geändert hat (anderes Gerät, anderer Tab)
async function reloadOpenProfile() {
  // Offenes Tagebuchfeld auf den neuen Stand bringen, sonst schriebe es den alten Text beim nächsten Speichern zurück
  const day = $('#diary-text')?.dataset.day, was = (S.diary.get(day)?.text || '');
  await loadProfileData();
  const ta = $('#diary-text'), now = S.diary.get(day)?.text || '';
  if (ta && ta.dataset.day === day && now !== was && ta.value !== now) {
    const typed = ta.value !== was, a = ta.selectionStart;
    ta.value = typed ? mergeLines(was, ta.value, now) : now;
    if (document.activeElement === ta) ta.setSelectionRange(Math.min(a, ta.value.length), Math.min(a, ta.value.length));
    if (typed) ta.dispatchEvent(new Event('input', { bubbles: true }));
  }
}
// Dieselbe App in zwei Tabs: Speichert der eine, lädt der andere neu, sonst schriebe er seinen alten Stand zurück
let tabTimer = null;
if (tabChan) tabChan.onmessage = () => { clearTimeout(tabTimer); tabTimer = setTimeout(tabReload, 150); };
async function tabReload() {
  const pid = S.profile?.id;
  if (!pid || S.screen !== 'app') return;
  try {
    const p = await DB.get('profiles', pid);
    if (S.profile?.id !== pid || S.screen !== 'app') return;
    if (!p) { location.reload(); return; } // im anderen Tab gelöscht
    const look = x => `${x.name}|${x.color}|${x.lang}`, was = look(S.profile);
    for (const k of Object.keys(S.profile)) if (!(k in p)) delete S.profile[k];
    Object.assign(S.profile, p);
    await loadProfiles();
    await reloadOpenProfile();
    if (look(p) !== was) { setLang(p.lang || 'de'); renderApp(); }
    refreshAll();
  } catch (e) { console.warn(e); }
}

async function readRemoteDoc(path, pc) {
  const raw = await gh('GET', path, { raw: true });
  if (!raw) return null;
  let doc = JSON.parse(new TextDecoder().decode(raw));
  if (doc.encrypted) {
    if (!pc.encrypted || doc.salt !== pc.salt) throw new CloudError(T('Online liegt für dieses Profil eine Sicherung mit einem anderen Passwort. Damit nichts überschrieben wird, ist die Sicherung angehalten. Hol das Profil über „Aus Online-Sicherung wiederherstellen“ mit dem alten Passwort zurück.'), 409);
    try { doc = JSON.parse(new TextDecoder().decode(await decryptBytes(pc.key, b64ToBytes(doc.data)))); } catch { throw new CloudError(T('Die Online-Sicherung lässt sich mit dem gespeicherten Passwort nicht öffnen. Die Sicherung ist angehalten, damit nichts verloren geht.'), 409); }
  }
  return doc;
}

let cloudTimer = null, cloudTimerPid = null;
let cloudBusy = null;

// Eine noch ausstehende Sicherung sofort ausführen (z. B. beim Profilwechsel oder wenn die App in den Hintergrund geht)
function cloudFlush() {
  if (!cloudTimer) return;
  clearTimeout(cloudTimer);
  const pid = cloudTimerPid;
  cloudTimer = cloudTimerPid = null;
  if (pid) cloudSync(pid).catch(() => {});
}

function cloudSoon(delay = CLOUD_DELAY_MS) {
  const pid = S.profile?.id;
  if (!pid || !(pCloud(pid)?.enabled || acct(pid))) return;
  // App wird gerade geschlossen (z. B. Tagebuch beim Wegwechseln gespeichert): nicht warten
  if (document.hidden) delay = 0;
  // Wartet noch eine Sicherung für ein anderes Profil, geht sie nicht verloren
  if (cloudTimer && cloudTimerPid !== pid) cloudFlush();
  clearTimeout(cloudTimer);
  cloudTimerPid = pid;
  cloudTimer = setTimeout(() => { cloudTimer = cloudTimerPid = null; cloudSync(pid).catch(() => {}); }, delay);
}

async function cloudSync(pid, { force = false } = {}) {
  while (cloudBusy) await cloudBusy.catch(() => {});
  // Erst das Konto (alle Geräte, Einladungen), dann die optionale Extra-Kopie bei GitHub
  cloudBusy = (async () => {
    let ok = false, err = null;
    if (acct(pid)) { try { ok = await acctSync(pid); } catch (e) { err = e; } }
    if (pCloud(pid)?.enabled) ok = (await cloudSyncInner(pid, force, 0)) || ok;
    if (err && !pCloud(pid)?.enabled) throw err;
    return ok;
  })();
  try { return await cloudBusy; } finally { cloudBusy = null; }
}

async function cloudSyncInner(pid, force, depth) {
  if (depth > 3) throw new CloudError(T('Zwei Geräte sichern gerade gleichzeitig. Die Sicherung läuft gleich noch einmal.'), 409);
  const cfg = cloudCfg();
  const pc = pCloud(pid);
  if (!pc?.enabled || !cfg.token) return false;
  if (!navigator.onLine) { setPCloud(pid, { ...pc, lastError: cloudErrorText(0) }); updateCloudStatus(); return false; }
  try {
    const profile = await DB.get('profiles', pid);
    if (!profile) return false;
    const snap = await DB.snapshotProfile(pid);
    const done = new Set(pc.mediaDone || []);
    // 1. Neue Fotos und Sprachmemos, jede Datei genau einmal
    for (const m of snap.media) {
      if (done.has(m.id) || !m.blob) continue;
      let bytes = new Uint8Array(await m.blob.arrayBuffer());
      if (pc.encrypted) bytes = await encryptBytes(pc.key, bytes);
      try {
        await putFile(mediaPath(pid, m, pc.encrypted), bytes, 'Sicherung');
      } catch (err) {
        if (!(err.status === 422 && /sha/i.test(err.detail || ''))) throw err; // nur „liegt schon dort“ zählt als erledigt
      }
      done.add(m.id);
      await sleep(800); // GitHub erlaubt etwa 80 Uploads pro Minute
      const paths = { ...(pCloud(pid).mediaPaths || {}), [m.id]: mediaPath(pid, m, pc.encrypted) };
      setPCloud(pid, { ...pCloud(pid), mediaDone: [...done], mediaPaths: paths });
    }
    // 1b. Gelöschte Fotos und Sprachmemos auch online entfernen, frühestens 10 Minuten nach dem Löschen
    // (so bleibt Zeit für „Rückgängig“). In der Versionsgeschichte des Speichers bleiben sie trotzdem.
    {
      const t = tombs(pid), have = new Set(snap.media.map(m => m.id));
      const paths = { ...(pCloud(pid).mediaPaths || {}) };
      let changed = false;
      for (const [id, path] of Object.entries(paths)) {
        if (have.has(id) || !t[id] || Date.now() - t[id] < 600000) continue;
        const meta = await gh('GET', path);
        if (meta?.sha) await gh('DELETE', path, { body: { message: 'Gelöscht', sha: meta.sha } });
        delete paths[id];
        done.delete(id);
        changed = true;
        await sleep(800);
      }
      if (changed) setPCloud(pid, { ...pCloud(pid), mediaDone: [...done], mediaPaths: paths });
    }
    // 2. Hat ein anderes Gerät inzwischen gesichert? Dann erst zusammenführen, nie blind überschreiben.
    const path = `profiles/${pid}/data.json`;
    const meta = await gh('GET', path);
    if (meta && meta.sha !== pCloud(pid).dataSha) {
      const remote = await readRemoteDoc(path, pc);
      if (remote) await mergeRemote(pid, remote, pc);
      setPCloud(pid, { ...pCloud(pid), dataSha: meta.sha, lastHash: null });
      return cloudSyncInner(pid, true, depth + 1);
    }
    // 3. Textdaten, nur wenn sich etwas geändert hat
    const doc = cloudDoc(profile, await DB.snapshotProfile(pid));
    const hash = await sha256Hex(textBytes(JSON.stringify(doc)));
    const plain = JSON.stringify({ ...doc, savedAt: new Date().toISOString() }, null, 1);
    const cur = pCloud(pid);
    if (force || hash !== cur.lastHash) {
      const bytes = pc.encrypted
        ? textBytes(JSON.stringify({ app: 'haushalt-kalender', encrypted: true, salt: pc.salt, iter: pc.iter || 310000, data: bytesToB64(await encryptBytes(pc.key, textBytes(plain))) }))
        : textBytes(plain);
      let res;
      try {
        res = await putFile(path, bytes, 'Sicherung', meta?.sha);
      } catch (err) {
        // Genau jetzt hat ein anderes Gerät gesichert: in der nächsten Runde zusammenführen
        if (err.status === 409 || err.status === 422) { setPCloud(pid, { ...pCloud(pid), dataSha: null }); return cloudSyncInner(pid, true, depth + 1); }
        throw err;
      }
      setPCloud(pid, { ...pCloud(pid), lastHash: hash, dataSha: res?.content?.sha || null });
    }
    setPCloud(pid, { ...pCloud(pid), lastSyncAt: Date.now(), lastError: null });
    if (S.profile?.id === pid) { S.profile.lastBackupAt = Date.now(); await rawPut('profiles', { ...((await DB.get('profiles', pid)) || profile), lastBackupAt: Date.now() }); }
    updateCloudStatus();
    return true;
  } catch (err) {
    setPCloud(pid, { ...pCloud(pid), lastError: err instanceof CloudError ? err.message : T('Die Sicherung ist fehlgeschlagen. Sie wird später erneut versucht.') });
    updateCloudStatus();
    throw err;
  }
}

// Jede Änderung an der Datenbank stößt eine Sicherung an (verzögert, gebündelt)
const rawPut = DB.put;
const rawBulk = DB.bulk;
const rawReplace = DB.replaceProfileData;
const STAMPED = ['notes', 'entries'];
{
  const { put, del, bulk, replaceProfileData } = DB;
  // Was (wieder) gespeichert wird, ist nicht mehr gelöscht – sonst löscht der nächste Abgleich ein „Rückgängig“ wieder
  const untomb = ids => {
    const t = S.profile && tombs(S.profile.id);
    if (t && ids.some(id => t[id])) { ids.forEach(id => delete t[id]); store.set(tombKey(S.profile.id), t); }
  };
  // Zurückgeholtes bekommt einen neuen Zeitstempel, damit es auch auf Geräten gewinnt, die das Löschen schon kennen
  const fresh = (st, list, pid = S.profile?.id) => {
    if (st === 'profiles' || !pid) return;
    const t = tombs(pid);
    for (const o of list) if (STAMPED.includes(st) || t[o.id]) o.updatedAt = Math.max(Date.now(), (t[o.id] || 0) + 1);
  };
  // Gegen die gespeicherte Fassung: Zeitstempel geänderter Felder setzen, und nie einen älteren Stempel vergeben als den
  // vorhandenen. Sonst gingen Änderungen verloren, solange die Uhr eines anderen Geräts vorgeht.
  const FIELD_AT = ['textAt', 'locAt', 'timeAt', 'statusAt', 'detailsAt', 'sdetailsAt', 'dShareAt', 'dateAt', 'titleAt'];
  // Seite geht gerade zu: Dann ist für das Nachlesen keine Zeit mehr, sonst ginge das Getippte verloren
  let closing = 0;
  for (const ev of ['pagehide', 'beforeunload']) addEventListener(ev, () => { closing = Date.now(); }, true);
  const later = async (st, list) => {
    if (document.hidden || Date.now() - closing < 1500) return;
    if (!['notes', 'entries', 'diary'].includes(st) || !list.length || list.length > 200) return;
    const old = await Promise.all(list.map(o => DB.get(st, o.id).catch(() => null)));
    list.forEach((o, i) => {
      const p = old[i];
      if (!p) return;
      if (o.updatedAt <= stamp(p)) o.updatedAt = stamp(p) + 1;
      for (const at of FIELD_AT) if (o[at] && p[at] && o[at] < p[at]) o[at] = p[at] + 1;
      for (const [at, fs] of Object.entries(AUTO_STAMPS[st] || {})) if (fs.some(f => !eq(o[f], p[f]))) o[at] = Math.max(Date.now(), (p[at] || 0) + 1);
    });
  };
  const stampsOf = async (st, ids) => {
    const out = {};
    if (ids.length <= 200) for (const o of await Promise.all(ids.map(id => DB.get(st, id).catch(() => null)))) if (o) out[o.id] = stamp(o);
    return out;
  };
  DB.put = async (st, o) => {
    fresh(st, [o]);
    await later(st, [o]);
    if (st !== 'profiles') untomb([o.id]);
    const r = await put(st, o); cloudSoon(); return r;
  };
  DB.del = async (st, id) => { if (st !== 'profiles') addTombs(S.profile?.id, [id], await stampsOf(st, [id])); const r = await del(st, id); cloudSoon(); return r; };
  DB.bulk = async (st, ops) => {
    fresh(st, ops.put || []);
    await later(st, ops.put || []);
    if (st !== 'profiles') addTombs(S.profile?.id, ops.del || [], await stampsOf(st, ops.del || []));
    // Wiederhergestelltes (Rückgängig) ist nicht mehr gelöscht
    if (st !== 'profiles') untomb((ops.put || []).map(o => o.id));
    const r = await bulk(st, ops); cloudSoon(); return r;
  };
  DB.replaceProfileData = async (pid, data = {}) => {
    // Datei-Import oder Wiederherstellen: alles Alte gilt als gelöscht, das Neue nicht
    const track = pCloud(pid)?.enabled || acct(pid);
    const oldIds = [];
    if (track) for (const st of ['notes', 'entries', 'diary', 'media']) oldIds.push(...await DB.keysByProfile(st, pid));
    if (track) { const t = tombs(pid); for (const list of Object.values(data)) for (const o of list) if (t[o.id]) o.updatedAt = Math.max(Date.now(), t[o.id] + 1); }
    const r = await replaceProfileData(pid, data);
    // Erst wenn das Ersetzen geklappt hat: Sonst würde ein abgebrochener Import beim nächsten Abgleich überall alles löschen
    if (track) {
      const keep = new Set(Object.values(data).flat().map(o => o.id));
      addTombs(pid, oldIds.filter(id => !keep.has(id)));
      const t = tombs(pid); keep.forEach(id => delete t[id]); store.set(tombKey(pid), t);
    }
    cloudSoon(); return r;
  };
}
window.addEventListener('online', () => cloudSoon(1000));
// Beim Schließen oder Wegwechseln: Ausstehendes sofort hochladen. Zurück nach über einer Minute: gleich abgleichen.
let cloudHiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { cloudHiddenAt = Date.now(); cloudFlush(); }
  else if (cloudHiddenAt && Date.now() - cloudHiddenAt > 60000) {
    // Sperrt sich die App gleich (PIN, länger als AUTO_LOCK_MS weg), gleicht erst das Entsperren ab – sonst liefe es doppelt
    const p = S.profile;
    if (p?.pin && !stays(p.id) && Date.now() - cloudHiddenAt > AUTO_LOCK_MS) return;
    cloudSoon(800);
  }
});
window.addEventListener('pagehide', cloudFlush);
// Solange die App offen ist: alle 10 Minuten abgleichen
setInterval(() => { if (!document.hidden) cloudSoon(1000); }, 10 * 60000);

function cloudState(pid = S.profile?.id) {
  const pc = pid && pCloud(pid);
  if (!pc?.enabled) return { on: false };
  const stale = !pc.lastSyncAt || Date.now() - pc.lastSyncAt > 3 * 86400000;
  const exp = cloudCfg().expires;
  const expSoon = exp && dayDiff(exp, todayIso()) <= 14;
  const error = pc.lastError || (expSoon ? T('Der Zugangsschlüssel läuft am {d} ab. Leg rechtzeitig einen neuen an und trag ihn unter „Zugangsschlüssel ändern“ ein.', { d: fmtShort(exp) }) : null);
  return { on: true, ok: !error, error, last: pc.lastSyncAt, encrypted: pc.encrypted, warn: (!!pc.lastError && stale) || !!expSoon };
}

function cloudStatusText(st = cloudState()) {
  if (!st.on) return T(acct(S.profile?.id) ? 'Aus. Optional: eine zusätzliche Kopie in deinem eigenen GitHub-Speicher.' : 'Aus. Deine Daten liegen nur auf diesem Gerät.');
  const when = st.last ? new Date(st.last).toLocaleString(LOC(), { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' }) : null;
  if (st.error) return `${T(st.error)}${when ? ' ' + T('Zuletzt gesichert am {w}.', { w: when }) : ''}`;
  return when ? T('Zuletzt gesichert am {w} Uhr.', { w: when }) : T('Erste Sicherung läuft …');
}

function updateCloudStatus() {
  const el = $('#cloud-status');
  if (el) { const st = cloudState(); el.textContent = cloudStatusText(st); el.classList.toggle('err', !!st.error); }
  if (S.screen === 'app') { const dot = $('.avatar-btn .due-dot'); if (!!dot !== backupDue()) renderApp(); }
}

/* ---------- Einrichten ---------- */

function tokenFields(cfg) {
  return `
    <label class="field"><span>${T('Zugangsschlüssel von GitHub')}</span>
      <input name="token" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="${cfg.token ? T('Gespeichert. Leer lassen, um ihn zu behalten') : 'github_pat_…'}">
    </label>
    <details class="howto"><summary>${T('Wo bekomme ich den Schlüssel?')}</summary>
      <p>${T('Die Online-Sicherung legt die Daten in einem privaten Speicher auf GitHub ab. Dafür brauchst du ein GitHub-Konto mit Zugriff auf diesen Speicher. Wenn jemand anderes ihn für dich eingerichtet hat, bekommst du den Schlüssel von dieser Person. Die Seiten von GitHub sind auf Englisch.')}</p>
      <ol>
        <li>${T('Öffne <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener">diese Seite auf GitHub</a> und melde dich an.')}</li>
        <li>${T('Bei „Token name“ trägst du zum Beispiel „Haushalt-App“ ein. Bei „Expiration“ wählst du „No expiration“ oder ein Datum in einem Jahr. Sonst läuft der Schlüssel schon nach 30 Tagen ab und die Sicherung stoppt.')}</li>
        <li>${T('Bei „Repository access“ wählst du „Only select repositories“ und dann <b>{r}</b>.', { r: esc(cfg.repo || CLOUD_DEFAULT_REPO) })}</li>
        <li>${T('Unter „Permissions“ setzt du „Contents“ auf „Read and write“.')}</li>
        <li>${T('Tippe unten auf „Generate token“, kopiere den Schlüssel und füge ihn hier ein. Trag das Ablaufdatum unten ein, dann erinnert dich die App rechtzeitig.')}</li>
      </ol>
    </details>
    <label class="field"><span>${T('Schlüssel läuft ab am (optional)')}</span><input name="expires" type="date" value="${esc(cfg.expires || '')}"></label>
    <label class="field"><span>${T('Speicherort auf GitHub (privat)')}</span>
      <input name="repo" value="${esc(cfg.repo || CLOUD_DEFAULT_REPO)}" autocomplete="off" autocapitalize="off" spellcheck="false">
    </label>`;
}

function readTokenFields(fd) {
  const old = cloudCfg();
  return { expires: fd.get('expires') || null, token: (fd.get('token') || '').trim() || old.token, repo: (fd.get('repo') || '').trim().replace(/^https:\/\/github\.com\//, '').replace(/\/$/, '') || CLOUD_DEFAULT_REPO };
}

async function cloudDialog() {
  const p = S.profile;
  const pc = pCloud(p.id);
  if (pc?.enabled) return cloudManageDialog();
  const cfg = cloudCfg();
  let existingEnc = null;
  const fd = await formDialog({
    title: 'Online-Sicherung einrichten',
    body: `
      <p class="help">${T('Sichert „{n}“ automatisch in einem privaten GitHub-Speicher, sobald das Gerät online ist, mit Fotos und Sprachmemos. Geht das Handy verloren, holst du alles auf einem neuen Gerät zurück.', { n: esc(p.name) })}</p>
      <p class="help">${T('Was du löschst, verschwindet auch aus der Online-Sicherung. Ältere Stände bleiben aber in der Versionsgeschichte des GitHub-Speichers, bis du ihn dort löschst.')}</p>
      ${tokenFields(cfg)}
      <fieldset class="field opt enc">
        <label class="check-row"><input type="checkbox" name="encrypt"><span><b>${T('Mit eigenem Passwort verschlüsseln')}</b><small>${T('Empfohlen, wenn der Online-Speicher einer anderen Person gehört. Dann kann nur lesen, wer das Passwort kennt. Vergisst du es, sind die Online-Daten nicht mehr lesbar. Lässt sich später nur durch Aus- und neu Einschalten ändern.')}</small></span></label>
        <div class="enc-fields">
          <label class="field"><span>${T('Passwort')}</span><input name="pw" type="password" autocomplete="new-password"></label>
          <label class="field"><span>${T('Passwort wiederholen')}</span><input name="pw2" type="password" autocomplete="new-password"></label>
        </div>
      </fieldset>`,
    ok: 'Einrichten und sichern',
    validate: async fd => {
      const cfgIn = readTokenFields(fd);
      if (!cfgIn.token) return 'Bitte füge den Zugangsschlüssel von GitHub ein.';
      if (!/^[\w.-]+\/[\w.-]+$/.test(cfgIn.repo)) return 'Der Speicherort hat die Form „Name/Repository“.';
      if (fd.get('encrypt')) {
        if ((fd.get('pw') || '').length < 8) return 'Das Passwort braucht mindestens 8 Zeichen.';
        if (fd.get('pw') !== fd.get('pw2')) return 'Die beiden Passwörter sind nicht gleich.';
      }
      const repoErr = await checkRepoMsg(cfgIn);
      if (repoErr) return repoErr;
      // Liegt schon eine verschlüsselte Sicherung dieses Profils online (z. B. vom anderen Gerät),
      // gilt deren Salt. Sonst entstünde ein neuer Schlüssel und die Sicherung bräche mit „anderes Passwort“ ab.
      existingEnc = null;
      let remote = null;
      try {
        const raw = await gh('GET', `profiles/${p.id}/data.json`, { raw: true, cfg: cfgIn });
        remote = raw && JSON.parse(new TextDecoder().decode(raw));
      } catch { remote = null; }
      if (!remote?.encrypted) return '';
      if (!fd.get('encrypt')) return 'Online liegt schon eine verschlüsselte Sicherung von diesem Profil. Setz den Haken und gib das Passwort von damals ein.';
      $('.m-form .m-error').textContent = T('Passwort wird geprüft …');
      try {
        const key = await deriveKey(fd.get('pw'), remote.salt, remote.iter || 310000);
        await decryptBytes(key, b64ToBytes(remote.data));
        existingEnc = { key, salt: remote.salt, iter: remote.iter || 310000 };
        return '';
      } catch { return 'Das Passwort passt nicht zur vorhandenen Online-Sicherung von diesem Profil.'; }
    },
  });
  if (!fd) return;
  const next = readTokenFields(fd);
  setCloudCfg(next);
  const conf = { enabled: true, encrypted: false, mediaDone: [], lastHash: null, dataSha: null, lastSyncAt: null, lastError: null };
  if (fd.get('encrypt')) {
    conf.encrypted = true;
    if (existingEnc) Object.assign(conf, existingEnc);
    else {
      conf.salt = bytesToB64(crypto.getRandomValues(new Uint8Array(16)));
      conf.iter = KDF_ITER;
      conf.key = await deriveKey(fd.get('pw'), conf.salt);
    }
  }
  // Liegt schon eine Sicherung dieses Profils dort, wird sie beim ersten Lauf zusammengeführt (dataSha bleibt leer).
  setPCloud(p.id, conf);
  await cloudSyncNow('Online-Sicherung eingerichtet. Alles ist gesichert.');
}

async function cloudSyncNow(okMsg = 'Gesichert') {
  const pid = S.profile.id;
  const st = cloudState(pid);
  toast(st.last ? 'Wird gesichert …' : 'Erste Sicherung läuft. Mit vielen Fotos dauert das einen Moment …');
  try {
    await cloudSync(pid, { force: true });
    if (S.profile?.id === pid) toast(okMsg);
  } catch (err) {
    if (S.profile?.id === pid) toast(err instanceof CloudError ? err.message : 'Die Sicherung ist fehlgeschlagen.');
  }
}

async function cloudManageDialog() {
  const st = cloudState();
  openModal(`
    <div class="menu">
      <h2 class="m-title">${T('Online-Sicherung')}</h2>
      <p class="help cloud-line ${st.error ? 'err' : ''}" id="cloud-status">${esc(cloudStatusText(st))}</p>
      <p class="help">${T(st.encrypted ? 'Speicherort: {r}, mit Passwort verschlüsselt. Jede Änderung wird nach ein paar Sekunden automatisch gesichert.' : 'Speicherort: {r}. Jede Änderung wird nach ein paar Sekunden automatisch gesichert.', { r: esc(cloudCfg().repo) })}</p>
      <div class="menu-group">
        <button class="mitem" data-action="cloud-now">${T('Jetzt sichern')}</button>
        <button class="mitem" data-action="cloud-token">${T('Zugangsschlüssel ändern')}</button>
        <button class="mitem" data-action="cloud-restore">${T('Aus Online-Sicherung wiederherstellen')}</button>
      </div>
      <div class="menu-group">
        <button class="mitem danger" data-action="cloud-off">${T('Online-Sicherung ausschalten')}</button>
      </div>
      <button class="btn soft wide" data-action="profile-menu">${T('Zurück')}</button>
    </div>`);
}

async function cloudTokenDialog() {
  const fd = await formDialog({ title: 'Zugangsschlüssel ändern', body: tokenFields(cloudCfg()), ok: 'Speichern', validate: fd => (readTokenFields(fd).token ? checkRepoMsg(readTokenFields(fd)) : 'Bitte füge den Zugangsschlüssel von GitHub ein.') });
  if (!fd) return;
  const next = readTokenFields(fd);
  const repoChanged = next.repo !== cloudCfg().repo;
  setCloudCfg(next);
  if (repoChanged) for (const p of await DB.all('profiles')) { const pc = pCloud(p.id); if (pc) setPCloud(p.id, { ...pc, mediaDone: [], lastHash: null, dataSha: null }); }
  await cloudSyncNow('Gespeichert und gesichert');
}

async function cloudOff() {
  const ok = await confirmDialog({
    title: 'Online-Sicherung ausschalten?',
    text: 'Neue Änderungen werden dann nicht mehr online gesichert. Was schon gesichert ist, bleibt im Online-Speicher.',
    ok: 'Ausschalten',
  });
  if (!ok) return;
  const pid = S.profile.id;
  const old = pCloud(pid);
  store.set(pcfgKey(pid), null);
  renderApp();
  toast('Online-Sicherung ausgeschaltet', () => { setPCloud(pid, old); renderApp(); });
}

/* ---------- Wiederherstellen ---------- */

async function cloudRestore() {
  let cfg = cloudCfg();
  if (!cfg.token) {
    const fd = await formDialog({ title: 'Aus Online-Sicherung wiederherstellen', body: `<p class="help">${T('Trag den Zugangsschlüssel ein, mit dem gesichert wurde.')}</p>${tokenFields(cfg)}`, ok: 'Weiter', validate: fd => (readTokenFields(fd).token ? checkRepoMsg(readTokenFields(fd)) : 'Bitte füge den Zugangsschlüssel von GitHub ein.') });
    if (!fd) return;
    cfg = readTokenFields(fd);
    setCloudCfg(cfg);
  }
  toast('Sicherungen werden geladen …');
  let found = [];
  try {
    const list = await gh('GET', 'profiles');
    const dirs = Array.isArray(list) ? list : list?.entries || [];
    for (const d of dirs.filter(x => x.type === 'dir')) {
      const raw = await gh('GET', `profiles/${d.name}/data.json`, { raw: true });
      if (!raw) continue;
      try { found.push({ pid: d.name, doc: JSON.parse(new TextDecoder().decode(raw)) }); } catch { /* defekt, überspringen */ }
    }
  } catch (err) { toast(err.message); return; }
  hideToast();
  found = found.filter(f => f.doc?.app === 'haushalt-kalender');
  if (!found.length) { toast('Im Online-Speicher liegt noch keine Sicherung.'); return; }
  const local = new Map((await DB.all('profiles')).map(p => [p.id, p]));
  const pick = await new Promise(resolve => {
    openModal(`
      <div class="menu">
        <h2 class="m-title">${T('Welches Profil?')}</h2>
        <div class="menu-group">${found.map((f, i) => {
          const name = f.doc.encrypted ? (local.get(f.pid)?.name ? T('{n} (verschlüsselt)', { n: local.get(f.pid).name }) : T('Verschlüsseltes Profil')) : f.doc.profile?.name || T('Ohne Namen');
          const sub = f.doc.encrypted ? T('Passwort nötig') : T('{n} Notizen, {d} Tagebucheinträge', { n: f.doc.notes?.length || 0, d: f.doc.diary?.filter(d => d.text).length || 0 });
          return `<button class="mitem" data-pick="${i}"><span>${esc(name)}<small class="msub">${esc(sub)}${local.has(f.pid) ? T(', schon auf diesem Gerät') : ''}</small></span></button>`;
        }).join('')}</div>
        <button class="btn soft wide" data-action="close-modal">${T('Abbrechen')}</button>
      </div>`, { onClose: () => resolve(null) });
    modalLayer.querySelectorAll('[data-pick]').forEach(b => b.addEventListener('click', () => { modalClose = null; closeModal(); resolve(found[+b.dataset.pick]); }));
  });
  if (!pick) return;
  let doc = pick.doc;
  let key = null, salt = null;
  if (doc.encrypted) {
    const enc = doc;
    const who = local.get(pick.pid)?.name;
    salt = enc.salt;
    const fd = await formDialog({
      title: who ? T('Passwort für „{n}“', { n: who }) : 'Passwort eingeben',
      body: `<p class="help">${T('Das Passwort, das beim Einrichten der Online-Sicherung für dieses Profil gewählt wurde.')}</p><label class="field"><span>${T('Passwort')}</span><input name="pw" type="password" autocomplete="current-password" required></label>`,
      ok: 'Entschlüsseln',
      validate: async fd => {
        $('.m-form .m-error').textContent = T('Wird entschlüsselt …');
        try {
          key = await deriveKey(fd.get('pw'), salt, enc.iter || 310000);
          doc = JSON.parse(new TextDecoder().decode(await decryptBytes(key, b64ToBytes(enc.data))));
          return '';
        } catch { return 'Das Passwort stimmt nicht.'; }
      },
    });
    if (!fd) return;
  }
  const prof = doc.profile;
  const exists = local.get(pick.pid);
  const ok = await confirmDialog({
    title: exists ? T('„{n}“ ersetzen?', { n: exists.name }) : T('„{n}“ wiederherstellen?', { n: prof.name }),
    text: exists
      ? T('Alle Daten von „{n}“ auf diesem Gerät werden durch die Online-Sicherung{w} ersetzt. Direkt danach kannst du das noch rückgängig machen.', { n: exists.name, w: doc.savedAt ? T(' vom {d} Uhr', { d: new Date(doc.savedAt).toLocaleString(LOC(), { dateStyle: 'short', timeStyle: 'short' }) }) : '' })
      : T('Das Profil wird mit {n} Notizen und {m} Fotos und Sprachmemos auf diesem Gerät angelegt.', { n: doc.notes.length, m: doc.media.length }) + (prof.pin ? ' ' + T('Es hat dieselbe PIN wie vorher.') : ''),
    ok: exists ? 'Daten ersetzen' : 'Wiederherstellen',
    danger: !!exists,
  });
  if (!ok) return;
  const pid = pick.pid;
  const iter = pick.doc.iter || 310000;
  const before = exists ? await DB.snapshotProfile(pid) : null;
  const media = [];
  let broken = 0;
  for (let i = 0; i < doc.media.length; i++) {
    const m = doc.media[i];
    toast(T('Fotos und Sprachmemos werden geladen: {i} von {n}', { i: i + 1, n: doc.media.length }));
    let bytes;
    try { bytes = await gh('GET', mediaPath(pid, m, !!key), { raw: true }); } catch (err) { toast(err.message); return; }
    if (!bytes) { broken++; continue; }
    // Eine einzelne beschädigte Datei bricht nicht das ganze Wiederherstellen ab
    if (key) { try { bytes = await decryptBytes(key, bytes); } catch { broken++; continue; } }
    media.push({ ...m, profileId: pid, blob: new Blob([bytes], { type: m.mime || (m.type === 'audio' ? 'audio/mp4' : 'image/jpeg') }) });
  }
  const counts = new Map();
  media.forEach(m => counts.set(m.date, (counts.get(m.date) || 0) + 1));
  const diary = (doc.diary || []).map(d => ({ ...d, profileId: pid, id: `${pid}|${d.date}`, mediaCount: counts.get(d.date) || 0 }));
  for (const [date, n] of counts) if (!diary.some(d => d.date === date)) diary.push({ id: `${pid}|${date}`, profileId: pid, date, text: '', mediaCount: n, updatedAt: Date.now() });
  // Die PIN gehört zum Gerät: ein vorhandenes Profil behält seine, ein neu angelegtes übernimmt die gesicherte
  const profile = { ...(exists || {}), id: pid, name: prof.name, color: prof.color, lang: exists?.lang || (prof.lang === 'en' ? 'en' : 'de'), metaAt: prof.metaAt || 0, pin: exists ? exists.pin || null : prof.pin || null, createdAt: prof.createdAt || Date.now(), lastBackupAt: Date.now() };
  if (prof.travel) profile.travel = mergeTravel(exists?.travel, prof.travel);
  for (const [key, m] of [['tpls', mergeTpls], ['friends', mergeFriends], ['fcats', mergeFcats]]) if (Array.isArray(prof[key])) profile[key] = m(exists?.[key], prof[key]);
  if ((prof.todayAt || 0) > (exists?.todayAt || 0)) Object.assign(profile, todayOf(prof));
  try {
    await rawPut('profiles', profile);
    await DB.replaceProfileData(pid, {
      notes: doc.notes.map(n => ({ ...n, profileId: pid })),
      entries: doc.entries.map(e => ({ ...e, profileId: pid })),
      diary, media,
    });
  } catch (err) {
    toast(err?.name === 'QuotaExceededError' ? 'Wiederherstellen abgebrochen: Der Speicher reicht nicht.' : 'Wiederherstellen abgebrochen.');
    return;
  }
  const beforeTombs = store.get(tombKey(pid), {}), beforeCloud = pCloud(pid);
  const plainHash = await sha256Hex(textBytes(JSON.stringify(cloudDoc(profile, await DB.snapshotProfile(pid)))));
  store.set(tombKey(pid), doc.deleted || {});
  setPCloud(pid, { enabled: true, encrypted: !!key, key, salt, iter, mediaDone: media.map(m => m.id), lastHash: plainHash, dataSha: null, lastSyncAt: Date.now(), lastError: null });
  hideToast();
  await stopRec();
  closeSheet();
  S.profile = null;
  await loadProfiles();
  await pickProfile(pid);
  const msg = T('„{n}“ wiederhergestellt', { n: profile.name }) + (broken ? '. ' + (broken === 1 ? T('Ein Foto oder Sprachmemo ließ sich nicht laden.') : T('{n} Fotos oder Sprachmemos ließen sich nicht laden.', { n: broken })) : '');
  toast(msg, before && (async () => {
    // Alles wie vorher: Daten, Profil (Name, Farbe, PIN) und der Stand der Online-Sicherung
    await rawPut('profiles', exists);
    await DB.replaceProfileData(pid, before);
    store.set(tombKey(pid), beforeTombs);
    setPCloud(pid, beforeCloud);
    if (S.profile?.id === pid) Object.assign(S.profile, exists);
    await loadProfiles();
    if (S.profile?.id === pid) await loadProfileData();
    render();
  }));
}

Object.assign(actions, {
  cloud: () => { closeModal(); cloudDialog(); },
  'cloud-now': () => { closeModal(); cloudSyncNow(); },
  'cloud-token': () => { closeModal(); cloudTokenDialog(); },
  'cloud-off': () => { closeModal(); cloudOff(); },
  'cloud-restore': () => { closeModal(); cloudRestore(); },
});
