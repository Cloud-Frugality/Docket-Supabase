-- A board's fields get rules by column: which columns a field shows in, and which a card can't leave until
-- the field has an answer. { field key: { columns: [column id], leave: [column id] } }; a field with neither
-- has no entry. A template keeps the same with each column as its place in the board, from 0, as its
-- columns have no ids. The function checks them (boards.ts); nothing here does.
alter table public.boards add column field_rules jsonb not null default '{}'::jsonb;
alter table public.board_templates add column field_rules jsonb not null default '{}'::jsonb;

-- A new board now takes its rules too. A column may come with its id, so the rules can name it; one
-- without is given one, and p_rules may be left out, so the function as deployed before this still works.
drop function public.create_board(uuid, text, text, uuid, uuid, jsonb, jsonb, jsonb, jsonb, uuid);
create function public.create_board(
  p_team uuid,
  p_name text,
  p_description text,
  p_client uuid,
  p_engagement uuid,
  p_fields jsonb,
  p_columns jsonb,
  p_labels jsonb,
  p_access jsonb,
  p_actor uuid,
  p_rules jsonb default '{}'::jsonb
)
returns uuid
language plpgsql
set search_path = ''
as $$
declare
  v_board uuid;
begin
  insert into public.boards (team_id, name, description, client_id, engagement_id, fields, field_rules, created_by)
  values (p_team, p_name, p_description, p_client, p_engagement, p_fields, p_rules, p_actor)
  returning id into v_board;
  insert into public.board_columns (id, board_id, name, colour, done, card_limit, pos)
  select coalesce((c.value ->> 'id')::uuid, gen_random_uuid()), v_board, c.value ->> 'name', c.value ->> 'colour',
         coalesce((c.value ->> 'done')::boolean, false), (c.value ->> 'limit')::integer, (c.ordinality - 1)::integer
    from jsonb_array_elements(p_columns) with ordinality c;
  insert into public.board_labels (board_id, name, colour, pos)
  select v_board, l.value ->> 'name', l.value ->> 'colour', (l.ordinality - 1)::integer
    from jsonb_array_elements(p_labels) with ordinality l;
  insert into public.board_access (board_id, principal_kind, principal_id, can_edit)
  select v_board, a.value ->> 'kind', (a.value ->> 'id')::uuid, coalesce((a.value ->> 'canEdit')::boolean, false)
    from jsonb_array_elements(p_access) a;
  return v_board;
end;
$$;

revoke execute on function public.create_board(uuid, text, text, uuid, uuid, jsonb, jsonb, jsonb, jsonb, uuid, jsonb)
  from public, anon, authenticated;
grant execute on function public.create_board(uuid, text, text, uuid, uuid, jsonb, jsonb, jsonb, jsonb, uuid, jsonb)
  to service_role;
