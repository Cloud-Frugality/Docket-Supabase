-- Who sees what, worked out for the rows asked about instead of for every
-- place at once. Each folder and file keeps the path down to it (client,
-- engagement, folders, itself) and its nearest lock at or above it
-- (lock_root), kept by triggers; an engagement keeps its nearest lock too.
-- With those and a small summary of the caller (their teams, what they are
-- added to and shared), one row's answer needs no other row, so a list is
-- filtered, ordered and paged at its indexes. place_reach goes.
--
-- The rule is the one in docs/teams-and-locks.md, with three decisions made:
--  - a file's uploader is whoever uploaded its first version, and they get the
--    whole file (every version), not the versions they uploaded;
--  - Can view wins: the nearest place someone is added to, at or below every
--    lock above, decides whether they may change it (team admins and global
--    admins are never narrowed by being added);
--  - someone whose profile is not active sees nothing.

-- ---------------------------------------------------------------- the markers

alter table public.engagements add column lock_root uuid;
alter table public.document_folders add column team_id uuid;
alter table public.document_folders add column path uuid[] not null default '{}';
alter table public.document_folders add column lock_root uuid;
alter table public.files add column path uuid[] not null default '{}';
alter table public.files add column lock_root uuid;

-- Where one client, engagement or folder sits: its team, its path from the
-- client down, ending with itself, and the nearest lock at or above it.
create or replace function private.place_marks(p_client uuid, p_engagement uuid, p_folder uuid, out team uuid, out path uuid[], out lock_root uuid)
language sql
stable
security definer
set search_path = ''
as $$
  select case when p_folder is not null then d.team_id when p_engagement is not null then e.team_id else c.team_id end,
         case when p_folder is not null then d.path when p_engagement is not null then array[e.client_id, e.id] else array[c.id] end,
         case when p_folder is not null then d.lock_root when p_engagement is not null then e.lock_root
              else case when c.restricted then c.id end end
    from (select 1) one
    left join public.document_folders d on d.id = p_folder
    left join public.engagements e on e.id = p_engagement
    left join public.clients c on c.id = p_client
$$;
revoke execute on function private.place_marks(uuid, uuid, uuid) from public, anon, authenticated;

-- Everything under the clients named, worked out again from the top: their
-- engagements' teams and locks, then their folders, then their files. For a
-- lock that changes, a folder that moves or a client that changes team; rows
-- already right are not written.
create or replace function private.refresh_marks(p_clients uuid[])
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.engagements e
     set team_id = c.team_id, lock_root = case when e.restricted then e.id when c.restricted then c.id end
    from public.clients c
   where c.id = e.client_id and c.id = any(p_clients)
     and (e.team_id, e.lock_root) is distinct from (c.team_id, case when e.restricted then e.id when c.restricted then c.id end);

  with recursive tree (id, team, path, lock_root) as (
    select f.id, c.team_id, array[c.id, f.id], case when f.restricted then f.id when c.restricted then c.id end
      from public.document_folders f join public.clients c on c.id = f.client_id
     where f.parent_id is null and f.client_id = any(p_clients)
    union all
    select f.id, e.team_id, array[e.client_id, e.id, f.id], case when f.restricted then f.id else e.lock_root end
      from public.document_folders f join public.engagements e on e.id = f.engagement_id
     where f.parent_id is null and e.client_id = any(p_clients)
    union all
    select f.id, t.team, t.path || f.id, case when f.restricted then f.id else t.lock_root end
      from public.document_folders f join tree t on f.parent_id = t.id
  )
  update public.document_folders d
     set team_id = t.team, path = t.path, lock_root = t.lock_root
    from tree t
   where d.id = t.id and (d.team_id, d.path, d.lock_root) is distinct from (t.team, t.path, t.lock_root);

  with placed as (
    select f.id, coalesce(d.team_id, e.team_id, c.team_id) as team,
           coalesce(d.path, case when f.engagement_id is null then array[c.id] else array[c.id, e.id] end) || f.id as path,
           case when f.restricted then f.id
                when f.folder_id is not null then d.lock_root
                when f.engagement_id is not null then e.lock_root
                when c.restricted then c.id end as lock_root
      from public.files f
      join public.clients c on c.id = f.client_id
      left join public.engagements e on e.id = f.engagement_id
      left join public.document_folders d on d.id = f.folder_id
     where f.client_id = any(p_clients)
  )
  update public.files f
     set team_id = p.team, path = p.path, lock_root = p.lock_root
    from placed p
   where f.id = p.id and (f.team_id, f.path, f.lock_root) is distinct from (p.team, p.path, p.lock_root);
end;
$$;
revoke execute on function private.refresh_marks(uuid[]) from public, anon, authenticated;

-- A new or changed engagement takes its team and lock from its client.
create or replace function private.engagement_marks()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  select case when new.restricted then new.id when c.restricted then c.id end into new.lock_root
    from public.clients c where c.id = new.client_id;
  return new;
end;
$$;
revoke execute on function private.engagement_marks() from public, anon, authenticated;
create trigger engagement_marks before insert or update of client_id, restricted on public.engagements
  for each row execute function private.engagement_marks();

-- A new or moved folder takes its path from the folder or record it sits in.
create or replace function private.folder_marks()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  above record;
begin
  select * into above from private.place_marks(new.client_id, new.engagement_id, new.parent_id);
  -- Nothing above is found while a client is being deleted, and the folder goes with it.
  if above.path is not null then
    new.team_id := above.team;
    new.path := above.path || new.id;
    new.lock_root := case when new.restricted then new.id else above.lock_root end;
  end if;
  return new;
end;
$$;
revoke execute on function private.folder_marks() from public, anon, authenticated;
create trigger folder_marks before insert or update of client_id, engagement_id, parent_id, restricted on public.document_folders
  for each row execute function private.folder_marks();

-- A new or moved file takes its team, path and lock from where it now sits, and
-- an engagement's file its client.
create or replace function private.file_marks()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  above record;
begin
  if new.engagement_id is not null then
    select e.client_id into new.client_id from public.engagements e where e.id = new.engagement_id;
  end if;
  select * into above from private.place_marks(new.client_id, new.engagement_id, new.folder_id);
  -- Nothing above is found while a client is being deleted, and the file goes with it.
  if above.path is not null then
    new.team_id := above.team;
    new.path := above.path || new.id;
    new.lock_root := case when new.restricted then new.id else above.lock_root end;
  end if;
  return new;
end;
$$;
revoke execute on function private.file_marks() from public, anon, authenticated;
create trigger file_marks before insert or update of client_id, engagement_id, folder_id, restricted on public.files
  for each row execute function private.file_marks();

-- When a lock above changes, or something above moves, everything under it is worked out again.
create or replace function private.place_marks_changed()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_table_name = 'clients' then
    perform private.refresh_marks(array[new.id]);
  elsif tg_table_name = 'engagements' then
    if old.client_id <> new.client_id then
      -- Its files are under the new client now.
      update public.files set client_id = new.client_id where engagement_id = new.id;
    end if;
    perform private.refresh_marks(array[old.client_id, new.client_id]);
  else
    perform private.refresh_marks(array[coalesce(new.client_id, (select e.client_id from public.engagements e where e.id = new.engagement_id))]);
  end if;
  return null;
end;
$$;
revoke execute on function private.place_marks_changed() from public, anon, authenticated;
create trigger place_marks_changed after update of restricted, team_id on public.clients
  for each row when (old.restricted is distinct from new.restricted or old.team_id is distinct from new.team_id)
  execute function private.place_marks_changed();
create trigger place_marks_changed after update of restricted, client_id, team_id on public.engagements
  for each row when (old.restricted is distinct from new.restricted or old.client_id is distinct from new.client_id or old.team_id is distinct from new.team_id)
  execute function private.place_marks_changed();
create trigger place_marks_changed after update of restricted, parent_id on public.document_folders
  for each row when (old.restricted is distinct from new.restricted or old.parent_id is distinct from new.parent_id)
  execute function private.place_marks_changed();

-- Everything as it stands now.
select private.refresh_marks(array(select c.id from public.clients c));

create index engagements_lock_root on public.engagements (lock_root) where lock_root is not null;
create index document_folders_team on public.document_folders (team_id);
create index files_path on public.files using gin (path);
-- The few files under a lock, for counting what someone sees beyond the counters.
create index files_locked on public.files (team_id) where lock_root is not null and archived_at is null;

-- ---------------------------------------------------------------- the caller

-- What decides what one person sees, read once a query: whether their profile
-- is active, global admin or not, their teams and the ones they administer,
-- the items they are added to (with Can edit or not) and the items shared with
-- them or a team of theirs that have not run out. A share given to a team by
-- one of its own members opens nothing more to that member.
create type private.access_context as (
  user_id uuid,
  active boolean,
  global_admin boolean,
  team_ids uuid[],
  admin_team_ids uuid[],
  added_ids uuid[],
  added_edit boolean[],
  shared_ids uuid[]
);

create or replace function private.access_context(p_user uuid)
returns private.access_context
language sql
stable
security definer
set search_path = ''
as $$
  select p_user,
         coalesce((select pr.status = 'active' from public.profiles pr where pr.id = p_user), false),
         coalesce((select l.write_level >= 2 from public.caller_permission_levels(p_user, 'Users & Access Roles') l), false),
         array(select m.team_id from public.team_members m where m.user_id = p_user),
         array(select m.team_id from public.team_members m where m.user_id = p_user and m.role = 'team_admin'),
         array(select coalesce(a.client_id, a.engagement_id, a.folder_id, a.family_id) from public.document_access a where a.profile_id = p_user order by a.id),
         array(select a.can_edit from public.document_access a where a.profile_id = p_user order by a.id),
         array(select coalesce(s.client_id, s.engagement_id, s.folder_id, s.family_id) from public.document_shares s
                where (s.profile_id = p_user
                       or (s.team_id in (select m.team_id from public.team_members m where m.user_id = p_user)
                           and s.shared_by is distinct from p_user))
                  and (s.expires_at is null or s.expires_at > now()))
$$;
-- Costly next to a row's check, so the planner works it out once a query, not once a row.
alter function private.access_context(uuid) cost 100000;
revoke execute on function private.access_context(uuid) from public, anon;
grant execute on function private.access_context(uuid) to authenticated, service_role;

-- ---------------------------------------------------------------- the rule for one row

-- Whether an addition reaches past the nearest lock: it must be at or below it.
create or replace function private.added_past_lock(c private.access_context, p_path uuid[], p_lock uuid)
returns boolean
language sql
immutable
as $$
  select exists (select 1 from unnest(c.added_ids) a where array_position(p_path, a) >= array_position(p_path, p_lock))
$$;

-- Can edit, from the nearest item on the path the person is added to that is
-- at or below the nearest lock; null when no addition reaches.
create or replace function private.added_can_edit(c private.access_context, p_path uuid[], p_lock uuid)
returns boolean
language sql
immutable
as $$
  select x.can_edit
    from unnest(c.added_ids, c.added_edit) x (id, can_edit)
   where array_position(p_path, x.id) >= coalesce(array_position(p_path, p_lock), 0)
   order by array_position(p_path, x.id) desc
   limit 1
$$;

-- Whether a person sees an item: a client, engagement or folder (no uploader)
-- or a file. p_path runs from the client down to the item itself; p_lock is
-- the nearest locked item at or above it. Written to be inlined into the query
-- that asks, so only the rare locked row calls anything more.
--
-- No search_path is set here or on the functions below that are meant to be
-- inlined: setting one stops Postgres inlining them. Every name is qualified.
create or replace function private.sees(c private.access_context, p_team uuid, p_path uuid[], p_lock uuid, p_uploader uuid)
returns boolean
language sql
immutable
as $$
  select c.active and (
    c.global_admin
    or p_team = any(c.admin_team_ids)
    or coalesce(p_uploader = c.user_id, false)
    or (p_lock is null and (p_team = any(c.team_ids) or p_path && c.shared_ids or p_path && c.added_ids))
    or (p_lock is not null and p_path && c.added_ids and private.added_past_lock(c, p_path, p_lock)))
$$;

-- Whether they may change it, before their access role caps that. Admins
-- always may. Otherwise the nearest addition decides (Can view wins over what
-- the team would give); then a locked file's uploader; then a team member
-- where nothing is locked.
create or replace function private.can_edit(c private.access_context, p_team uuid, p_path uuid[], p_lock uuid, p_uploader uuid)
returns boolean
language sql
immutable
as $$
  select c.active and (
    c.global_admin
    or p_team = any(c.admin_team_ids)
    or coalesce(
         case when p_path && c.added_ids then private.added_can_edit(c, p_path, p_lock) end,
         (p_uploader = c.user_id and p_lock = p_path[cardinality(p_path)])
           or (p_lock is null and p_team = any(c.team_ids)),
         false))
$$;
revoke execute on function private.added_past_lock(private.access_context, uuid[], uuid), private.added_can_edit(private.access_context, uuid[], uuid),
  private.sees(private.access_context, uuid, uuid[], uuid, uuid), private.can_edit(private.access_context, uuid, uuid[], uuid, uuid) from public, anon;
grant execute on function private.added_past_lock(private.access_context, uuid[], uuid), private.added_can_edit(private.access_context, uuid[], uuid),
  private.sees(private.access_context, uuid, uuid[], uuid, uuid), private.can_edit(private.access_context, uuid, uuid[], uuid, uuid) to authenticated, service_role;

-- ---------------------------------------------------------------- what the functions read

-- The register gains each file's path and nearest lock, at the end.
create or replace view public.document_register
with (security_invoker = true)
as
select case when f.engagement_id is null then 'client' else 'engagement' end as record,
       v.id,
       coalesce(f.engagement_id, f.client_id) as record_id,
       f.client_id,
       coalesce(e.name, c.name) as record_name,
       t.name as work_type,
       f.team_id,
       coalesce(e.archived_at, c.archived_at) as record_archived_at,
       v.file_name, v.content_type, v.size_bytes, v.uploaded_by, v.created_at, v.document_type, v.status, v.reference,
       v.effective_from, v.effective_to, v.note,
       f.id as family_id,
       v.version, v.archived_at, v.archived_by, v.updated_at, v.updated_by,
       v.approval_state, v.submitted_by, v.submitted_at, v.decided_by, v.decided_for, v.decided_at,
       v.decision_comment, v.on_hold, v.retain_until, f.folder_id, v.custom, f.restricted,
       c.name as client_name,
       v.id = f.latest_version_id as is_latest,
       f.version_count::bigint as version_count,
       p.full_name as uploaded_by_name,
       f.uploaded_by as file_uploaded_by,
       f.engagement_id,
       f.access_by_admin,
       v.decided_for_group,
       f.path,
       f.lock_root
  from public.file_versions v
  join public.files f on f.id = v.file_id
  join public.clients c on c.id = f.client_id
  left join public.engagements e on e.id = f.engagement_id
  left join public.engagement_types t on t.id = e.engagement_type_id
  left join public.profiles p on p.id = v.uploaded_by;


drop function if exists public.places_for(uuid);
drop function if exists public.clients_for(uuid);
drop function if exists public.engagements_for(uuid);
drop function if exists public.folders_for(uuid);
drop function if exists public.file_can_edit(uuid, text, uuid);

-- These are plain SQL and not security definer, so Postgres inlines them into
-- the query PostgREST makes: its filters, order and page reach the indexes.
-- Only the service role may call them, as before.

-- Every file version this person sees. A file is seen whole: every version or none.
-- With p_own (Documents Own), only files they started or reach by being added or shared.
create or replace function public.register_for(p_user uuid, p_own boolean default false)
returns setof public.document_register
language sql
stable
as $$
  select r.*
    from private.access_context(p_user) c, public.document_register r
   where private.sees(c, r.team_id, r.path, r.lock_root, r.file_uploaded_by)
     and (not p_own or r.file_uploaded_by = c.user_id or r.path && (c.added_ids || c.shared_ids))
$$;

create or replace function public.clients_for(p_user uuid)
returns setof public.clients
language sql
stable
as $$
  select x.*
    from private.access_context(p_user) c, public.clients x
   where private.sees(c, x.team_id, array[x.id], case when x.restricted then x.id end, null)
$$;

create or replace function public.engagements_for(p_user uuid)
returns setof public.engagements
language sql
stable
as $$
  select x.*
    from private.access_context(p_user) c, public.engagements x
   where private.sees(c, x.team_id, array[x.client_id, x.id], x.lock_root, null)
$$;

create or replace function public.folders_for(p_user uuid)
returns setof public.document_folders
language sql
stable
as $$
  select x.*
    from private.access_context(p_user) c, public.document_folders x
   where private.sees(c, x.team_id, x.path, x.lock_root, null)
$$;

-- Every place, seen or not, with what this person may do there. Asked with a
-- kind and an id it reads one row.
create or replace function public.places_for(p_user uuid)
returns table (kind text, id uuid, team_id uuid, record_id uuid, seen boolean, can_edit boolean, locked boolean)
language sql
stable
as $$
  select 'client'::text, x.id, x.team_id, x.id,
         private.sees(c, x.team_id, array[x.id], case when x.restricted then x.id end, null),
         private.can_edit(c, x.team_id, array[x.id], case when x.restricted then x.id end, null),
         x.restricted
    from private.access_context(p_user) c, public.clients x
  union all
  select 'engagement'::text, x.id, x.team_id, x.id,
         private.sees(c, x.team_id, array[x.client_id, x.id], x.lock_root, null),
         private.can_edit(c, x.team_id, array[x.client_id, x.id], x.lock_root, null),
         x.lock_root is not null
    from private.access_context(p_user) c, public.engagements x
  union all
  select 'folder'::text, x.id, x.team_id, coalesce(x.engagement_id, x.client_id),
         private.sees(c, x.team_id, x.path, x.lock_root, null),
         private.can_edit(c, x.team_id, x.path, x.lock_root, null),
         x.lock_root is not null
    from private.access_context(p_user) c, public.document_folders x
$$;

-- Whether this person may change a file (their access role still caps it).
create or replace function public.file_can_edit(p_user uuid, p_record text, p_family uuid)
returns boolean
language sql
stable
as $$
  select coalesce((
    select private.can_edit(c, f.team_id, f.path, f.lock_root, f.uploaded_by)
      from private.access_context(p_user) c, public.files f
     where f.id = p_family and (case when f.engagement_id is null then 'client' else 'engagement' end) = p_record), false)
$$;

-- The names of the folders above each folder named, from the top down and
-- ending with its own, through the folders this person sees: a path stops
-- below a folder hidden from them.
create or replace function public.folder_paths_for(p_user uuid, p_folders uuid[])
returns table (id uuid, path text[])
language sql
stable
as $$
  select f.id,
         array(select d.name::text
                 from unnest(f.path) with ordinality u (id, n)
                 join public.document_folders d on d.id = u.id
                where u.n > coalesce((select max(u2.n)
                                        from unnest(f.path) with ordinality u2 (id, n)
                                        join public.document_folders d2 on d2.id = u2.id
                                       where not private.sees(c, d2.team_id, d2.path, d2.lock_root, null)), 0)
                order by u.n)
    from private.access_context(p_user) c, public.document_folders f
   where f.id = any(p_folders) and private.sees(c, f.team_id, f.path, f.lock_root, null)
$$;

-- For each file named, whether an unexpired share sits on it or above it, for
-- someone who may see its shares (as the access read decides: admins, its
-- uploader until an admin chose its access, whoever can edit it), and its
-- check-out row. Whether a check-out has lapsed is the functions' call.
create or replace function public.document_marks_for(p_user uuid, p_families uuid[])
returns table (family_id uuid, shared boolean, checked_out_by uuid, checked_out_by_name text, checked_out_at timestamptz)
language sql
stable
as $$
  select f.id,
         exists (select 1 from public.document_shares s
                  where (s.family_id = f.id or s.client_id = any(f.path) or s.engagement_id = any(f.path) or s.folder_id = any(f.path))
                    and (s.expires_at is null or s.expires_at > now()))
         and (c.global_admin or f.team_id = any(c.admin_team_ids)
              or (f.uploaded_by = c.user_id and not f.access_by_admin)
              or private.can_edit(c, f.team_id, f.path, f.lock_root, f.uploaded_by)),
         k."by", k.by_name, k."at"
    from private.access_context(p_user) c, public.files f
    left join public.document_checkouts k on k.family_id = f.id
   where f.id = any(p_families)
$$;

revoke execute on function public.register_for(uuid, boolean), public.clients_for(uuid), public.engagements_for(uuid), public.folders_for(uuid),
  public.places_for(uuid), public.file_can_edit(uuid, text, uuid), public.folder_paths_for(uuid, uuid[]), public.document_marks_for(uuid, uuid[])
  from public, anon, authenticated;
grant execute on function public.register_for(uuid, boolean), public.clients_for(uuid), public.engagements_for(uuid), public.folders_for(uuid),
  public.places_for(uuid), public.file_can_edit(uuid, text, uuid), public.folder_paths_for(uuid, uuid[]), public.document_marks_for(uuid, uuid[])
  to service_role;

-- ---------------------------------------------------------------- the policies: the same rule

drop policy if exists "clients readable through the Clients role" on public.clients;
create policy "clients readable through the Clients role" on public.clients
  for select to authenticated
  using (
    private.my_access_level('Clients', 'read') > 0
    and private.sees((select private.access_context(auth.uid())), team_id, array[id], case when restricted then id end, null)
    and (private.my_access_level('Clients', 'read') = 2 or created_by = auth.uid())
  );

drop policy if exists "engagements readable through the Engagements role" on public.engagements;
create policy "engagements readable through the Engagements role" on public.engagements
  for select to authenticated
  using (
    private.my_access_level('Engagements', 'read') > 0
    and private.sees((select private.access_context(auth.uid())), team_id, array[client_id, id], lock_root, null)
  );

drop function if exists private.place_reach(uuid);

-- ---------------------------------------------------------------- who is added, replaced whole

-- p_kind is client, engagement, folder or file; for a file, p_id is its id and
-- p_record the record it is on. A lock changing reworks the markers below it.
create or replace function public.replace_document_access(
  p_kind text,
  p_id uuid,
  p_record text,
  p_restricted boolean,
  p_people uuid[],
  p_can_edit boolean[],
  p_by_admin boolean default false
)
returns void
language plpgsql
set search_path = ''
as $$
begin
  if p_kind = 'client' then
    update public.clients set restricted = p_restricted where id = p_id;
    delete from public.document_access where client_id = p_id;
  elsif p_kind = 'engagement' then
    update public.engagements set restricted = p_restricted where id = p_id;
    delete from public.document_access where engagement_id = p_id;
  elsif p_kind = 'folder' then
    update public.document_folders set restricted = p_restricted where id = p_id;
    delete from public.document_access where folder_id = p_id;
  elsif p_kind = 'file' and p_record in ('client', 'engagement') then
    update public.files set restricted = p_restricted, access_by_admin = p_by_admin
     where id = p_id and (case when engagement_id is null then 'client' else 'engagement' end) = p_record;
    if not found then
      raise exception 'Invalid item.';
    end if;
    delete from public.document_access where family_id = p_id;
  else
    raise exception 'Invalid item.';
  end if;

  insert into public.document_access (client_id, engagement_id, folder_id, family_id, profile_id, can_edit)
    select case when p_kind = 'client' then p_id end,
           case when p_kind = 'engagement' then p_id end,
           case when p_kind = 'folder' then p_id end,
           case when p_kind = 'file' then p_id end,
           person, coalesce(p_can_edit[i], false)
      from unnest(p_people) with ordinality as x (person, i);
end;
$$;
revoke execute on function public.replace_document_access(text, uuid, text, boolean, uuid[], boolean[], boolean) from public, anon, authenticated;
