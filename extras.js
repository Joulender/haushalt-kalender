'use strict';
// Zusatzfunktionen (hk-v68): Fehlerprotokoll + Problem melden, Schnellsuche, „Wer ist dran?“ mit Filter,
// vollständiger Datenexport. Alles läuft auf dem Gerät; nur der Export fragt Konto-Angaben beim Server ab.
// Bewusst in einer eigenen Datei, damit app.js nicht weiter wächst. Eingehängt wird an wenigen Stellen in app.js.

/* ---------- Fehlerprotokoll (nur auf dem Gerät) ---------- */
// Die letzten 50 rein technischen Fehler. Keine Termine, Notizen oder Tagebuch-Texte: längere Textstücke in
// Anführungszeichen und Adressen mit Parametern werden gekürzt. Verschickt wird nur, was die Person selbst mitschickt.
const ERRLOG_KEY = 'hk.errlog', ERRLOG_MAX = 50;
const errScrub = s => String(s ?? '').slice(0, 300)
  .replace(/(["'„“])[^"'„“]{16,}\1/g, '$1…$1')
  .replace(/https?:\/\/[^\s)]+/g, u => u.split(/[?#]/)[0])
  .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '…@…');
const errSrc = s => String(s || '').split('/').pop().split('?')[0].slice(0, 60);
function errlogAdd(kind, msg, src) {
  try {
    const list = store.get(ERRLOG_KEY, []);
    const last = list[list.length - 1];
    const m = errScrub(msg), at = errSrc(src);
    // Derselbe Fehler kurz hintereinander zählt nur einmal mit
    if (last && last.m === m && last.s === at && Date.now() - last.t < 60000) { last.n = (last.n || 1) + 1; last.t = Date.now(); }
    else list.push({ t: Date.now(), k: kind, m, s: at, v: APP_V(), w: S.view || '' });
    store.set(ERRLOG_KEY, list.slice(-ERRLOG_MAX));
  } catch { /* Protokoll ist nie wichtiger als die App */ }
}
const APP_V = () => document.documentElement.dataset.v || '';
window.addEventListener('error', e => {
  if (e.target && e.target !== window) { errlogAdd('load', `${e.target.tagName || ''} konnte nicht geladen werden`, e.target.src || e.target.href); return; }
  errlogAdd('js', e.message, `${e.filename || ''}:${e.lineno || 0}:${e.colno || 0}`);
}, true);
window.addEventListener('unhandledrejection', e => {
  const r = e.reason;
  errlogAdd('promise', r?.message || r, r?.stack?.split('\n')[1]?.trim() || '');
});
const errlogList = () => store.get(ERRLOG_KEY, []);
function errlogText() {
  const ua = navigator.userAgent.replace(/\s+\(KHTML.*$/, '');
  const head = [`Haushalt-Kalender ${APP_V()}`, `${ua}`, `${innerWidth}×${innerHeight}, ${navigator.onLine ? 'online' : 'offline'}, ${navigator.serviceWorker?.controller ? 'SW aktiv' : 'ohne SW'}`];
  const lines = errlogList().map(x => `${new Date(x.t).toISOString().slice(0, 19).replace('T', ' ')} [${x.k}${x.w ? `/${x.w}` : ''}] ${x.m}${x.s ? ` (${x.s})` : ''}${x.n > 1 ? ` ×${x.n}` : ''}`);
  return [...head, '', ...(lines.length ? lines : ['(keine Fehler aufgezeichnet)'])].join('\n');
}

/* ---------- Problem melden ---------- */
// Ohne eigene Support-Adresse wird die Meldung geteilt oder kopiert. Sobald es eine gibt, hier eintragen.
const SUPPORT_MAIL = '';
function feedbackDialog() {
  const n = errlogList().length;
  openModal(`
    <form class="m-form fb-form" novalidate>
      <h2 class="m-title">${T('Problem melden')}</h2>
      <label class="field"><span>${T('Was ist passiert?')}</span><textarea name="msg" rows="5" maxlength="2000" placeholder="${T('z. B. Beim Speichern eines Termins kam eine Fehlermeldung.')}"></textarea></label>
      <label class="check-row"><input type="checkbox" name="log" ${n ? 'checked' : ''}><span><b>${T('Fehlerprotokoll mitschicken')}</b><small>${n ? T('{n} technische Meldungen, ohne Termine, Notizen oder Tagebuch.', { n }) : T('Bisher keine Fehler aufgezeichnet.')}</small></span></label>
      <p class="help"><button type="button" class="link-btn" data-fb="show">${T('Protokoll ansehen')}</button>${n ? ` · <button type="button" class="link-btn" data-fb="clear">${T('Protokoll löschen')}</button>` : ''}</p>
      <pre class="fb-log" hidden></pre>
      <div class="m-actions">
        <button type="button" class="btn soft" data-action="close-modal">${T('Abbrechen')}</button>
        <button class="btn primary">${T(SUPPORT_MAIL ? 'E-Mail schreiben' : 'Teilen oder kopieren')}</button>
      </div>
    </form>`, { label: null });
  const form = $('.fb-form', modalLayer);
  form.addEventListener('click', ev => {
    const b = ev.target.closest('[data-fb]');
    if (!b) return;
    const pre = $('.fb-log', form);
    if (b.dataset.fb === 'show') { pre.textContent = errlogText(); pre.hidden = !pre.hidden; }
    if (b.dataset.fb === 'clear') { store.set(ERRLOG_KEY, []); pre.textContent = errlogText(); toast('Fehlerprotokoll gelöscht'); b.remove(); }
  });
  form.addEventListener('submit', async ev => {
    ev.preventDefault();
    const fd = new FormData(form);
    const text = [String(fd.get('msg') || '').trim() || T('(ohne Beschreibung)'), ...(fd.get('log') ? ['', '--- ' + T('Fehlerprotokoll') + ' ---', errlogText()] : [])].join('\n');
    const subject = T('Haushalt-Kalender: Problem');
    if (SUPPORT_MAIL) { location.href = `mailto:${SUPPORT_MAIL}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(text)}`; closeModal(); return; }
    if (navigator.share && matchMedia('(pointer: coarse)').matches) {
      try { await navigator.share({ title: subject, text }); closeModal(); return; } catch (e) { if (e.name === 'AbortError') return; }
    }
    try { await navigator.clipboard.writeText(text); closeModal(); toast('Kopiert. Füge die Meldung in eine Nachricht an uns ein.'); }
    catch { const pre = $('.fb-log', form); pre.textContent = text; pre.hidden = false; toast('Bitte den Text unten markieren und kopieren.'); }
  });
}

/* ---------- Schnellsuche ---------- */
// Sucht in Terminen, Aufgaben, Notizen, Einträgen, Tagebuch und (falls geladen) Gruppen. Läuft nur auf dem Gerät,
// passend zur Ende-zu-Ende-Verschlüsselung: Der Server kann die Inhalte gar nicht durchsuchen.
const ICON_SEARCH = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/></svg>';
const searchBtnHTML = () => `<button class="icon-btn search-btn" data-action="search-open" aria-label="${T('Suchen')}" title="${T('Suchen')} (/)">${ICON_SEARCH}</button>`;
const srFold = s => String(s || '').toLocaleLowerCase('de').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/ß/g, 'ss');
function snippet(text, q) {
  const t = String(text || '').replace(/^[☐☑•] /gm, '').replace(/\s+/g, ' ').trim();
  const i = srFold(t).indexOf(q);
  if (i < 0) return t.slice(0, 80);
  const a = Math.max(0, i - 30);
  return (a ? '…' : '') + t.slice(a, i + q.length + 50) + (i + q.length + 50 < t.length ? '…' : '');
}
function searchRun(raw) {
  const q = srFold(raw).trim();
  if (q.length < 2) return [];
  const words = q.split(/\s+/);
  const hit = (...parts) => { const h = srFold(parts.filter(Boolean).join(' ')); return words.every(w => h.includes(w)); };
  const out = [], today = todayIso();
  for (const n of S.notes) {
    const es = S.entries.filter(e => e.noteId === n.id);
    const extra = es.map(e => [e.loc?.name, e.details, e.sdetails].filter(Boolean).join(' ')).join(' ');
    if (!hit(n.title, n.text, n.link, whoName(n.who), extra)) continue;
    const past = es.filter(e => e.date <= today).map(e => e.date).sort().pop();
    const next = [...es.filter(e => e.date > today).map(e => e.date), n.recur ? nextOccNote(n, today) : null].filter(Boolean).sort()[0];
    const when = [past ? T('Zuletzt {d}', { d: fmtShort(past) }) : '', next ? T('Nächstes Mal {d}', { d: fmtShort(next) }) : ''].filter(Boolean).join(' · ');
    const textHit = n.text && hit(n.text) && !hit(n.title);
    out.push({ g: 'own', rank: hit(n.title) ? 0 : 1, at: next || past || '', html: `<b>${esc(n.title)}</b><small>${T(TYPE_NAME[typeOf(n)] || 'Notiz')}${when ? ` · ${esc(when)}` : ''}${textHit ? `<br>${esc(snippet(n.text, words[0]))}` : ''}</small>`, color: n.color, go: (past || next) && typeOf(n) !== 'note' ? { a: 'day', date: past === today ? past : next || past, id: n.id } : { a: 'note', id: n.id } });
  }
  // Feiertage und Anlässe der eingestellten Region: das nächste Mal, höchstens gut ein Jahr voraus
  const hol = new Set();
  for (let i = 0, d = new Date(); i < 400; i++, d = addDays(d, 1)) {
    const ds = iso(d);
    for (const h of holsOf(ds)) {
      if (hol.has(h.name) || !hit(h.name, T(h.name))) continue;
      hol.add(h.name);
      out.push({ g: 'hol', rank: 1, at: ds, html: `<b>${esc(T(h.name))}</b><small>${T(h.legal ? 'Feiertag' : 'Anlass')} · ${esc(fmtLong(ds))}${holNote(h) ? ` · ${esc(holNote(h))}` : ''}</small>`, go: { a: 'day', date: ds } });
    }
  }
  if (!diaryHidden()) {
    for (const d of S.diary.values()) {
      if (!hit(d.text, d.loc?.name)) continue;
      out.push({ g: 'diary', rank: 2, at: d.date, html: `<b>${esc(fmtLong(d.date))}</b><small>${T('Tagebuch')} · ${esc(snippet(d.text || d.loc?.name, words[0]))}</small>`, go: { a: 'diary', date: d.date } });
    }
  }
  if (typeof GM !== 'undefined' && GM.st && GM.pid === S.profile?.id) {
    for (const p of Object.values(GM.st.posts || {})) {
      const g = GM.st.groups?.[p.group];
      if (!g || g.status !== 'accepted' || p.deleted || typeof p.text !== 'string' || !hit(p.text)) continue;
      out.push({ g: 'group', rank: 3, at: p.day || '', html: `<b>${esc(g.name)}</b><small>${T('Gruppe')}${p.day ? ` · ${esc(fmtShort(p.day))}` : ''} · ${esc(snippet(p.text, words[0]))}</small>`, go: { a: 'group', id: p.group } });
    }
    for (const pg of Object.values(GM.st.pages || {})) {
      const g = GM.st.groups?.[pg.group];
      if (!g || g.status !== 'accepted' || pg.deleted || !hit(pg.title, pg.text)) continue;
      out.push({ g: 'group', rank: 3, at: '', html: `<b>${esc(pg.title || T('Ohne Titel'))}</b><small>${T('Seite in {g}', { g: esc(g.name) })}</small>`, go: { a: 'page', id: pg.id, gid: pg.group } });
    }
  }
  return out.sort((a, b) => a.rank - b.rank || (a.g === 'hol' && b.g === 'hol' ? String(a.at).localeCompare(String(b.at)) : 0) || String(b.at).localeCompare(String(a.at))).slice(0, 60);
}
let searchHits = [];
function searchRender(box, q) {
  searchHits = searchRun(q);
  const list = $('.sr-list', box), info = $('.sr-info', box);
  info.textContent = srFold(q).trim().length < 2 ? T('Mindestens 2 Buchstaben') : searchHits.length ? T(searchHits.length === 1 ? '1 Treffer' : '{n} Treffer', { n: searchHits.length }) : T('Nichts gefunden');
  if (typeof diaryHidden === 'function' && diaryHidden() && srFold(q).trim().length >= 2) info.textContent += ' · ' + T('Dein Tagebuch ist gesperrt und wurde nicht durchsucht.');
  list.innerHTML = searchHits.map((h, i) => `<li><button type="button" class="sr-hit" data-sr="${i}"${h.color ? ` style="--c:${colorOf(h.color)}"` : ''}>${h.html}</button></li>`).join('');
}
function searchOpen() {
  openModal(`
    <div class="sr-box">
      <h2 class="m-title sr" id="sr-title">${T('Suchen')}</h2>
      <div class="sr-field">${ICON_SEARCH}<input type="search" class="sr-q" enterkeyhint="search" autocomplete="off" maxlength="80" placeholder="${T('Termine, Notizen, Tagebuch …')}" aria-label="${T('Suchen')}" aria-describedby="sr-info"></div>
      <p class="sr-info help" id="sr-info" role="status">${T('Mindestens 2 Buchstaben')}</p>
      <ul class="sr-list"></ul>
      <div class="m-actions"><button type="button" class="btn soft" data-action="close-modal">${T('Schließen')}</button></div>
    </div>`, { label: 'sr-title' });
  const box = $('.sr-box', modalLayer), inp = $('.sr-q', box);
  let t = 0;
  inp.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => searchRender(box, inp.value), 120); });
  inp.addEventListener('keydown', ev => { if (ev.key === 'Enter') { ev.preventDefault(); $('.sr-hit', box)?.click(); } });
  box.addEventListener('click', ev => {
    const b = ev.target.closest('[data-sr]');
    if (b) searchGo(searchHits[Number(b.dataset.sr)]?.go);
  });
  inp.focus();
}
async function searchGo(go) {
  if (!go) return;
  closeModal();
  if (go.a === 'note') { if (S.view !== 'notes') actions.tab({ dataset: { tab: 'notes' } }); openNotePage({ noteId: go.id }); return; }
  if (go.a === 'day') {
    await calJump(go.date, true);
    const n = go.id && noteById(go.id);
    if (n) hiddenToast(n, go.date, T('Gefunden: „{n}“', { n: n.title }));
    return;
  }
  if (go.a === 'diary') { if (S.view !== 'calendar') actions.tab({ dataset: { tab: 'calendar' } }); await openDay(go.date, false, 'diary'); return; }
  if (go.a === 'group' || go.a === 'page') {
    actions.tab({ dataset: { tab: 'shared' } });
    if (typeof gmOpen === 'function') gmOpen(go.gid || go.id);
    if (go.a === 'page' && typeof gmPage === 'function') setTimeout(() => gmPage(go.id), 50);
  }
}
// „/“ oder Strg/⌘+K öffnet die Suche (nicht beim Schreiben in einem Feld)
document.addEventListener('keydown', ev => {
  if (S.screen !== 'app' || !modalLayer.hidden || !pageLayer.hidden) return; // über einer offenen Seite nicht: Sie würde ersetzt
  const typing = ev.target.closest?.('input, textarea, select, [contenteditable]');
  if ((ev.key === 'k' && (ev.metaKey || ev.ctrlKey)) || (ev.key === '/' && !typing && !ev.metaKey && !ev.ctrlKey && !ev.altKey)) { ev.preventDefault(); searchOpen(); }
});

/* ---------- Wer ist dran? ---------- */
// who = { uid, name } (uid = Konto-ID, damit es in geteilten Terminen bei allen dieselbe Person ist) oder { name } für Personen ohne Konto.
// „Ich“ ist die eigene Konto-ID; ohne Konto { me: true }.
const myUid = () => (typeof acct === 'function' ? acct(S.profile?.id)?.uid : null) || null;
function validWho(w) {
  if (!w || typeof w !== 'object') return null;
  const name = String(w.name || '').trim().slice(0, 40);
  const uid = typeof w.uid === 'string' && /^[0-9a-f-]{36}$/i.test(w.uid) ? w.uid : null;
  if (w.me === true && !uid) return { me: true };
  return uid || name ? { ...(uid ? { uid } : {}), name } : null;
}
const isMe = w => !!w && (w.me === true || (!!w.uid && w.uid === myUid()));
const whoName = w => (!w ? '' : isMe(w) ? T('Ich') : w.name || '');
const whoKey = w => (!w ? '' : isMe(w) ? 'me' : w.uid ? `u:${w.uid}` : `n:${srFold(w.name)}`);
// Auswahl: ich, Freunde, und wer schon irgendwo eingetragen ist
function whoOptions() {
  const m = new Map([['me', { key: 'me', name: T('Ich'), who: myUid() ? { uid: myUid(), name: S.profile.name } : { me: true } }]]);
  if (typeof friendList === 'function') for (const f of friendList()) m.set(`u:${f.id}`, { key: `u:${f.id}`, name: fname(f), who: { uid: f.id, name: fname(f) } });
  for (const n of S.notes) if (n.who && !m.has(whoKey(n.who))) m.set(whoKey(n.who), { key: whoKey(n.who), name: whoName(n.who), who: n.who });
  return [...m.values()];
}
// Feld auf der Bearbeiten-Seite
function whoFieldHTML(n) {
  const cur = whoKey(n?.who);
  const opts = whoOptions();
  return `<div class="field who-field"><label for="np-who">${T('Wer ist dran?')}</label>
    <select id="np-who" name="who"${n?.shared && !n.shared.edit ? ' disabled' : ''}><option value="">${T('Niemand Bestimmtes')}</option>${opts.map(o => `<option value="${esc(o.key)}" ${o.key === cur ? 'selected' : ''}>${esc(o.name)}</option>`).join('')}<option value="+">${T('Andere Person …')}</option></select>
    <input name="who_new" maxlength="40" autocomplete="off" placeholder="${T('Name, z. B. Oma')}" aria-label="${T('Name der Person')}" hidden></div>`;
}
document.addEventListener('change', ev => {
  if (ev.target.id !== 'np-who') return;
  const inp = ev.target.form?.querySelector('[name=who_new]');
  if (!inp) return;
  inp.hidden = ev.target.value !== '+';
  if (!inp.hidden) inp.focus();
});
// Aus dem Formular in die Notiz übernehmen. true, wenn sich etwas geändert hat.
function whoApply(n, fd) {
  if (!n || !fd.has('who')) return false;
  const v = String(fd.get('who') || '');
  let w = null;
  if (v === '+') { const name = String(fd.get('who_new') || '').trim(); w = name ? { name: name.slice(0, 40) } : null; }
  else if (v) w = whoOptions().find(o => o.key === v)?.who || null;
  w = validWho(w);
  if (eq(w, n.who)) return false;
  if (w) n.who = w; else delete n.who;
  return true;
}
// Filter im Kalender: Alle, nur ich, eine Person. Wird nur angeboten, wenn mindestens ein Eintrag jemandem zugeordnet ist.
const whoFilterKey = () => `hk.whoFilter.${S.profile?.id}`;
const whoFilter = () => store.get(whoFilterKey(), '');
// „Nur ich“: mir zugeordnet, oder niemandem zugeordnet und nicht von jemand anderem geteilt
function whoShows(n) {
  const f = whoFilter();
  if (!f || !n) return true;
  if (f === 'me') return isMe(n.who) || (!n.who && !n.shared);
  return whoKey(n.who) === f;
}
function whoFilterHTML() {
  const used = S.notes.some(n => n.who);
  const f = whoFilter();
  if (!used && !f) return '';
  const opts = [['', T('Alle')], ...whoOptions().filter(o => o.key === 'me' || S.notes.some(n => whoKey(n.who) === o.key)).map(o => [o.key, o.key === 'me' ? T('Nur ich') : o.name])];
  return `<label class="who-filter"><span>${T('Wer:')}</span><select data-who-filter aria-label="${T('Nur Einträge dieser Person zeigen')}">${opts.map(([k, t]) => `<option value="${esc(k)}" ${k === f ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select></label>`;
}
document.addEventListener('change', ev => {
  if (!ev.target.matches?.('[data-who-filter]')) return;
  store.set(whoFilterKey(), ev.target.value);
  renderView();
  $('[data-who-filter]')?.focus({ preventScroll: true });
});

/* ---------- Meine Daten herunterladen (DSGVO, Art. 15/20) ---------- */
// Alles, was die App über dieses Profil weiß, als ZIP: Konto, Freunde, Sperrliste, Gruppen mit den eigenen Beiträgen,
// dazu alle Termine, Aufgaben, Notizen, Tagebuch (wie im Backup) und Fotos/Sprachmemos als Dateien.
async function exportMyData() {
  const p = S.profile;
  toast('Deine Daten werden zusammengestellt …');
  try {
    const enc = new TextEncoder(), files = [];
    const json = (name, data) => files.push([name, enc.encode(JSON.stringify(data, null, 2))]);
    const a = typeof acct === 'function' ? acct(p.id) : null;
    let blocks = null;
    if (a && typeof sbRpc === 'function') blocks = await sbRpc(p.id, 'my_blocks', {}).catch(() => null);
    const groups = [], posts = [], pages = [];
    if (a && typeof gmLoad === 'function') {
      const st = await gmLoad(p.id).catch(() => null);
      const me = a.uid;
      for (const g of Object.values(st?.groups || {})) groups.push({ id: g.id, name: g.name, status: g.status, owner: g.owner === me, members: (g.members || []).length });
      for (const x of Object.values(st?.posts || {})) if (x.author === me && !x.deleted) posts.push({ group: st.groups?.[x.group]?.name || x.group, day: x.day, text: typeof x.text === 'string' ? x.text : null, media: (x.media || []).length, created_at: x.created_at || null });
      for (const x of Object.values(st?.pages || {})) if ((x.author === me || x.edited_by === me) && !x.deleted) pages.push({ group: st.groups?.[x.group]?.name || x.group, title: x.title, text: typeof x.text === 'string' ? x.text : null });
    }
    json('konto.json', {
      exportiert: new Date().toISOString(),
      profil: { name: p.name, farbe: p.color, sprache: p.lang || 'de', angelegt: p.createdAt ? new Date(p.createdAt).toISOString() : null, pin: p.pin ? 'gesetzt (nur als Prüfwert gespeichert)' : 'keine' },
      konto: a ? { oeffentliche_id: a.handle || null, anmelde_email: a.login || null, konto_id: a.uid || null } : null,
      freunde: (p.friends || []).filter(f => !f.del).map(f => ({ id: f.id, id_oeffentlich: f.handle, name: f.name, spitzname: f.nick || null, kategorien: f.cats || [] })),
      freundes_kategorien: p.fcats || [],
      gesperrt: blocks ? blocks.map(b => ({ id_oeffentlich: b.handle, name: b.name })) : (a ? 'konnte gerade nicht geladen werden (offline?)' : []),
      gruppen: groups,
    });
    if (posts.length || pages.length) json('gruppen-eigene-beitraege.json', { beitraege: posts, seiten: pages });
    const media = await DB.byProfile('media', p.id).catch(() => []);
    json('kalender-notizen-tagebuch.json', { app: 'haushalt-kalender', version: 1, exportedAt: new Date().toISOString(), profile: { name: p.name, color: p.color }, ...(p.travel ? { travel: p.travel } : {}), ...(p.tpls?.length ? { tpls: p.tpls } : {}), notes: S.notes, entries: S.entries, diary: [...S.diary.values()], media: media.map(m => ({ ...m, blob: undefined, file: `medien/${m.id}` })) });
    const ext = m => ({ 'image/png': '.png', 'image/webp': '.webp', 'image/jpeg': '.jpg', 'audio/webm': '.webm', 'audio/ogg': '.ogg', 'audio/mpeg': '.mp3', 'audio/mp4': '.m4a' })[(m || '').split(';')[0]] || '';
    for (const m of media) if (m.blob) files.push([`medien/${m.id}${ext(m.mime)}`, new Uint8Array(await m.blob.arrayBuffer())]);
    files.unshift(['LIESMICH.txt', enc.encode([
      T('Deine Daten aus dem Haushalt-Kalender, Stand {d}.', { d: fmtLong(todayIso()) }), '',
      T('konto.json: Profil, Konto (öffentliche ID, Anmelde-E-Mail), Freunde, gesperrte Personen, Gruppen.'),
      T('kalender-notizen-tagebuch.json: alle Termine, Aufgaben, Notizen und das Tagebuch. Lässt sich in der App über „Backup-Datei wiederherstellen“ einlesen.'),
      T('gruppen-eigene-beitraege.json: deine eigenen Beiträge und Seiten in Gruppen (Fotos der Gruppen sichert „Gruppe als ZIP sichern“).'),
      T('medien/: deine Fotos und Sprachmemos.'), '',
      T(a?.e2e ? 'Auf dem Server liegen außerdem nur verschlüsselte Kopien dieser Daten (Online-Sicherung) und die Konto-Angaben oben.' : 'Auf dem Server liegt außerdem eine Kopie dieser Daten (Online-Sicherung) und die Konto-Angaben oben. Sie ist nicht Ende-zu-Ende-verschlüsselt; einschalten kannst du das im Profilmenü.'),
    ].join('\n'))]);
    const blob = zipStore(files);
    const name = `meine-daten-${p.name.replace(/[^\wäöüÄÖÜß-]+/g, '_')}-${todayIso()}.zip`;
    const file = new File([blob], name, { type: 'application/zip' });
    if (navigator.canShare?.({ files: [file] }) && matchMedia('(pointer: coarse)').matches) {
      try { await navigator.share({ files: [file], title: T('Meine Daten') }); return; } catch (e) { if (e.name === 'AbortError') return; }
    }
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = name;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
    toast('Deine Daten sind gespeichert');
  } catch (e) {
    errlogAdd('export', e?.message || e, 'exportMyData');
    toast('Das Zusammenstellen hat nicht geklappt. Versuch es noch einmal.');
  }
}

Object.assign(actions, {
  'search-open': () => searchOpen(),
  'feedback': () => feedbackDialog(),
  'my-data': async () => { if (diaryHidden()) closeModal(); if (await unlockDiary()) exportMyData(); },
});

// Einträge im Profilmenü (Reiter „Konto“, Abschnitt „Sicherung und Daten“)
const extrasMenuHTML = () => `
        ${typeof hasAcct === 'function' && hasAcct() ? `<button class="mitem" data-action="subs"><span>${T('Kalender abonnieren')}<small class="msub">${T('Schul-, Müll- oder Arbeitskalender über einen Link, bleibt aktuell')}</small></span></button>` : ''}
        ${typeof mcpMenuHTML === 'function' ? mcpMenuHTML() : ''}
        <button class="mitem" data-action="my-data"><span>${T('Alle meine Daten herunterladen')}<small class="msub">${T('Konto, Freunde, Gruppenbeiträge, Termine, Tagebuch und Fotos als ZIP')}</small></span></button>
        <button class="mitem" data-action="feedback"><span>${T('Problem melden')}<small class="msub">${T('Optional mit Fehlerprotokoll, ohne deine Inhalte')}</small></span></button>`;

// Englische Texte der Zusatzfunktionen
if (typeof EN === 'object') Object.assign(EN, {
  '(ohne Beschreibung)': '(no description)',
  'Alle Haken zurücksetzen': 'Uncheck all',
  'Alle Haken zurückgesetzt': 'All items unchecked',
  'Alle meine Daten herunterladen': 'Download all my data',
  'Andere Person …': 'Someone else …',
  'Auf dem Server liegen außerdem nur verschlüsselte Kopien dieser Daten (Online-Sicherung) und die Konto-Angaben oben.': 'Apart from this, the server only holds encrypted copies of this data (online backup) and the account details above.',
  'Bisher keine Fehler aufgezeichnet.': 'No errors recorded so far.',
  'Bitte den Text unten markieren und kopieren.': 'Please select and copy the text below.',
  'Das Zusammenstellen hat nicht geklappt. Versuch es noch einmal.': 'Putting your data together didn’t work. Please try again.',
  'Deine Daten aus dem Haushalt-Kalender, Stand {d}.': 'Your data from Haushalt-Kalender, as of {d}.',
  'Deine Daten sind gespeichert': 'Your data has been saved',
  'Deine Daten werden zusammengestellt …': 'Putting your data together …',
  'E-Mail schreiben': 'Write email',
  'Fehlerprotokoll': 'Error log',
  'Fehlerprotokoll gelöscht': 'Error log deleted',
  'Fehlerprotokoll mitschicken': 'Include error log',
  'Gruppe': 'Group',
  'Haushalt-Kalender: Problem': 'Haushalt-Kalender: problem',
  'Ich': 'Me',
  'Konto, Freunde, Gruppenbeiträge, Termine, Tagebuch und Fotos als ZIP': 'Account, friends, group posts, events, journal and photos as a ZIP',
  'Kopiert. Füge die Meldung in eine Nachricht an uns ein.': 'Copied. Paste the report into a message to us.',
  'Meine Daten': 'My data',
  'Mindestens 2 Buchstaben': 'At least 2 letters',
  'Name der Person': 'Name of the person',
  'Name, z. B. Oma': 'Name, e.g. Grandma',
  'Nichts gefunden': 'Nothing found',
  'Niemand Bestimmtes': 'Nobody in particular',
  'Nur Einträge dieser Person zeigen': 'Only show entries for this person',
  'Nur ich': 'Only me',
  'Nächstes Mal {d}': 'Next time {d}',
  'Optional mit Fehlerprotokoll, ohne deine Inhalte': 'Optionally with error log, without your content',
  'Problem melden': 'Report a problem',
  'Protokoll ansehen': 'Show log',
  'Protokoll löschen': 'Delete log',
  'Seite in {g}': 'Page in {g}',
  'Suchen': 'Search',
  'Teilen oder kopieren': 'Share or copy',
  'Termine, Notizen, Tagebuch …': 'Events, notes, journal …',
  'Was ist passiert?': 'What happened?',
  'Wer ist dran?': 'Whose turn is it?',
  'Wer:': 'Who:',
  'Zuletzt {d}': 'Last {d}',
  '1 Treffer': '1 result',
  '{n} Treffer': '{n} results',
  'gruppen-eigene-beitraege.json: deine eigenen Beiträge und Seiten in Gruppen (Fotos der Gruppen sichert „Gruppe als ZIP sichern“).': 'gruppen-eigene-beitraege.json: your own posts and pages in groups (group photos are saved via “Save group as ZIP”).',
  'kalender-notizen-tagebuch.json: alle Termine, Aufgaben, Notizen und das Tagebuch. Lässt sich in der App über „Backup-Datei wiederherstellen“ einlesen.': 'kalender-notizen-tagebuch.json: all events, tasks, notes and the journal. Can be restored in the app via “Restore backup file”.',
  'konto.json: Profil, Konto (öffentliche ID, Anmelde-E-Mail), Freunde, gesperrte Personen, Gruppen.': 'konto.json: profile, account (public ID, sign-in email), friends, blocked people, groups.',
  'medien/: deine Fotos und Sprachmemos.': 'medien/: your photos and voice memos.',
  'z. B. Beim Speichern eines Termins kam eine Fehlermeldung.': 'e.g. An error appeared when saving an event.',
  '{n} technische Meldungen, ohne Termine, Notizen oder Tagebuch.': '{n} technical messages, without events, notes or journal.',
});

/* ---------- Angemeldete Geräte ---------- */
// Jede Installation hat eine zufällige Geräte-ID (gilt für alle Profile auf diesem Gerät) und einen groben Namen.
// Abmelden eines anderen Geräts: Der Server beendet dessen Sitzung sofort (ab hk-v74), seine Gruppenschlüssel sind weg.
// „Alle anderen abmelden“ beendet zusätzlich sofort alle anderen Sitzungen auf dem Server.
const devId = () => { let d = store.get('hk.devId', null); if (!d) { d = uid(); store.set('hk.devId', d); } return d; };
function devLabel() {
  const ua = navigator.userAgent, pf = navigator.userAgentData?.platform || '';
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Mac/.test(ua + pf) ? 'Mac' : /Win/.test(ua + pf) ? 'Windows' : /Linux|CrOS/.test(ua + pf) ? 'Linux' : T('Gerät');
  const br = /Edg\//.test(ua) ? 'Edge' : /Firefox|FxiOS/.test(ua) ? 'Firefox' : /Chrome|CriOS/.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : '';
  const app = matchMedia('(display-mode: standalone)').matches || navigator.standalone ? ` (${T('App')})` : '';
  return `${os}${br ? ` · ${br}` : ''}${app}`;
}
const devSeenKey = pid => `hk.devSeen.${pid}`, devSidKey = pid => `hk.devSid.${pid}`;
const sessId = at => { try { return JSON.parse(atob(at.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).session_id || ''; } catch { return ''; } };
async function devSeen(force = false) {
  const p = S.profile;
  if (!p || S.screen !== 'app' || !navigator.onLine || typeof acct !== 'function' || !acct(p.id) || acct(p.id).needLogin) return;
  // Nach jeder neuen Anmeldung sofort melden: So kennt der Server die Sitzung dieses Geräts und kann sie beenden
  const sid = sessId(acct(p.id).at);
  if (!force && Date.now() - store.get(devSeenKey(p.id), 0) < 3600000 && sid === store.get(devSidKey(p.id), '')) return;
  store.set(devSeenKey(p.id), Date.now());
  store.set(devSidKey(p.id), sid);
  const gk = typeof GK !== 'undefined' && GK.pid === p.id ? GK.me?.dev || null : null;
  let r;
  try { r = await sbRpc(p.id, 'dev_seen', { p_device: devId(), p_label: devLabel(), p_gk: gk }); } catch { return; } // ohne Server-Update: still weiter
  if (r?.revoked && S.profile?.id === p.id) {
    // Auf einem anderen Gerät abgemeldet: Sitzung hier beenden, Daten bleiben im Konto. Beim nächsten Mal PIN eingeben.
    patchAcct(p.id, { at: '', rt: '', exp: 0, needLogin: true });
    toast('Dieses Gerät wurde in deinem Konto abgemeldet. Melde dich mit deiner PIN wieder an.');
    if (typeof cloudSoon === 'function') cloudSoon(500);
  }
}
setTimeout(() => devSeen(), 5000);
setInterval(() => { if (!document.hidden) devSeen(); }, 10 * 60000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) devSeen(); });

const devicesMenuHTML = () => (typeof hasAcct === 'function' && hasAcct() ? `<div class="menu-group"><button class="mitem" data-action="devices"><span>${T('Angemeldete Geräte')}<small class="msub">${T('Sehen, wo du angemeldet bist, und Geräte abmelden')}</small></span></button></div>` : '');
const relDays = t => { const d = Math.floor((Date.now() - Date.parse(t)) / 86400000); return d <= 0 ? T('heute') : d === 1 ? T('gestern') : T('vor {n} Tagen', { n: d }); };
async function devicesDialog() {
  const pid = S.profile.id;
  openModal(`<h2 class="m-title" id="dev-title" tabindex="-1">${T('Angemeldete Geräte')}</h2><div class="dev-box"><p class="help" role="status">${T('Wird geladen …')}</p><div class="m-actions"><button class="btn soft" data-action="close-modal">${T('Schließen')}</button></div></div>`, { label: 'dev-title' });
  $('#dev-title', modalLayer)?.focus();
  await devSeen(true);
  let list;
  try { list = await sbRpc(pid, 'dev_list', {}); }
  catch (e) {
    const box = $('.dev-box', modalLayer);
    if (box) box.innerHTML = `<p class="help">${e?.status === 404 ? T('Diese Übersicht ist auf dem Server noch nicht eingerichtet.') : esc(e?.message || T('Gerade nicht erreichbar. Versuch es gleich noch einmal.'))}</p><div class="m-actions"><button class="btn soft" data-action="close-modal">${T('Schließen')}</button></div>`;
    return;
  }
  const me = devId();
  const box = $('.dev-box', modalLayer);
  if (!box) return;
  if (box.contains(document.activeElement)) $('#dev-title', modalLayer)?.focus();
  box.innerHTML = `<ul class="dev-list">${(list || []).map(d => `<li class="dev-row"><span><b>${esc(d.label || T('Gerät'))}</b>${d.id === me ? ` <span class="dev-this">${T('Dieses Gerät')}</span>` : ''}<small>${T('Zuletzt aktiv {d}', { d: relDays(d.seen_at) })} · ${T('seit {d}', { d: new Date(d.created_at).toLocaleDateString(LOC()) })}</small></span>${d.id === me ? '' : `<button type="button" class="btn soft sm" data-dev-out="${esc(d.id)}">${T('Abmelden')}</button>`}</li>`).join('')}</ul>
    <p class="help">${T('Ein abgemeldetes Gerät kommt nicht mehr an dein Konto. Was schon auf dem Gerät gespeichert ist, bleibt dort, geschützt durch die Gerätesperre und deine PIN. Handy verloren? Dann „Alle anderen Geräte abmelden“ und danach die PIN ändern.')}</p>
    <div class="m-actions"><button type="button" class="btn danger sm" data-dev-all>${T('Alle anderen Geräte abmelden')}</button><button class="btn primary" data-action="close-modal">${T('Fertig')}</button></div>`;
  box.addEventListener('click', async ev => {
    const one = ev.target.closest('[data-dev-out]'), all = ev.target.closest('[data-dev-all]');
    if (one) {
      one.disabled = true;
      try { const r = await sbRpc(pid, 'dev_revoke', { p_device: one.dataset.devOut }); one.closest('li').remove(); toast(r?.now === false ? 'Das Gerät wird abgemeldet, sobald es das nächste Mal online ist' : 'Gerät abgemeldet'); }
      catch (e) { one.disabled = false; toast(e?.message || 'Hat nicht geklappt'); }
    }
    if (all) {
      const ok = await confirmDialog({ title: T('Alle anderen Geräte abmelden?'), text: T('Auf allen anderen Geräten musst du dich danach mit deiner PIN neu anmelden. Dieses Gerät bleibt angemeldet.'), ok: 'Abmelden' });
      if (!ok) return;
      try {
        for (const d of list || []) if (d.id !== me) await sbRpc(pid, 'dev_revoke', { p_device: d.id }).catch(() => {});
        const res = await sbFetch('/auth/v1/logout?scope=others', { method: 'POST', headers: { Authorization: `Bearer ${await sbToken(pid)}` } });
        if (!res.ok && res.status !== 204) throw new Error(T('Hat nicht geklappt. Versuch es noch einmal.'));
        toast('Alle anderen Geräte sind abgemeldet');
      } catch (e) { toast(e?.message || 'Hat nicht geklappt'); }
    }
  });
}
actions.devices = () => devicesDialog();
Object.assign(EN, {
  'Angemeldete Geräte': 'Signed-in devices',
  'Sehen, wo du angemeldet bist, und Geräte abmelden': 'See where you are signed in and sign devices out',
  'Wird geladen …': 'Loading …',
  'Diese Übersicht ist auf dem Server noch nicht eingerichtet.': 'This overview is not set up on the server yet.',
  'Gerade nicht erreichbar. Versuch es gleich noch einmal.': 'Not reachable right now. Please try again shortly.',
  'Dieses Gerät': 'This device',
  'Zuletzt aktiv {d}': 'Last active {d}',
  'seit {d}': 'since {d}',
  'heute': 'today', 'gestern': 'yesterday', 'vor {n} Tagen': '{n} days ago',
  'Gerät': 'Device', 'App': 'app',
  'Ein abgemeldetes Gerät kommt nicht mehr an dein Konto. Was schon auf dem Gerät gespeichert ist, bleibt dort, geschützt durch die Gerätesperre und deine PIN. Handy verloren? Dann „Alle anderen Geräte abmelden“ und danach die PIN ändern.': 'A signed-out device can no longer reach your account. What is already stored on the device stays there, protected by the device lock and your PIN. Lost your phone? Use “Sign out all other devices” and then change your PIN.',
  'Das Gerät wird abgemeldet, sobald es das nächste Mal online ist': 'The device will be signed out the next time it is online',
  'Alle anderen Geräte abmelden': 'Sign out all other devices',
  'Alle anderen Geräte abmelden?': 'Sign out all other devices?',
  'Auf allen anderen Geräten musst du dich danach mit deiner PIN neu anmelden. Dieses Gerät bleibt angemeldet.': 'You will need to sign in again with your PIN on all other devices. This device stays signed in.',
  'Gerät abgemeldet': 'Device signed out',
  'Alle anderen Geräte sind abgemeldet': 'All other devices are signed out',
  'Hat nicht geklappt': 'That didn’t work',
  'Hat nicht geklappt. Versuch es noch einmal.': 'That didn’t work. Please try again.',
  'Dieses Gerät wurde in deinem Konto abgemeldet. Melde dich mit deiner PIN wieder an.': 'This device was signed out of your account. Sign in again with your PIN.',
});

/* ---------- Echtzeit-Abgleich ---------- */
// Ändert ein anderes Gerät oder ein Mitglied etwas, kommt über Supabase Realtime (Broadcast) nur ein Klopfzeichen „sync“,
// nie Inhalt. Dann holt sich die App die Änderung wie beim normalen Abgleich. Läuft nur, solange die App sichtbar ist.
// Themen: eigenes Konto (aus ID und Anmelde-E-Mail gehasht, Freunde kennen es nicht), je geteilter Termin, je Gruppe.
const RT = { ws: null, pid: null, ref: 0, joined: new Map(), want: new Set(), out: new Set(), outT: 0, hb: 0, retry: 0, retryT: 0, hideT: 0, own: '', lastIn: {}, inT: {} };
const rtOn = () => typeof sbOn === 'function' && sbOn() && typeof WebSocket === 'function';
const rtAcct = () => { const pid = S.profile?.id; const a = pid && acct(pid); return a && a.uid && !a.needLogin ? { pid, a } : null; };
async function rtOwnTopic(a) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`hk-rt:${a.uid}:${a.login || ''}`));
  return 'hk-u-' + [...new Uint8Array(buf)].slice(0, 16).map(b => b.toString(16).padStart(2, '0')).join('');
}
const rtShareIds = pid => Object.keys((typeof shareState === 'function' && shareState(pid)) || {}).filter(id => /^[0-9a-f-]{36}$/i.test(id));
const rtGroupIds = () => (GM.pid === S.profile?.id && GM.st ? Object.values(GM.st.groups).filter(g => g.status === 'accepted').map(g => g.id) : []);
async function rtTopics() {
  const c = rtAcct();
  if (!c) return new Set();
  RT.own = await rtOwnTopic(c.a);
  const t = new Set([RT.own]);
  for (const id of rtShareIds(c.pid).slice(0, 50)) t.add(`hk-s-${id}`);
  for (const id of rtGroupIds().slice(0, 50)) t.add(`hk-g-${id}`);
  return t;
}
function rtSend(msg) { if (RT.ws?.readyState === 1) RT.ws.send(JSON.stringify({ ...msg, ref: String(++RT.ref) })); }
function rtJoin(topic) {
  if (RT.joined.has(topic)) return;
  const jr = String(++RT.ref);
  RT.joined.set(topic, jr);
  rtSend({ topic: `realtime:${topic}`, event: 'phx_join', join_ref: jr, payload: { config: { broadcast: { self: false, ack: false }, presence: { key: '' }, postgres_changes: [], private: false } } });
}
function rtLeave(topic) {
  const jr = RT.joined.get(topic);
  if (!jr) return;
  RT.joined.delete(topic);
  rtSend({ topic: `realtime:${topic}`, event: 'phx_leave', join_ref: jr, payload: {} });
}
async function rtRefresh() {
  if (!rtOn() || document.hidden || !rtAcct()) { rtStop(); return; }
  if (RT.pid !== S.profile.id) { rtStop(); RT.pid = S.profile.id; }
  RT.want = await rtTopics();
  if (!RT.ws) { if (!RT.retryT) rtConnect(); return; }
  if (RT.ws.readyState !== 1) return;
  for (const t of [...RT.joined.keys()]) if (!RT.want.has(t)) rtLeave(t);
  for (const t of RT.want) rtJoin(t);
}
function rtConnect() {
  const url = SB.url().replace(/^http/, 'ws') + `/realtime/v1/websocket?apikey=${encodeURIComponent(SB.key())}&vsn=1.0.0`;
  let ws;
  try { ws = new WebSocket(url); } catch { return; }
  RT.ws = ws;
  RT.joined.clear();
  ws.onopen = () => {
    RT.retry = 0;
    for (const t of RT.want) rtJoin(t);
    clearInterval(RT.hb);
    RT.hb = setInterval(() => rtSend({ topic: 'phoenix', event: 'heartbeat', payload: {} }), 25000);
    rtFlushOut();
  };
  ws.onmessage = ev => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (m?.event !== 'broadcast' || m.payload?.event !== 'sync') return;
    const topic = String(m.topic || '').replace(/^realtime:/, '');
    if (RT.joined.has(topic)) rtIncoming(topic);
  };
  ws.onclose = () => {
    if (RT.ws !== ws) return;
    clearInterval(RT.hb);
    RT.ws = null;
    RT.joined.clear();
    if (document.hidden || !rtAcct()) return;
    // Neu verbinden, mit wachsender Pause (höchstens 5 Minuten)
    const wait = Math.min(300000, 2000 * 2 ** RT.retry++);
    clearTimeout(RT.retryT);
    RT.retryT = setTimeout(() => { RT.retryT = 0; rtRefresh().catch(() => {}); }, wait);
  };
}
function rtStop() {
  clearInterval(RT.hb); clearTimeout(RT.retryT); RT.retryT = 0;
  const ws = RT.ws;
  RT.ws = null; RT.joined.clear(); RT.pid = null;
  if (ws) try { ws.close(); } catch {}
}
// Klopfzeichen bekommen: höchstens alle 3 Sekunden je Art abgleichen
function rtIncoming(topic) {
  const kind = topic.startsWith('hk-g-') ? 'g' : 'c';
  const run = () => {
    RT.lastIn[kind] = Date.now(); RT.inT[kind] = 0;
    const pid = S.profile?.id;
    if (!pid) return;
    if (kind === 'g') { if (typeof gmSync === 'function') gmSync(pid).catch(() => {}); }
    else if (typeof cloudSoon === 'function') cloudSoon(300);
  };
  if (RT.inT[kind]) return;
  const wait = Math.max(0, 3000 - (Date.now() - (RT.lastIn[kind] || 0)));
  RT.inT[kind] = setTimeout(run, wait);
}
// Eigene Änderung erfolgreich gesendet: den anderen kurz Bescheid geben (gesammelt, nach 1,5 Sekunden)
function rtPing(topics) {
  for (const t of topics) RT.out.add(t);
  clearTimeout(RT.outT);
  RT.outT = setTimeout(rtFlushOut, 1500);
}
function rtFlushOut() {
  if (!RT.ws || RT.ws.readyState !== 1 || !RT.out.size) return;
  for (const t of RT.out) {
    if (!RT.joined.has(t)) rtJoin(t);
    rtSend({ topic: `realtime:${t}`, event: 'broadcast', join_ref: RT.joined.get(t), payload: { type: 'broadcast', event: 'sync', payload: {} } });
  }
  RT.out.clear();
}
const RT_GROUP_READ = new Set(['g_sync', 'g_keys']);
function rtAfterRpc(pid, fn, args) {
  if (pid !== S.profile?.id || !RT.own) return;
  const a = args || {};
  if (fn === 'put_doc') rtPing([RT.own]);
  else if (['update_share', 'respond', 'leave_share', 'delete_share', 'remove_member', 'set_member'].includes(fn)) {
    const sid = a.p_id || a.p_share;
    rtPing([RT.own, ...(sid ? [`hk-s-${sid}`] : [])]);
  } else if (fn.startsWith('g_') && !RT_GROUP_READ.has(fn)) {
    const gids = a.p_group ? [a.p_group] : rtGroupIds();
    rtPing([RT.own, ...gids.map(id => `hk-g-${id}`)]);
  }
}
if (typeof sbRpc === 'function') {
  const sbRpc0 = sbRpc;
  // eslint-disable-next-line no-global-assign
  sbRpc = async function (pid, fn, args) {
    const r = await sbRpc0(pid, fn, args);
    try { rtAfterRpc(pid, fn, args); } catch {}
    return r;
  };
}
// Nach jedem Abgleich die Themen auffrischen (neue Gruppe, neuer geteilter Termin)
for (const name of ['cloudSync', 'gmSync']) {
  const f0 = window[name];
  if (typeof f0 !== 'function') continue;
  window[name] = async function (...args) {
    try { return await f0.apply(this, args); } finally { setTimeout(() => rtRefresh().catch(() => {}), 0); }
  };
}
document.addEventListener('visibilitychange', () => {
  clearTimeout(RT.hideT);
  // Kurz weggeschaut (z. B. Foto ausgewählt): Verbindung bleibt; nach 30 Sekunden im Hintergrund wird sie getrennt
  if (document.hidden) RT.hideT = setTimeout(rtStop, 30000);
  else rtRefresh().catch(() => {});
});
setTimeout(() => rtRefresh().catch(() => {}), 3000);

/* ---------- Kalender-Abos (.ics-Link) ---------- */
// Ein Abo: { id, url, name, color, at, count, err }. Die Liste gehört zu diesem Gerät (hk.subs.<pid>); die Termine selbst
// werden normale Notizen und Einträge mit fester ID, darum landen sie per Abgleich auch auf den anderen Geräten, ohne doppelt zu werden.
// Abgerufen wird über die Server-Funktion „ics“, darum nur mit Konto.
const SUB_PAST = 30, SUB_AHEAD = 365, SUB_MAX = 1500, SUB_EVERY = 12 * 3600e3;
const subsKey = () => `hk.subs.${S.profile?.id}`;
const subsList = () => (S.profile ? store.get(subsKey(), []) : []);
const subsSave = l => store.set(subsKey(), l);
const subUrl = raw => {
  let s = String(raw || '').trim().replace(/^webcals?:\/\//i, 'https://');
  if (!s) return null;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = `https://${s}`;
  try { const u = new URL(s); return u.protocol === 'https:' && u.hostname.includes('.') ? u.href : null; } catch { return null; }
};
async function subHash(s) {
  const b = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  return [...b].slice(0, 10).map(x => x.toString(16).padStart(2, '0')).join('');
}
class SubError extends Error {}
async function subFetch(url) {
  // Über die eigene Server-Funktion: Die App selbst darf wegen ihrer Sicherheitsregeln (CSP) keine fremden Server abfragen
  const pid = S.profile?.id;
  if (!(typeof acct === 'function' && acct(pid))) throw new SubError(T('Dieser Kalender lässt sich nur mit Konto abonnieren (Profilmenü → Konto).'));
  const res = await sbFetch('/functions/v1/ics', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await sbToken(pid)}` }, body: JSON.stringify({ url }) });
  if (res.ok) return res.text();
  let e = null;
  try { e = (await res.json())?.error; } catch { /* leer */ }
  if (res.status === 404 && !e) throw new SubError(T('Kalender-Abos sind auf dem Server noch nicht eingerichtet.'));
  throw new SubError(({
    url: T('Diese Adresse geht nicht. Nötig ist ein öffentlicher Link mit https:// oder webcal://.'),
    size: T('Der Kalender ist zu groß (höchstens 3 MB).'),
    notics: T('Unter diesem Link steht kein Kalender (.ics).'),
    timeout: T('Der Kalender-Server antwortet nicht.'),
    rate: T('Zu viele Abrufe. Versuch es in 10 Minuten noch einmal.'),
  })[e] || T('Der Kalender ließ sich gerade nicht laden.'));
}
// Kalender → gewünschte Notizen und Einträge (alles mit fester ID)
async function subPlan(sub, text) {
  const cal = parseIcs(text, sub.name);
  const items = icsItems(cal);
  const today = todayIso(), from = iso(addDays(parse(today), -SUB_PAST)), to = iso(addDays(parse(today), SUB_AHEAD));
  const notes = new Map(), entries = new Map();
  const add = async (it, date, end) => {
    if (entries.size >= SUB_MAX) return;
    if ((end || date) < from || date > to) return;
    const nid = `sub-${sub.id}-${await subHash(it.title.toLowerCase())}`;
    if (!notes.has(nid)) notes.set(nid, { title: it.title, time: !!(it.time || it.rtime) });
    const time = end ? null : it.time || null;
    const id = `sub-${sub.id}-${await subHash(JSON.stringify([nid, date, end, time, it.details || '', ...(end && it.rtime ? [it.rtime] : [])]))}`;
    entries.set(id, { id, noteId: nid, date, end, time, rtime: end ? it.rtime || null : null, details: it.details || '' });
  };
  for (const it of items) {
    if (!it.rule) { await add(it, it.date, it.end || null); continue; }
    const r = it.rule;
    for (let d = parse(r.start > from ? r.start : from); iso(d) <= to && (!r.until || iso(d) <= r.until); d = addDays(d, 1)) {
      const ds = iso(d);
      if (occursRaw(r, ds) && !it.skips.has(ds)) await add(it, ds, null);
    }
  }
  return { name: cal.name, notes, entries };
}
async function subApply(sub, plan) {
  const pid = S.profile.id, today = todayIso();
  const left = () => S.profile?.id !== pid; // Profil inzwischen gewechselt: nichts in das andere schreiben
  const gone = [];
  // Was nicht mehr im Kalender steht, verschwindet (auch auf den anderen Geräten)
  for (const e of S.entries.filter(x => x.sub === sub.id && !plan.entries.has(x.id))) { if (left()) return null; await DB.del('entries', e.id); gone.push(e.id); }
  if (left()) return null;
  const goneSet = new Set(gone);
  S.entries = S.entries.filter(e => !goneSet.has(e.id));
  for (const n of S.notes.filter(x => x.sub === sub.id && !plan.notes.has(x.id) && !S.entries.some(e => e.noteId === x.id))) { if (left()) return null; await DB.del('notes', n.id); gone.push(n.id); }
  if (left()) return null;
  const goneN = new Set(gone);
  S.notes = S.notes.filter(n => !goneN.has(n.id));
  if (typeof addTombs === 'function') addTombs(pid, gone);
  let added = 0;
  for (const [nid, x] of plan.notes) {
    if (S.notes.some(n => n.id === nid)) continue;
    const n = { id: nid, profileId: pid, title: cutStr(x.title, 60), color: sub.color, recur: null, sub: sub.id, createdAt: Date.now() };
    n.type = !x.time && autoType(n) === 'special' ? 'special' : 'event';
    await DB.put('notes', n);
    if (left()) return null;
    S.notes.push(n);
  }
  S.notes.sort((a, b) => a.title.localeCompare(b.title, 'de'));
  for (const [id, x] of plan.entries) {
    if (S.entries.some(e => e.id === id)) continue;
    const e = { id, profileId: pid, noteId: x.noteId, date: x.date, status: !x.end && x.date < today ? 'done' : 'planned', sub: sub.id, createdAt: Date.now() };
    if (x.end) { e.end = x.end; if (x.rtime) e.rtime = x.rtime; }
    else if (x.time) { e.time = x.time; e.timeAt = Date.now(); }
    if (x.details) { e.details = x.details; e.detailsAt = Date.now(); }
    await DB.put('entries', e);
    if (left()) return null;
    S.entries.push(e);
    added++;
  }
  return { added, removed: gone.length };
}
async function subRefresh(id, { quiet = false } = {}) {
  const sub = subsList().find(x => x.id === id);
  if (!sub) return null;
  let res = null, err = '';
  const pid = S.profile.id;
  try {
    const plan = await subPlan(sub, await subFetch(sub.url));
    if (S.profile?.id !== pid) return null;
    res = await subApply(sub, plan);
    if (!res) return null;
    if (!sub.named && plan.name) sub.name = plan.name.slice(0, 60);
    sub.count = plan.entries.size;
  } catch (e) {
    err = e instanceof SubError ? e.message : T('Der Kalender ließ sich gerade nicht lesen.');
    if (!(e instanceof SubError)) console.warn(e);
  }
  if (S.profile?.id !== pid) return null;
  const l = subsList().map(x => (x.id === id ? { ...x, name: sub.name, count: sub.count, at: Date.now(), err } : x));
  subsSave(l);
  if (res && (res.added || res.removed)) { refreshAll(); if (typeof cloudSoon === 'function') cloudSoon(); }
  if (!quiet && err) toast(err);
  return res;
}
async function subsRefreshDue() {
  if (!S.profile || !navigator.onLine) return;
  const pid = S.profile.id;
  for (const s of subsList()) if (S.profile?.id === pid && Date.now() - (s.at || 0) > SUB_EVERY) await subRefresh(s.id, { quiet: true });
}
async function subRemove(id) {
  const sub = subsList().find(x => x.id === id);
  if (!sub) return;
  const ok = await confirmDialog({ title: T('Abo beenden?'), text: T('Die Termine aus „{n}“ verschwinden aus dem Kalender, auch auf deinen anderen Geräten.', { n: esc(sub.name) }), ok: 'Beenden' });
  if (!ok) return;
  subsSave(subsList().filter(x => x.id !== id));
  await subApply(sub, { notes: new Map(), entries: new Map() });
  // Notizen, an denen noch eigene Einträge hängen, bleiben als normale Notizen
  for (const n of S.notes.filter(x => x.sub === id)) { delete n.sub; await DB.put('notes', n); }
  refreshAll();
  if (typeof cloudSoon === 'function') cloudSoon();
}
function subsDialogHTML() {
  const l = subsList();
  return `<h2 class="m-title">${T('Kalender abonnieren')}</h2>
    ${l.length ? `<ul class="sub-list">${l.map(s => `<li class="sub-row" style="--c:${colorOf(s.color)}"><i></i><span><b>${esc(s.name)}</b>
      <small>${esc(new URL(s.url).hostname)} · ${s.err ? `<span class="sub-err">${esc(s.err)}</span>` : s.at ? T('{c} Termine, aktualisiert {d}', { c: s.count || 0, d: new Date(s.at).toLocaleString(LOC(), { dateStyle: 'short', timeStyle: 'short' }) }) : T('Wird geladen …')}</small></span>
      <button type="button" class="btn soft sm" data-sub-go="${esc(s.id)}">${T('Aktualisieren')}</button><button type="button" class="btn soft sm" data-sub-del="${esc(s.id)}">${T('Beenden')}</button></li>`).join('')}</ul>` : ''}
    <form class="sub-add">
      <div class="field"><label for="sub-url">${T('Link zum Kalender')}</label><input id="sub-url" name="url" type="text" inputmode="url" placeholder="webcal://… / https://….ics" required autocomplete="off" autocapitalize="off" spellcheck="false"></div>
      <div class="field"><label for="sub-name">${T('Name (optional)')}</label><input id="sub-name" name="name" maxlength="60" autocomplete="off"></div>
      <p class="help">${T('Den Link findest du zum Beispiel in Google Kalender unter Einstellungen → Kalender → „Öffentliche Adresse im iCal-Format“ oder in Apple Kalender unter „Teilen“ → „Öffentlicher Kalender“. Änderungen kommen aus dem Original-Kalender. Aktualisiert wird beim Öffnen der App, höchstens alle 12 Stunden.')}</p>
      <div class="m-actions"><button type="button" class="btn soft" data-action="close-modal">${T('Fertig')}</button><button class="btn primary">${T('Abonnieren')}</button></div>
    </form>`;
}
function subsDialog() {
  openModal(`<div class="subs-box">${subsDialogHTML()}</div>`);
  const box = $('.subs-box', modalLayer);
  const redraw = () => { if (box.isConnected) box.innerHTML = subsDialogHTML(); };
  box.addEventListener('click', async ev => {
    const go = ev.target.closest('[data-sub-go]'), del = ev.target.closest('[data-sub-del]');
    if (go) { go.disabled = true; const r = await subRefresh(go.dataset.subGo); if (r) toast(T('{c} neu, {r} entfernt', { c: r.added, r: r.removed })); redraw(); }
    if (del) { await subRemove(del.dataset.subDel); if (!box.isConnected) subsDialog(); else redraw(); }
  });
  box.addEventListener('submit', async ev => {
    ev.preventDefault();
    const fd = new FormData(ev.target), url = subUrl(fd.get('url')), name = String(fd.get('name') || '').trim();
    if (!url) { toast(T('Diese Adresse geht nicht. Nötig ist ein öffentlicher Link mit https:// oder webcal://.')); return; }
    if (subsList().some(x => x.url === url)) { toast(T('Diesen Kalender hast du schon abonniert.')); return; }
    const sub = { id: uid().replace(/-/g, '').slice(0, 12), url, name: name || new URL(url).hostname, named: !!name, color: nextColor(), at: 0, count: 0, err: '' };
    subsSave([...subsList(), sub]);
    redraw();
    const r = await subRefresh(sub.id);
    if (r) toast(T('{c} Termine abonniert', { c: r.added }));
    else { subsSave(subsList().filter(x => x.id !== sub.id)); }
    redraw();
  });
}
actions.subs = () => subsDialog();
setTimeout(() => subsRefreshDue().catch(() => {}), 8000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) subsRefreshDue().catch(() => {}); });
if (typeof EN === 'object') Object.assign(EN, {
  'Kalender abonnieren': 'Subscribe to a calendar',
  'Schul-, Müll- oder Arbeitskalender über einen Link, bleibt aktuell': 'School, bin collection or work calendar via a link, stays up to date',
  'Dieser Kalender lässt sich nur mit Konto abonnieren (Profilmenü → Konto).': 'This calendar can only be subscribed to with an account (profile menu → Account).',
  'Kalender-Abos sind auf dem Server noch nicht eingerichtet.': 'Calendar subscriptions are not set up on the server yet.',
  'Diese Adresse geht nicht. Nötig ist ein öffentlicher Link mit https:// oder webcal://.': 'This address doesn’t work. It needs to be a public link starting with https:// or webcal://.',
  'Der Kalender ist zu groß (höchstens 3 MB).': 'The calendar is too large (3 MB at most).',
  'Unter diesem Link steht kein Kalender (.ics).': 'There is no calendar (.ics) at this link.',
  'Der Kalender-Server antwortet nicht.': 'The calendar server is not responding.',
  'Der Kalender ließ sich gerade nicht laden.': 'The calendar couldn’t be loaded right now.',
  'Der Kalender ließ sich gerade nicht lesen.': 'The calendar couldn’t be read right now.',
  'Abo beenden?': 'End subscription?',
  'Die Termine aus „{n}“ verschwinden aus dem Kalender, auch auf deinen anderen Geräten.': 'The events from “{n}” will disappear from the calendar, on your other devices too.',
  'Beenden': 'End',
  '{c} Termine, aktualisiert {d}': '{c} events, updated {d}',
  'Aktualisieren': 'Refresh',
  'Link zum Kalender': 'Calendar link',
  'Name (optional)': 'Name (optional)',
  'Den Link findest du zum Beispiel in Google Kalender unter Einstellungen → Kalender → „Öffentliche Adresse im iCal-Format“ oder in Apple Kalender unter „Teilen“ → „Öffentlicher Kalender“. Änderungen kommen aus dem Original-Kalender. Aktualisiert wird beim Öffnen der App, höchstens alle 12 Stunden.': 'You can find the link in Google Calendar under Settings → your calendar → “Public address in iCal format”, or in Apple Calendar under “Share” → “Public Calendar”. Changes come from the original calendar. It is refreshed when the app opens, at most every 12 hours.',
  'Abonnieren': 'Subscribe',
  '{c} neu, {r} entfernt': '{c} new, {r} removed',
  'Diesen Kalender hast du schon abonniert.': 'You are already subscribed to this calendar.',
  '{c} Termine abonniert': '{c} events subscribed',
});
