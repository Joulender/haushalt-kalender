-- Migration hk-v64: Ende-zu-Ende-Verschlüsselung für Gruppen.
-- Einmal im SQL Editor ausführen (lässt sich gefahrlos wiederholen). schema.sql enthält dieselben Änderungen.
-- Ohne diese Migration läuft die App weiter wie bisher; der Schalter „Verschlüsseln“ bei Gruppen erscheint dann nicht.

alter table public.groups add column if not exists e2e int not null default 0;

create or replace function public.g_post_put(p_id uuid, p_group uuid, p_day date, p_text text, p_media jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := me(); p group_posts; ids text[]; gone jsonb;
begin
  if not public.g_member(p_group) then return jsonb_build_object('error', 'forbidden'); end if;
  if p_day is null or p_day > current_date + 1 or p_day < date '1900-01-01' then return jsonb_build_object('error', 'day'); end if;
  -- Verschlüsselte Texte (hke1:…) sind länger als der Klartext
  if length(coalesce(p_text, '')) > (case when p_text like 'hke1:%' then 60000 else 20000 end) or jsonb_typeof(coalesce(p_media, '[]'::jsonb)) <> 'array' or jsonb_array_length(coalesce(p_media, '[]'::jsonb)) > 12
    or pg_column_size(coalesce(p_media, '[]'::jsonb)) > 8000 then return jsonb_build_object('error', 'big'); end if;
  -- Verschlüsselte Gruppe: Klartext (z. B. von einer alten App-Version) wird abgelehnt
  if (select e2e from groups where id = p_group) > 0 and coalesce(p_text, '') <> '' and p_text not like 'hke1:%' then return jsonb_build_object('error', 'e2e'); end if;
  select * into p from group_posts where id = p_id for update;
  if p.id is not null and (p.author is distinct from uid or p.group_id <> p_group) then return jsonb_build_object('error', 'forbidden'); end if;
  if p.id is not null and p.deleted then return jsonb_build_object('error', 'gone'); end if;
  select coalesce(array_agg(p_group::text || '/' || (m->>'id')), '{}') into ids from jsonb_array_elements(coalesce(p_media, '[]'::jsonb)) m;
  -- Nur eigene, angemeldete Dateien dieser Gruppe dürfen im Beitrag stehen
  if exists (select 1 from unnest(ids) x where not exists (select 1 from group_files f where f.path = x and f.author = uid and f.group_id = p_group and (f.post_id is null or f.post_id = p_id))) then
    return jsonb_build_object('error', 'media');
  end if;
  if p.id is null then
    insert into group_posts (id, group_id, author, day, text, media) values (p_id, p_group, uid, p_day, coalesce(p_text, ''), coalesce(p_media, '[]'::jsonb));
  else
    update group_posts set day = p_day, text = coalesce(p_text, ''), media = coalesce(p_media, '[]'::jsonb), updated_at = now() where id = p_id;
  end if;
  update group_files set post_id = p_id where path = any(ids);
  select coalesce(jsonb_agg(path), '[]'::jsonb) into gone from group_files where post_id = p_id and not (path = any(ids));
  return jsonb_build_object('ok', true, 'gone', gone);
end $$;

create or replace function public.g_page_put(p_id uuid, p_group uuid, p_title text, p_text text, p_rev bigint) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := me(); p group_pages;
begin
  if not public.g_member(p_group) then return jsonb_build_object('error', 'forbidden'); end if;
  if length(coalesce(p_title, '')) > (case when p_title like 'hke1:%' then 400 else 80 end)
    or length(coalesce(p_text, '')) > (case when p_text like 'hke1:%' then 140000 else 50000 end) then return jsonb_build_object('error', 'big'); end if;
  if (select e2e from groups where id = p_group) > 0 and ((coalesce(p_title, '') <> '' and p_title not like 'hke1:%') or (coalesce(p_text, '') <> '' and p_text not like 'hke1:%')) then
    return jsonb_build_object('error', 'e2e');
  end if;
  select * into p from group_pages where id = p_id for update;
  if p.id is null then
    if (select count(*) from group_pages where group_id = p_group and not deleted) >= 200 then return jsonb_build_object('error', 'many'); end if;
    insert into group_pages (id, group_id, author, title, text, edited_by) values (p_id, p_group, uid, coalesce(p_title, ''), coalesce(p_text, ''), uid);
    return jsonb_build_object('rev', 1);
  end if;
  if p.group_id <> p_group then return jsonb_build_object('error', 'forbidden'); end if;
  if p.deleted then return jsonb_build_object('error', 'gone'); end if;
  if p.rev <> p_rev then return jsonb_build_object('conflict', true, 'rev', p.rev, 'title', p.title, 'text', p.text); end if;
  update group_pages set title = coalesce(p_title, ''), text = coalesce(p_text, ''), rev = p.rev + 1, edited_by = uid, updated_at = now() where id = p_id;
  return jsonb_build_object('rev', p.rev + 1);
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
            'uid', a.id, 'handle', case when m.status = 'accepted' then a.handle else null end, 'name', a.name, 'color', a.color, 'status', o.status, 'joined_at', o.joined_at) order by o.joined_at nulls last, o.invited_at)
          from group_members o join accounts a on a.id = o.user_id where o.group_id = g.id and o.status in ('pending', 'accepted', 'left')), '[]'::jsonb) else '[]'::jsonb end))
      from group_members m join groups g on g.id = m.group_id where m.user_id = uid), '[]'::jsonb),
    'posts', coalesce((select jsonb_agg(jsonb_build_object(
        'id', p.id, 'group', p.group_id, 'author', p.author, 'author_name', (select a.name from accounts a where a.id = p.author),
        'author_color', (select a.color from accounts a where a.id = p.author),
        'day', p.day, 'text', p.text, 'media', p.media, 'deleted', p.deleted, 'created_at', p.created_at, 'updated_at', p.updated_at,
        'reactions', coalesce((select jsonb_object_agg(e.emoji, e.who) from (select r.emoji, jsonb_agg(r.user_id order by r.created_at) who from group_reactions r where r.post_id = p.id group by r.emoji) e), '{}'::jsonb)))
      from group_posts p where p.group_id = any(acc) and (p.updated_at > since or not (p.group_id = any(known)))
        and not (p.deleted and not (p.group_id = any(known)))), '[]'::jsonb),
    'pages', coalesce((select jsonb_agg(jsonb_build_object(
        'id', p.id, 'group', p.group_id, 'author', p.author, 'title', p.title, 'text', p.text, 'rev', p.rev, 'deleted', p.deleted,
        'edited_by', p.edited_by, 'created_at', p.created_at, 'updated_at', p.updated_at))
      from group_pages p where p.group_id = any(acc) and (p.updated_at > since or not (p.group_id = any(known)))
        and not (p.deleted and not (p.group_id = any(known)))), '[]'::jsonb)
  );
end $$;

/* ---------- Gruppen: Ende-zu-Ende-Verschlüsselung (hk-v64) ---------- */
-- Jedes Gerät hat ein eigenes Schlüsselpaar (ECDH P-256). Hier liegt nur der öffentliche Teil.
-- Der Gruppenschlüssel wird auf einem Gerät erzeugt und für jedes Gerät der Mitglieder einzeln verpackt (group_keys).
-- Der Server sieht nie einen Gruppenschlüssel, nur verpackte Kopien. Wird jemand entfernt, erzeugt der Ersteller eine neue Version.
create table if not exists public.device_keys (
  user_id uuid not null references public.accounts (id) on delete cascade,
  device_id uuid not null,
  pub jsonb not null,
  created_at timestamptz not null default now(),
  seen_at timestamptz not null default now(),
  primary key (user_id, device_id)
);
create table if not exists public.group_keys (
  group_id uuid not null references public.groups on delete cascade,
  ver int not null,
  user_id uuid not null references public.accounts (id) on delete cascade,
  device_id uuid not null,
  wrapped text not null,
  by_pub jsonb not null,
  created_at timestamptz not null default now(),
  primary key (group_id, ver, user_id, device_id)
);
alter table public.device_keys enable row level security;
alter table public.group_keys enable row level security;
revoke all on public.device_keys, public.group_keys from anon, authenticated;

-- Gerät anmelden (oder als benutzt markieren). Der Schlüssel eines Geräts lässt sich nicht austauschen. Höchstens 8 Geräte pro Konto.
create or replace function public.dk_put(p_device uuid, p_pub jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := me();
begin
  if p_device is null or jsonb_typeof(p_pub) <> 'object' or length(p_pub::text) > 400 or p_pub->>'kty' <> 'EC' or p_pub->>'crv' <> 'P-256'
    or p_pub ? 'd' then return jsonb_build_object('error', 'bad'); end if;
  insert into device_keys (user_id, device_id, pub) values (uid, p_device, p_pub)
    on conflict (user_id, device_id) do update set seen_at = now() where device_keys.pub = excluded.pub;
  if not exists (select 1 from device_keys where user_id = uid and device_id = p_device and pub = p_pub) then return jsonb_build_object('error', 'taken'); end if;
  delete from device_keys where user_id = uid and device_id in (select device_id from device_keys where user_id = uid order by seen_at desc offset 8);
  return jsonb_build_object('ok', true);
end $$;

-- Gerät abmelden (beim Abmelden in der App): verpackte Schlüssel für dieses Gerät verschwinden mit
create or replace function public.dk_drop(p_device uuid) returns void
language sql security definer set search_path = public as $$
  delete from group_keys where user_id = public.me() and device_id = p_device;
  delete from device_keys where user_id = public.me() and device_id = p_device;
$$;

-- Schlüssel für dieses Gerät, und welche Geräte in welcher Gruppe noch einen Schlüssel brauchen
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
            'vers', coalesce((select jsonb_agg(k.ver) from group_keys k where k.group_id = g.id and k.user_id = d.user_id and k.device_id = d.device_id), '[]'::jsonb)))
          from device_keys d join group_members o on o.user_id = d.user_id and o.group_id = g.id and o.status = 'accepted'), '[]'::jsonb),
        -- Jemand mit dem aktuellen Schlüssel ist nicht mehr dabei: der Ersteller soll eine neue Version erzeugen
        'stale', exists (select 1 from group_keys k where k.group_id = g.id and k.ver = g.e2e
          and not exists (select 1 from group_members o where o.group_id = g.id and o.user_id = k.user_id and o.status = 'accepted'))))
      from groups g where g.id = any(acc)), '[]'::jsonb)
  );
end $$;

-- Verpackte Schlüssel ablegen. p_new: neue Version (einschalten oder nach dem Entfernen erneuern), nur der Ersteller.
-- Sonst nur für eine vorhandene Version und nur für Geräte von Mitgliedern.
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
        where d.user_id::text = r->>'user' and d.device_id::text = r->>'device') then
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

revoke execute on function public.dk_put(uuid, jsonb), public.dk_drop(uuid), public.g_keys(uuid), public.g_key_put(uuid, int, boolean, uuid, jsonb) from public, anon;
grant execute on function public.dk_put(uuid, jsonb), public.dk_drop(uuid), public.g_keys(uuid), public.g_key_put(uuid, int, boolean, uuid, jsonb) to authenticated;
