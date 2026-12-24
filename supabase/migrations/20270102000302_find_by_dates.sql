-- Advanced Find searches by three more days: when a file's latest version was sent for approval
-- (`submitted`), when it was last changed (`modified`: its latest version added or its details changed) and
-- the day it is retained until (`retainUntil`). Insights' Needs Attention opens its lists with them. The rest
-- of find_condition is as it was (20261204000002_faster_filters.sql).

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

  -- Created, sent for approval and last changed: days in the reader's zone.
  if field in ('created', 'submitted', 'modified') then
    -- The stored time against the start and end of the days, so the index by time is used.
    col := case field
      when 'created' then case when removed then 'v.archived_at' else 'f.version_created_at' end
      when 'submitted' then case when removed then 'v.submitted_at' else '(select x.submitted_at from public.file_versions x where x.id = f.latest_version_id)' end
      else case when removed then 'greatest(v.updated_at, v.created_at)' else 'greatest(f.updated_at, f.version_created_at)' end
    end;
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

  -- Retained until: a day, as it is kept.
  if field = 'retainUntil' then
    col := a || '.retain_until';
    hit := case op
      when 'on' then format('%s = %L::date', col, first)
      when 'before' then format('%s < %L::date', col, first)
      when 'after' then format('%s > %L::date', col, first)
      when 'between' then format('%s between %L::date and %L::date', col, vals[1], vals[2])
      when 'last' then format('(%1$s > %2$L::date and %1$s <= %3$L::date)', col, today - first::integer, today)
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
