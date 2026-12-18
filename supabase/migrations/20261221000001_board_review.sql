-- Boards, after a review. Cards get a number, a revision and an archive; boards an archive and a number of
-- days after which finished cards are archived; a column's limit can hold; a board's list can let someone
-- comment without changing cards; and each person's last look at a card's comments is kept. A card's place
-- in its column now has gaps, so a move writes one row. The limits a card has (checklist, comments, files),
-- a column's limit and the answers that must be unique are all checked here, with the board's row held, so
-- two saves at once can't both pass. No table, column or row is dropped: only functions whose arguments or
-- result change, each made again straight after with its grants.

-- ---------------------------------------------------------------- columns and tables

alter table public.board_cards
  -- Raised by every save of the card's details and every move to another column, so a save made against an
  -- older one can be refused.
  add column revision integer not null default 0,
  -- 1 upward in the order the board's cards were made, and never used twice.
  add column number integer,
  add column archived_at timestamptz,
  add column archived_by uuid references public.profiles (id) on delete set null;

alter table public.boards
  add column archived_at timestamptz,
  add column archived_by uuid references public.profiles (id) on delete set null,
  -- Cards that have sat in the Done column this many days are archived by the hourly job. Null is never.
  add column archive_done_days integer check (archive_done_days between 1 and 365);

alter table public.board_columns add column limit_holds boolean not null default false;

-- Can comment sits between viewing and editing. Whoever can edit can comment.
alter table public.board_access add column can_comment boolean not null default false;
update public.board_access set can_comment = true where can_edit;

-- The last number each board gave out. Kept apart from the board's own row, so a new card is not a change
-- to the board that every open app hears of.
create table public.board_card_numbers (
  board_id uuid primary key references public.boards (id) on delete cascade,
  last integer not null
);
alter table public.board_card_numbers enable row level security;

-- The cards already here are numbered in the order they were made.
update public.board_cards c
   set number = o.rn
  from (select x.id, (row_number() over (partition by x.board_id order by x.created_at, x.id))::integer as rn
          from public.board_cards x) o
 where c.id = o.id;
insert into public.board_card_numbers (board_id, last)
select c.board_id, max(c.number) from public.board_cards c group by c.board_id;
alter table public.board_cards alter column number set not null;
create unique index board_cards_number on public.board_cards (board_id, number);
create index board_cards_archived on public.board_cards (board_id, archived_at) where archived_at is not null;

-- A card's place was 0, 1, 2 with no gaps. Now each is 1024 after the one before, so a card dropped between
-- two takes the middle and nothing else is written. The order is the same.
update public.board_cards set pos = (pos + 1) * 1024;

-- When each person last read a card's comments. Only the function reads and writes it, and nobody is told
-- of a change to it: it is one person's own.
create table public.board_card_reads (
  card_id uuid not null references public.board_cards (id) on delete cascade,
  profile_id uuid not null references public.profiles (id) on delete cascade,
  read_at timestamptz not null default now(),
  primary key (card_id, profile_id)
);
alter table public.board_card_reads enable row level security;

-- ---------------------------------------------------------------- helpers

-- Takes the board a card is on, so whatever follows waits its turn, and gives the board's id back.
create function public.lock_card_board(p_card uuid)
returns uuid
language plpgsql
set search_path = ''
as $$
declare
  v_board uuid;
begin
  select board_id into v_board from public.board_cards where id = p_card;
  if v_board is null then
    raise exception 'card_not_found';
  end if;
  perform 1 from public.boards where id = v_board for update;
  -- Looked for again now the board is ours: someone may have deleted the card while we waited.
  if not exists (select 1 from public.board_cards where id = p_card) then
    raise exception 'card_not_found';
  end if;
  return v_board;
end;
$$;

-- The place a card takes at p_index of a column, among the cards there that are not archived (null, or past
-- the end, is the end). p_skip is the card itself when it is already there. Halfway between its neighbours;
-- only when two neighbours have no room between them is the column numbered again. The board must be held.
create function public.board_card_pos(p_column uuid, p_index integer, p_skip uuid)
returns integer
language plpgsql
set search_path = ''
as $$
declare
  v_count integer;
  v_at integer;
  v_lo integer;
  v_hi integer;
begin
  select count(*) into v_count
    from public.board_cards c
   where c.column_id = p_column and c.archived_at is null and c.id is distinct from p_skip;
  v_at := greatest(least(coalesce(p_index, v_count), v_count), 0);
  for attempt in 1..2 loop
    v_lo := 0;
    v_hi := null;
    if v_at > 0 then
      select c.pos into v_lo
        from public.board_cards c
       where c.column_id = p_column and c.archived_at is null and c.id is distinct from p_skip
       order by c.pos, c.id offset v_at - 1 limit 1;
    end if;
    select c.pos into v_hi
      from public.board_cards c
     where c.column_id = p_column and c.archived_at is null and c.id is distinct from p_skip
     order by c.pos, c.id offset v_at limit 1;
    if v_hi is null and v_lo < 2000000000 then
      return v_lo + 1024;
    end if;
    if v_hi - v_lo >= 2 then
      return v_lo + (v_hi - v_lo) / 2;
    end if;
    -- No room here: space the column out again and look once more.
    update public.board_cards c
       set pos = o.rn * 1024
      from (select x.id, (row_number() over (order by x.pos, x.id))::integer as rn
              from public.board_cards x
             where x.column_id = p_column and x.archived_at is null and x.id is distinct from p_skip) o
     where c.id = o.id;
  end loop;
  raise exception 'no_room_in_column';
end;
$$;

-- Refuses a column that is not the board's, and, with p_hold, one whose limit holds and is reached.
-- p_skip is a card not to count (the one being moved).
create function public.board_column_check(p_board uuid, p_column uuid, p_skip uuid, p_hold boolean)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_limit integer;
  v_holds boolean;
begin
  select k.card_limit, k.limit_holds into v_limit, v_holds
    from public.board_columns k where k.id = p_column and k.board_id = p_board;
  if not found then
    raise exception 'column_not_found';
  end if;
  if p_hold and v_holds and v_limit is not null and (
       select count(*) from public.board_cards c
        where c.column_id = p_column and c.archived_at is null and c.id is distinct from p_skip) >= v_limit then
    raise exception 'column_full';
  end if;
end;
$$;

-- Refuses an answer that must be unique and that another card of the board already holds, capitals aside.
-- p_unique is { field key: answer }; p_self is the card being saved. The function reads the key back out
-- of what is raised.
create function public.board_answers_check(p_board uuid, p_unique jsonb, p_self uuid)
returns void
language plpgsql
set search_path = ''
as $$
declare
  r record;
begin
  for r in select u.key, u.value from jsonb_each_text(coalesce(p_unique, '{}'::jsonb)) u loop
    if exists (
         select 1 from public.board_cards c
          where c.board_id = p_board and lower(c.custom ->> r.key) = lower(r.value) and (p_self is null or c.id <> p_self)) then
      raise exception 'answer_taken:%', r.key;
    end if;
  end loop;
end;
$$;

-- The people among p_users who see the client or engagement a board belongs to, by the rule the Documents
-- page uses (clients_for, engagements_for). An engagement can be seen without the rest of its client, so a
-- board tied to one goes by the engagement.
create function public.board_home_seers(p_client uuid, p_engagement uuid, p_users uuid[])
returns setof uuid
language sql
stable
set search_path = ''
as $$
  select u
    from unnest(p_users) u
   where case when p_engagement is not null
              then exists (select 1 from public.engagements_for(u) e where e.id = p_engagement)
              else exists (select 1 from public.clients_for(u) c where c.id = p_client) end
$$;

-- ---------------------------------------------------------------- boards

-- As before, and: a column without a colour is grey, a column's limit may hold (limitHolds), and an entry
-- may be Can comment (canComment; Can edit is Can comment too). Same arguments, so its grants stay.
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
  insert into public.board_columns (id, board_id, name, colour, done, card_limit, limit_holds, min_hours, max_hours, pos)
  select coalesce((c.value ->> 'id')::uuid, gen_random_uuid()), v_board, c.value ->> 'name', coalesce(c.value ->> 'colour', 'grey'),
         coalesce((c.value ->> 'done')::boolean, false), (c.value ->> 'limit')::integer,
         coalesce((c.value ->> 'limitHolds')::boolean, false),
         (c.value ->> 'minHours')::integer, (c.value ->> 'maxHours')::integer, (c.ordinality - 1)::integer
    from jsonb_array_elements(p_columns) with ordinality c;
  insert into public.board_labels (board_id, name, colour, pos)
  select v_board, l.value ->> 'name', l.value ->> 'colour', (l.ordinality - 1)::integer
    from jsonb_array_elements(p_labels) with ordinality l;
  insert into public.board_access (board_id, principal_kind, principal_id, can_edit, can_comment)
  select v_board, a.value ->> 'kind', (a.value ->> 'id')::uuid, coalesce((a.value ->> 'canEdit')::boolean, false),
         coalesce((a.value ->> 'canEdit')::boolean, false) or coalesce((a.value ->> 'canComment')::boolean, false)
    from jsonb_array_elements(p_access) a;
  return v_board;
end;
$$;

-- As before, and: a column that stays keeps its colour and whether its limit holds unless they are sent, and
-- a new one without a colour is grey. The cards of a removed column go to the end of the column p_moves
-- names, with the gaps a place now has. Archived cards never hold a column back: they go where p_moves
-- says, or, with nothing said, to the board's first column, where a restore then puts them. Same arguments,
-- so its grants stay.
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

-- Who may see a board, replaced whole: [{ kind, id, canEdit, canComment }]. Same arguments, so its grants stay.
create or replace function public.replace_board_access(p_board uuid, p_entries jsonb)
returns void
language plpgsql
set search_path = ''
as $$
begin
  delete from public.board_access where board_id = p_board;
  insert into public.board_access (board_id, principal_kind, principal_id, can_edit, can_comment)
  select p_board, a.value ->> 'kind', (a.value ->> 'id')::uuid, coalesce((a.value ->> 'canEdit')::boolean, false),
         coalesce((a.value ->> 'canEdit')::boolean, false) or coalesce((a.value ->> 'canComment')::boolean, false)
    from jsonb_array_elements(p_entries) a;
end;
$$;

-- ---------------------------------------------------------------- cards

-- As before, and: the card gets the board's next number; a column whose limit holds and is reached refuses
-- it (column_full); the answers that must be unique (p_unique, { field key: answer }) are checked here
-- (answer_taken:<key>); and it can start with a checklist (p_checklist, [{ text, assigneeId, dueDate }]) and
-- files (p_files), all saved with it or none. Archived cards are not counted against p_max. More arguments
-- make it a new function, so the old one is dropped and this one made, with its grants; a function deployed
-- before this one sends none of the new ones and still works.
drop function public.create_board_card(uuid, uuid, integer, text, text, date, uuid[], jsonb, uuid[], uuid, integer, text, text, jsonb);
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
  insert into public.board_card_assignees (card_id, profile_id, role)
  select v_card, a, coalesce(p_roles ->> a::text, 'responsible') from unnest(p_assignees) a on conflict do nothing;
  insert into public.board_card_checks (card_id, text, assignee, due_date, pos)
  select v_card, i.value ->> 'text', (i.value ->> 'assigneeId')::uuid, (i.value ->> 'dueDate')::date, (i.ordinality - 1)::integer
    from jsonb_array_elements(coalesce(p_checklist, '[]'::jsonb)) with ordinality i;
  insert into public.board_card_files (card_id, file_id, added_by)
  select v_card, f, p_actor from unnest(coalesce(p_files, '{}'::uuid[])) f on conflict do nothing;
  return v_card;
end;
$$;

revoke execute on function public.create_board_card(uuid, uuid, integer, text, text, date, uuid[], jsonb, uuid[], uuid, integer, text, text, jsonb, jsonb, uuid[], jsonb) from public, anon, authenticated;
grant execute on function public.create_board_card(uuid, uuid, integer, text, text, date, uuid[], jsonb, uuid[], uuid, integer, text, text, jsonb, jsonb, uuid[], jsonb) to service_role;

-- As before, and: the board is held while it saves; the card's revision goes up by one, and a save made
-- against another one (p_revision) is refused (card_stale); the answers that must be unique are checked
-- here (p_unique); and with p_column, another column of the board, the card moves there in the same save,
-- to p_index (null is the end), unless that column's limit holds and is reached. More arguments make it a
-- new function, so the old one is dropped and this one made, with its grants.
drop function public.update_board_card(uuid, jsonb, uuid[], uuid, jsonb);
create function public.update_board_card(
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
    insert into public.board_card_assignees (card_id, profile_id, role)
    select p_card, a, coalesce(p_roles ->> a::text, 'responsible') from unnest(p_assignees) a
    on conflict (card_id, profile_id) do update set role = excluded.role
      where coalesce(p_roles, '{}'::jsonb) ? excluded.profile_id::text;
  end if;
end;
$$;

revoke execute on function public.update_board_card(uuid, jsonb, uuid[], uuid, jsonb, integer, jsonb, uuid, integer) from public, anon, authenticated;
grant execute on function public.update_board_card(uuid, jsonb, uuid[], uuid, jsonb, integer, jsonb, uuid, integer) to service_role;

-- A card moved to p_index of a column of its board, as before, but only its own row is written: it takes a
-- place between its new neighbours. Into another column its revision goes up, and a column whose limit
-- holds and is reached refuses it (column_full). Same arguments, so its grants stay.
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
         revision = revision + case when p_column <> v_from then 1 else 0 end,
         updated_at = now(), updated_by = p_actor
   where id = p_card;
end;
$$;

-- A card deleted, with everything on it. The places of the others have gaps, so nothing closes up. Same
-- arguments, so its grants stay.
create or replace function public.delete_board_card(p_card uuid)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_board uuid;
begin
  select board_id into v_board from public.board_cards where id = p_card;
  if v_board is null then
    return;
  end if;
  perform 1 from public.boards where id = v_board for update;
  delete from public.board_cards where id = p_card;
end;
$$;

-- A card archived (p_archived) or restored. Archived, it keeps its column and leaves the board's reads and
-- counts. Restored, it goes to the end of the column it has, unless the board is full (board_full). The
-- state it already has changes nothing.
create function public.archive_board_card(p_card uuid, p_archived boolean, p_actor uuid, p_max integer)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_board uuid;
  v_column uuid;
  v_at timestamptz;
  v_pos integer;
begin
  v_board := public.lock_card_board(p_card);
  select column_id, archived_at into v_column, v_at from public.board_cards where id = p_card;
  if p_archived and v_at is null then
    update public.board_cards
       set archived_at = now(), archived_by = p_actor, updated_at = now(), updated_by = p_actor
     where id = p_card;
  elsif not p_archived and v_at is not null then
    if (select count(*) from public.board_cards where board_id = v_board and archived_at is null) >= p_max then
      raise exception 'board_full';
    end if;
    v_pos := public.board_card_pos(v_column, null, p_card);
    update public.board_cards
       set archived_at = null, archived_by = null, pos = v_pos, updated_at = now(), updated_by = p_actor
     where id = p_card;
  end if;
end;
$$;

-- A new checklist item at the end, unless the card has p_max already (too_many_checks). Returns its id.
create function public.add_board_check(p_card uuid, p_text text, p_assignee uuid, p_due date, p_actor uuid, p_max integer)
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
  insert into public.board_card_checks (card_id, text, assignee, due_date, pos)
  values (p_card, p_text, p_assignee, p_due,
          (select coalesce(max(k.pos) + 1, 0) from public.board_card_checks k where k.card_id = p_card))
  returning id into v_id;
  update public.board_cards set updated_at = now(), updated_by = p_actor where id = p_card;
  return v_id;
end;
$$;

-- A new comment, unless the card has p_max already (too_many_comments). p_parent is the first comment of
-- the thread it replies to, which must still be on the card (parent_gone). Returns its id.
create function public.add_board_comment(p_card uuid, p_author uuid, p_body text, p_parent uuid, p_mentions uuid[], p_max integer)
returns uuid
language plpgsql
set search_path = ''
as $$
declare
  v_id uuid;
begin
  perform public.lock_card_board(p_card);
  if (select count(*) from public.board_card_comments where card_id = p_card) >= p_max then
    raise exception 'too_many_comments';
  end if;
  if p_parent is not null and not exists (
       select 1 from public.board_card_comments m where m.id = p_parent and m.card_id = p_card and m.parent_id is null) then
    raise exception 'parent_gone';
  end if;
  insert into public.board_card_comments (card_id, author, body, parent_id, mentions)
  values (p_card, p_author, p_body, p_parent, coalesce(p_mentions, '{}'::uuid[]))
  returning id into v_id;
  update public.board_cards set updated_at = now(), updated_by = p_author where id = p_card;
  return v_id;
end;
$$;

-- Files linked to a card, unless that would give it more than p_max (too_many_files). One already on the
-- card is passed over. Returns how many were added.
create function public.attach_board_files(p_card uuid, p_files uuid[], p_actor uuid, p_max integer)
returns integer
language plpgsql
set search_path = ''
as $$
declare
  v_have integer;
  v_new uuid[];
begin
  perform public.lock_card_board(p_card);
  select count(*) into v_have from public.board_card_files where card_id = p_card;
  v_new := array(select distinct f from unnest(p_files) f
                  where not exists (select 1 from public.board_card_files l where l.card_id = p_card and l.file_id = f));
  if v_have + cardinality(v_new) > p_max then
    raise exception 'too_many_files';
  end if;
  if cardinality(v_new) = 0 then
    return 0;
  end if;
  insert into public.board_card_files (card_id, file_id, added_by)
  select p_card, f, p_actor from unnest(v_new) f;
  update public.board_cards set updated_at = now(), updated_by = p_actor where id = p_card;
  return cardinality(v_new);
end;
$$;

-- Cards as a board shows them, as before, and each card's number and revision, when and by whom it was
-- archived, and whether it has a comment by someone else that p_reader has not read. p_archived picks the
-- cards on the board (false), the archived ones, newest first (true), or either (null). p_assignee starts
-- from that person's own cards. p_search is a pattern for the title or the description, and p_number a
-- card number that matches too. assignee_ids is gone: people has said who is on a card since roles came.
-- What a function returns can't be changed in place, so it is dropped and made again, with its grants; a
-- function deployed before this one sends the first four arguments and still works.
drop function public.board_card_faces(uuid[], uuid, uuid, integer);
create function public.board_card_faces(
  p_boards uuid[],
  p_card uuid default null,
  p_assignee uuid default null,
  p_limit integer default 2001,
  p_reader uuid default null,
  p_archived boolean default false,
  p_search text default null,
  p_number integer default null
)
returns table (
  id uuid, board_id uuid, column_id uuid, pos integer, title text, due_date date, label_ids uuid[], custom jsonb,
  checklist_done integer, checklist_total integer, comment_count integer, file_count integer,
  entered_at timestamptz, status text, priority text, people jsonb,
  number integer, revision integer, archived_at timestamptz, archived_by uuid, unread boolean
)
language sql
stable
set search_path = ''
as $$
  select c.id, c.board_id, c.column_id, c.pos, c.title, c.due_date, c.label_ids, c.custom,
         (select count(*) from public.board_card_checks i where i.card_id = c.id and i.done)::integer,
         (select count(*) from public.board_card_checks i where i.card_id = c.id)::integer,
         (select count(*) from public.board_card_comments m where m.card_id = c.id)::integer,
         (select count(*) from public.board_card_files l join public.files f on f.id = l.file_id
           where l.card_id = c.id and f.archived_at is null)::integer,
         c.entered_at, c.status, c.priority,
         coalesce((select jsonb_agg(jsonb_build_object(
                     'id', a.profile_id, 'role', a.role, 'addedAt', a.added_at,
                     'countryCode', nullif(upper(trim(p.country_code)), '')))
                     from public.board_card_assignees a
                     join public.profiles p on p.id = a.profile_id
                    where a.card_id = c.id), '[]'::jsonb),
         c.number, c.revision, c.archived_at, c.archived_by,
         p_reader is not null and exists (
           select 1 from public.board_card_comments m
            where m.card_id = c.id and m.author is distinct from p_reader
              and m.created_at > coalesce((select r.read_at from public.board_card_reads r
                                            where r.card_id = c.id and r.profile_id = p_reader), '-infinity'::timestamptz))
    from public.board_cards c
    join public.board_columns k on k.id = c.column_id
   where c.board_id = any (p_boards)
     and (p_card is null or c.id = p_card)
     and (p_archived is null or (c.archived_at is not null) = p_archived)
     -- From the person's own cards, which are indexed by person, not from every card of the boards.
     and (p_assignee is null or (not k.done and c.id in (
            select a.card_id from public.board_card_assignees a where a.profile_id = p_assignee)))
     and (p_search is null or c.title ilike p_search or c.description ilike p_search or c.number = p_number)
   order by (case when p_archived then c.archived_at end) desc nulls last,
            (case when p_assignee is not null then c.due_date end) asc nulls last, c.board_id, k.pos, c.pos, c.id
   limit p_limit
$$;

revoke execute on function public.board_card_faces(uuid[], uuid, uuid, integer, uuid, boolean, text, integer) from public, anon, authenticated;
grant execute on function public.board_card_faces(uuid[], uuid, uuid, integer, uuid, boolean, text, integer) to service_role;

-- How many cards each board holds, the archived ones left out. Same arguments, so its grants stay.
create or replace function public.board_card_counts(p_boards uuid[])
returns table (board_id uuid, cards integer)
language sql
stable
set search_path = ''
as $$
  select c.board_id, count(*)::integer
    from public.board_cards c
   where c.board_id = any (p_boards) and c.archived_at is null
   group by c.board_id
$$;

-- The hourly job: on each board that says after how many days, the cards that have sat in its Done column
-- that long are archived. Each gets its audit line in the same transaction, with no actor, as the nightly
-- jobs' lines have. Nothing happens while boards are switched off. Returns how many it archived.
create function public.archive_done_cards(p_limit integer default 500)
returns integer
language plpgsql
set search_path = ''
as $$
declare
  ids uuid[];
begin
  if not coalesce((select o.boards_enabled from public.organisations o order by o.created_at limit 1), false) then
    return 0;
  end if;
  ids := array(
    select c.id
      from public.board_cards c
      join public.boards b on b.id = c.board_id
      join public.board_columns k on k.id = c.column_id
     where k.done and c.archived_at is null and b.archived_at is null and b.archive_done_days is not null
       and c.entered_at < now() - make_interval(days => b.archive_done_days)
     order by c.entered_at
     limit greatest(1, least(coalesce(p_limit, 500), 1000))
       for update of c skip locked);
  if cardinality(ids) = 0 then
    return 0;
  end if;
  perform public.write_audit(null, 'card_archived', 'card', c.id, c.title,
                             format('After %s in "%s"', case when b.archive_done_days = 1 then '1 day' else b.archive_done_days || ' days' end, k.name))
     from public.board_cards c
     join public.boards b on b.id = c.board_id
     join public.board_columns k on k.id = c.column_id
    where c.id = any (ids);
  update public.board_cards set archived_at = now() where id = any (ids);
  return cardinality(ids);
end;
$$;

revoke execute on function
  public.lock_card_board(uuid),
  public.board_card_pos(uuid, integer, uuid),
  public.board_column_check(uuid, uuid, uuid, boolean),
  public.board_answers_check(uuid, jsonb, uuid),
  public.board_home_seers(uuid, uuid, uuid[]),
  public.archive_board_card(uuid, boolean, uuid, integer),
  public.add_board_check(uuid, text, uuid, date, uuid, integer),
  public.add_board_comment(uuid, uuid, text, uuid, uuid[], integer),
  public.attach_board_files(uuid, uuid[], uuid, integer),
  public.archive_done_cards(integer)
  from public, anon, authenticated;
grant execute on function
  public.lock_card_board(uuid),
  public.board_card_pos(uuid, integer, uuid),
  public.board_column_check(uuid, uuid, uuid, boolean),
  public.board_answers_check(uuid, jsonb, uuid),
  public.board_home_seers(uuid, uuid, uuid[]),
  public.archive_board_card(uuid, boolean, uuid, integer),
  public.add_board_check(uuid, text, uuid, date, uuid, integer),
  public.add_board_comment(uuid, uuid, text, uuid, uuid[], integer),
  public.attach_board_files(uuid, uuid[], uuid, integer),
  public.archive_done_cards(integer)
  to service_role;
