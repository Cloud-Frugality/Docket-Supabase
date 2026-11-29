-- Check out ("I am editing this"), and the two marks the document list carries
-- for each file: whether a share reaches it, and who has it checked out.

-- ---------------------------------------------------------------- check-outs

-- One row per file that someone has said they are editing. A row older than
-- eight hours has lapsed and counts as not checked out; the nightly job clears
-- them. The functions read and write it, so there are no policies.
create table public.document_checkouts (
  family_id uuid primary key,
  record text not null check (record in ('client', 'engagement')),
  "by" uuid not null references public.profiles (id) on delete cascade,
  -- Kept as text so the message can name them without another read.
  by_name text not null,
  "at" timestamptz not null default now(),
  note text check (char_length(note) <= 1000)
);
alter table public.document_checkouts enable row level security;
-- Deleting a person checks it, and the nightly job reads by age.
create index document_checkouts_by on public.document_checkouts ("by");
create index document_checkouts_at on public.document_checkouts ("at");

create trigger notify_invalidate after insert or update or delete on public.document_checkouts
  for each statement execute function public.notify_invalidate();

-- ---------------------------------------------------------------- the list's marks

-- For each file family named, whether an unexpired share sits on it or on a
-- place above it (its folders, its engagement, its client), and its check-out
-- row if it has one. The share mark is only true for someone who may see the
-- shares on the file, as the access read decides: global admins, the team's
-- admins, whoever uploaded it first (until an admin chose its access), and
-- whoever can edit it. The families come from a page of the caller's own
-- list, so this reads the file tables directly; it is one call per page.
-- Whether a check-out has lapsed is the functions' call (document-checkout.ts).
create or replace function public.document_marks_for(p_user uuid, p_families uuid[])
returns table (family_id uuid, shared boolean, checked_out_by uuid, checked_out_by_name text, checked_out_at timestamptz)
language sql
stable
security definer
set search_path = ''
as $$
  with recursive
    versions as (
      select d.family_id, d.version, d.uploaded_by, d.folder_id, d.restricted, d.access_by_admin,
             'engagement'::text as record, d.engagement_id as record_id, e.client_id, e.team_id
        from public.engagement_documents d join public.engagements e on e.id = d.engagement_id
       where d.family_id = any(p_families)
      union all
      select d.family_id, d.version, d.uploaded_by, d.folder_id, d.restricted, d.access_by_admin,
             'client'::text, d.client_id, d.client_id, c.team_id
        from public.client_documents d join public.clients c on c.id = d.client_id
       where d.family_id = any(p_families)
    ),
    files as (
      select distinct on (v.family_id) v.*,
             (select f.uploaded_by from versions f where f.family_id = v.family_id order by f.version limit 1) as first_uploader
        from versions v
       order by v.family_id, v.version desc
    ),
    -- Each file's folder and every folder above it.
    above (family_id, folder_id, depth) as (
      select f.family_id, f.folder_id, 1 from files f where f.folder_id is not null
      union all
      select a.family_id, d.parent_id, a.depth + 1
        from above a join public.document_folders d on d.id = a.folder_id
       where d.parent_id is not null and a.depth < 50
    ),
    -- Worked out once, not once per file.
    me as materialized (
      select coalesce((select write_level >= 2 from public.caller_permission_levels(p_user, 'Users & Access Roles')), false) as global_admin
    ),
    admin_teams as (select m.team_id from public.team_members m where m.user_id = p_user and m.role = 'team_admin'),
    reach as materialized (select * from private.place_reach(p_user)),
    marked as (
      select f.family_id,
             (exists (select 1 from public.document_shares s
                       where s.family_id = f.family_id and (s.expires_at is null or s.expires_at > now()))
              or exists (select 1 from public.document_shares s
                          where s.client_id = f.client_id and (s.expires_at is null or s.expires_at > now()))
              or (f.record = 'engagement' and exists (select 1 from public.document_shares s
                                                       where s.engagement_id = f.record_id and (s.expires_at is null or s.expires_at > now())))
              or exists (select 1 from above a join public.document_shares s on s.folder_id = a.folder_id
                          where a.family_id = f.family_id and (s.expires_at is null or s.expires_at > now()))) as has_share,
             ((select global_admin from me)
              or f.team_id in (select team_id from admin_teams)
              or (f.first_uploader = p_user and not f.access_by_admin)
              -- Can edit, as file_can_edit has it.
              or coalesce(
                   (select bool_or(x.can_edit) from public.document_access x where x.profile_id = p_user and x.family_id = f.family_id),
                   case when f.restricted then f.first_uploader = p_user else p.can_edit end,
                   false)) as sees_shares
        from files f
        left join reach p on p.kind = case when f.folder_id is not null then 'folder' else f.record end
                         and p.id = coalesce(f.folder_id, f.record_id)
    )
  select m.family_id, m.has_share and m.sees_shares, c."by", c.by_name, c."at"
    from marked m
    left join public.document_checkouts c on c.family_id = m.family_id
$$;
revoke execute on function public.document_marks_for(uuid, uuid[]) from public, anon, authenticated;
grant execute on function public.document_marks_for(uuid, uuid[]) to service_role;
