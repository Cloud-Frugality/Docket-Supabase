-- The audit log: one permanent line for everything done in Docket. Files, cards, boards, access, people,
-- settings and the log's own reading all end here. A file's history (document_events) and the admin history
-- (admin_events) stay as they are and are still written; this is the record nobody can change.

create table public.audit_log (
  id bigint generated always as identity primary key,
  at timestamptz not null default clock_timestamp(),
  -- No foreign keys anywhere here: a line outlives everything it names, and a cascade would be a change.
  -- No actor is one of the nightly jobs.
  actor uuid,
  -- Their name as it was then.
  actor_name text,
  action text not null check (char_length(action) between 1 and 60),
  -- What it was done to ('file', 'card', 'board', 'client', 'engagement', 'folder', 'team', 'person', 'role',
  -- 'organisation', 'audit_log', 'auditor' and so on), which one, and what it was called then.
  target_kind text not null check (char_length(target_kind) between 1 and 60),
  target_id uuid,
  target_name text not null default '',
  -- Where it was at that moment.
  team_id uuid,
  client_id uuid,
  engagement_id uuid,
  board_id uuid,
  -- Short, and never a secret.
  detail text,
  -- Copied in from the two older histories when this table was made.
  imported boolean not null default false
);
-- Read and written by the Edge Functions only, so no policies.
alter table public.audit_log enable row level security;

create index audit_log_at on public.audit_log (at desc, id desc);
create index audit_log_team on public.audit_log (team_id, at desc, id desc) where team_id is not null;
create index audit_log_engagement on public.audit_log (engagement_id, at desc, id desc) where engagement_id is not null;
create index audit_log_target on public.audit_log (target_kind, target_id, at desc, id desc);
create index audit_log_actor on public.audit_log (actor, at desc, id desc);

-- A line is added and never changed or taken away, whoever asks.
create or replace function public.audit_log_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'The audit log cannot be changed.';
end;
$$;
revoke execute on function public.audit_log_guard() from public, anon, authenticated;

create trigger audit_log_guard before update or delete on public.audit_log
  for each row execute function public.audit_log_guard();
create trigger audit_log_guard_truncate before truncate on public.audit_log
  for each statement execute function public.audit_log_guard();
-- Always: they fire even for a session that has switched ordinary triggers off (session_replication_role).
alter table public.audit_log enable always trigger audit_log_guard;
alter table public.audit_log enable always trigger audit_log_guard_truncate;

-- Nobody writes to the table itself, the functions' own role included: lines go in through write_audit.
-- The owner keeps insert, which write_audit runs with, and loses the rest.
revoke all on public.audit_log from public, anon, authenticated, service_role;
revoke update, delete, truncate on public.audit_log from current_user;
grant select on public.audit_log to service_role;

-- A person's name as the log keeps it: their full name, or the start of their email when they have none.
create or replace function private.person_name(p_user uuid)
returns text
language sql
stable
set search_path = ''
as $$
  select coalesce(nullif(p.full_name, ''), split_part(p.email, '@', 1)) from public.profiles p where p.id = p_user
$$;
revoke execute on function private.person_name(uuid) from public, anon, authenticated;
grant execute on function private.person_name(uuid) to service_role;

-- The one way a line goes in. It fills the actor's name, the item's name when none is given, and whatever
-- of the team, client, engagement and board it can work out from what the line is about; anything given is
-- kept as given. With p_quiet_seconds, a line the same person wrote for the same thing within that time is
-- not written again (a card is read again after every tick of its checklist). Returns the line's id, or
-- null when it was left out.
create or replace function public.write_audit(
  p_actor uuid,
  p_action text,
  p_kind text,
  p_target uuid default null,
  p_name text default null,
  p_detail text default null,
  p_team uuid default null,
  p_client uuid default null,
  p_engagement uuid default null,
  p_board uuid default null,
  p_quiet_seconds integer default 0
)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_team uuid := p_team;
  v_client uuid := p_client;
  v_engagement uuid := p_engagement;
  v_board uuid := p_board;
  f_team uuid;
  f_client uuid;
  f_engagement uuid;
  f_board uuid;
  v_name text := nullif(p_name, '');
  v_id bigint;
begin
  if coalesce(p_quiet_seconds, 0) > 0 and p_actor is not null and p_target is not null and exists (
       select 1 from public.audit_log a
        where a.target_kind = p_kind and a.target_id = p_target and a.actor = p_actor and a.action = p_action
          and a.at > clock_timestamp() - make_interval(secs => p_quiet_seconds)) then
    return null;
  end if;

  if p_target is not null then
    if p_kind = 'file' then
      select f.team_id, f.client_id, f.engagement_id into f_team, f_client, f_engagement from public.files f where f.id = p_target;
      if not found then
        -- Deleted a moment ago: where it sat is kept for a week.
        select g.team_id, g.client_id, g.engagement_id into f_team, f_client, f_engagement from public.deleted_files g where g.id = p_target;
      end if;
    elsif p_kind = 'card' then
      select b.id, b.team_id, b.client_id, b.engagement_id into f_board, f_team, f_client, f_engagement
        from public.board_cards c join public.boards b on b.id = c.board_id where c.id = p_target;
    elsif p_kind = 'board' then
      select b.id, b.team_id, b.client_id, b.engagement_id into f_board, f_team, f_client, f_engagement
        from public.boards b where b.id = p_target;
    elsif p_kind = 'folder' then
      select d.client_id, d.engagement_id into f_client, f_engagement from public.document_folders d where d.id = p_target;
    elsif p_kind = 'engagement' then
      f_engagement := p_target;
    elsif p_kind = 'client' then
      f_client := p_target;
    elsif p_kind = 'team' then
      f_team := p_target;
    end if;
  end if;
  v_team := coalesce(v_team, f_team);
  v_client := coalesce(v_client, f_client);
  v_engagement := coalesce(v_engagement, f_engagement);
  v_board := coalesce(v_board, f_board);
  -- An engagement brings its client and team, and a client its team.
  if v_engagement is not null and (v_client is null or v_team is null) then
    select e.client_id, e.team_id into f_client, f_team from public.engagements e where e.id = v_engagement;
    v_client := coalesce(v_client, f_client);
    v_team := coalesce(v_team, f_team);
  end if;
  if v_client is not null and v_team is null then
    select c.team_id into v_team from public.clients c where c.id = v_client;
  end if;

  -- Many admin lines name only an id; what it is called now is better than nothing.
  if v_name is null and p_target is not null then
    v_name := case p_kind
      when 'person' then private.person_name(p_target)
      when 'team' then (select t.name from public.teams t where t.id = p_target)
      when 'role' then (select r.name from public.access_roles r where r.id = p_target)
      when 'client' then (select c.name from public.clients c where c.id = p_target)
      when 'engagement' then (select e.name from public.engagements e where e.id = p_target)
      when 'folder' then (select d.name from public.document_folders d where d.id = p_target)
      when 'board' then (select b.name from public.boards b where b.id = p_target)
    end;
  end if;

  insert into public.audit_log (actor, actor_name, action, target_kind, target_id, target_name,
                                team_id, client_id, engagement_id, board_id, detail)
  values (p_actor, private.person_name(p_actor), p_action, p_kind, p_target, left(coalesce(v_name, ''), 300),
          v_team, v_client, v_engagement, v_board, nullif(left(coalesce(p_detail, ''), 500), ''))
  returning id into v_id;
  return v_id;
end;
$$;
revoke execute on function public.write_audit(uuid, text, text, uuid, text, text, uuid, uuid, uuid, uuid, integer) from public, anon, authenticated;
grant execute on function public.write_audit(uuid, text, text, uuid, text, text, uuid, uuid, uuid, uuid, integer) to service_role;
