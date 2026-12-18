-- Who may read the audit log beyond their own files and cards. A team's admins read their team's lines.
-- A project owner reads one engagement's lines, and an auditor reads every line; neither gives anything
-- else: no files, no settings. Both lists are saved whole, in one function that writes the audit line in
-- the same transaction, so a change that can't be recorded isn't made.

create table public.engagement_owners (
  engagement_id uuid not null references public.engagements (id) on delete cascade,
  profile_id uuid not null references public.profiles (id) on delete cascade,
  added_by uuid references public.profiles (id) on delete set null,
  added_at timestamptz not null default now(),
  primary key (engagement_id, profile_id)
);
create index engagement_owners_profile on public.engagement_owners (profile_id);
-- Read and written by the Edge Functions only, so no policies.
alter table public.engagement_owners enable row level security;

create table public.auditors (
  profile_id uuid primary key references public.profiles (id) on delete cascade,
  added_by uuid references public.profiles (id) on delete set null,
  added_at timestamptz not null default now()
);
alter table public.auditors enable row level security;

create trigger notify_invalidate after insert or update or delete on public.engagement_owners
  for each statement execute function public.notify_invalidate();
create trigger notify_invalidate after insert or update or delete on public.auditors
  for each statement execute function public.notify_invalidate();

-- The names of these people, by name, for a line's detail.
create or replace function private.people_names(p_people uuid[])
returns text
language sql
stable
set search_path = ''
as $$
  select string_agg(n.name, ', ' order by n.name)
    from (select coalesce(private.person_name(u), 'Unknown') as name from unnest(p_people) u) n
$$;
revoke execute on function private.people_names(uuid[]) from public, anon, authenticated;
grant execute on function private.people_names(uuid[]) to service_role;

-- What a whole-list save changed, as "Added: A, B. Removed: C."; null when nothing did.
create or replace function private.list_change(p_added uuid[], p_removed uuid[])
returns text
language sql
stable
set search_path = ''
as $$
  select nullif(concat_ws(' ',
    case when cardinality(p_added) > 0 then 'Added: ' || private.people_names(p_added) || '.' end,
    case when cardinality(p_removed) > 0 then 'Removed: ' || private.people_names(p_removed) || '.' end), '')
$$;
revoke execute on function private.list_change(uuid[], uuid[]) from public, anon, authenticated;
grant execute on function private.list_change(uuid[], uuid[]) to service_role;

-- An engagement's owners, replaced whole. Returns whether anything changed; a save that changes nothing
-- writes no line.
create or replace function public.replace_engagement_owners(p_engagement uuid, p_owners uuid[], p_actor uuid)
returns boolean
language plpgsql
set search_path = ''
as $$
declare
  v_name text;
  v_added uuid[];
  v_removed uuid[];
begin
  select e.name into v_name from public.engagements e where e.id = p_engagement for update;
  if not found then
    raise exception 'engagement_not_found';
  end if;
  v_added := array(select distinct u from unnest(p_owners) u
                    where not exists (select 1 from public.engagement_owners o where o.engagement_id = p_engagement and o.profile_id = u));
  v_removed := array(select o.profile_id from public.engagement_owners o
                      where o.engagement_id = p_engagement and o.profile_id <> all (p_owners));
  if cardinality(v_added) = 0 and cardinality(v_removed) = 0 then
    return false;
  end if;
  perform public.write_audit(p_actor, 'project_owners_set', 'engagement', p_engagement, v_name, private.list_change(v_added, v_removed));
  delete from public.engagement_owners where engagement_id = p_engagement and profile_id = any (v_removed);
  insert into public.engagement_owners (engagement_id, profile_id, added_by)
  select p_engagement, u, p_actor from unnest(v_added) u;
  return true;
end;
$$;

-- The auditors, replaced whole. Returns whether anything changed.
create or replace function public.replace_auditors(p_people uuid[], p_actor uuid)
returns boolean
language plpgsql
set search_path = ''
as $$
declare
  v_added uuid[];
  v_removed uuid[];
begin
  -- One save at a time, so two never work from the same list.
  lock table public.auditors in share row exclusive mode;
  v_added := array(select distinct u from unnest(p_people) u
                    where not exists (select 1 from public.auditors a where a.profile_id = u));
  v_removed := array(select a.profile_id from public.auditors a where a.profile_id <> all (p_people));
  if cardinality(v_added) = 0 and cardinality(v_removed) = 0 then
    return false;
  end if;
  perform public.write_audit(p_actor, 'auditors_set', 'auditor', null, 'Auditors', private.list_change(v_added, v_removed));
  delete from public.auditors where profile_id = any (v_removed);
  insert into public.auditors (profile_id, added_by)
  select u, p_actor from unnest(v_added) u;
  return true;
end;
$$;

revoke execute on function
  public.replace_engagement_owners(uuid, uuid[], uuid),
  public.replace_auditors(uuid[], uuid)
  from public, anon, authenticated;
grant execute on function
  public.replace_engagement_owners(uuid, uuid[], uuid),
  public.replace_auditors(uuid[], uuid)
  to service_role;
