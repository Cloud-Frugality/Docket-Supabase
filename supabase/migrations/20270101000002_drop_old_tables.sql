-- Left over and read by nothing: the two document tables from before files and versions (every row of theirs is
-- in file_versions under the same id), and the shares, which became rows of the one access list. Dropped with the
-- owner's say-so; their rows were copied out first.
drop table if exists public.client_documents_old;
drop table if exists public.engagement_documents_old;
drop table if exists public.document_shares;
