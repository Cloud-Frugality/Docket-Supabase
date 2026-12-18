-- The organisation can limit what its country and industry fields offer, on every form they are on, and the
-- industry has many more to offer. Nothing is dropped.

-- What each of the two is limited to, by field id: { "country": ["ZA", "GB"], "industry": ["Banking"] }.
-- No list, or an empty one, offers everything.
alter table public.organisations add column standard_limits jsonb not null default '{}'::jsonb;

-- A client's industry is this type, so it has to know every industry the form offers (vocabularies.ts).
-- The eleven it had stay as they are.
alter type public.industry add value if not exists 'Accounting';
alter type public.industry add value if not exists 'Advertising and Marketing';
alter type public.industry add value if not exists 'Aerospace and Defence';
alter type public.industry add value if not exists 'Agriculture';
alter type public.industry add value if not exists 'Architecture';
alter type public.industry add value if not exists 'Arts and Culture';
alter type public.industry add value if not exists 'Automotive';
alter type public.industry add value if not exists 'Aviation';
alter type public.industry add value if not exists 'Biotechnology';
alter type public.industry add value if not exists 'Broadcasting';
alter type public.industry add value if not exists 'Business Services';
alter type public.industry add value if not exists 'Capital Markets';
alter type public.industry add value if not exists 'Chemicals';
alter type public.industry add value if not exists 'Childcare';
alter type public.industry add value if not exists 'Construction';
alter type public.industry add value if not exists 'Consulting';
alter type public.industry add value if not exists 'Consumer Goods';
alter type public.industry add value if not exists 'Cosmetics and Personal Care';
alter type public.industry add value if not exists 'Cyber Security';
alter type public.industry add value if not exists 'Data Centres';
alter type public.industry add value if not exists 'Design';
alter type public.industry add value if not exists 'E-Commerce';
alter type public.industry add value if not exists 'Education';
alter type public.industry add value if not exists 'Electronics';
alter type public.industry add value if not exists 'Emergency Services';
alter type public.industry add value if not exists 'Engineering';
alter type public.industry add value if not exists 'Entertainment';
alter type public.industry add value if not exists 'Environmental Services';
alter type public.industry add value if not exists 'Events';
alter type public.industry add value if not exists 'Facilities Management';
alter type public.industry add value if not exists 'Fashion and Apparel';
alter type public.industry add value if not exists 'Fishing and Aquaculture';
alter type public.industry add value if not exists 'Food and Beverage';
alter type public.industry add value if not exists 'Forestry';
alter type public.industry add value if not exists 'Gambling and Gaming';
alter type public.industry add value if not exists 'Government';
alter type public.industry add value if not exists 'Higher Education';
alter type public.industry add value if not exists 'Hospitality';
alter type public.industry add value if not exists 'Human Resources';
alter type public.industry add value if not exists 'Import and Export';
alter type public.industry add value if not exists 'Information Services';
alter type public.industry add value if not exists 'International Development';
alter type public.industry add value if not exists 'Investment Management';
alter type public.industry add value if not exists 'Legal Services';
alter type public.industry add value if not exists 'Leisure and Recreation';
alter type public.industry add value if not exists 'Libraries and Museums';
alter type public.industry add value if not exists 'Manufacturing';
alter type public.industry add value if not exists 'Maritime';
alter type public.industry add value if not exists 'Market Research';
alter type public.industry add value if not exists 'Media';
alter type public.industry add value if not exists 'Medical Devices';
alter type public.industry add value if not exists 'Metals and Steel';
alter type public.industry add value if not exists 'Mining';
alter type public.industry add value if not exists 'Non-Profit';
alter type public.industry add value if not exists 'Oil and Gas';
alter type public.industry add value if not exists 'Outsourcing';
alter type public.industry add value if not exists 'Packaging';
alter type public.industry add value if not exists 'Pensions and Retirement Funds';
alter type public.industry add value if not exists 'Pharmaceuticals';
alter type public.industry add value if not exists 'Plastics and Rubber';
alter type public.industry add value if not exists 'Printing and Publishing';
alter type public.industry add value if not exists 'Private Equity';
alter type public.industry add value if not exists 'Professional Services';
alter type public.industry add value if not exists 'Property Management';
alter type public.industry add value if not exists 'Public Relations';
alter type public.industry add value if not exists 'Rail';
alter type public.industry add value if not exists 'Real Estate';
alter type public.industry add value if not exists 'Recruitment';
alter type public.industry add value if not exists 'Religious Organisations';
alter type public.industry add value if not exists 'Renewable Energy';
alter type public.industry add value if not exists 'Research and Development';
alter type public.industry add value if not exists 'Restaurants';
alter type public.industry add value if not exists 'Security Services';
alter type public.industry add value if not exists 'Semiconductors';
alter type public.industry add value if not exists 'Shipping';
alter type public.industry add value if not exists 'Social Services';
alter type public.industry add value if not exists 'Software';
alter type public.industry add value if not exists 'Sport';
alter type public.industry add value if not exists 'Textiles';
alter type public.industry add value if not exists 'Trade Unions';
alter type public.industry add value if not exists 'Transport';
alter type public.industry add value if not exists 'Utilities';
alter type public.industry add value if not exists 'Venture Capital';
alter type public.industry add value if not exists 'Veterinary Services';
alter type public.industry add value if not exists 'Warehousing';
alter type public.industry add value if not exists 'Waste Management';
alter type public.industry add value if not exists 'Water and Sanitation';
alter type public.industry add value if not exists 'Wholesale';
alter type public.industry add value if not exists 'Other';

drop function public.save_form_field_set(text, uuid, uuid, jsonb, uuid, jsonb, jsonb);

-- Saves one set whole, made the first time it is saved. A null layout or required keeps the one there.
-- p_limits is the organisation's limits to change, by field id, and each field it leaves out keeps its own.
create function public.save_form_field_set(p_kind text, p_team uuid, p_category uuid, p_fields jsonb, p_actor uuid,
                                           p_layout jsonb default null, p_required jsonb default null,
                                           p_limits jsonb default null)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.form_field_sets (kind, team_id, category_id, fields, layout, required, updated_at, updated_by)
  values (p_kind, p_team, p_category, p_fields, coalesce(p_layout, '[]'::jsonb), coalesce(p_required, '[]'::jsonb), now(), p_actor)
  on conflict (kind, coalesce(team_id, '00000000-0000-0000-0000-000000000000'::uuid),
               coalesce(category_id, '00000000-0000-0000-0000-000000000000'::uuid))
  do update set fields = excluded.fields,
                layout = coalesce(p_layout, public.form_field_sets.layout),
                required = coalesce(p_required, public.form_field_sets.required),
                updated_at = excluded.updated_at, updated_by = excluded.updated_by;

  update public.organisations
     set standard_limits = standard_limits || p_limits, updated_at = now(), updated_by = p_actor
   where p_limits is not null and p_team is null;
$$;
revoke execute on function public.save_form_field_set(text, uuid, uuid, jsonb, uuid, jsonb, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.save_form_field_set(text, uuid, uuid, jsonb, uuid, jsonb, jsonb, jsonb) to service_role;
