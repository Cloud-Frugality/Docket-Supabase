-- Folders become the third level beside clients and engagements: the organisation's own words for one and
-- many, and its icon, as the other two have.
alter table public.organisations
  add column folder_term text not null default 'Folder',
  add column folders_term text not null default 'Folders',
  add column folder_icon text not null default 'E8B7' check (folder_icon ~ '^[0-9A-F]{4}$');

-- As before, and the folder's words and icon, each kept unless sent. Same arguments, so its grants stay.
create or replace function public.save_organisation(
  p_organisation_id uuid,
  p_settings jsonb,
  p_upload jsonb,
  p_country text,
  p_lock_country boolean,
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
         client_icon = coalesce(p_settings ->> 'client_icon', client_icon),
         engagement_icon = coalesce(p_settings ->> 'engagement_icon', engagement_icon),
         folder_term = coalesce(p_settings ->> 'folder_term', folder_term),
         folders_term = coalesce(p_settings ->> 'folders_term', folders_term),
         folder_icon = coalesce(p_settings ->> 'folder_icon', folder_icon),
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
  perform public.save_organisation_locale(p_country, p_lock_country, p_actor);
end;
$$;
