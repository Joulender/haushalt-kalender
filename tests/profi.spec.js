// Vorschläge des Kalender-Profis (hk-v81): Wiederholungen, gleicher Name, Nachttermine, Suche, Filter-Hinweis
const { test, expect } = require('@playwright/test');
const { openApp, createProfile, startNew, save } = require('./helpers');

const start = async page => { const errors = await openApp(page); await createProfile(page); return errors; };
const days = (page, rule, from, to) => page.evaluate(([r, a, b]) => { const out = []; for (let d = parse(a); iso(d) <= b; d = addDays(d, 1)) if (occursRaw(r, iso(d))) out.push(iso(d)); return out; }, [rule, from, to]);
const R = o => ({ interval: 1, days: [], skips: [], until: null, ...o });
const newEvent = async (page, title, date) => {
  await startNew(page, 'Termin');
  await page.fill('#np-name', title);
  await page.fill('#np-form [name=date]', date);
};
const openRecur = async (page, freq) => { await page.locator('.recur-box summary').click(); await page.selectOption('.recur [name=freq]', freq); };
const note = (page, t) => page.evaluate(t => { const n = S.notes.find(x => x.title === t); return n && { ...n, es: S.entries.filter(e => e.noteId === n.id).map(e => e.date) }; }, t);

test('Monatsregeln: 2. Dienstag, letzter Freitag, letzter Tag, große Abstände', async ({ page }) => {
  const errors = await start(page);
  expect(await days(page, R({ freq: 'monthly', mon: 'nth', start: '2027-01-12', anchor: '2027-01-12' }), '2027-01-01', '2027-04-30')).toEqual(['2027-01-12', '2027-02-09', '2027-03-09', '2027-04-13']);
  expect(await days(page, R({ freq: 'monthly', mon: 'lastwd', start: '2027-01-29', anchor: '2027-01-29' }), '2027-01-01', '2027-04-30')).toEqual(['2027-01-29', '2027-02-26', '2027-03-26', '2027-04-30']);
  expect(await days(page, R({ freq: 'monthly', mon: 'last', start: '2027-11-30', anchor: '2027-11-30' }), '2027-11-01', '2028-03-31')).toEqual(['2027-11-30', '2027-12-31', '2028-01-31', '2028-02-29', '2028-03-31']);
  expect(await days(page, R({ freq: 'monthly', interval: 6, start: '2027-01-31', anchor: '2027-01-31' }), '2027-01-01', '2028-02-01')).toEqual(['2027-01-31', '2027-07-31', '2028-01-31']);
  expect(await days(page, R({ freq: 'weekly', interval: 6, days: [1], start: '2027-01-12', anchor: '2027-01-12' }), '2027-01-01', '2027-04-30')).toEqual(['2027-01-12', '2027-02-23', '2027-04-06']);
  // Prüfung fremder Daten: Abstand begrenzt, unbekannte Monatsart fällt weg
  expect(await page.evaluate(() => { const v = validRecur({ freq: 'monthly', interval: 5000, start: '2027-01-12', mon: '<b>' }); return [v.interval, 'mon' in v]; })).toEqual([99, false]);
  // Kalender-Datei hin und zurück
  for (const [mon, d, rr] of [['nth', '2027-01-12', 'BYDAY=2TU'], ['lastwd', '2027-01-29', 'BYDAY=-1FR'], ['last', '2027-01-31', 'BYMONTHDAY=-1']]) {
    const out = await page.evaluate(([mon, d]) => { const r = { freq: 'monthly', interval: 6, days: [], start: d, anchor: d, until: null, skips: [], mon }, s = icsRRule(r); return [s, icsRule(s.slice(6), { start: { date: d, raw: d, time: null } })]; }, [mon, d]);
    expect(out[0]).toContain(rr);
    expect(out[1]).toMatchObject({ mon, interval: 6, anchor: d });
  }
  expect(await page.evaluate(() => icsRule('FREQ=MONTHLY;BYDAY=TU;BYSETPOS=2;COUNT=3', { start: { date: '2027-01-12', raw: '2027-01-12', time: null } }).until)).toBe('2027-03-09');
  expect(await page.evaluate(() => icsRule('FREQ=MONTHLY;BYDAY=5TU', { start: { date: '2027-03-30', raw: '2027-03-30', time: null } }))).toBe(null);
  expect(errors).toEqual([]);
});

test('Formular: alle 6 Wochen, nach 10 Mal, jeden 2. Dienstag', async ({ page }) => {
  const errors = await start(page);
  await newEvent(page, 'Friseur', '2027-01-12');
  await openRecur(page, 'weekly');
  await page.fill('.recur [name=interval]', '6');
  await expect(page.locator('.r-unit')).toHaveText('Wochen');
  await page.fill('.recur [name=rcount]', '10');
  await expect(page.locator('.recur [name=runtil]')).toHaveValue('2028-01-25');
  await expect(page.locator('.r-sum')).toContainText('Alle 6 Wochen am Di, bis');
  await save(page);
  await expect.poll(async () => (await note(page, 'Friseur'))?.recur).toMatchObject({ freq: 'weekly', interval: 6, until: '2028-01-25' });

  await newEvent(page, 'Stammtisch', '2027-01-12');
  await openRecur(page, 'monthly');
  await page.selectOption('.recur [name=rmon]', { label: 'am 2. Dienstag' });
  await expect(page.locator('.r-sum')).toHaveText('Jeden Monat am 2. Dienstag');
  await save(page);
  await expect.poll(async () => (await note(page, 'Stammtisch'))?.recur?.mon).toBe('nth');

  // Bearbeiten: Werte stehen wieder drin, „Nichts geändert“ bleibt möglich
  await page.evaluate(() => openNotePage({ noteId: S.notes.find(n => n.title === 'Stammtisch').id }));
  await expect(page.locator('.recur [name=rmon]')).toHaveValue('nth');
  expect(await page.evaluate(() => npDirty())).toBe(false);
  await page.fill('.recur [name=interval]', '0');
  await page.evaluate(() => { saveNotePage(npForm()); });
  await expect(page.locator('.np-err')).toContainText('Der Abstand muss zwischen 1 und 99 liegen.');
  expect(errors).toEqual([]);
});

test('Serie „2. Dienstag“ verschieben: neuer Wochentag, übersprungene Tage wandern mit', async ({ page }) => {
  await start(page);
  const r = await page.evaluate(async () => {
    const n = await createNote('Treff', COLORS[0][0], { freq: 'monthly', mon: 'nth', interval: 1, days: [], start: '2027-01-12', anchor: '2027-01-12', until: null, skips: ['2027-02-09'] }, false, 'event');
    await moveOccurrence(n.id, '2027-01-12', { all: true, date: '2027-01-20' });
    return n.recur;
  });
  expect(r).toMatchObject({ mon: 'nth', anchor: '2027-01-20', skips: ['2027-02-17'] });
});

test('Gleicher Name: als weiteres Datum oder als eigener Eintrag', async ({ page }) => {
  const errors = await start(page);
  await newEvent(page, 'Meeting A', '2027-01-12');
  await save(page);
  await expect(page.locator('#np-form')).toHaveCount(0);
  await newEvent(page, 'Meeting A', '2027-01-14');
  await save(page);
  await page.getByRole('button', { name: 'Als weiteres Datum' }).click();
  await expect.poll(async () => (await note(page, 'Meeting A')).es.sort()).toEqual(['2027-01-12', '2027-01-14']);
  expect(await page.evaluate(() => S.notes.length)).toBe(1);
  await newEvent(page, 'Meeting A', '2027-01-15');
  await save(page);
  await page.getByRole('button', { name: 'Eigener Eintrag' }).click();
  await expect.poll(() => page.evaluate(() => S.notes.filter(n => n.title === 'Meeting A').length)).toBe(2);
  // Abbrechen legt nichts an und lässt die Seite offen
  await newEvent(page, 'Meeting A', '2027-01-16');
  await save(page);
  await page.locator('#modal-layer, .modal').getByRole('button', { name: 'Abbrechen' }).first().click();
  await expect(page.locator('#np-name')).toHaveValue('Meeting A');
  expect(await page.evaluate(() => S.entries.length)).toBe(3);
  expect(errors).toEqual([]);
});

test('Serie duplizieren: nur dieser Termin oder die ganze Serie', async ({ page }) => {
  const errors = await start(page);
  await page.evaluate(async () => {
    const n = await createNote('Yoga', COLORS[0][0], { freq: 'weekly', interval: 2, days: [1, 3], start: '2027-01-12', anchor: '2027-01-12', until: '2027-06-01', skips: ['2027-01-14'], time: { from: '18:00', to: '19:00' } }, false, 'event');
    dupEntry(virtualFor(n, '2027-01-26'));
  });
  await page.getByRole('button', { name: 'Ganze Serie' }).click();
  await expect(page.locator('#np-name')).toHaveValue('Yoga (Kopie)');
  await save(page);
  await expect.poll(async () => (await note(page, 'Yoga (Kopie)'))?.recur).toMatchObject({ freq: 'weekly', interval: 2, days: [1, 3], start: '2027-01-26', until: '2027-06-01', skips: [], time: { from: '18:00', to: '19:00' } });
  await page.evaluate(() => { dupEntry(virtualFor(S.notes.find(n => n.title === 'Yoga'), '2027-01-26')); });
  await page.getByRole('button', { name: 'Nur dieser Termin' }).click();
  await save(page);
  await expect.poll(async () => (await note(page, 'Yoga (Kopie 2)'))?.recur ?? 'keine').toBe('keine');
  expect(errors).toEqual([]);
});

test('Abendtermin über Mitternacht: zwei Blöcke im Raster statt Balken', async ({ page }) => {
  const errors = await start(page);
  await page.evaluate(async () => {
    const n = await createNote('Party', COLORS[0][0], null, false, 'event');
    const e = await addEntry(n.id, '2027-01-15', 'planned', '2027-01-16'); e.rtime = { from: '20:00', to: '02:00' }; await DB.put('entries', e);
    // Serie, deren Nacht vom Sonntag in die gezeigte Woche reicht
    await createNote('Schicht', COLORS[1][0], { freq: 'weekly', interval: 1, days: [6], start: '2027-01-10', anchor: '2027-01-10', until: null, skips: [], time: { from: '22:00', to: null, over: '06:00' } }, false, 'event');
    S.calMode = 'week'; await calJump('2027-01-15');
  });
  const box = (d, t) => page.locator(`.wg-col[data-date="${d}"] .wg-ev`, { hasText: t });
  await expect(box('2027-01-15', 'Party')).toHaveAttribute('style', /top:880px;height:174px/);
  await expect(box('2027-01-16', 'Party')).toHaveAttribute('style', /top:0px;height:86px/);
  await expect(page.locator('.wg-all .chip', { hasText: 'Party' })).toHaveCount(0);
  await expect(box('2027-01-11', 'Schicht')).toHaveAttribute('style', /top:0px/);
  await expect(box('2027-01-17', 'Schicht')).toHaveAttribute('style', /top:968px/);
  await box('2027-01-16', 'Party').click();
  await expect(page.locator('#ev-title')).toHaveText('Party');
  expect(errors).toEqual([]);
});

test('Suche springt zum Tag und findet Feiertage', async ({ page }) => {
  const errors = await start(page);
  await page.evaluate(async () => { const n = await createNote('Zahnarzt', COLORS[0][0], null, false, 'event'); await addEntry(n.id, iso(addDays(new Date(), 45)), 'planned'); refreshAll(); });
  const day = await page.evaluate(() => iso(addDays(new Date(), 45)));
  await page.click('[data-action="search-open"]');
  await page.fill('.sr-q', 'zahnarzt');
  await page.locator('.sr-hit').first().click();
  await expect.poll(() => page.evaluate(() => [S.view, S.calSel, sheetOpen])).toEqual(['calendar', day, true]);
  await page.evaluate(() => closeSheet?.());
  await page.waitForTimeout(400);
  await page.evaluate(() => searchOpen());
  await page.fill('.sr-q', 'silvester');
  await expect(page.locator('.sr-hit')).toHaveCount(1);
  await page.keyboard.press('Enter');
  await expect.poll(() => page.evaluate(() => S.calSel.slice(5))).toBe('12-31');
  expect(errors).toEqual([]);
});

test('Neuer Termin durch Filter unsichtbar: Hinweis mit „Zeigen“', async ({ page }) => {
  const errors = await start(page);
  await page.evaluate(() => { calHidden().add('event'); store.set(`hk.calTypes.${S.profile.id}`, ['event']); });
  await newEvent(page, 'Konzert', '2027-01-12');
  await save(page);
  await expect(page.locator('#toast')).toContainText('ausgeblendet');
  await page.locator('#toast .toast-undo').click();
  await expect.poll(() => page.evaluate(() => [S.view, S.calSel, calHidden().has('event')])).toEqual(['calendar', '2027-01-12', false]);
  expect(errors).toEqual([]);
});

test('Mariä Himmelfahrt in Bayern: nicht in allen Gemeinden', async ({ page }) => {
  await start(page);
  const t = cfg => page.evaluate(c => HOLIDAYS.forDay('2027-08-15', c).map(holName).join(), cfg);
  expect(await t({ s: 'BY' })).toBe('Mariä Himmelfahrt (nicht in allen Gemeinden)');
  expect(await t({ s: 'SL' })).toBe('Mariä Himmelfahrt');
  expect(await t({})).toContain('in Bayern nicht in allen Gemeinden');
});
