-- An upload is given a path in storage before it is filed. One that is never
-- filed leaves an object no row names, and nothing cleared those. This lists
-- them for the nightly bin_sweep function to remove through the Storage API:
-- objects in the three upload buckets, older than p_before, whose path is no
-- file row's storage_path, oldest first and at most p_limit of them.
--
-- A path counts as filed if any of the three tables has it, since a file
-- moving between a client and an engagement is for a moment in one bucket
-- with its row still in the other's table. Nothing is deleted here.
create or replace function public.unregistered_uploads(p_before timestamptz, p_limit integer)
returns table (bucket_id text, name text)
language sql
stable
set search_path = ''
as $$
  select o.bucket_id, o.name
    from storage.objects o
   where o.bucket_id in ('client-documents', 'engagement-documents', 'feature-request-documents')
     and o.created_at < p_before
     and not exists (select 1 from public.client_documents d where d.storage_path = o.name)
     and not exists (select 1 from public.engagement_documents d where d.storage_path = o.name)
     and not exists (select 1 from public.feature_request_documents d where d.storage_path = o.name)
   order by o.created_at
   limit greatest(0, least(coalesce(p_limit, 0), 1000))
$$;
revoke execute on function public.unregistered_uploads(timestamptz, integer) from public, anon, authenticated;
grant execute on function public.unregistered_uploads(timestamptz, integer) to service_role;
