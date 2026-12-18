-- Contact Name and Contact Email are no longer standard fields. Take them out of every form's layout, its
-- required list and its standard field settings, so a saved form names nothing Docket doesn't have.
-- The clients' primary_contact_name and primary_contact_email columns and what they hold stay.
update public.form_field_sets s
   set layout = (
     select coalesce(jsonb_agg(x.token order by x.n), '[]'::jsonb)
       from jsonb_array_elements_text(s.layout) with ordinality as x(token, n)
      where x.token not in ('built-in:contact-name', 'built-in:contact-email'))
 where jsonb_typeof(s.layout) = 'array'
   and (s.layout ? 'built-in:contact-name' or s.layout ? 'built-in:contact-email');

update public.form_field_sets s
   set required = (
     select coalesce(jsonb_agg(x.id order by x.n), '[]'::jsonb)
       from jsonb_array_elements_text(s.required) with ordinality as x(id, n)
      where x.id not in ('contact-name', 'contact-email'))
 where jsonb_typeof(s.required) = 'array'
   and (s.required ? 'contact-name' or s.required ? 'contact-email');

update public.form_field_sets
   set standard_settings = standard_settings - 'contact-name' - 'contact-email'
 where jsonb_typeof(standard_settings) = 'object'
   and (standard_settings ? 'contact-name' or standard_settings ? 'contact-email');
