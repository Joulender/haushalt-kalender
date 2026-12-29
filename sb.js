'use strict';
// Konten über den eigenen Server (Supabase): Anmelde-E-Mail und PIN, Abgleich aller Daten zwischen den Geräten
// und geteilte Termine mit Einladungen. Ohne eingetragenen Server (config.js) bleibt alles wie vorher.
// Jedes Konto hat eine öffentliche ID (handle, zum Teilen, frei wählbar) und eine private Anmelde-E-Mail (login).
//
// Pro Profil auf diesem Gerät: hk.acct.<pid> = { uid, handle, login, at, rt, exp, rev, lastHash, mediaDone, lastSyncAt, lastError }.
// Der Server speichert dieselbe Fassung wie die GitHub-Sicherung (cloudDoc), Fotos und Sprachmemos im privaten Speicher.

const SB = {
  // Zum Testen auf diesem Computer lässt sich ein Test-Server eintragen, in der veröffentlichten App nie
  url: () => ((testHost() && store.get('hk.sb.url', '')) || (typeof SB_CFG !== 'undefined' ? SB_CFG.url : '') || '').replace(/\/+$/, ''),
  key: () => (testHost() && store.get('hk.sb.key', '')) || (typeof SB_CFG !== 'undefined' ? SB_CFG.key : '') || '',
};
function testHost() { return location.hostname === 'localhost' || location.hostname === '127.0.0.1'; }
const sbOn = () => !!(SB.url() && SB.key());
const acctKey = pid => `hk.acct.${pid}`;
const acct = pid => (pid && sbOn() && store.get(acctKey(pid), null)) || null;
const setAcct = (pid, a) => store.set(acctKey(pid), a);
const patchAcct = (pid, ch) => { const a = store.get(acctKey(pid), null); if (a) setAcct(pid, { ...a, ...ch }); };
const PIN_LEN = 6;
// Neue PINs: mit Konto immer 6 Ziffern
const newPinLen = pid => (sbOn() || acct(pid) ? PIN_LEN : 4);

const AUTO_ID = /^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/;
// Öffentliche ID, dieselbe Regel wie auf dem Server: 3 bis 32 Zeichen aus Buchstaben, Zahlen, Punkt, Bindestrich, Unterstrich
function handleError(h) {
  if (!h) return 'Gib eine öffentliche ID ein.';
  if (h.length < 3) return 'Die öffentliche ID braucht mindestens 3 Zeichen.';
  if (h.length > 32) return 'Die öffentliche ID darf höchstens 32 Zeichen haben.';
  if (!/^[A-Za-z0-9._-]+$/.test(h)) return 'Die öffentliche ID darf nur Buchstaben ohne Umlaute, Zahlen, Punkt, Bindestrich und Unterstrich enthalten.';
  return '';
}
// Anmelde-E-Mail: wird später auch für die Zwei-Faktor-Anmeldung gebraucht
const emailNorm = e => String(e || '').trim().toLowerCase();
function emailError(e) {
  if (!e) return 'Gib deine E-Mail-Adresse ein.';
  if (e.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e)) return 'Das sieht nicht nach einer E-Mail-Adresse aus.';
  return '';
}

/* ---------- Verbindung ---------- */

function sbErrText(status) {
  if (status === 0) return T('Keine Verbindung zum Server. Der Abgleich wird nachgeholt, sobald du online bist.');
  if (status === 401 || status === 403) return T('Die Anmeldung ist abgelaufen. Melde dich im Profilmenü neu an.');
  if (status === 429) return T('Der Server bremst gerade. Der Abgleich läuft in ein paar Minuten von selbst weiter.');
  return T('Der Server hat den Abgleich abgelehnt (Fehler {s}). Er wird später erneut versucht.', { s: status });
}

async function sbFetch(path, opts = {}) {
  let res;
  // Beim Schließen der App (iOS beendet sie sofort) läuft eine kleine Anfrage mit keepalive noch zu Ende; erlaubt sind bis 64 KB
  const keepalive = document.hidden && typeof opts.body === 'string' && opts.body.length < 60000;
  const go = ka => fetch(`${SB.url()}${path}`, { cache: 'no-store', ...(ka ? { keepalive: true } : {}), ...opts, headers: { apikey: SB.key(), ...(opts.headers || {}) } });
  // Ältere Browser lehnen keepalive mit Vorabprüfung (CORS) ab: dann ganz normal
  try { res = await go(keepalive).catch(err => (keepalive ? go(false) : Promise.reject(err))); }
  catch { throw new CloudError(sbErrText(0), 0); }
  return res;
}

// Server-Funktion „account“: Konto anlegen, anmelden, PIN ändern
async function sbAccount(body, token) {
  const res = await sbFetch('/functions/v1/account', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token || SB.key()}` }, body: JSON.stringify(body) });
  let out = null;
  try { out = await res.json(); } catch { /* leer */ }
  if (!res.ok && !out?.error) throw new CloudError(sbErrText(res.status), res.status);
  return out || {};
}

const sessionOf = s => ({ at: s.access_token, rt: s.refresh_token, exp: s.expires_at || Math.floor(Date.now() / 1000) + 3600 });
const refreshing = new Map();
async function sbToken(pid) {
  const a = acct(pid);
  if (!a) throw new CloudError(sbErrText(401), 401);
  if (a.needLogin) throw new CloudError(sbErrText(401), 401);
  if (a.exp - 90 > Date.now() / 1000) return a.at;
  if (!refreshing.has(pid)) {
    refreshing.set(pid, (async () => {
      const res = await sbFetch('/auth/v1/token?grant_type=refresh_token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refresh_token: a.rt }) });
      // Ein anderer Tab war schneller und hat schon eine neue Sitzung gespeichert
      if (res.status === 400 && acct(pid)?.rt && acct(pid).rt !== a.rt) return;
      if (res.status === 400 || res.status === 401 || res.status === 403) { patchAcct(pid, { needLogin: true }); throw new CloudError(sbErrText(401), 401); }
      if (!res.ok) throw new CloudError(sbErrText(res.status), res.status);
      patchAcct(pid, sessionOf(await res.json()));
    })().finally(() => refreshing.delete(pid)));
  }
  await refreshing.get(pid);
  return acct(pid).at;
}

// Ein halbes Emoji (beim Kürzen zerschnitten) lehnt die Datenbank ab, dann käme gar nichts mehr hoch: vorher ersetzen
const HALF = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const sbJson = args => {
  const s = JSON.stringify(args);
  return /\\ud[89a-f][0-9a-f]{2}/i.test(s) ? JSON.stringify(args, (k, v) => (typeof v === 'string' ? v.replace(HALF, '\uFFFD') : v)) : s;
};
async function sbRpc(pid, fn, args = {}) {
  for (let i = 0; i < 2; i++) {
    const tok = await sbToken(pid);
    const res = await sbFetch(`/rest/v1/rpc/${fn}`, { method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' }, body: sbJson(args) });
    // 403 mit Code 28000: Die Sitzung wurde auf dem Server beendet (Gerät abgemeldet, PIN geändert). Der Tokenwechsel entscheidet, ob neu angemeldet werden muss.
    const ended = res.status === 403 && /"28000"/.test(await res.clone().text().catch(() => ''));
    if ((res.status === 401 || ended) && i === 0) { patchAcct(pid, { exp: 0 }); continue; }
    if (!res.ok) throw new CloudError(sbErrText(res.status), res.status);
    const t = await res.text();
    return t ? JSON.parse(t) : null;
  }
  throw new CloudError(sbErrText(401), 401);
}

// Fotos und Sprachmemos: media/<uid>/<id>
async function sbMedia(pid, method, id, blob) {
  const a = acct(pid);
  const path = `${a.uid}/${encodeURIComponent(id)}`;
  // Ende-zu-Ende: Dateien gehen nur verschlüsselt an den Server
  if (blob && method === 'POST') blob = await sealBlob(pid, blob);
  for (let i = 0; i < 2; i++) {
    const tok = await sbToken(pid);
    const res = await sbFetch(method === 'GET' ? `/storage/v1/object/authenticated/media/${path}` : `/storage/v1/object/media/${path}`, {
      method,
      headers: { Authorization: `Bearer ${tok}`, ...(blob ? { 'Content-Type': blob.type || 'application/octet-stream', 'x-upsert': 'true' } : {}) },
      ...(blob ? { body: blob } : {}),
    });
    if (res.status === 401 && i === 0) { patchAcct(pid, { exp: 0 }); continue; }
    if (method === 'GET' && (res.status === 404 || res.status === 400)) return null;
    if (method === 'DELETE' && (res.status === 404 || res.status === 400)) return null;
    // Speicher voll (500 MB pro Konto) oder Datei zu groß: kein Anmeldefehler, der Abgleich läuft ohne diese Datei weiter
    if (method === 'POST' && res.status === 413) throw new CloudError(T('Eine Datei ist zu groß für den Abgleich (über 25 MB). Sie bleibt nur auf diesem Gerät.'), 413);
    if (method === 'POST' && (((res.status === 400 || res.status === 403) && /row-level security|too large|exceeded/i.test(await res.clone().text().catch(() => ''))))) {
      throw new CloudError(T('Dein Speicher für Fotos und Sprachmemos ist voll (500 MB). Neue Dateien bleiben nur auf diesem Gerät.'), 507);
    }
    if (!res.ok) throw new CloudError(sbErrText(res.status), res.status);
    return method === 'GET' ? openBytes(pid, new Uint8Array(await res.arrayBuffer())) : true;
  }
  throw new CloudError(sbErrText(401), 401);
}

/* ---------- Ende-zu-Ende-Verschlüsselung (eigene Daten) ---------- */
// Notizen, Termine, Tagebuch, Fotos und Sprachmemos gehen nur verschlüsselt an den Server. Der Schlüssel ist zufällig
// und liegt auf den eigenen Geräten; am Server liegt er nur mit dem Verschlüsselungs-Passwort verpackt (PBKDF2, AES-GCM),
// damit ein neues Gerät ihn mit dem Passwort holen kann. Was mit anderen geteilt wird (geteilte Termine, Gruppen in
// „Gemeinsam“), bleibt für den Server lesbar, sonst könnten die anderen es nicht sehen.
const E2E_MAGIC = [0x48, 0x4b, 0x45, 0x31]; // „HKE1“ vor jeder verschlüsselten Datei
const E2E_MIN = 10;
const e2eKey = pid => acct(pid)?.e2e?.dk || null;
const isSealed = d => !!d && d.e2e === 1 && typeof d.ct === 'string' && typeof d.wk === 'string' && !!d.kdf?.salt;
const e2eNeedText = () => T('Deine Daten sind Ende-zu-Ende-verschlüsselt. Gib auf diesem Gerät einmal dein Verschlüsselungs-Passwort ein, damit es abgleichen kann.');

async function e2eNew(pass) {
  const dk = bytesToB64(crypto.getRandomValues(new Uint8Array(32)));
  const salt = bytesToB64(crypto.getRandomValues(new Uint8Array(16)));
  const kek = await deriveKey(pass, salt, KDF_ITER);
  const wk = bytesToB64(await encryptBytes(kek, b64ToBytes(dk)));
  return { dk, wk, kdf: { salt, iter: KDF_ITER }, since: Date.now() };
}
// Den Schlüssel mit dem Passwort auspacken; null, wenn das Passwort nicht passt
async function e2eUnwrap(pass, sealed) {
  try {
    const kek = await deriveKey(pass, sealed.kdf.salt, e2eIter(sealed.kdf.iter));
    return bytesToB64(await decryptBytes(kek, b64ToBytes(sealed.wk)));
  } catch { return null; }
}
const E2E_ZIP = 4e6;
const pipeBytes = async (b, s) => new Uint8Array(await new Response(new Blob([b]).stream().pipeThrough(s)).arrayBuffer());
async function e2eSeal(pid, doc) {
  const k = acct(pid).e2e;
  // Verschlüsselt wächst alles um ein Drittel und lässt sich nicht mehr verkleinern: Große Daten vorher packen
  let bytes = textBytes(JSON.stringify(doc)), z = 0;
  if (bytes.length > E2E_ZIP && typeof CompressionStream === 'function') { bytes = await pipeBytes(bytes, new CompressionStream('gzip')); z = 1; }
  const ct = await encryptBytes(k.dk, bytes);
  return { e2e: 1, kdf: k.kdf, wk: k.wk, since: k.since, ...(k.rk ? { rk: k.rk } : {}), ct: bytesToB64(ct), ...(z ? { z } : {}), savedAt: doc.savedAt };
}
async function e2eOpenWith(dk, sealed) {
  let b = new Uint8Array(await decryptBytes(dk, b64ToBytes(sealed.ct)));
  if (b[0] === 0x1f && b[1] === 0x8b) {
    if (typeof DecompressionStream !== 'function') throw new CloudError(T('Dieser Browser ist zu alt, um deine Daten zu öffnen. Bitte aktualisiere ihn.'), 426);
    b = await pipeBytes(b, new DecompressionStream('gzip'));
  }
  return JSON.parse(new TextDecoder().decode(b));
}
// Verschlüsselte Fassung vom Server öffnen. Ohne passenden Schlüssel (neues Gerät, auf einem anderen Gerät neu
// eingeschaltet): nichts hochladen, sondern nach dem Passwort fragen.
async function e2eOpen(pid, sealed) {
  const dk = e2eKey(pid);
  if (dk) {
    try {
      const doc = await e2eOpenWith(dk, sealed);
      // Hier gerade geändertes Passwort oder neuer Wiederherstellungsschlüssel ist noch nicht hochgeladen: behalten und gleich senden
      if (acct(pid).e2eNew) patchAcct(pid, { lastHash: null });
      else if (acct(pid).e2e.wk !== sealed.wk || acct(pid).e2e.rk?.wk !== sealed.rk?.wk) patchAcct(pid, { e2e: { ...acct(pid).e2e, wk: sealed.wk, kdf: sealed.kdf, since: sealed.since, rk: sealed.rk || null } });
      return doc;
    } catch (e) { if (e instanceof CloudError) throw e; /* sonst anderer Schlüssel: Passwort nötig */ }
  }
  // Gerade ausgeschaltet: Der alte Schlüssel liest die letzte verschlüsselte Fassung noch (nur lesen, hochgeladen wird
  // unverschlüsselt). Wurde woanders mit neuem Passwort eingeschaltet, passt er nicht: dann nach dem Passwort fragen.
  const old = acct(pid).e2eOld;
  if (old?.dk) {
    try { return await e2eOpenWith(old.dk, sealed); } catch { /* anderer Schlüssel */ }
  }
  patchAcct(pid, { e2eNeed: { wk: sealed.wk, kdf: sealed.kdf, since: sealed.since, rk: sealed.rk || null } });
  // Von selbst nur fragen, wenn gerade kein Fenster und keine Seite offen ist; sonst steht es im Profilmenü
  if (pid === S.profile?.id && !e2eAsked.has(pid) && modalLayer.hidden && !NP) { e2eAsked.add(pid); setTimeout(() => { if (modalLayer.hidden && !NP) e2eUnlock(pid); }, 300); }
  throw new CloudError(e2eNeedText(), 423);
}
const e2eAsked = new Set();
// „Passwort anzeigen“ für alle Passwortfelder im Fenster (gegen Vertipper)
const pwShowHTML = () => `<label class="check-row pw-show"><input type="checkbox" data-showpw><span>${T('Passwort anzeigen')}</span></label>`;
document.addEventListener('change', e => {
  if (!e.target.matches?.('[data-showpw]')) return;
  e.target.closest('form')?.querySelectorAll('input[data-pw]').forEach(i => { i.type = e.target.checked ? 'text' : 'password'; });
});
// Rundenzahl kommt vom Server: begrenzen, sonst ließe sich das Gerät mit einem Riesenwert einfrieren
const e2eIter = n => Math.min(Math.max(Number(n) || KDF_ITER, 100000), 5000000);
// Nachweis fürs Ausschalten: nur wer den Schlüssel hat, kann ihn erzeugen
const e2eOffText = k => `off:${k.wk}:${k.since}`;
async function e2eOffMake(k) { return bytesToB64(await encryptBytes(k.dk, textBytes(e2eOffText(k)))); }
async function e2eOffValid(pid, proof) {
  const k = acct(pid).e2e;
  if (!k || typeof proof !== 'string') return false;
  try { return new TextDecoder().decode(await decryptBytes(k.dk, b64ToBytes(proof))) === e2eOffText(k); } catch { return false; }
}
async function sealBlob(pid, blob) {
  const dk = e2eKey(pid);
  if (!dk) return blob;
  const ct = await encryptBytes(dk, new Uint8Array(await blob.arrayBuffer()));
  const out = new Uint8Array(4 + ct.length);
  out.set(E2E_MAGIC);
  out.set(ct, 4);
  return new Blob([out], { type: 'application/octet-stream' });
}
async function openBytes(pid, bytes) {
  if (!bytes || bytes.length < 16 || !E2E_MAGIC.every((b, i) => bytes[i] === b)) return bytes;
  // Aktueller Schlüssel, sonst der von vor dem Ausschalten. Passt keiner: Datei überspringen statt den Abgleich anzuhalten.
  for (const dk of [e2eKey(pid), acct(pid)?.e2eOld?.dk].filter(Boolean)) {
    try { return await decryptBytes(dk, bytes.subarray(4)); } catch { /* nächster Schlüssel */ }
  }
  console.warn('Verschlüsselte Datei ohne passenden Schlüssel');
  return null;
}

// Fragt nach dem Verschlüsselungs-Passwort; liefert { dk, wk, kdf } oder null.
// Passwort vergessen: mit dem Wiederherstellungsschlüssel öffnen und gleich ein neues Passwort festlegen (dann neue wk/kdf).
async function e2eAskPass(sealed, { title = 'Verschlüsselungs-Passwort', text = '' } = {}) {
  let dk = null, useRk = false;
  const p = formDialog({
    title,
    body: `<p class="m-text">${T(text || 'Deine Daten sind Ende-zu-Ende-verschlüsselt. Gib das Verschlüsselungs-Passwort ein, das du beim Einschalten festgelegt hast.')}</p>
      <div class="field"><label for="e2e-pass">${T('Verschlüsselungs-Passwort')}</label><input id="e2e-pass" name="pass" type="password" data-pw autocomplete="current-password" required></div>
      ${pwShowHTML()}
      <details class="m-more"><summary>${T('Passwort vergessen?')}</summary>
        ${sealed.rk?.wk ? `<p class="help">${T('Mit deinem Wiederherstellungsschlüssel (aus dem Ausdruck oder der gespeicherten Datei) öffnest du deine Daten und legst ein neues Passwort fest.')}</p><button type="button" class="btn soft sm" data-rk>${T('Mit Wiederherstellungsschlüssel öffnen')}</button>` : ''}
        <p class="help">${T('Auf einem Gerät, auf dem du noch angemeldet bist, kannst du im Profilmenü unter „Ende-zu-Ende-Verschlüsselung“ ein neues Passwort festlegen. Danach gibst du hier das neue ein. Ohne Passwort, Wiederherstellungsschlüssel und eines deiner Geräte lassen sich die verschlüsselten Daten nicht wiederherstellen.')}</p></details>`,
    ok: 'Entsperren',
    validate: async f => {
      dk = await e2eUnwrap(String(f.get('pass') || ''), sealed);
      return dk ? '' : { field: 'pass', msg: T('Das Passwort stimmt nicht.') };
    },
  });
  modalLayer.querySelector('[data-rk]')?.addEventListener('click', () => { useRk = true; closeModal(); });
  const fd = await p;
  if (fd && dk) return { dk, wk: sealed.wk, kdf: sealed.kdf };
  return useRk ? rkRecover(sealed) : null;
}

/* ---------- Wiederherstellungsschlüssel ---------- */
// 24 Zeichen aus 32 gut lesbaren (ohne 0/O, 1/I), also 120 Bit Zufall, in Vierergruppen. Er verpackt den Daten-Schlüssel
// ein zweites Mal; am Server liegt nur diese Verpackung. Wer ihn hat, kann die Daten öffnen: wie ein Ersatzschlüssel aufbewahren.
const RK_ABC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const RK_ITER = 100000;
const rkMake = () => [...crypto.getRandomValues(new Uint8Array(24))].map(x => RK_ABC[x & 31]).join('').match(/.{4}/g).join('-');
const rkNorm = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
async function rkWrap(dk, key) {
  const salt = bytesToB64(crypto.getRandomValues(new Uint8Array(16)));
  const wk = bytesToB64(await encryptBytes(await deriveKey(rkNorm(key), salt, RK_ITER), b64ToBytes(dk)));
  return { wk, kdf: { salt, iter: RK_ITER }, at: Date.now() };
}
async function rkUnwrap(key, rk) {
  if (rkNorm(key).length !== 24 || !rk?.wk) return null;
  return e2eUnwrap(rkNorm(key), rk);
}
// Passwort vergessen: Schlüssel eingeben, neues Passwort festlegen
async function rkRecover(sealed) {
  let dk = null;
  const fd = await formDialog({
    title: 'Mit Wiederherstellungsschlüssel öffnen',
    body: `<div class="field"><label for="rk-in">${T('Wiederherstellungsschlüssel')}</label><input id="rk-in" name="rk" class="rk-in" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX" required></div>
      <div class="field"><label for="e2e-p1">${T('Neues Verschlüsselungs-Passwort')}</label><input id="e2e-p1" name="p1" type="password" data-pw autocomplete="new-password" required aria-describedby="e2e-h"><small class="help" id="e2e-h">${T('Mindestens {n} Zeichen. Nicht deine PIN.', { n: E2E_MIN })}</small></div>
      <div class="field"><label for="e2e-p2">${T('Passwort wiederholen')}</label><input id="e2e-p2" name="p2" type="password" data-pw autocomplete="new-password" required></div>
      ${pwShowHTML()}`,
    ok: 'Öffnen',
    validate: async f => {
      dk = await rkUnwrap(f.get('rk'), sealed.rk);
      return dk ? e2ePassError(f) : { field: 'rk', msg: T('Der Wiederherstellungsschlüssel passt nicht. Prüf die 24 Zeichen.') };
    },
  });
  if (!fd || !dk) return null;
  const salt = bytesToB64(crypto.getRandomValues(new Uint8Array(16)));
  const wk = bytesToB64(await encryptBytes(await deriveKey(String(fd.get('p1')), salt, KDF_ITER), b64ToBytes(dk)));
  toast('Neues Passwort festgelegt');
  return { dk, wk, kdf: { salt, iter: KDF_ITER } };
}
// Neuen Schlüssel erzeugen (ersetzt den alten), zeigen, drucken oder als Datei sichern
async function rkCreate(pid) {
  const k = acct(pid)?.e2e;
  if (!k) return;
  const key = rkMake();
  const rk = await rkWrap(k.dk, key);
  patchAcct(pid, { e2e: { ...acct(pid).e2e, rk }, e2eNew: true, lastHash: null });
  if (typeof cloudSoon === 'function') cloudSoon(300);
  await rkShow(pid, key);
}
function rkSheet(pid, key) {
  const a = acct(pid) || {};
  const d = new Date().toLocaleDateString(LOC());
  return { d, handle: a.handle || '', text: `${T('Haushalt-Kalender: Wiederherstellungsschlüssel')}\n\n${key}\n\n${T('Konto')}: ${a.handle || ''}\n${T('Erstellt am {d}', { d })}\n\n${T('Damit öffnest du deine verschlüsselten Daten, wenn du dein Verschlüsselungs-Passwort vergessen hast: beim Entsperren auf „Passwort vergessen?“ und „Mit Wiederherstellungsschlüssel öffnen“ tippen.')}\n${T('Bewahre ihn sicher auf, getrennt vom Gerät, und gib ihn niemandem. Ein neuer Schlüssel macht diesen ungültig.')}\n` };
}
async function rkShow(pid, key) {
  const sh = rkSheet(pid, key);
  const done = formDialog({
    title: 'Dein Wiederherstellungsschlüssel',
    body: `<p class="m-text">${T('Damit kommst du an deine Daten, falls du das Verschlüsselungs-Passwort vergisst. Er wird nur jetzt angezeigt.')}</p>
      <p class="rk-key" aria-label="${T('Wiederherstellungsschlüssel')}">${esc(key)}</p>
      <div class="row rk-acts">
        <button type="button" class="btn soft sm" data-rk-print>${T('Drucken')}</button>
        <button type="button" class="btn soft sm" data-rk-file>${T('Als Datei sichern')}</button>
        <button type="button" class="btn soft sm" data-rk-copy>${T('Kopieren')}</button>
      </div>
      <p class="help">${T('Bewahre ihn getrennt von deinen Geräten auf, zum Beispiel ausgedruckt bei deinen Unterlagen. Wer ihn hat, kann deine Daten öffnen.')}</p>
      <label class="check-row"><input type="checkbox" name="ok"><span><b>${T('Ich habe den Schlüssel ausgedruckt oder sicher gespeichert')}</b></span></label>`,
    ok: 'Fertig',
    validate: f => (f.get('ok') ? '' : { field: 'ok', msg: T('Bitte bestätige, dass du den Schlüssel aufbewahrt hast.') }),
  });
  const m = modalLayer;
  m.querySelector('[data-rk-print]')?.addEventListener('click', () => rkPrint(sh, key));
  m.querySelector('[data-rk-file]')?.addEventListener('click', () => {
    const url = URL.createObjectURL(new Blob([sh.text], { type: 'text/plain;charset=utf-8' }));
    const a = Object.assign(document.createElement('a'), { href: url, download: `${T('Wiederherstellungsschluessel')}-${sh.handle || 'haushalt'}.txt` });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  });
  m.querySelector('[data-rk-copy]')?.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(key); toast('Kopiert'); } catch { toast('Kopieren ging nicht. Markier den Schlüssel und kopier ihn selbst.'); }
  });
  await done;
}
// Drucken über ein unsichtbares Fenster, damit nur das Blatt gedruckt wird
function rkPrint(sh, key) {
  const fr = document.createElement('iframe');
  fr.style.cssText = 'position:fixed;width:0;height:0;border:0;right:0;bottom:0';
  fr.srcdoc = `<!doctype html><html lang="${document.documentElement.lang}"><meta charset="utf-8"><title>${esc(T('Wiederherstellungsschlüssel'))}</title>
    <body style="font:15px/1.5 system-ui,sans-serif;padding:32px;max-width:640px">
    <h1 style="font-size:20px">${esc(T('Haushalt-Kalender: Wiederherstellungsschlüssel'))}</h1>
    <p style="font:700 22px/1.4 ui-monospace,Menlo,monospace;letter-spacing:.06em;border:2px solid #000;border-radius:8px;padding:14px;text-align:center">${esc(key)}</p>
    <p>${esc(T('Konto'))}: <b>${esc(sh.handle)}</b><br>${esc(T('Erstellt am {d}', { d: sh.d }))}</p>
    <p>${esc(T('Damit öffnest du deine verschlüsselten Daten, wenn du dein Verschlüsselungs-Passwort vergessen hast: beim Entsperren auf „Passwort vergessen?“ und „Mit Wiederherstellungsschlüssel öffnen“ tippen.'))}</p>
    <p>${esc(T('Bewahre ihn sicher auf, getrennt vom Gerät, und gib ihn niemandem. Ein neuer Schlüssel macht diesen ungültig.'))}</p></body></html>`;
  fr.onload = () => { try { fr.contentWindow.focus(); fr.contentWindow.print(); } catch { /* Drucken nicht möglich */ } setTimeout(() => fr.remove(), 60000); };
  document.body.append(fr);
}

async function e2eUnlock(pid = S.profile?.id) {
  const need = acct(pid)?.e2eNeed;
  if (!need) return;
  const got = await e2eAskPass(need);
  if (!got) return;
  // Dateien neu hochladen: Was dieses Gerät vorher unverschlüsselt geschickt hat, wird so überschrieben
  patchAcct(pid, { e2e: { dk: got.dk, wk: got.wk, kdf: got.kdf, since: need.since, rk: need.rk || null }, e2eNew: got.wk !== need.wk, e2eNeed: null, e2eOld: null, e2eOffProof: null, lastHash: null, mediaDone: [], lastError: null });
  toast('Wird abgeglichen …');
  try { await cloudSync(pid, { force: true }); toast(acct(pid)?.lastError ? T(acct(pid).lastError) : 'Alles abgeglichen'); }
  catch (e) { toast(e instanceof CloudError ? e.message : 'Der Abgleich ist fehlgeschlagen.'); }
}

// Regeln für ein neues Verschlüsselungs-Passwort (Felder p1 und p2)
function e2ePassError(f) {
  const p1 = String(f.get('p1') || ''), p2 = String(f.get('p2') || '');
  if (p1.length < E2E_MIN) return { field: 'p1', msg: T('Mindestens {n} Zeichen.', { n: E2E_MIN }) };
  if (/^\d+$/.test(p1)) return { field: 'p1', msg: T('Nimm bitte nicht nur Ziffern, sondern auch Buchstaben.') };
  const low = p1.toLowerCase();
  if (new Set(low).size < 6 || /^(.{2,})\1+$/.test(low) || /^(passwort|password|haushalt|kalender|123456|qwertz|qwerty)+[\d!.]*$/.test(low)) return { field: 'p1', msg: T('Das Passwort ist zu leicht zu erraten. Nimm mehr verschiedene Zeichen, zum Beispiel einen kurzen Satz.') };
  if (p1 !== p2) return { field: 'p2', msg: T('Die beiden Passwörter sind nicht gleich.') };
  return '';
}

async function e2eDialog() {
  const pid = S.profile.id, a = acct(pid);
  closeModal();
  if (!a) return;
  if (a.e2eNeed) { e2eUnlock(pid); return; }
  if (a.e2e) {
    const what = await new Promise(resolve => {
      openModal(`
        <h2 class="m-title">${T('Ende-zu-Ende-Verschlüsselung ist an')}</h2>
        <p class="m-text">${T('Nur deine Geräte können deine Daten auf dem Server lesen.')}</p>
        <div class="plus-list">
          <button class="plus-item" data-w="pw"><span class="pi-tx"><b>${T('Passwort ändern')}</b><small>${T('Deine Daten bleiben dabei verschlüsselt.')}</small></span></button>
          <button class="plus-item" data-w="rk"><span class="pi-tx"><b>${T(a.e2e.rk ? 'Neuer Wiederherstellungsschlüssel' : 'Wiederherstellungsschlüssel erstellen')}</b><small>${a.e2e.rk ? T('Erstellt am {d}. Ein neuer macht den alten ungültig.', { d: new Date(a.e2e.rk.at).toLocaleDateString(LOC()) }) : T('Empfohlen: zum Ausdrucken, falls du das Passwort vergisst')}</small></span></button>
          <button class="plus-item danger" data-w="extra"><span class="pi-tx"><b>${T('Ausschalten')}</b><small>${T('Deine Daten liegen dann wieder unverschlüsselt auf dem Server.')}</small></span></button>
        </div>
        <div class="m-actions"><button class="btn soft" data-w="">${T('Schließen')}</button></div>`, { onClose: () => resolve(null) });
      modalLayer.querySelectorAll('[data-w]').forEach(b => b.addEventListener('click', () => { modalClose = null; closeModal(); resolve(b.dataset.w || null); }));
    });
    if (!what) return;
    const pw = `<div class="field"><label for="e2e-old">${T('Bisheriges Verschlüsselungs-Passwort')}</label><input id="e2e-old" name="old" type="password" data-pw autocomplete="current-password" required></div>`;
    const checkOld = async f => ((await e2eUnwrap(String(f.get('old') || ''), acct(pid).e2e)) === acct(pid).e2e.dk ? '' : { field: 'old', msg: T('Das Passwort stimmt nicht.') });
    if (what === 'rk') {
      // Nur mit dem Passwort: Wer nur das entsperrte Gerät hat, soll keinen Ersatzschlüssel ziehen können
      const fd = await formDialog({ title: 'Wiederherstellungsschlüssel', body: `<p class="m-text">${T('Gib zur Sicherheit dein Verschlüsselungs-Passwort ein.')}</p>${pw}${pwShowHTML()}`, ok: 'Weiter', validate: checkOld });
      if (fd) await rkCreate(pid);
      return;
    }
    if (what === 'extra') {
      // Ausschalten nur mit dem Passwort: Wer nur das entsperrte Gerät hat, soll nicht alles offenlegen können
      const fd = await formDialog({
        title: 'Verschlüsselung ausschalten?',
        body: `<p class="m-text">${T('Deine Daten liegen dann wieder unverschlüsselt auf dem Server. Deine anderen Geräte übernehmen das beim nächsten Abgleich.')}</p>${pw}${pwShowHTML()}`,
        ok: 'Ausschalten',
        validate: checkOld,
      });
      if (!fd) return;
      const k = acct(pid).e2e;
      patchAcct(pid, { e2e: null, e2eOld: k, e2eOffProof: await e2eOffMake(k), lastHash: null, mediaDone: [] });
      cloudSoon(300);
      toast('Verschlüsselung ausgeschaltet');
      return;
    }
    // Passwort ändern: nur der verpackte Schlüssel ändert sich, die Daten bleiben verschlüsselt
    const fd = await formDialog({
      title: 'Passwort ändern',
      body: `${pw}
        <div class="field"><label for="e2e-p1">${T('Neues Verschlüsselungs-Passwort')}</label><input id="e2e-p1" name="p1" type="password" data-pw autocomplete="new-password" required aria-describedby="e2e-h"><small class="help" id="e2e-h">${T('Mindestens {n} Zeichen. Nicht deine PIN.', { n: E2E_MIN })}</small></div>
        <div class="field"><label for="e2e-p2">${T('Passwort wiederholen')}</label><input id="e2e-p2" name="p2" type="password" data-pw autocomplete="new-password" required></div>
        ${pwShowHTML()}`,
      ok: 'Passwort ändern',
      validate: async f => (await checkOld(f)) || e2ePassError(f),
    });
    if (!fd) return;
    const k = acct(pid).e2e, salt = bytesToB64(crypto.getRandomValues(new Uint8Array(16)));
    const wk = bytesToB64(await encryptBytes(await deriveKey(String(fd.get('p1')), salt, KDF_ITER), b64ToBytes(k.dk)));
    patchAcct(pid, { e2e: { ...k, wk, kdf: { salt, iter: KDF_ITER } }, e2eNew: true, lastHash: null });
    cloudSoon(300);
    toast('Passwort geändert');
    return;
  }
  const fd = await formDialog({
    title: 'Ende-zu-Ende-Verschlüsselung',
    body: `<p class="m-text">${T('Deine Termine, Notizen, dein Tagebuch, Fotos und Sprachmemos werden vor dem Hochladen verschlüsselt. Auf dem Server kann sie dann nur lesen, wer dein Passwort oder eines deiner Geräte hat.')}</p>
      <details class="m-more"><summary>${T('Mehr erfahren')}</summary>
        <p class="help">${T('Der Server sieht weiter, wann abgeglichen wird und wie groß die Daten sind. Ältere, unverschlüsselte Stände können noch eine Weile in den Server-Sicherungen liegen.')}</p>
        <p class="help">${T('Was du mit anderen teilst (geteilte Termine, Gruppen in „Gemeinsam“), bleibt für den Server lesbar, damit die anderen es sehen.')}</p>
      </details>
      <div class="field"><label for="e2e-p1">${T('Verschlüsselungs-Passwort')}</label><input id="e2e-p1" name="p1" type="password" data-pw autocomplete="new-password" minlength="${E2E_MIN}" required aria-describedby="e2e-h"><small class="help" id="e2e-h">${T('Mindestens {n} Zeichen. Nicht deine PIN.', { n: E2E_MIN })}</small></div>
      <div class="field"><label for="e2e-p2">${T('Passwort wiederholen')}</label><input id="e2e-p2" name="p2" type="password" data-pw autocomplete="new-password" required></div>
      ${pwShowHTML()}
      <label class="check-row"><input type="checkbox" name="ok"><span><b>${T('Ich habe mir das Passwort notiert')}</b><small>${T('Du brauchst es auf jedem neuen Gerät. Ohne Passwort und ohne eines deiner Geräte sind die Daten auf dem Server nicht mehr zu öffnen.')}</small></span></label>
      <p class="help">${T('Auf deinen Geräten bleiben die Daten wie bisher lesbar. Sichere sie mit einer PIN und der Bildschirmsperre.')}</p>`,
    ok: 'Einschalten',
    validate: async f => e2ePassError(f) || (f.get('ok') ? '' : { field: 'ok', msg: T('Bitte bestätige, dass du dir das Passwort notiert hast.') }),
  });
  if (!fd) return;
  const k = await e2eNew(String(fd.get('p1')));
  // Alles neu hochladen: das Dokument und alle Dateien, diesmal verschlüsselt (überschreibt die alten)
  patchAcct(pid, { e2e: k, e2eNeed: null, e2eOld: null, e2eOffProof: null, lastHash: null, mediaDone: [] });
  // Speicher des Browsers voll: Ohne gemerkten Schlüssel ginge alles unverschlüsselt hoch
  if (acct(pid)?.e2e?.dk !== k.dk) { toast('Die Verschlüsselung ließ sich nicht einschalten: Der Speicher auf diesem Gerät ist voll.'); return; }
  toast('Wird verschlüsselt und abgeglichen …');
  // Gleich einen Wiederherstellungsschlüssel zum Ausdrucken anbieten (wird mit dem ersten Abgleich hochgeladen)
  const shown = rkMake();
  patchAcct(pid, { e2e: { ...acct(pid).e2e, rk: await rkWrap(k.dk, shown) } });
  try { await cloudSync(pid, { force: true }); const a = acct(pid); toast(a?.lastError ? T(a.lastError) : a?.mediaMiss ? T('Verschlüsselung ist an. Einige ältere Fotos oder Sprachmemos ließen sich nicht neu hochladen und liegen noch unverschlüsselt im Konto.') : 'Verschlüsselung ist an'); }
  catch (e) { toast(e instanceof CloudError ? e.message : 'Der Abgleich ist fehlgeschlagen. Er wird später erneut versucht.'); }
  await rkShow(pid, shown);
}

/* ---------- Abgleich ---------- */

const leaving = new Set(); // Profile, die gerade abgemeldet werden: nichts mehr hochladen
const mediaFullSaid = new Set(); // „Speicher voll“ nur einmal pro Sitzung melden

function serverDoc(profile, snap) {
  const doc = cloudDoc(profile, snap);
  doc.profile = { ...doc.profile, pin: null }; // die PIN bleibt auf dem Gerät
  // Dateien, die sich hier nicht laden ließen, bleiben in der Liste: Sonst fände sie kein Gerät mehr
  const have = new Set(doc.media.map(m => m.id));
  // Der zuletzt abgeglichene Stand geteilter Termine reist mit: Sonst hält ein zweites eigenes Gerät eine alte Fassung für eine neue Änderung
  const sh = sharedIds(doc.notes, doc.entries), st = shareState(profile.id);
  const list = Object.keys(st).filter(id => sh.has(id) && st[id]?.base && st[id].rev).sort();
  if (list.length) doc.shares = Object.fromEntries(list.map(id => [id, { rev: st[id].rev, base: canon(st[id].base) }]));
  // KI-Konnektor: Der Schlüssel zum Briefkasten gehört nur auf die eigenen Geräte, nicht in Backups oder zu GitHub
  if (typeof mcpValid === 'function' && mcpValid(profile.mcp)) doc.profile.mcp = profile.mcp;
  doc.media.push(...(acct(profile.id)?.mediaLost || []).filter(m => !have.has(m.id) && !doc.deleted[m.id]));
  return doc;
}

async function acctSync(pid, depth = 0) {
  const a = acct(pid);
  if (!a || a.needLogin || leaving.has(pid)) return false;
  if (depth > 3) throw new CloudError(T('Zwei Geräte gleichen gerade gleichzeitig ab. Der Abgleich läuft gleich noch einmal.'), 409);
  if (!navigator.onLine) { patchAcct(pid, { lastError: sbErrText(0) }); updateAcctStatus(); return false; }
  try {
    let profile = await DB.get('profiles', pid);
    if (!profile) return false;
    // Verschlüsselt, aber hier fehlt der Schlüssel: nichts hochladen, bis das Passwort eingegeben ist
    if (acct(pid).e2eNeed) throw new CloudError(e2eNeedText(), 423);
    // 2. Hat ein anderes Gerät inzwischen abgeglichen? Erst zusammenführen, nie blind überschreiben.
    const st = await sbRpc(pid, 'sync_state');
    if (st.handle && st.handle !== acct(pid).handle) patchAcct(pid, { handle: st.handle });
    if ((st.login || null) !== (acct(pid).login || null)) patchAcct(pid, { login: st.login || null });
    // PIN auf einem anderen Gerät geändert: einmal mit der neuen PIN anmelden, dann gilt sie auch hier
    if ((Date.parse(st.pin_at) || 0) !== (Date.parse(acct(pid).pinAt) || 0)) {
      patchAcct(pid, { needLogin: true, pinStale: true });
      throw new CloudError(T('Deine PIN wurde auf einem anderen Gerät geändert. Melde dich mit der neuen PIN neu an.'), 401);
    }
    const rev = st.rev;
    if (rev !== (acct(pid).rev || 0)) {
      const r = await sbRpc(pid, 'get_doc');
      let data = r?.data || null;
      if (isSealed(data)) data = await e2eOpen(pid, data);
      // Auf einem anderen Gerät ausgeschaltet: hier auch
      // Auf einem anderen Gerät ausgeschaltet: nur mit Nachweis, der den Schlüssel braucht. Der Server allein kann die
      // Verschlüsselung so nicht abschalten.
      else if (data && acct(pid).e2e && await e2eOffValid(pid, data.e2eOff)) patchAcct(pid, { e2e: null, e2eOld: acct(pid).e2e, e2eOffProof: data.e2eOff, lastHash: null, mediaDone: [] });
      if (data) {
        await mergeRemote(pid, data, null, async m => sbMedia(pid, 'GET', m.id), ids => patchAcct(pid, { mediaDone: [...new Set([...(acct(pid).mediaDone || []), ...ids])] }));
        await mergeShareState(pid, data.shares);
      }
      patchAcct(pid, { rev: r?.rev || 0, lastHash: null });
      profile = await DB.get('profiles', pid);
      if (!profile) return false;
    }
    // Was Claude eingetragen hat (KI-Konnektor), abholen; gelöscht wird es auf dem Server erst nach dem Hochladen
    const fromMcp = typeof mcpPull === 'function' ? await mcpPull(pid).catch(e => { console.warn(e); return []; }) : [];
    // Dateien erst nach dem Blick auf den Server: Ist dort inzwischen die Verschlüsselung an, gehen sie schon verschlüsselt hoch
    const snap = await DB.snapshotProfile(pid);
    // 2b. Neue Fotos und Sprachmemos, jede Datei einmal
    const done = new Set(acct(pid).mediaDone || []);
    // Zu große Dateien nicht bei jedem Abgleich erneut hochladen, aber weiter als „nur auf diesem Gerät“ zählen
    const big = new Set(acct(pid).mediaBig || []);
    let miss = 0;
    for (const m of snap.media) {
      if (done.has(m.id) || !m.blob || leaving.has(pid)) continue;
      if (big.has(m.id)) { miss++; continue; }
      try { await sbMedia(pid, 'POST', m.id, m.blob); }
      catch (e) {
        if (e?.status !== 507 && e?.status !== 413) throw e;
        if (!mediaFullSaid.has(pid + e.status)) { mediaFullSaid.add(pid + e.status); if (pid === S.profile?.id) toast(e.message); }
        if (e.status === 507) { miss = snap.media.filter(x => x.blob && !done.has(x.id)).length; break; }
        miss++;
        big.add(m.id);
        patchAcct(pid, { mediaBig: [...big] });
        continue;
      }
      done.add(m.id);
      patchAcct(pid, { mediaDone: [...done] });
    }
    if ((acct(pid).mediaMiss || 0) !== miss) patchAcct(pid, { mediaMiss: miss });
    // 2c. Gelöschte erst nach 10 Minuten auch online entfernen (Zeit für „Rückgängig“)
    const t = tombs(pid), have = new Set(snap.media.map(m => m.id));
    for (const id of [...done]) {
      if (have.has(id) || !t[id] || Date.now() - t[id] < 600000) continue;
      await sbMedia(pid, 'DELETE', id);
      done.delete(id);
      patchAcct(pid, { mediaDone: [...done] });
    }
    // 3. Eigene Fassung hochladen, wenn sich etwas geändert hat
    const t0 = Date.now();
    const doc = serverDoc(profile, await DB.snapshotProfile(pid));
    const hash = await sha256Hex(textBytes(JSON.stringify(doc)));
    if (hash !== acct(pid).lastHash) {
      if (leaving.has(pid) || !(await DB.get('profiles', pid))) return false;
      const plain = { ...doc, savedAt: new Date().toISOString(), ...(acct(pid).e2eOffProof ? { e2eOff: acct(pid).e2eOffProof } : {}) };
      const k0 = acct(pid).e2e;
      const res = await sbRpc(pid, 'put_doc', { p_data: acct(pid).e2e ? await e2eSeal(pid, plain) : plain, p_rev: acct(pid).rev || 0 });
      if (res?.error) throw new CloudError(T('Deine Daten sind zu groß für den Abgleich (über 10 MB). Sie bleiben auf diesem Gerät.'), 413);
      if (res?.conflict) { patchAcct(pid, { rev: -1 }); return acctSync(pid, depth + 1); }
      // Während des Sendens noch einmal geändert: dann gleich noch einmal senden
      const same = acct(pid).e2e?.wk === k0?.wk && acct(pid).e2e?.rk?.wk === k0?.rk?.wk;
      patchAcct(pid, { rev: res.rev, lastHash: same ? hash : null, e2eNew: !same });
    }
    if (fromMcp.length) await sbRpc(pid, 'mcp_ack', { p_ids: fromMcp }).catch(e => console.warn(e));
    patchAcct(pid, { mergedAt: t0 }); // alles bis hierhin kennt der Server: nur spätere eigene Änderungen können sich mit anderen überschneiden
    // Name und Farbe für Einladungen aktuell halten
    if (acct(pid).name !== profile.name || acct(pid).color !== profile.color) {
      await sbRpc(pid, 'set_account', { p_name: profile.name, p_color: profile.color });
      patchAcct(pid, { name: profile.name, color: profile.color });
    }
    await sharesSync(pid);
    if (typeof gmSync === 'function' && pid === S.profile?.id) await gmSync(pid).catch(e => console.warn(e));
    patchAcct(pid, { lastSyncAt: Date.now(), lastError: null });
    updateAcctStatus();
    return true;
  } catch (err) {
    patchAcct(pid, { lastError: err instanceof CloudError ? err.message : T('Der Abgleich ist fehlgeschlagen. Er wird später erneut versucht.') });
    updateAcctStatus();
    throw err;
  }
}

const mediaMissText = n => (n === 1 ? T('Ein Foto oder Sprachmemo passt nicht ins Konto und liegt nur auf diesem Gerät.') : T('{n} Fotos oder Sprachmemos passen nicht ins Konto und liegen nur auf diesem Gerät.', { n }));

function acctStatusText(pid = S.profile?.id) {
  const a = acct(pid);
  if (!a) return '';
  if (a.pinStale) return T('Deine PIN wurde auf einem anderen Gerät geändert. Tippe hier und gib die neue PIN ein.');
  if (a.needLogin) return T('Die Anmeldung ist abgelaufen. Tippe hier, um dich neu anzumelden.');
  if (a.e2eNeed) return T('Verschlüsselt: Tippe hier und gib dein Verschlüsselungs-Passwort ein.');
  const when = a.lastSyncAt ? new Date(a.lastSyncAt).toLocaleString(LOC(), { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' }) : null;
  if (a.lastError) return `${T(a.lastError)}${when ? ' ' + T('Zuletzt abgeglichen am {w}.', { w: when }) : ''}`;
  if (a.mediaMiss) return mediaMissText(a.mediaMiss);
  return when ? T('Alle Geräte abgeglichen, zuletzt am {w} Uhr.', { w: when }) : T('Erster Abgleich läuft …');
}

function updateAcctStatus() {
  const el = $('#acct-status');
  if (el) { const a = acct(S.profile?.id); el.textContent = acctStatusText(); el.classList.toggle('err', !!(a?.lastError || a?.needLogin || a?.e2eNeed || a?.mediaMiss)); }
  updateBell();
}

/* ---------- Konto anlegen ---------- */

const pinInput = (name, label, len = PIN_LEN, auto = 'new-password') =>
  `<input name="${name}" type="password" inputmode="numeric" pattern="[0-9]{${len}}" maxlength="${len}" autocomplete="${auto}" placeholder="${label === 'PIN wiederholen' ? T(label) : T('{n} Ziffern', { n: len })}" aria-label="${T(label)}">`;

function acctFields({ oldPin = 0, email = true } = {}) {
  return `
    ${oldPin ? `<label class="field"><span>${T('Aktuelle PIN')}</span>${pinInput('oldpin', 'Aktuelle PIN', oldPin, 'current-password')}</label>` : ''}
    <fieldset class="field">
      <legend>${T('PIN (6 Ziffern)')}</legend>
      <p class="help">${T('Mit deiner E-Mail und PIN meldest du dich auf anderen Geräten an. Nach 5 falschen Versuchen sperrt der Server dein Konto für 15 Minuten.')} ${T('Mit derselben PIN öffnest du auch dein Profil in der App.')}</p>
      <div class="row">${pinInput('pin', 'Neue PIN')}${pinInput('pin2', 'PIN wiederholen')}</div>
    </fieldset>
    ${email ? `<label class="field"><span>${T('Anmelde-E-Mail (privat)')}</span><input name="email" type="email" maxlength="254" autocomplete="username" autocapitalize="off" spellcheck="false" placeholder="${T('name@beispiel.de')}"></label>
    <p class="help">${T('Damit meldest du dich an. Niemand sonst sieht sie. Später wird sie auch für eine zusätzliche Bestätigung beim Anmelden gebraucht.')}</p>` : ''}
    <fieldset class="field">
      <legend>${T('Öffentliche ID (zum Teilen)')}</legend>
      <div class="seg sm id-seg">
        <label><input type="radio" name="idmode" value="auto" checked><span>${T('Automatisch')}</span></label>
        <label><input type="radio" name="idmode" value="own"><span>${T('Selbst wählen')}</span></label>
      </div>
      <p class="help id-auto">${T('Du bekommst eine ID wie „K7MQ-49TX“. Über sie laden dich andere zu Terminen ein.')}</p>
      <div class="id-own" hidden>
        <input name="handle" maxlength="32" autocomplete="off" autocapitalize="off" spellcheck="false" aria-label="${T('Eigene öffentliche ID')}" placeholder="${T('z. B. felix.j')}">
        <p class="help">${T('3 bis 32 Zeichen: Buchstaben, Zahlen, Punkt, Bindestrich, Unterstrich. Über diese ID laden dich andere zu Terminen ein.')}</p>
      </div>
    </fieldset>
    <label class="field"><span>${T('Familien-Code')}</span><input name="code" autocomplete="off" autocapitalize="off" spellcheck="false" required></label>
    <p class="help">${T('Den Familien-Code bekommst du von der Person, die die App eingerichtet hat. Er wird nur beim Anlegen gebraucht.')}</p>`;
}

// Umschalten „Automatisch / Selbst wählen“ im gerade offenen Dialog
function wireIdMode() {
  const f = $('.m-form', modalLayer);
  if (!f) return;
  const sync = () => {
    const own = f.querySelector('input[name="idmode"]:checked')?.value === 'own';
    f.querySelector('.id-own').hidden = !own;
    f.querySelector('.id-auto').hidden = own;
    if (own) f.querySelector('input[name="handle"]')?.focus();
  };
  f.querySelectorAll('input[name="idmode"]').forEach(r => r.addEventListener('change', sync));
}

function acctFieldsError(fd) {
  const pin = fd.get('pin') || '', pin2 = fd.get('pin2') || '';
  // Fehler stehen direkt am betroffenen Feld ({ field, msg }), nicht unten im Fenster
  if (!new RegExp(`^\\d{${PIN_LEN}}$`).test(pin)) return { field: 'pin', msg: T('Die PIN muss aus genau {n} Ziffern bestehen.', { n: PIN_LEN }) };
  if (pin !== pin2) return { field: 'pin2', msg: 'Die beiden PINs stimmen nicht überein.' };
  if (fd.has('email')) { const em = emailError(emailNorm(fd.get('email'))); if (em) return { field: 'email', msg: em }; }
  if (fd.get('idmode') === 'own') { const e = handleError((fd.get('handle') || '').trim()); if (e) return { field: 'handle', msg: e }; }
  if (!(fd.get('code') || '').trim()) return { field: 'code', msg: 'Gib den Familien-Code ein.' };
  return '';
}

const REG_ERR = {
  code: 'Der Familien-Code stimmt nicht.',
  nocode: 'Auf dem Server ist noch kein Familien-Code eingerichtet (Secret „FAMILY_CODE“).',
  taken: 'Diese öffentliche ID ist schon vergeben. Wähle eine andere.',
  invalid: 'Diese öffentliche ID erfüllt die Regeln nicht.',
  email: 'Das sieht nicht nach einer E-Mail-Adresse aus.',
  emailtaken: 'Mit dieser E-Mail gibt es schon ein Konto. Melde dich damit an oder nimm eine andere.',
  pin: 'Die PIN muss aus genau 6 Ziffern bestehen.',
  rate: 'Du hast in kurzer Zeit sehr viele IDs ausprobiert. Versuch es in einer Stunde wieder.',
  codelocked: 'Zu viele falsche Familien-Codes. Neue Konten lassen sich erst in einer Stunde wieder anlegen.',
};
// Zu welchem Feld gehört eine Server-Antwort beim Anlegen? Ohne Eintrag steht sie unten im Fenster.
const REG_FIELD = { code: 'code', codelocked: 'code', taken: 'handle', invalid: 'handle', email: 'email', emailtaken: 'email', pin: 'pin' };

let regBusy = false;
async function register(fd, name, color) {
  if (regBusy) return { error: T('Das Konto wird gerade angelegt …') };
  regBusy = true;
  try { return await registerInner(fd, name, color); } finally { regBusy = false; }
}
async function registerInner(fd, name, color) {
  if (!navigator.onLine) return { error: T('Zum Anlegen eines Kontos brauchst du Internet.') };
  $('.m-form .m-error').textContent = T('Konto wird angelegt …');
  try {
    const r = await sbAccount({ action: 'register', code: fd.get('code').trim(), pin: fd.get('pin'), email: emailNorm(fd.get('email')), handle: fd.get('idmode') === 'own' ? fd.get('handle').trim() : '', name, color });
    if (r.error) {
      const msg = T(REG_ERR[r.error] || 'Das Konto ließ sich nicht anlegen. Versuch es gleich noch einmal.');
      const field = REG_FIELD[r.error];
      // Ist das Feld gerade nicht sichtbar (eigene ID nicht gewählt), bleibt die Meldung unten
      const shown = field && !(field === 'handle' && fd.get('idmode') !== 'own');
      return { error: shown ? { field, msg } : msg };
    }
    return r;
  } catch (err) { return { error: err.message }; }
}

// Neues Profil mit Konto (aus „Neues Konto“)
async function newAccountDialog() {
  let reg = null;
  const p = formDialog({
    title: 'Neues Konto',
    body: profileForm(null, { noPin: true }) + acctFields(),
    ok: 'Konto anlegen',
    validate: async fd => {
      if (!fd.get('name').trim()) return { field: 'name', msg: 'Gib einen Namen ein.' };
      const e = acctFieldsError(fd);
      if (e) return e;
      const r = await register(fd, fd.get('name').trim(), fd.get('color'));
      if (r.error) return r.error;
      reg = r;
      return '';
    },
  });
  wireIdMode();
  const fd = await p;
  if (!fd || !reg) return;
  const prof = { id: uid(), name: fd.get('name').trim(), color: fd.get('color'), lang: fd.get('lang') === 'en' ? 'en' : 'de', pin: await makePin(fd.get('pin')), createdAt: Date.now(), metaAt: Date.now() };
  await rawPut('profiles', prof);
  setAcct(prof.id, { uid: reg.uid, handle: reg.handle, login: reg.login, ...sessionOf(reg.session), rev: 0, mediaDone: [], name: prof.name, color: prof.color });
  await loadProfiles();
  await enterProfile(prof);
  acctWelcome(reg.handle, reg.login);
  cloudSoon(500);
}

// Vorhandenes Profil bekommt ein Konto (Umstieg)
async function acctSetupDialog() {
  const p = S.profile;
  if (!p || acct(p.id)) return;
  let reg = null;
  const oldLen = p.pin ? p.pin.len || 4 : 0;
  const d = formDialog({
    title: 'Konto einrichten',
    body: `<p class="help">${T('Mit einem Konto gleichen sich deine Daten zwischen deinen Geräten ab, und du kannst andere zu Terminen einladen. Deine Daten von diesem Gerät kommen mit.')}</p>${acctFields({ oldPin: oldLen })}`,
    ok: 'Konto anlegen',
    validate: async fd => {
      if (oldLen) {
        let ok = false;
        try { ok = await checkPin(p, fd.get('oldpin') || ''); } catch { return 'Die PIN kann hier nicht geprüft werden.'; }
        if (!ok) return { field: 'oldpin', msg: 'Die aktuelle PIN stimmt nicht.' };
      }
      const e = acctFieldsError(fd);
      if (e) return e;
      const r = await register(fd, p.name, p.color);
      if (r.error) return r.error;
      reg = r;
      return '';
    },
  });
  wireIdMode();
  const fd = await d;
  if (!fd || !reg) return;
  p.pin = await makePin(fd.get('pin'));
  await rawPut('profiles', p);
  setAcct(p.id, { uid: reg.uid, handle: reg.handle, login: reg.login, ...sessionOf(reg.session), rev: 0, mediaDone: [], name: p.name, color: p.color });
  await loadProfiles();
  renderApp();
  acctWelcome(reg.handle, reg.login);
  cloudSoon(500);
}

// Beim Öffnen eines Profils ohne Konto einmal am Tag den Umstieg anbieten
async function acctOffer(p) {
  if (!sbOn() || S.profile?.id !== p.id) return;
  const a = acct(p.id);
  if (a && (a.login || a.needLogin)) return;
  const k = `hk.acct.offer.${p.id}`;
  // Wer „Später“ tippt, wird erst nach einem Tag, dann nach einer Woche und danach einmal im Monat wieder gefragt
  const cnt = store.get(`${k}.n`, 0);
  if (Date.now() - store.get(k, 0) < [0, 1, 7, 30][Math.min(cnt, 3)] * 86400000) return;
  store.set(k, Date.now());
  store.set(`${k}.n`, cnt + 1);
  // Angemeldet wird nur noch mit der Anmelde-E-Mail: ältere Konten ohne sie bitten wir, eine festzulegen
  if (a) {
    const go = await confirmDialog({ title: 'Bitte leg eine Anmelde-E-Mail fest', text: 'Angemeldet wird nur noch mit E-Mail und PIN, nicht mehr mit der öffentlichen ID. Ohne Anmelde-E-Mail kommst du auf einem neuen Gerät nicht mehr in dein Konto.', ok: 'Jetzt festlegen', cancel: 'Später', danger: false });
    if (go) acctEmailDialog();
    return;
  }
  const ok = await confirmDialog({
    title: 'Konto einrichten?',
    text: T('Mit einem Konto meldet sich „{n}“ mit E-Mail und 6-stelliger PIN auch auf anderen Geräten an und kann andere zu Terminen einladen. Deine Daten bleiben erhalten.', { n: p.name }) + (p.pin && pinLen(p) === 4 ? ' ' + T('Die neue 6-stellige PIN ersetzt dann deine bisherige 4-stellige Profil-PIN.') : ''),
    ok: 'Konto einrichten', cancel: 'Später', danger: false,
  });
  if (ok) acctSetupDialog();
}

function acctWelcome(handle, login) {
  openModal(`
    <h2 class="m-title">${T('Dein Konto ist da')}</h2>
    <p class="m-text">${T('Deine öffentliche ID zum Teilen:')}</p>
    <p class="acct-id">${esc(handle)}</p>
    <p class="help">${T('Gib sie weiter, damit andere dich zu Terminen einladen können. Angemeldet wird mit deiner E-Mail {e} und deiner PIN, nicht mit dieser ID. Beides findest du im Profilmenü.', { e: esc(login || '') })}</p>
    <div class="m-actions">
      <button class="btn soft" data-action="acct-copy">${T('Kopieren')}</button>
      <button class="btn primary" data-action="close-modal">${T('Fertig')}</button>
    </div>`);
}

/* ---------- Anmelden auf diesem Gerät ---------- */

const LOGIN_ERR = r => {
  if (r.error === 'locked') return T('Zu viele falsche Versuche. Das Konto ist bis {t} Uhr gesperrt.', { t: new Date(r.until).toLocaleTimeString(LOC(), { hour: '2-digit', minute: '2-digit' }) });
  if (r.error === 'wrong') return T('E-Mail oder PIN stimmt nicht.');
  return T('Die Anmeldung hat nicht geklappt. Versuch es gleich noch einmal.');
};

async function acctLoginDialog() {
  let res = null;
  const fd = await formDialog({
    title: 'Mit E-Mail anmelden',
    body: `
      <label class="field"><span>${T('Anmelde-E-Mail')}</span><input name="login" type="email" maxlength="254" autocomplete="username" autocapitalize="off" spellcheck="false" required placeholder="${T('name@beispiel.de')}"></label>
      <label class="field"><span>PIN</span>${pinInput('pin', 'PIN', PIN_LEN, 'current-password')}</label>
      <p class="help">${T('Deine Termine, Notizen, dein Tagebuch, Fotos und Sprachmemos werden auf dieses Gerät geladen.')}</p>`,
    ok: 'Anmelden',
    validate: async f => {
      if (!navigator.onLine) return 'Zum Anmelden brauchst du Internet.';
      const login = (f.get('login') || '').trim();
      if (!login) return { field: 'login', msg: 'Gib deine E-Mail-Adresse ein.' };
      if (!/^\d{6}$/.test(f.get('pin') || '')) return { field: 'pin', msg: T('Die PIN muss aus genau {n} Ziffern bestehen.', { n: PIN_LEN }) };
      $('.m-form .m-error').textContent = T('Wird geprüft …');
      try { res = await sbAccount({ action: 'login', login, pin: f.get('pin') }); } catch (err) { return err.message; }
      if (res.error) return LOGIN_ERR(res);
      const here = S.profiles.find(p => acct(p.id)?.uid === res.uid);
      if (here) return T('Dieses Konto ist auf diesem Gerät schon angemeldet („{n}“).', { n: here.name });
      return '';
    },
  });
  if (!fd || !res?.session) return;
  await acctBringHome(res, fd.get('pin'));
}

// Lädt die Daten eines Kontos auf dieses Gerät und legt das Profil an
async function acctBringHome(res, pin) {
  let broken = 0;
  const tmp = `login-${res.uid}`;
  setAcct(tmp, { uid: res.uid, handle: res.handle, login: res.login || null, pinAt: res.pin_at || null, ...sessionOf(res.session) });
  toast('Daten werden geladen …');
  try {
    const [r, me] = [await sbRpc(tmp, 'get_doc'), await sbRpc(tmp, 'my_account')];
    let doc = r?.data || null;
    if (isSealed(doc)) {
      hideToast();
      const got = await e2eAskPass(doc, { text: 'Dein Konto ist Ende-zu-Ende-verschlüsselt. Gib dein Verschlüsselungs-Passwort ein, damit deine Daten auf dieses Gerät kommen.' });
      if (!got) throw new CloudError(T('Ohne Verschlüsselungs-Passwort lassen sich deine Daten nicht laden. Melde dich noch einmal an, wenn du es zur Hand hast.'), 423);
      // Neues Passwort über den Wiederherstellungsschlüssel: beim nächsten Abgleich hochladen
      patchAcct(tmp, { e2e: { dk: got.dk, wk: got.wk, kdf: got.kdf, since: doc.since, rk: doc.rk || null }, e2eNew: got.wk !== doc.wk });
      doc = await e2eOpenWith(got.dk, doc);
      toast('Daten werden geladen …');
    }
    const pid = doc?.profile?.id || uid();
    const local = await DB.get('profiles', pid);
    const base = { uid: res.uid, handle: res.handle, login: res.login || null, ...acct(tmp), name: me?.name, color: me?.color };
    if (local) {
      // Dasselbe Profil liegt schon hier (z. B. aus der GitHub-Sicherung): verbinden und zusammenführen
      setAcct(pid, { ...base, rev: 0, mediaDone: [] });
      local.pin = await makePin(pin);
      await rawPut('profiles', local);
    } else {
      const media = [];
      const list = doc?.media || [];
      const lost = [];
      for (let i = 0; i < list.length; i++) {
        const m = list[i];
        toast(T('Fotos und Sprachmemos werden geladen: {i} von {n}', { i: i + 1, n: list.length }));
        const bytes = await sbMedia(tmp, 'GET', m.id);
        if (!bytes) { broken++; lost.push(m); continue; }
        media.push({ ...m, profileId: pid, blob: new Blob([bytes], { type: m.mime || (m.type === 'audio' ? 'audio/mp4' : 'image/jpeg') }) });
      }
      const counts = new Map();
      media.forEach(m => counts.set(m.date, (counts.get(m.date) || 0) + 1));
      const diary = (doc?.diary || []).map(d => ({ ...d, profileId: pid, id: `${pid}|${d.date}`, mediaCount: counts.get(d.date) || 0 }));
      for (const [date, n] of counts) if (!diary.some(d => d.date === date)) diary.push({ id: `${pid}|${date}`, profileId: pid, date, text: '', mediaCount: n, updatedAt: Date.now() });
      const prof = doc?.profile || {};
      const profile = {
        id: pid, name: (prof.name || me?.name || res.handle).slice(0, 40), color: COLORS.some(c => c[0] === (prof.color || me?.color)) ? prof.color || me.color : COLORS[0][0],
        lang: prof.lang === 'en' ? 'en' : 'de', metaAt: prof.metaAt || 0, pin: await makePin(pin), createdAt: prof.createdAt || Date.now(),
        ...todayOf(prof),
        ...(prof.travel ? { travel: prof.travel } : {}),
        ...(Array.isArray(prof.tpls) ? { tpls: mergeTpls(prof.tpls, []) } : {}),
        ...(Array.isArray(prof.friends) ? { friends: mergeFriends(prof.friends, []) } : {}),
        ...(Array.isArray(prof.fcats) ? { fcats: mergeFcats(prof.fcats, []) } : {}),
        ...(typeof mcpValid === 'function' && mcpValid(prof.mcp) ? { mcp: prof.mcp } : {}),
      };
      await rawPut('profiles', profile);
      await rawReplace(pid, {
        notes: (doc?.notes || []).map(n => ({ ...n, profileId: pid })),
        entries: (doc?.entries || []).map(e => ({ ...e, profileId: pid })),
        diary, media,
      });
      store.set(tombKey(pid), doc?.deleted || {});
      setAcct(pid, { ...base, mediaLost: lost });
      const plain = doc ? await sha256Hex(textBytes(JSON.stringify(serverDoc(profile, await DB.snapshotProfile(pid))))) : null;
      setAcct(pid, { ...base, rev: r?.rev || 0, lastHash: base.e2eNew ? null : plain, mediaDone: media.map(m => m.id), mediaLost: lost, lastSyncAt: Date.now() });
    }
    store.del(acctKey(tmp));
    hideToast();
    await loadProfiles();
    // Die PIN wurde gerade eingegeben: nicht noch einmal abfragen
    const prof = S.profiles.find(p => p.id === pid);
    if (prof) await enterProfile(prof);
    toast(T('Angemeldet als „{n}“', { n: S.profile?.name || res.handle }) + (broken ? '. ' + (broken === 1 ? T('Ein Foto oder Sprachmemo ließ sich nicht laden.') : T('{n} Fotos oder Sprachmemos ließen sich nicht laden.', { n: broken })) : ''));
    cloudSoon(500);
  } catch (err) {
    store.del(acctKey(tmp));
    toast(err instanceof CloudError ? err.message : 'Die Daten ließen sich nicht laden. Versuch es gleich noch einmal.');
  }
}

// Sitzung abgelaufen: mit der PIN neu anmelden
async function acctRelogin() {
  const p = S.profile, a = acct(p.id);
  if (!a) return;
  let res = null;
  const fd = await formDialog({
    title: 'Neu anmelden',
    body: `<p class="help">${T('Gib die PIN für {h} ein.', { h: esc(a.login || a.handle) })}</p><label class="field"><span>PIN</span>${pinInput('pin', 'PIN', PIN_LEN, 'current-password')}</label>`,
    ok: 'Anmelden',
    validate: async f => {
      if (!navigator.onLine) return 'Zum Anmelden brauchst du Internet.';
      if (!a.login) return 'Für dieses Konto ist keine Anmelde-E-Mail hinterlegt. Melde dich auf einem Gerät, auf dem du noch angemeldet bist, an und leg dort eine fest.';
      try { res = await sbAccount({ action: 'login', login: a.login, pin: f.get('pin') || '' }); } catch (err) { return err.message; }
      if (res.error) return LOGIN_ERR(res).replace(T('E-Mail oder PIN stimmt nicht.'), T('Die PIN stimmt nicht.'));
      if (res.uid !== a.uid) return 'Diese E-Mail gehört inzwischen zu einem anderen Konto.';
      return '';
    },
  });
  if (!fd || !res?.session) return;
  if (typeof GK !== 'undefined') GK.told = null;
  patchAcct(p.id, { ...sessionOf(res.session), handle: res.handle, login: res.login || null, pinAt: res.pin_at || null, needLogin: false, pinStale: false, lastError: null });
  // Neue PIN von einem anderen Gerät: ab jetzt entsperrt sie auch dieses Gerät
  if (!(await checkPin(p, fd.get('pin')))) {
    p.pin = await makePin(fd.get('pin'));
    await rawPut('profiles', p);
    await loadProfiles();
  }
  toast('Angemeldet');
  cloudSoon(300);
}

// Sperrbildschirm: Wurde die PIN auf einem anderen Gerät geändert, prüft der Server die PIN.
// Ergebnis true/false; null heißt „Server fragt nicht mit“ (kein Konto, nichts geändert oder offline): dann gilt die PIN auf dem Gerät.
async function acctNewPin(profile, pin) {
  const a = acct(profile.id);
  if (!a?.pinStale || !a.login || !navigator.onLine) return null;
  if (!/^\d{6}$/.test(pin)) return false;
  try {
    const res = await sbAccount({ action: 'login', login: a.login, pin });
    if (res.error === 'server') return null;
    if (res.error || res.uid !== a.uid || !res.session) return false;
    patchAcct(profile.id, { ...sessionOf(res.session), handle: res.handle, login: res.login || null, pinAt: res.pin_at || null, needLogin: false, pinStale: false, lastError: null });
    profile.pin = await makePin(pin);
    await rawPut('profiles', profile);
    await loadProfiles();
    cloudSoon(300);
    return true;
  } catch { return null; }
}

/* ---------- Konto im Profilmenü ---------- */

const friendsSub = () => { const n = friendList().length; return n ? T(n === 1 ? '1 Person, zum Einladen per Häkchen' : '{n} Personen, zum Einladen per Häkchen', { n }) : T('Personen mit ihrer ID speichern und in Kategorien ordnen'); };
// Ganz oben im Profilmenü, damit man es findet; ohne Konto erklärt die Seite, was fehlt
function friendsMenuHTML() {
  if (!sbOn()) return '';
  return `<button class="mitem" data-action="friends"><span>${T('Freunde')}<small class="msub">${esc(acct(S.profile.id) ? friendsSub() : T('Braucht ein Konto'))}</small></span></button>`;
}

function acctMenuHTML() {
  const p = S.profile;
  if (!sbOn()) return '';
  const a = acct(p.id);
  if (!a) return `<div class="menu-group"><button class="mitem" data-action="acct-setup"><span>${T('Konto einrichten')}<small class="msub">${T('Für den Abgleich mit deinen anderen Geräten und für Einladungen zu Terminen.')}</small></span><span class="due">${T('Empfohlen')}</span></button></div>`;
  return `<div class="menu-group">
    <div class="mitem acct-row"><span>${T('Öffentliche ID (zum Teilen)')}<small class="msub acct-handle">${esc(a.handle)}</small></span><button class="btn soft sm" data-action="acct-copy">${T('Kopieren')}</button></div>
    <button class="mitem" data-action="acct-handle">${T('Öffentliche ID ändern')}</button>
    <button class="mitem" data-action="acct-email"><span>${T('Anmelde-E-Mail (privat)')}<small class="msub ${a.login ? '' : 'err'}">${a.login ? esc(a.login) : T('Noch nicht festgelegt. Ohne sie kommst du auf einem neuen Gerät nicht in dein Konto.')}</small></span>${a.login ? '' : `<span class="due">${T('Nötig')}</span>`}</button>
    <button class="mitem" data-action="blocked">${T('Gesperrte Personen')}</button>
    <button class="mitem" data-action="e2e"><span>${T('Ende-zu-Ende-Verschlüsselung')}<small class="msub ${a.e2eNeed ? 'err' : ''}">${T(a.e2eNeed ? 'Passwort auf diesem Gerät nötig' : a.e2e ? 'An: Nur deine Geräte können deine Daten lesen' : 'Aus')}</small></span>${a.e2eNeed ? `<span class="due">${T('Nötig')}</span>` : ''}</button>
    <button class="mitem" ${a.needLogin ? 'data-action="acct-relogin"' : a.e2eNeed ? 'data-action="e2e"' : 'data-action="acct-now"'}><span>${T('Abgleich')}<small class="msub ${a.lastError || a.needLogin ? 'err' : ''}" id="acct-status">${esc(acctStatusText())}</small></span></button>
  </div>`;
}

async function acctCopy() {
  const h = acct(S.profile?.id)?.handle;
  if (!h) return;
  try { await navigator.clipboard.writeText(h); toast(T('Öffentliche ID kopiert: {h}', { h })); }
  catch { toast(T('Deine öffentliche ID: {h}', { h })); }
}

async function acctHandleDialog() {
  const pid = S.profile.id, a = acct(pid);
  let out = null;
  const fd = await formDialog({
    title: 'Öffentliche ID ändern',
    body: `<p class="help">${T('Deine jetzige ID: {h}. Bestehende Einladungen bleiben erhalten.', { h: esc(a.handle) })}</p>
      <label class="field"><span>${T('Neue öffentliche ID')}</span><input name="handle" maxlength="32" autocomplete="off" autocapitalize="off" spellcheck="false" required placeholder="${T('z. B. felix.j')}"></label>
      <p class="help">${T('3 bis 32 Zeichen: Buchstaben, Zahlen, Punkt, Bindestrich, Unterstrich. Über diese ID laden dich andere zu Terminen ein.')}</p>`,
    ok: 'Speichern',
    validate: async f => {
      const h = f.get('handle').trim();
      const e = handleError(h);
      if (e) return e;
      if (!navigator.onLine) return 'Zum Ändern brauchst du Internet.';
      try { out = await sbRpc(pid, 'set_handle', { p_handle: h }); } catch (err) { return err.message; }
      if (out?.error) return REG_ERR[out.error] || 'Das hat nicht geklappt.';
      return '';
    },
  });
  if (!fd || !out?.ok) return;
  patchAcct(pid, { handle: out.handle });
  toast(T('Deine öffentliche ID ist jetzt {h}', { h: out.handle }));
}

// Anmelde-E-Mail festlegen oder ändern (mit PIN)
async function acctEmailDialog() {
  const pid = S.profile.id, a = acct(pid);
  let res = null;
  const fd = await formDialog({
    title: a.login ? 'Anmelde-E-Mail ändern' : 'Anmelde-E-Mail festlegen',
    body: `<p class="help">${T('Mit dieser E-Mail und deiner PIN meldest du dich auf anderen Geräten an. Sie bleibt privat; andere sehen nur deine öffentliche ID.')}</p>
      <label class="field"><span>${T('E-Mail')}</span><input name="email" type="email" maxlength="254" autocomplete="username" autocapitalize="off" spellcheck="false" required placeholder="${T('name@beispiel.de')}" value="${esc(a.login || '')}"></label>
      <label class="field"><span>PIN</span>${pinInput('pin', 'PIN', PIN_LEN, 'current-password')}</label>`,
    ok: 'Speichern',
    validate: async f => {
      const email = emailNorm(f.get('email'));
      const e = emailError(email);
      if (e) return e;
      if (email === a.login) return 'Das ist schon deine Anmelde-E-Mail.';
      if (!navigator.onLine) return 'Zum Ändern brauchst du Internet.';
      try { res = await sbAccount({ action: 'email', email, pin: f.get('pin') || '' }, await sbToken(pid)); } catch (err) { return err.message; }
      if (res.error === 'wrong' || res.error === 'locked') return LOGIN_ERR(res).replace(T('E-Mail oder PIN stimmt nicht.'), T('Die PIN stimmt nicht.'));
      if (res.error) return REG_ERR[res.error] || 'Das hat nicht geklappt.';
      return '';
    },
  });
  if (!fd || !res?.login) return;
  patchAcct(pid, { login: res.login });
  toast(T('Du meldest dich jetzt mit {e} an', { e: res.login }));
}

// PIN ändern: auf dem Server und auf diesem Gerät
async function acctPinDialog() {
  const p = S.profile, pid = p.id;
  let res = null;
  const curLen = p.pin?.len || PIN_LEN;
  const fd = await formDialog({
    title: 'PIN ändern',
    body: `<label class="field"><span>${T('Aktuelle PIN')}</span>${pinInput('pin', 'Aktuelle PIN', curLen, 'current-password')}</label>
      <fieldset class="field"><legend>${T('Neue PIN (6 Ziffern)')}</legend><div class="row">${pinInput('new', 'Neue PIN')}${pinInput('new2', 'PIN wiederholen')}</div></fieldset>
      <p class="help">${T('Die neue PIN gilt danach auf allen deinen Geräten.')}</p>`,
    ok: 'PIN speichern',
    validate: async f => {
      const n = f.get('new') || '';
      if (!/^\d{6}$/.test(n)) return T('Die PIN muss aus genau {n} Ziffern bestehen.', { n: PIN_LEN });
      if (n !== f.get('new2')) return 'Die beiden PINs stimmen nicht überein.';
      if (!navigator.onLine) return 'Zum Ändern der PIN brauchst du Internet.';
      try { res = await sbAccount({ action: 'pin', pin: f.get('pin') || '', newPin: n }, await sbToken(pid)); } catch (err) { return err.message; }
      if (res.error) return res.error === 'wrong' || res.error === 'locked' ? LOGIN_ERR(res).replace(T('E-Mail oder PIN stimmt nicht.'), T('Die aktuelle PIN stimmt nicht.')) : T('Die PIN ließ sich nicht ändern.');
      return '';
    },
  });
  if (!fd || !res?.session) return;
  patchAcct(pid, { ...sessionOf(res.session), pinAt: res.pin_at || null, needLogin: false, pinStale: false });
  if (typeof devSeen === 'function') devSeen(true).catch(() => {});
  p.pin = await makePin(fd.get('new'));
  await rawPut('profiles', p);
  await loadProfiles();
  toast('PIN geändert');
}

// Von diesem Gerät abmelden: Daten bleiben im Konto, auf dem Gerät verschwinden sie (mit Rückgängig)
// Sitzung auch auf dem Server beenden, damit ein kopierter Schlüssel nichts mehr taugt
const acctEnd = a => { if (a?.at) sbFetch('/auth/v1/logout?scope=local', { method: 'POST', headers: { Authorization: `Bearer ${a.at}` } }).catch(() => {}); };
async function acctSignOut() {
  const p = S.profile, pid = p.id, a = acct(pid);
  if (!a) return;
  let synced = false;
  try { synced = await cloudSync(pid, { force: true }) && !acct(pid)?.lastError; } catch { synced = false; }
  // Was nur hier liegt, ausdrücklich nennen
  let unsent = 0;
  if (typeof gmLoad === 'function') {
    const g = await gmLoad(pid).catch(() => null);
    if (g) unsent = new Set([...g.queue.filter(o => o.type !== 'react').map(o => o.id), ...Object.values(g.posts).filter(x => x.failed).map(x => x.id)]).size;
  }
  const miss = acct(pid)?.mediaMiss || 0;
  const ok = await confirmDialog({
    title: T('„{n}“ von diesem Gerät abmelden?', { n: p.name }),
    text: T('Das Profil und seine Daten verschwinden von diesem Gerät. In deinem Konto bleibt alles erhalten. Mit {h} und deiner PIN meldest du dich wieder an.', { h: a.login || a.handle })
      + (synced ? '' : ' ' + T('Achtung: Der letzte Abgleich hat nicht geklappt. Änderungen, die noch nicht im Konto sind, gehen verloren.'))
      + (miss ? ' ' + mediaMissText(miss) + ' ' + T('Beim Abmelden geht das verloren. Mach vorher ein Backup.') : '')
      + (unsent ? ' ' + (unsent === 1 ? T('Ein Beitrag oder eine Seite in „Gemeinsam“ ist noch nicht gesendet und geht verloren.') : T('{n} Beiträge oder Seiten in „Gemeinsam“ sind noch nicht gesendet und gehen verloren.', { n: unsent })) : ''),
    ok: 'Abmelden',
  });
  if (!ok) return;
  await stopRec();
  closeSheet();
  if (typeof pushOff === 'function') await pushOff(pid);
  leaving.add(pid);
  while (cloudBusy) await cloudBusy.catch(() => {});
  const keys = [acctKey(pid), tombKey(pid), pcfgKey(pid), shareKey(pid), bellKey(pid), `hk.pin.${pid}`];
  const saved = Object.fromEntries(keys.map(k => [k, store.get(k, null)]));
  const snap = await DB.snapshotProfile(pid);
  await rawBulk('profiles', { del: [pid] });
  await rawReplace(pid);
  keys.forEach(k => store.del(k));
  store.del('hk.lastProfile');
  leaving.delete(pid);
  S.profile = null;
  S.lockTarget = null;
  await loadProfiles();
  S.screen = 'profiles';
  render();
  toast(T('„{n}“ abgemeldet', { n: p.name }), async () => {
    await rawPut('profiles', p);
    await rawReplace(pid, snap);
    for (const [k, v] of Object.entries(saved)) if (v !== null) store.set(k, v);
    await loadProfiles();
    if (S.screen === 'profiles') render();
  }, () => {
    acctEnd(saved[acctKey(pid)]); // erst, wenn „Rückgängig“ vorbei ist
    return typeof gmWipe === 'function' ? gmWipe(pid) : null;
  });
}

// Konto endgültig löschen: Server-Daten weg, das Profil bleibt nur auf diesem Gerät (mit Rückgängig, solange die Meldung steht)
async function acctDeleteDialog() {
  const p = S.profile, pid = p.id, a = acct(pid);
  if (!a) return;
  const ok = await confirmDialog({
    title: T('Konto von „{n}“ löschen?', { n: p.name }),
    text: T('Dein Konto und alles, was dazu auf dem Server liegt, wird endgültig gelöscht: Abgleich, Fotos, Sprachmemos, deine geteilten Termine und deine Beiträge in Gruppen. Gemeinsame Seiten bleiben bei der Gruppe. Andere Geräte können sich nicht mehr anmelden. Auf diesem Gerät bleibt das Profil mit seinen Daten erhalten, ohne Konto.'),
    ok: 'Weiter',
  });
  if (!ok) return;
  let pin = '';
  const fd = await formDialog({
    title: 'Mit PIN bestätigen',
    body: `<p class="help">${T('Gib zur Sicherheit deine PIN ein.')}</p>
      <label class="field"><span>PIN</span>${pinInput('pin', 'PIN', PIN_LEN, 'current-password')}</label>`,
    ok: 'Konto löschen',
    validate: async f => {
      pin = f.get('pin') || '';
      if (!navigator.onLine) return 'Zum Löschen brauchst du Internet.';
      let res;
      if (!a.login) return 'Leg zuerst eine Anmelde-E-Mail fest.';
      try { res = await sbAccount({ action: 'login', login: a.login, pin }); } catch (err) { return err.message; }
      if (res.error) return LOGIN_ERR(res).replace(T('E-Mail oder PIN stimmt nicht.'), T('Die PIN stimmt nicht.'));
      if (res.uid !== a.uid) return 'Das hat nicht geklappt.';
      patchAcct(pid, { ...sessionOf(res.session), needLogin: false });
      return '';
    },
  });
  if (!fd) return;
  closeSheet();
  toast(T('Konto von „{n}“ wird gelöscht', { n: p.name }), () => {}, async () => {
    leaving.add(pid);
    try {
      while (cloudBusy) await cloudBusy.catch(() => {});
      const res = await sbAccount({ action: 'delete', pin }, await sbToken(pid));
      if (!res?.ok) throw new Error(T('Das Konto ließ sich nicht löschen.'));
    } catch (e) {
      leaving.delete(pid);
      toast(e.message || 'Das Konto ließ sich nicht löschen.');
      return;
    }
    // Lokal: Kopien fremder geteilter Termine entfernen, eigene Teilen-Markierungen lösen, Kontodaten vergessen
    const notes = await DB.byProfile('notes', pid), entries = await DB.byProfile('entries', pid);
    for (const n of notes) if (n.shared?.id) await dropCopy(pid, n.shared.id);
    const un = x => { const { share, ...rest } = x; return rest; };
    await rawBulk('notes', { put: notes.filter(n => n.share && !n.shared).map(un) });
    await rawBulk('entries', { put: entries.filter(e => e.share && !e.shared).map(un) });
    [acctKey(pid), tombKey(pid), shareKey(pid), bellKey(pid), contactsKey(pid)].forEach(k => store.del(k));
    if (typeof gmWipe === 'function') await gmWipe(pid);
    leaving.delete(pid);
    await loadProfiles();
    if (S.profile?.id === pid) { S.profile = S.profiles.find(x => x.id === pid) || S.profile; await loadProfileData(); }
    render();
    toast(T('Konto gelöscht. „{n}“ gibt es jetzt nur noch auf diesem Gerät.', { n: p.name }));
  });
}

/* ---------- Geteilte Termine ---------- */

// Pro Profil: { [shareId]: { rev, base } } – die zuletzt abgeglichene Fassung, für das Zusammenführen
const shareKey = pid => `hk.share.${pid}`;
const shareState = pid => store.get(shareKey(pid), {});
const setShareState = (pid, st) => store.set(shareKey(pid), st);
const sharedIds = (notes, entries) => new Set([...notes.flatMap(n => [n.shared?.id, n.share?.id]), ...entries.flatMap(e => [e.shared, e.share?.id])].filter(Boolean));
// Gemeinsamen Stand von einem anderen eigenen Gerät übernehmen, wenn er neuer ist
async function mergeShareState(pid, shares) {
  if (!shares || typeof shares !== 'object') return;
  const ids = sharedIds(await DB.byProfile('notes', pid), await DB.byProfile('entries', pid));
  const st = shareState(pid);
  let ch = false;
  for (const [id, x] of Object.entries(shares)) {
    if (!ids.has(id) || !x?.base || !Number.isFinite(x.rev) || x.rev <= (st[id]?.base ? st[id].rev || 0 : 0)) continue;
    st[id] = { ...(st[id] || {}), rev: x.rev, base: x.base };
    ch = true;
  }
  if (ch) setShareState(pid, st);
}
const SH = { pid: null, owned: [], member: [] }; // letzte Antwort des Servers für das offene Profil
const contactsKey = pid => `hk.contacts.${pid}`;

// details: nur wenn die einladende Person „Details teilen“ eingeschaltet hat, sonst null
// Art und Geburtsjahr bestimmt nur, wem die Notiz gehört (deshalb nicht in EDIT_FIELDS)
const SHARED_FIELDS = { entry: ['title', 'date', 'end', 'time', 'rtime', 'loc', 'details', 'type', 'born', 'link', 'who'], series: ['title', 'recur', 'recurPast', 'pause', 'type', 'born', 'text', 'link', 'who'] };
// Mitändern dürfen bei einem einzelnen Termin Datum, Uhrzeit und Ort; den Namen ändert nur, wem die Notiz gehört
// „Wer ist dran?“ dürfen alle mit Bearbeiten-Recht ändern
const EDIT_FIELDS = { entry: ['date', 'end', 'time', 'rtime', 'loc', 'details', 'who'], series: ['title', 'recur', 'recurPast', 'pause', 'text', 'who'] };
// Die Regel einer Serie reist ohne ihre übersprungenen Tage; was die einladende Person an einzelnen Tagen ändert, steht in „exc“
const noSkips = r => (r ? (({ skips, ...rest }) => rest)(r) : null);
// Unabhängig von der Reihenfolge der Felder: Die Datenbank liefert { to, from } statt { from, to }
const canon = x => (Array.isArray(x) ? x.map(canon) : x && typeof x === 'object' ? Object.fromEntries(Object.keys(x).filter(k => x[k] !== undefined).sort().map(k => [k, canon(x[k])])) : x ?? null);
const eq = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
// Zuständige Person beim Teilen: „ich“ ohne Konto lässt sich nicht teilen (wäre bei den anderen jemand anderes)
const shareWho = w => { const v = typeof validWho === 'function' ? validWho(w) : null; return v && !v.me ? v : null; };

const copyNoteId = (sid, pid) => `${sid}:${pid}`;
const copyEntryId = (sid, pid) => `${sid}:${pid}:e`;

// Was zu einem geteilten Termin gehört, aus den lokalen Daten
function shareTarget(pid, sid, kind, notes, entries) {
  const copy = notes.find(n => n.shared?.id === sid);
  if (copy) {
    if (kind === 'series') return { note: copy, copy: true };
    return { note: copy, entry: entries.find(e => e.shared === sid) || null, copy: true };
  }
  if (kind === 'series') { const n = notes.find(x => x.share?.id === sid); return n ? { note: n } : null; }
  const e = entries.find(x => x.share?.id === sid);
  return e ? { note: notes.find(n => n.id === e.noteId) || null, entry: e } : null;
}

function shareData(kind, t) {
  if (!t?.note || (kind === 'entry' && !t.entry)) return null;
  // Art und Geburtsjahr reisen mit, damit ein geteilter Geburtstag auch bei den anderen ein besonderer Tag ist
  const meta = { type: typeOf(t.note), ...(t.note.born ? { born: t.note.born } : {}), link: t.note.link || null, who: shareWho(t.note.who) };
  // Text einer Notiz: nur, wenn er beim Teilen mitgeteilt wurde (Notizen ohne Datum, ab dieser Version)
  const text = (t.copy ? t.note.shared?.text : t.note.share?.text) ? t.note.text || '' : null;
  if (kind === 'series') return { title: t.note.title, color: t.note.color, recur: noSkips(t.note.recur), recurPast: (t.note.recurPast || []).map(noSkips), pause: !!t.note.pause, text, ...meta };
  const e = t.entry;
  // Eigener Termin: die Details nur, wenn geteilt. Kopie: die geteilten Details (die privaten bleiben auf dem Gerät).
  const details = t.copy ? (typeof e.sdetails === 'string' ? e.sdetails : null) : e.dShare ? e.details || '' : null;
  return { title: t.note.title, color: t.note.color, date: e.date, end: e.end || null, time: e.time || null, rtime: rtimeOf(e), loc: e.loc || null, details, ...meta };
}

// Drei-Wege-Zusammenführung: geändert hat, wer von der letzten gemeinsamen Fassung abweicht. Haben beide geändert, gewinnt dieses Gerät.
function merge3(kind, base, local, server, fields) {
  const out = { ...server };
  base = base || {};
  for (const f of SHARED_FIELDS[kind]) {
    const mine = fields.includes(f) && !eq(local?.[f], base?.[f]);
    out[f] = mine ? local[f] : server[f];
    // Haken beide gleichzeitig in derselben Liste ab, zählt jede Zeile einzeln
    if ((f === 'details' || f === 'text') && mine && !eq(server?.[f], base?.[f]) && [base?.[f], local?.[f], server?.[f]].every(x => typeof x === 'string')) out[f] = mergeLines(base[f], local[f], server[f]);
  }
  // Ältere App-Versionen kennen „jedes Jahr“ nicht und schicken die Regel als leer zurück. Das ist keine echte Änderung:
  // Hatte der gemeinsame Stand eine jährliche Regel und der Server keine mehr, bleibt die eigene Regel.
  if (kind === 'series') {
    const yearly = d => [d?.recur, ...(d?.recurPast || [])].some(r => r?.freq === 'yearly');
    if (yearly(base) && !yearly(server) && yearly(local)) { out.recur = local.recur; out.recurPast = local.recurPast; }
  }
  out.color = server.color;
  return out;
}

// Zeilenweise zusammenführen: eigene Änderungen (abgehakt, neu, gelöscht) auf den Stand vom Server übertragen
function mergeLines(base, local, server) {
  const key = l => (/^[☐☑] /.test(l) ? `c:${l.slice(2)}` : `t:${l}`);
  const count = arr => arr.reduce((m, l) => m.set(key(l), (m.get(key(l)) || 0) + 1), new Map());
  const B = base.split('\n'), L = local.split('\n');
  const out = server.split('\n');
  const bState = new Map(B.map(l => [key(l), l]));
  const bCount = count(B), lCount = count(L);
  // Gelöscht: was im Stand davor war und bei mir fehlt
  for (const [k, n] of bCount) {
    let drop = n - (lCount.get(k) || 0);
    for (let i = out.length - 1; drop > 0 && i >= 0; i--) if (key(out[i]) === k) { out.splice(i, 1); drop--; }
  }
  // Abgehakt bzw. wieder geöffnet
  for (const l of L) {
    const k = key(l), b = bState.get(k);
    if (b !== undefined && b !== l && k.startsWith('c:')) { const i = out.findIndex(x => key(x) === k); if (i >= 0) out[i] = l; }
  }
  // Neu: hinter der Zeile einfügen, die bei mir davor steht
  const seen = new Map();
  L.forEach((l, j) => {
    const k = key(l), c = (seen.get(k) || 0) + 1;
    seen.set(k, c);
    if (c <= (bCount.get(k) || 0)) return;
    const prev = j > 0 ? key(L[j - 1]) : null;
    const at = prev ? out.findIndex(x => key(x) === prev) : -1;
    out.splice(at + 1 || (prev ? out.length : 0), 0, l);
  });
  const merged = out.join('\n');
  return typeof sortLists === 'function' ? sortLists(merged) : merged;
}

// Was von anderen kommt, wird vor dem Speichern geprüft: nur gültige Werte, so wie die App sie selbst anlegt
const isDay = x => typeof x === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(x) && !isNaN(Date.parse(x));
const yearOdd = d => (d && (d < '1900' || d > '2101') ? T('Prüf das Jahr: {y} liegt zu weit weg.', { y: d.slice(0, 4) }) : '');
const cleanRecur = r => noSkips(validRecur(r));
function cleanShare(kind, d) {
  d = d && typeof d === 'object' ? d : {};
  const out = { title: cutStr(d.title, 60), color: d.color };
  if (TYPES.includes(d.type)) out.type = d.type;
  if (Number.isInteger(d.born) && d.born >= 1900 && d.born <= new Date().getFullYear()) out.born = d.born;
  // Meeting-Link: fehlt er (ältere App-Version), bleibt der bisherige stehen
  if ('link' in d) out.link = validLink(d.link);
  if ('who' in d) out.who = shareWho(d.who);
  if (kind === 'series') {
    out.recur = cleanRecur(d.recur);
    out.recurPast = Array.isArray(d.recurPast) ? d.recurPast.map(cleanRecur).filter(Boolean).slice(0, 50) : [];
    out.pause = !!d.pause;
    out.text = typeof d.text === 'string' ? d.text.slice(0, 4000) : null;
    return out;
  }
  out.date = isDay(d.date) ? d.date : null;
  out.end = out.date && isDay(d.end) && d.end > out.date ? d.end : null;
  out.time = out.end ? null : validTime(d.time);
  out.rtime = rtimeOf({ date: out.date, end: out.end, rtime: d.rtime });
  out.loc = validLoc(d.loc);
  out.details = typeof d.details === 'string' ? d.details.slice(0, 4000) : null;
  return out;
}

async function applyShare(pid, kind, t, data) {
  data = cleanShare(kind, data);
  const n = t.note;
  let nChanged = false, eChanged = false;
  if (n && data.title && n.title !== data.title) { n.title = data.title; nChanged = true; }
  // Art und Geburtsjahr gelten nur bei Kopien; die eigene Notiz behält ihre
  if (n && t.copy && data.type && n.type !== data.type) { n.type = data.type; nChanged = true; }
  if (n && t.copy && (n.born || null) !== (data.born || null)) { if (data.born) n.born = data.born; else delete n.born; nChanged = true; }
  if (n && 'link' in data && (n.link || null) !== (data.link || null)) { if (data.link) n.link = data.link; else delete n.link; nChanged = true; }
  if (n && 'who' in data && !eq(shareWho(n.who), data.who)) { if (data.who) n.who = data.who; else delete n.who; nChanged = true; }
  if (kind === 'series' && n) {
    const keepSkips = (r, all) => (r ? { ...r, skips: (all.find(x => x?.start === r.start)?.skips || []) } : r);
    const old = [n.recur, ...(n.recurPast || [])].filter(Boolean);
    const recur = keepSkips(data.recur, old), past = (data.recurPast || []).map(r => keepSkips(r, old));
    if (!eq(cleanRecur(n.recur), data.recur)) { n.recur = recur; nChanged = true; }
    if (!eq((n.recurPast || []).map(cleanRecur), data.recurPast || [])) { n.recurPast = past; nChanged = true; }
    if (!!n.pause !== !!data.pause) { if (data.pause) n.pause = true; else delete n.pause; nChanged = true; }
    // Geteilter Text: bei Kopien immer, bei der eigenen Notiz nur, wenn er mitgeteilt wird
    if ((t.copy ? n.shared?.text : n.share?.text) && data.text != null && (n.text || null) !== (data.text || null)) {
      if (data.text) n.text = data.text; else delete n.text;
      nChanged = true;
    }
  }
  if (kind === 'entry' && t.entry) {
    const e = t.entry;
    // Geteilte Details: bei der einladenden Person in details (nur wenn sie teilt), bei Eingeladenen getrennt in sdetails
    const df = t.copy ? 'sdetails' : e.dShare ? 'details' : null;
    if (df && (data.details != null || t.copy) && !eq(e[df] ?? (t.copy ? null : ''), data.details ?? (t.copy ? null : ''))) {
      if (data.details == null) delete e[df]; else e[df] = data.details;
      e[`${df}At`] = Date.now();
      eChanged = true;
    }
    for (const f of ['date', 'end', 'time', 'rtime', 'loc']) {
      if (f === 'date' && !data.date) continue;
      if (eq(e[f], data[f])) continue;
      if (data[f] == null) delete e[f]; else e[f] = data[f];
      if (f === 'time') e.timeAt = Date.now();
      if (f === 'loc') e.locAt = Date.now();
      eChanged = true;
    }
  }
  if (nChanged) await DB.put('notes', n);
  if (eChanged) await DB.put('entries', t.entry);
  return nChanged || eChanged;
}

/* ---------- Einzelne Tage einer geteilten Serie ---------- */

// Verschiebt die einladende Person einen einzelnen Termin oder lässt ihn ausfallen, gilt das auch bei den Eingeladenen.
// data.exc: { [Tag der Serie]: { at, off } fällt aus | { at, on } wieder da | { at, e, date, … } eigener Termin }.
// Pro Tag gewinnt die neuere Angabe (at). So nimmt ein zweites eigenes Gerät, das noch alt ist, nichts zurück.
// Was Eingeladene an einzelnen Tagen ändern, bleibt bei ihnen.
const EXC_MAX = 60;
const dayBack = n => iso(addDays(parse(todayIso()), -n));
function cleanExc(x) {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return {};
  const out = {};
  for (const [ds, v] of Object.entries(x).slice(0, EXC_MAX * 2)) {
    if (!isDay(ds) || !v || typeof v !== 'object' || !Number.isFinite(v.at)) continue;
    const id = typeof v.e === 'string' && /^[\w:-]{1,120}$/.test(v.e) ? { e: v.e } : {};
    if (v.off) out[ds] = { at: v.at, off: 1, ...id };
    else if (v.on) out[ds] = { at: v.at, on: 1, ...id };
    else if (id.e && isDay(v.date)) {
      const end = isDay(v.end) && v.end > v.date ? v.end : null, time = end ? null : validTime(v.time), rtime = rtimeOf({ date: v.date, end, rtime: v.rtime }), loc = validLoc(v.loc);
      out[ds] = { at: v.at, ...id, date: v.date, ...(end ? { end } : {}), ...(time ? { time } : {}), ...(rtime ? { rtime } : {}), ...(loc ? { loc } : {}) };
    }
  }
  return out;
}

// Die eigenen Angaben, zusammengeführt mit denen auf dem Server
function ownExc(pid, n, entries, server) {
  const min = dayBack(30), out = { ...cleanExc(server) }, dead = tombs(pid);
  const es = entries.filter(e => e.noteId === n.id), byE = new Map(Object.entries(out).filter(([, x]) => x.e).map(([ds, x]) => [x.e, ds]));
  const set = (ds, x) => { if (ds >= min && !(out[ds]?.at >= x.at)) out[ds] = x; };
  const same = (a, b) => ['date', 'end', 'time', 'rtime', 'loc'].every(f => eq(a[f] ?? null, b[f] ?? null));
  // Vor dieser Version verschoben: Woher der Termin kam, ist nicht bekannt. Dann lieber keinen Tag absagen.
  const unsure = es.some(e => !e.movedFrom && e.occ && e.date >= todayIso() && !(ruleFor(n, e.date) && occursRaw(ruleFor(n, e.date), e.date)));
  const from = new Set(es.map(e => e.movedFrom).filter(Boolean));
  for (const [ds, at] of Object.entries(n.skipAt || {})) {
    if (from.has(ds)) continue;
    const r = ruleFor(n, ds), off = !!r?.skips?.includes(ds);
    if (off && !unsure) set(ds, { at, off: 1 });
    if (!off && out[ds]?.off) set(ds, { at, on: 1 });
  }
  for (const e of es) {
    const r = ruleFor(n, e.date), known = byE.get(e.id);
    const ds = e.movedFrom || (known && e.date === known) || (e.occ && r && occursRaw(r, e.date) && e.status === 'planned' && !eq(e.time || null, r.time || null)) ? e.movedFrom || e.date : null;
    if (!ds) continue;
    const x = { at: Math.max(e.dateAt || 0, e.timeAt || 0, e.locAt || 0, e.movedFrom ? n.skipAt?.[ds] || 0 : 0) || stamp(e), e: e.id, date: e.date, ...(e.end ? { end: e.end } : {}), ...(e.time ? { time: e.time } : {}), ...(rtimeOf(e) ? { rtime: rtimeOf(e) } : {}), ...(e.loc ? { loc: e.loc } : {}) };
    const was = out[ds];
    // Gelöscht und zurückgeholt: Das Zurückholen ist die neuere Angabe
    if (was && (was.off || was.on)) x.at = Math.max(x.at, stamp(e));
    if (was?.e !== e.id || !same(was, x)) set(ds, x);
    // Die ganze Serie wurde verschoben: Der alte Tag gehört nicht mehr dazu
    if (known && known !== ds) { set(known, { at: Math.max(stamp(e), (out[known]?.at || 0) + 1), on: 1 }); byE.set(e.id, ds); }
  }
  // Der eigene Termin wurde gelöscht: Der Tag fällt aus oder gilt wieder wie in der Serie
  for (const [id, ds] of byE) if (dead[id] && !es.some(e => e.id === id)) set(ds, { at: dead[id], [ruleFor(n, ds)?.skips?.includes(ds) ? 'off' : 'on']: 1 });
  // Bei Platzmangel zählen die spätesten Tage
  const keys = Object.keys(out).sort();
  return keys.length > EXC_MAX ? Object.fromEntries(keys.slice(-EXC_MAX).map(k => [k, out[k]])) : out;
}

// Bei Eingeladenen anwenden. Eine neuere eigene Wahl an dem Tag bleibt stehen.
async function applyExc(pid, s, n, entries) {
  const exc = cleanExc(s.data?.exc), es = entries.filter(e => e.noteId === n.id), dead = tombs(pid), today = todayIso();
  let nCh = false, eCh = false;
  const skip = (ds, on, at) => {
    const r = ruleFor(n, ds);
    if (!r || (n.skipAt?.[ds] || 0) > at || (r.skips || []).includes(ds) === on || (on && !occursRaw(r, ds))) return;
    r.skips = on ? [...(r.skips || []), ds] : r.skips.filter(d => d !== ds);
    n.skipAt = { ...(n.skipAt || {}), [ds]: at };
    nCh = true;
  };
  const live = new Set(Object.values(exc).filter(x => x.date).map(x => x.e));
  const drop = async e => { if (e.status === 'planned' && !e.end && !(e.details || '').trim()) { await DB.del('entries', e.id); eCh = true; } };
  for (const [ds, x] of Object.entries(exc)) {
    if (!x.date) {
      skip(ds, !!x.off, x.at);
      if (x.off && ds >= today) for (const e of es.filter(e => e.occ && !e.xs && e.date === ds && stamp(e) <= x.at)) await drop(e);
      continue;
    }
    skip(ds, x.date !== ds, x.at);
    const vals = { date: x.date, end: x.end, time: x.time, rtime: x.rtime, loc: x.loc };
    // Hat der Termin hier schon eine eigene Notiz, bleibt es derselbe Eintrag
    const cur = es.find(e => e.xs === x.e) || es.find(e => e.occ && !e.xs && e.date === ds && e.status === 'planned');
    const id = `${s.id}:${pid}:x:${x.e}`;
    if (!cur) {
      if (dead[id] >= x.at) continue;
      if (typeOf(n) === 'task' && x.date < today) continue; // ob sie erledigt wurde, weiß nur diese Person
      const e = { id, profileId: pid, noteId: n.id, status: 'planned', occ: true, createdAt: Date.now(), xs: x.e, xat: x.at, ...(x.date !== ds ? { movedFrom: ds } : {}), ...Object.fromEntries(Object.entries(vals).filter(([, v]) => v)) };
      await DB.put('entries', e);
      eCh = true;
    } else if ((cur.xat || 0) < x.at && cur.status === 'planned') {
      for (const [f, v] of Object.entries(vals)) if (v) cur[f] = v; else delete cur[f];
      if (x.date !== ds) cur.movedFrom = ds; else delete cur.movedFrom;
      Object.assign(cur, { xs: x.e, xat: x.at, timeAt: Date.now(), locAt: Date.now() });
      await DB.put('entries', cur);
      eCh = true;
    }
  }
  for (const e of es) if (e.xs && !live.has(e.xs) && (e.movedFrom || e.date) >= today) await drop(e);
  if (nCh) await DB.put('notes', n);
  return nCh || eCh;
}

async function makeCopy(pid, s) {
  const d = cleanShare(s.kind, s.data);
  if (s.kind === 'entry' && !d.date) return;
  const color = COLORS.some(c => c[0] === d.color) ? d.color : COLORS[0][0];
  const note = { id: copyNoteId(s.id, pid), profileId: pid, title: cutStr(d.title, 60) || T('Termin'), color, createdAt: Date.now(), shared: { id: s.id, kind: s.kind, owner: s.owner_name || s.owner_handle, edit: !!s.can_edit, ...(typeof d.text === 'string' ? { text: true } : {}) } };
  if (d.type) note.type = d.type;
  if (d.born) note.born = d.born;
  if (d.link) note.link = d.link;
  if (d.who) note.who = d.who;
  if (s.kind === 'series') { note.recur = d.recur || null; if (d.recurPast?.length) note.recurPast = d.recurPast; if (d.pause) note.pause = true; if (d.text) note.text = d.text; }
  await DB.put('notes', note);
  if (s.kind === 'entry') {
    const e = { id: copyEntryId(s.id, pid), profileId: pid, noteId: note.id, date: d.date, status: 'planned', createdAt: Date.now(), shared: s.id };
    if (d.end && d.end > d.date) e.end = d.end;
    if (d.time) { e.time = d.time; e.timeAt = Date.now(); }
    if (d.rtime) e.rtime = d.rtime;
    if (d.loc) { e.loc = d.loc; e.locAt = Date.now(); }
    if (d.details != null) { e.sdetails = d.details; e.sdetailsAt = Date.now(); }
    await DB.put('entries', e);
  }
}

async function dropCopy(pid, sid) {
  const notes = await DB.byProfile('notes', pid), entries = await DB.byProfile('entries', pid);
  const n = notes.find(x => x.shared?.id === sid);
  if (!n) return false;
  await rawBulk('entries', { del: entries.filter(e => e.noteId === n.id).map(e => e.id) });
  await rawBulk('notes', { del: [n.id] });
  return true;
}

// Gelöscht (mit Gelöscht-Markierung) und länger als eine Minute her: Rückgängig ist vorbei
const goneFor = (pid, ids) => { const t = tombs(pid); return ids.some(id => t[id] && Date.now() - t[id] > 60000); };

async function sharesSync(pid) {
  const a = acct(pid);
  if (!a) return;
  const res = await sbRpc(pid, 'sync_shares');
  if (!res) return;
  const st = shareState(pid), basis = x => JSON.stringify(Object.keys(x).sort().map(id => [id, x[id].rev, canon(x[id].base)])), before = basis(st);
  let notes = await DB.byProfile('notes', pid), entries = await DB.byProfile('entries', pid);
  let changed = false;
  const notices = [];
  const reload = async () => { notes = await DB.byProfile('notes', pid); entries = await DB.byProfile('entries', pid); };

  // Eigene geteilte Termine
  for (const s of res.owned || []) {
    if (s.deleted) { delete st[s.id]; continue; }
    const t = shareTarget(pid, s.id, s.kind, notes, entries);
    if (!t) {
      const ids = s.kind === 'series' ? [notes.find(n => n.share?.id === s.id)?.id] : [];
      // Nicht mehr da: Notiz oder Termin wurde gelöscht. Erst nach der Rückgängig-Zeit absagen.
      const gone = goneFor(pid, Object.keys(tombs(pid)).filter(id => st[s.id]?.ids?.includes(id)).concat(ids.filter(Boolean)));
      if (gone) { await sbRpc(pid, 'delete_share', { p_id: s.id }); delete st[s.id]; }
      continue;
    }
    st[s.id] = { ...(st[s.id] || {}), ids: [t.note?.id, t.entry?.id].filter(Boolean) };
    changed = (await syncOne(pid, s, t, st, true, entries)) || changed;
    // Antworten der Eingeladenen für die Glocke
    for (const m of s.members || []) {
      if (!m.responded_at || !['accepted', 'declined', 'left'].includes(m.status)) continue;
      notices.push({ key: `${s.id}|${m.uid}|${m.status}|${m.responded_at}`, at: Date.parse(m.responded_at), kind: m.status, who: mname(m), title: s.data?.title || '' });
    }
    if (changed) await reload();
  }
  // Termine, zu denen dieses Konto eingeladen ist
  const mine = new Set();
  for (const s of res.member || []) {
    const t = shareTarget(pid, s.id, s.kind, notes, entries);
    if (s.status !== 'accepted' || s.deleted) {
      if (t?.copy) {
        await dropCopy(pid, s.id);
        changed = true;
        if (s.deleted && s.status === 'accepted') notices.push({ key: `${s.id}|deleted`, at: Date.now(), kind: 'deleted', who: s.owner_name, title: t.note.title });
        await reload();
      }
      delete st[s.id];
      continue;
    }
    mine.add(s.id);
    if (!t) {
      // Angenommen, aber noch keine Kopie hier: Wurde sie gelöscht, ist das ein Austreten. Sonst anlegen (z. B. zweites Gerät).
      const ids = [copyNoteId(s.id, pid), copyEntryId(s.id, pid)];
      if (st[s.id] && goneFor(pid, ids)) { await sbRpc(pid, 'leave_share', { p_share: s.id }); delete st[s.id]; continue; }
      if (st[s.id] && ids.some(id => tombs(pid)[id])) continue; // Rückgängig ist noch möglich
      await makeCopy(pid, s);
      st[s.id] = { rev: s.rev, base: s.data };
      changed = true;
      await reload();
      if (s.kind === 'series') { const n = notes.find(x => x.shared?.id === s.id); if (n && await applyExc(pid, s, n, entries)) await reload(); }
      continue;
    }
    if (s.kind === 'entry' && !t.entry) {
      // Nur der Termin wurde gelöscht, die Notiz steht noch: auch das ist ein Austreten
      if (goneFor(pid, [copyEntryId(s.id, pid)])) { await sbRpc(pid, 'leave_share', { p_share: s.id }); await dropCopy(pid, s.id); delete st[s.id]; changed = true; await reload(); }
      continue;
    }
    // Rechte und Name der einladenden Person aktuell halten
    const sh = { id: s.id, kind: s.kind, owner: s.owner_name || s.owner_handle, edit: !!s.can_edit, ...(s.kind === 'series' && typeof s.data?.text === 'string' ? { text: true } : {}) };
    if (!eq(t.note.shared, sh)) { t.note.shared = sh; await DB.put('notes', t.note); changed = true; }
    changed = (await syncOne(pid, s, t, st, false)) || changed;
    if (s.kind === 'series') changed = (await applyExc(pid, s, t.note, entries)) || changed;
    if (changed) await reload();
  }
  // Ausgeladen: Die Einladung ist ganz verschwunden
  for (const n of notes.filter(x => x.shared && !mine.has(x.shared.id) && !(res.member || []).some(s => s.id === x.shared.id))) {
    await dropCopy(pid, n.shared.id);
    notices.push({ key: `${n.shared.id}|removed`, at: Date.now(), kind: 'removed', who: n.shared.owner, title: n.title });
    delete st[n.shared.id];
    changed = true;
  }
  setShareState(pid, st);
  if (basis(st) !== before && S.profile?.id === pid) cloudSoon(); // neuer gemeinsamer Stand: auch den eigenen anderen Geräten mitgeben
  addNotices(pid, notices);
  if (S.profile?.id === pid) {
    SH.pid = pid; SH.owned = res.owned || []; SH.member = res.member || [];
    store.set(`hk.bell.cache.${pid}`, { member: SH.member.filter(s => s.status === 'pending' && !s.deleted) });
    if (changed && S.screen === 'app') { await loadProfileData(); refreshAll(); }
    updateBell();
  }
}

async function syncOne(pid, s, t, st, owner, entries = []) {
  const local = shareData(s.kind, t);
  if (!local) return false;
  const prev = st[s.id];
  const fields = owner ? SHARED_FIELDS[s.kind] : s.can_edit ? EDIT_FIELDS[s.kind] : [];
  let merged;
  if (!prev?.base) merged = owner && !(s.rev > 1) ? { ...s.data, ...local } : s.data; // schon geändert und dieses Gerät kennt den Stand nicht: der Server gilt
  else merged = merge3(s.kind, prev.base, local, s.data, fields);
  if (owner && s.kind === 'series') { const x = ownExc(pid, t.note, entries, s.data?.exc); merged = { ...merged }; if (Object.keys(x).length) merged.exc = x; else delete merged.exc; }
  let changed = false;
  if (!eq(pick(merged, s.kind), pick(local, s.kind))) changed = await applyShare(pid, s.kind, t, merged);
  let rev = s.rev;
  if (fields.length && (!eq(pick(merged, s.kind), pick(s.data, s.kind)) || (owner && !eq(merged.exc, s.data?.exc)))) {
    const r = await sbRpc(pid, 'update_share', { p_id: s.id, p_data: merged, p_rev: s.rev });
    if (r?.conflict) return changed; // jemand anderes war schneller: in der nächsten Runde zusammenführen
    if (r?.rev) rev = r.rev;
  }
  st[s.id] = { ...(st[s.id] || {}), rev, base: merged };
  return changed;
}
const pick = (d, kind) => Object.fromEntries(SHARED_FIELDS[kind].map(f => [f, d?.[f] ?? null]));

/* ---------- Einladen ---------- */

// Was im Tagesblatt angetippt wurde: ein einzelner Termin oder (bei Wiederholung) die ganze Serie
function shareSubject(id) {
  if (id.startsWith('v|')) { const n = noteById(id.split('|')[1]); return n ? { kind: 'series', note: n } : null; }
  if (id.startsWith('n|')) { const n = noteById(id.slice(2)); return n ? { kind: 'series', note: n } : null; }
  const e = S.entries.find(x => x.id === id);
  if (!e) return null;
  const n = noteById(e.noteId);
  if (!n) return null;
  if ((n.recur || n.recurPast?.length) && e.occ) return { kind: 'series', note: n };
  return { kind: 'entry', note: n, entry: e };
}

function subjectText(sub) {
  if (sub.kind === 'series') return T('„{t}“, {w}', { t: sub.note.title, w: sub.note.recur ? recurText(sub.note.recur) : sub.note.recurPast?.length ? T('Wiederholung beendet') : T('Notiz ohne Datum') });
  const e = sub.entry;
  return T('„{t}“, {w}', { t: sub.note.title, w: isRange(e) ? fmtSpan(e) : `${fmt(e.date, { weekday: 'short' })} ${fmtShort(e.date)}${timeOf(e) ? `, ${fmtTime(timeOf(e))}` : ''}` });
}

// Eingeladene heißen so wie in der eigenen Freundesliste
const mname = m => { const f = typeof friendById === 'function' && friendById(m.uid); return f ? fname(f) : m.name || m.handle; };
// Öffentliche IDs vergleichen wie der Server: ohne Groß-/Kleinschreibung, Bindestriche und Leerzeichen
const hnorm = h => String(h || '').toLowerCase().replace(/[\s-]/g, '');

const STATUS_TXT = { pending: 'Eingeladen, noch keine Antwort', accepted: 'Hat angenommen', declined: 'Hat abgelehnt', left: 'Ist ausgetreten' };

function shareBtnHTML(id) {
  if (!sbOn()) return '';
  const sub = shareSubject(id);
  if (!sub) return '';
  const copy = sub.note.shared;
  if (copy) return `<button type="button" class="btn ghost sm" data-action="share" data-id="${esc(id)}">${T('Geteilt von {n}', { n: esc(copy.owner || '') })}</button>`;
  const sid = sub.kind === 'series' ? sub.note.share?.id : sub.entry.share?.id;
  const n = sid ? (SH.owned.find(s => s.id === sid)?.members || []).filter(m => m.status === 'pending' || m.status === 'accepted').length : 0;
  return `<button type="button" class="btn ghost sm" data-action="share" data-id="${esc(id)}">${n ? T('Geteilt mit {n}', { n }) : T('Teilen')}</button>`;
}

// Mehrere öffentliche IDs in einem Feld, mit Komma, Strichpunkt oder neuer Zeile getrennt (ohne Doppelte)
const ID_MAX = 10;
const splitIds = v => [...new Map(String(v || '').split(/[,;\n]+/).map(x => x.trim()).filter(Boolean).map(x => [hnorm(x), x])).values()];

async function shareDialog(id, opt = {}) {
  const pid = S.profile.id;
  const sub = shareSubject(id);
  if (!sub) return;
  if (sub.note.shared) return sharedInfo(sub);
  if (acct(pid)) await friendsSync(pid);
  if (!acct(pid)) {
    const go = await confirmDialog({ title: 'Zum Teilen brauchst du ein Konto', text: 'Mit einem Konto gleichen sich deine Daten zwischen deinen Geräten ab, und du kannst andere einladen. Deine Daten von diesem Gerät kommen mit.', ok: 'Konto einrichten', cancel: 'Später', danger: false });
    if (go) acctSetupDialog();
    return;
  }
  const sid = sub.kind === 'series' ? sub.note.share?.id : sub.entry.share?.id;
  const s = sid && SH.owned.find(x => x.id === sid);
  // Notiz: der Text reist mit (neu geteilt oder schon mit Text geteilt)
  const textShare = sub.kind === 'series' && typeOf(sub.note) === 'note' && (!sid || !!sub.note.share?.text);
  const members = s?.members || [];
  // Freunde nach Kategorien, ohne die, die schon eingeladen sind
  const busy = new Set(members.filter(m => m.status !== 'declined' && m.status !== 'left').map(m => m.uid));
  const fr = friendList().filter(f => !busy.has(f.id) && !FR_GONE.has(f.id));
  const groups = [...fcatList().map(c => ({ c, list: fr.filter(f => f.cats.includes(c.id)) })), { c: null, list: fr.filter(f => !f.cats.some(c => fcatById(c))) }].filter(g => g.list.length);
  openModal(`
    <form class="m-form share-form" novalidate>
      <h2 class="m-title" id="sh-title" tabindex="-1">${T(textShare ? 'Notiz teilen' : sub.kind === 'series' ? 'Serie teilen' : 'Personen einladen')}</h2>
      <p class="m-text">${esc(subjectText(sub))}</p>
      ${members.length ? `<ul class="share-list">${members.map(m => `
        <li class="share-m">
          <span class="share-who"><b>${esc(mname(m))}</b><small>${esc(m.handle)}</small><small>${T(STATUS_TXT[m.status])}</small></span>
          <button type="button" class="icon-btn sm" data-remove="${m.uid}" aria-label="${T('{n} ausladen', { n: esc(mname(m)) })}" title="${T('Ausladen')}">${ICON.x}</button>
          <label class="share-edit"><input type="checkbox" data-member="${m.uid}" ${m.can_edit ? 'checked' : ''}><span>${T('Darf ändern')}</span></label>
        </li>`).join('')}</ul>` : ''}
      ${groups.length ? `<div class="fpick" role="group" aria-label="${T('Freunde einladen')}">${groups.map((g, gi) => `
        <div class="fp-group">
          <div class="fp-head">
            <label class="fp-cat"><input type="checkbox" data-cat="${gi}"><i style="--c:${g.c ? colorOf(g.c.color) : 'var(--muted)'}"></i><span><b>${g.c ? esc(fcatName(g.c)) : T('Ohne Kategorie')}</b><small>${esc(g.list.map(fname).join(', '))}</small></span></label>
            <button type="button" class="icon-btn sm fp-tog" aria-expanded="false" aria-controls="fp-${gi}" aria-label="${T('Personen in „{n}“ zeigen', { n: g.c ? fcatName(g.c) : T('Ohne Kategorie') })}">${ICON.down}</button>
          </div>
          <div class="fp-people" id="fp-${gi}" hidden>${g.list.map(f => `
            <label class="fp-p"><input type="checkbox" data-fid="${f.id}" data-g="${gi}"><span>${esc(fname(f))}</span>${f.edit ? `<small>${T('darf ändern')}</small>` : ''}</label>`).join('')}
          </div>
        </div>`).join('')}</div>` : ''}
      <button type="button" class="link-btn fp-manage" data-action="friends">${T('Freunde verwalten')}</button>
      <label class="field"><span>${T(groups.length ? 'Jemand anderes? Öffentliche ID' : 'Öffentliche ID der Person')}</span><input name="handle" maxlength="${ID_MAX * 34}" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="${T('z. B. K7MQ-49TX')}"><small class="help">${T('Mehrere IDs mit Komma trennen.')}</small></label>
      <label class="check-row fp-add" hidden><input type="checkbox" name="addfriend" checked><span><b>${T('Auch zu meinen Freunden hinzufügen')}</b></span></label>
      <label class="check-row fp-edit"${groups.length ? ' hidden' : ''}><input type="checkbox" name="edit"><span><b>${T('Darf ändern')}</b><small>${T(textShare ? 'Darf Name und Text mit dir ändern. Löschen und weitere Personen einladen kannst nur du.' : sub.kind === 'series' ? 'Darf Name und Wiederholung mit dir ändern. Löschen und weitere Personen einladen kannst nur du.' : 'Darf Datum, Uhrzeit und Ort mit dir ändern. Löschen und weitere Personen einladen kannst nur du.')}</small></span></label>
      <p class="help">${T(textShare ? 'Geteilt werden Name, Text und Wiederholung. Fotos und Sprachmemos bleiben privat. Die Person muss die Einladung erst annehmen.' : 'Geteilt werden Name, Datum, Uhrzeit und Ort. Deine Notizen, Fotos und Sprachmemos bleiben privat. Die Person muss die Einladung erst annehmen.')}</p>
      <p class="m-error" role="alert"></p>
      <div class="m-actions">
        <button type="button" class="btn soft" data-action="close-modal">${T('Fertig')}</button>
        <button class="btn primary">${T('Einladen')}</button>
      </div>
    </form>`, { label: 'sh-title' });
  const form = $('.share-form', modalLayer);
  // Die Meldung steht unter der Liste: ins Bild holen, sonst sieht man sie am Handy nicht
  const err = msg => { const e = $('.m-error', form); e.textContent = T(msg); if (msg) e.scrollIntoView({ block: 'nearest' }); };
  const inv = $('.btn.primary', form);
  const picked = () => [...new Set([...form.querySelectorAll('[data-fid]:checked')].map(c => c.dataset.fid))];
  const typedFriend = h => h && friendList().find(f => hnorm(f.handle) === hnorm(h));
  // Wen der Klick auf „Einladen“ wirklich erreicht (eine getippte ID eines Freundes zählt nur einmal)
  const targets = () => {
    const ids = picked(), names = ids.map(fid => fname(friendById(fid)));
    for (const h of splitIds(form.handle.value)) { const hf = typedFriend(h); if (!(hf && ids.includes(hf.id))) names.push(hf ? fname(hf) : h); }
    return names;
  };
  let autoTicked = new Set(), confirmed = false;
  const refresh = () => {
    confirmed = false;
    form.querySelectorAll('[data-cat]').forEach(c => {
      const ps = [...form.querySelectorAll(`[data-g="${c.dataset.cat}"]`)], on = ps.filter(p => p.checked).length;
      c.checked = on === ps.length; c.indeterminate = on > 0 && on < ps.length;
    });
    const hs = splitIds(form.handle.value), strangers = hs.filter(h => !typedFriend(h));
    $('.fp-add', form).hidden = !strangers.length;
    // „Darf ändern“ gilt nur für die eingetippte ID, Freunde bringen ihren eigenen Standard mit
    if (groups.length) $('.fp-edit', form).hidden = !hs.some(h => { const hf = typedFriend(h); return !(hf && picked().includes(hf.id)); });
    const names = targets(), n = names.length;
    inv.disabled = !n;
    inv.textContent = n > 1 ? T('{n} Personen einladen', { n }) : n === 1 ? T('{n} einladen', { n: names[0] }) : T('Einladen');
    if ($('.m-error', form).dataset.ask) { err(''); delete $('.m-error', form).dataset.ask; }
  };
  // Dieselbe Person steht vielleicht in mehreren Kategorien: überall gleich an- oder abhaken
  const setP = (fid, on) => form.querySelectorAll(`[data-fid="${fid}"]`).forEach(p => { p.checked = on; });
  form.querySelectorAll('[data-cat]').forEach(c => c.addEventListener('change', () => { form.querySelectorAll(`[data-g="${c.dataset.cat}"]`).forEach(p => setP(p.dataset.fid, c.checked)); refresh(); }));
  form.querySelectorAll('[data-fid]').forEach(p => p.addEventListener('change', () => { setP(p.dataset.fid, p.checked); refresh(); }));
  form.querySelectorAll('.fp-tog').forEach(b => b.addEventListener('click', () => { const o = b.getAttribute('aria-expanded') !== 'true'; b.setAttribute('aria-expanded', o); $(`#${b.getAttribute('aria-controls')}`, form).hidden = !o; }));
  // Tippt man die ID eines Freundes, bekommt er sein Häkchen (und verliert es wieder, wenn sich der Text ändert)
  form.handle.addEventListener('input', () => {
    const now = new Set(splitIds(form.handle.value).map(h => typedFriend(h)?.id).filter(Boolean));
    for (const f of autoTicked) if (!now.has(f)) { setP(f, false); autoTicked.delete(f); }
    for (const f of now) if (form.querySelector(`[data-fid="${f}"]`) && !picked().includes(f)) { setP(f, true); autoTicked.add(f); }
    refresh();
  });
  refresh();
  if (opt.note) err(opt.note);
  $('#sh-title', modalLayer).focus();
  form.querySelectorAll('[data-member]').forEach(c => c.addEventListener('change', async () => {
    try { await sbRpc(pid, 'set_member', { p_share: sid, p_user: c.dataset.member, p_can_edit: c.checked }); toast(c.checked ? 'Darf jetzt mitändern' : 'Darf jetzt nur ansehen'); cloudSoon(300); }
    catch (e) { c.checked = !c.checked; err(e.message); }
  }));
  form.querySelectorAll('[data-remove]').forEach(b => b.addEventListener('click', async () => {
    const m = members.find(x => x.uid === b.dataset.remove);
    closeModal();
    const ok = await confirmDialog({ title: T('{n} ausladen?', { n: mname(m) }), text: T('„{t}“ verschwindet dann aus dem Kalender von {n}.', { t: sub.note.title, n: mname(m) }), ok: 'Ausladen' });
    if (!ok) return shareDialog(id);
    // Erst nach der Rückgängig-Zeit wirklich ausladen
    toast(T('{n} wird ausgeladen', { n: mname(m) }), () => {}, async () => {
      try { await sbRpc(pid, 'remove_member', { p_share: sid, p_user: m.uid }); }
      catch (e) { toast(T('{n} ließ sich nicht ausladen: {e}', { n: mname(m), e: e.message })); return; }
      await sharesSync(pid).catch(() => {});
    });
  }));
  form.addEventListener('submit', async ev => {
    ev.preventDefault();
    const ids = picked();
    // Ist eine getippte ID schon angehakt, laden wir die Person wie einen Freund ein, also nur einmal
    const hs = splitIds(form.handle.value).filter(h => { const hf = typedFriend(h); return !(hf && ids.includes(hf.id)); });
    if (hs.length > ID_MAX) return err(T('Höchstens {n} IDs auf einmal.', { n: ID_MAX }));
    if (!hs.length && !ids.length) return err(groups.length ? 'Setz ein Häkchen oder gib eine öffentliche ID ein.' : 'Gib die öffentliche ID der Person ein.');
    if (hs.some(h => hnorm(h) === hnorm(acct(pid).handle))) return err('Das ist deine eigene öffentliche ID.');
    const hm = members.find(m => hs.some(h => hnorm(m.handle) === hnorm(h)) && (m.status === 'pending' || m.status === 'accepted'));
    if (hm) return err(T('{n} ist schon eingeladen.', { n: mname(hm) }));
    if (!navigator.onLine) return err('Zum Einladen brauchst du Internet.');
    // Viele auf einmal: einmal nachfragen, damit kein falsches Kategorie-Häkchen alle einlädt
    const names = targets();
    if (names.length >= 10 && !confirmed) {
      err(T('Wirklich {n} Personen einladen? {list}', { n: names.length, list: names.join(', ') }));
      $('.m-error', form).dataset.ask = '1';
      inv.textContent = T('Ja, {n} Personen einladen', { n: names.length });
      confirmed = true;
      return;
    }
    err('Wird eingeladen …');
    inv.disabled = true;
    try {
      const done = [], failed = [], blk = [];
      let rate = false;
      // Mehrere IDs: erst alle nachsehen. Ist eine falsch, wird noch niemand eingeladen.
      if (hs.length > 1) for (const h of hs) {
        const r = await sbRpc(pid, 'find_person', { p_handle: h });
        if (r?.error) { inv.disabled = false; return err(r.error === 'rate' ? 'Du hast in kurzer Zeit sehr viele IDs gesucht. Versuch es in einer Stunde wieder.' : r.error === 'self' ? 'Das ist deine eigene öffentliche ID.' : T('Niemand hat die öffentliche ID „{h}“.', { h })); }
      }
      const shareId = await ensureShare(pid, sub);
      const addFriends = form.addfriend.checked && !$('.fp-add', form).hidden;
      for (const h of hs) {
        const r = await sbRpc(pid, 'invite', { p_share: shareId, p_handle: h, p_can_edit: form.edit.checked });
        if (r?.error === 'not_found') { inv.disabled = false; return err(T('Niemand hat die öffentliche ID „{h}“.', { h })); }
        if (r?.error === 'self') { inv.disabled = false; return err('Das ist deine eigene öffentliche ID.'); }
        if (r?.error === 'rate') { inv.disabled = false; return err('Du hast in kurzer Zeit sehr viele IDs gesucht. Versuch es in einer Stunde wieder.'); }
        if (r?.error === 'blocked') { inv.disabled = false; return err(T('Du hast {n} gesperrt. Entsperren kannst du im Profilmenü unter „Gesperrte Personen“.', { n: r.name || r.handle })); }
        if (r?.error) { inv.disabled = false; return err('Die Einladung hat nicht geklappt.'); }
        done.push(mname({ uid: r.uid, name: r.name, handle: r.handle }));
        if (ids.includes(r.uid)) ids.splice(ids.indexOf(r.uid), 1);
        if (addFriends && r.uid && !friendById(r.uid) && friendList().length < FRIENDS_MAX) await saveFriend({ id: r.uid, handle: r.handle, name: r.name, cats: [], edit: form.edit.checked });
      }
      for (const fid of ids) {
        const f = friendById(fid);
        const r = await sbRpc(pid, 'invite_user', { p_share: shareId, p_user: fid, p_can_edit: !!f?.edit }).catch(() => null);
        if (r?.error === 'rate') rate = true;
        if (r && !r.error) done.push(f ? fname(f) : r.name || r.handle); else (r?.error === 'blocked' ? blk : failed).push(f ? fname(f) : fid);
      }
      await sharesSync(pid).catch(() => {});
      closeModal();
      // Wer nicht eingeladen wurde, bleibt im Dialog sichtbar, nicht nur kurz als Meldung
      if (failed.length || blk.length) return shareDialog(id, { note: [failed.length ? T(rate ? 'Nicht eingeladen: {n}. Du hast in kurzer Zeit sehr viele Einladungen verschickt. Versuch es in einer Stunde wieder.' : 'Nicht eingeladen: {n}. Versuch es noch einmal.', { n: failed.join(', ') }) : '', blk.length ? T('Du hast {n} gesperrt. Entsperren kannst du im Profilmenü unter „Gesperrte Personen“.', { n: blk.join(', ') }) : ''].filter(Boolean).join(' ') });
      toast(done.length === 1 ? T('{n} ist eingeladen', { n: done[0] }) : T('{n} Personen sind eingeladen', { n: done.length }));
      shareDialog(id);
    } catch (e) { inv.disabled = false; err(e.message); }
  });
}

// Legt den geteilten Termin auf dem Server an (beim ersten Einladen)
async function ensureShare(pid, sub) {
  const holder = sub.kind === 'series' ? sub.note : sub.entry;
  if (holder.share?.id) return holder.share.id;
  const id = uid();
  // Eine Notiz teilt ihren Text mit (z. B. eine Packliste). Gilt für neu geteilte, bestehende bleiben, wie sie sind.
  const text = sub.kind === 'series' && typeOf(sub.note) === 'note';
  const data = shareData(sub.kind, { note: text ? { ...sub.note, share: { text: true } } : sub.note, entry: sub.entry });
  const r = await sbRpc(pid, 'create_share', { p_id: id, p_kind: sub.kind, p_data: data });
  if (r?.error) throw new CloudError(T('Die Einladung hat nicht geklappt.'), 409);
  holder.share = { id, kind: sub.kind, ...(text ? { text: true } : {}) };
  await DB.put(sub.kind === 'series' ? 'notes' : 'entries', holder);
  const st = shareState(pid);
  st[id] = { rev: r.rev || 1, base: data, ids: [sub.note.id, sub.entry?.id].filter(Boolean) };
  setShareState(pid, st);
  return id;
}

function sharedInfo(sub) {
  const sh = sub.note.shared;
  openModal(`
    <h2 class="m-title">${T('Geteilter Termin')}</h2>
    <p class="m-text">${esc(subjectText(sub))}</p>
    <p class="help">${T(sh.edit ? '{n} hat dich eingeladen. Du darfst den Termin mitändern. Abhaken, eigene Notizen, Fotos und Sprachmemos bleiben bei dir.' : '{n} hat dich eingeladen. Ändern kann nur {n}. Abhaken, eigene Notizen, Fotos und Sprachmemos bleiben bei dir.', { n: esc(sh.owner || '') })}${sub.kind === 'series' && sh.edit ? ` ${T('Verschiebst du nur einen einzelnen Termin oder lässt ihn ausfallen, gilt das nur bei dir.')}` : ''}</p>
    <div class="m-actions">
      <button class="btn danger" data-action="share-leave" data-id="${esc(sub.note.id)}">${T('Austreten')}</button>
      <button class="btn primary" data-action="close-modal">${T('Fertig')}</button>
    </div>
    <button type="button" class="link-btn share-block">${T('{n} sperren', { n: esc(sh.owner || '') })}</button>`);
  $('.share-block', modalLayer).addEventListener('click', () => blockOwner(sh.id, sh.owner || '', () => sharedInfo(sub)));
}

// Austreten = die Kopie löschen. Der Abgleich meldet das nach der Rückgängig-Zeit dem Server.
async function shareLeave(noteId) {
  closeModal();
  const n = noteById(noteId);
  if (!n?.shared) return;
  const ok = await confirmDialog({ title: T('„{n}“ verlassen?', { n: n.title }), text: T('Der Termin verschwindet aus deinem Kalender, und du bekommst keine Änderungen von {o} mehr.', { o: n.shared.owner || '' }), ok: 'Austreten' });
  if (!ok) return;
  const es = S.entries.filter(e => e.noteId === noteId);
  await DB.del('notes', noteId);
  await DB.bulk('entries', { del: es.map(e => e.id) });
  S.notes = S.notes.filter(x => x.id !== noteId);
  S.entries = S.entries.filter(e => e.noteId !== noteId);
  refreshAll();
  toast(T('„{n}“ verlassen', { n: n.title }), async () => {
    await DB.put('notes', n);
    await DB.bulk('entries', { put: es });
    S.notes.push(n);
    S.entries.push(...es);
    refreshAll();
  });
  setTimeout(() => cloudSoon(1000), 62000);
}

// Ändern bei einem geteilten Termin ohne Recht: Hinweis statt Bearbeiten. Gibt true zurück, wenn gesperrt.
function sharedLocked(n, field) {
  const sh = n?.shared;
  if (!sh) return false;
  if (!sh.edit) { toast(T('Diesen Termin kann nur {n} ändern.', { n: sh.owner || '' })); return true; }
  if (field === 'title' && sh.kind === 'entry') { toast(T('Den Namen kann nur {n} ändern.', { n: sh.owner || '' })); return true; }
  return false;
}

/* ---------- Glocke ---------- */

const bellKey = pid => `hk.bell.${pid}`;
function addNotices(pid, list) {
  const b = store.get(bellKey(pid), { seen: 0, items: [], keys: [] });
  // Beim ersten Abgleich nach dem Einrichten (z. B. neues Gerät) sind alte Antworten schon bekannt
  if (!b.started) { b.started = true; b.seen = Date.now(); b.items = list.slice().sort((x, y) => y.at - x.at).slice(0, 30); b.keys = list.map(n => n.key); store.set(bellKey(pid), b); return; }
  if (!list.length) return;
  const known = new Set(b.keys || []);
  for (const n of list) if (!known.has(n.key)) { b.items.unshift(n); known.add(n.key); }
  b.items = b.items.sort((x, y) => y.at - x.at).slice(0, 30);
  b.keys = [...known].slice(-300);
  store.set(bellKey(pid), b);
}

function pendingInvites(pid = S.profile?.id) {
  if (SH.pid === pid) return SH.member.filter(s => s.status === 'pending' && !s.deleted);
  return store.get(`hk.bell.cache.${pid}`, { member: [] }).member;
}

function bellCount(pid = S.profile?.id) {
  if (!acct(pid)) return 0;
  const b = store.get(bellKey(pid), { seen: 0, items: [] });
  return pendingInvites(pid).length + (typeof gmInviteList === 'function' ? gmInviteList(pid).length : 0) + b.items.filter(n => n.at > b.seen).length;
}

function bellHTML() {
  if (!S.profile || !acct(S.profile.id)) return '';
  const n = bellCount();
  return `<button class="bell-btn" data-action="bell" aria-label="${n ? T('Benachrichtigungen, {n} neu', { n }) : T('Benachrichtigungen')}">${ICON.bell}${n ? `<b class="bell-n" aria-hidden="true">${n > 9 ? '9+' : n}</b>` : ''}</button>`;
}

function updateBell() {
  if (S.screen !== 'app') return;
  const el = $('.bell-btn'), html = bellHTML();
  // Ist das Konto erst nach dem Aufbau der Seite bereit, fehlt die Glocke noch: dann vor dem Profilbild einsetzen
  if (el) el.outerHTML = html || '';
  else if (html) $('.topbar .avatar-btn')?.insertAdjacentHTML('beforebegin', html);
}

const NOTICE_TXT = {
  accepted: '{w} hat „{t}“ angenommen.',
  declined: '{w} hat „{t}“ abgelehnt.',
  left: '{w} ist aus „{t}“ ausgetreten.',
  deleted: '{w} hat „{t}“ abgesagt.',
  removed: '{w} hat dich aus „{t}“ ausgeladen.',
  gpost: '{w} hat einen Beitrag zu „{t}“ hinzugefügt ({d}).',
  gposts: '{w} hat {n} Beiträge zu „{t}“ hinzugefügt ({d}).',
  gremoved: '{w} hat dich aus der Gruppe „{t}“ entfernt.',
  gdeleted: '{w} hat die Gruppe „{t}“ gelöscht.',
  gjoined: '{w} ist der Gruppe „{t}“ beigetreten.',
  mcp1: 'Claude hat „{t}“ eingetragen.',
  mcp: 'Claude hat {n} Einträge hinzugefügt, darunter „{t}“.',
};
const noticeText = n => T(NOTICE_TXT[n.kind === 'gposts' && n.n === 1 ? 'gpost' : n.kind] || '', { w: n.who || '', t: n.title || '', n: n.n || 0, d: n.day ? fmtShort(n.day) : '' });

function inviteWhen(s) {
  const d = s.data || {};
  if (s.kind === 'series') return d.recur ? recurText(d.recur) : '';
  if (!d.date) return '';
  if (d.end && d.end > d.date) return fmtSpan(d);
  const t = validTime(d.time);
  return `${fmt(d.date, { weekday: 'short' })} ${fmtShort(d.date)}${t ? `, ${fmtTime(t)}` : ''}`;
}

async function bellDialog() {
  const pid = S.profile.id;
  const b = store.get(bellKey(pid), { seen: 0, items: [] });
  const seenBefore = b.seen;
  store.set(bellKey(pid), { ...b, seen: Date.now() });
  // Zwei Bereiche: offene Einladungen und sonstige Benachrichtigungen (Platz für weitere Arten später)
  const ginv = () => (typeof gmInviteList === 'function' ? gmInviteList(pid) : []);
  let tab = pendingInvites(pid).length || ginv().length || !b.items.some(n => n.at > seenBefore) ? 'inv' : 'news';
  const render = () => {
    const inv = pendingInvites(pid), gi = ginv();
    const items = store.get(bellKey(pid), { items: [] }).items;
    const fresh = items.filter(n => n.at > seenBefore).length;
    const tabBtn = (k, label, n) => `<button type="button" data-bell-tab="${k}" aria-pressed="${tab === k}">${T(label)}${n ? ` <b class="bell-tn">${n}</b>` : ''}</button>`;
    return `
      <div class="menu bell-menu">
        <h2 class="m-title">${T('Mitteilungen')}</h2>
        <div class="seg sm bell-tabs">${tabBtn('inv', 'Einladungen', inv.length + gi.length)}${tabBtn('news', 'Benachrichtigungen', fresh)}</div>
        <section class="bell-sec" data-sec="inv" ${tab === 'inv' ? '' : 'hidden'}>
        ${inv.length ? `<ul class="bell-list">${inv.map(s => `
          <li class="bell-inv">
            <p><b>${esc(s.owner_name || s.owner_handle)}</b> ${T('lädt dich ein:')} „${esc(s.data?.title || '')}“</p>
            <small>${esc(inviteWhen(s))}${s.can_edit ? ` · ${T('du darfst mitändern')}` : ''}</small>
            <div class="bell-act">
              <button class="btn soft sm" data-block="${s.id}" data-owner="${esc(s.owner_name || s.owner_handle)}">${T('Sperren')}</button>
              <button class="btn soft sm" data-answer="0" data-id="${s.id}">${T('Ablehnen')}</button>
              <button class="btn primary sm" data-answer="1" data-id="${s.id}">${T('Annehmen')}</button>
            </div>
          </li>`).join('')}</ul>` : ''}
        ${gi.length ? `<ul class="bell-list">${gi.map(g => `
          <li class="bell-inv">
            <p><b>${esc(g.owner_name || '')}</b> ${T('lädt dich in die Gruppe ein:')} „${esc(g.emoji ? `${g.emoji} ${g.name}` : g.name)}“</p>
            <small>${T('Gemeinsames Tagebuch und Seiten')} · ${T(g.e2e ? 'Ende-zu-Ende-verschlüsselt' : 'nicht Ende-zu-Ende-verschlüsselt')}</small>
            <div class="bell-act">
              <button class="btn soft sm" data-gblock="${esc(g.owner)}" data-owner="${esc(g.owner_name || '')}">${T('Sperren')}</button>
              <button class="btn soft sm" data-ganswer="0" data-id="${g.id}">${T('Ablehnen')}</button>
              <button class="btn primary sm" data-ganswer="1" data-id="${g.id}">${T('Annehmen')}</button>
            </div>
          </li>`).join('')}</ul>` : ''}
        ${inv.length || gi.length ? '' : `<p class="help">${T('Keine offenen Einladungen.')}</p>`}
        </section>
        <section class="bell-sec" data-sec="news" ${tab === 'news' ? '' : 'hidden'}>
        ${items.length ? `<ul class="bell-list">${items.map(n => `
          <li class="bell-news ${n.at > seenBefore ? 'new' : ''}">${n.gid ? `<button type="button" class="bell-go" data-gopen="${n.gid}" data-day="${n.day || ''}">` : ''}<p>${esc(noticeText(n))}</p><small>${new Date(n.at).toLocaleString(LOC(), { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' })}</small>${n.gid ? '</button>' : ''}</li>`).join('')}</ul>` : `<p class="help">${T('Noch keine Benachrichtigungen. Hier erscheint z. B., wenn jemand deine Einladung annimmt.')}</p>`}
        </section>
        <button class="btn soft wide" data-action="close-modal">${T('Schließen')}</button>
      </div>`;
  };
  const wire = () => {
    modalLayer.querySelectorAll('[data-bell-tab]').forEach(btn => btn.addEventListener('click', () => {
      tab = btn.dataset.bellTab;
      modalLayer.querySelectorAll('[data-bell-tab]').forEach(x => x.setAttribute('aria-pressed', String(x === btn)));
      modalLayer.querySelectorAll('.bell-sec').forEach(s => { s.hidden = s.dataset.sec !== tab; });
    }));
    modalLayer.querySelectorAll('[data-answer]').forEach(btn => btn.addEventListener('click', () => answerInvite(btn.dataset.id, btn.dataset.answer === '1')));
    modalLayer.querySelectorAll('[data-ganswer]').forEach(btn => btn.addEventListener('click', () => { closeModal(); gmAnswer(btn.dataset.id, btn.dataset.ganswer === '1'); }));
    modalLayer.querySelectorAll('[data-gopen]').forEach(btn => btn.addEventListener('click', () => { closeModal(); gmOpenFromBell(btn.dataset.gopen, btn.dataset.day); }));
    modalLayer.querySelectorAll('[data-block]').forEach(btn => btn.addEventListener('click', () => blockOwner(btn.dataset.block, btn.dataset.owner)));
    modalLayer.querySelectorAll('[data-gblock]').forEach(btn => btn.addEventListener('click', () => blockOwner(null, btn.dataset.owner, null, btn.dataset.gblock)));
  };
  openModal(render());
  wire();
  updateBell();
  if (navigator.onLine) Promise.all([sharesSync(pid), typeof gmSync === 'function' ? gmSync(pid) : null]).then(() => { if ($('.bell-menu')) { openModal(render()); wire(); } }).catch(() => {});
}

async function answerInvite(sid, accept) {
  const pid = S.profile.id;
  const s = pendingInvites(pid).find(x => x.id === sid);
  if (!s) return;
  if (!navigator.onLine) { toast('Zum Antworten brauchst du Internet.'); return; }
  try { await sbRpc(pid, 'respond', { p_share: sid, p_accept: accept }); } catch (e) { toast(e.message); return; }
  closeModal();
  await sharesSync(pid).catch(() => {});
  if (accept) toast(T('„{t}“ steht jetzt in deinem Kalender', { t: s.data?.title || '' }));
  else toast(T('Einladung zu „{t}“ abgelehnt', { t: s.data?.title || '' }), async () => {
    await sbRpc(pid, 'respond', { p_share: sid, p_accept: null });
    await sharesSync(pid).catch(() => {});
  });
}

/* ---------- Sperren ---------- */
// Wer gesperrt ist, kann mich nicht mehr finden und nicht mehr einladen. Ich verlasse seine Termine.
// Gesperrt wird erst nach der Rückgängig-Zeit.
async function blockOwner(sid, owner, back, user = null) {
  const pid = S.profile.id;
  closeModal();
  if (!navigator.onLine) { toast('Zum Sperren brauchst du Internet.'); return; }
  const ok = await confirmDialog({ title: T('{n} sperren?', { n: owner }), text: T('Du verlässt alle Termine von {n}. {n} kann dich dann nicht mehr finden und nicht mehr einladen und sieht nur, dass du ausgetreten bist. Offene Gruppen-Einladungen zwischen euch verschwinden; Gruppen, in denen ihr beide schon seid, bleiben. Entsperren kannst du im Profilmenü unter „Gesperrte Personen“.', { n: owner }), ok: 'Sperren' });
  if (!ok) { back?.(); return; }
  toast(T('{n} wird gesperrt', { n: owner }), () => {}, async () => {
    try { const r = user ? await sbRpc(pid, 'block_user', { p_user: user }) : await sbRpc(pid, 'block_share_owner', { p_share: sid }); if (r?.error) throw new Error(r.error); }
    catch { toast(T('{n} ließ sich nicht sperren. Versuch es noch einmal.', { n: owner })); return; }
    await sharesSync(pid).catch(() => {});
    if (user) await gmSync(pid).catch(() => {});
    toast(T('{n} ist gesperrt', { n: owner }));
  });
}

async function blockedPage() {
  const pid = S.profile.id;
  closeModal();
  if (!navigator.onLine) { toast('Dafür brauchst du Internet.'); return; }
  let list;
  try { list = await sbRpc(pid, 'my_blocks', {}); } catch (e) { toast(e.message); return; }
  openModal(`
    <h2 class="m-title" id="bl-title">${T('Gesperrte Personen')}</h2>
    <p class="m-text">${T('Gesperrte Personen können dich nicht finden und nicht zu Terminen einladen. Sperren kannst du jemanden in einer Einladung oder in einem geteilten Termin.')}</p>
    ${list?.length ? `<ul class="share-list">${list.map(b => `
      <li class="share-m"><span class="share-who"><b>${esc(b.name || b.handle)}</b><small>${esc(b.handle)}</small></span><button type="button" class="btn soft sm" data-unblock="${b.uid}">${T('Entsperren')}</button></li>`).join('')}</ul>` : `<p class="help">${T('Du hast niemanden gesperrt.')}</p>`}
    <div class="m-actions"><button class="btn primary" data-action="profile-menu" data-esc>${T('Fertig')}</button></div>`, { label: 'bl-title' });
  modalLayer.querySelectorAll('[data-unblock]').forEach(btn => btn.addEventListener('click', async () => {
    const b = list.find(x => x.uid === btn.dataset.unblock), n = b.name || b.handle;
    try { await sbRpc(pid, 'unblock_user', { p_user: b.uid }); } catch (e) { toast(e.message); return; }
    blockedPage();
    toast(T('{n} ist entsperrt', { n }), async () => { await sbRpc(pid, 'block_user', { p_user: b.uid }).catch(() => {}); if ($('#bl-title', modalLayer)) blockedPage(); });
  }));
}

/* ---------- Freunde: Adressbuch mit Kategorien ---------- */
// Eine Liste wie die Kontakte im Telefon: Wer eingetragen ist, erfährt davon nichts. Gespeichert im Profil, abgeglichen wie die Vorlagen.
// Die drei Start-Kategorien haben feste IDs, damit sie auf allen Geräten dieselben sind
const FCAT_START = [['fam', 'Familie', 'koralle'], ['fri', 'Freunde', 'salbei'], ['work', 'Arbeitskollegen', 'petrol']];
const FRIENDS_MAX = 300, FCAT_MAX = 20;
const fcatAll = () => mergeFcats(FCAT_START.map(([id, name, color]) => ({ id, name, color, updatedAt: 1 })), S.profile?.fcats);
const fcatList = () => fcatAll().filter(c => !c.del);
const fcatById = id => fcatList().find(c => c.id === id) || null;
const friendList = () => (S.profile?.friends || []).filter(f => !f.del).sort((a, b) => fname(a).localeCompare(fname(b), 'de'));
const friendById = id => friendList().find(f => f.id === id) || null;
const fname = f => f.nick || f.name || f.handle;
const fcatName = c => T(c.name);
// Personen einer Kategorie; null = ohne Kategorie
const friendsIn = cid => friendList().filter(f => (cid ? f.cats.includes(cid) : !f.cats.some(c => fcatById(c))));

async function putFriends(change, { key = 'friends', merge = mergeFriends } = {}) {
  const p = (await DB.get('profiles', S.profile.id)) || S.profile;
  const list = merge(p[key], S.profile[key]);
  change(list);
  S.profile[key] = list;
  await DB.put('profiles', S.profile);
  cloudSoon(500);
}
const saveFriend = f => putFriends(list => { const i = list.findIndex(x => x.id === f.id); const v = cleanFriend({ ...f, updatedAt: Date.now() }); if (i < 0) list.push(v); else list[i] = v; });
const saveFcat = c => putFriends(list => { const i = list.findIndex(x => x.id === c.id); const v = cleanFcat({ ...c, updatedAt: Date.now() }); if (i < 0) list.push(v); else list[i] = v; }, { key: 'fcats', merge: (a, b) => mergeFcats(fcatAll(), mergeFcats(a, b)) });

// Hält ID, Namen und Farbe aktuell und übernimmt einmalig die zuletzt Eingeladenen. Nie länger als 3 Sekunden.
const FR_GONE = new Set();
const frSynced = {};
async function friendsSync(pid, force = false) {
  if (!acct(pid) || !navigator.onLine) return;
  // Höchstens einmal pro Minute: Beim Hin und Her zwischen den Fenstern soll nichts warten
  if (!force && Date.now() - (frSynced[pid] || 0) < 60000) return;
  frSynced[pid] = Date.now();
  const work = (async () => {
    const mk = `hk.frMig.${pid}`;
    if (!store.get(mk, false)) {
      for (const c of store.get(contactsKey(pid), [])) {
        const r = await sbRpc(pid, 'find_person', { p_handle: c.handle }).catch(() => null);
        if (r?.uid && !friendById(r.uid)) await saveFriend({ id: r.uid, handle: r.handle, name: r.name, color: r.color, cats: [], edit: false });
      }
      store.set(mk, true);
    }
    const ids = friendList().map(f => f.id);
    if (!ids.length) return;
    const info = await sbRpc(pid, 'people_info', { p_ids: ids });
    // Wer nicht mehr zurückkommt, hat sein Konto gelöscht (nur gerätelokal, nichts wird gelöscht)
    if (Array.isArray(info) && ids.length <= FRIENDS_MAX) { const back = new Set(info.map(i => i.uid)); FR_GONE.clear(); ids.filter(x => !back.has(x)).forEach(x => FR_GONE.add(x)); }
    const changed = (info || []).filter(i => { const f = friendById(i.uid); return f && (f.handle !== i.handle || f.name !== i.name || f.color !== (COLORS.some(c => c[0] === i.color) ? i.color : '')); });
    // Ohne neuen Zeitstempel: Das ist kein Bearbeiten, jedes Gerät holt es sich selbst
    if (changed.length) await putFriends(list => { for (const i of changed) { const f = list.find(x => x.id === i.uid); if (f) Object.assign(f, cleanFriend({ ...f, handle: i.handle, name: i.name, color: i.color })); } });
  })();
  await Promise.race([work.catch(e => console.warn(e)), new Promise(r => setTimeout(r, 3000))]);
}

function friendRow(f) {
  const cats = f.cats.map(fcatById).filter(Boolean);
  const sub = [f.nick && f.name && f.nick !== f.name ? f.name : '', FR_GONE.has(f.id) ? T('Konto gelöscht') : f.handle, f.edit ? T('darf ändern') : ''].filter(Boolean).join(' · ');
  const label = [fname(f), sub, cats.length ? cats.map(fcatName).join(', ') : T('Ohne Kategorie')].join(', ');
  return `<button class="fr-row" data-action="friend-edit" data-id="${f.id}" data-q="${esc((fname(f) + ' ' + f.name + ' ' + f.handle).toLowerCase())}" aria-label="${esc(T('{n} bearbeiten', { n: label }))}">
    <span class="fr-av" aria-hidden="true" style="--c:${f.color ? colorOf(f.color) : 'var(--muted)'}">${esc(fname(f).slice(0, 1).toUpperCase())}</span>
    <span class="fr-tx"><b>${esc(fname(f))}</b><small>${esc(sub)}</small></span>
    ${cats.length ? `<span class="fr-dots" aria-hidden="true">${cats.map(c => `<i style="--c:${colorOf(c.color)}"></i>`).join('')}</span>` : ''}
  </button>`;
}

let frFilter = 'all', frFrom = ''; // frFrom: von wo die Freunde geöffnet wurden (gm = Gemeinsam)
// Freunde: im Reiter „Gemeinsam“ als eigener Bereich (Gruppen | Freunde), aus dem Profilmenü weiter als Fenster
const frInline = () => frFrom === 'gm' && S.view === 'shared';
function friendsBodyHTML() {
  const all = friendList(), none = friendsIn(null).length;
  if (frFilter !== 'all' && !(frFilter === 'none' && none) && !fcatById(frFilter)) frFilter = 'all';
  // Jede Person nur einmal (A–Z), die Kategorien filtern
  const chips = [['all', T('Alle'), all.length, ''], ...fcatList().map(c => [c.id, fcatName(c), friendsIn(c.id).length, colorOf(c.color)]).filter(([k, , n]) => n || frFilter === k), ...(none ? [['none', T('Ohne Kategorie'), none, '']] : [])];
  return `
    <p class="m-text">${T('Trag Personen mit ihrer öffentlichen ID ein. Beim Teilen setzt du dann nur noch Häkchen. Wer eingetragen ist, merkt davon nichts, und deine Kategorien sieht nur du.')}</p>
    <div class="plus-list">
      <button class="plus-item" data-action="friend-add"><span class="pi-ic">${ICON.plus}</span><span class="pi-tx"><b>${T('Freund hinzufügen')}</b><small>${T('Mit der öffentlichen ID')}</small></span></button>
    </div>
    ${all.length ? `<div class="fr-chips" role="group" aria-label="${T('Nach Kategorie filtern')}">${chips.map(([k, n, c, col]) => `<button type="button" class="fr-chip" data-f="${k}" aria-pressed="${frFilter === k}">${col ? `<i style="--c:${col}"></i>` : ''}<span>${esc(n)}</span><small>${c}</small></button>`).join('')}</div>` : ''}
    ${all.length > 8 ? `<label class="field fr-search"><span class="sr">${T('Suchen')}</span><input type="search" placeholder="${T('Name oder ID suchen')}" autocomplete="off"></label>` : ''}
    <div class="fr-list">${all.map(friendRow).join('')}</div>
    <p class="fr-empty" hidden></p>`;
}
// Filter und Suche in der Liste (im Fenster oder im Reiter)
function friendsBind(root) {
  const all = friendList();
  const q = $('.fr-search input', root);
  const apply = () => {
    const v = (q?.value || '').trim().toLowerCase();
    let n = 0;
    root.querySelectorAll('.fr-row').forEach(r => {
      const f = friendById(r.dataset.id);
      const inF = frFilter === 'all' || (frFilter === 'none' ? !f.cats.some(c => fcatById(c)) : f.cats.includes(frFilter));
      const hit = inF && (!v || r.dataset.q.includes(v));
      r.hidden = !hit;
      if (hit) n++;
    });
    const e = $('.fr-empty', root);
    if (!e) return;
    e.hidden = n > 0;
    e.textContent = T(!all.length ? 'Noch niemand in deiner Liste.' : v ? 'Niemand gefunden.' : 'In dieser Kategorie ist noch niemand. Personen fügst du unter „Kategorien“ hinzu.');
  };
  root.querySelectorAll('.fr-chip').forEach(b => b.addEventListener('click', () => {
    frFilter = b.dataset.f;
    root.querySelectorAll('.fr-chip').forEach(x => x.setAttribute('aria-pressed', x === b));
    apply();
  }));
  q?.addEventListener('input', apply);
  apply();
}

async function friendsPage() {
  const pid = S.profile.id;
  closeModal();
  if (!acct(pid)) {
    const go = await confirmDialog({ title: 'Für Freunde brauchst du ein Konto', text: 'Freunde fügst du mit ihrer öffentlichen ID hinzu und lädst sie dann zu Terminen ein. Dafür brauchst du ein Konto. Deine Daten von diesem Gerät kommen mit.', ok: 'Konto einrichten', cancel: 'Später', danger: false });
    if (go) acctSetupDialog();
    return;
  }
  // Im Reiter „Gemeinsam“: den Bereich Freunde zeigen statt eines Fensters
  if (frInline()) { GM.sec = 'friends'; store.set('hk.gmSec', 'friends'); await renderGm($('#view')); return; }
  await friendsSync(pid);
  openModal(`
    <h2 class="m-title" id="fr-title">${T('Freunde')}</h2>
    ${friendsBodyHTML()}
    <div class="m-actions"><button class="btn soft" data-action="fcat-manage">${T('Kategorien')}</button><button class="btn primary" data-action="profile-menu" data-esc>${T('Fertig')}</button></div>`, { label: 'fr-title' });
  friendsBind(modalLayer);
}

// Kategorien und „Darf ändern“ für eine Person (beim Hinzufügen und beim Bearbeiten gleich)
const friendFields = (f, found) => `
  <div class="field"><label for="fr-nick">${T('Eigener Name')}</label><input id="fr-nick" name="nick" maxlength="40" autocomplete="off" value="${esc(f?.nick || '')}" placeholder="${esc(found.name || found.handle)}" aria-describedby="fr-nick-h"><small class="help" id="fr-nick-h">${T('Höchstens {n} Zeichen.', { n: 40 })}</small></div>
  <fieldset class="field fr-cats"><legend>${T('Kategorien')}</legend>${fcatList().map(c => `
    <label class="fr-cat"><input type="checkbox" name="cats" value="${c.id}" ${f?.cats.includes(c.id) ? 'checked' : ''}><i style="--c:${colorOf(c.color)}"></i><span>${esc(fcatName(c))}</span></label>`).join('')}
  </fieldset>
  <label class="check-row"><input type="checkbox" name="edit" ${f?.edit ? 'checked' : ''}><span><b>${T('Darf ändern')}</b><small>${T('Wenn du diese Person einlädst, darf sie den Termin mit dir ändern.')}</small></span></label>
  <p class="help">${T('Den eigenen Namen siehst nur du.')}</p>`;

async function friendAdd(prefill = '') {
  const pid = S.profile.id;
  closeModal();
  if (friendList().length >= FRIENDS_MAX) { toast(T('Mehr als {n} Freunde gehen nicht.', { n: FRIENDS_MAX })); return; }
  let found = null;
  const fd = await formDialog({
    title: 'Freund hinzufügen',
    body: `<div class="field"><label for="fr-id">${T('Öffentliche ID der Person')}</label><input id="fr-id" name="handle" maxlength="32" required autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="${T('z. B. K7MQ-49TX')}" value="${esc(prefill)}"></div>
      <p class="help">${T('Die ID steht bei der Person im Profilmenü unter „Öffentliche ID (zum Teilen)“.')}</p>`,
    ok: 'Weiter',
    // Fehler stehen direkt unter dem ID-Feld
    validate: async f => {
      const h = String(f.get('handle')).trim();
      const bad = msg => ({ field: 'handle', msg });
      if (h.toLowerCase() === acct(pid).handle.toLowerCase()) return bad('Das ist deine eigene öffentliche ID.');
      if (!navigator.onLine) return bad('Zum Prüfen der ID brauchst du Internet.');
      let r;
      try { r = await sbRpc(pid, 'find_person', { p_handle: h }); } catch (e) { return bad(e.message); }
      if (r?.error === 'self') return bad('Das ist deine eigene öffentliche ID.');
      if (r?.error === 'rate') return bad('Du hast in kurzer Zeit sehr viele IDs gesucht. Versuch es in einer Stunde wieder.');
      if (r?.error || !r?.uid) return bad(T('Niemand hat die öffentliche ID „{h}“. Die Person findet ihre ID in ihrem Profilmenü.', { h }));
      if (friendById(r.uid)) return bad(T('„{n}“ ist schon in deiner Liste.', { n: fname(friendById(r.uid)) }));
      const blocks = await sbRpc(pid, 'my_blocks', {}).catch(() => []);
      if ((blocks || []).some(b => b.uid === r.uid)) return bad(T('Du hast {n} gesperrt. Entsperren kannst du im Profilmenü unter „Gesperrte Personen“.', { n: r.name || r.handle }));
      found = r;
      return '';
    },
  });
  if (!fd || !found) return friendsPage();
  const fd2 = await formDialog({
    title: 'Freund hinzufügen',
    body: `<p class="m-text">${T('Die ID {h} gehört zu {n}.', { h: `<b>${esc(found.handle)}</b>`, n: `<b>${esc(found.name || found.handle)}</b>` })}</p>${friendFields(null, found)}`,
    ok: 'Hinzufügen',
  });
  if (!fd2) return friendsPage();
  await saveFriend({ id: found.uid, handle: found.handle, name: found.name, color: found.color, nick: String(fd2.get('nick') || ''), cats: fd2.getAll('cats'), edit: fd2.get('edit') === 'on' });
  toast(T('{n} ist jetzt in deiner Liste', { n: String(fd2.get('nick') || '').trim() || found.name || found.handle }));
  friendsPage();
}

async function friendEdit(id) {
  const f = friendById(id);
  if (!f) return;
  closeModal();
  let del = false;
  const ask = formDialog({
    title: fname(f),
    body: `<p class="m-text">${T('Öffentliche ID {h}', { h: `<b>${esc(f.handle)}</b>` })}${f.name ? ` · ${T('Name im Konto: {n}', { n: esc(f.name) })}` : ''}</p>${friendFields(f, f)}
      <button type="button" class="btn danger sm fr-del">${T('Aus der Liste entfernen')}</button>`,
    ok: 'Speichern',
  });
  $('.fr-del', modalLayer)?.addEventListener('click', () => { del = true; closeModal(); });
  const fd = await ask;
  if (del) {
    const ok = await confirmDialog({ title: T('{n} entfernen?', { n: fname(f) }), text: 'Die Person verschwindet aus deiner Liste. Termine, zu denen du sie schon eingeladen hast, bleiben geteilt.', ok: 'Entfernen' });
    if (!ok) return friendEdit(id);
    await putFriends(list => { const i = list.findIndex(x => x.id === id); if (i >= 0) list[i] = { id, del: true, updatedAt: Date.now() }; });
    friendsPage();
    toast(T('{n} entfernt', { n: fname(f) }), async () => { await saveFriend(f); if ((!modalLayer.hidden && $('#fr-title', modalLayer)) || (frInline() && GM.sec === 'friends')) friendsPage(); });
    return;
  }
  if (!fd) return friendsPage();
  await saveFriend({ ...f, nick: String(fd.get('nick') || ''), cats: [...fd.getAll('cats'), ...f.cats.filter(c => !fcatById(c))], edit: fd.get('edit') === 'on' });
  toast('Gespeichert');
  friendsPage();
}

function fcatManage() {
  const list = fcatList();
  openModal(`
    <h2 class="m-title" id="fc-title">${T('Kategorien')}</h2>
    <p class="m-text">${T('Eine Person kann in mehreren Kategorien sein. Beim Teilen wählt ein Häkchen an der Kategorie alle darin aus.')}</p>
    <div class="plus-list" role="group" aria-labelledby="fc-title">${list.map(c => `
      <button class="plus-item" data-action="fcat-edit" data-id="${c.id}"><span class="pi-ic fc-ic" style="--c:${colorOf(c.color)}"><i></i></span><span class="pi-tx"><b>${esc(fcatName(c))}</b><small>${T(friendsIn(c.id).length === 1 ? '1 Person' : '{n} Personen', { n: friendsIn(c.id).length })}</small></span></button>`).join('')}
      ${list.length < FCAT_MAX ? `<button class="plus-item" data-action="fcat-edit"><span class="pi-ic">${ICON.plus}</span><span class="pi-tx"><b>${T('Neue Kategorie')}</b></span></button>` : ''}
    </div>
    <div class="m-actions"><button class="btn primary" data-action="friends" data-esc>${T('Fertig')}</button></div>`, { label: 'fc-title' });
}

async function fcatEdit(id) {
  const c = id ? fcatById(id) : null;
  closeModal();
  let del = false;
  // Neue Kategorie: eine Farbe, die noch keine andere hat
  const freeColor = (COLORS.find(([k]) => !fcatList().some(x => x.color === k)) || COLORS[(fcatList().length + 3) % COLORS.length])[0];
  const ask = formDialog({
    title: c ? 'Kategorie ändern' : 'Neue Kategorie',
    body: `<div class="field"><label for="fc-name">${T('Name')}</label><input id="fc-name" name="name" maxlength="30" required autocomplete="off" value="${esc(c ? fcatName(c) : '')}" placeholder="${T('z. B. Sportverein')}" aria-describedby="fc-name-h"><small class="help" id="fc-name-h">${T('Höchstens {n} Zeichen.', { n: 30 })}</small></div>
      <fieldset class="field"><legend>${T('Farbe')}</legend>${swatches(c?.color || freeColor)}</fieldset>
      ${friendList().length ? `<fieldset class="field fc-members"><legend>${T('Personen')}</legend><div class="fc-mlist">${friendList().map(f => `
        <label class="fr-cat"><input type="checkbox" name="members" value="${f.id}" ${c && f.cats.includes(c.id) ? 'checked' : ''}><span>${esc(fname(f))}</span></label>`).join('')}</div></fieldset>` : ''}
      ${c ? `<button type="button" class="btn danger sm fc-del">${T('Kategorie löschen')}</button>` : ''}`,
    ok: c ? 'Speichern' : 'Anlegen',
    validate: f => { const k = String(f.get('name')).trim().toLowerCase(); const d = fcatList().find(x => x.id !== id && fcatName(x).toLowerCase() === k); return d ? T('Es gibt schon eine Kategorie „{n}“.', { n: fcatName(d) }) : ''; },
  });
  $('.fc-del', modalLayer)?.addEventListener('click', () => { del = true; closeModal(); });
  const fd = await ask;
  if (del && c) {
    const n = friendsIn(c.id).length;
    const ok = await confirmDialog({ title: T('„{n}“ löschen?', { n: fcatName(c) }), text: n ? T(n === 1 ? 'Die eine Person darin bleibt in deiner Liste.' : 'Die {n} Personen darin bleiben in deiner Liste.', { n }) : 'Die Kategorie ist leer.', ok: 'Löschen' });
    if (!ok) return fcatEdit(id);
    await putFriends(list => { const i = list.findIndex(x => x.id === c.id); const v = { id: c.id, del: true, updatedAt: Date.now() }; if (i < 0) list.push(v); else list[i] = v; }, { key: 'fcats', merge: (a, b) => mergeFcats(fcatAll(), mergeFcats(a, b)) });
    fcatManage();
    toast(T('„{n}“ gelöscht', { n: fcatName(c) }), async () => { await saveFcat(c); if (!modalLayer.hidden && $('#fc-title', modalLayer)) fcatManage(); });
    return;
  }
  if (!fd) return fcatManage();
  const name = String(fd.get('name')).trim();
  // Umbenannte Start-Kategorie: der eigene Name gilt dann in jeder Sprache
  const cid = c?.id || uid();
  await saveFcat({ id: cid, name: c && name === fcatName(c) ? c.name : name, color: fd.get('color') || COLORS[0][0] });
  // Mitglieder direkt hier: nur wer sich ändert, bekommt einen neuen Zeitstempel
  const want = new Set(fd.getAll('members'));
  await putFriends(list => {
    for (const f of list) {
      if (f.del || !friendById(f.id)) continue;
      const has = f.cats.includes(cid);
      if (want.has(f.id) !== has) Object.assign(f, cleanFriend({ ...f, cats: has ? f.cats.filter(x => x !== cid) : [...f.cats, cid], updatedAt: Date.now() }));
    }
  });
  fcatManage();
}

/* ---------- Aktionen ---------- */

Object.assign(actions, {
  'acct-login': acctLoginDialog,
  'new-account': newAccountDialog,
  'acct-setup': () => { closeModal(); acctSetupDialog(); },
  'acct-copy': acctCopy,
  'acct-handle': () => { closeModal(); acctHandleDialog(); },
  'acct-now': async () => { const pid = S.profile.id; toast('Wird abgeglichen …'); try { await cloudSync(pid, { force: true }); toast(acct(pid)?.lastError ? T(acct(pid).lastError) : 'Alles abgeglichen'); } catch (e) { toast(e instanceof CloudError ? e.message : 'Der Abgleich ist fehlgeschlagen.'); } },
  'acct-relogin': () => { closeModal(); acctRelogin(); },
  e2e: () => e2eDialog(),
  'acct-signout': () => { closeModal(); acctSignOut(); },
  'acct-email': () => { closeModal(); acctEmailDialog(); },
  'acct-delete': () => { closeModal(); acctDeleteDialog(); },
  share: el => { closeModal(); shareDialog(el.dataset.id); },
  friends: b => { if (b?.classList?.contains('mitem')) frFrom = ''; friendsPage(); },
  'friends-gm': () => { frFrom = 'gm'; friendsPage(); },
  blocked: () => blockedPage(),
  'friend-add': () => friendAdd(),
  'friend-edit': el => friendEdit(el.dataset.id),
  'fcat-manage': () => fcatManage(),
  'fcat-edit': el => fcatEdit(el.dataset.id || null),
  'share-leave': el => shareLeave(el.dataset.id),
  bell: bellDialog,
});
