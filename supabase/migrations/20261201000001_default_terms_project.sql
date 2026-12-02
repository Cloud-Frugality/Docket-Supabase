-- A new organisation starts with Client and Project, words that read plainly in
-- most kinds of work. Organisations already set up keep the words they have.
alter table public.organisations
  alter column engagement_term set default 'Project',
  alter column engagements_term set default 'Projects';
