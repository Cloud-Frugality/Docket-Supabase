-- A checklist item can be given to someone and have a day it is due, and a comment can be edited and
-- resolved. Columns are only added. No function reads these tables by position or returns their rows:
-- order_board_checks sets pos by id, and board_card_faces counts rows, so both carry on as they are and no
-- count changes. The audit log holds an action's name to its length alone, so the new names need nothing here.

-- Who an item is for, and the day it is due. Neither is needed.
alter table public.board_card_checks
  add column assignee uuid references public.profiles (id) on delete set null,
  add column due_date date;

-- When a comment's words were last changed, and when and by whom it was resolved. All empty until then.
alter table public.board_card_comments
  add column edited_at timestamptz,
  add column resolved_at timestamptz,
  add column resolved_by uuid references public.profiles (id) on delete set null;
