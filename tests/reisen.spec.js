// hk-v76: „Wo war ich“ füllt sich aus Einträgen mit Ort (Termin nach dem Ende, Reise ab Beginn, Notiz ab ihrem Tag, Aufgabe nach dem Haken)
const { test, expect } = require('@playwright/test');
const { openApp, createProfile, startNew, save } = require('./helpers');

const ROM = { name: 'Kolosseum, Rom, Italien', lat: 41.8902, lon: 12.4922, cc: 'it' };
const MAILAND = { name: 'Mailand, Italien', lat: 45.4642, lon: 9.19, cc: 'it' };

// Eintrag direkt in den Speicher legen; day: Tage ab heute
const put = (page, o) => page.evaluate(async o => {
  const id = Math.random().toString(36).slice(2), day = n => iso(addDays(new Date(), n));
  const n = { id: `n${id}`, profileId: S.profile.id, title: o.title || 'Test', color: COLORS[0][0], type: o.type, createdAt: Date.now(), ...(o.who ? { who: o.who } : {}) };
  const e = { id: `e${id}`, profileId: S.profile.id, noteId: n.id, date: day(o.day), status: o.status || 'planned', createdAt: Date.now(), loc: o.loc, locAt: Date.now(), ...(o.end !== undefined ? { end: day(o.end) } : {}), ...(o.time ? { time: o.time } : {}), ...(o.rtime ? { rtime: o.rtime } : {}) };
  await DB.put('notes', n); await DB.put('entries', e);
  S.notes.push(n); S.entries.push(e);
  return e.id;
}, o);
const state = (page, iso2) => page.evaluate(async c => { await loadWorld(); const r = travelState().byIso.get(c); return { been: r.been, cap: r.cap }; }, iso2);
const openTravel = async page => {
  await page.evaluate(() => { S.view = 'map'; });
  await page.click('[data-action="tab"]:has-text("Karte")');
  await page.click('[data-action="map-filter"][data-f="visited"]');
  await expect(page.locator('#t-dash .t-bar').first()).toBeVisible();
};

test('Wann ein Eintrag zählt: Termin nach dem Ende, Reise ab Beginn, Notiz ab ihrem Tag, Aufgabe nach dem Haken', async ({ page }) => {
  const errors = await openApp(page);
  await createProfile(page);
  const out = await page.evaluate(() => {
    const at = (d, h, m = 0) => new Date(2026, 5, d, h, m);
    const run = (type, e, now, who) => {
      S.notes.push({ id: 'x', title: 'X', type, ...(who ? { who } : {}) });
      const r = visitDay({ noteId: 'x', status: 'planned', date: '2026-06-10', ...e }, now);
      S.notes.pop();
      return r;
    };
    const time = { from: '14:00', to: '15:30' }, trip = { end: '2026-06-20' };
    return {
      vorEnde: run('event', { time }, at(10, 15, 29)), nachEnde: run('event', { time }, at(10, 15, 30)),
      ohneEndeVor: run('event', { time: { from: '14:00' } }, at(10, 14, 59)), ohneEndeNach: run('event', { time: { from: '14:00' } }, at(10, 15)),
      ganztagsHeute: run('event', {}, at(10, 23, 59)), ganztagsMorgen: run('event', {}, at(11, 0)),
      reiseVor: run('event', trip, at(9, 23)), reiseBeginn: run('event', trip, at(10, 0)), reiseMitte: run('event', trip, at(15, 12)), reiseNach: run('event', trip, at(25, 12)),
      flugVor: run('event', { ...trip, rtime: { from: '18:00' } }, at(10, 17, 59)), flugAb: run('event', { ...trip, rtime: { from: '18:00' } }, at(10, 18)),
      notizVor: run('note', {}, at(9, 12)), notizTag: run('note', {}, at(10, 0)),
      aufgabeOffen: run('task', {}, at(20, 12)), aufgabeFertig: run('task', { status: 'done' }, at(20, 12)),
      andere: run('event', {}, at(20, 12), { name: 'Lina' }), ich: run('event', {}, at(20, 12), { me: true }),
    };
  });
  const d = '2026-06-10';
  expect(out).toEqual({
    vorEnde: null, nachEnde: d, ohneEndeVor: null, ohneEndeNach: d, ganztagsHeute: null, ganztagsMorgen: d,
    reiseVor: null, reiseBeginn: d, reiseMitte: '2026-06-15', reiseNach: '2026-06-20', flugVor: null, flugAb: d,
    notizVor: null, notizTag: d, aufgabeOffen: null, aufgabeFertig: d, andere: null, ich: d,
  });
  expect(errors).toEqual([]);
});

test('Land immer, Stadt nur bei Hauptstadt; Ändern und Löschen wirken sofort', async ({ page }) => {
  await openApp(page);
  await createProfile(page);
  const id = await put(page, { type: 'event', day: -1, loc: MAILAND });
  expect(await state(page, 'IT')).toEqual({ been: true, cap: false });
  await page.evaluate(([i, l]) => { S.entries.find(e => e.id === i).loc = l; }, [id, ROM]);
  expect(await state(page, 'IT')).toEqual({ been: true, cap: true });
  await page.evaluate(i => { S.entries.find(e => e.id === i).date = iso(addDays(new Date(), 3)); }, id);
  expect(await state(page, 'IT')).toEqual({ been: false, cap: false });
  await page.evaluate(i => { const e = S.entries.find(x => x.id === i); e.date = iso(addDays(new Date(), -3)); S.entries = S.entries.filter(x => x !== e); }, id);
  expect(await state(page, 'IT')).toEqual({ been: false, cap: false });
  // Außerhalb der 10 km, aber laut Ortssuche in der Hauptstadt; ein gleichnamiges Dorf und ein Lokal namens „Berlin“ zählen nicht
  const cap = await page.evaluate(() => { const de = WORLD.byIso.get('DE'); return [
    { name: 'Müggelsee, Berlin, Deutschland', lat: 52.44, lon: 13.65 },
    { name: 'Berlin, Seedorf, Deutschland', lat: 54.03, lon: 10.44 },
    { name: 'Berlin, Deutschland', lat: 54.03, lon: 10.44 },
    { name: 'Café Berlin, Potsdam, Deutschland', lat: 52.4, lon: 13.06 },
    { name: 'Müggelsee, Berlin, Germany', lat: 52.44, lon: 13.65 },
  ].map(l => inCapital(l, de)); });
  expect(cap).toEqual([true, false, false, false, true]);
});

test('Automatisch erkanntes Land ausschalten: bleibt aus, bis dort ein neuer Ort dazukommt', async ({ page }) => {
  const errors = await openApp(page);
  await createProfile(page);
  await put(page, { type: 'event', day: -2, loc: ROM, title: 'Dienstreise' });
  await openTravel(page);
  await page.evaluate(() => openTravelCountry('IT'));
  const land = page.locator('.modal [data-k="c"]');
  await expect(page.locator('.modal')).toContainText('Dienstreise');
  await expect(land).toBeChecked();
  await land.click();
  await expect(land).not.toBeChecked();
  await expect(page.locator('.modal')).toContainText('Von dir ausgeschaltet');
  expect(await state(page, 'IT')).toEqual({ been: false, cap: false });
  // Übersteht das Speichern und das Zusammenführen, auch mit einer älteren App-Version ohne x
  const merged = await page.evaluate(async () => {
    const t = (await DB.get('profiles', S.profile.id)).travel, old = { c: { IT: { v: false, at: t.c.IT.at } }, k: {} };
    return [mergeTravel(old, t).c.IT.x, mergeTravel(t, old).c.IT.x];
  });
  expect(merged).toEqual([true, true]);
  await page.waitForTimeout(20);
  await put(page, { type: 'event', day: -1, loc: MAILAND });
  expect(await state(page, 'IT')).toEqual({ been: true, cap: false });
  expect(errors).toEqual([]);
});

test('Laufende Reise steht in „Wo war ich“, und ein Land erscheint von selbst, während die Seite offen ist', async ({ page }) => {
  const errors = await openApp(page);
  await createProfile(page);
  await openTravel(page);
  await page.fill('#t-q', 'Italien');
  await expect(page.locator('.t-row[data-iso="IT"]')).toContainText('noch nicht besucht');
  await put(page, { type: 'event', day: 0, end: 6, loc: ROM, title: 'Urlaub' });
  await page.evaluate(() => travelTick());
  await expect(page.locator('.t-row[data-iso="IT"]')).toContainText('Hauptstadt besucht');
  await expect(page.locator('.t-row[data-iso="IT"]')).toContainText('aus deinen Einträgen');
  expect(errors).toEqual([]);
});

test('Über die Oberfläche: Termin mit Datum und gesuchtem Ort anlegen, Land ist eingetragen', async ({ page }) => {
  const errors = await openApp(page);
  await page.route('**/nominatim.openstreetmap.org/**', r => r.fulfill({ contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify([{ name: 'Kolosseum', display_name: 'Kolosseum, Rom, Italien', lat: '41.8902', lon: '12.4922', address: { city: 'Rom', country: 'Italien', country_code: 'it' } }]) }));
  await createProfile(page);
  await startNew(page, 'Termin');
  await page.fill('#np-form input[name=title]', 'Rom gestern');
  await page.evaluate(() => { const f = document.querySelector('#np-form'); f.elements.date.value = iso(addDays(new Date(), -1)); });
  await page.click('[data-action="np-new-loc"]');
  await page.fill('#loc-q', 'Kolosseum');
  await page.click('.loc-search button');
  await page.click('.loc-hit');
  await save(page);
  await expect(page.getByText('Rom gestern').first()).toBeVisible();
  expect(await state(page, 'IT')).toEqual({ been: true, cap: true });
  expect(errors).toEqual([]);
});
