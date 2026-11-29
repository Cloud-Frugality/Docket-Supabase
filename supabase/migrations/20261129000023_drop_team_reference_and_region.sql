-- A team's reference prefix and pattern built generated reference numbers,
-- which have gone, and nothing uses its region. No view or function reads
-- them, so the columns go on their own (the prefix's unique index with it).
drop index if exists public.teams_reference_prefix_key;
alter table public.teams
  drop column if exists reference_prefix,
  drop column if exists reference_pattern,
  drop column if exists region;
