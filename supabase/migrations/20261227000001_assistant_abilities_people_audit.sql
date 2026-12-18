-- Docket for assistants: two more things the organisation can tick, both reads. people.see lists people and
-- their teams, audit.read reads the audit log where the person may. The keys already ticked keep their meaning.

alter table public.organisations drop constraint organisations_assistant_abilities_check;
alter table public.organisations add constraint organisations_assistant_abilities_check
  check (assistant_abilities <@ array['files.find', 'files.read', 'files.upload', 'files.details', 'files.organise', 'places.see',
    'places.folders', 'places.records', 'places.edit', 'boards.see', 'boards.comment', 'boards.cards', 'boards.create', 'boards.manage',
    'people.see', 'audit.read']::text[]);
