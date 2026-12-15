// Smoke-Tests für die Kernabläufe. Sie sollen bei jedem größeren Umbau (z. B. app.js aufteilen) zeigen,
// ob das Wichtigste noch funktioniert. Gruppen und Abgleich brauchen ein Server-Konto und sind hier noch nicht dabei.
const { test, expect } = require('@playwright/test');
const { openApp, createProfile, typePin, reloadAndUnlock, startNew, save } = require('./helpers');

test('App startet ohne Fehler und ein Profil mit PIN lässt sich anlegen', async ({ page }) => {
  const errors = await openApp(page);
  await expect(page.locator('[data-action="new-profile"]')).toBeVisible();
  await createProfile(page);
  await expect(page.locator('[data-action="tab"]').first()).toBeVisible();
  expect(errors).toEqual([]);
});

test('Falsche PIN öffnet das Profil nicht, richtige schon', async ({ page }) => {
  const errors = await openApp(page);
  await createProfile(page);
  await page.reload();
  await typePin(page, '9999');
  await page.waitForTimeout(300);
  await expect(page.locator('[data-action="profile-menu"]')).toHaveCount(0);
  await expect(page.locator('[data-action="pin-key"]').first()).toBeVisible();
  // Nach einem Fehlversuch kann eine kurze Wartezeit kommen; die richtige PIN muss danach klappen
  await page.waitForTimeout(1500);
  await typePin(page, '1234');
  await expect(page.locator('[data-action="profile-menu"]')).toBeVisible({ timeout: 10_000 });
  expect(errors).toEqual([]);
});

test('Termin anlegen, neu laden, entsperren: der Termin ist noch da', async ({ page }) => {
  const errors = await openApp(page);
  await createProfile(page);
  await startNew(page, 'Termin');
  await page.fill('#np-form input[name=title]', 'Zahnarzt Smoke');
  await page.fill('#np-form input[name=date]', new Date().toISOString().slice(0, 10)).catch(() => {});
  await page.fill('#np-form input[name=efrom]', '15:00');
  await page.fill('#np-form input[name=eto]', '16:00');
  await save(page);
  await expect(page.getByText('Zahnarzt Smoke').first()).toBeVisible();
  await reloadAndUnlock(page);
  await page.click('[data-action="tab"]:has-text("Notizen")');
  await expect(page.getByText('Zahnarzt Smoke').first()).toBeVisible();
  expect(errors).toEqual([]);
});

test('HTML im Titel wird als Text gezeigt, nicht ausgeführt', async ({ page }) => {
  const errors = await openApp(page);
  await createProfile(page);
  let dialog = false;
  page.on('dialog', d => { dialog = true; d.dismiss(); });
  await startNew(page, 'Aufgabe');
  await page.fill('#np-form input[name=title]', '<img src=x onerror=alert(1)><b>fett</b>');
  await save(page);
  await expect(page.getByText('<b>fett</b>').first()).toBeVisible();
  await expect(page.locator('b:text-is("fett")')).toHaveCount(0);
  expect(dialog).toBe(false);
  expect(errors).toEqual([]);
});

test('Liste abhaken bleibt nach dem Neuladen abgehakt', async ({ page }) => {
  const errors = await openApp(page);
  await createProfile(page);
  await startNew(page, 'Notiz');
  await page.fill('#np-form input[name=title]', 'Einkauf Smoke');
  await page.fill('#np-form textarea[name=ntext]', '☐ Milch\n☐ Brot');
  await save(page);
  const card = page.locator('[data-action="open-note"]', { hasText: 'Einkauf Smoke' });
  await expect(card).toContainText('0 von 2');
  await card.click();
  await page.getByRole('checkbox', { name: 'Milch' }).click();
  await page.locator('[data-action="np-done"]').click();
  await expect(card).toContainText('1 von 2');
  await reloadAndUnlock(page);
  await page.click('[data-action="tab"]:has-text("Notizen")');
  await expect(page.locator('[data-action="open-note"]', { hasText: 'Einkauf Smoke' })).toContainText('1 von 2');
  expect(errors).toEqual([]);
});
