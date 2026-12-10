-- Deleting a folder. A folder whose files were all in the recycle bin looked empty but could not be deleted,
-- so the File Explorer drive left such folders behind. Files in the bin no longer keep a folder: they move up
-- to the folder it was in (or its record), so a restore brings them back there. And the organisation may let
-- a folder with files in it be deleted (off unless switched on): every live file under it goes to the recycle
-- bin the same way, and its folders go with it, all in one transaction.

alter table public.organisations
  add column folders_deleted_with_files boolean not null default false;

-- As before, with the new setting saved alongside the others.
create or replace function public.save_organisation(
  p_organisation_id uuid,
  p_settings jsonb,
  p_upload jsonb,
  p_country text,
  p_lock_country boolean,
  p_currency text,
  p_lock_currency boolean,
  p_actor uuid
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.organisations
     set name = p_settings ->> 'name',
         time_zone = p_settings ->> 'time_zone',
         date_format = p_settings ->> 'date_format',
         clients_enabled = (p_settings ->> 'clients_enabled')::boolean,
         engagements_enabled = (p_settings ->> 'engagements_enabled')::boolean,
         folders_enabled = (p_settings ->> 'folders_enabled')::boolean,
         allow_self_approval = (p_settings ->> 'allow_self_approval')::boolean,
         folders_deleted_with_files = coalesce((p_settings ->> 'folders_deleted_with_files')::boolean, folders_deleted_with_files),
         -- Null is a setting here (kept until deleted by hand, kept for good), so these are always sent.
         bin_retention_days = (p_settings ->> 'bin_retention_days')::integer,
         opened_events_keep_months = (p_settings ->> 'opened_events_keep_months')::integer,
         client_term = coalesce(p_settings ->> 'client_term', client_term),
         clients_term = coalesce(p_settings ->> 'clients_term', clients_term),
         engagement_term = coalesce(p_settings ->> 'engagement_term', engagement_term),
         engagements_term = coalesce(p_settings ->> 'engagements_term', engagements_term),
         updated_at = now(), updated_by = p_actor
   where id = p_organisation_id;
  if not found then
    raise exception 'Organisation not found.';
  end if;
  if p_upload is not null then
    perform public.save_upload_rules(
      p_organisation_id,
      array(select jsonb_array_elements_text(p_upload -> 'types')),
      (p_upload ->> 'max_mb')::integer,
      array(select jsonb_array_elements_text(p_upload -> 'mime_types')));
  end if;
  perform public.save_organisation_locale(p_country, p_lock_country, p_currency, p_lock_currency, p_actor);
end;
$$;
revoke execute on function public.save_organisation(uuid, jsonb, jsonb, text, boolean, text, boolean, uuid) from public, anon, authenticated;
grant execute on function public.save_organisation(uuid, jsonb, jsonb, text, boolean, text, boolean, uuid) to service_role;

-- Deletes a folder and every folder under it. p_versions are the live versions under it that the function
-- checked the caller may remove: they go to the recycle bin. Every file under it (those, and any already in
-- the bin) moves to the folder's parent, or onto its record. False, with nothing changed, when a live version
-- under it is not one of p_versions: something was filed there after the check.
create or replace function public.delete_folder_with_files(p_folder uuid, p_versions uuid[], p_by uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_parent uuid;
  v_tree uuid[];
  v_id uuid;
begin
  select parent_id into v_parent from public.document_folders where id = p_folder;
  if not found then
    raise exception 'Folder not found.';
  end if;
  -- Held until the end, so nothing can be filed into them or moved under them meanwhile.
  select array_agg(t.id) into v_tree
    from (select f.id from public.document_folders f where f.path @> array[p_folder] for update) t;

  if exists (
    select 1 from public.file_versions v join public.files f on f.id = v.file_id
     where f.folder_id = any(v_tree) and v.archived_at is null and not (v.id = any(coalesce(p_versions, '{}')))
  ) then
    return false;
  end if;

  -- A file kept out of sight by a lock on one of these folders keeps it: the file is locked itself, for the
  -- people added at or below that lock (the nearest addition each), so moving up shows it to nobody new.
  insert into public.document_access (family_id, profile_id, can_edit)
  select distinct on (f.id, a.profile_id) f.id, a.profile_id, a.can_edit
    from public.files f
    join public.document_access a on a.folder_id = any(f.path)
   where f.folder_id = any(v_tree)
     and f.lock_root = any(v_tree)
     and array_position(f.path, a.folder_id) >= array_position(f.path, f.lock_root)
     and not exists (select 1 from public.document_access own where own.family_id = f.id and own.profile_id = a.profile_id)
   order by f.id, a.profile_id, array_position(f.path, a.folder_id) desc;
  update public.files
     set restricted = true, access_by_admin = true
   where folder_id = any(v_tree) and lock_root = any(v_tree);

  -- One statement, so each file is brought up to date once, after all its versions have gone.
  update public.file_versions v
     set archived_at = now(), archived_by = p_by
    from public.files f
   where f.id = v.file_id and f.folder_id = any(v_tree) and v.id = any(p_versions) and v.archived_at is null;

  update public.files set folder_id = v_parent where folder_id = any(v_tree);

  -- Deepest first: a folder can't go while another is still inside it.
  for v_id in select f.id from public.document_folders f where f.id = any(v_tree) order by cardinality(f.path) desc loop
    delete from public.document_folders where id = v_id;
  end loop;
  return true;
end;
$$;
revoke execute on function public.delete_folder_with_files(uuid, uuid[], uuid) from public, anon, authenticated;
grant execute on function public.delete_folder_with_files(uuid, uuid[], uuid) to service_role;
