// Gemeinsame Schritte für die Smoke-Tests
const { expect } = require('@playwright/test');

// App ohne Server-Konto öffnen und JS-Fehler mitschreiben
async function openApp(page) {
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route(/supabase\.co/, r => r.abort());
  await page.route('**/config.js', r => r.fulfill({ contentType: 'application/javascript', body: "'use strict';const SB_CFG={url:'',key:''};" }));
  await page.goto('/');
  return errors;
}

async function createProfile(page, { name = 'Testi', pin = '1234' } = {}) {
  await page.click('[data-action="new-profile"]');
  await page.fill('input[name=name]', name);
  if (pin) {
    await page.fill('input[name=pin]', pin);
    await page.fill('input[name=pin2]', pin);
  }
  await page.getByRole('button', { name: 'Profil anlegen' }).click();
  await expect(page.locator('[data-action="profile-menu"]')).toBeVisible();
  // Das „Heute“-Fenster beim Start schließen, falls es erscheint
  await page.waitForTimeout(500);
  await page.keyboard.press('Escape');
}

async function typePin(page, pin) {
  for (const d of pin) await page.click(`[data-action="pin-key"]:text-is("${d}")`);
}

// Neu laden und mit PIN entsperren
async function reloadAndUnlock(page, pin = '1234') {
  await page.reload();
  await expect(page.locator('[data-action="pin-key"]').first()).toBeVisible();
  await typePin(page, pin);
  await expect(page.locator('[data-action="profile-menu"]')).toBeVisible();
  await page.waitForTimeout(500);
  await page.keyboard.press('Escape');
}

// Über den Plus-Dialog einen neuen Eintrag einer Art öffnen (Aufgabe, Termin, Besonderer Tag, Notiz)
async function startNew(page, kind) {
  await page.click('[data-action="tab"]:has-text("Notizen")');
  await page.locator('[data-action="new-note"], [data-action="fab-add"]').first().click();
  await page.click(`[data-action="plus-pick"]:has-text("${kind}")`);
  await expect(page.locator('#np-form input[name=title]')).toBeVisible();
}

async function save(page) {
  await page.click('button[form="np-form"][type="submit"]');
}

// Konto auf einem nachgebauten Server (localhost/fake), ohne echtes Supabase
async function fakeAccount(page) {
  await page.route('**/fake/**', r => r.fulfill({ status: 500, contentType: 'application/json', body: '{}' }));
  await page.evaluate(() => {
    localStorage.setItem('hk.sb.url', JSON.stringify(location.origin + '/fake'));
    localStorage.setItem('hk.sb.key', JSON.stringify('k'));
    localStorage.setItem(`hk.acct.${S.profile.id}`, JSON.stringify({ uid: '11111111-1111-1111-1111-111111111111', handle: 'testi', login: 'a@b.c', at: 'x', rt: 'y', exp: Date.now() + 3600e3 }));
  });
}

module.exports = { fakeAccount, openApp, createProfile, typePin, reloadAndUnlock, startNew, save };
