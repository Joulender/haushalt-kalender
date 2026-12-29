// Regressionstests zu den Fehlern aus der Prüfung (Dezember 2026): Kalender-Dateien, Zusammenführen, Serien, Entwürfe, Backup.
// Alle Tage liegen relativ zu heute oder im nächsten Jahr, die Suite läuft also an jedem Datum.
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const { openApp, createProfile, fakeAccount, typePin, startNew } = require('./helpers');

const Y = new Date().getFullYear() + 1; // nächstes Jahr: liegt immer in der Zukunft
const start = async page => { const errors = await openApp(page); await createProfile(page); return errors; };

const vcal = (events, head = []) => ['BEGIN:VCALENDAR', 'VERSION:2.0', ...head, ...events.flatMap((e, i) => ['BEGIN:VEVENT', `UID:t${i}`, ...e, 'END:VEVENT']), 'END:VCALENDAR'].join('\r\n');
// Datei lesen → die Einträge, die übernommen würden
const items = (page, text) => page.evaluate(t => icsItems(parseIcs(t, 'Test')).map(x => ({ ...x, skips: [...(x.skips || [])] })), text);
// Tag relativ zu heute, in der Zeit des Browsers
const day = (page, n) => page.evaluate(n => iso(addDays(new Date(), n)), n);
const compact = ds => ds.replace(/-/g, '');

// Notiz mit Einträgen direkt speichern, wie die App es tut
const put = (page, note, entries = []) => page.evaluate(async ([note, entries]) => {
  const n = { id: uid(), profileId: S.profile.id, color: COLORS[0][0], type: 'event', createdAt: Date.now(), ...note };
  await DB.put('notes', n); S.notes.push(n);
  const ids = [];
  for (const x of entries) {
    const e = { id: uid(), profileId: S.profile.id, noteId: n.id, status: 'planned', createdAt: Date.now(), ...x };
    await DB.put('entries', e); S.entries.push(e); ids.push(e.id);
  }
  return { note: n.id, entries: ids };
}, [note, entries]);

/* ---------- Kalender-Dateien ---------- */

test('ICS: Zeitzone in Anführungszeichen mit Doppelpunkt und Komma (Outlook)', async ({ page }) => {
  await openApp(page);
  const got = await items(page, vcal([
    ['SUMMARY:Teamrunde', `DTSTART;TZID="(UTC+01:00) Amsterdam, Berlin":${Y}0115T090000`, `DTEND;TZID="(UTC+01:00) Amsterdam, Berlin":${Y}0115T100000`],
    ['SUMMARY:New York', `DTSTART;TZID="America/New_York":${Y}0115T090000`],
  ]));
  expect(got).toMatchObject([
    { title: 'Teamrunde', date: `${Y}-01-15`, time: { from: '09:00', to: '10:00' } },
    { title: 'New York', date: `${Y}-01-15`, time: { from: '15:00' } },
  ]);
});

test('ICS: Windows-Zeitzone wird aus VTIMEZONE gelesen, im Winter und im Sommer', async ({ page }) => {
  await openApp(page);
  const zone = ['BEGIN:VTIMEZONE', 'TZID:Eastern Standard Time',
    'BEGIN:STANDARD', 'DTSTART:16010101T020000', 'TZOFFSETFROM:-0400', 'TZOFFSETTO:-0500', 'RRULE:FREQ=YEARLY;BYDAY=1SU;BYMONTH=11', 'END:STANDARD',
    'BEGIN:DAYLIGHT', 'DTSTART:16010101T020000', 'TZOFFSETFROM:-0500', 'TZOFFSETTO:-0400', 'RRULE:FREQ=YEARLY;BYDAY=2SU;BYMONTH=3', 'END:DAYLIGHT', 'END:VTIMEZONE'];
  // Im März stellt New York früher um als Berlin: dann sind es nur 5 Stunden
  const got = await items(page, vcal(['0115', '0320', '0715'].map(d => [`SUMMARY:${d}`, `DTSTART;TZID=Eastern Standard Time:${Y}${d}T090000`]), zone));
  expect(got.map(x => [x.date, x.time.from])).toEqual([[`${Y}-01-15`, '15:00'], [`${Y}-03-20`, '14:00'], [`${Y}-07-15`, '15:00']]);
});

test('ICS: Serie aus anderer Zeitzone wandert mit dem Wochentag', async ({ page }) => {
  await openApp(page);
  // Montag 6 Uhr in Tokio ist in Berlin im Winter Sonntag 22 Uhr
  const mon = await page.evaluate(y => iso(addDays(startOfWeek(new Date(y, 0, 15)), 0)), Y);
  const [x] = await items(page, vcal([['SUMMARY:Tokio', `DTSTART;TZID=Asia/Tokyo:${compact(mon)}T060000`, 'RRULE:FREQ=WEEKLY;BYDAY=MO']]));
  const sun = await page.evaluate(d => iso(addDays(parse(d), -1)), mon);
  expect(x).toMatchObject({ time: { from: '22:00' }, rule: { freq: 'weekly', days: [6], start: sun } });
  expect(await page.evaluate(([r, a, b]) => [occurs(r, a), occurs(r, b), occurs(r, iso(addDays(parse(a), 7)))], [x.rule, sun, mon])).toEqual([true, false, true]);
});

test('ICS: BYSETPOS „letzter Werktag im Monat“ trifft jeden Monat genau einmal', async ({ page }) => {
  await openApp(page);
  const want = await page.evaluate(() => {
    const t = new Date(), out = [];
    for (let i = 1; i <= 6; i++) { let d = new Date(t.getFullYear(), t.getMonth() + i + 1, 0); while (wdIdx(d) > 4) d = addDays(d, -1); out.push(iso(d)); }
    return out;
  });
  const got = await items(page, vcal([['SUMMARY:Abrechnung', `DTSTART;VALUE=DATE:${compact(want[0])}`, 'RRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1;COUNT=6']]));
  expect(got.map(x => x.date)).toEqual(want);
});

test('ICS: werktags lässt Samstag und Sonntag aus', async ({ page }) => {
  await openApp(page);
  const mon = await page.evaluate(() => iso(addDays(startOfWeek(new Date()), 7)));
  const got = await items(page, vcal([['SUMMARY:Standup', `DTSTART;TZID=Europe/Berlin:${compact(mon)}T090000`, 'RRULE:FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR;COUNT=10']]));
  const want = await page.evaluate(m => [0, 1, 2, 3, 4, 7, 8, 9, 10, 11].map(n => iso(addDays(parse(m), n))), mon);
  expect(got.map(x => x.date)).toEqual(want);
  expect(got.every(x => x.time.from === '09:00')).toBe(true);
});

test('ICS: DURATION statt DTEND, auch über Mitternacht und ganztägig', async ({ page }) => {
  await openApp(page);
  const got = await items(page, vcal([
    ['SUMMARY:Kurs', `DTSTART:${Y}0115T170000`, 'DURATION:PT1H30M'],
    ['SUMMARY:Party', `DTSTART:${Y}0115T220000`, 'DURATION:PT4H'],
    ['SUMMARY:Messe', `DTSTART;VALUE=DATE:${Y}0115`, 'DURATION:P3D'],
  ]));
  expect(got).toMatchObject([
    { title: 'Kurs', date: `${Y}-01-15`, end: null, time: { from: '17:00', to: '18:30' } },
    { title: 'Party', date: `${Y}-01-15`, end: `${Y}-01-16`, rtime: { from: '22:00', to: '02:00' } },
    { title: 'Messe', date: `${Y}-01-15`, end: `${Y}-01-17`, time: null },
  ]);
});

test('ICS: eigener Export kommt unverändert zurück (Enddatum, 31. des Monats, Sonderzeichen)', async ({ page }) => {
  const errors = await start(page);
  const from = await day(page, 7), until = await day(page, 28);
  const wd = await page.evaluate(d => wdIdx(parse(d)), from);
  const rule = { interval: 1, days: [], skips: [], until: null };
  await put(page, { title: 'Chor; laut, schön', recur: { ...rule, freq: 'weekly', days: [wd], start: from, anchor: from, until, time: { from: '19:00', to: '20:30' } } });
  await put(page, { title: 'Ganztags', recur: { ...rule, freq: 'weekly', days: [wd], start: from, anchor: from, until } });
  await put(page, { title: 'Miete', recur: { ...rule, freq: 'monthly', start: `${Y}-01-31`, anchor: `${Y}-01-31` } });
  const r = await page.evaluate(() => {
    const { text } = icsBuild(todayIso(), iso(addDays(new Date(), 500)));
    const back = Object.fromEntries(icsItems(parseIcs(text, 'x')).map(x => [x.title, x])), diff = [];
    for (const n of S.notes) for (let i = 0; i < 500; i++) {
      const ds = iso(addDays(new Date(), i));
      if (occurs(n.recur, ds) !== occurs(back[n.title].rule, ds)) diff.push([n.title, ds]);
    }
    return { text, titles: Object.keys(back).sort(), diff, until: [back['Chor; laut, schön'].rule.until, back.Ganztags.rule.until], time: back['Chor; laut, schön'].time };
  });
  expect(r.titles).toEqual(['Chor; laut, schön', 'Ganztags', 'Miete']);
  expect(r.diff).toEqual([]);
  expect(r.until).toEqual([until, until]);
  expect(r.time).toEqual({ from: '19:00', to: '20:30' });
  expect(r.text).toContain(`UNTIL=${compact(until)}\r\n`); // ganztägig ohne Uhrzeit, sonst lehnen andere Kalender die Regel ab
  expect(errors).toEqual([]);
});

test('ICS: COUNT=999999 friert die App nicht ein', async ({ page }) => {
  await openApp(page);
  const d = compact(await day(page, 1));
  // Viele Serien wie in einer präparierten Datei: vor der Korrektur rund 10 Sekunden, jetzt etwa eine
  const rules = ['FREQ=DAILY', 'FREQ=YEARLY', 'FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1', ...Array(100).fill('FREQ=DAILY')];
  const text = vcal(rules.map((r, i) => [`SUMMARY:Serie ${i}`, `DTSTART;VALUE=DATE:${d}`, `RRULE:${r};COUNT=999999`]));
  const r = await page.evaluate(t => { const a = performance.now(), l = icsItems(parseIcs(t, 'x')); return { ms: performance.now() - a, daily: l.find(x => x.title === 'Serie 0').rule.until }; }, text);
  expect(r.daily).toBeNull(); // so lang gilt als unbegrenzt
  expect(r.ms).toBeLessThan(5000);
});

/* ---------- Abgleich ---------- */

test('Abgleich: Löschmarke gegen neuere Fassung, das Neuere gewinnt in beide Richtungen', async ({ page }) => {
  const errors = await start(page);
  const d = await day(page, 1);
  const a = await put(page, { title: 'Später geändert' }, [{ date: d }]);
  const b = await put(page, { title: 'Später gelöscht' }, [{ date: d }]);
  const r = await page.evaluate(async ([a, b]) => {
    const pid = S.profile.id, now = Date.now();
    const doc = o => ({ profile: {}, notes: [], entries: [], diary: [], media: [], deleted: {}, ...o });
    await mergeRemote(pid, doc({ deleted: { [a.note]: now - 60000, [a.entries[0]]: now - 60000, [b.note]: now + 60000, [b.entries[0]]: now + 60000 } }), null, async () => null, () => {});
    // Umgekehrt: hier gelöscht, das andere Gerät hat danach noch geändert (x) bzw. kennt nur den alten Stand (y)
    store.set(tombKey(pid), { ...tombs(pid), x: now - 60000, y: now - 60000 });
    const n = (id, updatedAt) => ({ id, title: id, type: 'note', color: COLORS[0][0], createdAt: now - 9e6, updatedAt });
    await mergeRemote(pid, doc({ notes: [n('x', now - 1000), n('y', now - 120000)] }), null, async () => null, () => {});
    return { db: (await DB.byProfile('notes', pid)).map(x => x.title).sort(), entries: (await DB.byProfile('entries', pid)).map(x => x.id), tombX: 'x' in tombs(pid), tombY: 'y' in tombs(pid) };
  }, [a, b]);
  expect(r.db).toEqual(['Später geändert', 'x']);
  expect(r.entries).toEqual(a.entries);
  expect([r.tombX, r.tombY]).toEqual([false, true]);
  expect(errors).toEqual([]);
});

test('Abgleich: neuerer Text vom anderen Gerät landet im offenen Tagebuchfeld, Getipptes bleibt', async ({ page }) => {
  const errors = await start(page);
  await page.evaluate(async () => { await saveDiaryText(todayIso(), 'Frühstück'); S.view = 'diary'; renderApp(); });
  const ta = page.locator('#diary-text');
  await expect(ta).toHaveValue('Frühstück');
  const remote = text => page.evaluate(async text => {
    const ds = todayIso(), at = Date.now() + 1000, pid = S.profile.id;
    await mergeRemote(pid, { profile: {}, notes: [], entries: [], media: [], deleted: {}, diary: [{ id: `${pid}|${ds}`, profileId: pid, date: ds, text, mediaCount: 0, updatedAt: at, textAt: at }] }, null, async () => null, () => {});
  }, text);
  await remote('Frühstück\nSpaziergang');
  await expect(ta).toHaveValue('Frühstück\nSpaziergang');
  // Noch nicht gespeicherte Zeile hier, gleichzeitig eine neue dort: beide bleiben
  await page.evaluate(() => { const t = document.querySelector('#diary-text'); t.value = `Hier getippt\n${t.value}`; });
  await remote('Frühstück\nSpaziergang\nDort ergänzt');
  for (const l of ['Hier getippt', 'Frühstück', 'Spaziergang', 'Dort ergänzt']) await expect(ta).toHaveValue(new RegExp(l));
  await expect.poll(() => page.evaluate(async () => (await DB.get('diary', `${S.profile.id}|${todayIso()}`)).text)).toContain('Hier getippt');
  expect(errors).toEqual([]);
});

test('Geteilte Termine: andere Reihenfolge der Felder gilt nicht als Änderung', async ({ page }) => {
  await openApp(page);
  const r = await page.evaluate(() => {
    const base = { title: 'Kino', date: '2030-05-01', time: { from: '20:00', to: '22:00' }, loc: { name: 'Berlin', lat: 52.5, lon: 13.4 } };
    // Die Datenbank (jsonb) sortiert Felder um
    const local = { ...base, time: { to: '22:00', from: '20:00' }, loc: { lon: 13.4, lat: 52.5, name: 'Berlin' } };
    const server = { ...base, time: { from: '21:00', to: '23:00' }, loc: { name: 'Potsdam', lat: 52.4, lon: 13.06 } };
    const out = merge3('entry', base, local, server, SHARED_FIELDS.entry);
    const mine = merge3('entry', base, { ...local, time: { to: null, from: '19:00' } }, server, SHARED_FIELDS.entry);
    return { same: eq(base, local), diff: eq(base, server), list: eq([1, 2], [2, 1]), time: out.time, loc: out.loc.name, mine: mine.time.from, mineLoc: mine.loc.name };
  });
  expect(r).toEqual({ same: true, diff: false, list: false, time: { from: '21:00', to: '23:00' }, loc: 'Potsdam', mine: '19:00', mineLoc: 'Potsdam' });
});

test('Halbes Emoji bricht die Übertragung nicht ab, ganze bleiben erhalten', async ({ page }) => {
  await start(page);
  await fakeAccount(page);
  let body = '';
  await page.route('**/fake/rest/v1/rpc/probe', r => { body = r.request().postData(); return r.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' }); });
  await page.evaluate(() => sbRpc(S.profile.id, 'probe', { a: 'Party 🎉', b: 'Party 🎉'.slice(0, -1), c: ['🎉'.slice(1)], d: { t: 'Weg\\ud83c' } }));
  // Postgres lehnt einzelne Ersatzzeichen ab, auch als \ud83c geschrieben
  const sent = JSON.parse(body);
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  expect([sent.a, sent.d.t]).toEqual(['Party 🎉', 'Weg\\ud83c']);
  expect(sent.b.startsWith('Party ')).toBe(true);
  for (const s of [sent.b, sent.c[0]]) expect(lone.test(s)).toBe(false);
});

test('Neues Gerät: Freunde und ihre Kategorien kommen beim Anmelden mit', async ({ page }) => {
  const errors = await start(page);
  await fakeAccount(page);
  const r = await page.evaluate(async () => {
    const lina = '22222222-2222-2222-2222-222222222222', tom = '33333333-3333-3333-3333-333333333333', at = Date.now() - 5000;
    const doc = { profile: { id: 'anderes-geraet', name: 'Lina', color: COLORS[1][0], metaAt: at,
      friends: [{ id: lina, handle: 'lina-1', name: 'Lina', nick: 'Schatz', cats: ['kat-1'], updatedAt: at }, { id: tom, del: true, updatedAt: at }],
      fcats: [{ id: 'kat-1', name: 'Verein', color: COLORS[2][0], updatedAt: at }] },
    notes: [], entries: [], diary: [], media: [], deleted: {} };
    window.sbRpc = async (pid, fn) => (fn === 'get_doc' ? { rev: 3, data: doc } : fn === 'my_account' ? { name: 'Lina' } : null);
    window.cloudSoon = () => {};
    await acctBringHome({ uid: '55555555-5555-5555-5555-555555555555', handle: 'lina-1', login: 'l@b.c', session: { access_token: 'a', refresh_token: 'b', expires_in: 3600 } }, '135790');
    const db = await DB.get('profiles', 'anderes-geraet');
    return { pid: S.profile.id, friends: friendList().map(f => [f.nick, f.cats]), cat: fcatById('kat-1')?.name, del: db.friends.filter(f => f.del).length };
  });
  expect(r).toEqual({ pid: 'anderes-geraet', friends: [['Schatz', ['kat-1']]], cat: 'Verein', del: 1 });
  expect(errors).toEqual([]);
});

/* ---------- Bedienung ---------- */

test('„Alle kommenden“ beim ersten Termin einer Serie ändert die ganze Serie', async ({ page }) => {
  const errors = await start(page);
  const first = await day(page, 7), next = await day(page, 14);
  const time = { from: '15:00', to: '16:00' };
  const ids = await put(page, { title: 'Training', recur: { freq: 'weekly', interval: 1, days: [await page.evaluate(d => wdIdx(parse(d)), first)], start: first, anchor: first, until: null, skips: [], time } });
  // Der erste Termin wird wie beim Anlegen als eigener Eintrag gespeichert
  ids.entries = [await page.evaluate(async ([n, d, t]) => (await addEntry(n, d, 'planned', null, t)).id, [ids.note, first, time])];
  const times = () => page.evaluate(([a, b]) => [a, b].map(d => entriesForDay(d).map(e => timeOf(e).from)), [first, next]);
  const change = async (from, to, answer) => {
    await page.evaluate(i => openNotePage({ noteId: i.note, entryId: i.entries[0], type: 'event' }), ids);
    await page.fill('#np-form input[name=efrom]', from);
    await page.fill('#np-form input[name=eto]', to);
    await page.click('[data-action="np-done"]');
    await page.locator('.modal').getByRole('button', { name: answer }).click();
  };
  await change('17:00', '18:00', 'Nur dieser Termin');
  await expect.poll(times).toEqual([['17:00'], ['15:00']]);
  await expect(page.locator('#np-form')).toHaveCount(0);
  await change('18:30', '19:30', 'Alle kommenden');
  await expect.poll(times).toEqual([['18:30'], ['18:30']]);
  expect(errors).toEqual([]);
});

test('Entwurf überlebt die automatische Sperre', async ({ page }) => {
  const errors = await start(page);
  await startNew(page, 'Notiz');
  await page.fill('#np-form input[name=title]', 'Halb fertig');
  await page.fill('#np-form textarea[name=ntext]', 'Noch nicht gespeichert');
  await page.evaluate(() => lockNow());
  await expect(page.locator('[data-action="pin-key"]').first()).toBeVisible();
  await expect(page.getByText('Halb fertig')).toHaveCount(0);
  await typePin(page, '1234');
  await expect(page.locator('#np-form input[name=title]')).toHaveValue('Halb fertig');
  await expect(page.locator('#np-form textarea[name=ntext]')).toHaveValue('Noch nicht gespeichert');
  expect(errors).toEqual([]);
});

test('„Alle meine Daten“ fragt nach der PIN, wenn das Tagebuch geschützt ist', async ({ page }) => {
  const errors = await start(page);
  await page.evaluate(async () => { await saveDiaryText(todayIso(), 'Streng geheim'); store.set(`hk.diaryLock.${S.profile.id}`, true); S.diaryOpen = false; });
  const downloads = [];
  page.on('download', d => downloads.push(d));
  await page.click('[data-action="profile-menu"]');
  await page.locator('[data-action="menu-tab"][data-tab="account"]').click();
  await page.click('[data-action="my-data"]');
  const pin = page.locator('.modal input[name=pin]');
  await pin.fill('9999');
  await page.getByRole('button', { name: 'Weiter' }).click();
  await expect(page.locator('.modal .m-error')).toContainText('Falsche PIN');
  expect(downloads).toHaveLength(0);
  await pin.fill('1234');
  await page.getByRole('button', { name: 'Weiter' }).click();
  await expect.poll(() => downloads.length).toBe(1);
  expect(fs.readFileSync(await downloads[0].path()).toString('utf8')).toContain('Streng geheim');
  expect(errors).toEqual([]);
});

test('Backup: Zeitraum mit Uhrzeit behält Beginn und Ende', async ({ page }) => {
  const errors = await start(page);
  const date = await day(page, 5), end = await day(page, 7), rtime = { from: '18:00', to: '12:00' };
  await put(page, { title: 'Flug' }, [{ date, end, rtime }]);
  await page.evaluate(() => { navigator.canShare = undefined; });
  const [dl] = await Promise.all([page.waitForEvent('download'), page.evaluate(() => exportBackup([]))]);
  const buffer = fs.readFileSync(await dl.path());
  // Danach ist hier alles weg
  await page.evaluate(async () => { await DB.replaceProfileData(S.profile.id); await loadProfileData(); render(); });
  expect(await page.evaluate(() => S.entries.length)).toBe(0);
  await page.setInputFiles('#import-input', { name: 'backup.json', mimeType: 'application/json', buffer });
  await page.getByRole('button', { name: 'Daten ersetzen' }).click();
  await expect.poll(() => page.evaluate(async () => (await DB.byProfile('entries', S.profile.id)).map(e => ({ date: e.date, end: e.end, rtime: e.rtime })))).toEqual([{ date, end, rtime }]);
  expect(errors).toEqual([]);
});

test('Monat blättern nimmt den gewählten Tag mit, der Plus-Knopf legt im sichtbaren Monat an', async ({ page }) => {
  const errors = await start(page);
  await page.evaluate(y => { S.view = 'calendar'; S.calMode = 'month'; S.cursor = new Date(y, 0, 1); S.calSel = `${y}-01-31`; renderApp(); }, Y + 1);
  const last = new Date(Y + 1, 2, 0).getDate();
  await page.locator('[data-action="cal-next"]').click();
  // Der 31. fällt im Februar auf den letzten Tag
  expect(await page.evaluate(() => S.calSel)).toBe(`${Y + 1}-02-${last}`);
  await expect(page.locator('[data-action="fab-add"]:visible').first()).toHaveAttribute('aria-label', new RegExp(`${last}\\. Februar`));
  // Im laufenden Monat ist wieder heute gewählt
  await page.evaluate(() => { const t = new Date(); S.cursor = new Date(t.getFullYear(), t.getMonth() + 1, 1); S.calSel = iso(S.cursor); renderApp(); });
  await page.locator('[data-action="cal-prev"]').click();
  expect(await page.evaluate(() => S.calSel === todayIso())).toBe(true);
  expect(errors).toEqual([]);
});
