'use strict';
// KI-Konnektor (hk-v82): Ein KI-Programm wie Claude darf Termine und Aufgaben eintragen, aber nichts lesen.
// Die Server-Funktion „mcp“ verschlüsselt jeden Eintrag mit dem öffentlichen Schlüssel dieser Verbindung und legt ihn in einen
// Briefkasten. Beim Abgleich holt die App ihn ab, öffnet ihn und legt daraus normale Notizen und Einträge an.
//
// profile.mcp = { link, priv, pub, at } oder { off: true, at }. Reist nur mit der Konto-Fassung zu den eigenen Geräten (serverDoc),
// nicht in Backups. Der Zugangsschlüssel für das KI-Programm wird einmal gezeigt und nirgends gespeichert.
const mcpUrl = () => `${SB.url()}/functions/v1/mcp`;
const mcpValid = m => !!m && Number.isFinite(m.at) && (m.off === true || (typeof m.link === 'string' && !!m.priv?.d && !!m.pub?.x));
const mcpMerge = (a, b) => (!mcpValid(b) ? (mcpValid(a) ? a : null) : !mcpValid(a) || b.at > a.at ? b : a);
const mcpOf = p => (mcpValid(p?.mcp) && !p.mcp.off ? p.mcp : null);

async function mcpSave(pid, m) {
  const prof = await DB.get('profiles', pid);
  if (!prof) return;
  await DB.put('profiles', { ...prof, mcp: m });
  if (S.profile?.id === pid) S.profile.mcp = m;
}

async function mcpOpen(m, row) {
  const priv = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: m.priv.x, y: m.priv.y, d: m.priv.d, ext: true }, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const eph = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: row.eph.x, y: row.eph.y, ext: true }, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const hk = await crypto.subtle.importKey('raw', await crypto.subtle.deriveBits({ name: 'ECDH', public: eph }, priv, 256), 'HKDF', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: textBytes(`hk-mcp|${m.link}|${row.id}`) }, hk, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  const b = b64ToBytes(row.ct);
  return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b.subarray(0, 12) }, key, b.subarray(12))));
}
// Nichts ungeprüft übernehmen, auch wenn der Server schon geprüft hat
function mcpClean(x) {
  if (!x || typeof x !== 'object' || !isDay(x.date) || typeof x.title !== 'string' || !x.title.trim()) return null;
  const str = v => (typeof v === 'string' ? v.trim() : '');
  const end = isDay(x.end) && x.end > x.date ? x.end : null;
  return {
    title: cutStr(x.title.trim(), 60), date: x.date, end, type: x.kind === 'task' ? 'task' : 'event',
    time: end ? null : validTime({ from: str(x.from), to: str(x.to) }),
    details: cutStr([str(x.details), str(x.place) && T('Ort: {o}', { o: str(x.place) })].filter(Boolean).join('\n\n'), DETAILS_MAX),
    group: /^[0-9a-f-]{36}$/i.test(x.group || '') ? x.group : null,
  };
}

// Briefkasten abholen und lokal speichern. Liefert die ids, die nach dem Hochladen auf dem Server gelöscht werden dürfen.
// Feste ids (aus dem Eintrag): Holen zwei Geräte dasselbe ab, entsteht trotzdem nichts doppelt.
async function mcpPull(pid) {
  const m = mcpOf(await DB.get('profiles', pid));
  if (!m) return [];
  const rows = (await sbRpc(pid, 'mcp_pull', { p_link: m.link })) || [];
  if (!rows.length) return [];
  const snap = await DB.snapshotProfile(pid), dead = tombs(pid);
  const notes = new Map(snap.notes.map(n => [n.id, n])), entries = new Map(snap.entries.map(e => [e.id, e]));
  const same = (n, x) => n && n.title.toLowerCase() === x.title.toLowerCase();
  const putN = [], putE = [], ack = [], titles = [];
  let bad = 0;
  for (const row of rows) {
    ack.push(row.id);
    let x = null;
    try { x = mcpClean(await mcpOpen(m, row)); } catch (e) { console.warn(e); }
    if (!x) { bad++; continue; }
    const eid = `mcp-${row.id}`, nid = `mcp-${x.group || row.id}-n`;
    // Schon abgeholt, inzwischen gelöscht, oder derselbe Eintrag steht schon im Kalender
    if (entries.has(eid) || dead[eid]) continue;
    if ([...entries.values()].some(e => e.date === x.date && (e.end || null) === x.end && (validTime(e.time)?.from || '') === (x.time?.from || '') && same(notes.get(e.noteId), x))) continue;
    const now = Date.now();
    if (!notes.has(nid)) {
      const color = COLORS[parseInt(nid.slice(4, 8), 16) % COLORS.length][0];
      const n = { id: nid, profileId: pid, title: x.title, type: x.type, color, recur: null, createdAt: now };
      notes.set(nid, n);
      putN.push(n);
    }
    const e = { id: eid, profileId: pid, noteId: nid, date: x.date, status: x.type === 'event' && !x.end && x.date < todayIso() ? 'done' : 'planned', createdAt: now };
    if (x.end) e.end = x.end;
    if (x.time) { e.time = x.time; e.timeAt = now; }
    if (x.details) { e.details = x.details; e.detailsAt = now; }
    entries.set(eid, e);
    putE.push(e);
    titles.push(x.title);
  }
  if (putN.length) await rawBulk('notes', { put: putN });
  if (putE.length) await rawBulk('entries', { put: putE });
  if (putE.length) {
    addNotices(pid, [{ key: `mcp:${putE[0].id}`, kind: putE.length === 1 ? 'mcp1' : 'mcp', n: putE.length, title: titles[0], at: Date.now() }]);
    if (S.profile?.id === pid && S.screen === 'app') {
      await reloadOpenProfile();
      renderView();
      if (S.selected) renderDayTasks();
      updateBell();
      if (typeof remindSoon === 'function') remindSoon();
      toast(putE.length === 1 ? T('Von Claude eingetragen: {t}', { t: titles[0] }) : T('{n} Einträge von Claude übernommen', { n: putE.length }));
    }
  }
  if (bad && S.profile?.id === pid) toast(T('Ein Eintrag von Claude ließ sich nicht öffnen. Bitte lass ihn noch einmal eintragen.'));
  return ack;
}

/* ---------- Dialog „Claude verbinden“ ---------- */
const mcpMenuHTML = () => (typeof hasAcct === 'function' && hasAcct() ? `<button class="mitem" data-action="mcp"><span>${T('Claude verbinden')}<small class="msub">${T(mcpOf(S.profile) ? 'Verbunden: Claude kann Termine eintragen' : 'Claude trägt Termine ein, sieht deinen Kalender aber nicht')}</small></span></button>` : '');

const mcpCopyRow = (id, label, val) => `<div class="field"><label for="${id}">${T(label)}</label><div class="mcp-copy"><input id="${id}" readonly value="${esc(val)}" spellcheck="false"><button type="button" class="btn soft sm" data-mcp-copy="${id}">${T('Kopieren')}</button></div></div>`;
function mcpDialogHTML(st, token) {
  const about = `<p class="m-text">${T('Claude kann damit Termine und Aufgaben in deinen Kalender eintragen, zum Beispiel Prüfungen. Lesen, ändern oder löschen kann Claude nichts.')}</p>`;
  if (token) return `<h2 class="m-title">${T('Claude verbinden')}</h2>
    <ol class="mcp-steps">
      <li>${T('Öffne claude.ai/customize/connectors im Browser und tippe auf „Hinzufügen“ → „Eigenen Konnektor hinzufügen“.')}</li>
      <li>${T('Füge diese Adresse ein:')}${mcpCopyRow('mcp-url', 'Adresse', mcpUrl())}</li>
      <li>${T('Wähle als Anmeldung „API-Schlüssel“ mit dem Kopf „Authorization“ und füge diesen Wert ein:')}${mcpCopyRow('mcp-key', 'Zugangsschlüssel', `Bearer ${token}`)}</li>
      <li>${T('Danach geht es auch in der Claude-App am Handy. Sag zum Beispiel: „Trag meine Klausur Marketing am 12. Februar um 10 Uhr ein.“')}</li>
    </ol>
    <p class="help">${T('Der Schlüssel wird nur jetzt angezeigt. Gib ihn nicht weiter: Wer ihn hat, kann in deinen Kalender eintragen. Nutzt ihr Claude zu zweit mit einem Konto, gib dem Konnektor deinen Namen, zum Beispiel „Kalender {n}“.', { n: esc(S.profile.name) })}</p>
    <div class="m-actions"><button type="button" class="btn primary" data-action="close-modal">${T('Fertig')}</button></div>`;
  const m = mcpOf(S.profile), on = m && st && st.link === m.link;
  const d = x => new Date(x).toLocaleString(LOC(), { dateStyle: 'short', timeStyle: 'short' });
  if (st?.link) return `<h2 class="m-title">${T('Claude verbinden')}</h2>${about}
    <p class="m-text"><b>${T('Verbunden seit {d}', { d: d(st.created_at) })}</b><br>${st.used_at ? T('Zuletzt eingetragen: {d}', { d: d(st.used_at) }) : T('Noch nichts eingetragen')}</p>
    ${on ? '' : `<p class="help">${T('Diese Verbindung wurde auf einem anderen Gerät eingerichtet. Dieses Gerät übernimmt sie beim nächsten Abgleich.')}</p>`}
    <button type="button" class="btn soft wide" data-mcp="new">${T('Neuen Schlüssel erstellen')}</button>
    <button type="button" class="btn soft wide danger" data-mcp="off">${T('Verbindung trennen')}</button>
    <div class="m-actions"><button type="button" class="btn primary" data-action="close-modal">${T('Fertig')}</button></div>`;
  return `<h2 class="m-title">${T('Claude verbinden')}</h2>${about}
    <p class="help">${T('Was du Claude schreibst, verarbeitet Anthropic. Unser Server verschlüsselt jeden Eintrag sofort, öffnen können ihn nur deine Geräte.')}</p>
    <div class="m-actions"><button type="button" class="btn soft" data-action="close-modal">${T('Abbrechen')}</button><button type="button" class="btn primary" data-mcp="new">${T('Verbinden')}</button></div>`;
}

async function mcpConnect(pid) {
  // Was noch im alten Briefkasten liegt, vorher abholen: Der neue Schlüssel öffnet es nicht mehr
  if (mcpOf(S.profile)) await cloudSync().catch(() => {});
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const token = `hkc_${bytesToB64(raw).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
  const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const j = await crypto.subtle.exportKey('jwk', kp.privateKey);
  const m = { link: crypto.randomUUID(), priv: { x: j.x, y: j.y, d: j.d }, pub: { kty: 'EC', crv: 'P-256', x: j.x, y: j.y }, at: Date.now() };
  const r = await sbRpc(pid, 'mcp_set', { p_link: m.link, p_hash: await sha256Hex(textBytes(token)), p_pub: m.pub });
  if (!r?.ok) throw new CloudError(T('Hat nicht geklappt. Versuch es noch einmal.'), 400);
  await mcpSave(pid, m);
  return token;
}

async function mcpDialog() {
  const pid = S.profile.id;
  openModal(`<div class="mcp-box"><h2 class="m-title">${T('Claude verbinden')}</h2><p class="help">${T('Wird geladen …')}</p></div>`);
  const box = $('.mcp-box', modalLayer);
  const show = html => { if (box.isConnected && S.profile?.id === pid) box.innerHTML = html; };
  const errText = e => (e?.status === 404 ? T('Der Konnektor ist auf dem Server noch nicht eingerichtet.') : e?.message || T('Hat nicht geklappt. Versuch es noch einmal.'));
  const load = async () => {
    try { show(mcpDialogHTML(await sbRpc(pid, 'mcp_state'))); }
    catch (e) { show(`<h2 class="m-title">${T('Claude verbinden')}</h2><p class="m-text">${esc(errText(e))}</p><div class="m-actions"><button type="button" class="btn primary" data-action="close-modal">${T('Schließen')}</button></div>`); }
  };
  box.addEventListener('click', async ev => {
    const c = ev.target.closest('[data-mcp-copy]'), b = ev.target.closest('[data-mcp]');
    if (c) {
      const i = box.querySelector(`#${c.dataset.mcpCopy}`);
      try { await navigator.clipboard.writeText(i.value); toast('Kopiert'); } catch { i.focus(); i.select(); toast('Bitte den markierten Text kopieren'); }
      return;
    }
    if (!b || b.disabled) return;
    // Zweiter Tipp bestätigt, wenn dabei eine bestehende Verbindung endet
    if (mcpArm(b)) return;
    box.querySelectorAll('[data-mcp]').forEach(x => { x.disabled = true; });
    try {
      if (b.dataset.mcp === 'new') { const t = await mcpConnect(pid); show(mcpDialogHTML(null, t)); return; }
      // Klemmt der Abgleich, lässt sich trotzdem trennen
      if (mcpOf(S.profile)) await cloudSync().catch(() => {});
      await sbRpc(pid, 'mcp_off');
      await mcpSave(pid, { off: true, at: Date.now() });
      toast('Verbindung getrennt');
    } catch (e) { toast(errText(e)); }
    await load();
  });
  await load();
}
function mcpArm(b) {
  const danger = b.dataset.mcp === 'off' || b.classList.contains('wide');
  if (!danger || b.dataset.sure) return false;
  b.dataset.sure = '1';
  b.textContent = T(b.dataset.mcp === 'off' ? 'Wirklich trennen? Noch einmal tippen' : 'Der alte Schlüssel gilt dann nicht mehr. Noch einmal tippen');
  return true;
}
actions.mcp = () => mcpDialog();

if (typeof EN === 'object') Object.assign(EN, {
  'Claude verbinden': 'Connect Claude',
  'Verbunden: Claude kann Termine eintragen': 'Connected: Claude can add events',
  'Claude trägt Termine ein, sieht deinen Kalender aber nicht': 'Claude adds events but cannot see your calendar',
  'Claude kann damit Termine und Aufgaben in deinen Kalender eintragen, zum Beispiel Prüfungen. Lesen, ändern oder löschen kann Claude nichts.': 'This lets Claude add events and tasks to your calendar, such as exams. Claude cannot read, change or delete anything.',
  'Öffne claude.ai/customize/connectors im Browser und tippe auf „Hinzufügen“ → „Eigenen Konnektor hinzufügen“.': 'Open claude.ai/customize/connectors in a browser and tap “Add” → “Add custom connector”.',
  'Füge diese Adresse ein:': 'Paste this address:',
  'Adresse': 'Address',
  'Wähle als Anmeldung „API-Schlüssel“ mit dem Kopf „Authorization“ und füge diesen Wert ein:': 'Choose “API key” as the sign-in with the header “Authorization” and paste this value:',
  'Zugangsschlüssel': 'Access key',
  'Danach geht es auch in der Claude-App am Handy. Sag zum Beispiel: „Trag meine Klausur Marketing am 12. Februar um 10 Uhr ein.“': 'After that it also works in the Claude app on your phone. For example, say: “Add my marketing exam on 12 February at 10 am.”',
  'Der Schlüssel wird nur jetzt angezeigt. Gib ihn nicht weiter: Wer ihn hat, kann in deinen Kalender eintragen. Nutzt ihr Claude zu zweit mit einem Konto, gib dem Konnektor deinen Namen, zum Beispiel „Kalender {n}“.': 'The key is only shown now. Don’t pass it on: whoever has it can add to your calendar. If two of you share one Claude account, put your name on the connector, for example “Calendar {n}”.',
  'Verbunden seit {d}': 'Connected since {d}',
  'Zuletzt eingetragen: {d}': 'Last added: {d}',
  'Noch nichts eingetragen': 'Nothing added yet',
  'Diese Verbindung wurde auf einem anderen Gerät eingerichtet. Dieses Gerät übernimmt sie beim nächsten Abgleich.': 'This connection was set up on another device. This device will pick it up at the next sync.',
  'Neuen Schlüssel erstellen': 'Create a new key',
  'Verbindung trennen': 'Disconnect',
  'Was du Claude schreibst, verarbeitet Anthropic. Unser Server verschlüsselt jeden Eintrag sofort, öffnen können ihn nur deine Geräte.': 'What you write to Claude is processed by Anthropic. Our server encrypts every entry right away, and only your devices can open it.',
  'Verbinden': 'Connect',
  'Kopiert': 'Copied',
  'Bitte den markierten Text kopieren': 'Please copy the selected text',
  'Der Konnektor ist auf dem Server noch nicht eingerichtet.': 'The connector is not set up on the server yet.',
  'Verbindung getrennt': 'Disconnected',
  'Wirklich trennen? Noch einmal tippen': 'Really disconnect? Tap again',
  'Der alte Schlüssel gilt dann nicht mehr. Noch einmal tippen': 'The old key will stop working. Tap again',
  'Von Claude eingetragen: {t}': 'Added by Claude: {t}',
  '{n} Einträge von Claude übernommen': '{n} entries from Claude added',
  'Ein Eintrag von Claude ließ sich nicht öffnen. Bitte lass ihn noch einmal eintragen.': 'An entry from Claude could not be opened. Please have it added again.',
  'Claude hat „{t}“ eingetragen.': 'Claude added “{t}”.',
  'Claude hat {n} Einträge hinzugefügt, darunter „{t}“.': 'Claude added {n} entries, including “{t}”.',
});
