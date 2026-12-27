-- hk-v74: Sicherheit. Nach allen Dateien vom 15.12. einspielen. Mehrfaches Einspielen schadet nicht.
-- 1. Abgemeldete Geräte verlieren den Zugriff sofort (die Sitzung wird auf dem Server beendet und bei jeder Anfrage geprüft)
-- 2. Push nur an bekannte Push-Dienste
-- 3. Sperren gilt auch für Gruppen-Einladungen
-- 4. Ändern der öffentlichen ID zählt als Suche (sonst ließen sich IDs unbegrenzt durchprobieren)
-- 5. Speicher nur für echte Konten, Obergrenzen für Gruppenbeiträge und Seiten, Zurückholen nur kurz nach dem Entfernen
-- 6. Neu: Speicher pro Person in Gruppen, und der Ersteller darf Fotos und Sprachmemos anderer entfernen

/* ---------- 1. Sitzungen ---------- */
-- Gibt es die Sitzung dieser Anmeldung noch? Ein Zugangs-Token gilt sonst bis zu einer Stunde weiter, auch nach dem Abmelden.
create or replace function public.session_ok() returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce(auth.jwt()->>'session_id', '') = ''
    or exists (select 1 from auth.sessions s where s.id::text = auth.jwt()->>'session_id' and s.user_id = auth.uid())
$$;
revoke execute on function public.session_ok() from public, anon;
grant execute on function public.session_ok() to authenticated;

create or replace function public.me() returns uuid language plpgsql stable security definer set search_path = '' as $$
begin
  if auth.uid() is null or not public.session_ok() then raise exception 'not signed in' using errcode = '28000'; end if;
  return auth.uid();
end $$;

create or replace function public.g_member(p_group uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.session_ok() and exists (select 1 from group_members m join groups g on g.id = m.group_id
    where m.group_id = p_group and m.user_id = auth.uid() and m.status = 'accepted' and not g.deleted)
$$;

-- Dateien: dieselbe Prüfung
drop policy if exists "media own select" on storage.objects;
drop policy if exists "media own update" on storage.objects;
drop policy if exists "media own delete" on storage.objects;
create policy "media own select" on storage.objects for select to authenticated using (bucket_id = 'media' and (storage.foldername(name))[1] = auth.uid()::text and (select public.session_ok()));
create policy "media own update" on storage.objects for update to authenticated using (bucket_id = 'media' and (storage.foldername(name))[1] = auth.uid()::text and (select public.session_ok()));
create policy "media own delete" on storage.objects for delete to authenticated using (bucket_id = 'media' and (storage.foldername(name))[1] = auth.uid()::text and (select public.session_ok()));
drop policy if exists "gmedia select" on storage.objects;
drop policy if exists "gmedia insert" on storage.objects;
drop policy if exists "gmedia update" on storage.objects;
drop policy if exists "gmedia delete" on storage.objects;
create policy "gmedia select" on storage.objects for select to authenticated using (bucket_id = 'gmedia' and (select public.session_ok()) and public.g_can_read(name));
create policy "gmedia insert" on storage.objects for insert to authenticated with check (bucket_id = 'gmedia' and (select public.session_ok()) and public.g_can_write(name));
create policy "gmedia update" on storage.objects for update to authenticated using (bucket_id = 'gmedia' and (select public.session_ok()) and public.g_can_write(name));
create policy "gmedia delete" on storage.objects for delete to authenticated using (bucket_id = 'gmedia' and (select public.session_ok()) and public.g_can_delete(name));

alter table public.devices add column if not exists session_id uuid;
alter table public.devices add column if not exists revoked_at timestamptz;

-- Gerät meldet sich und merkt sich seine Sitzung. Wurde es abgemeldet, als die Sitzung noch nicht bekannt war, endet sie jetzt.
create or replace function public.dev_seen(p_device uuid, p_label text, p_gk uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := me(); r boolean; sid uuid := nullif(auth.jwt()->>'session_id', '')::uuid;
begin
  if p_device is null then return jsonb_build_object('error', 'bad'); end if;
  -- Nach dem Abmelden neu mit der PIN angemeldet: Das Gerät darf wieder
  update devices set revoked = false, revoked_at = null where user_id = uid and device_id = p_device and revoked
    and exists (select 1 from auth.sessions s where s.id = sid and s.created_at > devices.revoked_at);
  insert into devices (user_id, device_id, gk_device, label, session_id) values (uid, p_device, p_gk, left(coalesce(p_label, ''), 60), sid)
    on conflict (user_id, device_id) do update set seen_at = now(),
      label = case when devices.revoked then devices.label else excluded.label end,
      gk_device = coalesce(excluded.gk_device, devices.gk_device),
      session_id = excluded.session_id
    returning revoked into r;
  if r then
    delete from devices where user_id = uid and device_id = p_device;
    if sid is not null then delete from auth.sessions where id = sid and user_id = uid; end if;
  end if;
  -- Höchstens 20 Geräte pro Konto: die am längsten nicht gesehenen fallen aus der Liste
  delete from devices where user_id = uid and device_id in (select device_id from devices where user_id = uid order by seen_at desc offset 20);
  return jsonb_build_object('ok', true, 'revoked', coalesce(r, false));
end $$;

-- Ein anderes Gerät abmelden: Seine Sitzung und seine Gruppenschlüssel sind sofort weg. Ist die Sitzung noch nicht bekannt
-- (z. B. nach einer neuen PIN noch nicht gemeldet), endet sie beim nächsten Kontakt (dev_seen).
create or replace function public.dev_revoke(p_device uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := me(); d devices; ended boolean := false;
begin
  select * into d from devices where user_id = uid and device_id = p_device for update;
  if d.device_id is null then return jsonb_build_object('error', 'gone'); end if;
  delete from auth.sessions where id = d.session_id and user_id = uid;
  ended := found;
  if ended then
    delete from devices where user_id = uid and device_id = p_device;
  else
    update devices set revoked = true, revoked_at = now() where user_id = uid and device_id = p_device;
  end if;
  if d.gk_device is not null then
    delete from group_keys where user_id = uid and device_id = d.gk_device;
    delete from device_keys where user_id = uid and device_id = d.gk_device;
  end if;
  return jsonb_build_object('ok', true, 'now', ended);
end $$;

/* ---------- 2. Push nur an bekannte Push-Dienste ---------- */
-- Sonst könnte jemand eine beliebige Adresse eintragen, und unser Server würde sie jede Minute aufrufen
create or replace function public.push_host_ok(p_endpoint text) returns boolean
language sql immutable set search_path = '' as $$
  select coalesce(p_endpoint ~ '^https://(fcm\.googleapis\.com|android\.googleapis\.com|jmt17\.google\.com|([a-z0-9-]+\.)+push\.apple\.com|([a-z0-9-]+\.)+push\.services\.mozilla\.com|([a-z0-9-]+\.)+notify\.windows\.com)/[^[:space:]]*$', false)
$$;
revoke execute on function public.push_host_ok(text) from public, anon, authenticated;

create or replace function public.push_put(p_device uuid, p_endpoint text, p_times jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := me();
begin
  if p_device is null then return jsonb_build_object('error', 'bad'); end if;
  if p_endpoint is null then
    delete from push_subs where user_id = uid and device_id = p_device;
    return jsonb_build_object('ok', true);
  end if;
  if not public.push_host_ok(p_endpoint) or length(p_endpoint) > 1000 or coalesce(jsonb_typeof(p_times), '') <> 'array' or jsonb_array_length(p_times) > 200 then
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
delete from public.push_subs where not public.push_host_ok(endpoint);

/* ---------- 3. Sperren gilt auch für Gruppen-Einladungen ---------- */
-- Offene Einladungen in beide Richtungen verschwinden. Gruppen, in denen beide schon Mitglied sind, bleiben.
create or replace function public.block_user(p_user uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := me();
begin
  if p_user is null or p_user = uid or not exists (select 1 from accounts where id = p_user) then return jsonb_build_object('error', 'not_found'); end if;
  insert into blocks (blocker, blocked) values (uid, p_user) on conflict do nothing;
  update share_members set status = case when status = 'accepted' then 'left' else 'declined' end, responded_at = now()
  where user_id = uid and status in ('pending', 'accepted') and share_id in (select id from shares where owner = p_user);
  delete from share_members where user_id = p_user and share_id in (select id from shares where owner = uid);
  with m as (
    update group_members set status = case when user_id = uid then 'declined' else 'removed' end, updated_at = now()
    where status = 'pending' and ((user_id = uid and group_id in (select id from groups where owner = p_user))
      or (user_id = p_user and group_id in (select id from groups where owner = uid)))
    returning group_id)
  update groups set updated_at = now() where id in (select group_id from m);
  return jsonb_build_object('ok', true);
end $$;

/* ---------- 4. Öffentliche ID ändern ---------- */
create or replace function public.set_handle(p_handle text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := me();
begin
  if not handle_ok(p_handle) then return jsonb_build_object('error', 'invalid'); end if;
  if exists (select 1 from accounts where id = uid and handle = p_handle) then return jsonb_build_object('ok', true, 'handle', p_handle); end if;
  -- Außerhalb des inneren Blocks, damit der Zähler auch bei „vergeben“ stehen bleibt
  if not public.lookup_tick() then return jsonb_build_object('error', 'rate'); end if;
  begin
    update accounts set handle = p_handle where id = uid;
  exception when unique_violation then
    return jsonb_build_object('error', 'taken');
  end;
  return jsonb_build_object('ok', true, 'handle', p_handle);
end $$;

/* ---------- 5. Obergrenzen ---------- */
create or replace function public.media_room() returns boolean
language sql stable security definer set search_path = '' as $$
  select public.session_ok() and exists (select 1 from public.accounts a where a.id = auth.uid())
    and count(*) < 5000 and coalesce(sum((o.metadata->>'size')::bigint), 0) < 524288000
  from storage.objects o where o.bucket_id = 'media' and (storage.foldername(o.name))[1] = auth.uid()::text
$$;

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
    -- Höchstens 20.000 Beiträge pro Gruppe (gelöschte zählen mit)
    if (select count(*) from group_posts where group_id = p_group) >= 20000 then return jsonb_build_object('error', 'many'); end if;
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
    -- Höchstens 200 Seiten, mit gelöschten zusammen 1000
    if (select count(*) filter (where not deleted) >= 200 or count(*) >= 1000 from group_pages where group_id = p_group) then return jsonb_build_object('error', 'many'); end if;
    insert into group_pages (id, group_id, author, title, text, edited_by) values (p_id, p_group, uid, coalesce(p_title, ''), coalesce(p_text, ''), uid);
    return jsonb_build_object('rev', 1);
  end if;
  if p.group_id <> p_group then return jsonb_build_object('error', 'forbidden'); end if;
  if p.deleted then return jsonb_build_object('error', 'gone'); end if;
  if p.rev <> p_rev then return jsonb_build_object('conflict', true, 'rev', p.rev, 'title', p.title, 'text', p.text); end if;
  update group_pages set title = coalesce(p_title, ''), text = coalesce(p_text, ''), rev = p.rev + 1, edited_by = uid, updated_at = now() where id = p_id;
  return jsonb_build_object('rev', p.rev + 1);
end $$;

-- Zurückholen geht nur kurz nach dem Entfernen, danach braucht es eine neue Einladung
create or replace function public.g_remove(p_group uuid, p_user uuid, p_undo boolean) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := me();
begin
  if p_user = uid or not exists (select 1 from groups where id = p_group and owner = uid and not deleted) then return jsonb_build_object('error', 'forbidden'); end if;
  if coalesce(p_undo, false) then
    update group_members set status = case when joined_at is null then 'pending' else 'accepted' end, updated_at = now()
    where group_id = p_group and user_id = p_user and status = 'removed' and updated_at > now() - interval '15 minutes'
      and not exists (select 1 from blocks where (blocker = p_user and blocked = uid) or (blocker = uid and blocked = p_user));
    if not found then return jsonb_build_object('error', 'gone'); end if;
  else
    update group_members set status = 'removed', updated_at = now()
    where group_id = p_group and user_id = p_user and status in ('pending', 'accepted');
  end if;
  update groups set updated_at = now() where id = p_group;
  return jsonb_build_object('ok', true);
end $$;

/* ---------- 6. Speicher pro Person ---------- */
-- Fehler behoben: Wer beim Bearbeiten ein Foto aus einem Beitrag nahm, bekam den Platz nie zurück, weil die Datei angemeldet blieb
create or replace function public.g_files_gone(p_group uuid, p_paths text[]) returns void
language sql security definer set search_path = public as $$
  delete from group_files f where f.group_id = p_group and f.path = any(p_paths)
    -- Nur wer zur Gruppe gehört oder gehört hat (auch nach Verlassen oder Löschen der Gruppe), nicht Fremde
    and exists (select 1 from group_members m where m.group_id = p_group and m.user_id = me())
    and not exists (select 1 from storage.objects o where o.bucket_id = 'gmedia' and o.name = f.path)
    and (f.post_id is null or exists (select 1 from groups g where g.id = p_group and g.deleted)
      or not exists (select 1 from group_posts p where p.id = f.post_id and not p.deleted
        and p.media @> jsonb_build_array(jsonb_build_object('id', split_part(f.path, '/', 2)))))
$$;

-- Wer belegt wie viel? uid null: Dateien von gelöschten Konten
create or replace function public.g_storage(p_group uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  perform me();
  if not public.g_member(p_group) then return jsonb_build_object('error', 'forbidden'); end if;
  return jsonb_build_object('max', 209715200, 'people', coalesce((select jsonb_agg(jsonb_build_object('uid', x.author, 'bytes', x.b, 'files', x.n) order by x.b desc) from (
    select f.author, count(*) n, sum(greatest(f.bytes, coalesce((select (o.metadata->>'size')::bigint from storage.objects o where o.bucket_id = 'gmedia' and o.name = f.path limit 1), 0)))::bigint b
    from group_files f where f.group_id = p_group group by f.author) x), '[]'::jsonb));
end $$;

-- Ein Foto oder Sprachmemo aus einem Beitrag nehmen: der Ersteller der Gruppe (auch bei anderen) oder wer den Beitrag geschrieben hat.
-- Text und Reaktionen bleiben. Ist danach nichts mehr übrig, verschwindet der Beitrag. Gibt die Datei zurück, die die App löscht.
create or replace function public.g_media_remove(p_post uuid, p_media text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := me(); p group_posts; rest jsonb; pth text;
begin
  select * into p from group_posts where id = p_post and not deleted for update;
  if p.id is null or not public.g_member(p.group_id)
    or not (p.author = uid or exists (select 1 from groups where id = p.group_id and owner = uid)) then return jsonb_build_object('error', 'forbidden'); end if;
  if not exists (select 1 from jsonb_array_elements(p.media) m where m->>'id' = p_media) then return jsonb_build_object('error', 'gone'); end if;
  select coalesce(jsonb_agg(m order by i), '[]'::jsonb) into rest from jsonb_array_elements(p.media) with ordinality x(m, i) where m->>'id' <> p_media;
  pth := p.group_id::text || '/' || p_media;
  if rest = '[]'::jsonb and p.text = '' then
    update group_posts set deleted = true, media = rest, updated_at = now() where id = p.id;
    delete from group_reactions where post_id = p.id;
  else
    update group_posts set media = rest, updated_at = now() where id = p.id;
  end if;
  return jsonb_build_object('ok', true, 'paths', jsonb_build_array(pth));
end $$;
revoke execute on function public.g_storage(uuid), public.g_media_remove(uuid, text) from public, anon;
grant execute on function public.g_storage(uuid), public.g_media_remove(uuid, text) to authenticated;
