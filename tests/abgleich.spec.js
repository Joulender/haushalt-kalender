// Regressionstests: Abgleich zwischen eigenen Geräten und Tabs, geteilte Termine, Profil entfernen (Prüfung Dezember 2026)
const { test, expect } = require('@playwright/test');
const { openApp, createProfile, fakeAccount, startNew } = require('./helpers');

const start = async page => { const errors = await openApp(page); await createProfile(page); return errors; };
const DOC = `const doc = o => ({ profile: {}, notes: [], entries: [], diary: [], media: [], deleted: {}, ...o });
const merge = o => mergeRemote(S.profile.id, doc(o), null, async () => null, () => {});`;
const day = (page, n) => page.evaluate(n => iso(addDays(new Date(), n)), n);

test('Geteilter Termin: ein Gerät ohne gemeinsamen Stand überschreibt neuere Änderungen nicht', async ({ page }) => {
  const errors = await start(page);
  await fakeAccount(page);
  const r = await page.evaluate(async () => {
    const pid = S.profile.id, d = iso(addDays(new Date(), 9));
    const n = await createNote('Kino', COLORS[0][0], null, false, 'event');
    const e = await addEntry(n.id, d, 'planned', null, { from: '10:00', to: null });
    e.share = { id: 's1', kind: 'entry' };
    await DB.put('entries', e);
    const sent = [];
    const real = sbRpc;
    sbRpc = async (p, fn, a) => { sent.push(fn); return { rev: 3 }; };
    const t = shareTarget(pid, 's1', 'entry', S.notes, S.entries);
    const s = { id: 's1', kind: 'entry', rev: 2, data: { ...shareData('entry', t), time: { from: '18:00', to: null } } };
    const st = {};
    await syncOne(pid, s, t, st, true);
    const time = (await DB.get('entries', e.id)).time.from;
    // Der gemeinsame Stand reist im Konto mit und wird nur übernommen, wenn er neuer ist
    setShareState(pid, { s1: { rev: 2, base: { a: 1 } } });
    const out = serverDoc(S.profile, await DB.snapshotProfile(pid)).shares;
    await mergeShareState(pid, { s1: { rev: 5, base: { a: 2 } }, fremd: { rev: 9, base: {} } });
    const up = shareState(pid);
    await mergeShareState(pid, { s1: { rev: 4, base: { a: 3 } } });
    const keep = shareState(pid);
    sbRpc = real;
    return { time, sent, out, up, keep };
  });
  expect(r.time).toBe('18:00');
  expect(r.sent).toEqual([]);
  expect(r.out).toEqual({ s1: { rev: 2, base: { a: 1 } } });
  expect(r.up).toEqual({ s1: { rev: 5, base: { a: 2 } } });
  expect(r.keep).toEqual(r.up);
  expect(errors).toEqual([]);
});

test('Zwei Geräte ändern denselben Text ohne Verbindung: beides bleibt', async ({ page }) => {
  const errors = await start(page);
  await fakeAccount(page);
  const d = await day(page, -1);
  const r = await page.evaluate(new Function('d', `return (async () => { ${DOC}
    const pid = S.profile.id, id = pid + '|' + d, now = Date.now();
    await rawPut('diary', { id, profileId: pid, date: d, text: 'Morgens\\nam Handy', mediaCount: 0, updatedAt: now - 5000, textAt: now - 5000 });
    patchAcct(pid, { mergedAt: now - 60000 });
    await merge({ diary: [{ id, date: d, text: 'Morgens\\nam PC', updatedAt: now - 3000, textAt: now - 3000 }] });
    const both = (await DB.get('diary', id)).text;
    // Seit dem letzten Abgleich hier nichts geändert: das andere Gerät darf auch kürzen
    patchAcct(pid, { mergedAt: Date.now() + 10 });
    await merge({ diary: [{ id, date: d, text: 'Kurz', updatedAt: Date.now() + 50, textAt: Date.now() + 50 }] });
    return { both, after: (await DB.get('diary', id)).text };
  })()`), d);
  expect(r).toEqual({ both: 'Morgens\nam PC\nam Handy', after: 'Kurz' });
  expect(errors).toEqual([]);
});

test('Datum hier, Uhrzeit dort geändert: beide Änderungen bleiben, auch wenn eine Uhr vorgeht', async ({ page }) => {
  const errors = await start(page);
  const d = await day(page, 5), d2 = await day(page, 6);
  const r = await page.evaluate(new Function('a', `return (async () => { ${DOC}
    const [d, d2] = a;
    const n = await createNote('Arzt', COLORS[0][0], null, false, 'event');
    const e = await addEntry(n.id, d, 'planned', null, { from: '10:00', to: null });
    const old = await DB.get('entries', e.id);
    e.date = d2; await DB.put('entries', e);
    const at = Date.now() + 3 * 864e5; // Uhr des anderen Geräts geht drei Tage vor
    await merge({ entries: [{ ...old, time: { from: '15:00', to: null }, timeAt: at, updatedAt: at }] });
    const x = await DB.get('entries', e.id), merged = [x.date, x.time.from];
    x.time = { from: '16:00', to: null }; x.timeAt = Date.now(); await DB.put('entries', x);
    const y = await DB.get('entries', e.id);
    return { merged, later: y.timeAt > at && y.updatedAt > at };
  })()`), [d, d2]);
  expect(r).toEqual({ merged: [d2, '15:00'], later: true });
  expect(errors).toEqual([]);
});

test('Zwei Tabs: der zweite lädt Änderungen des ersten nach und schreibt nichts Altes zurück', async ({ page, context }) => {
  const errors = await start(page);
  await page.evaluate(() => setStay(S.profile.id, true));
  const id = await page.evaluate(async () => (await createNote('Liste', COLORS[0][0], null, false, 'note')).id);
  const two = await context.newPage();
  await two.route('**/config.js', r => r.fulfill({ contentType: 'application/javascript', body: "'use strict';const SB_CFG={url:'',key:''};" }));
  await two.goto('/');
  await expect(two.locator('[data-action="profile-menu"]')).toBeVisible();
  await page.evaluate(async id => { const n = noteById(id); n.text = 'aus Tab 1'; await DB.put('notes', n); S.profile.name = 'Neuer Name'; await DB.put('profiles', S.profile); }, id);
  await expect.poll(() => two.evaluate(id => [noteById(id).text, S.profile.name], id)).toEqual(['aus Tab 1', 'Neuer Name']);
  await two.evaluate(async id => { const n = noteById(id); n.color = COLORS[1][0]; await DB.put('notes', n); }, id);
  expect(await page.evaluate(async id => (await DB.get('notes', id)).text, id)).toBe('aus Tab 1');
  expect(errors).toEqual([]);
});

test('Große verschlüsselte Daten werden gepackt und wieder geöffnet', async ({ page }) => {
  const errors = await start(page);
  await fakeAccount(page);
  const r = await page.evaluate(async () => {
    const k = await e2eNew('ein langes Passwort');
    patchAcct(S.profile.id, { e2e: k });
    const big = { savedAt: 'x', notes: [{ text: 'Wäsche waschen '.repeat(400000) }] };
    const s = await e2eSeal(S.profile.id, big), small = await e2eSeal(S.profile.id, { savedAt: 'x', a: 1 });
    return { packed: s.ct.length < 1e6, same: JSON.stringify(await e2eOpenWith(k.dk, s)) === JSON.stringify(big), small: small.z === undefined && (await e2eOpenWith(k.dk, small)).a };
  });
  expect(r).toEqual({ packed: true, same: true, small: 1 });
  expect(errors).toEqual([]);
});

test('Profil vom Gerät nehmen und „Rückgängig“: der nächste Abgleich löscht nichts', async ({ page }) => {
  const errors = await start(page);
  await page.evaluate(async () => { const n = await createNote('Wichtig', COLORS[0][0], null, false, 'event'); await addEntry(n.id, todayIso(), 'planned'); });
  await fakeAccount(page);
  await page.evaluate(() => { store.set(`hk.npDraft.${S.profile.id}`, { geheim: 1 }); return removeProfile(S.profile, { undo: true }); });
  expect(await page.evaluate(() => Object.keys(localStorage).filter(k => /npDraft|hk\.acct\./.test(k)))).toEqual([]);
  await page.click('.toast-undo');
  await expect(page.locator('[data-action="pick-profile"]')).toBeVisible();
  const r = await page.evaluate(async () => { const pid = S.profiles[0].id, s = await DB.snapshotProfile(pid); return { n: s.notes.length, e: s.entries.length, tombs: Object.keys(tombs(pid)).length, acct: !!acct(pid) }; });
  expect(r).toEqual({ n: 1, e: 1, tombs: 0, acct: true });
  expect(errors).toEqual([]);
});

test('Serie früher legen lässt keinen Tag aus; Wiederholung aus und neue Uhrzeit gehen zusammen', async ({ page }) => {
  const errors = await start(page);
  const [d3, d5] = [await day(page, 3), await day(page, 5)];
  const mk = title => page.evaluate(async ([title, d]) => {
    const n = await createNote(title, COLORS[0][0], { freq: 'daily', interval: 1, days: [], start: d, anchor: d, until: null, skips: [], time: { from: '08:00', to: null } }, false, 'event');
    const e = await addEntry(n.id, d, 'planned', null, { from: '08:00', to: null });
    return [n.id, e.id];
  }, [title, d5]);
  const open = ([n, e]) => page.evaluate(([n, e]) => openNotePage({ noteId: n, entryId: e, type: 'event' }), [n, e]);
  const a = await mk('Tablette');
  await open(a);
  await page.evaluate(d => { const f = npForm(); f.edate.value = d; f.eend.value = d; }, d3);
  await page.click('[data-action="np-done"]');
  await page.locator('.modal').getByRole('button', { name: 'Alle kommenden' }).click();
  await expect.poll(() => page.evaluate(([id, d]) => { const n = noteById(id); return [n.recur.start, entriesForDay(d).length]; }, [a[0], d5])).toEqual([d3, 1]);
  await expect(page.locator('#np-form')).toHaveCount(0);
  const b = await mk('Turnen');
  await open(b);
  await page.evaluate(() => { const f = npForm(); f.freq.value = ''; f.efrom.value = '10:00'; f.eto.value = '11:00'; });
  await page.click('[data-action="np-done"]');
  await expect.poll(() => page.evaluate(([n, e]) => [noteById(n).recur, S.entries.find(x => x.id === e)?.time?.from], b)).toEqual([null, '10:00']);
  expect(errors).toEqual([]);
});

test('Entwurf mit Datum: nach der Sperre bleibt das Datum erhalten', async ({ page }) => {
  const errors = await start(page);
  const d = await day(page, 2);
  await startNew(page, 'Notiz');
  await page.fill('#np-form input[name=title]', 'Mit Datum');
  await page.click('[data-action="np-fd-open"]');
  await page.evaluate(d => { npForm().date.value = d; npDraftSave(); }, d);
  await page.evaluate(() => { closeNotePage({ ask: false, keep: true }); });
  await page.evaluate(() => npDraftRestore());
  await expect(page.locator('#np-form input[name=title]')).toHaveValue('Mit Datum');
  await page.click('button[form="np-form"][type="submit"]');
  await expect.poll(() => page.evaluate(() => S.entries.map(e => e.date))).toEqual([d]);
  expect(errors).toEqual([]);
});

test('Tagesplan: „weiterer um …“ springt zum Termin', async ({ page }) => {
  const errors = await start(page);
  const d = await day(page, 3);
  await page.evaluate(async d => {
    for (const [t, h] of [['Früh', '06:00'], ['Spät', '22:30']]) { const n = await createNote(t, COLORS[0][0], null, false, 'event'); await addEntry(n.id, d, 'planned', null, { from: h, to: null }); }
    refreshAll();
    S.dayTab = 'plan';
    openDay(d, false, 'plan');
  }, d);
  const more = page.locator('.dp-more.down');
  await expect(more).toBeVisible();
  await more.click();
  await expect(more).toBeHidden();
  expect(errors).toEqual([]);
});

test.describe('Gerät auf Englisch', () => {
  test.use({ locale: 'en-US' });
  test('Startseite nimmt die Sprache des Geräts und lässt sich umschalten', async ({ page }) => {
    const errors = await openApp(page);
    await expect(page.getByRole('button', { name: 'New profile' })).toBeVisible();
    await page.click('[data-action="lang-switch"]');
    await expect(page.getByRole('button', { name: 'Neues Profil' })).toBeVisible();
    expect(errors).toEqual([]);
  });
});

test('Geteilte Serie: einzeln verschobene und ausgefallene Tage kommen an, ein altes Gerät nimmt nichts zurück', async ({ page }) => {
  const errors = await start(page);
  await fakeAccount(page);
  const r = await page.evaluate(async () => {
    const pid = S.profile.id, d = k => iso(addDays(new Date(), k)), out = {};
    const rule = { freq: 'weekly', interval: 1, days: [(new Date().getDay() + 6) % 7], start: d(0), anchor: d(0), until: null, skips: [], time: { from: '18:00', to: null } };
    const n = await createNote('Yoga', COLORS[0][0], rule, false, 'event');
    n.share = { id: 's1', kind: 'series' };
    await DB.put('notes', n);
    const old = ownExc(pid, JSON.parse(JSON.stringify(n)), [], undefined); // Stand eines zweiten Geräts von vorher
    await moveOccurrence(n.id, d(7), { date: d(8), time: { from: '20:00', to: null } });
    setSkip(n, d(14), true);
    await DB.put('notes', n);
    const own = () => DB.byProfile('entries', pid).then(es => ownExc(pid, n, es, srv));
    let srv;
    srv = await own();
    out.moved = [srv[d(7)].date === d(8), srv[d(7)].time.from, srv[d(14)].off];
    out.old = Object.keys(old).length;
    // Altes Gerät: kennt die Änderungen noch nicht und lässt sie stehen
    out.stale = eq(ownExc(pid, { ...n, recur: rule, skipAt: undefined }, [], srv), srv);
    // Bei der eingeladenen Person
    const copy = { id: 'k1', profileId: pid, title: 'Yoga', color: COLORS[0][0], type: 'event', recur: { ...rule, skips: [] }, shared: { id: 's1', kind: 'series', owner: 'Pia' }, createdAt: Date.now() };
    await DB.put('notes', copy);
    const days = async () => { await loadProfileData(); return Array.from({ length: 22 }, (_, k) => d(k)).flatMap((ds, k) => entriesForDay(ds).filter(e => e.noteId === 'k1').map(e => `${k} ${timeOf(e).from}`)); };
    const apply = async () => applyExc(pid, { id: 's1', data: { exc: srv } }, await DB.get('notes', 'k1'), await DB.byProfile('entries', pid));
    await apply();
    out.guest = await days();
    out.again = await apply();
    // Ausfall zurückgenommen, verschobener Termin gelöscht
    await new Promise(r => setTimeout(r, 5));
    setSkip(n, d(14), false);
    await DB.del('entries', S.entries.find(e => e.noteId === n.id && e.movedFrom).id);
    srv = await own();
    await apply();
    out.back = await days();
    // Eigene spätere Wahl der eingeladenen Person bleibt
    const c = await DB.get('notes', 'k1');
    setSkip(c, d(14), true);
    c.skipAt[d(14)] = Date.now() + 1000;
    await DB.put('notes', c);
    await apply();
    out.mine = await days();
    out.bad = Object.keys(cleanExc({ x: { at: 1, off: 1 }, [d(1)]: { at: 'a', off: 1 }, [d(2)]: { at: 1, e: '<b>', date: d(3) }, [d(3)]: null }));
    return out;
  });
  expect(r.moved).toEqual([true, '20:00', 1]);
  expect(r.old).toBe(0);
  expect(r.stale).toBe(true);
  expect(r.guest).toEqual(['0 18:00', '8 20:00', '21 18:00']);
  expect(r.again).toBe(false);
  expect(r.back).toEqual(['0 18:00', '14 18:00', '21 18:00']);
  expect(r.mine).toEqual(['0 18:00', '21 18:00']);
  expect(r.bad).toEqual([]);
  expect(errors).toEqual([]);
});
