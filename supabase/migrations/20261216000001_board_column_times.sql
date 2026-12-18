-- Time in a column: the least and the most hours a card should stay in one, and when each card entered the
-- column it is in. The app marks a card that has reached either; nothing here holds a card or moves it.
alter table public.board_columns
  add column min_hours integer check (min_hours between 1 and 8760),
  add column max_hours integer check (max_hours between 1 and 8760),
  add constraint board_columns_times_in_order check (max_hours >= min_hours);

-- When the card entered its column. Nobody noted it for the cards already here, so they start from when
-- they were last changed.
alter table public.board_cards add column entered_at timestamptz not null default now();
update public.board_cards set entered_at = coalesce(updated_at, created_at);

-- Set here, so every way a card changes column is covered: a move, a removed column's cards, anything later.
create function private.stamp_card_entered()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.entered_at := now();
  return new;
end;
$$;
create trigger stamp_entered before update on public.board_cards
  for each row when (new.column_id is distinct from old.column_id)
  execute function private.stamp_card_entered();

-- As before, and a column's two times: p_columns is [{ id, name, colour, done, limit, minHours, maxHours }].
-- A template's columns are kept in the same shape, so a board made from one, or copied, has them too.
-- Same arguments, so its grants stay.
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
  insert into public.board_columns (id, board_id, name, colour, done, card_limit, min_hours, max_hours, pos)
  select coalesce((c.value ->> 'id')::uuid, gen_random_uuid()), v_board, c.value ->> 'name', c.value ->> 'colour',
         coalesce((c.value ->> 'done')::boolean, false), (c.value ->> 'limit')::integer,
         (c.value ->> 'minHours')::integer, (c.value ->> 'maxHours')::integer, (c.ordinality - 1)::integer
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

-- As before, and a column's two times: one that stays keeps the times it has unless they are sent, so a
-- save that knows nothing of them loses none. Same arguments, so its grants stay.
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
         min_hours = case when c.value ? 'minHours' then (c.value ->> 'minHours')::integer else k.min_hours end,
         max_hours = case when c.value ? 'maxHours' then (c.value ->> 'maxHours')::integer else k.max_hours end,
         pos = (c.ordinality - 1)::integer
    from jsonb_array_elements(p_columns) with ordinality c
   where k.board_id = p_board and k.id = (c.value ->> 'id')::uuid;
  insert into public.board_columns (id, board_id, name, colour, done, card_limit, min_hours, max_hours, pos)
  select (c.value ->> 'id')::uuid, p_board, c.value ->> 'name', c.value ->> 'colour', coalesce((c.value ->> 'done')::boolean, false),
         (c.value ->> 'limit')::integer, (c.value ->> 'minHours')::integer, (c.value ->> 'maxHours')::integer,
         (c.ordinality - 1)::integer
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

-- As before, and when each card entered its column. What a function returns can't be changed in place, so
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
  entered_at timestamptz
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
         c.entered_at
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
