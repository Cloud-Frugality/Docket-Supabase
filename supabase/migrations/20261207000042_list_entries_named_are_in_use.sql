-- An engagement type or business unit that a category, another list entry or
-- a folder template names is in use. Deleting it used to take the link with
-- it, and a category or type that lists nothing is offered to everyone, so it
-- quietly widened. Now the delete is refused (team_administration answers
-- "in use. Switch it off instead.") and the entry is switched off.
alter table public.document_category_engagement_types
  drop constraint document_category_engagement_types_engagement_type_id_fkey,
  add constraint document_category_engagement_types_engagement_type_id_fkey
    foreign key (engagement_type_id) references public.engagement_types (id) on delete restrict;

alter table public.document_category_business_units
  drop constraint document_category_business_units_business_unit_id_fkey,
  add constraint document_category_business_units_business_unit_id_fkey
    foreign key (business_unit_id) references public.business_units (id) on delete restrict;

-- A type offered only to a unit: the unit is in use. The type's own list
-- still goes with the type.
alter table public.engagement_type_business_units
  drop constraint engagement_type_business_units_business_unit_id_fkey,
  add constraint engagement_type_business_units_business_unit_id_fkey
    foreign key (business_unit_id) references public.business_units (id) on delete restrict;

alter table public.folder_templates
  drop constraint folder_templates_engagement_type_id_fkey,
  add constraint folder_templates_engagement_type_id_fkey
    foreign key (engagement_type_id) references public.engagement_types (id) on delete restrict;
