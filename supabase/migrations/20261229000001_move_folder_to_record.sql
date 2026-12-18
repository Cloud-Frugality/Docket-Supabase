-- A folder moved to another client or engagement takes everything in it: its folders keep their ids (so their
-- locks, alerts and answers go too) and each live file moves as move_document_family moves one. Files in the
-- Recycle Bin stay behind on the record they were deleted from, in the folder the moved one sat in, as deleting
-- a folder leaves them. False when the live files under it are not the ones checked: something was filed meanwhile.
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
  insert into public.document_access (family_id, profile_id, can_edit)
  select distinct on (f.id, a.profile_id) f.id, a.profile_id, a.can_edit
    from public.files f
    join public.document_access a on a.folder_id = any(f.path)
   where f.folder_id = any(v_tree) and f.archived_at is not null
     and f.lock_root = any(v_tree)
     and array_position(f.path, a.folder_id) >= array_position(f.path, f.lock_root)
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
