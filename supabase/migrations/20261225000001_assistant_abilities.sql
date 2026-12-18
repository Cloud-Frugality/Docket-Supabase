-- Docket for assistants: the organisation's setting becomes a switch (off or on) and a list of what assistants
-- may do, ticked one by one, in place of the three levels. What each level allowed is kept as its list.

alter table public.organisations add column assistant_abilities text[] not null default '{}'
  check (assistant_abilities <@ array['files.find', 'files.read', 'files.upload', 'files.organise', 'places.see', 'places.folders',
    'places.records', 'boards.see', 'boards.comment', 'boards.cards', 'boards.create']::text[]);

alter table public.organisations drop constraint organisations_assistants_check;
update public.organisations
   set assistant_abilities = case assistants
         when 'read' then array['files.find', 'files.read', 'places.see', 'boards.see']::text[]
         when 'change' then array['files.find', 'files.read', 'places.see', 'boards.see', 'boards.comment', 'boards.cards']::text[]
         else assistant_abilities end,
       assistants = case when assistants in ('read', 'change') then 'on' else 'off' end;
alter table public.organisations add constraint organisations_assistants_check check (assistants in ('off', 'on'));

-- As before, and the abilities, kept unless sent. Same arguments, so its grants stay.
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
         assistant_abilities = case when jsonb_typeof(p_settings -> 'assistant_abilities') = 'array'
           then array(select jsonb_array_elements_text(p_settings -> 'assistant_abilities'))
           else assistant_abilities end,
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
