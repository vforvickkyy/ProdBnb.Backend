-- Security hardening from the December 2026 review. Nothing a signed-in person legitimately does changes.
--
-- 1. Payments: hosts could read the raw payment-gateway payload of bookings on their listings (it may hold the
--    booker's phone or email). The column is hidden from app users; the API never returned it anyway.
-- 2. has_role(user, role) answered for ANY user, so anyone could check whether a host is on the team. It now
--    only answers about the caller (every security rule asks exactly that); the server keeps full answers.
-- 3. Profile photos: anyone could LIST the avatars folder and collect every user id. Reading the listing is now
--    limited to your own folder (the app's "replace my photo" needs that); public photo links are unaffected.
-- 4. App users no longer hold table rights they never use: anonymous visitors can't write to any table, and
--    nobody but the server can empty a table (TRUNCATE skips row rules), add triggers or references.

-- 1.
-- (A column can't be hidden while the whole table is granted, so the table grant becomes a column list.)
do $$
declare
  t text;
  cols text;
begin
  foreach t in array array['payments', 'payment_refunds'] loop
    select string_agg(quote_ident(column_name), ', ' order by ordinal_position) into cols
    from information_schema.columns
    where table_schema = 'public' and table_name = t and column_name <> 'provider_raw';
    execute format('revoke select on public.%I from anon, authenticated', t);
    execute format('grant select (%s) on public.%I to authenticated', cols, t);
  end loop;
end $$;

-- 2.
create or replace function public.has_role(_user_id uuid, _role text)
returns boolean
language sql
stable
security definer
set search_path to 'public'
as $$
  select exists (
    select 1
    from public.user_roles
    where user_id = _user_id
      and role = _role
      -- App users (signed in or not) may only ask about themselves; the server (service role) and direct
      -- database sessions, which carry no app role, may ask about anyone. (current_user can't be used here:
      -- inside a SECURITY DEFINER function it is always the owner.)
      and (
        _user_id = auth.uid()
        or coalesce(auth.role(), '') not in ('anon', 'authenticated')
      )
  );
$$;

-- 3.
drop policy if exists avatars_public_read on storage.objects;
create policy avatars_read_own on storage.objects
  for select to authenticated
  using (bucket_id = 'avatars' and (storage.foldername(name))[1] = (select auth.uid())::text);

-- 4.
do $$
declare
  t record;
begin
  for t in select tablename from pg_tables where schemaname = 'public' loop
    execute format('revoke truncate, trigger, references on public.%I from anon, authenticated', t.tablename);
    execute format('revoke insert, update, delete on public.%I from anon', t.tablename);
  end loop;
end $$;

alter default privileges in schema public revoke truncate, trigger, references on tables from anon, authenticated;
alter default privileges in schema public revoke insert, update, delete on tables from anon;
