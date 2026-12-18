-- Settings a role can grant without making someone a global admin: the organisation (its details, levels, file
-- settings and upload checks), its AI assistants, its lists, its own form fields, folder templates and its approver
-- groups. The functions check them beside global admin (team_administration's mayManage). The built-in
-- Administrator role holds them all; read is stored as none, as anyone signed in reads these.
insert into public.access_role_permissions (role_id, entity, read_level, write_level, delete_level)
select r.id, e.entity, 0, 2, e.delete_level
from public.access_roles r
cross join (values
  ('Organisation', 0),
  ('AI Assistants', 0),
  ('Lists', 2),
  ('Form Fields', 0),
  ('Folder Templates', 2),
  ('Groups', 2)
) as e(entity, delete_level)
where r.name = 'Administrator' and r.is_system
on conflict (role_id, entity) do nothing;
