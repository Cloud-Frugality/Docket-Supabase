-- Boards, as Planner has them. A team has boards; a board has columns in order, cards in them, its own
-- labels and its own extra fields, and a list of who may see it. A card can name people, carry a checklist
-- and comments, and link to files already in Docket. Everything here is read and written by the
-- board_administration function only, so the tables have row level security on and no policies.

-- The organisation's switch. Off, the function refuses every board read and change; nothing is deleted.
alter table public.organisations add column boards_enabled boolean not null default true;

create table public.boards (
  id uuid primary key default gen_random_uuid(),
  -- No cascade: a team with boards is not deleted from under them.
  team_id uuid not null references public.teams (id),
  name text not null check (char_length(name) between 1 and 100),
  description text not null default '' check (char_length(description) <= 4000),
  -- Its home, where the app files an upload made from a card. Either may be empty.
  client_id uuid references public.clients (id) on delete set null,
  engagement_id uuid references public.engagements (id) on delete set null,
  -- Its extra fields, in the shape a form's are kept (document-fields.ts).
  fields jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  created_by uuid references public.profiles (id) on delete set null,
  updated_at timestamptz,
  updated_by uuid references public.profiles (id) on delete set null
);
create unique index boards_team_name on public.boards (team_id, lower(name));
alter table public.boards enable row level security;

create table public.board_columns (
  id uuid primary key default gen_random_uuid(),
  board_id uuid not null references public.boards (id) on delete cascade,
  name text not null check (char_length(name) between 1 and 100),
  colour text not null default 'grey',
  done boolean not null default false,
  -- The most cards it should hold. The app shows it; nothing here refuses a card.
  card_limit integer check (card_limit between 1 and 999),
  pos integer not null
);
create index board_columns_board on public.board_columns (board_id, pos);
create unique index board_columns_one_done on public.board_columns (board_id) where done;
alter table public.board_columns enable row level security;

create table public.board_labels (
  id uuid primary key default gen_random_uuid(),
  board_id uuid not null references public.boards (id) on delete cascade,
  name text not null check (char_length(name) between 1 and 50),
  colour text not null default 'grey',
  pos integer not null
);
create index board_labels_board on public.board_labels (board_id, pos);
alter table public.board_labels enable row level security;

create table public.board_cards (
  id uuid primary key default gen_random_uuid(),
  board_id uuid not null references public.boards (id) on delete cascade,
  -- A column with cards is never deleted: save_board_columns moves them first.
  column_id uuid not null references public.board_columns (id),
  -- Its place in the column, from 0 with no gaps.
  pos integer not null,
  title text not null check (char_length(title) between 1 and 200),
  description text not null default '' check (char_length(description) <= 4000),
  due_date date,
  label_ids uuid[] not null default '{}',
  -- Its answers to the board's fields, by key, as a form's are kept.
  custom jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  created_by uuid references public.profiles (id) on delete set null,
  updated_at timestamptz,
  updated_by uuid references public.profiles (id) on delete set null
);
create index board_cards_column on public.board_cards (column_id, pos);
create index board_cards_board on public.board_cards (board_id);
alter table public.board_cards enable row level security;

create table public.board_card_assignees (
  card_id uuid not null references public.board_cards (id) on delete cascade,
  profile_id uuid not null references public.profiles (id) on delete cascade,
  primary key (card_id, profile_id)
);
create index board_card_assignees_profile on public.board_card_assignees (profile_id);
alter table public.board_card_assignees enable row level security;

create table public.board_card_checks (
  id uuid primary key default gen_random_uuid(),
  card_id uuid not null references public.board_cards (id) on delete cascade,
  text text not null check (char_length(text) between 1 and 200),
  done boolean not null default false,
  pos integer not null
);
create index board_card_checks_card on public.board_card_checks (card_id, pos);
alter table public.board_card_checks enable row level security;

create table public.board_card_comments (
  id uuid primary key default gen_random_uuid(),
  card_id uuid not null references public.board_cards (id) on delete cascade,
  author uuid references public.profiles (id) on delete set null,
  body text not null check (char_length(body) between 1 and 4000),
  created_at timestamptz not null default now()
);
create index board_card_comments_card on public.board_card_comments (card_id, created_at);
alter table public.board_card_comments enable row level security;

-- A card's files are files already in Docket. A file deleted for good takes its links with it.
create table public.board_card_files (
  card_id uuid not null references public.board_cards (id) on delete cascade,
  file_id uuid not null references public.files (id) on delete cascade,
  added_by uuid references public.profiles (id) on delete set null,
  added_at timestamptz not null default now(),
  primary key (card_id, file_id)
);
create index board_card_files_file on public.board_card_files (file_id);
alter table public.board_card_files enable row level security;

-- Who may see a board besides its team's admins and the global admins: a person, a team or a group
-- (approver_groups, called Groups in the app), to view it or to change its cards.
create table public.board_access (
  board_id uuid not null references public.boards (id) on delete cascade,
  principal_kind text not null check (principal_kind in ('person', 'team', 'group')),
  principal_id uuid not null,
  can_edit boolean not null default false,
  primary key (board_id, principal_kind, principal_id)
);
create index board_access_principal on public.board_access (principal_kind, principal_id);
alter table public.board_access enable row level security;

-- A board's columns, labels and fields kept under a name, for a team to start new boards from.
create table public.board_templates (
  id uuid primary key default gen_random_uuid(),
  team_id uuid not null references public.teams (id) on delete cascade,
  name text not null check (char_length(name) between 1 and 100),
  columns jsonb not null default '[]'::jsonb,
  labels jsonb not null default '[]'::jsonb,
  fields jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  created_by uuid references public.profiles (id) on delete set null,
  updated_at timestamptz,
  updated_by uuid references public.profiles (id) on delete set null
);
create unique index board_templates_team_name on public.board_templates (team_id, lower(name));
alter table public.board_templates enable row level security;

-- The app hears of a change on app:invalidate, by table name, as it does for the others.
create trigger notify_invalidate after insert or update or delete on public.boards
  for each statement execute function public.notify_invalidate();
create trigger notify_invalidate after insert or update or delete on public.board_columns
  for each statement execute function public.notify_invalidate();
create trigger notify_invalidate after insert or update or delete on public.board_labels
  for each statement execute function public.notify_invalidate();
create trigger notify_invalidate after insert or update or delete on public.board_cards
  for each statement execute function public.notify_invalidate();
create trigger notify_invalidate after insert or update or delete on public.board_card_assignees
  for each statement execute function public.notify_invalidate();
create trigger notify_invalidate after insert or update or delete on public.board_card_checks
  for each statement execute function public.notify_invalidate();
create trigger notify_invalidate after insert or update or delete on public.board_card_comments
  for each statement execute function public.notify_invalidate();
create trigger notify_invalidate after insert or update or delete on public.board_card_files
  for each statement execute function public.notify_invalidate();
create trigger notify_invalidate after insert or update or delete on public.board_access
  for each statement execute function public.notify_invalidate();
create trigger notify_invalidate after insert or update or delete on public.board_templates
  for each statement execute function public.notify_invalidate();

-- A person, team or group that is deleted leaves every board's list.
create or replace function private.drop_board_access_on()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  delete from public.board_access where principal_kind = tg_argv[0] and principal_id = old.id;
  return old;
end;
$$;
create trigger drop_board_access after delete on public.profiles for each row execute function private.drop_board_access_on('person');
create trigger drop_board_access after delete on public.teams for each row execute function private.drop_board_access_on('team');
create trigger drop_board_access after delete on public.approver_groups for each row execute function private.drop_board_access_on('group');

-- As before, and the boards switch, kept unless sent. Same arguments, so its grants stay.
create or replace function public.save_organisation(
  p_organisation_id uuid,
  p_settings jsonb,
  p_upload jsonb,
  p_country text,
  p_lock_country boolean,
  p_actor uuid
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.organisations
     set name = p_settings ->> 'name',
         time_zone = p_settings ->> 'time_zone',
         date_format = p_settings ->> 'date_format',
         clients_enabled = (p_settings ->> 'clients_enabled')::boolean,
         engagements_enabled = (p_settings ->> 'engagements_enabled')::boolean,
         folders_enabled = (p_settings ->> 'folders_enabled')::boolean,
         allow_self_approval = (p_settings ->> 'allow_self_approval')::boolean,
         folders_deleted_with_files = coalesce((p_settings ->> 'folders_deleted_with_files')::boolean, folders_deleted_with_files),
         boards_enabled = coalesce((p_settings ->> 'boards_enabled')::boolean, boards_enabled),
         -- Null is a setting here (kept until deleted by hand, kept for good), so these are always sent.
         bin_retention_days = (p_settings ->> 'bin_retention_days')::integer,
         opened_events_keep_months = (p_settings ->> 'opened_events_keep_months')::integer,
         client_term = coalesce(p_settings ->> 'client_term', client_term),
         clients_term = coalesce(p_settings ->> 'clients_term', clients_term),
         engagement_term = coalesce(p_settings ->> 'engagement_term', engagement_term),
         engagements_term = coalesce(p_settings ->> 'engagements_term', engagements_term),
         client_icon = coalesce(p_settings ->> 'client_icon', client_icon),
         engagement_icon = coalesce(p_settings ->> 'engagement_icon', engagement_icon),
         folder_term = coalesce(p_settings ->> 'folder_term', folder_term),
         folders_term = coalesce(p_settings ->> 'folders_term', folders_term),
         folder_icon = coalesce(p_settings ->> 'folder_icon', folder_icon),
         updated_at = now(), updated_by = p_actor
   where id = p_organisation_id;
  if not found then
    raise exception 'Organisation not found.';
  end if;
  if p_upload is not null then
    perform public.save_upload_rules(
      p_organisation_id,
      array(select jsonb_array_elements_text(p_upload -> 'types')),
      (p_upload ->> 'max_mb')::integer,
      array(select jsonb_array_elements_text(p_upload -> 'mime_types')));
  end if;
  perform public.save_organisation_locale(p_country, p_lock_country, p_actor);
end;
$$;
