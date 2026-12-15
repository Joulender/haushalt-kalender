// Tests für die Zusatzfunktionen (hk-v68): Haken zurücksetzen, Suche, Wer ist dran, Fehlerprotokoll, Datenexport
const { test, expect } = require('@playwright/test');
const { openApp, createProfile, startNew, save } = require('./helpers');

test('Liste: „Alle Haken zurücksetzen“ macht alle Punkte wieder offen, mit Rückgängig', async ({ page }) => {
  const errors = await openApp(page);
  await createProfile(page);
  await startNew(page, 'Notiz');
  await page.fill('#np-form input[name=title]', 'Packliste');
  await page.fill('#np-form textarea[name=ntext]', '☑ Zahnbürste\n☑ Pass\n☐ Ladekabel');
  await save(page);
  const card = page.locator('[data-action="open-note"]', { hasText: 'Packliste' });
  await expect(card).toContainText('2 von 3');
  await card.click();
  await page.locator('[data-live-reset]').click();
  await expect(page.locator('[data-live-reset]')).toHaveCount(0);
  await page.locator('[data-action="np-done"]').click();
  await expect(card).toContainText('0 von 3');
  expect(errors).toEqual([]);
});

test('Schnellsuche findet Notizen und öffnet sie', async ({ page }) => {
  const errors = await openApp(page);
  await createProfile(page);
  await startNew(page, 'Notiz');
  await page.fill('#np-form input[name=title]', 'Baumarkt');
  await page.fill('#np-form textarea[name=ntext]', 'Wandfarbe Salbeigrün, 2 Eimer');
  await save(page);
  await page.click('[data-action="search-open"]');
  await page.fill('.sr-q', 'wandfarbe');
  await expect(page.locator('.sr-hit')).toHaveCount(1);
  await expect(page.locator('.sr-hit')).toContainText('Baumarkt');
  await page.keyboard.press('Enter');
  await expect(page.locator('#np-form input[name=title]')).toHaveValue('Baumarkt');
  expect(errors).toEqual([]);
});

test('Wer ist dran: Person zuordnen und im Kalender nach „Nur ich“ filtern', async ({ page }) => {
  const errors = await openApp(page);
  await createProfile(page);
  for (const [title, who] of [['Fußball fahren', 'Oma'], ['Paket abholen', 'me']]) {
    await startNew(page, 'Aufgabe');
    await page.fill('#np-form input[name=title]', title);
    await page.fill('#np-form input[name=date]', new Date().toISOString().slice(0, 10)).catch(() => {});
    if (who === 'me') await page.selectOption('#np-who', 'me');
    else { await page.selectOption('#np-who', '+'); await page.fill('[name=who_new]', who); }
    await save(page);
  }
  await expect(page.locator('[data-action="open-note"]', { hasText: 'Fußball fahren' })).toContainText('Oma');
  await page.click('[data-action="tab"]:has-text("Kalender")');
  // Filter erscheint, sobald jemandem etwas zugeordnet ist
  const sel = page.locator('[data-who-filter]');
  if (!(await sel.isVisible())) await page.locator('.cf-wrap button, [data-action="cal-filter"]').first().click();
  await sel.selectOption('me');
  // Kalender: Einträge von heute (Monatsfeld und Tagesliste), nicht die Auswahlliste des Filters
  const shown = page.locator('.chip-t, .ag-name').filter({ visible: true });
  await expect(shown.filter({ hasText: 'Paket abholen' }).first()).toBeVisible();
  await expect(shown.filter({ hasText: 'Fußball fahren' })).toHaveCount(0);
  await page.locator('[data-who-filter]').selectOption('');
  await expect(shown.filter({ hasText: 'Fußball fahren' }).first()).toBeVisible();
  expect(errors).toEqual([]);
});

test('Fehlerprotokoll zeichnet Fehler ohne Inhalte auf und erscheint in „Problem melden“', async ({ page }) => {
  await openApp(page);
  await createProfile(page);
  await page.evaluate(() => setTimeout(() => { throw new Error('Test-Fehler "Zahnarzt Dr. Müller um 15 Uhr"'); }));
  await page.waitForTimeout(200);
  const log = await page.evaluate(() => JSON.parse(localStorage.getItem('hk.errlog')));
  expect(log.length).toBe(1);
  expect(log[0].m).toContain('Test-Fehler');
  expect(log[0].m).not.toContain('Müller');
  await page.click('[data-action="profile-menu"]');
  await page.locator('[data-action="menu-tab"][data-tab="account"]').click().catch(() => {});
  await page.click('[data-action="feedback"]');
  await expect(page.locator('.fb-form')).toContainText('1 technische Meldungen');
  await page.click('[data-fb="show"]');
  await expect(page.locator('.fb-log')).toContainText('Test-Fehler');
});

test('Alle meine Daten herunterladen liefert eine ZIP-Datei', async ({ page }) => {
  const errors = await openApp(page);
  await createProfile(page);
  await startNew(page, 'Notiz');
  await page.fill('#np-form input[name=title]', 'Export-Test');
  await save(page);
  await page.click('[data-action="profile-menu"]');
  await page.locator('[data-action="menu-tab"][data-tab="account"]').click().catch(() => {});
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('[data-action="my-data"]')]);
  expect(dl.suggestedFilename()).toMatch(/^meine-daten-Testi-\d{4}-\d{2}-\d{2}\.zip$/);
  const buf = require('fs').readFileSync(await dl.path());
  expect(buf.slice(0, 2).toString()).toBe('PK');
  const s = buf.toString('latin1');
  for (const f of ['LIESMICH.txt', 'konto.json', 'kalender-notizen-tagebuch.json']) expect(s).toContain(f);
  expect(s).toContain('Export-Test');
  expect(errors).toEqual([]);
});
