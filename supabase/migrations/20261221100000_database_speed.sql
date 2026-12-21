-- Database speed-ups suggested by Supabase's performance advisor. Who can see or change what stays exactly the same.
--
-- 1. Row security rules: auth.uid() and has_role(auth.uid(), ...) were worked out again for every row.
--    Wrapped in (select ...), Postgres works them out once per query.
-- 2. Duplicate rules: where a table has a "can read" rule and a "can write" rule for ALL actions, both ran
--    on every read. The write rule is split into insert / update / delete, so reads check one rule only.
--    (Every read rule already allows everything its write rule allowed to be read.)
-- 3. Foreign keys without an index get one, so lookups and deletes through them don't scan whole tables.
-- 4. Indexes nothing queries any more are dropped (each one slows every write a little).

-- 1. Work out the signed-in user once per query.
create function pg_temp.fast_auth(expr text) returns text
language sql immutable as $f$
  select case when expr is null then null else
    regexp_replace(
      replace(replace(expr, '( SELECT auth.uid() AS uid)', 'auth.uid()'), 'auth.uid()', '(select auth.uid())'),
      'has_role\(\(select auth\.uid\(\)\), (''[a-z_]+''::text)\)',
      '(select has_role((select auth.uid()), \1))',
      'g')
  end
$f$;

do $$
declare
  p record;
  new_qual text;
  new_check text;
  stmt text;
begin
  for p in
    select * from pg_policies
    where schemaname = 'public'
      and (coalesce(qual, '') || coalesce(with_check, '')) ~ 'auth\.uid\(\)'
  loop
    new_qual := pg_temp.fast_auth(p.qual);
    new_check := pg_temp.fast_auth(p.with_check);
    if new_qual is distinct from p.qual or new_check is distinct from p.with_check then
      stmt := format('alter policy %I on public.%I', p.policyname, p.tablename);
      if new_qual is not null then stmt := stmt || ' using (' || new_qual || ')'; end if;
      if new_check is not null then stmt := stmt || ' with check (' || new_check || ')'; end if;
      execute stmt;
    end if;
  end loop;
end $$;

-- 2. Split "write (ALL)" rules where a separate read rule exists, so reads run one rule.
do $$
declare
  p record;
  chk text;
  roles_sql text;
  ins_name text;
  upd_name text;
  del_name text;
begin
  for p in
    select pol.* from pg_policies pol
    where pol.schemaname = 'public' and pol.cmd = 'ALL' and pol.permissive = 'PERMISSIVE'
      and exists (
        select 1 from pg_policies s
        where s.schemaname = 'public' and s.tablename = pol.tablename
          and s.cmd = 'SELECT' and s.permissive = 'PERMISSIVE' and s.roles && pol.roles)
  loop
    chk := coalesce(p.with_check, p.qual);
    select string_agg(quote_ident(r), ', ') into roles_sql from unnest(p.roles) r;
    if p.policyname ~ '_write_' then
      ins_name := replace(p.policyname, '_write_', '_insert_');
      upd_name := replace(p.policyname, '_write_', '_update_');
      del_name := replace(p.policyname, '_write_', '_delete_');
    else
      ins_name := left(p.policyname, 55) || '_insert';
      upd_name := left(p.policyname, 55) || '_update';
      del_name := left(p.policyname, 55) || '_delete';
    end if;
    execute format('create policy %I on public.%I as permissive for insert to %s with check (%s)',
                   ins_name, p.tablename, roles_sql, chk);
    execute format('create policy %I on public.%I as permissive for update to %s using (%s) with check (%s)',
                   upd_name, p.tablename, roles_sql, p.qual, chk);
    execute format('create policy %I on public.%I as permissive for delete to %s using (%s)',
                   del_name, p.tablename, roles_sql, p.qual);
    execute format('drop policy %I on public.%I', p.policyname, p.tablename);
  end loop;
end $$;

-- 3. An index for every foreign key that has none.
do $$
declare
  r record;
begin
  for r in
    select t.relname, c.conkey,
           array_agg(quote_ident(a.attname) order by k.ord) as cols,
           array_agg(a.attname::text order by k.ord) as names
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
    join pg_namespace n on n.oid = t.relnamespace
    cross join lateral unnest(c.conkey) with ordinality k(attnum, ord)
    join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum
    where c.contype = 'f' and n.nspname = 'public'
      and not exists (
        select 1 from pg_index i
        where i.indrelid = c.conrelid
          and (string_to_array(i.indkey::text, ' ')::int2[])[1:cardinality(c.conkey)] @> c.conkey
          and (string_to_array(i.indkey::text, ' ')::int2[])[1:cardinality(c.conkey)] <@ c.conkey)
    group by t.relname, c.conname, c.conkey
  loop
    execute format('create index if not exists %I on public.%I (%s)',
                   left(r.relname || '_' || array_to_string(r.names, '_'), 59) || '_fkx',
                   r.relname, array_to_string(r.cols, ', '));
  end loop;
end $$;

-- 4. Indexes no query uses (search filters by public_point / public lat-lng and a cleaned-up city name;
--    the rest sit on tiny tables or columns nothing filters on).
drop index if exists public.locations_lat_lng_idx;
drop index if exists public.locations_location_point_idx;
drop index if exists public.locations_city_idx;
drop index if exists public.coupons_public_active_idx;
drop index if exists public.amenities_kind_position_idx;
drop index if exists public.platform_incidents_open_idx;
drop index if exists public.release_plans_platform_idx;
drop index if exists public.account_deletion_requests_status_created_idx;
drop index if exists public.user_preferences_professions_idx;
drop index if exists public.user_preferences_cities_idx;
