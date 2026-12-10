-- Deleting a folder set its files' folder to none. A folder is only deleted when empty, but a file filed
-- or moved into it between that check and the delete then dropped onto its client or engagement, out of
-- the folder's lock. The delete is now refused while any file is still in the folder. Checked when the
-- change is committed, not row by row, so deleting a whole client or engagement, which takes its folders
-- and its files in whichever order, still goes through.
do $$
declare
  old_name text;
begin
  select c.conname into old_name
    from pg_constraint c
   where c.conrelid = 'public.files'::regclass and c.confrelid = 'public.document_folders'::regclass and c.contype = 'f';
  if old_name is not null then
    execute format('alter table public.files drop constraint %I', old_name);
  end if;
end
$$;
alter table public.files
  add constraint files_folder_id_fkey foreign key (folder_id) references public.document_folders (id) on delete no action
  deferrable initially deferred;
