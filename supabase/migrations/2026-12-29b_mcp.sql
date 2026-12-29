-- KI-Konnektor (MCP), hk-v82. Mehrfach ausführbar. Nach allen bisherigen Migrationen einspielen.
-- Ein KI-Programm wie Claude darf Termine und Aufgaben nur EINWERFEN (Briefkasten), nie etwas lesen.
-- mcp_links: höchstens eine Verbindung pro Konto. Vom Zugangsschlüssel liegt hier nur der Prüfwert (SHA-256),
--   dazu der öffentliche Schlüssel, mit dem die Server-Funktion „mcp“ jeden Eintrag sofort verschlüsselt.
-- mcp_inbox: verschlüsselte Einträge, bis ein Gerät des Kontos sie abgeholt hat. Den privaten Schlüssel haben nur die Geräte.
create table if not exists public.mcp_links (
  id uuid primary key,
  user_id uuid not null unique references public.accounts (id) on delete cascade,
  hash text not null unique,
  pub jsonb not null,
  created_at timestamptz not null default now(),
  used_at timestamptz,
  day date not null default current_date,
  day_n int not null default 0
);
create table if not exists public.mcp_inbox (
  id uuid primary key,
  link_id uuid not null references public.mcp_links (id) on delete cascade,
  eph jsonb not null,
  ct text not null,
  created_at timestamptz not null default now()
);
create index if not exists mcp_inbox_link on public.mcp_inbox (link_id, created_at);
alter table public.mcp_links enable row level security;
alter table public.mcp_inbox enable row level security;
revoke all on public.mcp_links, public.mcp_inbox from anon, authenticated;

-- Verbindung anlegen oder ersetzen. Eine alte Verbindung (und was darin noch lag) ist damit weg.
create or replace function public.mcp_set(p_link uuid, p_hash text, p_pub jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := me();
begin
  if p_link is null or coalesce(p_hash, '') !~ '^[0-9a-f]{64}$' or coalesce(jsonb_typeof(p_pub), '') <> 'object' or length(p_pub::text) > 400
    or (p_pub->>'kty') is distinct from 'EC' or (p_pub->>'crv') is distinct from 'P-256' or p_pub ? 'd'
    or coalesce(p_pub->>'x', '') !~ '^[A-Za-z0-9_-]{43}$' or coalesce(p_pub->>'y', '') !~ '^[A-Za-z0-9_-]{43}$' then
    return jsonb_build_object('error', 'bad');
  end if;
  delete from mcp_links where user_id = uid;
  insert into mcp_links (id, user_id, hash, pub) values (p_link, uid, p_hash, p_pub);
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.mcp_off() returns void
language sql security definer set search_path = public as $$
  delete from mcp_links where user_id = public.me();
$$;

create or replace function public.mcp_state() returns jsonb
language sql security definer set search_path = public as $$
  select jsonb_build_object('link', l.id, 'created_at', l.created_at, 'used_at', l.used_at) from mcp_links l where l.user_id = public.me();
$$;

-- Abholen. Gelöscht wird erst mit mcp_ack, wenn das Gerät die Einträge gespeichert und abgeglichen hat.
create or replace function public.mcp_pull(p_link uuid) returns jsonb
language sql security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', i.id, 'eph', i.eph, 'ct', i.ct, 'at', i.created_at) order by i.created_at, i.id), '[]'::jsonb)
  from mcp_inbox i join mcp_links l on l.id = i.link_id where l.user_id = public.me() and l.id = p_link;
$$;
create or replace function public.mcp_ack(p_ids uuid[]) returns void
language sql security definer set search_path = public as $$
  delete from mcp_inbox i using mcp_links l where l.id = i.link_id and l.user_id = public.me() and i.id = any(p_ids);
$$;

-- Nur für die Server-Funktion „mcp“: Verbindung zum Prüfwert finden
create or replace function public.srv_mcp_link(p_hash text) returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object('id', l.id, 'pub', l.pub, 'name', a.name) from mcp_links l join accounts a on a.id = l.user_id where l.hash = p_hash;
$$;
-- Verschlüsselte Einträge ablegen: höchstens 200 am Tag und 300 nicht abgeholte. Alles oder nichts.
create or replace function public.srv_mcp_put(p_hash text, p_rows jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare l mcp_links; n int; used int;
begin
  if coalesce(jsonb_typeof(p_rows), '') <> 'array' then return jsonb_build_object('error', 'bad'); end if;
  n := jsonb_array_length(p_rows);
  if n < 1 or n > 50 then return jsonb_build_object('error', 'bad'); end if;
  select * into l from mcp_links where hash = p_hash for update;
  if l.id is null then return jsonb_build_object('error', 'auth'); end if;
  used := case when l.day = current_date then l.day_n else 0 end;
  if used + n > 200 then return jsonb_build_object('error', 'day'); end if;
  if (select count(*) from mcp_inbox where link_id = l.id) + n > 300 then return jsonb_build_object('error', 'full'); end if;
  if exists (select 1 from jsonb_array_elements(p_rows) r where length(coalesce(r->>'ct', '')) not between 20 and 20000 or length(coalesce((r->'eph')::text, '')) not between 20 and 400) then
    return jsonb_build_object('error', 'bad');
  end if;
  insert into mcp_inbox (id, link_id, eph, ct) select (r->>'id')::uuid, l.id, r->'eph', r->>'ct' from jsonb_array_elements(p_rows) r;
  update mcp_links set day = current_date, day_n = used + n, used_at = now() where id = l.id;
  return jsonb_build_object('ok', true, 'n', n);
end $$;

revoke execute on function public.mcp_set(uuid, text, jsonb), public.mcp_off(), public.mcp_state(), public.mcp_pull(uuid), public.mcp_ack(uuid[]), public.srv_mcp_link(text), public.srv_mcp_put(text, jsonb) from public, anon, authenticated;
grant execute on function public.mcp_set(uuid, text, jsonb), public.mcp_off(), public.mcp_state(), public.mcp_pull(uuid), public.mcp_ack(uuid[]) to authenticated;
grant execute on function public.srv_mcp_link(text), public.srv_mcp_put(text, jsonb) to service_role;
