-- What board_administration asks the database to do in one go. Each save that writes more than one thing
-- is one function here, so all of it is saved or none. Whatever reorders a board's cards or columns takes
-- the board's row first (for update), so two people moving cards at once wait their turn and the places in
-- a column stay 0, 1, 2 with no gaps. Who may do what is checked by the function before it calls these.

-- A new board with its columns, labels and who may see it. p_columns is [{ name, colour, done, limit }],
-- p_labels [{ name, colour }] and p_access [{ kind, id, canEdit }], each in order.
create or replace function public.create_board(
  p_team uuid,
  p_name text,
  p_description text,
  p_client uuid,
  p_engagement uuid,
  p_fields jsonb,
  p_columns jsonb,
  p_labels jsonb,
  p_access jsonb,
  p_actor uuid
)
returns uuid
language plpgsql
set search_path = ''
as $$
declare
  v_board uuid;
begin
  insert into public.boards (team_id, name, description, client_id, engagement_id, fields, created_by)
  values (p_team, p_name, p_description, p_client, p_engagement, p_fields, p_actor)
  returning id into v_board;
  insert into public.board_columns (board_id, name, colour, done, card_limit, pos)
  select v_board, c.value ->> 'name', c.value ->> 'colour', coalesce((c.value ->> 'done')::boolean, false),
         (c.value ->> 'limit')::integer, (c.ordinality - 1)::integer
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

-- A board's columns, whole and in order: [{ id, name, colour, done, limit }]. One with an id the board
-- does not have is new. One left out is removed; its cards go to the end of the column p_moves names for
-- it ({ removed id: kept id }), and with cards and nowhere to send them the whole save is refused.
create or replace function public.save_board_columns(p_board uuid, p_columns jsonb, p_moves jsonb, p_actor uuid)
returns void
language plpgsql
set search_path = ''
as $$
declare
  r record;
  v_target uuid;
begin
  perform 1 from public.boards where id = p_board for update;
  if not found then
    raise exception 'board_not_found';
  end if;
  -- No column is Done while they change, so the one-Done index never sees two.
  update public.board_columns set done = false where board_id = p_board and done;
  update public.board_columns k
     set name = c.value ->> 'name',
         colour = c.value ->> 'colour',
         done = coalesce((c.value ->> 'done')::boolean, false),
         card_limit = (c.value ->> 'limit')::integer,
         pos = (c.ordinality - 1)::integer
    from jsonb_array_elements(p_columns) with ordinality c
   where k.board_id = p_board and k.id = (c.value ->> 'id')::uuid;
  insert into public.board_columns (id, board_id, name, colour, done, card_limit, pos)
  select (c.value ->> 'id')::uuid, p_board, c.value ->> 'name', c.value ->> 'colour', coalesce((c.value ->> 'done')::boolean, false),
         (c.value ->> 'limit')::integer, (c.ordinality - 1)::integer
    from jsonb_array_elements(p_columns) with ordinality c
   where not exists (select 1 from public.board_columns k where k.id = (c.value ->> 'id')::uuid);

  for r in
    select k.id from public.board_columns k
     where k.board_id = p_board
       and not exists (select 1 from jsonb_array_elements(p_columns) c where (c.value ->> 'id')::uuid = k.id)
  loop
    if exists (select 1 from public.board_cards where column_id = r.id) then
      v_target := (p_moves ->> r.id::text)::uuid;
      if v_target is null or v_target = r.id or not exists (
           select 1 from public.board_columns k
            where k.id = v_target and k.board_id = p_board
              and exists (select 1 from jsonb_array_elements(p_columns) c where (c.value ->> 'id')::uuid = k.id)) then
        raise exception 'column_has_cards';
      end if;
      -- After the cards already there, in the order they had.
      update public.board_cards c
         set column_id = v_target,
             pos = ((select count(*) from public.board_cards t where t.column_id = v_target) + o.rn - 1)::integer
        from (select x.id, row_number() over (order by x.pos, x.id) as rn from public.board_cards x where x.column_id = r.id) o
       where c.id = o.id;
    end if;
    delete from public.board_columns where id = r.id;
  end loop;
  update public.boards set updated_at = now(), updated_by = p_actor where id = p_board;
end;
$$;

-- A board's labels, whole and in order: [{ id, name, colour }]. One left out is removed, and comes off
-- every card that had it.
create or replace function public.save_board_labels(p_board uuid, p_labels jsonb, p_actor uuid)
returns void
language plpgsql
set search_path = ''
as $$
begin
  update public.board_cards c
     set label_ids = array(select x from unnest(c.label_ids) x
                            where x in (select (l.value ->> 'id')::uuid from jsonb_array_elements(p_labels) l))
   where c.board_id = p_board
     and exists (select 1 from unnest(c.label_ids) x
                  where x not in (select (l.value ->> 'id')::uuid from jsonb_array_elements(p_labels) l));
  delete from public.board_labels k
   where k.board_id = p_board
     and not exists (select 1 from jsonb_array_elements(p_labels) l where (l.value ->> 'id')::uuid = k.id);
  update public.board_labels k
     set name = l.value ->> 'name', colour = l.value ->> 'colour', pos = (l.ordinality - 1)::integer
    from jsonb_array_elements(p_labels) with ordinality l
   where k.board_id = p_board and k.id = (l.value ->> 'id')::uuid;
  insert into public.board_labels (id, board_id, name, colour, pos)
  select (l.value ->> 'id')::uuid, p_board, l.value ->> 'name', l.value ->> 'colour', (l.ordinality - 1)::integer
    from jsonb_array_elements(p_labels) with ordinality l
   where not exists (select 1 from public.board_labels k where k.id = (l.value ->> 'id')::uuid);
  update public.boards set updated_at = now(), updated_by = p_actor where id = p_board;
end;
$$;

-- Who may see a board, replaced whole: [{ kind, id, canEdit }].
create or replace function public.replace_board_access(p_board uuid, p_entries jsonb)
returns void
language plpgsql
set search_path = ''
as $$
begin
  delete from public.board_access where board_id = p_board;
  insert into public.board_access (board_id, principal_kind, principal_id, can_edit)
  select p_board, a.value ->> 'kind', (a.value ->> 'id')::uuid, coalesce((a.value ->> 'canEdit')::boolean, false)
    from jsonb_array_elements(p_entries) a;
end;
$$;

-- A new card at p_index of its column (null, or past the end, is the end), with the people on it.
-- p_max is the most cards a board holds.
create or replace function public.create_board_card(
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
  p_max integer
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
  insert into public.board_cards (board_id, column_id, pos, title, description, due_date, label_ids, custom, created_by)
  values (p_board, p_column, v_at, p_title, p_description, p_due, p_labels, p_custom, p_actor)
  returning id into v_card;
  insert into public.board_card_assignees (card_id, profile_id)
  select v_card, a from unnest(p_assignees) a on conflict do nothing;
  return v_card;
end;
$$;

-- What a card says, changed: only the keys p_patch holds (title, description, due_date, label_ids,
-- custom; a due_date of null clears it), and the people on it when p_assignees is given.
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

-- A card moved to p_index of a column of its board: where it ends up among that column's other cards,
-- from 0 (null, or past the end, is the end). The column it leaves closes up and the one it joins makes room.
create or replace function public.move_board_card(p_card uuid, p_column uuid, p_index integer, p_actor uuid)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_board uuid;
  v_from uuid;
  v_pos integer;
  v_count integer;
  v_at integer;
begin
  select board_id into v_board from public.board_cards where id = p_card;
  if v_board is null then
    raise exception 'card_not_found';
  end if;
  perform 1 from public.boards where id = v_board for update;
  -- Read again now the board is ours: someone may have moved or deleted the card while we waited.
  select column_id, pos into v_from, v_pos from public.board_cards where id = p_card;
  if not found then
    raise exception 'card_not_found';
  end if;
  if not exists (select 1 from public.board_columns where id = p_column and board_id = v_board) then
    raise exception 'column_not_found';
  end if;
  update public.board_cards set pos = pos - 1 where column_id = v_from and pos > v_pos;
  select count(*) into v_count from public.board_cards where column_id = p_column and id <> p_card;
  v_at := greatest(least(coalesce(p_index, v_count), v_count), 0);
  update public.board_cards set pos = pos + 1 where column_id = p_column and id <> p_card and pos >= v_at;
  update public.board_cards
     set column_id = p_column, pos = v_at, updated_at = now(), updated_by = p_actor
   where id = p_card;
end;
$$;

-- A card deleted, with everything on it. Its column closes up.
create or replace function public.delete_board_card(p_card uuid)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_board uuid;
  v_from uuid;
  v_pos integer;
begin
  select board_id into v_board from public.board_cards where id = p_card;
  if v_board is null then
    return;
  end if;
  perform 1 from public.boards where id = v_board for update;
  delete from public.board_cards where id = p_card returning column_id, pos into v_from, v_pos;
  if found then
    update public.board_cards set pos = pos - 1 where column_id = v_from and pos > v_pos;
  end if;
end;
$$;

-- A card's checklist in a new order: every item's id, first to last.
create or replace function public.order_board_checks(p_card uuid, p_ids uuid[])
returns void
language sql
set search_path = ''
as $$
  update public.board_card_checks k
     set pos = (o.ord - 1)::integer
    from unnest(p_ids) with ordinality o (id, ord)
   where k.id = o.id and k.card_id = p_card;
$$;

-- Cards as a board shows them: what is on the face, who is on each and how much hangs off it. Files in the
-- recycle bin are not counted. Narrowed to one card (p_card), or to the cards one person is on that are not
-- in a Done column (p_assignee), soonest due first. Otherwise in the order of the board.
create or replace function public.board_card_faces(
  p_boards uuid[],
  p_card uuid default null,
  p_assignee uuid default null,
  p_limit integer default 2001
)
returns table (
  id uuid, board_id uuid, column_id uuid, pos integer, title text, due_date date, label_ids uuid[], custom jsonb,
  assignee_ids uuid[], checklist_done integer, checklist_total integer, comment_count integer, file_count integer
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
           where l.card_id = c.id and f.archived_at is null)::integer
    from public.board_cards c
    join public.board_columns k on k.id = c.column_id
   where c.board_id = any (p_boards)
     and (p_card is null or c.id = p_card)
     and (p_assignee is null or (not k.done and exists (
            select 1 from public.board_card_assignees a where a.card_id = c.id and a.profile_id = p_assignee)))
   order by (case when p_assignee is not null then c.due_date end) asc nulls last, c.board_id, k.pos, c.pos, c.id
   limit p_limit
$$;

-- How many cards each board holds.
create or replace function public.board_card_counts(p_boards uuid[])
returns table (board_id uuid, cards integer)
language sql
stable
set search_path = ''
as $$
  select c.board_id, count(*)::integer from public.board_cards c where c.board_id = any (p_boards) group by c.board_id
$$;

-- The active people who hold Users & Access Roles write at All: they see every board.
create or replace function public.global_admin_ids()
returns setof uuid
language sql
stable
set search_path = ''
as $$
  select p.id
    from public.profiles p
   where p.status = 'active'
     and (select l.write_level >= 2 from public.caller_permission_levels(p.id, 'Users & Access Roles') l)
$$;

-- Whether another card of the board already holds this answer to a field that must be unique, capitals
-- aside. p_self is the card being changed.
create or replace function public.board_answer_taken(p_board uuid, p_key text, p_value text, p_self uuid)
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (
    select 1 from public.board_cards c
     where c.board_id = p_board and lower(c.custom ->> p_key) = lower(p_value) and (p_self is null or c.id <> p_self))
$$;

revoke execute on function
  public.create_board(uuid, text, text, uuid, uuid, jsonb, jsonb, jsonb, jsonb, uuid),
  public.save_board_columns(uuid, jsonb, jsonb, uuid),
  public.save_board_labels(uuid, jsonb, uuid),
  public.replace_board_access(uuid, jsonb),
  public.create_board_card(uuid, uuid, integer, text, text, date, uuid[], jsonb, uuid[], uuid, integer),
  public.update_board_card(uuid, jsonb, uuid[], uuid),
  public.move_board_card(uuid, uuid, integer, uuid),
  public.delete_board_card(uuid),
  public.order_board_checks(uuid, uuid[]),
  public.board_card_faces(uuid[], uuid, uuid, integer),
  public.board_card_counts(uuid[]),
  public.global_admin_ids(),
  public.board_answer_taken(uuid, text, text, uuid)
  from public, anon, authenticated;
grant execute on function
  public.create_board(uuid, text, text, uuid, uuid, jsonb, jsonb, jsonb, jsonb, uuid),
  public.save_board_columns(uuid, jsonb, jsonb, uuid),
  public.save_board_labels(uuid, jsonb, uuid),
  public.replace_board_access(uuid, jsonb),
  public.create_board_card(uuid, uuid, integer, text, text, date, uuid[], jsonb, uuid[], uuid, integer),
  public.update_board_card(uuid, jsonb, uuid[], uuid),
  public.move_board_card(uuid, uuid, integer, uuid),
  public.delete_board_card(uuid),
  public.order_board_checks(uuid, uuid[]),
  public.board_card_faces(uuid[], uuid, uuid, integer),
  public.board_card_counts(uuid[]),
  public.global_admin_ids(),
  public.board_answer_taken(uuid, text, text, uuid)
  to service_role;
