-- Someone added to a locked item can be added until a day, as a share can: the row keeps an end
-- (expires_at, null for good), and from then it opens nothing. The rule reads it in one place,
-- private.access_context, so the lists, the row rules and Can edit all stop at once. Rows past their
-- end stay until the item's people are saved again, so whoever manages it sees who has run out.

alter table public.document_access add column if not exists expires_at timestamptz;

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
  )
  select who.id,
         coalesce((select pr.status = 'active' from public.profiles pr where pr.id = who.id), false),
         coalesce((select l.write_level >= 2 from public.caller_permission_levels(who.id, 'Users & Access Roles') l), false),
         array(select m.team_id from public.team_members m where m.user_id = who.id),
         array(select m.team_id from public.team_members m where m.user_id = who.id and m.role = 'team_admin'),
         array(select coalesce(a.client_id, a.engagement_id, a.folder_id, a.family_id) from public.document_access a where a.profile_id = who.id and (a.expires_at is null or a.expires_at > now()) order by a.id),
         array(select a.can_edit from public.document_access a where a.profile_id = who.id and (a.expires_at is null or a.expires_at > now()) order by a.id),
         array(select coalesce(s.client_id, s.engagement_id, s.folder_id, s.family_id) from public.document_shares s
                where (s.profile_id = who.id
                       or (s.team_id in (select m.team_id from public.team_members m where m.user_id = who.id)
                           and s.shared_by is distinct from who.id))
                  and (s.expires_at is null or s.expires_at > now()))
    from who
$$;

-- Who is added, replaced whole, now with each person's end (null for good).
drop function if exists public.replace_document_access(text, uuid, text, boolean, uuid[], boolean[], boolean);
create or replace function public.replace_document_access(
  p_kind text,
  p_id uuid,
  p_record text,
  p_restricted boolean,
  p_people uuid[],
  p_can_edit boolean[],
  p_by_admin boolean default false,
  p_expires timestamptz[] default null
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

  insert into public.document_access (client_id, engagement_id, folder_id, family_id, profile_id, can_edit, expires_at)
    select case when p_kind = 'client' then p_id end,
           case when p_kind = 'engagement' then p_id end,
           case when p_kind = 'folder' then p_id end,
           case when p_kind = 'file' then p_id end,
           person, coalesce(p_can_edit[i], false), p_expires[i]
      from unnest(p_people) with ordinality as x (person, i);
end;
$$;
revoke execute on function public.replace_document_access(text, uuid, text, boolean, uuid[], boolean[], boolean, timestamptz[]) from public, anon, authenticated;
grant execute on function public.replace_document_access(text, uuid, text, boolean, uuid[], boolean[], boolean, timestamptz[]) to service_role;

-- A folder's lock carried onto its files keeps each person's end, and someone already past it is not carried.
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
  insert into public.document_access (family_id, profile_id, can_edit, expires_at)
  select distinct on (f.id, a.profile_id) f.id, a.profile_id, a.can_edit, a.expires_at
    from public.files f
    join public.document_access a on a.folder_id = any(f.path)
   where f.folder_id = any(v_tree) and f.archived_at is not null
     and f.lock_root = any(v_tree)
     and array_position(f.path, a.folder_id) >= array_position(f.path, f.lock_root)
     and (a.expires_at is null or a.expires_at > now())
     and not exists (select 1 from public.document_access own where own.family_id = f.id and own.profile_id = a.profile_id)
   order by f.id, a.profile_id, array_position(f.path, a.folder_id) desc;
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
  insert into public.document_access (family_id, profile_id, can_edit, expires_at)
  select distinct on (f.id, a.profile_id) f.id, a.profile_id, a.can_edit, a.expires_at
    from public.files f
    join public.document_access a on a.folder_id = any(f.path)
   where f.folder_id = any(v_tree)
     and f.lock_root = any(v_tree)
     and array_position(f.path, a.folder_id) >= array_position(f.path, f.lock_root)
     and (a.expires_at is null or a.expires_at > now())
     and not exists (select 1 from public.document_access own where own.family_id = f.id and own.profile_id = a.profile_id)
   order by f.id, a.profile_id, array_position(f.path, a.folder_id) desc;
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
