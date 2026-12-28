// Haushalt-Kalender: Server-Funktion „push“ für Erinnerungen. Läuft jede Minute (pg_cron, siehe ANLEITUNG.md).
// Holt die fälligen Geräte (push_due) und schickt jedem eine LEERE Push-Nachricht. Woran erinnert wird, weiß nur das Gerät:
// Der Service Worker liest es aus seinem eigenen Speicher. Darum braucht es keine Verschlüsselung des Inhalts, nur VAPID.
//
// Benötigte Secrets (Edge Functions → Secrets): VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY (beide base64url, wie von
// „npx web-push generate-vapid-keys“), VAPID_SUBJECT (z. B. mailto:… oder https://joulender.github.io), CRON_SECRET.
// Bereitstellen ohne JWT-Prüfung (--no-verify-jwt): Der Minutentakt schickt stattdessen den Header x-cron-secret.
// Fehlen die Secrets, liest die Funktion dieselben Werte aus der Tabelle push_cfg (nur service_role, siehe ANLEITUNG.md).

const env = (k: string) => (globalThis as any).Deno?.env.get(k) ?? (globalThis as any).process?.env[k] ?? '';

const b64u = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0));

function same(a: string, b: string) {
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
  let d = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) d |= (x[i] || 0) ^ (y[i] || 0);
  return d === 0;
}

// Nur bekannte Push-Dienste (dieselbe Liste wie push_host_ok in der Datenbank), sonst wäre die Funktion ein Abruf-Dienst für beliebige Adressen
export function pushHostOk(endpoint: string) {
  let u: URL;
  try { u = new URL(endpoint); } catch { return false; }
  if (u.protocol !== 'https:' || u.port || u.username || u.password) return false;
  return /^(fcm\.googleapis\.com|android\.googleapis\.com|jmt17\.google\.com|([a-z0-9-]+\.)+push\.apple\.com|([a-z0-9-]+\.)+push\.services\.mozilla\.com|([a-z0-9-]+\.)+notify\.windows\.com)$/.test(u.hostname);
}

let keyCache: CryptoKey | null = null;
async function vapidKey(pub: string, priv: string) {
  if (keyCache) return keyCache;
  const p = unb64u(pub);
  if (p.length !== 65 || p[0] !== 4) throw new Error('VAPID_PUBLIC_KEY');
  keyCache = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', d: priv, x: b64u(p.slice(1, 33)), y: b64u(p.slice(33)), ext: false },
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  return keyCache;
}
// VAPID-Kopf (RFC 8292): signiertes JWT für den Push-Dienst des Endpunkts
export async function vapidHeader(endpoint: string, pub: string, priv: string, sub: string, now = Date.now()) {
  const enc = (o: unknown) => b64u(new TextEncoder().encode(JSON.stringify(o)));
  const body = `${enc({ typ: 'JWT', alg: 'ES256' })}.${enc({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub })}`;
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, await vapidKey(pub, priv), new TextEncoder().encode(body)));
  return `vapid t=${body}.${b64u(sig)}, k=${pub}`;
}

async function rpc(fn: string, args: unknown = {}) {
  const r = await fetch(`${env('SUPABASE_URL')}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: { apikey: env('SUPABASE_SERVICE_ROLE_KEY'), Authorization: `Bearer ${env('SUPABASE_SERVICE_ROLE_KEY')}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  });
  if (!r.ok) throw new Error(`${fn}: ${r.status}`);
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}

let cfgCache: Record<string, string> | null = null;
async function cfg() {
  if (env('CRON_SECRET') && env('VAPID_PRIVATE_KEY')) {
    return { secret: env('CRON_SECRET'), pub: env('VAPID_PUBLIC_KEY'), priv: env('VAPID_PRIVATE_KEY'), sub: env('VAPID_SUBJECT') };
  }
  if (!cfgCache) cfgCache = (await rpc('push_cfg')) || {};
  return cfgCache!;
}

export async function handle(req: Request) {
  if (req.method !== 'POST') return new Response('', { status: 405 });
  const c = await cfg().catch(() => ({} as Record<string, string>));
  const secret = c.secret || '';
  if (!secret || !same(req.headers.get('x-cron-secret') || '', secret)) return new Response('', { status: 401 });
  const pub = c.pub, priv = c.priv, sub = c.sub || 'https://joulender.github.io';
  const list: string[] = (await rpc('push_due')) || [];
  let sent = 0, gone = 0, failed = 0;
  await Promise.all(list.map(async endpoint => {
    try {
      if (!pushHostOk(endpoint)) { gone++; await rpc('push_gone', { p_endpoint: endpoint }); return; }
      const r = await fetch(endpoint, {
        method: 'POST',
        redirect: 'manual', // Push-Dienste leiten nicht weiter
        signal: AbortSignal.timeout(10000),
        headers: { Authorization: await vapidHeader(endpoint, pub, priv, sub), TTL: '1800', Urgency: 'high', 'Content-Length': '0' },
      });
      await r.body?.cancel().catch(() => {});
      if (r.status === 404 || r.status === 410) { gone++; await rpc('push_gone', { p_endpoint: endpoint }); }
      else if (r.ok) sent++;
      else failed++;
    } catch { failed++; }
  }));
  return new Response(JSON.stringify({ due: list.length, sent, gone, failed }), { headers: { 'Content-Type': 'application/json' } });
}

(globalThis as any).Deno?.serve?.(handle);
