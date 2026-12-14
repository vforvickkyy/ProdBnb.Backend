-- ============================================================================
-- Smart search (December 2026)
--
-- People search the way they talk: "court room in Chandigarh", "warehouses under 5000", "best villas".
-- The API reads the sentence (src/modules/search/smartSearch.ts) and turns it into filters. This
-- migration gives it what it needs:
--
--   1. space_types + location_space_types -- an exact "what kind of space" label (Court room,
--      Railway station, Warehouse, Villa...) that hosts tick, kept by the team in the admin catalog.
--      Each type carries `synonyms`: other words people use for it ("courtroom", "adalat", "godown").
--   2. search_places -- places with how wide their area is ("Chandigarh" = the whole tricity, 25 km).
--      search_known_places() adds every city that has listings, so any place works without setup.
--   3. pg_trgm -- spelling tolerance (a "fuzzy" pass when the exact words find nothing) and fast
--      listing-name suggestions while typing.
--   4. search_locations() -- new `_space_type_ids` and `_fuzzy` arguments, space types on each card,
--      and "relevant" ordering that puts listings tagged with the asked-for type first, then the
--      nearest when a place is given.
-- ============================================================================

create extension if not exists pg_trgm with schema extensions;

-- 1. Space types -------------------------------------------------------------------------------------

create table public.space_types (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(trim(name)) between 1 and 80),
  description text,
  cover_storage_key text,
  group_name text,
  position integer not null default 0,
  synonyms text[] not null default '{}',
  created_at timestamptz not null default now()
);
create unique index space_types_name_key on public.space_types (lower(name));
create index space_types_group_position_idx on public.space_types (group_name, position);

create table public.location_space_types (
  location_id uuid not null references public.locations (id) on delete cascade,
  space_type_id uuid not null references public.space_types (id) on delete cascade,
  primary key (location_id, space_type_id)
);
create index location_space_types_type_idx on public.location_space_types (space_type_id);

alter table public.space_types enable row level security;
alter table public.location_space_types enable row level security;

revoke all on table public.space_types, public.location_space_types from anon, authenticated;
grant select, insert, update, delete on public.space_types, public.location_space_types to service_role;
grant select on public.space_types to anon, authenticated;
grant select on public.location_space_types to anon;
grant select, insert, delete on public.location_space_types to authenticated;

create policy "space_types_select_all"
  on public.space_types for select to anon, authenticated using (true);

-- Visibility mirrors the parent listing; changing it needs owning the listing (or the team).
create policy "location_space_types_select_via_location"
  on public.location_space_types for select to anon, authenticated
  using (
    exists (
      select 1 from public.locations l
      where l.id = location_id
        and (l.status = 'published' or l.host_id = auth.uid() or public.has_role(auth.uid(), 'admin'))
    )
  );

create policy "location_space_types_write_via_location_owner"
  on public.location_space_types for all to authenticated
  using (
    exists (
      select 1 from public.locations l
      where l.id = location_id and (l.host_id = auth.uid() or public.has_role(auth.uid(), 'admin'))
    )
  )
  with check (
    exists (
      select 1 from public.locations l
      where l.id = location_id and (l.host_id = auth.uid() or public.has_role(auth.uid(), 'admin'))
    )
  );

-- The starting list. The team renames, adds and hides types in the admin (Catalog -> Space types).
insert into public.space_types (name, group_name, position, synonyms) values
  -- Ready-made sets
  ('Court room',         'Sets',        10, array['courtroom','court room set','court set','court','adalat','judge room']),
  ('Railway station',    'Sets',        20, array['railway','train station','railway platform','platform','station set','railway set','train']),
  ('Police station',     'Sets',        30, array['police station set','police set','thana','police chowki','police']),
  ('Hospital',           'Sets',        40, array['hospital set','clinic','ward','icu','operation theatre','operation theater','doctor cabin']),
  ('School / classroom', 'Sets',        50, array['school','classroom','class room','school set','college','university']),
  ('Jail',               'Sets',        60, array['prison','jail set','lockup','lock up','prison cell','cell']),
  ('Airport',            'Sets',        70, array['airport set','aircraft','airplane','aeroplane','plane cabin','aircraft cabin','check-in','flight']),
  ('Western set',        'Sets',        80, array['western town','western','cowboy','saloon','wild west','ranch']),
  ('Village set',        'Sets',        90, array['village','village street','rural set','gaon','pind']),
  ('Temple',             'Sets',       100, array['mandir','temple courtyard','gurudwara','church','mosque','shrine']),
  ('Film city',          'Sets',       110, array['film studio complex','studio complex','film city sets','filmcity']),
  -- Studios
  ('Podcast studio',     'Studios',    10, array['podcast','podcast room','video podcast','interview room','podcast setup']),
  ('Green screen',       'Studios',    20, array['chroma','chroma key','chroma studio','green screen studio','blue screen','greenscreen']),
  ('White studio',       'Studios',    30, array['white cyc','cyclorama','white cyclorama','infinity studio','white infinity','white backdrop']),
  ('Black studio',       'Studios',    40, array['black box','black cyc','dark studio','blackbox']),
  ('Photo studio',       'Studios',    50, array['photography studio','daylight studio','photoshoot studio','photo shoot studio']),
  ('Shooting floor',     'Studios',    60, array['sound stage','soundstage','production floor','film floor','film studio','shooting stage']),
  ('Kitchen studio',     'Studios',    70, array['food studio','cooking studio','show kitchen','kitchen']),
  -- Homes
  ('Villa',              'Homes',      10, array['villas','pool villa','luxury villa']),
  ('Mansion',            'Homes',      20, array['kothi','grand house','luxury house','luxury home','big house']),
  ('Cottage',            'Homes',      30, array['cabin','wooden cottage','hut','log cabin']),
  ('Old house',          'Homes',      40, array['heritage house','old home','colonial house','bungalow','old bungalow','vintage house']),
  ('Haveli',             'Homes',      50, array['havelis','havelies','heritage haveli','haweli']),
  ('Mud house',          'Homes',      60, array['kutcha house','kachcha house','mud home','mitti house','mud houses']),
  ('Farmhouse',          'Homes',      70, array['farm house','farm','orchard','farm stay']),
  ('Apartment',          'Homes',      80, array['flat','penthouse','apartment set']),
  ('Fort / palace',      'Homes',      90, array['fort','palace','qila','royal palace']),
  -- Commercial
  ('Office',             'Commercial', 10, array['corporate office','office set','coworking','co-working','boardroom','conference room','corporate']),
  ('Shop',               'Commercial', 20, array['store','shop set','kirana','grocery','general store','retail store','showroom']),
  ('Bazaar / market',    'Commercial', 30, array['bazaar','bazar','market','marketplace','mandi']),
  ('Café',               'Commercial', 40, array['cafe','coffee shop','coffee house']),
  ('Restaurant',         'Commercial', 50, array['dining','diner','dhaba','eatery']),
  ('Bar / pub',          'Commercial', 60, array['bar','pub','lounge','bar set','brewery']),
  ('Nightclub',          'Commercial', 70, array['club','night club','disco','dance club','clubs']),
  ('Hotel / resort',     'Commercial', 80, array['hotel','resort','homestay']),
  ('Gym',                'Commercial', 90, array['fitness studio','akhara','wrestling']),
  ('Library',            'Commercial',100, array['reading room','reading hall','bookstore']),
  -- Industrial
  ('Warehouse',          'Industrial', 10, array['warehouses','godown','storage','cold storage','go down']),
  ('Factory',            'Industrial', 20, array['mill','plant','manufacturing','industrial unit','textile mill']),
  ('Industrial area',    'Industrial', 30, array['industrial','yard','industrial yard','industrial site']),
  -- Outdoor
  ('Rooftop',            'Outdoor',    10, array['terrace','roof','rooftop terrace','roof top']),
  ('Street',             'Outdoor',    20, array['lane','gali','road','streets','street set']),
  ('Lawn / garden',      'Outdoor',    30, array['garden','lawn','wedding lawn','park']),
  ('Forest',             'Outdoor',    40, array['woods','jungle','pine forest','forest campsite','campsite']),
  ('Lake / river',       'Outdoor',    50, array['lake','river','ghat','riverside','waterfront','lakeside']),
  ('Event venue',        'Outdoor',    60, array['banquet','wedding venue','event hall','banquet hall']);

-- 2. Places and how wide their area is ---------------------------------------------------------------

create table public.search_places (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(trim(name)) between 1 and 120),
  aliases text[] not null default '{}',
  latitude double precision not null check (latitude between -90 and 90),
  longitude double precision not null check (longitude between -180 and 180),
  radius_km double precision not null default 20 check (radius_km between 1 and 200),
  is_active boolean not null default true,
  created_at timestamptz not null default now()
);
create unique index search_places_name_key on public.search_places (lower(name));

alter table public.search_places enable row level security;
revoke all on table public.search_places from anon, authenticated;
grant select, insert, update, delete on public.search_places to service_role;
grant select on public.search_places to anon, authenticated;
create policy "search_places_select_active"
  on public.search_places for select to anon, authenticated using (is_active);

insert into public.search_places (name, aliases, latitude, longitude, radius_km) values
  ('Chandigarh',     array['chd','tricity','chandigarh tricity'], 30.7333, 76.7794, 25),
  ('Mohali',         array['sas nagar','sahibzada ajit singh nagar'], 30.7046, 76.7179, 12),
  ('Panchkula',      array['pkl'], 30.6942, 76.8606, 12),
  ('Zirakpur',       array[]::text[], 30.6425, 76.8173, 10),
  ('New Chandigarh', array['mullanpur','mullanpur garibdass'], 30.7850, 76.7150, 10),
  ('Shimla',         array['simla'], 31.1048, 77.1734, 25),
  ('Manali',         array['old manali'], 32.2432, 77.1892, 25),
  ('Kullu',          array['kullu valley'], 31.9578, 77.1095, 25),
  ('Kasol',          array['parvati valley'], 32.0098, 77.3150, 15),
  ('Kasauli',        array[]::text[], 30.9006, 76.9653, 15),
  ('Solan',          array['barog'], 30.9045, 77.0967, 20),
  ('Mandi',          array[]::text[], 31.7089, 76.9318, 20),
  ('Ludhiana',       array[]::text[], 30.9010, 75.8573, 20),
  ('Patiala',        array[]::text[], 30.3398, 76.3869, 15),
  ('Ambala',         array['ambala cantt','ambala city'], 30.3752, 76.7821, 15),
  ('Jalandhar',      array['jullundur'], 31.3260, 75.5762, 15),
  ('Amritsar',       array[]::text[], 31.6340, 74.8723, 20),
  ('Delhi',          array['new delhi','ncr','delhi ncr'], 28.6139, 77.2090, 35),
  ('Mumbai',         array['bombay'], 19.0760, 72.8777, 35),
  ('Bengaluru',      array['bangalore'], 12.9716, 77.5946, 30),
  ('Goa',            array[]::text[], 15.2993, 74.1240, 60),
  ('Jaipur',         array['pink city'], 26.9124, 75.7873, 25);

-- Every place search understands: the team's list above, plus each city that has published listings
-- (its centre is the average of those listings' public points, 15 km wide). `listing_count` is how many
-- published listings sit inside each area, so suggestions can lead with places that have something.
create function public.search_known_places()
returns table (name text, aliases text[], latitude double precision, longitude double precision, radius_km double precision, listing_count bigint)
language sql
security invoker
stable
set search_path = public, extensions
as $$
  with seeded as (
    select p.name, p.aliases, p.latitude, p.longitude, p.radius_km
    from public.search_places p
    where p.is_active
  ),
  cities as (
    select
      min(trim(split_part(l.city, ',', 1))) as name,
      avg(l.public_latitude) as latitude,
      avg(l.public_longitude) as longitude
    from public.locations l
    where l.status = 'published'
      and l.public_latitude is not null
      and trim(split_part(l.city, ',', 1)) <> ''
    group by lower(trim(split_part(l.city, ',', 1)))
  ),
  all_places as (
    select s.name, s.aliases, s.latitude, s.longitude, s.radius_km from seeded s
    union all
    select c.name, '{}'::text[], c.latitude, c.longitude, 15::double precision
    from cities c
    where not exists (
      select 1 from seeded s
      where lower(s.name) = lower(c.name)
         or lower(c.name) in (select lower(a) from unnest(s.aliases) a)
    )
  )
  select
    a.name, a.aliases, a.latitude, a.longitude, a.radius_km,
    (
      select count(*)
      from public.locations l
      where l.status = 'published'
        and l.public_point is not null
        and extensions.ST_DWithin(
          l.public_point,
          extensions.ST_SetSRID(extensions.ST_MakePoint(a.longitude, a.latitude), 4326)::extensions.geography,
          a.radius_km * 1000
        )
    ) as listing_count
  from all_places a
  order by listing_count desc, a.name;
$$;

grant execute on function public.search_known_places() to anon, authenticated;

-- 3. Suggestions while typing: published listings whose name is close to what was typed ------------

create index locations_title_trgm_idx on public.locations using gin (lower(title) extensions.gin_trgm_ops);

create function public.search_suggest_listings(_q text, _limit integer default 6)
returns table (id uuid, title text, city text, area text, primary_media_key text)
language sql
security invoker
stable
set search_path = public, extensions
as $$
  select l.id, l.title, l.city, l.area,
    (
      select lm.storage_key from public.location_media lm
      where lm.location_id = l.id and lm.section_id is null
      order by lm.position asc limit 1
    ) as primary_media_key
  from public.locations l
  where l.status = 'published'
    and length(trim(_q)) >= 2
    and (
      lower(l.title) like '%' || lower(trim(_q)) || '%'
      or extensions.word_similarity(lower(trim(_q)), lower(l.title)) >= 0.5
    )
  order by
    (lower(l.title) like lower(trim(_q)) || '%') desc,
    extensions.word_similarity(lower(trim(_q)), lower(l.title)) desc,
    l.created_at desc
  limit least(greatest(_limit, 1), 10);
$$;

grant execute on function public.search_suggest_listings(text, integer) to anon, authenticated;

-- 4. Search ------------------------------------------------------------------------------------------

drop function public.search_locations(
  text, text, text, text, uuid[], uuid[], uuid[], integer, integer,
  double precision, double precision, double precision,
  double precision, double precision, double precision, double precision,
  text, integer, integer,
  integer, integer,
  integer, integer, integer, integer, boolean, boolean, boolean
);

create function public.search_locations(
  _search text default null,
  _city text default null,
  _region text default null,
  _country text default null,
  _category_ids uuid[] default null,
  _amenity_ids uuid[] default null,
  _use_case_ids uuid[] default null,
  _capacity_min integer default null,
  _capacity_max integer default null,
  _lat double precision default null,
  _lng double precision default null,
  _radius_km double precision default null,
  _north double precision default null,
  _south double precision default null,
  _east double precision default null,
  _west double precision default null,
  _sort text default 'newest',
  _page integer default 1,
  _page_size integer default 20,
  _price_min integer default null,
  _price_max integer default null,
  _parking_min integer default null,
  _area_min integer default null,
  _restrooms_min integer default null,
  _sets_min integer default null,
  _electricity_included boolean default null,
  _no_permission boolean default null,
  _has_props boolean default null,
  _space_type_ids uuid[] default null,
  _fuzzy boolean default false
)
returns table (
  id uuid,
  title text,
  excerpt text,
  city text,
  region text,
  country text,
  area text,
  latitude double precision,
  longitude double precision,
  exact_location boolean,
  capacity integer,
  area_sqft integer,
  set_count integer,
  parking_spaces integer,
  restroom_count integer,
  electricity text,
  permission_needed boolean,
  props_count integer,
  distance_km double precision,
  categories jsonb,
  use_cases jsonb,
  space_types jsonb,
  primary_media_key text,
  starting_price jsonb,
  price_on_request boolean,
  created_at timestamptz,
  total_count bigint
)
language sql
security invoker
stable
set search_path = public, extensions
as $$
  -- Only columns anon can read: latitude/longitude here are the approximate public point (the
  -- real one when the team marked the listing "show exact location"). Distances and the radius
  -- filter use the same point, so they can't be used to find the real spot either.
  with filtered as (
    select
      l.id, l.title, l.description, l.city, l.region, l.country, l.area,
      l.public_latitude, l.public_longitude, l.public_point, l.show_exact_location,
      l.capacity, l.area_sqft, l.set_count, l.parking_spaces, l.restroom_count,
      l.electricity, l.permission_needed, jsonb_array_length(l.props) as props_count,
      l.price_on_request, l.search_vector, l.created_at,
      case when l.price_on_request then null else lp.lowest end as lowest_price,
      -- 2 = the host ticked one of the asked-for space types; 1 = only its words match the listing.
      case
        when _space_type_ids is null then 0
        when exists (
          select 1 from public.location_space_types lst
          where lst.location_id = l.id and lst.space_type_id = any(_space_type_ids)
        ) then 2
        else 1
      end as type_match
    from public.locations l
    left join lateral (
      select min(p.amount_minor_units) as lowest
      from public.location_pricing p
      where p.location_id = l.id
        and p.is_active
        and p.amount_minor_units > 0
        and p.currency = 'INR'
    ) lp on true
    where l.status = 'published'
      and (
        _search is null
        or l.search_vector @@ websearch_to_tsquery('english', _search)
        -- Spelling tolerance, only when asked (the API's second try when the exact words found nothing).
        or (
          _fuzzy
          and extensions.word_similarity(
            lower(_search),
            lower(l.title || ' ' || l.city || ' ' || coalesce(l.area, ''))
          ) >= 0.5
        )
      )
      -- A space type matches a listing the host tagged with it, or (for listings nobody has tagged
      -- yet) one whose TITLE names the type or one of its synonyms. Only the title: a villa whose
      -- description mentions its tennis court is not a court room.
      and (
        _space_type_ids is null
        or exists (
          select 1 from public.location_space_types lst
          where lst.location_id = l.id and lst.space_type_id = any(_space_type_ids)
        )
        or exists (
          select 1
          from public.space_types st
          cross join lateral unnest(array[st.name] || st.synonyms) as term(word)
          where st.id = any(_space_type_ids)
            and to_tsvector('english', l.title) @@ phraseto_tsquery('english', term.word)
        )
      )
      -- A city is matched by its first part, so "Mohali" and "Mohali, Punjab" are one city.
      and (_city is null or lower(trim(split_part(l.city, ',', 1))) = lower(trim(split_part(_city, ',', 1))))
      and (_region is null or lower(l.region) = lower(_region))
      and (_country is null or lower(l.country) = lower(_country))
      and (_capacity_min is null or l.capacity >= _capacity_min)
      and (_capacity_max is null or l.capacity <= _capacity_max)
      and (_parking_min is null or l.parking_spaces >= _parking_min)
      and (_area_min is null or l.area_sqft >= _area_min)
      and (_restrooms_min is null or l.restroom_count >= _restrooms_min)
      and (_sets_min is null or l.set_count >= _sets_min)
      and (_electricity_included is not true or l.electricity = 'included')
      and (_no_permission is not true or l.permission_needed = false)
      and (_has_props is not true or jsonb_array_length(l.props) > 0)
      and (
        _category_ids is null or exists (
          select 1 from public.location_categories lc
          where lc.location_id = l.id and lc.category_id = any(_category_ids)
        )
      )
      and (
        _use_case_ids is null or exists (
          select 1 from public.location_use_cases luc
          where luc.location_id = l.id and luc.use_case_id = any(_use_case_ids)
        )
      )
      and (
        _amenity_ids is null or (
          select count(distinct la.amenity_id)
          from public.location_amenities la
          where la.location_id = l.id and la.amenity_id = any(_amenity_ids)
        ) = cardinality(_amenity_ids)
      )
      and (
        _radius_km is null or (
          l.public_point is not null
          and extensions.ST_DWithin(
            l.public_point,
            extensions.ST_SetSRID(extensions.ST_MakePoint(_lng, _lat), 4326)::extensions.geography,
            _radius_km * 1000
          )
        )
      )
      and (
        _north is null or (
          l.public_latitude between _south and _north and l.public_longitude between _west and _east
        )
      )
      -- Budget: the lowest active INR price -- the card's "starting from", whatever its unit -- must fall
      -- inside the range. A price-on-request listing has no public price, so it never matches a budget.
      and (
        (_price_min is null and _price_max is null) or (
          not l.price_on_request
          and lp.lowest is not null
          and (_price_min is null or lp.lowest >= _price_min)
          and (_price_max is null or lp.lowest <= _price_max)
        )
      )
  )
  select
    f.id,
    f.title,
    left(f.description, 240) as excerpt,
    f.city,
    f.region,
    f.country,
    f.area,
    f.public_latitude as latitude,
    f.public_longitude as longitude,
    f.show_exact_location as exact_location,
    f.capacity,
    f.area_sqft,
    f.set_count,
    f.parking_spaces,
    f.restroom_count,
    f.electricity,
    f.permission_needed,
    f.props_count,
    case
      when _lat is not null then
        extensions.ST_Distance(
          f.public_point,
          extensions.ST_SetSRID(extensions.ST_MakePoint(_lng, _lat), 4326)::extensions.geography
        ) / 1000
    end as distance_km,
    (
      select coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name)), '[]'::jsonb)
      from public.location_categories lc
      join public.categories c on c.id = lc.category_id
      where lc.location_id = f.id
    ) as categories,
    (
      select coalesce(jsonb_agg(jsonb_build_object('id', u.id, 'name', u.name)), '[]'::jsonb)
      from public.location_use_cases luc
      join public.use_cases u on u.id = luc.use_case_id
      where luc.location_id = f.id
    ) as use_cases,
    (
      select coalesce(jsonb_agg(jsonb_build_object('id', st.id, 'name', st.name) order by st.group_name, st.position), '[]'::jsonb)
      from public.location_space_types lst
      join public.space_types st on st.id = lst.space_type_id
      where lst.location_id = f.id
    ) as space_types,
    (
      select lm.storage_key
      from public.location_media lm
      where lm.location_id = f.id
        and lm.section_id is null
      order by lm.position asc
      limit 1
    ) as primary_media_key,
    -- Every column is qualified: the RETURNS TABLE names are in scope in this body.
    case when not f.price_on_request then (
      select jsonb_build_object(
               'amount_minor_units', t.amount_minor_units,
               'currency',           t.currency,
               'booking_type',       t.booking_type
             )
      from (
        select
          p.amount_minor_units,
          p.currency,
          p.booking_type,
          (min(p.currency) over () = max(p.currency) over ()) as single_currency
        from public.location_pricing p
        where p.location_id = f.id
          and p.is_active
          and p.amount_minor_units > 0
      ) t
      order by
        case when t.single_currency then t.amount_minor_units end asc nulls last,
        case t.booking_type
          when 'hourly'    then 1
          when 'half_day'  then 2
          when 'day'       then 3
          when 'multi_day' then 4
        end asc
      limit 1
    ) end as starting_price,
    f.price_on_request,
    f.created_at,
    count(*) over () as total_count
  from filtered f
  order by
    (case when _sort = 'nearest' and _lat is not null then
      extensions.ST_Distance(
        f.public_point,
        extensions.ST_SetSRID(extensions.ST_MakePoint(_lng, _lat), 4326)::extensions.geography
      )
    end) asc,
    (case when _sort = 'price_asc' then f.lowest_price end) asc nulls last,
    (case when _sort = 'price_desc' then f.lowest_price end) desc nulls last,
    -- "Relevant": tagged with the asked-for type first, then the best word match, then the nearest.
    (case when _sort = 'relevant' then f.type_match end) desc,
    (case when _sort = 'relevant' and _search is not null then
      ts_rank(f.search_vector, websearch_to_tsquery('english', _search))
    end) desc nulls last,
    (case when _sort = 'relevant' and _lat is not null then
      extensions.ST_Distance(
        f.public_point,
        extensions.ST_SetSRID(extensions.ST_MakePoint(_lng, _lat), 4326)::extensions.geography
      )
    end) asc nulls last,
    f.created_at desc
  offset (_page - 1) * least(_page_size, 100)
  limit least(_page_size, 100);
$$;

grant execute on function public.search_locations(
  text, text, text, text, uuid[], uuid[], uuid[], integer, integer,
  double precision, double precision, double precision,
  double precision, double precision, double precision, double precision,
  text, integer, integer,
  integer, integer,
  integer, integer, integer, integer, boolean, boolean, boolean,
  uuid[], boolean
) to anon, authenticated;
