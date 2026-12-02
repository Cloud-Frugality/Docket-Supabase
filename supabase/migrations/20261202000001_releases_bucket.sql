-- Where the Windows app's installer and updates are kept. Anyone may read it, as an installer link
-- has to work before someone has signed in; only the service key (the release script) may write.
insert into storage.buckets (id, name, public)
values ('releases', 'releases', true)
on conflict (id) do nothing;
