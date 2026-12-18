-- A card's comment can be replied to, and a comment can mention people. Columns are only added.

-- A reply names its thread's first comment, never another reply: threads are one level deep, which the
-- function keeps. Deleting the first comment takes its replies with it.
-- Who a comment mentions, by profile id. Nobody is told: it is kept and read back, no more.
alter table public.board_card_comments
  add column parent_id uuid references public.board_card_comments (id) on delete cascade,
  add column mentions uuid[] not null default '{}';

create index board_card_comments_parent on public.board_card_comments (parent_id);
