-- What the Discover ranking needs to know about each published listing, in one query: who hosts it, how many
-- photos it has, and how much demand it saw in the last 90 days. Read by the backend only.
create or replace function public.discover_signals()
returns table (location_id uuid, host_id uuid, instant boolean, photos integer, bookings_90d integer, chats_90d integer)
language sql
stable
set search_path = ''
as $$
  select l.id, l.host_id, l.instant_booking_enabled,
    (select count(*)::int from public.location_media m where m.location_id = l.id),
    (select count(*)::int from public.bookings b
      where b.location_id = l.id and b.created_at > now() - interval '90 days'
        and exists (select 1 from public.payments p where p.booking_id = b.id and p.status = 'success')),
    (select count(*)::int from public.conversations c where c.location_id = l.id and c.created_at > now() - interval '90 days')
  from public.locations l
  where l.status = 'published';
$$;

revoke all on function public.discover_signals() from public, anon, authenticated;
grant execute on function public.discover_signals() to service_role;
