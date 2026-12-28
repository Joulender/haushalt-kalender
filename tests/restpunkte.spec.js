// hk-v77: „Heute“-Fenster auf allen Geräten gleich, schmale Handys, beschriftetes Zahnrad
const { test, expect } = require('@playwright/test');
const { openApp, createProfile } = require('./helpers');

const merge = (page, profile) => page.evaluate(async profile => {
  const p = S.profile;
  await mergeRemote(p.id, { profile: { name: p.name, color: p.color, metaAt: 0, ...profile }, notes: [], entries: [], diary: [], media: [], deleted: {} }, null, async () => null, () => {});
  const db = await DB.get('profiles', p.id);
  return { on: todayPopOn(), mem: S.profile.today, db: db.today, at: db.todayAt, name: db.name };
}, profile);

test('„Heute beim Öffnen zeigen“ gleicht sich ab, die neuere Änderung gewinnt', async ({ page }) => {
  await openApp(page);
  await createProfile(page);
  const id = await page.evaluate(() => S.profile.id);

  // Alte Einstellung nur auf diesem Gerät gilt weiter, bis jemand sie ändert
  await page.evaluate(id => store.set(`hk.todayPop.${id}`, false), id);
  expect(await page.evaluate(() => [todayPopOn(), 'today' in cloudDoc(S.profile, { notes: [], entries: [], diary: [], media: [] }).profile])).toEqual([false, false]);

  // Umschalten schreibt ans Profil und in die Online-Fassung
  await page.evaluate(() => setTodayPop(true));
  const doc = await page.evaluate(() => cloudDoc(S.profile, { notes: [], entries: [], diary: [], media: [] }).profile);
  expect(doc.today).toBe(true);
  expect(await page.evaluate(() => todayPopOn())).toBe(true);

  // Älteres vom anderen Gerät ändert nichts, Neueres schon, der Name bleibt
  expect((await merge(page, { today: false, todayAt: doc.todayAt - 1000 })).on).toBe(true);
  await page.evaluate(async () => { S.profile.todayAt -= 60000; await DB.put('profiles', S.profile); });
  expect(await merge(page, { today: false, todayAt: doc.todayAt })).toMatchObject({ on: false, mem: false, db: false, name: 'Testi' });

  // Unsinn wird ignoriert, eine Zeit aus der Zukunft sperrt die Einstellung nicht
  expect((await merge(page, { today: 'ja', todayAt: Date.now() })).on).toBe(false);
  const r = await merge(page, { today: true, todayAt: Date.now() + 9e9 });
  expect(r.on).toBe(true);
  expect(r.at).toBeLessThanOrEqual(Date.now());
});

test('Schmales Handy: Serie im Tagebuch und Stummschalten ohne Überlappung, Zahnrad beschriftet', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await openApp(page);
  await createProfile(page);
  await page.evaluate(() => { S.view = 'diary'; renderApp(); });
  await page.locator('.streak-side').waitFor();
  const over = await page.evaluate(() => {
    const [a, b] = ['.streak-num', '.streak-side'].map(s => { const r = document.createRange(); r.selectNodeContents(document.querySelector(s)); return r.getBoundingClientRect(); });
    return a.right > b.left && a.left < b.right && a.bottom > b.top + 1 && a.top < b.bottom;
  });
  expect(over).toBe(false);

  await page.evaluate(() => { S.view = 'notes'; renderApp(); });
  await expect(page.locator('.nt-gear-s')).toBeVisible();
  await expect(page.locator('#ntab-note')).toContainText('Nur Notizen');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  await page.evaluate(() => openModal(`<div class="gm-mute">${gmMuteHTML({ id: 'x' })}</div>`));
  const btns = await page.locator('.gm-mute-opts .btn').evaluateAll(l => l.map(b => [b.offsetHeight, b.scrollWidth <= b.clientWidth]));
  expect(btns).toEqual([[44, true], [44, true], [44, true]]);
});
