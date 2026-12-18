-- Every card has a status and a priority, always set. Neither follows the column: a card moved to the Done
-- column keeps the status it had, and nothing else is worked out from them. The cards already here take
-- the defaults. Nothing is dropped but two functions' old signatures, which the new ones take the place of.
alter table public.board_cards
  add column status text not null default 'not_started'
    check (status in ('not_started', 'in_progress', 'blocked', 'completed')),
  add column priority text not null default 'medium'
    check (priority in ('low', 'medium', 'important', 'urgent'));

-- As before, and the card's status and priority. Two more arguments make it a new function, so the old one
-- is dropped and this one made, with its grants. A function deployed before this one doesn't send them,
-- and so gets the defaults.
drop function public.create_board_card(uuid, uuid, integer, text, text, date, uuid[], jsonb, uuid[], uuid, integer);
create function public.create_board_card(
  p_board uuid,
  p_column uuid,
  p_index integer,
  p_title text,
  p_description text,
  p_due date,
  p_labels uuid[],
  p_custom jsonb,
  p_assignees uuid[],
  p_actor uuid,
  p_max integer,
  p_status text default 'not_started',
  p_priority text default 'medium'
)
returns uuid
language plpgsql
set search_path = ''
as $$
declare
  v_count integer;
  v_at integer;
  v_card uuid;
begin
  perform 1 from public.boards where id = p_board for update;
  if not exists (select 1 from public.board_columns where id = p_column and board_id = p_board) then
    raise exception 'column_not_found';
  end if;
  if (select count(*) from public.board_cards where board_id = p_board) >= p_max then
    raise exception 'board_full';
  end if;
  select count(*) into v_count from public.board_cards where column_id = p_column;
  v_at := greatest(least(coalesce(p_index, v_count), v_count), 0);
  update public.board_cards set pos = pos + 1 where column_id = p_column and pos >= v_at;
  insert into public.board_cards (board_id, column_id, pos, title, description, due_date, label_ids, custom, status, priority, created_by)
  values (p_board, p_column, v_at, p_title, p_description, p_due, p_labels, p_custom, p_status, p_priority, p_actor)
  returning id into v_card;
  insert into public.board_card_assignees (card_id, profile_id)
  select v_card, a from unnest(p_assignees) a on conflict do nothing;
  return v_card;
end;
$$;

revoke execute on function public.create_board_card(uuid, uuid, integer, text, text, date, uuid[], jsonb, uuid[], uuid, integer, text, text) from public, anon, authenticated;
grant execute on function public.create_board_card(uuid, uuid, integer, text, text, date, uuid[], jsonb, uuid[], uuid, integer, text, text) to service_role;

-- As before, and p_patch may hold status and priority. Same arguments, so its grants stay.
create or replace function public.update_board_card(p_card uuid, p_patch jsonb, p_assignees uuid[], p_actor uuid)
returns void
language plpgsql
set search_path = ''
as $$
begin
  update public.board_cards
     set title = coalesce(p_patch ->> 'title', title),
         description = coalesce(p_patch ->> 'description', description),
         due_date = case when p_patch ? 'due_date' then (p_patch ->> 'due_date')::date else due_date end,
         label_ids = case when p_patch ? 'label_ids'
                          then array(select jsonb_array_elements_text(p_patch -> 'label_ids'))::uuid[]
                          else label_ids end,
         custom = coalesce(p_patch -> 'custom', custom),
         status = coalesce(p_patch ->> 'status', status),
         priority = coalesce(p_patch ->> 'priority', priority),
         updated_at = now(), updated_by = p_actor
   where id = p_card;
  if not found then
    raise exception 'card_not_found';
  end if;
  if p_assignees is not null then
    delete from public.board_card_assignees where card_id = p_card and profile_id <> all (p_assignees);
    insert into public.board_card_assignees (card_id, profile_id)
    select p_card, a from unnest(p_assignees) a on conflict do nothing;
  end if;
end;
$$;

-- As before, and each card's status and priority. What a function returns can't be changed in place, so
-- it is dropped and made again, with its grants.
drop function public.board_card_faces(uuid[], uuid, uuid, integer);
create function public.board_card_faces(
  p_boards uuid[],
  p_card uuid default null,
  p_assignee uuid default null,
  p_limit integer default 2001
)
returns table (
  id uuid, board_id uuid, column_id uuid, pos integer, title text, due_date date, label_ids uuid[], custom jsonb,
  assignee_ids uuid[], checklist_done integer, checklist_total integer, comment_count integer, file_count integer,
  entered_at timestamptz, status text, priority text
)
language sql
stable
set search_path = ''
as $$
  select c.id, c.board_id, c.column_id, c.pos, c.title, c.due_date, c.label_ids, c.custom,
         array(select a.profile_id from public.board_card_assignees a where a.card_id = c.id),
         (select count(*) from public.board_card_checks i where i.card_id = c.id and i.done)::integer,
         (select count(*) from public.board_card_checks i where i.card_id = c.id)::integer,
         (select count(*) from public.board_card_comments m where m.card_id = c.id)::integer,
         (select count(*) from public.board_card_files l join public.files f on f.id = l.file_id
           where l.card_id = c.id and f.archived_at is null)::integer,
         c.entered_at, c.status, c.priority
    from public.board_cards c
    join public.board_columns k on k.id = c.column_id
   where c.board_id = any (p_boards)
     and (p_card is null or c.id = p_card)
     and (p_assignee is null or (not k.done and exists (
            select 1 from public.board_card_assignees a where a.card_id = c.id and a.profile_id = p_assignee)))
   order by (case when p_assignee is not null then c.due_date end) asc nulls last, c.board_id, k.pos, c.pos, c.id
   limit p_limit
$$;

revoke execute on function public.board_card_faces(uuid[], uuid, uuid, integer) from public, anon, authenticated;
grant execute on function public.board_card_faces(uuid[], uuid, uuid, integer) to service_role;
