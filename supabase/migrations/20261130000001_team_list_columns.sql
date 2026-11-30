-- The columns a team's file lists start with: which show, left to right,
-- after Name. Each is one of the list's own columns or 'custom:<key>' for a
-- form field (_shared/list-columns.ts). Null is Docket's usual columns.
-- Each person may still arrange their own on top, kept on their PC.

alter table public.teams
  add column list_columns jsonb;
