-- Boards, second round. Who put someone on a card, and who gave them a checklist item and when, are now
-- kept, so the app can tell a person what is new for them (board_card_news). A card can be copied, and
-- moved to another board of its team. Removing a column writes a line for each card it moves. Nothing is
-- dropped: three columns and two indexes are added, and functions are replaced with the arguments they had.

-- ---------------------------------------------------------------- columns and indexes

-- Who put the person on the card. Empty on the rows from before this: nobody wrote it down then.
alter table public.board_card_assignees
  add column added_by uuid references public.profiles (id) on delete set null;

-- When a checklist item was given to whoever it is for, and who by. Empty on the items from before this.
alter table public.board_card_checks
  add column assigned_at timestamptz,
  add column assigned_by uuid references public.profiles (id) on delete set null;

-- When an item is given to someone is noted here, by the database's own clock, so every way it happens is
-- covered and the news read can set it against the time it gave out. An item that is for nobody has neither.
create function private.stamp_check_assigned()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and new.assignee is not distinct from old.assignee then
    return new;
  end if;
  if new.assignee is null then
    new.assigned_at := null;
    new.assigned_by := null;
  else
    new.assigned_at := now();
  end if;
  return new;
end;
$$;
create trigger stamp_assigned before insert or update of assignee on public.board_card_checks
  for each row execute function private.stamp_check_assigned();

-- What is new for one person is read from their own rows.
create index board_card_checks_assignee on public.board_card_checks (assignee) where assignee is not null;
create index board_card_comments_mentions on public.board_card_comments using gin (mentions);

-- A card that changes board is told to both boards: the update's own message names the board it is on now,
-- and the function that moves it says the one it left.
grant execute on function public.send_board_change(text, uuid[]) to service_role;

-- ---------------------------------------------------------------- cards, as before, noting who did it

-- As before, and: each person is put on the card by p_actor, and each checklist item with someone on it is
-- given to them by p_actor (the trigger notes when, and clears it on an item for nobody). Same arguments, so its grants stay.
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
  p_max integer,
  p_status text default 'not_started',
  p_priority text default 'medium',
  p_roles jsonb default '{}'::jsonb,
  p_checklist jsonb default '[]'::jsonb,
  p_files uuid[] default '{}',
  p_unique jsonb default '{}'::jsonb
)
returns uuid
language plpgsql
set search_path = ''
as $$
declare
  v_number integer;
  v_pos integer;
  v_card uuid;
begin
  perform 1 from public.boards where id = p_board for update;
  if not found then
    raise exception 'board_not_found';
  end if;
  perform public.board_column_check(p_board, p_column, null, true);
  if (select count(*) from public.board_cards where board_id = p_board and archived_at is null) >= p_max then
    raise exception 'board_full';
  end if;
  perform public.board_answers_check(p_board, p_unique, null);
  insert into public.board_card_numbers as n (board_id, last) values (p_board, 1)
  on conflict (board_id) do update set last = n.last + 1
  returning n.last into v_number;
  v_pos := public.board_card_pos(p_column, p_index, null);
  insert into public.board_cards (board_id, column_id, pos, number, title, description, due_date, label_ids, custom, status, priority, created_by)
  values (p_board, p_column, v_pos, v_number, p_title, p_description, p_due, p_labels, p_custom, p_status, p_priority, p_actor)
  returning id into v_card;
  insert into public.board_card_assignees (card_id, profile_id, role, added_by)
  select v_card, a, coalesce(p_roles ->> a::text, 'responsible'), p_actor from unnest(p_assignees) a on conflict do nothing;
  insert into public.board_card_checks (card_id, text, assignee, due_date, pos, assigned_by)
  select v_card, i.value ->> 'text', (i.value ->> 'assigneeId')::uuid, (i.value ->> 'dueDate')::date, (i.ordinality - 1)::integer, p_actor
    from jsonb_array_elements(coalesce(p_checklist, '[]'::jsonb)) with ordinality i;
  insert into public.board_card_files (card_id, file_id, added_by)
  select v_card, f, p_actor from unnest(coalesce(p_files, '{}'::uuid[])) f on conflict do nothing;
  return v_card;
end;
$$;

-- As before, and: someone new to the card is put on it by p_actor. Someone already on it keeps who added
-- them and when. Same arguments, so its grants stay.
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
  v_column uuid;
  v_pos integer;
  v_revision integer;
begin
  v_board := public.lock_card_board(p_card);
  select column_id, pos, revision into v_column, v_pos, v_revision from public.board_cards where id = p_card;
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
         status = coalesce(p_patch ->> 'status', status),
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

-- As before, and: an item with someone on it is given to them by p_actor. Same arguments, so its
-- grants stay.
create or replace function public.add_board_check(p_card uuid, p_text text, p_assignee uuid, p_due date, p_actor uuid, p_max integer)
returns uuid
language plpgsql
set search_path = ''
as $$
declare
  v_id uuid;
begin
  perform public.lock_card_board(p_card);
  if (select count(*) from public.board_card_checks where card_id = p_card) >= p_max then
    raise exception 'too_many_checks';
  end if;
  insert into public.board_card_checks (card_id, text, assignee, due_date, pos, assigned_by)
  values (p_card, p_text, p_assignee, p_due,
          (select coalesce(max(k.pos) + 1, 0) from public.board_card_checks k where k.card_id = p_card), p_actor)
  returning id into v_id;
  update public.board_cards set updated_at = now(), updated_by = p_actor where id = p_card;
  return v_id;
end;
$$;

-- ---------------------------------------------------------------- removing a column

-- As before, and: each card a removed column gives to another gets its line in the audit log, in the same
-- transaction: card_moved, 'From "<removed>" to "<the column it lands in>"', by p_actor. At most 500 lines
-- for one removed column, in the cards' order; when it held more, one further line on the board says how
-- many more went the same way. Same arguments, so its grants stay.
create or replace function public.save_board_columns(p_board uuid, p_columns jsonb, p_moves jsonb, p_actor uuid)
returns void
language plpgsql
set search_path = ''
as $$
declare
  r record;
  v_target uuid;
  v_said text;
  v_cards integer;
begin
  perform 1 from public.boards where id = p_board for update;
  if not found then
    raise exception 'board_not_found';
  end if;
  -- No column is Done while they change, so the one-Done index never sees two.
  update public.board_columns set done = false where board_id = p_board and done;
  update public.board_columns k
     set name = c.value ->> 'name',
         colour = coalesce(c.value ->> 'colour', k.colour),
         done = coalesce((c.value ->> 'done')::boolean, false),
         card_limit = (c.value ->> 'limit')::integer,
         limit_holds = coalesce((c.value ->> 'limitHolds')::boolean, k.limit_holds),
         min_hours = case when c.value ? 'minHours' then (c.value ->> 'minHours')::integer else k.min_hours end,
         max_hours = case when c.value ? 'maxHours' then (c.value ->> 'maxHours')::integer else k.max_hours end,
         pos = (c.ordinality - 1)::integer
    from jsonb_array_elements(p_columns) with ordinality c
   where k.board_id = p_board and k.id = (c.value ->> 'id')::uuid;
  insert into public.board_columns (id, board_id, name, colour, done, card_limit, limit_holds, min_hours, max_hours, pos)
  select (c.value ->> 'id')::uuid, p_board, c.value ->> 'name', coalesce(c.value ->> 'colour', 'grey'),
         coalesce((c.value ->> 'done')::boolean, false), (c.value ->> 'limit')::integer,
         coalesce((c.value ->> 'limitHolds')::boolean, false),
         (c.value ->> 'minHours')::integer, (c.value ->> 'maxHours')::integer, (c.ordinality - 1)::integer
    from jsonb_array_elements(p_columns) with ordinality c
   where not exists (select 1 from public.board_columns k where k.id = (c.value ->> 'id')::uuid);

  for r in
    select k.id, k.name from public.board_columns k
     where k.board_id = p_board
       and not exists (select 1 from jsonb_array_elements(p_columns) c where (c.value ->> 'id')::uuid = k.id)
  loop
    if exists (select 1 from public.board_cards where column_id = r.id) then
      v_target := (p_moves ->> r.id::text)::uuid;
      if v_target is null or v_target = r.id or not exists (
           select 1 from public.board_columns k
            where k.id = v_target and k.board_id = p_board
              and exists (select 1 from jsonb_array_elements(p_columns) c where (c.value ->> 'id')::uuid = k.id)) then
        if exists (select 1 from public.board_cards where column_id = r.id and archived_at is null) then
          raise exception 'column_has_cards';
        end if;
        -- Only archived cards are left in it, and nobody was asked about those.
        select k.id into v_target
          from public.board_columns k
         where k.board_id = p_board
           and exists (select 1 from jsonb_array_elements(p_columns) c where (c.value ->> 'id')::uuid = k.id)
         order by k.pos, k.id limit 1;
      end if;
      -- Said before they move: a delete or a move is in the log with it, or neither happens.
      v_said := format('From "%s" to "%s"', r.name, (select k.name from public.board_columns k where k.id = v_target));
      select count(*) into v_cards from public.board_cards where column_id = r.id;
      perform public.write_audit(p_actor, 'card_moved', 'card', x.id, x.title, v_said)
         from (select c.id, c.title from public.board_cards c where c.column_id = r.id order by c.pos, c.id limit 500) x;
      if v_cards > 500 then
        perform public.write_audit(p_actor, 'card_moved', 'board', p_board, null,
                                   format('%s more cards from "%s" to "%s"', v_cards - 500, r.name,
                                          (select k.name from public.board_columns k where k.id = v_target)));
      end if;
      -- After the cards already there, in the order they had.
      update public.board_cards c
         set column_id = v_target,
             pos = (select coalesce(max(t.pos), 0) from public.board_cards t where t.column_id = v_target) + o.rn * 1024
        from (select x.id, (row_number() over (order by x.pos, x.id))::integer as rn from public.board_cards x where x.column_id = r.id) o
       where c.id = o.id;
    end if;
    delete from public.board_columns where id = r.id;
  end loop;
  update public.boards set updated_at = now(), updated_by = p_actor where id = p_board;
end;
$$;

-- ---------------------------------------------------------------- copying a card

-- A copy of a card, straight after it in its column, with the board's next number. It takes the original's
-- description, due date, labels and priority; p_title and p_custom are its title and answers; the people on
-- it are the original's who are among p_people (the ones who still see the board); and with p_checklist its
-- checklist, unticked, an item keeping whoever it is for only if they are among p_people. Its status starts
-- over, and it has no comments and no files. A column whose limit holds and is reached refuses it
-- (column_full), as does a full board (board_full) and an archived original (card_archived). Returns its id.
create function public.copy_board_card(
  p_card uuid,
  p_title text,
  p_custom jsonb,
  p_people uuid[],
  p_checklist boolean,
  p_actor uuid,
  p_max integer
)
returns uuid
language plpgsql
set search_path = ''
as $$
declare
  v_board uuid;
  v_from public.board_cards%rowtype;
  v_index integer;
  v_number integer;
  v_pos integer;
  v_card uuid;
begin
  v_board := public.lock_card_board(p_card);
  select * into v_from from public.board_cards where id = p_card;
  if v_from.archived_at is not null then
    raise exception 'card_archived';
  end if;
  perform public.board_column_check(v_board, v_from.column_id, null, true);
  if (select count(*) from public.board_cards where board_id = v_board and archived_at is null) >= p_max then
    raise exception 'board_full';
  end if;
  insert into public.board_card_numbers as n (board_id, last) values (v_board, 1)
  on conflict (board_id) do update set last = n.last + 1
  returning n.last into v_number;
  -- How many cards of the column come up to and with the original: the copy's place is the next one.
  select count(*) into v_index
    from public.board_cards c
   where c.column_id = v_from.column_id and c.archived_at is null and (c.pos, c.id) <= (v_from.pos, v_from.id);
  v_pos := public.board_card_pos(v_from.column_id, v_index, null);
  insert into public.board_cards (board_id, column_id, pos, number, title, description, due_date, label_ids, custom, status, priority, created_by)
  values (v_board, v_from.column_id, v_pos, v_number, p_title, v_from.description, v_from.due_date, v_from.label_ids,
          coalesce(p_custom, '{}'::jsonb), 'not_started', v_from.priority, p_actor)
  returning id into v_card;
  insert into public.board_card_assignees (card_id, profile_id, role, added_by)
  select v_card, a.profile_id, a.role, p_actor
    from public.board_card_assignees a
   where a.card_id = p_card and a.profile_id = any (coalesce(p_people, '{}'::uuid[]));
  if p_checklist then
    insert into public.board_card_checks (card_id, text, assignee, due_date, pos, assigned_by)
    select v_card, k.text, case when k.assignee = any (coalesce(p_people, '{}'::uuid[])) then k.assignee end, k.due_date, k.pos, p_actor
      from public.board_card_checks k
     where k.card_id = p_card;
  end if;
  return v_card;
end;
$$;

-- ---------------------------------------------------------------- moving a card to another board

-- A card moved to the end of p_column of p_board, another board of the same team. It keeps its title,
-- description, due date, status, priority, checklist, comments and files. Its labels are the old board's
-- and are dropped; its answers become p_custom (the ones the new board has a field for); the people on it
-- who are not among p_people (the ones who see the new board) come off, and a checklist item for one of
-- them is for nobody. It takes the new board's next number and its revision goes up. Refused when the
-- column's limit holds and is reached (column_full), the new board is full (board_full), an answer that
-- must be unique there is taken (answer_taken:<key>), the card is archived (card_archived), or the boards
-- are the same, of different teams or archived (board_not_found). All of it, or nothing.
create function public.move_card_to_board(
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

-- ---------------------------------------------------------------- what is new for one person

-- What the app tells a person about: the cards they were put on (assigned), the comments that mention them
-- (mentioned) and the checklist items given to them (check_assigned) since p_since, never by themselves,
-- newest first; and their own cards that are due up to the day after p_today and not in a Done column,
-- soonest first. Read from the person's own rows, which are indexed by person. Archived cards and the cards
-- of archived boards are left out. Whether the person can see each board is for the function to settle, so
-- more than it will show is given: at most p_limit of each. `now` is the time to ask from next.
create function public.board_card_news(p_user uuid, p_since timestamptz, p_today date, p_limit integer default 200)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'now', now(),
    'items', coalesce((
      select jsonb_agg(to_jsonb(x) order by x.happened_at desc)
        from (
          select n.kind, c.id as card_id, b.id as board_id, b.team_id, c.title, c.number, b.name as board_name, n.actor, n.happened_at
            from (
              select 'assigned'::text as kind, a.card_id, a.added_by as actor, a.added_at as happened_at
                from public.board_card_assignees a
               where a.profile_id = p_user and a.added_at > p_since and a.added_by is distinct from p_user
              union all
              select 'mentioned', m.card_id, m.author, m.created_at
                from public.board_card_comments m
               where m.mentions @> array[p_user] and m.created_at > p_since and m.author is distinct from p_user
              union all
              select 'check_assigned', k.card_id, k.assigned_by, k.assigned_at
                from public.board_card_checks k
               where k.assignee = p_user and k.assigned_at > p_since and k.assigned_by is distinct from p_user
            ) n
            join public.board_cards c on c.id = n.card_id
            join public.boards b on b.id = c.board_id
           where c.archived_at is null and b.archived_at is null
           order by n.happened_at desc
           limit greatest(1, least(coalesce(p_limit, 200), 500))
        ) x), '[]'::jsonb),
    'due', coalesce((
      select jsonb_agg(to_jsonb(y) order by y.due_date, y.card_id)
        from (
          select c.id as card_id, b.id as board_id, b.team_id, c.title, c.number, b.name as board_name, c.due_date
            from public.board_card_assignees a
            join public.board_cards c on c.id = a.card_id
            join public.board_columns k on k.id = c.column_id
            join public.boards b on b.id = c.board_id
           where a.profile_id = p_user and c.archived_at is null and b.archived_at is null and not k.done
             and c.due_date <= p_today + 1
           order by c.due_date, c.id
           limit greatest(1, least(coalesce(p_limit, 200), 500))
        ) y), '[]'::jsonb))
$$;

revoke execute on function
  public.copy_board_card(uuid, text, jsonb, uuid[], boolean, uuid, integer),
  public.move_card_to_board(uuid, uuid, uuid, jsonb, uuid[], uuid, integer, jsonb),
  public.board_card_news(uuid, timestamptz, date, integer)
  from public, anon, authenticated;
grant execute on function
  public.copy_board_card(uuid, text, jsonb, uuid[], boolean, uuid, integer),
  public.move_card_to_board(uuid, uuid, uuid, jsonb, uuid[], uuid, integer, jsonb),
  public.board_card_news(uuid, timestamptz, date, integer)
  to service_role;
