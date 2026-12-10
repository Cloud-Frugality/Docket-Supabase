-- Faster filters on the file list. A Created range, a Size band and the search were each worked out file by
-- file, after the access check had run on every file too: seconds for someone who sees tens of thousands.
-- They are now plain comparisons on the stored columns, which are checked first and can use an index.

-- document_events had the same index on created_at twice (document_events_created_at, from the sweeps).
drop index if exists public.document_events_created;

-- The moment a day starts, and the moment it ends (the start of the next), in a time zone, as SQL to compare with.
create or replace function private.day_start(day text, zone text)
returns text
language sql
immutable
set search_path = ''
as $$
  select format('((%L::date)::timestamp at time zone %L)', day, zone);
$$;

create or replace function private.day_end(day text, zone text)
returns text
language sql
immutable
set search_path = ''
as $$
  select format('((%L::date + 1)::timestamp at time zone %L)', day, zone);
$$;

-- Size bands as ranges of bytes on a column, as private.size_band sorts them: small under 1 MB, medium to
-- 10 MB, large over. No band named finds nothing.
create or replace function private.size_ranges(col text, bands text[])
returns text
language sql
immutable
set search_path = ''
as $$
  select coalesce('(' || nullif(concat_ws(' or ',
    case when 'small' = any(bands) then format('%s < 1048576', col) end,
    case when 'medium' = any(bands) then format('%s between 1048576 and 10485760', col) end,
    case when 'large' = any(bands) then format('%s > 10485760', col) end), '') || ')', 'false');
$$;

revoke execute on function private.day_start(text, text), private.day_end(text, text), private.size_ranges(text, text[]) from public, anon, authenticated;
grant execute on function private.day_start(text, text), private.day_end(text, text), private.size_ranges(text, text[]) to service_role;

create or replace function private.document_where(p jsonb)
returns text
language plpgsql
stable
set search_path = ''
as $$
declare
  removed boolean := coalesce((p ->> 'removed')::boolean, false);
  a text := case when removed then 'v' else 'f' end;
  created text := case when removed then 'v.archived_at' else 'f.version_created_at' end;
  uploader text := case when removed then 'v.uploaded_by' else 'f.version_uploaded_by' end;
  today date := coalesce((p ->> 'today')::date, current_date);
  zone text := coalesce(nullif(p ->> 'timeZone', ''), 'UTC');
  search text := coalesce(p ->> 'search', '');
  pattern text;
  parts text[] := array[]::text[];
  list text[];
  answers text := case when removed then 'v.custom' else '(select x.custom from public.file_versions x where x.id = f.latest_version_id)' end;
  field jsonb;
begin
  parts := parts || case when removed then 'v.archived_at is not null' else 'f.archived_at is null' end;
  parts := parts || 'private.sees($1, f.team_id, f.path, f.lock_root, f.uploaded_by)'::text;
  -- At Own, the files they started and what they are added to or shared. The bin is their own removals.
  if not removed and coalesce((p ->> 'own')::boolean, false) then
    parts := parts || '(f.uploaded_by = ($1).user_id or f.path && (($1).added_ids || ($1).shared_ids))'::text;
  end if;
  if removed and p ->> 'uploader' is not null then
    parts := parts || format('v.uploaded_by = %L::uuid', p ->> 'uploader');
  end if;
  -- Shared with Me spans every team; everything else is one team when asked.
  if coalesce((p ->> 'shared')::boolean, false) then
    parts := parts || 'f.path && (($1).added_ids || ($1).shared_ids)'::text;
  elsif p ->> 'teamId' is not null then
    parts := parts || format('f.team_id = %L::uuid', p ->> 'teamId');
  end if;

  list := array(select jsonb_array_elements_text(coalesce(p -> 'records', '[]')));
  if 'client' = any(list) and not 'engagement' = any(list) then parts := parts || 'f.engagement_id is null'::text; end if;
  if 'engagement' = any(list) and not 'client' = any(list) then parts := parts || 'f.engagement_id is not null'::text; end if;
  if jsonb_array_length(coalesce(p -> 'types', '[]')) > 0 then
    -- Named by the category's name, found by its id.
    parts := parts || format('%s.category_id = any(%L::uuid[])', a,
                             array(select c.id from public.document_categories c where c.name in (select jsonb_array_elements_text(p -> 'types'))));
  end if;
  if jsonb_array_length(coalesce(p -> 'statuses', '[]')) > 0 then
    parts := parts || format('%s.status = any(%L::text[])', a, array(select jsonb_array_elements_text(p -> 'statuses')));
  end if;
  if jsonb_array_length(coalesce(p -> 'approvalStates', '[]')) > 0 then
    parts := parts || format('%s.approval_state = any(%L::text[])', a, array(select jsonb_array_elements_text(p -> 'approvalStates')));
  end if;
  -- Kept: on hold, or still inside its retention. Due: its retention has run out and nothing holds it.
  if coalesce((p ->> 'kept')::boolean, false) then
    parts := parts || format('(%1$s.on_hold or %1$s.retain_until > %2$L::date)', a, today);
  end if;
  if coalesce((p ->> 'due')::boolean, false) then
    parts := parts || format('(%1$s.retain_until is not null and %1$s.retain_until <= %2$L::date and not %1$s.on_hold)', a, today);
  end if;
  if jsonb_array_length(coalesce(p -> 'clientIds', '[]')) > 0 then
    parts := parts || format('f.client_id = any(%L::uuid[])', array(select jsonb_array_elements_text(p -> 'clientIds')));
  end if;
  if jsonb_array_length(coalesce(p -> 'recordIds', '[]')) > 0 then
    -- A record is an engagement, or a client's own files: written so each reads its index.
    parts := parts || format('(f.engagement_id = any(%1$L::uuid[]) or (f.engagement_id is null and f.client_id = any(%1$L::uuid[])))',
                             array(select jsonb_array_elements_text(p -> 'recordIds')));
  end if;
  if p ->> 'folderId' is not null then
    -- With `under`, the folder and every folder inside it: its id is on their paths.
    parts := parts || case when coalesce((p ->> 'under')::boolean, false)
                           then format('f.path @> array[%L::uuid]', p ->> 'folderId')
                           else format('f.folder_id = %L::uuid', p ->> 'folderId') end;
  elsif coalesce((p ->> 'direct')::boolean, false) then
    parts := parts || 'f.folder_id is null'::text;
  end if;
  if jsonb_array_length(coalesce(p -> 'workTypes', '[]')) > 0 then
    parts := parts || format('f.engagement_id in (select e.id from public.engagements e join public.engagement_types t on t.id = e.engagement_type_id where t.name = any(%L::text[]))',
                             array(select jsonb_array_elements_text(p -> 'workTypes')));
  end if;
  if jsonb_array_length(coalesce(p -> 'uploaderIds', '[]')) > 0 then
    parts := parts || format('%s = any(%L::uuid[])', uploader, array(select jsonb_array_elements_text(p -> 'uploaderIds')));
  end if;
  if jsonb_array_length(coalesce(p -> 'removedByIds', '[]')) > 0 then
    -- Only a removed version has a remover.
    parts := parts || case when removed then format('v.archived_by = any(%L::uuid[])', array(select jsonb_array_elements_text(p -> 'removedByIds')))
                           else 'false' end;
  end if;

  -- Free text over the name, the reference, the note and whose it is. Three
  -- letters or more is found anywhere (the trigram indexes); fewer, at the start.
  if search <> '' then
    pattern := replace(replace(search, '\', '\\'), '_', '\_');
    pattern := case when char_length(search) >= 3 then '%' || pattern || '%' else pattern || '%' end;
    -- The clients and engagements of that name are looked up here, once, and named by id, so each part of
    -- the search can use an index of its own.
    parts := parts || format(
      '(%1$s.file_name ilike %2$L or %1$s.reference ilike %2$L or %1$s.note ilike %2$L'
      || ' or f.client_id = any(%3$L::uuid[]) or f.engagement_id = any(%4$L::uuid[]))', a, pattern,
      array(select x.id from public.clients x where x.name ilike pattern),
      array(select x.id from public.engagements x where x.name ilike pattern));
  end if;
  if coalesce(p ->> 'nameContains', '') <> '' then
    parts := parts || format('%s.file_name ilike %L', a, '%' || replace(replace(p ->> 'nameContains', '\', '\\'), '_', '\_') || '%');
  end if;
  -- Days are the organisation's.
  if jsonb_array_length(coalesce(p -> 'createdOn', '[]')) > 0 then
    parts := parts || format('(%s at time zone %L)::date = any(%L::date[])', created, zone, array(select jsonb_array_elements_text(p -> 'createdOn')));
  end if;
  -- A range of days, each end kept, in the organisation's zone. Either end may be left open. The stored
  -- time is compared as it is, with the start and end of the days, so the index by time is used.
  if coalesce(p ->> 'createdFrom', '') <> '' then
    parts := parts || format('%s >= %s', created, private.day_start(p ->> 'createdFrom', zone));
  end if;
  if coalesce(p ->> 'createdTo', '') <> '' then
    parts := parts || format('%s < %s', created, private.day_end(p ->> 'createdTo', zone));
  end if;
  -- Size bands: small under 1 MB, medium 1 to 10 MB, large over 10 MB.
  if jsonb_array_length(coalesce(p -> 'sizes', '[]')) > 0 then
    parts := parts || private.size_ranges(a || '.size_bytes', array(select jsonb_array_elements_text(p -> 'sizes')));
  end if;
  -- In force: signed paper whose window covers today. Expiring ends within 60
  -- days; expired has ended.
  if coalesce(p ->> 'effective', '') <> '' then
    parts := parts || format('%s.status = %L', a, 'Signed');
    parts := parts || case p ->> 'effective'
      when 'in_force' then format('(%1$s.effective_from is null or %1$s.effective_from <= %2$L::date) and (%1$s.effective_to is null or %1$s.effective_to >= %2$L::date)', a, today)
      when 'expiring' then format('%1$s.effective_to >= %2$L::date and %1$s.effective_to <= %3$L::date', a, today, today + 60)
      when 'expired' then format('%1$s.effective_to < %2$L::date', a, today)
      else 'true' end;
  end if;
  -- Answers to a category's fields: each key named is one more condition.
  for field in select jsonb_array_elements(coalesce(p -> 'custom', '[]')) loop
    parts := parts || format('(%s ->> %L) = any(%L::text[])', answers, field ->> 'key',
                             array(select jsonb_array_elements_text(coalesce(field -> 'values', '[]'))));
  end loop;
  -- Advanced Find's conditions, checked by document-find.ts before they come.
  if jsonb_typeof(p -> 'find') = 'object' then
    parts := parts || private.find_where(p -> 'find', removed, zone, today);
  end if;
  return array_to_string(parts, ' and ');
end;
$$;

-- One condition as SQL, for a file read as `f` (or `v` in the bin).
create or replace function private.find_condition(c jsonb, removed boolean, zone text, today date)
returns text
language plpgsql
stable
set search_path = ''
as $$
declare
  a text := case when removed then 'v' else 'f' end;
  field text := c ->> 'field';
  op text := c ->> 'op';
  vals text[] := array(select jsonb_array_elements_text(coalesce(c -> 'values', '[]')));
  first text := c -> 'values' ->> 0;
  col text;
  hit text;
  parts text[] := array[]::text[];
begin
  -- Text: the name, the reference, the note, or a category field's answer.
  if field in ('name', 'reference', 'note') or field like 'custom:%' then
    col := case field
      when 'name' then a || '.file_name'
      when 'reference' then a || '.reference'
      when 'note' then a || '.note'
      else format('(%s ->> %L)', case when removed then 'v.custom' else '(select x.custom from public.file_versions x where x.id = f.latest_version_id)' end, substr(field, 8))
    end;
    hit := case op
      when 'contains' then format('%s ilike %L', col, '%' || private.find_like(first) || '%')
      when 'notContains' then format('coalesce(%s, '''') not ilike %L', col, '%' || private.find_like(first) || '%')
      when 'is' then format('lower(%s) = lower(%L)', col, first)
      when 'startsWith' then format('%s ilike %L', col, private.find_like(first) || '%')
      when 'empty' then format('coalesce(%s, '''') = ''''', col)
      when 'notEmpty' then format('coalesce(%s, '''') <> ''''', col)
      when 'anyOf' then format('%s = any(%L::text[])', col, vals)
      when 'noneOf' then format('not coalesce(%s = any(%L::text[]), false)', col, vals)
    end;
    if hit is null then
      raise exception 'Invalid find condition.';
    end if;
    return hit;
  end if;

  -- Created: days in the organisation's zone.
  if field = 'created' then
    -- The stored time against the start and end of the days, so the index by time is used.
    col := case when removed then 'v.archived_at' else 'f.version_created_at' end;
    hit := case op
      when 'on' then format('(%1$s >= %2$s and %1$s < %3$s)', col, private.day_start(first, zone), private.day_end(first, zone))
      when 'before' then format('%s < %s', col, private.day_start(first, zone))
      when 'after' then format('%s >= %s', col, private.day_end(first, zone))
      when 'between' then format('(%1$s >= %2$s and %1$s < %3$s)', col, private.day_start(vals[1], zone), private.day_end(vals[2], zone))
      when 'last' then format('%s >= %s', col, private.day_end((today - first::integer)::text, zone))
    end;
    if hit is null then
      raise exception 'Invalid find condition.';
    end if;
    return hit;
  end if;

  -- A file with none: no category, or no kind of work (a client's own files have none).
  if op in ('empty', 'notEmpty') then
    hit := case field
      when 'category' then format('%s.category_id is not null', a)
      when 'workType' then 'f.engagement_id in (select e.id from public.engagements e where e.engagement_type_id is not null)'
    end;
    if hit is null then
      raise exception 'Invalid find condition.';
    end if;
    return case when op = 'empty' then format('not coalesce(%s, false)', hit) else hit end;
  end if;

  -- Choices: what "any of" finds; "none of" is everything else, files with nothing there included.
  hit := case field
    when 'category' then format('%s.category_id = any(%L::uuid[])', a,
                                array(select x.id from public.document_categories x where x.name = any(vals)))
    when 'workType' then format('f.engagement_id in (select e.id from public.engagements e join public.engagement_types t on t.id = e.engagement_type_id where t.name = any(%L::text[]))', vals)
    when 'filedOn' then format('(f.engagement_id = any(%1$L::uuid[]) or (f.engagement_id is null and f.client_id = any(%1$L::uuid[])))', vals)
    when 'client' then format('f.client_id = any(%L::uuid[])', vals)
    when 'status' then format('%s.status = any(%L::text[])', a, vals)
    when 'approval' then format('%s.approval_state = any(%L::text[])', a, vals)
    when 'size' then private.size_ranges(a || '.size_bytes', vals)
    when 'fileType' then format('private.file_kind(%s.file_name) = any(%L::text[])', a, vals)
    when 'uploadedBy' then format('%s = any(%L::uuid[])', case when removed then 'v.uploaded_by' else 'f.version_uploaded_by' end, vals)
  end;
  if field = 'keeping' then
    if 'held' = any(vals) then parts := parts || format('%s.on_hold', a); end if;
    if 'retained' = any(vals) then parts := parts || format('%s.retain_until > %L::date', a, today); end if;
    if 'due' = any(vals) then parts := parts || format('(%1$s.retain_until <= %2$L::date and not %1$s.on_hold)', a, today); end if;
    hit := '(' || array_to_string(parts, ' or ') || ')';
  elsif field = 'window' then
    if 'in_force' = any(vals) then parts := parts || format('((%1$s.effective_from is null or %1$s.effective_from <= %2$L::date) and (%1$s.effective_to is null or %1$s.effective_to >= %2$L::date))', a, today); end if;
    if 'expiring' = any(vals) then parts := parts || format('(%1$s.effective_to >= %2$L::date and %1$s.effective_to <= %3$L::date)', a, today, today + 60); end if;
    if 'expired' = any(vals) then parts := parts || format('%1$s.effective_to < %2$L::date', a, today); end if;
    -- A contract window is only signed paper's.
    hit := format('(%s.status = %L and (%s))', a, 'Signed', array_to_string(parts, ' or '));
  end if;
  if hit is null or op not in ('anyOf', 'noneOf') then
    raise exception 'Invalid find condition.';
  end if;
  return case when op = 'noneOf' then format('not coalesce(%s, false)', hit) else hit end;
end;
$$;
