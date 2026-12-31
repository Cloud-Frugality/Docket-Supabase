-- What the Windows app's sign-in card shows beside its form (Settings, Organisation, Appearance): Docket's monster,
-- nothing, or the organisation's own image, placed by its middle and zoom. The setting is a small object on the
-- organisation (checked in _shared/sign-in-panel.ts); the image is kept apart, as base64, and read on its own, so
-- the organisation's every read stays small. Only the functions reach it.
alter table public.organisations add column if not exists sign_in jsonb not null default '{"panel":"monster"}'::jsonb;

create table if not exists public.organisation_sign_in_images (
  organisation_id uuid primary key references public.organisations(id) on delete cascade,
  image text not null check (length(image) <= 2000004),
  mime text not null check (mime in ('image/png', 'image/jpeg')),
  hash text not null check (hash ~ '^[0-9a-f]{64}$'),
  updated_at timestamptz not null default now(),
  updated_by uuid
);
alter table public.organisation_sign_in_images enable row level security;
revoke all on table public.organisation_sign_in_images from anon, authenticated;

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
         boards_enabled = coalesce((p_settings ->> 'boards_enabled')::boolean, boards_enabled),
         assistants = coalesce(p_settings ->> 'assistants', assistants),
         assistant_services = case when jsonb_typeof(p_settings -> 'assistant_services') = 'object'
           then p_settings -> 'assistant_services'
           else assistant_services end,
         -- Kept unless sent.
         company = case when jsonb_typeof(p_settings -> 'company') = 'object'
           then p_settings -> 'company'
           else company end,
         -- Kept unless sent; an empty one goes back to Docket's blue.
         accent_colour = case when p_settings ? 'accent_colour'
           then nullif(p_settings ->> 'accent_colour', '')
           else accent_colour end,
         -- Kept unless sent; the function has checked its shape (_shared/sign-in-panel.ts).
         sign_in = case when jsonb_typeof(p_settings -> 'sign_in') = 'object'
           then p_settings -> 'sign_in'
           else sign_in end,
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
  -- A new image for the sign-in card, with the setting that names it, or neither.
  if jsonb_typeof(p_settings -> 'sign_in_image') = 'object' then
    insert into public.organisation_sign_in_images (organisation_id, image, mime, hash, updated_at, updated_by)
    values (p_organisation_id, p_settings -> 'sign_in_image' ->> 'image', p_settings -> 'sign_in_image' ->> 'mime',
            p_settings -> 'sign_in_image' ->> 'hash', now(), p_actor)
    on conflict (organisation_id) do update
      set image = excluded.image, mime = excluded.mime, hash = excluded.hash,
          updated_at = excluded.updated_at, updated_by = excluded.updated_by;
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

revoke execute on function public.save_organisation(uuid, jsonb, jsonb, text, boolean, uuid) from public, anon, authenticated;
grant execute on function public.save_organisation(uuid, jsonb, jsonb, text, boolean, uuid) to service_role;
