-- Every card and every board gets an ID of its own, as clients, engagements and folders have: C- for a card
-- and B- for a board, then the same eight characters (private.new_record_code). It is given by the same
-- trigger function (private.set_record_code), so it is unique and never changes. A card keeps its number on
-- its board as well. Nothing is dropped but one function, made again with more to say.

alter table public.board_cards add column code text;
alter table public.boards add column code text;

-- The rows already there get theirs now. Their triggers are off for it: giving a card or a board its code is
-- not a change anyone should be told about.
alter table public.board_cards disable trigger user;
alter table public.boards disable trigger user;

update public.board_cards set code = private.new_record_code('C');
update public.boards set code = private.new_record_code('B');

-- Two the same is next to impossible, but the unique indexes below would stop the migration, so any are
-- rolled again until there are none.
do $$
begin
  loop
    update public.board_cards set code = private.new_record_code('C')
     where id in (select id from (select id, row_number() over (partition by code order by id) as n from public.board_cards) d where d.n > 1);
    exit when not found;
  end loop;
  loop
    update public.boards set code = private.new_record_code('B')
     where id in (select id from (select id, row_number() over (partition by code order by id) as n from public.boards) d where d.n > 1);
    exit when not found;
  end loop;
end
$$;

alter table public.board_cards enable trigger user;
alter table public.boards enable trigger user;

alter table public.board_cards alter column code set not null;
alter table public.boards alter column code set not null;
create unique index board_cards_code on public.board_cards (code);
create unique index boards_code on public.boards (code);

-- A new row is given a code nobody has, whatever it was sent with, and a code is never changed afterwards.
-- A copied card and a copied board are new rows, so each gets its own; a card moved to another board keeps its.
create trigger record_code before insert or update of code on public.board_cards
  for each row execute function private.set_record_code('C');
create trigger record_code before insert or update of code on public.boards
  for each row execute function private.set_record_code('B');

-- ---------------------------------------------------------------- cards as a board shows them

-- As before, and each card's code. p_code is a pattern for the code that matches too, as p_number does for
-- the number: the search reads the cards of a few boards, so it needs no index of its own. What a function
-- returns can't be changed in place, so it is dropped and made again, with its grants; a function deployed
-- before this one sends the first eight arguments and still works.
drop function public.board_card_faces(uuid[], uuid, uuid, integer, uuid, boolean, text, integer);
create function public.board_card_faces(
  p_boards uuid[],
  p_card uuid default null,
  p_assignee uuid default null,
  p_limit integer default 2001,
  p_reader uuid default null,
  p_archived boolean default false,
  p_search text default null,
  p_number integer default null,
  p_code text default null
)
returns table (
  id uuid, board_id uuid, column_id uuid, pos integer, title text, due_date date, label_ids uuid[], custom jsonb,
  checklist_done integer, checklist_total integer, comment_count integer, file_count integer,
  entered_at timestamptz, status text, priority text, people jsonb,
  number integer, revision integer, archived_at timestamptz, archived_by uuid, unread boolean, code text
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
                                            where r.card_id = c.id and r.profile_id = p_reader), '-infinity'::timestamptz)),
         c.code
    from public.board_cards c
    join public.board_columns k on k.id = c.column_id
   where c.board_id = any (p_boards)
     and (p_card is null or c.id = p_card)
     and (p_archived is null or (c.archived_at is not null) = p_archived)
     -- From the person's own cards, which are indexed by person, not from every card of the boards.
     and (p_assignee is null or (not k.done and c.id in (
            select a.card_id from public.board_card_assignees a where a.profile_id = p_assignee)))
     and (p_search is null or c.title ilike p_search or c.description ilike p_search or c.number = p_number
          or c.code like p_code)
   order by (case when p_archived then c.archived_at end) desc nulls last,
            (case when p_assignee is not null then c.due_date end) asc nulls last, c.board_id, k.pos, c.pos, c.id
   limit p_limit
$$;

revoke execute on function public.board_card_faces(uuid[], uuid, uuid, integer, uuid, boolean, text, integer, text) from public, anon, authenticated;
grant execute on function public.board_card_faces(uuid[], uuid, uuid, integer, uuid, boolean, text, integer, text) to service_role;

-- ---------------------------------------------------------------- what is new for one person

-- As before, and each card's code beside its number. Same arguments, so its grants stay.
create or replace function public.board_card_news(p_user uuid, p_since timestamptz, p_today date, p_limit integer default 200)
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
          select n.kind, c.id as card_id, b.id as board_id, b.team_id, c.title, c.number, c.code, b.name as board_name, n.actor, n.happened_at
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
          select c.id as card_id, b.id as board_id, b.team_id, c.title, c.number, c.code, b.name as board_name, c.due_date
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
