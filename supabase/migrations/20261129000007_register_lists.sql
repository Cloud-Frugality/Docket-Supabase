-- What the document list needs to sort, filter and zip on the server: the
-- uploader's name as a column, a folder with everything beneath it, each
-- file's folder path, and the distinct values of one column.

-- ---------------------------------------------------------------- the register: the uploader's name

-- The same view with one column added at the end, so the list can sort by
-- who uploaded a file. Every column before it is as it was.
create or replace view public.document_register
with (security_invoker = true)
as
with files as (
  select 'engagement'::text as record, d.id, d.engagement_id as record_id, e.client_id,
         e.name as record_name, t.name as work_type, e.team_id,
         coalesce(e.archived_at, c.archived_at) as record_archived_at, d.file_name, d.content_type, d.size_bytes,
         d.uploaded_by, d.created_at, d.document_type, d.status, d.reference,
         d.effective_from, d.effective_to, d.note, d.family_id, d.version,
         d.archived_at, d.archived_by, d.updated_at, d.updated_by,
         d.approval_state, d.submitted_by, d.submitted_at, d.decided_by, d.decided_for, d.decided_at,
         d.decision_comment, d.on_hold, d.retain_until, d.folder_id, d.custom, d.restricted
    from public.engagement_documents d
    join public.engagements e on e.id = d.engagement_id
    join public.clients c on c.id = e.client_id
    join public.engagement_types t on t.id = e.engagement_type_id
  union all
  select 'client'::text, d.id, d.client_id, d.client_id, c.name, null::text, c.team_id,
         c.archived_at, d.file_name, d.content_type, d.size_bytes, d.uploaded_by,
         d.created_at, d.document_type, d.status, d.reference, d.effective_from,
         d.effective_to, d.note, d.family_id, d.version, d.archived_at, d.archived_by, d.updated_at,
         d.updated_by,
         d.approval_state, d.submitted_by, d.submitted_at, d.decided_by, d.decided_for, d.decided_at,
         d.decision_comment, d.on_hold, d.retain_until, d.folder_id, d.custom, d.restricted
    from public.client_documents d
    join public.clients c on c.id = d.client_id
)
select f.*,
       c.name as client_name,
       (f.archived_at is null
         and f.version = max(f.version) filter (where f.archived_at is null)
               over (partition by f.record, f.family_id)) as is_latest,
       count(*) filter (where f.archived_at is null)
         over (partition by f.record, f.family_id) as version_count,
       p.full_name as uploaded_by_name
  from files f
  join public.clients c on c.id = f.client_id
  left join public.profiles p on p.id = f.uploaded_by;

-- ---------------------------------------------------------------- a folder and everything beneath it

-- The files this person sees in one folder or in any folder inside it.
create or replace function public.register_under(p_user uuid, p_folder uuid)
returns setof public.document_register
language sql
stable
security definer
set search_path = ''
as $$
  with recursive tree as (
    select f.id from public.document_folders f where f.id = p_folder
    union
    select f.id from public.document_folders f join tree t on f.parent_id = t.id
  )
  select r.* from public.register_for(p_user) r where r.folder_id in (select id from tree)
$$;
revoke execute on function public.register_under(uuid, uuid) from public, anon, authenticated;
grant execute on function public.register_under(uuid, uuid) to service_role;

-- ---------------------------------------------------------------- where a file sits

-- The names of the folders above each folder named, from the top down and
-- ending with its own. It climbs only through folders this person sees, so a
-- path stops below a folder that is hidden from them.
create or replace function public.folder_paths_for(p_user uuid, p_folders uuid[])
returns table (id uuid, path text[])
language sql
stable
security definer
set search_path = ''
as $$
  with recursive
    seen as (select f.id, f.parent_id, f.name from public.folders_for(p_user) f),
    up (start_id, parent_id, path, depth) as (
      select s.id, s.parent_id, array[s.name::text], 1 from seen s where s.id = any(p_folders)
      union all
      select u.start_id, s.parent_id, s.name::text || u.path, u.depth + 1
        from up u join seen s on s.id = u.parent_id
       where u.depth < 50
    )
  select distinct on (u.start_id) u.start_id, u.path from up u order by u.start_id, u.depth desc
$$;
revoke execute on function public.folder_paths_for(uuid, uuid[]) from public, anon, authenticated;
grant execute on function public.folder_paths_for(uuid, uuid[]) to service_role;

-- ---------------------------------------------------------------- one column's values

-- The distinct values of one column among the files this person sees, after
-- the same filters the list applies (document_administration's applyFilters is
-- the other half: change one and change the other). The function leaves out
-- the filter on the column being asked for. Days are the organisation's.
create or replace function public.register_column_values(
  p_user uuid,
  p_column text,
  p_time_zone text,
  p_today date,
  p_limit integer,
  p_removed boolean default false,
  -- Documents Own: only this person's uploads and what they reach.
  p_own uuid default null,
  p_shared boolean default false,
  p_team uuid default null,
  p_reach_clients uuid[] default '{}',
  p_reach_engagements uuid[] default '{}',
  p_reach_folders uuid[] default '{}',
  p_reach_families uuid[] default '{}',
  p_records text[] default '{}',
  p_types text[] default '{}',
  p_statuses text[] default '{}',
  p_approval_states text[] default '{}',
  p_kept boolean default false,
  p_due boolean default false,
  p_client_ids uuid[] default '{}',
  p_record_ids uuid[] default '{}',
  p_folder uuid default null,
  p_under boolean default false,
  p_direct boolean default false,
  p_work_types text[] default '{}',
  p_uploader_ids uuid[] default '{}',
  p_removed_by_ids uuid[] default '{}',
  p_search text default '',
  p_name_contains text default '',
  p_effective text default '',
  p_created_on date[] default '{}'
)
returns table (value text, label text, record text)
language sql
stable
security definer
set search_path = ''
as $$
  with recursive
    tree as (
      select f.id from public.document_folders f where f.id = p_folder
      union
      select f.id from public.document_folders f join tree t on f.parent_id = t.id
    ),
    matching as (
      select r.*,
             -- The bin's date column is when a file was removed.
             ((case when p_removed then r.archived_at else r.created_at end) at time zone p_time_zone)::date as shown_on
        from public.register_for(p_user) r
       where (case when p_removed then r.archived_at is not null else r.is_latest end)
         and (p_own is null or r.uploaded_by = p_own
              or (not p_removed and (r.client_id = any(p_reach_clients) or r.record_id = any(p_reach_engagements)
                                     or r.folder_id = any(p_reach_folders) or r.family_id = any(p_reach_families))))
         and (case when p_shared
                then r.client_id = any(p_reach_clients) or r.record_id = any(p_reach_engagements)
                     or r.folder_id = any(p_reach_folders) or r.family_id = any(p_reach_families)
                else p_team is null or r.team_id = p_team end)
         and (cardinality(p_records) = 0 or r.record = any(p_records))
         and (cardinality(p_types) = 0 or r.document_type = any(p_types))
         and (cardinality(p_statuses) = 0 or r.status = any(p_statuses))
         and (cardinality(p_approval_states) = 0 or r.approval_state = any(p_approval_states))
         and (not p_kept or r.on_hold or r.retain_until > p_today)
         and (not p_due or (r.retain_until is not null and r.retain_until <= p_today and not r.on_hold))
         and (cardinality(p_client_ids) = 0 or r.client_id = any(p_client_ids))
         and (cardinality(p_record_ids) = 0 or r.record_id = any(p_record_ids))
         and (case
                when p_folder is not null and p_under then r.folder_id in (select id from tree)
                when p_folder is not null then r.folder_id = p_folder
                when p_direct then r.folder_id is null
                else true end)
         and (cardinality(p_work_types) = 0 or r.work_type = any(p_work_types))
         and (cardinality(p_uploader_ids) = 0 or r.uploaded_by = any(p_uploader_ids))
         and (cardinality(p_removed_by_ids) = 0 or r.archived_by = any(p_removed_by_ids))
         and (p_search = '' or r.file_name ilike '%' || p_search || '%' or r.reference ilike '%' || p_search || '%'
              or r.record_name ilike '%' || p_search || '%' or r.client_name ilike '%' || p_search || '%'
              or r.note ilike '%' || p_search || '%')
         and (p_name_contains = '' or r.file_name ilike '%' || p_name_contains || '%')
         and (p_effective = '' or r.status = 'Signed')
         and (case p_effective
                when 'in_force' then (r.effective_from is null or r.effective_from <= p_today)
                                 and (r.effective_to is null or r.effective_to >= p_today)
                -- 60 days, as the list's EXPIRING_DAYS.
                when 'expiring' then r.effective_to >= p_today and r.effective_to <= p_today + 60
                when 'expired' then r.effective_to < p_today
                else true end)
    ),
    shown as (
      select case p_column
               when 'workType' then m.work_type
               when 'category' then m.document_type
               when 'status' then m.status
               when 'filedOn' then m.record_id::text
               when 'uploadedBy' then m.uploaded_by::text
               when 'createdOn' then to_char(m.shown_on, 'YYYY-MM-DD')
             end as value,
             case p_column
               when 'workType' then m.work_type
               when 'category' then m.document_type
               when 'status' then m.status
               when 'filedOn' then m.record_name
               when 'uploadedBy' then coalesce(m.uploaded_by_name, 'Unknown')
               when 'createdOn' then to_char(m.shown_on, 'YYYY-MM-DD')
             end as label,
             case when p_column = 'filedOn' then m.record end as record
        from matching m
       where cardinality(p_created_on) = 0 or m.shown_on = any(p_created_on)
    )
  select s.value, min(s.label), s.record
    from shown s
   where s.value is not null and s.value <> ''
   group by s.value, s.record
   -- Days read newest first; everything else by name.
   order by (case when p_column = 'createdOn' then s.value end) desc nulls last, min(s.label), s.value
   limit p_limit
$$;
-- One function of this name, so it needs no argument list here.
revoke execute on function public.register_column_values from public, anon, authenticated;
grant execute on function public.register_column_values to service_role;
