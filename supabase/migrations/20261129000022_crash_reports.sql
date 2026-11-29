-- Crashes get a table of their own. They were filed as bug reports, and bug
-- reports are no longer made from the app, so bug_reports and the
-- bug-screenshots bucket can go later. This table is read by global admins
-- through bug_administration (action=crashes).

create table public.crash_reports (
  id uuid primary key default gen_random_uuid(),
  "at" timestamptz not null default now(),
  -- Who was signed in. A crash outlives the person, so it is only set null.
  profile_id uuid references public.profiles (id) on delete set null,
  app_version text not null default '' check (char_length(app_version) <= 100),
  windows_version text not null default '' check (char_length(windows_version) <= 200),
  error_type text not null default '' check (char_length(error_type) <= 200),
  message text not null check (char_length(message) <= 1000),
  stack text not null default '' check (char_length(stack) <= 4000)
);
-- Read and written by the Edge Functions only, so no policies.
alter table public.crash_reports enable row level security;
create index crash_reports_at on public.crash_reports ("at" desc);
create index crash_reports_profile on public.crash_reports (profile_id);

-- The crashes already filed as bug reports come across, so the list starts
-- with them. The app wrote "Crash: <Type>: <message>" as the title,
-- "Docket for Windows <version>; <Windows>" as the user agent, and the stack
-- after the page line in the description. Anything not in that shape keeps
-- what it has and leaves the rest empty.
insert into public.crash_reports ("at", profile_id, app_version, windows_version, error_type, message, stack)
select b.created_at,
       (select p.id from public.profiles p where p.id = b.created_by),
       left(coalesce(substring(b.user_agent from '^Docket for Windows ([^;]+);'), ''), 100),
       left(coalesce(substring(b.user_agent from '^Docket for Windows [^;]+; (.+)$'), ''), 200),
       left(coalesce(substring(substr(b.title, 8) from '^([A-Za-z_][A-Za-z0-9_.`]*): '), ''), 200),
       left(coalesce(substring(substr(b.title, 8) from '^[A-Za-z_][A-Za-z0-9_.`]*: (.*)$'), substr(b.title, 8)), 1000),
       left(coalesce(substring(b.description from E'\n\nPage: [^\n]*\n\n(.*)$'), ''), 4000)
  from public.bug_reports b
 where b.title like 'Crash: %';
