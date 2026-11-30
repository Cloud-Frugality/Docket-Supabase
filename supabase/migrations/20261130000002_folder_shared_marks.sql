-- Whether each folder is shared, for the folder list's mark. A folder counts as shared when it, or a place
-- above it, has a share that has not run out, the same test a file's mark uses (document_marks_for). Only
-- those who may see a folder's shares are told: global admins, its team's admins and whoever can edit it.
create or replace function public.folder_marks_for(p_user uuid, p_folders uuid[])
returns table (folder_id uuid, shared boolean)
language sql
stable
as $$
  select d.id,
         exists (select 1 from public.document_shares s
                  where (s.folder_id = any(d.path) or s.client_id = any(d.path) or s.engagement_id = any(d.path))
                    and (s.expires_at is null or s.expires_at > now()))
         and (c.global_admin or d.team_id = any(c.admin_team_ids)
              or private.can_edit(c, d.team_id, d.path, d.lock_root, null))
    from private.access_context(p_user) c, public.document_folders d
   where d.id = any(p_folders)
$$;

revoke execute on function public.folder_marks_for(uuid, uuid[]) from public, anon, authenticated;
grant execute on function public.folder_marks_for(uuid, uuid[]) to service_role;
