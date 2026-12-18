-- A change to a board now says which board. The app heard only the table's name on app:invalidate, and read
-- every board it had open again; the message for the board tables gains `boards`, the ids of the boards
-- the change touched: { "table": "board_cards", "boards": ["<board id>"] }. With more than 20 it is left
-- out, and the app reads as it did. Templates belong to a team, not a board, and keep the plain message.
--
-- A statement trigger can see the rows it changed only when it is for one kind of change, so each table
-- gets three in place of its one. Dropping the old trigger drops no data.

-- Sends the message, when realtime is there to take it (as notify_invalidate does).
create function public.send_board_change(p_table text, p_boards uuid[])
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if to_regclass('realtime.messages_' || to_char(now() at time zone 'utc', 'YYYY_MM_DD')) is null then
    return;
  end if;
  perform realtime.send(
    case when cardinality(p_boards) between 1 and 20
         then jsonb_build_object('table', p_table, 'boards', to_jsonb(p_boards))
         else jsonb_build_object('table', p_table) end,
    'change', 'app:invalidate', true);
end;
$$;

-- For boards itself: the rows changed are the boards. A statement that changed no row says nothing.
create function public.notify_board_itself()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  ids uuid[];
begin
  ids := array(select x.id from (select distinct c.id from changed c limit 21) x);
  if cardinality(ids) > 0 then
    perform public.send_board_change(tg_table_name, ids);
  end if;
  return null;
end;
$$;

-- For the tables that name their board: columns, labels, cards and who may see it.
create function public.notify_board_part()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  ids uuid[];
begin
  ids := array(select x.board_id from (select distinct c.board_id from changed c limit 21) x);
  if cardinality(ids) > 0 then
    perform public.send_board_change(tg_table_name, ids);
  end if;
  return null;
end;
$$;

-- For what hangs off a card: the people on it, its checklist, comments and files. The board is the card's.
-- When the card has gone too (it was deleted, and these went with it), nothing is said here: the card's own
-- message, or its board's, says which board.
create function public.notify_board_card_part()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  ids uuid[];
begin
  ids := array(select x.board_id from (
                 select distinct k.board_id from changed c join public.board_cards k on k.id = c.card_id limit 21) x);
  if cardinality(ids) > 0 then
    perform public.send_board_change(tg_table_name, ids);
  end if;
  return null;
end;
$$;

revoke execute on function
  public.send_board_change(text, uuid[]),
  public.notify_board_itself(),
  public.notify_board_part(),
  public.notify_board_card_part()
  from public, anon, authenticated;

do $$
declare
  t record;
begin
  for t in
    select * from (values
      ('boards', 'notify_board_itself'),
      ('board_columns', 'notify_board_part'),
      ('board_labels', 'notify_board_part'),
      ('board_cards', 'notify_board_part'),
      ('board_access', 'notify_board_part'),
      ('board_card_assignees', 'notify_board_card_part'),
      ('board_card_checks', 'notify_board_card_part'),
      ('board_card_comments', 'notify_board_card_part'),
      ('board_card_files', 'notify_board_card_part')
    ) as v (name, fn)
  loop
    execute format('drop trigger notify_invalidate on public.%I', t.name);
    execute format(
      'create trigger notify_inserted after insert on public.%I
         referencing new table as changed for each statement execute function public.%I()', t.name, t.fn);
    execute format(
      'create trigger notify_updated after update on public.%I
         referencing new table as changed for each statement execute function public.%I()', t.name, t.fn);
    execute format(
      'create trigger notify_deleted after delete on public.%I
         referencing old table as changed for each statement execute function public.%I()', t.name, t.fn);
  end loop;
end;
$$;
