// Feiertage und besondere Anlässe für Deutschland, Österreich und die Schweiz.
// Alles wird hier auf dem Gerät berechnet (Osterformel und feste Tage), ohne Internet.
// Quellen: DGB (Feiertage je Bundesland), Bundesamt für Justiz und SECO (Schweiz), help.gv.at (Österreich).
const HOLIDAYS = (() => {
  const DE_STATES = [['BW', 'Baden-Württemberg'], ['BY', 'Bayern'], ['BE', 'Berlin'], ['BB', 'Brandenburg'], ['HB', 'Bremen'], ['HH', 'Hamburg'], ['HE', 'Hessen'], ['MV', 'Mecklenburg-Vorpommern'], ['NI', 'Niedersachsen'], ['NW', 'Nordrhein-Westfalen'], ['RP', 'Rheinland-Pfalz'], ['SL', 'Saarland'], ['SN', 'Sachsen'], ['ST', 'Sachsen-Anhalt'], ['SH', 'Schleswig-Holstein'], ['TH', 'Thüringen']];
  const COUNTRIES = [['DE', 'Deutschland'], ['AT', 'Österreich'], ['CH', 'Schweiz']];

  // Ostersonntag nach der gregorianischen Osterformel (Meeus/Jones/Butcher)
  function easter(y) {
    const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
    const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
    const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
    const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
    return new Date(y, month - 1, day);
  }
  const ds = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const plus = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
  const fix = (y, m, d) => new Date(y, m - 1, d);
  // n-ter Sonntag eines Monats (n = -1: letzter)
  function sunday(y, m, n) {
    if (n < 0) { const last = new Date(y, m, 0); return plus(last, -last.getDay()); }
    const first = new Date(y, m - 1, 1);
    return plus(first, ((7 - first.getDay()) % 7) + (n - 1) * 7);
  }

  // Liste eines Jahres: { date, name, legal, note } – legal = gesetzlicher Feiertag für diese Auswahl
  function build(y, country, state) {
    const E = easter(y), out = [];
    // where: null = überall, sonst Liste der Bundesländer; from = ab welchem Jahr
    const add = (d, name, legal, { where = null, from = 0, note = '', part = {} } = {}) => {
      if (y < from) return;
      if (!where) { out.push({ date: ds(d), name, legal, note }); return; }
      if (state) { if (where.includes(state)) out.push({ date: ds(d), name, legal: true, note: part[state] || '' }); return; }
      // Welche Länder es betrifft, steht dabei: „nur in Sachsen“
      out.push({ date: ds(d), name, legal: false, note: note || 'in einigen Bundesländern', states: where.map(k => DE_STATES.find(x => x[0] === k)[1]), extra: Object.keys(part).length ? 'in Bayern nicht in allen Gemeinden' : '' });
    };
    const obs = (d, name) => out.push({ date: ds(d), name, legal: false, note: '' });
    const adv1 = plus(fix(y, 12, 25), -(fix(y, 12, 25).getDay() || 7) - 21);

    if (country === 'DE') {
      add(fix(y, 1, 1), 'Neujahr', true);
      add(fix(y, 1, 6), 'Heilige Drei Könige', true, { where: ['BW', 'BY', 'ST'] });
      add(fix(y, 3, 8), 'Internationaler Frauentag', true, { where: y >= 2023 ? ['BE', 'MV'] : ['BE'], from: 2019 });
      add(plus(E, -2), 'Karfreitag', true);
      add(plus(E, 1), 'Ostermontag', true);
      add(fix(y, 5, 1), 'Tag der Arbeit', true);
      // Einmalige Feiertage in Berlin
      if (y === 2025) add(fix(y, 5, 8), 'Tag der Befreiung', true, { where: ['BE'] });
      if (y === 2028) add(fix(y, 6, 17), '75. Jahrestag des Volksaufstands', true, { where: ['BE'] });
      add(plus(E, 39), 'Christi Himmelfahrt', true);
      add(plus(E, 50), 'Pfingstmontag', true);
      add(plus(E, 60), 'Fronleichnam', true, { where: ['BW', 'BY', 'HE', 'NW', 'RP', 'SL'] });
      add(fix(y, 8, 15), 'Mariä Himmelfahrt', true, { where: ['SL', 'BY'], part: { BY: 'nicht in allen Gemeinden' } });
      add(fix(y, 9, 20), 'Weltkindertag', true, { where: ['TH'], from: 2019 });
      add(fix(y, 10, 3), 'Tag der Deutschen Einheit', true);
      add(fix(y, 10, 31), 'Reformationstag', true, { where: y >= 2018 ? ['BB', 'HB', 'HH', 'MV', 'NI', 'SN', 'ST', 'SH', 'TH'] : ['BB', 'MV', 'SN', 'ST', 'TH'] });
      add(fix(y, 11, 1), 'Allerheiligen', true, { where: ['BW', 'BY', 'NW', 'RP', 'SL'] });
      add(plus(fix(y, 11, 23), -(((fix(y, 11, 23).getDay() + 4) % 7) || 7)), 'Buß- und Bettag', true, { where: ['SN'] });
      add(fix(y, 12, 25), '1. Weihnachtstag', true);
      add(fix(y, 12, 26), '2. Weihnachtstag', true);
      // In Brandenburg sind Oster- und Pfingstsonntag gesetzliche Feiertage, sonst nur Anlässe
      if (state === 'BB') { add(E, 'Ostersonntag', true); add(plus(E, 49), 'Pfingstsonntag', true); }
      else { obs(E, 'Ostersonntag'); obs(plus(E, 49), 'Pfingstsonntag'); }
      obs(plus(E, -52), 'Weiberfastnacht');
      obs(plus(E, 39), 'Vatertag');
      obs(plus(adv1, -14), 'Volkstrauertag');
      obs(plus(adv1, -7), 'Totensonntag');
    } else if (country === 'AT') {
      add(fix(y, 1, 1), 'Neujahr', true);
      add(fix(y, 1, 6), 'Heilige Drei Könige', true);
      add(plus(E, 1), 'Ostermontag', true);
      add(fix(y, 5, 1), 'Staatsfeiertag', true);
      add(plus(E, 39), 'Christi Himmelfahrt', true);
      add(plus(E, 50), 'Pfingstmontag', true);
      add(plus(E, 60), 'Fronleichnam', true);
      add(fix(y, 8, 15), 'Mariä Himmelfahrt', true);
      add(fix(y, 10, 26), 'Nationalfeiertag', true);
      add(fix(y, 11, 1), 'Allerheiligen', true);
      add(fix(y, 12, 8), 'Mariä Empfängnis', true);
      add(fix(y, 12, 25), 'Christtag', true);
      add(fix(y, 12, 26), 'Stefanitag', true);
      obs(plus(E, -2), 'Karfreitag');
      obs(E, 'Ostersonntag');
      obs(plus(E, 49), 'Pfingstsonntag');
      obs(sunday(y, 6, 2), 'Vatertag');
    } else if (country === 'CH') {
      // Ohne Kantonswahl: in (fast) allen Kantonen = gesetzlich, die übrigen mit Hinweis
      const some = (d, name) => out.push({ date: ds(d), name, legal: false, note: 'in einigen Kantonen' });
      add(fix(y, 1, 1), 'Neujahr', true);
      some(fix(y, 1, 2), 'Berchtoldstag');
      some(fix(y, 3, 19), 'Josefstag');
      add(plus(E, -2), 'Karfreitag', true);
      add(plus(E, 1), 'Ostermontag', true);
      some(fix(y, 5, 1), 'Tag der Arbeit');
      add(plus(E, 39), 'Auffahrt', true);
      add(plus(E, 50), 'Pfingstmontag', true);
      some(plus(E, 60), 'Fronleichnam');
      add(fix(y, 8, 1), 'Bundesfeiertag', true);
      some(fix(y, 8, 15), 'Mariä Himmelfahrt');
      some(fix(y, 11, 1), 'Allerheiligen');
      some(fix(y, 12, 8), 'Mariä Empfängnis');
      add(fix(y, 12, 25), 'Weihnachtstag', true);
      // Wie Karfreitag: in fast allen Kantonen frei
      add(fix(y, 12, 26), 'Stephanstag', true);
      obs(E, 'Ostersonntag');
      obs(plus(E, 49), 'Pfingstsonntag');
      obs(sunday(y, 6, 1), 'Vatertag');
    }
    // Anlässe, die in allen drei Ländern gefeiert werden
    obs(fix(y, 2, 14), 'Valentinstag');
    obs(plus(E, -48), 'Rosenmontag');
    obs(plus(E, -47), country === 'AT' ? 'Faschingsdienstag' : 'Fastnachtsdienstag');
    obs(plus(E, -46), 'Aschermittwoch');
    obs(plus(E, -7), 'Palmsonntag');
    obs(plus(E, -3), 'Gründonnerstag');
    obs(sunday(y, 3, -1), 'Beginn der Sommerzeit');
    obs(sunday(y, 5, 2), 'Muttertag');
    obs(sunday(y, 10, 1), 'Erntedankfest');
    obs(sunday(y, 10, -1), 'Ende der Sommerzeit');
    obs(fix(y, 10, 31), 'Halloween');
    obs(fix(y, 11, 11), 'Martinstag');
    for (let i = 0; i < 4; i++) obs(plus(adv1, i * 7), `${i + 1}. Advent`);
    obs(fix(y, 12, 6), 'Nikolaus');
    obs(fix(y, 12, 24), 'Heiligabend');
    obs(fix(y, 12, 31), 'Silvester');
    // Gesetzliche zuerst, damit sie am Tag oben stehen
    return out.sort((a, b) => a.date.localeCompare(b.date) || b.legal - a.legal);
  }

  const cache = new Map();
  // Feiertage eines Tages für die Einstellungen eines Profils: { c: 'DE', s: 'BY', legal: true, off: true }
  function forDay(day, cfg = {}) {
    if (cfg.off) return [];
    const c = ['DE', 'AT', 'CH'].includes(cfg.c) ? cfg.c : 'DE';
    const s = c === 'DE' && DE_STATES.some(x => x[0] === cfg.s) ? cfg.s : '';
    const y = Number(day.slice(0, 4));
    const key = `${y}|${c}|${s}`;
    if (!cache.has(key)) {
      const map = new Map();
      for (const h of build(y, c, s)) { if (!map.has(h.date)) map.set(h.date, []); map.get(h.date).push(h); }
      cache.set(key, map);
    }
    const list = cache.get(key).get(day) || [];
    return cfg.legal ? list.filter(h => h.legal || h.note) : list;
  }
  return { forDay, easter, DE_STATES, COUNTRIES };
})();
