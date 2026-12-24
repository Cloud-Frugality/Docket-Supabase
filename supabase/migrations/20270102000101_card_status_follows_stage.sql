-- A card's status follows its moves. Reaching the Done stage makes it Completed; leaving the Done stage puts a
-- Completed card back to In Progress; leaving the board's first stage for a later one starts a Not Started card,
-- In Progress. Blocked is never changed by a move: it stays until someone changes it. Set in the same call as
-- the move, so a move is one change and one line in the log. A status sent with the move (update_card) is
-- taken as sent. _shared/card-status.ts has the same rule, for the log's line, with its tests.
--
-- Nothing is dropped and no function's arguments change, so every grant stays and an app or a function
-- deployed before this one works as it did.

-- The status a card in p_status has once it moves from column p_from to column p_to. The first stage is the
-- one a board lists first (its lowest pos), for the board each column is on: a card moved to another board
-- leaves the first stage of the one it was on, and isn't counted as started when it lands in the new one's
-- first stage.
create function public.card_status_after_move(p_status text, p_from uuid, p_to uuid)
returns text
language sql
stable
set search_path = ''
as $$
  with stage as (
    select k.id, k.done,
           not exists (select 1 from public.board_columns e
                        where e.board_id = k.board_id and (e.pos, e.id) < (k.pos, k.id)) as is_first
      from public.board_columns k
     where k.id in (p_from, p_to)
  )
  select case
    when p_from is not distinct from p_to or p_status = 'blocked' then p_status
    when coalesce((select done from stage where id = p_to), false) then 'completed'
    when p_status = 'completed' and coalesce((select done from stage where id = p_from), false) then 'in_progress'
    when p_status = 'not_started'
         and coalesce((select is_first from stage where id = p_from), false)
         and not coalesce((select is_first from stage where id = p_to), false) then 'in_progress'
    else p_status
  end
$$;

revoke execute on function public.card_status_after_move(text, uuid, uuid) from public, anon, authenticated;
grant execute on function public.card_status_after_move(text, uuid, uuid) to service_role;

-- As before, and the card's status follows the move. Same arguments, so its grants stay.
create or replace function public.move_board_card(p_card uuid, p_column uuid, p_index integer, p_actor uuid)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_board uuid;
  v_from uuid;
  v_pos integer;
begin
  v_board := public.lock_card_board(p_card);
  select column_id into v_from from public.board_cards where id = p_card;
  perform public.board_column_check(v_board, p_column, p_card, p_column <> v_from);
  v_pos := public.board_card_pos(p_column, p_index, p_card);
  update public.board_cards
     set column_id = p_column,
         pos = v_pos,
         status = case when p_column <> v_from then public.card_status_after_move(status, v_from, p_column) else status end,
         revision = revision + case when p_column <> v_from then 1 else 0 end,
         updated_at = now(), updated_by = p_actor
   where id = p_card;
end;
$$;

-- As before, and with p_column, another column of the board, the card's status follows the move unless
-- p_patch sends one, which is taken as sent. Same arguments, so its grants stay.
create or replace function public.update_board_card(
  p_card uuid,
  p_patch jsonb,
  p_assignees uuid[],
  p_actor uuid,
  p_roles jsonb default '{}'::jsonb,
  p_revision integer default null,
  p_unique jsonb default '{}'::jsonb,
  p_column uuid default null,
  p_index integer default null
)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_board uuid;
  v_from uuid;
  v_column uuid;
  v_pos integer;
  v_revision integer;
begin
  v_board := public.lock_card_board(p_card);
  select column_id, pos, revision into v_column, v_pos, v_revision from public.board_cards where id = p_card;
  v_from := v_column;
  if p_revision is not null and p_revision <> v_revision then
    raise exception 'card_stale';
  end if;
  perform public.board_answers_check(v_board, p_unique, p_card);
  if p_column is not null and p_column <> v_column then
    perform public.board_column_check(v_board, p_column, p_card, true);
    v_pos := public.board_card_pos(p_column, p_index, p_card);
    v_column := p_column;
  end if;
  update public.board_cards
     set title = coalesce(p_patch ->> 'title', title),
         description = coalesce(p_patch ->> 'description', description),
         due_date = case when p_patch ? 'due_date' then (p_patch ->> 'due_date')::date else due_date end,
         label_ids = case when p_patch ? 'label_ids'
                          then array(select jsonb_array_elements_text(p_patch -> 'label_ids'))::uuid[]
                          else label_ids end,
         custom = coalesce(p_patch -> 'custom', custom),
         status = coalesce(p_patch ->> 'status',
                           case when v_column <> v_from then public.card_status_after_move(status, v_from, v_column) else status end),
         priority = coalesce(p_patch ->> 'priority', priority),
         column_id = v_column,
         pos = v_pos,
         revision = revision + 1,
         updated_at = now(), updated_by = p_actor
   where id = p_card;
  if p_assignees is not null then
    delete from public.board_card_assignees where card_id = p_card and profile_id <> all (p_assignees);
    insert into public.board_card_assignees (card_id, profile_id, role, added_by)
    select p_card, a, coalesce(p_roles ->> a::text, 'responsible'), p_actor from unnest(p_assignees) a
    on conflict (card_id, profile_id) do update set role = excluded.role
      where coalesce(p_roles, '{}'::jsonb) ? excluded.profile_id::text;
  end if;
end;
$$;

-- As before, and the card's status follows the move, from the column it was in on the old board to p_column
-- on the new one. Same arguments, so its grants stay.
create or replace function public.move_card_to_board(
  p_card uuid,
  p_board uuid,
  p_column uuid,
  p_custom jsonb,
  p_people uuid[],
  p_actor uuid,
  p_max integer,
  p_unique jsonb default '{}'::jsonb
)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_from uuid;
  v_number integer;
  v_pos integer;
begin
  select board_id into v_from from public.board_cards where id = p_card;
  if v_from is null then
    raise exception 'card_not_found';
  end if;
  -- Both boards are held, always in the same order, so two moves that cross can't wait on each other.
  perform 1 from public.boards where id in (v_from, p_board) order by id for update;
  -- Looked for again now the boards are ours: the card may have gone, or moved, while we waited.
  if not exists (select 1 from public.board_cards where id = p_card and board_id = v_from) then
    raise exception 'card_not_found';
  end if;
  if exists (select 1 from public.board_cards where id = p_card and archived_at is not null) then
    raise exception 'card_archived';
  end if;
  if not exists (
       select 1 from public.boards a
         join public.boards b on b.team_id = a.team_id and b.id <> a.id
        where a.id = v_from and b.id = p_board and a.archived_at is null and b.archived_at is null) then
    raise exception 'board_not_found';
  end if;
  perform public.board_column_check(p_board, p_column, null, true);
  if (select count(*) from public.board_cards where board_id = p_board and archived_at is null) >= p_max then
    raise exception 'board_full';
  end if;
  perform public.board_answers_check(p_board, p_unique, p_card);
  insert into public.board_card_numbers as n (board_id, last) values (p_board, 1)
  on conflict (board_id) do update set last = n.last + 1
  returning n.last into v_number;
  v_pos := public.board_card_pos(p_column, null, null);
  update public.board_cards
     set board_id = p_board,
         status = public.card_status_after_move(status, column_id, p_column),
         column_id = p_column,
         pos = v_pos,
         number = v_number,
         label_ids = '{}'::uuid[],
         custom = coalesce(p_custom, '{}'::jsonb),
         revision = revision + 1,
         updated_at = now(), updated_by = p_actor
   where id = p_card;
  delete from public.board_card_assignees
   where card_id = p_card and profile_id <> all (coalesce(p_people, '{}'::uuid[]));
  update public.board_card_checks
     set assignee = null
   where card_id = p_card and assignee is not null and assignee <> all (coalesce(p_people, '{}'::uuid[]));
  -- The update told the board the card is on now. The one it left hears here.
  perform public.send_board_change('board_cards', array[v_from]);
end;
$$;

-- The cards already in a Done stage are Completed now, as the rule would have made them, archived ones too:
-- a finished card archived from Done is a finished card, and one restored there should read so. Blocked ones
-- stay Blocked. Their revision goes up, so a form open on one with the old status is told it changed; who
-- changed them last and when stays, as nobody did.
update public.board_cards c
   set status = 'completed',
       revision = c.revision + 1
  from public.board_columns k
 where k.id = c.column_id and k.done and c.status not in ('completed', 'blocked');
