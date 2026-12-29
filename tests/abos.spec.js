// Kalender-Abo über einen Link (Kalender-Server nachgebaut, mit CORS-Freigabe)
const { test, expect } = require('@playwright/test');
const { openApp, createProfile, fakeAccount } = require('./helpers');

const day = n => { const d = new Date(); d.setDate(d.getDate() + n); return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`; };
const ics = evs => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'X-WR-CALNAME:Schule', ...evs.flatMap(([uid, title, date, extra = []]) => ['BEGIN:VEVENT', `UID:${uid}`, `SUMMARY:${title}`, `DTSTART;VALUE=DATE:${date}`, ...extra, 'END:VEVENT']), 'END:VCALENDAR'].join('\r\n');

test('Kalender-Abo: abonnieren, aktualisieren, beenden', async ({ page }) => {
  let body = ics([['a', 'Elternabend', day(3)], ['b', 'Sportfest', day(10)], ['c', 'AG Theater', day(1), ['RRULE:FREQ=WEEKLY;COUNT=4']]]);
  const asked = [];
  const errors = await openApp(page);
  await createProfile(page);
  await fakeAccount(page);
  // Server-Funktion „ics“ nachgebaut (nach fakeAccount, damit diese Regel gewinnt)
  await page.route('**/fake/functions/v1/ics', r => { asked.push(r.request().postDataJSON().url); r.fulfill({ status: 200, contentType: 'text/calendar', body }); });
  await page.evaluate(() => actions.subs());
  await page.fill('#sub-url', 'webcal://kalender.example.org/schule.ics');
  await page.getByRole('button', { name: 'Abonnieren' }).click();
  await expect(page.locator('.sub-row')).toHaveCount(1);
  await expect(page.locator('.sub-row b')).toHaveText('Schule');
  const count = () => page.evaluate(() => ({ e: S.entries.filter(x => x.sub).length, n: S.notes.filter(x => x.sub).map(x => x.title).sort() }));
  expect(await count()).toEqual({ e: 6, n: ['AG Theater', 'Elternabend', 'Sportfest'] });
  expect(asked).toEqual(['https://kalender.example.org/schule.ics']);
  // Zweimal abonnieren geht nicht, zweites Aktualisieren ändert nichts
  await page.locator('[data-sub-go]').click();
  expect((await count()).e).toBe(6);
  // Sportfest fällt weg, ein neuer Termin kommt dazu
  body = ics([['a', 'Elternabend', day(3)], ['c', 'AG Theater', day(1), ['RRULE:FREQ=WEEKLY;COUNT=4']], ['d', 'Zeugnisse', day(20)]]);
  await page.locator('[data-sub-go]').click();
  await expect.poll(async () => (await count()).n).toEqual(['AG Theater', 'Elternabend', 'Zeugnisse']);
  expect((await count()).e).toBe(6);
  // Abo beenden: alles weg
  await page.locator('[data-sub-del]').click();
  await page.getByRole('button', { name: 'Beenden' }).last().click();
  await expect.poll(count).toEqual({ e: 0, n: [] });
  expect(errors).toEqual([]);
});

test('Kalender-Abo: ungültiger Link wird abgelehnt', async ({ page }) => {
  const errors = await openApp(page);
  await createProfile(page);
  await fakeAccount(page);
  await page.evaluate(() => actions.subs());
  await page.fill('#sub-url', 'http://intern/x.ics');
  await page.getByRole('button', { name: 'Abonnieren' }).click();
  await expect(page.locator('#toast')).toContainText('https://');
  await expect(page.locator('.sub-row')).toHaveCount(0);
  expect(errors).toEqual([]);
});
