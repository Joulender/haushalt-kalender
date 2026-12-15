-- hk-v71: Erinnerungen per Push (nur Zeitpunkte, keine Titel). Kann mehrfach laufen.
-- Danach: Funktion „push“ bereitstellen und den Minutentakt einrichten (siehe ANLEITUNG.md).

/* ---------- Erinnerungen per Push (hk-v71) ---------- */
-- Der Server kennt pro Gerät nur die Push-Adresse (endpoint) und Zeitpunkte, keine Titel. Zur Zeit schickt die
-- Funktion „push“ eine leere Push-Nachricht; der Service Worker sucht sich auf dem Gerät aus, woran er erinnert.
create table if not exists public.push_subs (
  user_id uuid not null references public.accounts (id) on delete cascade,
  device_id uuid not null,
  endpoint text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, device_id)
);
create table if not exists public.push_times (
  user_id uuid not null,
  device_id uuid not null,
  at timestamptz not null,
  sent_at timestamptz,
  primary key (user_id, device_id, at),
  foreign key (user_id, device_id) references public.push_subs on delete cascade
);
create index if not exists push_times_due on public.push_times (at) where sent_at is null;
alter table public.push_subs enable row level security;
alter table public.push_times enable row level security;
revoke all on public.push_subs, public.push_times from anon, authenticated;

-- Gerät anmelden und seine kommenden Zeitpunkte ersetzen (höchstens 200, bis 35 Tage voraus). p_endpoint null: abmelden.
create or replace function public.push_put(p_device uuid, p_endpoint text, p_times jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := me();
begin
  if p_device is null then return jsonb_build_object('error', 'bad'); end if;
  if p_endpoint is null then
    delete from push_subs where user_id = uid and device_id = p_device;
    return jsonb_build_object('ok', true);
  end if;
  if p_endpoint !~ '^https://[^\s/]+/' or length(p_endpoint) > 1000 or jsonb_typeof(p_times) <> 'array' or jsonb_array_length(p_times) > 200 then
    return jsonb_build_object('error', 'bad');
  end if;
  -- Dieselbe Adresse gehört nur zu einem Gerät (z. B. nach dem Abmelden und neu Anmelden)
  delete from push_subs where endpoint = p_endpoint and not (user_id = uid and device_id = p_device);
  insert into push_subs (user_id, device_id, endpoint) values (uid, p_device, p_endpoint)
    on conflict (user_id, device_id) do update set endpoint = excluded.endpoint, updated_at = now();
  delete from push_subs where user_id = uid and device_id in (select device_id from push_subs where user_id = uid order by updated_at desc offset 8);
  delete from push_times where user_id = uid and device_id = p_device and sent_at is null;
  insert into push_times (user_id, device_id, at)
    select distinct uid, p_device, date_trunc('minute', (t #>> '{}')::timestamptz)
    from jsonb_array_elements(p_times) t
    where jsonb_typeof(t) = 'string' and (t #>> '{}') ~ '^\d{4}-\d\d-\d\dT[\d:.]+Z$'
      and (t #>> '{}')::timestamptz between now() - interval '5 minutes' and now() + interval '35 days'
    on conflict do nothing;
  return jsonb_build_object('ok', true);
end $$;

-- Für die Funktion „push“ (nur mit dem geheimen Schlüssel): fällige Geräte holen und als gesendet markieren
create or replace function public.push_due() returns jsonb
language plpgsql security definer set search_path = public as $$
declare r jsonb;
begin
  delete from push_times where coalesce(sent_at, at) < now() - interval '2 days';
  with due as (
    update push_times set sent_at = now()
    where sent_at is null and at <= now() + interval '20 seconds' and at > now() - interval '30 minutes'
    returning user_id, device_id
  )
  select coalesce(jsonb_agg(distinct s.endpoint), '[]'::jsonb) into r from due d join push_subs s using (user_id, device_id);
  return r;
end $$;
-- Push-Adresse gibt es nicht mehr (Antwort 404/410): Gerät abmelden
create or replace function public.push_gone(p_endpoint text) returns void
language sql security definer set search_path = public as $$
  delete from push_subs where endpoint = p_endpoint;
$$;
revoke execute on function public.push_put(uuid, text, jsonb), public.push_due(), public.push_gone(text) from public, anon, authenticated;
grant execute on function public.push_put(uuid, text, jsonb) to authenticated;
grant execute on function public.push_due(), public.push_gone(text) to service_role;
