-- Sicherheit 2026-12-29. Mehrfach ausführbar. Nach allen bisherigen Migrationen einspielen.

-- 1. Nur echte P-256-Schlüssel annehmen (fehlende Felder ergaben NULL und rutschten durch)
create or replace function public.dk_put(p_device uuid, p_pub jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := me();
begin
  if p_device is null or jsonb_typeof(p_pub) <> 'object' or length(p_pub::text) > 400 or (p_pub->>'kty') is distinct from 'EC' or (p_pub->>'crv') is distinct from 'P-256'
    or coalesce(p_pub->>'x', '') !~ '^[A-Za-z0-9_-]{43}$' or coalesce(p_pub->>'y', '') !~ '^[A-Za-z0-9_-]{43}$' or p_pub ? 'd' then return jsonb_build_object('error', 'bad'); end if;
  insert into device_keys (user_id, device_id, pub) values (uid, p_device, p_pub)
    on conflict (user_id, device_id) do update set seen_at = now() where device_keys.pub = excluded.pub;
  if not exists (select 1 from device_keys where user_id = uid and device_id = p_device and pub = p_pub) then return jsonb_build_object('error', 'taken'); end if;
  delete from device_keys where user_id = uid and device_id in (select device_id from device_keys where user_id = uid order by seen_at desc offset 8);
  return jsonb_build_object('ok', true);
end $$;
delete from public.device_keys where (pub->>'kty') is distinct from 'EC' or (pub->>'crv') is distinct from 'P-256'
  or coalesce(pub->>'x', '') !~ '^[A-Za-z0-9_-]{43}$' or coalesce(pub->>'y', '') !~ '^[A-Za-z0-9_-]{43}$';

-- 2. Schlüssel verteilt nur, wer für diese Version selbst einen hat; einen unbrauchbaren kann das Gerät wegwerfen
create or replace function public.g_key_put(p_group uuid, p_ver int, p_new boolean, p_by uuid, p_rows jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := me(); g groups; r jsonb; bp jsonb; n int := 0;
begin
  if not public.g_member(p_group) then return jsonb_build_object('error', 'forbidden'); end if;
  select * into g from groups where id = p_group for update;
  if p_new then
    if g.owner is distinct from uid then return jsonb_build_object('error', 'owner'); end if;
    if p_ver <> g.e2e + 1 then return jsonb_build_object('error', 'race', 'ver', g.e2e); end if;
  elsif p_ver < 1 or p_ver > g.e2e then return jsonb_build_object('error', 'ver', 'ver', g.e2e); end if;
  select pub into bp from device_keys where user_id = uid and device_id = p_by;
  if bp is null then return jsonb_build_object('error', 'device'); end if;
  if not coalesce(p_new, false) and not exists (select 1 from group_keys where group_id = p_group and ver = p_ver and user_id = uid and device_id = p_by) then
    return jsonb_build_object('error', 'nokey');
  end if;
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 100 then return jsonb_build_object('error', 'bad'); end if;
  for r in select * from jsonb_array_elements(p_rows) loop
    if length(coalesce(r->>'wrapped', '')) between 20 and 300 and exists (select 1 from device_keys d join group_members o on o.user_id = d.user_id and o.group_id = p_group and o.status = 'accepted'
        where d.user_id::text = r->>'user' and d.device_id::text = r->>'device' and p_ver >= o.key_from) then
      insert into group_keys (group_id, ver, user_id, device_id, wrapped, by_pub)
        values (p_group, p_ver, (r->>'user')::uuid, (r->>'device')::uuid, r->>'wrapped', bp) on conflict do nothing;
      n := n + 1;
    end if;
  end loop;
  if p_new then
    if not exists (select 1 from group_keys where group_id = p_group and ver = p_ver and user_id = uid and device_id = p_by) then
      raise exception 'own key missing';
    end if;
    update groups set e2e = p_ver, updated_at = now() where id = p_group;
  end if;
  return jsonb_build_object('ok', true, 'n', n);
end $$;
create or replace function public.g_key_drop(p_group uuid, p_ver int, p_device uuid) returns void
language sql security definer set search_path = public as $$
  delete from group_keys where group_id = p_group and ver = p_ver and user_id = public.me() and device_id = p_device
$$;
revoke execute on function public.g_key_drop(uuid, int, uuid) from public, anon;
grant execute on function public.g_key_drop(uuid, int, uuid) to authenticated;

-- 3. Speichergrenzen auch beim Hochladen und Überschreiben prüfen (angemeldete Größe kann gelogen sein)
create or replace function public.g_can_write(p_name text) returns boolean
language sql stable security definer set search_path = public as $$
  select public.g_can_read(p_name) and exists (select 1 from group_files f where f.path = p_name and f.author = auth.uid()
    and public.g_used(f.group_id) <= 209715200)
$$;
drop policy if exists "media own update" on storage.objects;
create policy "media own update" on storage.objects for update to authenticated
  using (bucket_id = 'media' and (storage.foldername(name))[1] = auth.uid()::text and (select public.session_ok()))
  with check (bucket_id = 'media' and (storage.foldername(name))[1] = auth.uid()::text and public.media_room());

-- 4. Höchstens 10 Personen auch bei gleichzeitigen Anfragen
create or replace function public.g_invite(p_group uuid, p_user uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare a accounts; uid uuid := me();
begin
  if not exists (select 1 from groups where id = p_group and owner = uid and not deleted) then return jsonb_build_object('error', 'forbidden'); end if;
  select * into a from accounts where id = p_user;
  if a.id is null or exists (select 1 from blocks where blocker = a.id and blocked = uid) then return jsonb_build_object('error', 'not_found'); end if;
  if a.id = uid then return jsonb_build_object('error', 'self'); end if;
  if exists (select 1 from blocks where blocker = uid and blocked = a.id) then return jsonb_build_object('error', 'blocked', 'name', a.name); end if;
  if exists (select 1 from group_members where group_id = p_group and user_id = a.id and status in ('pending', 'accepted')) then return jsonb_build_object('ok', true, 'name', a.name); end if;
  perform pg_advisory_xact_lock(hashtext(p_group::text));
  if (select count(*) from group_members where group_id = p_group and status in ('pending', 'accepted')) >= 10 then return jsonb_build_object('error', 'full'); end if;
  if not public.invite_tick() then return jsonb_build_object('error', 'rate'); end if;
  insert into group_members (group_id, user_id) values (p_group, a.id)
  on conflict (group_id, user_id) do update set status = 'pending', invited_at = now(), joined_at = null, updated_at = now();
  update groups set updated_at = now() where id = p_group;
  return jsonb_build_object('ok', true, 'name', a.name);
end $$;
create or replace function public.g_respond(p_group uuid, p_accept boolean) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := me();
begin
  perform pg_advisory_xact_lock(hashtext(p_group::text));
  if p_accept and (select count(*) from group_members where group_id = p_group and status = 'accepted') >= 10 then return jsonb_build_object('error', 'full'); end if;
  update group_members set status = case when p_accept is null then 'pending' when p_accept then 'accepted' else 'declined' end,
    joined_at = case when p_accept then now() else null end, updated_at = now(),
    -- Ohne ältere Beiträge: erst der nächste Gruppenschlüssel (der Ersteller erneuert ihn, siehe g_keys „stale“)
    key_from = case when not p_accept or p_accept is null then key_from when history then 1
      else (select case when g.e2e > 0 then g.e2e + 1 else 1 end from groups g where g.id = p_group) end
  where group_id = p_group and user_id = uid and not (p_accept is not null and status <> 'pending')
    and (p_accept is not null or (status in ('accepted', 'declined') and updated_at > now() - interval '15 minutes'))
    and exists (select 1 from groups where id = p_group and not deleted);
  if not found then return jsonb_build_object('error', 'gone'); end if;
  update groups set updated_at = now() where id = p_group;
  return jsonb_build_object('ok', true);
end $$;

-- 5. Sperren gilt auch für „Rückgängig“ nach dem Austreten
create or replace function public.g_rejoin(p_group uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  update group_members set status = 'accepted', joined_at = coalesce(joined_at, now()), updated_at = now()
  where group_id = p_group and user_id = me() and status = 'left' and updated_at > now() - interval '15 minutes' and exists (select 1 from groups where id = p_group and not deleted)
    and not exists (select 1 from groups g join blocks b on (b.blocker = g.owner and b.blocked = group_members.user_id) or (b.blocked = g.owner and b.blocker = group_members.user_id) where g.id = p_group);
  if not found then return jsonb_build_object('error', 'gone'); end if;
  update groups set updated_at = now() where id = p_group;
  return jsonb_build_object('ok', true);
end $$;
