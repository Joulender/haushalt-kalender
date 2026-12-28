// hk-v77: Handy, Monat: Nach dem Tippen auf einen Tag ist seine Liste im Bild, der Tag selbst bleibt sichtbar
const { test, expect } = require('@playwright/test');
const { openApp, createProfile } = require('./helpers');

for (const [width, height] of [[320, 568], [390, 664]]) {
  test(`Tagesliste rückt nach dem Tippen ins Bild (${width} px)`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await openApp(page);
    await createProfile(page);
    const ds = await page.evaluate(() => { S.cursor = new Date(2026, 10, 1); S.calSel = '2026-11-02'; renderApp(); scrollTo(0, 0); return '2026-11-18'; });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    // Auch mit breiterer Ersatzschrift darf nichts über den Rand ragen (dann bricht die Leiste um)
    expect(await page.evaluate(() => {
      const r = document.documentElement;
      r.style.setProperty('--font', 'Verdana, "DejaVu Sans", sans-serif');
      const ok = r.scrollWidth <= innerWidth;
      r.style.removeProperty('--font');
      return ok;
    })).toBe(true);
    const day = page.locator(`#cal-body [data-date="${ds}"]`);
    await day.click();
    await expect.poll(() => page.evaluate(ds => {
      const bar = document.querySelector('.tabbar').getBoundingClientRect().top;
      const top = document.querySelector('.topbar').getBoundingClientRect().bottom;
      return document.querySelector('.ag-head').getBoundingClientRect().bottom < bar && document.querySelector(`#cal-body [data-date="${ds}"]`).getBoundingClientRect().top >= top;
    }, ds)).toBe(true);
    // Zweiter Tipp öffnet den Tag weiterhin
    await day.click();
    await expect(page.locator('#sheet-layer')).toBeVisible();
  });

  test(`Schneller Doppeltipp öffnet den Tag (${width} px)`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await openApp(page);
    await createProfile(page);
    await page.evaluate(() => { S.cursor = new Date(2026, 10, 1); S.calSel = '2026-11-02'; renderApp(); scrollTo(0, 200); });
    await expect(page.locator('.tap-guard')).toHaveCount(0);
    const box = await page.locator('#cal-body [data-date="2026-11-18"]').boundingBox();
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    await page.mouse.click(x, y);
    await page.waitForTimeout(150);
    await page.mouse.click(x, y);
    await expect(page.locator('#sheet-layer')).toBeVisible();
    await expect(page.locator('#sheet-layer')).toContainText('18. November');
  });
}
