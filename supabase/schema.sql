-- Haushalt-Kalender: Datenbank für Konten, Synchronisierung und geteilte Termine.
-- Einmal komplett im Supabase SQL-Editor ausführen. Lässt sich gefahrlos erneut ausführen.
--
-- Kein Zugriff direkt auf die Tabellen: Die App spricht nur über die Funktionen unten mit der Datenbank.
-- Jede Funktion prüft selbst, wer angemeldet ist (auth.uid()), und gibt nur dessen Daten heraus.

create table if not exists public.accounts (
  id uuid primary key references auth.users on delete cascade,
  handle text not null,
  name text not null default '',
  color text not null default '',
  created_at timestamptz not null default now()
);
create unique index if not exists accounts_handle on public.accounts (lower(handle));
-- Wann die PIN zuletzt geändert wurde: Andere Geräte fragen dann einmal nach der neuen PIN
alter table public.accounts add column if not exists pin_at timestamptz;

create table if not exists public.pin_attempts (
  id uuid primary key references public.accounts on delete cascade,
  fails int not null default 0,
  locked_until timestamptz
);

create table if not exists public.docs (
  id uuid primary key references public.accounts on delete cascade,
  data jsonb not null,
  rev bigint not null default 1,
  updated_at timestamptz not null default now()
);

create table if not exists public.shares (
  id uuid primary key,
  owner uuid not null references public.accounts on delete cascade,
  kind text not null check (kind in ('entry', 'series')),
  data jsonb not null,
  rev bigint not null default 1,
  deleted boolean not null default false,
  updated_at timestamptz not null default now()
);

create table if not exists public.share_members (
  share_id uuid not null references public.shares on delete cascade,
  user_id uuid not null references public.accounts on delete cascade,
  can_edit boolean not null default false,
  status text not null default 'pending' check (status in ('pending', 'accepted', 'declined', 'left')),
  invited_at timestamptz not null default now(),
  responded_at timestamptz,
  primary key (share_id, user_id)
);
create index if not exists share_members_user on public.share_members (user_id);

alter table public.accounts enable row level security;
alter table public.pin_attempts enable row level security;
alter table public.docs enable row level security;
alter table public.shares enable row level security;
alter table public.share_members enable row level security;
revoke all on public.accounts, public.pin_attempts, public.docs, public.shares, public.share_members from anon, authenticated;

-- Regeln für die öffentliche ID (zum Teilen): automatisch „ABCD-2345“ oder frei gewählt,
-- 3 bis 32 Zeichen aus Buchstaben (ohne Umlaute), Zahlen, Punkt, Bindestrich und Unterstrich.
-- Angemeldet wird nicht mit ihr, sondern mit der privaten Anmelde-E-Mail (auth.users.email).
create or replace function public.handle_ok(h text) returns boolean language sql immutable set search_path = '' as $$
  select h is not null and h ~ '^[A-Za-z0-9._-]{3,32}$'
$$;

-- Die Anmelde-E-Mail eines Kontos; null, solange nur die Platzhalter-Adresse aus der Anfangszeit eingetragen ist
create or replace function public.login_of(e text) returns text language sql immutable set search_path = '' as $$
  select case when e is null or e like '%@users.example.com' then null else e end
$$;

create or replace function public.me() returns uuid language plpgsql stable set search_path = '' as $$
begin
  if auth.uid() is null then raise exception 'not signed in' using errcode = '28000'; end if;
  return auth.uid();
end $$;

/* ---------- Nur für die Server-Funktion „account“ (Anmelden, PIN-Sperre) ---------- */

create or replace function public.srv_create_account(p_id uuid, p_handle text, p_name text, p_color text) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if not handle_ok(p_handle) then return jsonb_build_object('error', 'invalid'); end if;
  insert into accounts (id, handle, name, color) values (p_id, p_handle, left(coalesce(p_name, ''), 40), left(coalesce(p_color, ''), 20));
  insert into pin_attempts (id) values (p_id);
  return jsonb_build_object('ok', true);
exception when unique_violation then
  return jsonb_build_object('error', 'taken');
end $$;

create or replace function public.srv_find(p_handle text) returns jsonb
language sql security definer set search_path = public as $$
  select jsonb_build_object('id', a.id, 'handle', a.handle, 'locked_until', p.locked_until, 'pin_at', a.pin_at)
  from accounts a left join pin_attempts p on p.id = a.id
  where lower(a.handle) = lower(p_handle)
$$;

-- Anmelden mit der privaten E-Mail. Ältere Konten ohne eigene E-Mail (Platzhalter-Adresse) auch noch mit der öffentlichen ID,
-- bis sie eine E-Mail festgelegt haben.
create or replace function public.srv_find_login(p_login text) returns jsonb
language sql security definer set search_path = public as $$
  select jsonb_build_object('id', a.id, 'handle', a.handle, 'pin_at', a.pin_at, 'login', public.login_of(u.email))
  from accounts a join auth.users u on u.id = a.id
  -- Anmelden nur noch mit der Anmelde-E-Mail; die öffentliche ID ist kein Anmeldename
  where lower(u.email) = lower(trim(p_login)) and public.login_of(u.email) is not null
  limit 1
$$;

create or replace function public.srv_find_id(p_id uuid) returns jsonb
language sql security definer set search_path = public as $$
  select jsonb_build_object('id', a.id, 'handle', a.handle, 'locked_until', p.locked_until, 'pin_at', a.pin_at)
  from accounts a left join pin_attempts p on p.id = a.id
  where a.id = p_id
$$;

-- Fehlversuch zählen: nach 5 falschen PINs ist das Konto 15 Minuten gesperrt
create or replace function public.srv_fail(p_id uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare f int;
begin
  insert into pin_attempts (id) values (p_id) on conflict (id) do nothing;
  update pin_attempts set fails = fails + 1 where id = p_id returning fails into f;
  if f >= 5 then
    update pin_attempts set fails = 0, locked_until = now() + interval '15 minutes' where id = p_id;
    return jsonb_build_object('locked_until', now() + interval '15 minutes');
  end if;
  return jsonb_build_object('left', 5 - f);
end $$;

create or replace function public.srv_ok(p_id uuid) returns void
language sql security definer set search_path = public as $$
  update pin_attempts set fails = 0, locked_until = null where id = p_id
$$;

-- Versuch vorab zählen und sperren, in einem Schritt: So kommen auch viele gleichzeitige Anfragen nicht an der Sperre vorbei.
-- Ein richtiger Versuch setzt den Zähler danach mit srv_ok zurück.
create or replace function public.srv_try(p_id uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r pin_attempts;
begin
  insert into pin_attempts (id) values (p_id) on conflict (id) do nothing;
  select * into r from pin_attempts where id = p_id for update;
  if r.locked_until > now() then return jsonb_build_object('locked_until', r.locked_until); end if;
  if r.fails + 1 >= 5 then
    update pin_attempts set fails = 0, locked_until = now() + interval '15 minutes' where id = p_id;
    return jsonb_build_object('ok', true, 'last', true, 'until', now() + interval '15 minutes');
  end if;
  update pin_attempts set fails = r.fails + 1, locked_until = null where id = p_id;
  return jsonb_build_object('ok', true, 'last', false);
end $$;

-- Ein Versuch, der an einem Serverfehler scheiterte, zählt nicht
create or replace function public.srv_untry(p_id uuid, p_last boolean) returns void
language sql security definer set search_path = public as $$
  update pin_attempts set fails = case when p_last then 4 else greatest(fails - 1, 0) end,
    locked_until = case when p_last then null else locked_until end where id = p_id
$$;

-- Familien-Code: nach 10 falschen Versuchen ist das Anlegen von Konten 1 Stunde gesperrt
create table if not exists public.code_attempts (
  id int primary key default 1 check (id = 1),
  fails int not null default 0,
  locked_until timestamptz
);
alter table public.code_attempts enable row level security;
revoke all on public.code_attempts from anon, authenticated;

create or replace function public.srv_code_try() returns jsonb
language plpgsql security definer set search_path = public as $$
declare r code_attempts;
begin
  insert into code_attempts (id) values (1) on conflict (id) do nothing;
  select * into r from code_attempts where id = 1 for update;
  if r.locked_until > now() then return jsonb_build_object('locked_until', r.locked_until); end if;
  if r.fails + 1 >= 10 then
    update code_attempts set fails = 0, locked_until = now() + interval '1 hour' where id = 1;
  else
    update code_attempts set fails = r.fails + 1, locked_until = null where id = 1;
  end if;
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.srv_code_ok() returns void
language sql security definer set search_path = public as $$
  update code_attempts set fails = 0, locked_until = null where id = 1
$$;

create or replace function public.srv_pin_changed(p_id uuid) returns timestamptz
language sql security definer set search_path = public as $$
  update accounts set pin_at = now() where id = p_id returning pin_at
$$;

revoke execute on function public.srv_create_account(uuid, text, text, text), public.srv_find(text), public.srv_find_id(uuid), public.srv_fail(uuid), public.srv_ok(uuid), public.srv_pin_changed(uuid), public.srv_try(uuid), public.srv_untry(uuid, boolean), public.srv_code_try(), public.srv_code_ok(), public.srv_find_login(text) from public, anon, authenticated;
grant execute on function public.srv_create_account(uuid, text, text, text), public.srv_find(text), public.srv_find_id(uuid), public.srv_fail(uuid), public.srv_ok(uuid), public.srv_pin_changed(uuid), public.srv_try(uuid), public.srv_untry(uuid, boolean), public.srv_code_try(), public.srv_code_ok(), public.srv_find_login(text) to service_role;

/* ---------- Eigenes Konto und eigene Daten ---------- */

create or replace function public.my_account() returns jsonb
language sql security definer set search_path = public as $$
  select jsonb_build_object('id', a.id, 'handle', a.handle, 'name', a.name, 'color', a.color, 'login', public.login_of(u.email))
  from accounts a join auth.users u on u.id = a.id where a.id = me()
$$;

create or replace function public.set_account(p_name text, p_color text) returns void
language sql security definer set search_path = public as $$
  update accounts set name = left(coalesce(p_name, ''), 40), color = left(coalesce(p_color, ''), 20) where id = me()
$$;

create or replace function public.set_handle(p_handle text) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if not handle_ok(p_handle) then return jsonb_build_object('error', 'invalid'); end if;
  update accounts set handle = p_handle where id = me();
  return jsonb_build_object('ok', true, 'handle', p_handle);
exception when unique_violation then
  return jsonb_build_object('error', 'taken');
end $$;

create or replace function public.get_doc() returns jsonb
language sql security definer set search_path = public as $$
  select jsonb_build_object('data', data, 'rev', rev) from docs where id = me()
$$;

-- Bei jedem Abgleich: Fassung der Daten, aktuelle öffentliche ID, Anmelde-E-Mail und wann die PIN zuletzt geändert wurde
create or replace function public.sync_state() returns jsonb
language sql security definer set search_path = public as $$
  select jsonb_build_object('rev', coalesce((select rev from docs where id = a.id), 0), 'handle', a.handle, 'pin_at', a.pin_at, 'login', public.login_of(u.email))
  from accounts a join auth.users u on u.id = a.id where a.id = me()
$$;

-- Speichert nur, wenn niemand inzwischen eine neuere Fassung gespeichert hat (p_rev = zuletzt gelesene Fassung)
create or replace function public.put_doc(p_data jsonb, p_rev bigint) returns jsonb
language plpgsql security definer set search_path = public as $$
declare cur bigint; uid uuid := me();
begin
  select rev into cur from docs where id = uid for update;
  if cur is null then
    if p_rev <> 0 then return jsonb_build_object('conflict', true, 'rev', 0); end if;
    insert into docs (id, data, rev) values (uid, p_data, 1);
    return jsonb_build_object('rev', 1);
  end if;
  if cur <> p_rev then return jsonb_build_object('conflict', true, 'rev', cur); end if;
  update docs set data = p_data, rev = cur + 1, updated_at = now() where id = uid;
  return jsonb_build_object('rev', cur + 1);
end $$;

/* ---------- Geteilte Termine ---------- */

create or replace function public.create_share(p_id uuid, p_kind text, p_data jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if jsonb_typeof(p_data) <> 'object' or pg_column_size(p_data) > 16000 then return jsonb_build_object('error', 'big'); end if;
  insert into shares (id, owner, kind, data) values (p_id, me(), p_kind, p_data);
  return jsonb_build_object('rev', 1);
exception when unique_violation then
  if exists (select 1 from shares where id = p_id and owner = me()) then
    return jsonb_build_object('rev', (select rev from shares where id = p_id));
  end if;
  return jsonb_build_object('error', 'exists');
end $$;

-- Ändern darf die einladende Person und wer angenommen hat und „Darf ändern“ bekommen hat
create or replace function public.update_share(p_id uuid, p_data jsonb, p_rev bigint) returns jsonb
language plpgsql security definer set search_path = public as $$
declare s shares; uid uuid := me();
begin
  select * into s from shares where id = p_id for update;
  if s.id is null or s.deleted then return jsonb_build_object('error', 'gone'); end if;
  if s.owner <> uid and not exists (select 1 from share_members where share_id = p_id and user_id = uid and status = 'accepted' and can_edit) then
    return jsonb_build_object('error', 'forbidden');
  end if;
  if s.rev <> p_rev then return jsonb_build_object('conflict', true, 'rev', s.rev, 'data', s.data); end if;
  if jsonb_typeof(p_data) <> 'object' or pg_column_size(p_data) > 16000 then return jsonb_build_object('error', 'big'); end if;
  update shares set data = p_data, rev = s.rev + 1, updated_at = now() where id = p_id;
  return jsonb_build_object('rev', s.rev + 1);
end $$;

create or replace function public.delete_share(p_id uuid) returns void
language sql security definer set search_path = public as $$
  update shares set deleted = true, data = '{}'::jsonb, rev = rev + 1, updated_at = now() where id = p_id and owner = me()
$$;

-- Konto zu einer eingetippten öffentlichen ID: erst genau, sonst ohne Bindestriche und Leerzeichen, wenn das eindeutig ist
create or replace function public.account_by_handle(p_handle text) returns uuid
language plpgsql stable security definer set search_path = public as $$
declare r uuid; k text := regexp_replace(lower(coalesce(p_handle, '')), '[[:space:]-]', '', 'g');
begin
  select id into r from accounts where lower(handle) = lower(trim(p_handle));
  if r is not null or length(k) < 3 then return r; end if;
  select case when count(*) = 1 then min(id::text)::uuid end into r from accounts where regexp_replace(lower(handle), '-', '', 'g') = k;
  return r;
end $$;
revoke execute on function public.account_by_handle(text) from public, anon, authenticated;

-- Gemeinsamer Kern fürs Einladen (eingetippte ID und Freunde). Gibt nur den Namen der eingeladenen Person zurück.
create or replace function public.invite_core(p_share uuid, p_user uuid, p_can_edit boolean) returns jsonb
language plpgsql security definer set search_path = public as $$
declare a accounts; uid uuid := me();
begin
  if not exists (select 1 from shares where id = p_share and owner = uid and not deleted) then return jsonb_build_object('error', 'forbidden'); end if;
  select * into a from accounts where id = p_user;
  if a.id is null then return jsonb_build_object('error', 'not_found'); end if;
  if a.id = uid then return jsonb_build_object('error', 'self'); end if;
  -- Wer mich gesperrt hat, ist für mich nicht zu finden; wen ich gesperrt habe, lade ich nicht aus Versehen ein
  if exists (select 1 from blocks where blocker = a.id and blocked = uid) then return jsonb_build_object('error', 'not_found'); end if;
  if exists (select 1 from blocks where blocker = uid and blocked = a.id) then return jsonb_build_object('error', 'blocked', 'name', a.name, 'handle', a.handle); end if;
  insert into share_members (share_id, user_id, can_edit) values (p_share, a.id, coalesce(p_can_edit, false))
  -- Wer schon eingeladen ist oder angenommen hat, behält seine Rechte; die ändert set_member
  on conflict (share_id, user_id) do update set can_edit = case when share_members.status in ('declined', 'left') then excluded.can_edit else share_members.can_edit end,
    status = case when share_members.status in ('declined', 'left') then 'pending' else share_members.status end,
    invited_at = case when share_members.status in ('declined', 'left') then now() else share_members.invited_at end,
    responded_at = case when share_members.status in ('declined', 'left') then null else share_members.responded_at end;
  return jsonb_build_object('uid', a.id, 'handle', a.handle, 'name', a.name);
end $$;
revoke execute on function public.invite_core(uuid, uuid, boolean) from public, anon, authenticated;

-- Einladen über eine eingetippte öffentliche ID (zählt als Suche, siehe lookup_tick)
create or replace function public.invite(p_share uuid, p_handle text, p_can_edit boolean) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from shares where id = p_share and owner = me() and not deleted) then return jsonb_build_object('error', 'forbidden'); end if;
  if not public.lookup_tick() then return jsonb_build_object('error', 'rate'); end if;
  return public.invite_core(p_share, public.account_by_handle(p_handle), p_can_edit);
end $$;

create or replace function public.set_member(p_share uuid, p_user uuid, p_can_edit boolean) returns void
language sql security definer set search_path = public as $$
  update share_members m set can_edit = p_can_edit
  where m.share_id = p_share and m.user_id = p_user and exists (select 1 from shares s where s.id = p_share and s.owner = me())
$$;

create or replace function public.remove_member(p_share uuid, p_user uuid) returns void
language sql security definer set search_path = public as $$
  delete from share_members m
  where m.share_id = p_share and m.user_id = p_user and exists (select 1 from shares s where s.id = p_share and s.owner = me())
$$;

-- Annehmen (true), Ablehnen (false) oder eine Antwort zurücknehmen (null = wieder offen)
create or replace function public.respond(p_share uuid, p_accept boolean) returns void
language sql security definer set search_path = public as $$
  update share_members set
    status = case when p_accept is null then 'pending' when p_accept then 'accepted' else 'declined' end,
    responded_at = case when p_accept is null then null else now() end
  where share_id = p_share and user_id = me()
$$;

create or replace function public.leave_share(p_share uuid) returns void
language sql security definer set search_path = public as $$
  update share_members set status = 'left', responded_at = now() where share_id = p_share and user_id = me() and status = 'accepted'
$$;

-- Alles, was dieses Konto zu geteilten Terminen wissen muss, in einem Aufruf
create or replace function public.sync_shares() returns jsonb
language sql security definer set search_path = public as $$
  select jsonb_build_object(
    'owned', coalesce((select jsonb_agg(jsonb_build_object(
        'id', s.id, 'kind', s.kind, 'rev', s.rev, 'deleted', s.deleted, 'data', s.data,
        'members', coalesce((select jsonb_agg(jsonb_build_object('uid', a.id, 'handle', a.handle, 'name', a.name, 'status', m.status, 'can_edit', m.can_edit, 'responded_at', m.responded_at) order by m.invited_at)
          from share_members m join accounts a on a.id = m.user_id where m.share_id = s.id), '[]'::jsonb)))
      from shares s where s.owner = me()), '[]'::jsonb),
    'member', coalesce((select jsonb_agg(jsonb_build_object(
        'id', s.id, 'kind', s.kind, 'rev', s.rev, 'deleted', s.deleted, 'data', case when m.status in ('pending', 'accepted') then s.data else '{}'::jsonb end,
        'owner_name', o.name, 'owner_handle', o.handle, 'status', m.status, 'can_edit', m.can_edit, 'invited_at', m.invited_at))
      from share_members m join shares s on s.id = m.share_id join accounts o on o.id = s.owner where m.user_id = me()), '[]'::jsonb)
  )
$$;

revoke execute on function public.my_account(), public.set_account(text, text), public.set_handle(text), public.get_doc(), public.sync_state(), public.put_doc(jsonb, bigint),
  public.create_share(uuid, text, jsonb), public.update_share(uuid, jsonb, bigint), public.delete_share(uuid), public.invite(uuid, text, boolean),
  public.set_member(uuid, uuid, boolean), public.remove_member(uuid, uuid), public.respond(uuid, boolean), public.leave_share(uuid), public.sync_shares() from public, anon;
grant execute on function public.my_account(), public.set_account(text, text), public.set_handle(text), public.get_doc(), public.sync_state(), public.put_doc(jsonb, bigint),
  public.create_share(uuid, text, jsonb), public.update_share(uuid, jsonb, bigint), public.delete_share(uuid), public.invite(uuid, text, boolean),
  public.set_member(uuid, uuid, boolean), public.remove_member(uuid, uuid), public.respond(uuid, boolean), public.leave_share(uuid), public.sync_shares() to authenticated;

/* ---------- Freunde: Adressbuch der öffentlichen IDs ----------
   Die Liste selbst liegt verschlüsselt im eigenen Dokument (wie die Vorlagen). Der Server prüft nur IDs und
   liefert Name und Farbe, wie es eine Einladung auch tut. Wer eingetragen wird, erfährt davon nichts. */

-- Sperren: Wer jemanden sperrt, ist für ihn nicht mehr zu finden und nicht mehr einzuladen
create table if not exists public.blocks (
  blocker uuid not null references public.accounts (id) on delete cascade,
  blocked uuid not null references public.accounts (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (blocker, blocked)
);
alter table public.blocks enable row level security;
revoke all on public.blocks from anon, authenticated;

-- Bremse gegen das Durchprobieren von IDs: höchstens 30 Suchen pro Stunde und Konto
create table if not exists public.lookup_attempts (
  id uuid primary key references public.accounts (id) on delete cascade,
  since timestamptz not null default now(),
  n int not null default 0
);
alter table public.lookup_attempts enable row level security;
revoke all on public.lookup_attempts from anon, authenticated;

create or replace function public.lookup_tick() returns boolean
language plpgsql security definer set search_path = public as $$
declare c int;
begin
  insert into lookup_attempts (id, since, n) values (me(), now(), 1)
  on conflict (id) do update set
    n = case when lookup_attempts.since < now() - interval '1 hour' then 1 else lookup_attempts.n + 1 end,
    since = case when lookup_attempts.since < now() - interval '1 hour' then now() else lookup_attempts.since end
  returning n into c;
  return c <= 30;
end $$;
revoke execute on function public.lookup_tick() from public, anon, authenticated;

create or replace function public.find_person(p_handle text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare a accounts; uid uuid := me();
begin
  if not public.lookup_tick() then return jsonb_build_object('error', 'rate'); end if;
  select * into a from accounts where id = public.account_by_handle(p_handle);
  if a.id is null or exists (select 1 from blocks where blocker = a.id and blocked = uid) then return jsonb_build_object('error', 'not_found'); end if;
  if a.id = uid then return jsonb_build_object('error', 'self'); end if;
  return jsonb_build_object('uid', a.id, 'handle', a.handle, 'name', a.name, 'color', a.color);
end $$;

-- Aktuelle ID, Name und Farbe der eigenen Freunde (folgt einer geänderten öffentlichen ID)
create or replace function public.people_info(p_ids uuid[]) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  perform me();
  if coalesce(array_length(p_ids, 1), 0) > 300 then return '[]'::jsonb; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('uid', a.id, 'handle', a.handle, 'name', a.name, 'color', a.color))
    from accounts a where a.id = any(p_ids) and not exists (select 1 from blocks b where b.blocker = a.id and b.blocked = me())), '[]'::jsonb);
end $$;

-- Einladen über das Konto statt über die ID: klappt auch, wenn die Person ihre öffentliche ID geändert hat
create or replace function public.invite_user(p_share uuid, p_user uuid, p_can_edit boolean) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  return public.invite_core(p_share, p_user, p_can_edit);
end $$;

-- Jemanden sperren: Ich verlasse seine geteilten Termine, er verschwindet aus meinen
create or replace function public.block_user(p_user uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := me();
begin
  if p_user is null or p_user = uid or not exists (select 1 from accounts where id = p_user) then return jsonb_build_object('error', 'not_found'); end if;
  insert into blocks (blocker, blocked) values (uid, p_user) on conflict do nothing;
  update share_members set status = case when status = 'accepted' then 'left' else 'declined' end, responded_at = now()
  where user_id = uid and status in ('pending', 'accepted') and share_id in (select id from shares where owner = p_user);
  delete from share_members where user_id = p_user and share_id in (select id from shares where owner = uid);
  return jsonb_build_object('ok', true);
end $$;

-- Den Besitzer eines Termins sperren, zu dem ich eingeladen bin (ohne seine Nutzer-ID zu kennen)
create or replace function public.block_share_owner(p_share uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare o uuid;
begin
  select s.owner into o from shares s join share_members m on m.share_id = s.id where s.id = p_share and m.user_id = me();
  return public.block_user(o);
end $$;

create or replace function public.unblock_user(p_user uuid) returns void
language sql security definer set search_path = public as $$
  delete from blocks where blocker = me() and blocked = p_user
$$;

create or replace function public.my_blocks() returns jsonb
language sql security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('uid', a.id, 'handle', a.handle, 'name', a.name) order by b.created_at desc), '[]'::jsonb)
  from blocks b join accounts a on a.id = b.blocked where b.blocker = me()
$$;

revoke execute on function public.find_person(text), public.people_info(uuid[]), public.invite_user(uuid, uuid, boolean),
  public.block_user(uuid), public.block_share_owner(uuid), public.unblock_user(uuid), public.my_blocks() from public, anon;
grant execute on function public.find_person(text), public.people_info(uuid[]), public.invite_user(uuid, uuid, boolean),
  public.block_user(uuid), public.block_share_owner(uuid), public.unblock_user(uuid), public.my_blocks() to authenticated;

/* ---------- Fotos und Sprachmemos: privater Speicher, jedes Konto nur im eigenen Ordner ---------- */

insert into storage.buckets (id, name, public, file_size_limit) values ('media', 'media', false, 26214400)
on conflict (id) do nothing;

drop policy if exists "media own select" on storage.objects;
drop policy if exists "media own insert" on storage.objects;
drop policy if exists "media own update" on storage.objects;
drop policy if exists "media own delete" on storage.objects;
create policy "media own select" on storage.objects for select to authenticated using (bucket_id = 'media' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "media own insert" on storage.objects for insert to authenticated with check (bucket_id = 'media' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "media own update" on storage.objects for update to authenticated using (bucket_id = 'media' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "media own delete" on storage.objects for delete to authenticated using (bucket_id = 'media' and (storage.foldername(name))[1] = auth.uid()::text);

/* ---------- Gemeinsam: geteilte Tagebücher und Seiten in Gruppen ----------
   Eine Gruppe hat bis zu 10 Personen (Konten). Die Gruppe legt eine Person an und lädt Freunde ein.
   Beiträge (Text, Fotos, Sprachmemos) gehören ihrer Person; freie Seiten dürfen alle bearbeiten.
   Version 1 ohne Ende-zu-Ende-Verschlüsselung (vor dem Start Pflicht). */

create table if not exists public.groups (
  id uuid primary key,
  owner uuid references public.accounts (id) on delete set null,
  name text not null default '',
  color text not null default '',
  emoji text not null default '',
  deleted boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.group_members (
  group_id uuid not null references public.groups on delete cascade,
  user_id uuid not null references public.accounts (id) on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'accepted', 'declined', 'left', 'removed')),
  invited_at timestamptz not null default now(),
  joined_at timestamptz,
  updated_at timestamptz not null default now(),
  primary key (group_id, user_id)
);
create index if not exists group_members_user on public.group_members (user_id);
-- Gruppen-Verschlüsselung: aktuelle Version des Gruppenschlüssels (0 = aus). Schlüssel und Geräte stehen weiter unten.
alter table public.groups add column if not exists e2e int not null default 0;
-- Ältere Beiträge für neue Mitglieder (hk-v69): history = sieht, was vor dem Beitritt geschrieben wurde.
-- key_from = ab welcher Version des Gruppenschlüssels das Mitglied Schlüssel bekommt (ohne history: erst ab dem Beitritt).
alter table public.group_members add column if not exists history boolean not null default true;
alter table public.group_members add column if not exists key_from int not null default 1;

create table if not exists public.group_posts (
  id uuid primary key,
  group_id uuid not null references public.groups on delete cascade,
  author uuid references public.accounts (id) on delete set null,
  day date not null,
  text text not null default '',
  media jsonb not null default '[]'::jsonb,
  deleted boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists group_posts_group on public.group_posts (group_id, updated_at);

create table if not exists public.group_reactions (
  post_id uuid not null references public.group_posts on delete cascade,
  user_id uuid not null references public.accounts (id) on delete cascade,
  emoji text not null,
  created_at timestamptz not null default now(),
  primary key (post_id, user_id, emoji)
);

create table if not exists public.group_pages (
  id uuid primary key,
  group_id uuid not null references public.groups on delete cascade,
  author uuid references public.accounts (id) on delete set null,
  title text not null default '',
  text text not null default '',
  rev bigint not null default 1,
  edited_by uuid references public.accounts (id) on delete set null,
  deleted boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists group_pages_group on public.group_pages (group_id, updated_at);

-- Jede Datei im Gruppenspeicher wird vorher angemeldet: So zählt sie zum Platz der Gruppe (höchstens 200 MB)
create table if not exists public.group_files (
  path text primary key,
  group_id uuid not null references public.groups on delete cascade,
  author uuid references public.accounts (id) on delete set null,
  post_id uuid,
  bytes bigint not null,
  created_at timestamptz not null default now()
);
create index if not exists group_files_group on public.group_files (group_id);

alter table public.groups enable row level security;
alter table public.group_members enable row level security;
alter table public.group_posts enable row level security;
alter table public.group_reactions enable row level security;
alter table public.group_pages enable row level security;
alter table public.group_files enable row level security;
revoke all on public.groups, public.group_members, public.group_posts, public.group_reactions, public.group_pages, public.group_files from anon, authenticated;

-- Bin ich angenommenes Mitglied dieser (nicht gelöschten) Gruppe?
create or replace function public.g_member(p_group uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from group_members m join groups g on g.id = m.group_id
    where m.group_id = p_group and m.user_id = auth.uid() and m.status = 'accepted' and not g.deleted)
$$;

-- Platz, den die Dateien einer Gruppe belegen. Die tatsächliche Größe im Speicher zählt, wenn sie größer ist als angemeldet.
create or replace function public.g_used(p_group uuid) returns bigint
language sql stable security definer set search_path = public as $$
  select coalesce(sum(greatest(f.bytes, coalesce((select (o.metadata->>'size')::bigint from storage.objects o where o.bucket_id = 'gmedia' and o.name = f.path limit 1), 0))), 0)::bigint
  from group_files f where f.group_id = p_group
$$;

-- Wer eine Gruppe angelegt hat, ist ihr Ersteller. Fehlt er (Konto gelöscht), übernimmt das längste Mitglied.
create or replace function public.g_fix_owner(p_group uuid) returns void
language plpgsql security definer set search_path = public as $$
declare nxt uuid;
begin
  if exists (select 1 from groups g where g.id = p_group and g.owner is not null
    and exists (select 1 from group_members m where m.group_id = g.id and m.user_id = g.owner and m.status = 'accepted')) then return; end if;
  select user_id into nxt from group_members where group_id = p_group and status = 'accepted' order by joined_at nulls last, invited_at limit 1;
  if nxt is null then update groups set deleted = true, updated_at = now() where id = p_group and not deleted;
  else update groups set owner = nxt, updated_at = now() where id = p_group; end if;
end $$;

create or replace function public.g_create(p_id uuid, p_name text, p_color text, p_emoji text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := me();
begin
  if length(trim(coalesce(p_name, ''))) = 0 then return jsonb_build_object('error', 'name'); end if;
  if (select count(*) from groups where owner = uid and not deleted) >= 30 then return jsonb_build_object('error', 'many'); end if;
  insert into groups (id, owner, name, color, emoji) values (p_id, uid, left(trim(p_name), 40), left(coalesce(p_color, ''), 20), left(coalesce(p_emoji, ''), 16));
  insert into group_members (group_id, user_id, status, joined_at) values (p_id, uid, 'accepted', now());
  return jsonb_build_object('ok', true);
exception when unique_violation then
  if exists (select 1 from groups where id = p_id and owner = uid) then return jsonb_build_object('ok', true); end if;
  return jsonb_build_object('error', 'exists');
end $$;

create or replace function public.g_update(p_group uuid, p_name text, p_color text, p_emoji text) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if length(trim(coalesce(p_name, ''))) = 0 then return jsonb_build_object('error', 'name'); end if;
  update groups set name = left(trim(p_name), 40), color = left(coalesce(p_color, ''), 20), emoji = left(coalesce(p_emoji, ''), 16), updated_at = now()
  where id = p_group and owner = me() and not deleted;
  if not found then return jsonb_build_object('error', 'forbidden'); end if;
  return jsonb_build_object('ok', true);
end $$;

-- Einladen: nur der Ersteller, nur Konten, höchstens 10 Personen (Eingeladene zählen mit)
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
  if (select count(*) from group_members where group_id = p_group and status in ('pending', 'accepted')) >= 10 then return jsonb_build_object('error', 'full'); end if;
  insert into group_members (group_id, user_id) values (p_group, a.id)
  on conflict (group_id, user_id) do update set status = 'pending', invited_at = now(), joined_at = null, updated_at = now();
  update groups set updated_at = now() where id = p_group;
  return jsonb_build_object('ok', true, 'name', a.name);
end $$;

-- Annehmen (true) oder Ablehnen (false) nur bei offener Einladung; Antwort zurücknehmen (null = wieder offen) nur kurz danach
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

-- Austreten: Eigene Beiträge bleiben in der Gruppe. Der Ersteller gibt die Rolle an das längste Mitglied ab.
-- Wäre danach niemand mehr da, meldet die Funktion „last“: Die App fragt dann, ob die Gruppe gelöscht werden soll.
create or replace function public.g_leave(p_group uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := me();
begin
  if not exists (select 1 from group_members where group_id = p_group and user_id = uid and status = 'accepted') then return jsonb_build_object('error', 'gone'); end if;
  if not exists (select 1 from group_members where group_id = p_group and user_id <> uid and status = 'accepted') then return jsonb_build_object('error', 'last'); end if;
  update group_members set status = 'left', updated_at = now() where group_id = p_group and user_id = uid;
  perform public.g_fix_owner(p_group);
  update groups set updated_at = now() where id = p_group;
  return jsonb_build_object('ok', true);
end $$;

-- Rückgängig nach dem Austreten (nur kurz danach): wieder dabei (die Ersteller-Rolle bleibt beim neuen Ersteller)
create or replace function public.g_rejoin(p_group uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  update group_members set status = 'accepted', joined_at = coalesce(joined_at, now()), updated_at = now()
  where group_id = p_group and user_id = me() and status = 'left' and updated_at > now() - interval '15 minutes' and exists (select 1 from groups where id = p_group and not deleted);
  if not found then return jsonb_build_object('error', 'gone'); end if;
  update groups set updated_at = now() where id = p_group;
  return jsonb_build_object('ok', true);
end $$;

-- Nur der Ersteller entfernt Personen (auch offene Einladungen) und holt sie per „Rückgängig“ zurück
create or replace function public.g_remove(p_group uuid, p_user uuid, p_undo boolean) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := me();
begin
  if p_user = uid or not exists (select 1 from groups where id = p_group and owner = uid and not deleted) then return jsonb_build_object('error', 'forbidden'); end if;
  if coalesce(p_undo, false) then
    update group_members set status = case when joined_at is null then 'pending' else 'accepted' end, updated_at = now()
    where group_id = p_group and user_id = p_user and status = 'removed';
  else
    update group_members set status = 'removed', updated_at = now()
    where group_id = p_group and user_id = p_user and status in ('pending', 'accepted');
  end if;
  update groups set updated_at = now() where id = p_group;
  return jsonb_build_object('ok', true);
end $$;

-- Gruppe löschen (nur der Ersteller; als letzte Person auch, wer übrig ist). Gibt die Dateien zurück, die die App aus dem Speicher löscht.
create or replace function public.g_delete(p_group uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := me(); paths jsonb;
begin
  if not exists (select 1 from groups where id = p_group and not deleted and (owner = uid or
    (exists (select 1 from group_members where group_id = p_group and user_id = uid and status = 'accepted')
     and not exists (select 1 from group_members where group_id = p_group and user_id <> uid and status = 'accepted')))) then
    return jsonb_build_object('error', 'forbidden');
  end if;
  update groups set deleted = true, owner = uid, updated_at = now() where id = p_group;
  update group_pages set deleted = true, title = '', text = '', updated_at = now() where group_id = p_group;
  update group_posts set deleted = true, text = '', media = '[]'::jsonb, updated_at = now() where group_id = p_group;
  delete from group_reactions where post_id in (select id from group_posts where group_id = p_group);
  select coalesce(jsonb_agg(path), '[]'::jsonb) into paths from group_files where group_id = p_group;
  return jsonb_build_object('ok', true, 'paths', paths);
end $$;

-- Erst nachdem die App die Dateien gelöscht hat: Anmeldungen der Dateien entfernen (gibt den Platz frei)
create or replace function public.g_files_gone(p_group uuid, p_paths text[]) returns void
language sql security definer set search_path = public as $$
  delete from group_files f where f.group_id = p_group and f.path = any(p_paths)
    -- Nur wer zur Gruppe gehört oder gehört hat (auch nach Verlassen oder Löschen der Gruppe), nicht Fremde
    and exists (select 1 from group_members m where m.group_id = p_group and m.user_id = me())
    and not exists (select 1 from storage.objects o where o.bucket_id = 'gmedia' and o.name = f.path)
    and (f.post_id is null or exists (select 1 from groups g where g.id = p_group and g.deleted) or not exists (select 1 from group_posts p where p.id = f.post_id and not p.deleted))
$$;

-- Datei vor dem Hochladen anmelden: höchstens 10 MB pro Datei, 200 MB pro Gruppe
create or replace function public.g_file_add(p_group uuid, p_path text, p_bytes bigint) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := me(); used bigint;
begin
  if not public.g_member(p_group) then return jsonb_build_object('error', 'forbidden'); end if;
  if p_path is null or split_part(p_path, '/', 1) <> p_group::text or p_path !~ '^[0-9a-f-]{36}/[A-Za-z0-9-]{8,64}$' then return jsonb_build_object('error', 'path'); end if;
  if p_bytes is null or p_bytes <= 0 or p_bytes > 10485760 then return jsonb_build_object('error', 'big'); end if;
  if exists (select 1 from group_files where path = p_path) then
    if exists (select 1 from group_files where path = p_path and author = uid) then return jsonb_build_object('ok', true, 'used', public.g_used(p_group)); end if;
    return jsonb_build_object('error', 'path');
  end if;
  perform pg_advisory_xact_lock(hashtext(p_group::text));
  used := public.g_used(p_group);
  if used + p_bytes > 209715200 then return jsonb_build_object('error', 'full', 'used', used); end if;
  insert into group_files (path, group_id, author, bytes) values (p_path, p_group, uid, p_bytes);
  return jsonb_build_object('ok', true, 'used', used + p_bytes);
end $$;

-- Beitrag anlegen oder ändern (nur die eigene Person). Gibt Dateien zurück, die nicht mehr gebraucht werden.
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

-- Beitrag löschen (nur die eigene Person). Rückgängig läuft in der App vor dem Löschen.
create or replace function public.g_post_delete(p_id uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := me(); paths jsonb;
begin
  update group_posts set deleted = true, text = '', media = '[]'::jsonb, updated_at = now() where id = p_id and author = uid and not deleted;
  if not found then return jsonb_build_object('error', 'forbidden'); end if;
  delete from group_reactions where post_id = p_id;
  select coalesce(jsonb_agg(path), '[]'::jsonb) into paths from group_files where post_id = p_id;
  return jsonb_build_object('ok', true, 'paths', paths);
end $$;

-- Reaktion setzen oder wegnehmen; mehrere Emojis pro Person und Beitrag sind erlaubt
create or replace function public.g_react(p_post uuid, p_emoji text, p_on boolean) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := me(); g uuid;
begin
  if p_emoji is null or not (p_emoji = any(array['❤️', '😂', '😮', '😢', '👍', '🙏'])) then return jsonb_build_object('error', 'emoji'); end if;
  select group_id into g from group_posts where id = p_post and not deleted;
  if g is null or not public.g_member(g) then return jsonb_build_object('error', 'forbidden'); end if;
  if p_on then insert into group_reactions (post_id, user_id, emoji) values (p_post, uid, p_emoji) on conflict do nothing;
  else delete from group_reactions where post_id = p_post and user_id = uid and emoji = p_emoji; end if;
  update group_posts set updated_at = now() where id = p_post;
  return jsonb_build_object('ok', true);
end $$;

-- Freie Seite anlegen oder ändern: alle Mitglieder dürfen. Bei einer neueren Fassung kommt sie zurück, die App führt zusammen.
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

-- Freie Seite löschen: wer sie angelegt hat oder der Ersteller der Gruppe. p_undo holt sie zurück.
create or replace function public.g_page_delete(p_id uuid, p_undo boolean) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := me();
begin
  update group_pages p set deleted = not coalesce(p_undo, false), rev = p.rev + 1, updated_at = now()
  where p.id = p_id and p.deleted = coalesce(p_undo, false) and public.g_member(p.group_id)
    and (p.author = uid or exists (select 1 from groups g where g.id = p.group_id and g.owner = uid));
  if not found then return jsonb_build_object('error', 'forbidden'); end if;
  return jsonb_build_object('ok', true);
end $$;

-- Alles Neue seit p_since in einem Aufruf. Für Gruppen, die die App noch nicht kennt (p_known), kommt alles.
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

-- Speicher-Regeln: lesen dürfen alle Mitglieder, hochladen nur angemeldete eigene Dateien,
-- löschen die Person, der die Datei gehört, der Ersteller, oder alle, wenn die Datei nicht mehr angemeldet ist
create or replace function public.g_can_read(p_name text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from group_members m join groups g on g.id = m.group_id
    where m.group_id::text = split_part(p_name, '/', 1) and m.user_id = auth.uid() and m.status = 'accepted' and not g.deleted
      and (m.history or not exists (select 1 from group_files f join group_posts p on p.id = f.post_id
        where f.path = p_name and p.created_at < coalesce(m.joined_at, '-infinity'::timestamptz) and p.author is distinct from auth.uid())))
$$;
create or replace function public.g_can_write(p_name text) returns boolean
language sql stable security definer set search_path = public as $$
  select public.g_can_read(p_name) and exists (select 1 from group_files f where f.path = p_name and f.author = auth.uid())
$$;
create or replace function public.g_can_delete(p_name text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from group_members m join groups g on g.id = m.group_id
      where m.group_id::text = split_part(p_name, '/', 1) and m.user_id = auth.uid() and (m.status = 'accepted' or g.owner = auth.uid()))
    and (not exists (select 1 from group_files f where f.path = p_name)
      or exists (select 1 from group_files f where f.path = p_name and f.author = auth.uid())
      or exists (select 1 from groups g where g.id::text = split_part(p_name, '/', 1) and g.owner = auth.uid()))
$$;

revoke execute on function public.g_member(uuid), public.g_used(uuid), public.g_fix_owner(uuid) from public, anon, authenticated;
revoke execute on function public.g_create(uuid, text, text, text), public.g_update(uuid, text, text, text), public.g_invite(uuid, uuid), public.g_respond(uuid, boolean),
  public.g_leave(uuid), public.g_rejoin(uuid), public.g_remove(uuid, uuid, boolean), public.g_delete(uuid), public.g_files_gone(uuid, text[]), public.g_file_add(uuid, text, bigint),
  public.g_post_put(uuid, uuid, date, text, jsonb), public.g_post_delete(uuid), public.g_react(uuid, text, boolean), public.g_page_put(uuid, uuid, text, text, bigint),
  public.g_page_delete(uuid, boolean), public.g_sync(timestamptz, uuid[]), public.g_can_read(text), public.g_can_write(text), public.g_can_delete(text) from public, anon;
grant execute on function public.g_create(uuid, text, text, text), public.g_update(uuid, text, text, text), public.g_invite(uuid, uuid), public.g_respond(uuid, boolean),
  public.g_leave(uuid), public.g_rejoin(uuid), public.g_remove(uuid, uuid, boolean), public.g_delete(uuid), public.g_files_gone(uuid, text[]), public.g_file_add(uuid, text, bigint),
  public.g_post_put(uuid, uuid, date, text, jsonb), public.g_post_delete(uuid), public.g_react(uuid, text, boolean), public.g_page_put(uuid, uuid, text, text, bigint),
  public.g_page_delete(uuid, boolean), public.g_sync(timestamptz, uuid[]), public.g_can_read(text), public.g_can_write(text), public.g_can_delete(text) to authenticated;

insert into storage.buckets (id, name, public, file_size_limit) values ('gmedia', 'gmedia', false, 10485760)
on conflict (id) do nothing;

drop policy if exists "gmedia select" on storage.objects;
drop policy if exists "gmedia insert" on storage.objects;
drop policy if exists "gmedia update" on storage.objects;
drop policy if exists "gmedia delete" on storage.objects;
create policy "gmedia select" on storage.objects for select to authenticated using (bucket_id = 'gmedia' and public.g_can_read(name));
create policy "gmedia insert" on storage.objects for insert to authenticated with check (bucket_id = 'gmedia' and public.g_can_write(name));
create policy "gmedia update" on storage.objects for update to authenticated using (bucket_id = 'gmedia' and public.g_can_write(name));
create policy "gmedia delete" on storage.objects for delete to authenticated using (bucket_id = 'gmedia' and public.g_can_delete(name));
/* ---------- Sicherheit (hk-v53) ---------- */

-- Annehmen (true) oder Ablehnen (false) nur bei offener Einladung; Antwort zurücknehmen (null = wieder offen) nur kurz danach
create or replace function public.respond(p_share uuid, p_accept boolean) returns void
language sql security definer set search_path = public as $$
  update share_members set
    status = case when p_accept is null then 'pending' when p_accept then 'accepted' else 'declined' end,
    responded_at = case when p_accept is null then null else now() end
  where share_id = p_share and user_id = me()
    and ((p_accept is not null and status = 'pending')
      or (p_accept is null and status in ('accepted', 'declined') and responded_at > now() - interval '15 minutes'))
$$;

-- Einladungen pro Person: höchstens 60 in der Stunde (geteilte Termine und Gruppen zusammen)
create table if not exists public.invite_attempts (
  id uuid primary key references public.accounts (id) on delete cascade,
  since timestamptz not null default now(),
  n int not null default 0
);
alter table public.invite_attempts enable row level security;
revoke all on public.invite_attempts from anon, authenticated;

create or replace function public.invite_tick() returns boolean
language plpgsql security definer set search_path = public as $$
declare c int;
begin
  insert into invite_attempts (id, since, n) values (me(), now(), 1)
  on conflict (id) do update set
    n = case when invite_attempts.since < now() - interval '1 hour' then 1 else invite_attempts.n + 1 end,
    since = case when invite_attempts.since < now() - interval '1 hour' then now() else invite_attempts.since end
  returning n into c;
  return c <= 60;
end $$;
revoke execute on function public.invite_tick() from public, anon, authenticated;

create or replace function public.invite_core(p_share uuid, p_user uuid, p_can_edit boolean) returns jsonb
language plpgsql security definer set search_path = public as $$
declare a accounts; uid uuid := me();
begin
  if not exists (select 1 from shares where id = p_share and owner = uid and not deleted) then return jsonb_build_object('error', 'forbidden'); end if;
  select * into a from accounts where id = p_user;
  if a.id is null then return jsonb_build_object('error', 'not_found'); end if;
  if a.id = uid then return jsonb_build_object('error', 'self'); end if;
  -- Wer mich gesperrt hat, ist für mich nicht zu finden; wen ich gesperrt habe, lade ich nicht aus Versehen ein
  if exists (select 1 from blocks where blocker = a.id and blocked = uid) then return jsonb_build_object('error', 'not_found'); end if;
  if exists (select 1 from blocks where blocker = uid and blocked = a.id) then return jsonb_build_object('error', 'blocked', 'name', a.name, 'handle', a.handle); end if;
  -- Schon eingeladen oder dabei: nichts zu tun, zählt nicht
  if not exists (select 1 from share_members where share_id = p_share and user_id = a.id and status in ('pending', 'accepted')) then
    if not public.invite_tick() then return jsonb_build_object('error', 'rate'); end if;
    -- Höchstens 50 Personen pro geteiltem Termin
    if (select count(*) from share_members where share_id = p_share and status in ('pending', 'accepted')) >= 50 then return jsonb_build_object('error', 'full'); end if;
  end if;
  insert into share_members (share_id, user_id, can_edit) values (p_share, a.id, coalesce(p_can_edit, false))
  -- Wer schon eingeladen ist oder angenommen hat, behält seine Rechte; die ändert set_member
  on conflict (share_id, user_id) do update set can_edit = case when share_members.status in ('declined', 'left') then excluded.can_edit else share_members.can_edit end,
    status = case when share_members.status in ('declined', 'left') then 'pending' else share_members.status end,
    invited_at = case when share_members.status in ('declined', 'left') then now() else share_members.invited_at end,
    responded_at = case when share_members.status in ('declined', 'left') then null else share_members.responded_at end;
  return jsonb_build_object('uid', a.id, 'handle', a.handle, 'name', a.name);
end $$;
revoke execute on function public.invite_core(uuid, uuid, boolean) from public, anon, authenticated;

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
  if (select count(*) from group_members where group_id = p_group and status in ('pending', 'accepted')) >= 10 then return jsonb_build_object('error', 'full'); end if;
  if not public.invite_tick() then return jsonb_build_object('error', 'rate'); end if;
  insert into group_members (group_id, user_id) values (p_group, a.id)
  on conflict (group_id, user_id) do update set status = 'pending', invited_at = now(), joined_at = null, updated_at = now();
  update groups set updated_at = now() where id = p_group;
  return jsonb_build_object('ok', true, 'name', a.name);
end $$;

-- Eigene Daten: höchstens 10 MB (heute sind es wenige KB; Fotos liegen im Speicher, nicht hier)
create or replace function public.put_doc(p_data jsonb, p_rev bigint) returns jsonb
language plpgsql security definer set search_path = public as $$
declare cur bigint; uid uuid := me();
begin
  if jsonb_typeof(p_data) <> 'object' or octet_length(p_data::text) > 10485760 then return jsonb_build_object('error', 'big'); end if;
  select rev into cur from docs where id = uid for update;
  if cur is null then
    if p_rev <> 0 then return jsonb_build_object('conflict', true, 'rev', 0); end if;
    insert into docs (id, data, rev) values (uid, p_data, 1);
    return jsonb_build_object('rev', 1);
  end if;
  if cur <> p_rev then return jsonb_build_object('conflict', true, 'rev', cur); end if;
  update docs set data = p_data, rev = cur + 1, updated_at = now() where id = uid;
  return jsonb_build_object('rev', cur + 1);
end $$;

-- Geteilte Termine: höchstens 2000 pro Konto
create or replace function public.create_share(p_id uuid, p_kind text, p_data jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if jsonb_typeof(p_data) <> 'object' or pg_column_size(p_data) > 16000 then return jsonb_build_object('error', 'big'); end if;
  if exists (select 1 from shares where id = p_id and owner = me()) then
    return jsonb_build_object('rev', (select rev from shares where id = p_id));
  end if;
  if (select count(*) from shares where owner = me() and not deleted) >= 2000 then return jsonb_build_object('error', 'limit'); end if;
  insert into shares (id, owner, kind, data) values (p_id, me(), p_kind, p_data);
  return jsonb_build_object('rev', 1);
exception when unique_violation then
  if exists (select 1 from shares where id = p_id and owner = me()) then
    return jsonb_build_object('rev', (select rev from shares where id = p_id));
  end if;
  return jsonb_build_object('error', 'exists');
end $$;

-- Gruppenspeicher: zusätzlich höchstens 2000 Dateien pro Gruppe (auch angemeldete, die nie hochgeladen wurden)
create or replace function public.g_file_add(p_group uuid, p_path text, p_bytes bigint) returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid := me(); used bigint;
begin
  if not public.g_member(p_group) then return jsonb_build_object('error', 'forbidden'); end if;
  if p_path is null or split_part(p_path, '/', 1) <> p_group::text or p_path !~ '^[0-9a-f-]{36}/[A-Za-z0-9-]{8,64}$' then return jsonb_build_object('error', 'path'); end if;
  if p_bytes is null or p_bytes <= 0 or p_bytes > 10485760 then return jsonb_build_object('error', 'big'); end if;
  if exists (select 1 from group_files where path = p_path) then
    if exists (select 1 from group_files where path = p_path and author = uid) then return jsonb_build_object('ok', true, 'used', public.g_used(p_group)); end if;
    return jsonb_build_object('error', 'path');
  end if;
  perform pg_advisory_xact_lock(hashtext(p_group::text));
  used := public.g_used(p_group);
  if used + p_bytes > 209715200 or (select count(*) from group_files where group_id = p_group) >= 2000 then return jsonb_build_object('error', 'full', 'used', used); end if;
  insert into group_files (path, group_id, author, bytes) values (p_path, p_group, uid, p_bytes);
  return jsonb_build_object('ok', true, 'used', used + p_bytes);
end $$;

-- Eigene Fotos und Sprachmemos: höchstens 500 MB und 5000 Dateien pro Konto
create or replace function public.media_room() returns boolean
language sql stable security definer set search_path = '' as $$
  select count(*) < 5000 and coalesce(sum((o.metadata->>'size')::bigint), 0) < 524288000
  from storage.objects o where o.bucket_id = 'media' and (storage.foldername(o.name))[1] = auth.uid()::text
$$;
revoke execute on function public.media_room() from public, anon;
grant execute on function public.media_room() to authenticated;

drop policy if exists "media own insert" on storage.objects;
create policy "media own insert" on storage.objects for insert to authenticated with check (bucket_id = 'media' and (storage.foldername(name))[1] = auth.uid()::text and public.media_room());

-- Konto löschen (nur die Server-Funktion): eigene Gruppenbeiträge und Reaktionen verschwinden, gemeinsame Seiten bleiben bei der Gruppe.
-- Erst srv_account_gfiles: Pfade der eigenen Gruppendateien zum Löschen im Speicher. Danach srv_account_cleanup.
create or replace function public.srv_account_gfiles(p_id uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(path), '[]'::jsonb) from group_files where author = p_id
$$;

create or replace function public.srv_account_cleanup(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare g uuid;
begin
  update group_posts set deleted = true, text = '', media = '[]'::jsonb, updated_at = now() where author = p_id and not deleted;
  delete from group_reactions where user_id = p_id or post_id in (select id from group_posts where author = p_id);
  delete from group_files where author = p_id;
  -- Gruppen, die die Person angelegt hat, bekommen ein neues Ersteller-Mitglied (oder sind leer und gelöscht)
  update group_members set status = 'left', updated_at = now() where user_id = p_id and status in ('pending', 'accepted');
  for g in select id from groups where owner = p_id loop
    perform public.g_fix_owner(g);
  end loop;
  update groups set updated_at = now() where id in (select group_id from group_members where user_id = p_id);
end $$;

-- Anmelden mit einer unbekannten E-Mail sperrt genauso nach 5 Versuchen wie bei einem echten Konto:
-- So verrät die Sperre nicht, ob es ein Konto gibt. Gespeichert wird nur ein Hash der E-Mail, höchstens 1 Tag.
create table if not exists public.ghost_attempts (
  key text primary key,
  fails int not null default 0,
  locked_until timestamptz,
  updated_at timestamptz not null default now()
);
alter table public.ghost_attempts enable row level security;
revoke all on public.ghost_attempts from anon, authenticated;

create or replace function public.srv_ghost_try(p_key text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r ghost_attempts;
begin
  delete from ghost_attempts where updated_at < now() - interval '1 day';
  insert into ghost_attempts (key) values (p_key) on conflict (key) do nothing;
  select * into r from ghost_attempts where key = p_key for update;
  if r.locked_until > now() then return jsonb_build_object('locked_until', r.locked_until); end if;
  if r.fails + 1 >= 5 then
    update ghost_attempts set fails = 0, locked_until = now() + interval '15 minutes', updated_at = now() where key = p_key;
    return jsonb_build_object('ok', true, 'last', true, 'until', now() + interval '15 minutes');
  end if;
  update ghost_attempts set fails = r.fails + 1, locked_until = null, updated_at = now() where key = p_key;
  return jsonb_build_object('ok', true, 'last', false);
end $$;

revoke execute on function public.srv_account_gfiles(uuid), public.srv_account_cleanup(uuid), public.srv_ghost_try(text) from public, anon, authenticated;
grant execute on function public.srv_account_gfiles(uuid), public.srv_account_cleanup(uuid), public.srv_ghost_try(text) to service_role;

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

revoke execute on function public.dk_put(uuid, jsonb), public.dk_drop(uuid), public.g_keys(uuid), public.g_key_put(uuid, int, boolean, uuid, jsonb) from public, anon;
grant execute on function public.dk_put(uuid, jsonb), public.dk_drop(uuid), public.g_keys(uuid), public.g_key_put(uuid, int, boolean, uuid, jsonb) to authenticated;

/* ---------- Indizes auf Fremdschlüsseln (2026-12-15) ---------- */
-- Ändert keine Daten und lässt sich jederzeit mit DROP INDEX zurücknehmen.
create index if not exists blocks_blocked on public.blocks (blocked);
create index if not exists group_files_author on public.group_files (author);
create index if not exists group_pages_author on public.group_pages (author);
create index if not exists group_pages_edited_by on public.group_pages (edited_by);
create index if not exists group_posts_author on public.group_posts (author);
create index if not exists group_reactions_user on public.group_reactions (user_id);
create index if not exists groups_owner on public.groups (owner);
create index if not exists shares_owner on public.shares (owner);
create index if not exists group_keys_user on public.group_keys (user_id);

/* ---------- Angemeldete Geräte (hk-v68) ---------- */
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

-- Ältere Beiträge für ein Mitglied an oder aus (nur der Ersteller). Aus bei jemandem, der schon dabei ist: ältere Beiträge
-- kommen nicht mehr an; Schlüssel, die das Gerät schon hat, lassen sich nicht zurückholen.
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

/* ---------- Push: Schlüssel (hk-v73) ---------- */
create table if not exists public.push_cfg (
  id boolean primary key default true check (id),
  vapid_public text not null,
  vapid_private text not null,
  subject text not null default 'https://joulender.github.io',
  cron_secret text not null
);
alter table public.push_cfg enable row level security;
revoke all on public.push_cfg from anon, authenticated;

create or replace function public.push_cfg() returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object('pub', vapid_public, 'priv', vapid_private, 'sub', subject, 'secret', cron_secret) from push_cfg where id;
$$;
revoke execute on function public.push_cfg() from public, anon, authenticated;
grant execute on function public.push_cfg() to service_role;

/* ==================== hk-v74: Sicherheit (gleich wie migrations/2026-12-27_sicherheit.sql) ==================== */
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

/* ---------- Sicherheit 2026-12-29 (hk-v78) ---------- */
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

/* ==================== hk-v80: KI-Konnektor (gleich wie migrations/2026-12-29b_mcp.sql) ==================== */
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
