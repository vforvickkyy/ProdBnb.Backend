-- The home screen's rows, managed by the team in the admin (Listings -> Home screen) and shown the same way on
-- the website, Android and iOS. The server turns each row into listings (src/modules/home), so changing the home
-- screen never needs a new app build.
create table public.home_sections (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in
    ('collection', 'near', 'under_price', 'popular', 'instant', 'city', 'new', 'recently_viewed', 'cities', 'for_you')),
  -- May contain {place} ("in Manali", "near you"), {price}, {city} and {brand}; the server fills them in.
  title text not null check (char_length(btrim(title)) between 1 and 80),
  subtitle text not null default '' check (char_length(subtitle) <= 160),
  position integer not null default 0,
  is_enabled boolean not null default true,
  -- kind = collection: the hand-picked listings. A row whose collection is deleted shows nothing.
  collection_id uuid references public.collections (id) on delete set null,
  -- kind = collection: until the team has picked listings, fill the row automatically.
  auto_fill boolean not null default false,
  -- kind = city: the place whose listings to show.
  city text check (char_length(btrim(city)) between 1 and 120),
  -- kind = under_price.
  price_max_minor integer check (price_max_minor > 0),
  -- How far around someone counts as nearby when they use their own location.
  radius_km double precision not null default 25 check (radius_km between 1 and 200),
  -- Only listings around the chosen location.
  nearby_only boolean not null default false,
  item_limit integer not null default 10 check (item_limit between 1 and 20),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index home_sections_position_idx on public.home_sections (position);
create index home_sections_collection_idx on public.home_sections (collection_id);
create trigger set_home_sections_updated_at before update on public.home_sections
  for each row execute function public.set_updated_at();

-- Read and written by the backend only.
alter table public.home_sections enable row level security;
revoke all on public.home_sections from anon, authenticated;
grant select, insert, update, delete on public.home_sections to service_role;

insert into public.collections (title, slug, description, is_published, position) values
  ('Featured', 'featured', 'Hand-picked by our team.', true, 0),
  ('Popular right now', 'popular', 'What productions are booking at the moment.', true, 1)
on conflict (slug) do nothing;

insert into public.home_sections (kind, title, subtitle, position, collection_id, auto_fill, city, price_max_minor, nearby_only)
select v.kind, v.title, v.subtitle, v.position, (select c.id from public.collections c where c.slug = v.slug), v.auto_fill, v.city, v.price, v.nearby
from (values
  ('collection',      'Featured',               'Hand-picked by our team.',                      0, 'featured', true,  null,         null::int, false),
  ('near',            'Locations {place}',      '',                                              1, null,       false, null,         null,      true),
  ('under_price',     'Locations under {price}', '{place}',                                      2, null,       false, null,         500000,    true),
  ('collection',      'Popular right now',      'What productions are booking at the moment.',   3, 'popular',  true,  null,         null,      false),
  ('instant',         'Book instantly',         'Pay and you''re confirmed. No waiting.',        4, null,       false, null,         null,      false),
  ('city',            'Best in {city}',         '',                                              5, null,       false, 'Chandigarh', null,      false),
  ('new',             'New on {brand}',         'The latest spaces opened up for shoots.',       6, null,       false, null,         null,      false),
  ('recently_viewed', 'Recently viewed',        '',                                              7, null,       false, null,         null,      false),
  ('cities',          'Popular cities',         '',                                              8, null,       false, null,         null,      false)
) as v(kind, title, subtitle, position, slug, auto_fill, city, price, nearby);
