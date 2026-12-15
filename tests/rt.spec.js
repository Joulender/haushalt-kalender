// Echtzeit-Abgleich und Geräte-Übersicht, mit nachgebautem Server (kein echtes Supabase)
const { test, expect } = require('@playwright/test');
const { openApp, createProfile } = require('./helpers');

async function fakeAccount(page) {
  await page.route('**/fake/**', r => r.fulfill({ status: 500, contentType: 'application/json', body: '{}' }));
  await page.evaluate(() => {
    localStorage.setItem('hk.sb.url', JSON.stringify(location.origin + '/fake'));
    localStorage.setItem('hk.sb.key', JSON.stringify('k'));
    localStorage.setItem(`hk.acct.${S.profile.id}`, JSON.stringify({ uid: '11111111-1111-1111-1111-111111111111', handle: 'testi', login: 'a@b.c', at: 'x', rt: 'y', exp: Date.now() + 3600e3 }));
  });
}

test('Echtzeit: meldet sich an, gleicht bei Klopfzeichen ab und klopft nach eigener Änderung', async ({ page }) => {
  const got = [];
  let server;
  // Muss vor dem Laden der Seite stehen
  await page.routeWebSocket(/\/fake\/realtime\/v1\/websocket/, ws => { server = ws; ws.onMessage(m => got.push(JSON.parse(m))); });
  const errors = await openApp(page);
  await createProfile(page);
  await fakeAccount(page);
  await page.evaluate(() => { window.__soon = 0; window.cloudSoon = () => { window.__soon++; }; return rtRefresh(); });
  await expect.poll(() => got.filter(m => m.event === 'phx_join').length).toBeGreaterThan(0);
  const own = got.find(m => m.event === 'phx_join').topic;
  expect(own).toMatch(/^realtime:hk-u-[0-9a-f]{32}$/);
  // Inhalt wird nie mitgeschickt, die Anmelde-E-Mail steckt nicht im Thema
  expect(own).not.toContain('a@b.c');
  server.send(JSON.stringify({ topic: own, event: 'broadcast', payload: { type: 'broadcast', event: 'sync', payload: {} }, ref: null }));
  await expect.poll(() => page.evaluate(() => window.__soon)).toBe(1);
  // Unbekanntes Thema wird ignoriert
  server.send(JSON.stringify({ topic: 'realtime:hk-u-fremd', event: 'broadcast', payload: { type: 'broadcast', event: 'sync', payload: {} } }));
  await page.waitForTimeout(3500);
  expect(await page.evaluate(() => window.__soon)).toBe(1);
  // Eigene Änderung in einer Gruppe: Klopfzeichen an die Gruppe
  await page.evaluate(() => rtAfterRpc(S.profile.id, 'g_post_put', { p_group: 'g1', p_text: 'geheim' }));
  await expect.poll(() => got.filter(m => m.event === 'broadcast' && m.topic === 'realtime:hk-g-g1').length).toBe(1);
  const b = got.find(m => m.event === 'broadcast' && m.topic === 'realtime:hk-g-g1');
  expect(JSON.stringify(b)).not.toContain('geheim');
  expect(b.payload).toEqual({ type: 'broadcast', event: 'sync', payload: {} });
  // Nur lesender Abgleich klopft nicht
  const n = got.length;
  await page.evaluate(() => rtAfterRpc(S.profile.id, 'g_sync', {}));
  await page.waitForTimeout(2000);
  expect(got.slice(n).filter(m => m.event === 'broadcast')).toHaveLength(0);
  expect(errors).toEqual([]);
});

test('Geräte-Übersicht: listet Geräte und meldet eines ab', async ({ page }) => {
  const errors = await openApp(page);
  await createProfile(page);
  await fakeAccount(page);
  await page.evaluate(() => {
    window.__calls = [];
    const now = new Date().toISOString();
    window.sbRpc = async (pid, fn, args) => {
      window.__calls.push([fn, args]);
      if (fn === 'dev_list') return [{ id: devId(), label: 'Dieses Handy', seen_at: now, created_at: now }, { id: 'aaaaaaaa-0000-0000-0000-000000000000', label: 'Altes Tablet', seen_at: now, created_at: now }];
      if (fn === 'dev_seen') return { revoked: false };
      return null;
    };
    actions.devices();
  });
  await expect(page.locator('.dev-row')).toHaveCount(2);
  await expect(page.locator('.dev-this')).toHaveCount(1);
  await page.locator('[data-dev-out]').click();
  await expect(page.locator('.dev-row')).toHaveCount(1);
  expect(await page.evaluate(() => window.__calls.find(c => c[0] === 'dev_revoke')[1])).toEqual({ p_device: 'aaaaaaaa-0000-0000-0000-000000000000' });
  expect(errors).toEqual([]);
});
