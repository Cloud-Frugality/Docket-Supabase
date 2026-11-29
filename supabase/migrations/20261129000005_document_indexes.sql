-- Indexes the document lists and the foreign keys were missing. Nothing is
-- dropped or changed; each is skipped if it is already there.

-- Client files.
-- "My uploads": the Documents Own filter and the recycle bin.
create index if not exists client_documents_uploaded_by on public.client_documents (uploaded_by);
-- The recycle bin and its nightly sweep.
create index if not exists client_documents_archived_at on public.client_documents (archived_at) where archived_at is not null;
-- Files whose retention has come up for review.
create index if not exists client_documents_retain_until on public.client_documents (retain_until) where retain_until is not null and not on_hold;
-- Files waiting for approval.
create index if not exists client_documents_pending on public.client_documents (id) where approval_state = 'pending';
-- Counting and renaming by category.
create index if not exists client_documents_document_type on public.client_documents (document_type);
-- The people columns: each points at a login, and deleting one checks them all.
create index if not exists client_documents_archived_by on public.client_documents (archived_by);
create index if not exists client_documents_updated_by on public.client_documents (updated_by);
create index if not exists client_documents_submitted_by on public.client_documents (submitted_by);
create index if not exists client_documents_decided_by on public.client_documents (decided_by);
create index if not exists client_documents_decided_for on public.client_documents (decided_for);
create index if not exists client_documents_hold_by on public.client_documents (hold_by);

-- Engagement files, the same.
create index if not exists engagement_documents_uploaded_by on public.engagement_documents (uploaded_by);
create index if not exists engagement_documents_archived_at on public.engagement_documents (archived_at) where archived_at is not null;
create index if not exists engagement_documents_retain_until on public.engagement_documents (retain_until) where retain_until is not null and not on_hold;
create index if not exists engagement_documents_pending on public.engagement_documents (id) where approval_state = 'pending';
create index if not exists engagement_documents_document_type on public.engagement_documents (document_type);
create index if not exists engagement_documents_archived_by on public.engagement_documents (archived_by);
create index if not exists engagement_documents_updated_by on public.engagement_documents (updated_by);
create index if not exists engagement_documents_submitted_by on public.engagement_documents (submitted_by);
create index if not exists engagement_documents_decided_by on public.engagement_documents (decided_by);
create index if not exists engagement_documents_decided_for on public.engagement_documents (decided_for);
create index if not exists engagement_documents_hold_by on public.engagement_documents (hold_by);

-- A record's folders. The sibling-name index leads with an expression, so it does not serve these.
create index if not exists document_folders_client on public.document_folders (client_id);
create index if not exists document_folders_engagement on public.document_folders (engagement_id);

-- Who did what, and the check when a person is deleted.
create index if not exists document_events_actor on public.document_events (actor);
