-- The audit log starts with what the two older histories already hold, oldest first, each line marked as
-- imported. A file's team, client and engagement are where it sits now (or sat, for one deleted in the last
-- week); an older line whose file has gone keeps none. The older tables are left as they are.

insert into public.audit_log (at, actor, actor_name, action, target_kind, target_id, target_name,
                              team_id, client_id, engagement_id, board_id, detail, imported)
select x.at, x.actor, private.person_name(x.actor), left(x.action, 60), left(x.target_kind, 60), x.target_id,
       left(coalesce(x.target_name, ''), 300), x.team_id, x.client_id, x.engagement_id, x.board_id,
       nullif(left(coalesce(x.detail, ''), 500), ''), true
  from (
    select e.created_at as at, e.actor, e.action, 'file'::text as target_kind, e.family_id as target_id, e.file_name as target_name,
           coalesce(f.team_id, g.team_id) as team_id, coalesce(f.client_id, g.client_id) as client_id,
           coalesce(f.engagement_id, g.engagement_id) as engagement_id, null::uuid as board_id, e.detail
      from public.document_events e
      left join public.files f on f.id = e.family_id
      left join public.deleted_files g on g.id = e.family_id
    union all
    select a.at, a.actor, a.action, a.target_kind, a.target_id,
           -- Its name as the line kept it, else what it is called now.
           coalesce(case when jsonb_typeof(a.detail) = 'object' and jsonb_typeof(a.detail -> 'name') = 'string' then a.detail ->> 'name' end,
                    c.name, en.name, d.name, b.name,
                    case a.target_kind
                      when 'person' then private.person_name(a.target_id)
                      when 'team' then (select t.name from public.teams t where t.id = a.target_id)
                      when 'role' then (select r.name from public.access_roles r where r.id = a.target_id)
                    end),
           coalesce(a.team_id, c.team_id, en.team_id, fc.team_id, fe.team_id, b.team_id, case when a.target_kind = 'team' then a.target_id end),
           coalesce(c.id, en.client_id, d.client_id, fe.client_id, b.client_id),
           coalesce(en.id, d.engagement_id, b.engagement_id),
           b.id,
           -- What was kept as JSON, as "key: value; key: value".
           case when jsonb_typeof(a.detail) = 'object'
                then (select string_agg(k.key || ': ' || case when jsonb_typeof(k.value) = 'string' then k.value #>> '{}' else k.value::text end, '; ')
                        from jsonb_each(a.detail) k)
                else a.detail #>> '{}' end
      from public.admin_events a
      left join public.clients c on a.target_kind = 'client' and c.id = a.target_id
      left join public.engagements en on a.target_kind = 'engagement' and en.id = a.target_id
      left join public.document_folders d on a.target_kind = 'folder' and d.id = a.target_id
      left join public.clients fc on fc.id = d.client_id
      left join public.engagements fe on fe.id = d.engagement_id
      left join public.boards b on a.target_kind = 'board' and b.id = a.target_id
  ) x
 where x.action is not null and x.action <> '' and x.target_kind is not null and x.target_kind <> ''
 order by x.at, x.target_id;
