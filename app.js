'use strict';

/* ---------- Grundlagen ---------- */

const COLORS = [
  ['salbei', '#6F9C7E', 'Salbei'],
  ['himmel', '#5E8FCB', 'Himmel'],
  ['lavendel', '#8E7FC7', 'Lavendel'],
  ['rose', '#CF7F99', 'Rosé'],
  ['ocker', '#C3912F', 'Ocker'],
  ['petrol', '#2F8189', 'Petrol'],
  ['koralle', '#D46F4E', 'Koralle'],
  ['schiefer', '#717C8E', 'Schiefer'],
];
const MAX_REC_SECONDS = 300;
const AUTO_LOCK_MS = 2 * 60 * 1000;

const $ = (sel, root = document) => root.querySelector(sel);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2, 12));
const pad = n => String(n).padStart(2, '0');
const iso = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parse = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const todayIso = () => iso(new Date());
const addDays = (d, n) => { const x = new Date(d.getFullYear(), d.getMonth(), d.getDate()); x.setDate(x.getDate() + n); return x; };
const startOfWeek = d => addDays(d, -((d.getDay() + 6) % 7));
const fmt = (s, o) => parse(s).toLocaleDateString(LOC(), o);
const fmtShort = s => fmt(s, { day: '2-digit', month: '2-digit', year: 'numeric' });
const fmtLong = s => fmt(s, { weekday: 'long', day: 'numeric', month: 'long' });
const colorOf = key => (COLORS.find(c => c[0] === key) || COLORS[0])[1];
const fmtDur = sec => `${Math.floor(sec / 60)}:${pad(Math.floor(sec % 60))}`;
// Kürzen, ohne ein Emoji in der Mitte zu zerschneiden (ein halbes nimmt der Server nicht an)
const cutStr = (s, n) => String(s || '').slice(0, n).replace(/[\uD800-\uDBFF]$/, '');
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* privater Modus */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* egal */ } },
};

let MONTH_SHORT = ['Jan', 'Feb', 'Mär', 'Apr', 'Mai', 'Jun', 'Jul', 'Aug', 'Sep', 'Okt', 'Nov', 'Dez'];
let MONTH_LONG = ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];
function isoWeek(d) {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const y = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  return Math.ceil(((t - y) / 86400000 + 1) / 7);
}

// Zeiträume (z. B. Urlaub): ein Eintrag mit date = Start und end = Ende. Nie überfällig, nach dem Ende automatisch erledigt.
const isRange = e => !!e.end && e.end > e.date;
const endOf = e => (isRange(e) ? e.end : e.date);
const covers = (e, ds) => e.date <= ds && ds <= endOf(e);
const rangeOver = e => isRange(e) && e.end < todayIso();
// Ein Zeitraum hat keinen Haken: vor dem Ende geplant bzw. laufend, danach erledigt
const eStatus = e => (isRange(e) ? (rangeOver(e) ? 'done' : 'planned') : e.status);
const rangeRunning = e => isRange(e) && e.date <= todayIso() && todayIso() <= e.end;
// Zeiträume von Notizen mit „Andere Aufgaben in dieser Zeit aussetzen“ (z. B. Urlaub) setzen wiederkehrende Aufgaben aus
// Urlaub und Ferien auch in Zusammensetzungen („Sommerferien“), Reise und Kur nur am Wortanfang (nicht „Preise“, „Kurs“)
const PAUSE_WORDS = /urlaub|ferien|holiday|vacation|(^|[^a-zäöüß])(reise|verreist|kur\b|trip\b)/i;
const isPaused = ds => S.entries.some(e => (isRange(e) ? covers(e, ds) : e.date === ds) && noteById(e.noteId)?.pause);
// Art einer Notiz: Aufgabe, Termin, Besonderer Tag (z. B. Geburtstag) oder Notiz. Ohne gespeicherte Art wird sie erraten.
const TYPES = ['task', 'event', 'special', 'note'];
const TYPE_NAME = { task: 'Aufgabe', event: 'Termin', special: 'Besonderer Tag', note: 'Notiz' };
// Nur ganze Wörter: „Geburtstag Oma“ ja, „Geburtstagsgeschenk kaufen“ nein
const SPECIAL_WORDS = /(^|[^\p{L}])(geburtstag|jahrestag|hochzeitstag|birthday|anniversary)(?![\p{L}])/iu;
// Uhrzeit vor Wort: Eine Geburtstagsfeier um 15 Uhr ist ein Termin. Wiederkehrendes mit Uhrzeit (z. B. Müll um 7) bleibt eine Aufgabe.
function autoType(n) {
  if (!n) return 'task';
  const rules = [n.recur, ...(n.recurPast || [])].filter(Boolean);
  const timed = rules.some(r => validTime(r.time)) || S.entries.some(e => e.noteId === n.id && validTime(e.time));
  if (!timed && SPECIAL_WORDS.test(n.title || '')) return 'special';
  return timed && !rules.length ? 'event' : 'task';
}
const typeOf = n => (n && TYPES.includes(n.type) ? n.type : autoType(n));
const isSpecialE = e => !!e && typeOf(noteById(e.noteId)) === 'special';
// Termine sind nach ihrem Tag einfach vorbei, nur Aufgaben (und Notizen) werden überfällig
const isEventE = e => !!e && typeOf(noteById(e.noteId)) === 'event';
const isPastEvent = e => isEventE(e) && eStatus(e) === 'planned' && (isRange(e) ? (e.end || e.date) : e.date) < todayIso();
// Wie im Kalender von Apple und Google: Termine und mehrtägige Zeiträume hakt man nicht ab, sie sind kommend, laufen oder sind vorbei
const noCheck = e => !isSpecialE(e) && (isEventE(e) || isRange(e));
const isOver = e => (isRange(e) ? (e.end || e.date) : e.date) < todayIso();
const isOverdue = e => !isSpecialE(e) && !isEventE(e) && (e.virtual ? e.vstate === 'overdue' : !isRange(e) && e.status === 'planned' && e.date < todayIso() && !e.missed);
const isMissed = e => !isSpecialE(e) && !isEventE(e) && (e.virtual ? e.vstate === 'missed' : !!e.missed && e.status === 'planned');
// Besonderer Tag: Alter („wird 77“), wenn das Geburtsjahr bekannt ist
const ageOf = (n, ds) => (n?.born ? parse(ds).getFullYear() - n.born : null);
const specialLabel = e => { const a = ageOf(noteById(e.noteId), e.date); return a > 0 ? T(e.date < todayIso() ? 'wurde {n}' : 'wird {n}', { n: a }) : T('Jedes Jahr'); };
const statusClass = e => (noCheck(e) ? (isOver(e) ? 'done past' : 'planned') : isPastEvent(e) ? 'done past' : eStatus(e) === 'done' ? 'done' : isOverdue(e) ? 'overdue' : isMissed(e) ? 'missed' : 'planned');
const statusLabel = e => isSpecialE(e) ? specialLabel(e) : noCheck(e) ? (isOver(e) ? T('Vorbei') : isRange(e) && e.date <= todayIso() ? T('Läuft') : '') : T(eStatus(e) === 'done' ? 'Erledigt' : isPastEvent(e) ? 'Vorbei' : isOverdue(e) ? 'Überfällig' : isMissed(e) ? 'Verpasst' : isRange(e) && e.date <= todayIso() ? 'Läuft' : 'Geplant');
const statusRank = e => (isOverdue(e) ? 0 : isMissed(e) ? 3 : eStatus(e) === 'planned' ? 1 : 2);
function fmtSpan(e) {
  if (!isRange(e)) return fmtShort(e.date);
  const a = fmtShort(e.date), b = fmtShort(e.end);
  return a.slice(6) === b.slice(6) ? `${a.slice(0, 6).replace(/\/$/, '')}–${b}` : `${a}–${b}`;
}
const sayRange = e => (isRange(e) ? T('vom {a} bis {b}', { a: fmtShort(e.date), b: fmtShort(e.end) }) : T('am {a}', { a: fmtShort(e.date) }));
const spanDays = e => dayDiff(endOf(e), e.date) + 1;

/* ---------- Wiederholungen ---------- */

let WD = ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'];

// App-Sprache wechseln: Wochentage und Monatsnamen, Länder- und Hauptstadtnamen. Gibt zurück, ob sich etwas geändert hat.
function setLang(l) {
  l = l === 'en' ? 'en' : 'de';
  const changed = l !== LANG.cur;
  LANG.cur = l;
  try { localStorage.setItem('hk.lang', l); } catch { /* ohne Speicher */ }
  document.documentElement.lang = l;
  const en = l === 'en';
  WD = en ? ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'] : ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'];
  MONTH_SHORT = en ? ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] : ['Jan', 'Feb', 'Mär', 'Apr', 'Mai', 'Jun', 'Jul', 'Aug', 'Sep', 'Okt', 'Nov', 'Dez'];
  MONTH_LONG = en ? ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
    : ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];
  if (changed) worldLang();
  return changed;
}
setLang(LANG.cur);

const langField = sel => `<fieldset class="field"><legend>Sprache / Language</legend><div class="seg sm">${[['de', 'Deutsch'], ['en', 'English']].map(([k, t]) => `<label><input type="radio" name="lang" value="${k}" ${sel === k ? 'checked' : ''}><span>${t}</span></label>`).join('')}</div></fieldset>`;
const wdIdx = d => (d.getDay() + 6) % 7;
const dayDiff = (a, b) => Math.round((parse(a) - parse(b)) / 86400000);

const lastDom = (y, m) => new Date(y, m + 1, 0).getDate();
// Monatlich gibt es vier Arten (r.mon); alles Weitere ergibt sich aus dem Bezugstag:
// ohne = am selben Tag (31. fällt in kurzen Monaten auf den letzten), nth = am 2. Dienstag, lastwd = am letzten Dienstag, last = am letzten Tag
const MON_KINDS = ['nth', 'lastwd', 'last'];
function monDom(r, y, m) {
  const st = parse(r.anchor || r.start), last = lastDom(y, m);
  if (r.mon === 'last') return last;
  if (r.mon === 'nth' || r.mon === 'lastwd') {
    const first = 1 + ((wdIdx(st) - wdIdx(new Date(y, m, 1)) + 7) % 7), k = Math.ceil(st.getDate() / 7);
    if (r.mon === 'nth' && k < 5) return first + (k - 1) * 7;
    return first + Math.floor((last - first) / 7) * 7;
  }
  return Math.min(st.getDate(), last);
}
// Neuer Bezugstag: Die Art bleibt, solange sie zum Tag passt (der 3. ist kein letzter Tag des Monats)
function monFix(r) {
  const d = parse(r.anchor), dom = d.getDate(), last = lastDom(d.getFullYear(), d.getMonth());
  if (r.mon === 'last' && dom !== last) delete r.mon;
  else if (r.mon === 'nth' && dom > 28) r.mon = 'lastwd';
  else if (r.mon === 'lastwd' && dom <= last - 7) r.mon = 'nth';
}
// r.start = ab wann die Regel gilt, r.anchor = Bezugstag für Takt und Monatstag
function occursRaw(r, ds) {
  if (!r || ds < r.start || (r.until && ds > r.until)) return false;
  const anchor = r.anchor || r.start;
  const d = parse(ds), st = parse(anchor);
  if (r.freq === 'daily') return dayDiff(ds, anchor) % r.interval === 0;
  if (r.freq === 'weekly') {
    if (!r.days.includes(wdIdx(d))) return false;
    return Math.round((startOfWeek(d) - startOfWeek(st)) / (7 * 86400000)) % r.interval === 0;
  }
  if (r.freq === 'monthly') {
    const m = (d.getFullYear() - st.getFullYear()) * 12 + d.getMonth() - st.getMonth();
    return m % r.interval === 0 && d.getDate() === monDom(r, d.getFullYear(), d.getMonth());
  }
  // Jedes Jahr am selben Tag; ein 29. Februar fällt in anderen Jahren auf den 28.
  if (r.freq === 'yearly') {
    if ((d.getFullYear() - st.getFullYear()) % r.interval || d.getMonth() !== st.getMonth()) return false;
    const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    return d.getDate() === Math.min(st.getDate(), last);
  }
  return false;
}
const occurs = (r, ds) => occursRaw(r, ds) && !(r.skips || []).includes(ds);

// Eine geänderte Regel gilt ab ihrem Start; davor gelten die alten Abschnitte weiter.
// Gehört der Termin zu einer Wiederholung (auch der erste, als eigener Eintrag gespeicherte)?
const repE = (n, e) => !!e.virtual || (!!n && !isRange(e) && !!ruleFor(n, e.date) && occursRaw(ruleFor(n, e.date), e.date));
function ruleFor(n, ds) {
  if (n.recur && ds >= n.recur.start) return n.recur;
  return (n.recurPast || []).find(r => ds >= r.start && (!r.until || ds <= r.until)) || null;
}
// Regeländerungen gelten nur für die Zukunft: Der bisherige Abschnitt bleibt bis gestern stehen
// (mit seinen Terminen, Uhrzeiten und erledigten Tagen), ab heute gilt die geänderte Fassung.
// Ein kommendes Vorkommen einer Wiederholung ändern (Datum und/oder Uhrzeit).
// all = false: nur dieses (wird ein eigener Eintrag, der alte Tag übersprungen).
// all = true: die Regel ab diesem Tag; frühere Termine bleiben, wie sie waren.
async function moveOccurrence(noteId, ds, { all = false, date = null, time } = {}) {
  const n = noteById(noteId), old = n?.recur;
  if (!old || !occursRaw(old, ds)) return { error: T('Dieser Termin gehört nicht mehr zur Wiederholung.') };
  const nd = date || ds;
  if (!all) {
    const e = await materialize(`v|${noteId}|${ds}`);
    if (!e) return { error: T('Das hat nicht geklappt. Versuch es noch einmal.') };
    if (time !== undefined) { if (time) e.time = time; else delete e.time; e.timeAt = Date.now(); }
    if (date) { if (setSkip(n, ds, true) && !e.movedFrom) e.movedFrom = ds; await DB.put('notes', n); e.date = nd; e.status = 'planned'; }
    await DB.put('entries', e);
    return { id: e.id, date: e.date };
  }
  const shift = Math.round((parse(nd) - parse(ds)) / 864e5);
  // Bei „am 2. Dienstag“ liegt der verschobene Tag jeden Monat anders: im selben Monat nach der neuen Regel suchen
  const moved = old.freq === 'monthly' && old.mon ? { ...old, anchor: nd } : null;
  if (moved) monFix(moved);
  const months = s => (parse(s).getFullYear() * 12) + parse(s).getMonth();
  const mv1 = s => {
    if (!moved) return iso(addDays(parse(s), shift));
    const m = months(s) + months(nd) - months(ds), y = Math.floor(m / 12);
    return iso(new Date(y, m % 12, monDom(moved, y, m % 12)));
  };
  const apply = x => {
    if (time !== undefined) { if (time) x.time = !time.to && x.time?.over ? { ...time, over: x.time.over } : time; else delete x.time; }
    if (date) {
      x.start = nd; x.anchor = nd;
      if (moved) { if (moved.mon) x.mon = moved.mon; else delete x.mon; }
      if (x.freq === 'weekly') x.days = [...new Set((x.days || []).map(d => (((d + shift) % 7) + 7) % 7))];
      // Übersprungene und einzeln geänderte Tage wandern mit
      x.skips = [...new Set((x.skips || []).filter(s => s >= ds).map(mv1))];
      x.skips.forEach(s => { n.skipAt = { ...(n.skipAt || {}), [s]: Date.now() }; });
    }
  };
  const cut = nd < ds ? nd : ds;
  if (date && shift) {
    const mv = S.entries.filter(e => e.noteId === noteId && e.occ && e.status === 'planned' && !isRange(e) && e.date >= ds && occursRaw(old, e.date) && !(old.skips || []).includes(e.date));
    for (const e of mv) { e.date = mv1(e.date); await DB.put('entries', e); }
    // Einzeln verschobene bleiben, wo sie sind; nur der Tag, von dem sie kommen, wandert mit
    for (const e of S.entries.filter(e => e.noteId === noteId && e.movedFrom >= ds)) { e.movedFrom = mv1(e.movedFrom); await DB.put('entries', e); }
  }
  if (old.start >= cut) apply(old);
  else {
    const until = iso(addDays(parse(cut), -1));
    n.recurPast = [...(n.recurPast || []), { ...old, until: old.until && old.until < until ? old.until : until }];
    const next = { ...old, anchor: old.anchor || old.start, start: cut, skips: (old.skips || []).filter(s => s >= (date ? ds : cut)) };
    apply(next);
    n.recur = next;
  }
  n.updatedAt = Date.now();
  await DB.put('notes', n);
  return { id: `v|${noteId}|${nd}`, date: nd };
}

function changeRuleFromToday(n, change) {
  const today = todayIso(), old = n.recur;
  if (!old) return false;
  if (old.start >= today) { change(old); return false; }
  const until = iso(addDays(parse(today), -1));
  n.recurPast = [...(n.recurPast || []), { ...old, until: old.until && old.until < until ? old.until : until }];
  const next = { ...old, anchor: old.anchor || old.start, start: today, skips: (old.skips || []).filter(d => d >= today) };
  change(next);
  n.recur = next;
  return true;
}
// Einen Tag der Wiederholung aus- oder wieder einblenden. skipAt merkt sich je Tag die letzte Änderung,
// damit beim Abgleich zweier Geräte pro Tag die neuere Wahl gewinnt (auch ein Rückgängig).
function setSkip(n, date, on) {
  const r = ruleFor(n, date);
  if (!r) return false;
  const has = (r.skips || []).includes(date);
  if (on && !has) r.skips = [...(r.skips || []), date];
  if (!on && has) r.skips = r.skips.filter(x => x !== date);
  n.skipAt = { ...(n.skipAt || {}), [date]: Date.now() };
  n.updatedAt = Date.now();
  return true;
}
const occursNote = (n, ds) => { const r = ruleFor(n, ds); return !!r && occurs(r, ds); };
const firstStart = n => [n.recur, ...(n.recurPast || [])].filter(Boolean).reduce((m, r) => (r.start < m ? r.start : m), '9999');
const lastUntil = n => (n.recur ? n.recur.until : null);
// Erster Tag der ganzen Folge (auch aus früheren Abschnitten der Regel)
const seriesFirst = n => {
  const st = firstStart(n);
  if (st === '9999') return null;
  return occursRaw(ruleFor(n, st), st) ? st : nextOccNote(n, st);
};

// Übersprungene Termine zählen hier mit: Ein übersprungener Termin ist erledigt, kein Grund, den vorigen wieder rot zu zeigen.
function nextOccNote(n, afterDs, limit = 800) {
  // Große Abstände (alle paar Jahre, alle 40 Monate): weit genug vorausschauen
  if (n.recur) limit = Math.max(limit, ({ yearly: 366, monthly: 31, weekly: 7 }[n.recur.freq] || 1) * (n.recur.interval || 1) + 31);
  let d = addDays(parse(afterDs), 1);
  for (let i = 0; i < limit; i++, d = addDays(d, 1)) {
    const ds = iso(d);
    if (lastUntil(n) && ds > lastUntil(n)) return null;
    if (occursRaw(ruleFor(n, ds), ds) && (!isPaused(ds) || typeOf(n) === 'special')) return ds;
  }
  return null;
}

// Uhrzeit eines Termins: { from: '14:00', to: '15:30' oder null }. Zeiträume über mehrere Tage haben keine.
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
function validTime(t) {
  if (!t || !TIME_RE.test(t.from)) return null;
  const to = TIME_RE.test(t.to) && t.to > t.from ? t.to : null;
  // over: Ende am nächsten Tag (wiederkehrende Nachtschicht 22:00 bis 06:00)
  return { from: t.from, to, ...(!to && TIME_RE.test(t.over) && t.over <= t.from ? { over: t.over } : {}) };
}
const timeOf = e => (isRange(e) ? null : validTime(e.time));
// Zeitraum mit Uhrzeit (Flug Fr 18:00 bis So 12:00, Party 20:00 bis 2:00): Beginn am ersten Tag, Ende am letzten
const rtimeOf = e => (isRange(e) && e.rtime && TIME_RE.test(e.rtime.from) ? { from: e.rtime.from, to: TIME_RE.test(e.rtime.to) ? e.rtime.to : null } : null);
const fmtDayShort = s => fmt(s, { weekday: 'short', day: '2-digit', month: '2-digit' });
function fmtSpanFull(e) {
  const rt = rtimeOf(e);
  if (!rt) return isRange(e) ? `${fmtSpan(e)} · ${T('{n} Tage', { n: spanDays(e) })}` : fmtLong(e.date);
  return `${fmtDayShort(e.date)}, ${rt.from} – ${fmtDayShort(e.end)}${rt.to ? `, ${rt.to}` : ''}`;
}
const fmtTime = t => (t ? (t.to ? `${t.from}–${t.to}` : t.over ? `${t.from}–${t.over} (+1)` : t.from) : '');
const minOf = s => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));

// Besondere Tage gibt es auch vor dem Anlegen: jedes Jahr zurück bis zum Geburtsjahr (ohne Geburtsjahr unbegrenzt).
// Nur fürs Anzeigen im Kalender; Statistik und Überfälliges rechnen weiter ab dem Start.
function preSpecial(n, ds) {
  if (typeOf(n) !== 'special') return false;
  // Der Tag kommt aus der aktuellen Regel (ein früher verschobener Termin zählt nicht), die Grenze ist der früheste Start
  const r = n.recur || (n.recurPast || []).slice(-1)[0];
  if (!r || r.freq !== 'yearly' || ds >= firstStart(n)) return false;
  if (n.born && Number(ds.slice(0, 4)) < n.born) return false;
  const st = parse(r.anchor || r.start), d = parse(ds);
  if (d.getMonth() !== st.getMonth()) return false;
  const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  return d.getDate() === Math.min(st.getDate(), last);
}

function virtualFor(n, ds) {
  // Geburtstage und andere besondere Tage fallen nie wegen Urlaub aus
  if (!(n.recur || n.recurPast?.length)) return null;
  if (preSpecial(n, ds)) {
    if (S.entries.some(e => e.noteId === n.id && covers(e, ds))) return null;
    return { id: `v|${n.id}|${ds}`, noteId: n.id, date: ds, status: 'planned', virtual: true, vstate: 'planned', pre: true };
  }
  if (!occursNote(n, ds) || (isPaused(ds) && typeOf(n) !== 'special')) return null;
  // Die Uhrzeit gehört zur Wiederholung
  const time = validTime(ruleFor(n, ds)?.time);
  const today = todayIso();
  // Ein echter Eintrag ersetzt den Termin – außer er liegt heute oder später zu einer anderen Uhrzeit (z. B. zusätzlich um 18:00).
  // Vergangene Tage und abgehakte Termine (occ) bleiben erledigt, auch wenn sich die Uhrzeit später ändert.
  if (S.entries.some(e => e.noteId === n.id && covers(e, ds) && (ds < today || e.occ || !time || !timeOf(e) || timeOf(e).from === time.from))) return null;
  let vstate = 'planned';
  if (ds < today) {
    const nx = nextOccNote(n, ds);
    vstate = nx && nx <= today ? 'missed' : 'overdue';
  }
  return { id: `v|${n.id}|${ds}`, noteId: n.id, date: ds, status: 'planned', virtual: true, vstate, ...(time ? { time } : {}) };
}

function entriesForDay(ds) {
  const list = S.entries.filter(e => covers(e, ds) && noteById(e.noteId));
  for (const n of S.notes) { const v = virtualFor(n, ds); if (v) list.push(v); }
  return list;
}

// Für „Offen“: pro wiederkehrender Notiz der überfällige und der nächste Termin
function recurringOpen() {
  const out = [];
  const today = todayIso();
  for (const n of S.notes) {
    if (!n.recur && !n.recurPast?.length) continue;
    const from = firstStart(n);
    let d = parse(today);
    for (let i = 0; i < 400; i++, d = addDays(d, -1)) {
      const ds = iso(d);
      if (ds < from) break;
      if (ds === today) continue;
      if (occursNote(n, ds) && !isPaused(ds)) { const v = virtualFor(n, ds); if (v && v.vstate === 'overdue') out.push(v); break; }
    }
    if (!n.recur) continue;
    d = parse(today);
    for (let i = 0; i < 800; i++, d = addDays(d, 1)) {
      const ds = iso(d);
      if (n.recur.until && ds > n.recur.until) break;
      const v = virtualFor(n, ds);
      if (v) { out.push(v); break; }
    }
  }
  return out;
}

// „am 2. Dienstag“, „am letzten Dienstag“, „am letzten Tag des Monats“
function monText(r) {
  const st = parse(r.anchor || r.start), w = st.toLocaleDateString(LOC(), { weekday: 'long' }), k = Math.ceil(st.getDate() / 7);
  if (r.mon === 'last') return T('am letzten Tag');
  if (r.mon === 'nth' && k < 5) return T('am {k} {w}', { k: LANG.cur === 'en' ? ['1st', '2nd', '3rd', '4th'][k - 1] : `${k}.`, w });
  return T('am letzten {w}', { w });
}
function recurText(r) {
  if (!r) return '';
  const n = r.interval;
  let t;
  if (r.freq === 'daily') t = n === 1 ? T('Jeden Tag') : T('Alle {n} Tage', { n });
  else if (r.freq === 'weekly') t = T(n === 1 ? 'Jede Woche am {d}' : 'Alle {n} Wochen am {d}', { n, d: [...r.days].sort().map(i => WD[i]).join(', ') });
  else if (r.freq === 'monthly' && r.mon) t = T(n === 1 ? 'Jeden Monat {d}' : 'Alle {n} Monate {d}', { n, d: monText(r) });
  else if (r.freq === 'monthly') t = T(n === 1 ? 'Jeden Monat am {d}.' : 'Alle {n} Monate am {d}.', { n, d: parse(r.anchor || r.start).getDate() });
  else t = T(n === 1 ? 'Jedes Jahr am {d}' : 'Alle {n} Jahre am {d}', { n, d: fmt(r.anchor || r.start, { day: 'numeric', month: 'long' }) });
  return r.until ? T('{t}, bis {d}', { t, d: fmtShort(r.until) }) : t;
}

const ICON_FILTER = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16l-6 7.5V19l-4 1.5v-8z"/></svg>';
const ICON_BELL = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15z"/><path d="M10 20.5a2 2 0 0 0 4 0"/></svg>';
const ICON_REPEAT = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M17 3.5 20 6.5l-3 3"/><path d="M4 12v-1.5a4 4 0 0 1 4-4h12M7 20.5l-3-3 3-3"/><path d="M20 12v1.5a4 4 0 0 1-4 4H4"/></svg>';

const ICON = {
  video: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="6.5" width="12.5" height="11" rx="2.5"/><path d="m15.5 10.5 5-3v9l-5-3"/></svg>',
  bell: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 16.5V11a5.5 5.5 0 0 1 11 0v5.5l1.5 2H5l1.5-2ZM10 20.5a2.2 2.2 0 0 0 4 0"/></svg>',
  bellOff: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8.2 6.3A5.5 5.5 0 0 1 17.5 11v4M6.5 11v5.5l-1.5 2h12M10 20.5a2.2 2.2 0 0 0 4 0M4 4l16 16"/></svg>',
  trash: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.5 7h15M9.5 7V4.75h5V7M6.5 7l.9 12.25c.07.98.9 1.75 1.88 1.75h5.44c.98 0 1.8-.77 1.88-1.75L17.5 7M10 11v6M14 11v6"/></svg>',
  cal: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="5" width="17" height="15.5" rx="3"/><path d="M3.5 10h17M8 3v4M16 3v4"/></svg>',
  list: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6.5h11M9 12h11M9 17.5h11"/><circle cx="4.75" cy="6.5" r="1.25"/><circle cx="4.75" cy="12" r="1.25"/><circle cx="4.75" cy="17.5" r="1.25"/></svg>',
  left: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14.5 5.5 8 12l6.5 6.5"/></svg>',
  right: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9.5 5.5 6.5 6.5-6.5 6.5"/></svg>',
  down: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9.5 6 6 6-6"/></svg>',
  check: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5.5 12.5 4 4 9-9"/></svg>',
  x: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/></svg>',
  mic: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/></svg>',
  camera: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8.5A2.5 2.5 0 0 1 6.5 6h1.8l1.4-2h4.6l1.4 2h1.8A2.5 2.5 0 0 1 20 8.5v8a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 4 16.5z"/><circle cx="12" cy="12.5" r="3.5"/></svg>',
  lock: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="10.5" width="14" height="10" rx="2.5"/><path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5"/></svg>',
  plus: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
  back: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 12H5m6-6.5L4.5 12l6.5 6.5"/></svg>',
  map: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4.5 3.5 6.5v13L9 17.5l6 2 5.5-2v-13L15 6.5z"/><path d="M9 4.5v13M15 6.5v13"/></svg>',
  note: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 3.5h8l4 4v11.5a1.5 1.5 0 0 1-1.5 1.5h-10.5a1.5 1.5 0 0 1-1.5-1.5v-14a1.5 1.5 0 0 1 1.5-1.5z"/><path d="M14 3.5V8h4.5M8.5 12.5h7M8.5 16h5"/></svg>',
  book: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 4.5A1.5 1.5 0 0 1 6.5 3H19v15.5H6.5A1.5 1.5 0 0 0 5 20z"/><path d="M5 20a1.5 1.5 0 0 0 1.5 1.5H19M9 7.5h6"/></svg>',
  pin: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21s-6.5-6-6.5-11a6.5 6.5 0 0 1 13 0c0 5-6.5 11-6.5 11z"/><circle cx="12" cy="10" r="2.3"/></svg>',
  route: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5 20.5 12 12 20.5 3.5 12z"/><path d="M9.5 14.5V12a1.5 1.5 0 0 1 1.5-1.5h4M13 8.5l2 2-2 2"/></svg>',
  people: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="8.5" r="3.3"/><path d="M3 19.5c.6-3.3 3-5.2 6-5.2s5.4 1.9 6 5.2"/><path d="M15.2 5.6a3.1 3.1 0 1 1 1.3 5.9M17.2 14.5c2 .5 3.4 2.2 3.8 5"/></svg>',
  dots: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5.5" cy="12" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="18.5" cy="12" r="1.4"/></svg>',
  smile: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M8.5 14c.8 1.4 2 2.1 3.5 2.1s2.7-.7 3.5-2.1M9.3 9.6h.01M14.7 9.6h.01"/></svg>',
};

const ICON_GIFT = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="9" width="16" height="11" rx="1.5"/><path d="M3.5 9h17v3.5h-17zM12 9v11M12 9C10.5 5.5 6.5 5 6.8 7.4 7 8.8 10 9 12 9zm0 0c1.5-3.5 5.5-4 5.2-1.6C17 8.8 14 9 12 9z"/></svg>';
// Fähnchen für Feiertage und Anlässe
const ICON_HOL = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 21V4M6 4h11l-2.5 4L17 12H6"/></svg>';
const ICON_CLOCK = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>';
const TYPE_ICON = { task: ICON.check, event: ICON_CLOCK, special: ICON_GIFT, note: ICON.note };
// Vorlage (Lesezeichen) und Zahnrad zum Verwalten
const ICON_TPL = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3.5h10a1 1 0 0 1 1 1v16l-6-4-6 4v-16a1 1 0 0 1 1-1z"/></svg>';
const ICON_GEAR = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>';

// Flamme für die Tagebuch-Serie: außen kräftig, innen hell
const FLAME = '<svg viewBox="0 0 24 24" aria-hidden="true"><path class="fl-o" d="M12.2 2.2c.5 3-1.6 4.6-3.3 6.5C7.3 10.5 6 12.4 6 15a6 6 0 0 0 12 0c0-2.3-1-4-2.1-5.3-.2 1.4-.9 2.4-2 2.9.6-3.8-.6-7.7-1.7-10.4z"/><path class="fl-i" d="M12.3 13.2c-1.6 1.3-2.8 2.4-2.8 4.1a2.5 2.5 0 0 0 5 0c0-1.6-.9-2.8-2.2-4.1z"/></svg>';

// Kleine Zeichnungen für leere Zustände, in den Farben der App
const ART = {
  gift: '<svg class="empty-art" viewBox="0 0 132 88" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect class="ea-soft" x="34" y="30" width="64" height="52" rx="10" stroke="none"/><rect class="ea-ink" x="28" y="36" width="64" height="44" rx="9"/><rect class="ea-ink" x="24" y="26" width="72" height="12" rx="5"/><path class="ea-green" d="M60 26v54"/><path class="ea-green" d="M60 26c-4-10-18-12-18-4 0 5 10 5 18 4zM60 26c4-10 18-12 18-4 0 5-10 5-18 4z"/><circle class="ea-pop" cx="108" cy="22" r="5" stroke="none"/><circle class="ea-pop" cx="116" cy="40" r="3" stroke="none" opacity=".6"/></svg>',
  notes: '<svg class="empty-art" viewBox="0 0 132 88" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect class="ea-soft" x="30" y="10" width="62" height="72" rx="12" stroke="none"/><rect class="ea-ink" x="22" y="16" width="62" height="66" rx="11"/><path class="ea-green" d="m34 34 4 4 8-8M34 52l4 4 8-8"/><path class="ea-ink" d="M54 34h18M54 52h12M34 70h30"/><circle class="ea-pop" cx="104" cy="22" r="5" stroke="none"/><circle class="ea-pop" cx="114" cy="40" r="3" stroke="none" opacity=".6"/></svg>',
  open: '<svg class="empty-art" viewBox="0 0 132 88" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle class="ea-soft" cx="66" cy="46" r="34" stroke="none"/><circle class="ea-green" cx="66" cy="46" r="22"/><path class="ea-green" d="m56 46 7 7 14-14"/><circle class="ea-pop" cx="104" cy="18" r="4" stroke="none"/><circle class="ea-pop" cx="26" cy="24" r="3" stroke="none" opacity=".6"/><circle class="ea-pop" cx="108" cy="70" r="2.5" stroke="none" opacity=".5"/></svg>',
  day: '<svg class="empty-art" viewBox="0 0 132 88" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect class="ea-soft" x="36" y="16" width="64" height="62" rx="12" stroke="none"/><rect class="ea-ink" x="30" y="12" width="64" height="62" rx="12"/><path class="ea-ink" d="M30 30h64M46 6v12M78 6v12"/><circle class="ea-green" cx="62" cy="52" r="9"/><path class="ea-green" d="M62 47v5l3 2"/><circle class="ea-pop" cx="110" cy="26" r="4" stroke="none"/></svg>',
};

/* ---------- Zustand ---------- */

const S = {
  screen: 'loading',      // loading | profiles | lock | app
  profiles: [],
  profile: null,
  lockTarget: null,
  notes: [],
  entries: [],
  diary: new Map(),
  view: store.get('hk.view', 'calendar'),
  calMode: store.get('hk.calMode', 'month'),
  cursor: new Date(),
  selected: null,
  addStatus: 'done',
  addEnd: null,
  addStart: null,
  dayMedia: [],
  openNote: null,
  rec: null,
  urls: [],
  hiddenAt: 0,
  pinInput: '',
  mapFilter: store.get('hk.mapFilter', 'all'),
};

const appEl = $('#app');
const sheetLayer = $('#sheet-layer');
const modalLayer = $('#modal-layer');
const pageLayer = $('#page-layer');
// Hintergrund festhalten, solange eine Seite, ein Dialog oder (auf dem Handy) der Tag offen ist.
// iOS scrollt sonst dahinter weiter, vor allem mit offener Tastatur. Die Scrollposition kommt beim Schließen zurück.
const SHEET_FULL = matchMedia('(max-width: 899px), (pointer: coarse) and (max-height: 500px)');
let bgY = null;
SHEET_FULL.addEventListener?.('change', () => bgLock()); // Drehen oder Fenstergröße bei offenem Tag
function bgLock() {
  const pop = S.view === 'calendar' && (S.pick || S.calFilterOpen) && !!$('#cal-picker, #cf-menu:not([hidden])');
  const on = !pageLayer.hidden || !modalLayer.hidden || (SHEET_FULL.matches && (sheetOpen || pop));
  if (on && bgY === null) { bgY = scrollY; document.body.style.top = `-${bgY}px`; document.documentElement.classList.add('bg-lock'); }
  else if (!on && bgY !== null) { const y = bgY; bgY = null; document.documentElement.classList.remove('bg-lock'); document.body.style.top = ''; scrollTo(0, y); }
  // Handy: Hinter einem bildschirmfüllenden Eintrag ist nichts per Tastatur oder Vorlesen erreichbar (Dialoge regelt behindModal)
  if (modalLayer.hidden) { const cover = SHEET_FULL.matches && !pageLayer.hidden; appEl.inert = cover; sheetLayer.inert = cover; }
}
// Desktop: Ein Klick neben das Fenster eines Eintrags schließt es (mit Rückfrage bei Änderungen)
// Desktop: Klick neben das Eintragsfenster schließt es; traf der Klick einen Tag im Kalender, öffnet sich gleich dieser
pageLayer.addEventListener('click', async e => {
  if (e.target !== pageLayer || !NP) return;
  await closeNotePage();
  if (NP) return;
  document.elementFromPoint(e.clientX, e.clientY)?.closest('[data-action=cal-sel], [data-action=pick-day]')?.click();
});

/* ---------- PIN ---------- */

// Neue PINs: PBKDF2 mit vielen Runden. Eine PIN hat nur 10 000 bzw. 1 Million Möglichkeiten; ein schneller Hash
// (SHA-256) ließe sich aus einer kopierten Sicherung in unter einer Sekunde durchprobieren, so dauert jeder Versuch spürbar.
const PIN_ITER = 150000;
async function hashPin(pin, salt, algo = crypto.subtle ? 'pbkdf2' : 'fnv') {
  const data = new TextEncoder().encode(`${salt}:${pin}`);
  if (algo === 'pbkdf2') {
    if (!crypto.subtle) throw new Error('algo');
    const base = await crypto.subtle.importKey('raw', data, 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: new TextEncoder().encode(`hk-pin:${salt}`), iterations: PIN_ITER }, base, 256);
    return { algo: 'pbkdf2', hash: [...new Uint8Array(bits)].map(b => b.toString(16).padStart(2, '0')).join('') };
  }
  if (algo === 'sha256') {
    if (!crypto.subtle) throw new Error('algo');
    const buf = await crypto.subtle.digest('SHA-256', data);
    return { algo: 'sha256', hash: [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('') };
  }
  let h = 2166136261;
  for (let r = 0; r < 4000; r++) for (const b of data) { h ^= b; h = Math.imul(h, 16777619) >>> 0; }
  return { algo: 'fnv', hash: h.toString(16) };
}

async function makePin(pin) {
  const salt = uid();
  const { algo, hash } = await hashPin(pin, salt);
  return { salt, algo, hash, len: pin.length };
}

async function checkPin(profile, pin, askServer = true) {
  const p = profile.pin;
  if (!p) return true;
  // PIN auf einem anderen Gerät geändert: Solange der Server erreichbar ist, gilt nur noch die neue
  const online = askServer && typeof acctNewPin === 'function' ? await acctNewPin(profile, pin) : null;
  if (online !== null) return online;
  const { hash } = await hashPin(pin, p.salt, p.algo || 'sha256');
  const ok = hash === p.hash;
  // Alte, schnelle Hashes beim nächsten richtigen Entsperren auf PBKDF2 umstellen
  if (ok && p.algo !== 'pbkdf2' && crypto.subtle) {
    try { profile.pin = await makePin(pin); await DB.put('profiles', profile); } catch { /* bleibt beim alten */ }
  }
  return ok;
}

/* ---------- Daten laden ---------- */

async function loadProfiles() {
  S.profiles = (await DB.all('profiles')).sort((a, b) => a.createdAt - b.createdAt);
}

async function loadProfileData() {
  const pid = S.profile.id;
  const [notes, entries, diary] = await Promise.all([
    DB.byProfile('notes', pid), DB.byProfile('entries', pid), DB.byProfile('diary', pid),
  ]);
  S.notes = notes.sort((a, b) => a.title.localeCompare(b.title, 'de'));
  S.entries = entries;
  S.diary = new Map(diary.map(d => [d.date, d]));
  // Einmalig: Bestehende Notizen bekommen eine Art (Geburtstag → Besonderer Tag, mit Uhrzeit → Termin, sonst Aufgabe).
  // Geteilte Kopien nicht: Ihre Art kommt von der Person, die geteilt hat.
  // Ohne neuen Zeitstempel, sonst würde diese Notiz beim Abgleich Änderungen von anderen Geräten überschreiben.
  for (const n of S.notes) if (!TYPES.includes(n.type) && !n.shared) { n.type = autoType(n); await (typeof rawPut === 'function' ? rawPut : DB.put)('notes', n); }
}

const noteById = id => S.notes.find(n => n.id === id);
const hasDiary = ds => { const d = S.diary.get(ds); return !!d && (!!(d.text || '').trim() || d.mediaCount > 0 || !!d.loc); };

function entriesByDate(days) {
  const map = new Map();
  for (const d of days) {
    const ds = iso(d);
    const list = entriesForDay(ds).filter(calShows).sort(sortEntries);
    if (list.length) map.set(ds, list);
  }
  return map;
}

// Termine mit Uhrzeit in zeitlicher Reihenfolge, die ohne Uhrzeit danach wie gewohnt
// Besondere Tage stehen immer oben im Tag
const specialFirst = (a, b) => isSpecialE(b) - isSpecialE(a);
const byTime = (a, b) => specialFirst(a, b) || (timeOf(a)?.from || '99').localeCompare(timeOf(b)?.from || '99') || sortEntries(a, b);

function sortEntries(a, b) {
  return statusRank(a) - statusRank(b) || noteById(a.noteId).title.localeCompare(noteById(b.noteId).title, 'de');
}

function nextColor() {
  const used = new Map(COLORS.map(c => [c[0], 0]));
  S.notes.forEach(n => used.set(n.color, (used.get(n.color) || 0) + 1));
  // Grau (Schiefer) wählt nur, wer es selbst aussucht; automatisch kommt immer eine bunte Farbe
  return COLORS.filter(c => c[0] !== 'schiefer').reduce((best, c) => (used.get(c[0]) < used.get(best[0]) ? c : best))[0];
}

/* ---------- Rendering: Rahmen ---------- */

function render() {
  if (S.screen === 'profiles') return renderProfiles();
  if (S.screen === 'lock') return renderLock();
  if (S.screen === 'app') return renderApp();
  appEl.innerHTML = '';
}

function avatar(p, size = '') {
  return `<span class="avatar ${size}" style="--c:${colorOf(p.color)}" aria-hidden="true">${esc((p.name || '?').trim().charAt(0).toUpperCase())}</span>`;
}

function renderProfiles() {
  document.body.dataset.screen = 'profiles';
  const has = S.profiles.length > 0;
  appEl.innerHTML = `
    <section class="welcome">
      <div class="welcome-mark" aria-hidden="true">${ICON.cal}</div>
      <h1 class="welcome-title">Haushalt</h1>
      <p class="welcome-lead">${T(has ? 'Wähle dein Profil.' : sbReady() ? 'Halte fest, wann du was im Haushalt gemacht hast, und schreib Tagebuch. Leg zuerst dein Konto an oder melde dich mit deiner E-Mail an.' : 'Halte fest, wann du was im Haushalt gemacht hast, und schreib Tagebuch. Leg zuerst dein Profil an.')}</p>
      ${movedHintHTML()}
      ${has ? `<ul class="plist">${S.profiles.map(p => `
        <li><button class="pbtn" data-action="pick-profile" data-id="${p.id}">
          ${avatar(p, 'lg')}<span class="pname">${esc(p.name)}</span>
          ${p.pin ? `<span class="plock" title="${T('Mit PIN geschützt')}">${ICON.lock}<span class="sr">${T('mit PIN')}</span></span>` : ''}
        </button></li>`).join('')}</ul>` : ''}
      ${sbReady() ? `
      <button class="btn ${has ? 'ghost' : 'primary'} wide" data-action="new-account" aria-describedby="acct-code-hint">${ICON.plus}${T('Neues Konto')}</button>
      <p class="fineprint code-hint" id="acct-code-hint">${T('Für ein neues Konto brauchst du den Familien-Code von der Person, die die App eingerichtet hat.')}</p>
      <button class="btn ghost wide" data-action="acct-login">${T('Mit E-Mail anmelden')}</button>
      <p class="fineprint">${T('Hier siehst du nur die Konten, die auf diesem Gerät angemeldet sind. Auf einem anderen Gerät meldest du dich mit deiner E-Mail und PIN an.')}</p>` : `
      <button class="btn ${has ? 'ghost' : 'primary'} wide" data-action="new-profile">${ICON.plus}${T('Neues Profil')}</button>
      <button class="link-btn" data-action="cloud-restore">${T('Profil aus Online-Sicherung zurückholen')}</button>
      <p class="fineprint">${T('Jedes Profil hat eigene Notizen und ein eigenes Tagebuch. Die Daten liegen auf diesem Gerät, mit Online-Sicherung zusätzlich in deinem privaten Speicher.')}</p>`}
      <button class="link-btn" data-action="lang-switch" lang="${lang() === 'en' ? 'de' : 'en'}">${lang() === 'en' ? 'Auf Deutsch' : 'English'}</button>
      <a class="fineprint legal-link" href="datenschutz.html">${T('Datenschutz')}</a>
    </section>`;
}

function renderLock() {
  document.body.dataset.screen = 'lock';
  const p = S.lockTarget;
  const blocked = Date.now() < pinState(p.id).until;
  const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '', '0', 'del'];
  appEl.innerHTML = `
    <section class="lock">
      ${avatar(p, 'xl')}
      <h1 class="lock-name">${esc(p.name)}</h1>
      <p class="lock-hint" id="lock-hint" aria-live="polite">${blocked ? pinWaitText(pinState(p.id).until) : T('Gib deine {n}-stellige PIN ein.', { n: pinLen(p) })}</p>
      <div class="pin-dots" id="pin-dots" aria-hidden="true">${Array.from({ length: pinLen(p) }, (_, i) => i).map(i => `<span class="${i < S.pinInput.length ? 'on' : ''}"></span>`).join('')}</div>
      <p class="sr" id="pin-sr" aria-live="polite"></p>
      <label class="check-row stay-row"><input type="checkbox" id="stay-in" ${S.stayIn ? 'checked' : ''}><span>${T('Auf diesem Gerät angemeldet bleiben')}</span></label>
      <div class="pinpad" role="group" aria-label="${T('Ziffernblock')}">
        ${keys.map(k => k === '' ? '<span></span>' : k === 'del'
          ? `<button class="pkey fn" data-action="pin-del" aria-label="${T('Letzte Ziffer löschen')}">${ICON.back}</button>`
          : `<button class="pkey" data-action="pin-key" data-k="${k}" ${blocked ? 'disabled' : ''}>${k}</button>`).join('')}
      </div>
      <div class="lock-links">
        <button class="btn link" data-action="to-profiles">${T('Anderes Profil wählen')}</button>
        <button class="btn link muted" data-action="pin-forgot">${T('PIN vergessen?')}</button>
      </div>
    </section>`;
}

function renderApp() {
  document.body.dataset.screen = 'app';
  const p = S.profile;
  appEl.innerHTML = `
    <a class="skip-link" href="#" data-action="skip-nav">${T('Zu den Bereichen')}</a>
    <header class="topbar">
      <${['diary', 'notes', 'map'].includes(S.view) ? 'h1' : 'span'} class="topbar-title">${T({ calendar: 'Kalender', diary: 'Tagebuch', shared: 'Gemeinsam', notes: 'Notizen', map: 'Karte' }[S.view])}</${['diary', 'notes', 'map'].includes(S.view) ? 'h1' : 'span'}>
      ${typeof searchBtnHTML === 'function' ? searchBtnHTML() : ''}
      ${typeof bellHTML === 'function' ? bellHTML() : ''}
      <button class="avatar-btn" data-action="profile-menu" aria-label="${T('Profil {n}: Einstellungen und Backup', { n: esc(p.name) })}${backupDue() ? T(', Backup empfohlen') : ''}">${avatar(p)}${backupDue() ? '<i class="due-dot" aria-hidden="true"></i>' : ''}</button>
    </header>
    ${installHintHTML()}
    <main id="view" class="view view-${S.view}"></main>
    <div id="fab-slot"></div>
    <nav class="tabbar" aria-label="${T('Bereiche')}">
      <span class="side-logo" aria-hidden="true">Haushalt</span>
      <button class="tab" data-action="tab" data-tab="calendar" aria-label="${T('Kalender')}" aria-current="${S.view === 'calendar' ? 'page' : 'false'}">${ICON.cal}<span>${T('Kalender')}</span></button>
      <button class="tab" data-action="tab" data-tab="diary" aria-label="${T('Tagebuch')}" aria-current="${S.view === 'diary' ? 'page' : 'false'}">${ICON.book}<span>${T('Tagebuch')}</span></button>
      <button class="tab" data-action="tab" data-tab="shared" aria-label="${T('Gemeinsam')}" aria-current="${S.view === 'shared' ? 'page' : 'false'}">${ICON.people}<span>${T('Gemeinsam')}</span></button>
      <button class="tab" data-action="tab" data-tab="notes" aria-label="${T('Notizen')}" aria-current="${S.view === 'notes' ? 'page' : 'false'}">${ICON.list}<span>${T('Notizen')}</span></button>
      <button class="tab" data-action="tab" data-tab="map" aria-label="${T('Karte')}" aria-current="${S.view === 'map' ? 'page' : 'false'}">${ICON.map}<span>${T('Karte')}</span></button>
    </nav>`;
  if (typeof gmTabBadge === 'function') gmTabBadge();
  renderView();
}

const pinLen = p => p?.pin?.len || 4;
// Geteilter Termin ohne Recht zum Ändern? Zeigt dann einen Hinweis und gibt true zurück.
function sharedEntryLocked(id) {
  if (typeof sharedLocked !== 'function') return false;
  const e = S.entries.find(x => x.id === id);
  const n = id.startsWith('v|') ? noteById(id.split('|')[1]) : e && noteById(e.noteId);
  if (!n?.shared || !(id.startsWith('v|') || e?.shared || e?.xs)) return false;
  return sharedLocked(n);
}
const shareBtn = id => (typeof shareBtnHTML === 'function' ? shareBtnHTML(id) : '');
const PLANNED_AGAIN = {
  task: 'Der Eintrag wird entfernt. Weil sich „{n}“ wiederholt, steht an diesem Tag danach wieder die geplante Aufgabe{t}.',
  event: 'Der Eintrag wird entfernt. Weil sich „{n}“ wiederholt, steht an diesem Tag danach wieder der geplante Termin{t}.',
  note: 'Der Eintrag wird entfernt. Weil sich „{n}“ wiederholt, steht an diesem Tag danach wieder die geplante Notiz{t}.',
};
const DEL_LABEL = { task: 'Aufgabe löschen', event: 'Termin löschen', special: 'Besonderen Tag löschen', note: 'Notiz löschen' };
const delNoteLabel = n => T(n.shared ? 'Austreten' : DEL_LABEL[typeOf(n)]);
const hasAcct = () => typeof acct === 'function' && !!S.profile && !!acct(S.profile.id);
const sbReady = () => typeof sbOn === 'function' && sbOn();

const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isStandalone = () => navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;

// Die App ist umgezogen: Auf der alten Adresse steht nur noch der Hinweis, wie die Daten mitkommen
const NEW_HOME = 'https://joulender.github.io/haushalt-kalender/';
const isOldHome = () => location.hostname === 'racccoooooon.github.io';
function movedHintHTML() {
  if (!isOldHome()) return '';
  const inApp = !!S.profile;
  const how = !inApp ? 'Profile mit Konto: Öffne die neue Adresse und melde dich dort mit E-Mail und PIN an. Profile ohne Konto: Öffne das Profil hier, speichere ein Backup und lies es dort wieder ein.'
    : hasAcct() ? 'Dein Profil hat ein Konto: Öffne die neue Adresse und melde dich dort mit E-Mail und PIN an. Alles kommt mit.'
    : 'Dieses Profil hat kein Konto. Speichere hier ein Backup, öffne die neue Adresse, leg dort ein Profil an und lies das Backup über das Profilmenü wieder ein.';
  return `<aside class="install-hint moved-hint" role="status">
    <p>${T('<b>Die App ist umgezogen.</b>')} ${T(how)}</p>
    <div class="moved-actions">
      <a class="btn primary sm" href="${NEW_HOME}" rel="noopener">${T('Zur neuen Adresse')}</a>
      ${inApp && !hasAcct() ? `<button class="btn soft sm" data-action="export">${T('Backup speichern')}</button>` : ''}
    </div>
  </aside>`;
}

function installHintHTML() {
  if (isOldHome()) return movedHintHTML();
  // Der iPhone-Hinweis steht nur im Kalender, nicht auf jedem Reiter
  if (!isIOS() || isStandalone() || S.view !== 'calendar') return '';
  if (Date.now() - store.get('hk.hintHidden', 0) < 14 * 86400000) return '';
  return `<aside class="install-hint">
    <p>${T('<b>Wichtig:</b> Füge die App über <b>Teilen</b> und dann <b>„Zum Home-Bildschirm“</b> hinzu und öffne sie nur von dort. Im Safari-Tab speichert das iPhone deine Daten getrennt und kann sie nach einiger Zeit löschen.')}</p>
    <button class="btn soft sm" data-action="hide-hint">${T('Verstanden')}</button>
  </aside>`;
}

function renderView() {
  const el = $('#view');
  if (!el) return;
  const fs = $('#fab-slot');
  if (fs) fs.innerHTML = fabHTML();
  if (S.view === 'map') { renderMap(el); return; }
  if (S.view === 'diary') { if (!sheetOpen) renderDiaryView(el); return; }
  if (S.view === 'shared') { renderGm(el); return; }
  const y = window.scrollY;
  const tx = $('.ntabs-sc', el)?.scrollLeft || 0;
  el.innerHTML = S.view === 'calendar' ? calendarHTML() : notesHTML();
  window.scrollTo(0, y);
  if (S.view === 'notes') showActiveTab(tx);
  wgInit();
  bgLock(); // Filter-Menü oder Mini-Kalender offen: Seite dahinter auf dem Handy festhalten
}

// Reiterzeile: Position halten und den gewählten Reiter (z. B. eine Vorlage weit rechts) sichtbar machen
function showActiveTab(x = 0) {
  const row = $('.ntabs-sc'), a = row?.querySelector('[aria-selected="true"]');
  if (!row) return;
  row.scrollLeft = x;
  if (!a) return;
  const l = a.getBoundingClientRect().left - row.getBoundingClientRect().left + row.scrollLeft, r = l + a.offsetWidth;
  if (l < row.scrollLeft + 16 || r > row.scrollLeft + row.clientWidth - 32) row.scrollLeft = Math.max(0, l - 16);
}

/* ---------- Kalender ---------- */

// Woche: mit Uhrzeit davor. Monat: dieselbe Notiz mehrmals am Tag wird ein Chip mit „×2“.
function chip(e, { time = false, count = 1, clock = false } = {}) {
  const n = noteById(e.noteId);
  const t = (time || clock) && timeOf(e) ? `<span class="chip-tm">${timeOf(e).from}</span>` : '';
  const sp = typeOf(n) === 'special';
  return `<span class="chip ${statusClass(e)}${e.virtual ? ' rep' : ''}${sp ? ' special' : ''}${time && e.loc?.name ? ' has-loc' : ''}" data-eid="${e.id}" style="--c:${colorOf(n.color)}">${sp ? `<span class="chip-ic">${ICON_GIFT}</span>` : ''}${t}<span class="chip-t">${esc(n.title)}</span>${time && e.loc?.name ? `<small class="chip-loc">${ICON.pin}<span><span class="sr">${T('Ort:')} </span>${esc(e.loc.name)}</span></small>` : ''}${time ? detailsBadge(e) : ''}${count > 1 ? `<span class="chip-n">×${count}</span>` : ''}</span>`;
}

function groupSame(list) {
  const out = [];
  for (const e of list) {
    const g = out.find(x => x.e.noteId === e.noteId);
    if (g) g.count++; else out.push({ e, count: 1 });
  }
  return out;
}

// Balkenstück eines Zeitraums an einem Tag. Der Name steht am Anfang und am Anfang jeder Kalenderzeile.
function barChip(e, ds, { rowStart = false, wide = false, col = 0 } = {}) {
  const n = noteById(e.noteId);
  const s = ds === e.date, en = ds === e.end;
  const showText = wide || s || rowStart;
  // In der Woche steht „bis …“ nur am ersten Tag (oder dem ersten sichtbaren) und „letzter Tag“ am Ende
  const rt = rtimeOf(e);
  const text = wide ? `${n.title}${s && rt ? ` · ${rt.from}` : ''}${en ? (rt?.to ? T(' · bis {t}', { t: rt.to }) : T(' · letzter Tag')) : s || rowStart ? T(' · bis {d}', { d: fmtShort(e.end).slice(0, 6) }) : ''}` : n.title;
  return `<span class="chip bar ${statusClass(e)}${rangeRunning(e) ? ' run' : ''}${s ? ' s' : ''}${en ? ' e' : ''}${!en && col === 6 ? ' re' : ''}${wide ? ' w' : ''}${s || rowStart ? ' lbl' : ''}" data-eid="${e.id}" style="--c:${colorOf(n.color)};--n:${Math.min(dayDiff(e.end, ds) + 1, 7 - col)}"><span class="chip-t">${showText ? esc(text) : '&nbsp;'}</span></span>`;
}

/* Kalenderfilter: nur bestimmte Notizen im Kalender zeigen. Gemerkt pro Profil auf diesem Gerät. */
function calFilter() {
  if (S.calFilterFor !== S.profile.id) {
    S.calFilter = new Set(store.get(`hk.calFilter.${S.profile.id}`, []));
    S.calFilterFor = S.profile.id;
  }
  for (const id of S.calFilter) if (!noteById(id)) S.calFilter.delete(id);
  return S.calFilter;
}
// Arten im Kalender ein- und ausblenden (Aufgaben, Termine, …, Feiertage). Gemerkt pro Profil auf diesem Gerät.
const CAL_TYPES = [['task', 'Aufgaben'], ['event', 'Termine'], ['special', 'Besondere Tage'], ['note', 'Notizen'], ['hol', 'Feiertage']];
function calHidden() {
  if (S.calHiddenFor !== S.profile.id) {
    S.calHidden = new Set(store.get(`hk.calTypes.${S.profile.id}`, []));
    S.calHiddenFor = S.profile.id;
  }
  return S.calHidden;
}
const calShows = e => { const n = noteById(e.noteId); return !calHidden().has(typeOf(n)) && !(n?.tpl && calHidden().has(`t-${n.tpl}`)) && (!calFilter().size || calFilter().has(e.noteId)) && (typeof whoShows !== 'function' || whoShows(n)); };
// Gerade Angelegtes ist durch Filter oder ausgeblendete Arten nicht zu sehen: sagen und mit einem Tipp zeigen
function hiddenToast(n, ds, said) {
  if (!ds || calShows({ noteId: n.id })) return false;
  toastAct(`${said}. ${T('Im Kalender ist er gerade ausgeblendet.')}`, 'Zeigen', () => {
    const x = noteById(n.id);
    if (!x) return;
    const h = calHidden(), f = calFilter();
    h.delete(typeOf(x)); h.delete(`t-${x.tpl}`);
    store.set(`hk.calTypes.${S.profile.id}`, [...h]);
    if (f.size) { f.add(x.id); saveCalFilter(); }
    if (typeof whoShows === 'function' && !whoShows(x)) store.set(whoFilterKey(), '');
    calJump(ds);
  });
  return true;
}
// Im Kalender zu einem Tag springen; open: den Tag auch öffnen
async function calJump(ds, open = false) {
  if (S.view !== 'calendar') actions.tab({ dataset: { tab: 'calendar' } });
  const d = parse(ds);
  S.cursor = S.calMode === 'month' ? new Date(d.getFullYear(), d.getMonth(), 1) : d;
  S.calSel = ds; S.calPicked = true; S.pick = null;
  renderView();
  if (open) await openDay(ds);
}
function saveCalFilter() { store.set(`hk.calFilter.${S.profile.id}`, [...calFilter()]); }

/* Feiertage: pro Profil Land, Bundesland, „nur gesetzliche“ oder ganz aus. Keine Einträge, nur zum Anzeigen. */
const holCfg = () => S.profile?.hol || {};
const holsOf = ds => (typeof HOLIDAYS === 'undefined' ? [] : HOLIDAYS.forDay(ds, holCfg()));
const calHols = ds => (calHidden().has('hol') ? [] : holsOf(ds));
// Hinweis zu Feiertagen einzelner Länder: bei ein oder zwei Ländern mit Namen
const holNote = h => (h.extra ? `${holNote({ ...h, extra: '' })}, ${T(h.extra)}` : !h.note ? '' : h.states?.length === 1 ? T('nur in {s}', { s: T(h.states[0]) }) : h.states?.length === 2 ? T('in {a} und {b}', { a: T(h.states[0]), b: T(h.states[1]) }) : T(h.note));
const holName = h => T(h.name) + (h.note ? ` (${holNote(h)})` : '');
const holNames = list => list.map(holName).join(', ');
// Zeile in der Tagesliste und unter dem Kalender: ganz oben, nicht anklickbar
const holRows = (list, cls) => list.map(h => `<li class="${cls} hol-row${h.legal ? ' legal' : ''}"><span class="hol-ic">${ICON_HOL}</span><span class="hol-t">${esc(T(h.name))}<small>${esc([h.legal ? T('Feiertag') : '', holNote(h)].filter(Boolean).join(' · ') || T('Anlass'))}</small></span></li>`).join('');
const holChip = h => `<span class="chip hol${h.legal ? ' legal' : ''}"><span class="chip-ic">${ICON_HOL}</span><span class="chip-t">${esc(h.raw ? h.name : holName(h))}</span>${h.more ? `<span class="chip-n">+${h.more}</span>` : ''}</span>`;

// Wie oft kam die Notiz im angezeigten Monat bzw. in der Woche vor? Zeiträume zählen einmal.
function filterCounts(noteId, first, last) {
  const c = { done: 0, open: 0, overdue: 0, missed: 0 };
  const seen = new Set();
  for (let d = parse(first); iso(d) <= last; d = addDays(d, 1)) {
    for (const e of entriesForDay(iso(d))) {
      if (e.noteId !== noteId || seen.has(e.id)) continue;
      seen.add(e.id);
      if (isMissed(e)) c.missed++;
      else if (isOverdue(e)) c.overdue++;
      else if (eStatus(e) === 'done') c.done++;
      else c.open++;
    }
  }
  return c;
}

function calTypesHTML() {
  const hid = calHidden();
  const types = CAL_TYPES.filter(([k]) => k !== 'hol' || !holCfg().off);
  const tpls = tplList().map(t => `<button type="button" class="cf-type cf-tpl" data-action="cal-type" data-t="t-${t.id}" style="--c:${colorOf(t.color)}" aria-pressed="${!hid.has(`t-${t.id}`)}">${ICON_TPL}${esc(t.name)}</button>`).join('');
  return `<div class="cf-types" role="group" aria-label="${T('Im Kalender zeigen')}">${types.map(([k, t]) => `<button type="button" class="cf-type" data-action="cal-type" data-t="${k}" aria-pressed="${!hid.has(k)}">${k === 'hol' ? ICON_HOL : ''}${T(t)}</button>`).join('')}${tpls}</div>${typeof whoFilterHTML === 'function' ? whoFilterHTML() : ''}`;
}

function calFilterHTML(first, last, unitLabel) {
  const f = calFilter();
  const notes = [...S.notes].sort((a, b) => a.title.localeCompare(b.title, 'de'));
  if (!notes.length) return calTypesHTML();
  const hid = [...calHidden()].filter(k => (k !== 'hol' || !holCfg().off) && (!k.startsWith('t-') || tplById(k.slice(2)))).length;
  const name = f.size === 0 && hid ? T(hid === 1 ? '1 Art ausgeblendet' : '{n} Arten ausgeblendet', { n: hid }) : f.size === 0 ? T('Alle Einträge') : f.size === 1 ? noteById([...f][0]).title : T('{n} Einträge', { n: f.size });
  const times = (k, w) => `${k}× ${w}`;
  return calTypesHTML() + `
    <div class="cal-filter">
      <div class="cf-wrap">
        <button class="cf-btn${f.size || hid ? ' on' : ''}" data-action="cal-filter-open" aria-haspopup="menu" aria-expanded="${!!S.calFilterOpen}" aria-controls="cf-menu">${ICON_FILTER}<span>${T('Filter:')} <b>${esc(name)}</b></span><i aria-hidden="true"></i></button>
        <div class="cf-menu" id="cf-menu" role="menu" aria-label="${T('Nur diese Einträge im Kalender zeigen')}"${S.calFilterOpen ? '' : ' hidden'}>
          <button role="menuitemradio" aria-checked="${f.size === 0}" data-action="cal-filter-all">${T('Alle Einträge')}</button>
          <hr role="separator">
          ${notes.map(n => `<button role="menuitemcheckbox" aria-checked="${f.has(n.id)}" data-action="cal-filter-note" data-id="${n.id}" style="--c:${colorOf(n.color)}"><i class="sw"></i>${esc(n.title)}</button>`).join('')}
        </div>
      </div>
      ${f.size || hid ? `<button class="btn link sm" data-action="cal-filter-all">${T('Filter aufheben')}</button>` : ''}
    </div>
    ${f.size ? `<ul class="cf-sum" aria-label="${T('So oft {u}', { u: esc(unitLabel) })}">${[...f].map(id => {
      const n = noteById(id), c = filterCounts(id, first, last);
      const parts = [c.done && times(c.done, T('erledigt')), c.open && times(c.open, T('geplant')), c.overdue && times(c.overdue, T('überfällig')), c.missed && times(c.missed, T('verpasst'))].filter(Boolean);
      return `<li style="--c:${colorOf(n.color)}"><i class="sw"></i><b>${esc(n.title)}</b><span>${parts.length ? parts.join(', ') : T('nicht')} ${esc(unitLabel)}</span></li>`;
    }).join('')}</ul>` : ''}`;
}

// Weist Zeiträumen pro Kalenderzeile feste Spuren zu, damit ein Balken über mehrere Tage auf derselben Höhe bleibt.
function rangeLanes(days, skip = null) {
  const first = iso(days[0]), last = iso(days[days.length - 1]);
  const ranges = S.entries.filter(e => isRange(e) && !skip?.(e) && noteById(e.noteId) && calShows(e) && e.date <= last && e.end >= first)
    .sort((a, b) => a.date.localeCompare(b.date) || b.end.localeCompare(a.end));
  const laneEnd = [];
  const lane = new Map();
  for (const r of ranges) {
    let i = laneEnd.findIndex(end => end < r.date);
    if (i === -1) i = laneEnd.length;
    laneEnd[i] = r.end;
    lane.set(r.id, i);
  }
  return { ranges, lane };
}

// Ist gerade der Monat bzw. die Woche von heute zu sehen?
function atToday() {
  const c = S.cursor, now = new Date();
  return S.calMode === 'month'
    ? c.getFullYear() === now.getFullYear() && c.getMonth() === now.getMonth()
    : iso(startOfWeek(c)) === iso(startOfWeek(now));
}

// Woche am Handy: Zeitraster wie am Desktop (Standard) oder die Liste mit Tagebuch-Auszug
const weekList = () => store.get('hk.weekList', false) === true;

// „Heute“ wie bei Apple und Google: springt zum heutigen Tag und wählt ihn. Ist man schon dort, öffnet es den Tag.
function todayBtn() {
  const here = atToday() && calSel() === todayIso();
  return `<button class="btn soft sm today-jump" data-action="cal-today" aria-label="${T(here ? 'Heute öffnen, {d}' : 'Zu heute springen, {d}', { d: esc(fmtLong(todayIso())) })}" title="${T('Heute (T)')}">${T('Heute')}</button>`;
}

// Mini-Kalender zum Springen: Monat wählen, Tag antippen
function pickerHTML() {
  const { y, m } = S.pick;
  const first = new Date(y, m, 1), start = startOfWeek(first), today = todayIso(), c = S.cursor;
  // In der Wochenansicht ist die angezeigte Woche markiert, im Monat reicht die Überschrift
  const selS = S.calMode === 'week' ? iso(startOfWeek(c)) : '9', selE = S.calMode === 'week' ? iso(addDays(startOfWeek(c), 6)) : '0';
  const rows = [];
  for (let w = 0; w < 6; w++) {
    const ws = addDays(start, w * 7);
    if (w > 3 && ws.getMonth() !== m) break;
    rows.push(`<div class="pk-row"><span class="pk-kw" aria-hidden="true">${isoWeek(ws)}</span>${[...Array(7)].map((_, i) => {
      const d = addDays(ws, i), ds = iso(d);
      const cls = [d.getMonth() !== m && 'out', ds === today && 'today', ds >= selS && ds <= selE && 'sel'].filter(Boolean).join(' ');
      return `<button class="${cls}" data-action="pick-day" data-date="${ds}" aria-label="${esc(fmtLong(ds))}${ds === today ? T(', heute') : ''}"${ds >= selS && ds <= selE ? ' aria-current="date"' : ''}>${d.getDate()}</button>`;
    }).join('')}</div>`);
  }
  return `<div class="cal-picker" id="cal-picker" role="dialog" aria-label="${T('Datum wählen')}">
    <div class="pk-head">
      <button class="icon-btn sm" data-action="pick-shift" data-d="-1" aria-label="${T('Vorheriger Monat')}">${ICON.left}</button>
      <strong aria-live="polite">${MONTH_LONG[m]} ${y}</strong>
      <button class="icon-btn sm" data-action="pick-shift" data-d="1" aria-label="${T('Nächster Monat')}">${ICON.right}</button>
    </div>
    <div class="pk-row pk-wd" aria-hidden="true"><span class="pk-kw">${T('KW')}</span>${WD.map(w => `<span>${w}</span>`).join('')}</div>
    ${rows.join('')}
  </div>`;
}

function closePicker(focusBtn = false) {
  if (!S.pick) return;
  S.pick = null;
  renderView();
  if (focusBtn) $('.cal-pick-btn')?.focus({ preventScroll: true });
}

function calendarHTML() {
  const c = S.cursor;
  const today = todayIso();
  let days, title, sub;
  if (S.calMode === 'month') {
    const first = new Date(c.getFullYear(), c.getMonth(), 1);
    const last = new Date(c.getFullYear(), c.getMonth() + 1, 0);
    const start = startOfWeek(first);
    const end = addDays(startOfWeek(last), 6);
    days = [];
    for (let d = start; d <= end; d = addDays(d, 1)) days.push(d);
    title = c.toLocaleDateString(LOC(), { month: 'long' });
    sub = String(c.getFullYear());
  } else {
    const s = startOfWeek(c);
    days = [...Array(7)].map((_, i) => addDays(s, i));
    const e = days[6];
    // Nur der Zeitraum, ohne Kalenderwoche: „30. Nov. – 6. Dez.“
    const dm = d => d.toLocaleDateString(LOC(), { day: 'numeric', month: 'short' });
    title = `${dm(s)} – ${dm(e)}`;
    sub = s.getFullYear() === e.getFullYear() ? String(e.getFullYear()) : `${s.getFullYear()}/${e.getFullYear()}`;
  }
  const byDate = entriesByDate(days);
  const span = S.calMode === 'month'
    ? [iso(new Date(c.getFullYear(), c.getMonth(), 1)), iso(new Date(c.getFullYear(), c.getMonth() + 1, 0)), T('im {m}', { m: c.toLocaleDateString(LOC(), { month: 'long' }) })]
    : [iso(days[0]), iso(days[6]), T('vom {a} bis {b}', { a: days[0].toLocaleDateString(LOC(), { day: 'numeric', month: 'short' }), b: days[6].toLocaleDateString(LOC(), { day: 'numeric', month: 'short' }) })];
  const rowLanes = [];
  for (let i = 0; i < days.length; i += 7) rowLanes.push(rangeLanes(days.slice(i, i + 7)));
  const head = `
    <div class="cal-head">
      <h1 class="cal-title"><button class="cal-pick-btn" data-action="cal-pick" aria-expanded="${!!S.pick}" aria-controls="cal-picker" aria-label="${esc(title)} ${esc(sub)}. ${T('Datum wählen')}"><span>${esc(title)}</span><small>${esc(sub)}<svg class="caret" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5l3 3 3-3"/></svg></small></button></h1>
      ${S.pick ? pickerHTML() : ''}
      <div class="cal-tools">
        <button class="btn primary sm cal-new" data-action="fab-add" aria-label="${T('Neu anlegen für {d}', { d: esc(fmtLong(calSel())) })}" title="${T('Neu anlegen (C)')}">${ICON.plus}${T('Neu')}</button>
        <div class="seg" role="group" aria-label="${T('Ansicht')}">
          <button data-action="cal-mode" data-mode="month" aria-pressed="${S.calMode === 'month'}">${T('Monat')}</button>
          <button data-action="cal-mode" data-mode="week" aria-pressed="${S.calMode === 'week'}">${T('Woche')}</button>
        </div>
        ${S.calMode === 'week' && !WIDE.matches ? `<button class="icon-btn wk-style" data-action="week-style" aria-pressed="${weekList()}" aria-label="${T(weekList() ? 'Woche als Zeitraster zeigen' : 'Woche als Liste zeigen')}" title="${T(weekList() ? 'Zeitraster' : 'Liste')}">${weekList() ? ICON.cal : ICON.list || ICON.note}</button>` : ''}
        <div class="cal-nav">
          ${todayBtn()}
          <button class="icon-btn" data-action="cal-prev" aria-label="${T(S.calMode === 'month' ? 'Vorheriger Monat' : 'Vorherige Woche')}">${ICON.left}</button>
          <button class="icon-btn" data-action="cal-next" aria-label="${T(S.calMode === 'month' ? 'Nächster Monat' : 'Nächste Woche')}">${ICON.right}</button>
        </div>
      </div>
    </div>`;

  const label = (ds, list) => {
    const parts = [ds === todayIso() ? `${T('Heute')}, ${fmtLong(ds)}` : fmtLong(ds)];
    const hl = calHols(ds);
    if (hl.length) parts.push(holNames(hl));
    const nn = new Set(list.map(e => e.noteId)).size;
    if (list.length) parts.push(T(list.length === 1 ? '1 Eintrag' : '{n} Einträge', { n: list.length }));
    // Titel, Uhrzeit und Ort vorlesen (das Label überdeckt den sichtbaren Inhalt)
    const said = [...list].sort(byTime).slice(0, 6).map(e => [noteById(e.noteId)?.title, timeOf(e) && !isRange(e) ? fmtTime(timeOf(e)) : '', e.loc?.name ? T('Ort: {n}', { n: e.loc.name }) : ''].filter(Boolean).join(', '));
    if (said.length) parts.push(said.join('; ') + (list.length > 6 ? T(' und {n} weitere', { n: list.length - 6 }) : ''));
    const od = list.filter(isOverdue).length;
    if (od) parts.push(T('{n} überfällig', { n: od }));
    if (hasDiary(ds)) parts.push(T('Tagebucheintrag'));
    return esc(parts.join(', '));
  };

  let body;
  if (S.calMode === 'month') {
    const wd = WD;
    // Auf großen Bildschirmen ist in jedem Tag Platz für mehr Termine, bevor „+n“ kommt
    const MAXC = innerWidth >= 1100 && innerHeight >= 820 ? 5 : innerWidth >= 900 && innerHeight >= 700 ? 4 : 3;
    body = `
      <div class="month" role="group" aria-label="${esc(title)} ${esc(sub)}">
        <div class="wdays" aria-hidden="true">${wd.map(w => `<span>${w}</span>`).join('')}</div>
        <div class="mgrid">${days.map((d, idx) => {
          const ds = iso(d);
          const list = byDate.get(ds) || [];
          // Spuren der Zeiträume in dieser Kalenderzeile, damit die Balken ausgerichtet bleiben
          const lanes = rowLanes[Math.floor(idx / 7)];
          const nLanes = Math.min(MAXC, lanes.ranges.reduce((m, r) => Math.max(m, lanes.lane.get(r.id) + 1), 0));
          const slots = [...Array(nLanes)].map((_, i) => {
            const r = lanes.ranges.find(x => lanes.lane.get(x.id) === i && covers(x, ds));
            return r ? barChip(r, ds, { rowStart: idx % 7 === 0, col: idx % 7 }) : '<span class="chip gap" aria-hidden="true"></span>';
          });
          // Leere Spuren unten fallen weg: Dort ist Platz für die Einzeltermine dieses Tages
          while (slots.length && slots[slots.length - 1].includes('chip gap')) slots.pop();
          // Überfälliges zuerst, damit es nicht hinter „+n“ verschwindet
          const singles = groupSame(list.filter(e => !isRange(e)).sort((a, b) => specialFirst(a, b) || isOverdue(b) - isOverdue(a) || byTime(a, b)));
          const hiddenRanges = list.filter(e => isRange(e) && lanes.lane.get(e.id) >= MAXC).length;
          const room = Math.max(0, MAXC - slots.length);
          const more = singles.length - room + hiddenRanges;
          const hol = calHols(ds), legal = hol.some(h => h.legal);
          const cls = ['day', d.getMonth() !== c.getMonth() && 'out', ds === today && 'today', ds === calSel() && 'sel', list.some(isOverdue) && 'has-overdue', hol.length && (legal ? 'hol-day' : 'hol-opt')].filter(Boolean).join(' ');
          // Handy: pro Eintrag ein Punkt in der Notizfarbe (höchstens 3, dann „+n“). Groß: Chips mit Uhrzeit.
          const one = list.filter(e => !isRange(e)).sort((a, b) => specialFirst(a, b) || isOverdue(b) - isOverdue(a) || byTime(a, b));
          const dmore = one.length - 3 + hiddenRanges;
          const dots = one.length || hiddenRanges ? `<span class="dots" aria-hidden="true">${one.slice(0, 3).map(e => `<i class="${isOverdue(e) ? 'od' : ''}" style="--c:${colorOf(noteById(e.noteId).color)}"></i>`).join('')}${dmore > 0 ? `<b>+${dmore}</b>` : ''}</span>` : '';
          return `<button class="${cls}" data-action="cal-sel" data-date="${ds}"${ds === todayIso() ? ' aria-current="date"' : ''} aria-pressed="${ds === calSel()}" aria-label="${label(ds, list)}">
            <span class="d-top"><span class="num">${d.getDate()}${hasDiary(ds) ? '<i class="dot"></i>' : ''}</span></span>
            <span class="chips">${slots.join('')}${singles.slice(0, room).map(g => chip(g.e, { count: g.count, clock: true })).join('')}${more > 0 ? `<span class="more">+${more}</span>` : ''}${dots}</span>
          </button>`;
        }).join('')}</div>
      </div>`;
  } else if (WIDE.matches || !weekList()) {
    body = weekGridHTML(days, byDate, label);
  } else {
    const wl = rangeLanes(days);
    const wLanes = wl.ranges.reduce((m, r) => Math.max(m, wl.lane.get(r.id) + 1), 0);
    body = `<div class="week">${days.map((d, col) => {
      const ds = iso(d);
      const bars = [...Array(wLanes)].map((_, i) => {
        const r = wl.ranges.find(x => wl.lane.get(x.id) === i && covers(x, ds));
        return r ? barChip(r, ds, { wide: true, rowStart: col === 0, col }) : '<span class="chip gap" aria-hidden="true"></span>';
      }).join('');
      const list = byDate.get(ds) || [];
      const hol = calHols(ds);
      const di = S.diary.get(ds);
      const text = diaryHidden() ? '' : (di?.text || '').trim();
      const cls = ['wrow', ds === today && 'today', ds === calSel() && 'sel', hol.length && (hol.some(h => h.legal) ? 'hol-day' : 'hol-opt')].filter(Boolean).join(' ');
      return `<button class="${cls}" data-action="cal-sel" data-date="${ds}"${ds === todayIso() ? ' aria-current="date"' : ''} aria-pressed="${ds === calSel()}" aria-label="${label(ds, list)}">
        <span class="wdate"><span class="wd">${d.toLocaleDateString(LOC(), { weekday: 'short' }).replace('.', '')}</span><span class="wn">${d.getDate()}</span></span>
        <span class="wcontent">
          ${list.length || hol.length ? `<span class="chips wide">${hol.map(holChip).join('')}${bars}${list.filter(e => !isRange(e)).sort(byTime).map(e => chip(e, { time: true })).join('')}</span>` : `<span class="wempty">${T('Nichts eingetragen')}</span>`}
          ${hasDiary(ds) ? `<span class="wdiary"><i class="dot"></i>${diaryHidden() ? T('Tagebuch (gesperrt)') : text ? esc(text.slice(0, 90)) + (text.length > 90 ? '…' : '') : di.loc && !di.mediaCount ? T('Tagebuch: {n}', { n: esc(di.loc.name) }) : T('Tagebuch mit Medien')}</span>` : ''}
        </span>
      </button>`;
    }).join('')}</div>`;
  }

  const legend = `
    <div class="legend" aria-label="${T('Legende')}">
      <span><span class="chip done" style="--c:var(--accent)"><span class="chip-t">${T('Erledigt')}</span></span></span>
      <span><span class="chip planned" style="--c:var(--accent)"><span class="chip-t">${T('Geplant')}</span></span></span>
      <span><span class="chip overdue"><span class="chip-t">${T('Überfällig')}</span></span></span>
      ${S.notes.some(n => typeOf(n) === 'event') || S.entries.some(isRange) ? `<span><span class="chip done past" style="--c:var(--accent)"><span class="chip-t">${T('Vorbei')}</span></span></span>` : ''}
      ${S.notes.some(n => n.recur) ? `<span><span class="chip missed"><span class="chip-t">${T('Verpasst')}</span></span></span>` : ''}
      ${S.notes.some(n => typeOf(n) === 'special') ? `<span><span class="chip special planned" style="--c:var(--accent)"><span class="chip-ic">${ICON_GIFT}</span><span class="chip-t">${T('Besonderer Tag')}</span></span></span>` : ''}
      ${holCfg().off || calHidden().has('hol') ? '' : `<span class="lg-hol"><i class="hol-num">1</i>${T('Feiertag')}</span>${holCfg().legal ? '' : `<span class="lg-hol"><i class="hol-num opt">1</i>${T('Anlass')}</span>`}`}
      ${S.entries.some(isRange) ? `<span><span class="chip bar planned s e lg-bar" style="--c:var(--accent)"><span class="chip-t">${T('Zeitraum')}</span></span></span>` : ''}
      <span class="lg-dot"><i class="dot"></i>${T('Tagebuch')}</span>
    </div>`;

  const hint = S.notes.length === 0
    ? `<p class="cal-hint">${T("<b>So geht's:</b> Tippe auf einen Tag. Dort trägst du ein, was du gemacht hast oder vorhast, und schreibst dein Tagebuch.")}</p>` : '';

  return head + calFilterHTML(...span) + hint + `<div class="cal-split"><div class="cal-body" id="cal-body">${body}</div>${agendaHTML()}</div>` + legend;
}

// Handy, Monat: Nach dem Tippen auf einen Tag rückt seine Liste ins Bild. Der gewählte Tag bleibt dabei sichtbar.
let showAgendaT = 0;
function showAgenda(ds) {
  if (WIDE.matches || S.view !== 'calendar' || S.calMode !== 'month' || S.calSel !== ds || sheetOpen || !modalLayer.hidden) return;
  const ag = $('.agenda'), day = document.querySelector(`#cal-body [data-date="${ds}"]`);
  if (!ag || !day) return;
  const a = ag.getBoundingClientRect(), top = $('.topbar')?.getBoundingClientRect().bottom || 0;
  const end = $('.tabbar')?.getBoundingClientRect().top || innerHeight;
  // Quer gehalten passt nicht beides ins Bild: dann zählt die Liste
  const down = a.top + Math.min(a.height, 230) - end;
  const dy = innerHeight < 500 ? Math.min(a.top - Math.max(0, top) - 8, down) : Math.min(down, day.getBoundingClientRect().top - Math.max(0, top) - 8);
  if (dy > 4) scrollBy({ top: dy, behavior: reduceMotion() ? 'auto' : 'smooth' });
}

// Ausgewählter Tag im Kalender (wie beim iPhone-Kalender): steht unter dem Monat als Liste
const calSel = () => S.calSel || (S.calSel = todayIso());

function agendaHTML() {
  const ds = calSel();
  const list = entriesForDay(ds).filter(calShows).sort((a, b) => specialFirst(a, b) || (timeOf(a)?.from || '').localeCompare(timeOf(b)?.from || '') || noteById(a.noteId).title.localeCompare(noteById(b.noteId).title, 'de'));
  const di = S.diary.get(ds);
  const text = diaryHidden() ? '' : (di?.text || '').trim();
  const rows = list.map(e => {
    const n = noteById(e.noteId);
    const t = timeOf(e);
    const meta = [t ? fmtTime(t) : '', isRange(e) ? (rtimeOf(e) ? fmtSpanFull(e) : fmtSpan(e)) : '', e.loc?.name || '', n.who && typeof whoName === 'function' ? whoName(n.who) : '', statusLabel(e)].filter(Boolean).join(' · ');
    return `<li class="ag-row ${statusClass(e)}" style="--c:${colorOf(n.color)}">
      ${checkBtn(e, `${esc(n.title)}: `)}
      <button class="ag-main" data-action="ag-edit" data-id="${e.id}" aria-label="${T(viewFirst(e) ? '{n} ansehen' : '{n} bearbeiten', { n: esc(n.title) + (t ? `, ${fmtTime(t)}` : '') })}">
        <i class="sw" aria-hidden="true"></i><span class="ag-name">${esc(n.title)}<small>${esc(meta)}</small></span>${detailsBadge(e)}<span class="ag-chev" aria-hidden="true">${ICON.right}</span>
      </button>
      ${joinBtn(n)}
    </li>`;
  }).join('');
  return `<section class="agenda" aria-labelledby="ag-title">
    <header class="ag-head">
      <div><p class="ag-sub">${relLabel(ds)}</p><h2 id="ag-title">${esc(fmtLong(ds))}</h2></div>
      <div class="ag-acts"><button class="btn primary sm" data-action="open-day" data-date="${ds}">${T('Tag öffnen')}</button></div>
    </header>
    ${calHols(ds).length ? `<ul class="ag-list ag-hol">${holRows(calHols(ds), 'ag-row')}</ul>` : ''}
    ${rows ? `<ul class="ag-list">${rows}</ul>` : `<p class="empty-line">${ART.day}<span>${T('Für diesen Tag ist noch nichts geplant.')}</span></p>`}
    <button class="ag-diary${text || di ? ' has' : ''}" data-action="ag-open" data-t="diary">
      <span class="ag-dic" aria-hidden="true">${ICON.book}</span>
      <span class="ag-dtx">${diaryHidden() ? `${T('Tagebuch (gesperrt)')}` : text ? esc(text.slice(0, 120)) + (text.length > 120 ? '…' : '') : T(ds > todayIso() ? 'Tagebuch' : 'Tagebuch schreiben')}</span>
      <span class="ag-chev" aria-hidden="true">${ICON.right}</span>
    </button>
  </section>`;
}

// Plus-Knopf unten rechts: Kalender = neuer Termin, Tagebuch = heutiger Eintrag, Notizen = neue Notiz
function fabHTML() {
  if (S.view === 'calendar') return `<button class="fab round cal-fab" data-action="fab-add" aria-label="${T('Neu anlegen für {d}', { d: esc(fmtLong(calSel())) })}">${ICON.plus}</button>`;
  if (S.view === 'diary') return `<button class="fab round" data-action="fab-diary" aria-label="${T('Heute ins Tagebuch schreiben')}">${ICON.plus}</button>`;
  if (S.view === 'notes') return `<button class="fab round" data-action="new-note" aria-label="${T('Neu anlegen')}">${ICON.plus}</button>`;
  if (S.view === 'shared' && typeof GM !== 'undefined' && GM.gid && GM.tab === 'diary') return `<button class="fab round" data-action="gm-write" aria-label="${T('Beitrag schreiben')}">${ICON.plus}</button>`;
  return '';
}

/* ---------- Plus-Menü: was soll neu angelegt werden? (wie bei Google Kalender) ---------- */
const PLUS_SUB = {
  task: 'Zum Abhaken, z. B. Wäsche waschen',
  event: 'Mit Uhrzeit, z. B. Zahnarzt',
  special: 'Jedes Jahr, z. B. ein Geburtstag',
  note: 'Freier Text und Listen, Datum freiwillig',
};
function plusMenu(date = null) {
  openModal(`
    <h2 class="m-title" id="plus-title">${T('Neu anlegen')}</h2>
    ${date ? `<p class="m-text plus-date">${T('Für {d}', { d: esc(fmtLong(date)) })}</p>` : ''}
    <div class="plus-list" role="group" aria-labelledby="plus-title">${TYPES.map(k => `
      <button class="plus-item" data-action="plus-pick" data-type="${k}"${date ? ` data-date="${date}"` : ''}>
        <span class="pi-ic pi-${k}">${TYPE_ICON[k]}</span><span class="pi-tx"><b>${T(TYPE_NAME[k])}</b><small>${T(PLUS_SUB[k])}</small></span>
      </button>`).join('')}
    </div>
    ${tplList().length ? `<h3 class="plus-h" id="plus-tpl">${T('Deine Vorlagen')}</h3>
    <div class="plus-list" role="group" aria-labelledby="plus-tpl">${tplList().map(t => `
      <button class="plus-item" data-action="plus-pick" data-tpl="${t.id}"${date ? ` data-date="${date}"` : ''}>
        <span class="pi-ic pi-tpl" style="--c:${colorOf(t.color)}">${ICON_TPL}</span><span class="pi-tx"><b>${esc(t.name)}</b><small>${esc(tplSub(t))}</small></span>
      </button>`).join('')}
    </div>` : ''}
    <div class="m-actions"><button class="btn soft" data-action="close-modal">${T('Abbrechen')}</button></div>`, { label: 'plus-title', onClose: () => { if (plusBack) setTimeout(() => todayPopup(), 0); plusBack = false; } });
}
let plusBack = false; // kam aus dem Fenster „Heute“: Abbrechen führt dorthin zurück

/* ---------- Notizen ---------- */

// Pfeil in der Mitte zum Auf- und Zuklappen einer langen Liste
const moreToggle = (key, open, n) => `<button type="button" class="more-toggle${open ? ' open' : ''}" data-action="more-toggle" data-k="${key}" aria-expanded="${open}">
  ${open ? `<span>${T('Weniger anzeigen')}</span>` : `<span class="more-n">${n}</span><span>${T('weitere anzeigen')}</span>`}<span class="chev" aria-hidden="true">${ICON.down}</span></button>`;
const OPEN_MAX = 6, NOTES_MAX = 5;

// Reiter im Notizen-Tab. Der zuletzt gewählte bleibt pro Profil gemerkt.
const NOTE_TABS = [['all', 'Alle'], ['task', 'Aufgaben'], ['event', 'Termine'], ['special', 'Besondere Tage'], ['note', 'Nur Notizen']];
// Dahinter je Vorlage ein eigener Reiter
const noteTabs = () => [...NOTE_TABS, ...tplList().map(t => [`t-${t.id}`, t.name, t])];
const notesTab = () => { const t = store.get(`hk.notesTab.${S.profile.id}`, 'all'); return noteTabs().some(x => x[0] === t) ? t : 'all'; };

/* ---------- Vorlagen: eigene Kategorien mit Name, Farbe, Art, Zeitraum, Aussetzen und Text ---------- */
// Gespeichert am Profil (p.tpls), gelöschte bleiben als { id, del } stehen, damit das andere Gerät sie nicht zurückbringt
const tplList = () => (S.profile?.tpls || []).filter(t => !t.del);
const tplById = id => tplList().find(t => t.id === id) || null;
const tplSub = t => [T(TYPE_NAME[t.type] || 'Notiz'), t.range ? T('Zeitraum') : '', t.text?.trim() ? T('mit Text') : ''].filter(Boolean).join(', ');
const tplDup = (name, exceptId) => { const k = name.trim().toLowerCase(); return tplList().some(t => t.id !== exceptId && t.name.toLowerCase() === k) ? T('Es gibt schon eine Vorlage „{n}“.', { n: name.trim() }) : ''; };
const TPL_MAX = 20;
// Frisch gelesen und zusammengeführt (wie bei den Ländern), dann geändert gespeichert
async function putTpls(change) {
  const p = (await DB.get('profiles', S.profile.id)) || S.profile;
  const list = mergeTpls(p.tpls, S.profile.tpls);
  change(list);
  S.profile.tpls = list;
  await DB.put('profiles', S.profile);
}
async function saveTpl(t) {
  await putTpls(list => { const i = list.findIndex(x => x.id === t.id); const v = cleanTpl({ ...t, updatedAt: Date.now() }); if (i < 0) list.push(v); else list[i] = v; });
}
const yesterday = () => iso(addDays(new Date(), -1));
// Nächstes Mal: aus der Wiederholung oder (ältere, einzeln eingetragene Geburtstage) der nächste Eintrag
const nextSpecial = n => (n.recur ? nextOccNote(n, yesterday()) : S.entries.filter(e => e.noteId === n.id && e.date >= todayIso()).map(e => e.date).sort()[0] || null);
function countdown(ds) {
  const d = dayDiff(ds, todayIso());
  return d === 0 ? T('Heute') : d === 1 ? T('Morgen') : T('in {n} Tagen', { n: d });
}
// Zeile für einen besonderen Tag: wann als Nächstes, wie lange noch, wie alt
function specialRow(n, ds) {
  const age = ageOf(n, ds);
  const when = `${fmt(ds, { weekday: 'short' })} ${fmtShort(ds)}${age > 0 ? ` · ${T('wird {n}', { n: age })}` : ''}`;
  return `<li class="sp-row${dayDiff(ds, todayIso()) <= 7 ? ' soon' : ''}" style="--c:${colorOf(n.color)}">
    <button class="sp-main" data-action="open-note" data-id="${n.id}">
      <span class="sp-ic" aria-hidden="true">${ICON_GIFT}</span>
      <span class="sp-tx"><span class="sp-title">${esc(n.title)}</span><span class="sp-when">${esc(when)}</span></span>
      <span class="sp-cd">${esc(countdown(ds))}</span>
    </button>
  </li>`;
}
function specialList(limitDays = null) {
  const rows = S.notes.filter(n => typeOf(n) === 'special').map(n => [n, nextSpecial(n)]).filter(([, d]) => d && (limitDays == null || dayDiff(d, todayIso()) <= limitDays));
  rows.sort((a, b) => a[1].localeCompare(b[1]) || a[0].title.localeCompare(b[0].title, LOC()));
  return rows;
}

function notesHTML() {
  const tab = notesTab();
  // „Alle“ bleibt links stehen, nur die anderen Reiter wischen
  const ntBtn = ([k, t, tp]) => `<button role="tab" id="ntab-${k}" aria-controls="ntab-pane" data-action="notes-tab" data-t="${k}" aria-selected="${k === tab}"${k === tab ? '' : ' tabindex="-1"'}>${tp ? `<span class="nt-ic nt-tpl" style="--c:${colorOf(tp.color)}" aria-hidden="true">${ICON_TPL}</span>${esc(t)}` : `${k === 'all' ? '' : `<span class="nt-ic" aria-hidden="true">${TYPE_ICON[k]}</span>`}${T(t)}`}</button>`;
  const [allTab, ...restTabs] = noteTabs();
  const tabs = `<div class="ntabs-row"><div class="ntabs" role="tablist" aria-label="${T('Was anzeigen')}">${ntBtn(allTab)}<div class="ntabs-sc">${restTabs.map(ntBtn).join('')}</div></div>
    <button type="button" class="icon-btn nt-gear" data-action="tpl-manage" aria-label="${T('Vorlagen verwalten')}" title="${T('Vorlagen verwalten')}">${ICON_GEAR}<span class="nt-gear-l" aria-hidden="true">${T('Vorlagen verwalten')}</span><span class="nt-gear-s" aria-hidden="true">${T('Vorlagen')}</span></button></div>`;
  const tp = tab.startsWith('t-') ? tplById(tab.slice(2)) : null;
  // Am Desktop stehen die Reiter als Seitenleiste links (wie die Kalenderliste bei Apple und Google)
  return `<div class="notes-grid">${tabs}<div class="ntab-pane" id="ntab-pane" role="tabpanel" aria-labelledby="ntab-${tab}">${tp ? tplTabHTML(tp) : tab === 'special' ? specialTabHTML() : tab === 'note' ? noteTabHTML() : notesListHTML(tab === 'all' ? null : tab)}</div></div>`;
}

function specialTabHTML() {
  const rows = specialList();
  return `<section class="sec">
    <div class="sec-head"><h2>${T('Besondere Tage')}</h2>${rows.length ? `<span class="count">${rows.length}</span><button class="btn primary sm" data-action="plus-pick" data-type="special">${ICON.plus}${T('Neu')}</button>` : ''}</div>
    ${rows.length ? `<ul class="sp-list">${rows.map(([n, d]) => specialRow(n, d)).join('')}</ul>`
      : `<div class="empty-card">${ART.gift}<p class="empty-title">${T('Noch keine besonderen Tage')}</p><p>${T('Geburtstage, Jahrestage und alles, was jedes Jahr wiederkommt. Du siehst hier, wie lange es noch dauert.')}</p><button class="btn primary" data-action="plus-pick" data-type="special">${ICON.plus}${T('Besonderen Tag anlegen')}</button></div>`}
  </section>`;
}

// Reiter einer Vorlage: alles, was mit ihr angelegt wurde, neueste zuerst (bleibt auch nach Löschen + Rückgängig gleich)
function tplTabHTML(t) {
  const list = S.notes.filter(n => n.tpl === t.id).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return `<section class="sec">
    <div class="sec-head"><h2>${esc(t.name)}</h2>${list.length ? `<span class="count">${list.length}</span>` : ''}<button class="btn primary sm" data-action="plus-pick" data-tpl="${t.id}">${ICON.plus}${T('Neu')}</button></div>
    ${list.length ? `<div class="nlist">${(ro => list.map(n => noteCard(n, ro)).join(''))(recurringOpen())}</div>`
      : `<div class="empty-card">${ART.notes}<p class="empty-title">${T('Noch nichts in „{n}“', { n: esc(t.name) })}</p><p>${T('Mit „Neu“ legst du einen Eintrag mit dieser Vorlage an. Name, Farbe und Text sind dann schon ausgefüllt.')}</p></div>`}
  </section>`;
}

// Zahnrad: Vorlagen umbenennen, Farbe ändern, löschen
function tplManage() {
  const list = tplList();
  openModal(`
    <h2 class="m-title" id="tpl-title">${T('Vorlagen')}</h2>
    ${list.length ? `<p class="m-text">${T('Jede Vorlage hat einen eigenen Reiter und steht im Plus-Menü. Tipp eine an, um sie zu ändern.')}</p>
    <div class="plus-list" role="group" aria-labelledby="tpl-title">${list.map(t => `
      <button class="plus-item" data-action="tpl-edit" data-id="${t.id}">
        <span class="pi-ic pi-tpl" style="--c:${colorOf(t.color)}">${ICON_TPL}</span><span class="pi-tx"><b>${esc(t.name)}</b><small>${esc(tplSub(t))} · ${T(S.notes.filter(n => n.tpl === t.id).length === 1 ? '1 Eintrag' : '{n} Einträge', { n: S.notes.filter(n => n.tpl === t.id).length })}</small></span>
      </button>`).join('')}</div>`
    : `<p class="m-text">${T('Noch keine Vorlagen. Öffne einen Eintrag, zum Beispiel eine Packliste, und tipp unten auf „Als Vorlage speichern“.')}</p>`}
    <div class="m-actions"><button class="btn primary" data-action="close-modal">${T('Fertig')}</button></div>`, { label: 'tpl-title' });
}

async function tplEdit(id) {
  const t = tplById(id);
  if (!t) return;
  closeModal();
  let del = false;
  const ask = formDialog({
    title: 'Vorlage ändern',
    body: `<div class="field"><label for="tpl-name">${T('Name der Vorlage')}</label><input id="tpl-name" name="name" maxlength="30" required autocomplete="off" value="${esc(t.name)}"></div>
      <div class="field"><label for="tpl-etitle">${T('Titel neuer Einträge')}</label><input id="tpl-etitle" name="title" maxlength="60" autocomplete="off" value="${esc(t.title || t.name)}"></div>
      <fieldset class="field"><legend>${T('Farbe')}</legend>${swatches(t.color)}</fieldset>
      <div class="field"><label for="tpl-text">${T('Text')}</label><textarea id="tpl-text" name="text" class="lt-ta" rows="5" maxlength="${DETAILS_MAX}" placeholder="${T('z. B. eine Packliste')}">${esc(t.text || '')}</textarea></div>
      <p class="help">${T('Titel und Text füllen neue Einträge vor. Die Farbe gilt auch für alle Einträge, die schon zu dieser Vorlage gehören.')}</p>
      <button type="button" class="btn danger sm tpl-del">${T('Vorlage löschen')}</button>`,
    ok: 'Speichern',
    validate: f => tplDup(String(f.get('name')), t.id),
  });
  $('.tpl-del', modalLayer)?.addEventListener('click', () => { del = true; closeModal(); });
  const fd = await ask;
  if (!fd) return del ? tplDelete(id) : tplManage();
  const color = fd.get('color') || t.color;
  await saveTpl({ ...t, name: String(fd.get('name')).trim().slice(0, 30), title: String(fd.get('title') || '').trim().slice(0, 60), text: String(fd.get('text') || '').slice(0, DETAILS_MAX), color });
  // Wie bei Google: Die Farbe der Kategorie gilt für alle ihre Einträge (geteilte Kopien gehören anderen)
  const recolor = color !== t.color ? S.notes.filter(n => n.tpl === id && !n.shared && n.color !== color) : [];
  const old = recolor.map(n => [n.id, n.color]);
  for (const n of recolor) { n.color = color; n.updatedAt = Date.now(); await DB.put('notes', n); }
  refreshAll();
  tplManage();
  if (!old.length) { toast(T('Vorlage „{n}“ gespeichert', { n: String(fd.get('name')).trim() })); return; }
  toast(T(old.length === 1 ? 'Vorlage gespeichert, 1 Eintrag hat die neue Farbe' : 'Vorlage gespeichert, {n} Einträge haben die neue Farbe', { n: old.length }), async () => {
    for (const [nid, c] of old) { const cur = noteById(nid); if (cur) { cur.color = c; cur.updatedAt = Date.now(); await DB.put('notes', cur); } }
    refreshAll();
  });
}

// Löschen: Die Einträge bleiben und stehen danach wieder nur unter ihrer Art
async function tplDelete(id) {
  const t = tplById(id);
  if (!t) return;
  const notes = S.notes.filter(n => n.tpl === id);
  const ok = await confirmDialog({
    title: T('Vorlage „{n}“ löschen?', { n: t.name }),
    text: notes.length ? T(notes.length === 1 ? 'Der Reiter und der Eintrag im Plus-Menü verschwinden. Der eine Eintrag bleibt erhalten und steht dann unter „{a}“.' : 'Der Reiter und der Eintrag im Plus-Menü verschwinden. Die {n} Einträge bleiben erhalten und stehen dann unter ihrer Art, z. B. „{a}“.', { n: notes.length, a: T(NOTE_TABS.find(x => x[0] === (t.type || 'note'))?.[1] || 'Notizen') }) : 'Der Reiter und der Eintrag im Plus-Menü verschwinden.',
    ok: 'Vorlage löschen',
  });
  if (!ok || !tplById(id)) return;
  await putTpls(list => { const i = list.findIndex(x => x.id === id); if (i >= 0) list[i] = { id, del: true, updatedAt: Date.now() }; });
  for (const n of notes) { delete n.tpl; n.updatedAt = Date.now(); await DB.put('notes', n); }
  refreshAll();
  toast(T('Vorlage „{n}“ gelöscht', { n: t.name }), async () => {
    await saveTpl(t);
    for (const n of notes) { const cur = noteById(n.id); if (cur) { cur.tpl = id; cur.updatedAt = Date.now(); await DB.put('notes', cur); } }
    refreshAll();
  });
}

// „Als Vorlage speichern“ auf der Seite eines Eintrags: Name, Farbe, Art, Zeitraum, Aussetzen und Text
async function tplFromNote(noteId) {
  const n = noteById(noteId);
  if (!n || n.shared) return;
  if (tplList().length >= TPL_MAX) { toast(T('Mehr als {n} Vorlagen gehen nicht. Lösch zuerst eine über das Zahnrad.', { n: TPL_MAX })); return; }
  const range = (NP?.entryId ? [entryById(NP.entryId, NP.noteId, NP.entryDate)] : S.entries.filter(e => e.noteId === n.id)).some(e => e && isRange(e));
  const f = NP?.noteId === noteId ? npForm() : null;
  // Ohne eigenen Text der Reihe zählen die Details des offenen Termins (die speichern sofort)
  flushDetails();
  const ownDetails = NP?.entryId ? entryById(NP.entryId, NP.noteId, NP.entryDate)?.details || '' : '';
  const fType = f?.querySelector('[name=ntype]:checked')?.value;
  const type = fType || typeOf(n);
  const draft = { type: type === 'special' ? 'note' : type, range, pause: f?.pause ? f.pause.checked : !!n.pause, text: (f?.ntext ? f.ntext.value : n.text || '').trim() ? (f?.ntext ? f.ntext.value : n.text) : ownDetails };
  const color = f?.querySelector('[name=color]:checked')?.value || n.color;
  const name = (f?.title?.value.trim() || n.title).slice(0, 30);
  draft.title = (f?.title?.value.trim() || n.title).slice(0, 60);
  const keep = [T('Titel'), T('Farbe'), T('Art'), range && T('Zeitraum'), draft.pause && T('„Andere Aufgaben aussetzen“'), draft.text.trim() && T('der Text')].filter(Boolean);
  const fd = await formDialog({
    title: 'Als Vorlage speichern',
    body: `<p class="m-text">${T('Gespeichert werden {k}. Datum, Uhrzeit, Ort und Wiederholung wählst du jedes Mal neu. Dieser Eintrag selbst bleibt, wie er ist.', { k: keep.slice(0, -1).join(', ') + ` ${T('und')} ` + keep.at(-1) })}</p>
      <div class="field"><label for="tpl-name">${T('Name der Vorlage')}</label><input id="tpl-name" name="name" maxlength="30" required autocomplete="off" value="${esc(name)}"></div>
      <fieldset class="field"><legend>${T('Farbe')}</legend>${swatches(color)}</fieldset>`,
    ok: 'Vorlage speichern',
    validate: f => tplDup(String(f.get('name'))),
  });
  if (!fd) return;
  const t = { id: uid(), name: String(fd.get('name')).trim().slice(0, 30), color: fd.get('color') || color, ...draft };
  await saveTpl(t);
  refreshAll();
  if (NP) renderNotePage();
  toast(T('Vorlage „{n}“ gespeichert. Du findest sie im Plus-Menü und als Reiter unter Notizen.', { n: t.name }));
}

// Freie Notizen: zuletzt bearbeitete zuerst
function noteTabHTML() {
  const list = S.notes.filter(n => typeOf(n) === 'note').sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
  return `<section class="sec">
    <div class="sec-head"><h2>${T('Notizen')}</h2>${list.length ? `<span class="count">${list.length}</span><button class="btn primary sm" data-action="plus-pick" data-type="note">${ICON.plus}${T('Neu')}</button>` : ''}</div>
    ${list.length ? `<div class="nlist">${list.map(n => noteCard(n)).join('')}</div>`
      : `<div class="empty-card">${ART.notes}<p class="empty-title">${T('Noch keine Notizen')}</p><p>${T('Für alles, was du festhalten willst, z. B. eine Packliste. Ein Datum ist freiwillig.')}</p><button class="btn primary" data-action="plus-pick" data-type="note">${ICON.plus}${T('Notiz anlegen')}</button></div>`}
  </section>`;
}

// Alle, Aufgaben oder Termine: oben „Offen“, darunter die Liste. type = null zeigt alles.
function notesListHTML(type) {
  const fits = n => !!n && (type ? typeOf(n) === type : typeOf(n) !== 'special');
  const all = [...S.entries.filter(e => eStatus(e) === 'planned' && fits(noteById(e.noteId))), ...recurringOpen().filter(v => fits(noteById(v.noteId)))].filter(e => !isPastEvent(e));
  // Überfälliges immer ganz oben, danach höchstens 6, die gerade laufen oder als Nächstes kommen
  const byDate = (a, b) => a.date.localeCompare(b.date) || byTime(a, b);
  const overdueL = all.filter(isOverdue).sort(byDate);
  const upcoming = all.filter(e => !isOverdue(e)).sort(byDate);
  const open = [...overdueL, ...upcoming];
  const openShown = [...overdueL, ...(S.moreOpen ? upcoming : upcoming.slice(0, OPEN_MAX))];
  const openList = open.length
    ? `<ul class="olist">${openShown.map(e => {
        const n = noteById(e.noteId);
        const od = isOverdue(e);
        return `<li class="orow ${od ? 'overdue' : ''}" style="--c:${colorOf(n.color)}">
          ${isRange(e) ? '<span class="check-ph" aria-hidden="true"></span>' : noCheck(e) || isSpecialE(e) ? checkBtn(e, '') : `<button class="check" data-action="toggle-entry" data-id="${e.id}" aria-label="${T('{n} am {d}{t} als erledigt markieren', { n: esc(n.title), d: fmtShort(e.date), t: timeOf(e) ? T(' um {t}', { t: timeOf(e).from }) : '' })}">${ICON.check}</button>`}
          <button class="o-main" data-action="np-open" data-id="${e.id}" data-note="${e.noteId}">
            <span class="o-title"><i class="sw"></i>${esc(n.title)}${detailsBadge(e)}${repE(n, e) ? `<span class="rep-ic" title="${T('Wiederkehrend')}">${ICON_REPEAT}<span class="sr">${T('wiederkehrend')}</span></span>` : ''}</span>
            <span class="o-date">${isRange(e) ? (e.date <= todayIso() ? T('Läuft noch bis {w} {d}, noch {a} von {b} Tagen', { w: fmt(e.end, { weekday: 'short' }), d: fmtShort(e.end), a: dayDiff(e.end, todayIso()) + 1, b: spanDays(e) }) : T('Geplant für {s}, {n} Tage', { s: fmtSpan(e), n: spanDays(e) })) : `${T(od ? 'Überfällig seit' : 'Geplant für')} ${fmt(e.date, { weekday: 'short' })} ${fmtShort(e.date)}${timeOf(e) ? `, ${fmtTime(timeOf(e))}` : ''}`}</span>
          </button>
        </li>`;
      }).join('')}</ul>${upcoming.length > OPEN_MAX ? moreToggle('open', !!S.moreOpen, upcoming.length - OPEN_MAX) : ''}`
    : S.notes.length ? `<p class="empty-line">${ART.open}<span>${T('Alles erledigt. Geplante Termine stehen hier, bis du sie abhakst.')}</span></p>` : '';

  const mine = type ? S.notes.filter(n => typeOf(n) === type) : S.notes;
  const shown = notesAllShown(mine) ? mine : mine.slice(0, NOTES_MAX);
  const list = mine.length
    ? `<div class="nlist">${(ro => shown.map(n => noteCard(n, ro)).join(''))(recurringOpen())}</div>${mine.length > NOTES_MAX ? moreToggle('notes', notesAllShown(mine), mine.length - NOTES_MAX) : ''}`
    : type ? `<div class="empty-card">${ART.notes}<p class="empty-title">${T(type === 'task' ? 'Noch keine Aufgaben' : 'Noch keine Termine')}</p><p>${T(type === 'task' ? 'Zum Beispiel „Wäsche waschen“. Danach trägst du ein, wann du es gemacht hast oder machen willst.' : 'Zum Beispiel „Zahnarzt“, mit Datum und Uhrzeit.')}</p><button class="btn primary" data-action="plus-pick" data-type="${type}">${ICON.plus}${T(type === 'task' ? 'Aufgabe anlegen' : 'Termin anlegen')}</button></div>`
    : `<div class="empty-card">${ART.notes}<p class="empty-title">${T('Noch keine Einträge')}</p><p>${T('Zum Beispiel „Bettwäsche wechseln“. Danach trägst du ein, wann du es gemacht hast oder machen willst. Jeder Tag erscheint im Kalender.')}</p><button class="btn primary" data-action="new-note">${ICON.plus}${T('Ersten Eintrag anlegen')}</button></div>`;
  // Unter „Alle“: die besonderen Tage der nächsten 30 Tage
  const soon = type ? [] : specialList(30);

  return `
    ${mine.length ? `<section class="sec">
      <div class="sec-head"><h2>${T('Offen')}</h2>${open.length ? `<span class="count">${open.length}</span>` : ''}${S.notes.length && !$('#fab-slot') ? `<button class="btn primary sm" data-action="new-note">${ICON.plus}${T('Neu')}</button>` : ''}</div>
      ${openList}
    </section>` : ''}
    ${soon.length ? `<section class="sec">
      <div class="sec-head"><h2>${T('Demnächst')}</h2><span class="count">${soon.length}</span></div>
      <ul class="sp-list">${soon.map(([n, d]) => specialRow(n, d)).join('')}</ul>
    </section>` : ''}
    <section class="sec">
      <div class="sec-head"><h2>${T(type === 'task' ? 'Deine Aufgaben' : type === 'event' ? 'Deine Termine' : 'Alle Einträge')}</h2>${mine.length ? `<span class="count">${mine.length}</span>` : ''}</div>
      ${list}
    </section>`;
}

// Eine aufgeklappte Notiz hinter dem Pfeil bleibt sichtbar
const notesAllShown = (list = S.notes) => !!S.notesMore || list.findIndex(n => n.id === S.openNote) >= NOTES_MAX;

// Abhak-Knopf. Ein vergangener Zeitraum ist automatisch erledigt und lässt sich nicht umschalten.
function checkBtn(e, who) {
  // Besondere Tage hakt man nicht ab: an der Stelle steht ein Symbol
  if (isSpecialE(e)) return `<span class="check-ph sp-ic" aria-hidden="true">${ICON_GIFT}</span>`;
  if (noCheck(e)) return `<span class="check-ph sp-ic ev-ic" aria-hidden="true">${ICON_CLOCK}</span>`;
  if (isRange(e) && !rangeOver(e)) return `<span class="check-ph" aria-hidden="true"></span>`;
  if (rangeOver(e)) return `<button class="check on locked" data-action="toggle-entry" data-id="${e.id}" aria-disabled="true" aria-label="${who}${T('Zeitraum vorbei, automatisch erledigt')}">${ICON.check}</button>`;
  return `<button class="check ${eStatus(e) === 'done' ? 'on' : ''}" data-action="toggle-entry" data-id="${e.id}" aria-label="${who}${T(eStatus(e) === 'done' ? 'als geplant markieren' : 'als erledigt markieren')}">${ICON.check}</button>`;
}

function kindSeg(range = false, recur = false) {
  return `<fieldset class="seg sm kind" aria-label="${T(recur ? 'Einzelner Tag, Zeitraum oder Wiederholung' : 'Einzelner Tag oder Zeitraum')}">
    <label><input type="radio" name="kind" value="day" ${range ? '' : 'checked'}><span>${T('Einzelner Tag')}</span></label>
    <label><input type="radio" name="kind" value="range" ${range ? 'checked' : ''}><span>${T('Zeitraum')}</span></label>
    ${recur ? `<label><input type="radio" name="kind" value="recur"><span>${T('Wiederholen')}</span></label>` : ''}
  </fieldset>`;
}

// Liest Start und Ende aus einem Formular mit kindSeg(). Gibt einen Fehlertext oder {date, end} zurück.
function readSpan(fd) {
  const date = fd.get('date');
  if (!date) return { error: T('Wähle zuerst ein Datum.') };
  if (fd.get('kind') !== 'range') return yearOdd(date) ? { error: yearOdd(date) } : { date, end: null };
  const odd = yearOdd(date) || yearOdd(fd.get('end'));
  if (odd) return { error: odd };
  const end = fd.get('end');
  if (!end) return { error: T('Wähle, bis wann der Zeitraum geht.') };
  if (end < date) return { error: T('Das Ende liegt vor dem Start.') };
  return { date, end: end > date ? end : null };
}

function noteCard(n, ro) {
  const es = S.entries.filter(e => e.noteId === n.id);
  const done = es.filter(e => eStatus(e) === 'done');
  const planned = es.filter(e => eStatus(e) !== 'done' && !isPastEvent(e)).length;
  const overdue = es.filter(isOverdue).length;
  const lastDone = done.map(endOf).filter(d => d <= todayIso()).sort().pop();
  const ty = typeOf(n);
  // Checkliste in der Notiz: Fortschritt schon in der Übersicht statt der ersten Zeile
  const lp = listProgress(n.text), prog = lp.total ? T('{d} von {t} abgehakt', { d: lp.done, t: lp.total }) : '';
  const metaParts = [lastDone ? T('Zuletzt am {d}', { d: fmtShort(lastDone) }) : prog || (n.text?.trim() ? n.text.trim().split('\n')[0].replace(/^[☐☑•] /, '').slice(0, 60) : T(ty === 'note' ? 'Ohne Datum' : ty === 'event' ? 'Noch kein vergangener Termin' : 'Noch nie erledigt'))];
  if (lastDone && prog) metaParts.push(prog);
  if (planned) metaParts.push(T('{n} geplant', { n: planned }));
  if (ty === 'special') { const nx = nextSpecial(n); metaParts.splice(0, metaParts.length, nx ? `${fmtShort(nx)}, ${countdown(nx)}` : T('Jedes Jahr')); }
  if (ty === 'note' && planned === 0 && lastDone) metaParts.length = prog ? 2 : 1;
  if (n.who && typeof whoName === 'function') metaParts.push(whoName(n.who));
  const openV = n.recur || n.recurPast?.length ? (ro || recurringOpen()).filter(v => v.noteId === n.id) : [];
  const overdueV = openV.filter(v => isOverdue(v)).length;
  return `
    <article class="note" style="--c:${colorOf(n.color)}">
      <button class="note-head" data-action="open-note" data-id="${n.id}">
        <i class="sw lg"></i>
        <span class="n-text"><span class="n-title"><span class="n-type" title="${T(TYPE_NAME[ty])}">${TYPE_ICON[ty]}<span class="sr">${T(TYPE_NAME[ty])}: </span></span>${esc(n.title)}</span><span class="n-meta">${esc(metaParts.join(', '))}</span>${n.recur && ty !== 'special' ? `<span class="n-rep">${ICON_REPEAT}${esc(recurText(n.recur))}</span>` : ''}</span>
        ${overdue + overdueV ? `<span class="badge-od">${T('{n} überfällig', { n: overdue + overdueV })}</span>` : ''}
        <span class="chev chev-r">${ICON.right}</span>
      </button>
    </article>`;
}

/* ---------- Tagesansicht ---------- */

function relLabel(ds) {
  const t = todayIso();
  if (ds === t) return T('Heute');
  if (ds === iso(addDays(new Date(), -1))) return T('Gestern');
  if (ds === iso(addDays(new Date(), 1))) return T('Morgen');
  const d = dayDiff(ds, t);
  if (Math.abs(d) <= 30) return d > 0 ? T('In {n} Tagen', { n: d }) : T('Vor {n} Tagen', { n: -d });
  return String(parse(ds).getFullYear());
}

// Ab 900 px steht der Tag als Fenster rechts neben dem Kalender (siehe style.css)
const sideSheet = () => matchMedia('(min-width: 900px)').matches;
async function openDay(ds, keepReturn = false, tab = 'tasks') {
  if (S.rec) stopRec();
  flushDetails();
  dictStop();
  if (S.view === 'diary' && !sheetOpen) { flushDiary(); $('#view').innerHTML = ''; }
  if (!keepReturn) S.returnView = null;
  S.selected = ds;
  S.calSel = ds;
  S.calPicked = true;
  // Heute und später: neue Termine starten als geplant; vergangene Tage als erledigt
  S.addStatus = ds < todayIso() ? 'done' : 'planned';
  S.addEnd = null;
  S.addStart = null;
  S.addTime = null;
  S.addRecur = false;
  S.addRecurVal = null;
  S.dayTab = tab;
  S.editEntry = null;
  S.planScrolled = false;
  S.dayMedia = await DB.mediaFor(S.profile.id, ds);
  const di = S.diary.get(ds);
  if (di && (di.mediaCount || 0) !== S.dayMedia.length) {
    di.mediaCount = S.dayMedia.length;
    await DB.put('diary', di);
  }
  sheetLayer.innerHTML = `
    <div class="backdrop" data-action="close-sheet"></div>
    <div class="sheet full" role="dialog" aria-modal="${!sideSheet()}" aria-labelledby="sheet-title">
      <div class="grabber" aria-hidden="true"></div>
      <header class="sheet-head">
        <div><p class="sheet-sub">${relLabel(ds)}</p><h2 id="sheet-title">${esc(fmtLong(ds))}</h2></div>
        <button class="icon-btn" data-action="close-sheet" aria-label="${T('Tag schließen')}">${ICON.x}</button>
      </header>
      <div class="sheet-body">
        <div class="seg day-tabs" role="tablist" aria-label="${T('Ansicht des Tages')}">
          ${[['tasks', 'Einträge'], ['diary', 'Tagebuch'], ['plan', 'Tagesplan']].map(([k, t]) => `<button role="tab" id="tab-${k}" data-action="day-tab" data-t="${k}" aria-controls="pane-${k}" aria-selected="${k === tab}"${k === tab ? '' : ' tabindex="-1"'}>${T(t)}</button>`).join('')}
        </div>
        <section class="ssec" id="pane-plan" role="tabpanel" aria-labelledby="tab-plan" hidden>
          <h3 class="sr">${T('Tagesplan')}</h3>
          <div id="day-plan"></div>
        </section>
        <section class="ssec" id="pane-tasks" role="tabpanel" aria-labelledby="tab-tasks" hidden>
          <h3 class="sr">${T('Einträge')}</h3>
          <div id="day-tasks"></div>
        </section>
        <section class="ssec" id="pane-diary" role="tabpanel" aria-labelledby="tab-diary" hidden>
          <h3 class="sr">${T('Tagebuch')}</h3>
          ${diaryHidden() ? diaryLockedHTML() : `${listBar('diary-text', { checks: false })}
          <label class="sr" for="diary-text">${T('Tagebucheintrag')}</label>
          <textarea id="diary-text" class="lt-ta" data-day="${ds}" rows="5" placeholder="${T('Was war heute los?')}">${esc(di?.text || '')}</textarea>
          <p class="saved" id="saved-ind" aria-live="polite"></p>
          <div id="diary-loc"></div>
          <div id="media-area"></div>`}
        </section>
      </div>
    </div>`;
  sheetLayer.hidden = false;
  sheetOpen = true;
  document.body.classList.add('sheet-open');
  bgLock();
  // Die Zurück-Taste (Browser, Android) schließt den Tag statt die App zu verlassen
  if (history.state?.hk !== 'sheet') history.pushState({ hk: 'sheet' }, '');
  renderDayTasks();
  renderDiaryLoc();
  renderMedia();
  showDayTab();
  renderView();
  requestAnimationFrame(() => sheetLayer.classList.add('in'));
  $('.sheet-head .icon-btn', sheetLayer).focus({ preventScroll: true });
}

function renderDayTasks() {
  const el = $('#day-tasks');
  if (!el) return;
  // Schon getippter Name einer neuen Notiz bleibt beim Neuzeichnen erhalten (z. B. nach Ändern von „Bis“)
  const typed = $('#day-new-title')?.value || '';
  const act = el.contains(document.activeElement) ? document.activeElement : null;
  const focusId = act?.id || '';
  // Ein gerade bearbeitetes Textfeld behält beim Neuzeichnen (z. B. nach Abgleich) Text und Cursor
  const keep = act && act.tagName === 'TEXTAREA' ? { v: act.value, a: act.selectionStart, b: act.selectionEnd } : null;
  // Halb ausgefüllte Wiederholung bleibt beim Neuzeichnen erhalten
  const rf = S.addRecur && $('#add-recur-form');
  if (rf) S.addRecurVal = readRecur(new FormData(rf)) || { freq: '', start: S.selected };
  renderDayTasksInner(el);
  const f = focusId && document.getElementById(focusId);
  if (f) {
    if (keep && f.value !== keep.v) { f.value = keep.v; fireInput(f); }
    if (keep) f.setSelectionRange(keep.a, keep.b);
    f.focus({ preventScroll: true });
  }
  if (typed && $('#day-new-title') && S.selected === S.typedFor) $('#day-new-title').value = typed;
  S.typedFor = S.selected;
}

function renderDayTasksInner(el) {
  const ds = S.selected;
  // Erst Termine ohne Uhrzeit, dann nach Uhrzeit, sonst nach Name
  const list = entriesForDay(ds).sort((a, b) => specialFirst(a, b) || (timeOf(a)?.from || '').localeCompare(timeOf(b)?.from || '') || noteById(a.noteId).title.localeCompare(noteById(b.noteId).title, 'de'));
  // Schnell eintragen: Notizen, die an diesem Tag noch nicht stehen, zuletzt benutzte zuerst (ohne Zeiträume wie Urlaub und ohne fremde, nur lesbare)
  const lastUse = n => S.entries.reduce((m, e) => (e.noteId === n.id && e.date > m ? e.date : m), '');
  const quick = S.notes.filter(n => typeOf(n) === 'task' && !n.pause && !(n.shared && !n.shared.edit) && !list.some(e => e.noteId === n.id) && !S.entries.some(e => e.noteId === n.id && isRange(e)))
    .sort((a, b) => lastUse(b).localeCompare(lastUse(a)) || a.title.localeCompare(b.title, LOC()));
  el.innerHTML = `
    ${holsOf(ds).length ? `<ul class="dlist d-hol">${holRows(holsOf(ds), 'drow')}</ul>` : ''}
    ${list.length ? `<ul class="dlist">${list.map(e => {
      const n = noteById(e.noteId);
      const t = timeOf(e);
      return `<li class="drow ${statusClass(e)}" style="--c:${colorOf(n.color)}" data-row="${e.id}">
        ${checkBtn(e, `${esc(n.title)}: `)}
        <button class="d-title" data-action="entry-edit" data-id="${e.id}" aria-label="${T(viewFirst(e) ? '{n} ansehen' : '{n} bearbeiten', { n: esc(n.title) + (t ? `, ${fmtTime(t)}` : '') })}"><i class="sw"></i><span class="d-name">${t ? `<span class="d-time">${fmtTime(t)}</span>` : ''}${esc(n.title)}${isRange(e) ? `<small class="d-span">${rtimeOf(e) ? fmtSpanFull(e) : fmtSpan(e)}, ${T('Tag {a} von {b}', { a: dayDiff(ds, e.date) + 1, b: spanDays(e) })}${n.pause ? T(' · Wiederholungen pausiert') : ''}</small>` : ''}${locLine(e.loc)}</span>${detailsBadge(e)}${repE(n, e) ? `<span class="rep-ic" title="${T('Wiederkehrend')}">${ICON_REPEAT}<span class="sr">${T('wiederkehrend')}</span></span>` : ''}</button>
        <span class="tag">${statusLabel(e)}</span>
        ${joinBtn(n)}
        ${e.virtual ? '' : locBtn(e, n.title)}
        <button class="icon-btn sm" data-action="delete-entry" data-id="${e.id}" aria-label="${T(e.virtual ? '{n}: diesen Termin überspringen' : isRange(e) ? '{n}: ganzen Zeitraum löschen' : '{n} von diesem Tag entfernen', { n: esc(n.title) })}" title="${T(e.virtual ? 'Überspringen' : isRange(e) ? 'Ganzen Zeitraum löschen' : 'Von diesem Tag entfernen')}" data-kind="${e.virtual ? 'skip' : 'del'}">${e.virtual ? `<span class="skip-t">${T('Überspringen')}</span>` : ICON.trash}</button>
      </li>${detailsPreview(e) ? `<li class="d-prev" style="--c:${colorOf(n.color)}">${detailsPreview(e)}</li>` : ''}`;
    }).join('')}</ul>` : `<p class="empty-line">${ART.day}<span>${T('Für diesen Tag ist noch nichts geplant.')}</span></p>`}
    <div class="day-bar">
      ${quick.length ? `<div class="day-quick" role="group" aria-labelledby="dq-l"><span class="dq-label" id="dq-l">${T('Schnell planen')}</span>${quick.map(n => `<button class="qchip" data-action="day-quick" data-id="${n.id}" style="--c:${colorOf(n.color)}" aria-label="${T(ds > todayIso() ? '„{n}“ für diesen Tag planen' : '„{n}“ an diesem Tag als erledigt eintragen', { n: esc(n.title) })}">${ICON.plus}${esc(n.title)}</button>`).join('')}</div>` : ''}
      <button class="fab day-fab" data-action="new-note" aria-label="${T('Neu anlegen für {d}', { d: esc(fmtLong(ds)) })}">${ICON.plus}${T('Neu')}</button>
    </div>`;
  renderDayPlan();
}

// Uhrzeit eines Termins speichern. Bei einem wiederkehrenden Termin an der Wiederholung, sonst am Eintrag.
async function setEntryTime(id, time, { quiet = false } = {}) {
  if (sharedEntryLocked(id)) return false;
  if (id.startsWith('v|')) {
    const [, noteId, date] = id.split('|');
    const n = noteById(noteId), r = n && ruleFor(n, date);
    if (!r) return false;
    if (date < todayIso() || r !== n.recur) {
      // Ein vergangener Termin: nur dieser eine bekommt die Uhrzeit, die Regel bleibt
      const e = { id: uid(), profileId: S.profile.id, noteId, date, status: 'planned', occ: true, createdAt: Date.now(), ...(time ? { time, timeAt: Date.now() } : {}) };
      await DB.put('entries', e);
      S.entries.push(e);
    } else {
      // Gilt ab heute für alle kommenden Termine, frühere behalten ihre Uhrzeit
      changeRuleFromToday(n, x => { if (time) x.time = time; else delete x.time; });
      n.updatedAt = Date.now();
      await DB.put('notes', n);
    }
  } else {
    const e = S.entries.find(x => x.id === id);
    if (!e) return false;
    const clash = clashOf(e.noteId, e.date, null, time, e);
    if (clash) { toast(clashText(clash, e.noteId, e.date, null, time)); return false; }
    if (time) e.time = time; else delete e.time;
    e.timeAt = Date.now();
    await DB.put('entries', e);
  }
  refreshAll();
  if (!quiet) toast(time ? T('Uhrzeit gespeichert: {t}', { t: fmtTime(time) }) : T('Termin ist jetzt ohne Uhrzeit'));
  return true;
}

// Uhrzeit aus dem Formular für neue Termine. false = ungültig (Hinweis gezeigt), null = ohne Uhrzeit
function addTime() {
  if (S.addEnd !== null) return null;
  const from = $('#add-from')?.value || '', to = $('#add-to')?.value || '';
  const err = timeError(from, to);
  if (err) { addMsg(err); $(from ? '#add-to' : '#add-from')?.focus(); return false; }
  return validTime({ from, to });
}

/* Tagesplan: Stunden von 0 bis 24 Uhr, Termine mit Uhrzeit als Blöcke. Ohne Ende gilt eine Stunde. */
const HOUR_PX = 32;

function renderDayPlan() {
  const el = $('#day-plan');
  if (!el) return;
  const ds = S.selected;
  const list = entriesForDay(ds);
  const name = e => noteById(e.noteId).title;
  // Zeitraum mit Uhrzeit: am ersten Tag ab dem Beginn, am letzten bis zum Ende im Stundenraster
  const seg = e => {
    const rt = rtimeOf(e);
    if (!rt) return timeOf(e);
    if (ds === e.date) return { from: rt.from, to: '24:00', label: T('ab {t}', { t: rt.from }) };
    return ds === e.end && rt.to > '00:00' ? { from: '00:00', to: rt.to, label: T('bis {t}', { t: rt.to }) } : null;
  };
  const untimed = list.filter(e => !seg(e)).sort((a, b) => name(a).localeCompare(name(b), 'de'));
  const timed = list.filter(seg).map(e => {
    const t = seg(e), a = minOf(t.from);
    const b = t.to ? minOf(t.to) : Math.min(a + 60, 1440);
    return { e, t, a, b, vb: Math.max(b, a + 38) };
  }).sort((x, y) => x.a - y.a || y.b - x.b);
  // Gleichzeitige Termine nebeneinander: Gruppen, die sich überschneiden, teilen sich die Breite
  let group = [], cols = [], groupEnd = -1;
  const close = () => { for (const it of group) it.n = cols.length; group = []; cols = []; groupEnd = -1; };
  for (const it of timed) {
    if (it.a >= groupEnd) close();
    let c = cols.findIndex(end => end <= it.a);
    if (c < 0) { c = cols.length; cols.push(0); }
    cols[c] = it.vb;
    it.col = c;
    group.push(it);
    groupEnd = Math.max(groupEnd, it.vb);
  }
  close();
  const now = new Date(), nowMin = now.getHours() * 60 + now.getMinutes();
  keepPlanTop();
  const pad = h => `${String(h).padStart(2, '0')}:00`;
  const chip = e => `<button class="dp-chip ${statusClass(e)}" data-action="plan-open" data-id="${e.id}" style="--c:${colorOf(noteById(e.noteId).color)}"><i class="sw"></i>${esc(name(e))}${detailsBadge(e)}${isRange(e) ? `<small>${fmtSpan(e)}</small>` : ''}</button>`;
  el.innerHTML = `
    <div class="dp-untimed">
      <span class="dp-ul">${T('Ohne Uhrzeit')}</span>
      ${untimed.length ? `<div class="dp-chips">${untimed.map(e => `<span class="dp-item">${isRange(e) && !rangeOver(e) ? '' : checkBtn(e, `${esc(name(e))}: `)}${chip(e)}</span>`).join('')}</div>` : `<span class="dp-none">${T('Keine')}</span>`}
    </div>
    <div class="dp-wrap">
    <button class="dp-more up" data-action="plan-more" data-dir="up" hidden></button>
    <div class="dp-scroll" id="dp-scroll">
      <div class="dp-grid" style="height:${24 * HOUR_PX}px">
        ${Array.from({ length: 24 }, (_, h) => `<button class="dp-hour" data-action="plan-hour" data-h="${h}" style="top:${h * HOUR_PX}px;height:${HOUR_PX}px" aria-label="${T('Neuer Termin um {t} Uhr', { t: pad(h) })}"><span>${pad(h)}</span></button>`).join('')}
        ${ds === todayIso() ? `<div class="dp-now" style="top:${(nowMin / 60) * HOUR_PX}px" aria-hidden="true"></div>` : ''}
        ${timed.map(it => {
          const n = noteById(it.e.noteId);
          const h = Math.max(((it.b - it.a) / 60) * HOUR_PX - 2, 20);
          // Spät am Abend (z. B. 23:45) nicht unten aus dem Raster ragen
          return `<button class="dp-ev ${statusClass(it.e)}${h < 30 ? ' short' : ''}" data-action="plan-open" data-id="${it.e.id}" data-from="${it.t.from}" style="--c:${colorOf(n.color)};top:${Math.min((it.a / 60) * HOUR_PX + 1, 24 * HOUR_PX - h - 1)}px;height:${h}px;left:calc(52px + (100% - 56px) * ${it.col} / ${it.n});width:calc((100% - 56px) / ${it.n} - 3px)" aria-label="${esc([n.title, it.t.label || fmtTime(it.t), statusLabel(it.e)].filter(Boolean).join(', '))}. ${T('Bearbeiten')}"><b>${esc(n.title)}${detailsBadge(it.e)}</b><small>${it.t.label || fmtTime(it.t)}</small></button>`;
        }).join('')}
      </div>
    </div>
    <button class="dp-more down" data-action="plan-more" data-dir="down" hidden></button>
    </div>
    <button class="btn soft sm dp-add" data-action="plan-add">${ICON.plus}${T('Termin hinzufügen')}</button>
    ${planListsHTML(list)}`;
  // Beim Öffnen zum ersten Termin bzw. 7 Uhr scrollen (heute: kurz vor jetzt), danach den Scrollstand behalten
  const sc = $('#dp-scroll');
  if (!sc?.clientHeight) return;
  if (!S.planScrolled) {
    const first = timed.length ? timed[0].a : ds === todayIso() ? Math.max(nowMin - 60, 0) : 7 * 60;
    sc.scrollTop = Math.max(0, (first / 60) * HOUR_PX - 8);
    S.planTop = sc.scrollTop;
    S.planScrolled = true;
  } else sc.scrollTop = S.planTop || 0;
  sc.addEventListener('scroll', planMore, { passive: true });
  planMore();
}

// Termine außerhalb des sichtbaren Ausschnitts: Hinweis oben bzw. unten, Tippen scrollt hin
function planMore() {
  const sc = $('#dp-scroll');
  if (!sc?.clientHeight) return;
  const evs = [...sc.querySelectorAll('.dp-ev')];
  const top = sc.scrollTop, bottom = top + sc.clientHeight;
  const sets = {
    up: evs.filter(b => b.offsetTop + b.offsetHeight <= top + 4),
    down: evs.filter(b => b.offsetTop >= bottom - 4),
  };
  for (const [dir, list] of Object.entries(sets)) {
    const btn = $(`.dp-more.${dir}`);
    if (!btn) continue;
    btn.hidden = !list.length;
    if (!list.length) continue;
    const t = (dir === 'up' ? list[list.length - 1] : list[0]).dataset.from;
    btn.textContent = `${dir === 'up' ? '↑' : '↓'} ${list.length === 1 ? T('1 weiterer um {t}', { t }) : T(dir === 'up' ? '{n} weitere, bis {t}' : '{n} weitere, ab {t}', { n: list.length, t })}`;
  }
}

// Scrollstand merken, solange der Tagesplan sichtbar ist (versteckt ist er immer 0)
function keepPlanTop() {
  const sc = $('#dp-scroll');
  if (sc?.clientHeight) S.planTop = sc.scrollTop;
}

// Jede Minute die Jetzt-Linie nachziehen, aber nicht, während jemand im Tagesplan etwas bedient (sonst springt der Fokus weg)
setInterval(() => { if (S.dayTab === 'plan' && !sheetLayer.hidden && S.selected === todayIso() && !$('#pane-plan')?.contains(document.activeElement)) renderDayPlan(); }, 60000);

function showDayTab() {
  keepPlanTop();
  for (const k of ['plan', 'tasks', 'diary']) {
    const on = S.dayTab === k;
    const b = $(`#tab-${k}`), p = $(`#pane-${k}`);
    if (b) { b.setAttribute('aria-selected', String(on)); b.tabIndex = on ? 0 : -1; }
    if (p) p.hidden = !on;
  }
  if (S.dayTab === 'plan') renderDayPlan();
}

// Ein Termin aus dem Tagesplan: in der normalen Terminliste zeigen und kurz hervorheben, ohne gleich zu bearbeiten
function showEntryInList(id) {
  S.dayTab = 'tasks';
  S.editEntry = null;
  renderDayTasks();
  showDayTab();
  const row = document.querySelector(`.drow[data-row="${CSS.escape(id)}"]`);
  if (!row) return;
  row.scrollIntoView({ block: 'center', behavior: 'instant' });
  row.classList.add('flash');
  row.querySelector('.d-title')?.focus({ preventScroll: true });
}


function renderMedia() {
  const el = $('#media-area');
  if (!el) return;
  S.urls.forEach(u => URL.revokeObjectURL(u));
  S.urls = [];
  const url = b => { const u = URL.createObjectURL(b); S.urls.push(u); return u; };
  const photos = S.dayMedia.filter(m => m.type === 'photo').sort((a, b) => a.createdAt - b.createdAt);
  const memos = S.dayMedia.filter(m => m.type === 'audio').sort((a, b) => a.createdAt - b.createdAt);
  const recording = S.rec && S.rec.date === S.selected;
  el.innerHTML = `
    ${photos.length ? `<div class="photos">${photos.map((m, i) => `
      <button class="photo" data-action="view-photo" data-id="${m.id}" aria-label="${T('Foto {n} öffnen', { n: i + 1 })}"><img src="${url(m.blob)}" alt="" loading="lazy"></button>`).join('')}</div>` : ''}
    ${memos.length ? `<ul class="memos">${memos.map((m, i) => `
      <li class="memo"><span class="memo-label">${ICON.mic}${T('Sprachmemo {n}', { n: i + 1 })}<small>${fmtDur(m.duration || 0)}</small></span>
        <audio controls preload="metadata" src="${url(m.blob)}"></audio>
        <button class="icon-btn sm" data-action="delete-media" data-id="${m.id}" aria-label="${T('Sprachmemo {n} löschen', { n: i + 1 })}">${ICON.x}</button>
      </li>`).join('')}</ul>` : ''}
    ${recording ? `
      <div class="recbar" role="status">
        <span class="rec-dot" aria-hidden="true"></span>
        <span class="rec-time" id="rec-time">0:00</span><span class="rec-max">${T('von {t}', { t: fmtDur(MAX_REC_SECONDS) })}</span>
        <button class="btn danger sm" data-action="rec-stop">${T('Aufnahme beenden')}</button>
      </div>` : `
      <div class="media-actions">
        <button class="btn soft" data-action="add-photo">${ICON.camera}${T('Foto hinzufügen')}</button>
        <button class="btn soft" data-action="rec-start">${ICON.mic}${T('Sprachmemo aufnehmen')}</button>
      </div>`}`;
}

let sheetOpen = false;
function closeSheet() {
  if (sheetLayer.hidden || !sheetOpen) return;
  sheetOpen = false;
  if (history.state?.hk === 'sheet') history.back();
  flushDiary();
  flushDetails();
  dictStop();
  if (S.rec) stopRec();
  sheetLayer.classList.remove('in');
  document.body.classList.remove('sheet-open');
  bgLock();
  const done = () => {
    if (sheetOpen) return; // inzwischen wieder geöffnet
    sheetLayer.hidden = true;
    sheetLayer.innerHTML = '';
    S.urls.forEach(u => URL.revokeObjectURL(u));
    S.urls = [];
  };
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) done(); else setTimeout(done, 220);
  const ds = S.selected;
  S.selected = null;
  if (S.returnView) {
    S.view = S.returnView;
    S.returnView = null;
    store.set('hk.view', S.view);
    renderApp();
    return;
  }
  if (S.view === 'diary') $('#view').innerHTML = '';
  renderView();
  const target = ds && document.querySelector(`[data-date="${ds}"]`);
  if (target) target.focus({ preventScroll: true });
}

/* ---------- Tagebuch speichern ---------- */

let diaryTimer = null;

function diaryRecord(ds) {
  return S.diary.get(ds) || { id: `${S.profile.id}|${ds}`, profileId: S.profile.id, date: ds, text: '', mediaCount: 0, updatedAt: Date.now() };
}

async function saveDiaryText(ds, text) {
  const old = diaryRecord(ds);
  const rec = { ...old, text, updatedAt: Date.now(), ...(text !== old.text ? { textAt: Date.now() } : {}) };
  S.diary.set(ds, rec);
  const ind = $('#saved-ind');
  try { await DB.put('diary', rec); } catch (err) {
    if (ind && S.selected === ds) ind.textContent = T('Nicht gespeichert');
    toast(saveErrorText(err, T('Das Tagebuch')));
    return;
  }
  if (ind && S.selected === ds) ind.innerHTML = `${ICON.check}${T('Gespeichert')}`;
  renderView();
}

function flushDiary() {
  if (!diaryTimer) return;
  clearTimeout(diaryTimer);
  diaryTimer = null;
  const ta = $('#diary-text');
  const ds = ta?.dataset.day || S.selected;
  if (ta && ds) saveDiaryText(ds, ta.value);
}

document.addEventListener('input', e => {
  if (e.target.id !== 'diary-text') return;
  // Der Tag steht am Feld selbst: schnelles Blättern darf den Text nie einem anderen Tag zuordnen
  const ds = e.target.dataset.day || S.selected;
  const ind = $('#saved-ind');
  if (ind) ind.textContent = T('Wird gespeichert …');
  clearTimeout(diaryTimer);
  diaryTimer = setTimeout(() => { diaryTimer = null; saveDiaryText(ds, e.target.value); }, 500);
});

async function changeMediaCount(ds, delta) {
  const rec = diaryRecord(ds);
  const ta = $('#diary-text');
  const text = ta && ta.dataset.day === ds ? ta.value : rec.text;
  const next = { ...rec, text, mediaCount: Math.max(0, (rec.mediaCount || 0) + delta), updatedAt: Date.now(), ...(text !== rec.text ? { textAt: Date.now() } : {}) };
  S.diary.set(ds, next);
  await DB.put('diary', next);
}

/* ---------- Medien ---------- */

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const u = URL.createObjectURL(file);
    img.onload = () => { URL.revokeObjectURL(u); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(u); reject(new Error('Bild')); };
    img.src = u;
  });
}

async function compressImage(file) {
  let src;
  try { src = await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch { src = await loadImage(file); }
  const w0 = src.width, h0 = src.height;
  const sc = Math.min(1, 1600 / Math.max(w0, h0));
  const c = document.createElement('canvas');
  c.width = Math.round(w0 * sc);
  c.height = Math.round(h0 * sc);
  c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
  return new Promise((res, rej) => c.toBlob(b => (b ? res(b) : rej(new Error('Bild'))), 'image/jpeg', 0.82));
}

async function addMedia(ds, type, blob, duration = 0) {
  const m = { id: uid(), profileId: S.profile.id, date: ds, type, blob, mime: blob.type, duration, createdAt: Date.now() };
  await DB.put('media', m);
  await changeMediaCount(ds, 1);
  if (S.selected === ds) { S.dayMedia.push(m); renderMedia(); }
  renderView();
}

async function handlePhotos(files) {
  const ds = S.selected;
  if (!ds || !files.length) return;
  let failed = 0;
  for (const f of files) {
    let blob;
    try { blob = await compressImage(f); } catch { failed++; continue; }
    try { await addMedia(ds, 'photo', blob); } catch (err) { toast(saveErrorText(err, T('Das Foto'))); return; }
  }
  if (failed) toast(T(failed === 1 ? '1 Foto konnte nicht gelesen werden. Versuch es mit einem JPEG- oder PNG-Bild.' : '{n} Fotos konnten nicht gelesen werden. Versuch es mit einem JPEG- oder PNG-Bild.', { n: failed }));
}

async function startRec() {
  if (S.rec || S.recStarting) return;
  S.recStarting = true;
  try { await startRecInner(); } finally { S.recStarting = false; }
}

async function startRecInner() {
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
    toast('Sprachmemos funktionieren hier nicht. Die App braucht dafür eine sichere Verbindung (HTTPS) und einen aktuellen Browser.');
    return;
  }
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); } catch {
    toast('Kein Zugriff aufs Mikrofon. Erlaube den Zugriff in den Einstellungen und versuch es nochmal.');
    return;
  }
  const types = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm'];
  const mime = types.find(t => MediaRecorder.isTypeSupported?.(t));
  const mr = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
  const chunks = [];
  const date = S.selected;
  let resolveDone;
  const done = new Promise(r => { resolveDone = r; });
  mr.ondataavailable = ev => { if (ev.data.size) chunks.push(ev.data); };
  mr.onstop = async () => {
    stream.getTracks().forEach(t => t.stop());
    const rec = S.rec;
    clearInterval(rec?.timer);
    const duration = rec ? (Date.now() - rec.start) / 1000 : 0;
    S.rec = null;
    const blob = new Blob(chunks, { type: mr.mimeType || mime || 'audio/mp4' });
    try {
      if (blob.size) { await addMedia(date, 'audio', blob, duration); toast('Sprachmemo gespeichert'); } else renderMedia();
    } catch (err) {
      toast(saveErrorText(err, T('Das Sprachmemo')));
      renderMedia();
    }
    resolveDone();
  };
  mr.start(1000);
  S.rec = { mr, start: Date.now(), date, done, timer: setInterval(tickRec, 250) };
  renderMedia();
}

function tickRec() {
  if (!S.rec) return;
  const sec = (Date.now() - S.rec.start) / 1000;
  const t = $('#rec-time');
  if (t) t.textContent = fmtDur(sec);
  if (sec >= MAX_REC_SECONDS) { stopRec(); toast('Die Aufnahme wurde nach 5 Minuten automatisch beendet und gespeichert.'); }
}

function stopRec() {
  if (!S.rec) return Promise.resolve();
  const { done, mr } = S.rec;
  if (mr.state !== 'inactive') mr.stop();
  return done;
}

function saveErrorText(err, what) {
  if (err && err.name === 'QuotaExceededError') return T('{w} konnte nicht gespeichert werden: Der Speicher ist voll. Lösche alte Fotos oder Sprachmemos und versuch es nochmal.', { w: what });
  return T('{w} konnte nicht gespeichert werden. Versuch es nochmal.', { w: what });
}

function viewPhoto(id) {
  const m = S.dayMedia.find(x => x.id === id);
  if (!m) return;
  const u = URL.createObjectURL(m.blob);
  openModal(`
    <div class="lightbox">
      <img src="${u}" alt="${T('Foto vom {d}', { d: esc(fmtLong(m.date)) })}">
      <div class="lb-actions">
        <button class="btn danger" data-action="delete-media" data-id="${m.id}">${T('Foto löschen')}</button>
        <button class="btn soft" data-action="close-modal">${T('Schließen')}</button>
      </div>
    </div>`, { wide: true, onClose: () => URL.revokeObjectURL(u) });
}

async function deleteMedia(id) {
  const m = S.dayMedia.find(x => x.id === id);
  if (!m) return;
  const ok = await confirmDialog({
    title: m.type === 'photo' ? 'Foto löschen?' : 'Sprachmemo löschen?',
    text: m.type === 'photo' ? 'Das Foto wird aus dem Tagebuch dieses Tages entfernt.' : 'Das Sprachmemo wird aus dem Tagebuch dieses Tages entfernt.',
    ok: m.type === 'photo' ? 'Foto löschen' : 'Sprachmemo löschen',
  });
  if (!ok) return;
  await DB.del('media', id);
  await changeMediaCount(m.date, -1);
  S.dayMedia = S.dayMedia.filter(x => x.id !== id);
  renderMedia();
  renderView();
  toast(m.type === 'photo' ? 'Foto gelöscht' : 'Sprachmemo gelöscht', async () => {
    await DB.put('media', m);
    await changeMediaCount(m.date, 1);
    if (S.selected === m.date) { S.dayMedia.push(m); renderMedia(); }
    renderView();
  });
}

/* ---------- Notizen & Einträge ändern ---------- */

// Wiederholung aus dem Tagesfenster lesen. Fehler stehen direkt unter dem Formular.
function dayRecurInput() {
  return recurInput($('#add-recur-form'), $('#add-msg'));
}

// Liest und prüft ein Wiederholen-Formular; Fehler stehen in box
function recurInput(form, box) {
  if (!form) return null;
  const fd = new FormData(form);
  let err = fd.get('freq') ? recurError(fd) : T('Wähle aus, wie oft sich der Termin wiederholt.');
  const un = fd.get('runtil');
  if (!err && un && un < todayIso()) err = T('Das Enddatum liegt in der Vergangenheit. Wiederholungen gelten erst ab heute.');
  if (box) { box.textContent = err; box.hidden = !err; }
  if (err) return null;
  // Auch an einem vergangenen Tag gilt die Wiederholung erst ab heute: keine rückwirkend verpassten Termine.
  // Der gewählte Tag bleibt der Bezugspunkt (anchor), damit Wochen- und Monatsrhythmus stimmen.
  const r = readRecur(fd);
  if (r.start < todayIso()) r.start = todayIso();
  return r;
}

// Eine Notiz wiederholt sich ab dem gewählten Tag. Eine bestehende Wiederholung wird ersetzt, aber nur
// für die Zukunft: Frühere Termine bleiben, wie sie waren.
async function applyDayRecur(n, r = dayRecurInput()) {
  if (!r) return;
  const today = todayIso(), from = r.start > today ? r.start : today;
  if (n.recur && sameRecur(r, n.recur) && eq(r.time, n.recur.time)) {
    toast(T('„{n}“ wiederholt sich schon so: {r}', { n: n.title, r: recurText(n.recur) }));
    return;
  }
  if (n.recur) {
    const ok = await confirmDialog({
      title: T('Wiederholung von „{n}“ ersetzen?', { n: n.title }),
      text: T('„{n}“ wiederholt sich schon: {a}. Ab {d} gilt dann: {b}. Frühere Termine bleiben, wie sie waren.', { n: n.title, a: recurText(n.recur), d: fmtShort(from), b: recurText(r) }),
      ok: 'Wiederholung ersetzen',
      danger: false,
    });
    if (!ok) return;
  }
  const n2 = noteById(n.id);
  if (!n2) { toast(T('„{n}“ wurde inzwischen gelöscht.', { n: n.title })); return; }
  const before = structuredClone({ recur: n2.recur ?? null, recurPast: n2.recurPast || [] });
  const old = n2.recur;
  if (old && old.start < from) {
    const until = iso(addDays(parse(from), -1));
    n2.recurPast = [...(n2.recurPast || []), { ...old, until: old.until && old.until < until ? old.until : until }];
    n2.recur = { ...r, start: from };
  } else {
    n2.recur = old ? { ...r, start: from } : r;
  }
  // Schon übersprungene Tage ab dem Wechsel bleiben übersprungen
  if (old) n2.recur.skips = (old.skips || []).filter(d => d >= n2.recur.start);
  await DB.put('notes', n2);
  S.addRecur = false;
  S.addRecurVal = null;
  refreshAll();
  $('#day-new-title')?.focus({ preventScroll: true });
  toast(T('„{n}“ wiederholt sich jetzt: {r}', { n: n2.title, r: recurText(n2.recur) }), async () => {
    const n3 = noteById(n.id);
    if (!n3) return;
    n3.recur = before.recur;
    n3.recurPast = before.recurPast;
    await DB.put('notes', n3);
    refreshAll();
  });
}

async function createNote(title, color, recur = null, pause = PAUSE_WORDS.test(title), type = null) {
  const n = { id: uid(), profileId: S.profile.id, title: title.trim(), color: color || nextColor(), recur, type: TYPES.includes(type) ? type : autoType({ title }), createdAt: Date.now() };
  if (pause) n.pause = true;
  await DB.put('notes', n);
  S.notes.push(n);
  S.notes.sort((a, b) => a.title.localeCompare(b.title, 'de'));
  return n;
}

// Dieselbe Notiz mehrmals am selben Tag geht nur, wenn alle Einträge verschiedene Uhrzeiten haben
function clashOf(noteId, date, end, time, except = null) {
  const range = !!end && end > date;
  const t = range ? null : validTime(time);
  return S.entries.find(e => e !== except && e.noteId === noteId && e.date <= (range ? end : date) && endOf(e) >= date
    && (range || isRange(e) || !t || !timeOf(e) || timeOf(e).from === t.from)) || null;
}

function clashText(clash, noteId, date, end, time) {
  const title = noteById(noteId).title;
  if (isRange(clash) || (end && end > date)) return T('„{n}“ ist in diesem Zeitraum schon eingetragen ({s}).', { n: title, s: fmtSpan(clash) });
  const t = validTime(time);
  if (t && timeOf(clash)) return T('„{n}“ ist am {d} um {t} schon eingetragen. Wähle eine andere Uhrzeit.', { n: title, d: fmtShort(date), t: timeOf(clash).from });
  if (!timeOf(clash)) return T('„{n}“ steht am {d} schon ohne Uhrzeit drin. Gib dem Eintrag dort eine Uhrzeit, dann geht ein zweiter.', { n: title, d: fmtShort(date) });
  return T('„{n}“ steht am {d} schon um {t} drin. Ein zweiter Eintrag braucht eine eigene Uhrzeit.', { n: title, d: fmtShort(date), t: timeOf(clash).from });
}

// Hinweis beim Eintragen: direkt unter den Feldern, wenn man dort gerade einträgt, sonst als Meldung
// Fehler der Uhrzeit inline zeigen (leer = ausblenden). Das Tages-Blatt nutzt #add-msg, ein Termin sein eigenes Feld.
function showTimeErr(box, msg) {
  const el = box.querySelector('.t-err') || (box.closest('.add-box, .sheet-body') || document).querySelector('#add-msg');
  if (!el) { if (msg) toast(msg); return; }
  el.textContent = msg;
  el.hidden = !msg;
}

function addMsg(msg) {
  // Über der Notiz-Seite sieht man den Tag nicht: dann als kurze Meldung
  if (!pageLayer.hidden) return toast(msg);
  const el = $('#add-msg');
  if (!el || sheetLayer.hidden || el.parentElement.closest('[hidden]')) return toast(msg);
  el.textContent = T(msg);
  el.hidden = false;
  el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

async function addEntry(noteId, date, status, end = null, time = null) {
  const range = !!end && end > date;
  // Geplanter Wiederholungstermin an dem Tag: ohne Uhrzeit erledigt ihn das Abhaken (er behält seine Uhrzeit),
  // als „geplant“ ohne Uhrzeit würde er still ersetzt – das geht nicht
  const v = range ? null : virtualFor(noteById(noteId), date);
  if (v && timeOf(v) && !validTime(time)) {
    if (status !== 'done') {
      addMsg(T('„{n}“ steht am {d} schon um {t} im Plan. Ein zweiter Eintrag braucht eine eigene Uhrzeit.', { n: noteById(noteId).title, d: fmtShort(date), t: timeOf(v).from }));
      return null;
    }
    time = timeOf(v);
  }
  const clash = clashOf(noteId, date, end, time);
  if (clash) { addMsg(clashText(clash, noteId, date, end, time)); return null; }
  const e = { id: uid(), profileId: S.profile.id, noteId, date, status, createdAt: Date.now() };
  // Zeitraum: Status ergibt sich aus dem Datum (geplant, läuft, nach dem Ende erledigt)
  if (range) { e.end = end; e.status = 'planned'; }
  else if (validTime(time)) { e.time = validTime(time); e.timeAt = Date.now(); }
  // Dieser Eintrag ist der Termin der Wiederholung an dem Tag
  if (v && (!timeOf(v) || timeOf(v).from === timeOf(e)?.from)) e.occ = true;
  await DB.put('entries', e);
  S.entries.push(e);
  if (status === 'done' && !e.end) await offerResolvePlanned(e, true);
  return e;
}

// Im Tages-Blatt: Ende des Zeitraums, falls „Zeitraum“ gewählt ist
// Start eines neuen Eintrags in der Tagesansicht: der angetippte Tag oder bei „Zeitraum“ das gewählte „Von“
function dayStart() {
  return S.addEnd !== null && S.addStart ? S.addStart : S.selected;
}

// false = ungültig (Hinweis wurde gezeigt), null = einzelner Tag
function dayEnd() {
  if (S.addEnd === null) return null;
  const v = $('#add-end')?.value || '';
  const start = dayStart();
  if (!v) { toast('Wähle zuerst, bis wann der Zeitraum geht.'); $('#add-end')?.focus(); return false; }
  if (v < start) { toast('Das Ende liegt vor dem Start.'); $('#add-end')?.focus(); return false; }
  return v > start ? v : null;
}

// Wird etwas später erledigt als geplant, fragen, ob der offene Termin damit erledigt ist.
// sameDay: ein neu eingetragenes „erledigt“ (z. B. 7:20) kann auch den offenen Termin vom selben Tag (7:00) meinen
async function offerResolvePlanned(doneEntry, sameDay = false) {
  const n = noteById(doneEntry.noteId);
  const real = S.entries.filter(x => x.noteId === doneEntry.noteId && x.status === 'planned' && x.date < doneEntry.date && isOverdue(x));
  const virt = recurringOpen().filter(v => v.noteId === doneEntry.noteId && isOverdue(v) && v.date < doneEntry.date);
  // Vom selben Tag nur der zeitlich nächste offene Termin – und nur, wenn der neue Eintrag nicht selbst der Termin ist
  const today = sameDay && !doneEntry.occ ? doneEntry.date : null;
  if (today) {
    const v = virtualFor(n, today);
    const cands = [...S.entries.filter(x => x !== doneEntry && x.noteId === n.id && x.date === today && x.status === 'planned' && !isRange(x)), ...(v ? [v] : [])];
    const dist = x => (timeOf(x) && timeOf(doneEntry) ? Math.abs(minOf(timeOf(x).from) - minOf(timeOf(doneEntry).from)) : 0);
    const near = cands.sort((a, b) => dist(a) - dist(b))[0];
    if (near) (near.virtual ? virt : real).push(near);
  }
  const open = [...real, ...virt].sort((a, b) => a.date.localeCompare(b.date) || byTime(a, b));
  if (!open.length) return;
  const dates = open.map(x => `${fmt(x.date, { weekday: 'short' })} ${fmtShort(x.date)}${timeOf(x) ? T(' um {t}', { t: timeOf(x).from }) : ''}`).join(', ');
  const ok = await confirmDialog({
    title: 'Geplanten Termin damit erledigt?',
    text: T(open.every(x => x.date === today) ? '„{n}“ war für {a} geplant. Wenn das mit dem {d}{t} erledigt ist, entferne ich den offenen Termin. Sonst bleibt er offen stehen.' : '„{n}“ war für {a} geplant. Wenn das mit dem {d}{t} erledigt ist, entferne ich den offenen Termin. Sonst bleibt er als überfällig stehen.', { n: n.title, a: dates, d: fmtShort(doneEntry.date), t: timeOf(doneEntry) ? T(' um {t}', { t: timeOf(doneEntry).from }) : '' }),
    ok: open.length === 1 ? 'Ja, Termin ist erledigt' : 'Ja, Termine sind erledigt',
    cancel: 'Nein, offen lassen',
    danger: false,
  });
  if (!ok) return;
  await DB.bulk('entries', { del: real.map(x => x.id) });
  S.entries = S.entries.filter(x => !real.includes(x));
  if (virt.length) {
    for (const v of virt) setSkip(n, v.date, true);
    await DB.put('notes', n);
  }
  refreshAll();
  toast(open.length === 1 ? T('Offener Termin entfernt') : T('{n} offene Termine entfernt', { n: open.length }), async () => {
    await DB.bulk('entries', { put: real });
    S.entries.push(...real);
    if (virt.length) {
      const n3 = noteById(n.id);
      if (n3) { for (const v of virt) setSkip(n3, v.date, false); await DB.put('notes', n3); }
    }
    refreshAll();
  });
}

function refreshAll() {
  renderView();
  renderDayTasks();
  renderNotePage();
  if (typeof remindSoon === 'function') remindSoon();
}

const busyEntries = new Set();
// Abhaken aus Listen und Tagesplan (nach dem kurzen Ploppen, siehe „toggle-entry“)
async function toggleEntryFrom(el) {
  if (el.closest('#day-plan')) {
    const n = el.closest('.dp-item')?.querySelector('.dp-chip')?.textContent;
    await toggleEntry(el.dataset.id);
    [...document.querySelectorAll('#day-plan .dp-item')].find(x => x.querySelector('.dp-chip')?.textContent === n)?.querySelector('.check')?.focus();
    return;
  }
  const head = el.closest('.note')?.querySelector('.note-head');
  const id = head?.dataset.id, top = head?.getBoundingClientRect().top;
  await toggleEntry(el.dataset.id, { fromOpen: !!el.closest('.olist') });
  const now = id && document.querySelector(`.note-head[data-id="${id}"]`);
  if (now) window.scrollBy(0, now.getBoundingClientRect().top - top);
}
const REDUCED_MOTION = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

async function toggleEntry(id, opts) {
  if (busyEntries.has(id)) return; // Doppeltippen nicht doppelt speichern
  // Termine hakt man nicht ab (wie bei Apple und Google): nur Aufgaben haben einen Haken
  const te = S.entries.find(x => x.id === id) || (id.startsWith('v|') ? { id, noteId: id.split('|')[1], date: id.split('|')[2], virtual: true } : null);
  if (te && !isRange(te) && noCheck(te)) return;
  busyEntries.add(id);
  try { await toggleEntryInner(id, opts); } finally { busyEntries.delete(id); }
}

// In der Liste „Offen“ verschwindet ein abgehakter Termin (bei Wiederholungen rückt der nächste nach):
// deshalb dort immer eine Meldung mit Rückgängig
function doneToast(e) {
  const n = noteById(e.noteId);
  const next = n && recurringOpen().find(v => v.noteId === n.id && v.date > e.date);
  toast(T('„{n}“ am {d} erledigt', { n: n.title, d: fmtShort(e.date) }) + (next ? T('. Nächster Termin: {d}', { d: `${fmt(next.date, { weekday: 'short' })} ${fmtShort(next.date)}` }) : ''), async () => {
    const cur = S.entries.find(x => x.id === e.id);
    if (!cur) return;
    if (e.created) { await DB.del('entries', cur.id); S.entries = S.entries.filter(x => x.id !== cur.id); }
    else { cur.status = 'planned'; cur.statusAt = Date.now(); await DB.put('entries', cur); }
    refreshAll();
  });
}

async function toggleEntryInner(id, { fromOpen = false } = {}) {
  if (id.startsWith('v|')) {
    const [, noteId, date] = id.split('|');
    const e = await addEntry(noteId, date, 'done', null, virtualFor(noteById(noteId), date)?.time);
    refreshAll();
    if (e && fromOpen) doneToast({ ...e, created: true });
    return;
  }
  const e = S.entries.find(x => x.id === id);
  if (!e) return;
  if (rangeOver(e)) { toast('Ein vergangener Zeitraum gilt automatisch als erledigt.'); return; }
  if (isRange(e)) return;
  e.status = e.status === 'done' ? 'planned' : 'done';
  e.statusAt = Date.now();
  await DB.put('entries', e);
  refreshAll();
  if (fromOpen && e.status === 'done') doneToast(e);
  if (e.status === 'done' && !isRange(e)) await offerResolvePlanned(e);
}

async function skipOccurrence(id) {
  const [, noteId, date] = id.split('|');
  const n = noteById(noteId);
  if (!n || sharedEntryLocked(id)) return;
  const ok = await confirmDialog({
    title: T('Termin am {d} überspringen?', { d: fmtShort(date) }),
    text: T('„{n}“ fällt an diesem Tag aus. Die anderen Termine der Wiederholung bleiben.', { n: n.title }),
    ok: 'Termin überspringen',
  });
  if (!ok) return;
  // Während der Dialog offen war, kann ein Abgleich die Notiz ersetzt haben: frisch holen
  const n2 = noteById(noteId);
  if (!n2) { toast(T('„{n}“ wurde inzwischen gelöscht.', { n: n.title })); return; }
  if (!setSkip(n2, date, true)) return;
  await DB.put('notes', n2);
  refreshAll();
  toast(T('Termin am {d} übersprungen', { d: fmtShort(date) }), async () => {
    const n3 = noteById(noteId);
    if (!n3 || !setSkip(n3, date, false)) return;
    await DB.put('notes', n3);
    refreshAll();
  });
}

async function editRange(id) {
  let e = S.entries.find(x => x.id === id);
  if (!e || sharedEntryLocked(id)) return;
  const n = noteById(e.noteId);
  const fd = await formDialog({
    title: T('{n}: Zeitraum ändern', { n: n.title }),
    body: `<div class="row dates">
      <label class="field"><span>${T('Von')}</span><input type="date" name="date" value="${e.date}" required></label>
      <label class="field"><span>${T('Bis')}</span><input type="date" name="end" value="${e.end}" min="${e.date}" required></label>
    </div>`,
    ok: 'Speichern',
    validate: fd => {
      const date = fd.get('date'), end = fd.get('end');
      if (end < date) return T('Das Ende liegt vor dem Start.');
      const clash = clashOf(e.noteId, date, end, null, e);
      if (!clash) return '';
      return end > date || isRange(clash) ? clashText(clash, e.noteId, date, end, null) : T('„{n}“ ist am {d} schon eingetragen.', { n: n.title, d: fmtShort(date) });
    },
  });
  if (!fd) return;
  e = S.entries.find(x => x.id === id);
  if (!e) { toast('Der Zeitraum wurde inzwischen gelöscht.'); return; }
  const before = { ...e };
  e.date = fd.get('date');
  if (fd.get('end') > e.date) e.end = fd.get('end'); else delete e.end;
  await DB.put('entries', e);
  refreshAll();
  toast(e.end ? T('Zeitraum geändert: {s}', { s: fmtSpan(e) }) : T('Jetzt nur noch am {d}', { d: fmtShort(e.date) }), async () => {
    Object.keys(e).forEach(k => delete e[k]);
    Object.assign(e, before);
    await DB.put('entries', e);
    refreshAll();
  });
}

// Wiederholung ab einem Tag beenden (für „Alle zukünftigen“): frühere Tage bleiben, wie sie waren
function cutSeries(n, date) {
  const prev = iso(addDays(parse(date), -1));
  const cut = r => (r && r.start < date ? { ...r, until: r.until && r.until < prev ? r.until : prev, skips: (r.skips || []).filter(d => d < date) } : null);
  n.recur = cut(n.recur);
  n.recurPast = (n.recurPast || []).map(cut).filter(Boolean);
  if (!n.recurPast.length) delete n.recurPast;
  n.updatedAt = Date.now();
}
const hasRule = n => !!(n?.recur || n?.recurPast?.length);

// Löschen in einer Serie wie bei Apple/Google: nur diesen, alle zukünftigen oder alle
function seriesDialog(n, date) {
  const word = typeOf(n) === 'task' ? 'Aufgabe' : typeOf(n) === 'event' ? 'Termin' : 'Eintrag';
  return new Promise(resolve => {
    openModal(`
      <h2 class="m-title" id="sd-t">${esc(T('„{n}“ am {d} löschen?', { n: n.title, d: fmtShort(date) }))}</h2>
      <p class="m-text">${esc(T('„{n}“ wiederholt sich. Was soll gelöscht werden?', { n: n.title }))}</p>
      <div class="m-actions series-acts">
        <button class="btn danger solid" data-r="one">${esc(T(word === 'Aufgabe' ? 'Nur diese Aufgabe' : word === 'Termin' ? 'Nur diesen Termin' : 'Nur diesen Tag'))}</button>
        <button class="btn danger" data-r="future">${esc(T('Diesen und alle zukünftigen'))}</button>
        <button class="btn danger" data-r="all">${esc(T('Alle, auch vergangene'))}</button>
        <button class="btn soft" data-r="">${esc(T('Abbrechen'))}</button>
      </div>`, { label: 'sd-t', onClose: () => resolve(null) });
    modalLayer.querySelectorAll('[data-r]').forEach(b => b.addEventListener('click', () => {
      modalClose = null;
      closeModal();
      resolve(b.dataset.r || null);
    }));
  });
}

async function deleteSeries(n, e) {
  const date = e.date;
  const pick = await seriesDialog(n, date);
  if (!pick) return;
  if (pick === 'all') return deleteNote(n.id, { asked: true });
  const n0 = noteById(n.id);
  if (!n0) return;
  if (pick === 'one') {
    // wie bisher: an diesem Tag fällt die Wiederholung aus, ein echter Eintrag dort verschwindet
    const real = S.entries.find(x => x.id === e.id && !x.virtual);
    const before = JSON.parse(JSON.stringify(n0));
    if (real) { await DB.del('entries', real.id); S.entries = S.entries.filter(x => x !== real); }
    if (setSkip(n0, date, true)) await DB.put('notes', n0);
    refreshAll();
    toast(T('{n} am {d} entfernt', { n: n.title, d: fmtShort(date) }), async () => {
      if (real) { await DB.put('entries', real); S.entries.push(real); }
      const n2 = noteById(n.id);
      if (n2 && setSkip(n2, date, false)) await DB.put('notes', n2);
      else if (!n2) { await DB.put('notes', before); S.notes.push(before); }
      refreshAll();
    });
    return;
  }
  // „Diesen und alle zukünftigen“: Wiederholung endet am Vortag, eingetragene Tage ab heute fallen weg
  const before = JSON.parse(JSON.stringify(n0));
  const gone = S.entries.filter(x => x.noteId === n.id && !isRange(x) && x.date >= date);
  cutSeries(n0, date);
  // Bleibt bei einem Termin nichts übrig, verschwindet er ganz (keine leere Hülle)
  const empty = !hasRule(n0) && !S.entries.some(x => x.noteId === n.id && !gone.includes(x)) && ['event', 'special'].includes(typeOf(before));
  if (gone.length) await DB.bulk('entries', { del: gone.map(x => x.id) });
  S.entries = S.entries.filter(x => !gone.includes(x));
  if (empty) { await DB.del('notes', n.id); S.notes = S.notes.filter(x => x.id !== n.id); }
  else await DB.put('notes', n0);
  refreshAll();
  toast(T(empty ? '„{n}“ gelöscht' : '{n} ab {d} gelöscht', { n: n.title, d: fmtShort(date) }), async () => {
    before.updatedAt = Date.now();
    await DB.put('notes', before);
    S.notes = S.notes.filter(x => x.id !== n.id);
    S.notes.push(before);
    S.notes.sort((a, b) => a.title.localeCompare(b.title, LOC()));
    if (gone.length) { await DB.bulk('entries', { put: gone }); S.entries.push(...gone); }
    refreshAll();
  });
}

async function deleteEntry(id) {
  if (sharedEntryLocked(id)) return;
  if (id.startsWith('v|')) {
    const [, nid, ds] = id.split('|');
    const nv = noteById(nid);
    if (nv && hasRule(nv)) return deleteSeries(nv, { id, noteId: nid, date: ds, virtual: true });
    return skipOccurrence(id);
  }
  const e = S.entries.find(x => x.id === id);
  if (!e) return;
  const n = noteById(e.noteId);
  if (!n) return;
  if (repE(n, e)) return deleteSeries(n, e);
  // Das einzige Datum eines Termins: der ganze Termin geht (mit Rückgängig), keine leere Hülle bleibt zurück
  if (typeOf(n) === 'event' && !hasRule(n) && !S.entries.some(x => x.noteId === n.id && x !== e)) return deleteNote(n.id);
  // Kommt der geplante Wiederholungstermin danach wieder? Nur wenn dieser Eintrag ihn gerade ersetzt
  const hidden = !isRange(e) && !virtualFor(n, e.date);
  const keep = S.entries; S.entries = keep.filter(x => x !== e);
  const back = hidden ? virtualFor(n, e.date) : null;
  S.entries = keep;
  // Termine und besondere Tage fallen an diesem Tag ganz aus; bei Aufgaben (z. B. ein Erledigt-Haken) kommt der geplante Tag zurück
  const skipToo = !!back && typeOf(n) !== 'task';
  const when = T('am {a}', { a: fmtShort(e.date) }) + (timeOf(e) ? T(' um {t}', { t: timeOf(e).from }) : '');
  const ok = await confirmDialog({
    title: isRange(e) ? T('{n}, {s} löschen?', { n: n.title, s: fmtSpan(e) }) : T('{n} {w} entfernen?', { n: n.title, w: when }),
    // Jede Art heißt mit ihrem eigenen Namen, nicht pauschal „Notiz“
    text: isRange(e) ? T('Der ganze Zeitraum ({n} Tage) verschwindet aus dem Kalender. „{t}“ selbst bleibt erhalten.', { n: spanDays(e), t: n.title }) : skipToo
      ? T('„{n}“ fällt an diesem Tag aus. Die anderen Termine der Wiederholung bleiben.', { n: n.title })
      : back
      ? T(PLANNED_AGAIN[typeOf(n)] || PLANNED_AGAIN.note, { n: n.title, t: timeOf(back) ? T(' um {t}', { t: timeOf(back).from }) : '' })
      : T('Das Datum verschwindet aus dem Kalender. „{n}“ selbst bleibt erhalten.', { n: n.title }),
    ok: isRange(e) ? 'Zeitraum löschen' : 'Eintrag entfernen',
  });
  if (!ok) return;
  await DB.del('entries', id);
  S.entries = S.entries.filter(x => x.id !== id);
  if (skipToo && setSkip(n, e.date, true)) await DB.put('notes', n);
  refreshAll();
  toast(T('{n} {w} entfernt', { n: n.title, w: isRange(e) ? fmtSpan(e) : when }), async () => {
    await DB.put('entries', e);
    S.entries.push(e);
    const n2 = noteById(e.noteId);
    if (skipToo && n2 && setSkip(n2, e.date, false)) await DB.put('notes', n2);
    refreshAll();
  });
}

// pause: das Häkchen „Pausieren“ zeigen (nur sinnvoll bei Notizen mit Zeitraum)
// below: HTML direkt unter dem Namen (Notiz-Seite: Ort und Teilen)
// Hilfetext je Art. Die Felder darunter blendet das CSS je nach gewählter Art ein und aus.
const TYPE_HELP = {
  task: 'Etwas, das du erledigst, z. B. „Wäsche waschen“. Ein Datum ist freiwillig; wiederkehrende Aufgaben stellst du unter „Wiederholen“ ein.',
  event: 'Etwas zu einer bestimmten Zeit, z. B. „Zahnarzt“.',
  special: 'Kommt jedes Jahr am selben Tag wieder, z. B. ein Geburtstag. Man hakt ihn nicht ab, und er wird nie überfällig.',
  note: 'Freier Eintrag mit Text und Listen. Ohne Datum steht er nur unter „Notizen“; mit Datum auch im Kalender.',
};
const TYPE_PH = { task: 'z. B. Wäsche waschen', event: 'z. B. Zahnarzt', special: 'z. B. Geburtstag Oma', note: 'z. B. Packliste Urlaub' };
function typeSeg(type, fresh = false) {
  return `${fresh ? `<p class="type-line"><button type="button" class="btn ghost sm" data-action="np-type-open">${T('Art ändern')}</button></p>` : ''}<fieldset class="field type-seg"><legend>${T('Art')}</legend><div class="seg sm">${TYPES.map(k => `<label><input type="radio" name="ntype" value="${k}" ${k === type ? 'checked' : ''}><span>${T(TYPE_NAME[k])}</span></label>`).join('')}</div></fieldset>`;
}

function noteForm(n, { pause = true, below = '', type = null, when = '', remind = '' } = {}) {
  const sel = n?.color || nextColor();
  const ty = type || typeOf(n);
  // Termine: Wiederholung zugeklappt; sonst offen
  const recurOpen = n?.recur ? true : ty !== 'event';
  const thisYear = new Date().getFullYear();
  // Termine: „Wiederholen“ direkt unter Datum und Uhrzeit (wie bei Apple und Google)
  const recurBox = `<details class="recur-box no-special"${recurOpen ? ' open' : ''}><summary>${ICON_REPEAT}<span>${T('Wiederholen')}</span>${n?.recur ? `<small>${esc(recurText(n.recur))}</small>` : ''}</summary>${recurFields(n?.recur)}</details>`;
  // Neu: Datum und Uhrzeit direkt unter dem Namen, darunter Ort und Teilen (wie bei Google Kalender)
  const firstDate = n ? '' : `
    <button type="button" class="btn ghost sm only-note fd-add" data-action="np-fd-open">${ICON.plus}${T('Datum hinzufügen')}</button>
    <fieldset class="field opt first-date">
      <legend><span class="only-task">${T('Datum (optional)')}</span><span class="only-event only-special sr">${T('Datum')}</span><span class="only-note">${T('Erstes Datum (optional)')}</span></legend>
      <div class="no-special no-event">${kindSeg()}</div>
      <label class="check-row allday-row only-event"><input type="checkbox" name="allday"><span><b>${T('Ganztägig')}</b></span></label>
      <div class="row dates">
        <label class="field"><span class="when-l"><span class="no-event"><span class="k-day">${T('Datum')}</span><span class="k-range">${T('Von')}</span></span><span class="only-event">${T('Von')}</span></span><input type="date" name="date"></label>
        <label class="field r-end no-special"><span>${T('Bis')}</span><input type="date" name="end"></label>
      </div>
      <div class="row times k-day no-task no-special">
        <label class="field"><span><span class="only-event">${T('Beginn')}</span><span class="only-note">${T('Uhrzeit (optional)')}</span></span><input type="time" name="efrom"></label>
        <label class="field"><span>${T('Ende (optional)')}</span><input type="time" name="eto"></label>
      </div>
      <p class="help ov-warn" role="status" hidden></p>
      <div class="row st-row">
        <div class="seg sm st-seg" role="radiogroup" aria-label="${T('Status')}">
          <label><input type="radio" name="status" value="done"><span>${T('Erledigt')}</span></label>
          <label><input type="radio" name="status" value="planned" checked><span>${T('Geplant')}</span></label>
        </div>
      </div>
    </fieldset>`;
  return `
    <div class="field"><label for="np-name">${T('Name')}</label><input id="np-name" name="title" maxlength="60" required autocomplete="off" value="${esc(n?.title || '')}" placeholder="${esc(T(TYPE_PH[ty]))}"></div>
    <div class="field only-note nt-field"><label for="ntext-ta">${T('Text')}</label>${listBar('ntext-ta')}<textarea id="ntext-ta" class="lt-ta" data-live name="ntext" rows="5" maxlength="${DETAILS_MAX}" placeholder="${esc(T('Text oder Liste, z. B. was in den Koffer muss'))}">${esc(n?.text || '')}</textarea></div>
    ${when}
    ${n ? '' : typeSeg(ty, true)}
    ${firstDate}
    ${ty === 'event' ? recurBox + remind : ''}
    ${n ? typeSeg(ty, false) : ''}
    ${below}
    <div class="field only-event link-field"><label for="np-link">${T('Online-Meeting (optional)')}</label><div class="link-row"><input id="np-link" name="nlink" type="url" inputmode="url" autocomplete="off" maxlength="500" value="${esc(n?.link || '')}" placeholder="${esc(T('Link, z. B. von Teams oder BigBlueButton'))}"${n?.shared ? ' readonly' : ''}>${n?.link ? `<a class="btn soft sm" href="${esc(n.link)}" target="_blank" rel="noopener noreferrer">${ICON.video}${T('Beitreten')}</a>` : ''}</div><small class="help">${T(n?.shared ? 'Den Link legt fest, wer den Termin geteilt hat.' : 'Wird beim Teilen mitgeschickt.')}</small></div>
    ${typeof whoFieldHTML === 'function' ? `<div class="no-note">${whoFieldHTML(n)}</div>` : ''}
    ${n ? '' : `<p class="help type-help">${TYPES.map(k => `<span class="only-${k}">${T(TYPE_HELP[k])}</span>`).join('')}</p>`}
    ${n && !n.shared ? `<label class="field only-special"><span>${T('Datum')}</span><input type="date" name="sdate" value="${esc(n.recur?.freq === 'yearly' ? n.recur.anchor || n.recur.start : NP?.entryDate || S.entries.filter(e => e.noteId === n.id).map(e => e.date).sort()[0] || todayIso())}"><small class="help">${T(typeOf(n) === 'special' ? 'Ein neues Datum gilt für alle Jahre.' : 'Gilt ab jetzt jedes Jahr an diesem Tag.')}</small></label>` : ''}
    ${n?.recur && n.recur.freq !== 'yearly' && typeOf(n) !== 'special' ? `<p class="help only-special warn-help">${T('Achtung: Die Wiederholung „{r}“ wird ab heute zu „Jedes Jahr“.', { r: esc(recurText(n.recur)) })}</p>` : ''}
    <label class="field only-special"><span>${T('Geburtsjahr (optional)')}</span><input name="born" type="number" inputmode="numeric" min="1900" max="${thisYear}" value="${n?.born || ''}" placeholder="${T('z. B. 1949')}"><small class="help">${T('Dann steht im Kalender, wie alt jemand wird.')}</small></label>
    <fieldset class="field"><legend>${T('Farbe')}</legend>${swatches(sel)}</fieldset>
    ${ty === 'event' ? '' : recurBox + remind}
    ${pause ? `<label class="check-row pause-row no-special${n ? '' : ' k-range-only'}"><input type="checkbox" name="pause" ${n?.pause ? 'checked' : ''}${n ? ' data-touched="1"' : ''}><span><b>${T('Andere Aufgaben in dieser Zeit aussetzen')}</b><small>${T('Für Urlaub und Reisen: Während des Zeitraums erscheinen wiederkehrende Aufgaben nicht und gelten nicht als verpasst.')}</small></span></label>` : ''}`;
}

const yearlyRule = ds => ({ freq: 'yearly', interval: 1, days: [], start: ds, anchor: ds, until: null, skips: [] });
// Geburtsjahr aus dem Formular: leer = keins, sonst 1900 bis heute
function readBorn(fd) {
  const v = String(fd.get('born') || '').trim();
  if (!v) return { born: null };
  const y = Number(v);
  return Number.isInteger(y) && y >= 1900 && y <= new Date().getFullYear() ? { born: y } : { error: T('Das Geburtsjahr muss zwischen 1900 und {y} liegen.', { y: new Date().getFullYear() }) };
}

// Neue Aufgabe/Termin: heute oder später ist geplant. Freie Notiz wie bisher: heute zählt als erledigt.
function defStatus(form, ds) {
  const ty = form?.querySelector('[name=ntype]:checked')?.value;
  return ds > todayIso() || (ds === todayIso() && (ty === 'task' || ty === 'event' || ty === 'note')) ? 'planned' : 'done';
}
// Neuer Termin: nächste volle Stunde, eine Stunde lang (wie bei Google Kalender)
function nextHour() {
  const h = new Date().getHours() + 1;
  if (h > 23) return { from: '23:00', to: '23:59' };
  return { from: `${pad(h)}:00`, to: h < 23 ? `${pad(h + 1)}:00` : '23:59' };
}

function recurFields(r, inline = false) {
  const freq = r?.freq || '';
  const start = r?.anchor || r?.start || todayIso();
  const days = r?.days || [wdIdx(new Date())];
  return `
    <fieldset class="field opt recur" data-freq="${freq}">
      ${inline ? '' : `<legend>${T('Wiederholen')}</legend>`}
      <div class="row">
        <select name="freq" aria-label="${T('Wie oft')}">
          ${inline ? '' : `<option value="" ${freq === '' ? 'selected' : ''}>${T('Nicht wiederholen')}</option>`}
          <option value="daily" ${freq === 'daily' ? 'selected' : ''}>${T('Jeden Tag')}</option>
          <option value="weekly" ${freq === 'weekly' ? 'selected' : ''}>${T('An Wochentagen')}</option>
          <option value="monthly" ${freq === 'monthly' ? 'selected' : ''}>${T('Jeden Monat')}</option>
          <option value="yearly" ${freq === 'yearly' ? 'selected' : ''}>${T('Jedes Jahr am selben Tag')}</option>
        </select>
        <label class="r-more r-int"><span>${T('Abstand')}</span><input type="number" name="interval" min="1" max="${MAX_INTERVAL}" step="1" inputmode="numeric" value="${r?.interval || 1}"><span class="r-unit">${intervalUnit(freq || 'weekly', r?.interval || 1)}</span></label>
      </div>
      <select name="rmon" class="r-monthly" aria-label="${T('An welchem Tag im Monat')}">${monOptions(start, r?.freq === 'monthly' ? r.mon : '')}</select>
      <div class="r-days r-weekly" role="group" aria-label="${T('Wochentage')}">${WD.map((w, i) => `<label class="dchk"><input type="checkbox" name="rday" value="${i}" ${days.includes(i) ? 'checked' : ''}><span>${w}</span></label>`).join('')}</div>
      <div class="row r-more">
        <label class="field r-start"><span>${T('Ab')}</span><input type="date" name="rstart" value="${start}"></label>
        <label class="field"><span>${T('Endet am (optional)')}</span><input type="date" name="runtil" value="${r?.until || ''}"></label>
        <label class="field r-count"><span>${T('oder Anzahl Termine')}</span><input type="number" name="rcount" min="1" max="999" step="1" inputmode="numeric" placeholder="${T('z. B. 10')}"></label>
      </div>
      <p class="r-more r-sum" role="status">${r ? esc(recurText(r)) : ''}</p>
      <div class="row r-more times${r?.time ? '' : ' no-task'}">
        <label class="field"><span><span class="only-event">${T('Uhrzeit')}</span><span class="no-event">${T('Uhrzeit (optional)')}</span></span><input type="time" name="rfrom" value="${r?.time?.from || ''}"></label>
        <label class="field"><span>${T('Ende (optional)')}</span><input type="time" name="rto" value="${r?.time?.to || ''}"></label>
      </div>
      <p class="help r-more"><span class="no-event">${T('Die Wiederholungen erscheinen im Kalender als geplant. Abhaken oder einzelne überspringen kannst du im Kalender oder unten unter „Alle Daten“. Änderst du die Wiederholung später, gilt das ab dem Tag der Änderung.')}</span><span class="only-event">${T('Die Termine erscheinen im Kalender. Einzelne überspringen kannst du im Kalender oder unten unter „Alle Daten“. Änderst du die Wiederholung später, gilt das ab dem Tag der Änderung.')}</span></p>
    </fieldset>`;
}

const MAX_INTERVAL = 99;
const intervalUnit = (freq, i) => (LANG.cur === 'en'
  ? { daily: ['day', 'days'], weekly: ['week', 'weeks'], monthly: ['month', 'months'], yearly: ['year', 'years'] }
  : { daily: ['Tag', 'Tage'], weekly: ['Woche', 'Wochen'], monthly: ['Monat', 'Monate'], yearly: ['Jahr', 'Jahre'] })[freq][i === 1 ? 0 : 1];
const readInterval = v => Math.min(MAX_INTERVAL, Math.max(1, Math.round(Number(v)) || 1));
// Auswahl für „monatlich“, passend zum Startdatum. Einen 5. Dienstag gibt es nicht jeden Monat, dort bleibt „am letzten Dienstag“.
function monOptions(start, sel) {
  const r = { anchor: start, start }, dom = parse(start).getDate();
  if (sel === 'nth' && dom > 28) sel = 'lastwd';
  return [['', T('am {d}.', { d: dom })], ['nth', monText({ ...r, mon: 'nth' })], ['lastwd', monText({ ...r, mon: 'lastwd' })], ['last', monText({ ...r, mon: 'last' })]]
    .map(([k, t]) => `<option value="${k}" ${k === (sel || '') ? 'selected' : ''}${k === 'nth' && dom > 28 ? ' hidden' : ''}>${esc(t)}</option>`).join('');
}
// Letzter Tag einer Serie nach so vielen Terminen. Ein erstes Datum, das nicht in den Takt fällt, zählt mit.
function untilByCount(r, count, extraFirst = false) {
  if (extraFirst && !occursRaw({ ...r, until: null }, r.start) && --count < 1) return r.start;
  const max = { daily: 1, weekly: 7, monthly: 31, yearly: 366 }[r.freq] * r.interval * (count + 1), x = { ...r, until: null };
  for (let d = parse(r.start), i = 0; i < max && d.getFullYear() < 2200; i++, d = addDays(d, 1)) if (occursRaw(x, iso(d)) && --count === 0) return iso(d);
  return null;
}

function readRecur(fd) {
  const freq = fd.get('freq');
  if (!freq) return null;
  const start = fd.get('rstart') || todayIso();
  let days = fd.getAll('rday').map(Number);
  if (freq === 'weekly' && !days.length) days = [wdIdx(parse(start))];
  const time = validTime({ from: fd.get('rfrom'), to: fd.get('rto') });
  const mon = freq === 'monthly' && MON_KINDS.includes(fd.get('rmon')) ? fd.get('rmon') : null;
  const r = { freq, interval: readInterval(fd.get('interval')), days, start, anchor: start, until: fd.get('runtil') || null, skips: [], ...(mon ? { mon } : {}), ...(time ? { time } : {}) };
  // „Nach 10 Mal“ wird zum Enddatum: So verstehen es auch andere Geräte, geteilte Serien und Kalender-Dateien
  const count = Math.min(999, Math.round(Number(fd.get('rcount'))) || 0);
  if (count > 0 && isDay(start)) r.until = untilByCount(r, count, fd.get('date') === start) || r.until;
  return r;
}

// Prüft eine Uhrzeit aus zwei Feldern. Leer ist erlaubt (ohne Uhrzeit).
function timeError(from, to) {
  if (to && !from) return 'Gib zuerst an, ab wann der Termin ist.';
  if (from && to && to <= from) return 'Das Ende liegt vor dem Beginn.';
  return '';
}

function recurError(fd) {
  const freq = fd.get('freq');
  if (!freq) return '';
  if (freq === 'weekly' && !fd.getAll('rday').length) return 'Wähle mindestens einen Wochentag.';
  const st = fd.get('rstart'), un = fd.get('runtil');
  const iv = Number(fd.get('interval') || 1), ct = fd.get('rcount');
  if (!Number.isInteger(iv) || iv < 1 || iv > MAX_INTERVAL) return T('Der Abstand muss zwischen 1 und {n} liegen.', { n: MAX_INTERVAL });
  if (ct && !(Number.isInteger(Number(ct)) && Number(ct) >= 1 && Number(ct) <= 999)) return 'Die Anzahl muss zwischen 1 und 999 liegen.';
  if (un && st && un < st && !ct) return 'Das Enddatum liegt vor dem Startdatum.';
  return timeError(fd.get('rfrom'), fd.get('rto'));
}

const recurKey = r => r && JSON.stringify([r.freq, r.interval, r.freq === 'weekly' ? [...r.days].sort() : [], r.anchor || r.start, r.until || null, r.mon || '']);
const sameRecur = (a, b) => recurKey(a) === recurKey(b);

document.addEventListener('change', e => {
  // Fehlertext verschwindet, sobald man die Wiederholung korrigiert
  const rform = e.target.closest('#add-recur-form, .add-date');
  const m = rform && (rform.id === 'add-recur-form' ? $('#add-msg') : rform.querySelector('.add-msg'));
  if (m && !m.hidden) { m.hidden = true; m.textContent = ''; }
  const fs = e.target.closest('.recur');
  if (!fs) return;
  if (e.target.name === 'freq') fs.dataset.freq = e.target.value;
  recurSync(fs, e.target.name);
});
document.addEventListener('input', e => { const fs = e.target.closest?.('.recur'); if (fs && ['interval', 'rcount'].includes(e.target.name)) recurSync(fs, e.target.name); });
// Einheit, Monatsauswahl, Enddatum nach Anzahl und der Satz darunter („Alle 6 Wochen am Di, bis …“) folgen der Eingabe
function recurSync(fs, name) {
  const q = k => fs.querySelector(`[name=${k}]`), freq = q('freq').value, form = fs.closest('form');
  if (!form || !q('interval')) return;
  q('interval').closest('.r-int').querySelector('.r-unit').textContent = intervalUnit(freq || 'weekly', Number(q('interval').value) || 1);
  if (isDay(q('rstart').value)) q('rmon').innerHTML = monOptions(q('rstart').value, q('rmon').value);
  if (name === 'runtil') q('rcount').value = '';
  const r = readRecur(new FormData(form)), ok = r && isDay(r.start) && !recurError(new FormData(form));
  if (q('rcount').value && ok && r.until) q('runtil').value = r.until;
  fs.querySelector('.r-sum').textContent = ok ? recurText(r) : '';
}

function swatches(sel) {
  return `<div class="swatches">${COLORS.map(([k, hex, name]) => (name = T(name), `
    <label class="swatch" title="${name}"><input type="radio" name="color" value="${k}" ${k === sel ? 'checked' : ''}><span style="--c:${hex}"></span><span class="sr">${name}</span></label>`)).join('')}</div>`;
}

const dupName = (title, exceptId) => {
  const t = (title || '').trim().toLowerCase();
  return (t && S.notes.find(n => n.id !== exceptId && n.title.toLowerCase() === t)) || null;
};

// Name, Farbe, Wiederholung und Pause einer Notiz übernehmen. Eine geänderte Wiederholung gilt ab heute.
// Gibt 'today' zurück, wenn etwas erst ab heute gilt, sonst '' (oder einen Fehlertext).
async function saveNoteEdit(id, fd) {
  // Während die Seite offen war, kann ein Abgleich die Notiz ersetzt haben: frisch holen
  const n = noteById(id);
  if (!n) return T('Der Eintrag wurde inzwischen gelöscht.');
  const title = fd.get('title').trim();
  const ty = TYPES.includes(fd.get('ntype')) ? fd.get('ntype') : typeOf(n);
  const { born, error } = readBorn(fd);
  if (ty === 'special' && error) return error;
  let r = readRecur(fd);
  // Das Ende am nächsten Tag steht nicht im Formular: behalten, solange der Beginn gleich bleibt
  if (r?.time && !r.time.to && n.recur?.time?.over && r.time.from === n.recur.time.from) r.time.over = n.recur.time.over;
  if (ty === 'special') {
    // Besonderer Tag: immer jedes Jahr am selben Tag, ganztägig
    const sd = fd.get('sdate');
    if (n.recur?.freq === 'yearly') r = isDay(sd) && sd.slice(5) !== (n.recur.anchor || n.recur.start).slice(5) ? yearlyRule(sd) : n.recur;
    // Schon ein besonderer Tag: ein neues Datum ist eine Korrektur und gilt für alle Jahre (ein Geburtstag wandert nicht)
    if (typeOf(n) === 'special' && n.recur?.freq === 'yearly' && r !== n.recur) {
      const md = sd.slice(5);
      const inYear = y => (md === '02-29' && !isDay(`${y}-02-29`) ? `${y}-02-28` : `${y}-${md}`);
      for (const e of S.entries.filter(x => x.noteId === n.id && !x.virtual)) { e.date = inYear(e.date.slice(0, 4)); await DB.put('entries', e); }
      n.recur = r;
      n.recurPast = (n.recurPast || []).filter(x => x.freq !== 'yearly');
    }
    // Schon ein besonderer Tag ohne Regel (z. B. importierte Geburtstage): bleibt, wie er ist
    else if (typeOf(n) === 'special') r = n.recur;
    else {
      const d = (isDay(sd) && sd) || NP?.entryDate || S.entries.filter(e => e.noteId === n.id).map(e => e.date).sort()[0] || n.recur?.anchor || n.recur?.start;
      if (!d) return T('Ein besonderer Tag braucht ein Datum. Trag zuerst unter „Alle Daten“ eins ein.');
      r = yearlyRule(d);
    }
  }
  n.title = title;
  n.type = ty;
  if (ty === 'special') { if (born) n.born = born; else delete n.born; }
  // Text einer Notiz (auch ohne Datum)
  // Den Link einer geteilten Kopie bestimmt, wer geteilt hat
  if (fd.has('nlink') && !n.shared) { const l = validLink(String(fd.get('nlink'))); if (l) n.link = l; else delete n.link; }
  if (typeof whoApply === 'function' && (!n.shared || n.shared.edit)) whoApply(n, fd);
  if ((ty === 'note' || n.tpl || n.text) && fd.has('ntext')) { const tx = String(fd.get('ntext')).slice(0, DETAILS_MAX); if (tx.trim()) n.text = tx; else delete n.text; }
  n.color = fd.get('color') || n.color;
  if (fd.get('pause') === 'on' && ty !== 'special') n.pause = true; else delete n.pause;
  let fromToday = false;
  if (!sameRecur(r, n.recur)) {
    // Eine geänderte Regel gilt erst ab heute. Der alte Abschnitt bleibt für die Vergangenheit stehen,
    // damit verpasste, überfällige und erledigte Termine erhalten bleiben.
    const today = todayIso();
    const old = n.recur;
    fromToday = !!(old && old.start < today);
    if (old && old.start < today) {
      const until = iso(addDays(parse(today), -1));
      n.recurPast = [...(n.recurPast || []), { ...old, until: old.until && old.until < until ? old.until : until }];
    }
    if (r && old && r.start < today) r.start = today;
    if (r && old) r.skips = (old.skips || []).filter(d => d >= r.start);
    n.recur = r;
  } else if (r && fmtTime(r.time) !== fmtTime(n.recur.time)) {
    // Nur die Uhrzeit ist anders: gilt ab heute, frühere Termine behalten ihre Uhrzeit
    fromToday = changeRuleFromToday(n, x => { if (r.time) x.time = r.time; else delete x.time; });
  }
  n.updatedAt = Date.now();
  await DB.put('notes', n);
  S.notes.sort((a, b) => a.title.localeCompare(b.title, LOC()));
  return fromToday ? 'today' : '';
}

async function deleteNote(id, { asked = false } = {}) {
  if (!noteById(id)) return;
  // Eine geteilte Kopie löscht man nicht, man tritt aus
  if (noteById(id).shared && typeof shareLeave === 'function') return shareLeave(id);
  const n = noteById(id);
  const es = S.entries.filter(e => e.noteId === id);
  const ok = asked || await confirmDialog({
    title: T('„{n}“ löschen?', { n: n.title }),
    text: es.length ? T(es.length === 1 ? (n.recur ? 'Der Eintrag und das eingetragene Datum verschwinden aus dem Kalender, ebenso die Wiederholungen.' : 'Der Eintrag und das eingetragene Datum verschwinden aus dem Kalender.') : (n.recur ? 'Der Eintrag und alle {n} eingetragenen Daten verschwinden aus dem Kalender, ebenso die Wiederholungen.' : 'Der Eintrag und alle {n} eingetragenen Daten verschwinden aus dem Kalender.'), { n: es.length }) : n.recur ? 'Der Eintrag und seine Wiederholungen verschwinden aus dem Kalender.' : 'Der Eintrag wird gelöscht.',
    ok: DEL_LABEL[typeOf(n)],
  });
  if (!ok || !noteById(id)) return;
  await DB.del('notes', id);
  await DB.bulk('entries', { del: es.map(e => e.id) });
  S.notes = S.notes.filter(x => x.id !== id);
  S.entries = S.entries.filter(e => e.noteId !== id);
  if (S.openNote === id) S.openNote = null;
  if (S.editEntry && es.some(e => e.id === S.editEntry)) S.editEntry = null;
  refreshAll();
  if (sheetOpen && !matchMedia('(pointer: coarse)').matches) $('#day-new-title')?.focus({ preventScroll: true });
  toast(T('„{n}“ gelöscht', { n: n.title }), async () => {
    await DB.put('notes', n);
    await DB.bulk('entries', { put: es });
    S.notes.push(n);
    S.notes.sort((a, b) => a.title.localeCompare(b.title, LOC()));
    S.entries.push(...es);
    refreshAll();
  });
}

/* ---------- Notiz-Seite: eine Ansicht für Notiz und Termin ---------- */
// Egal ob aus Kalender, Tag oder Notizen: Notiz und Termin werden immer hier bearbeitet.
// NP = { noteId, entryId, entryDate, date (Vorschlag für eine neue Notiz), snap (Formular beim Öffnen) }
let NP = null;

// Termin zu einer Id, auch ein wiederkehrender („v|Notiz|Datum“)
function entryById(id, noteId, date) {
  if (!id) return null;
  const real = S.entries.find(x => x.id === id);
  if (real) return real;
  // Ein echter Termin, den es nicht mehr gibt (gelöscht), wird nie durch einen anderen ersetzt
  if (!id.startsWith('v|')) return null;
  const [, nid, ds] = id.split('|');
  const day = entriesForDay(ds);
  // Abgehakt oder mit Details versehen wird aus dem wiederkehrenden ein echter Termin (occ): den nehmen
  return day.find(e => e.id === id) || day.find(e => e.noteId === nid && e.occ && e.date === ds && !isRange(e)) || null;
}

const npForm = () => $('#np-form', pageLayer);
const formSnap = f => (f ? JSON.stringify([...new FormData(f)]) : '');
const byKey = pairs => { const o = {}; for (const [k, v] of pairs) (o[k] ||= []).push(v); return o; };
// Geändert ist, was gerade auf der Seite steht und vom Stand beim Öffnen abweicht; keys: nur diese Felder prüfen
function npDirty(keys = null) {
  const f = npForm();
  if (!NP || !f) return false;
  const names = new Set([...f.elements].map(x => x.name).filter(Boolean));
  const was = byKey(JSON.parse(NP.snap || '[]')), now = byKey([...new FormData(f)]);
  return [...names].some(k => (!keys || keys.includes(k)) && (was[k] || []).join('|') !== (now[k] || []).join('|'));
}

// Abhaken und Schreiben im Text einer gespeicherten Notiz gilt sofort (wie in Apple Notizen), ohne „Änderungen speichern“
let ntextTimer = null;
document.addEventListener('input', ev => {
  if (ev.target.id !== 'ntext-ta' || !NP?.noteId || noteById(NP.noteId)?.shared) return;
  clearTimeout(ntextTimer);
  const ta = ev.target;
  ntextTimer = setTimeout(() => { if (ta.isConnected) ta.dispatchEvent(new Event('lt-tick', { bubbles: true })); }, 800);
});
document.addEventListener('lt-tick', async ev => {
  const ta = ev.target;
  if (ta.id !== 'ntext-ta' || !NP?.noteId) return;
  const n = noteById(NP.noteId);
  if (!n || n.shared) return; // geteilte Kopie: wie bisher über „Änderungen speichern“
  const tx = ta.value.slice(0, DETAILS_MAX);
  if (tx.trim()) n.text = tx; else delete n.text;
  n.updatedAt = Date.now();
  await DB.put('notes', n);
  sharePush();
  // Stand beim Öffnen mitziehen, sonst gälte das Abhaken als ungespeicherte Änderung
  NP.snap = JSON.stringify(JSON.parse(NP.snap || '[]').map(([k, v]) => [k, k === 'ntext' ? ta.value : v]));
});

/* ---------- Termin ansehen ---------- */
// Termine und Besondere Tage öffnen erst eine Ansicht (wie in Kalender-Apps), „Bearbeiten“ führt zur Notiz-Seite.
// Aufgaben gehen weiter direkt zum Bearbeiten, weil man dort meist gleich etwas einträgt.
const viewFirst = e => !!e && (isEventE(e) || isSpecialE(e));
function entryViewHTML(e) {
  const n = noteById(e.noteId), t = timeOf(e), r = repE(n, e) && ruleFor(n, e.date);
  const when = fmtSpanFull(e);
  const tag = statusLabel(e);
  return `<div class="ev-view" style="--c:${colorOf(n.color)}">
    <div class="ev-head"><i class="sw" aria-hidden="true"></i><h2 class="m-title" id="ev-title">${esc(n.title)}</h2></div>
    <dl class="ev-facts">
      <div><dt>${ICON.cal}<span class="sr">${T('Datum')}</span></dt><dd>${esc(when)}${t ? `<br><b>${fmtTime(t)}</b>` : ''}${tag ? ` <span class="tag">${tag}</span>` : ''}</dd></div>
      ${r ? `<div><dt>${ICON_REPEAT}<span class="sr">${T('Wiederkehrend')}</span></dt><dd>${esc(recurText(r))}${n.pause ? T(' · Wiederholungen pausiert') : ''}</dd></div>` : ''}
      ${e.loc ? `<div><dt>${ICON.pin}<span class="sr">${T('Ort')}</span></dt><dd>${esc(e.loc.name)}<div class="ev-btns">${routeBtn(e.loc)}</div></dd></div>` : ''}
      ${n.link ? `<div><dt>${ICON.video}<span class="sr">${T('Online-Meeting')}</span></dt><dd><a class="btn soft sm" href="${esc(n.link)}" target="_blank" rel="noopener noreferrer">${T('Beitreten')}</a></dd></div>` : ''}
    </dl>
    ${detailsPreview(e) ? `<section class="ev-details"><h3 class="ev-sub">${T('Details')}</h3>${detailsPreview(e)}</section>` : ''}
  </div>
  ${n.shared && !n.shared.edit ? '' : `<div class="ev-tools">
    ${typeOf(n) === 'event' ? `<button class="btn ghost sm" data-action="entry-dup" data-id="${esc(e.id)}">${ICON.copy || ICON.plus}${T('Duplizieren')}</button>` : ''}
    <button class="btn ghost sm danger-t" data-action="entry-view-del" data-id="${esc(e.id)}">${ICON.trash}${T('Löschen')}</button>
  </div>`}
  <div class="m-actions"><button class="btn soft" data-action="close-modal">${T('Schließen')}</button>${n.shared && !n.shared.edit ? '' : `<button class="btn primary" data-action="entry-view-edit" data-id="${esc(e.id)}">${T('Bearbeiten')}</button>`}</div>`;
}
function openEntry(id) {
  const e = entryById(id);
  if (viewFirst(e)) openEntryView(e); else openNotePage({ entryId: id });
}
function openEntryView(e) {
  if (!e || !noteById(e.noteId)) return;
  openModal(entryViewHTML(e), { label: 'ev-title' });
  // Fokus auf den Titel, damit Enter nicht gleich „Schließen“ auslöst und Vorlesen mit dem Namen beginnt
  const h = $('#ev-title', modalLayer);
  if (h) { h.tabIndex = -1; h.focus({ preventScroll: true }); }
}

// Entwurf: Was auf der Seite eingetragen, aber noch nicht gespeichert ist, überlebt Neuladen und Beenden der App
const npDraftKey = () => `hk.npDraft.${S.profile?.id}`;
let npDraftT = null;
function npDraftSave() {
  const f = npForm();
  if (!NP || !f || !S.profile || NP.closing) return;
  if (!npDirty()) { store.del(npDraftKey()); return; }
  store.set(npDraftKey(), { at: Date.now(), noteId: NP.noteId, entryId: NP.entryId, entryDate: NP.entryDate, type: NP.type, date: NP.date, open: f.classList.contains('fd-open'), loc: NP.pendingLoc || null, share: !!NP.pendingShare, tpl: NP.tpl || null, pairs: [...new FormData(f)].filter(([, v]) => typeof v === 'string') });
}
function npDraftDrop() { clearTimeout(npDraftT); if (S.profile) store.del(npDraftKey()); }
['input', 'change'].forEach(t => document.addEventListener(t, ev => {
  if (!NP || !ev.target.closest?.('#page-layer')) return;
  clearTimeout(npDraftT);
  npDraftT = setTimeout(npDraftSave, 400);
}));
window.addEventListener('pagehide', () => { if (NP) npDraftSave(); });
function npDraftRestore() {
  if (!S.profile || NP) return;
  const d = store.get(npDraftKey(), null);
  if (!d) return;
  store.del(npDraftKey());
  if (Date.now() - d.at > 7 * 864e5 || (d.noteId && !noteById(d.noteId))) return;
  if (!modalLayer.hidden) closeModal();
  openNotePage({ noteId: d.noteId, entryId: d.entryId, date: d.date, type: d.type });
  if (!NP) return;
  if (d.open || d.loc || d.share || d.tpl) {
    Object.assign(NP, { fdOpen: !!d.open, pendingLoc: d.loc || null, pendingShare: !!d.share, tpl: tplById(d.tpl)?.id || null });
    renderNotePage({ fresh: true });
  }
  restoreForm(npForm(), d.pairs);
  npDraftSave();
  toast(T('Entwurf wiederhergestellt'));
}

// Duplizieren: neue Termin-Seite mit allem ausgefüllt, Name mit „(Kopie)“
async function dupEntry(e) {
  const n = noteById(e.noteId), r = n && repE(n, e) ? ruleFor(n, e.date) : null;
  let recur = null, date = e.date;
  if (r) {
    const c = await confirmDialog({ title: 'Wiederholung duplizieren', text: T('Nur den Termin am {d} oder die ganze Serie? ({r})', { d: fmtShort(e.date), r: recurText(r) }), ok: 'Nur dieser Termin', extra: 'Ganze Serie', danger: false });
    if (!c) return;
    if (c === 'extra') {
      recur = { ...r, skips: [] };
      // „Am 31.“: in einem kurzen Monat beginnt die Kopie erst beim nächsten vollen Termin, sonst würde daraus „am 30.“
      const dom = parse(r.anchor || r.start).getDate();
      if ((r.freq === 'monthly' && !r.mon) || r.freq === 'yearly') for (let i = 0, d = date; i < 5 && d; i++, d = nextOccNote(n, d)) if (parse(d).getDate() === dom) { date = d; break; }
    }
  }
  let title = T('{n} (Kopie)', { n: n.title }).slice(0, 60);
  for (let i = 2; dupName(title, null) && i < 50; i++) title = T('{n} (Kopie {k})', { n: n.title, k: i }).slice(0, 60);
  openNotePage({ type: 'event', date, time: timeOf(e) || rtimeOf(e) || null, dup: { title, recur, color: n.color, link: n.link || '', end: e.end || null, allday: !timeOf(e) && !rtimeOf(e), loc: e.loc || null, details: detailsOf(e) || '' } });
}

function openNotePage({ noteId = null, entryId = null, date = null, type = null, time = null, tpl = null, dup = null } = {}) {
  flushDetails();
  if (!$('.toast-undo')) hideToast(); // „… angelegt“ verdeckt sonst das Namensfeld
  let e = entryId ? entryById(entryId, noteId) : null;
  if (!e && noteId && noteById(noteId)) e = npDefaultEntry(noteById(noteId));
  const ret = document.activeElement;
  NP = { noteId: noteId || e?.noteId || null, entryId: e?.id || null, entryDate: e?.date || null, date, time, type: TYPES.includes(type) ? type : 'note', tpl: noteId ? null : tplById(tpl)?.id || null, ret, retSel: retSelector(ret), ...(dup ? { dup, pendingLoc: dup.loc } : {}) };
  renderNotePage({ fresh: true });
  pageLayer.hidden = false;
  bgLock();
  if (history.state?.hk !== 'page') history.pushState({ hk: 'page' }, '');
  requestAnimationFrame(() => pageLayer.classList.add('in'));
  // Neue Notiz: gleich den Namen eintippen; sonst nur die Seite selbst, ohne Tastatur
  $(NP.noteId ? '.npage' : '[name=title]', pageLayer)?.focus({ preventScroll: true });
}

// Wohin der Fokus nach dem Schließen zurückgeht (auch wenn die Liste dahinter neu gezeichnet wurde)
function retSelector(el) {
  if (!el || el === document.body) return '';
  const a = el.dataset?.action;
  if (!a) return el.id ? `#${CSS.escape(el.id)}` : '';
  return `[data-action="${a}"]${el.dataset.id ? `[data-id="${CSS.escape(el.dataset.id)}"]` : ''}${el.dataset.date ? `[data-date="${el.dataset.date}"]` : ''}`;
}

async function closeNotePage({ ask = true, fromPop = false, keep: keepDraft = false } = {}) {
  if (!NP || NP.closing) return;
  let undo = null;
  // Bestehender Eintrag: beim Schließen automatisch speichern (mit Rückgängig), statt nach Verwerfen zu fragen
  if (ask && npDirty() && NP.noteId && noteById(NP.noteId)) {
    if (fromPop) { history.pushState({ hk: 'page' }, ''); fromPop = false; }
    NP.closing = true;
    const before = npUndoSnap(NP.noteId);
    NP.ok = false; NP.same = false;
    try { await saveNotePage(npForm()); } finally { if (NP) NP.closing = false; }
    if (!NP) return;
    if (NP.ok) { undo = NP.same ? null : before; ask = false; }
    else {
      // Nicht gespeichert (Fehler steht auf der Seite, oder die Rückfrage wurde abgebrochen): nicht festhalten, sondern fragen
      NP.closing = true;
      const drop = await confirmDialog({ title: 'Nicht gespeichert', text: 'Deine Änderungen ließen sich nicht speichern. Der Hinweis steht auf der Seite.', ok: 'Verwerfen', cancel: 'Weiter bearbeiten' });
      if (!NP) return;
      NP.closing = false;
      if (!drop) return;
      ask = false;
    }
  }
  if (ask && npDirty()) {
    // Zurück-Geste: den Verlaufseintrag gleich wiederherstellen, damit ein zweites Zurück nur die Frage schließt
    if (fromPop) { history.pushState({ hk: 'page' }, ''); fromPop = false; }
    NP.closing = true;
    const drop = await confirmDialog({ title: 'Noch nicht angelegt', text: 'Du hast etwas eingetragen, aber noch nicht angelegt.', ok: 'Verwerfen', extra: 'Anlegen', cancel: 'Weiter bearbeiten' });
    if (!NP) return;
    NP.closing = false;
    // Anlegen: wie der Knopf; das Anlegen schließt die Seite selbst
    if (drop === 'extra') { await saveNotePage(npForm()); return; }
    if (!drop) return;
  }
  flushDetails();
  if (keepDraft) { clearTimeout(npDraftT); npDraftSave(); } else npDraftDrop();
  const { ret, retSel } = NP;
  NP = null;
  pageLayer.classList.remove('in');
  pageLayer.hidden = true;
  pageLayer.innerHTML = '';
  bgLock();
  if (!fromPop && history.state?.hk === 'page') { S.ignorePop = true; history.back(); }
  refreshAll();
  const back = ret?.isConnected ? ret : retSel && document.querySelector(retSel);
  back?.focus?.({ preventScroll: true });
  if (undo) toast(T('Gespeichert'), undo.restore);
}

// Stand eines Eintrags vor dem automatischen Speichern, für „Rückgängig“
// (die Notiz und alle ihre Termine; was beim Speichern neu dazukam, geht wieder weg)
function npUndoSnap(noteId) {
  const n = noteById(noteId);
  if (!n || n.shared) return null;
  const note = structuredClone(n), entries = S.entries.filter(e => e.noteId === noteId).map(e => structuredClone(e));
  const had = new Set(entries.map(e => e.id));
  return {
    restore: async () => {
      const gone = S.entries.filter(e => e.noteId === noteId && !had.has(e.id)).map(e => e.id);
      await DB.put('notes', note);
      await DB.bulk('entries', { put: entries, del: gone });
      await loadProfileData();
      refreshAll();
      if (NP && NP.noteId === noteId) renderNotePage({ fresh: true });
    },
  };
}

// Zeile in „Alle Termine“: antippen zeigt den Termin oben unter „Dieser Termin“
function npRow(e, n) {
  const on = NP.entryId && e.id === NP.entryId;
  return `<li class="drow ${statusClass(e)}${on ? ' current' : ''}">
    ${checkBtn(e, '')}
    <button class="d-date" data-action="np-pick" data-id="${e.id}" aria-current="${on}">${isRange(e) ? `<span class="nw">${fmtSpan(e)}</span><small class="d-span">${T('{n} Tage', { n: spanDays(e) })}</small>` : `<span class="nw">${fmt(e.date, { weekday: 'short' })} ${fmtShort(e.date)}</span>${timeOf(e) ? `<small class="d-span">${fmtTime(timeOf(e))}</small>` : ''}`}${detailsBadge(e)}${locLine(e.loc)}</button>
    <span class="tag">${statusLabel(e)}</span>
    <span class="chev-r" aria-hidden="true">${ICON.right}</span>
  </li>`;
}

// Ort mit Beschriftung; bei einem wiederkehrenden Termin wird er dafür festgehalten
const npLocBtn = (e, n) => `<button type="button" class="btn ghost sm np-loc${e.loc ? ' on' : ''}" data-action="np-loc" data-id="${e.id}" aria-label="${esc(n.title)}: ${e.loc ? T('Standort {n}, Route und Infos', { n: esc(e.loc.name) }) : T('Standort hinzufügen')}">${ICON.pin}<span>${e.loc ? esc(e.loc.name) : T('Ort hinzufügen')}</span></button>`;

// Unter dem Namen: Ort (gehört zum gezeigten Termin) und Teilen. Bei einer neuen Notiz wird beides beim Anlegen übernommen.
function npMetaRow(n, e) {
  const series = n && (n.recur || n.recurPast?.length || n.shared);
  if (!n) {
    const l = NP.pendingLoc;
    return `<div class="np-row np-meta">
      <button type="button" class="btn ghost sm np-loc${l ? ' on' : ''}" data-action="np-new-loc">${ICON.pin}<span>${l ? esc(l.name) : T('Ort hinzufügen')}</span></button>
      ${typeof sbOn === 'function' && sbOn() ? `<button type="button" class="btn ghost sm" data-action="np-new-share" aria-pressed="${!!NP.pendingShare}">${T(NP.pendingShare ? 'Wird nach dem Anlegen geteilt' : 'Teilen')}</button>` : ''}
    </div>`;
  }
  return `<div class="np-row np-meta">
    ${e ? npLocBtn(e, n) : `<button type="button" class="btn ghost sm np-loc" data-action="np-loc-none">${ICON.pin}<span>${T('Ort hinzufügen')}</span></button>`}
    ${e?.loc ? routeBtn(e.loc, 'btn ghost sm') : ''}
    ${series ? shareBtn(`n|${n.id}`) : e ? shareBtn(e.id) : typeOf(n) === 'note' ? shareBtn(`n|${n.id}`) : ''}
  </div>`;
}

// Notiz ohne bestimmten Termin geöffnet: den nächsten offenen, sonst den letzten zeigen
function npDefaultEntry(n) {
  const today = todayIso();
  const open = recurringOpen().filter(v => v.noteId === n.id);
  const real = S.entries.filter(e => e.noteId === n.id);
  const next = [...real.filter(e => (e.end || e.date) >= today), ...open.filter(v => v.date >= today)].sort((a, b) => a.date.localeCompare(b.date))[0];
  const over = open.find(v => v.date < today);
  return over || next || real.sort((a, b) => b.date.localeCompare(a.date))[0] || null;
}

// Datum und Uhrzeit stehen oben unter dem Namen (wie bei Apple und Google)
// Termin: Ganztägig, Von/Bis-Datum und Beginn/Ende. Ein Zeitraum kann Uhrzeiten haben, auch über Mitternacht.
const evWhenOn = (e, n) => !!e && !e.virtual && typeOf(n) === 'event' && !isSpecialE(e) && !sharedEntryLocked(e.id) && !(n.shared && !n.shared.edit);
function evWhenHTML(e) {
  const tt = timeOf(e) || rtimeOf(e);
  return `<fieldset class="field np-time ev-when">
    <legend>${T('Datum und Uhrzeit')}</legend>
    <label class="check-row allday-row"><input type="checkbox" name="eall"${tt ? '' : ' checked'}><span><b>${T('Ganztägig')}</b></span></label>
    <div class="row dates">
      <label class="field"><span>${T('Von')}</span><input type="date" name="edate" value="${e.date}"></label>
      <label class="field"><span>${T('Bis')}</span><input type="date" name="eend" value="${e.end || e.date}"></label>
    </div>
    <div class="row times">
      <label class="field"><span>${T('Beginn')}</span><input type="time" name="efrom" value="${tt?.from || ''}"></label>
      <label class="field"><span>${T('Ende (optional)')}</span><input type="time" name="eto" value="${tt?.to || ''}"></label>
    </div>
    <p class="help ov-warn" role="status" hidden></p>
  </fieldset>`;
}
function npWhenHTML(e, n) {
  if (!e || !n) return '';
  if (evWhenOn(e, n)) return evWhenHTML(e);
  if (isSpecialE(e) || isRange(e)) return '';
  const t = timeOf(e);
  return `<fieldset class="field np-time">
        <legend>${T(e.virtual && e.date < todayIso() ? (typeOf(n) === 'event' ? 'Uhrzeit' : 'Uhrzeit (optional)') : 'Datum und Uhrzeit')}</legend>
        ${e.virtual && e.date < todayIso() ? '' : `<label class="field e-date"><span class="sr">${T('Datum')}</span><input type="date" name="edate" form="np-form" value="${e.date}"></label>`}
        <div class="row times">
          <label class="field"><span>${T('Von')}</span><input type="time" name="efrom" form="np-form" value="${t?.from || ''}"></label>
          <label class="field"><span>${T('Ende (optional)')}</span><input type="time" name="eto" form="np-form" value="${t?.to || ''}"></label>
        </div>
        ${e.virtual ? `<p class="help">${T(e.date < todayIso() ? 'Die Uhrzeit gilt nur für diesen vergangenen Termin.' : 'Beim Speichern wählst du, ob das nur hier gilt oder für alle kommenden.')}</p>` : ''}
      </fieldset>`;
}

// Ein Termin mit nur einem Datum: „Termin löschen“ unten genügt (wie bei Apple ein Knopf, Rückfrage nur bei Serien)
const soleEntry = (n, e) => !!n && !!e && !e.virtual && typeOf(n) === 'event' && !hasRule(n) && !n.shared && S.entries.filter(x => x.noteId === n.id).length === 1;

// „Dieser Termin“: Status, Ort, Details, Einladen, Löschen
function npEntryHTML(e, n) {
  const t = timeOf(e);
  const when = isRange(e) ? (rtimeOf(e) ? fmtSpanFull(e) : `${fmtSpan(e)}, ${T('{n} Tage', { n: spanDays(e) })}`) : `${fmt(e.date, { weekday: 'long' })}, ${fmtShort(e.date)}`;
  return `<section class="np-sec np-entry" aria-labelledby="np-e-h">
    <h3 id="np-e-h" class="np-h">${T(isSpecialE(e) ? 'Dieser Tag' : typeOf(n) === 'task' ? 'Diese Aufgabe' : typeOf(n) === 'note' ? 'Dieses Datum' : 'Dieser Termin')}</h3>
    <div class="np-card">
      <div class="np-when ${statusClass(e)}">
        ${checkBtn(e, `${esc(n.title)}: `)}
        <span class="np-when-t"><b>${when}</b><span class="tag">${statusLabel(e)}</span></span>
        ${isRange(e) && !evWhenOn(e, n) ? `<button type="button" class="btn ghost sm" data-action="edit-range" data-id="${e.id}">${T('Ändern')}</button>` : ''}
      </div>
      ${isSpecialE(e) || evWhenOn(e, n) ? '' : isRange(e) ? `<p class="help">${T('Zeiträume über mehrere Tage haben keine Uhrzeit.')}</p>` : ''}
      ${typeOf(n) === 'note' && !detailsOf(e) && !sharedDetailsOf(e) ? '' : detailsEditor(e, n)}
      <p class="help np-auto">${T(isSpecialE(e) ? 'Ort und Details speichern sofort. Alles andere wird beim Schließen gespeichert.' : 'Haken, Ort und Details speichern sofort. Uhrzeit und alles andere werden beim Schließen gespeichert.')}</p>
      ${soleEntry(n, e) ? '' : `<div class="np-row end">
        <button type="button" class="btn danger sm" data-action="delete-entry" data-id="${e.id}">${T(repE(n, e) && hasRule(n) ? (isSpecialE(e) ? 'Tag löschen …' : typeOf(n) === 'task' ? 'Aufgabe löschen …' : typeOf(n) === 'note' ? 'Datum löschen …' : 'Termin löschen …') : isSpecialE(e) ? (e.virtual ? 'Dieses Jahr überspringen' : 'Diesen Tag löschen') : typeOf(n) === 'task' ? (e.virtual ? 'Diese Aufgabe überspringen' : isRange(e) ? 'Ganzen Zeitraum löschen' : 'Nur diese Aufgabe löschen') : typeOf(n) === 'note' ? (e.virtual ? 'Dieses Datum überspringen' : isRange(e) ? 'Ganzen Zeitraum löschen' : 'Nur dieses Datum entfernen') : (e.virtual ? 'Diesen Termin überspringen' : isRange(e) ? 'Ganzen Zeitraum löschen' : 'Nur diesen Termin löschen'))}</button>
      </div>`}
    </div>
  </section>`;
}

function renderNotePage({ fresh = false, newEntry = false } = {}) {
  if (!NP) return;
  const n = NP.noteId ? noteById(NP.noteId) : null;
  // Die Notiz wurde gelöscht (auch auf einem anderen Gerät): Seite zu
  if (NP.noteId && !n) { closeNotePage({ ask: false }); return; }
  const e = NP.entryId ? entryById(NP.entryId, NP.noteId, NP.entryDate) : null;
  if (e) { NP.entryId = e.id; NP.entryDate = e.date; } else NP.entryId = null;
  // Nur was du selbst geändert hast, bleibt beim Neuzeichnen stehen; alles andere zeigt den gespeicherten Stand
  // (auch Änderungen, die gerade von einem anderen Gerät kamen). Ein anderer Termin bekommt nicht die Uhrzeit des vorherigen.
  const old = npForm();
  let draft = null;
  if (!fresh && old && NP.snap) {
    const was = byKey(JSON.parse(NP.snap)), now = byKey([...new FormData(old)]);
    const keys = [...new Set([...old.elements].map(x => x.name).filter(Boolean))]
      .filter(k => !(newEntry && (k === 'efrom' || k === 'eto')) && (was[k] || []).join('|') !== (now[k] || []).join('|'));
    if (keys.length) draft = { keys, now };
  }
  const addOpen = old ? !!$('.np-add', pageLayer)?.open : false;
  const act = pageLayer.contains(document.activeElement) ? document.activeElement : null;
  const focusSel = act?.id ? `#${CSS.escape(act.id)}` : act?.name ? `[name="${act.name}"]` : act?.dataset.action ? `[data-action="${act.dataset.action}"][data-id="${CSS.escape(act.dataset.id || '')}"]` : '';
  const keep = act && act.tagName === 'TEXTAREA' ? { v: act.value, a: act.selectionStart, b: act.selectionEnd } : null;
  const scroll = $('.npage', pageLayer)?.scrollTop || 0;
  const ro = !!n?.shared && !n.shared.edit;
  const es = n ? S.entries.filter(x => x.noteId === n.id) : [];
  // Wiederkehrend: der offene überfällige, der gerade gezeigte und bis zu drei kommende Termine stehen mit in der Liste
  const ups = [];
  if (n) {
    const today = todayIso();
    for (const v of recurringOpen()) if (v.noteId === n.id && v.date < today) ups.push(v);
    if (e?.virtual) ups.push(e);
    let k = 0;
    if (n.recur) for (let i = 0, d = parse(today); i < 400 && k < 3; i++, d = addDays(d, 1)) { const v = virtualFor(n, iso(d)); if (v) { ups.push(v); k++; } }
  }
  const rows = [...new Map([...es, ...ups].map(x => [x.id, x])).values()].sort((a, b) => b.date.localeCompare(a.date) || (timeOf(b)?.from || '').localeCompare(timeOf(a)?.from || ''));
  const def = NP.date || todayIso();
  // Notiz ohne Datum: nur Name, Text und Liste, „Datum hinzufügen“ klein darunter
  const slim = !!n && typeOf(n) === 'note' && !rows.length && !n.recur && !n.recurPast?.length && !e;
  pageLayer.innerHTML = `<div class="npage" tabindex="-1" role="dialog" aria-modal="true" aria-labelledby="np-title" style="--c:${colorOf(n?.color || 'salbei')}">
    <header class="page-head">
      <button class="page-back" data-action="np-close">${ICON.left}<span>${T('Zurück')}</span></button>
      <h2 id="np-title">${n ? esc(n.title) : NP.tpl && tplById(NP.tpl) ? T('Neu: {n}', { n: esc(tplById(NP.tpl).name) }) : T(`Neu: ${TYPE_NAME[NP.type]}`)}</h2>
    </header>
    <div class="np-body">
      <section class="np-sec" aria-labelledby="np-n-h">
        <h3 id="np-n-h" class="np-h${n ? '' : ' sr'}">${T(n ? TYPE_NAME[typeOf(n)] : `Neu: ${TYPE_NAME[NP.type]}`)}</h3>
        <form id="np-form" class="np-card np-form${slim ? ' slim' : ''}${(n ? n.tpl || n.text : NP.tpl) ? ' tpl-text' : ''}" data-submit="np-save" novalidate data-id="${n?.id || ''}"${n?.recur ? ' data-rep="1"' : ''}>
          <fieldset class="np-fs"${ro ? ' disabled' : ''}>${noteForm(n, { pause: !n || n.pause || es.some(isRange), below: npMetaRow(n, e), type: n ? null : NP.type, when: npWhenHTML(e, n), remind: ro || slim ? '' : remindField(n) })}</fieldset>
          ${ro ? `<p class="help">${T('Diesen Eintrag kann nur {n} ändern.', { n: esc(n.shared.owner || '') })}</p>` : ''}
          ${ro && !slim ? remindField(n) : ''}
        </form>
      </section>
      ${e ? npEntryHTML(e, n) : ''}
      ${n ? `<section class="np-sec${slim ? ' np-slim' : ''}" aria-labelledby="np-l-h">
        <h3 id="np-l-h" class="np-h${slim ? ' sr' : ''}">${T('Alle Daten')}${rows.length ? ` <span class="count">${rows.length}</span>` : ''}</h3>
        <div class="np-card">
          ${n.recur ? `<p class="next-occ">${ICON_REPEAT}<span>${esc(recurText(n.recur))}${ups.some(v => v.date >= todayIso()) ? '' : `. ${T('Keine weiteren Termine.')}`}</span>${seriesFirst(n) ? `<button type="button" class="btn ghost sm occ-first" data-action="series-first" data-date="${seriesFirst(n)}">${T('Zum ersten Tag')}<small>${esc(fmtShort(seriesFirst(n)))}</small></button>` : ''}</p>` : ''}
          ${rows.length ? `<ul class="dlist">${rows.map(x => npRow(x, n)).join('')}</ul>` : slim ? '' : `<p class="empty">${T('Noch keine Daten. Trag unten ein, wann du das gemacht hast oder machen willst.')}</p>`}
          ${typeOf(n) === 'special' ? '' : `<details class="np-add"${(rows.length || slim) && !addOpen ? '' : ' open'}>
            <summary class="btn ghost sm">${ICON.plus}${T('Datum hinzufügen')}</summary>
            <form class="add-date" data-submit="add-date" data-id="${n.id}" novalidate>
              ${kindSeg(false)}
              <p class="add-msg" role="alert" hidden></p>
              <div class="row dates">
                <label class="field"><span class="when-l"><span class="k-day">${T('Datum')}</span><span class="k-range">${T('Von')}</span></span><input type="date" name="date" value="${def}" required></label>
                <label class="field r-end"><span>${T('Bis')}</span><input type="date" name="end" value="${iso(addDays(parse(def), 1))}" min="${iso(addDays(parse(def), 1))}"></label>
              </div>
              ${typeOf(n) === 'event' ? '<input type="hidden" name="status" value="planned">' : `<fieldset class="seg st-seg" aria-label="${T('Status')}">
                <label><input type="radio" name="status" value="done" ${def < todayIso() || def === todayIso() ? 'checked' : ''}><span>${T('Erledigt')}</span></label>
                <label><input type="radio" name="status" value="planned" ${def > todayIso() ? 'checked' : ''}><span>${T('Geplant')}</span></label>
              </fieldset>`}
              <button class="btn ghost sm np-add-go"><span class="k-day">${T('Datum hinzufügen')}</span><span class="k-range">${T('Zeitraum hinzufügen')}</span></button>
            </form>
          </details>`}
        </div>
      </section>
      <section class="np-sec np-foot">
        ${n.shared || typeOf(n) === 'special' ? '' : `<button type="button" class="btn ghost sm" data-action="tpl-from-note" data-id="${n.id}">${ICON_TPL}${T('Als Vorlage speichern')}</button>`}
        <button type="button" class="btn danger sm" data-action="delete-note" data-id="${n.id}">${delNoteLabel(n)}</button>
      </section>` : ''}
    </div>
    <div class="np-bar">
      <p class="m-error np-err" role="alert"></p>
      ${n ? `<span class="np-saveinfo" id="np-saveinfo">${T('Wird beim Schließen gespeichert')}</span><button type="button" class="btn primary" data-action="np-done" aria-describedby="np-saveinfo">${T('Fertig')}</button>` : `<button class="btn primary" form="np-form" type="submit">${T('Anlegen')}</button>`}
    </div>
  </div>`;
  const f = npForm();
  remindSync();
  // Neue Notiz aus einem Tag: das Datum ist schon eingetragen
  // Datum offen, wenn es gewählt wurde, der Tag es vorgibt oder ein Ort ein Datum braucht
  if (!n && (NP.fdOpen || NP.date || NP.pendingLoc)) f.classList.add('fd-open');
  if (!n && NP.typeOpen) f.classList.add('type-open');
  if (!n && NP.date) {
    f.date.value = NP.date;
    f.querySelector(`[name=status][value="${defStatus(f, NP.date)}"]`).checked = true;
  }
  // Termin und Besonderer Tag brauchen ein Datum: heute, wenn keins vorgegeben ist. Ein Termin startet zur nächsten vollen Stunde.
  if (!n && !NP.date && (NP.type === 'event' || NP.type === 'special')) f.date.value = todayIso();
  if (!n && NP.type === 'event') { const h = NP.time || nextHour(); f.efrom.value = h.from; f.eto.value = NP.time ? (NP.time.to || '') : h.to; f.querySelector('[name=status][value=planned]').checked = true; if (f.end && !f.end.value) f.end.value = f.date.value; f.date.dataset.prev = f.date.value; }
  if (!n && f.date.value && f.rstart) f.rstart.value = f.date.value;
  // Aus einer Vorlage: Name, Farbe, Zeitraum, Aussetzen und Text sind schon ausgefüllt
  const tp = !n && NP.tpl ? tplById(NP.tpl) : null;
  if (tp) {
    f.title.value = tp.title || tp.name;
    const c = f.querySelector(`[name=color][value="${tp.color}"]`);
    if (c) c.checked = true;
    if (tp.text) f.ntext.value = tp.text;
    if (tp.pause && f.pause) { f.pause.checked = true; f.pause.dataset.touched = '1'; }
    if (tp.range) {
      f.classList.add('fd-open');
      const k = f.querySelector('[name=kind][value=range]');
      if (k) { k.checked = true; k.dispatchEvent(new Event('change', { bubbles: true })); }
      if (!f.date.value) f.date.value = todayIso();
      if (f.end && !f.end.value) f.end.value = iso(addDays(parse(f.date.value), 1));
    }
  }
  // Duplikat: Name, Farbe, Link, Ende und Ganztägig übernehmen
  if (!n && NP.dup && fresh) {
    const d = NP.dup;
    f.title.value = d.title;
    const c = f.querySelector(`[name=color][value="${d.color}"]`);
    if (c) c.checked = true;
    if (f.nlink) f.nlink.value = d.link;
    if (f.end && d.end) { f.end.value = d.end; const k = f.querySelector('[name=kind][value=range]'); if (k) k.checked = true; }
    if (f.allday && d.allday) f.allday.checked = true;
    const over = NP.time?.over;
    if (over && f.end) { f.end.value = iso(addDays(parse(f.date.value), 1)); f.eto.value = over; const k = f.querySelector('[name=kind][value=range]'); if (k) { k.checked = true; k.dispatchEvent(new Event('change', { bubbles: true })); } }
    const fs = d.recur && f.querySelector('.recur');
    if (fs) {
      fs.closest('details').open = true;
      fs.outerHTML = recurFields({ ...d.recur, start: f.date.value, anchor: f.date.value, time: null });
      f.querySelector('.r-weekly').dataset.touched = '1';
    }
  }
  // Bisher ohne Wiederholung: sie würde am Datum des Eintrags beginnen (nicht heute)
  if (n && !n.recur && f.rstart) {
    const ds = S.entries.filter(x => x.noteId === n.id && isDay(x.date)).map(x => x.date).sort();
    const d0 = ds.find(x => x >= todayIso()) || ds[ds.length - 1];
    if (d0) { f.rstart.value = d0; f.rstart.defaultValue = d0; }
  }
  freqLabels(f);
  overlapCheck(f);
  NP.snap = formSnap(f);
  if (draft) restoreForm(f, Object.entries(draft.now).flatMap(([k, vs]) => vs.map(v => [k, v])), draft.keys);
  $('.npage', pageLayer).scrollTop = scroll;
  const back = focusSel && pageLayer.querySelector(focusSel);
  if (back) {
    if (keep && back.value !== keep.v) { back.value = keep.v; fireInput(back); }
    if (keep) back.setSelectionRange(keep.a, keep.b);
    back.focus({ preventScroll: true });
  }
}

// Formularwerte (aus FormData) wieder eintragen, inklusive Häkchen und Auswahlfelder
function restoreForm(f, pairs, only = null) {
  const by = byKey(pairs);
  for (const el of f.elements) {
    if (!el.name || el.type === 'submit' || el.tagName === 'BUTTON' || el.tagName === 'FIELDSET') continue;
    if (only && !only.includes(el.name)) continue;
    const vals = by[el.name] || [];
    if (el.type === 'checkbox' || el.type === 'radio') el.checked = vals.includes(el.value);
    else if (vals.length) el.value = vals[0];
  }
  const fq = f.querySelector('.recur [name=freq]');
  if (fq) fq.dispatchEvent(new Event('change', { bubbles: true }));
  f.querySelectorAll('[name=kind]:checked').forEach(r => r.dispatchEvent(new Event('change', { bubbles: true })));
}

// Datum und Uhrzeit eines Termins (Ganztägig, Von/Bis, Beginn/Ende) lesen und prüfen
function readEvWhen(fd) {
  const date = fd.get('edate') || '', end0 = fd.get('eend') || date, all = fd.get('eall') === 'on';
  const from = all ? '' : fd.get('efrom') || '', to = all ? '' : fd.get('eto') || '';
  if (!isDay(date)) return { error: T('Wähle zuerst ein Datum.'), sel: '[name=edate]' };
  if (yearOdd(date) || yearOdd(end0)) return { error: yearOdd(date) || yearOdd(end0), sel: yearOdd(date) ? '[name=edate]' : '[name=eend]' };
  if (!isDay(end0) || end0 < date) return { error: T('Das Ende liegt vor dem Start.'), sel: '[name=eend]' };
  if (to && !from) return { error: T('Gib zuerst an, ab wann der Termin ist.'), sel: '[name=efrom]' };
  const range = end0 > date;
  if (!range && from && to && to <= from) return { error: T('Das Ende liegt vor dem Beginn.'), sel: '[name=eto]' };
  return {
    date, end: range ? end0 : null,
    time: !range && TIME_RE.test(from) ? validTime({ from, to }) : null,
    rtime: range && TIME_RE.test(from) ? { from, to: TIME_RE.test(to) ? to : null } : null,
  };
}

// Speichern lässt die Seite offen; „Zurück“ schließt sie
async function saveNotePage(f) {
  if (NP?.saving) return;
  NP.saving = true;
  try { await saveNotePageNow(f); } finally { if (NP) NP.saving = false; }
}

async function saveNotePageNow(f) {
  const fd = new FormData(f);
  if (!f.dataset.id && fd.get('ntype') === 'note' && !f.classList.contains('fd-open')) { fd.delete('date'); fd.delete('end'); fd.delete('efrom'); fd.delete('eto'); }
  const err = $('.np-err', pageLayer);
  // Die Seite kann inzwischen neu gezeichnet sein: Meldung und Feld immer frisch suchen
  const fail = (msg, sel) => {
    const box = $('.np-err', pageLayer) || err, el = sel && (npForm() || f).querySelector(sel);
    box.id = 'np-err';
    box.textContent = T(msg);
    if (!el) { box.scrollIntoView({ block: 'nearest' }); return; }
    el.setAttribute('aria-invalid', 'true');
    el.setAttribute('aria-describedby', 'np-err');
    el.addEventListener('input', () => { el.removeAttribute('aria-invalid'); el.removeAttribute('aria-describedby'); }, { once: true });
    el.focus();
  };
  err.textContent = '';
  const id = f.dataset.id || null;
  let n = id ? noteById(id) : null;
  const title = (fd.get('title') || '').trim();
  const noteRO = !!n?.shared && !n.shared.edit;
  if (!noteRO) {
    if (!title) return fail(T('Bitte fülle „{l}“ aus.', { l: T('Name') }), '[name=title]');
    const special = fd.get('ntype') === 'special';
    if (special && !n && !fd.get('date')) return fail('Wähle das Datum, an dem der besondere Tag jedes Jahr ist.', '[name=date]');
    const e1 = (special ? readBorn(fd).error || '' : recurError(fd)) || (!n && fd.get('date') && !special ? readSpan(fd).error || '' : '');
    if (e1) return fail(e1, special && readBorn(fd).error ? '[name=born]' : null);
  }
  const lk = String(fd.get('nlink') || '').trim();
  if (!n?.shared && lk && !validLink(lk)) return fail('Der Link sieht nicht gültig aus. Kopier ihn am besten direkt aus der Einladung, z. B. https://teams.microsoft.com/…', '[name=nlink]');
  // Uhrzeit prüfen, bevor irgendetwas gespeichert wird (beim Termin oder beim ersten Datum einer neuen Notiz)
  const e = NP.entryId ? entryById(NP.entryId, NP.noteId, NP.entryDate) : null;
  let newType = TYPES.includes(fd.get('ntype')) ? fd.get('ntype') : 'note';
  // Mehrtägiger Zeitraum (z. B. Urlaub): wie ein ganztägiger Termin, nicht zum Abhaken
  if (!n && newType === 'task' && fd.get('date') && fd.get('kind') === 'range') newType = 'event';
  const firstDay = !n && fd.get('date') && fd.get('kind') !== 'range' && newType !== 'task' && newType !== 'special';
  // Termin mit Datum und Uhrzeit oben (Ganztägig, Von/Bis, Beginn/Ende): eigener Weg weiter unten
  const evW = !!e && !!f.querySelector('.ev-when');
  const allDay = newType === 'event' && fd.get('allday') === 'on';
  const hasTime = !evW && ((!!e && !isRange(e) && !!f.elements.efrom) || !!(firstDay && f.elements.efrom && !allDay));
  const from = hasTime ? fd.get('efrom') || '' : '', to = hasTime ? fd.get('eto') || '' : '';
  // Neuer Termin über mehrere Tage oder über Mitternacht: Beginn am ersten, Ende am letzten Tag
  const newRt = !n && newType === 'event' && fd.get('date') && fd.get('kind') === 'range' && !allDay && TIME_RE.test(fd.get('efrom') || '') ? { from: fd.get('efrom'), to: TIME_RE.test(fd.get('eto') || '') ? fd.get('eto') : null } : null;
  if (!n && newType === 'event' && !allDay && fd.get('eto') && !fd.get('efrom')) return fail('Gib zuerst an, ab wann der Termin ist.', '[name=efrom]');
  let when = null;
  if (evW) { when = readEvWhen(fd); if (when.error) return fail(when.error, when.sel); }
  if (hasTime) { const te = timeError(from, to); if (te) return fail(te, from ? '[name=eto]' : '[name=efrom]'); }
  // Denselben Namen gibt es schon: fragen statt ablehnen. Zwei gleichnamige Einträge sind erlaubt.
  let into = null;
  const twin = !noteRO && (!n || title.toLowerCase() !== n.title.toLowerCase()) ? dupName(title, id) : null;
  if (twin) {
    // Ein weiteres Datum passt, wenn beide gleicher Art sind und hier keine eigene Wiederholung dranhängt
    const add = !n && fd.get('date') && !readRecur(fd) && newType === typeOf(twin) && newType !== 'special' && (!twin.shared || twin.shared.edit);
    const c = await confirmDialog({
      title: T('„{n}“ gibt es schon', { n: twin.title }),
      text: add ? T('Soll der {d} als weiteres Datum dazukommen, oder möchtest du einen eigenen Eintrag mit demselben Namen?', { d: fmtShort(fd.get('date')) }) : 'Möchtest du trotzdem einen Eintrag mit demselben Namen?',
      ok: add ? 'Als weiteres Datum' : n ? 'Trotzdem umbenennen' : 'Trotzdem anlegen', extra: add ? 'Eigener Eintrag' : '', danger: false,
    });
    if (!NP) return;
    if (!c) return n ? fail(T('Es gibt schon einen Eintrag „{n}“. Wähle einen anderen Namen.', { n: title }), '[name=title]') : undefined;
    if (add && c === true) {
      into = noteById(twin.id);
      const sp = readSpan(fd), t = firstDay ? validTime({ from, to }) : null, clash = into && clashOf(into.id, sp.date, sp.end, t);
      if (clash) return fail(clashText(clash, into.id, sp.date, sp.end, t), '[name=date]');
    }
  }
  if (!n) {
    if (NP.pendingLoc && !fd.get('date')) return fail('Der Ort gehört zu einem Termin: Trag unter „Erstes Datum“ ein Datum ein.', '[name=date]');
    if (NP.pendingShare && !fd.get('date') && !readRecur(fd) && newType !== 'note') return fail('Zum Teilen braucht der Eintrag ein Datum oder eine Wiederholung.', '[name=date]');
    const { pendingLoc, pendingShare, tpl } = NP;
    let first = null;
    if (newType === 'special') {
      // Jedes Jahr an diesem Tag
      const ds = fd.get('date');
      const { born } = readBorn(fd);
      n = await createNote(title, fd.get('color'), yearlyRule(ds), false, 'special');
      if (born) { n.born = born; await DB.put('notes', n); }
      // Ein Ort gehört zum nächsten Mal
      const next = nextOccNote(n, iso(addDays(new Date(), -1)));
      if (pendingLoc && next) first = await addEntry(n.id, next, 'planned');
      else if (next) first = virtualFor(n, next);
    } else {
      const rr = readRecur(fd);
      // Termin mit Wiederholung: die Uhrzeit oben gilt für alle Termine
      if (rr && !validTime(rr.time) && firstDay && validTime({ from, to })) rr.time = validTime({ from, to });
      // Beginn und Ende an verschiedenen Tagen (Nachtschicht): alle Termine beginnen zur gleichen Zeit, enden am nächsten Tag
      if (rr && !validTime(rr.time) && newRt) rr.time = validTime({ from: newRt.from, to: null, over: dayDiff(readSpan(fd).end || fd.get('date'), fd.get('date')) === 1 ? newRt.to : null });
      n = into || await createNote(title, fd.get('color'), rr, fd.get('pause') === 'on', newType);
    }
    const tx = newType === 'note' || tpl ? String(fd.get('ntext') || '').slice(0, DETAILS_MAX) : '';
    // Als weiteres Datum: Was der vorhandene Eintrag schon hat, bleibt
    if (tx.trim() && !(into && n.text)) n.text = tx;
    if (!into && tpl && tplById(tpl)) n.tpl = tpl;
    if (newType === 'event' && validLink(lk) && !(into && n.link)) n.link = validLink(lk);
    if (typeof whoApply === 'function' && newType !== 'note' && !into) whoApply(n, fd);
    if (into) n.updatedAt = Date.now();
    if (into || tx.trim() || n.tpl || n.link || n.who) await DB.put('notes', n);
    if (fd.get('date') && newType !== 'special') {
      const sp = readSpan(fd);
      const st = newType === 'note' || (newType === 'task' && sp.date < todayIso()) ? fd.get('status') || 'planned' : sp.date < todayIso() ? 'done' : 'planned';
      first = await addEntry(n.id, sp.date, st, sp.end, firstDay ? validTime({ from, to }) : null);
      if (first && newRt) { first.rtime = newRt; await DB.put('entries', first); }
    }
    if (first && pendingLoc) { first.loc = pendingLoc; first.locAt = Date.now(); await DB.put('entries', first); }
    const rm = $('.remind-sel', pageLayer)?.value;
    if (rm && newType !== 'note') setRemind(n.id, Number(rm));
    // Wie bei Apple und Google: nach dem Anlegen zurück, wo man herkam. „Öffnen“ in der Meldung führt zum neuen Eintrag.
    const open = { noteId: n.id, entryId: first?.id || null };
    await closeNotePage({ ask: false });
    refreshAll();
    const day = first?.date || (n.recur && nextOccNote(n, iso(addDays(parse(n.recur.start), -1))));
    const said = into ? T('„{n}“ auch am {d} eingetragen', { n: n.title, d: fmtShort(day) }) : T('{t} „{n}“ angelegt', { t: T(TYPE_NAME[newType]), n: n.title });
    if (!hiddenToast(n, day, said)) toastAct(said, 'Öffnen', () => openNotePage(open));
    if (pendingShare && typeof shareDialog === 'function') shareDialog(n.recur ? `n|${n.id}` : first?.id || `n|${n.id}`);
    return;
  }
  const snap = JSON.parse(NP.snap || '[]');
  const was = k => snap.filter(([a]) => a === k).map(([, v]) => v).join('|');
  const now = k => fd.getAll(k).join('|');
  const noteKeys = ['ntype', 'born', 'sdate', 'ntext', 'nlink', 'title', 'color', 'pause', 'freq', 'interval', 'rday', 'rmon', 'rstart', 'runtil', 'rcount', 'rfrom', 'rto'];
  const noteChanged = !noteRO && noteKeys.some(k => was(k) !== now(k));
  const timeChanged = hasTime && (was('efrom') !== from || was('eto') !== to);
  const newDate = fd.get('edate') || '';
  const dateChanged = !evW && !!e && !e.virtual && isDay(newDate) && was('edate') !== newDate;
  const whenChanged = evW && ['edate', 'eend', 'efrom', 'eto', 'eall'].some(k => was(k) !== now(k));
  if (whenChanged) {
    const cur = S.entries.find(x => x.id === e.id);
    const clash = cur && clashOf(cur.noteId, when.date, when.end, when.time, cur);
    if (clash) return fail(clashText(clash, cur.noteId, when.date, when.end, when.time), '[name=edate]');
  }
  if (dateChanged && S.entries.some(x => x.noteId === e.noteId && x.id !== e.id && x.date === newDate)) return fail('An diesem Tag ist dieser Eintrag schon eingetragen.', '[name=edate]');
  // Kommendes Vorkommen einer Wiederholung: Datum oder Uhrzeit nur hier oder für alle kommenden
  const vFut = !!e && e.virtual && e.date >= todayIso();
  const vDate = vFut && isDay(newDate) && newDate !== e.date;
  const vTime = vFut && timeChanged;
  if (vDate && S.entries.some(x => x.noteId === e.noteId && x.date === newDate)) return fail('An diesem Tag ist dieser Eintrag schon eingetragen.', '[name=edate]');
  if (!noteChanged && !timeChanged && !dateChanged && !vDate && !whenChanged) { NP.ok = true; NP.same = true; if (!NP.closing) toast(T('Nichts geändert')); return; }
  let scope = null;
  // Auch ein schon gespeicherter Termin der laufenden Serie (z. B. der erste): fragen wie bei Apple und Google
  const rFut = !!e && !e.virtual && (noteRO || !!readRecur(fd)) && !isRange(e) && e.date >= todayIso() && !!n.recur && ruleFor(n, e.date) === n.recur && occursRaw(n.recur, e.date)
    && !(evW && when.end) && (whenChanged || dateChanged || timeChanged);
  if (vDate || vTime || rFut) {
    if (noteRO) return fail('Diesen Eintrag kann nur {n} ändern.'.replace('{n}', n.shared?.owner || ''));
    const one = typeOf(n) === 'task' ? 'Nur diese Aufgabe' : 'Nur dieser Termin';
    scope = await confirmDialog({ title: 'Wiederholung ändern', text: T('Die Änderung nur am {d} oder für alle kommenden ab diesem Tag?', { d: fmtShort(e.date) }), ok: one, extra: 'Alle kommenden', danger: false });
    if (!scope) return;
  }
  if (noteChanged && n.shared && typeof sharedLocked === 'function' && sharedLocked(n, title !== n.title ? 'title' : '')) return;
  let msg = 'Änderungen gespeichert';
  if (noteChanged) {
    const r = await saveNoteEdit(n.id, fd);
    if (r && r !== 'today') return fail(r);
    if (r === 'today') msg = 'Gespeichert. Die geänderte Wiederholung gilt ab heute, frühere Termine bleiben, wie sie waren.';
  }
  if (scope && rFut) {
    const d = evW ? when.date : dateChanged ? newDate : e.date, t = evW ? when.time : timeChanged ? validTime({ from, to }) : timeOf(e);
    if (scope === 'extra') {
      const r = await moveOccurrence(n.id, e.date, { all: true, date: d !== e.date ? d : null, time: eq(t, timeOf(e)) ? undefined : t });
      if (r?.error) { renderNotePage(); return fail(r.error); }
    }
  } else if (scope) {
    const r = await moveOccurrence(n.id, e.date, { all: scope === 'extra', date: vDate ? newDate : null, time: vTime ? validTime({ from, to }) : undefined });
    if (r?.error) { renderNotePage(); return fail(r.error); }
    NP.entryId = r.id; NP.entryDate = r.date;
    msg = vDate ? T('Auf {d} verschoben', { d: fmtShort(r.date) }) : 'Änderungen gespeichert';
  }
  if (timeChanged && !(scope && !rFut)) {
    // Der Termin kann sich durch die geänderte Notiz verschoben haben: frisch holen
    const cur = entryById(NP.entryId, NP.noteId, NP.entryDate);
    const ok = cur && await setEntryTime(cur.id, validTime({ from, to }), { quiet: true });
    if (!ok) {
      renderNotePage();
      return fail(noteChanged ? 'Die Änderungen sind gespeichert, die Uhrzeit aber nicht. Prüf sie bitte und tipp noch einmal auf Speichern.' : 'Die Uhrzeit konnte nicht gespeichert werden. Prüf sie bitte und versuch es noch einmal.', '[name=efrom]');
    }
  }
  if (whenChanged) {
    const cur = S.entries.find(x => x.id === e.id);
    if (cur) {
      const nn = noteById(cur.noteId);
      if (cur.date !== when.date && scope !== 'extra' && nn?.recur && occursRaw(nn.recur, cur.date) && !(nn.recur.skips || []).includes(cur.date)) {
        if (setSkip(nn, cur.date, true) && !cur.movedFrom) cur.movedFrom = cur.date;
        await DB.put('notes', nn);
      }
      const moved = cur.date !== when.date;
      cur.date = when.date;
      if (when.end) cur.end = when.end; else delete cur.end;
      if (when.time) { cur.time = when.time; cur.timeAt = Date.now(); } else if (cur.time) { delete cur.time; cur.timeAt = Date.now(); }
      if (when.rtime) cur.rtime = when.rtime; else delete cur.rtime;
      if ((cur.end || cur.date) >= todayIso()) cur.status = 'planned';
      await DB.put('entries', cur);
      NP.entryDate = cur.date;
      if (moved) msg = T('Auf {d} verschoben', { d: fmtShort(cur.date) });
    }
  }
  if (dateChanged) {
    // Verschieben: Was in die Zukunft rückt, ist wieder geplant
    const cur = S.entries.find(x => x.id === e.id);
    if (cur) {
      // Kommt der alte Tag aus der Wiederholung, wird er übersprungen, sonst taucht er wieder auf
      const nn = noteById(cur.noteId);
      if (scope !== 'extra' && nn?.recur && occursRaw(nn.recur, cur.date) && !(nn.recur.skips || []).includes(cur.date)) {
        if (setSkip(nn, cur.date, true) && !cur.movedFrom) cur.movedFrom = cur.date;
        await DB.put('notes', nn);
      }
      cur.date = newDate;
      if (newDate >= todayIso()) cur.status = 'planned';
      await DB.put('entries', cur);
      NP.entryDate = newDate;
      msg = T('Auf {d} verschoben', { d: fmtShort(newDate) });
    }
  }
  refreshAll();
  renderNotePage({ fresh: true });
  if (NP) NP.ok = true;
  toast(T(msg));
}

/* ---------- Erinnerungen ---------- */
// Pro Profil und Gerät (wie ein Wecker): Freunde und Gruppen sehen sie nicht, der Server auch nicht.
// Die App zeigt sie, solange sie offen ist oder im Hintergrund läuft. Verpasste kommen beim nächsten Öffnen nach.
const REMIND_OPTS = [[0, 'Zur Startzeit'], [5, '5 Minuten vorher'], [15, '15 Minuten vorher'], [30, '30 Minuten vorher'], [60, '1 Stunde vorher'], [120, '2 Stunden vorher'], [1440, '1 Tag vorher'], [2880, '2 Tage vorher'], [10080, '1 Woche vorher']];
const remindKey = () => `hk.remind.${S.profile?.id}`;
const remindMap = () => (S.profile ? store.get(remindKey(), {}) || {} : {});
const remindOf = n => (n && Number.isInteger(remindMap()[n.id]) ? remindMap()[n.id] : null);
const notifyOk = () => 'Notification' in window && Notification.permission === 'granted';
function remindHelp() {
  if (isIOS() && !isStandalone()) return T('Auf dem iPhone kommen Erinnerungen nur, wenn die App zum Home-Bildschirm hinzugefügt ist (Teilen → „Zum Home-Bildschirm“).');
  if (!('Notification' in window)) return T('Dieser Browser kann keine Mitteilungen zeigen. Die Erinnerung erscheint dann in der App.');
  if (Notification.permission === 'denied') return T('Mitteilungen sind für diese App ausgeschaltet. Die Erinnerung erscheint dann nur in der App. Erlauben kannst du sie in den Einstellungen des Browsers.');
  return T(pushOn() ? 'Gilt für dich auf diesem Gerät, auch wenn die App zu ist. Ganztägige Termine erinnern um 9:00.' : 'Gilt für dich auf diesem Gerät. Ganztägige Termine erinnern um 9:00.');
}
function remindField(n) {
  const cur = remindOf(n);
  return `<div class="field remind-field no-note"><label for="np-remind">${ICON_BELL}${T('Erinnerung')}</label>
    <select id="np-remind" class="remind-sel"${n ? ` data-id="${n.id}"` : ''}>
      <option value=""${cur === null ? ' selected' : ''}>${T('Keine')}</option>
      ${REMIND_OPTS.map(([m, t]) => `<option value="${m}"${cur === m ? ' selected' : ''}>${T(t)}</option>`).join('')}
    </select>
    <small class="help remind-help">${esc(remindHelp())}</small></div>`;
}
// Ohne Uhrzeit wird um 9:00 erinnert: Minuten vorher ergeben dann keinen Sinn
function remindSync() {
  const f = npForm(), s = $('.remind-sel', pageLayer);
  if (!f || !s) return;
  const type = f.querySelector('[name=ntype]:checked')?.value || f.querySelector('[name=ntype]')?.value || NP?.type;
  const all = type === 'special' || ['allday', 'eall'].some(k => f.querySelector(`[name=${k}]`)?.checked);
  s.querySelectorAll('option').forEach(o => {
    const m = Number(o.value);
    if (o.value === '') return;
    if (m === 0) o.textContent = T(all ? 'Am selben Tag um 9:00' : 'Zur Startzeit');
    else if (m < 1440) o.hidden = o.disabled = all && !o.selected;
  });
}
document.addEventListener('change', ev => { if (ev.target.closest?.('#page-layer')) remindSync(); });
async function setRemind(noteId, min) {
  const m = remindMap();
  if (Number.isInteger(min)) m[noteId] = min; else delete m[noteId];
  store.set(remindKey(), m);
  if (Number.isInteger(min) && 'Notification' in window && Notification.permission === 'default') {
    try { await Notification.requestPermission(); } catch { /* ältere Browser */ }
  }
  const h = $('.remind-help', pageLayer);
  if (h) h.textContent = remindHelp();
  remindSoon();
}
document.addEventListener('change', ev => {
  const s = ev.target.closest?.('.remind-sel[data-id]');
  if (s) setRemind(s.dataset.id, s.value === '' ? null : Number(s.value));
});

// Wann erinnert wird: Uhrzeit minus Vorlauf; ohne Uhrzeit um 9:00 am Tag (oder so viele Tage vorher)
function remindAt(x, min) {
  const t = timeOf(x) || rtimeOf(x);
  const d = parse(x.date);
  if (t) {
    const st = new Date(d.getFullYear(), d.getMonth(), d.getDate(), Number(t.from.slice(0, 2)), Number(t.from.slice(3))).getTime();
    // Ganze Tage nach dem Kalender, sonst liegt die Erinnerung über die Zeitumstellung eine Stunde daneben
    if (min >= 1440 && min % 1440 === 0) { const w = new Date(st); w.setDate(w.getDate() - min / 1440); return { at: w.getTime(), until: st + 30 * 60000, t }; }
    return { at: st - min * 60000, until: st + 30 * 60000, t };
  }
  return { at: new Date(d.getFullYear(), d.getMonth(), d.getDate() - Math.floor(min / 1440), 9, 0).getTime(), until: new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59).getTime(), t: null };
}
// Was in den nächsten Tagen ansteht und eine Erinnerung hat
function remindList(now = Date.now()) {
  const m = remindMap(), out = [];
  if (!Object.keys(m).length) return out;
  const today = parse(todayIso());
  for (let i = -1; i <= 8; i++) {
    const ds = iso(addDays(today, i));
    for (const x of entriesForDay(ds)) {
      if (x.date !== ds || !Number.isInteger(m[x.noteId]) || x.status === 'done') continue;
      const n = noteById(x.noteId);
      if (!n || typeOf(n) === 'note') continue;
      const r = remindAt(x, m[x.noteId]);
      if (r.until < now) continue;
      out.push({ ...r, x, n, key: `${x.noteId}|${ds}|${r.t?.from || ''}|${m[x.noteId]}` });
    }
  }
  return out.sort((a, b) => a.at - b.at);
}
const remindDoneKey = () => `hk.remindDone.${S.profile?.id}`;
let remindT = null;
async function remindSoon() {
  clearTimeout(remindT);
  if (!S.profile || S.screen !== 'app') return;
  const pid = S.profile.id;
  // Was der Service Worker per Push schon gezeigt hat, nicht noch einmal
  const shown = await remindShown(pid);
  if (S.profile?.id !== pid) return;
  clearTimeout(remindT);
  const now = Date.now();
  const done = store.get(remindDoneKey(), {}) || {};
  const list = remindList(now);
  for (const r of list) if (r.at <= now && !done[r.key]) { done[r.key] = now; if (!shown[r.key]) remindFire(r); }
  remindStore(pid, list).catch(() => {});
  pushSoon(pid, list);
  // Gemerktes nach 10 Tagen vergessen
  for (const k of Object.keys(done)) if (now - done[k] > 10 * 86400000) delete done[k];
  store.set(remindDoneKey(), done);
  const next = list.find(r => r.at > now);
  // Höchstens eine Stunde warten (Mitternacht, neue Termine von anderen Geräten)
  remindT = setTimeout(remindSoon, Math.min(next ? next.at - now + 500 : 3600000, 3600000));
}
function remindWhen(r, abs = false) {
  const ds = r.x.date, today = todayIso();
  const day = abs ? fmtDayShort(ds) : ds === today ? T('Heute') : ds === iso(addDays(new Date(), 1)) ? T('Morgen') : fmtDayShort(ds);
  return r.t ? `${day}, ${fmtTime(r.t)}` : `${day}, ${T('ganztägig')}`;
}
async function remindFire(r) {
  const title = r.n.title, body = remindWhen(r);
  const data = { pid: S.profile.id, noteId: r.n.id, eid: r.x.id, date: r.x.date };
  if (notifyOk()) {
    try {
      const reg = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration() : null;
      const opt = { body, tag: r.key, data, icon: 'icons/icon-192.png', badge: 'icons/icon-192.png' };
      if (reg) await reg.showNotification(title, opt); else new Notification(title, opt);
    } catch { /* dann nur in der App */ }
  }
  if (!document.hidden) toastAct(`${title} · ${body}`, 'Öffnen', () => openNotePage({ noteId: r.n.id, entryId: r.x.id }));
}
// Bei geschlossener App: Der Server kennt nur die Zeitpunkte (push_put) und schickt dann eine leere Push-Nachricht.
// Was angezeigt wird, legt die App hier für ihren Service Worker ab (Cache „hk-remind“, nur auf diesem Gerät).
// Profile mit PIN zeigen dort nur „Erinnerung“ statt des Titels.
const REMIND_CACHE = 'hk-remind';
const remindUrl = pid => new URL(`__hk_remind/${encodeURIComponent(pid)}`, location.href).href;
async function remindCacheGet(pid) {
  if (!('caches' in window)) return null;
  try { return await (await (await caches.open(REMIND_CACHE)).match(remindUrl(pid)))?.json() ?? null; } catch { return null; }
}
async function remindShown(pid) { return (await remindCacheGet(pid))?.shown || {}; }
async function remindStore(pid, list) {
  if (!('caches' in window)) return;
  const old = await remindCacheGet(pid);
  const now = Date.now(), shown = old?.shown || {};
  for (const k of Object.keys(shown)) if (now - shown[k] > 10 * 86400000) delete shown[k];
  const priv = !!S.profile?.pin;
  const items = list.map(r => ({ at: r.at, until: r.until, key: r.key, title: priv ? T('Erinnerung') : r.n.title, body: remindWhen(r, true), data: { pid, noteId: r.n.id, eid: r.x.id, date: r.x.date } }));
  const doc = { items, shown, fallback: [T('Erinnerung'), T('Öffne die App, um sie zu sehen.')] };
  if (old && JSON.stringify(old) === JSON.stringify(doc)) return;
  await (await caches.open(REMIND_CACHE)).put(remindUrl(pid), new Response(JSON.stringify(doc), { headers: { 'Content-Type': 'application/json' } }));
}
const pushKey = () => (typeof SB_CFG !== 'undefined' && SB_CFG.vapid) || '';
const pushOn = () => !!pushKey() && typeof acct === 'function' && !!acct(S.profile?.id) && 'PushManager' in window && 'serviceWorker' in navigator;
const unb64u = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0));
let pushT = null;
function pushSoon(pid, list) {
  clearTimeout(pushT);
  pushT = setTimeout(() => pushSync(pid, list).catch(e => { console.warn('Push', e); if (e?.status === 404) store.set(`hk.pushErrAt.${pid}`, Date.now()); }), 1500);
}
async function pushSync(pid, list) {
  if (!pushOn() || !notifyOk() || S.profile?.id !== pid) return;
  // Server ohne Push (Migration fehlt): höchstens alle 6 Stunden erneut versuchen. Netzfehler sperren nicht.
  if (Date.now() - (store.get(`hk.pushErrAt.${pid}`, 0) || 0) < 6 * 3600e3) return;
  const reg = await navigator.serviceWorker.getRegistration();
  if (!reg?.pushManager) return;
  const key = unb64u(pushKey());
  let sub = await reg.pushManager.getSubscription();
  const subKey = sub?.options?.applicationServerKey ? new Uint8Array(sub.options.applicationServerKey) : null;
  if (sub && subKey && subKey.join() !== key.join()) { await sub.unsubscribe(); sub = null; }
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  const now = Date.now();
  const times = [...new Set(list.filter(r => r.at > now).map(r => new Date(Math.floor(r.at / 60000) * 60000).toISOString()))].slice(0, 200);
  let dev = store.get(`hk.pushDev.${pid}`, null);
  if (!dev) { dev = uid(); store.set(`hk.pushDev.${pid}`, dev); }
  const hash = `${sub.endpoint}|${times.join(',')}`;
  if (store.get(`hk.pushHash.${pid}`, '') === hash) return;
  const r = await sbRpc(pid, 'push_put', { p_device: dev, p_endpoint: sub.endpoint, p_times: times });
  if (r?.error) throw new Error(r.error);
  store.set(`hk.pushHash.${pid}`, hash);
}
// Abmelden: Der Server vergisst dieses Gerät
async function pushOff(pid) {
  const dev = store.get(`hk.pushDev.${pid}`, null);
  if (dev && typeof sbRpc === 'function') await sbRpc(pid, 'push_put', { p_device: dev, p_endpoint: null, p_times: [] }).catch(() => {});
  ['pushDev', 'pushHash', 'pushErrAt'].forEach(k => store.del(`hk.${k}.${pid}`));
  if ('caches' in window) await (await caches.open(REMIND_CACHE)).delete(remindUrl(pid)).catch(() => {});
}

// Tipp auf die Mitteilung: Eintrag öffnen (die App war offen oder wird mit ?open= gestartet)
function remindOpen(d) {
  if (!d || !S.profile || d.pid !== S.profile.id || S.screen !== 'app' || !noteById(d.noteId)) return;
  if (NP) closeNotePage({ ask: true }).then(() => openNotePage({ noteId: d.noteId, entryId: d.eid }));
  else openNotePage({ noteId: d.noteId, entryId: d.eid });
}
if ('serviceWorker' in navigator) navigator.serviceWorker.addEventListener('message', ev => { if (ev.data?.type === 'hk-open') remindOpen(ev.data); });
function remindFromUrl() {
  const q = new URLSearchParams(location.search);
  if (!q.get('open')) return;
  const d = { pid: q.get('p'), noteId: q.get('open'), eid: q.get('e') };
  history.replaceState(history.state, '', location.pathname);
  remindOpen(d);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) remindSoon(); });

/* ---------- Profile ---------- */

function profileForm(p, { noPin = false } = {}) {
  return `
    <label class="field"><span>${T('Name')}</span><input name="name" maxlength="30" required autocomplete="off" value="${esc(p?.name || '')}" placeholder="${T('z. B. Felix')}"></label>
    <fieldset class="field"><legend>${T('Farbe')}</legend>${swatches(p?.color || COLORS[S.profiles.length % COLORS.length][0])}</fieldset>
    ${p ? '' : langField(lang())}
    ${p || noPin ? '' : `
    <fieldset class="field opt">
      <legend>${T('PIN (optional)')}</legend>
      <p class="help">${T('Mit PIN lässt sich dein Profil in der App nur mit dieser PIN öffnen. Leer lassen, wenn du keine willst.')}</p>
      <div class="row">
        <input name="pin" type="password" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" autocomplete="new-password" placeholder="${T('4 Ziffern')}" aria-label="PIN">
        <input name="pin2" type="password" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" autocomplete="new-password" placeholder="${T('Wiederholen')}" aria-label="${T('PIN wiederholen')}">
      </div>
    </fieldset>`}`;
}

function pinError(pin, pin2, len = 4) {
  if (!new RegExp(`^\\d{${len}}$`).test(pin || '')) return { field: 'pin', msg: len === 4 ? 'Die PIN muss aus genau 4 Ziffern bestehen.' : T('Die PIN muss aus genau {n} Ziffern bestehen.', { n: len }) };
  if (pin !== pin2) return { field: 'pin2', msg: 'Die beiden PINs stimmen nicht überein.' };
  return '';
}

async function newProfileDialog() {
  const fd = await formDialog({
    title: 'Neues Profil', body: profileForm(null), ok: 'Profil anlegen',
    validate: f => {
      if (!f.get('name').trim()) return 'Gib einen Namen ein.';
      const pin = f.get('pin'), pin2 = f.get('pin2');
      if (pin || pin2) return pinError(pin, pin2);
      return '';
    },
  });
  if (!fd) return;
  const p = { id: uid(), name: fd.get('name').trim(), color: fd.get('color'), lang: fd.get('lang') === 'en' ? 'en' : 'de', pin: null, createdAt: Date.now() };
  if (fd.get('pin')) p.pin = await makePin(fd.get('pin'));
  await DB.put('profiles', p);
  await loadProfiles();
  await enterProfile(p);
}

async function pickProfile(id) {
  const p = S.profiles.find(x => x.id === id);
  if (!p) return;
  if (p.pin && !stays(p.id)) { S.lockTarget = p; S.pinInput = ''; S.stayIn = false; S.screen = 'lock'; render(); return; }
  // Dauert das Öffnen spürbar, zeigt der Knopf, dass etwas passiert (die Seite wird danach ohnehin neu aufgebaut)
  const btn = $(`.pbtn[data-id="${CSS.escape(p.id)}"]`);
  const slow = setTimeout(() => {
    if (!btn?.isConnected) return;
    btn.setAttribute('aria-busy', 'true');
    btn.querySelector('.pname')?.insertAdjacentHTML('afterend', `<span class="pbusy" role="status">${T('Wird geöffnet …')}</span>`);
  }, 350);
  try { await enterProfile(p); } finally { clearTimeout(slow); }
}

async function enterProfile(p) {
  S.profile = p;
  S.calSel = null;
  S.calPicked = false;
  S.lockTarget = null;
  S.pinInput = '';
  S.diaryOpen = false;
  hideToast();
  store.set('hk.lastProfile', p.id);
  setLang(p.lang || 'de');
  await loadProfileData();
  S.screen = 'app';
  render();
  if (typeof acctOffer === 'function') acctOffer(p);
  // Gleich beim Öffnen abgleichen, damit Änderungen von anderen Geräten sofort da sind
  if (typeof cloudSoon === 'function') cloudSoon(800);
  // Einmal pro App-Start: was heute noch ansteht (nach PIN erst nach dem Entsperren)
  if (!todayPopDone.has(p.id)) { todayPopDone.add(p.id); setTimeout(() => todayPopup(), 350); }
  setTimeout(npDraftRestore, 300);
  remindSoon();
  setTimeout(remindFromUrl, 400);
}

/* ---------- Beim Start: was heute noch ansteht ---------- */
const todayPopDone = new Set(); // pro Profil einmal je App-Start
// Gilt auf allen Geräten: steht mit eigenem Zeitstempel am Profil. Ohne diesen zählt noch die alte Einstellung dieses Geräts.
const todayPopOn = (p = S.profile) => (p.todayAt ? p.today !== false : store.get(`hk.todayPop.${p.id}`, true) !== false);
async function setTodayPop(on) {
  const p = S.profile;
  p.today = on;
  p.todayAt = Math.max(Date.now(), (p.todayAt || 0) + 1);
  store.del(`hk.todayPop.${p.id}`);
  await DB.put('profiles', p);
}
// Offene Einträge von heute, ohne schon vorbeie Uhrzeiten; Besondere Tage zuerst, dann nach Uhrzeit
function todayLeft() {
  const now = new Date(), hm = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  return entriesForDay(todayIso())
    .filter(e => eStatus(e) !== 'done')
    // Vorbei sind nur Termine; eine offene Aufgabe bleibt stehen, auch wenn ihre Uhrzeit schon war
    .filter(e => { const t = timeOf(e); return !t || !isEventE(e) || (t.to || t.from) >= hm; })
    .sort((a, b) => specialFirst(a, b) || (timeOf(a)?.from || '').localeCompare(timeOf(b)?.from || '') || noteById(a.noteId).title.localeCompare(noteById(b.noteId).title, LOC()));
}
// Überfällige Aufgaben (vor heute, nicht abgehakt): im Fenster ganz oben
function overdueList() {
  const ok = e => noteById(e.noteId) && isOverdue(e);
  return [...S.entries.filter(e => eStatus(e) === 'planned' && ok(e)), ...recurringOpen().filter(ok)]
    .sort((a, b) => a.date.localeCompare(b.date) || byTime(a, b));
}
// Ist heute nichts mehr offen: was als Nächstes kommt (wie Apples „Als Nächstes“)
function nextUp() {
  const t = todayIso();
  // Auch Serien, deren heutiger Termin schon vorbei ist: das nächste Vorkommen ab morgen
  const series = S.notes.filter(n => n.recur).map(n => {
    for (let d = t, i = 0; i < 60 && (d = nextOccNote(n, d)); i++) { const v = virtualFor(n, d); if (v) return v; }
    return null;
  }).filter(Boolean);
  return [...S.entries.filter(e => e.date > t && eStatus(e) === 'planned'), ...series]
    .filter(e => noteById(e.noteId))
    .sort((a, b) => a.date.localeCompare(b.date) || byTime(a, b))[0] || null;
}
function tpRow(e, od = false) {
  const n = noteById(e.noteId), tm = timeOf(e), ty = typeOf(n);
  const when = od ? T('Überfällig seit {d}', { d: `${fmt(e.date, { weekday: 'short' })} ${fmtShort(e.date)}` }) : [tm ? fmtTime(tm) : T(ty === 'special' ? 'Besonderer Tag' : 'Ganztägig'), isRange(e) ? T('Tag {a} von {b}', { a: dayDiff(todayIso(), e.date) + 1, b: dayDiff(e.end, e.date) + 1 }) : '', e.loc?.name || ''].filter(Boolean).join(' · ');
  const chk = isSpecialE(e) || noCheck(e) ? `<span class="tp-chk-ph" aria-hidden="true"></span>`
    : `<button class="check" data-action="tp-check" data-id="${e.id}" aria-label="${esc(T('{n} als erledigt markieren', { n: n.title }))}">${ICON.check}</button>`;
  return `<li class="tp-li${od ? ' overdue' : ''}" style="--c:${colorOf(n.color)}">${chk}<button class="tp-row" data-action="tp-open" data-id="${e.id}" data-date="${e.date}"><i class="sw" aria-hidden="true"></i><span class="tp-tx"><b>${esc(n.title)}</b><small>${esc(when)}</small></span></button></li>`;
}
function tpBody() {
  const t = todayIso(), list = todayLeft(), od = overdueList(), hols = holsOf(t), nx = !list.length && nextUp();
  return `${hols.length ? `<ul class="dlist d-hol tp-hol">${holRows(hols, 'drow')}</ul>` : ''}
    ${od.length ? `<h3 class="tp-h tp-h-od">${T(od.length === 1 ? '1 Aufgabe überfällig' : '{n} Aufgaben überfällig', { n: od.length })}</h3><ul class="tp-list">${od.map(e => tpRow(e, true)).join('')}</ul>` : ''}
    ${list.length ? `${od.length ? `<h3 class="tp-h">${T('Heute')}</h3>` : ''}<p class="m-text tp-sub">${T(list.length === 1 ? 'Heute steht noch 1 Eintrag an.' : 'Heute stehen noch {n} Einträge an.', { n: list.length })}</p>
    <ul class="tp-list">${list.map(e => tpRow(e)).join('')}</ul>`
    : `<p class="m-text tp-empty">${T('Heute steht nichts mehr an.')}</p>${nx ? `<p class="m-text tp-next">${T('Als Nächstes: {n}, {d}', { n: `<b>${esc(noteById(nx.noteId).title)}</b>`, d: esc(`${fmt(nx.date, { weekday: 'short' })} ${fmtShort(nx.date)}${timeOf(nx) ? `, ${fmtTime(timeOf(nx))}` : ''}`) })}</p>` : ''}`}`;
}
function todayPopup(tries = 0, first = null) {
  if (S.screen !== 'app' || !S.profile || !todayPopOn() || !sheetLayer.hidden || !pageLayer.hidden) return;
  // Großer Bildschirm: Die Tagesleiste rechts zeigt dasselbe schon, ein Fenster davor wäre doppelt
  if (!SHEET_FULL.matches) return;
  // Steht beim Start eine andere Frage offen (z. B. „Konto einrichten?“), kommt „Heute“ danach (egal wie lange man dafür braucht).
  // Öffnet man inzwischen selbst etwas anderes, entfällt es.
  if (!modalLayer.hidden) {
    const m = modalLayer.querySelector('.modal');
    if (!first || m === first) setTimeout(() => todayPopup(tries + 1, m), 500);
    return;
  }
  const t = todayIso();
  openModal(`
    <h2 class="m-title" id="tp-title">${T('Heute, {d}', { d: esc(fmtLong(t)) })}</h2>
    <div class="tp-body">${tpBody()}</div>
    <label class="check-row tp-off"><input type="checkbox" id="tp-show" checked><span>${T('Beim Öffnen der App zeigen')}<small class="msub">${T('Wieder einschalten: Profilbild → Einstellungen')}</small></span></label>
    <div class="m-actions"><button class="btn soft" data-action="close-modal">${T('Schließen')}</button><button class="btn primary" data-action="tp-add">${ICON.plus}<span>${T('Neu für heute')}</span></button></div>`, { label: 'tp-title' });
  // Fokus auf die Überschrift: Screenreader lesen sie vor, am Handy ist kein Eintrag scheinbar ausgewählt
  const h = $('#tp-title', modalLayer); h.tabIndex = -1; h.focus({ preventScroll: true });
  $('#tp-show', modalLayer)?.addEventListener('change', ev => {
    setTodayPop(ev.target.checked);
    toast(ev.target.checked ? 'Wird beim Öffnen der App gezeigt' : 'Wird nicht mehr gezeigt. Du kannst es in den Einstellungen wieder einschalten.');
  });
}

// Prüfung läuft: weitere Tipper und Löschen warten, sonst prüft schnelles Tippen doppelt und der Bildschirm hängt
let pinBusy = false, pinPauseUntil = 0;
const PIN_SLOW = Symbol('pin-slow');
const withTimeout = (pr, ms, fallback) => Promise.race([pr, new Promise(r => setTimeout(() => r(fallback), ms))]);

async function pinKey(k) {
  // Kurz nach „Falsche PIN“ zählen Tipper nicht: ein überzähliger schneller Tipp soll nicht schon im nächsten Versuch landen
  if (pinBusy || !S.lockTarget || Date.now() < pinPauseUntil) return;
  const pid = S.lockTarget.id;
  $('#lock-hint')?.classList.remove('err');
  const len = pinLen(S.lockTarget);
  if (Date.now() < pinState(pid).until || S.pinInput.length >= len) return;
  S.pinInput += k;
  updatePinDots();
  if (S.pinInput.length < len) return;
  pinBusy = true;
  const hint = $('#lock-hint'), hintWas = hint?.textContent;
  const slow = setTimeout(() => { if (hint) hint.textContent = T('PIN wird geprüft …'); }, 600);
  let ok = false;
  try {
    // Online-Prüfung (PIN auf anderem Gerät geändert) höchstens 8 Sekunden, danach gilt die PIN auf dem Gerät
    const target = S.lockTarget, pin = S.pinInput;
    const online = typeof acctNewPin === 'function' ? await withTimeout(acctNewPin(target, pin).catch(() => null), 8000, PIN_SLOW) : null;
    ok = online !== null && online !== PIN_SLOW ? online : await checkPin(target, pin, false);
    // Server antwortet nicht und die PIN passt nicht zur gespeicherten: vielleicht woanders geändert – kein Fehlversuch
    // Höchstens 2 solche Versuche, danach zählen sie wieder: Eine absichtlich langsame Verbindung hebelt die Sperre nicht aus
    const st0 = pinState(target.id);
    if (!ok && online === PIN_SLOW && (st0.slow || 0) < 2) {
      setPinState(target.id, { ...st0, slow: (st0.slow || 0) + 1 });
      clearTimeout(slow);
      pinBusy = false;
      S.pinInput = '';
      updatePinDots(true);
      if (hint) { hint.classList.add('err'); hint.textContent = T('Die PIN ließ sich gerade nicht mit dem Server abgleichen. Prüf die Verbindung und versuch es nochmal.'); }
      return;
    }
  } catch {
    clearTimeout(slow);
    pinBusy = false;
    S.pinInput = '';
    updatePinDots();
    if (hint) hint.textContent = T('Die PIN kann hier nicht geprüft werden. Öffne die App über ihre sichere Adresse (HTTPS) oder diesen Computer.');
    return;
  }
  clearTimeout(slow);
  if (ok) {
    setPinState(pid, { fails: 0, until: 0 });
    setStay(pid, !!$('#stay-in')?.checked);
    try { await enterProfile(S.lockTarget); }
    catch {
      S.pinInput = '';
      updatePinDots();
      if (hint) hint.textContent = T('Das Profil ließ sich gerade nicht öffnen. Gib die PIN bitte noch einmal ein.');
    }
    finally { pinBusy = false; }
    return;
  }
  pinBusy = false;
  if (hint && hint.textContent !== hintWas) hint.textContent = hintWas;
  const st = pinFailed(pid);
  S.pinInput = '';
  const dots = $('#pin-dots');
  dots.classList.remove('shake');
  void dots.offsetWidth;
  dots.classList.add('shake');
  pinPauseUntil = Date.now() + 450;
  try { navigator.vibrate?.(120); } catch { /* nicht überall erlaubt */ }
  updatePinDots(true);
  if (st.until > Date.now()) {
    S.stayIn = !!$('#stay-in')?.checked;
    renderLock();
    setTimeout(() => { if (S.screen === 'lock') renderLock(); }, st.until - Date.now());
  } else {
    const h = $('#lock-hint');
    h.classList.add('err');
    h.textContent = T('Falsche PIN. Versuch es nochmal.');
  }
}

// „Angemeldet bleiben“: gilt nur für dieses Gerät, die PIN wird dann beim Öffnen nicht mehr abgefragt
const stays = pid => store.get(`hk.stay.${pid}`, false) === true;
function setStay(pid, on) { if (on) store.set(`hk.stay.${pid}`, true); else store.del(`hk.stay.${pid}`); }

// „Tagebuch nur mit PIN“: Einstellung pro Gerät. Entsperrt bleibt es, bis die App gesperrt wird oder 2 Minuten im Hintergrund war.
const diaryLockOn = (p = S.profile) => !!p?.pin && store.get(`hk.diaryLock.${p.id}`, false) === true;
const diaryHidden = () => diaryLockOn() && !S.diaryOpen;
// Für alles, was Tagebuchinhalte nur anzeigt (Karte, Suche, Orte). Schreiben geht immer über S.diary.
const visDiary = () => (diaryHidden() ? new Map() : S.diary);
const diaryLockedHTML = () => `<div class="diary-locked">${ICON.lock}<p>${T('Dein Tagebuch ist mit deiner PIN geschützt.')}</p><button type="button" class="btn primary" data-action="diary-unlock">${T('Mit PIN öffnen')}</button></div>`;

async function unlockDiary() {
  if (!diaryHidden()) return true;
  if (!(await requireCurrentPin('Tagebuch öffnen'))) return false;
  S.diaryOpen = true;
  return true;
}

async function toggleDiaryLock(el) {
  const p = S.profile;
  if (!p?.pin) return;
  if (!diaryLockOn()) {
    store.set(`hk.diaryLock.${p.id}`, true);
    S.diaryOpen = false;
    el.checked = true;
    toast('Tagebuch ist jetzt mit PIN geschützt');
    return;
  }
  // Ausschalten nur mit PIN, sonst könnte es jeder mit dem Gerät einfach abschalten
  el.checked = true;
  await fromSettings(async () => {
    if (!(await requireCurrentPin('Tagebuch-Schutz ausschalten'))) return;
    store.del(`hk.diaryLock.${p.id}`);
    toast('Tagebuch-Schutz ausgeschaltet');
  });
}

function pinState(pid) { return store.get(`hk.pin.${pid}`, { fails: 0, until: 0 }); }
function setPinState(pid, st) { store.set(`hk.pin.${pid}`, st); }
// Nach je 5 Fehlversuchen wird die Wartezeit länger: 30 Sekunden, 1 Minute, 5 Minuten, danach 15 Minuten.
// Erst eine richtige PIN setzt das zurück. So lässt sich eine 4-stellige PIN nicht in ein paar Stunden durchprobieren.
const PIN_WAIT = [30, 60, 300, 900];
function pinFailed(pid) {
  const st = pinState(pid);
  st.fails = (st.fails || 0) + 1;
  if (st.fails >= 5) {
    const r = st.r || 0;
    Object.assign(st, { fails: 0, r: r + 1, until: Date.now() + PIN_WAIT[Math.min(r, PIN_WAIT.length - 1)] * 1000 });
  }
  setPinState(pid, st);
  return st;
}
const pinWaitText = until => {
  const s = Math.max(1, Math.ceil((until - Date.now()) / 1000));
  return s > 90 ? T('Zu viele Fehlversuche. Warte noch {n} Minuten.', { n: Math.ceil(s / 60) }) : T('Zu viele Fehlversuche. Warte noch {n} Sekunden.', { n: s });
};

function updatePinDots(quiet = false) {
  const dots = $('#pin-dots');
  if (dots) [...dots.children].forEach((d, i) => d.classList.toggle('on', i < S.pinInput.length));
  // Für Screenreader: wie viele Ziffern schon drin sind (die Punkte selbst sind ausgeblendet)
  const sr = $('#pin-sr');
  // quiet: nach einer falschen PIN spricht nur die Fehlermeldung
  if (sr && S.lockTarget) sr.textContent = quiet ? '' : T('{a} von {b} Ziffern', { a: S.pinInput.length, b: pinLen(S.lockTarget) });
}

async function lockNow() {
  if (!S.profile?.pin) return;
  setStay(S.profile.id, false);
  S.stayIn = false;
  S.diaryOpen = false;
  if (typeof cloudFlush === 'function') cloudFlush();
  await stopRec();
  if (!pageLayer.hidden) await closeNotePage({ ask: false, keep: true });
  closeSheet();
  closeModal();
  S.lockTarget = S.profile;
  S.profile = null;
  S.pinInput = '';
  S.screen = 'lock';
  hideToast();
  render();
}

function profileMenu(tab = S.menuTab || 'settings') {
  const p = S.profile;
  // Konto braucht etwas (Passwort, E-Mail): Punkt am Reiter
  const due = typeof acctMenuHTML === 'function' && /class="due"/.test(acctMenuHTML());
  openModal(`
    <header class="page-head">
      <button class="page-back" data-action="close-modal">${ICON.left}<span>${T('Zurück')}</span></button>
      <h2 id="page-title">${T('Profil und Einstellungen')}</h2>
    </header>
    <div class="menu">
      <div class="menu-head">${avatar(p, 'lg')}<div><p class="menu-name">${esc(p.name)}</p><p class="menu-sub">${p.pin ? T('Mit PIN geschützt') : T('Ohne PIN')}</p></div></div>
      <div class="seg menu-tabs" role="tablist" aria-label="${T('Bereich')}">
        <button type="button" role="tab" id="mt-settings" data-action="menu-tab" data-tab="settings" aria-controls="mp-settings" aria-selected="${tab === 'settings'}">${T('Einstellungen')}</button>
        <button type="button" role="tab" id="mt-account" data-action="menu-tab" data-tab="account" aria-controls="mp-account" aria-selected="${tab === 'account'}">${T('Konto')}${due ? `<span class="tab-dot" aria-label="${T('Etwas ist nötig')}"></span>` : ''}</button>
      </div>
      <div class="menu-pane" id="mp-settings" role="tabpanel" aria-labelledby="mt-settings"${tab === 'settings' ? '' : ' hidden'}>
      <h3 class="menu-h">${T('Allgemein')}</h3>
      <div class="menu-group">
        <div class="mitem lang-row"><span id="theme-l">${T('Darstellung')}</span><div class="seg sm" role="group" aria-labelledby="theme-l">${[['auto', 'Automatisch'], ['light', 'Hell'], ['dark', 'Dunkel']].map(([k, t]) => `<button type="button" data-action="set-theme" data-theme="${k}" aria-pressed="${themeMode() === k}">${T(t)}</button>`).join('')}</div></div>
        <div class="mitem lang-row"><span id="maps-l">${T('Karten-App')}</span><select id="maps-app" class="hol-sel" aria-labelledby="maps-l" aria-describedby="maps-h">${MAPS_APPS.map(([k, t]) => `<option value="${k}" ${mapsPref() === k ? 'selected' : ''}>${k === 'auto' || k === 'apple' ? T(t) : t}</option>`).join('')}</select><small class="lang-hint" id="maps-h">${T('Öffnet Orte und Routen. Automatisch: Apple Karten auf Apple-Geräten, sonst Google Maps')}</small></div>
        <label class="mitem switch-row"><span>${T('Heute beim Öffnen zeigen')}<small class="msub">${T('Beim Start der App auf dem Handy, was heute noch ansteht')}</small></span><input type="checkbox" role="switch" class="switch" id="today-pop" ${todayPopOn(p) ? 'checked' : ''}></label>
        <div class="mitem lang-row"><span id="lang-l">Sprache / Language</span><div class="seg sm" role="group" aria-labelledby="lang-l">${['de', 'en'].map(l => `<button type="button" data-action="set-lang" data-lang="${l}" aria-pressed="${lang() === l}">${l === 'de' ? 'Deutsch' : 'English'}</button>`).join('')}</div></div>
      </div>
      <h3 class="menu-h">${T('Feiertage')}</h3>
      ${holMenuHTML()}
      </div>
      <div class="menu-pane" id="mp-account" role="tabpanel" aria-labelledby="mt-account"${tab === 'account' ? '' : ' hidden'}>
      <h3 class="menu-h">${T('Profil')}</h3>
      <div class="menu-group">
        ${typeof friendsMenuHTML === 'function' ? friendsMenuHTML() : ''}
        <button class="mitem" data-action="switch-profile">${T('Profil wechseln')}</button>
        ${p.pin ? `<button class="mitem" data-action="lock-now">${T(stays(p.id) ? 'Abmelden (PIN wieder abfragen)' : 'Jetzt sperren')}</button>` : ''}
      </div>
      <div class="menu-group">
        <button class="mitem" data-action="edit-profile">${T('Name und Farbe ändern')}</button>
        <button class="mitem" data-action="pin-set">${p.pin ? T('PIN ändern') : T('PIN festlegen')}</button>
        ${p.pin && !hasAcct() ? `<button class="mitem" data-action="pin-remove">${T('PIN entfernen')}</button>` : ''}
        <label class="mitem switch-row${p.pin ? '' : ' off'}"><span>${T('Tagebuch nur mit PIN')}<small class="msub">${T(p.pin ? 'Einträge erst nach Eingabe deiner PIN zeigen. Gilt für dieses Gerät.' : 'Lege zuerst eine PIN fest.')}</small></span><input type="checkbox" role="switch" class="switch" id="diary-lock" ${diaryLockOn(p) ? 'checked' : ''} ${p.pin ? '' : 'disabled'}></label>
      </div>
      ${typeof sbOn === 'function' && sbOn() ? `<h3 class="menu-h">${T('Konto')}</h3>` : ''}
      ${typeof acctMenuHTML === 'function' ? acctMenuHTML() : ''}
      ${typeof devicesMenuHTML === 'function' ? devicesMenuHTML() : ''}
      <h3 class="menu-h">${T('Sicherung und Daten')}</h3>
      <div class="menu-group">
        <button class="mitem" data-action="cloud"><span>${T(hasAcct() ? 'Extra-Kopie bei GitHub' : 'Online-Sicherung')}<small class="msub ${cloudState().error ? 'err' : ''}">${esc(T(cloudStatusText()))}</small></span>${!hasAcct() && (!cloudState().on || cloudState().warn) ? `<span class="due">${T('Empfohlen')}</span>` : ''}</button>
      </div>
      <div class="menu-group">
        <button class="mitem" data-action="export">${T('Backup als Datei speichern')}</button>
        <button class="mitem" data-action="import">${T('Backup-Datei wiederherstellen')}</button>
        <button class="mitem" data-action="ics-export"><span>${T('Termine als Kalender-Datei speichern')}<small class="msub">${T('Für Google- oder Apple-Kalender (.ics)')}</small></span></button>
        <button class="mitem" data-action="ics-guide"><span>${T('Aus Google- oder Apple-Kalender übernehmen')}<small class="msub">${T('Termine aus einer Kalender-Datei (.ics) holen')}</small></span></button>
        ${typeof extrasMenuHTML === 'function' ? extrasMenuHTML() : ''}
        <p class="help">${hasAcct() ? T('Deine Daten liegen schon in deinem Konto. Zusätzlich kannst du eine Datei speichern, zum Beispiel in iCloud Drive.') : cloudState().on ? T('Zusätzlich zur Online-Sicherung kannst du eine Datei speichern, zum Beispiel in iCloud Drive.') : `${p.lastBackupAt ? T('Letztes Backup am {d}.', { d: new Date(p.lastBackupAt).toLocaleDateString(LOC()) }) : T('Noch kein Backup gespeichert.')} ${T('Ohne Online-Sicherung liegen deine Daten nur auf diesem Gerät. Speichere dann etwa einmal im Monat ein Backup.')}`}</p>
      </div>
      <div class="menu-group">
        ${hasAcct() ? `<button class="mitem danger" data-action="acct-signout">${T('Von diesem Gerät abmelden')}</button>
        <button class="mitem danger" data-action="acct-delete">${T('Konto löschen')}</button>` : `<button class="mitem danger" data-action="delete-profile">${T('Profil löschen')}</button>`}
      </div>
      </div>
      <a class="legal-link menu-legal" href="datenschutz.html">${T('Datenschutzerklärung')}</a>
    </div>`, { page: true, onClose: () => { if (!S.keepPageHist && history.state?.hk === 'page') { S.ignorePop = true; history.back(); } S.keepPageHist = false; } });
  // Schalter per change, nicht per Klick-Aktion: ein abgefangener Klick würde das Häkchen zurücksetzen
  $('#diary-lock')?.addEventListener('change', ev => toggleDiaryLock(ev.target));
  $('#hol-on')?.addEventListener('change', ev => setHol({ off: !ev.target.checked }));
  $('#hol-legal')?.addEventListener('change', ev => setHol({ legal: ev.target.checked }));
  $('#hol-state')?.addEventListener('change', ev => setHol({ s: ev.target.value }));
  $('#today-pop')?.addEventListener('change', ev => setTodayPop(ev.target.checked));
  $('#maps-app')?.addEventListener('change', ev => {
    const m = MAPS_APPS.some(([k]) => k === ev.target.value) ? ev.target.value : 'auto';
    if (m === 'auto') store.del('hk.maps'); else store.set('hk.maps', m);
    // Schon offene Route-Knöpfe (z. B. im Termin dahinter) zeigen gleich auf die neue App
    document.querySelectorAll('a.route-btn[data-lat]').forEach(a => { a.href = routeUrl({ lat: +a.dataset.lat, lon: +a.dataset.lon, name: a.dataset.name }); });
    document.querySelectorAll('a.maps-link').forEach(a => { a.href = mapsUrl({ lat: +a.dataset.lat, lon: +a.dataset.lon, name: a.dataset.name }); a.textContent = a.dataset.lbl === 'name' ? mapsName() : mapsOpenLabel(); });
    toast(m === 'auto' ? 'Karten-App: automatisch' : T('Routen öffnen in {a}', { a: mapsName(m) }));
  });
  // Die Zurück-Geste (Android, Browser) schließt die Einstellungen statt die App
  if (history.state?.hk !== 'page') history.pushState({ hk: 'page' }, '');
}

// Feiertage im Profil: an/aus, Land, Bundesland, nur gesetzliche
function holMenuHTML() {
  const h = holCfg(), c = h.c || 'DE';
  return `<div class="menu-group hol-group">
    <label class="mitem switch-row"><span>${T('Feiertage im Kalender')}<small class="msub">${T('Gesetzliche Feiertage und Anlässe wie Muttertag. Klappt auch ohne Internet.')}</small></span><input type="checkbox" role="switch" class="switch" id="hol-on" aria-label="${T('Feiertage im Kalender')}" ${h.off ? '' : 'checked'}></label>
    <fieldset class="hol-opts"${h.off ? ' disabled' : ''}>
      <div class="mitem lang-row"><span>${T('Land')}</span><div class="seg sm">${HOLIDAYS.COUNTRIES.map(([k, t]) => `<button type="button" data-action="hol-country" data-c="${k}" aria-pressed="${c === k}">${T(t)}</button>`).join('')}</div></div>
      <label class="mitem lang-row hol-state-row"${c === 'DE' ? '' : ' hidden'}><span>${T('Bundesland')}</span><select id="hol-state" class="hol-sel" aria-label="${T('Bundesland')}"><option value="">${T('Nicht gewählt')}</option>${HOLIDAYS.DE_STATES.map(([k, t]) => `<option value="${k}" ${h.s === k ? 'selected' : ''}>${esc(T(t))}</option>`).join('')}</select></label>
      <label class="mitem switch-row"><span>${T('Nur gesetzliche Feiertage')}<small class="msub">${T('Ohne Anlässe wie Valentinstag, Advent oder Zeitumstellung')}</small></span><input type="checkbox" role="switch" class="switch" id="hol-legal" aria-label="${T('Nur gesetzliche Feiertage')}" ${h.legal ? 'checked' : ''}></label>
      <p class="help hol-help">${T(c === 'DE' && !h.s ? 'Ohne Bundesland stehen Feiertage einzelner Länder mit dem Hinweis „in einigen Bundesländern“ im Kalender.' : c === 'CH' ? 'Feiertage einzelner Kantone stehen mit dem Hinweis „in einigen Kantonen“ im Kalender.' : '')}</p>
    </fieldset>
  </div>`;
}
async function setHol(patch) {
  const p = S.profile;
  p.hol = { ...(p.hol || {}), ...patch };
  p.updatedAt = Date.now();
  await DB.put('profiles', p);
  const g = $('.hol-group');
  if (g) {
    g.querySelector('.hol-opts').disabled = !!p.hol.off;
    g.querySelectorAll('[data-action=hol-country]').forEach(b => b.setAttribute('aria-pressed', String((p.hol.c || 'DE') === b.dataset.c)));
    g.querySelector('.hol-state-row').hidden = (p.hol.c || 'DE') !== 'DE';
    const c = p.hol.c || 'DE';
    const help = g.querySelector('.hol-help');
    help.textContent = T(c === 'DE' && !p.hol.s ? 'Ohne Bundesland stehen Feiertage einzelner Länder mit dem Hinweis „in einigen Bundesländern“ im Kalender.' : c === 'CH' ? 'Feiertage einzelner Kantone stehen mit dem Hinweis „in einigen Kantonen“ im Kalender.' : '');
    help.hidden = !help.textContent;
  }
  renderView();
}

// Nach einem Unterfenster aus den Einstellungen (Name, PIN) zurück in die Einstellungen
async function fromSettings(fn) {
  const from = document.activeElement;
  const key = from?.id ? `#${CSS.escape(from.id)}` : from?.dataset?.action ? `[data-action="${CSS.escape(from.dataset.action)}"]` : null;
  S.keepPageHist = true;
  closeModal();
  await fn();
  if (S.profile && modalLayer.hidden && document.body.dataset.screen === 'app') {
    profileMenu();
    // Fokus zurück auf den Knopf, mit dem es losging (nicht oben auf „Zurück“)
    const b = key && $(key, modalLayer);
    if (b) { b.focus({ preventScroll: true }); b.scrollIntoView({ block: 'nearest' }); }
  }
}

async function requireCurrentPin(title = 'Aktuelle PIN') {
  const p = S.profile;
  if (!p.pin) return true;
  const fd = await formDialog({
    title,
    body: `<label class="field"><span>${T('Aktuelle PIN')}</span><input name="pin" type="password" inputmode="numeric" pattern="[0-9]{${pinLen(p)}}" maxlength="${pinLen(p)}" autocomplete="current-password" required></label>`,
    ok: 'Weiter',
    validate: async f => {
      // Dieselbe Sperre wie beim Entsperren
      const st = pinState(p.id);
      if (Date.now() < st.until) return pinWaitText(st.until);
      let ok;
      try { ok = await checkPin(p, f.get('pin')); } catch { return 'Die PIN kann hier nicht geprüft werden.'; }
      if (ok) { setPinState(p.id, { fails: 0, until: 0 }); return ''; }
      const st2 = pinFailed(p.id);
      return st2.until > Date.now() ? pinWaitText(st2.until) : 'Falsche PIN.';
    },
  });
  return !!fd;
}

async function setPin() {
  if (hasAcct()) return acctPinDialog();
  if (!(await requireCurrentPin())) return;
  const fd = await formDialog({
    title: S.profile.pin ? 'Neue PIN' : 'PIN festlegen',
    body: `<p class="help">${T('Die PIN wird beim Öffnen der App abgefragt und nach 2 Minuten im Hintergrund erneut. Sie schützt vor Mitnutzern dieses Geräts, verschlüsselt die Daten aber nicht.')}</p>
      <div class="row"><input name="pin" type="password" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" autocomplete="new-password" placeholder="${T('4 Ziffern')}" aria-label="${T('Neue PIN')}" required>
      <input name="pin2" type="password" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" autocomplete="new-password" placeholder="${T('Wiederholen')}" aria-label="${T('PIN wiederholen')}" required></div>`,
    ok: 'PIN speichern',
    validate: f => pinError(f.get('pin'), f.get('pin2')),
  });
  if (!fd) return;
  S.profile.pin = await makePin(fd.get('pin'));
  await DB.put('profiles', S.profile);
  await loadProfiles();
  toast('PIN gespeichert');
}

async function removePin() {
  if (!(await requireCurrentPin())) return;
  S.profile.pin = null;
  store.del(`hk.diaryLock.${S.profile.id}`);
  await DB.put('profiles', S.profile);
  await loadProfiles();
  toast('PIN entfernt');
}

async function editProfile() {
  const fd = await formDialog({ title: 'Profil bearbeiten', body: profileForm(S.profile), ok: 'Änderungen speichern', validate: f => (f.get('name').trim() ? '' : 'Gib einen Namen ein.') });
  if (!fd) return;
  S.profile.name = fd.get('name').trim();
  S.profile.color = fd.get('color') || S.profile.color;
  if (fd.get('lang')) S.profile.lang = fd.get('lang') === 'en' ? 'en' : 'de';
  S.profile.metaAt = Date.now(); // Name und Farbe gleichen sich mit den anderen Geräten ab, die PIN nicht
  await DB.put('profiles', S.profile);
  await loadProfiles();
  setLang(S.profile.lang || 'de');
  render();
  toast('Änderungen gespeichert');
}

async function removeProfile(p, { undo }) {
  // Ein laufender Abgleich darf nicht mitten hinein schreiben
  leaving.add(p.id);
  while (cloudBusy) await cloudBusy.catch(() => {});
  const snap = undo ? await DB.snapshotProfile(p.id) : null;
  // Auch die Anmeldung (und den Schlüssel der Verschlüsselung) von diesem Gerät nehmen, nicht nur die Daten
  const keys = [acctKey(p.id), tombKey(p.id), pcfgKey(p.id), shareKey(p.id), bellKey(p.id), `hk.npDraft.${p.id}`, `hk.subs.${p.id}`];
  const saved = keys.map(k => [k, store.get(k, null)]), session = acct(p.id);
  if (session && typeof pushOff === 'function') await pushOff(p.id).catch(() => {});
  // Ohne Gelöscht-Markierungen: Vom Gerät genommen heißt nicht im Konto gelöscht
  await rawBulk('profiles', { del: [p.id] }); // zuerst das Profil, damit nie ein leeres Profil übrig bleibt
  await rawReplace(p.id);
  store.del('hk.lastProfile');
  keys.forEach(k => store.del(k));
  leaving.delete(p.id);
  store.del(`hk.pin.${p.id}`);
  setStay(p.id, false);
  store.del(`hk.diaryLock.${p.id}`);
  S.profile = null;
  S.lockTarget = null;
  await loadProfiles();
  S.screen = 'profiles';
  render();
  const gmGone = () => { if (session) acctEnd(session); return typeof gmWipe === 'function' ? gmWipe(p.id) : null; };
  toast(T('Profil „{n}“ gelöscht', { n: p.name }), snap && (async () => {
    await rawPut('profiles', p);
    await rawReplace(p.id, snap);
    for (const [k, v] of saved) if (v !== null) store.set(k, v);
    await loadProfiles();
    if (S.screen === 'profiles') render();
  }), gmGone);
  if (!snap) gmGone();
}

async function deleteProfile() {
  if (!(await requireCurrentPin())) return;
  const p = S.profile;
  await stopRec();
  const ok = await confirmDialog({
    title: T('Profil „{n}“ löschen?', { n: p.name }),
    text: 'Alle Notizen, Tagebucheinträge, Fotos und Sprachmemos dieses Profils werden von diesem Gerät gelöscht. Direkt danach kannst du das noch kurz rückgängig machen, später nicht mehr.',
    ok: 'Profil löschen',
  });
  if (!ok) return;
  closeSheet();
  await removeProfile(p, { undo: true });
}

async function forgotPin() {
  const p = S.lockTarget, a = typeof acct === 'function' && acct(p.id);
  const ok = await confirmDialog({
    title: 'PIN vergessen?',
    text: a ? T('Deine Daten liegen auch in deinem Konto. Zum Anmelden brauchst du aber dieselbe PIN, auch auf anderen Geräten. Probier deshalb zuerst weiter, ob sie dir einfällt. Du kannst „{n}“ von diesem Gerät nehmen: Das Konto bleibt bestehen, und mit {h} und deiner PIN meldest du dich wieder an. Was noch nicht abgeglichen ist, wird vorher noch hochgeladen, wenn du online bist.', { n: p.name, h: a.login || a.handle }) : `${T('Ohne PIN lässt sich „{n}“ nicht mehr öffnen. Du kannst das Profil nur löschen und neu anlegen. Alle Daten dieses Profils gehen dabei verloren. Direkt danach kannst du das Löschen noch rückgängig machen.', { n: p.name })} ${typeof pCloud === 'function' && pCloud(p.id)?.enabled ? T('Die Online-Sicherung bleibt erhalten. Zurückholen bringt aber auch die alte PIN zurück.') : T('Hast du ein Backup gespeichert, kannst du es im neuen Profil über „Backup-Datei wiederherstellen“ zurückholen.')}`,
    ok: a ? 'Von diesem Gerät nehmen' : 'Profil löschen',
  });
  if (!ok) return;
  if (a && navigator.onLine) {
    toast('Wird noch abgeglichen …');
    await Promise.race([cloudSync(p.id).catch(() => {}), new Promise(r => setTimeout(r, 8000))]);
  }
  await removeProfile(p, { undo: true });
}

/* ---------- Export als Kalender-Datei (.ics) ---------- */
// Termine, Aufgaben und besondere Tage für Google und Apple Kalender. Wiederholungen werden als Serie (RRULE) gespeichert,
// geänderte oder verschobene Vorkommen als eigene Einträge (an ihrem alten Tag ausgenommen).
const icsEsc = t => String(t || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
// Zeilen höchstens 75 Bytes lang (Regel des Formats), Fortsetzung mit Leerzeichen
function icsFold(line) {
  const enc = new TextEncoder(), out = [];
  let cur = '', n = 0;
  for (const ch of line) {
    const b = enc.encode(ch).length;
    if (n + b > (out.length ? 74 : 75)) { out.push(cur); cur = ''; n = 0; }
    cur += ch; n += b;
  }
  out.push(cur);
  return out.join('\r\n ');
}
const icsDay = ds => ds.replace(/-/g, '');
// Wiederholregel der App als RRULE; Monatstage über 28 fallen wie in der App auf den letzten Tag kurzer Monate
function icsRRule(r, timed = false) {
  const p = [`FREQ=${{ daily: 'DAILY', weekly: 'WEEKLY', monthly: 'MONTHLY', yearly: 'YEARLY' }[r.freq]}`];
  if (r.interval > 1) p.push(`INTERVAL=${r.interval}`);
  const st = parse(r.anchor || r.start), md = st.getDate();
  const mday = md > 28 ? `BYMONTHDAY=${Array.from({ length: md - 27 }, (_, i) => 28 + i).join(',')};BYSETPOS=-1` : `BYMONTHDAY=${md}`;
  if (r.freq === 'weekly') p.push(`BYDAY=${[...r.days].sort().map(i => ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'][i]).join(',')}`, 'WKST=MO');
  if (r.freq === 'monthly') p.push(r.mon === 'last' ? 'BYMONTHDAY=-1' : r.mon ? `BYDAY=${r.mon === 'nth' && md <= 28 ? Math.ceil(md / 7) : -1}${['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'][wdIdx(st)]}` : mday);
  if (r.freq === 'yearly') p.push(`BYMONTH=${st.getMonth() + 1}`, mday);
  // Ganztägig: reines Datum; mit Uhrzeit: Ende des letzten Tages in UTC (so verlangt es das Format)
  if (r.until) p.push(`UNTIL=${timed ? new Date(parse(r.until).getFullYear(), parse(r.until).getMonth(), parse(r.until).getDate(), 23, 59, 59).toISOString().replace(/[-:]|\.\d+/g, '') : icsDay(r.until)}`);
  return `RRULE:${p.join(';')}`;
}
function icsBuild(from, to) {
  const seen = new Map();
  for (let d = parse(from); iso(d) <= to; d.setDate(d.getDate() + 1)) {
    for (const e of entriesForDay(iso(d))) if (!seen.has(e.id)) seen.set(e.id, e);
  }
  // Serien: erstes ungeändertes Vorkommen im Zeitraum ist die Vorlage
  const series = new Map(), single = [];
  for (const e of seen.values()) {
    const n = noteById(e.noteId);
    if (!n) continue;
    if (e.virtual && n.recur && !isRange(e) && ruleFor(n, e.date) === n.recur) { if (!series.has(n.id)) series.set(n.id, e); }
    else single.push(e);
  }
  // Gespeicherte Vorkommen einer Serie stehen einzeln drin (auch nach dem Zeitraum), ihr Tag wird aus der Serie genommen
  const ex = new Map();
  for (const [nid, first] of series) {
    const r = noteById(nid).recur, days = new Set((r.skips || []).filter(d => d >= first.date));
    for (const e of S.entries) {
      if (e.noteId !== nid || isRange(e) || e.date < first.date || !occursRaw(r, e.date)) continue;
      days.add(e.date);
      if (!seen.has(e.id)) single.push(e);
    }
    // Im Urlaub ausgesetzte Tage stehen auch im anderen Kalender nicht
    if (typeOf(noteById(nid)) !== 'special') for (let d = parse(first.date); iso(d) <= to; d = addDays(d, 1)) if (occursRaw(r, iso(d)) && isPaused(iso(d))) days.add(iso(d));
    ex.set(nid, [...days].sort());
  }
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Europe/Berlin';
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
  const hm = x => x.replace(':', '') + '00';
  const endOf = t => {
    if (t.to) return t.to;
    const [h, m] = t.from.split(':').map(Number);
    return `${String(Math.min(23, h + 1)).padStart(2, '0')}:${String(h >= 23 ? 59 : m).padStart(2, '0')}`;
  };
  const L = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Haushalt-Kalender//DE', 'CALSCALE:GREGORIAN', `X-WR-CALNAME:${icsEsc(T('Haushalt-Kalender von {n}', { n: S.profile.name }))}`, `X-WR-TIMEZONE:${tz}`];
  let count = 0;
  const ev = (e, uid, rule = null, exdates = []) => {
    const n = noteById(e.noteId), t = timeOf(e);
    count++;
    L.push('BEGIN:VEVENT', `UID:${uid.replace(/[^\w-]/g, '-')}@haushalt-kalender`, `DTSTAMP:${stamp}`);
    const timed = t && !isRange(e), rt = rtimeOf(e);
    if (rt && !rule) L.push(`DTSTART;TZID=${tz}:${icsDay(e.date)}T${hm(rt.from)}`, `DTEND;TZID=${tz}:${icsDay(e.end)}T${hm(rt.to || '23:59')}`);
    else if (timed) L.push(`DTSTART;TZID=${tz}:${icsDay(e.date)}T${hm(t.from)}`, `DTEND;TZID=${tz}:${icsDay(t.over ? iso(addDays(parse(e.date), 1)) : e.date)}T${hm(t.over || endOf(t))}`);
    else L.push(`DTSTART;VALUE=DATE:${icsDay(e.date)}`, `DTEND;VALUE=DATE:${icsDay(iso(addDays(parse(isRange(e) ? e.end : e.date), 1)))}`);
    if (rule) {
      L.push(rule);
      if (exdates.length) L.push(timed ? `EXDATE;TZID=${tz}:${exdates.map(d => `${icsDay(d)}T${hm(t.from)}`).join(',')}` : `EXDATE;VALUE=DATE:${exdates.map(icsDay).join(',')}`);
    }
    // Erledigte Aufgaben mit Häkchen im Titel (Kalender kennen kein „erledigt“ für Termine)
    L.push(`SUMMARY:${icsEsc((!rule && e.status === 'done' ? '✓ ' : '') + n.title)}`);
    const det = String(detailsOf(e) || n.text || '').trim();
    if (det) L.push(`DESCRIPTION:${icsEsc(det)}`);
    if (e.loc?.name) L.push(`LOCATION:${icsEsc(e.loc.name)}`, `GEO:${e.loc.lat.toFixed(6)};${e.loc.lon.toFixed(6)}`);
    L.push('END:VEVENT');
  };
  for (const [nid, first] of series) ev(first, `serie-${nid}`, icsRRule(noteById(nid).recur, !!timeOf(first)), ex.get(nid));
  for (const e of single) ev(e, e.id);
  L.push('END:VCALENDAR');
  return { text: L.map(icsFold).join('\r\n') + '\r\n', count };
}
async function icsExportDialog() {
  const fd = await formDialog({
    title: 'Termine als Kalender-Datei speichern',
    body: `<p class="help">${T('Die Datei enthält Termine, Aufgaben und besondere Tage des Profils „{n}“. Wiederholungen kommen als Serie hinein, auch über den Zeitraum hinaus. Tagebuch, Notizen ohne Datum und Fotos sind nicht dabei. Es ist eine einmalige Kopie: Spätere Änderungen hier landen nicht von selbst im anderen Kalender.', { n: esc(S.profile.name) })}</p>
      <fieldset class="field choice">
        <legend class="sr">${T('Zeitraum')}</legend>
        <label><input type="radio" name="span" value="next" checked><span><b>${T('Ab heute, ein Jahr')}</b><small>${T('Gut, um die Planung in einen anderen Kalender zu übernehmen')}</small></span></label>
        <label><input type="radio" name="span" value="both"><span><b>${T('Letztes und nächstes Jahr')}</b><small>${T('Mit allem, was schon war')}</small></span></label>
      </fieldset>`,
    ok: 'Datei speichern',
  });
  if (!fd) return;
  const today = todayIso(), from = fd.get('span') === 'both' ? iso(addDays(parse(today), -365)) : today;
  const { text, count } = icsBuild(from, iso(addDays(parse(today), 365)));
  if (!count) { toast('In diesem Zeitraum gibt es nichts zu speichern.'); return; }
  const name = `haushalt-kalender-${S.profile.name.replace(/[^\wäöüÄÖÜß-]+/g, '_')}-${today}.ics`;
  const blob = new Blob([text], { type: 'text/calendar' });
  const file = new File([blob], name, { type: 'text/calendar' });
  if (navigator.canShare?.({ files: [file] }) && matchMedia('(pointer: coarse)').matches) {
    try { await navigator.share({ files: [file], title: T('Kalender-Datei') }); toast(T('{n} Einträge gespeichert', { n: count })); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  toast(T('{n} Einträge gespeichert', { n: count }));
}

/* ---------- Backup ---------- */

const blobToDataURL = b => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => rej(r.error); r.readAsDataURL(b); });

async function exportDialog() {
  const media = await DB.byProfile('media', S.profile.id);
  const mb = media.reduce((sum, m) => sum + (m.blob?.size || 0), 0) / 1048576;
  const fd = await formDialog({
    title: 'Backup speichern',
    body: `<p class="help">${T('Das Backup enthält nur das Profil „{n}“. Es ist eine Datei, die du an einem sicheren Ort ablegst, zum Beispiel in iCloud Drive.', { n: esc(S.profile.name) })}</p>
      <fieldset class="field choice">
        <label><input type="radio" name="mode" value="all" checked><span><b>${T('Alles')}</b><small>${T('Mit {n} Fotos und Sprachmemos, etwa {mb} MB', { n: media.length, mb: Math.max(0.1, mb * 1.37).toLocaleString(LOC(), { minimumFractionDigits: 1, maximumFractionDigits: 1 }) })}</small></span></label>
        <label><input type="radio" name="mode" value="text"><span><b>${T('Nur Text')}</b><small>${T('Notizen, Daten und Tagebuchtexte, ohne Fotos und Sprachmemos. Klein und schnell.')}</small></span></label>
      </fieldset>
      ${crypto.subtle ? `<fieldset class="field opt enc">
        <label class="check-row"><input type="checkbox" name="encrypt"><span><b>${T('Mit Passwort verschlüsseln')}</b><small>${T('Dann kann die Datei nur öffnen, wer das Passwort kennt. Vergisst du es, lässt sich das Backup nicht mehr wiederherstellen.')}</small></span></label>
        <div class="enc-fields">
          <label class="field"><span>${T('Passwort')}</span><input name="pw" type="password" autocomplete="new-password"></label>
          <label class="field"><span>${T('Passwort wiederholen')}</span><input name="pw2" type="password" autocomplete="new-password"></label>
        </div>
      </fieldset>` : ''}`,
    ok: 'Backup speichern',
    validate: fd => {
      if (!fd.get('encrypt')) return '';
      if ((fd.get('pw') || '').length < 8) return 'Das Passwort braucht mindestens 8 Zeichen.';
      if (fd.get('pw') !== fd.get('pw2')) return 'Die beiden Passwörter sind nicht gleich.';
      return '';
    },
  });
  if (!fd) return;
  const all = fd.get('mode') === 'all';
  await exportBackup(all ? media : [], !all, fd.get('encrypt') ? fd.get('pw') : '');
}

// Verschlüsselte Backup-Datei: gleiches Verfahren wie bei der Online-Sicherung (AES-GCM, Schlüssel per PBKDF2)
async function encryptBackup(blob, pw) {
  const salt = bytesToB64(crypto.getRandomValues(new Uint8Array(16)));
  const key = await deriveKey(pw, salt);
  const ct = await encryptBytes(key, new Uint8Array(await blob.arrayBuffer()));
  return new Blob([JSON.stringify({ app: 'haushalt-kalender', encrypted: true, version: 1, exportedAt: new Date().toISOString(), salt, iter: KDF_ITER, data: bytesToB64(ct) })], { type: 'application/json' });
}

async function exportBackup(media, textOnly = false, pw = '') {
  const p = S.profile;
  const data = {
    app: 'haushalt-kalender', version: 1, exportedAt: new Date().toISOString(),
    profile: { name: p.name, color: p.color },
    ...(p.travel ? { travel: p.travel } : {}),
    ...(p.tpls?.length ? { tpls: p.tpls } : {}),
    ...(textOnly ? { textOnly: true } : {}),
    notes: S.notes, entries: S.entries, diary: [...S.diary.values()],
  };
  const name = `haushalt-backup-${p.name.replace(/[^\wäöüÄÖÜß-]+/g, '_')}-${todayIso()}${pw ? '-verschluesselt' : ''}.json`;
  // Die Datei aus Stücken bauen: mit vielen Fotos wird ein einziger riesiger Text sonst zu groß für den Speicher
  const head = JSON.stringify(data);
  const parts = [head.slice(0, -1), ',"media":['];
  for (let i = 0; i < media.length; i++) {
    const m = media[i];
    parts.push((i ? ',' : '') + JSON.stringify({ ...m, blob: undefined, data: await blobToDataURL(m.blob) }));
  }
  parts.push(']}');
  let blob = new Blob(parts, { type: 'application/json' });
  if (pw) {
    try { blob = await encryptBackup(blob, pw); } catch { toast('Verschlüsseln hat nicht geklappt. Versuch es noch einmal, notfalls mit „Nur Text“.'); return; }
  }
  const file = new File([blob], name, { type: 'application/json' });
  if (navigator.canShare?.({ files: [file] }) && matchMedia('(pointer: coarse)').matches) {
    try { await navigator.share({ files: [file], title: 'Haushalt-Backup' }); await markBackup(); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  await markBackup();
  toast('Backup gespeichert');
}

async function markBackup() {
  S.profile.lastBackupAt = Date.now();
  await DB.put('profiles', S.profile);
  if (S.screen === 'app') renderApp();
}

function backupDue() {
  const p = S.profile;
  if (!p || (!S.notes.length && !S.diary.size)) return false;
  // Mit Konto liegt alles schon auf dem Server
  if (typeof acct === 'function' && acct(p.id)) return false;
  const cs = typeof cloudState === 'function' ? cloudState(p.id) : { on: false };
  if (cs.on) return cs.warn;
  return !p.lastBackupAt || Date.now() - p.lastBackupAt > 30 * 86400000;
}

function validRecur(r) {
  const isDate = x => /^\d{4}-\d{2}-\d{2}$/.test(x);
  if (!r || !['daily', 'weekly', 'monthly', 'yearly'].includes(r.freq) || !isDate(r.start)) return null;
  return {
    freq: r.freq, interval: readInterval(r.interval),
    ...(r.freq === 'monthly' && MON_KINDS.includes(r.mon) ? { mon: r.mon } : {}),
    days: Array.isArray(r.days) ? r.days.map(Number).filter(d => d >= 0 && d <= 6) : [],
    start: r.start, anchor: isDate(r.anchor) ? r.anchor : r.start, until: isDate(r.until) ? r.until : null,
    skips: Array.isArray(r.skips) ? r.skips.filter(isDate) : [],
    ...(validTime(r.time) ? { time: validTime(r.time) } : {}),
  };
}

async function importBackup(file) {
  let data;
  try { data = JSON.parse(await file.text()); } catch { toast('Diese Datei ist kein Backup der Haushalt-App.'); return; }
  if (data?.app === 'haushalt-kalender' && data.encrypted === true && typeof data.data === 'string') {
    const enc = data;
    if (!crypto.subtle) { toast('Dieses Backup ist verschlüsselt. Öffne die App über https, um es wiederherzustellen.'); return; }
    const fd = await formDialog({
      title: 'Backup ist verschlüsselt',
      body: `<p class="help">${T('Gib das Passwort ein, das du beim Speichern des Backups gewählt hast.')}</p><label class="field"><span>${T('Passwort')}</span><input name="pw" type="password" autocomplete="current-password" required></label>`,
      ok: 'Entschlüsseln',
      validate: async fd => {
        $('.m-form .m-error').textContent = T('Wird entschlüsselt …');
        try {
          const key = await deriveKey(fd.get('pw'), enc.salt, enc.iter || KDF_ITER);
          data = JSON.parse(new TextDecoder().decode(await decryptBytes(key, b64ToBytes(enc.data))));
          return '';
        } catch { return 'Das Passwort stimmt nicht.'; }
      },
    });
    if (!fd) return;
  }
  if (data?.app !== 'haushalt-kalender' || !Array.isArray(data.notes) || !Array.isArray(data.entries)) { toast('Diese Datei ist kein Backup der Haushalt-App.'); return; }
  const p = S.profile;
  const when = data.exportedAt ? new Date(data.exportedAt).toLocaleDateString(LOC()) : T('unbekannt');
  // Ein Backup „Nur Text“ enthält keine Fotos und Sprachmemos: Die vorhandenen bleiben dann erhalten
  const keepMedia = data.textOnly === true || !(data.media || []).length;
  const sharedNow = (typeof acct === 'function' && acct(p.id)) ? new Set([...S.notes, ...S.entries].map(x => x.share?.id || x.shared?.id || (typeof x.shared === 'string' ? x.shared : null)).filter(Boolean)).size : 0;
  const ok = await confirmDialog({
    title: 'Backup wiederherstellen?',
    text: T(keepMedia ? 'Backup vom {d} mit {c} Notizen. Alle aktuellen Daten von „{n}“ werden dadurch ersetzt, deine Fotos und Sprachmemos bleiben erhalten. Direkt danach kannst du das noch rückgängig machen.' : 'Backup vom {d} mit {c} Notizen. Alle aktuellen Daten von „{n}“ werden dadurch ersetzt. Direkt danach kannst du das noch rückgängig machen.', { d: when, c: data.notes.length, n: p.name })
      + (sharedNow ? ' ' + (sharedNow === 1 ? T('Achtung: Ein geteilter Termin wird dabei für die anderen abgesagt oder verlassen.') : T('Achtung: {n} geteilte Termine werden dabei für die anderen abgesagt oder verlassen.', { n: sharedNow })) : ''),
    ok: 'Daten ersetzen',
  });
  if (!ok) return;
  const noteMap = new Map();
  const notes = data.notes.map(n => { const id = uid(); noteMap.set(n.id, id); return { id, profileId: p.id, title: cutStr(n.title || 'Ohne Namen', 60), color: COLORS.some(c => c[0] === n.color) ? n.color : nextColor(), recur: validRecur(n.recur), recurPast: (Array.isArray(n.recurPast) ? n.recurPast.map(validRecur).filter(Boolean) : []), ...(n.pause === true ? { pause: true } : {}), ...(TYPES.includes(n.type) ? { type: n.type } : {}), ...(typeof n.text === 'string' && n.text.trim() ? { text: n.text.slice(0, DETAILS_MAX) } : {}), ...(Number.isInteger(n.born) && n.born >= 1900 && n.born <= new Date().getFullYear() ? { born: n.born } : {}), ...(validLink(n.link) ? { link: validLink(n.link) } : {}), ...(typeof validWho === 'function' && validWho(n.who) ? { who: validWho(n.who) } : {}), ...(typeof n.tpl === 'string' ? { tpl: n.tpl.slice(0, 80) } : {}), createdAt: n.createdAt || Date.now() }; });
  const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s);
  const entries = data.entries.filter(e => noteMap.has(e.noteId) && isDate(e.date)).map(e => ({ id: uid(), profileId: p.id, noteId: noteMap.get(e.noteId), date: e.date, ...(isDate(e.end) && e.end > e.date ? { end: e.end } : {}), ...(validLoc(e.loc) ? { loc: validLoc(e.loc) } : {}), ...(!(isDate(e.end) && e.end > e.date) && validTime(e.time) ? { time: validTime(e.time), timeAt: e.timeAt || Date.now() } : {}), ...(isDate(e.end) && rtimeOf(e) ? { rtime: rtimeOf(e) } : {}), status: e.status === 'planned' ? 'planned' : 'done', ...(e.occ === true ? { occ: true } : {}), ...(typeof e.movedFrom === 'string' && isDate(e.movedFrom) ? { movedFrom: e.movedFrom } : {}), ...(typeof e.details === 'string' && e.details.trim() ? { details: e.details.slice(0, DETAILS_MAX), detailsAt: e.detailsAt || Date.now() } : {}), createdAt: e.createdAt || Date.now() }));
  const diary = (data.diary || []).filter(d => isDate(d.date)).map(d => ({ id: `${p.id}|${d.date}`, profileId: p.id, date: d.date, text: String(d.text || ''), ...(validLoc(d.loc) ? { loc: validLoc(d.loc) } : {}), mediaCount: 0, updatedAt: Date.now(), textAt: Date.now(), locAt: Date.now() }));
  const diaryMap = new Map(diary.map(d => [d.date, d]));
  const media = [];
  let unread = 0;
  for (const m of data.media || []) {
    if (!isDate(m.date) || typeof m.data !== 'string' || !m.data.startsWith('data:')) continue;
    let blob;
    try { blob = await (await fetch(m.data)).blob(); } catch { unread++; continue; }
    media.push({ id: uid(), profileId: p.id, date: m.date, type: m.type === 'audio' ? 'audio' : 'photo', blob, mime: blob.type, duration: m.duration || 0, createdAt: m.createdAt || Date.now() });
    if (!diaryMap.has(m.date)) { const d = { id: `${p.id}|${m.date}`, profileId: p.id, date: m.date, text: '', mediaCount: 0, updatedAt: Date.now() }; diary.push(d); diaryMap.set(m.date, d); }
    diaryMap.get(m.date).mediaCount++;
  }
  if (keepMedia) {
    for (const m of await DB.byProfile('media', p.id)) {
      media.push(m);
      if (!diaryMap.has(m.date)) { const d = { id: `${p.id}|${m.date}`, profileId: p.id, date: m.date, text: '', mediaCount: 0, updatedAt: Date.now() }; diary.push(d); diaryMap.set(m.date, d); }
      diaryMap.get(m.date).mediaCount++;
    }
  }
  const before = await DB.snapshotProfile(p.id);
  const travelBefore = p.travel;
  const travelIn = data.travel || data.profile?.travel;
  try {
    await DB.replaceProfileData(p.id, { notes, entries, diary, media });
    // Eingetragene Länder werden zusammengeführt, nicht ersetzt: So geht keins verloren
    if (travelIn) { p.travel = mergeTravel(p.travel, travelIn); await DB.put('profiles', p); }
    // Vorlagen ebenso: zusammenführen, keine geht verloren
    const tplsIn = data.tpls || data.profile?.tpls;
    if (Array.isArray(tplsIn) && tplsIn.length) { p.tpls = mergeTpls(p.tpls, tplsIn); await DB.put('profiles', p); }
  } catch (err) {
    toast(err?.name === 'QuotaExceededError'
      ? 'Wiederherstellen abgebrochen: Der Speicher reicht nicht. Deine bisherigen Daten sind unverändert.'
      : 'Wiederherstellen abgebrochen. Deine bisherigen Daten sind unverändert.');
    return;
  }
  await loadProfileData();
  render();
  toast(T('Backup wiederhergestellt') + (unread ? '. ' + (unread === 1 ? T('Ein Foto oder Sprachmemo ließ sich nicht laden.') : T('{n} Fotos oder Sprachmemos ließen sich nicht laden.', { n: unread })) : ''), async () => {
    await DB.replaceProfileData(p.id, before);
    // Rückgängig als neue Änderung speichern, damit es auch auf dem anderen Gerät ankommt
    if (travelIn) {
      const now = Date.now(), t = mergeTravel(p.travel, null);
      for (const m of ['c', 'k']) for (const iso of Object.keys(t[m])) {
        const old = travelBefore?.[m]?.[iso];
        if (!old || old.v !== t[m][iso].v || old.at !== t[m][iso].at) t[m][iso] = { v: !!old?.v, at: now, ...(old?.x ? { x: true } : {}) };
      }
      p.travel = t;
      await DB.put('profiles', p);
    }
    await loadProfileData();
    render();
  });
}

/* ---------- Kalender übernehmen (.ics von Google, Apple, Outlook) ---------- */
// Die Datei wird nur hier auf dem Gerät gelesen. Es gibt keine Verbindung zu Google oder Apple.

const ICS_PAST_DAYS = 365;   // Serien: vergangene Termine höchstens ein Jahr zurück
const ICS_AHEAD_DAYS = 366;  // Serien, die die App nicht kennt (z. B. jährlich): einzelne Termine ein Jahr voraus
const ICS_WD = { MO: 0, TU: 1, WE: 2, TH: 3, FR: 4, SA: 5, SU: 6 };
const GOOGLE_EXPORT_URL = 'https://calendar.google.com/calendar/u/0/r/settings/export';

function icsGuide() {
  openModal(`
    <header class="page-head">
      <button class="page-back" data-action="close-modal">${ICON.left}<span>${T('Zurück')}</span></button>
      <h2 id="page-title">${T('Kalender übernehmen')}</h2>
    </header>
    <div class="menu ics-guide">
      <p class="help">${T('Du lädst deinen bisherigen Kalender als Datei herunter und wählst sie hier aus. Die Datei wird nur auf diesem Gerät gelesen: Google und Apple bekommen dabei nichts aus dieser App.')}</p>
      <section class="ssec">
        <h3>Google Kalender</h3>
        <ol>
          <li>${T('Am Computer die Export-Seite von Google öffnen:')} <a href="${GOOGLE_EXPORT_URL}" target="_blank" rel="noopener noreferrer">${T('Export-Seite öffnen')}</a></li>
          <li>${T('Auf „Exportieren“ klicken. Google speichert eine ZIP-Datei.')}</li>
          <li>${T('Diese ZIP-Datei unten auswählen. Auspacken musst du sie nicht.')}</li>
        </ol>
      </section>
      <section class="ssec">
        <h3>Apple Kalender</h3>
        <ol>
          <li>${T('Am Mac die App „Kalender“ öffnen und links den Kalender anklicken.')}</li>
          <li>${T('Oben im Menü „Ablage“ → „Exportieren“ → „Exportieren …“ wählen.')}</li>
          <li>${T('Die .ics-Datei unten auswählen, auf dem iPhone zum Beispiel über iCloud Drive oder AirDrop.')}</li>
        </ol>
      </section>
      <p class="help">${T('Andere Kalender wie Outlook gehen auch, wenn sie eine .ics-Datei exportieren.')}</p>
      <p class="help">${T('Vergangene Termine kommen als erledigt, kommende als geplant. Übliche Wiederholungen bleiben Wiederholungen. Andere, etwa „jeden 2. Dienstag“, kommen als einzelne Termine für das nächste Jahr. Ein Ort steht danach in den Details. Was schon da ist, wird nicht doppelt eingetragen.')}</p>
      <button class="btn primary block" data-action="ics-pick">${T('Datei auswählen')}</button>
    </div>`, { page: true });
}

// Google liefert eine ZIP-Datei mit einer .ics je Kalender
async function icsUnzip(buf) {
  const v = new DataView(buf), u8 = new Uint8Array(buf), out = [];
  let eocd = -1;
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 66000); i--) if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) return out;
  let p = v.getUint32(eocd + 16, true);
  const count = v.getUint16(eocd + 10, true);
  for (let k = 0; k < count && p + 46 <= u8.length && v.getUint32(p, true) === 0x02014b50; k++) {
    const method = v.getUint16(p + 10, true), size = v.getUint32(p + 20, true);
    const nlen = v.getUint16(p + 28, true), xlen = v.getUint16(p + 30, true), clen = v.getUint16(p + 32, true);
    const off = v.getUint32(p + 42, true);
    const name = new TextDecoder().decode(u8.subarray(p + 46, p + 46 + nlen));
    p += 46 + nlen + xlen + clen;
    if (!/\.ics$/i.test(name) || off + 30 > u8.length) continue;
    const start = off + 30 + v.getUint16(off + 26, true) + v.getUint16(off + 28, true);
    const data = u8.subarray(start, start + size);
    try {
      const text = method === 0 ? new TextDecoder().decode(data)
        : method === 8 ? await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).text() : null;
      if (text) out.push({ name: name.split('/').pop().replace(/\.ics$/i, ''), text });
    } catch { /* beschädigter Eintrag: überspringen */ }
  }
  return out;
}

const icsText = s => s.replace(/\\([nN,;\\])/g, (_, c) => (c === 'n' || c === 'N' ? '\n' : c)).trim();

// Abstand einer Zeitzone zu UTC in ms; null, wenn der Browser sie nicht kennt (z. B. Windows-Namen aus Outlook)
function icsTzOffset(ms, tz) {
  try {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' })
      .formatToParts(new Date(ms)).map(x => [x.type, x.value]));
    return Date.UTC(+p.year, p.month - 1, +p.day, +p.hour % 24, +p.minute) - ms;
  } catch { return null; }
}

// Zeitzonen, die in der Datei selbst beschrieben sind (VTIMEZONE; Outlook schreibt eigene Namen) → { Name: ms => Abstand zu UTC }
function icsZones(lines) {
  const out = {};
  let id = null, obs = [], o = null;
  const off = v => { const m = /^([+-])(\d{2})(\d{2})/.exec(v); return m ? (m[1] === '-' ? -1 : 1) * (m[2] * 60 + +m[3]) * 60000 : 0; };
  for (const l of lines) {
    const i = l.indexOf(':'), k = l.slice(0, i).split(';')[0].toUpperCase(), v = l.slice(i + 1).trim();
    if (k === 'BEGIN' && v === 'VTIMEZONE') { id = ''; obs = []; }
    else if (id === null) continue;
    else if (k === 'TZID') id = v.replace(/^"|"$/g, '');
    else if (k === 'BEGIN') o = { to: 0, at: 0, rule: null };
    else if (k === 'TZOFFSETTO' && o) o.to = off(v);
    else if (k === 'DTSTART' && o) { const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})/.exec(v); if (m) { o.at = Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5]); o.day = (m[4] * 60 + +m[5]) * 60000; } }
    else if (k === 'RRULE' && o) { const r = icsRuleParts(v), m = /^([+-]?\d)([A-Z]{2})$/.exec(r.BYDAY || ''); if (r.BYMONTH && m) o.rule = { m: r.BYMONTH - 1, n: +m[1], wd: ICS_WD[m[2]] }; }
    else if (k === 'END' && v === 'VTIMEZONE') {
      const list = obs;
      if (id && list.length) out[id] = ms => {
        let best = null, at = -Infinity;
        const y = new Date(ms).getUTCFullYear();
        for (const x of list) {
          const starts = !x.rule ? [x.at] : [y - 1, y].map(yy => {
            const { m, n, wd } = x.rule;
            if (n > 0) { const f = new Date(Date.UTC(yy, m, 1)); return Date.UTC(yy, m, 1 + (wd - wdIdxU(f) + 7) % 7 + (n - 1) * 7) + (x.day || 0); }
            const e = new Date(Date.UTC(yy, m + 1, 0));
            return Date.UTC(yy, m, e.getUTCDate() - (wdIdxU(e) - wd + 7) % 7 + (n + 1) * 7) + (x.day || 0);
          });
          for (const st of starts) if (st <= ms && st > at) { at = st; best = x; }
        }
        return (best || list[0]).to;
      };
      id = null;
    } else if (k === 'END' && o) { obs.push(o); o = null; }
  }
  return out;
}
const wdIdxU = d => (d.getUTCDay() + 6) % 7;

// → { date: 'JJJJ-MM-TT', time: 'HH:MM' oder null } in der Zeit dieses Geräts; raw = Tag, wie er in der Datei steht
function icsDate(val, params = {}, zones = {}) {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})\d{0,2}(Z)?)?$/.exec(String(val).trim());
  if (!m) return null;
  const [, y, mo, d, h, mi, z] = m, raw = `${y}-${mo}-${d}`;
  if (h === undefined || params.VALUE === 'DATE') return { date: raw, time: null, raw };
  let ms = Date.UTC(+y, mo - 1, +d, +h, +mi);
  if (!z) {
    let off = params.TZID ? icsTzOffset(ms, params.TZID) : null;
    if (off !== null) off = icsTzOffset(ms - off, params.TZID);
    else if (zones[params.TZID]) off = zones[params.TZID](ms);
    // Ohne (bekannte) Zeitzone: Uhrzeit so übernehmen, wie sie dasteht
    if (off === null) return { date: raw, time: `${h}:${mi}`, raw };
    ms -= off;
  }
  const t = new Date(ms);
  return { date: iso(t), time: `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`, raw };
}

// Dauer statt Ende (DURATION:PT1H30M, P3D): Beginn + Dauer
function icsPlus(st, val) {
  const m = /^\+?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:\d+S)?)?$/.exec(String(val).trim().toUpperCase());
  if (!m || !st) return null;
  const days = (m[1] || 0) * 7 + +(m[2] || 0), min = (m[3] || 0) * 60 + +(m[4] || 0);
  if (!st.time) return { date: iso(addDays(parse(st.date), days)), time: null };
  const d = addDays(parse(st.date), days), all = minOf(st.time) + min;
  return { date: iso(addDays(d, Math.floor(all / 1440))), time: fromMin(all % 1440) };
}

function parseIcs(text, fallbackName) {
  const cal = { name: '', events: [] };
  let ev = null, depth = 0;
  const lines = text.replace(/\r\n?/g, '\n').replace(/\n[ \t]/g, '').split('\n');
  const zones = icsZones(lines);
  for (const line of lines) {
    // Werte in Anführungszeichen dürfen Doppelpunkt und Strichpunkt enthalten (Outlook: TZID="(UTC+01:00) Amsterdam, Berlin")
    const m = /^([A-Za-z0-9-]+)((?:;[^=;:]+=(?:"[^"]*"|[^;:"]*))*)\s*:(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1].toUpperCase(), val = m[3], params = {};
    for (const x of m[2].matchAll(/;([^=;:]+)=("[^"]*"|[^;:"]*)/g)) params[x[1].toUpperCase()] = x[2].replace(/^"|"$/g, '');
    if (key === 'BEGIN') { if (!ev && val.toUpperCase() === 'VEVENT') { ev = { exdates: [], rdates: [] }; depth = 0; } else if (ev) depth++; continue; }
    if (key === 'END') { if (ev) { if (depth) depth--; else if (val.toUpperCase() === 'VEVENT') { if (!ev.end && ev.dur) ev.end = icsPlus(ev.start, ev.dur); cal.events.push(ev); ev = null; } } continue; }
    if (!ev) { if (key === 'X-WR-CALNAME') cal.name = icsText(val); continue; }
    if (depth) continue;   // Erinnerungen (VALARM) im Termin
    if (key === 'SUMMARY') ev.title = icsText(val);
    else if (key === 'DESCRIPTION') ev.desc = icsText(val);
    else if (key === 'LOCATION') ev.loc = icsText(val);
    else if (key === 'UID') ev.uid = val.trim();
    else if (key === 'STATUS') ev.status = val.trim().toUpperCase();
    else if (key === 'RRULE') ev.rrule = val.trim();
    else if (key === 'DTSTART') ev.start = icsDate(val, params, zones);
    else if (key === 'DTEND') ev.end = icsDate(val, params, zones);
    else if (key === 'DURATION') ev.dur = val;
    else if (key === 'RECURRENCE-ID') ev.recId = icsDate(val, params, zones);
    else if (key === 'EXDATE' || key === 'RDATE') val.split(',').forEach(x => { const d = icsDate(x.split('/')[0], params, zones); if (d) ev[key === 'EXDATE' ? 'exdates' : 'rdates'].push(d.date); });
  }
  cal.name = cal.name || fallbackName || T('Kalender');
  return cal;
}

const icsRuleParts = rrule => Object.fromEntries(rrule.split(';').map(x => x.split('=')).filter(x => x[0]).map(([k, v]) => [k.toUpperCase(), (v || '').toUpperCase()]));

// RRULE → Wiederholung der App, oder null, wenn die App sie so nicht kennt
function icsRule(rrule, ev) {
  const start = ev.start.raw, shift = dayDiff(ev.start.date, ev.start.raw);
  const r = icsRuleParts(rrule);
  const freq = { DAILY: 'daily', WEEKLY: 'weekly', MONTHLY: 'monthly', YEARLY: 'yearly' }[r.FREQ];
  const interval = Number(r.INTERVAL || 1);
  // „Am 31., in kurzen Monaten am letzten Tag“: so schreibt der eigene Export Tage über 28 (BYMONTHDAY=28,…,31;BYSETPOS=-1)
  const md = String(r.BYMONTHDAY || '').split(',').map(Number);
  const lastDay = r.BYSETPOS === '-1' && (freq === 'monthly' || freq === 'yearly') && md.length > 1 && md.every((x, i) => x === 28 + i) ? md[md.length - 1] : 0;
  // „Jeden 2. Dienstag“ (BYDAY=2TU oder BYDAY=TU;BYSETPOS=2), „letzter Freitag“ und „letzter Tag im Monat“
  const wdm = freq === 'monthly' && !r.BYMONTHDAY && !r.BYMONTH && /^([+-]?\d)?(MO|TU|WE|TH|FR|SA|SU)$/.exec(r.BYDAY || '');
  const pos = wdm && (wdm[1] && !r.BYSETPOS ? Number(wdm[1]) : !wdm[1] && r.BYSETPOS ? Number(r.BYSETPOS) : 0);
  const mon = freq !== 'monthly' ? null : pos ? (pos === -1 ? 'lastwd' : pos >= 1 && pos <= 4 ? 'nth' : null) : r.BYMONTHDAY === '-1' && !r.BYDAY && !r.BYSETPOS && !r.BYMONTH ? 'last' : null;
  if (mon) {
    const st = parse(start), rule = { freq, interval, days: [], start, anchor: start, mon, until: icsUntil(r, ev), skips: [] };
    if (!(Number.isInteger(interval) && interval >= 1 && interval <= MAX_INTERVAL) || shift || r.BYYEARDAY || r.BYWEEKNO || (pos && ICS_WD[wdm[2]] !== wdIdx(st)) || (pos > 0 && Math.ceil(st.getDate() / 7) !== pos) || !occursRaw({ ...rule, until: null }, start)) return null;
    if (r.COUNT) icsCountUntil(rule, d => occursRaw(rule, d), Number(r.COUNT));
    return rule;
  }
  const sameMonth = r.BYMONTH && freq === 'yearly' && Number(r.BYMONTH) === Number(start.slice(5, 7));
  if (!freq || !(Number.isInteger(interval) && interval >= 1 && interval <= MAX_INTERVAL) || (r.BYSETPOS && !lastDay) || (r.BYMONTH && !sameMonth) || r.BYYEARDAY || r.BYWEEKNO) return null;
  let days = [];
  if (r.BYDAY) {
    const codes = r.BYDAY.split(',');
    if (freq !== 'weekly' || codes.some(c => !(c in ICS_WD))) return null;
    days = codes.map(c => ICS_WD[c]);
  } else if (freq === 'weekly') days = [wdIdx(parse(start))];
  if (r.BYMONTHDAY && !lastDay && ((freq !== 'monthly' && freq !== 'yearly') || Number(r.BYMONTHDAY) !== Number(start.slice(8)))) return null;
  // Beginnt die Serie in einem kurzen Monat, zurück zum letzten Monat im selben Takt, der den Tag hat
  let anchor = start;
  if (lastDay) {
    const st = parse(start), step = interval * (freq === 'yearly' ? 12 : 1);
    for (let i = 0; i < 48; i++) {
      const y = st.getFullYear(), m = st.getMonth() - i * step, last = new Date(y, m + 1, 0).getDate();
      if (last >= lastDay) { anchor = iso(new Date(y, m, lastDay)); break; }
    }
  }
  // Andere Zeitzone: Hier fällt der Termin auf den Tag davor oder danach, die Wochentage wandern mit
  if (shift && (freq === 'monthly' || freq === 'yearly' || (days.length > 1 && interval > 1))) return null;
  days = days.map(d => (d + shift + 7) % 7);
  const rule = { freq, interval, days, start: ev.start.date, anchor: shift ? ev.start.date : anchor, until: icsUntil(r, ev), skips: [] };
  if (r.COUNT) icsCountUntil(rule, d => occursRaw(rule, d), Number(r.COUNT));
  return rule;
}

function icsCountUntil(rule, hit, count) {
  // Reicht die Serie über zehn Jahre hinaus, gilt sie als unbegrenzt (sonst rechnet eine präparierte Datei ewig)
  const end = addDays(new Date(), 3653);
  let d = parse(rule.start);
  if (rule.start < '1900') return;
  for (; d < end && count > 0; d = addDays(d, 1)) if (hit(iso(d)) && --count === 0) rule.until = iso(d);
}

// Letzter Tag der Serie in der Zeit dieses Geräts. Endet sie vor der Uhrzeit des Termins, zählt der Tag nicht mehr mit.
function icsUntil(r, ev) {
  const u = r.UNTIL && icsDate(r.UNTIL);
  if (!u) return null;
  if (!ev.start.time) return u.raw;
  return u.time && u.time < ev.start.time ? iso(addDays(parse(u.date), -1)) : u.date;
}

// Prüft für einen Tag (in der Zeitzone der Datei), ob die Serie ihn trifft; null, wenn die Regel unbekannt ist
function icsHit(r, start) {
  const st = parse(start), int = Number(r.INTERVAL || 1) || 1, F = r.FREQ;
  if (!['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'].includes(F) || r.BYYEARDAY || r.BYWEEKNO || /,/.test(`${r.BYHOUR || ''}${r.BYMINUTE || ''}`)) return null;
  const nums = v => (v ? v.split(',').map(Number) : null);
  const months = nums(r.BYMONTH), mdays = nums(r.BYMONTHDAY), pos = nums(r.BYSETPOS);
  const byday = r.BYDAY ? r.BYDAY.split(',').map(c => { const m = /^([+-]?\d+)?(MO|TU|WE|TH|FR|SA|SU)$/.exec(c); return m && { n: Number(m[1] || 0), wd: ICS_WD[m[2]] }; }) : null;
  if (byday?.includes(null) || [months, mdays, pos].some(l => l?.some(x => !Number.isInteger(x)))) return null;
  const match = d => {
    const y = d.getFullYear(), m = d.getMonth(), dom = d.getDate(), last = new Date(y, m + 1, 0).getDate();
    if (months && !months.includes(m + 1)) return false;
    if (mdays && !mdays.some(x => (x > 0 ? dom === x : dom === last + 1 + x))) return false;
    if (byday && !byday.some(({ n, wd }) => {
      if (wdIdx(d) !== wd) return false;
      if (!n || F === 'DAILY' || F === 'WEEKLY') return true;
      const inYear = F === 'YEARLY' && !months, i = inYear ? dayDiff(iso(d), `${y}-01-01`) + 1 : dom, len = inYear ? dayDiff(`${y}-12-31`, `${y}-01-01`) + 1 : last;
      return n > 0 ? Math.ceil(i / 7) === n : Math.ceil((len - i + 1) / 7) === -n;
    })) return false;
    if (mdays || byday || F === 'DAILY') return true;
    if (F === 'WEEKLY') return wdIdx(d) === wdIdx(st);
    return dom === st.getDate() && (F === 'MONTHLY' || !!months || m === st.getMonth());
  };
  const period = d => (F === 'DAILY' ? dayDiff(iso(d), start) : F === 'WEEKLY' ? Math.round((startOfWeek(d) - startOfWeek(st)) / (7 * 864e5))
    : F === 'MONTHLY' ? (d.getFullYear() - st.getFullYear()) * 12 + d.getMonth() - st.getMonth() : d.getFullYear() - st.getFullYear());
  const sets = new Map();
  const nth = (d, p) => {
    if (!sets.has(p)) {
      const a = F === 'WEEKLY' ? startOfWeek(d) : F === 'MONTHLY' ? new Date(d.getFullYear(), d.getMonth(), 1) : F === 'YEARLY' ? new Date(d.getFullYear(), 0, 1) : d, l = [];
      for (let x = a; period(x) === p; x = addDays(x, 1)) if (match(x)) l.push(iso(x));
      sets.set(p, l);
    }
    const l = sets.get(p), i = l.indexOf(iso(d));
    return pos.some(x => (x > 0 ? i === x - 1 : i === l.length + x));
  };
  return ds => {
    if (ds === start) return true;
    const d = parse(ds), p = period(d);
    return p % int === 0 && match(d) && (!pos || nth(d, p));
  };
}

// Serien, die die App nicht als Wiederholung kennt (werktags, alle 6 Wochen, „jeden 2. Dienstag“ …): als einzelne Tage, sonst null
function icsExpand(rrule, ev, from, to) {
  const r = icsRuleParts(rrule), start = ev.start.raw, shift = dayDiff(ev.start.date, start), hit = icsHit(r, start);
  if (!hit) return null;
  const move = (ds, n) => (n ? iso(addDays(parse(ds), n)) : ds);
  const rule = { start, until: null };
  const u = icsUntil(r, ev);
  if (u) rule.until = move(u, -shift);
  if (r.COUNT) icsCountUntil(rule, hit, Number(r.COUNT));
  const out = [], a = move(from, -shift), z = move(to, -shift);
  for (let d = parse(start > a ? start : a); iso(d) <= z && (!rule.until || iso(d) <= rule.until); d = addDays(d, 1)) if (hit(iso(d))) out.push(move(iso(d), shift));
  return out;
}

// Termine eines Kalenders → Liste zum Eintragen (noch nichts gespeichert)
function icsItems(cal) {
  const today = todayIso();
  const from = iso(addDays(parse(today), -ICS_PAST_DAYS)), to = iso(addDays(parse(today), ICS_AHEAD_DAYS));
  // Einzeln geänderte Termine einer Serie ersetzen den Serientermin an ihrem ursprünglichen Tag
  const moved = new Map();
  for (const ev of cal.events) if (ev.recId && ev.uid) moved.set(ev.uid, [...(moved.get(ev.uid) || []), ev.recId.date]);
  const items = [];
  for (const ev of cal.events) {
    if (!ev.start || ev.status === 'CANCELLED') continue;
    const title = cutStr(ev.title || T('Ohne Titel'), 60);
    const details = cutStr([ev.desc, ev.loc && T('Ort: {o}', { o: ev.loc })].filter(Boolean).join('\n\n'), DETAILS_MAX);
    const time = ev.start.time ? validTime({ from: ev.start.time, to: ev.end?.date === ev.start.date ? ev.end.time : null }) : null;
    // Ganztägig: DTEND ist der Tag nach dem letzten Tag
    let end = null;
    if (!ev.start.time && ev.end && !ev.end.time) { const last = iso(addDays(parse(ev.end.date), -1)); if (last > ev.start.date) end = last; }
    const base = { title, time, details };
    const len = d => iso(addDays(parse(d), dayDiff(end, ev.start.date)));
    // Mit Uhrzeit über Mitternacht oder mehrere Tage
    let rtime = null, over = null;
    if (ev.start.time && ev.end?.time && ev.end.date > ev.start.date) {
      const next = ev.end.date === iso(addDays(parse(ev.start.date), 1));
      if (ev.end.time === '00:00' && next) base.time = validTime({ from: ev.start.time, to: '23:59' });
      else { end = ev.end.date; rtime = { from: ev.start.time, to: ev.end.time }; if (next) over = validTime({ from: ev.start.time, to: null, over: ev.end.time }); }
    }
    const one = date => ({ ...base, date, end: end ? len(date) : null, ...(rtime ? { rtime, time: null } : {}) });
    const skips = new Set([...ev.exdates, ...(moved.get(ev.uid) || [])]);
    const extra = ev.recId ? [] : ev.rdates.filter(d => d >= from && d <= to);
    if (ev.rrule && !ev.recId) {
      const rule = (!end || over?.over) && icsRule(ev.rrule, ev);
      if (rule) { items.push({ ...base, ...(over ? { time: over } : {}), rule, skips }, ...extra.map(one)); continue; }
      const dates = icsExpand(ev.rrule, ev, from, to);
      if (dates) { [...new Set([...dates, ...extra])].filter(d => !skips.has(d)).forEach(date => items.push(one(date))); continue; }
      items.push({ ...one(ev.start.date), cut: true });
      continue;
    }
    [...new Set([ev.start.date, ...extra])].filter(d => !skips.has(d) || ev.recId).forEach(date => items.push(one(date)));
  }
  return items;
}

// „24 Termine · davon 1 Wiederholung“ (eine Wiederholung zählt als ein Eintrag der Liste)
function icsCount(items) {
  const c = items.length, r = items.filter(x => x.rule).length;
  return [c === 1 ? T('1 Termin') : T('{c} Termine', { c }), r ? (r === 1 ? T('davon 1 Wiederholung') : T('davon {r} Wiederholungen', { r })) : ''].filter(Boolean).join(' · ');
}

async function importIcsFile(file) {
  let cals = [];
  try {
    const buf = await file.arrayBuffer();
    const head = new Uint8Array(buf.slice(0, 2));
    const parts = head[0] === 0x50 && head[1] === 0x4b ? await icsUnzip(buf) : [{ name: file.name.replace(/\.ics$/i, ''), text: new TextDecoder().decode(buf) }];
    cals = parts.map(x => parseIcs(x.text, x.name)).filter(c => c.events.length);
  } catch { cals = []; }
  if (!cals.length) { toast(T('In dieser Datei stehen keine Termine. Wähle die .ics- oder ZIP-Datei aus dem Export.')); return; }
  const sets = cals.map(c => ({ name: c.name, items: icsItems(c) })).filter(s => s.items.length);
  if (!sets.length) { toast(T('In dieser Datei stehen keine Termine. Wähle die .ics- oder ZIP-Datei aus dem Export.')); return; }
  const fd = await formDialog({
    title: 'Kalender übernehmen',
    body: `<p class="m-text">${T('Welche Kalender sollen in „{n}“ übernommen werden?', { n: esc(S.profile.name) })}</p>
      ${sets.map((s, i) => `<label class="check-row"><input type="checkbox" name="cal" value="${i}" checked><span><b>${esc(s.name)}</b><small>${icsCount(s.items)}</small></span></label>`).join('')}
      <p class="help">${T('Vergangene Termine kommen als erledigt, kommende als geplant. Danach kannst du alles rückgängig machen.')}</p>`,
    ok: 'Übernehmen',
    validate: f => (f.getAll('cal').length ? '' : 'Wähle mindestens einen Kalender.'),
  });
  if (!fd) return;
  const items = fd.getAll('cal').flatMap(i => sets[i].items);
  const cut = items.filter(x => x.cut).length;
  const made = await applyIcs(items);
  refreshAll();
  const msg = [
    made.entries.length === 1 ? T('1 Termin übernommen') : T('{e} Termine übernommen', { e: made.entries.length }),
    made.series ? (made.series === 1 ? T('1 Wiederholung') : T('{s} Wiederholungen', { s: made.series })) : '',
    made.dup ? T('{d} schon vorhanden', { d: made.dup }) : '',
    cut ? T(cut === 1 ? 'Eine Wiederholung kennt die App nicht, davon steht nur der erste Termin drin' : '{n} Wiederholungen kennt die App nicht, davon steht nur der erste Termin drin', { n: cut }) : '',
  ].filter(Boolean).join(' · ');
  toast(msg, async () => {
    for (const e of made.entries) await DB.del('entries', e.id);
    for (const n of made.notes) await DB.del('notes', n.id);
    const gone = new Set([...made.entries, ...made.notes].map(x => x.id));
    S.entries = S.entries.filter(e => !gone.has(e.id));
    S.notes = S.notes.filter(n => !gone.has(n.id));
    refreshAll();
  });
}

async function applyIcs(items) {
  const today = todayIso(), past = iso(addDays(parse(today), -ICS_PAST_DAYS)), ahead = iso(addDays(parse(today), ICS_AHEAD_DAYS));
  const made = { notes: [], entries: [], series: 0, dup: 0 };
  // Gleicher Titel = dieselbe Notiz, auch eine schon vorhandene
  const byTitle = new Map(S.notes.map(n => [n.title.toLowerCase(), n]));
  const noteFor = async title => {
    let n = byTitle.get(title.toLowerCase());
    if (!n) { n = await createNote(title, nextColor()); byTitle.set(title.toLowerCase(), n); made.notes.push(n); }
    return n;
  };
  const addOne = async (n, date, end, time, details, rtime = null) => {
    if (clashOf(n.id, date, end, time) || (!end && virtualFor(n, date))) { made.dup++; return; }
    const e = { id: uid(), profileId: S.profile.id, noteId: n.id, date, status: !end && date < today ? 'done' : 'planned', createdAt: Date.now() };
    if (end) { e.end = end; if (rtime) e.rtime = rtime; }
    else if (time) { e.time = time; e.timeAt = Date.now(); }
    if (details) { e.details = details; e.detailsAt = Date.now(); }
    await DB.put('entries', e);
    S.entries.push(e);
    made.entries.push(e);
  };
  for (const it of items) {
    const n = await noteFor(it.title);
    // Beschreibung und Ort einer Serie gelten für alle Termine: an der neuen Notiz ablegen
    if (it.rule && it.details && made.notes.includes(n) && !n.text) { n.text = it.details; await DB.put('notes', n); }
    if (!it.rule) { await addOne(n, it.date, it.end, it.time, it.details, it.rtime); continue; }
    const r = it.rule;
    // Jährlich (z. B. Geburtstag) in einer neuen Notiz: ein besonderer Tag mit „Jedes Jahr“, ohne vergangene Einträge
    if (r.freq === 'yearly' && made.notes.includes(n) && !n.recur && !(r.until && r.until < today)) {
      // Ein jährlicher Termin mit Uhrzeit läuft erst ab heute (sonst wären frühere Jahre überfällig)
      n.recur = { ...r, start: it.time && r.start < today ? today : r.start, skips: [...it.skips].sort(), ...(it.time ? { time: it.time } : {}) };
      n.type = it.time || !SPECIAL_WORDS.test(n.title) ? 'event' : 'special';
      n.typed = true;
      await DB.put('notes', n);
      made.series++;
      continue;
    }
    const each = async (a, b, fn) => { for (let d = parse(a); iso(d) <= b && (!r.until || iso(d) <= r.until); d = addDays(d, 1)) if (occursRaw(r, iso(d)) && !it.skips.has(iso(d))) await fn(iso(d)); };
    // Vergangenes als erledigte Termine (höchstens ein Jahr zurück)
    await each(r.start > past ? r.start : past, iso(addDays(parse(today), -1)), d => addOne(n, d, null, it.time, it.details));
    if (r.until && r.until < today) continue;
    if (made.notes.includes(n) && !n.recur) {
      // Neue Notiz: Ab heute läuft die Serie als Wiederholung der App weiter, im gleichen Takt
      n.recur = { ...r, start: r.start > today ? r.start : today, skips: [...it.skips].filter(d => d >= today).sort(), ...(it.time ? { time: it.time } : {}) };
      await DB.put('notes', n);
      made.series++;
    } else {
      // Die Notiz hat schon eine eigene Wiederholung: kommende Termine einzeln (ein Jahr voraus)
      await each(today, ahead, d => addOne(n, d, null, it.time, it.details));
    }
  }
  // Was aus einem Kalender kommt, ist ein Termin (nichts zum Abhaken), außer Geburtstagen und Jahrestagen
  for (const n of made.notes) {
    if (n.typed) { delete n.typed; await DB.put('notes', n); continue; }
    const t = autoType(n) === 'special' ? 'special' : 'event';
    if (t !== n.type) { n.type = t; await DB.put('notes', n); }
  }
  return made;
}

/* ---------- Standorte ---------- */

// Ein Standort: { name, lat, lon, cc }. cc ist der Ländercode aus der Ortssuche (fehlt bei älteren Orten). Hängt an einem Tagebuchtag (diary.loc) oder an einem Eintrag bzw. Zeitraum (entry.loc).
const GEO = 'https://nominatim.openstreetmap.org';
// Link zu einem Online-Meeting (Teams, BigBlueButton, Zoom …): nur http(s), ohne Angabe wird https ergänzt
function validLink(x) {
  if (typeof x !== 'string') return null;
  let s = x.trim();
  if (!s || s.length > 500 || /\s/.test(s)) return null;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = `https://${s}`;
  try { const u = new URL(s); return /^https?:$/.test(u.protocol) && u.hostname.includes('.') ? u.href : null; } catch { return null; }
}
const joinBtn = n => (n?.link ? `<a class="icon-btn sm join-btn" href="${esc(n.link)}" target="_blank" rel="noopener noreferrer" aria-label="${T('{n}: Online-Meeting beitreten', { n: esc(n.title) })}" title="${T('Beitreten')}">${ICON.video}</a>` : '');
const validLoc = l => (l && typeof l.name === 'string' && Number.isFinite(+l.lat) && Number.isFinite(+l.lon) && Math.abs(l.lat) <= 90 && Math.abs(l.lon) <= 180
  ? { name: l.name.trim().slice(0, 120) || 'Standort', lat: Math.round(l.lat * 1e4) / 1e4, lon: Math.round(l.lon * 1e4) / 1e4, ...(/^[a-z]{2}$/.test(l.cc) ? { cc: l.cc } : {}) } : null);
const gmapsUrl = l => `https://www.google.com/maps/search/?api=1&query=${l.lat.toFixed(6)},${l.lon.toFixed(6)}`;
// Route zum Ort: auf iPhone/iPad in Apple Karten, sonst in Google Maps
const isApple = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
// Karten-App in den Einstellungen wählbar (gilt für dieses Gerät); „Automatisch“ nimmt Apple Karten auf iPhone, iPad und Mac
const MAPS_APPS = [['auto', 'Automatisch'], ['apple', 'Apple Karten'], ['google', 'Google Maps'], ['waze', 'Waze'], ['osm', 'OpenStreetMap']];
const mapsPref = () => { const v = store.get('hk.maps', 'auto'); return MAPS_APPS.some(([k]) => k === v) ? v : 'auto'; };
const mapsApp = () => (mapsPref() === 'auto' ? (isApple() || /Macintosh/.test(navigator.userAgent) ? 'apple' : 'google') : mapsPref());
const useApple = () => mapsApp() === 'apple';
const mapsName = (a = mapsApp()) => (a === 'apple' ? T('Apple Karten') : MAPS_APPS.find(([k]) => k === a)[1]);
const ll = l => `${l.lat.toFixed(6)},${l.lon.toFixed(6)}`;
const routeUrl = l => ({
  apple: `https://maps.apple.com/?daddr=${ll(l)}&q=${encodeURIComponent(l.name || '')}`,
  waze: `https://waze.com/ul?ll=${ll(l)}${l.name ? `&q=${encodeURIComponent(l.name)}` : ''}&navigate=yes`,
  osm: `https://www.openstreetmap.org/directions?to=${ll(l)}`,
})[mapsApp()] || `https://www.google.com/maps/dir/?api=1&destination=${ll(l)}`;
const mapsUrl = l => ({
  apple: `https://maps.apple.com/?ll=${ll(l)}&q=${encodeURIComponent(l.name || '')}`,
  waze: `https://waze.com/ul?ll=${ll(l)}${l.name ? `&q=${encodeURIComponent(l.name)}` : ''}`,
  osm: `https://www.openstreetmap.org/?mlat=${l.lat.toFixed(6)}&mlon=${l.lon.toFixed(6)}#map=17/${ll(l).replace(',', '/')}`,
})[mapsApp()] || gmapsUrl(l);
const mapsOpenLabel = () => T('In {a} öffnen', { a: mapsName() });
const mapsLink = (l, cls, lbl = 'open') => `<a class="${cls} maps-link" data-lat="${l.lat}" data-lon="${l.lon}" data-name="${esc(l.name || '')}" data-lbl="${lbl}" href="${mapsUrl(l)}" target="_blank" rel="noopener">${lbl === 'name' ? esc(mapsName()) : mapsOpenLabel()}</a>`;
const routeBtn = (l, cls = 'btn soft sm') => (l ? `<a class="${cls} route-btn" data-lat="${l.lat}" data-lon="${l.lon}" data-name="${esc(l.name || '')}" href="${routeUrl(l)}" target="_blank" rel="noopener noreferrer" aria-label="${esc(T('Route zu {n}', { n: l.name }))}">${ICON.route}<span>${T('Route')}</span></a>` : '');
const locLine = l => (l ? `<small class="d-loc">${ICON.pin}<span>${esc(l.name)}</span></small>` : '');
const locBtn = (e, title) => `<button class="icon-btn sm loc-btn ${e.loc ? 'on' : ''}" data-action="entry-loc" data-id="${e.id}" title="${e.loc ? T('Ort: {n}', { n: esc(e.loc.name) }) : T('Ort hinzufügen')}" aria-label="${esc(title)}: ${e.loc ? T('Standort {n}, Route und Infos', { n: esc(e.loc.name) }) : T('Standort hinzufügen')}">${ICON.pin}</button>`;

// Kurzer Name aus einem Treffer der Ortssuche: erster Teil und Land, z. B. „Riva del Garda, Italien“
function geoName(r) {
  const parts = String(r.display_name || '').split(',').map(x => x.trim()).filter(Boolean);
  const first = r.name || parts[0] || 'Standort';
  const country = r.address?.country || parts[parts.length - 1];
  const city = r.address?.city || r.address?.town || r.address?.village || r.address?.municipality;
  const mid = city && city !== first ? city : '';
  return [first, mid, country !== first ? country : ''].filter(Boolean).join(', ');
}

// Nominatim-Richtlinie: Ergebnisse zwischenspeichern, höchstens eine Anfrage pro Sekunde
const geoCache = new Map();
let geoQueue = Promise.resolve();
function geoFetch(path) {
  if (geoCache.has(path)) return Promise.resolve(geoCache.get(path));
  if (!navigator.onLine) return Promise.reject(new Error('offline'));
  const run = geoQueue.then(async () => {
    const res = await fetch(`${GEO}${path}${path.includes('?') ? '&' : '?'}format=jsonv2&addressdetails=1&accept-language=${lang()}`);
    if (!res.ok) throw new Error('geo');
    const data = await res.json();
    geoCache.set(path, data);
    if (geoCache.size > 60) geoCache.delete(geoCache.keys().next().value);
    return data;
  });
  geoQueue = run.catch(() => {}).then(() => new Promise(r => setTimeout(r, 1100)));
  return run;
}

// Dialog: Ortssuche oder „Mein Standort“. Gibt {name, lat, lon}, 'remove' oder null (abgebrochen) zurück.
function pickLocation({ title, current }) {
  return new Promise(resolve => {
    openModal(`
      <h2 class="m-title">${esc(T(title))}</h2>
      ${current ? `<div class="loc-info">
        <p class="loc-now">${ICON.pin}<b>${esc(current.name)}</b></p>
        <div class="loc-acts">
          ${routeBtn(current, 'btn primary')}
          ${mapsLink(current, 'btn soft')}
          <button type="button" class="btn soft" data-change aria-expanded="false" aria-controls="loc-edit">${T('Ort ändern')}</button>
        </div>
      </div>` : ''}
      <div class="loc-edit" id="loc-edit"${current ? ' hidden' : ''}>
      <form class="loc-search" novalidate>
        <label class="sr" for="loc-q">${T('Ort oder Adresse')}</label>
        <input id="loc-q" name="q" type="search" enterkeyhint="search" autocomplete="off" maxlength="120" placeholder="${T('z. B. Gardasee')}">
        <button class="btn primary">${T('Suchen')}</button>
      </form>
      <button type="button" class="btn soft loc-gps" data-gps>${ICON.pin}${T('Meinen Standort verwenden')}</button>
      <p class="m-error" role="alert"></p>
      <ul class="loc-results" aria-label="${T('Suchergebnisse')}"></ul>
      <p class="loc-fine">${T('Die Ortssuche läuft über OpenStreetMap. Daten ©')} <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap contributors</a></p>
      </div>
      <div class="m-actions">
        ${current ? `<button type="button" class="btn danger" data-remove>${T('Standort entfernen')}</button>` : ''}
        <button type="button" class="btn soft" data-cancel>${T(current ? 'Schließen' : 'Abbrechen')}</button>
      </div>`, { onClose: () => resolve(null) });
    const box = $('.modal', modalLayer);
    const errEl = $('.m-error', box), list = $('.loc-results', box);
    const done = v => { modalClose = null; closeModal(); resolve(v); };
    const fail = err => {
      list.innerHTML = '';
      errEl.textContent = T(err?.message === 'offline' ? 'Keine Internetverbindung. Die Ortssuche braucht Internet.' : 'Die Ortssuche hat gerade nicht geklappt. Versuch es gleich noch einmal.');
    };
    let busy = false;
    $('[data-cancel]', box).addEventListener('click', () => closeModal());
    // Vorhandener Ort: erst Infos und Route zeigen; die Suche (und damit die Tastatur) erst auf Wunsch
    if (current) {
      $('.route-btn', box)?.focus({ preventScroll: true });
      $('[data-change]', box).addEventListener('click', ev => {
        $('#loc-edit', box).hidden = false;
        ev.currentTarget.setAttribute('aria-expanded', 'true');
        ev.currentTarget.hidden = true;
        $('#loc-q', box).focus();
      });
    }
    $('[data-remove]', box)?.addEventListener('click', () => done('remove'));
    $('.loc-search', box).addEventListener('submit', async ev => {
      ev.preventDefault();
      const q = $('#loc-q').value.trim();
      errEl.textContent = '';
      if (q.length < 2) { errEl.textContent = T('Gib einen Ort oder eine Adresse ein.'); $('#loc-q').focus(); return; }
      if (busy) return;
      busy = true;
      list.innerHTML = `<li class="loc-wait">${T('Suche läuft …')}</li>`;
      try {
        const res = await geoFetch(`/search?q=${encodeURIComponent(q.toLowerCase())}&limit=6`);
        if (!res.length) { list.innerHTML = ''; errEl.textContent = T('Nichts gefunden für „{q}“. Versuch es mit einem anderen Namen oder mit Ort und Land.', { q }); return; }
        const seen = new Set();
        const uniq = res.filter(r => { const k = geoName(r); if (seen.has(k)) return false; seen.add(k); return true; });
        list.innerHTML = uniq.map((r, i) => `<li><button type="button" class="loc-hit" data-i="${i}"><b>${esc(geoName(r))}</b><small>${esc(r.display_name)}</small></button></li>`).join('');
        list.querySelectorAll('.loc-hit').forEach(b => b.addEventListener('click', () => {
          const r = uniq[+b.dataset.i];
          done(validLoc({ name: geoName(r), lat: r.lat, lon: r.lon, cc: r.address?.country_code }));
        }));
      } catch (err) { fail(err); } finally { busy = false; }
    });
    $('[data-gps]', box).addEventListener('click', () => {
      if (busy) return;
      busy = true;
      errEl.textContent = '';
      if (!navigator.geolocation) { busy = false; errEl.textContent = T('Dieses Gerät kann seinen Standort nicht ermitteln. Suche den Ort stattdessen.'); return; }
      list.innerHTML = `<li class="loc-wait">${T('Standort wird ermittelt …')}</li>`;
      navigator.geolocation.getCurrentPosition(async pos => {
        const lat = Math.round(pos.coords.latitude * 1e4) / 1e4, lon = Math.round(pos.coords.longitude * 1e4) / 1e4;
        let name = T('Mein Standort'), cc;
        try { const r = await geoFetch(`/reverse?lat=${lat}&lon=${lon}&zoom=16`); if (r && !r.error) { name = geoName(r); cc = r.address?.country_code; } } catch { /* ohne Namen weiter */ }
        busy = false;
        if (modalLayer.contains(box)) done(validLoc({ name, lat, lon, cc }));
      }, err => {
        busy = false;
        list.innerHTML = '';
        errEl.textContent = T(err.code === 1
          ? 'Der Standort ist nicht freigegeben. Erlaube ihn in den Einstellungen deines Handys bzw. Browsers oder suche den Ort.'
          : 'Der Standort konnte nicht ermittelt werden. Versuch es draußen noch einmal oder suche den Ort.');
      }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 });
    });
  });
}

function renderDiaryLoc() {
  const el = $('#diary-loc');
  if (!el) return;
  const l = S.diary.get(S.selected)?.loc;
  el.innerHTML = l ? `
    <div class="loc-row">
      <button class="loc-name" data-action="diary-loc" aria-label="${T('Standort {n}, Route und Infos', { n: esc(l.name) })}">${ICON.pin}<span>${esc(l.name)}</span></button>
      ${mapsLink(l, 'btn link sm', 'name')}
      <button class="icon-btn sm" data-action="diary-loc-remove" aria-label="${T('Standort entfernen')}">${ICON.x}</button>
    </div>` : `<button class="btn soft loc-add" data-action="diary-loc">${ICON.pin}${T('Standort hinzufügen')}</button>`;
}

async function diaryLoc() {
  const ds = S.selected;
  const l = await pickLocation({ title: T('Tagebuch-Standort, {d}', { d: fmtLong(ds) }), current: S.diary.get(ds)?.loc });
  if (l === null || S.selected !== ds) return;
  await setDiaryLoc(ds, l === 'remove' ? null : l);
}

async function setDiaryLoc(ds, loc) {
  flushDiary();
  const rec = diaryRecord(ds);
  const ta = $('#diary-text');
  const before = rec.loc || null;
  const text = ta && ta.dataset.day === ds ? ta.value : rec.text;
  // Eigene Zeitstempel für Text und Ort: Ändert ein zweites Gerät gleichzeitig das andere Feld, bleibt beides erhalten
  const next = { ...rec, text, updatedAt: Date.now(), locAt: Date.now(), ...(text !== rec.text ? { textAt: Date.now() } : {}) };
  if (loc) next.loc = loc; else delete next.loc;
  S.diary.set(ds, next);
  await DB.put('diary', next);
  renderDiaryLoc();
  renderView();
  if (loc) { toast(T('Standort gespeichert: {n}', { n: loc.name })); locPrivacyHint(); }
  else if (before) toast('Standort entfernt', () => setDiaryLoc(ds, before));
}

async function entryLoc(id) {
  let e = S.entries.find(x => x.id === id);
  if (!e || sharedEntryLocked(id)) return;
  const n = noteById(e.noteId);
  const l = await pickLocation({ title: T('Standort für {n}, {d}', { n: n.title, d: isRange(e) ? fmtSpan(e) : fmtShort(e.date) }), current: e.loc });
  if (l === null) return;
  // Die Sicherung kann die Einträge inzwischen neu geladen haben
  e = S.entries.find(x => x.id === id);
  if (!e) { toast('Dieser Eintrag wurde inzwischen gelöscht.'); return; }
  const before = e.loc || null;
  const set = async v => { if (v) e.loc = v; else delete e.loc; e.locAt = Date.now(); await DB.put('entries', e); refreshAll(); };
  await set(l === 'remove' ? null : l);
  if (e.loc) { toast(T('Standort gespeichert: {n}', { n: e.loc.name })); locPrivacyHint(); }
  else if (before) toast('Standort entfernt', () => set(before));
}

// Einmal pro Profil: Standorte liegen bei unverschlüsselter Online-Sicherung lesbar im GitHub-Speicher
function locPrivacyHint() {
  const pid = S.profile?.id;
  const pc = typeof pCloud === 'function' ? pCloud(pid) : null;
  if (!pc?.enabled || pc.encrypted || store.get(`hk.locHint.${pid}`, false)) return;
  store.set(`hk.locHint.${pid}`, true);
  openModal(`
    <h2 class="m-title">${T('Hinweis zu Standorten')}</h2>
    <p class="m-text">${T('Deine Online-Sicherung ist nicht mit einem Passwort verschlüsselt. Standorte liegen dort deshalb lesbar in deinem privaten GitHub-Speicher, genau wie Notizen und Tagebuch. Wer Zugriff auf diesen Speicher hat, kann sehen, wo du warst.')}</p>
    <p class="m-text">${T('Verschlüsseln kannst du so: Profil antippen, „Online-Sicherung“, ausschalten und mit „Mit eigenem Passwort verschlüsseln“ neu einrichten.')}</p>
    <div class="m-actions"><button class="btn primary" data-action="close-modal">${T('Verstanden')}</button></div>`);
}

/* ---------- Karte ---------- */

let leafletReady = null;
function loadLeaflet() {
  if (window.L) return Promise.resolve();
  leafletReady ??= new Promise((resolve, reject) => {
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = 'lib/leaflet.css';
    // vor style.css, damit die eigenen Regeln gewinnen
    document.head.insertBefore(css, $('link[href="style.css"]'));
    const js = document.createElement('script');
    js.src = 'lib/leaflet.js';
    js.onload = () => resolve();
    js.onerror = () => { leafletReady = null; js.remove(); reject(new Error('leaflet')); };
    document.head.append(js);
  });
  return leafletReady;
}

// Vektorkarte (MapLibre über OpenFreeMap): Ortsnamen werden in der App-Sprache beschriftet.
// Die große Bibliothek wird beim Öffnen der Karte geladen, danach bei jedem Start im Hintergrund (preloadMap).
const MAP_STYLE = 'https://tiles.openfreemap.org/styles/liberty';
const loadScript = src => new Promise((resolve, reject) => {
  const js = document.createElement('script');
  js.src = src;
  js.onload = () => resolve();
  js.onerror = () => { js.remove(); reject(new Error(src)); };
  document.head.append(js);
});
let vectorReady = null;
function loadVector() {
  vectorReady ??= (async () => {
    await loadLeaflet();
    if (!$('link[href="lib/maplibre-gl.css"]')) {
      const css = document.createElement('link');
      css.rel = 'stylesheet';
      css.href = 'lib/maplibre-gl.css';
      document.head.insertBefore(css, $('link[href="style.css"]'));
    }
    if (!window.maplibregl) await loadScript('lib/maplibre-gl.js');
    maplibregl.setWorkerUrl('lib/maplibre-gl-worker.js');
    if (!L.maplibreGL) await loadScript('lib/leaflet-maplibre-gl.js');
  })().catch(err => { vectorReady = null; throw err; });
  return vectorReady;
}
// Kartenstil laden und alle Beschriftungen auf die gewählte Sprache stellen.
// Fehlt ein Name in der Sprache, folgt Englisch bzw. Deutsch, dann die lateinische Umschrift, zuletzt der Originalname.
const styleCache = {};
function mapStyle(lg) {
  styleCache[lg] ??= fetch(MAP_STYLE).then(r => { if (!r.ok) throw new Error('style'); return r.json(); }).then(st => {
    const other = lg === 'de' ? 'en' : 'de';
    const field = ['coalesce', ['get', `name:${lg}`], ['get', `name_${lg}`], ['get', `name:${other}`], ['get', `name_${other}`], ['get', 'name:latin'], ['get', 'name']];
    for (const l of st.layers) {
      const tf = l.layout?.['text-field'];
      if (tf && JSON.stringify(tf).includes('"name')) l.layout['text-field'] = field;
    }
    return st;
  }).catch(err => { delete styleCache[lg]; throw err; });
  return styleCache[lg];
}

const MAP = { map: null, layer: null, marks: new Map(), q: '' };

// Gleiche Orte (auf etwa 10 m genau) werden zu einer Markierung zusammengefasst, getrennt nach Tagebuch und Notizen
function mapGroups() {
  const f = S.mapFilter;
  const groups = new Map();
  const add = (type, loc, item) => {
    const k = `${type}|${loc.lat.toFixed(4)},${loc.lon.toFixed(4)}`;
    if (!groups.has(k)) groups.set(k, { type, loc, items: [], key: k.slice(type.length + 1) });
    groups.get(k).items.push(item);
  };
  if (f !== 'notes') for (const d of visDiary().values()) { const l = validLoc(d.loc); if (l) add('diary', l, { date: d.date, d }); }
  if (f !== 'diary') for (const e of S.entries) { const l = validLoc(e.loc); if (l && noteById(e.noteId)) add('note', l, { date: e.date, e }); }
  const out = [...groups.values()];
  out.forEach(g => g.items.sort((a, b) => b.date.localeCompare(a.date)));
  return out;
}

function mapPopup(g) {
  const n = g.items.length;
  const rows = g.items.map(it => {
    if (it.d) {
      const t = (it.d.text || '').trim();
      return `<li><button class="mpop-i" data-date="${it.date}"><i class="mk-dot diary"></i><span><b>${fmt(it.date, { weekday: 'short' })} ${fmtShort(it.date)}</b><small>${t ? esc(t.slice(0, 60)) + (t.length > 60 ? '…' : '') : it.d.mediaCount ? T('Tagebuch mit Fotos oder Sprachmemos') : T('Tagebuch, nur Ort')}</small></span></button></li>`;
    }
    const note = noteById(it.e.noteId);
    return `<li><button class="mpop-i" data-date="${it.date}"><i class="mk-dot note" style="--c:${colorOf(note.color)}"></i><span><b>${esc(note.title)}</b><small>${esc([isRange(it.e) ? fmtSpan(it.e) : `${fmt(it.date, { weekday: 'short' })} ${fmtShort(it.date)}${timeOf(it.e) ? `, ${fmtTime(timeOf(it.e))}` : ''}`, statusLabel(it.e)].filter(Boolean).join(' · '))}</small></span></button></li>`;
  }).join('');
  return `<div class="mpop">
    <p class="mpop-t">${esc(g.loc.name)}</p>
    <p class="mpop-k">${g.type === 'diary' ? (n === 1 ? T('1 Tagebucheintrag') : T('{n} Tagebucheinträge', { n })) : (n === 1 ? T('1 Termin oder Aufgabe') : T('{n} Termine und Aufgaben', { n }))}</p>
    <ul class="mpop-l">${rows}</ul>
    ${mapsLink(g.loc, 'btn primary sm mpop-g')}
    ${routeBtn(g.loc)}
  </div>`;
}

// Die Karte füllt den Platz bis zur Reiterleiste, auch wenn oben ein Hinweis steht
function fitMapHeight() {
  const v = $('.view-map');
  if (!v || v.classList.contains('travel')) return;
  // Am Desktop steht die Reiterleiste als Seitenleiste links und nimmt unten keinen Platz weg
  const tb = matchMedia('(min-width: 900px)').matches ? 0 : $('.tabbar')?.getBoundingClientRect().height || 0;
  v.style.height = `${Math.max(320, Math.floor(innerHeight - (v.getBoundingClientRect().top + scrollY) - tb))}px`;
  MAP.map?.invalidateSize();
}
window.addEventListener('resize', fitMapHeight);

const mapBar = f => `
  <div class="map-bar">
    <div class="seg sm" role="group" aria-label="${T('Was die Karte zeigt')}">
      ${[['all', 'Alle'], ['diary', 'Tagebuch'], ['notes', 'Notizen'], ['visited', 'Wo war ich']].map(([k, t]) => `<button data-action="map-filter" data-f="${k}" aria-pressed="${f === k}">${T(t)}</button>`).join('')}
    </div>
    ${f === 'visited' ? '' : `<div class="map-legend" aria-hidden="true"><span><i class="mk-dot diary"></i>${T('Tagebuch')}</span><span><i class="mk-dot note multi"></i>${T('Notizen (in Notizfarbe)')}</span></div>`}
  </div>
  ${f === 'visited' ? '' : `<div class="map-find">
    <div class="map-find-row">
      <input id="map-q" type="search" enterkeyhint="search" autocomplete="off" maxlength="80" placeholder="${T(mapFindLabel(f))}" aria-label="${T(mapFindLabel(f))}" aria-controls="map-hits" value="${esc(MAP.q)}">
      <label class="map-day" title="${T('Tag wählen')}">${ICON.cal}<input id="map-day" type="date" aria-label="${T('Tag wählen')}"></label>
    </div>
    <ul id="map-hits" class="map-hits" aria-label="${T('Suchergebnisse')}" hidden></ul>
  </div>`}`;
const mapFindLabel = f => (f === 'diary' ? 'Tagebuch nach Tag oder Ort durchsuchen' : f === 'notes' ? 'Termine und Notizen durchsuchen' : 'Nach Termin, Tag oder Ort suchen');

// Suche auf der Karte: Termine (Name der Notiz, Ort, Tag) und Tagebuch (Tag, Ort), je nach Filter.
// Mit Ort springt die Karte hin, ohne Ort öffnet sich der Tag.
// Ein Tag wie „20.11.“, „20.11.2026“ oder „2026-11-20“ sucht genau diesen Tag; sonst zählen Ort und ausgeschriebenes Datum („November“, „Freitag“).
function mapQueryDay(q) {
  let m = q.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) return { y: +m[1], m: +m[2], d: +m[3] };
  m = q.match(/^(\d{1,2})\.(\d{1,2})\.?(\d{2}|\d{4})?$/);
  if (!m) return null;
  return { d: +m[1], m: +m[2], y: m[3] ? (m[3].length === 2 ? 2000 + +m[3] : +m[3]) : null };
}

function mapHits(q) {
  const t = q.trim().toLocaleLowerCase(LOC());
  if (!t) return [];
  const f = S.mapFilter, day = mapQueryDay(t);
  const longDay = ds => fmt(ds, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).toLocaleLowerCase(LOC());
  const dayOk = ds => { const [y, m, d] = ds.split('-').map(Number); return d === day.d && m === day.m && (!day.y || y === day.y); };
  const hit = (ds, ...words) => (day ? dayOk(ds) : longDay(ds).includes(t) || words.some(w => (w || '').toLocaleLowerCase(LOC()).includes(t)));
  const out = [];
  if (f !== 'diary') for (const e of S.entries) {
    const n = noteById(e.noteId), l = validLoc(e.loc);
    if (n && hit(e.date, n.title, l?.name, e.details, e.sdetails)) out.push({ kind: 'note', id: e.id, date: e.date, l, e, n });
  }
  if (f !== 'notes') for (const d of visDiary().values()) {
    const l = validLoc(d.loc);
    if ((l || (d.text || '').trim()) && hit(d.date, l?.name)) out.push({ kind: 'diary', id: d.date, date: d.date, l, d });
  }
  return out.sort((a, b) => (!!b.l - !!a.l) || b.date.localeCompare(a.date)).slice(0, 40);
}

function renderMapHits() {
  const list = $('#map-hits');
  if (!list) return;
  const hits = mapHits(MAP.q);
  list.hidden = !MAP.q.trim();
  const when = x => (x.e && isRange(x.e) ? fmtSpan(x.e) : `${fmt(x.date, { weekday: 'short' })} ${fmtShort(x.date)}`);
  list.innerHTML = !hits.length ? `<li class="map-hit-none">${T(S.mapFilter === 'diary' ? 'Kein Tagebuchtag passt zu „{q}“.' : 'Nichts passt zu „{q}“.', { q: esc(MAP.q.trim()) })}</li>`
    : hits.map(x => x.kind === 'note'
      ? `<li><button class="map-hit" data-kind="note" data-id="${x.id}"><i class="mk-dot note" style="--c:${colorOf(x.n.color)}"></i><span><b>${esc(x.n.title)}</b><small>${when(x)}, ${x.l ? esc(x.l.name) : T('ohne Ort, öffnet den Tag')}</small></span></button></li>`
      : `<li><button class="map-hit" data-kind="diary" data-id="${x.id}"><i class="mk-dot diary"></i><span><b>${T('Tagebuch')}, ${when(x)}</b><small>${x.l ? esc(x.l.name) : T('ohne Ort, öffnet den Tag')}</small></span></button></li>`).join('');
  list.querySelectorAll('.map-hit').forEach(b => b.addEventListener('click', () => mapGoTo(b.dataset.kind, b.dataset.id)));
}

function mapGoTo(kind, id) {
  const it = kind === 'diary' ? visDiary().get(id) : S.entries.find(x => x.id === id);
  if (!it) return;
  const l = validLoc(it.loc);
  MAP.q = '';
  const q = $('#map-q');
  if (q) q.value = '';
  renderMapHits();
  if (!l || !MAP.map) { actions['goto-day']({ dataset: { date: it.date } }); return; }
  const m = MAP.marks.get(`${kind}|${l.lat.toFixed(4)},${l.lon.toFixed(4)}`);
  MAP.map.setView([l.lat, l.lon], Math.max(MAP.map.getZoom(), 14));
  m?.openPopup();
}

async function renderMap(el, refit = false) {
  if (!store.get('hk.mapUsed', false)) store.set('hk.mapUsed', true);
  const f = S.mapFilter;
  if (f === 'visited') { renderTravel(el); return; }
  if (TRAVEL.map) { TRAVEL.map.remove(); TRAVEL.map = null; }
  el.classList.remove('travel');
  if (!$('#map', el)) {
    el.innerHTML = `${mapBar(f)}
      <div class="map-box"><div id="map" class="map" role="region" aria-label="${T('Karte mit deinen Standorten')}"></div><p class="map-note" id="map-note" hidden></p></div>`;
    refit = true;
    fitMapHeight();
    const q = $('#map-q', el);
    q?.addEventListener('input', () => { MAP.q = q.value; renderMapHits(); });
    q?.addEventListener('keydown', ev => { if (ev.key === 'Escape' && q.value) { ev.stopPropagation(); q.value = ''; MAP.q = ''; renderMapHits(); } });
    const dayIn = $('#map-day', el);
    dayIn?.addEventListener('change', () => { if (!dayIn.value) return; const [y, m, d] = dayIn.value.split('-'); MAP.q = `${+d}.${+m}.${y}`; q.value = MAP.q; renderMapHits(); q.focus(); });
    if (MAP.q) renderMapHits();
  } else {
    el.querySelectorAll('[data-action=map-filter]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.f === f)));
    const q = $('#map-q', el);
    if (q) { q.placeholder = T(mapFindLabel(f)); q.setAttribute('aria-label', q.placeholder); }
    renderMapHits();
  }
  const groups = mapGroups();
  const note = $('#map-note', el);
  const say = t => { note.textContent = T(t); note.hidden = !t; };
  let style;
  const slow = setTimeout(() => { if (!MAP.map) say('Karte wird geladen …'); }, 400);
  try { await loadVector(); style = await mapStyle(lang()); } catch {
    clearTimeout(slow);
    say('Die Karte konnte nicht geladen werden. Prüfe die Internetverbindung und öffne den Reiter noch einmal.');
    return;
  }
  clearTimeout(slow);
  if (note.textContent === T('Karte wird geladen …')) say('');
  const box = $('#map', el);
  if (!box) return;
  if (MAP.map && (MAP.map.getContainer() !== box || MAP.lang !== lang())) { MAP.map.remove(); MAP.map = null; }
  if (!MAP.map) {
    MAP.map = L.map(box, { worldCopyJump: true, minZoom: 2, maxZoom: 19, zoomControl: false, attributionControl: true }).setView([30, 10], 2);
    L.control.zoom({ zoomInTitle: T('Vergrößern'), zoomOutTitle: T('Verkleinern') }).addTo(MAP.map);
    MAP.map.attributionControl.setPrefix(false);
    MAP.lang = lang();
    L.maplibreGL({
      style,
      // eigene Quellenangabe in der App-Sprache statt der englischen aus den Kartendaten
      attributionControl: { customAttribution: `<a href="https://openfreemap.org" target="_blank" rel="noopener">OpenFreeMap</a> &copy; <a href="https://www.openmaptiles.org/" target="_blank" rel="noopener">OpenMapTiles</a> ${T('Daten')} &copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap contributors</a>` },
    }).addTo(MAP.map);
    MAP.layer = L.layerGroup().addTo(MAP.map);
    MAP.map.on('popupopen', ev => {
      ev.popup.getElement().querySelectorAll('.mpop-i').forEach(b => b.addEventListener('click', () => actions['goto-day'](b)));
    });
    refit = true;
  }
  MAP.layer.clearLayers();
  MAP.marks.clear();
  const both = new Set(groups.filter(g => g.type === 'diary').map(g => g.key).filter(k => groups.some(g => g.type === 'note' && g.key === k)));
  for (const g of groups) {
    const n = g.items.length;
    const c = g.type === 'note' ? colorOf(noteById(g.items[0].e.noteId).color) : '';
    // Liegen Tagebuch und Notiz am selben Ort, rücken die beiden Markierungen leicht auseinander
    const shift = both.has(g.key) ? (g.type === 'diary' ? 26 : 2) : 14;
    const icon = L.divIcon({
      className: 'mk-wrap',
      html: `<span class="mk ${g.type}"${c ? ` style="--c:${c}"` : ''}>${n}</span>`,
      iconSize: [28, 28], iconAnchor: [shift, 14], popupAnchor: [14 - shift, -14],
    });
    const mk = L.marker([g.loc.lat, g.loc.lon], { icon, keyboard: true, title: `${g.loc.name}: ${n} ${g.type === 'diary' ? T('Tagebuch') : T(n === 1 ? 'Notiz' : 'Notizen')}`, riseOnHover: true })
      .bindPopup(mapPopup(g), { maxWidth: 280, minWidth: 220, autoPanPadding: [16, 16] })
      .addTo(MAP.layer);
    MAP.marks.set(`${g.type}|${g.key}`, mk);
  }
  const any = S.entries.some(e => e.loc) || [...visDiary().values()].some(d => d.loc);
  say(!navigator.onLine ? 'Ohne Internet lädt die Karte keine neuen Kartenbilder.'
    : !any ? 'Noch keine Standorte. Öffne einen Tag im Kalender und tippe beim Tagebuch auf „Standort hinzufügen“ oder bei einer Notiz auf die Stecknadel.'
    : !groups.length ? (f === 'diary' ? 'Noch kein Tagebuchtag mit Standort.' : 'Noch kein Notiz-Eintrag mit Standort.') : '');
  if (refit) {
    MAP.map.invalidateSize();
    if (groups.length) MAP.map.fitBounds(L.latLngBounds(groups.map(g => [g.loc.lat, g.loc.lon])), { padding: [48, 48], maxZoom: 12 });
    else MAP.map.setView([30, 10], 2);
  }
}

/* ---------- Wo war ich ---------- */

// 197 Länder (193 UN-Mitglieder, Vatikanstadt, Palästina, Kosovo, Taiwan) mit Hauptstadt und vereinfachten Grenzen aus Natural Earth (gemeinfrei).
// Die Datei liegt in der App und wird erst beim ersten Öffnen geladen, die Karte braucht kein Internet.
// show: was die Karte zeigt, Länder (an) und Hauptstädte (aus)
const TRAVEL = { map: null, layers: new Map(), q: '', letter: '', all: false, show: { c: true, k: false } };
const CONTINENTS = ['Europa', 'Asien', 'Afrika', 'Nordamerika', 'Südamerika', 'Ozeanien'];
const CAP_KM = 10;
let WORLD = null;
let worldReady = null;

function loadWorld() {
  if (WORLD) return Promise.resolve(WORLD);
  worldReady ??= fetch('lib/world.json')
    .then(r => { if (!r.ok) throw new Error('world'); return r.json(); })
    .then(prepWorld)
    .catch(err => { worldReady = null; throw err; });
  return worldReady;
}

function prepWorld(d) {
  // Punkte liegen als ganze Zahlen (Grad × p) hintereinander: Länge, Breite, Länge, Breite …
  const P = d.p || 100;
  const ring = flat => { const r = []; for (let i = 0; i < flat.length; i += 2) r.push([flat[i + 1] / P, flat[i] / P]); return r; };
  const shape = g => g.map(poly => poly.map(ring));
  const box = polys => {
    const b = [90, 180, -90, -180];
    for (const p of polys) for (const [y, x] of p[0]) { b[0] = Math.min(b[0], y); b[1] = Math.min(b[1], x); b[2] = Math.max(b[2], y); b[3] = Math.max(b[3], x); }
    return b;
  };
  const countries = d.countries.map(c => {
    const polys = shape(c.g);
    return { iso: c.i, name: c.n, de: c.n, cont: c.k, cap: { name: c.c[0], de: c.c[0], lat: c.c[1], lon: c.c[2] }, label: c.l, small: !!c.s, polys, box: box(polys) };
  });
  const other = d.other.map(o => { const polys = shape(o.g); return { name: o.n, polys, box: box(polys) }; });
  WORLD = { countries, byIso: new Map(countries.map(c => [c.iso, c])), other, terr: d.terr || {} };
  worldLang();
  return WORLD;
}

// Länder- und Hauptstadtnamen in der App-Sprache. Englische Ländernamen liefert der Browser, Hauptstädte eine kleine Liste.
const EN_COUNTRY = { PS: 'Palestine', CD: 'DR Congo', CG: 'Republic of the Congo', MM: 'Myanmar', VA: 'Vatican City', XK: 'Kosovo' };
const EN_CAPITAL = {
  Jerewan: 'Yerevan', Wien: 'Vienna', Brüssel: 'Brussels', Peking: 'Beijing', Havanna: 'Havana', Nikosia: 'Nicosia', Prag: 'Prague', Dschibuti: 'Djibouti',
  Kopenhagen: 'Copenhagen', Algier: 'Algiers', Kairo: 'Cairo', 'Addis Abeba': 'Addis Ababa', Tiflis: 'Tbilisi', Athen: 'Athens', 'Guatemala-Stadt': 'Guatemala City',
  'Neu-Delhi': 'New Delhi', Bagdad: 'Baghdad', Teheran: 'Tehran', Rom: 'Rome', Tokio: 'Tokyo', Bischkek: 'Bishkek', Pjöngjang: 'Pyongyang', 'Kuwait-Stadt': 'Kuwait City',
  Luxemburg: 'Luxembourg', Tripolis: 'Tripoli', 'Mexiko-Stadt': 'Mexico City', Maskat: 'Muscat', 'Panama-Stadt': 'Panama City', Warschau: 'Warsaw', Ostjerusalem: 'East Jerusalem',
  Lissabon: 'Lisbon', Bukarest: 'Bucharest', Belgrad: 'Belgrade', Moskau: 'Moscow', Riad: 'Riyadh', Khartum: 'Khartoum', Singapur: 'Singapore', Mogadischu: 'Mogadishu',
  Damaskus: 'Damascus', Duschanbe: 'Dushanbe', 'Aşgabat': 'Ashgabat', Taipeh: 'Taipei', Kiew: 'Kyiv', Taschkent: 'Tashkent', Vatikanstadt: 'Vatican City', Sanaa: "Sana'a",
  'Santiago de Chile': 'Santiago',
};
let enRegion = null;
function worldLang() {
  if (!WORLD) return;
  const en = lang() === 'en';
  if (en && !enRegion) try { enRegion = new Intl.DisplayNames(['en'], { type: 'region' }); } catch { enRegion = { of: () => '' }; }
  for (const c of WORLD.countries) {
    let n = c.de;
    if (en) { try { n = EN_COUNTRY[c.iso] || enRegion.of(c.iso) || c.de; } catch { n = c.de; } if (n === c.iso) n = c.de; }
    c.name = n;
    c.cap.name = en ? EN_CAPITAL[c.cap.de] || c.cap.de : c.cap.de;
  }
  WORLD.countries.sort((a, b) => a.name.localeCompare(b.name, LOC()));
}

function inRing(r, y, x) {
  let ins = false;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
    const [yi, xi] = r[i], [yj, xj] = r[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) ins = !ins;
  }
  return ins;
}
const inPolys = (polys, y, x) => polys.some(p => inRing(p[0], y, x) && !p.slice(1).some(h => inRing(h, y, x)));
const inBox = (b, y, x, m = 0) => y >= b[0] - m && y <= b[2] + m && x >= b[1] - m && x <= b[3] + m;

function distKm(a, b) {
  const R = 6371, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

// Abstand eines Punkts zur nächsten Grenzlinie in km (flach gerechnet, reicht für wenige Kilometer)
function edgeKm(polys, y, x) {
  const kx = 111.32 * Math.cos((y * Math.PI) / 180), ky = 110.57;
  let best = Infinity;
  for (const p of polys) for (const r of p) for (let i = 1; i < r.length; i++) {
    const ax = (r[i - 1][1] - x) * kx, ay = (r[i - 1][0] - y) * ky, bx = (r[i][1] - x) * kx, by = (r[i][0] - y) * ky;
    const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
    const t = L ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L)) : 0;
    best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
  }
  return best;
}

// Ländernamen, wie die Ortssuche sie liefert, wenn sie vom Namen in der Länderliste abweichen
const COUNTRY_ALIAS = {
  'vereinigte staaten von amerika': 'US', 'usa': 'US', 'volksrepublik china': 'CN', "côte d'ivoire": 'CI', 'côte d’ivoire': 'CI',
  'tschechische republik': 'CZ', 'republik moldau': 'MD', 'moldau': 'MD', 'moldawien': 'MD', 'timor-leste': 'TL', 'cabo verde': 'CV',
  'palästinensische autonomiegebiete': 'PS', 'staat palästina': 'PS', 'vatikan': 'VA', 'russische föderation': 'RU',
  'großbritannien': 'GB', 'mikronesien': 'FM', 'brunei darussalam': 'BN', 'brunei': 'BN', 'swasiland': 'SZ', 'birma': 'MM',
  'republik china': 'TW', 'republik kosovo': 'XK',
  'kongo-brazzaville': 'CG', 'kongo-kinshasa': 'CD', 'demokratische republik kongo': 'CD', 'republik kongo': 'CG',
};
// Land eines Standorts, in dieser Reihenfolge: Ländercode aus der Ortssuche, Land am Ende des Ortsnamens
// (z. B. „Marienplatz, München, Deutschland“), Grenzen. Orte an der Küste oder direkt an einer Grenze fallen durch die
// vereinfachten Grenzen manchmal knapp heraus: bis 25 km zählt das nächste Land.
const countryCache = new Map();
function countryOf(l) {
  const key = `${l.lat},${l.lon},${l.cc || ''},${l.name}`;
  if (countryCache.has(key)) return countryCache.get(key);
  if (!WORLD.byName) {
    // Die Ortssuche liefert Ländernamen in der App-Sprache: deutsche und englische Namen erkennen
    WORLD.byName = new Map(WORLD.countries.map(c => [c.de.toLocaleLowerCase('de'), c.iso]));
    try { const en = new Intl.DisplayNames(['en'], { type: 'region' }); for (const c of WORLD.countries) { const n = (EN_COUNTRY[c.iso] || en.of(c.iso) || '').toLocaleLowerCase('en'); if (n && !WORLD.byName.has(n)) WORLD.byName.set(n, c.iso); } } catch { /* nur deutsche Namen */ }
    for (const [k, v] of Object.entries({ 'united states of america': 'US', 'people\'s republic of china': 'CN', 'czech republic': 'CZ', 'russian federation': 'RU', 'great britain': 'GB', 'republic of the congo': 'CG', 'democratic republic of the congo': 'CD', 'palestinian territory': 'PS', 'vatican': 'VA', 'turkey': 'TR', 'türkiye': 'TR', 'ivory coast': 'CI', 'burma': 'MM', 'swaziland': 'SZ', 'east timor': 'TL' })) if (!WORLD.byName.has(k)) WORLD.byName.set(k, v);
    for (const [k, v] of Object.entries(COUNTRY_ALIAS)) WORLD.byName.set(k, v);
  }
  let iso = null;
  const cc = l.cc?.toUpperCase();
  const tail = String(l.name || '').split(',').pop().trim().toLocaleLowerCase('de');
  const { lat: y, lon: x } = l;
  if (cc && WORLD.byIso.has(cc)) iso = cc;
  else if (cc && WORLD.terr[cc]) iso = WORLD.terr[cc];
  else if (WORLD.byName.has(tail)) iso = WORLD.byName.get(tail);
  else {
    // Kleinstaaten ohne eigene Fläche in den Daten (Vatikanstadt): Umkreis um die Hauptstadt
    iso = WORLD.countries.find(c => !c.polys.length && distKm(l, c.cap) <= 0.3)?.iso
      || WORLD.countries.find(c => inBox(c.box, y, x) && inPolys(c.polys, y, x))?.iso || null;
    if (!iso && !WORLD.other.some(o => inBox(o.box, y, x) && inPolys(o.polys, y, x))) {
      let best = 25;
      for (const c of WORLD.countries) {
        if (!c.polys.length || !inBox(c.box, y, x, 0.3)) continue;
        const d = edgeKm(c.polys, y, x);
        if (d < best) { best = d; iso = c.iso; }
      }
    }
  }
  countryCache.set(key, iso);
  return iso;
}

// Ab wann ein Eintrag mit Standort zählt: Mehrtägiges ab dem Beginn, Termine nach ihrem Ende (ohne Endzeit nach einer Stunde,
// ganztägig ab dem nächsten Tag), Notizen ab ihrem Tag, Aufgaben nach dem Abhaken. Gibt den letzten Tag dort zurück oder null.
function visitDay(e, now = new Date()) {
  const n = noteById(e.noteId);
  // Was einer anderen Person zugeordnet ist, war nicht die eigene Reise
  if (!n || (n.who && typeof isMe === 'function' && !isMe(n.who))) return null;
  const today = iso(now), min = now.getHours() * 60 + now.getMinutes();
  const last = endOf(e) < today ? endOf(e) : today;
  if (isRange(e)) {
    const rt = rtimeOf(e);
    return e.date < today || (e.date === today && (!rt || min >= minOf(rt.from))) ? last : null;
  }
  const type = typeOf(n);
  if (type === 'task') return e.status === 'done' ? last : null;
  if (type === 'note') return e.status === 'done' || e.date <= today ? last : null;
  if (e.date < today) return last;
  const t = timeOf(e);
  return e.date === today && t && min >= Math.min(1439, t.to ? minOf(t.to) : minOf(t.from) + 60) ? last : null;
}

// Eine Hauptstadt zählt, wenn ein Ort im selben Land höchstens 10 km von ihr entfernt liegt
// oder die Ortssuche sie als Stadt nennt („Flughafen, Berlin, Deutschland“; die 60 km schließen gleichnamige Orte aus).
function inCapital(l, co) {
  const km = distKm(l, co.cap);
  if (km <= CAP_KM) return true;
  const parts = String(l.name || '').split(',').map(x => fold(x.trim()));
  return km <= 60 && parts.length > 1 && [co.cap.de, EN_CAPITAL[co.cap.de]].some(c => c && fold(c) === parts[parts.length - 2]);
}

// Automatisch erkannt: Tagebuchtage mit Standort (bis heute) und Einträge mit Standort, siehe visitDay.
// Wird jedes Mal aus den Einträgen berechnet: Ort oder Datum geändert, Eintrag gelöscht, alles stimmt sofort wieder.
function travelAuto(man = travelMan()) {
  const c = new Map(), k = new Map();
  // Von Hand ausgeschaltet (x): Was es da schon gab, zählt nicht mehr. Neue Orte und spätere Reisen zählen wieder.
  const hidden = (m, iso2, start, at) => { const o = man[m]?.[iso2]; return !!o?.x && !o.v && at <= o.at && start <= iso(new Date(o.at)); };
  const add = (m, iso2, src, date, title) => {
    const v = m.get(iso2) || { diary: 0, notes: 0, lastDiary: '', lastNotes: '', title: '' };
    v[src]++;
    if (src === 'diary') { if (date > v.lastDiary) v.lastDiary = date; } else if (date > v.lastNotes) { v.lastNotes = date; v.title = title; }
    m.set(iso2, v);
  };
  const visit = (l, src, start, date, at, title) => {
    const iso2 = countryOf(l);
    if (!iso2) return;
    if (!hidden('c', iso2, start, at)) add(c, iso2, src, date, title);
    if (inCapital(l, WORLD.byIso.get(iso2)) && !hidden('k', iso2, start, at)) add(k, iso2, src, date, title);
  };
  const today = todayIso(), now = new Date();
  for (const d of visDiary().values()) { const l = validLoc(d.loc); if (l && d.date <= today) visit(l, 'diary', d.date, d.date, d.locAt || 0); }
  for (const e of S.entries) { const l = validLoc(e.loc), day = l && visitDay(e, now); if (day) visit(l, 'notes', e.date, day, e.locAt || 0, noteById(e.noteId).title); }
  return { c, k };
}

// Von Hand eingetragen, pro Profil: { c: { DE: { v: true, at } }, k: { … } }. at entscheidet beim Zusammenführen zweier Geräte.
// x: ausgeschaltet, obwohl es automatisch erkannt war.
const travelMan = () => S.profile?.travel || { c: {}, k: {} };

function travelState() {
  const man = travelMan(), auto = travelAuto(man);
  const list = WORLD.countries.map(co => {
    const capAuto = auto.k.get(co.iso) || null;
    const cAuto = auto.c.get(co.iso) || null;
    const cap = !!capAuto || !!man.k?.[co.iso]?.v;
    // Wer in der Hauptstadt war, war auch im Land
    const been = !!cAuto || !!man.c?.[co.iso]?.v || cap;
    return { co, been, cap, cAuto, capAuto, cOff: !been && !!man.c?.[co.iso]?.x, capOff: !cap && !!man.k?.[co.iso]?.x };
  });
  return { list, byIso: new Map(list.map(r => [r.co.iso, r])) };
}

async function setTravel(changes) {
  // Frisch gelesen und zusammengeführt: Was gerade vom anderen Gerät kam, bleibt erhalten
  const t = mergeTravel((await DB.get('profiles', S.profile.id))?.travel, travelMan());
  const now = Date.now();
  for (const [m, iso, v, x] of changes) t[m][iso] = { v: !!v, at: now, ...(!v && x ? { x: true } : {}) };
  S.profile.travel = t;
  await DB.put('profiles', S.profile);
}

const autoNote = a => (a.diary ? T('aus deinem Tagebuch, zuletzt {d}', { d: fmtShort(a.lastDiary) }) : T('aus „{n}“, zuletzt {d}', { n: a.title, d: fmtShort(a.lastNotes) }));
const pct = (n, of) => Math.round((n / of) * 100);

function travelDash(st) {
  const total = WORLD.countries.length;
  const been = st.list.filter(r => r.been).length, caps = st.list.filter(r => r.cap).length;
  const bar = (n, label) => `<div class="t-bar" role="progressbar" aria-label="${label}" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${n}" aria-valuetext="${T('{n} Prozent', { n: pct(n, total) })}"><i style="width:${n ? Math.max(2, (n / total) * 100) : 0}%"></i></div>`;
  const rows = CONTINENTS.map(k => {
    const all = st.list.filter(r => r.co.cont === k);
    const b = all.filter(r => r.been).length, c = all.filter(r => r.cap).length;
    return `<li><span class="t-k">${T(k)}</span><span class="t-n">${T('<b>{b}</b> von {n}', { b, n: all.length })}</span><span class="t-c">${c === 1 ? T('1 Hauptstadt') : T('{n} Hauptstädte', { n: c })}</span></li>`;
  }).join('');
  return `
    <div class="t-stats">
      <div class="t-stat">
        <p class="t-big"><b>${been}</b><span>${T('von {n} Ländern', { n: total })}</span><em>${pct(been, total)} %</em></p>
        ${bar(been, T('Länder'))}
        <p class="t-sub">${total - been === 0 ? T('Alle Länder besucht') : T('{n} fehlen noch', { n: total - been })}</p>
      </div>
      <div class="t-stat">
        <p class="t-big"><b>${caps}</b><span>${T('von {n} Hauptstädten', { n: total })}</span><em>${pct(caps, total)} %</em></p>
        ${bar(caps, T('Hauptstädte'))}
        <p class="t-sub">${total - caps === 0 ? T('Alle Hauptstädte besucht') : T('{n} fehlen noch', { n: total - caps })}</p>
      </div>
    </div>
    <ul class="t-cont" aria-label="${T('Nach Kontinent')}">${rows}</ul>`;
}

const fold = s => s.toLocaleLowerCase('de').normalize('NFD').replace(/[̀-ͯ]/g, '');

// Namen, unter denen man ein Land auch sucht
const SEARCH_ALIAS = {
  GB: 'england schottland wales nordirland großbritannien grossbritannien uk', NL: 'holland', US: 'usa amerika vereinigte staaten',
  CZ: 'tschechei', CN: 'volksrepublik', TW: 'republik china', CI: 'elfenbeinkuste ivory coast', MM: 'birma burma',
  SZ: 'swasiland', MK: 'mazedonien', TL: 'osttimor', CV: 'kap verde', VA: 'vatikan', KR: 'korea', KP: 'korea',
  AE: 'emirate dubai', CD: 'kongo', CG: 'kongo', RU: 'russland',
};
const firstLetter = co => fold(co.name)[0].toUpperCase();

// Buchstaben, mit denen mindestens ein Land beginnt (Ä, Ö zählen zu A, O)
function travelLetters() {
  const have = new Set(WORLD.countries.map(firstLetter));
  return [...have].sort().map(l => `<button type="button" data-action="travel-letter" data-l="${l}" aria-pressed="${TRAVEL.letter === l}">${l}</button>`).join('');
}

// Die Liste zeigt erst etwas, wenn man sucht, einen Buchstaben wählt oder alle Länder aufklappt
function travelRows(st) {
  const q = fold(TRAVEL.q.trim());
  const row = r => {
    const auto = r.cAuto || r.capAuto;
    return `<li><button class="t-row" data-action="travel-country" data-iso="${r.co.iso}">
      <i class="t-sw${r.been ? ' on' : ''}" aria-hidden="true"></i>
      <span class="t-rn"><b>${esc(r.co.name)}</b><small>${esc(r.co.cap.name)}${r.cap ? T(', Hauptstadt besucht') : ''}</small></span>
      ${auto ? `<span class="t-auto">${auto.diary ? T('aus deinem Tagebuch') : T('aus deinen Einträgen')}</span>` : ''}
      <span class="sr">${r.been ? T('besucht') : T('noch nicht besucht')}</span>
    </button></li>`;
  };
  if (q) {
    const hits = st.list.filter(r => fold(r.co.name).includes(q) || fold(r.co.cap.name).includes(q) || fold(r.co.de).includes(q) || SEARCH_ALIAS[r.co.iso]?.includes(q));
    return hits.length ? hits.map(row).join('') : `<li class="t-none">${T('Kein Land und keine Hauptstadt passt zu „{q}“.', { q: esc(TRAVEL.q.trim()) })}</li>`;
  }
  if (TRAVEL.all) {
    return CONTINENTS.map(k => {
      const all = st.list.filter(r => r.co.cont === k);
      return `<li class="t-group"><h3>${T(k)} <span>${T('{b} von {n}', { b: all.filter(r => r.been).length, n: all.length })}</span></h3><ul>${all.map(row).join('')}</ul></li>`;
    }).join('');
  }
  if (TRAVEL.letter) return st.list.filter(r => firstLetter(r.co) === TRAVEL.letter).map(row).join('');
  return `<li class="t-none">${T('Suche ein Land oder wähle oben einen Buchstaben.')}</li>`;
}

// Liste und Bedienelemente auf den aktuellen Stand bringen
function travelListUpdate() {
  if (!WORLD || !$('#t-rows')) return;
  $('#t-rows').innerHTML = travelRows(travelState());
  document.querySelectorAll('[data-action=travel-letter]').forEach(b => b.setAttribute('aria-pressed', String(!TRAVEL.q.trim() && !TRAVEL.all && TRAVEL.letter === b.dataset.l)));
  const all = $('#t-all');
  if (all) { all.setAttribute('aria-expanded', String(TRAVEL.all)); all.textContent = TRAVEL.all ? T('Alle Länder ausblenden') : T('Alle Länder anzeigen'); }
}

// Kartenfarben „Salbei“ kommen aus style.css (--map-*), damit hell und dunkel zur App passen
let MAPC = null;
function mapColors() {
  if (MAPC) return MAPC;
  const cs = getComputedStyle(document.documentElement), v = n => cs.getPropertyValue(`--map-${n}`).trim();
  return (MAPC = { ocean: v('ocean'), land: v('land'), border: v('border'), visited: v('visited'), vborder: v('vborder'), other: v('other'), cap: v('cap'), capOff: v('cap-off'), hi: v('hi') });
}
function travelStyle(r) {
  const c = mapColors();
  return { fillColor: r.been ? c.visited : c.land, fillOpacity: 1, color: r.been ? c.vborder : c.border, weight: 0.7, opacity: 1 };
}
// Punkt für kleine Staaten: ohne Rand, damit er nicht wie eine Hauptstadt aussieht
const smallStyle = r => ({ fillColor: r.been ? mapColors().visited : mapColors().land, fillOpacity: 1, stroke: false, radius: 4.5 });
function capStyle(r) {
  const c = mapColors();
  return r.cap
    ? { radius: 3.5, fillColor: c.cap, fillOpacity: 1, color: c.vborder, weight: 1.2 }
    : { radius: 2.4, fillColor: c.land, fillOpacity: 1, color: c.capOff, weight: 1 };
}
const otherStyle = () => ({ fillColor: mapColors().other, fillOpacity: 1, color: mapColors().border, weight: 0.5, opacity: 1, interactive: false });
// Hell/Dunkel gewechselt: Karte neu einfärben
document.addEventListener('hk-theme', () => {
  MAPC = null;
  if (!TRAVEL.map) return;
  for (const o of TRAVEL.other || []) o.setStyle(otherStyle());
  applyTravelMode();
});

async function renderTravel(el) {
  if (MAP.map) { MAP.map.remove(); MAP.map = null; }
  el.classList.add('travel');
  el.style.height = '';
  if (!$('#tmap', el)) {
    el.innerHTML = `${mapBar('visited')}
      <section class="t-dash" id="t-dash" aria-label="${T('Übersicht')}"><p class="t-wait">${T('Länder werden geladen …')}</p></section>
      <div class="t-mapbox"><div id="tmap" class="tmap" role="region" aria-label="${T('Weltkarte der besuchten Länder und Hauptstädte')}"></div></div>
      <div class="t-legend" id="t-legend" aria-hidden="true"></div>
      <section class="t-list" aria-labelledby="t-list-h">
        <h2 id="t-list-h">${T('Länder eintragen')}</h2>
        <p class="help">${T('Tippe ein Land an, um es einzutragen. Orte aus Tagebuch, Terminen und Notizen zählen automatisch: Reisen ab dem ersten Tag, Termine nach dem Ende, Aufgaben nach dem Abhaken.')}</p>
        <label class="sr" for="t-q">${T('Land oder Hauptstadt suchen')}</label>
        <input id="t-q" type="search" autocomplete="off" enterkeyhint="search" placeholder="${T('Land oder Hauptstadt suchen')}" value="${esc(TRAVEL.q)}">
        <div class="t-abc" id="t-abc" role="group" aria-label="${T('Länder nach Anfangsbuchstabe')}"></div>
        <button type="button" class="btn soft t-allbtn" id="t-all" data-action="travel-all" aria-expanded="false" aria-controls="t-rows">${T('Alle Länder anzeigen')}</button>
        <ul class="t-rows" id="t-rows" aria-live="polite"></ul>
      </section>`;
    $('#t-q', el).addEventListener('input', e => {
      TRAVEL.q = e.target.value;
      travelListUpdate();
      // Kurz warten, bis fertig getippt ist, dann zeigt die Karte das gefundene Land
      clearTimeout(TRAVEL.seek);
      TRAVEL.seek = setTimeout(travelSeek, 350);
    });
    // Enter: zusätzlich zur Karte hochscrollen
    $('#t-q', el).addEventListener('keydown', e => {
      if (e.key !== 'Enter') return;
      clearTimeout(TRAVEL.seek);
      if (travelSeek()) $('.t-mapbox')?.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'center' });
    });
  } else {
    el.querySelectorAll('[data-action=map-filter]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.f === 'visited')));
  }
  let ok = true;
  try { await Promise.all([loadWorld(), loadLeaflet()]); } catch { ok = false; }
  const dash = $('#t-dash', el);
  if (!dash) return;
  if (!ok) { dash.innerHTML = `<p class="t-wait">${T('Die Länderkarte konnte nicht geladen werden. Öffne die App einmal mit Internet, danach geht sie auch offline.')}</p>`; return; }
  refreshTravel();
}

// Endet ein Termin oder beginnt eine Reise, während „Wo war ich“ offen ist, erscheint das Land von selbst
const travelSig = st => st.list.filter(r => r.been).map(r => r.co.iso + (r.cap ? '*' : '')).join();
function travelTick() {
  if (document.hidden || S.screen !== 'app' || S.view !== 'map' || !WORLD || !$('#t-dash')) return;
  if (travelSig(travelState()) !== TRAVEL.sig) refreshTravel();
}
setInterval(travelTick, 60000);
document.addEventListener('visibilitychange', travelTick);

// Zahlen, Liste und Kartenfarben neu, ohne die Seite neu aufzubauen: Karte und Scrollstand bleiben, wo sie sind
function refreshTravel() {
  const el = $('#view'), dash = $('#t-dash', el || document);
  if (!WORLD || !dash || !el.classList.contains('travel')) return;
  const st = travelState();
  TRAVEL.sig = travelSig(st);
  dash.innerHTML = travelDash(st);
  const abc = $('#t-abc', el);
  if (abc && (!abc.firstChild || abc.dataset.lang !== lang())) { abc.innerHTML = travelLetters(); abc.dataset.lang = lang(); }
  travelListUpdate();
  paintTravelMap($('#tmap', el), st);
}

const WORLD_VIEW = [[-56, -168], [74, 178]];

function paintTravelMap(box, st) {
  if (TRAVEL.map && TRAVEL.map.getContainer() !== box) { TRAVEL.map.remove(); TRAVEL.map = null; }
  if (!TRAVEL.map) {
    // Eine Zeichenfläche für alles und etwas Spielraum beim Tippen, damit Flächen und kleine Punkte gut zu treffen sind.
    // Das Mausrad zoomt erst nach einem Klick in die Karte, vorher scrollt es die Seite.
    const m = L.map(box, {
      renderer: L.canvas({ tolerance: 8 }), minZoom: 0.5, maxZoom: 7, zoomSnap: 0.5, worldCopyJump: false,
      maxBounds: [[-62, -200], [86, 200]], maxBoundsViscosity: 0.8, scrollWheelZoom: false, zoomControl: false,
    });
    L.control.zoom({ zoomInTitle: T('Vergrößern'), zoomOutTitle: T('Verkleinern') }).addTo(m);
    // Oben rechts: „Anzeigen“ öffnet eine Liste mit Häkchen für Länder und Hauptstädte und dem Sprung zur ganzen Welt
    const Home = L.Control.extend({
      onAdd() {
        const d = L.DomUtil.create('div', 't-ctl');
        d.innerHTML = `<button type="button" class="t-home" aria-haspopup="true" aria-expanded="false" aria-controls="t-menu">${T('Anzeigen')}<i aria-hidden="true"></i></button>
          <div class="t-menu" id="t-menu" role="menu" aria-label="${T('Was die Karte zeigt')}" hidden>
            <button type="button" role="menuitemcheckbox" data-show="c" aria-checked="${TRAVEL.show.c}">${T('Länder')}</button>
            <button type="button" role="menuitemcheckbox" data-show="k" aria-checked="${TRAVEL.show.k}">${T('Hauptstädte')}</button>
            <hr>
            <button type="button" role="menuitem" class="t-world">${T('Ganze Welt')}</button>
          </div>`;
        L.DomEvent.disableClickPropagation(d);
        L.DomEvent.disableScrollPropagation(d);
        const btn = d.querySelector('.t-home'), menu = d.querySelector('.t-menu');
        const show = on => {
          menu.hidden = !on;
          btn.setAttribute('aria-expanded', String(on));
          if (on) menu.querySelector('button')?.focus();
        };
        btn.addEventListener('click', () => show(menu.hidden));
        menu.addEventListener('click', e => {
          const it = e.target.closest('button');
          if (!it) return;
          if (it.dataset.show) {
            // Häkchen setzen oder entfernen, die Liste bleibt offen
            TRAVEL.show[it.dataset.show] = !TRAVEL.show[it.dataset.show];
            it.setAttribute('aria-checked', String(TRAVEL.show[it.dataset.show]));
            applyTravelMode();
          } else {
            show(false);
            btn.focus();
            m.fitBounds(WORLD_VIEW);
          }
        });
        d.addEventListener('keydown', e => {
          if (e.key === 'Escape' && !menu.hidden) { show(false); btn.focus(); }
          if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !menu.hidden) {
            const items = [...menu.querySelectorAll('button')], i = items.indexOf(document.activeElement);
            items[(i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length].focus();
            e.preventDefault();
          }
        });
        document.addEventListener('pointerdown', e => { if (!menu.hidden && !d.contains(e.target)) show(false); });
        return d;
      },
    });
    new Home({ position: 'topright' }).addTo(m);
    m.attributionControl.setPrefix(false).addAttribution(`${T('Grenzen:')} <a href="https://www.naturalearthdata.com" target="_blank" rel="noopener">Natural Earth</a>`);
    box.addEventListener('pointerdown', () => m.scrollWheelZoom.enable());
    box.addEventListener('mouseleave', () => m.scrollWheelZoom.disable());
    m.fitBounds(WORLD_VIEW);
    TRAVEL.map = m;
    TRAVEL.layers = new Map();
    MAPC = null;
    TRAVEL.other = WORLD.other.map(o => L.polygon(o.polys, otherStyle()).addTo(m));
    // Reihenfolge = Zeichenreihenfolge: erst Flächen, dann Punkte für kleine Staaten, oben die Hauptstädte
    const entries = WORLD.countries.map(co => {
      const r = st.byIso.get(co.iso);
      const open = () => openTravelCountry(co.iso);
      const poly = co.polys.length ? L.polygon(co.polys, travelStyle(r)).bindTooltip(co.name, { sticky: true, className: 't-tip' }).on('click', open).addTo(m) : null;
      return { co, r, open, poly };
    });
    for (const e of entries) {
      // Kleine Staaten bekommen einen Punkt, sobald man dort war, damit man sie auch weit herausgezoomt sieht
      e.small = e.co.small ? L.circleMarker([e.co.label[0], e.co.label[1]], smallStyle(e.r)).bindTooltip(e.co.name, { className: 't-tip' }).on('click', e.open) : null;
    }
    for (const e of entries) {
      e.cap = L.circleMarker([e.co.cap.lat, e.co.cap.lon], capStyle(e.r)).bindTooltip(`${e.co.cap.name} (${e.co.name})`, { className: 't-tip' }).on('click', e.open);
      TRAVEL.layers.set(e.co.iso, { poly: e.poly, small: e.small, cap: e.cap });
    }
    TRAVEL.labels = L.layerGroup().addTo(m);
    m.on('zoomend moveend', placeCapLabels);
  }
  applyTravelMode(st);
}

// Farben und sichtbare Punkte je nach Häkchen: Länder (Standard an), Hauptstädte (Standard aus)
function applyTravelMode(st = travelState()) {
  const m = TRAVEL.map;
  if (!m) return;
  const showC = TRAVEL.show.c, showK = TRAVEL.show.k;
  for (const [iso, ly] of TRAVEL.layers) {
    const r = st.byIso.get(iso);
    // Ohne Häkchen bei Länder bleiben alle Länder grau, damit nur die Hauptstädte etwas aussagen
    ly.poly?.setStyle({ ...(showC ? travelStyle(r) : { ...travelStyle(r), fillColor: mapColors().land, color: mapColors().border }), ...(TRAVEL.hi === iso ? T_HI() : {}) });
    // Nur besuchte kleine Staaten bekommen einen Punkt. Die übrigen Inseln sieht man erst beim Heranzoomen (graue Punkte verwirrten nur).
    if (ly.small) { ly.small.setStyle(smallStyle(r)); if (showC && r.been) ly.small.addTo(m); else ly.small.remove(); }
    ly.cap.setStyle(capStyle(r));
    ly.cap.setRadius(capStyle(r).radius);
    if (showK) ly.cap.addTo(m); else ly.cap.remove();
  }
  // Hauptstädte immer obenauf zeichnen
  if (showK) for (const ly of TRAVEL.layers.values()) ly.cap.bringToFront();
  placeCapLabels();
  const lg = $('#t-legend');
  if (lg) lg.innerHTML = (showC ? `<p><span><i class="t-sw on"></i>${T('Land besucht')}</span><span><i class="t-sw"></i>${T('Land noch nicht')}</span></p>` : '')
    + (showK ? `<p><span><i class="t-dot on"></i>${T('Hauptstadt besucht')}</span><span><i class="t-dot"></i>${T('Hauptstadt noch nicht')}</span></p>` : '');
}

// Gefundenes Land: dunkler, dicker Rand
const T_HI = () => ({ color: mapColors().hi, weight: 2.2, opacity: 1 });

// Bestes Suchergebnis: genauer Treffer beim Land, dann bei der Hauptstadt, dann Land, das so anfängt, dann irgendein Treffer
function travelBestHit() {
  const q = fold(TRAVEL.q.trim());
  if (q.length < 2 || !WORLD) return null;
  const cs = WORLD.countries;
  const byCap = c => fold(c.cap.name) === q || fold(c.cap.name).startsWith(q);
  const co = cs.find(c => fold(c.name) === q) || cs.find(c => fold(c.de) === q) || cs.find(c => fold(c.cap.name) === q)
    || cs.find(c => fold(c.name).startsWith(q)) || cs.find(c => SEARCH_ALIAS[c.iso]?.split(' ').includes(q)) || cs.find(c => fold(c.cap.name).startsWith(q))
    || cs.find(c => fold(c.name).includes(q) || fold(c.cap.name).includes(q) || SEARCH_ALIAS[c.iso]?.includes(q));
  return co ? { co, cap: !fold(co.name).startsWith(q) && byCap(co) } : null;
}

// Karte zum gesuchten Land (bzw. zur gesuchten Hauptstadt) bewegen und das Land hervorheben
function travelSeek() {
  const m = TRAVEL.map, hit = travelBestHit();
  const prev = TRAVEL.hi;
  TRAVEL.hi = hit?.co.iso || null;
  if (!m) return false;
  if (prev !== TRAVEL.hi) applyTravelMode();
  if (!hit) return false;
  const { co } = hit;
  const anim = { animate: !matchMedia('(prefers-reduced-motion: reduce)').matches };
  if (hit.cap || !co.polys.length) { m.setView([co.cap.lat, co.cap.lon], Math.max(m.getZoom(), hit.cap ? 6 : 5.5), anim); return true; }
  // Größte Teilfläche nehmen, damit Überseegebiete (z. B. bei Frankreich) die Ansicht nicht aufblähen
  let best = null, area = -1;
  for (const p of co.polys) {
    const b = L.latLngBounds(p[0]);
    const a = (b.getNorth() - b.getSouth()) * (b.getEast() - b.getWest());
    if (a > area) { area = a; best = b; }
  }
  m.fitBounds(best, { ...anim, maxZoom: 6, padding: [24, 24] });
  // Hervorgehobenen Rand über die Nachbarn legen, Hauptstädte bleiben obenauf
  TRAVEL.layers.get(co.iso)?.poly?.bringToFront();
  if (TRAVEL.show.k) for (const ly of TRAVEL.layers.values()) ly.cap.bringToFront();
  return true;
}

// Hauptstadtnamen ab einer mittleren Zoomstufe, nur so viele, wie ohne Überlappen hinpassen.
// Besuchte Hauptstädte und große Länder zuerst.
function placeCapLabels() {
  const m = TRAVEL.map;
  if (!m || !TRAVEL.labels) return;
  TRAVEL.labels.clearLayers();
  if (!TRAVEL.show.k || m.getZoom() < 3) return;
  const st = travelState(), size = m.getSize(), taken = [];
  const order = WORLD.countries.slice().sort((a, b) => (st.byIso.get(b.iso).cap - st.byIso.get(a.iso).cap) || (a.small - b.small));
  for (const co of order) {
    const pt = m.latLngToContainerPoint([co.cap.lat, co.cap.lon]);
    const w = co.cap.name.length * 6.4 + 6, h = 15;
    const box = [pt.x + 5, pt.y - h / 2, pt.x + 5 + w, pt.y + h / 2];
    if (box[2] < 0 || box[0] > size.x || box[3] < 0 || box[1] > size.y) continue;
    if (taken.some(t => box[0] < t[2] + 3 && box[2] + 3 > t[0] && box[1] < t[3] && box[3] > t[1])) continue;
    taken.push(box, [pt.x - 4, pt.y - 4, pt.x + 4, pt.y + 4]);
    L.marker([co.cap.lat, co.cap.lon], {
      interactive: false, keyboard: false,
      icon: L.divIcon({ className: 't-cap', html: esc(co.cap.name), iconSize: null, iconAnchor: [-5, 8] }),
    }).addTo(TRAVEL.labels);
  }
}

function openTravelCountry(iso) {
  const co = WORLD?.byIso.get(iso);
  if (!co) return;
  const body = () => {
    const r = travelState().byIso.get(iso);
    const cSrc = r.cAuto || r.capAuto, kSrc = r.capAuto, off = T('Von dir ausgeschaltet. Ein neuer Ort dort zählt wieder.');
    const cNote = cSrc ? T('Automatisch {a}', { a: autoNote(cSrc) }) : r.cOff ? off : r.cap ? T('Zählt, weil du in der Hauptstadt warst') : '';
    const kNote = kSrc ? T('Automatisch {a}', { a: autoNote(kSrc) }) : r.capOff ? off : T('Zählt automatisch, sobald ein Standort in {c} oder höchstens {km} km entfernt liegt', { km: CAP_KM, c: co.cap.name });
    return `
      <div class="t-opts">
        <label class="t-opt">
          <input type="checkbox" role="switch" data-k="c" aria-label="${T('Hier war ich')}"${cNote ? ' aria-describedby="t-cn"' : ''} ${r.been ? 'checked' : ''}>
          <span><b>${T('Hier war ich')}</b>${cNote ? `<small id="t-cn">${esc(cNote)}</small>` : ''}</span>
        </label>
        <label class="t-opt">
          <input type="checkbox" role="switch" data-k="k" aria-label="${T('In der Hauptstadt {c} war ich', { c: esc(co.cap.name) })}" aria-describedby="t-kn" ${r.cap ? 'checked' : ''}>
          <span><b>${T('In der Hauptstadt war ich')}</b><small id="t-kn">${esc(kNote)}</small></span>
        </label>
      </div>
      ${cSrc ? `<p class="help">${T('Automatisch erkannt, aber du warst nicht dort? Schalte es hier aus. Der Eintrag und sein Ort bleiben erhalten.')}</p>` : ''}`;
  };
  const bind = () => modalLayer.querySelectorAll('[data-k]').forEach(inp => inp.addEventListener('change', async () => {
    const on = inp.checked, k = inp.dataset.k;
    // Land aus: auch die Hauptstadt aus. Hauptstadt an: das Land gleich mit eintragen.
    const r = travelState().byIso.get(iso), cx = !!(r.cAuto || r.capAuto), kx = !!r.capAuto;
    const ch = k === 'c' ? (on ? [['c', iso, true]] : [['c', iso, false, cx], ['k', iso, false, kx]]) : (on ? [['k', iso, true], ['c', iso, true]] : [['k', iso, false, kx]]);
    await setTravel(ch);
    refreshTravel();
    // Nur den Inhalt austauschen, das Fenster bleibt offen und ruhig
    const wrap = modalLayer.querySelector('.t-mbody');
    if (!wrap) return;
    wrap.innerHTML = body();
    bind();
    wrap.querySelector(`[data-k="${k}"]`)?.focus();
  }));
  openModal(`
    <h2 class="m-title">${esc(co.name)}</h2>
    <p class="t-msub">${T('{k}, Hauptstadt {c}', { k: esc(T(co.cont)), c: esc(co.cap.name) })}</p>
    <div class="t-mbody">${body()}</div>
    <div class="m-actions"><button class="btn primary" data-action="close-modal">${T('Fertig')}</button></div>`);
  bind();
}

/* ---------- Modals & Toast ---------- */

let modalClose = null, modalReturn = null;

// Solange ein Dialog offen ist, ist alles dahinter gesperrt: nicht antippbar, nicht per Tastatur oder Screenreader erreichbar
const behindModal = on => ['app', 'sheet-layer', 'page-layer'].forEach(id => { const el = document.getElementById(id); if (el) el.inert = on; });
function openModal(html, { wide = false, page = false, onClose, label = null } = {}) {
  closeModal();
  // Nach dem Schließen geht der Fokus dorthin zurück, wo er vorher war
  modalReturn = document.activeElement !== document.body ? document.activeElement : null;
  modalLayer.innerHTML = `<div class="backdrop" data-action="close-modal"></div><div class="modal ${wide ? 'wide' : ''}${page ? ' page' : ''}" role="dialog" aria-modal="true"${page ? ' aria-labelledby="page-title"' : label ? ` aria-labelledby="${label}"` : ''}>${html}</div>`;
  modalLayer.hidden = false;
  bgLock();
  behindModal(true);
  modalClose = onClose || null;
  const box = modalLayer.querySelector('.modal');
  // Jeder Dialog hat einen vorlesbaren Namen: seine Überschrift
  if (!box.hasAttribute('aria-labelledby')) { const h = box.querySelector('h1, h2, .m-title'); if (h) { h.id ||= 'm-title-auto'; box.setAttribute('aria-labelledby', h.id); } }
  box._snap = modalSnap(box);
  requestAnimationFrame(() => modalLayer.classList.add('in'));
  const f = modalLayer.querySelector('input:not([type=radio]):not([type=hidden]), button.btn.primary, .modal button');
  if (f) f.focus({ preventScroll: true });
}

// Eingaben in Formular-Dialogen, um beim Wegwischen Ungespeichertes zu erkennen
const modalSnap = box => [...box.querySelectorAll('form.m-form :is(input, textarea, select):not([type=hidden]):not([type=search])')].map(i => /^(checkbox|radio)$/.test(i.type) ? +i.checked : i.value).join('\u0001');
const modalDirty = box => box._snap !== undefined && modalSnap(box) !== box._snap;
// Rückfrage im Dialog selbst (es gibt nur eine Dialog-Ebene)
function askDiscard(box) {
  if (box.querySelector('.m-discard')) return;
  box.insertAdjacentHTML('afterbegin', `<div class="m-discard" role="alert"><span>${T('Änderungen verwerfen?')}</span><div class="m-actions"><button type="button" class="btn soft sm" data-keep>${T('Weiter bearbeiten')}</button><button type="button" class="btn danger solid sm" data-drop>${T('Verwerfen')}</button></div></div>`);
  box.scrollTop = 0;
  const bar = box.querySelector('.m-discard');
  bar.querySelector('[data-keep]').addEventListener('click', () => bar.remove());
  bar.querySelector('[data-drop]').addEventListener('click', () => closeModal());
  bar.querySelector('[data-keep]').focus({ preventScroll: true });
}

let tapGuardT = 0;
function closeModal() {
  if (modalLayer.hidden) return;
  // Ein schneller zweiter Tipp soll nicht in der Ansicht dahinter landen
  document.body.classList.add('tap-guard');
  clearTimeout(tapGuardT);
  tapGuardT = setTimeout(() => document.body.classList.remove('tap-guard'), 450);
  modalLayer.classList.remove('in');
  modalLayer.hidden = true;
  modalLayer.innerHTML = '';
  behindModal(false);
  bgLock();
  const cb = modalClose, back = modalReturn;
  modalClose = modalReturn = null;
  if (cb) cb();
  const lost = () => !document.activeElement || document.activeElement === document.body;
  if (modalLayer.hidden && lost()) refind(back)?.focus({ preventScroll: true });
  // Wird die Ansicht erst danach neu gezeichnet, noch einmal suchen; sonst auf die Überschrift der Ansicht
  setTimeout(() => { if (modalLayer.hidden && pageLayer.hidden && lost()) (refind(back) || viewFocus())?.focus({ preventScroll: true }); }, 300);
}
function viewFocus() {
  if (!sheetLayer.hidden && sheetOpen) return $('#sheet-layer h2, #sheet-layer [data-action=sheet-close]');
  const h = $('#app .cal-pick-btn') || $('#view h1, #view h2, #app h1, #app h2');
  if (h && !h.matches('button, a, input')) h.tabIndex = -1;
  return h;
}

// Wurde die Ansicht inzwischen neu gezeichnet, ist der alte Knopf weg: denselben Knopf über id oder
// Aktion plus Kennung wiederfinden (nicht irgendeinen mit gleichem Namen)
function refind(el) {
  if (!el) return null;
  if (el.isConnected) return el;
  if (el.id) return document.getElementById(el.id);
  const a = el.dataset?.action;
  if (!a) return null;
  const keys = ['id', 'date', 't', 'k', 'f', 'tab'].filter(k => el.dataset[k] !== undefined);
  const sel = `[data-action="${CSS.escape(a)}"]` + keys.map(k => `[data-${k}="${CSS.escape(el.dataset[k])}"]`).join('');
  const hits = [...document.querySelectorAll(sel)].filter(x => !modalLayer.contains(x));
  return hits.length === 1 ? hits[0] : null;
}

function confirmDialog({ title, text, ok, cancel = 'Abbrechen', danger = true, extra = '' }) {
  return new Promise(resolve => {
    openModal(`
      <h2 class="m-title">${esc(T(title))}</h2>
      <p class="m-text">${esc(T(text))}</p>
      <div class="m-actions">
        <button class="btn soft" data-r="0">${esc(T(cancel))}</button>
        ${extra ? `<button class="btn soft" data-r="2">${esc(T(extra))}</button>` : ''}
        <button class="btn ${danger ? 'danger solid' : 'primary'}" data-r="1">${esc(T(ok))}</button>
      </div>`, { onClose: () => resolve(null) }); // weggeklickt: null, „Abbrechen“-Knopf: false
    modalLayer.querySelectorAll('[data-r]').forEach(b => b.addEventListener('click', () => {
      modalClose = null;
      closeModal();
      resolve(b.dataset.r === '2' ? 'extra' : b.dataset.r === '1');
    }));
  });
}

function formDialog({ title, body, ok, validate }) {
  return new Promise(resolve => {
    openModal(`
      <form class="m-form" novalidate>
        <h2 class="m-title">${esc(T(title))}</h2>
        ${body}
        <p class="m-error" role="alert"></p>
        <div class="m-actions">
          <button type="button" class="btn soft" data-cancel>${T('Abbrechen')}</button>
          <button class="btn primary">${esc(T(ok))}</button>
        </div>
      </form>`, { onClose: () => resolve(null) });
    const form = $('.m-form', modalLayer);
    $('[data-cancel]', form).addEventListener('click', () => closeModal());
    // Fehler direkt unter dem Feld zeigen; allgemeine Fehler unten, aber ins Bild geholt
    const clearErr = () => { $('.m-error', form).textContent = ''; form.querySelectorAll('.f-err').forEach(e => e.remove()); form.querySelectorAll('[aria-describedby^=ferr-]').forEach(e => e.removeAttribute('aria-describedby')); form.querySelectorAll('[aria-invalid]').forEach(e => e.removeAttribute('aria-invalid')); };
    // Beim Tippen verschwindet der Hinweis, behält aber seinen Platz – sonst rutscht alles darunter nach oben
    const fadeErr = () => { $('.m-error', form).textContent = ''; form.querySelectorAll('.f-err').forEach(e => { e.style.visibility = 'hidden'; e.removeAttribute('role'); }); form.querySelectorAll('[aria-invalid]').forEach(e => e.removeAttribute('aria-invalid')); };
    form.addEventListener('input', e => { if (e.target.matches('input:not([type=radio]):not([type=checkbox]), textarea')) fadeErr(); });
    form.addEventListener('submit', async ev => {
      ev.preventDefault();
      const fd = new FormData(form);
      const errEl = $('.m-error', form);
      const required = [...form.querySelectorAll('[required]')].find(i => !i.value.trim());
      if (required) {
        const label = required.closest('.field')?.querySelector('span, legend')?.textContent || required.labels?.[0]?.textContent || required.getAttribute('aria-label') || T('das Feld');
        clearErr();
        const fe = document.createElement('p');
        fe.className = 'm-error f-err'; fe.setAttribute('role', 'alert');
        fe.textContent = T('Bitte fülle „{l}“ aus.', { l: label });
        required.setAttribute('aria-invalid', 'true');
        (required.closest('.field') || required).after(fe);
        required.focus();
        fe.scrollIntoView({ block: 'nearest' });
        return;
      }
      // Während die Prüfung läuft (z. B. Anmeldung am Server), zählt ein zweites Tippen oder Enter nicht
      if (form.dataset.busy) return;
      const sub = $('.m-actions .btn.primary', form);
      let err = '';
      if (validate) {
        // aria-disabled statt disabled: der Fokus bleibt auf dem Knopf
        form.dataset.busy = '1';
        sub?.setAttribute('aria-disabled', 'true');
        try { err = await validate(fd); }
        finally { delete form.dataset.busy; sub?.removeAttribute('aria-disabled'); }
      }
      // Gehört die Meldung zu einem Feld ({ field, msg, note }), steht sie direkt darunter; note = Hinweis, kein Fehler
      const inp = err?.field && form.querySelector(`[name="${err.field}"]`);
      if (inp) {
        clearErr();
        const fe = document.createElement('p');
        fe.className = `m-error f-err${err.note ? ' f-note' : ''}`; fe.setAttribute('role', 'alert');
        fe.textContent = T(err.msg);
        if (!err.note) inp.setAttribute('aria-invalid', 'true');
        fe.id = `ferr-${err.field}`; inp.setAttribute('aria-describedby', fe.id);
        (inp.closest('.field, .check-row') || inp).after(fe);
        if (!err.note) inp.focus();
        fe.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        return;
      }
      if (err) { errEl.textContent = T(err.msg || err); errEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); return; }
      modalClose = null;
      closeModal();
      resolve(fd);
    });
  });
}

let toastTimer = null;
let toastLater = null; // läuft, wenn die Rückgängig-Zeit ohne Rückgängig vorbei ist

function flushToastLater() {
  const f = toastLater;
  toastLater = null;
  if (f) Promise.resolve().then(f).catch(e => console.warn(e));
}

function hideToast() {
  clearTimeout(toastTimer);
  flushToastLater();
  $('#toast').classList.remove('show');
  $('#toast').innerHTML = '';
}

// later: erst nach Ablauf der Rückgängig-Zeit ausführen (oder sobald eine andere Meldung kommt)
function toast(msg, undo, later) {
  const el = $('#toast');
  const pid = S.profile?.id || null;
  clearTimeout(toastTimer);
  flushToastLater();
  toastLater = undo && later ? later : null;
  el.innerHTML = `<span>${esc(T(msg))}</span>${undo ? `<button class="toast-undo">${T('Rückgängig')}</button>` : ''}`;
  el.classList.add('show');
  if (undo) {
    $('.toast-undo', el).addEventListener('click', async () => {
      toastGone(el);
      toastLater = null;
      if ((S.profile?.id || null) !== pid) return;
      await undo();
      toast('Wiederhergestellt');
    }, { once: true });
  }
  toastRun(() => { toastGone(el); flushToastLater(); }, undo ? 10000 : 3500);
}
// Solange der Knopf in der Meldung den Fokus oder die Maus hat, bleibt sie stehen
let toastEnd = null;
function toastRun(fn, ms) { toastEnd = { fn, ms }; clearTimeout(toastTimer); toastTimer = setTimeout(fn, ms); }
for (const [on, off] of [['focusin', 'focusout'], ['pointerenter', 'pointerleave']]) {
  $('#toast').addEventListener(on, () => { if ($('.toast-undo')) clearTimeout(toastTimer); });
  $('#toast').addEventListener(off, () => { if ($('#toast').classList.contains('show') && $('.toast-undo') && toastEnd) toastRun(toastEnd.fn, toastEnd.ms); });
}

// Meldung mit einem Knopf (z. B. „Öffnen“)
function toastAct(msg, label, fn) {
  const el = $('#toast');
  clearTimeout(toastTimer);
  flushToastLater();
  toastLater = null;
  el.innerHTML = `<span>${esc(msg)}</span><button class="toast-undo">${T(label)}</button>`;
  el.classList.add('show');
  $('.toast-undo', el).addEventListener('click', () => { toastGone(el); fn(); }, { once: true });
  toastRun(() => toastGone(el), 9000);
}
// Ausblenden und danach leeren, damit „Rückgängig“ nicht per Tab oder Screenreader nachwirkt
let toastGoneT = 0;
function toastGone(el) {
  el.classList.remove('show');
  clearTimeout(toastGoneT);
  toastGoneT = setTimeout(() => { if (!el.classList.contains('show')) el.innerHTML = ''; }, 400);
}

// Meldung wegwischen (seitlich oder vom Rand weg): sie verschwindet, die Aktion gilt dann als bestätigt
(() => {
  const el = $('#toast');
  let p = null;
  el.addEventListener('pointerdown', e => {
    if (!el.classList.contains('show') || e.target.closest('button')) return;
    p = { id: e.pointerId, x: e.clientX, y: e.clientY, dx: 0, dy: 0 };
    el.setPointerCapture?.(e.pointerId);
    el.style.transition = 'none';
  });
  el.addEventListener('pointermove', e => {
    if (!p || e.pointerId !== p.id) return;
    p.dx = e.clientX - p.x; p.dy = e.clientY - p.y;
    const ax = Math.abs(p.dx) > Math.abs(p.dy);
    el.style.transform = ax ? `translate(calc(-50% + ${p.dx}px), 0)` : `translate(-50%, ${p.dy}px)`;
    el.style.opacity = String(Math.max(.2, 1 - Math.max(Math.abs(p.dx), Math.abs(p.dy)) / 160));
  });
  const end = e => {
    if (!p || e.pointerId !== p.id) return;
    const { dx, dy } = p; p = null;
    el.style.transition = ''; el.style.transform = ''; el.style.opacity = '';
    if (Math.abs(dx) < 50 && Math.abs(dy) < 28) return;
    clearTimeout(toastTimer);
    toastGone(el);
    flushToastLater();
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
})();

/* ---------- Kalender-Navigation ---------- */

function shiftCal(dir) {
  const c = S.cursor;
  S.cursor = S.calMode === 'month' ? new Date(c.getFullYear(), c.getMonth() + dir, 1) : addDays(c, 7 * dir);
  // Woche weiterblättern: der gewählte Tag wandert mit (gleicher Wochentag), die Liste daneben passt dann zur Woche
  if (S.calMode === 'week') S.calSel = iso(addDays(parse(calSel()), 7 * dir));
  // Monat ebenso: heute, sonst derselbe Tag im neuen Monat. Liste und Plus-Knopf gelten dann für den Monat im Bild
  else {
    const y = S.cursor.getFullYear(), m = S.cursor.getMonth(), t = new Date();
    S.calSel = t.getFullYear() === y && t.getMonth() === m ? todayIso() : iso(new Date(y, m, Math.min(parse(calSel()).getDate(), new Date(y, m + 1, 0).getDate())));
  }
  S.pick = null;
  renderView();
}

/* ---------- Desktop: Woche als Stundenraster, Ziehen & Ablegen, Doppelklick, Kurztasten ---------- */
const WIDE = matchMedia('(min-width: 900px)');
WIDE.addEventListener?.('change', () => { if (S.screen === 'app' && S.view === 'calendar' && S.calMode === 'week') renderView(); });
const WG_PX = 44;
const toMin = t => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
const fromMin = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

// Abend bis in die Nacht (Party 20:00 bis 2:00, auch als Serie): im Raster zwei Blöcke statt eines Balkens oben
function nightOf(e) {
  const rt = rtimeOf(e), t = timeOf(e);
  if (rt?.to && dayDiff(e.end, e.date) === 1 && rt.to < rt.from) return { from: rt.from, to: rt.to };
  return t?.over ? { from: t.from, to: t.over } : null;
}
// Termine mit Uhrzeit nebeneinander, wenn sie sich überschneiden (wie bei Apple und Google)
function wgLayout(list) {
  const items = list.map(({ e, part }) => {
    const t = timeOf(e), night = nightOf(e), s = part === 2 ? 0 : toMin((night || t).from);
    if (part) return { e, part, s, en: part === 1 ? 1440 : Math.max(toMin(night.to), 20) };
    return { e, s, en: Math.min(1440, t.to ? Math.max(toMin(t.to), s + 20) : s + 60) };
  }).sort((a, b) => a.s - b.s || b.en - a.en);
  let cluster = [], ends = [], clEnd = -1;
  const close = () => { const n = ends.length; cluster.forEach(it => { it.n = n; }); cluster = []; ends = []; };
  for (const it of items) {
    if (it.s >= clEnd) { close(); clEnd = -1; }
    let lane = ends.findIndex(x => x <= it.s);
    if (lane < 0) lane = ends.length;
    ends[lane] = it.en;
    it.lane = lane;
    cluster.push(it);
    clEnd = Math.max(clEnd, it.en);
  }
  close();
  return items;
}

function weekGridHTML(days, byDate, label) {
  const today = todayIso();
  const wl = rangeLanes(days, nightOf);
  const wLanes = wl.ranges.reduce((m, r) => Math.max(m, wl.lane.get(r.id) + 1), 0);
  const now = new Date(), nowMin = now.getHours() * 60 + now.getMinutes();
  const head = days.map(d => {
    const ds = iso(d), list = byDate.get(ds) || [], hol = calHols(ds);
    const cls = ['wg-day', ds === today && 'today', ds === calSel() && 'sel', hol.length && (hol.some(h => h.legal) ? 'hol-day' : 'hol-opt')].filter(Boolean).join(' ');
    return `<button class="${cls}" data-action="cal-sel" data-date="${ds}"${ds === todayIso() ? ' aria-current="date"' : ''} aria-pressed="${ds === calSel()}" aria-label="${label(ds, list)}"><span class="wd">${d.toLocaleDateString(LOC(), { weekday: 'short' }).replace('.', '')}</span><span class="wn">${d.getDate()}</span>${hasDiary(ds) ? '<i class="dot"></i>' : ''}</button>`;
  }).join('');
  const all = days.map((d, col) => {
    const ds = iso(d), list = byDate.get(ds) || [];
    const bars = [...Array(wLanes)].map((_, i) => {
      const r = wl.ranges.find(x => wl.lane.get(x.id) === i && covers(x, ds));
      return r ? barChip(r, ds, { rowStart: col === 0, col }) : '<span class="chip gap" aria-hidden="true"></span>';
    }).join('');
    const untimed = list.filter(e => !isRange(e) && !timeOf(e)).sort((a, b) => specialFirst(a, b) || isOverdue(b) - isOverdue(a));
    return `<div class="wg-allc${ds === calSel() ? ' sel' : ''}" data-action="cal-sel" data-date="${ds}"><span class="chips">${bars}${calHols(ds).map(holChip).join('')}${untimed.map(e => chip(e)).join('')}</span></div>`;
  }).join('');
  const cols = days.map(d => {
    const ds = iso(d), prev = iso(addDays(d, -1));
    const list = (byDate.get(ds) || []).filter(e => e.date === ds && (nightOf(e) || (!isRange(e) && timeOf(e)))).map(e => ({ e, part: nightOf(e) ? 1 : 0 }))
      .concat((byDate.get(prev) || entriesForDay(prev).filter(calShows)).filter(e => e.date === prev && nightOf(e) && nightOf(e).to !== '00:00').map(e => ({ e, part: 2 })));
    const evs = wgLayout(list).map(({ e, part, s, en, lane, n: k }) => {
      const n = noteById(e.noteId), nt = nightOf(e), t = nt ? { from: nt.from, to: null, over: nt.to } : timeOf(e), h = (en - s) * WG_PX / 60;
      return `<button class="wg-ev ${statusClass(e)}${e.virtual ? ' rep' : ''}${h < 34 ? ' short' : ''}${part ? ` night-${part}` : ''}" data-action="ag-edit" data-id="${e.id}" data-eid="${e.id}" style="--c:${colorOf(n.color)};top:${s * WG_PX / 60}px;height:${Math.max(18, h - 2)}px;left:calc(${lane} * 100% / ${k});width:calc(100% / ${k} - 3px)" aria-label="${esc(n.title)}, ${esc(fmtTime(t))}${e.loc?.name ? esc(', ' + T('Ort: {n}', { n: e.loc.name })) : ''}"><b>${esc(n.title)}</b><small>${esc(fmtTime(t))}</small>${e.loc?.name ? `<small class="wg-loc">${esc(e.loc.name)}</small>` : ''}</button>`;
    }).join('');
    return `<div class="wg-col${ds === today ? ' today' : ''}${ds === calSel() ? ' sel' : ''}" data-action="cal-sel" data-date="${ds}">${ds === today ? `<i class="wg-now" style="top:${nowMin * WG_PX / 60}px" aria-hidden="true"></i>` : ''}${evs}</div>`;
  }).join('');
  const hours = [...Array(24)].map((_, h) => `<span style="top:${h * WG_PX}px">${h ? fromMin(h * 60) : ''}</span>`).join('');
  return `<div class="wgrid" style="--hpx:${WG_PX}px">
    <div class="wg-row wg-head"><span class="wg-gut"></span>${head}</div>
    <div class="wg-row wg-all"><span class="wg-gut">${T('Ganztägig')}</span>${all}</div>
    <div class="wg-scroll" id="wg-scroll"><div class="wg-row wg-body"><div class="wg-gut wg-hours" aria-hidden="true">${hours}</div>${cols}</div></div>
  </div>`;
}
// Raster: an der zuletzt gesehenen Stelle bleiben, beim ersten Öffnen ab 7 Uhr (oder dem ersten früheren Termin)
function wgInit() {
  const sc = $('#wg-scroll');
  if (!sc) return;
  if (S.wgTop == null) {
    const first = Math.min(...[...sc.querySelectorAll('.wg-ev:not(.night-2)')].map(x => parseFloat(x.style.top)), 7 * WG_PX);
    S.wgTop = Math.max(0, first - WG_PX / 2);
  }
  sc.scrollTop = S.wgTop;
  sc.addEventListener('scroll', () => { S.wgTop = sc.scrollTop; }, { passive: true });
}

// Ziehen & Ablegen am Desktop: Eintrag auf einen anderen Tag (im Raster auch auf eine andere Uhrzeit)
const noteSnap = nid => ({ nid, n: JSON.parse(JSON.stringify(noteById(nid))), es: JSON.parse(JSON.stringify(S.entries.filter(x => x.noteId === nid))) });
async function restoreSnap(snap) {
  const cur = noteById(snap.nid);
  const skipsOf = n => new Set([n?.recur, ...(n?.recurPast || [])].filter(Boolean).flatMap(r => r.skips || []));
  const a = skipsOf(cur), b = skipsOf(snap.n);
  // Geänderte übersprungene Tage gelten als neueste Wahl, damit ein Abgleich das Rückgängig nicht überstimmt
  const t = Date.now();
  for (const d of new Set([...a, ...b])) if (a.has(d) !== b.has(d)) snap.n.skipAt = { ...(snap.n.skipAt || {}), [d]: t };
  snap.n.updatedAt = t;
  const keep = new Set(snap.es.map(x => x.id));
  const del = S.entries.filter(x => x.noteId === snap.nid && !keep.has(x.id)).map(x => x.id);
  if (del.length) await DB.bulk('entries', { del });
  if (snap.es.length) await DB.bulk('entries', { put: snap.es });
  await DB.put('notes', snap.n);
  S.notes = S.notes.filter(x => x.id !== snap.nid).concat(snap.n);
  S.notes.sort((x, y) => x.title.localeCompare(y.title, LOC()));
  S.entries = S.entries.filter(x => x.noteId !== snap.nid).concat(snap.es);
  refreshAll();
}
function canDrag(id) {
  if (sharedEntryLocked(id)) return false;
  if (id.startsWith('v|')) {
    const [, nid, ds] = id.split('|'), n = noteById(nid);
    return !!n && typeOf(n) !== 'special' && !!n.recur && occursRaw(n.recur, ds) && (!n.shared || n.shared.edit);
  }
  const e = S.entries.find(x => x.id === id);
  return !!e && !isSpecialE(e) && (!e.shared || !!noteById(e.noteId)?.shared?.edit);
}
async function dropMove(id, from, to, time) {
  const virt = id.startsWith('v|');
  const e = virt ? null : S.entries.find(x => x.id === id);
  const nid = virt ? id.split('|')[1] : e?.noteId;
  const n = noteById(nid);
  if (!n) return;
  const delta = dayDiff(to, from);
  const snap = noteSnap(nid);
  let nd;
  if (virt) {
    const ds = id.split('|')[2];
    nd = iso(addDays(parse(ds), delta));
    const t = time === undefined ? timeOf(virtualFor(n, ds) || {}) : time;
    const clash = clashOf(nid, nd, null, t);
    if (clash) { toast(clashText(clash, nid, nd, null, t)); return; }
    const r = await moveOccurrence(nid, ds, { date: nd !== ds ? nd : null, time });
    if (r?.error) { toast(r.error); return; }
  } else if (isRange(e)) {
    nd = iso(addDays(parse(e.date), delta));
    const ne = iso(addDays(parse(e.end), delta));
    const clash = clashOf(nid, nd, ne, null, e);
    if (clash) { toast(clashText(clash, nid, nd, ne, null)); return; }
    e.date = nd; e.end = ne;
    await DB.put('entries', e);
  } else {
    nd = iso(addDays(parse(e.date), delta));
    const t = time === undefined ? timeOf(e) : time;
    const clash = clashOf(nid, nd, null, t, e);
    if (clash) { toast(clashText(clash, nid, nd, null, t)); return; }
    // Kam der alte Tag aus der Wiederholung, fällt er dort aus – sonst stünde er gleich wieder da
    if (nd !== e.date) { const r = ruleFor(n, e.date); if (r && occursRaw(r, e.date) && setSkip(n, e.date, true)) { if (!e.movedFrom) e.movedFrom = e.date; await DB.put('notes', n); } }
    if (nd !== e.date && nd >= todayIso()) e.status = 'planned';
    e.date = nd;
    if (time !== undefined) { if (time) e.time = time; else delete e.time; e.timeAt = Date.now(); }
    await DB.put('entries', e);
  }
  refreshAll();
  toast(T('„{n}“ auf {d} verschoben', { n: n.title, d: fmtShort(nd) + (time ? T(' um {t}', { t: time.from }) : '') }), () => restoreSnap(snap));
}
let dnd = null;
const dndOver = el => { document.querySelectorAll('.dnd-over').forEach(x => x !== el && x.classList.remove('dnd-over')); el?.classList.add('dnd-over'); };
function dndEnd() {
  if (!dnd) return;
  dnd.ghost?.remove();
  dnd.el.classList.remove('dnd-src');
  document.body.classList.remove('dnd');
  dndOver(null);
  dnd = null;
}
document.addEventListener('pointerdown', e => {
  dndEnd();
  if (e.pointerType !== 'mouse' || e.button !== 0 || S.screen !== 'app' || S.view !== 'calendar' || !WIDE.matches) return;
  const c = e.target.closest('#cal-body [data-eid]');
  const from = c?.closest('[data-date]')?.dataset.date;
  if (!c || !from || c.classList.contains('night-2') || !canDrag(c.dataset.eid)) return;
  const r = c.getBoundingClientRect();
  dnd = { id: c.dataset.eid, from, el: c, x: e.clientX, y: e.clientY, ox: e.clientX - r.left, oy: e.clientY - r.top, w: r.width, h: r.height, on: false, to: null, time: undefined };
});
document.addEventListener('pointermove', e => {
  if (!dnd) return;
  if (!dnd.on) {
    if (Math.hypot(e.clientX - dnd.x, e.clientY - dnd.y) < 6) return;
    dnd.on = true;
    const g = dnd.el.cloneNode(true);
    g.classList.add('dnd-ghost');
    g.removeAttribute('data-action');
    Object.assign(g.style, { width: `${dnd.w}px`, height: `${dnd.h}px`, left: '0', top: '0' });
    document.body.append(g);
    dnd.ghost = g;
    dnd.el.classList.add('dnd-src');
    document.body.classList.add('dnd');
  }
  e.preventDefault();
  dnd.ghost.style.transform = `translate(${e.clientX - dnd.ox}px, ${e.clientY - dnd.oy}px)`;
  const tgt = document.elementFromPoint(e.clientX, e.clientY)?.closest('#cal-body [data-date]');
  dnd.to = tgt?.dataset.date || null;
  dnd.time = undefined;
  // Im Stundenraster: neue Uhrzeit in Viertelstunden, die Dauer bleibt
  if (tgt?.classList.contains('wg-col') && dnd.el.classList.contains('wg-ev')) {
    const t0 = timeOf(dnd.id.startsWith('v|') ? virtualFor(noteById(dnd.id.split('|')[1]), dnd.id.split('|')[2]) || {} : S.entries.find(x => x.id === dnd.id) || {});
    if (t0) {
      const top = e.clientY - dnd.oy - tgt.getBoundingClientRect().top;
      const dur = t0.to ? toMin(t0.to) - toMin(t0.from) : t0.over ? 1440 - toMin(t0.from) + toMin(t0.over) : 0;
      const s = Math.max(0, Math.min(1440 - Math.max(t0.over ? 0 : dur, 15), Math.round(top / WG_PX * 4) * 15));
      dnd.time = t0.over ? (s + dur >= 1440 ? { from: fromMin(s), to: null, over: fromMin(s + dur - 1440) } : { from: fromMin(s), to: fromMin(s + dur) }) : { from: fromMin(s), to: t0.to ? fromMin(Math.min(1439, s + dur)) : null };
      const sm = dnd.ghost.querySelector('small');
      if (sm) sm.textContent = fmtTime(dnd.time);
    }
  }
  dndOver(tgt);
});
document.addEventListener('pointerup', () => {
  if (!dnd) return;
  const d = dnd;
  if (!d.on) { dnd = null; return; }
  swallowClick = Date.now();
  dndEnd();
  const sameTime = d.time === undefined || (() => { const v = d.id.startsWith('v|') ? virtualFor(noteById(d.id.split('|')[1]), d.id.split('|')[2]) : S.entries.find(x => x.id === d.id); const t = timeOf(v || {}); return !!t && t.from === d.time.from; })();
  if (!d.to || (d.to === d.from && sameTime)) return;
  dropMove(d.id, d.from, d.to, sameTime ? undefined : d.time);
});
document.addEventListener('pointercancel', dndEnd);

let gridNewT = null;
function gridNew(ds, y) {
  S.calSel = ds;
  plusMenu(ds);
  const m = Math.max(0, Math.min(1380, Math.floor(y / WG_PX * 2) * 30));
  modalLayer.querySelectorAll('.plus-item').forEach(b => { b.dataset.from = fromMin(m); b.dataset.to = fromMin(Math.min(1439, m + 60)); });
}
// Doppelklick auf einen Tag (im Raster: auf eine Uhrzeit) legt etwas Neues an
document.addEventListener('dblclick', e => {
  if (S.screen !== 'app' || S.view !== 'calendar' || !WIDE.matches || !modalLayer.hidden || !pageLayer.hidden) return;
  if (e.target.closest('[data-eid], .wg-ev')) return;
  const day = e.target.closest('#cal-body [data-date]');
  if (!day || day.classList.contains('wg-col')) return; // im Raster reicht ein Klick (siehe cal-sel)
  getSelection?.()?.removeAllRanges?.();
  S.calSel = day.dataset.date;
  plusMenu(day.dataset.date);
  // Im Raster: die angeklickte Uhrzeit (halbe Stunden, 1 Stunde lang) geht an den neuen Termin
  if (day.classList.contains('wg-col')) {
    const m = Math.min(1380, Math.floor((e.clientY - day.getBoundingClientRect().top) / WG_PX * 2) * 30);
    modalLayer.querySelectorAll('.plus-item').forEach(b => { b.dataset.from = fromMin(m); b.dataset.to = fromMin(Math.min(1439, m + 60)); });
  }
});

// Kurztasten am Desktop: T heute, J/K oder Pfeile vor und zurück, W Woche, M Monat, C neu, ⌘Z / Strg+Z rückgängig
document.addEventListener('keydown', e => {
  if (S.screen !== 'app' || e.altKey || e.defaultPrevented) return;
  const typing = e.target.closest?.('input, textarea, select, [contenteditable]');
  if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === 'z') {
    const u = !typing && $('#toast.show .toast-undo');
    if (u) { e.preventDefault(); u.click(); }
    return;
  }
  if (e.metaKey || e.ctrlKey || e.shiftKey || typing || e.repeat) return;
  if (!modalLayer.hidden || !pageLayer.hidden || S.pick || S.calFilterOpen || (sheetOpen && !sideSheet())) return;
  const k = e.key.toLowerCase();
  if (S.view === 'calendar') {
    if (k === 't') { S.cursor = new Date(); S.calSel = todayIso(); S.pick = null; renderView(); animateCal(0); }
    else if (k.startsWith('arrow') && e.target.closest?.('#cal-body')) {
      // Im Monat wandert der Fokus mit den Pfeiltasten von Tag zu Tag, Enter wählt ihn aus
      const day = S.calMode === 'month' && e.target.closest('[data-date]');
      const to = day && document.querySelector(`#cal-body [data-date="${iso(addDays(parse(day.dataset.date), { arrowleft: -1, arrowright: 1, arrowup: -7, arrowdown: 7 }[k]))}"]`);
      if (!to) return;
      to.focus();
    } else if (k === 'j' || k === 'arrowright' || k === 'k' || k === 'arrowleft') {
      actions[k === 'j' || k === 'arrowright' ? 'cal-next' : 'cal-prev']();
    }
    else if (k === 'w' || k === 'm') { const mode = k === 'w' ? 'week' : 'month'; if (S.calMode !== mode) actions['cal-mode']({ dataset: { mode } }); }
    else if (k === 'c' || k === 'n') actions['fab-add']();
    else return;
    e.preventDefault();
  } else if (S.view === 'notes' && (k === 'c' || k === 'n')) { e.preventDefault(); actions['new-note'](); }
});

/* ---------- Listen im Text: abhakbare Punkte und Stichpunkte ---------- */
// Gespeichert als normaler Text: „☐ “ offen, „☑ “ abgehakt, „• “ Stichpunkt. So bleibt alles lesbar, auch im Backup.
const LT = { c0: '☐ ', c1: '☑ ', b: '• ' };
const lineKind = l => (l.startsWith(LT.c0) ? 'c0' : l.startsWith(LT.c1) ? 'c1' : l.startsWith(LT.b) ? 'b' : 't');
const isChk = k => k === 'c0' || k === 'c1';
const hasChk = text => /^[☐☑] /m.test(text || '');

function listProgress(text) {
  let done = 0, total = 0;
  for (const l of (text || '').split('\n')) { const k = lineKind(l); if (isChk(k) && l.slice(2).trim()) { total++; if (k === 'c1') done++; } }
  return { done, total };
}

// Abhaken einer Zeile: Abgehakte rutschen innerhalb ihrer Liste nach unten, offene wieder nach oben
function toggleLineText(text, i, sort = true) {
  const lines = text.split('\n');
  const k = lineKind(lines[i] || '');
  if (!isChk(k)) return text;
  lines[i] = (k === 'c0' ? LT.c1 : LT.c0) + lines[i].slice(2);
  return sort ? sortLists(lines.join('\n')) : lines.join('\n');
}

// In jeder zusammenhängenden Liste: offene Punkte oben, abgehakte unten (Reihenfolge sonst unverändert)
function sortLists(text) {
  const lines = text.split('\n');
  for (let a = 0; a < lines.length; a++) {
    if (!isChk(lineKind(lines[a]))) continue;
    let b = a;
    while (b < lines.length - 1 && isChk(lineKind(lines[b + 1]))) b++;
    const block = lines.slice(a, b + 1);
    lines.splice(a, block.length, ...block.filter(l => lineKind(l) === 'c0'), ...block.filter(l => lineKind(l) === 'c1'));
    a = b;
  }
  return lines.join('\n');
}

// Anzeige ohne Bearbeiten: Kästchen lassen sich direkt antippen
function listHTML(text, src, id, { ro = false } = {}) {
  const lines = (text || '').split('\n');
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return `<div class="lt-view">${lines.map((l, i) => {
    const k = lineKind(l);
    if (isChk(k)) return `<div class="lt-row lt-c${k === 'c1' ? ' on' : ''}">${ro ? `<span class="lt-box" role="img" aria-label="${T(k === 'c1' ? 'erledigt' : 'offen')}">${k === 'c1' ? ICON.check : ''}</span>` : `<button type="button" class="lt-box" data-action="list-check" data-src="${src}" data-id="${esc(id)}" data-line="${i}" aria-pressed="${k === 'c1'}" aria-label="${esc(l.slice(2) || T('Leerer Punkt'))}">${k === 'c1' ? ICON.check : ''}</button>`}<span class="lt-t">${esc(l.slice(2))}</span></div>`;
    if (k === 'b') return `<div class="lt-row lt-b"><span class="lt-dot" aria-hidden="true">•</span><span class="lt-t">${esc(l.slice(2))}</span></div>`;
    return l.trim() ? `<p class="lt-row lt-p">${esc(l)}</p>` : '<div class="lt-gap"></div>';
  }).join('')}</div>`;
}

// Leiste über einem Textfeld: Liste (nicht im Tagebuch), Stichpunkt, Diktieren
const listBar = (forId, { checks = true } = {}) => `<div class="lt-bar" role="toolbar" aria-label="${T('Format')}">
  ${checks ? `<button type="button" class="btn soft sm" data-action="list-ins" data-k="c" data-for="${forId}"><span class="lt-ic" aria-hidden="true">☐</span>${T('Liste')}</button>` : ''}
  <button type="button" class="btn soft sm" data-action="list-ins" data-k="b" data-for="${forId}"><span class="lt-ic" aria-hidden="true">•</span>${T('Stichpunkt')}</button>
  <button type="button" class="btn soft sm dict-btn" data-action="dictate" data-for="${forId}" aria-pressed="false">${ICON.mic}<span>${T('Diktieren')}</span></button>
</div>`;

const lineStartOf = (v, pos) => v.lastIndexOf('\n', pos - 1) + 1;
const lineEndOf = (v, pos) => { const e = v.indexOf('\n', pos); return e < 0 ? v.length : e; };
const fireInput = ta => ta.dispatchEvent(new Event('input', { bubbles: true }));

// Zeilen der Auswahl zu Liste bzw. Stichpunkten machen, oder (wenn schon so) wieder zu Text
function listInsert(ta, k) {
  const v = ta.value, s = ta.selectionStart ?? v.length, e = ta.selectionEnd ?? s;
  const a = lineStartOf(v, s), b = lineEndOf(v, e);
  const lines = v.slice(a, b).split('\n');
  const want = k === 'c' ? ['c0', 'c1'] : ['b'];
  const all = lines.every(l => want.includes(lineKind(l)));
  const out = lines.map(l => {
    const body = lineKind(l) === 't' ? l : l.slice(2);
    return all ? body : (k === 'c' ? (lineKind(l) === 'c1' ? LT.c1 : LT.c0) : LT.b) + body;
  }).join('\n');
  ta.focus({ preventScroll: true });
  ta.setRangeText(out, a, b, 'end');
  fireInput(ta);
}

// Beim Tippen: „- “ wird ein Stichpunkt, „[ ] “ ein Kästchen. Enter setzt die Liste fort, Enter in einer leeren Listenzeile beendet sie.
document.addEventListener('input', ev => {
  const ta = ev.target;
  if (!ta.classList?.contains('lt-ta') || ev.isTrusted === false) return;
  const v = ta.value, c = ta.selectionStart;
  if (c !== ta.selectionEnd || !String(ev.inputType || '').startsWith('insert')) return;
  // Zeilenumbruch: Liste fortsetzen bzw. beenden (Tastaturen melden ihn unterschiedlich, daher am Text erkennen)
  const noChk = ta.id === 'diary-text'; // im Tagebuch gibt es nur Stichpunkte, keine Kästchen
  if (v[c - 1] === '\n' && /^(insertLineBreak|insertParagraph|insertText)$/.test(ev.inputType) && (ev.data == null || ev.data === '\n')) {
    const ps = lineStartOf(v, c - 1), prev = v.slice(ps, c - 1), k = lineKind(prev);
    if (k === 't' || (noChk && isChk(k))) return;
    if (!prev.slice(2).trim()) ta.setRangeText('', ps, c, 'end'); // leere Listenzeile: Liste beenden
    else ta.setRangeText(k === 'b' ? LT.b : LT.c0, c, c, 'end');
    return;
  }
  // Abkürzung am Zeilenanfang, auch wenn die Tastatur mehrere Zeichen auf einmal einfügt
  const ls = lineStartOf(v, c);
  const m = v.slice(ls, c).match(noChk ? /^(- |\* )/ : /^(- |\* |\[ ?\] |\[[xX]\] )/);
  if (!m) return;
  const rep = m[1].startsWith('[') ? (/[xX]/.test(m[1]) ? LT.c1 : LT.c0) : LT.b;
  ta.setRangeText(rep, ls, ls + m[1].length);
  ta.setSelectionRange(c - m[1].length + rep.length, c - m[1].length + rep.length);
}, true);

// Rücktaste direkt hinter ☐ bzw. • nimmt das Kästchen bzw. den Punkt weg (wie in Apple Notizen)
document.addEventListener('keydown', ev => {
  const ta = ev.target;
  if (ev.key !== 'Backspace' || !ta.classList?.contains('lt-ta') || ev.isComposing) return;
  const v = ta.value, c = ta.selectionStart;
  if (c !== ta.selectionEnd) return;
  const ls = lineStartOf(v, c);
  if (c - ls !== 2 || lineKind(v.slice(ls)) === 't') return;
  ev.preventDefault();
  ta.setRangeText('', ls, c, 'end');
  fireInput(ta);
});

// Beim Verlassen des Felds: neu geschriebene offene Punkte über die abgehakten sortieren
document.addEventListener('focusout', ev => {
  const ta = ev.target;
  if (!ta.classList?.contains('lt-ta')) return;
  const v = sortLists(ta.value);
  if (v !== ta.value) { ta.value = v; fireInput(ta); }
});
// Textfelder wachsen mit dem Text mit (wo der Browser das nicht selbst per CSS kann)
const FIELD_SIZING = window.CSS?.supports?.('field-sizing', 'content');
function growTa(ta) {
  if (FIELD_SIZING || !ta) return;
  ta.style.height = 'auto';
  ta.style.height = `${Math.min(ta.scrollHeight + 2, innerHeight * 0.7)}px`;
}
document.addEventListener('input', ev => { if (ev.target.classList?.contains('lt-ta')) growTa(ev.target); });
document.addEventListener('focusin', ev => { if (ev.target.classList?.contains('lt-ta')) growTa(ev.target); });
// Leisten-Knöpfe nehmen dem Textfeld nicht den Fokus (sonst wäre die Cursorposition weg)
document.addEventListener('mousedown', ev => { if (ev.target.closest?.('.lt-bar button')) ev.preventDefault(); });

/* ---------- Abhaken wie in Apple Notizen ---------- */
// Textfelder mit data-live zeigen eine Liste mit großen runden Haken, auch beim Schreiben.
// Listenpunkte bearbeitet man direkt in der Liste; Tipp auf normalen Text öffnet das Textfeld an dieser Zeile.
const LT_CE = (() => { try { const d = document.createElement('span'); d.contentEditable = 'plaintext-only'; return d.contentEditable === 'plaintext-only' ? 'plaintext-only' : 'true'; } catch { return 'true'; } })();
function liveHTML(text, hold = null, keepTail = false) {
  const lines = text.split('\n');
  if (!keepTail) while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  const order = lines.map((l, i) => i);
  for (let a = 0; a < lines.length; a++) {
    if (!isChk(lineKind(lines[a]))) continue;
    let b = a;
    while (b < lines.length - 1 && isChk(lineKind(lines[b + 1]))) b++;
    const blk = order.slice(a, b + 1), kd = i => hold?.get(i) || lineKind(lines[i]);
    order.splice(a, blk.length, ...blk.filter(i => kd(i) === 'c0'), ...blk.filter(i => kd(i) === 'c1'));
    a = b;
  }
  // Gerade abgehakte Punkte (hold) bleiben kurz an ihrer Stelle, damit der nächste Tipp nicht danebengeht.
  // Jede Zeile, auch normaler Text, wird direkt hier bearbeitet (wie in Apple Notizen).
  const ie = (t, lbl) => `<span class="lt-t lt-ie" contenteditable="${LT_CE}" role="textbox" aria-label="${esc(T(lbl))}" enterkeyhint="next">${esc(t)}</span>`;
  return order.map(i => [lines[i], i]).map(([l, i]) => {
    const k = lineKind(l);
    if (isChk(k)) return `<div class="lt-row lt-c${k === 'c1' ? ' on' : ''}" data-line="${i}"><button type="button" class="lt-box" data-live-tick="${i}" role="checkbox" aria-checked="${k === 'c1'}" aria-label="${esc(l.slice(2) || T('Leerer Punkt'))}">${k === 'c1' ? ICON.check : ''}</button>${ie(l.slice(2), 'Listenpunkt')}</div>`;
    if (k === 'b') return `<div class="lt-row lt-b" data-line="${i}"><span class="lt-dot" aria-hidden="true">•</span>${ie(l.slice(2), 'Stichpunkt')}</div>`;
    return `<div class="lt-row lt-p" data-line="${i}">${ie(l, 'Textzeile')}</div>`;
  }).join('');
}
// Während ein Finger oder die Maus gedrückt ist, die Ansicht nicht umbauen (sonst trifft der Tipp, z. B. auf „Zurück“, ins Leere)
let ltPtrDown = false, ltQ = [];
function ltRunQ() { const q = ltQ; ltQ = []; q.forEach(f => f()); }
document.addEventListener('pointerdown', () => { ltPtrDown = true; }, true);
['pointerup', 'pointercancel'].forEach(t => document.addEventListener(t, () => { ltPtrDown = false; setTimeout(ltRunQ, 0); }, true));
function ltLater(fn) {
  if (!ltPtrDown) { fn(); return; }
  ltQ.push(fn);
  setTimeout(() => { if (ltQ.includes(fn)) { ltQ = ltQ.filter(f => f !== fn); fn(); } }, 1500);
}
function ltShow(ta) {
  const v = ta._live;
  if (!v || !ta.isConnected) return;
  const on = (hasChk(ta.value) || !!ta._edit) && document.activeElement !== ta;
  v.hidden = !on;
  ta.classList.toggle('lt-off', on);
  if (on) v.innerHTML = liveHTML(ta.value, ta._hold, !!ta._edit) + `<div class="lt-foot"><button type="button" class="lt-add" data-live-add>${ICON.plus}<span>${T('Neuer Punkt')}</span></button>${/^☑ /m.test(ta.value) ? `<button type="button" class="lt-add lt-reset" data-live-reset><span>${T('Alle Haken zurücksetzen')}</span></button>` : ''}</div>`;
}
// Alle Haken einer Notiz auf einmal entfernen (z. B. Packliste oder Wocheneinkauf neu benutzen), mit Rückgängig
function ltResetAll(ta) {
  const before = ta.value;
  if (!/^☑ /m.test(before)) return;
  const apply = v => {
    if (!ta.isConnected) return;
    ta._hold = null;
    ta.value = v;
    fireInput(ta);
    ta.dispatchEvent(new Event('lt-tick', { bubbles: true }));
    ltShow(ta);
  };
  apply(before.replace(/^☑ /gm, LT.c0));
  toast('Alle Haken zurückgesetzt', () => apply(before));
}
const ltLineOf = el => Number(el.closest('[data-line]').dataset.line);
// Cursor in einen Listenpunkt setzen (am Ende oder am Anfang)
function ltFocusLine(ta, i, atEnd = true) {
  const s = ta._live?.querySelector(`[data-line="${i}"] .lt-ie`);
  if (!s) return;
  s.focus();
  const r = document.createRange();
  r.selectNodeContents(s);
  r.collapse(!atEnd);
  const sel = getSelection();
  sel.removeAllRanges();
  sel.addRange(r);
}
// Cursorposition (Zeichen ab Zeilenanfang) in einem Listenpunkt lesen bzw. setzen
function ltCaret(s) {
  const sel = getSelection();
  if (!sel.rangeCount || !s.contains(sel.anchorNode)) return s.textContent.length;
  const r = document.createRange();
  r.selectNodeContents(s);
  r.setEnd(sel.anchorNode, sel.anchorOffset);
  return r.toString().length;
}
function ltSetCaret(ta, i, off) {
  const s = ta._live?.querySelector(`[data-line="${i}"] .lt-ie`);
  if (!s) return;
  s.focus({ preventScroll: true });
  const n = s.firstChild, r = document.createRange();
  if (n && n.nodeType === 3) { const o = Math.min(off, n.length); r.setStart(n, o); r.setEnd(n, o); }
  else { r.selectNodeContents(s); r.collapse(off === 0); }
  const sel = getSelection();
  sel.removeAllRanges();
  sel.addRange(r);
}
// Ansicht neu aufbauen, Cursor bleibt in seinem Punkt an derselben Stelle
function ltRedraw(ta) {
  const a = document.activeElement, s = a?.closest?.('.lt-ie') && ta._live?.contains(a) ? a : null;
  const i = s ? ltLineOf(s) : null, off = s ? ltCaret(s) : 0;
  ltShow(ta);
  if (i != null) ltSetCaret(ta, i, off);
}
// Steht der Cursor in der ersten bzw. letzten sichtbaren Zeile des Punkts? (für Pfeil hoch/runter)
function ltAtEdge(s, up) {
  const sel = getSelection();
  if (!sel.rangeCount || !s.textContent) return true;
  const rr = sel.getRangeAt(0).getClientRects(), r = rr[up ? 0 : rr.length - 1], b = s.getBoundingClientRect();
  if (!r) return true;
  const lh = parseFloat(getComputedStyle(s).lineHeight) || 24;
  return up ? r.top - b.top < lh * 0.8 : b.bottom - r.bottom < lh * 0.8;
}
// Gehaltene Anordnung an eingefügte (d = 1) bzw. gelöschte (d = -1) Zeile anpassen
function ltHoldShift(ta, at, d) {
  if (!ta._hold) return;
  const m = new Map();
  for (const [k, kind] of ta._hold) {
    if (d > 0) m.set(k >= at ? k + 1 : k, kind);
    else if (k !== at) m.set(k > at ? k - 1 : k, kind);
  }
  ta._hold = m;
}
function ltSetLines(ta, lines) { ta.value = lines.join('\n'); ta._ieChanged = true; fireInput(ta); }
// Bearbeiten beendet: jetzt sortieren und speichern
function ltSettle(ta) {
  clearTimeout(ta._sortT);
  ta._edit = false;
  ta._hold = null;
  if (!ta.isConnected) return;
  const s = sortLists(ta.value).replace(/\n+$/, '');
  if (s !== ta.value) { ta.value = s; ta._ieChanged = true; fireInput(ta); }
  if (ta._ieChanged) { ta._ieChanged = false; ta.dispatchEvent(new Event('lt-tick', { bubbles: true })); }
  if (document.activeElement !== ta) ltShow(ta);
}
// Neuen Punkt am Ende der Liste anfangen, direkt in der Liste
// Er steht in den Daten gleich dort, wo er angezeigt wird: hinter dem letzten offenen Punkt der letzten Liste.
function ltAddItem(ta, k = 'c') {
  const v = ta.value.replace(/\n+$/, '');
  const lines = v ? v.split('\n') : [];
  let at = lines.length;
  if (k === 'c') {
    let last = -1;
    lines.forEach((l, i) => { if (isChk(lineKind(l))) last = i; });
    if (last >= 0 && last === lines.length - 1) {
      let a = last;
      while (a > 0 && isChk(lineKind(lines[a - 1]))) a--;
      const done = lines.slice(a, last + 1).findIndex(l => lineKind(l) === 'c1');
      if (done >= 0 && lines.slice(a + done, last + 1).every(l => lineKind(l) === 'c1')) at = a + done;
    }
  }
  lines.splice(at, 0, k === 'b' ? LT.b : LT.c0);
  ltHoldShift(ta, at, 1);
  ltSetLines(ta, lines);
  ta._edit = true;
  ltShow(ta);
  ltFocusLine(ta, at);
}
// Textfeld öffnen, Cursor ans Ende der angetippten Zeile
function ltEdit(ta, line = null) {
  if (ta._live) ta._live.hidden = true;
  ta.classList.remove('lt-off');
  growTa(ta);
  ta.focus({ preventScroll: true });
  const lines = ta.value.split('\n');
  const pos = line == null ? ta.value.length : lines.slice(0, line + 1).join('\n').length;
  ta.setSelectionRange(pos, pos);
}
// Tasten in einem Listenpunkt (wie in Apple Notizen):
// Enter = neuer Punkt, im leeren Punkt wird daraus eine normale Textzeile; Rücktaste am Anfang nimmt erst den Haken weg,
// dann verbindet sie mit der Zeile darüber; Pfeil hoch/runter wechselt den Punkt; Escape beendet nur das Bearbeiten.
function ltKey(ta, s, ev) {
  const i = ltLineOf(s), lines = ta.value.split('\n'), txt = s.textContent, k = lineKind(lines[i] || '');
  const pre = k === 't' ? '' : lines[i].slice(0, 2);
  const rows = () => [...ta._live.querySelectorAll('.lt-ie')];
  if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); s.blur(); return; }
  if ((ev.key === 'ArrowUp' || ev.key === 'ArrowDown') && !ev.shiftKey && !ev.altKey && !ev.metaKey && !ev.ctrlKey) {
    const up = ev.key === 'ArrowUp';
    if (!ltAtEdge(s, up)) return;
    const rr = rows(), nb = rr[rr.indexOf(s) + (up ? -1 : 1)];
    if (!nb) return;
    ev.preventDefault();
    ltSetCaret(ta, ltLineOf(nb), up ? Infinity : 0);
    return;
  }
  if (ev.key === 'Enter' && !ev.isComposing) {
    ev.preventDefault();
    if (!txt.trim() && k !== 't') {
      // Leerer Punkt: Liste beenden, hier geht es als normaler Text weiter
      lines[i] = '';
      ta._hold?.delete(i);
      ltSetLines(ta, lines);
      ltShow(ta);
      ltSetCaret(ta, i, 0);
      return;
    }
    const at = ltCaret(s);
    const hk = ta._hold?.get(i) || k;
    lines.splice(i, 1, pre + txt.slice(0, at), (k === 't' ? '' : isChk(k) ? LT.c0 : LT.b) + txt.slice(at));
    ltHoldShift(ta, i + 1, 1);
    if (isChk(hk)) (ta._hold ||= new Map()).set(i + 1, 'c0'); // neuer Punkt erscheint direkt darunter
    ltSetLines(ta, lines);
    ltShow(ta);
    ltSetCaret(ta, i + 1, 0);
    return;
  }
  if (ev.key === 'Backspace' && !ev.isComposing) {
    const sel = getSelection();
    if (sel.rangeCount && !sel.isCollapsed) return;
    if (!txt) {
      ev.preventDefault();
      const rr = rows(), j = rr.indexOf(s);
      const nb = rr[j - 1] || rr[j + 1], nl = nb ? ltLineOf(nb) : null;
      lines.splice(i, 1);
      ltHoldShift(ta, i, -1);
      ltSetLines(ta, lines);
      ltShow(ta);
      if (nl != null && !ta._live.hidden) ltSetCaret(ta, nl > i ? nl - 1 : nl, nl > i ? 0 : Infinity);
      else ltEdit(ta, Math.max(0, i - 1));
      return;
    }
    if (ltCaret(s) !== 0) return;
    ev.preventDefault();
    if (k !== 't') {
      // Haken bzw. Punkt wegnehmen, Text bleibt
      lines[i] = txt;
      ta._hold?.delete(i);
      ltSetLines(ta, lines);
      ltShow(ta);
      ltSetCaret(ta, i, 0);
      return;
    }
    // Mit der Zeile darüber verbinden
    const rr = rows(), prev = rr[rr.indexOf(s) - 1];
    if (!prev) return;
    const pi = ltLineOf(prev), pl = lines[pi], ptxt = lineKind(pl) === 't' ? pl : pl.slice(2);
    lines[pi] = pl + txt;
    lines.splice(i, 1);
    ltHoldShift(ta, i, -1);
    ltSetLines(ta, lines);
    ltShow(ta);
    ltSetCaret(ta, pi > i ? pi - 1 : pi, ptxt.length);
  }
}
function ltLive(ta) {
  if (ta._live) return;
  const v = document.createElement('div');
  v.className = 'lt-view lt-live';
  v.setAttribute('role', 'group');
  v.setAttribute('aria-label', T('Liste'));
  ta.before(v);
  ta._live = v;
  // Kein Fokuswechsel beim Antippen eines Hakens (sonst ginge die Tastatur kurz auf bzw. zu)
  v.addEventListener('mousedown', ev => { if (ev.target.closest('[data-live-tick]')) ev.preventDefault(); });
  v.addEventListener('click', ev => {
    const b = ev.target.closest('[data-live-tick]');
    if (b) {
      // Erst an Ort und Stelle abhaken; nach unten rutschen erst nach einer kurzen Pause (sonst trifft der nächste Tipp den falschen Punkt)
      const li = Number(b.dataset.liveTick);
      const edLine = document.activeElement?.closest?.('.lt-ie') && v.contains(document.activeElement) ? ltLineOf(document.activeElement) : null;
      ta._hold = ta._hold || new Map();
      if (!ta._hold.has(li)) ta._hold.set(li, lineKind(ta.value.split('\n')[li]));
      ta.value = toggleLineText(ta.value, li, false);
      fireInput(ta);
      ta.dispatchEvent(new Event('lt-tick', { bubbles: true }));
      const label = b.getAttribute('aria-label');
      const refocus = () => [...v.querySelectorAll('[data-live-tick]')].find(x => x.getAttribute('aria-label') === label)?.focus({ preventScroll: true });
      if (edLine != null) ltRedraw(ta);
      else { ltShow(ta); if (ev.detail === 0) refocus(); }
      clearTimeout(ta._sortT);
      ta._sortT = setTimeout(() => ltLater(() => {
        ta._hold = null;
        if (!ta.isConnected || v.hidden) return;
        // Beim Schreiben nur die Anzeige sortieren (die Zeilen in den Daten erst beim Verlassen), Cursor bleibt
        if (ta._edit) { ltRedraw(ta); return; }
        const had = v.contains(document.activeElement);
        const sorted = sortLists(ta.value);
        if (sorted !== ta.value) {
          ta.value = sorted;
          fireInput(ta);
          ta.dispatchEvent(new Event('lt-tick', { bubbles: true }));
        }
        ltShow(ta);
        if (had) refocus();
      }), 1500);
      return;
    }
    if (ev.target.closest('[data-live-add]')) { ltAddItem(ta); return; }
    if (ev.target.closest('[data-live-reset]')) { ltResetAll(ta); return; }
    if (ev.target.closest('.lt-ie')) return;
    const row = ev.target.closest('[data-line]') || [...v.querySelectorAll('[data-line]')].pop();
    if (row?.querySelector('.lt-ie')) { ltFocusLine(ta, ltLineOf(row)); return; }
    ltEdit(ta, row ? ltLineOf(row) : null);
  });
  v.addEventListener('keydown', ev => {
    const s = ev.target.closest?.('.lt-ie');
    if (s) ltKey(ta, s, ev);
  });
  v.addEventListener('input', ev => {
    const s = ev.target.closest?.('.lt-ie');
    if (!s) return;
    ev.stopPropagation();
    const i = ltLineOf(s), lines = ta.value.split('\n'), t = s.textContent.replace(/\n/g, ' ');
    lines[i] = (lineKind(lines[i]) === 't' ? '' : lines[i].slice(0, 2)) + t;
    ltSetLines(ta, lines);
    s.closest('.lt-c')?.querySelector('.lt-box')?.setAttribute('aria-label', t || T('Leerer Punkt'));
  });
  // Nur reinen Text einfügen, Zeilenumbrüche werden Leerzeichen
  v.addEventListener('paste', ev => {
    if (!ev.target.closest?.('.lt-ie')) return;
    ev.preventDefault();
    document.execCommand('insertText', false, (ev.clipboardData?.getData('text/plain') || '').replace(/\s*\n\s*/g, ' '));
  });
  v.addEventListener('focusin', ev => { if (ev.target.closest?.('.lt-ie')) { ta._edit = true; } });
  v.addEventListener('focusout', ev => {
    const s = ev.target.closest?.('.lt-ie');
    if (!s) return;
    setTimeout(() => {
      if (v.contains(document.activeElement) || !ta._edit) return;
      // Leer gelassenen Punkt wieder entfernen
      if (s.isConnected && !s.textContent.trim()) {
        const i = ltLineOf(s), lines = ta.value.split('\n');
        if (lines[i] === LT.c0 || lines[i] === LT.b) { lines.splice(i, 1); ltHoldShift(ta, i, -1); ltSetLines(ta, lines); }
      }
      ltLater(() => { if (!v.contains(document.activeElement)) ltSettle(ta); });
    }, 0);
  });
  ta.addEventListener('focusout', () => setTimeout(() => ltLater(() => { if (!ta._live?.contains(document.activeElement)) ltShow(ta); }), 0));
  ltShow(ta);
}
new MutationObserver(ms => {
  for (const m of ms) for (const n of m.addedNodes) {
    if (n.nodeType !== 1) continue;
    if (n.matches('textarea[data-live]')) ltLive(n);
    n.querySelectorAll('textarea[data-live]').forEach(ltLive);
  }
}).observe(document.documentElement, { childList: true, subtree: true });

/* ---------- Diktieren ---------- */
// Spracherkennung des Browsers (Safari: Apple, Chrome: Google). Ohne sie hilft das Mikrofon der Tastatur.
const DICT = { rec: null, ta: null, btn: null };
const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
// Als App auf dem iPhone-Home-Bildschirm gibt es die Spracherkennung zwar, sie funktioniert dort aber nicht (WebKit-Bug 225298)
const IOS_PWA = navigator.standalone === true;

function dictStop() {
  const d = DICT;
  if (!d.rec) return;
  try { d.rec.stop(); } catch {}
  d.rec = null;
  d.btn?.setAttribute('aria-pressed', 'false');
  d.btn?.classList.remove('on');
  const lbl = d.btn?.querySelector('span');
  if (lbl) lbl.textContent = T('Diktieren');
  $('.dict-live')?.remove();
}

async function dictate(btn) {
  const ta = document.getElementById(btn.dataset.for);
  if (!ta) return;
  if (DICT.rec) { const same = DICT.ta === ta; dictStop(); if (same) return; }
  if (IOS_PWA) { toast('In der App auf dem Home-Bildschirm geht Diktieren hier nicht. Tippe ins Textfeld und nutze das Mikrofon auf der Tastatur.'); ta.focus(); return; }
  if (!SpeechRec) { toast('Diktieren geht in diesem Browser nicht. Tippe ins Textfeld und nutze das Mikrofon auf der Tastatur.'); ta.focus(); return; }
  let pos = ta.selectionStart ?? ta.value.length;
  // Beim ersten Mal vorher fragen: Die Sprache geht zur Umwandlung an den Browser-Anbieter
  if (!store.get('hk.dictHint', false)) {
    const ok = await confirmDialog({ title: 'Diktieren', text: 'Zum Diktieren schickt dein Browser die Sprache an seinen Anbieter (meist Apple oder Google), um sie in Text umzuwandeln. Die App selbst speichert keine Aufnahme.', ok: 'Verstanden, diktieren', danger: false });
    if (!ok || !ta.isConnected) return;
    store.set('hk.dictHint', true);
  }
  const rec = new SpeechRec();
  rec.lang = lang() === 'en' ? 'en-US' : 'de-DE';
  rec.continuous = true;
  rec.interimResults = true;
  // Eingefügt wird an der Cursorposition; jede fertige Passage hängt sich dahinter an
  const live = document.createElement('p');
  live.className = 'dict-live';
  live.setAttribute('aria-live', 'polite');
  live.textContent = T('Sprich jetzt …');
  btn.closest('.lt-bar')?.after(live);
  rec.onresult = ev => {
    let interim = '';
    for (let i = ev.resultIndex; i < ev.results.length; i++) {
      const r = ev.results[i], t = r[0].transcript;
      if (!r.isFinal) { interim += t; continue; }
      const v = ta.value, before = v.slice(0, pos);
      const sep = !before || /[\s]$/.test(before) ? '' : ' ';
      const ins = sep + t.trim();
      ta.setRangeText(ins, pos, pos, 'end');
      pos += ins.length;
      fireInput(ta);
    }
    live.textContent = interim || T('Sprich weiter oder tippe auf „Stopp“.');
  };
  rec.onerror = ev => {
    if (ev.error === 'not-allowed' || ev.error === 'service-not-allowed') toast('Diktieren ist hier nicht erlaubt. Tippe ins Textfeld und nutze das Mikrofon auf der Tastatur.');
    else if (ev.error === 'network') toast('Zum Diktieren braucht der Browser Internet.');
    else if (ev.error !== 'no-speech' && ev.error !== 'aborted') toast('Das Diktieren wurde unterbrochen.');
  };
  rec.onend = () => { if (DICT.rec === rec) dictStop(); };
  // Startet die Erkennung gar nicht, bleibt der Knopf nicht auf „Stopp“ hängen
  let started = false;
  rec.onstart = () => { started = true; };
  setTimeout(() => { if (!started && DICT.rec === rec) { dictStop(); toast('Das Diktieren ließ sich nicht starten. Nutze das Mikrofon auf der Tastatur.'); } }, 5000);
  try { rec.start(); } catch { toast('Das Diktieren ließ sich nicht starten.'); live.remove(); return; }
  Object.assign(DICT, { rec, ta, btn });
  btn.setAttribute('aria-pressed', 'true');
  btn.classList.add('on');
  btn.querySelector('span').textContent = T('Stopp');
}

/* ---------- Tagebuch-Reiter ---------- */
// Für den Streak zählt ein Tag mit Text, Foto oder Sprachmemo (nur ein Standort zählt nicht)
const hasText = t => !!(t || '').replace(/^(☐|☑|•) /gm, '').trim();
const diaryCounts = ds => { const d = S.diary.get(ds); return !!d && (hasText(d.text) || d.mediaCount > 0); };

function diaryStreak() {
  const today = todayIso();
  const todayDone = diaryCounts(today);
  let cur = 0;
  for (let d = todayDone ? new Date() : addDays(new Date(), -1); diaryCounts(iso(d)); d = addDays(d, -1)) cur++;
  // Rekord: längste Folge aufeinanderfolgender Tage
  const days = [...S.diary.keys()].filter(diaryCounts).sort();
  let best = 0, run = 0, prev = null;
  for (const ds of days) { run = prev && dayDiff(ds, prev) === 1 ? run + 1 : 1; best = Math.max(best, run); prev = ds; }
  return { cur, best: Math.max(best, cur), todayDone };
}

function diaryStreakHTML() {
  const { cur, best, todayDone } = diaryStreak();
  const today = todayIso();
  const dots = Array.from({ length: 14 }, (_, i) => iso(addDays(new Date(), i - 13)));
  const status = todayDone ? T('Heute geschafft') : cur ? T('Heute noch offen') : best ? T('Schreib heute und starte neu') : T('Schreib heute den ersten Tag');
  return `
    <div class="streak${todayDone ? ' done' : ''}">
      <div class="streak-top">
        <span class="streak-fire" aria-hidden="true">${FLAME}</span>
        <p class="streak-num"><b>${cur}</b><span>${T(cur === 1 ? 'Tag am Stück' : 'Tage am Stück')}</span></p>
        <p class="streak-side"><span class="streak-st">${status}</span><span class="streak-best">${T('Rekord: {n}', { n: best })}</span></p>
      </div>
      <div class="streak-dots" role="group" aria-label="${T('Die letzten 14 Tage')}">
        ${dots.map(ds => `<button type="button" class="sdot${diaryCounts(ds) ? ' on' : ''}${ds === today ? ' today' : ''}${ds === S.diaryDay ? ' sel' : ''}" data-action="diary-day" data-date="${ds}" aria-label="${esc(fmtLong(ds))}: ${T(diaryCounts(ds) ? 'geschrieben' : 'nichts geschrieben')}"${ds === S.diaryDay ? ' aria-current="date"' : ''}><small aria-hidden="true">${esc(fmt(ds, { weekday: 'narrow' }))}</small><i><span>${parse(ds).getDate()}</span></i></button>`).join('')}
      </div>
    </div>`;
}

async function renderDiaryView(el) {
  const ds = S.diaryDay || (S.diaryDay = S.diaryOpenedFor = todayIso());
  // Schon offen für diesen Tag: nur den Streak auffrischen, das Textfeld nicht neu bauen (sonst springt der Cursor)
  if ($('#diary-text', el)?.dataset.day === ds) {
    S.selected = ds;
    const st = $('#diary-streak', el);
    if (st) st.innerHTML = diaryStreakHTML();
    return;
  }
  dictStop();
  if (diaryHidden()) { S.selected = ds; el.innerHTML = diaryLockedHTML(); return; }
  const media = await DB.mediaFor(S.profile.id, ds);
  if (S.view !== 'diary' || S.diaryDay !== ds) return;
  S.selected = ds;
  S.dayMedia = media;
  const di = S.diary.get(ds);
  if (di && (di.mediaCount || 0) !== S.dayMedia.length) { di.mediaCount = S.dayMedia.length; await DB.put('diary', di); }
  const today = todayIso();
  el.innerHTML = `
    <div id="diary-streak">${diaryStreakHTML()}</div>
    <div class="diary-nav">
      <button type="button" class="icon-btn" data-action="diary-shift" data-d="-1" aria-label="${T('Vorheriger Tag')}">${ICON.left}</button>
      <label class="diary-date"><span class="diary-rel">${relLabel(ds)}</span><b>${esc(fmtLong(ds))}</b><input id="diary-pick" type="date" value="${ds}" max="${today}" aria-label="${T('Tag wählen')}"></label>
      <button type="button" class="icon-btn" data-action="diary-shift" data-d="1" aria-label="${T('Nächster Tag')}"${ds >= today ? ' disabled' : ''}>${ICON.right}</button>
    </div>
    ${ds !== today ? `<button type="button" class="btn ghost sm diary-today" data-action="diary-day" data-date="${today}">${T('Zurück zu heute')}</button>` : ''}
    <section class="diary-card" id="diary-card">
      ${listBar('diary-text', { checks: false })}
      <label class="sr" for="diary-text">${T('Tagebucheintrag')}</label>
      <textarea id="diary-text" class="lt-ta" data-day="${ds}" rows="8" placeholder="${T(ds === today ? 'Was war heute los?' : 'Was war an dem Tag los?')}">${esc(di?.text || '')}</textarea>
      <p class="saved" id="saved-ind" aria-live="polite"></p>
      <div id="diary-loc"></div>
      <div id="media-area"></div>
    </section>`;
  renderDiaryLoc();
  renderMedia();
  $('#diary-pick', el)?.addEventListener('change', ev => { if (ev.target.value) diaryGo(ev.target.value > today ? today : ev.target.value); });
}

async function diaryGo(ds, dir = 0) {
  if (ds > todayIso()) return;
  flushDiary();
  if (S.rec) await stopRec();
  S.diaryDay = ds;
  const el = $('#view');
  if (el && S.view === 'diary') await renderDiaryView(el);
  if (dir) slideIn($('#diary-card'), dir);
}

// Den Tagebuch-Reiter verlassen: speichern und den Tag freigeben
function leaveDiaryView() {
  flushDiary();
  dictStop();
  if (S.rec) stopRec();
  if (sheetLayer.hidden) S.selected = null;
}

/* ---------- Details zu einem Termin ---------- */
// Pro einzelnem Termin. Ein wiederkehrender Termin wird dafür an diesem Tag zu einem echten Eintrag.
const DETAILS_MAX = 4000;
const detailsOf = e => (e && !e.virtual ? e.details || '' : '');
// Geteilte Details eines Termins, zu dem man eingeladen ist (die eigenen privaten stehen getrennt in details)
const sharedDetailsOf = e => (e && typeof e.sdetails === 'string' ? e.sdetails : null);

function detailsBadge(e) {
  const own = detailsOf(e), sh = sharedDetailsOf(e);
  const text = [sh, own].filter(Boolean).join('\n');
  if (!text.trim()) return `<span class="dt-badge" data-dt="${esc(e.id)}" hidden></span>`;
  const { done, total } = listProgress(text);
  return `<span class="dt-badge${total && done === total ? ' all' : ''}" data-dt="${esc(e.id)}" title="${T('Details')}">${ICON.note}${total ? `<span>${done}/${total}</span>` : ''}<span class="sr">${T('mit Details')}</span></span>`;
}

// Einen wiederkehrenden Termin an seinem Tag festhalten, damit er eigene Details bekommen kann
async function materialize(id) {
  if (!id.startsWith('v|')) return S.entries.find(x => x.id === id) || null;
  const [, noteId, date] = id.split('|');
  const n = noteById(noteId);
  if (!n) return null;
  // Schon festgehalten (z. B. ein zweites Speichern kurz hintereinander): denselben Eintrag nehmen
  const had = S.entries.find(x => x.occ && x.noteId === noteId && x.date === date);
  if (had) return had;
  const v = virtualFor(n, date);
  const e = { id: uid(), profileId: S.profile.id, noteId, date, status: 'planned', occ: true, createdAt: Date.now(), ...(v?.vstate === 'missed' ? { missed: true } : {}), ...(v?.time ? { time: v.time, timeAt: Date.now() } : {}) };
  await DB.put('entries', e);
  S.entries.push(e);
  return e;
}

// Ausstehende Speicherungen je Termin und Feld (schneller Wechsel zwischen Feldern verliert nichts)
const detailsPending = new Map();
async function saveDetails(id, text, field = 'details') {
  let e = await materialize(id);
  if (!e) return null;
  text = text.slice(0, DETAILS_MAX);
  const at = field === 'sdetails' ? 'sdetailsAt' : 'detailsAt';
  if ((e[field] || '') === text) return e;
  const was = { [field]: e[field], [at]: e[at] };
  if (text.trim() || field === 'sdetails') e[field] = text; else delete e[field];
  e[at] = Date.now();
  try { await DB.put('entries', e); } catch (err) {
    for (const [k, v] of Object.entries(was)) if (v === undefined) delete e[k]; else e[k] = v;
    toast(saveErrorText(err, T('Der Text')));
    document.querySelectorAll('.dt-saved').forEach(x => { if (x.textContent) x.textContent = T('Nicht gespeichert'); });
    throw err;
  }
  return e;
}

// Nacheinander speichern, damit ein wiederkehrender Termin nur einmal festgehalten wird
let detailsChain = Promise.resolve();
const queueDetails = fn => (detailsChain = detailsChain.then(fn, fn));

function flushDetails() {
  for (const [k, p] of detailsPending) {
    clearTimeout(p.timer);
    detailsPending.delete(k);
    queueDetails(async () => { const e = await saveDetails(p.id, p.text, p.field); if (p.ind?.isConnected) p.ind.innerHTML = e ? `${ICON.check}${T('Gespeichert')}` : ''; });
  }
}

document.addEventListener('input', ev => {
  const ta = ev.target;
  if (!ta.classList?.contains('dt-ta')) return;
  const field = ta.dataset.field || 'details';
  const key = `${ta.dataset.id}|${field}`;
  clearTimeout(detailsPending.get(key)?.timer);
  const p = { id: ta.dataset.id, text: ta.value, field };
  const ind = ta.nextElementSibling?.classList.contains('dt-saved') ? ta.nextElementSibling : null;
  if (ind) ind.textContent = T('Wird gespeichert …');
  p.ind = ind;
  p.timer = setTimeout(() => queueDetails(async () => {
    if (detailsPending.get(key) !== p) return;
    detailsPending.delete(key);
    const e = await saveDetails(p.id, p.text, p.field);
    if (!e) { if (ind) ind.textContent = ''; return; }
    // Aus einem wiederkehrenden Termin wurde ein echter: Feld und Bearbeiten zeigen ab jetzt auf ihn
    if (p.id !== e.id) {
      document.querySelectorAll(`[data-id="${CSS.escape(p.id)}"]`).forEach(x => { x.dataset.id = e.id; });
      if (S.editEntry === p.id) S.editEntry = e.id;
    }
    if (ind) ind.innerHTML = `${ICON.check}${T('Gespeichert')}`;
    // Zähler wie „2/3“ gleich mitziehen, auch im offenen Tagesfenster
    document.querySelectorAll(`.dt-badge[data-dt="${CSS.escape(p.id)}"], .dt-badge[data-dt="${CSS.escape(e.id)}"]`).forEach(b => { b.outerHTML = detailsBadge(e); });
    renderView();
    if (p.field === 'sdetails' || e.dShare) sharePush();
  }), 500);
  detailsPending.set(key, p);
});

const sharePush = () => { if (typeof cloudSoon === 'function') cloudSoon(1500); };

// Bearbeiten der Details unter einem Termin (im aufgeklappten Termin)
function detailsEditor(e, n) {
  const id = e.id;
  const sh = sharedDetailsOf(e);
  const copy = !!n.shared && !!e.shared;
  const owner = !copy && !!e.share;
  const canEditShared = copy && !!n.shared.edit;
  return `<div class="dt-edit">
    ${copy && sh !== null ? `
      <p class="dt-h">${T('Geteilte Details von {n}', { n: esc(n.shared.owner || '') })}</p>
      ${canEditShared ? `${listBar(`dts-${id}`)}<textarea id="dts-${id}" class="lt-ta dt-ta" data-live data-id="${id}" data-field="sdetails" rows="4" maxlength="${DETAILS_MAX}">${esc(sh)}</textarea><p class="saved dt-saved" aria-live="polite"></p>`
        : `${listHTML(sh, 'sdetails', id, { ro: true })}<p class="help">${T('Ändern und Abhaken darf nur, wem „Darf ändern“ erlaubt wurde.')}</p>`}
      <p class="dt-h">${T('Deine privaten Details')}</p>` : `<p class="dt-h">${T('Details')}</p>`}
    ${listBar(`dt-${id}`)}
    <label class="sr" for="dt-${id}">${T('Details zu {n}', { n: esc(n.title) })}</label>
    <textarea id="dt-${id}" class="lt-ta dt-ta" data-live data-id="${id}" data-field="details" rows="4" maxlength="${DETAILS_MAX}" placeholder="${T(isSpecialE(e) ? 'z. B. Geschenkideen' : 'z. B. Tagesordnung, Fragen oder eine Einkaufsliste')}">${esc(detailsOf(e))}</textarea>
    <p class="saved dt-saved" aria-live="polite"></p>
    ${owner ? `<label class="share-edit dt-share"><input type="checkbox" data-action="details-share" data-id="${id}" ${e.dShare ? 'checked' : ''}><span>${T('Details mit Eingeladenen teilen')}</span></label>
      <p class="help">${T(e.dShare ? 'Alle Eingeladenen sehen diese Details. Wer „Darf ändern“ hat, kann sie auch bearbeiten und abhaken.' : 'Aus: Nur du siehst diese Details.')}</p>` : ''}
  </div>`;
}

// Vorschau in der Terminzeile: Kästchen direkt abhakbar
function detailsPreview(e) {
  if (e.virtual) return '';
  const sh = sharedDetailsOf(e), own = detailsOf(e);
  const n = noteById(e.noteId);
  const shOk = sh && sh.trim();
  if (!shOk && !own.trim()) return '';
  const canSh = !!n?.shared?.edit;
  return `<div class="dt-prev">${shOk ? listHTML(sh, 'sdetails', e.id, { ro: !canSh }) : ''}${own.trim() ? listHTML(own, 'details', e.id) : ''}</div>`;
}

async function listCheck(el) {
  const { src, id } = el.dataset, i = Number(el.dataset.line);
  const e = S.entries.find(x => x.id === id);
  if (!e) return;
  const field = src === 'sdetails' ? 'sdetails' : 'details';
  const all = () => { const p = listProgress([sharedDetailsOf(e), detailsOf(e)].filter(Boolean).join('\n')); return p.total > 0 && p.done === p.total; };
  const wasAll = all();
  await saveDetails(id, toggleLineText(e[field] || '', i), field);
  if (field === 'sdetails' || e.dShare) sharePush();
  refreshAll();
  // In der Termin-Ansicht den neuen Stand gleich zeigen (sonst nimmt ein zweiter Tipp den Haken unbemerkt wieder weg)
  const ev = $('.ev-details', modalLayer);
  if (ev && !modalLayer.hidden) { ev.innerHTML = `<h3 class="ev-sub">${T('Details')}</h3>${detailsPreview(e)}`; ev.querySelector(`[data-line="${i}"]`)?.focus({ preventScroll: true }); }
  // Gerade den letzten Punkt abgehakt: anbieten, den ganzen Termin abzuhaken
  if (!wasAll && all() && e.status === 'planned' && !noCheck(e)) {
    const n = noteById(e.noteId);
    const ok = await confirmDialog({ title: 'Alles erledigt', text: T('Alle Punkte sind abgehakt. Termin „{n}“ auch abhaken?', { n: n?.title || '' }), ok: 'Termin abhaken', cancel: 'Noch nicht', danger: false });
    if (ok && e.status === 'planned') await toggleEntry(e.id);
  }
}

async function setDetailsShare(id, on) {
  const e = S.entries.find(x => x.id === id);
  if (!e) return;
  if (on) e.dShare = true; else delete e.dShare;
  e.dShareAt = Date.now();
  await DB.put('entries', e);
  sharePush();
  refreshAll();
  toast(T(on ? 'Details werden jetzt mit den Eingeladenen geteilt' : 'Details sind jetzt wieder privat'));
}

// Listen eines Tages im Tagesplan: abhaken, ohne den Termin zu öffnen
function planListsHTML(list) {
  const withLists = list.filter(e => !e.virtual && listProgress([sharedDetailsOf(e), detailsOf(e)].filter(Boolean).join('\n')).total);
  if (!withLists.length) return '';
  return `<div class="dp-lists">${withLists.map(e => {
    const n = noteById(e.noteId);
    return `<div class="dp-list" style="--c:${colorOf(n.color)}"><p class="dp-list-h"><i class="sw"></i>${esc(n.title)}${detailsBadge(e)}</p>${detailsPreview(e)}</div>`;
  }).join('')}</div>`;
}

/* ---------- Ereignisse ---------- */

const actions = {
  'set-theme': el => {
    const m = ['light', 'dark'].includes(el.dataset.theme) ? el.dataset.theme : 'auto';
    if (m === 'auto') store.del('hk.theme'); else store.set('hk.theme', m);
    applyTheme(m);
    document.querySelectorAll('[data-action=set-theme]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.theme === m)));
  },
  'set-lang': async el => {
    const l = el.dataset.lang === 'en' ? 'en' : 'de';
    if (!S.profile || l === lang()) return;
    S.profile.lang = l;
    S.profile.metaAt = Date.now(); // die Sprache gleicht sich wie Name und Farbe mit den anderen Geräten ab
    await DB.put('profiles', S.profile);
    await loadProfiles();
    setLang(l);
    render();
    profileMenu();
  },
  'new-profile': newProfileDialog,
  'pick-profile': el => pickProfile(el.dataset.id),
  'pin-key': el => pinKey(el.dataset.k),
  'tp-check': async el => {
    await toggleEntry(el.dataset.id, { fromOpen: true });
    // Liste im Fenster neu, Fokus auf den nächsten Haken (sonst auf die Überschrift)
    const body = $('#modal-layer .tp-body');
    if (!body) return;
    const all = [...modalLayer.querySelectorAll('[data-action=tp-check]')], i = all.indexOf(el);
    body.innerHTML = tpBody();
    const next = modalLayer.querySelectorAll('[data-action=tp-check]')[Math.max(0, i)] || $('#tp-title');
    next.focus({ preventScroll: true });
  },
  'tp-open': async el => {
    const id = el.dataset.id;
    closeModal();
    await openDay(el.dataset.date || todayIso());
    // Den angetippten Eintrag im Tag zeigen: hinscrollen, kurz hervorheben, Fokus drauf
    const row = $(`#sheet-layer [data-row="${CSS.escape(id)}"]`);
    if (!row) return;
    row.scrollIntoView({ block: 'center' });
    row.classList.add('flash');
    setTimeout(() => row.classList.remove('flash'), 1600);
    $('.d-title', row)?.focus({ preventScroll: true });
  },
  'tp-add': () => { plusMenu(todayIso()); plusBack = true; },
  'pin-del': () => { if (pinBusy || Date.now() < pinPauseUntil) return; S.pinInput = S.pinInput.slice(0, -1); updatePinDots(); },
  'to-profiles': async () => { S.lockTarget = null; S.pinInput = ''; await loadProfiles(); S.screen = 'profiles'; render(); },
  tab: el => {
    // Der Tag als Fenster gehört zum Kalender: beim Wechsel in einen anderen Bereich schließen
    if (sheetOpen) closeSheet();
    if (S.view === 'diary') leaveDiaryView();
    if (S.view === 'shared' && typeof gmRecStop === 'function') gmRecStop(true);
    // Der Tagebuch-Reiter öffnet immer mit heute
    if (el.dataset.tab === 'diary') S.diaryDay = S.diaryOpenedFor = todayIso();
    S.view = el.dataset.tab;
    store.set('hk.view', S.view);
    renderApp();
    window.scrollTo(0, 0);
  },
  'more-toggle': el => {
    if (el.dataset.k === 'open') S.moreOpen = !S.moreOpen;
    else { S.notesMore = !notesAllShown(); if (!S.notesMore) S.openNote = null; }
    renderView();
    const b = document.querySelector(`.more-toggle[data-k="${el.dataset.k}"]`);
    b?.focus({ preventScroll: true });
  },
  'list-ins': el => {
    const ta = document.getElementById(el.dataset.for);
    if (!ta) return;
    // Aus der Haken-Ansicht heraus: neuen Punkt anhängen statt die letzte Zeile umzuwandeln
    if (ta._live && el.dataset.k === 'c') {
      if (document.activeElement !== ta) { ltAddItem(ta); return; }
      // Beim Schreiben im Textfeld: aktuelle Zeile(n) zur Liste machen und gleich mit runden Haken weiterschreiben
      const li = ta.value.slice(0, ta.selectionEnd).split('\n').length - 1;
      listInsert(ta, 'c');
      if (!hasChk(ta.value)) return;
      ta._edit = true;
      ta.blur();
      ltShow(ta);
      ltFocusLine(ta, li);
      return;
    }
    ltEdit(ta);
    listInsert(ta, el.dataset.k);
  },
  'list-check': el => listCheck(el),
  dictate: el => { const ta = document.getElementById(el.dataset.for); if (ta) ltEdit(ta); dictate(el); },
  'diary-day': el => diaryGo(el.dataset.date, el.dataset.date < S.diaryDay ? -1 : el.dataset.date > S.diaryDay ? 1 : 0),
  'diary-shift': el => diaryGo(iso(addDays(parse(S.diaryDay), Number(el.dataset.d))), Number(el.dataset.d)),
  'details-share': el => setDetailsShare(el.dataset.id, el.checked),
  'cal-mode': el => {
    S.calMode = el.dataset.mode;
    store.set('hk.calMode', S.calMode);
    const now = new Date();
    if (S.calMode === 'week' && S.cursor.getFullYear() === now.getFullYear() && S.cursor.getMonth() === now.getMonth()) S.cursor = now;
    renderView();
  },
  'cal-prev': () => { shiftCal(-1); animateCal(-1); },
  'cal-next': () => { shiftCal(1); animateCal(1); },
  // Direkt in die Tagesansicht von heute; der Kalender dahinter springt mit
  'cal-open-today': () => { S.cursor = new Date(); S.pick = null; renderView(); openDay(todayIso()); },
  'week-style': () => { store.set('hk.weekList', !weekList()); renderView(); $('.wk-style')?.focus({ preventScroll: true }); },
  'cal-today': () => {
    if (atToday() && calSel() === todayIso()) { openDay(todayIso()); return; }
    S.cursor = new Date(); S.calSel = todayIso(); S.calPicked = true; S.pick = null; renderView(); animateCal(0);
  },
  'cal-pick': () => {
    if (S.pick) { closePicker(true); return; }
    S.pick = { y: S.cursor.getFullYear(), m: S.cursor.getMonth() };
    renderView();
    ($('#cal-picker [aria-current=date]') || $('#cal-picker .today') || $('#cal-picker [data-action=pick-day]:not(.out)'))?.focus({ preventScroll: true });
  },
  'pick-shift': el => {
    const d = new Date(S.pick.y, S.pick.m + Number(el.dataset.d), 1);
    S.pick = { y: d.getFullYear(), m: d.getMonth() };
    renderView();
    $(`#cal-picker [data-action=pick-shift][data-d="${el.dataset.d}"]`)?.focus({ preventScroll: true });
  },
  'pick-day': el => {
    const d = parse(el.dataset.date);
    S.cursor = S.calMode === 'month' ? new Date(d.getFullYear(), d.getMonth(), 1) : d;
    S.pick = null;
    renderView();
    $('.cal-pick-btn')?.focus({ preventScroll: true });
  },
  'open-day': el => openDay(el.dataset.date),
  'cal-sel': (el, ev) => {
    const ds = el.dataset.date;
    // Termin antippen: in der Woche und am Desktop sofort, im Monat am Handy beim zweiten Tipp auf den gewählten Tag
    const hit = ev?.target.closest?.('[data-eid]');
    // Am Desktop gehört der zweite Klick eines Doppelklicks zum Anlegen (siehe dblclick), nicht zum Öffnen des Tages
    if (!hit && ev?.detail > 1 && WIDE.matches) return;
    // Desktop-Raster: ein Klick auf eine freie Zeit legt dort einen Termin an (wie bei Google). Kurz warten, falls es ein Doppelklick wird.
    if (!hit && WIDE.matches && el.classList.contains('wg-col') && ev?.clientY != null) {
      const y = ev.clientY - el.getBoundingClientRect().top;
      clearTimeout(gridNewT);
      gridNewT = setTimeout(() => { if (modalLayer.hidden && pageLayer.hidden) gridNew(ds, y); }, 260);
      return;
    }
    if (hit && (S.calMode === 'week' || sideSheet() || (ds === calSel() && S.calPicked))) { openEntry(hit.dataset.eid); return; }
    // Erster Tipp wählt den Tag (auch heute), ein zweiter Tipp auf denselben Tag öffnet ihn
    if (ds === calSel() && S.calPicked) { openDay(ds); return; }
    // Desktop: der Tag steht als Fenster daneben, ein Klick zeigt dort gleich den neuen Tag
    if (sheetOpen && sideSheet()) { openDay(ds, true, S.dayTab); return; }
    S.calSel = ds;
    S.calPicked = true;
    renderView();
    document.querySelector(`#cal-body [data-date="${ds}"]`)?.focus({ preventScroll: true });
    // Kurz warten: Ein schneller zweiter Tipp soll noch denselben Tag treffen und ihn öffnen
    clearTimeout(showAgendaT);
    showAgendaT = setTimeout(() => showAgenda(ds), 320);
  },
  'ag-open': el => openDay(calSel(), false, el.dataset.t),
  'ag-edit': el => openEntry(el.dataset.id),
  'fab-diary': async () => {
    if (!(await unlockDiary())) return;
    await diaryGo(todayIso());
    const t = $('#diary-text');
    if (!t) return;
    t.focus({ preventScroll: true });
    t.setSelectionRange(t.value.length, t.value.length);
    t.scrollIntoView({ block: 'center' });
  },
  'fab-add': () => plusMenu(calSel()),
  'notes-tab': el => {
    store.set(`hk.notesTab.${S.profile.id}`, el.dataset.t);
    S.moreOpen = false;
    S.notesMore = false;
    renderView();
    const b = document.querySelector(`.ntabs [data-t="${el.dataset.t}"]`);
    b?.focus({ preventScroll: true });
    b?.scrollIntoView({ block: 'nearest', inline: 'center' });
  },
  'plus-pick': el => {
    plusBack = false;
    const date = el.dataset.date || null, t = el.dataset.tpl ? tplById(el.dataset.tpl) : null;
    closeModal();
    const time = (t ? t.type : el.dataset.type) === 'event' && el.dataset.from ? { from: el.dataset.from, to: el.dataset.to || null } : null;
    openNotePage({ date, type: t ? t.type : el.dataset.type, tpl: t?.id || null, time });
  },
  'tpl-manage': () => tplManage(),
  'tpl-edit': el => tplEdit(el.dataset.id),
  'tpl-from-note': el => tplFromNote(el.dataset.id),
  'cal-type': el => {
    const h = calHidden(), k = el.dataset.t;
    if (h.has(k)) h.delete(k); else h.add(k);
    store.set(`hk.calTypes.${S.profile.id}`, [...h]);
    renderView();
    $(`.cf-type[data-t="${k}"]`)?.focus();
  },
  'hol-country': el => setHol({ c: el.dataset.c }),
  'cal-filter-open': () => { S.calFilterOpen = !S.calFilterOpen; renderView(); $(S.calFilterOpen ? '#cf-menu button' : '.cf-btn')?.focus(); },
  'cal-filter-note': el => {
    const f = calFilter();
    if (f.has(el.dataset.id)) f.delete(el.dataset.id); else f.add(el.dataset.id);
    saveCalFilter();
    renderView();
    $(`#cf-menu [data-id="${CSS.escape(el.dataset.id)}"]`)?.focus();
  },
  'cal-filter-all': el => {
    calFilter().clear();
    saveCalFilter();
    // Außerhalb des Menüs hebt „Filter aufheben“ auch ausgeblendete Arten auf
    if (!el.closest('#cf-menu')) { calHidden().clear(); store.set(`hk.calTypes.${S.profile.id}`, []); }
    const inMenu = !!el.closest('#cf-menu');
    S.calFilterOpen = inMenu;
    renderView();
    (inMenu ? $('#cf-menu button') : $('.cf-btn'))?.focus();
  },
  'edit-range': el => editRange(el.dataset.id),
  'goto-day': el => {
    // Nach dem Schließen des Tages zurück zum Reiter, aus dem man kam (Notizen oder Karte)
    S.returnView = S.view !== 'calendar' ? S.view : null;
    S.view = 'calendar';
    store.set('hk.view', S.view);
    S.cursor = parse(el.dataset.date);
    renderApp();
    openDay(el.dataset.date, true);
  },
  // Von der Eintragsseite zum ersten Tag einer Wiederholung im Kalender
  'series-first': async el => {
    const d = el.dataset.date;
    if (NP) { await closeNotePage(); if (NP) return; }
    actions['goto-day']({ dataset: { date: d } });
  },
  'close-sheet': closeSheet,
  'close-modal': closeModal,
  'toggle-entry': async el => {
    // Abhaken: erst kurz das Häkchen ploppen lassen, dann speichern (bei „weniger Bewegung“ sofort)
    if (el.classList.contains('pop')) return;
    if (el.closest('.olist')) {
      if (Date.now() < (S.olistCalm || 0)) return;
      S.olistCalm = Date.now() + 700;
    }
    const popped = !el.classList.contains('on') && !el.classList.contains('locked') && !REDUCED_MOTION();
    if (popped) {
      el.classList.add('on', 'pop');
      await new Promise(r => setTimeout(r, 300));
    }
    try { await toggleEntryFrom(el); } finally { if (popped && el.isConnected) el.classList.remove('on', 'pop'); }
  },
  'delete-entry': el => deleteEntry(el.dataset.id),
  'entry-loc': el => entryLoc(el.dataset.id),
  'np-new-loc': async () => {
    const l = await pickLocation({ title: T('Ort für den neuen Eintrag'), current: NP?.pendingLoc || null });
    if (l === null || !NP) return;
    NP.pendingLoc = l === 'remove' ? null : l;
    renderNotePage();
  },
  'np-new-share': () => {
    if (!NP) return;
    if (!NP.pendingShare && typeof acct === 'function' && !acct(S.profile?.id)) { toast(T('Zum Einladen brauchst du ein Konto. Richte es im Profilmenü ein.')); return; }
    NP.pendingShare = !NP.pendingShare; renderNotePage(); },
  'np-type-open': el => { const f = el.closest('form'); NP.typeOpen = true; f.classList.add('type-open'); f.querySelector('[name=ntype]:checked')?.focus(); },
  'np-fd-open': el => { const f = el.closest('form'); NP.fdOpen = true; f.classList.add('fd-open'); f.querySelector('[name=date]')?.focus(); },
  'np-loc-none': () => toast(T('Der Ort gehört zu einem Datum. Trag zuerst unter „Alle Daten“ eins ein.')),
  'np-loc': async el => {
    if (sharedEntryLocked(el.dataset.id)) return;
    const e = await materialize(el.dataset.id);
    if (!e) return;
    if (NP) { NP.entryId = e.id; NP.entryDate = e.date; }
    entryLoc(e.id);
  },
  'diary-loc': () => diaryLoc(),
  'diary-loc-remove': () => setDiaryLoc(S.selected, null),
  'travel-country': el => openTravelCountry(el.dataset.iso),
  'travel-letter': el => {
    TRAVEL.letter = TRAVEL.letter === el.dataset.l && !TRAVEL.all && !TRAVEL.q.trim() ? '' : el.dataset.l;
    TRAVEL.all = false;
    TRAVEL.q = '';
    $('#t-q').value = '';
    travelListUpdate();
  },
  'travel-all': () => {
    TRAVEL.all = !TRAVEL.all;
    TRAVEL.q = '';
    $('#t-q').value = '';
    travelListUpdate();
    if (!TRAVEL.all) $('#t-all').scrollIntoView({ block: 'nearest' });
  },
  'map-filter': el => { S.mapFilter = el.dataset.f; store.set('hk.mapFilter', S.mapFilter); renderMap($('#view'), true); },
  'open-note': el => openNotePage({ noteId: el.dataset.id }),
  'np-open': el => openNotePage({ noteId: el.dataset.note, entryId: el.dataset.id }),
  'np-close': () => closeNotePage(),
  'np-pick': async el => {
    if (el.dataset.id === NP.entryId) return;
    if (npDirty(['efrom', 'eto'])) {
      const drop = await confirmDialog({ title: 'Uhrzeit verwerfen?', text: 'Die geänderte Uhrzeit ist noch nicht gespeichert. Tipp auf „Weiter bearbeiten“ und dann auf Speichern, um sie zu behalten.', ok: 'Verwerfen', cancel: 'Weiter bearbeiten' });
      if (!drop || !NP) return;
    }
    NP.entryId = el.dataset.id;
    NP.entryDate = null;
    renderNotePage({ newEntry: true });
    $('.npage', pageLayer).scrollTop = 0;
  },
  'new-note': () => plusMenu(sheetOpen ? S.selected : null),
  'edit-note': el => openNotePage({ noteId: el.dataset.id }),
  'delete-note': el => deleteNote(el.dataset.id),
  'add-status': el => { S.addStatus = el.dataset.s; renderDayTasks(); },
  'add-range': el => {
    S.addEnd = el.dataset.r === '1' ? (S.addEnd || '') : null;
    S.addRecur = el.dataset.r === '2';
    renderDayTasks();
    if (S.addEnd !== null) $('#add-end')?.focus();
  },
  'day-tab': el => {
    S.dayTab = el.dataset.t;
    showDayTab();
    // Auf dem Handy nicht sofort die Tastatur öffnen: erst beim Antippen des Textfelds
    if (S.dayTab === 'diary' && !matchMedia('(pointer: coarse)').matches) $('#diary-text')?.focus({ preventScroll: true });
  },
  'lang-switch': () => { setLang(lang() === 'en' ? 'de' : 'en'); render(); },
  'plan-open': el => showEntryInList(el.dataset.id),
  // Tagesplan: „Termin hinzufügen“ und Tippen auf eine Stunde öffnen gleich einen neuen Termin an diesem Tag
  // Zum nächsten Termin außerhalb des sichtbaren Ausschnitts
  'plan-more': el => {
    const sc = $('#dp-scroll'), up = el.dataset.dir === 'up', top = sc.scrollTop, bottom = top + sc.clientHeight;
    const evs = [...sc.querySelectorAll('.dp-ev')].sort((a, b) => a.offsetTop - b.offsetTop);
    const b = up ? evs.filter(x => x.offsetTop + x.offsetHeight <= top + 4).pop() : evs.find(x => x.offsetTop >= bottom - 4);
    if (!b) return;
    sc.scrollTop = Math.max(0, b.offsetTop - 40);
    planMore();
    b.focus({ preventScroll: true });
  },
  'plan-add': () => openNotePage({ date: S.selected, type: 'event' }),
  'plan-hour': el => {
    const h = Number(el.dataset.h);
    openNotePage({ date: S.selected, type: 'event', time: { from: `${pad(h)}:00`, to: h < 23 ? `${pad(h + 1)}:00` : '23:59' } });
  },
  'entry-edit': el => openEntry(el.dataset.id),
  'np-done': () => closeNotePage(),
  'skip-nav': () => $('.tabbar .tab[aria-current=page]')?.focus(),
  'entry-view-edit': el => { const id = el.dataset.id; closeModal(); openNotePage({ entryId: id }); },
  // Löschen aus der Ansicht: einzelner Termin wie „Termin löschen“, Serien und mehrere Daten mit Rückfrage
  'entry-view-del': el => {
    const e = entryById(el.dataset.id), n = e && noteById(e.noteId);
    if (!n) return;
    closeModal();
    if (e.virtual || hasRule(n) || S.entries.filter(x => x.noteId === n.id).length > 1) deleteEntry(e.id); else deleteNote(n.id);
  },
  'entry-dup': el => { const e = entryById(el.dataset.id); if (!e) return; closeModal(); dupEntry(e); },
  'entry-time-clear': el => setEntryTime(el.dataset.id, null),
  // Tag: vorhandene Notiz mit einem Tipp eintragen (heute/früher erledigt, in der Zukunft geplant), ohne Uhrzeit
  'day-quick': el => onceAdding(async () => {
    const ds = S.selected, n = noteById(el.dataset.id);
    if (!n) return;
    // Schon überfällig: lieber die alte Aufgabe auf diesen Tag verschieben als eine zweite anlegen
    const od = ds > todayIso() && S.entries.filter(x => x.noteId === n.id && !x.virtual && isOverdue(x)).sort((a, b) => a.date.localeCompare(b.date))[0];
    if (od) {
      const mv = await confirmDialog({ title: T('„{n}“ verschieben?', { n: n.title }), text: T('„{n}“ ist seit {d} überfällig. Auf diesen Tag verschieben?', { n: n.title, d: fmtShort(od.date) }), ok: 'Verschieben', extra: 'Zusätzlich eintragen', danger: false });
      if (!mv) return;
      if (mv === true) {
        const old = od.date;
        od.date = ds; if (ds > todayIso() || ds === todayIso()) od.status = 'planned';
        await DB.put('entries', od);
        refreshAll();
        toast(T('„{n}“ auf {d} verschoben', { n: n.title, d: fmtShort(ds) }), async () => { od.date = old; await DB.put('entries', od); refreshAll(); });
        return;
      }
    }
    const e = await addEntry(n.id, ds, ds > todayIso() ? 'planned' : 'done');
    if (!e) return;
    refreshAll();
    toast(T(e.status === 'done' ? '„{n}“ als erledigt eingetragen' : '„{n}“ geplant', { n: n.title }), async () => {
      await DB.del('entries', e.id);
      S.entries = S.entries.filter(x => x.id !== e.id);
      refreshAll();
    });
  }),
  'quick-add': el => onceAdding(async () => {
    if (S.addRecur) { const n = noteById(el.dataset.id); if (n) await applyDayRecur(n); return; }
    const end = dayEnd();
    if (end === false) return;
    const time = addTime();
    if (time === false) return;
    const e = await addEntry(el.dataset.id, end ? dayStart() : S.selected, S.addStatus, end, time);
    if (e?.end) { S.addEnd = null; S.addStart = null; }
    if (e && !e.end) S.addTime = null;
    if (e && !e.end) toast(T('„{n}“ eingetragen', { n: noteById(e.noteId).title }) + (timeOf(e) ? `, ${fmtTime(timeOf(e))}` : ''));
    if (e?.end) toast(T('„{n}“ eingetragen: {s}', { n: noteById(e.noteId).title, s: fmtSpan(e) }));
    if (e) refreshAll();
  }),
  'add-photo': () => $('#photo-input').click(),
  'view-photo': el => viewPhoto(el.dataset.id),
  'delete-media': el => deleteMedia(el.dataset.id),
  'rec-start': startRec,
  'rec-stop': stopRec,
  'profile-menu': () => profileMenu(),
  'menu-tab': el => {
    S.menuTab = el.dataset.tab;
    modalLayer.querySelectorAll('[data-action=menu-tab]').forEach(b => b.setAttribute('aria-selected', String(b === el)));
    modalLayer.querySelectorAll('.menu-pane').forEach(x => { x.hidden = x.id !== `mp-${el.dataset.tab}`; });
  },
  'switch-profile': async () => { closeModal(); await stopRec(); closeSheet(); if (typeof cloudFlush === 'function') cloudFlush(); S.profile = null; hideToast(); await loadProfiles(); S.screen = 'profiles'; render(); },
  'pin-forgot': forgotPin,
  'hide-hint': () => { store.set('hk.hintHidden', Date.now()); $('.install-hint')?.remove(); fitMapHeight(); },
  'lock-now': lockNow,
  'edit-profile': () => fromSettings(editProfile),
  'pin-set': () => fromSettings(setPin),
  'diary-unlock': async () => {
    if (!(await unlockDiary())) return;
    if (sheetOpen) await openDay(S.selected, true, 'diary');
    else renderView();
  },
  'pin-remove': () => fromSettings(removePin),
  export: async () => { closeModal(); if (await unlockDiary()) exportDialog(); },
  import: () => { closeModal(); $('#import-input').click(); },
  'ics-guide': () => icsGuide(),
  'ics-export': () => fromSettings(icsExportDialog),
  'ics-pick': () => { closeModal(); $('#ics-input').click(); },
  'delete-profile': () => { closeModal(); deleteProfile(); },
};

document.addEventListener('click', e => {
  if (S.calFilterOpen && !e.target.closest('.cf-wrap')) {
    S.calFilterOpen = false;
    if (S.view === 'calendar') { renderView(); e.preventDefault(); return; }
  }
  const el = e.target.closest('[data-action]');
  if (!el || el.disabled) return;
  const fn = actions[el.dataset.action];
  if (fn) { e.preventDefault(); fn(el, e); }
});

// Schnelles Doppeltippen trägt nicht doppelt ein
async function onceAdding(fn) {
  if (S.adding) return;
  S.adding = true;
  try { await fn(); } finally { S.adding = false; }
}

const submits = {
  'np-save': form => { if (form.dataset.id) closeNotePage(); else saveNotePage(form); },
  'entry-time': form => {
    const fd = new FormData(form);
    const from = fd.get('from') || '', to = fd.get('to') || '';
    const err = timeError(from, to);
    if (err) { showTimeErr(form, err); form.querySelector(from ? '[name=to]' : '[name=from]')?.focus(); return; }
    setEntryTime(form.dataset.id, validTime({ from, to }));
  },
  'add-date': async form => {
    const fd = new FormData(form);
    if (fd.get('kind') === 'recur') {
      const n = noteById(form.dataset.id);
      const r = n && recurInput(form, form.querySelector('.add-msg'));
      if (r) await applyDayRecur(n, r);
      return;
    }
    const sp = readSpan(fd);
    if (sp.error) { toast(sp.error); return; }
    const e = await addEntry(form.dataset.id, sp.date, fd.get('status'), sp.end);
    if (e) { refreshAll(); toast(T('{s} eingetragen', { s: fmtSpan(e) })); }
  },
  'day-new-note': form => onceAdding(async () => {
    const title = new FormData(form).get('title').trim();
    if (!title) { toast('Gib einen Namen für den neuen Eintrag ein, zum Beispiel „Wäsche gemacht“.'); $('#day-new-title')?.focus(); return; }
    if (S.addRecur) {
      const r = dayRecurInput();
      if (!r) return;
      const ex = S.notes.find(x => x.title.toLowerCase() === title.toLowerCase());
      if (ex) { await applyDayRecur(ex, r); if (!S.addRecur && $('#day-new-title')) $('#day-new-title').value = ''; return; }
      const n = await createNote(title, null, r);
      $('#day-new-title').value = '';
      S.addRecur = false;
      S.addRecurVal = null;
      refreshAll();
      $('#day-new-title')?.focus({ preventScroll: true });
      toast(T('„{n}“ angelegt: {r}', { n: n.title, r: recurText(r) }), async () => {
        // Auch Daten, die inzwischen zu dieser Notiz eingetragen wurden, mit entfernen
        const es = S.entries.filter(e => e.noteId === n.id);
        await DB.del('notes', n.id);
        if (es.length) await DB.bulk('entries', { del: es.map(e => e.id) });
        S.notes = S.notes.filter(x => x.id !== n.id);
        S.entries = S.entries.filter(e => e.noteId !== n.id);
        refreshAll();
      });
      return;
    }
    const end = dayEnd();
    if (end === false) return;
    const time = addTime();
    if (time === false) return;
    let n = S.notes.find(x => x.title.toLowerCase() === title.toLowerCase());
    const isNew = !n;
    if (!n) n = await createNote(title);
    const e = await addEntry(n.id, end ? dayStart() : S.selected, S.addStatus, end, time);
    if (e?.end) { S.addEnd = null; S.addStart = null; }
    if (e && !e.end) S.addTime = null;
    if (e && $('#day-new-title')) $('#day-new-title').value = '';
    if (e) { refreshAll(); if (!hiddenToast(n, e.date, T('„{n}“ eingetragen', { n: n.title }))) toast(T(isNew ? '„{n}“ eingetragen und unter Notizen angelegt' : '„{n}“ eingetragen', { n: n.title })); }
    $('#day-new-title')?.focus();
  }),
};

document.addEventListener('submit', e => {
  const form = e.target.closest('[data-submit]');
  if (!form) return;
  e.preventDefault();
  submits[form.dataset.submit]?.(form);
});

document.addEventListener('change', e => {
  const t = e.target;
  if (t.type !== 'time') return;
  // Paare: from/to, efrom/eto (Termin auf der Notiz-Seite), rfrom/rto (Wiederholung)
  const from = t.id === 'add-from' || /^[er]?from$/.test(t.name);
  const box = t.closest('.np-time, form, .add-time');
  const toName = t.name.replace(/from$/, 'to'), fromName = t.name.replace(/to$/, 'from');
  const to = box?.querySelector(t.id === 'add-from' ? '#add-to' : `[name=${toName}]`);
  // Beim Verschieben von „Von“ bleibt die Dauer gleich
  const prev = t.dataset.prev ?? t.defaultValue;
  if (from && to?.value && TIME_RE.test(prev) && TIME_RE.test(t.value) && to.value > prev) {
    const end = minOf(t.value) + minOf(to.value) - minOf(prev);
    if (end < 1440) to.value = `${String(Math.floor(end / 60)).padStart(2, '0')}:${String(end % 60).padStart(2, '0')}`;
  }
  t.dataset.prev = t.value;
  // Fehler sofort unter den Feldern zeigen, nicht erst beim Speichern
  const fv = box?.querySelector(`#add-from, [name=${from ? t.name : fromName}]`)?.value || '', tv = box?.querySelector(`#add-to, [name=${from ? toName : t.name}]`)?.value || '';
  // Termin mit Von/Bis-Datum: ein Ende vor dem Beginn rückt auf den nächsten Tag (siehe evWhenSync), kein Fehler
  if (box && !evWhenBox(t)) showTimeErr(box, fv && tv ? timeError(fv, tv) : '');
  if (t.id === 'add-from' || t.id === 'add-to') {
    S.addTime = { from: $('#add-from')?.value || '', to: $('#add-to')?.value || '' };
    // Was heute erst noch kommt, ist geplant
    const now = new Date(), nowT = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    if (t.id === 'add-from' && S.selected === todayIso() && TIME_RE.test(t.value)) {
      const st = t.value > nowT ? 'planned' : 'done';
      // Nur die Schalter umstellen, nicht neu zeichnen: Sonst landet weiteres Tippen im neuen Feld
      if (st !== S.addStatus) { S.addStatus = st; document.querySelectorAll('[data-action="add-status"]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.s === st))); }
    }
  }
});

// Notiz-Seite: eine Fehlermeldung verschwindet, sobald du weitertippst; das erste Datum einer neuen Notiz
// ist in der Zukunft geplant, sonst erledigt; „Datum hinzufügen“ rollt beim Aufklappen ins Bild
// Termin: Datum und Uhrzeit wie bei Apple und Google. Das Ende rückt mit dem Beginn mit; endet die Uhrzeit vor dem Beginn,
// geht der Termin bis zum nächsten Tag (über Mitternacht). Neue Termine bekommen daraus „Einzelner Tag“ oder „Zeitraum“.
function evWhenBox(t) {
  const f = t?.form || t?.closest?.('form');
  if (!f || f.id !== 'np-form') return null;
  if (t.closest('.ev-when')) return { f, d: 'edate', e: 'eend', a: 'eall' };
  if (!f.dataset.id && f.querySelector('[name=ntype][value=event]:checked') && t.closest('.first-date')) return { f, d: 'date', e: 'end', a: 'allday' };
  return null;
}
const addDayIso = (ds, k) => iso(addDays(parse(ds), k));
document.addEventListener('change', ev => {
  const t = ev.target, w = evWhenBox(t);
  if (!w) return;
  const { f } = w, d = f.elements[w.d], e = f.elements[w.e], from = f.elements.efrom, to = f.elements.eto;
  if (!d || !e) return;
  if (t === d && isDay(d.value)) {
    const prev = d.dataset.prev || d.defaultValue;
    if (isDay(prev) && isDay(e.value)) e.value = addDayIso(d.value, Math.max(0, dayDiff(e.value, prev)));
    d.dataset.prev = d.value;
  }
  if (!isDay(e.value) || (isDay(d.value) && e.value < d.value)) e.value = d.value;
  if (t.name === w.a && !t.checked && from && !from.value) { const h = nextHour(); from.value = h.from; if (to && !to.value) to.value = h.to; }
  if ((t === from || t === to) && from?.value && to?.value && isDay(d.value)) {
    if (e.value === d.value && to.value <= from.value) { e.value = addDayIso(d.value, 1); e.dataset.auto = '1'; }
    else if (e.dataset.auto && e.value === addDayIso(d.value, 1) && to.value > from.value) { e.value = d.value; delete e.dataset.auto; }
  }
  if (t === e) delete e.dataset.auto;
  const k = f.querySelector(`[name=kind][value="${e.value > d.value ? 'range' : 'day'}"]`);
  if (w.d === 'date' && k && !k.checked) { k.checked = true; k.dispatchEvent(new Event('change', { bubbles: true })); }
});

// Überschneidung: Hinweis unter Datum und Uhrzeit, wenn zur selben Zeit schon etwas mit Uhrzeit ansteht
// (kein Hindernis: speichern geht trotzdem, wie bei Google Kalender)
function overlapsAt(ds, from, to, exceptId = null) {
  const a = minOf(from), b = to && to > from ? minOf(to) : a + 60;
  return entriesForDay(ds).filter(x => {
    if (x.id === exceptId || x.status === 'done') return false;
    const n = noteById(x.noteId);
    if (!n || typeOf(n) === 'note') return false;
    // Zeitraum mit Uhrzeit: zählt am ersten Tag ab Beginn, am letzten bis zum Ende, dazwischen ganz
    const rt = rtimeOf(x), t = timeOf(x);
    let s0, e0;
    if (t) { s0 = minOf(t.from); e0 = t.to ? minOf(t.to) : s0 + 60; }
    else if (rt) { s0 = ds === x.date ? minOf(rt.from) : 0; e0 = ds === x.end && rt.to ? minOf(rt.to) : 1440; }
    else return false;
    return s0 < b && a < e0;
  }).map(x => {
    const t = timeOf(x) || rtimeOf(x);
    return `„${noteById(x.noteId).title}“${t && timeOf(x) ? ` (${fmtTime(t)})` : ''}`;
  });
}
function overlapCheck(f = npForm()) {
  const el = f?.querySelector('.ov-warn');
  if (!el) return;
  const ev = f.querySelector('.ev-when');
  const pick = n => f.elements[n]?.value || '';
  const isEv = !!ev || (!f.dataset.id && !!f.querySelector('[name=ntype][value=event]:checked'));
  const date = pick(ev ? 'edate' : 'date'), end = pick(ev ? 'eend' : 'end') || date;
  const all = !!f.elements[ev ? 'eall' : 'allday']?.checked, from = pick('efrom'), to = pick('eto');
  // Nur ein Tag mit Uhrzeit (über Mitternacht: bis 24 Uhr am ersten Tag)
  const one = end === date || (!f.dataset.id && f.querySelector('[name=kind][value=day]:checked') && !ev);
  const hits = isEv && !all && isDay(date) && TIME_RE.test(from) && one ? overlapsAt(date, from, to > from ? to : '', NP?.entryId) : [];
  el.textContent = hits.length ? T('Zur selben Zeit: {l}', { l: hits.slice(0, 3).join(', ') + (hits.length > 3 ? ' …' : '') }) : '';
  el.hidden = !hits.length;
}
document.addEventListener('change', ev => { if (ev.target.form?.id === 'np-form') overlapCheck(ev.target.form); });
document.addEventListener('input', ev => { if (ev.target.form?.id === 'np-form' && ev.target.type === 'time') overlapCheck(ev.target.form); });

// Art gewechselt: passender Beispielname; ein Termin bekommt die nächste volle Stunde, die Wiederholung klappt passend auf oder zu
document.addEventListener('change', e => {
  const t = e.target;
  if (t.name !== 'ntype' || !t.form) return;
  const f = t.form, title = f.querySelector('[name=title]');
  if (title) title.placeholder = T(TYPE_PH[t.value]);
  const rb = f.querySelector('.recur-box');
  if (rb && !f.querySelector('.recur [name=freq]')?.value) rb.open = t.value !== 'event';
  if (!f.dataset.id && t.value === 'event' && f.efrom && !f.efrom.value) { const h = nextHour(); f.efrom.value = h.from; f.eto.value = h.to; }
  if (!f.dataset.id && (t.value === 'event' || t.value === 'special') && f.date && !f.date.value) f.date.value = NP?.date || todayIso();
  if (!f.dataset.id && t.value === 'event' && f.end && f.date?.value && (!f.end.value || f.end.value < f.date.value)) { f.end.value = f.date.value; f.date.dataset.prev = f.date.value; }
});
document.addEventListener('input', e => {
  if (e.target.form?.id === 'np-form') { const er = $('.np-err', pageLayer); if (er) er.textContent = ''; }
});
document.addEventListener('change', e => {
  const t = e.target;
  if (t.form?.id !== 'np-form' || t.form.dataset.id || t.name !== 'date' || !t.value) return;
  const r = t.form.querySelector(`[name=status][value="${defStatus(t.form, t.value)}"]`);
  if (r) r.checked = true;
});
// Besonderer Tag: Liegt das Datum Jahre zurück (z. B. der Tag der Geburt), steht das Jahr als Vorschlag im Feld „Geburtsjahr“
document.addEventListener('change', e => {
  const t = e.target, f = t.form;
  if (f?.id !== 'np-form' || t.name !== 'date' || !t.value || f.querySelector('[name=ntype]:checked')?.value !== 'special') return;
  const born = f.querySelector('[name=born]'), y = Number(t.value.slice(0, 4));
  if (born && !born.value && y >= 1900 && y < new Date().getFullYear()) born.value = y;
});
// Auswahl der Wiederholung nennt den Tag: „Jeden Monat am 7.“, „Jedes Jahr am 10. Dez.“
function freqLabels(f) {
  // Neue Aufgabe in der Vergangenheit: Status zeigen (meist trägt man rückwirkend Erledigtes ein)
  const fdv = f?.querySelector('[name=date]')?.value;
  if (f && !f.dataset.id) f.classList.toggle('past-date', isDay(fdv) && fdv < todayIso());
  const d = (!f?.dataset.id && f?.querySelector('[name=date]')?.value) || f?.querySelector('[name=rstart]')?.value;
  const sel = f?.querySelector('[name=freq]');
  if (!sel || !isDay(d)) return;
  const o = v => sel.querySelector(`option[value=${v}]`);
  if (o('yearly')) o('yearly').textContent = T('Jedes Jahr am {d}', { d: fmt(d, { day: 'numeric', month: 'short' }) });
  if (o('weekly')) o('weekly').textContent = T('Jede Woche am {d}', { d: fmt(d, { weekday: 'long' }) });
  // Neuer Eintrag: der markierte Wochentag folgt dem Datum, solange niemand selbst Tage gewählt hat
  const box = f.querySelector('.r-weekly');
  if (!f.dataset.id && box && !box.dataset.touched) for (const c of box.querySelectorAll('[name=rday]')) c.checked = Number(c.value) === wdIdx(parse(d));
  recurSync(f.querySelector('.recur'), '');
}
document.addEventListener('change', e => {
  if (e.target.form?.id !== 'np-form') return;
  if (e.target.name === 'rday' && e.isTrusted) e.target.closest('.r-weekly').dataset.touched = '1';
  if (e.target.name === 'date' || e.target.name === 'rstart') freqLabels(e.target.form);
});
// Neuer Eintrag: Die Wiederholung beginnt am gewählten Datum, solange „Ab“ nicht selbst geändert wurde
document.addEventListener('input', e => { if (e.target.name === 'rstart' && e.isTrusted) e.target.dataset.touched = '1'; });
document.addEventListener('change', e => {
  const t = e.target, f = t.form;
  if (f?.id !== 'np-form' || (f.dataset.id && f.dataset.rep) || !['date', 'freq'].includes(t.name)) return;
  const rs = f.querySelector('[name=rstart]'), d = f.querySelector('[name=date]')?.value;
  if (rs && d && !rs.dataset.touched && rs.value !== d) { rs.value = d; rs.dispatchEvent(new Event('change', { bubbles: true })); }
});
document.addEventListener('toggle', e => {
  if (e.target.classList?.contains('np-add') && e.target.open) e.target.scrollIntoView({ block: 'nearest', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
}, true);

// PIN-Felder: nur Ziffern
document.addEventListener('input', e => {
  const f = e.target;
  if (f.inputMode !== 'numeric') return;
  const v = f.value.replace(/\D/g, '').slice(0, f.maxLength > 0 ? f.maxLength : 6);
  // Getippte Buchstaben oder Leerzeichen fallen weg – kurz sagen, warum, statt still zu schlucken
  if (/\D/.test(f.value)) {
    const box = f.closest('.field') || f.parentElement;
    let h = box?.querySelector('.digits-only');
    if (box && !h) { box.insertAdjacentHTML('beforeend', `<small class="digits-only" role="status">${T('Nur Ziffern 0–9')}</small>`); h = box.querySelector('.digits-only'); }
    clearTimeout(f._digitsT);
    f._digitsT = setTimeout(() => h?.remove(), 2500);
  }
  f.value = v;
});

// „Urlaub“ im Namen: Aussetzen vorschlagen – bei neuen Einträgen nur, wenn ein Zeitraum gewählt ist (sonst wäre der Haken unsichtbar gesetzt)
const autoPause = f => {
  const box = f?.querySelector('[name=pause]');
  if (!box || box.dataset.touched) return;
  const range = !f.querySelector('[name=kind]') || f.querySelector('[name=kind][value=range]')?.checked;
  box.checked = !!range && PAUSE_WORDS.test(f.querySelector('[name=title]')?.value || '');
};
document.addEventListener('input', e => { if (e.target.name === 'title') autoPause(e.target.form); });
document.addEventListener('change', e => { if (e.target.name === 'kind' || e.target.name === 'ntype') autoPause(e.target.form); });

document.addEventListener('change', e => {
  if (e.target.name === 'pause') e.target.dataset.touched = '1';
  // Beim Tippen meldet das Datumsfeld schon „0002“ als Jahr: erst ab einem echten Jahr neu zeichnen
  const partial = (e.target.id === 'add-end' || e.target.id === 'add-start') && /^0\d{3}-/.test(e.target.value);
  if (partial) return;
  if (e.target.id === 'add-end') { S.addEnd = e.target.value || ''; renderDayTasks(); }
  if (e.target.id === 'add-start') {
    S.addStart = e.target.value || null;
    if (S.addEnd && S.addEnd <= dayStart()) S.addEnd = '';
    renderDayTasks();
  }
  // „Bis“ nie vor dem Start
  if (e.target.name === 'date' && e.target.form?.end && e.target.value) {
    const next = iso(addDays(parse(e.target.value), 1));
    // Neuer Termin (Von/Bis wie bei Apple): „Bis“ darf am selben Tag sein, das Mitrücken erledigt evWhenBox
    e.target.form.end.min = !evWhenBox(e.target) && (e.target.form.dataset.submit === 'add-date' || e.target.form.querySelector('[name=kind]')) ? next : e.target.value;
    if (!e.target.form.end.value || e.target.form.end.value < e.target.form.end.min) e.target.form.end.value = e.target.form.end.min;
  }
});

// Datum in der Zukunft → Status automatisch auf „geplant“
document.addEventListener('change', e => {
  if (e.target.name === 'date' && e.target.type === 'date') {
    const form = e.target.form;
    const v = e.target.value;
    if (!form || !v) return;
    const target = form.querySelector(`input[name=status][value=${defStatus(form, v)}]`);
    if (target) target.checked = true;
  }
});

$('#photo-input').addEventListener('change', e => { handlePhotos([...e.target.files]); e.target.value = ''; });
$('#import-input').addEventListener('change', e => { const f = e.target.files[0]; e.target.value = ''; if (f) importBackup(f); });
$('#ics-input').addEventListener('change', e => { const f = e.target.files[0]; e.target.value = ''; if (f) importIcsFile(f); });

// Die App stellt die Scrollposition selbst wieder her (Tag schließen, In Notizen öffnen)
if ('scrollRestoration' in history) history.scrollRestoration = 'manual';

// Zurück-Taste: erst ein offenes Fenster schließen, dann den Tag
window.addEventListener('popstate', () => {
  // Eigener Schritt zurück beim Schließen der Einstellungen: ein danach geöffnetes Fenster bleibt offen
  if (S.ignorePop) { S.ignorePop = false; return; }
  if (!modalLayer.hidden) {
    closeModal();
    if (NP) history.pushState({ hk: 'page' }, '');
    else if (sheetOpen) history.pushState({ hk: 'sheet' }, '');
  } else if (NP) closeNotePage({ fromPop: true });
  else if (sheetOpen) closeSheet();
});

document.addEventListener('keydown', e => {
  // Filtermenü: Pfeiltasten, Pos1 und Ende wandern durch die Einträge
  const cfItem = e.target.closest?.('#cf-menu button');
  if (cfItem && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) {
    const items = [...document.querySelectorAll('#cf-menu button')];
    const i = items.indexOf(cfItem);
    const j = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : (i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length;
    e.preventDefault();
    items[j].focus();
    return;
  }
  if (e.key === 'Tab' && S.calFilterOpen && e.target.closest?.('#cf-menu')) { S.calFilterOpen = false; renderView(); $('.cf-btn')?.focus(); e.preventDefault(); return; }
  // Tab bleibt im offenen Fenster bzw. im Tag, statt in den Kalender dahinter zu springen
  if (e.key === 'Tab') {
    const box = !modalLayer.hidden ? modalLayer.querySelector('.modal') : !pageLayer.hidden ? pageLayer.querySelector('.npage') : !sheetLayer.hidden ? sheetLayer.querySelector('.sheet') : null;
    if (box) {
      const f = [...box.querySelectorAll('button, [href], input, select, textarea, audio[controls], [tabindex]:not([tabindex="-1"])')]
        .filter(x => !x.disabled && x.offsetParent !== null && !x.closest('[hidden]'));
      if (f.length) {
        const first = f[0], last = f[f.length - 1];
        if (!box.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
        else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    }
  }
  // Reiter im Notizen-Tab: Pfeiltasten, Pos1 und Ende
  const nt = e.target.closest?.('.ntabs [role=tab]');
  if (nt && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) {
    const keys = noteTabs().map(x => x[0]), i = keys.indexOf(nt.dataset.t), L = keys.length;
    const j = e.key === 'Home' ? 0 : e.key === 'End' ? L - 1 : (i + (e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : L - 1)) % L;
    e.preventDefault();
    actions['notes-tab']($(`#ntab-${CSS.escape(keys[j])}`));
    return;
  }
  // Umschalter im Tag: Pfeiltasten wie bei Reitern üblich
  const tab = e.target.closest?.('.day-tabs [role=tab]');
  if (tab && ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) {
    const keys = ['plan', 'tasks', 'diary'];
    const i = keys.indexOf(tab.dataset.t);
    const j = e.key === 'Home' ? 0 : e.key === 'End' ? 2 : (i + (e.key === 'ArrowRight' ? 1 : 2)) % 3;
    e.preventDefault();
    S.dayTab = keys[j];
    showDayTab();
    $(`#tab-${keys[j]}`)?.focus();
    return;
  }
  if (e.key === 'Escape') {
    if (S.calFilterOpen && modalLayer.hidden && sheetLayer.hidden) { S.calFilterOpen = false; renderView(); $('.cf-btn')?.focus(); }
    else if (!modalLayer.hidden) { const b = $('[data-esc]', modalLayer); if (b) b.click(); else closeModal(); }
    else if (NP) closeNotePage();
    else if (!sheetLayer.hidden) closeSheet();
    return;
  }
  if (S.screen === 'lock' && modalLayer.hidden) {
    if (/^\d$/.test(e.key)) pinKey(e.key);
    else if (e.key === 'Backspace') actions['pin-del']();
  }
});

/* ---------- Wischgesten ---------- */
// Kalender: Monat/Woche wechseln, die Seite läuft mit dem Finger mit (wie Google Kalender)
// Tagesfenster: links/rechts = anderer Tag, am Kopf nach unten = schließen
// Terminzeile: nach rechts = abhaken, nach links = löschen bzw. überspringen (mit Rückfrage)
const reduceMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const EDGE = 24; // Randbereich bleibt der Zurück-Geste des Handys
let gest = null, swallowClick = 0;

// Neuen Kalenderinhalt von der Seite hereinschieben (dir: +1 von rechts, -1 von links, 0 nur einblenden)
function animateCal(dir) {
  const el = $('#cal-body');
  if (!el || reduceMotion()) return;
  el.style.transition = 'none';
  el.style.transform = dir ? `translateX(${dir * 100}%)` : 'none';
  el.style.opacity = dir ? '1' : '.3';
  el.getBoundingClientRect();
  el.style.transition = 'transform .24s cubic-bezier(.2,.8,.2,1), opacity .24s ease-out';
  el.style.transform = '';
  el.style.opacity = '';
}

function slideIn(el, dir) {
  if (!el || reduceMotion()) return;
  el.style.transition = 'none';
  el.style.transform = `translateX(${dir * 100}%)`;
  el.getBoundingClientRect();
  el.style.transition = 'transform .24s cubic-bezier(.2,.8,.2,1)';
  el.style.transform = '';
}

function hScrollable(t, stop) {
  for (let el = t; el && el !== stop; el = el.parentElement) {
    if (el.scrollWidth > el.clientWidth + 2 && /auto|scroll/.test(getComputedStyle(el).overflowX)) return true;
  }
  return false;
}

let dayBusy = false;
async function goDay(dir) {
  if (dayBusy || !sheetOpen) return;
  dayBusy = true;
  try {
    flushDiary();
    // Der gewählte Reiter (Plan, Termine, Tagebuch) bleibt beim Blättern erhalten
    await openDay(iso(addDays(parse(S.selected), dir)), true, S.dayTab);
    slideIn($('.sheet-body', sheetLayer), dir);
  } finally { dayBusy = false; }
}

function rowActions(row) {
  const chk = row.querySelector('[data-action=toggle-entry]:not(.locked)');
  const del = row.querySelector('[data-action=delete-entry]');
  return { chk, del };
}

document.addEventListener('touchstart', e => {
  gest = null;
  if (S.screen !== 'app' || e.touches.length !== 1) return;
  const t = e.target, x = e.touches[0].clientX, y = e.touches[0].clientY;
  if (x < EDGE || x > innerWidth - EDGE) return;
  if (t.closest('input, textarea, select, [contenteditable], .leaflet-container, .modal, #modal-layer, #page-layer')) return;
  let kind = null, el = null;
  if (sheetOpen) {
    const row = t.closest('#day-tasks .dlist .drow');
    if (row) { kind = 'row'; el = row; }
    else if (t.closest('.sheet-head')) { kind = 'head'; el = $('.sheet', sheetLayer); }
    else if (t.closest('.sheet-body') && !hScrollable(t, $('.sheet-body', sheetLayer))) { kind = 'day'; el = $('.sheet-body', sheetLayer); }
  } else if (S.view === 'calendar') {
    if (t.closest('#cal-picker')) { kind = 'picker'; el = $('#cal-picker'); }
    else if (t.closest('#cal-body')) { kind = 'cal'; el = $('#cal-body'); }
  } else if (S.view === 'diary') {
    if (t.closest('.diary-card, .diary-nav') && !t.closest('.lt-bar, audio, .photos')) { kind = 'diary'; el = $('#diary-card'); }
  } else if (S.view === 'notes') {
    const row = t.closest('.note .dlist .drow');
    if (row) { kind = 'row'; el = row; }
  }
  if (!el) return;
  if (kind === 'row') {
    const { chk, del } = rowActions(el);
    if (!chk && !del) return;
  }
  gest = { kind, el, x, y, t: Date.now(), lock: null, dx: 0, dy: 0 };
}, { passive: true });

document.addEventListener('touchmove', e => {
  if (!gest) return;
  const g = gest, dx = e.touches[0].clientX - g.x, dy = e.touches[0].clientY - g.y;
  if (!g.lock) {
    if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
    if (Math.abs(dx) > Math.abs(dy) * 1.2) g.lock = 'h';
    else if (g.kind === 'head' && dy > 0) g.lock = 'down';
    else { gest = null; return; }
    if (g.kind === 'row' && g.lock === 'h') {
      g.el.classList.add('swiping');
      g.under = document.createElement('span');
      g.under.className = 'swipe-under';
      g.under.setAttribute('aria-hidden', 'true');
      g.el.prepend(g.under);
    }
    if (g.kind !== 'picker') g.el.style.transition = 'none';
  }
  g.dx = dx; g.dy = dy;
  if (g.kind === 'cal' || g.kind === 'day' || g.kind === 'diary') {
    g.el.style.transform = `translateX(${dx}px)`;
  } else if (g.kind === 'head' && g.lock === 'h') {
    $('.sheet-body', sheetLayer).style.transform = `translateX(${dx}px)`;
  } else if (g.kind === 'head' && g.lock === 'down') {
    g.el.style.transform = `translateY(${Math.max(0, dy)}px)`;
  } else if (g.kind === 'row') {
    const { chk, del } = rowActions(g.el);
    // Ohne passende Aktion federt die Zeile nur leicht
    const v = (dx > 0 && !chk) || (dx < 0 && !del) ? Math.sign(dx) * Math.min(Math.abs(dx) / 4, 20) : dx;
    g.el.style.setProperty('--sx', `${v}px`);
    const right = v > 0, armed = Math.abs(v) > 80;
    g.under.className = `swipe-under ${right ? 'r' : 'l'}${armed ? ' armed' : ''}`;
    g.under.style.width = `${Math.abs(v)}px`;
    g.under.textContent = T(right
      ? (chk?.classList.contains('on') ? 'Wieder offen' : 'Erledigt')
      : (del?.dataset.kind === 'skip' ? 'Überspringen' : 'Löschen'));
  }
}, { passive: true });

function endGesture(cancelled) {
  const g = gest;
  gest = null;
  if (!g || !g.lock) return;
  swallowClick = Date.now();
  const v = Math.abs(g.lock === 'down' ? g.dy : g.dx) / Math.max(1, Date.now() - g.t);
  const dir = g.dx < 0 ? 1 : -1; // nach links wischen = weiter
  const w = g.el.getBoundingClientRect().width || innerWidth;
  const far = !cancelled && (Math.abs(g.dx) > Math.min(110, w * 0.25) || (Math.abs(g.dx) > 30 && v > 0.45));
  const snap = el => { el.style.transition = 'transform .2s ease-out'; el.style.transform = ''; };

  if (g.kind === 'cal') {
    if (!far) return snap(g.el);
    if (reduceMotion()) return shiftCal(dir);
    g.el.style.transition = 'transform .16s ease-in';
    g.el.style.transform = `translateX(${-dir * w}px)`;
    setTimeout(() => { shiftCal(dir); animateCal(dir); }, 150);
  } else if (g.kind === 'diary') {
    // Nach links = nächster Tag (nicht über heute hinaus), nach rechts = Tag davor
    const next = iso(addDays(parse(S.diaryDay), dir));
    if (!far || next > todayIso()) return snap(g.el);
    g.el.style.transition = 'none';
    g.el.style.transform = '';
    diaryGo(next, dir);
  } else if (g.kind === 'picker') {
    if (Math.abs(g.dx) > 40 && !cancelled) actions['pick-shift']({ dataset: { d: String(dir) } });
  } else if (g.kind === 'day' || (g.kind === 'head' && g.lock === 'h')) {
    const body = $('.sheet-body', sheetLayer);
    if (!far) return snap(body);
    if (reduceMotion()) return goDay(dir);
    body.style.transition = 'transform .16s ease-in';
    body.style.transform = `translateX(${-dir * w}px)`;
    setTimeout(() => goDay(dir), 150);
  } else if (g.kind === 'head') {
    if (!cancelled && (g.dy > 120 || (g.dy > 40 && v > 0.5))) {
      g.el.style.transition = 'transform .18s ease-in';
      g.el.style.transform = 'translateY(100%)';
      setTimeout(closeSheet, 160);
    } else snap(g.el);
  } else if (g.kind === 'row') {
    const { chk, del } = rowActions(g.el);
    const go = !cancelled && Math.abs(g.dx) > 80;
    g.el.style.setProperty('--sx', '0px');
    g.el.classList.remove('swiping');
    g.under?.remove();
    if (go && g.dx > 0 && chk) actions['toggle-entry'](chk);
    else if (go && g.dx < 0 && del) actions['delete-entry'](del);
  }
}
document.addEventListener('touchend', () => endGesture(false));
document.addEventListener('touchcancel', () => endGesture(true));
// Alles, was sich über die Hauptseite legt (Dialog, Profil-Seite, Notiz-Seite, Tag auf dem Handy):
// ganz oben angekommen mit einem Wisch nach unten schließen – wie bei iOS-Blättern.
let pull = null;
const PULL_SKIP = 'input, textarea, select, [contenteditable], .leaflet-container, .dp-scroll, audio, video, canvas, .sheet-head';
function pullTarget(t) {
  if (!modalLayer.hidden) {
    const box = t.closest('#modal-layer .modal');
    return box && { box, sc: box, center: !box.classList.contains('page'), close: () => closeModal(), open: () => modalLayer.contains(box), dirty: () => modalDirty(box), ask: () => askDiscard(box) };
  }
  if (!pageLayer.hidden) {
    const box = t.closest('#page-layer .npage');
    return box && { box, sc: box, close: () => closeNotePage(), open: () => !!NP && pageLayer.contains(box), dirty: () => npDirty() };
  }
  if (sheetOpen && SHEET_FULL.matches) {
    const sc = t.closest('#sheet-layer .sheet-body');
    return sc && { box: $('.sheet', sheetLayer), sc, close: closeSheet, open: () => sheetOpen };
  }
  // Aufklappmenüs im Kalender (Filter, Mini-Kalender): nach unten wischen schließt sie
  if (S.view === 'calendar' && S.pick) {
    const box = t.closest('#cal-picker');
    return box && { box, sc: box, min: 60, close: () => closePicker(), open: () => !!S.pick && document.contains(box) };
  }
  if (S.view === 'calendar' && S.calFilterOpen) {
    const box = t.closest('#cf-menu');
    return box && { box, sc: box, min: 60, close: () => { S.calFilterOpen = false; renderView(); }, open: () => S.calFilterOpen && document.contains(box) };
  }
  return null;
}
// Liegt der Finger in einem inneren Bereich, der gerade nicht ganz oben ist, scrollt der zuerst
const innerScrolled = (t, stop) => { for (let el = t; el && el !== stop; el = el.parentElement) if (el.scrollTop > 0 && /auto|scroll/.test(getComputedStyle(el).overflowY)) return true; return false; };
const pullMove = (g, dy) => {
  g.box.style.transform = g.center ? `translate(-50%, calc(-50% + ${dy}px))` : `translateY(${dy}px)`;
  if (g.center) g.box.style.opacity = String(Math.max(.4, 1 - dy / 400));
};
const pullReset = g => { g.box.style.transition = ''; g.box.style.transform = ''; g.box.style.opacity = ''; };
const springBack = g => { g.box.style.transition = 'transform .2s ease-out, opacity .2s'; g.box.style.transform = ''; g.box.style.opacity = ''; setTimeout(() => { if (!pull) g.box.style.transition = ''; }, 220); };
document.addEventListener('touchstart', e => {
  if (pull?.on) { const g = pull; pull = null; springBack(g); return; }
  pull = null;
  if (e.touches.length !== 1 || e.target.closest(PULL_SKIP)) return;
  const p = pullTarget(e.target);
  if (!p || p.sc.scrollTop > 0 || innerScrolled(e.target, p.sc)) return;
  pull = { ...p, x: e.touches[0].clientX, y: e.touches[0].clientY, t: Date.now(), dy: 0, on: false };
}, { passive: true, capture: true });
document.addEventListener('touchmove', e => {
  const g = pull;
  if (!g) return;
  const dy = e.touches[0].clientY - g.y, dx = e.touches[0].clientX - g.x;
  if (!g.on) {
    if (Math.abs(dy) < 8 && Math.abs(dx) < 8) return;
    if (dy <= 0 || Math.abs(dx) * 1.2 > dy || g.sc.scrollTop > 0) { pull = null; return; }
    g.on = true;
    gest = null; // keine Wischgeste für Tage oder Zeilen gleichzeitig
    g.box.style.transition = 'none';
  }
  g.dy = Math.max(0, dy);
  if (e.cancelable) e.preventDefault();
  pullMove(g, g.dy);
}, { passive: false, capture: true });
const pullEnd = async cancelled => {
  const g = pull;
  pull = null;
  if (!g?.on) return;
  swallowClick = Date.now();
  const fast = g.dy / Math.max(1, Date.now() - g.t) > .5;
  if (cancelled || !(g.dy > (g.min || 110) || (fast && g.dy > 40))) { springBack(g); return; }
  // Ungespeichertes: Seite bleibt stehen, die Frage „Änderungen verwerfen?“ kommt wie beim Zurück-Knopf
  if (g.dirty?.()) { pullReset(g); await (g.ask || g.close)(); return; }
  g.box.style.transition = 'transform .18s ease-in, opacity .18s';
  pullMove(g, Math.max(g.dy, innerHeight));
  await new Promise(r => setTimeout(r, 160));
  await g.close();
  // Abgebrochen (z. B. „Weiter bearbeiten“ bei ungespeicherten Änderungen): zurückfedern
  if (g.open()) pullReset(g);
};
document.addEventListener('touchend', () => pullEnd(false), true);
document.addEventListener('touchcancel', () => pullEnd(true), true);

// Nach einer Wischgeste kein versehentliches Antippen auslösen
document.addEventListener('click', e => {
  if (Date.now() - swallowClick < 350) { e.preventDefault(); e.stopPropagation(); swallowClick = 0; }
}, true);

// Mini-Kalender: außerhalb tippen oder Esc schließt ihn
document.addEventListener('pointerdown', e => {
  if (S.pick && !e.target.closest('#cal-picker, .cal-pick-btn')) closePicker();
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && S.pick) { e.stopPropagation(); closePicker(true); }
}, true);

// Manche Browser melden die Rückkehr nur als Fokus: der Unschärfe-Schutz darf dann nicht stehen bleiben
['focus', 'pageshow'].forEach(t => window.addEventListener(t, () => { if (!document.hidden) document.body.classList.remove('privacy'); }));
// Automatisch sperren nach 2 Minuten im Hintergrund
window.addEventListener('pagehide', () => { flushDiary(); flushDetails(); });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    S.hiddenAt = Date.now();
    flushDiary();
    flushDetails();
    dictStop();
    if (S.profile?.pin) document.body.classList.add('privacy');
    return;
  }
  document.body.classList.remove('privacy');
  if (S.screen === 'app' && S.profile?.pin && !stays(S.profile.id) && S.hiddenAt && Date.now() - S.hiddenAt > AUTO_LOCK_MS) lockNow();
  else if (S.screen === 'app') {
    if (S.diaryOpen && S.hiddenAt && Date.now() - S.hiddenAt > AUTO_LOCK_MS) {
      S.diaryOpen = false;
      flushDiary();
      if (sheetOpen && S.dayTab === 'diary') openDay(S.selected, true, 'diary');
      if (S.view === 'diary') $('#view').innerHTML = '';
    }
    // Tagebuch über Mitternacht offen gelassen: wieder auf heute springen (nicht, wenn gerade getippt wird)
    if (S.view === 'diary' && S.diaryDay === S.diaryOpenedFor && S.diaryOpenedFor !== todayIso() && document.activeElement?.id !== 'diary-text') S.diaryDay = S.diaryOpenedFor = todayIso();
    renderView(); // „heute“ kann sich geändert haben
  }
});

/* ---------- Start ---------- */

async function init() {
  try {
    await openDB();
  } catch {
    appEl.innerHTML = `<section class="welcome"><h1 class="welcome-title">${T('Speicher nicht verfügbar')}</h1><p class="welcome-lead">${T('Dieser Browser erlaubt keinen lokalen Speicher, zum Beispiel im privaten Modus. Öffne die App in einem normalen Fenster.')}</p></section>`;
    return;
  }
  navigator.storage?.persist?.().catch(() => {});
  await loadProfiles();
  // Mehrere Profile auf dem Gerät: erst auswählen lassen. Nur bei einem einzigen geht es direkt weiter.
  const last = S.profiles.length === 1 ? S.profiles.find(p => p.id === store.get('hk.lastProfile', null)) : null;
  if (last && (!last.pin || stays(last.id))) await enterProfile(last);
  else if (last && last.pin) {
    S.lockTarget = last;
    S.screen = 'lock';
    render();
    const wait = pinState(last.id).until - Date.now();
    if (wait > 0) setTimeout(() => { if (S.screen === 'lock') renderLock(); }, wait);
  }
  else { S.screen = 'profiles'; render(); }
  if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').then(swWatch).catch(() => {});
  preloadMap();
}

// Neue App-Version: Bleibt die App lange offen (z. B. als Home-Bildschirm-App), läuft sonst tagelang der alte Code weiter.
// Beim Zurückkehren in die App wird nach einer neuen Version gesucht; übernimmt sie, kommt ein Hinweis mit „Neu laden“.
function swWatch(reg) {
  const had = !!navigator.serviceWorker.controller;
  let shown = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!had || shown) return;
    shown = true;
    toastAct(T('Neue Version verfügbar. Kurz neu laden, damit alles zusammenpasst.'), 'Neu laden', () => location.reload());
  });
  let last = Date.now();
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || Date.now() - last < 30 * 60000) return;
    last = Date.now();
    reg.update().catch(() => {});
  });
}

// Wer die Karte schon einmal geöffnet hat, bekommt die Kartenbibliothek nach dem Start im Hintergrund,
// damit der Reiter nicht erst leer bleibt. Nur die eigene Bibliothek (kein externer Dienst), online und nicht im Datensparmodus.
function preloadMap() {
  if (!store.get('hk.mapUsed', false) || !navigator.onLine || navigator.connection?.saveData) return;
  const go = () => loadVector().catch(() => {});
  if ('requestIdleCallback' in window) requestIdleCallback(go, { timeout: 4000 });
  else setTimeout(go, 1500);
}

// Erst starten, wenn auch sync.js und sb.js geladen sind
window.addEventListener('DOMContentLoaded', init);
