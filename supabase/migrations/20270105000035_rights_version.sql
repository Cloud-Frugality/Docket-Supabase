-- Each function instance keeps a caller's rights (caller_context) for a few seconds, and a forget reaches only
-- the instance that made the change, so a read elsewhere could use rights up to 5 seconds after they were taken
-- away (scan 3 F31). Now every person has a rights version that moves on whenever anything caller_context reads
-- about them changes, caller_gate hands it out on every request, and a kept context is used only while it holds.
--
-- What caller_context reads, and what moves the version on:
--   profiles.status                       the person
--   user_access_roles                     the person
--   access_roles.enabled                  everyone holding the role
--   access_role_permissions               everyone holding the role (global admin comes from these too)
--   team_members                          the person
--   document_access                       the person listed, or everyone in the team listed
--   organisations' settings and switches  everyone (one shared version, added to each person's)
-- A place's restriction or team only ever adds to what a team's access row reaches, and an access that runs
-- out by its date changes nothing in a table, so neither moves it; the functions' 5 seconds still bound those.

create table private.rights_versions (
  user_id uuid primary key,
  version bigint not null default 0
);
revoke all on private.rights_versions from public, anon, authenticated;

-- The row everyone shares, for the organisation's settings: a person's version is theirs plus this one.
create function private.everyone_rights() returns uuid
language sql
immutable
set search_path = ''
as $$ select '00000000-0000-0000-0000-000000000000'::uuid $$;

create function private.bump_rights(p_users uuid[])
returns void
language sql
security definer
set search_path = ''
as $$
  insert into private.rights_versions (user_id, version)
  -- In id order, so two changes bumping the same people lock their rows in the same order.
  select distinct u, 1 from unnest(p_users) u where u is not null order by u
  on conflict (user_id) do update set version = private.rights_versions.version + 1;
$$;
revoke execute on function private.bump_rights(uuid[]) from public, anon, authenticated;

-- A person's own rows: their status, roles, teams.
create function private.rights_changed_for_person()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_table_name = 'profiles' then
    perform private.bump_rights(array[new.id]);
  elsif tg_op = 'INSERT' then
    perform private.bump_rights(array[new.user_id]);
  elsif tg_op = 'DELETE' then
    perform private.bump_rights(array[old.user_id]);
  else
    perform private.bump_rights(array[old.user_id, new.user_id]);
  end if;
  return null;
end;
$$;

create trigger rights_version after update of status on public.profiles
  for each row when (old.status is distinct from new.status) execute function private.rights_changed_for_person();
create trigger rights_version after insert or update or delete on public.user_access_roles
  for each row execute function private.rights_changed_for_person();
create trigger rights_version after insert or update or delete on public.team_members
  for each row execute function private.rights_changed_for_person();

-- A role switched on or off, or its grants changed: everyone holding it. A deleted role takes its holders'
-- user_access_roles rows with it, and those bump them.
create function private.rights_changed_for_role()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_roles uuid[];
begin
  if tg_table_name = 'access_roles' then
    v_roles := array[new.id];
  elsif tg_op = 'INSERT' then
    v_roles := array[new.role_id];
  elsif tg_op = 'DELETE' then
    v_roles := array[old.role_id];
  else
    v_roles := array[old.role_id, new.role_id];
  end if;
  perform private.bump_rights(array(select ua.user_id from public.user_access_roles ua where ua.role_id = any(v_roles)));
  return null;
end;
$$;

create trigger rights_version after update of enabled on public.access_roles
  for each row when (old.enabled is distinct from new.enabled) execute function private.rights_changed_for_role();
create trigger rights_version after insert or update or delete on public.access_role_permissions
  for each row execute function private.rights_changed_for_role();

-- An access row: the person it lists, or everyone in the team it lists. Who added it matters to a team's row
-- (their own isn't counted for them), and they are in the team.
create function private.rights_changed_for_access()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_people uuid[] := '{}';
  v_teams uuid[] := '{}';
begin
  if tg_op in ('UPDATE', 'DELETE') then
    v_people := v_people || old.profile_id || old.added_by;
    v_teams := v_teams || old.team_id;
  end if;
  if tg_op in ('UPDATE', 'INSERT') then
    v_people := v_people || new.profile_id || new.added_by;
    v_teams := v_teams || new.team_id;
  end if;
  perform private.bump_rights(v_people || array(select m.user_id from public.team_members m where m.team_id = any(v_teams)));
  return null;
end;
$$;

create trigger rights_version after insert or update or delete on public.document_access
  for each row execute function private.rights_changed_for_access();

-- The organisation's settings caller_context returns, and the switches that turn Clients and Engagements off.
create function private.rights_changed_for_everyone()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.bump_rights(array[private.everyone_rights()]);
  return null;
end;
$$;

create trigger rights_version
  after update of clients_enabled, engagements_enabled, default_country_code, lock_country, time_zone, date_format, allow_self_approval
  on public.organisations
  for each statement execute function private.rights_changed_for_everyone();

-- caller_gate as it was, with the caller's rights version added. Its other answers are unchanged, so a function
-- deployed before this reads it as before.
create or replace function public.caller_gate(p_user uuid, p_session uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'status', (select p.status from public.profiles p where p.id = p_user),
    'session', p_session is not null and exists (
      select 1 from auth.sessions s
       where s.id = p_session and s.user_id = p_user and (s.not_after is null or s.not_after > now())
         and s.created_at > now() - interval '14 days'),
    'suspended', exists (select 1 from public.organisations o where o.suspended_at is not null),
    'rights', coalesce((select v.version from private.rights_versions v where v.user_id = p_user), 0)
            + coalesce((select v.version from private.rights_versions v where v.user_id = private.everyone_rights()), 0));
$$;
revoke execute on function public.caller_gate(uuid, uuid) from public, anon, authenticated;
grant execute on function public.caller_gate(uuid, uuid) to service_role;
