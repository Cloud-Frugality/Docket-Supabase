-- Docket for assistants: Claude, Copilot and the like search and read Docket as the person signed in, through
-- the mcp function, signed in by Supabase Auth's OAuth server. Its tokens are always aal1, so someone with
-- only a stolen password could approve an app through Auth directly and skip MFA. So Docket keeps its own
-- ledger of approvals, made only through connection_administration with the app's aal2 token, and mcp takes
-- an OAuth token only when its session is bound to one. Nothing is dropped.

-- off: no assistant gets in. read: they search and read. change: they may also comment and add cards.
alter table public.organisations add column assistants text not null default 'off'
  check (assistants in ('off', 'read', 'change'));

create table public.assistant_approvals (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  -- The OAuth app (auth.oauth_clients). No foreign key: Auth's tables are Auth's.
  client_id uuid not null,
  authorization_id text not null unique,
  approved_at timestamptz not null default now(),
  -- The Auth session the app signed in to with this approval, once it has.
  session_id uuid unique,
  bound_at timestamptz,
  revoked_at timestamptz
);
-- Read and written by the Edge Functions only, so no policies.
alter table public.assistant_approvals enable row level security;
revoke all on public.assistant_approvals from anon, authenticated;
create index assistant_approvals_unbound on public.assistant_approvals (user_id, client_id, approved_at)
  where session_id is null and revoked_at is null;

-- The approval an OAuth session stands on. One already bound to the session is it; else the earliest unbound
-- approval of that person and app made in the 15 minutes before the session started is bound to it now.
-- Null when there is none, and the token is refused. Two requests binding at once queue on the row, and the
-- one that waited finds the other's binding.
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

  return jsonb_build_object(
    'approvedAt', v_row.approved_at,
    'sessionCreatedAt', v_created,
    'clientName', (select c.client_name from auth.oauth_clients c where c.id = p_client));
end;
$$;
revoke execute on function public.bind_assistant_session(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.bind_assistant_session(uuid, uuid, uuid) to service_role;

-- Ends one app's connection for one person: the ledger's approvals, Auth's consent and the app's sessions,
-- so it has to ask again. Used when a connection has run its 14 days.
create or replace function public.end_assistant_connection(p_user uuid, p_client uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.assistant_approvals set revoked_at = now()
   where user_id = p_user and client_id = p_client and revoked_at is null;
  update auth.oauth_consents set revoked_at = now()
   where user_id = p_user and client_id = p_client and revoked_at is null;
  delete from auth.sessions where user_id = p_user and oauth_client_id = p_client;
end;
$$;
revoke execute on function public.end_assistant_connection(uuid, uuid) from public, anon, authenticated;
grant execute on function public.end_assistant_connection(uuid, uuid) to service_role;

-- One sign-in request as Auth keeps it, with its app. Null when there is none. The function checks it is
-- the caller's.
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
    'status', a.status::text,
    'expired', a.expires_at <= now())
    from auth.oauth_authorizations a
    left join auth.oauth_clients c on c.id = a.client_id
   where a.authorization_id = p_authorization_id
$$;
revoke execute on function public.assistant_authorization(text) from public, anon, authenticated;
grant execute on function public.assistant_authorization(text) to service_role;

-- The apps a person has connected and not taken back. Last used is the latest of when a session of the app
-- last changed (a token refreshed) and when one was bound to an approval.
create or replace function public.assistant_connections(p_user uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'clientId', k.id,
           'name', k.client_name,
           'redirectUris', to_jsonb(k.redirect_uris),
           'connectedAt', c.granted_at,
           'lastUsedAt', greatest(
             (select max(greatest(s.created_at, s.updated_at)) from auth.sessions s where s.user_id = p_user and s.oauth_client_id = k.id),
             (select max(a.bound_at) from public.assistant_approvals a where a.user_id = p_user and a.client_id = k.id)))
           order by k.client_name, k.id), '[]'::jsonb)
    from auth.oauth_consents c
    join auth.oauth_clients k on k.id = c.client_id
   where c.user_id = p_user and c.revoked_at is null and k.deleted_at is null
$$;
revoke execute on function public.assistant_connections(uuid) from public, anon, authenticated;
grant execute on function public.assistant_connections(uuid) to service_role;

-- As before, and the assistants setting, kept unless sent. Same arguments, so its grants stay.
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
