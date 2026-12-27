// hk-v74: beendete Sitzung, mehrere IDs auf einmal, Speicher pro Person und Aufräumen in Gruppen (nachgebauter Server)
const { test, expect } = require('@playwright/test');
const { openApp, createProfile, fakeAccount } = require('./helpers');

const ME = '11111111-1111-1111-1111-111111111111', LINA = '22222222-2222-2222-2222-222222222222', G = '90000000-0000-4000-8000-000000000001', P = '80000000-0000-4000-8000-000000000001';

// Gruppe mit einem Beitrag von Lina (ein Foto, ein Sprachmemo); me = Ersteller oder nicht
async function group(page, { owner = ME } = {}) {
  await page.evaluate(async ({ ME, LINA, G, P, owner }) => {
    window.__calls = [];
    const people = { 'lina-1': { uid: LINA, handle: 'lina-1', name: 'Lina', color: '' }, 'tom-22': { uid: '33333333-3333-3333-3333-333333333333', handle: 'tom-22', name: 'Tom', color: '' }, 'eva-33': { uid: '44444444-4444-4444-4444-444444444444', handle: 'eva-33', name: 'Eva', color: '' } };
    window.sbRpc = async (pid, fn, a) => {
      window.__calls.push([fn, a]);
      if (fn === 'g_storage') return { max: 209715200, people: [{ uid: LINA, bytes: 3e6, files: 2 }, { uid: ME, bytes: 1e6, files: 1 }] };
      if (fn === 'find_person') return people[a.p_handle.toLowerCase()] || { error: 'not_found' };
      if (fn === 'my_blocks' || fn === 'people_info') return [];
      if (fn === 'g_media_remove') return { ok: true, paths: [`${G}/${a.p_media}`] };
      return { ok: true };
    };
    window.gmStorage = async (pid, m, path) => { window.__calls.push(['storage', m, path]); return m === 'GET' ? null : true; };
    window.gmSync = async () => true;
    await gmLoad(S.profile.id);
    GM.st.groups[G] = { id: G, name: 'Familie', owner, status: 'accepted', used: 4e6, e2e: 0, members: [{ uid: ME, name: 'Testi', status: 'accepted' }, { uid: LINA, name: 'Lina', status: 'accepted' }] };
    GM.st.posts[P] = { id: P, group: G, author: LINA, day: todayIso(), text: 'Ausflug', reactions: {}, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), media: [{ id: 'foto-0001', type: 'photo', mime: 'image/jpeg', bytes: 2e6 }, { id: 'memo-0001', type: 'audio', mime: 'audio/mp4', bytes: 1e6, duration: 5 }] };
    GM.gid = G;
    S.view = 'shared'; renderApp();
  }, { ME, LINA, G, P, owner });
}

test('Beendete Sitzung (403, Code 28000): einmal Token erneuern, dann neu anmelden statt endlos versuchen', async ({ page }) => {
  await openApp(page);
  await createProfile(page);
  await fakeAccount(page);
  let rpc = 0, ref = 0;
  await page.route('**/fake/rest/v1/rpc/**', r => { rpc++; return r.fulfill({ status: 403, contentType: 'application/json', body: '{"code":"28000","message":"not signed in"}' }); });
  await page.route('**/fake/auth/v1/token**', r => { ref++; return r.fulfill({ status: 400, contentType: 'application/json', body: '{"error":"invalid_grant"}' }); });
  const msg = await page.evaluate(() => sbRpc(S.profile.id, 'sync_state').then(() => '', e => e.message));
  expect(msg).toContain('Anmeldung ist abgelaufen');
  expect(ref).toBe(1);
  expect(await page.evaluate(() => acct(S.profile.id).needLogin)).toBe(true);
  const n = rpc;
  await page.evaluate(() => sbRpc(S.profile.id, 'sync_state').catch(() => {}));
  expect(rpc).toBe(n);
});

test('Anderer 403-Fehler meldet niemanden ab', async ({ page }) => {
  await openApp(page);
  await createProfile(page);
  await fakeAccount(page);
  await page.route('**/fake/rest/v1/rpc/**', r => r.fulfill({ status: 403, contentType: 'application/json', body: '{"code":"42501"}' }));
  await page.evaluate(() => sbRpc(S.profile.id, 'sync_state').catch(() => {}));
  expect(await page.evaluate(() => !!acct(S.profile.id).needLogin)).toBe(false);
});

test('Gruppe: Ersteller sieht Speicher pro Person und entfernt ein fremdes Foto, Rückgängig holt es zurück', async ({ page }) => {
  const errors = await openApp(page);
  await createProfile(page);
  await fakeAccount(page);
  await group(page);
  await page.evaluate(() => gmMenu());
  await expect(page.locator('.gm-sl li')).toHaveCount(2);
  await expect(page.locator('.gm-sl')).toContainText('Lina');
  await page.click('[data-gm-act="files"]');
  await expect(page.locator('.gm-fl li')).toHaveCount(2);
  await page.locator('[data-gf]').first().click();
  await page.locator('.modal button', { hasText: 'Entfernen' }).last().click();
  await expect(page.locator('.gm-fl li')).toHaveCount(1);
  await page.click('#toast .toast-undo');
  await expect(page.locator('.gm-fl li')).toHaveCount(2);
  expect(await page.evaluate(() => __calls.some(c => c[0] === 'g_media_remove'))).toBe(false);
  // Noch einmal, diesmal läuft die Rückgängig-Zeit ab
  await page.locator('[data-gf]').first().click();
  await page.locator('.modal button', { hasText: 'Entfernen' }).last().click();
  await page.evaluate(({ P }) => gmDoDel(S.profile.id, `m:${P}/foto-0001`), { P });
  const calls = await page.evaluate(() => __calls.map(c => c[0]));
  expect(calls).toContain('g_media_remove');
  expect(calls.indexOf('storage')).toBeGreaterThan(-1);
  expect(await page.evaluate(({ P }) => GM.st.posts[P].media.map(m => m.id), { P })).toEqual(['memo-0001']);
  expect(errors).toEqual([]);
});

test('Gruppe: normales Mitglied kann fremde Dateien nicht entfernen', async ({ page }) => {
  await openApp(page);
  await createProfile(page);
  await fakeAccount(page);
  await group(page, { owner: LINA });
  await page.evaluate(({ G }) => gmFiles(G), { G });
  await expect(page.locator('.gm-fl li')).toHaveCount(2);
  await expect(page.locator('[data-gf]')).toHaveCount(0);
});

test('Gruppe: mehrere IDs auf einmal einladen, erst bestätigen, dann auch als Freunde speichern', async ({ page }) => {
  const errors = await openApp(page);
  await createProfile(page);
  await fakeAccount(page);
  await group(page);
  await page.evaluate(({ G }) => { gmInvite(G); }, { G });
  await page.fill('#gm-hid', 'tom-22, falsch-9');
  await page.locator('.modal .btn.primary').click();
  await expect(page.locator('.modal')).toContainText('Niemand hat die öffentliche ID „falsch-9“');
  await page.fill('#gm-hid', 'tom-22, eva-33, TOM-22');
  await page.locator('.modal .btn.primary').click();
  await expect(page.locator('.modal')).toContainText('Gefunden: Tom (tom-22), Eva (eva-33)');
  expect(await page.evaluate(() => __calls.filter(c => c[0] === 'g_invite').length)).toBe(0);
  await page.locator('.modal .btn.primary').click();
  await expect.poll(() => page.evaluate(() => __calls.filter(c => c[0] === 'g_invite').length)).toBe(2);
  await expect.poll(() => page.evaluate(() => friendList().map(f => f.name).sort())).toEqual(['Eva', 'Tom']);
  expect(errors).toEqual([]);
});

test('Termin teilen: mehrere IDs, bei einer falschen wird niemand eingeladen', async ({ page }) => {
  const errors = await openApp(page);
  await createProfile(page);
  await fakeAccount(page);
  await group(page);
  await page.evaluate(async () => {
    const r0 = window.sbRpc;
    window.sbRpc = async (pid, fn, a) => { if (fn === 'invite') { window.__calls.push([fn, a]); const p = await r0(pid, 'find_person', a); return p; } if (fn === 'create_share') { window.__calls.push([fn, a]); return { rev: 1 }; } return r0(pid, fn, a); };
    window.sharesSync = async () => true;
    const n = { id: uid(), profileId: S.profile.id, title: 'Zahnarzt', type: 'event', color: 'himmel', createdAt: Date.now() }, e = { id: uid(), profileId: S.profile.id, noteId: n.id, date: todayIso(), status: 'planned' };
    await DB.put('notes', n); await DB.put('entries', e); S.notes.push(n); S.entries.push(e);
    window.__eid = e.id;
    await shareDialog(e.id);
  });
  await expect(page.locator('.share-form')).toBeVisible();
  await page.fill('.share-form [name=handle]', 'tom-22, falsch-9');
  await expect(page.locator('.share-form .btn.primary')).toContainText('2 Personen einladen');
  await page.click('.share-form .btn.primary');
  await expect(page.locator('.share-form .m-error')).toContainText('falsch-9');
  expect(await page.evaluate(() => __calls.filter(c => ['invite', 'create_share'].includes(c[0])).length)).toBe(0);
  await page.fill('.share-form [name=handle]', 'tom-22; eva-33');
  await page.click('.share-form .btn.primary');
  await expect.poll(() => page.evaluate(() => __calls.filter(c => c[0] === 'invite').length)).toBe(2);
  await expect.poll(() => page.evaluate(() => friendList().length)).toBe(2);
  expect(errors).toEqual([]);
});
