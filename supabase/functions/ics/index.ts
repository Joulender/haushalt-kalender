// Haushalt-Kalender: Server-Funktion „ics“ für Kalender-Abos.
// Holt eine öffentliche Kalender-Adresse (.ics, webcal://) und gibt den Text an die App weiter, weil Browser fremde
// Kalender-Server wegen CORS meist nicht direkt lesen dürfen. Die Funktion speichert nichts und schreibt nichts mit.
// Nur angemeldete Konten, nur https, keine IP-Adressen oder internen Namen, höchstens 3 MB, 10 Sekunden, 3 Weiterleitungen.

const env = (k: string) => (globalThis as any).Deno?.env.get(k) ?? (globalThis as any).process?.env[k] ?? '';
const ORIGINS = () => ['https://joulender.github.io', ...env('ALLOWED_ORIGINS').split(',').map(s => s.trim()).filter(Boolean)];
const originOk = (o: string) => ORIGINS().includes(o) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o);
const corsFor = (req: Request) => {
  const o = req.headers.get('origin') || '';
  return {
    'Access-Control-Allow-Origin': originOk(o) ? o : ORIGINS()[0],
    'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Vary': 'Origin',
  };
};
const MAX_BYTES = 3 * 1024 * 1024;

// Nur öffentliche Namen über https: keine IP-Adressen, kein localhost, keine internen Endungen, kein anderer Port
export function safeUrl(raw: unknown): URL | null {
  if (typeof raw !== 'string' || raw.length > 2000) return null;
  let s = raw.trim().replace(/^webcals?:\/\//i, 'https://');
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = `https://${s}`;
  let u: URL;
  try { u = new URL(s); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return null;
  const h = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!h.includes('.') || h.startsWith('[') || h.includes(':')) return null;
  if (/^[\d.]+$/.test(h) || /^0x/i.test(h)) return null;
  if (/(^|\.)(localhost|local|internal|intranet|lan|home|corp|arpa)$/.test(h)) return null;
  if (/(^|\.)supabase\.(co|in)$/.test(h)) return null;
  return u;
}

// Zeigt der Name auf eine interne Adresse? (öffentlicher Name, der auf 127.0.0.1, 10.x, 169.254.x … verweist)
export function privateIp(ip: string): boolean {
  const s = ip.toLowerCase();
  const m = /^(?:::ffff:)?(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(s);
  if (m) {
    const [a, b, c] = m.slice(1).map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b < 32) || (a === 192 && (b === 168 || (b === 0 && c === 0))) || (a === 198 && (b === 18 || b === 19));
  }
  // Alles mit :: am Anfang (auch ::1, ::7f00:1, ::ffff:…), lokale Bereiche und Tunnel, hinter denen eine IPv4-Adresse stecken kann (6to4, Teredo, NAT64)
  return s.startsWith('::') || /^f[cd]/.test(s) || /^fe[89a-f]/.test(s) || s.startsWith('64:ff9b:') || s.startsWith('2002:') || /^2001:(0{0,4}):/.test(s);
}
async function pointsInside(host: string): Promise<boolean> {
  const D = (globalThis as any).Deno;
  if (typeof D?.resolveDns !== 'function') return false;
  // Antwortet der Namensdienst nicht rechtzeitig, lässt sich nichts prüfen: dann lieber nicht abrufen
  let late = false;
  const ask = (type: string) => Promise.race([D.resolveDns(host, type).catch(() => []), new Promise(r => setTimeout(() => { late = true; r([]); }, 3000))]) as Promise<string[]>;
  const ips = (await Promise.all([ask('A'), ask('AAAA')])).flat();
  return ips.some(privateIp) || (late && !ips.length);
}

// Höchstens 60 Abrufe in 10 Minuten je Konto (je laufender Instanz gezählt, gespeichert wird nichts)
const hits = new Map<string, number[]>();
export function tooMany(id: string, now = Date.now()): boolean {
  const list = (hits.get(id) || []).filter(t => now - t < 600000);
  if (hits.size > 1000) hits.clear();
  list.push(now);
  hits.set(id, list.slice(-61));
  return list.length > 60;
}

async function readCapped(res: Response): Promise<string | null> {
  const reader = res.body?.getReader();
  if (!reader) return null;
  const parts: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > MAX_BYTES) { try { await reader.cancel(); } catch { /* egal */ } return null; }
    parts.push(value);
  }
  const all = new Uint8Array(n);
  let off = 0;
  for (const p of parts) { all.set(p, off); off += p.length; }
  return new TextDecoder().decode(all);
}

export async function handle(req: Request): Promise<Response> {
  const CORS = corsFor(req);
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'method' }, 405);
  // Nur mit gültiger Anmeldung (sonst wäre die Funktion ein offener Abruf-Dienst für alle)
  const auth = req.headers.get('authorization') || '';
  if (!/^Bearer\s+\S+/.test(auth)) return json({ error: 'auth' }, 401);
  const who = await fetch(`${env('SUPABASE_URL')}/auth/v1/user`, { headers: { apikey: env('SUPABASE_ANON_KEY'), Authorization: auth } }).catch(() => null);
  if (!who?.ok) return json({ error: 'auth' }, 401);
  const uid = (await who.json().catch(() => null))?.id;
  if (!uid) return json({ error: 'auth' }, 401);
  if (tooMany(uid)) return json({ error: 'rate' }, 429);
  let body: any;
  try { body = await req.json(); } catch { return json({ error: 'url' }, 400); }
  let u = safeUrl(body?.url);
  if (!u) return json({ error: 'url' }, 400);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 10000);
  try {
    for (let hop = 0; hop < 4; hop++) {
      if (await pointsInside(u.hostname)) return json({ error: 'url' }, 400);
      const res = await fetch(u, { redirect: 'manual', signal: ctl.signal, headers: { Accept: 'text/calendar, text/plain;q=0.8, */*;q=0.1', 'User-Agent': 'Haushalt-Kalender (Kalender-Abo)' } });
      if (res.status >= 300 && res.status < 400) {
        const next = safeUrl(new URL(res.headers.get('location') || '', u).href);
        try { await res.body?.cancel(); } catch { /* egal */ }
        if (!next || hop === 3) return json({ error: 'redirect' }, 502);
        u = next;
        continue;
      }
      if (!res.ok) return json({ error: 'status', status: res.status }, 502);
      if (Number(res.headers.get('content-length') || 0) > MAX_BYTES) return json({ error: 'size' }, 413);
      const text = await readCapped(res);
      if (text == null) return json({ error: 'size' }, 413);
      if (!/BEGIN:VCALENDAR/i.test(text.slice(0, 2000))) return json({ error: 'notics' }, 422);
      return new Response(text, { headers: { ...CORS, 'Content-Type': 'text/calendar; charset=utf-8', 'Cache-Control': 'no-store' } });
    }
    return json({ error: 'redirect' }, 502);
  } catch {
    return json({ error: ctl.signal.aborted ? 'timeout' : 'fetch' }, 504);
  } finally {
    clearTimeout(timer);
  }
}

(globalThis as any).Deno?.serve(handle);
