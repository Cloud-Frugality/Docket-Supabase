-- The organisation can give a standard field settings of its own on each form: a line of help, what a new
-- form starts with, the example in an empty box, and another field it waits on. Nothing is dropped but the
-- save function's old signature, which the new one takes the place of.

-- By standard field id: { "reference": { "help": "...", "default": "...", "placeholder": "...",
-- "showWhen": { "key": "built-in:industry", "values": ["Banking"] } } }. Only the organisation's own sets
-- have any, and only what is set is kept.
alter table public.form_field_sets add column standard_settings jsonb not null default '{}'::jsonb;

drop function public.save_form_field_set(text, uuid, uuid, jsonb, uuid, jsonb, jsonb, jsonb);

-- Saves one set whole, made the first time it is saved. A null layout, required or settings keeps the one
-- there. p_limits is the organisation's limits to change, by field id, and each field it leaves out keeps
-- its own. A function deployed before this one doesn't send p_settings, and so changes none.
create function public.save_form_field_set(p_kind text, p_team uuid, p_category uuid, p_fields jsonb, p_actor uuid,
                                           p_layout jsonb default null, p_required jsonb default null,
                                           p_limits jsonb default null, p_settings jsonb default null)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.form_field_sets (kind, team_id, category_id, fields, layout, required, standard_settings, updated_at, updated_by)
  values (p_kind, p_team, p_category, p_fields, coalesce(p_layout, '[]'::jsonb), coalesce(p_required, '[]'::jsonb),
          coalesce(p_settings, '{}'::jsonb), now(), p_actor)
  on conflict (kind, coalesce(team_id, '00000000-0000-0000-0000-000000000000'::uuid),
               coalesce(category_id, '00000000-0000-0000-0000-000000000000'::uuid))
  do update set fields = excluded.fields,
                layout = coalesce(p_layout, public.form_field_sets.layout),
                required = coalesce(p_required, public.form_field_sets.required),
                standard_settings = coalesce(p_settings, public.form_field_sets.standard_settings),
                updated_at = excluded.updated_at, updated_by = excluded.updated_by;

  update public.organisations
     set standard_limits = standard_limits || p_limits, updated_at = now(), updated_by = p_actor
   where p_limits is not null and p_team is null;
$$;
revoke execute on function public.save_form_field_set(text, uuid, uuid, jsonb, uuid, jsonb, jsonb, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.save_form_field_set(text, uuid, uuid, jsonb, uuid, jsonb, jsonb, jsonb, jsonb) to service_role;
