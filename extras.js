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
    const next = es.filter(e => e.date > today).map(e => e.date).sort()[0];
    const when = [past ? T('Zuletzt {d}', { d: fmtShort(past) }) : '', next ? T('Nächstes Mal {d}', { d: fmtShort(next) }) : ''].filter(Boolean).join(' · ');
    const textHit = n.text && hit(n.text) && !hit(n.title);
    out.push({ g: 'own', rank: hit(n.title) ? 0 : 1, at: next || past || '', html: `<b>${esc(n.title)}</b><small>${T(TYPE_NAME[typeOf(n)] || 'Notiz')}${when ? ` · ${esc(when)}` : ''}${textHit ? `<br>${esc(snippet(n.text, words[0]))}` : ''}</small>`, color: n.color, go: { a: 'note', id: n.id } });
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
  return out.sort((a, b) => a.rank - b.rank || String(b.at).localeCompare(String(a.at))).slice(0, 60);
}
let searchHits = [];
function searchRender(box, q) {
  searchHits = searchRun(q);
  const list = $('.sr-list', box), info = $('.sr-info', box);
  info.textContent = srFold(q).trim().length < 2 ? T('Mindestens 2 Buchstaben') : searchHits.length ? T(searchHits.length === 1 ? '1 Treffer' : '{n} Treffer', { n: searchHits.length }) : T('Nichts gefunden');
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
  if (go.a === 'diary') { if (S.view !== 'calendar') actions.tab({ dataset: { tab: 'calendar' } }); await openDay(go.date, false, 'diary'); return; }
  if (go.a === 'group' || go.a === 'page') {
    actions.tab({ dataset: { tab: 'shared' } });
    if (typeof gmOpen === 'function') gmOpen(go.gid || go.id);
    if (go.a === 'page' && typeof gmPage === 'function') setTimeout(() => gmPage(go.id), 50);
  }
}
// „/“ oder Strg/⌘+K öffnet die Suche (nicht beim Schreiben in einem Feld)
document.addEventListener('keydown', ev => {
  if (S.screen !== 'app' || !modalLayer.hidden) return;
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
  if (JSON.stringify(w) === JSON.stringify(n.who || null)) return false;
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
      T('Auf dem Server liegen außerdem nur verschlüsselte Kopien dieser Daten (Online-Sicherung) und die Konto-Angaben oben.'),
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
  'my-data': () => exportMyData(),
});

// Einträge im Profilmenü (Reiter „Konto“, Abschnitt „Sicherung und Daten“)
const extrasMenuHTML = () => `
        <button class="mitem" data-action="my-data"><span>${T('Alle meine Daten herunterladen')}<small class="msub">${T('Konto, Freunde, Gruppenbeiträge, Termine, Tagebuch und Fotos als ZIP')}</small></span></button>
        <button class="mitem" data-action="feedback"><span>${T('Problem melden')}<small class="msub">${T('Optional mit Fehlerprotokoll, ohne deine Inhalte')}</small></span></button>`;
