// Haushalt-Kalender: Server-Funktion „mcp“, der KI-Konnektor (Model Context Protocol, Streamable HTTP, ohne Sitzungen).
// Ein KI-Programm wie Claude kann damit Termine und Aufgaben EINTRAGEN, aber nichts lesen:
// Jeder Eintrag wird sofort mit dem öffentlichen Schlüssel des Kontos verschlüsselt (ECDH P-256, HKDF, AES-GCM) und in
// einen Briefkasten gelegt. Öffnen können ihn nur die Geräte des Kontos. Inhalte werden nie unverschlüsselt gespeichert
// oder mitgeschrieben.
//
// Anmeldung: Zugangsschlüssel aus der App (hkc_…) im Kopf „Authorization: Bearer …“ oder „x-api-key“, nie in der Adresse.
// Ohne JWT-Prüfung bereitstellen (--no-verify-jwt), die Funktion prüft den Schlüssel selbst.

const env = (k: string) => (globalThis as any).Deno?.env.get(k) ?? (globalThis as any).process?.env[k] ?? '';
const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const MAX_BODY = 200_000, MAX_ITEMS = 50, TITLE = 60, DETAILS = 2000, PLACE = 200;
const ORIGINS = ['https://claude.ai', 'https://claude.com'];

const enc = new TextEncoder();
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
const b64 = (b: Uint8Array) => { let s = ''; for (const x of b) s += String.fromCharCode(x); return btoa(s); };

async function rpc(fn: string, args: unknown) {
  const key = env('SUPABASE_SERVICE_ROLE_KEY');
  const r = await fetch(`${env('SUPABASE_URL')}/rest/v1/rpc/${fn}`, { method: 'POST', headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify(args) });
  if (!r.ok) throw new Error(`rpc ${fn} ${r.status}`);
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}

/* ---------- Werkzeug ---------- */
const TOOL = {
  name: 'add_entries',
  title: 'In den Kalender eintragen',
  description: 'Trägt Termine oder Aufgaben in den Haushalt-Kalender ein, z. B. Prüfungen, Abgabefristen oder Arzttermine. '
    + 'Mehrere Einträge möglichst in einem Aufruf senden. Uhrzeiten sind Ortszeit am Ort des Termins und werden genau so angezeigt. '
    + 'Der Konnektor kann nur eintragen: Vorhandene Einträge lassen sich damit weder lesen noch ändern oder löschen, das geht nur in der App. '
    + 'Fehlt ein Datum oder ist es unklar, vorher nachfragen statt raten.',
  inputSchema: {
    type: 'object',
    properties: {
      entries: {
        type: 'array', minItems: 1, maxItems: MAX_ITEMS,
        items: {
          type: 'object',
          properties: {
            title: { type: 'string', minLength: 1, maxLength: TITLE, description: `Kurzer Titel, höchstens ${TITLE} Zeichen, z. B. „Klausur Marketing“` },
            date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Tag als JJJJ-MM-TT' },
            end_date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Letzter Tag, nur bei mehrtägigen Einträgen ohne Uhrzeit' },
            start_time: { type: 'string', pattern: '^([01]\\d|2[0-3]):[0-5]\\d$', description: 'Beginn als HH:MM (24 Stunden). Weglassen heißt ganztägig.' },
            end_time: { type: 'string', pattern: '^([01]\\d|2[0-3]):[0-5]\\d$', description: 'Ende am selben Tag als HH:MM, nur zusammen mit start_time' },
            place: { type: 'string', maxLength: PLACE, description: 'Ort oder Raum' },
            details: { type: 'string', maxLength: DETAILS, description: 'Weitere Angaben, z. B. Hilfsmittel oder Themen' },
            kind: { type: 'string', enum: ['event', 'task'], description: 'event = Termin (Standard), task = Aufgabe zum Abhaken, z. B. eine Abgabe' },
          },
          required: ['title', 'date'],
          additionalProperties: false,
        },
      },
    },
    required: ['entries'],
    additionalProperties: false,
  },
  annotations: { title: 'In den Kalender eintragen', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
};

const realDay = (s: unknown): s is string => {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s) || s < '1900' || s > '2101') return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !isNaN(+d) && d.toISOString().slice(0, 10) === s;
};
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

// Prüft einen Eintrag; Fehlertext geht an die KI, damit sie es berichtigen kann
export function check(e: any, i: number): { item?: Record<string, string>; error?: string } {
  const bad = (m: string) => ({ error: `Eintrag ${i + 1}: ${m}` });
  if (!e || typeof e !== 'object' || Array.isArray(e)) return bad('kein Objekt.');
  const extra = Object.keys(e).find(k => !(k in TOOL.inputSchema.properties.entries.items.properties));
  if (extra) return bad(`Das Feld „${extra.slice(0, 40)}“ gibt es nicht.`);
  for (const k of ['title', 'place', 'details', 'end_date', 'start_time', 'end_time', 'kind']) if (e[k] != null && typeof e[k] !== 'string') return bad(`${k} muss Text sein.`);
  const title = (e.title || '').replace(/\s+/g, ' ').trim();
  if (!title) return bad('title fehlt.');
  if (title.length > TITLE) return bad(`title hat ${title.length} Zeichen, erlaubt sind ${TITLE}. Den Rest in details schreiben.`);
  if (!realDay(e.date)) return bad('date muss ein echter Tag als JJJJ-MM-TT sein.');
  const place = (e.place || '').trim(), details = (e.details || '').trim();
  if (place.length > PLACE) return bad(`place darf höchstens ${PLACE} Zeichen haben.`);
  if (details.length > DETAILS) return bad(`details darf höchstens ${DETAILS} Zeichen haben.`);
  if (e.kind && !['event', 'task'].includes(e.kind)) return bad('kind muss event oder task sein.');
  if (e.start_time && !TIME.test(e.start_time)) return bad('start_time muss HH:MM sein.');
  if (e.end_time && !TIME.test(e.end_time)) return bad('end_time muss HH:MM sein.');
  if (e.end_time && !e.start_time) return bad('end_time geht nur zusammen mit start_time.');
  if (e.end_time && e.end_time <= e.start_time) return bad('end_time muss nach start_time liegen.');
  const end = e.end_date && e.end_date !== e.date ? e.end_date : '';
  if (end && (!realDay(end) || end < e.date)) return bad('end_date muss ein Tag nach date sein.');
  if (end && e.start_time) return bad('Mehrtägige Einträge gehen nur ohne Uhrzeit. Uhrzeit in details schreiben oder pro Tag einen Eintrag anlegen.');
  return { item: { title, date: e.date, kind: e.kind || 'event', ...(end ? { end } : {}), ...(e.start_time ? { from: e.start_time } : {}), ...(e.end_time ? { to: e.end_time } : {}), ...(place ? { place } : {}), ...(details ? { details } : {}) } };
}

// Für die Geräte des Kontos verschlüsseln; an Verbindung und Eintrag gebunden (info), damit sich nichts vertauschen lässt
export async function seal(pub: any, link: string, id: string, item: unknown) {
  const to = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: pub.x, y: pub.y, ext: true }, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']) as CryptoKeyPair;
  const hk = await crypto.subtle.importKey('raw', await crypto.subtle.deriveBits({ name: 'ECDH', public: to }, kp.privateKey, 256), 'HKDF', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: enc.encode(`hk-mcp|${link}|${id}`) }, hk, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(item))));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv); out.set(ct, 12);
  const j = await crypto.subtle.exportKey('jwk', kp.publicKey);
  return { id, eph: { x: j.x, y: j.y }, ct: b64(out) };
}

async function addEntries(link: any, hash: string, args: any) {
  const text = (t: string, isError = false) => ({ content: [{ type: 'text', text: t }], isError });
  const list = args?.entries;
  if (!Array.isArray(list) || !list.length) return text('entries fehlt oder ist leer.', true);
  if (list.length > MAX_ITEMS) return text(`Höchstens ${MAX_ITEMS} Einträge auf einmal.`, true);
  const checked = list.map(check);
  const errors = checked.filter(c => c.error).map(c => c.error);
  if (errors.length) return text(`Nichts eingetragen. ${errors.slice(0, 10).join(' ')}`, true);
  const items = checked.map(c => c.item!);
  // Gleicher Titel und gleiche Art in einem Aufruf (z. B. „Vorlesung Recht“ an zehn Tagen) gehören in der App zusammen
  const groups = new Map<string, string>();
  const rows = [];
  for (const it of items) {
    const g = `${it.kind}|${it.title.toLowerCase()}`;
    if (!groups.has(g)) groups.set(g, crypto.randomUUID());
    rows.push(await seal(link.pub, link.id, crypto.randomUUID(), { ...it, group: groups.get(g) }));
  }
  const r = await rpc('srv_mcp_put', { p_hash: hash, p_rows: rows });
  if (r?.error === 'day') return text('Nichts eingetragen: Das Tageslimit von 200 Einträgen ist erreicht. Morgen geht es weiter.', true);
  if (r?.error === 'full') return text('Nichts eingetragen: Es warten zu viele Einträge auf die Abholung. Erst die App öffnen.', true);
  if (!r?.ok) return text('Nichts eingetragen: Der Server hat die Einträge abgelehnt.', true);
  const lines = items.map(it => `- ${it.date}${it.end ? ` bis ${it.end}` : ''}${it.from ? `, ${it.from}${it.to ? `–${it.to}` : ''} Uhr` : ''}: ${it.title}`);
  return text(`${items.length === 1 ? '1 Eintrag ist' : `${items.length} Einträge sind`} unterwegs in den Kalender${link.name ? ` von „${link.name}“` : ''}. ${items.length === 1 ? 'Er erscheint' : 'Sie erscheinen'} dort beim nächsten Abgleich, spätestens beim Öffnen der App.\n${lines.join('\n')}`);
}

/* ---------- Protokoll ---------- */
async function readCapped(req: Request): Promise<string | null> {
  const reader = req.body?.getReader();
  if (!reader) return '';
  const dec = new TextDecoder();
  let s = '', n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return s + dec.decode();
    n += value.length;
    if (n > MAX_BODY) { await reader.cancel().catch(() => {}); return null; }
    s += dec.decode(value, { stream: true });
  }
}

export async function handle(req: Request): Promise<Response> {
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers } });
  const fail = (status: number, code: number, message: string, id: unknown = null, headers = {}) => json({ jsonrpc: '2.0', id, error: { code, message } }, status, headers);
  const origin = req.headers.get('origin');
  if (origin && !ORIGINS.includes(origin)) return fail(403, -32000, 'Origin not allowed');
  if (req.method !== 'POST') return fail(405, -32000, 'Method not allowed', null, { Allow: 'POST' });

  // Erst der Schlüssel, dann alles andere
  const token = (/^Bearer\s+(\S+)$/i.exec((req.headers.get('authorization') || '').trim())?.[1] || req.headers.get('x-api-key') || '').trim();
  const noAuth = () => fail(401, -32001, 'Zugangsschlüssel fehlt oder gilt nicht mehr. Einen neuen gibt es in der App: Profil → Konto → Claude verbinden.', null, { 'WWW-Authenticate': 'Bearer' });
  if (!/^hkc_[A-Za-z0-9_-]{43}$/.test(token)) return noAuth();
  try {
    const hash = hex(await crypto.subtle.digest('SHA-256', enc.encode(token)));
    const link = await rpc('srv_mcp_link', { p_hash: hash });
    if (!link?.id) return noAuth();

    // Neuere Programme fragen erst mit ihrer Version an und weichen bei 400 auf „initialize“ aus
    const ver = req.headers.get('mcp-protocol-version');
    if (ver && !VERSIONS.includes(ver)) return fail(400, -32000, `Unsupported protocol version (supported: ${VERSIONS.join(', ')})`);
    const raw = await readCapped(req);
    if (raw == null) return fail(413, -32000, 'Request too large');
    let m: any;
    try { m = JSON.parse(raw); } catch { return fail(400, -32700, 'Parse error'); }
    if (!m || typeof m !== 'object' || Array.isArray(m) || m.jsonrpc !== '2.0') return fail(400, -32600, 'Invalid request');
    // Mitteilungen (notifications/…) und Antworten: nur bestätigen
    if (typeof m.method !== 'string' || m.id === undefined || m.id === null) return new Response(null, { status: 202 });
    const ok = (result: unknown) => json({ jsonrpc: '2.0', id: m.id, result });

    if (m.method === 'initialize') {
      const want = m.params?.protocolVersion;
      return ok({
        protocolVersion: VERSIONS.includes(want) ? want : VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'haushalt-kalender', title: 'Haushalt-Kalender', version: '1.0.0' },
        instructions: `Trägt Termine und Aufgaben in den Haushalt-Kalender${link.name ? ` von „${link.name}“` : ''} ein. Nur eintragen, nicht lesen: Die Inhalte des Kalenders sind für diesen Konnektor nicht zugänglich.`,
      });
    }
    if (m.method === 'ping') return ok({});
    if (m.method === 'tools/list') return ok({ tools: [TOOL] });
    if (m.method === 'tools/call') {
      if (m.params?.name !== TOOL.name) return fail(200, -32602, 'Unknown tool', m.id);
      return ok(await addEntries(link, hash, m.params.arguments));
    }
    return fail(200, -32601, 'Method not found', m.id);
  } catch (err) {
    // Nur die technische Meldung, nie Inhalte
    console.error('mcp', (err as Error)?.message);
    return fail(500, -32603, 'Internal error');
  }
}

(globalThis as any).Deno?.serve(handle);
