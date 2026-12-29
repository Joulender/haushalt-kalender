// Haushalt-Kalender: Server-Funktion „account“ für Konto anlegen, Anmelden, PIN und Anmelde-E-Mail ändern, Konto löschen.
// Jedes Konto hat eine öffentliche ID (zum Teilen, frei wählbar) und eine private Anmelde-E-Mail (zum Anmelden).
// Die PIN verlässt diese Funktion nie: Das eigentliche Passwort des Kontos ist ein HMAC aus PIN, Konto und dem
// geheimen PIN_PEPPER. Wer nur die PIN kennt, kann sich deshalb nicht an dieser Funktion (und ihrer Sperre) vorbei anmelden.
//
// Benötigte Secrets (Edge Functions → Secrets): FAMILY_CODE, PIN_PEPPER.
// SUPABASE_URL, SUPABASE_ANON_KEY und SUPABASE_SERVICE_ROLE_KEY stellt Supabase selbst bereit.

const env = (k: string) => (globalThis as any).Deno?.env.get(k) ?? (globalThis as any).process?.env[k] ?? '';
const URL_ = () => env('SUPABASE_URL');
const ANON = () => env('SUPABASE_ANON_KEY');
const SERVICE = () => env('SUPABASE_SERVICE_ROLE_KEY');

// Nur die eigene App darf diese Funktion aus dem Browser aufrufen. Weitere Adressen (z. B. eine eigene Domain)
// lassen sich ohne Code-Änderung über das Secret ALLOWED_ORIGINS ergänzen (durch Komma getrennt).
// localhost bleibt für Tests erlaubt; fremde Webseiten bekommen keine CORS-Freigabe.
const ORIGINS = () => [
  'https://joulender.github.io',
  ...env('ALLOWED_ORIGINS').split(',').map(s => s.trim()).filter(Boolean),
];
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
const reply = (cors: Record<string, string>) => (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

const AUTO = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const autoHandle = () => {
  const b = crypto.getRandomValues(new Uint8Array(8));
  const s = [...b].map(x => AUTO[x % AUTO.length]).join('');
  return `${s.slice(0, 4)}-${s.slice(4)}`;
};
// Dieselbe Regel wie in der Datenbank (handle_ok)
const customOk = (h: string) => /^[A-Za-z0-9._-]{3,32}$/.test(h);
const emailOf = (e: unknown) => (typeof e === 'string' ? e.trim().toLowerCase() : '');
const emailOk = (e: string) => e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e) && !e.endsWith('@users.example.com');
const pinOk = (p: unknown) => typeof p === 'string' && /^\d{6}$/.test(p);

function same(a: string, b: string) {
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
  let d = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) d |= (x[i] || 0) ^ (y[i] || 0);
  return d === 0;
}

async function password(uid: string, pin: string) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env('PIN_PEPPER')), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${uid}:${pin}`)));
  return btoa(String.fromCharCode(...sig));
}

const svc = (extra: Record<string, string> = {}) => ({ apikey: SERVICE(), Authorization: `Bearer ${SERVICE()}`, 'Content-Type': 'application/json', ...extra });

async function rpc(fn: string, args: unknown) {
  const r = await fetch(`${URL_()}/rest/v1/rpc/${fn}`, { method: 'POST', headers: svc(), body: JSON.stringify(args) });
  if (!r.ok) throw new Error(`rpc ${fn} ${r.status} ${await r.text()}`);
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}

async function admin(method: string, path: string, body?: unknown) {
  const r = await fetch(`${URL_()}/auth/v1/admin/users${path}`, { method, headers: svc(), body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  if (!r.ok) throw Object.assign(new Error(`admin ${method} ${r.status} ${t}`), { status: r.status, body: t });
  return t ? JSON.parse(t) : null;
}
// Die E-Mail gehört schon einem anderen Konto
const emailTaken = (err: any) => err?.status === 422 || /email_exists|already been registered/i.test(err?.body || '');

// Fotos und Sprachmemos eines Kontos aus dem Speicher löschen (Ordner media/<uid>/)
async function dropMedia(uid: string) {
  for (let round = 0; round < 50; round++) {
    const r = await fetch(`${URL_()}/storage/v1/object/list/media`, { method: 'POST', headers: svc(), body: JSON.stringify({ prefix: uid, limit: 1000, offset: 0 }) });
    if (!r.ok) throw new Error(`storage list ${r.status}`);
    const names = ((await r.json()) as { name: string }[]).map(x => `${uid}/${x.name}`);
    if (!names.length) return;
    const d = await fetch(`${URL_()}/storage/v1/object/media`, { method: 'DELETE', headers: svc(), body: JSON.stringify({ prefixes: names }) });
    if (!d.ok) throw new Error(`storage delete ${d.status}`);
  }
}

// Gruppendateien eines Kontos aus dem Speicher löschen (gmedia/<Gruppe>/<Datei>)
async function dropGroupMedia(paths: string[]) {
  for (let i = 0; i < paths.length; i += 1000) {
    const d = await fetch(`${URL_()}/storage/v1/object/gmedia`, { method: 'DELETE', headers: svc(), body: JSON.stringify({ prefixes: paths.slice(i, i + 1000) }) });
    if (!d.ok) throw new Error(`storage delete ${d.status}`);
  }
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function sha256(s: string) {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  return [...h].map(x => x.toString(16).padStart(2, '0')).join('');
}

async function signIn(email: string, pw: string) {
  const r = await fetch(`${URL_()}/auth/v1/token?grant_type=password`, { method: 'POST', headers: { apikey: ANON(), 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: pw }) });
  // Nur eine abgelehnte Anmeldung heißt „falsche PIN“; alles andere ist ein Serverfehler und zählt nicht als Versuch
  if (r.status === 400) return null;
  if (!r.ok) throw new Error(`signIn ${r.status}`);
  const s = await r.json();
  return { access_token: s.access_token, refresh_token: s.refresh_token, expires_at: s.expires_at || Math.floor(Date.now() / 1000) + (s.expires_in || 3600) };
}

async function userFromToken(req: Request) {
  const auth = req.headers.get('authorization') || '';
  const r = await fetch(`${URL_()}/auth/v1/user`, { headers: { apikey: ANON(), Authorization: auth } });
  if (!r.ok) return null;
  return await r.json();
}

// PIN prüfen, mit Sperre: nach 5 Fehlversuchen 15 Minuten. Der Versuch wird vorher gezählt (srv_try), damit auch
// gleichzeitige Anfragen nicht an der Sperre vorbeikommen.
async function checkPin(acc: { id: string }, pin: string) {
  const t = await rpc('srv_try', { p_id: acc.id });
  if (t?.locked_until) return { error: 'locked', until: t.locked_until };
  let user, session;
  try {
    user = await admin('GET', `/${acc.id}`);
    session = await signIn(user.email, await password(acc.id, pin));
  } catch (err) {
    await rpc('srv_untry', { p_id: acc.id, p_last: !!t?.last }).catch(() => {});
    throw err;
  }
  if (!session) return t?.last ? { error: 'locked', until: t.until } : { error: 'wrong' };
  await rpc('srv_ok', { p_id: acc.id });
  return { session, email: user.email };
}

async function register(b: any) {
  // Leerzeichen am Rand und Groß-/Kleinschreibung zählen beim Familien-Code nicht
  const code = env('FAMILY_CODE').trim().toLowerCase();
  if (!code) return { error: 'nocode' };
  // Nach 10 falschen Codes ist das Anlegen von Konten 1 Stunde gesperrt
  const t = await rpc('srv_code_try', {});
  if (t?.locked_until) return { error: 'codelocked' };
  if (typeof b.code !== 'string' || !same(b.code.trim().toLowerCase(), code)) return { error: 'code' };
  await rpc('srv_code_ok', {});
  if (!pinOk(b.pin)) return { error: 'pin' };
  const email = emailOf(b.email);
  if (!emailOk(email)) return { error: 'email' };
  const custom = typeof b.handle === 'string' && b.handle.trim() ? b.handle.trim() : null;
  if (custom && !customOk(custom)) return { error: 'invalid' };
  if (custom && (await rpc('srv_find', { p_handle: custom }))) return { error: 'taken' };
  let user;
  try { user = await admin('POST', '', { email, password: crypto.randomUUID() + crypto.randomUUID(), email_confirm: true }); }
  catch (err) { if (emailTaken(err)) return { error: 'emailtaken' }; throw err; }
  const id = user.id ?? user.user?.id;
  try {
    let handle = custom || autoHandle(), res;
    for (let i = 0; i < 5; i++) {
      res = await rpc('srv_create_account', { p_id: id, p_handle: handle, p_name: String(b.name || '').slice(0, 40), p_color: String(b.color || '').slice(0, 20) });
      if (res?.ok || custom || res?.error !== 'taken') break;
      handle = autoHandle();
    }
    if (!res?.ok) { await admin('DELETE', `/${id}`); return { error: res?.error || 'failed' }; }
    await admin('PUT', `/${id}`, { password: await password(id, b.pin) });
    const session = await signIn(email, await password(id, b.pin));
    if (!session) { await admin('DELETE', `/${id}`); return { error: 'failed' }; }
    return { uid: id, handle, login: email, session };
  } catch (err) {
    await admin('DELETE', `/${id}`).catch(() => {});
    throw err;
  }
}

// Anmelden mit der Anmelde-E-Mail (ältere Konten ohne E-Mail noch mit der öffentlichen ID)
async function login(b: any) {
  const t0 = Date.now();
  const r: any = await login1(b);
  // Jede Ablehnung dauert gleich lang, sonst verrät die Antwortzeit, ob es das Konto gibt
  if (r.error) await sleep(Math.max(0, 900 - (Date.now() - t0)) + Math.random() * 100);
  return r;
}
async function login1(b: any) {
  const who = typeof b.login === 'string' ? b.login : b.handle;
  if (typeof who !== 'string' || !who.trim() || who.length > 254 || !pinOk(b.pin)) return { error: 'wrong' };
  const acc = await rpc('srv_find_login', { p_login: who.trim() });
  // Unbekannt: dieselbe Antwort und dieselbe Sperre wie bei einem echten Konto, damit sich nicht herausfinden lässt, wer ein Konto hat
  if (!acc) {
    const t = await rpc('srv_ghost_try', { p_key: await sha256(`${env('PIN_PEPPER')}:${who.trim().toLowerCase()}`) });
    if (t?.locked_until) return { error: 'locked', until: t.locked_until };
    return t?.last ? { error: 'locked', until: t.until } : { error: 'wrong' };
  }
  const r: any = await checkPin(acc, b.pin);
  if (r.error) return r;
  return { uid: acc.id, handle: acc.handle, login: acc.login ?? null, pin_at: acc.pin_at ?? null, session: r.session };
}

// Angemeldetes Konto mit PIN-Prüfung (für Änderungen am Konto)
async function confirmed(req: Request, b: any) {
  const user = await userFromToken(req);
  if (!user?.id) return { error: 'auth' };
  if (!pinOk(b.pin)) return { error: 'pin' };
  const acc = await rpc('srv_find_id', { p_id: user.id });
  if (!acc) return { error: 'auth' };
  const r: any = await checkPin(acc, b.pin);
  if (r.error) return r;
  return { user };
}

async function changeEmail(req: Request, b: any) {
  const email = emailOf(b.email);
  if (!emailOk(email)) return { error: 'email' };
  const c: any = await confirmed(req, b);
  if (c.error) return c;
  try { await admin('PUT', `/${c.user.id}`, { email, email_confirm: true }); }
  catch (err) { if (emailTaken(err)) return { error: 'emailtaken' }; throw err; }
  return { login: email };
}

// Konto löschen: Fotos und Sprachmemos, eigene Beiträge, Reaktionen und Dateien in Gruppen, dann das Konto selbst.
// Daten, Einladungen und eigene geteilte Termine hängen am Konto und verschwinden mit ihm (on delete cascade).
// Gemeinsame Seiten in Gruppen bleiben bei der Gruppe.
async function deleteAccount(req: Request, b: any) {
  const c: any = await confirmed(req, b);
  if (c.error) return c;
  await dropMedia(c.user.id);
  await dropGroupMedia((await rpc('srv_account_gfiles', { p_id: c.user.id })) || []);
  await rpc('srv_account_cleanup', { p_id: c.user.id });
  await admin('DELETE', `/${c.user.id}`);
  return { ok: true };
}

async function changePin(req: Request, b: any) {
  const user = await userFromToken(req);
  if (!user?.id) return { error: 'auth' };
  if (!pinOk(b.pin) || !pinOk(b.newPin)) return { error: 'pin' };
  const acc = await rpc('srv_find_id', { p_id: user.id });
  if (!acc) return { error: 'auth' };
  const r: any = await checkPin(acc, b.pin);
  if (r.error) return r;
  await admin('PUT', `/${user.id}`, { password: await password(user.id, b.newPin) });
  const pinAt = await rpc('srv_pin_changed', { p_id: user.id });
  const session = await signIn(user.email, await password(user.id, b.newPin));
  if (!session) return { error: 'failed' };
  // Andere Geräte abmelden: Sie fragen beim nächsten Abgleich nach der neuen PIN
  await fetch(`${URL_()}/auth/v1/logout?scope=others`, { method: 'POST', headers: { apikey: ANON(), Authorization: `Bearer ${session.access_token}` } }).catch(() => {});
  return { session, pin_at: pinAt };
}

export async function handle(req: Request): Promise<Response> {
  const CORS = corsFor(req);
  const json = reply(CORS);
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'method' }, 405);
  let b: any;
  try { b = await req.json(); } catch { return json({ error: 'bad' }, 400); }
  try {
    if (b.action === 'register') return json(await register(b));
    if (b.action === 'login') return json(await login(b));
    if (b.action === 'pin') return json(await changePin(req, b));
    if (b.action === 'email') return json(await changeEmail(req, b));
    if (b.action === 'delete') return json(await deleteAccount(req, b));
    return json({ error: 'bad' }, 400);
  } catch (err) {
    console.error(err);
    return json({ error: 'server' }, 500);
  }
}

(globalThis as any).Deno?.serve(handle);
