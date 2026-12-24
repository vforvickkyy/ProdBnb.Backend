-- Home screen, second round: "What are you shooting?" and "Types of space" become rows the team arranges like any
-- other, a row of listings can be a two-across grid instead of one that slides sideways, and the big photo behind
-- the search box is one fixed picture chosen in the admin (so apps and browsers can keep it).
alter table public.home_sections drop constraint home_sections_kind_check;
alter table public.home_sections add constraint home_sections_kind_check check (kind in
  ('collection', 'near', 'under_price', 'popular', 'instant', 'city', 'new', 'recently_viewed', 'cities', 'for_you',
   'shoot_types', 'space_types'));

alter table public.home_sections add column layout text not null default 'row' check (layout in ('row', 'grid'));
update public.home_sections h set layout = 'grid'
  from public.collections c where c.id = h.collection_id and c.slug = 'featured';

-- At the end, where the apps and the website drew them until now.
insert into public.home_sections (kind, title, subtitle, position, item_limit)
select v.kind, v.title, v.subtitle, (select coalesce(max(position), -1) from public.home_sections) + v.n, v.item_limit
from (values
  ('shoot_types', 'What are you shooting?', 'Spaces that suit your kind of shoot.', 1, 10),
  ('space_types', 'Types of space', '', 2, 20)
) as v(kind, title, subtitle, n, item_limit)
where not exists (select 1 from public.home_sections h where h.kind = v.kind);

alter table public.site_settings add column hero_storage_key text;
