-- hk-v73: Schlüssel für Erinnerungen per Push in der Datenbank statt als Edge-Function-Secrets. Kann mehrfach laufen.
-- Nur der Server (service_role) und der Minutentakt (pg_cron) lesen die Tabelle. Werte NICHT ins Repo schreiben.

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
