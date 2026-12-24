-- One list of who has access. Until now an item had two: the people added to it (Can view or Can edit, past
-- a lock) and its shares (a person or a team, view only, never past a lock). People could not tell them apart.
-- Now document_access is the one list: a row is a person or a team, Can view or Can edit, with an optional
-- end, and a row on a locked item opens it, as being listed there says. document_shares is emptied into it
-- and no longer read; the table stays until the owner says to drop it.

alter table public.document_access
  alter column profile_id drop not null,
  add column if not exists team_id uuid references public.teams(id) on delete cascade,
  add column if not exists added_by uuid references public.profiles(id) on delete set null,
  add column if not exists created_at timestamptz not null default now();
alter table public.document_access add constraint document_access_one_who check ((profile_id is null) <> (team_id is null));
create index if not exists document_access_team on public.document_access (team_id);

-- One row an item and person or team. Where a person is there twice, the row that lets them do more is kept.
delete from public.document_access a
 using (
   select id, row_number() over (
            partition by client_id, engagement_id, folder_id, family_id, profile_id, team_id
            order by can_edit desc, expires_at desc nulls first, id) as n
     from public.document_access
 ) ranked
 where ranked.id = a.id and ranked.n > 1;
alter table public.document_access add constraint document_access_one_each
  unique nulls not distinct (client_id, engagement_id, folder_id, family_id, profile_id, team_id);

-- The shares become rows of the list, Can view. A share on something locked opened nothing (it was made
-- before the lock), and must not start to now: it comes over already ended, so whoever manages the item sees
-- it in the list and can give it a new end or take it off. Someone already added keeps the row they have.
insert into public.document_access (client_id, engagement_id, folder_id, family_id, profile_id, team_id, can_edit, expires_at, added_by, created_at)
select s.client_id, s.engagement_id, s.folder_id, s.family_id, s.profile_id, s.team_id, false,
       case when coalesce(
                   (select c.restricted from public.clients c where c.id = s.client_id),
                   (select e.lock_root is not null from public.engagements e where e.id = s.engagement_id),
                   (select d.lock_root is not null from public.document_folders d where d.id = s.folder_id),
                   (select f.lock_root is not null from public.files f where f.id = s.family_id), false)
            then least(coalesce(s.expires_at, now()), now())
            else s.expires_at end,
       s.shared_by, s.created_at
  from public.document_shares s
on conflict do nothing;
delete from public.document_shares;

-- ---------------------------------------------------------------- the caller

-- What the caller is listed on, one entry an item: their own row where they have one, else the rows of the
-- teams they are in (Can edit if any gives it). Rows past their end are left out. Two kinds of team row are
-- too: one the caller added themselves (listing a team of theirs opens nothing more to them), and a Can view
-- row on an unlocked item of a team they are in, where being a member already gives them more than the row
-- would. Nothing is read from document_shares any more, so shared_ids is always empty; the attribute stays
-- because the list functions name it.
create or replace function private.access_context(p_user uuid)
returns private.access_context
language sql
stable
security definer
cost 100000
set search_path = ''
as $$
  with who as (
    select case when coalesce((select auth.jwt() ->> 'role'), '') in ('authenticated', 'anon') then (select auth.uid()) else p_user end as id
  ),
  teams as (
    select m.team_id, m.role from public.team_members m, who where m.user_id = who.id
  ),
  listed as (
    select coalesce(a.client_id, a.engagement_id, a.folder_id, a.family_id) as item,
           coalesce(bool_or(a.can_edit) filter (where a.profile_id is not null), bool_or(a.can_edit)) as can_edit
      from public.document_access a, who
     where (a.expires_at is null or a.expires_at > now())
       and (a.profile_id = who.id
            or (a.team_id in (select t.team_id from teams t)
                and a.added_by is distinct from who.id
                and (a.can_edit or not coalesce(
                       (select not c.restricted and c.team_id in (select t.team_id from teams t) from public.clients c where c.id = a.client_id),
                       (select e.lock_root is null and e.team_id in (select t.team_id from teams t) from public.engagements e where e.id = a.engagement_id),
                       (select d.lock_root is null and d.team_id in (select t.team_id from teams t) from public.document_folders d where d.id = a.folder_id),
                       (select f.lock_root is null and f.team_id in (select t.team_id from teams t) from public.files f where f.id = a.family_id),
                       false))))
     group by 1
  )
  select who.id,
         coalesce((select pr.status = 'active' from public.profiles pr where pr.id = who.id), false),
         coalesce((select l.write_level >= 2 from public.caller_permission_levels(who.id, 'Users & Access Roles') l), false),
         array(select t.team_id from teams t),
         array(select t.team_id from teams t where t.role = 'team_admin'),
         array(select l.item from listed l order by l.item),
         array(select l.can_edit from listed l order by l.item),
         '{}'::uuid[]
    from who
$$;

-- ---------------------------------------------------------------- the list, saved

-- Saves an item's list: rows not named go, rows named are changed in place (so who added them is kept) and
-- new ones are added as p_by's. p_people[i] or p_teams[i] names each row. With p_manage the item's lock is
-- set too, and for a file whether an admin chose its access; without, only the list changes, for someone
-- who may add people but not lock.
drop function if exists public.replace_document_access(text, uuid, text, boolean, uuid[], boolean[], boolean, timestamptz[]);
create or replace function public.replace_document_access(
  p_kind text,
  p_id uuid,
  p_record text,
  p_restricted boolean,
  p_people uuid[],
  p_teams uuid[],
  p_can_edit boolean[],
  p_expires timestamptz[],
  p_by uuid,
  p_by_admin boolean,
  p_manage boolean
)
returns void
language plpgsql
set search_path = ''
as $$
begin
  if p_kind not in ('client', 'engagement', 'folder', 'file') or (p_kind = 'file' and p_record not in ('client', 'engagement')) then
    raise exception 'Invalid item.';
  end if;
  if p_manage then
    if p_kind = 'client' then
      update public.clients set restricted = p_restricted where id = p_id;
    elsif p_kind = 'engagement' then
      update public.engagements set restricted = p_restricted where id = p_id;
    elsif p_kind = 'folder' then
      update public.document_folders set restricted = p_restricted where id = p_id;
    else
      update public.files set restricted = p_restricted, access_by_admin = p_by_admin
       where id = p_id and (case when engagement_id is null then 'client' else 'engagement' end) = p_record;
      if not found then
        raise exception 'Invalid item.';
      end if;
    end if;
  end if;

  delete from public.document_access a
   where coalesce(a.client_id, a.engagement_id, a.folder_id, a.family_id) = p_id
     and (case when a.client_id is not null then 'client' when a.engagement_id is not null then 'engagement'
               when a.folder_id is not null then 'folder' else 'file' end) = p_kind
     and not exists (select 1 from unnest(p_people, p_teams) x (person, team)
                      where x.person is not distinct from a.profile_id and x.team is not distinct from a.team_id);

  insert into public.document_access (client_id, engagement_id, folder_id, family_id, profile_id, team_id, can_edit, expires_at, added_by)
    select case when p_kind = 'client' then p_id end,
           case when p_kind = 'engagement' then p_id end,
           case when p_kind = 'folder' then p_id end,
           case when p_kind = 'file' then p_id end,
           x.person, x.team, coalesce(p_can_edit[x.i], false), p_expires[x.i], p_by
      from unnest(p_people, p_teams) with ordinality as x (person, team, i)
  on conflict on constraint document_access_one_each
    do update set can_edit = excluded.can_edit, expires_at = excluded.expires_at;
end;
$$;
revoke execute on function public.replace_document_access(text, uuid, text, boolean, uuid[], uuid[], boolean[], timestamptz[], uuid, boolean, boolean) from public, anon, authenticated;
grant execute on function public.replace_document_access(text, uuid, text, boolean, uuid[], uuid[], boolean[], timestamptz[], uuid, boolean, boolean) to service_role;

-- What reaches an item from above, for its access form: the rows on the places over it that open it (at or
-- below its nearest lock, not past their end), each with the place it sits on, and the place that hides it
-- when that is not the item itself.
create or replace function public.document_access_above(p_kind text, p_id uuid)
returns jsonb
language sql
stable
set search_path = ''
as $$
  with it as (
    select array[c.id] as path, case when c.restricted then c.id end as lock_root from public.clients c where p_kind = 'client' and c.id = p_id
    union all
    select array[e.client_id, e.id], e.lock_root from public.engagements e where p_kind = 'engagement' and e.id = p_id
    union all
    select d.path, d.lock_root from public.document_folders d where p_kind = 'folder' and d.id = p_id
    union all
    select f.path, f.lock_root from public.files f where p_kind = 'file' and f.id = p_id
  ),
  place as (
    select u.id, u.n,
           case when c.id is not null then 'client' when e.id is not null then 'engagement' else 'folder' end as kind,
           coalesce(c.name, e.name, d.name)::text as name
      from it, unnest(it.path) with ordinality u (id, n)
      left join public.clients c on c.id = u.id
      left join public.engagements e on e.id = u.id
      left join public.document_folders d on d.id = u.id
     where u.id <> p_id
  )
  select jsonb_build_object(
    'hiddenBy', (select jsonb_build_object('kind', p.kind, 'name', p.name) from it, place p where p.id = it.lock_root),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object('profile_id', a.profile_id, 'team_id', a.team_id, 'can_edit', a.can_edit, 'expires_at', a.expires_at,
                                          'from_kind', p.kind, 'from_name', p.name) order by p.n, a.created_at)
        from it, place p
        join public.document_access a on coalesce(a.client_id, a.engagement_id, a.folder_id) = p.id
       where (a.expires_at is null or a.expires_at > now())
         and (it.lock_root is null or p.n >= array_position(it.path, it.lock_root))), '[]'::jsonb))
    from it
$$;
revoke execute on function public.document_access_above(text, uuid) from public, anon, authenticated;
grant execute on function public.document_access_above(text, uuid) to service_role;

-- ---------------------------------------------------------------- the marks

-- A file or folder is marked shared when someone is listed on it or above it, and has not run out.
create or replace function public.document_marks_for(p_user uuid, p_families uuid[])
returns table (family_id uuid, shared boolean, checked_out_by uuid, checked_out_by_name text, checked_out_at timestamptz)
language sql
stable
as $$
  select f.id,
         exists (select 1 from public.document_access s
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

create or replace function public.folder_marks_for(p_user uuid, p_folders uuid[])
returns table (folder_id uuid, shared boolean)
language sql
stable
as $$
  select d.id,
         exists (select 1 from public.document_access s
                  where (s.folder_id = any(d.path) or s.client_id = any(d.path) or s.engagement_id = any(d.path))
                    and (s.expires_at is null or s.expires_at > now()))
         and (c.global_admin or d.team_id = any(c.admin_team_ids)
              or private.can_edit(c, d.team_id, d.path, d.lock_root, null))
    from private.access_context(p_user) c, public.document_folders d
   where d.id = any(p_folders)
$$;

-- ---------------------------------------------------------------- a folder's lock carried onto its files

-- Team rows are carried as people's are, each kept apart.
create or replace function public.move_folder_to_record(
  p_folder uuid,
  p_to text,
  p_to_id uuid,
  p_parent uuid,
  p_families uuid[]
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_from text;
  v_parent uuid;
  v_tree uuid[];
  v_id uuid;
begin
  if p_to not in ('client', 'engagement') then
    raise exception 'Invalid record.';
  end if;
  select case when engagement_id is null then 'client' else 'engagement' end, parent_id into v_from, v_parent
    from public.document_folders where id = p_folder;
  if not found then
    raise exception 'Folder not found.';
  end if;
  -- Held until the end, so nothing can be filed into them or moved under them meanwhile.
  select array_agg(t.id) into v_tree
    from (select f.id from public.document_folders f where f.path @> array[p_folder] for update) t;
  if p_parent is not null and p_parent = any(v_tree) then
    raise exception 'A folder can''t go inside itself.';
  end if;

  if exists (select 1 from public.files f where f.folder_id = any(v_tree) and f.archived_at is null
              and not (f.id = any(coalesce(p_families, '{}'))))
     or exists (select 1 from unnest(coalesce(p_families, '{}')) fam(id)
                 where not exists (select 1 from public.files f where f.id = fam.id and f.folder_id = any(v_tree) and f.archived_at is null)) then
    return false;
  end if;

  -- The Recycle Bin's files stay on the old record. One kept out of sight by a lock on these folders keeps it
  -- on itself, as a folder deleted leaves it.
  insert into public.document_access (family_id, profile_id, team_id, can_edit, expires_at, added_by)
  select distinct on (f.id, a.profile_id, a.team_id) f.id, a.profile_id, a.team_id, a.can_edit, a.expires_at, a.added_by
    from public.files f
    join public.document_access a on a.folder_id = any(f.path)
   where f.folder_id = any(v_tree) and f.archived_at is not null
     and f.lock_root = any(v_tree)
     and array_position(f.path, a.folder_id) >= array_position(f.path, f.lock_root)
     and (a.expires_at is null or a.expires_at > now())
     and not exists (select 1 from public.document_access own where own.family_id = f.id
                      and own.profile_id is not distinct from a.profile_id and own.team_id is not distinct from a.team_id)
   order by f.id, a.profile_id, a.team_id, array_position(f.path, a.folder_id) desc;
  update public.files
     set restricted = true, access_by_admin = true
   where folder_id = any(v_tree) and archived_at is not null and lock_root = any(v_tree);
  update public.files set folder_id = v_parent where folder_id = any(v_tree) and archived_at is not null;

  -- Top first, so each folder takes its path from one already moved.
  for v_id in select f.id from public.document_folders f where f.id = any(v_tree) order by cardinality(f.path) loop
    update public.document_folders
       set client_id = case when p_to = 'client' then p_to_id end,
           engagement_id = case when p_to = 'engagement' then p_to_id end,
           parent_id = case when v_id = p_folder then p_parent else parent_id end
     where id = v_id;
  end loop;

  -- Each file as one moved alone: approval starts again, its history and check-out follow it.
  foreach v_id in array coalesce(p_families, '{}') loop
    perform public.move_document_family(v_id, v_from, p_to, p_to_id, (select f.folder_id from public.files f where f.id = v_id));
  end loop;
  return true;
end;
$$;
revoke execute on function public.move_folder_to_record(uuid, text, uuid, uuid, uuid[]) from public, anon, authenticated;
grant execute on function public.move_folder_to_record(uuid, text, uuid, uuid, uuid[]) to service_role;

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
  insert into public.document_access (family_id, profile_id, team_id, can_edit, expires_at, added_by)
  select distinct on (f.id, a.profile_id, a.team_id) f.id, a.profile_id, a.team_id, a.can_edit, a.expires_at, a.added_by
    from public.files f
    join public.document_access a on a.folder_id = any(f.path)
   where f.folder_id = any(v_tree)
     and f.lock_root = any(v_tree)
     and array_position(f.path, a.folder_id) >= array_position(f.path, f.lock_root)
     and (a.expires_at is null or a.expires_at > now())
     and not exists (select 1 from public.document_access own where own.family_id = f.id
                      and own.profile_id is not distinct from a.profile_id and own.team_id is not distinct from a.team_id)
   order by f.id, a.profile_id, a.team_id, array_position(f.path, a.folder_id) desc;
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
