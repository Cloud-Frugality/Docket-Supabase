-- Docket for assistants in three layers: an app gets only what all three allow.
-- 1. The organisation: the assistants switch, and under it each service (Claude, ChatGPT, Gemini, Copilot,
--    other apps) on or off with its own list of abilities (assistant_services; a service left out is off).
-- 2. The person: their own switch, off until they turn it on, and their own list (assistant_preferences).
-- 3. The connection: the approval they gave the app in Docket, as before.
-- assistant_abilities stops being used and stays, as nothing is dropped.

create or replace function private.assistant_services_ok(p jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select jsonb_typeof(p) = 'object'
     and not exists (
       select 1 from jsonb_each(p) e
        where e.key not in ('anthropic', 'openai', 'google', 'microsoft', 'other')
           or case when jsonb_typeof(e.value) <> 'array' then true
              else exists (select 1 from jsonb_array_elements(e.value) a
                            where jsonb_typeof(a) <> 'string'
                               or (a #>> '{}') <> all (array['files.find', 'files.read', 'files.upload', 'files.details', 'files.organise',
                                    'places.see', 'places.folders', 'places.records', 'places.edit', 'boards.see', 'boards.comment',
                                    'boards.cards', 'boards.create', 'boards.manage', 'people.see', 'audit.read']))
              end)
$$;

alter table public.organisations add column assistant_services jsonb not null default '{}'::jsonb
  constraint organisations_assistant_services_check check (private.assistant_services_ok(assistant_services));

-- What has been ticked so far is Claude's, the one service it has been tried with. The others start off.
update public.organisations
   set assistant_services = jsonb_build_object('anthropic', to_jsonb(assistant_abilities))
 where cardinality(assistant_abilities) > 0;

create table public.assistant_preferences (
  user_id uuid primary key references public.profiles (id) on delete cascade,
  enabled boolean not null default false,
  abilities text[] not null default '{}'
    check (abilities <@ array['files.find', 'files.read', 'files.upload', 'files.details', 'files.organise', 'places.see',
      'places.folders', 'places.records', 'places.edit', 'boards.see', 'boards.comment', 'boards.cards', 'boards.create',
      'boards.manage', 'people.see', 'audit.read']::text[]),
  updated_at timestamptz not null default now()
);
-- Saved through connection_administration; a person sees and changes only their own.
alter table public.assistant_preferences enable row level security;
create policy "own row" on public.assistant_preferences for select to authenticated
  using (user_id = (select auth.uid()));
create policy "own row insert" on public.assistant_preferences for insert to authenticated
  with check (user_id = (select auth.uid()));
create policy "own row update" on public.assistant_preferences for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

-- Whoever has an app connected now keeps it working: on, with what the organisation allowed.
insert into public.assistant_preferences (user_id, enabled, abilities)
select distinct a.user_id, true, (select o.assistant_abilities from public.organisations o order by o.created_at limit 1)
  from public.assistant_approvals a
  join public.profiles p on p.id = a.user_id
 where a.revoked_at is null and a.approved_at > now() - interval '14 days'
on conflict (user_id) do nothing;

-- As before, and the app's return addresses, which say which service it is.
create or replace function public.bind_assistant_session(p_user uuid, p_client uuid, p_session uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_created timestamptz;
  v_row public.assistant_approvals;
begin
  select s.created_at into v_created from auth.sessions s
   where s.id = p_session and s.user_id = p_user and s.oauth_client_id = p_client;
  if not found then
    return null;
  end if;

  select a.* into v_row from public.assistant_approvals a where a.session_id = p_session and a.revoked_at is null;
  if not found then
    update public.assistant_approvals a
       set session_id = p_session, bound_at = now()
     where a.id = (select b.id from public.assistant_approvals b
                    where b.user_id = p_user and b.client_id = p_client and b.session_id is null and b.revoked_at is null
                      and b.approved_at <= v_created and b.approved_at >= v_created - interval '15 minutes'
                    order by b.approved_at, b.id
                    limit 1
                    for update)
       and a.session_id is null
    returning a.* into v_row;
    if not found then
      select a.* into v_row from public.assistant_approvals a where a.session_id = p_session and a.revoked_at is null;
      if not found then
        return null;
      end if;
    end if;
  end if;
  if v_row.user_id <> p_user or v_row.client_id <> p_client then
    return null;
  end if;

  return (select jsonb_build_object(
    'approvedAt', v_row.approved_at,
    'sessionCreatedAt', v_created,
    'clientName', c.client_name,
    'redirectUris', c.redirect_uris)
    from (select 1) one left join auth.oauth_clients c on c.id = p_client);
end;
$$;
revoke execute on function public.bind_assistant_session(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.bind_assistant_session(uuid, uuid, uuid) to service_role;

-- As before, and all the app's return addresses, not only the one this request uses.
create or replace function public.assistant_authorization(p_authorization_id text)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'userId', a.user_id,
    'clientId', a.client_id,
    'clientName', c.client_name,
    'redirectUri', a.redirect_uri,
    'clientRedirectUris', c.redirect_uris,
    'status', a.status::text,
    'expired', a.expires_at <= now())
    from auth.oauth_authorizations a
    left join auth.oauth_clients c on c.id = a.client_id
   where a.authorization_id = p_authorization_id
$$;
revoke execute on function public.assistant_authorization(text) from public, anon, authenticated;
grant execute on function public.assistant_authorization(text) to service_role;

-- As before, with the services kept unless sent; assistant_abilities is no longer written. Same arguments,
-- so its grants stay.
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
