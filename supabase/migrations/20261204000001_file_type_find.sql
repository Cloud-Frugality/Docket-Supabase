-- File Type in Advanced Find: PDF, Word, Excel and the rest, read from the end of a file's name as uploads
-- read it (upload-rules.ts UPLOAD_FILE_TYPES; a test keeps the two lists the same). Anything else is 'other'.
create or replace function private.file_kind(name text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case lower(substring(name from '\.([^.]+)$'))
    when 'pdf' then 'pdf'
    when 'doc' then 'word' when 'docx' then 'word'
    when 'xls' then 'excel' when 'xlsx' then 'excel'
    when 'ppt' then 'powerpoint' when 'pptx' then 'powerpoint'
    when 'odt' then 'opendocument' when 'ods' then 'opendocument' when 'odp' then 'opendocument'
    when 'rtf' then 'richtext' when 'md' then 'richtext'
    when 'vsd' then 'visio' when 'vsdx' then 'visio'
    when 'drawio' then 'drawio'
    when 'mpp' then 'project'
    when 'msg' then 'email' when 'eml' then 'email'
    when 'png' then 'image' when 'jpg' then 'image' when 'jpeg' then 'image' when 'gif' then 'image'
    when 'webp' then 'image' when 'tif' then 'image' when 'tiff' then 'image'
    when 'txt' then 'text' when 'csv' then 'text'
    when 'json' then 'data' when 'xml' then 'data'
    else 'other'
  end;
$$;

revoke execute on function private.file_kind(text) from public, anon, authenticated;
grant execute on function private.file_kind(text) to service_role;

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
    col := format('(%s at time zone %L)::date', case when removed then 'v.archived_at' else 'f.version_created_at' end, zone);
    hit := case op
      when 'on' then format('%s = %L::date', col, first)
      when 'before' then format('%s < %L::date', col, first)
      when 'after' then format('%s > %L::date', col, first)
      when 'between' then format('%s between %L::date and %L::date', col, vals[1], vals[2])
      when 'last' then format('%s > %L::date', col, today - first::integer)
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
    when 'size' then format('private.size_band(%s.size_bytes) = any(%L::text[])', a, vals)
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
