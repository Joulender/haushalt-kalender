-- Übersicht „Angemeldete Geräte“ (hk-v68). Jede App-Installation meldet sich mit einer zufälligen Geräte-ID und einem
-- groben Namen („iPhone · Safari“). Keine IP-Adressen, kein Standort. Lässt sich ohne Datenverlust wieder entfernen.
create table if not exists public.devices (
  user_id uuid not null references public.accounts (id) on delete cascade,
  device_id uuid not null,
  gk_device uuid,
  label text not null default '',
  created_at timestamptz not null default now(),
  seen_at timestamptz not null default now(),
  revoked boolean not null default false,
  primary key (user_id, device_id)
);
alter table public.devices enable row level security;
revoke all on public.devices from anon, authenticated;

-- Gerät meldet sich (höchstens einmal pro Stunde). Wurde es abgemeldet, erfährt es das hier und meldet sich selbst ab.
create or replace function public.dev_seen(p_device uuid, p_label text, p_gk uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := me(); r boolean;
begin
  if p_device is null then return jsonb_build_object('error', 'bad'); end if;
  insert into devices (user_id, device_id, gk_device, label) values (uid, p_device, p_gk, left(coalesce(p_label, ''), 60))
    on conflict (user_id, device_id) do update set seen_at = now(),
      label = case when devices.revoked then devices.label else excluded.label end,
      gk_device = coalesce(excluded.gk_device, devices.gk_device)
    returning revoked into r;
  if r then delete from devices where user_id = uid and device_id = p_device; end if;
  -- Höchstens 20 Geräte pro Konto: die am längsten nicht gesehenen fallen aus der Liste
  delete from devices where user_id = uid and device_id in (select device_id from devices where user_id = uid order by seen_at desc offset 20);
  return jsonb_build_object('ok', true, 'revoked', coalesce(r, false));
end $$;

create or replace function public.dev_list() returns jsonb
language sql security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', device_id, 'label', label, 'created_at', created_at, 'seen_at', seen_at) order by seen_at desc), '[]'::jsonb)
  from devices where user_id = me() and not revoked
$$;

-- Ein anderes Gerät abmelden: Es meldet sich beim nächsten Kontakt selbst ab. Seine Gruppenschlüssel werden sofort gelöscht.
create or replace function public.dev_revoke(p_device uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := me(); gk uuid;
begin
  update devices set revoked = true where user_id = uid and device_id = p_device returning gk_device into gk;
  if not found then return jsonb_build_object('error', 'gone'); end if;
  if gk is not null then
    delete from group_keys where user_id = uid and device_id = gk;
    delete from device_keys where user_id = uid and device_id = gk;
  end if;
  return jsonb_build_object('ok', true);
end $$;

revoke execute on function public.dev_seen(uuid, text, uuid), public.dev_list(), public.dev_revoke(uuid) from public, anon;
grant execute on function public.dev_seen(uuid, text, uuid), public.dev_list(), public.dev_revoke(uuid) to authenticated;
