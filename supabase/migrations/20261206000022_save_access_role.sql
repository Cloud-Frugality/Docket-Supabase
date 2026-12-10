-- A role and its permissions were saved in two steps, so a failure between them left a new role granting
-- nothing, or a renamed role with its old permissions. Both now go in together. Returns the role's id, or
-- null when there is no such role to change (the built-in one is never changed).
create or replace function public.save_access_role(
  p_role_id uuid,
  p_name text,
  p_enabled boolean,
  p_landing_path text,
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
    insert into public.access_roles (name, enabled, landing_path, created_by)
    values (p_name, p_enabled, p_landing_path, p_actor)
    returning id into v_id;
  else
    update public.access_roles
       set name = p_name, enabled = p_enabled, landing_path = p_landing_path, updated_at = now(), updated_by = p_actor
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
revoke execute on function public.save_access_role(uuid, text, boolean, text, jsonb, uuid) from public, anon, authenticated;
grant execute on function public.save_access_role(uuid, text, boolean, text, jsonb, uuid) to service_role;
