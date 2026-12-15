-- Fehlende Indizes auf Fremdschlüsseln (Supabase-Prüfbericht, 15.12.2026).
-- Ohne Index muss die Datenbank beim Löschen eines Kontos/einer Gruppe und bei Abfragen nach Autor/Besitzer
-- die ganze Tabelle durchsuchen. Bei wenigen Nutzern egal, mit mehr Familien spürbar langsamer.
-- Ändert keine Daten und lässt sich jederzeit mit DROP INDEX zurücknehmen.
-- Erst NACH 2026-12-15_gruppen_e2e.sql einspielen (braucht die Tabelle group_keys).
create index if not exists blocks_blocked on public.blocks (blocked);
create index if not exists group_files_author on public.group_files (author);
create index if not exists group_pages_author on public.group_pages (author);
create index if not exists group_pages_edited_by on public.group_pages (edited_by);
create index if not exists group_posts_author on public.group_posts (author);
create index if not exists group_reactions_user on public.group_reactions (user_id);
create index if not exists groups_owner on public.groups (owner);
create index if not exists shares_owner on public.shares (owner);
create index if not exists group_keys_user on public.group_keys (user_id);

-- g_files_gone: nur noch für (ehemalige) Mitglieder der Gruppe, nicht für jeden angemeldeten Nutzer.
create or replace function public.g_files_gone(p_group uuid, p_paths text[]) returns void
language sql security definer set search_path = public as $$
  delete from group_files f where f.group_id = p_group and f.path = any(p_paths)
    -- Nur wer zur Gruppe gehört oder gehört hat (auch nach Verlassen oder Löschen der Gruppe), nicht Fremde
    and exists (select 1 from group_members m where m.group_id = p_group and m.user_id = me())
    and not exists (select 1 from storage.objects o where o.bucket_id = 'gmedia' and o.name = f.path)
    and (f.post_id is null or exists (select 1 from groups g where g.id = p_group and g.deleted) or not exists (select 1 from group_posts p where p.id = f.post_id and not p.deleted))
$$;
