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
  let body: any;
  try { body = await req.json(); } catch { return json({ error: 'url' }, 400); }
  let u = safeUrl(body?.url);
  if (!u) return json({ error: 'url' }, 400);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 10000);
  try {
    for (let hop = 0; hop < 4; hop++) {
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
