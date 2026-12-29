// KI-Konnektor „Claude verbinden“: echte Server-Funktion (supabase/functions/mcp) mit nachgebauter Datenbank, App im Browser
const { test, expect } = require('@playwright/test');
const { openApp, createProfile, fakeAccount } = require('./helpers');
const { handle } = require('../supabase/functions/mcp/index.ts');

const day = n => { const d = new Date(); d.setDate(d.getDate() + n); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

// Nachgebaute Datenbank: die Funktion ruft sie per fetch, die App über **/fake/rest/v1/rpc/*
function db() {
  const st = { link: null, inbox: [], doc: null, rev: 0, calls: [] };
  const rpc = (fn, a) => {
    st.calls.push(fn);
    if (fn === 'mcp_set') { st.link = { id: a.p_link, hash: a.p_hash, pub: a.p_pub, created_at: new Date().toISOString(), used_at: null }; st.inbox = []; return { ok: true }; }
    if (fn === 'mcp_off') { st.link = null; st.inbox = []; return null; }
    if (fn === 'mcp_state') return st.link && { link: st.link.id, created_at: st.link.created_at, used_at: st.link.used_at };
    if (fn === 'mcp_pull') return st.link?.id === a.p_link ? st.inbox : [];
    if (fn === 'mcp_ack') { st.inbox = st.inbox.filter(r => !a.p_ids.includes(r.id)); return null; }
    if (fn === 'srv_mcp_link') return st.link?.hash === a.p_hash ? { id: st.link.id, pub: st.link.pub, name: 'Testi' } : null;
    if (fn === 'srv_mcp_put') { st.inbox.push(...a.p_rows); st.link.used_at = new Date().toISOString(); return { ok: true, n: a.p_rows.length }; }
    if (fn === 'sync_state') return { rev: st.rev, handle: 'testi', login: 'a@b.c', pin_at: null };
    if (fn === 'get_doc') return { rev: st.rev, data: st.doc };
    if (fn === 'put_doc') { if (a.p_rev !== st.rev) return { conflict: true }; st.doc = a.p_data; return { rev: ++st.rev }; }
    if (fn === 'sync_shares') return { mine: [], member: [] };
    return null;
  };
  return { st, rpc };
}

let d;
const realFetch = globalThis.fetch;
test.beforeEach(() => {
  d = db();
  process.env.SUPABASE_URL = 'http://db.test';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'svc';
  globalThis.fetch = async (url, o) => (String(url).startsWith('http://db.test/') ? new Response(JSON.stringify(d.rpc(String(url).split('/').pop(), JSON.parse(o.body)))) : realFetch(url, o));
});
test.afterEach(() => { globalThis.fetch = realFetch; });

const call = (auth, body, headers = {}) => handle(new Request('http://x/functions/v1/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: auth } : {}), ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) }));
const add = async (auth, entries) => (await (await call(auth, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'add_entries', arguments: { entries } } })).json()).result;

async function start(page) {
  const errors = await openApp(page);
  await createProfile(page);
  await fakeAccount(page);
  await page.route('**/fake/rest/v1/rpc/*', r => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(d.rpc(r.request().url().split('/').pop(), r.request().postDataJSON())) }));
  return errors;
}
async function connect(page) {
  await page.evaluate(() => actions.mcp());
  await page.getByRole('button', { name: 'Verbinden' }).click();
  await expect(page.locator('#mcp-key')).toBeVisible();
  const auth = await page.inputValue('#mcp-key');
  expect(await page.inputValue('#mcp-url')).toMatch(/\/functions\/v1\/mcp$/);
  await page.getByRole('button', { name: 'Fertig' }).click();
  return auth;
}
const sync = page => page.evaluate(() => acctSync(S.profile.id));
const mine = page => page.evaluate(() => S.entries.filter(e => e.id.startsWith('mcp-')).map(e => ({ ...e, title: noteById(e.noteId).title, type: noteById(e.noteId).type })).sort((a, b) => a.date.localeCompare(b.date)));

test('Claude verbinden, eintragen, abholen: verschlüsselt auf dem Server, richtig im Kalender', async ({ page }) => {
  const errors = await start(page);
  const auth = await connect(page);
  expect(auth).toMatch(/^Bearer hkc_[\w-]{43}$/);
  const r = await add(auth, [
    { title: 'Klausur Marketing', date: day(5), start_time: '10:00', end_time: '12:00', place: 'Raum B 1.01', details: 'Taschenrechner' },
    { title: 'Hausarbeit abgeben', date: day(6), kind: 'task' },
    { title: 'Prüfungswoche', date: day(7), end_date: day(9) },
  ]);
  expect(r.isError).toBe(false);
  // Auf dem Server liegt kein Klartext, auch der Schlüssel nicht
  expect(JSON.stringify(d.st.inbox)).not.toMatch(/Klausur|Raum|Hausarbeit/);
  expect(JSON.stringify(d.st.link)).not.toContain(auth.slice(7));
  expect(d.st.inbox).toHaveLength(3);
  await sync(page);
  const l = await mine(page);
  expect(l).toHaveLength(3);
  expect(l[0]).toMatchObject({ title: 'Klausur Marketing', type: 'event', date: day(5), time: { from: '10:00', to: '12:00' }, details: 'Taschenrechner\n\nOrt: Raum B 1.01' });
  expect(l[1]).toMatchObject({ title: 'Hausarbeit abgeben', type: 'task', date: day(6), status: 'planned' });
  expect(l[2]).toMatchObject({ title: 'Prüfungswoche', date: day(7), end: day(9) });
  // Erst hochgeladen, dann auf dem Server gelöscht
  expect(d.st.inbox).toEqual([]);
  expect(d.st.calls.lastIndexOf('put_doc')).toBeLessThan(d.st.calls.indexOf('mcp_ack'));
  expect(d.st.doc.entries.filter(e => e.id.startsWith('mcp-'))).toHaveLength(3);
  expect(await page.evaluate(() => store.get(bellKey(S.profile.id)).keys.length)).toBe(1);
  expect(errors).toEqual([]);
});

test('Scheitert das Hochladen, bleibt der Briefkasten voll; danach entsteht nichts doppelt', async ({ page }) => {
  await start(page);
  const auth = await connect(page);
  await add(auth, [{ title: 'Klausur Recht', date: day(3) }]);
  const rpc0 = d.rpc;
  d.rpc = (fn, a) => (fn === 'put_doc' ? { error: 'size' } : rpc0(fn, a));
  await sync(page).catch(() => {});
  expect(d.st.inbox).toHaveLength(1);
  d.rpc = rpc0;
  await sync(page);
  expect(d.st.inbox).toEqual([]);
  // Dasselbe noch einmal eingetragen: steht schon im Kalender
  await add(auth, [{ title: 'klausur recht', date: day(3) }]);
  await sync(page);
  expect(await mine(page)).toHaveLength(1);
});

test('Gelöschtes kommt nicht zurück, wenn es noch im Briefkasten liegt', async ({ page }) => {
  await start(page);
  const auth = await connect(page);
  await add(auth, [{ title: 'Klausur Mathe', date: day(3) }]);
  const row = d.st.inbox[0];
  await sync(page);
  await page.evaluate(async () => { const e = S.entries.find(x => x.id.startsWith('mcp-')); await DB.del('entries', e.id); await DB.del('notes', e.noteId); await loadProfileData(); });
  d.st.inbox = [row];
  await sync(page);
  expect(await mine(page)).toEqual([]);
  expect(d.st.inbox).toEqual([]);
});

test('Schlüssel reist nur mit der Konto-Fassung, nicht in Backup oder GitHub-Kopie', async ({ page }) => {
  await start(page);
  await connect(page);
  const r = await page.evaluate(async () => {
    const p = await DB.get('profiles', S.profile.id), s = await DB.snapshotProfile(p.id);
    return { server: !!serverDoc(p, s).profile.mcp?.priv?.d, cloud: JSON.stringify(cloudDoc(p, s)).includes('"mcp"') };
  });
  expect(r).toEqual({ server: true, cloud: false });
  // Zweites Gerät: bekommt die Verbindung, eine spätere Trennung gilt auch dort
  const m = await page.evaluate(() => ({ newer: mcpMerge(S.profile.mcp, { off: true, at: Date.now() + 1 }).off, older: mcpMerge(S.profile.mcp, { off: true, at: 1 }).off, junk: mcpMerge(null, { at: 'x' }) }));
  expect(m).toEqual({ newer: true, junk: null });
});

test('Trennen: zweimal tippen, danach gilt der Schlüssel nicht mehr', async ({ page }) => {
  await start(page);
  const auth = await connect(page);
  await page.evaluate(() => actions.mcp());
  await page.locator('[data-mcp="off"]').click();
  expect(d.st.link).not.toBeNull();
  await page.locator('[data-mcp="off"]').click();
  await expect(page.getByRole('button', { name: 'Verbinden' })).toBeVisible();
  expect(d.st.link).toBeNull();
  const r = await call(auth, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  expect(r.status).toBe(401);
});

test('Protokoll und Prüfungen der Server-Funktion', async ({ page }, info) => {
  test.skip(info.project.name !== 'handy', 'ohne Browser, einmal reicht');
  await start(page);
  const auth = await connect(page);
  const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
  expect((await call(null, list)).status).toBe(401);
  expect((await call('Bearer hkc_falsch', list)).status).toBe(401);
  expect((await call(null, list, { 'x-api-key': auth.slice(7) })).status).toBe(200);
  expect((await call(auth, list, { Origin: 'https://boese.example' })).status).toBe(403);
  expect((await call(auth, list, { 'MCP-Protocol-Version': '2099-01-01' })).status).toBe(400);
  expect((await call(auth, '{')).status).toBe(400);
  expect((await call(auth, 'x'.repeat(300000))).status).toBe(413);
  expect((await call(auth, { jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202);
  expect((await handle(new Request('http://x/mcp', { headers: { Authorization: auth } }))).status).toBe(405);
  const init = await (await call(auth, { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18' } })).json();
  expect(init.result.protocolVersion).toBe('2025-06-18');
  const bad = [
    [{ title: 'X', date: '2027-02-30' }], [{ title: 'X'.repeat(61), date: day(1) }], [{ date: day(1) }], [{ title: 'X', date: day(1), end_time: '10:00' }],
    [{ title: 'X', date: day(1), start_time: '10:00', end_time: '09:00' }], [{ title: 'X', date: day(2), end_date: day(1) }], [{ title: 'X', date: day(1), farbe: 'rot' }],
    [], Array(51).fill({ title: 'X', date: day(1) }), [null], [{ title: 'gut', date: day(1) }, { title: 'schlecht', date: 'morgen' }],
  ];
  for (const b of bad) expect((await add(auth, b)).isError, JSON.stringify(b).slice(0, 80)).toBe(true);
  // Alles oder nichts
  expect(d.st.inbox).toEqual([]);
});
