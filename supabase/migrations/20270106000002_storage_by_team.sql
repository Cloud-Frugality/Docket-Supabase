-- Storage by team and by who uploaded it, beside the clients: the ten of each holding most. A version is counted
-- under the team of its engagement, or of its client when it sits on the client; under whoever uploaded it, which
-- is not who owns it. Versions whose uploader has gone are counted together, with no id or name.
create or replace function public.storage_breakdown()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  with versions as (
    select v.size_bytes, v.archived_at, v.id = f.latest_version_id as latest, v.uploaded_by,
           coalesce(f.client_id, e.client_id) as client_id,
           coalesce(e.team_id, c.team_id) as team_id
      from public.file_versions v
      join public.files f on f.id = v.file_id
      left join public.engagements e on e.id = f.engagement_id
      left join public.clients c on c.id = f.client_id
     where v.inspection is distinct from 'refused'
  )
  select jsonb_build_object(
    'current', coalesce((select sum(size_bytes) from versions where archived_at is null and latest), 0),
    'older', coalesce((select sum(size_bytes) from versions where archived_at is null and not latest), 0),
    'bin', coalesce((select sum(size_bytes) from versions where archived_at is not null), 0),
    'clients', coalesce((
      select jsonb_agg(jsonb_build_object('id', t.client_id, 'name', c.name, 'bytes', t.bytes) order by t.bytes desc)
        from (select client_id, sum(size_bytes) as bytes from versions where client_id is not null
               group by client_id order by bytes desc limit 10) t
        join public.clients c on c.id = t.client_id), '[]'::jsonb),
    'teams', coalesce((
      select jsonb_agg(jsonb_build_object('id', t.team_id, 'name', tm.name, 'bytes', t.bytes) order by t.bytes desc)
        from (select team_id, sum(size_bytes) as bytes from versions where team_id is not null
               group by team_id order by bytes desc limit 10) t
        join public.teams tm on tm.id = t.team_id), '[]'::jsonb),
    'uploaders', coalesce((
      select jsonb_agg(jsonb_build_object('id', p.id, 'name', coalesce(nullif(trim(p.full_name), ''), p.email), 'bytes', t.bytes) order by t.bytes desc)
        from (select uploaded_by, sum(size_bytes) as bytes from versions
               group by uploaded_by order by bytes desc limit 10) t
        left join public.profiles p on p.id = t.uploaded_by), '[]'::jsonb));
$$;
revoke execute on function public.storage_breakdown() from public, anon, authenticated;
grant execute on function public.storage_breakdown() to service_role;
