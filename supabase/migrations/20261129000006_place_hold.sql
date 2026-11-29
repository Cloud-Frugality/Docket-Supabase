-- A hold on a whole client or engagement. While it is on, none of the files
-- under it is removed, deleted, disposed of or moved away, the ones added
-- later included, because the check is on the place and not on each file.

alter table public.clients
  add column on_hold boolean not null default false,
  add column hold_by uuid references auth.users(id) on delete set null,
  add column hold_at timestamptz;
alter table public.engagements
  add column on_hold boolean not null default false,
  add column hold_by uuid references auth.users(id) on delete set null,
  add column hold_at timestamptz;

-- Deleting a login checks every column that points at it.
create index if not exists clients_hold_by on public.clients (hold_by);
create index if not exists engagements_hold_by on public.engagements (hold_by);

-- The last line of defence, as before, and now a file under a held client or
-- engagement is kept too. It reads those tables whoever asks, so a caller who
-- cannot see them does not slip past.
create or replace function public.retained_document_guard()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  place_held boolean;
begin
  if old.on_hold then
    raise exception 'This document is on hold and cannot be deleted.';
  end if;
  if old.retain_until is not null and old.retain_until > public.app_today() then
    raise exception 'This document is retained until % and cannot be deleted.', old.retain_until;
  end if;
  if tg_table_name = 'client_documents' then
    select c.on_hold into place_held from public.clients c where c.id = old.client_id;
  else
    select e.on_hold or c.on_hold into place_held
      from public.engagements e join public.clients c on c.id = e.client_id
     where e.id = old.engagement_id;
  end if;
  if coalesce(place_held, false) then
    raise exception 'This document''s client or engagement is on hold, so it cannot be deleted.';
  end if;
  return old;
end;
$$;
revoke execute on function public.retained_document_guard() from public, anon, authenticated;

-- A held client or engagement is not deleted either. This is what stops a
-- cascade: by the time it reaches the files, the row above them has gone and
-- the check above finds nothing.
create or replace function public.held_place_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.on_hold then
    raise exception 'This % is on hold and cannot be deleted.', case tg_table_name when 'clients' then 'client' else 'engagement' end;
  end if;
  return old;
end;
$$;
revoke execute on function public.held_place_guard() from public, anon, authenticated;

create trigger held_place_guard before delete on public.clients
  for each row execute function public.held_place_guard();
create trigger held_place_guard before delete on public.engagements
  for each row execute function public.held_place_guard();
