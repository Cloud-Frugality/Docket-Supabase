-- Board changes named their boards on app:invalidate, which anyone at aal2 in the organisation may join, so
-- they heard the ids of boards they can't see and when each changed (scan 1 F43). Now the shared topic only
-- says which table changed, as it does for every other table, and the board's id goes on a topic of the
-- board's own, board:<id>, which only someone who sees that board may join.
--
-- The app still hears the plain word on app:invalidate: a board made, renamed or shared with someone (the
-- list of boards), and a card changed anywhere (My Cards and a search, which list every board's). The board
-- on show is read again only on word from its own topic.

-- Whether the caller sees the board a topic names, by the rule board_administration reads by (withLevels in
-- its context.ts): boards switched on, then the board's client or engagement seen (clients_for,
-- engagements_for), then a global admin, an admin of its team, or someone its list names by name or through
-- a team or a group. Anything that isn't board:<uuid> of a board that is there is false.
create function private.sees_board_topic(p_topic text)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_board public.boards%rowtype;
  v_me uuid := (select auth.uid());
  c private.access_context;
begin
  if v_me is null or p_topic is null
     or p_topic !~ '^board:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
    return false;
  end if;
  if not coalesce((select o.boards_enabled from public.organisations o order by o.created_at limit 1), true) then
    return false;
  end if;
  select * into v_board from public.boards b where b.id = substr(p_topic, 7)::uuid;
  if not found then
    return false;
  end if;
  -- An admin who can't see the client can't see its board either.
  if v_board.engagement_id is not null then
    if not exists (select 1 from public.engagements_for(v_me) e where e.id = v_board.engagement_id) then
      return false;
    end if;
  elsif v_board.client_id is not null then
    if not exists (select 1 from public.clients_for(v_me) x where x.id = v_board.client_id) then
      return false;
    end if;
  end if;
  c := private.access_context(v_me);
  if c.global_admin or v_board.team_id = any (c.admin_team_ids) then
    return true;
  end if;
  return exists (
    select 1 from public.board_access a
     where a.board_id = v_board.id
       and ((a.principal_kind = 'person' and a.principal_id = v_me)
            or (a.principal_kind = 'team' and a.principal_id = any (c.team_ids))
            or (a.principal_kind = 'group' and exists (
                  select 1 from public.approver_group_members m where m.group_id = a.principal_id and m.profile_id = v_me))));
end;
$$;
revoke execute on function private.sees_board_topic(text) from public, anon;
grant execute on function private.sees_board_topic(text) to authenticated;

-- Who may join a board's topic. The restrictive "require aal2" policy on realtime.messages already asks for
-- aal2; this asks again, and for a live session (caller_gate, as every table's policy does), beside the board.
create policy "board viewers receive board changes"
  on realtime.messages for select to authenticated
  using (
    extension = 'broadcast'
    and realtime.topic() like 'board:%'
    and (select auth.jwt() ->> 'aal') = 'aal2'
    and (select private.session_live())
    and (select private.sees_board_topic(realtime.topic()))
  );

-- The plain word on the shared topic, and the board's id on each board's own. Every board touched is told,
-- however many: realtime.send is one row each.
create or replace function public.send_board_change(p_table text, p_boards uuid[])
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_board uuid;
begin
  if to_regclass('realtime.messages_' || to_char(now() at time zone 'utc', 'YYYY_MM_DD')) is null then
    return;
  end if;
  perform realtime.send(jsonb_build_object('table', p_table), 'change', 'app:invalidate', true);
  foreach v_board in array coalesce(p_boards, '{}'::uuid[]) loop
    perform realtime.send(
      jsonb_build_object('table', p_table, 'boards', jsonb_build_array(v_board)),
      'change', 'board:' || v_board::text, true);
  end loop;
end;
$$;

-- As before, without stopping at 21 boards: each board's topic needs its own word now.
create or replace function public.notify_board_itself()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  ids uuid[];
begin
  ids := array(select distinct c.id from changed c);
  if cardinality(ids) > 0 then
    perform public.send_board_change(tg_table_name, ids);
  end if;
  return null;
end;
$$;

create or replace function public.notify_board_part()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  ids uuid[];
begin
  ids := array(select distinct c.board_id from changed c);
  if cardinality(ids) > 0 then
    perform public.send_board_change(tg_table_name, ids);
  end if;
  return null;
end;
$$;

-- When the card has gone too, nothing is said here: the card's own message, or its board's, says which board.
create or replace function public.notify_board_card_part()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  ids uuid[];
begin
  ids := array(select distinct k.board_id from changed c join public.board_cards k on k.id = c.card_id);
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
