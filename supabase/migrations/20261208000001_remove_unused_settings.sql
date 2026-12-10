-- Settings nothing uses any more go: our own companies (legal entities with no
-- client) and everything that named one, the default currency, business units,
-- the Bug Reports and Feature Requests access entities, and a role's landing
-- page. A client's own legal entities stay, and so does an engagement's client
-- entity.

-- ---------------------------------------------------------------- our companies
-- The sync log's engagement trigger names our_entity_id, so it is made again without it.
drop trigger log_sync_update on public.engagements;
alter table public.engagements drop column our_entity_id;
create trigger log_sync_update after update of client_id, name, status, country_code, start_date, end_date, archived_at, archived_by,
  team_id, engagement_type_id, reference, description, updated_at, updated_by, client_entity_id, restricted, on_hold
  on public.engagements
  for each row execute function public.log_sync();

alter table public.teams drop column default_entity_id;
alter table public.profiles drop column employing_entity_id;

delete from public.legal_entities where client_id is null;
drop policy "own legal entities readable by signed-in users" on public.legal_entities;
drop index public.legal_entities_one_own_default;
-- Every entity is a client's now.
alter table public.legal_entities alter column client_id set not null;

drop function public.save_team_settings(uuid, uuid, text, uuid[], uuid);
create function public.save_team_settings(
  p_team_id uuid,
  p_email text,
  p_approver_ids uuid[],
  p_actor uuid
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.teams
     set email = coalesce(p_email, ''), updated_at = now(), updated_by = p_actor
   where id = p_team_id;
  if not found then
    raise exception 'Team not found.';
  end if;
  delete from public.team_approvers where team_id = p_team_id;
  insert into public.team_approvers (team_id, profile_id, created_by)
  select distinct p_team_id, a, p_actor from unnest(coalesce(p_approver_ids, '{}')) as a;
end;
$$;
revoke execute on function public.save_team_settings(uuid, text, uuid[], uuid) from public, anon, authenticated;

-- As before, without the employing entity.
create or replace function public.save_person(p_user uuid, p_profile jsonb, p_role_ids uuid[], p_actor uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  p jsonb := coalesce(p_profile, '{}'::jsonb);
begin
  update public.profiles
     set first_name = case when p ? 'first_name' then p ->> 'first_name' else first_name end,
         last_name = case when p ? 'last_name' then p ->> 'last_name' else last_name end,
         phone = case when p ? 'phone' then coalesce(p ->> 'phone', '') else phone end,
         country_code = case when p ? 'country_code' then coalesce(p ->> 'country_code', '') else country_code end,
         delegate_id = case when p ? 'delegate_id' then (p ->> 'delegate_id')::uuid else delegate_id end,
         can_sign = case when p ? 'can_sign' then coalesce((p ->> 'can_sign')::boolean, false) else can_sign end,
         signing_limit = case when p ? 'signing_limit' then (p ->> 'signing_limit')::numeric else signing_limit end,
         expires_at = case when p ? 'expires_at' then (p ->> 'expires_at')::date else expires_at end,
         updated_by = p_actor
   where id = p_user;
  if not found then
    return false;
  end if;
  if p_role_ids is not null then
    delete from public.user_access_roles where user_id = p_user;
    insert into public.user_access_roles (user_id, role_id, created_by)
    select distinct p_user, r, p_actor from unnest(p_role_ids) as r;
  end if;
  return true;
end;
$$;
revoke execute on function public.save_person(uuid, jsonb, uuid[], uuid) from public, anon, authenticated;
grant execute on function public.save_person(uuid, jsonb, uuid[], uuid) to service_role;

-- ---------------------------------------------------------------- currency
drop function public.save_organisation(uuid, jsonb, jsonb, text, boolean, text, boolean, uuid);
drop function public.save_organisation_locale(text, boolean, text, boolean, uuid);
drop function public.organisation_locale_drift(text, text);
alter table public.organisations drop column default_currency, drop column lock_currency;
alter table public.teams drop column default_currency;

create function public.organisation_locale_drift(p_country text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'country', (select count(*) from public.clients where country_code <> p_country)
             + (select count(*) from public.engagements where country_code <> p_country)
             + (select count(*) from public.teams where country_code <> p_country)
             + (select count(*) from public.profiles where country_code <> '' and country_code <> p_country)
             + (select count(*) from public.legal_entities where country_code <> '' and country_code <> p_country)
  )
$$;

create function public.save_organisation_locale(p_country text, p_lock_country boolean, p_actor uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.organisations
     set default_country_code = p_country, lock_country = p_lock_country, updated_at = now(), updated_by = p_actor
   where true;
  if p_lock_country then
    update public.clients set country_code = p_country where country_code <> p_country;
    update public.engagements set country_code = p_country where country_code <> p_country;
    update public.teams set country_code = p_country where country_code <> p_country;
    update public.profiles set country_code = p_country where country_code <> '' and country_code <> p_country;
    update public.legal_entities set country_code = p_country where country_code <> '' and country_code <> p_country;
  end if;
end;
$$;
revoke execute on function public.organisation_locale_drift(text), public.save_organisation_locale(text, boolean, uuid)
  from public, anon, authenticated;

create function public.save_organisation(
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
revoke execute on function public.save_organisation(uuid, jsonb, jsonb, text, boolean, uuid) from public, anon, authenticated;
grant execute on function public.save_organisation(uuid, jsonb, jsonb, text, boolean, uuid) to service_role;

-- As before, without the currency.
create or replace function public.caller_context(p_user uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'active', c.active,
    'globalAdmin', c.global_admin,
    'teams', coalesce((select jsonb_agg(jsonb_build_object('teamId', m.team_id, 'role', m.role)) from public.team_members m where m.user_id = p_user), '[]'::jsonb),
    'levels', coalesce((select jsonb_object_agg(e.entity, jsonb_build_object('read', l.read_level, 'write', l.write_level, 'delete', l.delete_level))
                          from (select distinct p.entity from public.access_role_permissions p) e
                          cross join lateral public.caller_permission_levels(p_user, e.entity) l), '{}'::jsonb),
    'organisation', (select jsonb_build_object(
                       'defaultCountryCode', o.default_country_code, 'lockCountry', o.lock_country,
                       'timeZone', o.time_zone, 'dateFormat', o.date_format,
                       'clientsEnabled', o.clients_enabled, 'engagementsEnabled', o.engagements_enabled,
                       'allowSelfApproval', o.allow_self_approval)
                       from public.organisations o order by o.created_at limit 1),
    'access', jsonb_build_object('addedIds', to_jsonb(c.added_ids), 'sharedIds', to_jsonb(c.shared_ids)))
  from private.access_context(p_user) c
$$;
revoke execute on function public.caller_context(uuid) from public, anon, authenticated;
grant execute on function public.caller_context(uuid) to service_role;

-- ---------------------------------------------------------------- business units
-- Every active engagement type and category is offered to every team.
drop function public.replace_engagement_type_units(uuid, uuid[]);
drop function public.replace_document_category_links(uuid, uuid[], uuid[]);
drop table public.engagement_type_business_units;
drop table public.document_category_business_units;
alter table public.teams drop column business_unit_id;
drop table public.business_units;

create function public.replace_document_category_links(p_category_id uuid, p_type_ids uuid[])
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  delete from public.document_category_engagement_types where category_id = p_category_id;
  insert into public.document_category_engagement_types (category_id, engagement_type_id)
  select distinct p_category_id, t from unnest(coalesce(p_type_ids, '{}')) as t;
end;
$$;
revoke execute on function public.replace_document_category_links(uuid, uuid[]) from public, anon, authenticated;

-- ---------------------------------------------------------------- access roles
delete from public.access_role_permissions where entity in ('Bug Reports', 'Feature Requests');

-- Nothing reads Delete on Users & Access Roles, and deleting a client or
-- engagement outright stays with the built-in Administrator.
update public.access_role_permissions p
   set delete_level = 0
  from public.access_roles r
 where r.id = p.role_id
   and not r.is_system
   and p.entity in ('Users & Access Roles', 'Clients', 'Engagements')
   and p.delete_level <> 0;

drop function public.save_access_role(uuid, text, boolean, text, jsonb, uuid);
alter table public.access_roles drop column landing_path;

create function public.save_access_role(
  p_role_id uuid,
  p_name text,
  p_enabled boolean,
  p_rows jsonb,
  p_actor uuid
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  if p_role_id is null then
    insert into public.access_roles (name, enabled, created_by)
    values (p_name, p_enabled, p_actor)
    returning id into v_id;
  else
    update public.access_roles
       set name = p_name, enabled = p_enabled, updated_at = now(), updated_by = p_actor
     where id = p_role_id and not is_system
    returning id into v_id;
    if v_id is null then
      return null;
    end if;
    delete from public.access_role_permissions where role_id = v_id;
  end if;
  insert into public.access_role_permissions (role_id, entity, read_level, write_level, delete_level)
  select v_id, r.entity, r.read_level, r.write_level, r.delete_level
    from jsonb_to_recordset(coalesce(p_rows, '[]'::jsonb))
      as r(entity text, read_level smallint, write_level smallint, delete_level smallint);
  return v_id;
end;
$$;
revoke execute on function public.save_access_role(uuid, text, boolean, jsonb, uuid) from public, anon, authenticated;
grant execute on function public.save_access_role(uuid, text, boolean, jsonb, uuid) to service_role;
