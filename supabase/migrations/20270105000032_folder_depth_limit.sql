-- Nothing stopped folders nesting without end: create_folder and move_folder took any parent, so a script could
-- build a chain thousands deep, and every read that walks a folder's path or the tree under it (refresh_marks,
-- the app's tree, the Docket folder in File Explorer, whose paths stop at 260 characters) would carry it. The
-- app already draws no more than 50 levels (FolderTree.Deepest); now the database refuses a folder deeper than
-- that, however it is made or moved: a new one, a move, a move to another record or a template's folders.

create or replace function private.folder_depth_check()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  above int := 0;
  below int := 1;
begin
  if new.parent_id is not null then
    -- The parent's own level, counted up its chain (bounded, so a loop can't run on).
    with recursive up (id, parent_id, n) as (
      select f.id, f.parent_id, 1 from public.document_folders f where f.id = new.parent_id
      union all
      select f.id, f.parent_id, u.n + 1 from public.document_folders f join up u on f.id = u.parent_id where u.n <= 50
    )
    select coalesce(max(n), 0) into above from up;
  end if;
  if tg_op = 'UPDATE' then
    -- A folder moving takes everything in it along, so its deepest folder counts.
    with recursive down (id, n) as (
      select new.id, 1
      union all
      select f.id, d.n + 1 from public.document_folders f join down d on f.parent_id = d.id where d.n <= 50
    )
    select max(n) into below from down;
  end if;
  if above + below > 50 then
    raise exception 'folder_too_deep';
  end if;
  return new;
end;
$$;
revoke execute on function private.folder_depth_check() from public, anon, authenticated;

drop trigger if exists folder_depth on public.document_folders;
create trigger folder_depth before insert or update of parent_id on public.document_folders
  for each row execute function private.folder_depth_check();
