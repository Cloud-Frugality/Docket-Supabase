-- Where the organisation puts each form's own fields (name, industry and so on)
-- among its extra fields: their ids ('built-in:name') and the extra fields'
-- keys, in order. Empty puts the extra fields first, then the form's own. Only the
-- organisation's client, engagement and folder sets have one.
alter table public.form_field_sets add column layout jsonb not null default '[]'::jsonb;

drop function public.save_form_field_set(text, uuid, uuid, jsonb, uuid);

-- Saves one set whole, made the first time it is saved. A null layout keeps the one there.
create or replace function public.save_form_field_set(p_kind text, p_team uuid, p_category uuid, p_fields jsonb, p_actor uuid, p_layout jsonb default null)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.form_field_sets (kind, team_id, category_id, fields, layout, updated_at, updated_by)
  values (p_kind, p_team, p_category, p_fields, coalesce(p_layout, '[]'::jsonb), now(), p_actor)
  on conflict (kind, coalesce(team_id, '00000000-0000-0000-0000-000000000000'::uuid),
               coalesce(category_id, '00000000-0000-0000-0000-000000000000'::uuid))
  do update set fields = excluded.fields,
                layout = coalesce(p_layout, public.form_field_sets.layout),
                updated_at = excluded.updated_at, updated_by = excluded.updated_by
$$;
revoke execute on function public.save_form_field_set(text, uuid, uuid, jsonb, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.save_form_field_set(text, uuid, uuid, jsonb, uuid, jsonb) to service_role;
