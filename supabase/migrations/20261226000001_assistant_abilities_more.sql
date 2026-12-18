-- Docket for assistants: three more things the organisation can tick. files.details changes a file's details,
-- places.edit changes clients and engagements, boards.manage sets up boards (name, stages and labels). The keys
-- already ticked keep their meaning.

alter table public.organisations drop constraint organisations_assistant_abilities_check;
alter table public.organisations add constraint organisations_assistant_abilities_check
  check (assistant_abilities <@ array['files.find', 'files.read', 'files.upload', 'files.details', 'files.organise', 'places.see',
    'places.folders', 'places.records', 'places.edit', 'boards.see', 'boards.comment', 'boards.cards', 'boards.create', 'boards.manage']::text[]);
