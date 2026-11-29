-- Who archived an engagement, as clients already have, so the Archived list
-- can say. Engagements archived before this read as unknown.
alter table public.engagements
  add column archived_by uuid references auth.users (id) on delete set null;
-- Deleting a login checks every column that points at it.
create index if not exists engagements_archived_by on public.engagements (archived_by);
