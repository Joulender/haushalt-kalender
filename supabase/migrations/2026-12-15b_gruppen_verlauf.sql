-- hk-v69: Neue Gruppenmitglieder und ältere Beiträge (an/aus pro Mitglied)
-- Nach 2026-12-15_gruppen_e2e.sql einspielen. Kann mehrfach laufen.
alter table public.group_members add column if not exists history boolean not null default true;
alter table public.group_members add column if not exists key_from int not null default 1;

create or replace function public.g_respond(p_group uuid, p_accept boolean) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := me();
begin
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

create or replace function public.g_sync(p_since timestamptz, p_known uuid[]) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := me(); t timestamptz := now(); since timestamptz := coalesce(p_since, '-infinity'::timestamptz) - interval '10 seconds';
  known uuid[] := coalesce(p_known, '{}'); acc uuid[];
begin
  -- Gruppen ohne Ersteller (Konto gelöscht) bekommen einen neuen
  perform public.g_fix_owner(g.id) from groups g join group_members m on m.group_id = g.id and m.user_id = uid
    where not g.deleted and (g.owner is null or not exists (select 1 from group_members o where o.group_id = g.id and o.user_id = g.owner and o.status = 'accepted'));
  select coalesce(array_agg(m.group_id), '{}') into acc from group_members m join groups g on g.id = m.group_id
    where m.user_id = uid and m.status = 'accepted' and not g.deleted;
  return jsonb_build_object(
    'now', t,
    'groups', coalesce((select jsonb_agg(jsonb_build_object(
        'id', g.id, 'name', case when m.status in ('pending', 'accepted') and not g.deleted then g.name else '' end,
        'color', g.color, 'emoji', g.emoji, 'owner', g.owner, 'deleted', g.deleted, 'status', m.status, 'e2e', g.e2e, 'invited_at', m.invited_at,
        'created_at', g.created_at, 'updated_at', g.updated_at,
        'owner_name', (select a.name from accounts a where a.id = g.owner),
        'used', case when m.status = 'accepted' then public.g_used(g.id) else 0 end,
        'members', case when m.status in ('pending', 'accepted') and not g.deleted then coalesce((select jsonb_agg(jsonb_build_object(
            'uid', a.id, 'handle', case when m.status = 'accepted' then a.handle else null end, 'name', a.name, 'color', a.color, 'status', o.status, 'joined_at', o.joined_at, 'history', o.history) order by o.joined_at nulls last, o.invited_at)
          from group_members o join accounts a on a.id = o.user_id where o.group_id = g.id and o.status in ('pending', 'accepted', 'left')), '[]'::jsonb) else '[]'::jsonb end))
      from group_members m join groups g on g.id = m.group_id where m.user_id = uid), '[]'::jsonb),
    'posts', coalesce((select jsonb_agg(jsonb_build_object(
        'id', p.id, 'group', p.group_id, 'author', p.author, 'author_name', (select a.name from accounts a where a.id = p.author),
        'author_color', (select a.color from accounts a where a.id = p.author),
        'day', p.day, 'text', p.text, 'media', p.media, 'deleted', p.deleted, 'created_at', p.created_at, 'updated_at', p.updated_at,
        'reactions', coalesce((select jsonb_object_agg(e.emoji, e.who) from (select r.emoji, jsonb_agg(r.user_id order by r.created_at) who from group_reactions r where r.post_id = p.id group by r.emoji) e), '{}'::jsonb)))
      from group_posts p where p.group_id = any(acc) and (p.updated_at > since or not (p.group_id = any(known)))
        and not (p.deleted and not (p.group_id = any(known)))
        -- Ohne ältere Beiträge: nur, was seit dem Beitritt geschrieben wurde
        and exists (select 1 from group_members mm where mm.group_id = p.group_id and mm.user_id = uid
          and (mm.history or p.author = uid or p.created_at >= coalesce(mm.joined_at, '-infinity'::timestamptz)))), '[]'::jsonb),
    'pages', coalesce((select jsonb_agg(jsonb_build_object(
        'id', p.id, 'group', p.group_id, 'author', p.author, 'title', p.title, 'text', p.text, 'rev', p.rev, 'deleted', p.deleted,
        'edited_by', p.edited_by, 'created_at', p.created_at, 'updated_at', p.updated_at))
      from group_pages p where p.group_id = any(acc) and (p.updated_at > since or not (p.group_id = any(known)))
        and not (p.deleted and not (p.group_id = any(known)))), '[]'::jsonb)
  );
end $$;

create or replace function public.g_can_read(p_name text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from group_members m join groups g on g.id = m.group_id
    where m.group_id::text = split_part(p_name, '/', 1) and m.user_id = auth.uid() and m.status = 'accepted' and not g.deleted
      and (m.history or not exists (select 1 from group_files f join group_posts p on p.id = f.post_id
        where f.path = p_name and p.created_at < coalesce(m.joined_at, '-infinity'::timestamptz) and p.author is distinct from auth.uid())))
$$;

create or replace function public.g_keys(p_device uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := me(); acc uuid[];
begin
  update device_keys set seen_at = now() where user_id = uid and device_id = p_device;
  select coalesce(array_agg(m.group_id), '{}') into acc from group_members m join groups g on g.id = m.group_id
    where m.user_id = uid and m.status = 'accepted' and not g.deleted;
  return jsonb_build_object(
    'mine', coalesce((select jsonb_agg(jsonb_build_object('group', k.group_id, 'ver', k.ver, 'wrapped', k.wrapped, 'by_pub', k.by_pub))
      from group_keys k where k.user_id = uid and k.device_id = p_device and k.group_id = any(acc)), '[]'::jsonb),
    'groups', coalesce((select jsonb_agg(jsonb_build_object('id', g.id, 'ver', g.e2e,
        'devices', coalesce((select jsonb_agg(jsonb_build_object('user', d.user_id, 'device', d.device_id, 'pub', d.pub,
            'from', o.key_from,
            'vers', coalesce((select jsonb_agg(k.ver) from group_keys k where k.group_id = g.id and k.user_id = d.user_id and k.device_id = d.device_id), '[]'::jsonb)))
          from device_keys d join group_members o on o.user_id = d.user_id and o.group_id = g.id and o.status = 'accepted'), '[]'::jsonb),
        -- Jemand mit dem aktuellen Schlüssel ist nicht mehr dabei: der Ersteller soll eine neue Version erzeugen
        'stale', exists (select 1 from group_keys k where k.group_id = g.id and k.ver = g.e2e
          and not exists (select 1 from group_members o where o.group_id = g.id and o.user_id = k.user_id and o.status = 'accepted'))
          -- oder ein neues Mitglied ohne ältere Beiträge wartet auf den nächsten Schlüssel
          or (g.e2e > 0 and exists (select 1 from group_members o where o.group_id = g.id and o.status = 'accepted' and o.key_from > g.e2e))))
      from groups g where g.id = any(acc)), '[]'::jsonb)
  );
end $$;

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

create or replace function public.g_member_history(p_group uuid, p_user uuid, p_on boolean) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := me(); v int;
begin
  select e2e into v from groups where id = p_group and owner = uid and not deleted;
  if v is null or p_user = uid then return jsonb_build_object('error', 'forbidden'); end if;
  update group_members set history = coalesce(p_on, true),
    key_from = case when coalesce(p_on, true) then 1 when status = 'accepted' then greatest(key_from, v) else key_from end, updated_at = now()
  where group_id = p_group and user_id = p_user and status in ('pending', 'accepted');
  if not found then return jsonb_build_object('error', 'gone'); end if;
  update groups set updated_at = now() where id = p_group;
  return jsonb_build_object('ok', true);
end $$;

revoke execute on function public.g_member_history(uuid, uuid, boolean) from public, anon;
grant execute on function public.g_member_history(uuid, uuid, boolean) to authenticated;
