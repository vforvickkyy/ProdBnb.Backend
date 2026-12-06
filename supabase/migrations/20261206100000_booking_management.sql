-- Booking management (December 2026).
--
-- 1. Booking codes. Every booking gets a running number (booking_number: 1, 2, 3 ...) that only the
--    team sees, and a public code such as HKB-7Q4M9KX that everyone else sees. The code is the number
--    scrambled with a secret key (a 4-round Feistel cipher over 30 or 40 bits), written in Crockford
--    base32 (no I, L, O or U, so it reads aloud cleanly) plus one check character. Two bookings made
--    one after the other get unrelated codes, so a code never tells anyone how many bookings exist.
--    The key is made here, inside the database, and kept in Vault: it never appears in code or chat.
-- 2. Document numbering. Invoices, receipts and credit notes each have a series (pattern, prefix and
--    when the counter starts again). Numbers stay sequential, as GST requires.
-- 3. Receipts (issued when money arrives) and credit notes (issued when a refund on an invoiced
--    booking goes through), alongside the existing tax invoices (now issued once a booking is both
--    confirmed and paid).
-- 4. Booking pass and check-in: a random pass token per booking (the QR link), check-in and
--    completion details, and one activity log per booking (who did what, and how).
-- 5. Messages sent: emails and texts are labelled with their booking, who they were for and who sent
--    them, so one timeline can show everything. Host reminders (2 h and 12 h after a request) are
--    stored as scheduled messages the team can send now or cancel.

-- ============================================================================
-- 1. Booking codes
-- ============================================================================

alter table public.platform_settings
  add column booking_code_prefix text not null default 'HKB'
    check (booking_code_prefix ~ '^[A-Z]{1,6}$'),
  add column booking_code_length integer not null default 6
    check (booking_code_length in (6, 8));

do $$
begin
  if not exists (select 1 from vault.secrets where name = 'prodbnb_booking_code_key') then
    perform vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'prodbnb_booking_code_key',
      'Scrambles booking numbers into booking codes. Never change it: existing codes would no longer match.');
  end if;
end $$;

create sequence public.booking_number_seq;

alter table public.bookings
  add column booking_number bigint,
  add column booking_code text,
  add column pass_token text;

/**
 * The code for booking number _n, without the prefix: _len characters plus a check character.
 * Deterministic for a given key; different numbers always give different codes (a Feistel network
 * is a permutation). Service role only.
 */
create function public.booking_code_for(_n bigint, _len integer) returns text
language plpgsql
security definer
set search_path = ''
stable
as $$
declare
  _alphabet constant text := '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  _key bytea;
  _bits integer := _len * 5;
  _half integer := _bits / 2;
  _mask bigint := (1::bigint << _half) - 1;
  _l bigint;
  _r bigint;
  _f bigint;
  _t bigint;
  _v bigint;
  _out text := '';
  _sum integer := 0;
  _i integer;
  _d integer;
begin
  if _len not in (6, 8) then
    raise exception 'Booking code length must be 6 or 8';
  end if;
  if _n < 0 or _n >= (1::bigint << _bits) then
    raise exception 'Booking number % does not fit in a % character code', _n, _len;
  end if;
  select decode(decrypted_secret, 'hex') into _key from vault.decrypted_secrets where name = 'prodbnb_booking_code_key';
  if _key is null then
    raise exception 'The booking code key is missing from Vault';
  end if;

  _l := _n >> _half;
  _r := _n & _mask;
  for _i in 1..4 loop
    _f := ('x' || encode(substring(extensions.hmac(convert_to(_i::text || ':' || _r::text, 'UTF8'), _key, 'sha256') from 1 for 7), 'hex'))::bit(56)::bigint & _mask;
    _t := _r;
    _r := _l # _f;
    _l := _t;
  end loop;
  _v := (_l << _half) | _r;

  for _i in reverse (_len - 1)..0 loop
    _d := ((_v >> (_i * 5)) & 31)::integer;
    _out := _out || substr(_alphabet, _d + 1, 1);
  end loop;
  -- Check character: odd weights 1, 3, 5 ... so any single wrong character is caught.
  for _i in 1.._len loop
    _sum := _sum + (strpos(_alphabet, substr(_out, _i, 1)) - 1) * (2 * _i - 1);
  end loop;
  return _out || substr(_alphabet, (_sum % 32) + 1, 1);
end;
$$;
revoke all on function public.booking_code_for(bigint, integer) from public, anon, authenticated;
grant execute on function public.booking_code_for(bigint, integer) to service_role;

create function public.set_booking_code()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  _prefix text;
  _len integer;
begin
  if new.booking_number is null then
    new.booking_number := nextval('public.booking_number_seq');
  end if;
  if new.booking_code is null then
    select booking_code_prefix, booking_code_length into _prefix, _len from public.platform_settings where singleton;
    _prefix := coalesce(_prefix, 'HKB');
    _len := coalesce(_len, 6);
    -- Over a billion bookings in 6 characters; past that, codes simply become 8 characters long.
    if _len = 6 and new.booking_number >= (1::bigint << 30) then
      _len := 8;
    end if;
    new.booking_code := _prefix || '-' || public.booking_code_for(new.booking_number, _len);
  end if;
  if new.pass_token is null then
    new.pass_token := translate(encode(extensions.gen_random_bytes(15), 'base64'), '+/', '-_');
  end if;
  return new;
end;
$$;

-- Existing bookings: numbered in the order they were made.
do $$
declare
  _b record;
begin
  for _b in select id from public.bookings where booking_number is null order by created_at, id loop
    update public.bookings
       set booking_number = nextval('public.booking_number_seq')
     where id = _b.id;
  end loop;
end $$;
update public.bookings
   set booking_code = coalesce((select booking_code_prefix from public.platform_settings where singleton), 'HKB')
                      || '-' || public.booking_code_for(booking_number, 6),
       pass_token = translate(encode(extensions.gen_random_bytes(15), 'base64'), '+/', '-_')
 where booking_code is null;

create trigger bookings_set_booking_code before insert on public.bookings
  for each row execute function public.set_booking_code();

alter table public.bookings
  alter column booking_number set not null,
  alter column booking_code set not null,
  alter column pass_token set not null,
  add constraint bookings_booking_number_key unique (booking_number),
  add constraint bookings_booking_code_key unique (booking_code),
  add constraint bookings_booking_code_format check (booking_code ~ '^[A-Z]{1,6}-[0-9A-Z]{7,9}$');
-- Search by the code without its prefix ("7Q4M9KX"), whatever the prefix was when it was issued.
create index bookings_code_core_idx on public.bookings ((split_part(booking_code, '-', 2)));

-- Nobody but the service role writes these three; the API never accepts them from a client.
create function public.keep_booking_code()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.booking_number := old.booking_number;
  new.booking_code := old.booking_code;
  if current_user not in ('postgres', 'service_role', 'supabase_admin') then
    new.pass_token := old.pass_token;
  end if;
  return new;
end;
$$;
create trigger bookings_keep_booking_code before update on public.bookings
  for each row execute function public.keep_booking_code();

-- ============================================================================
-- 2. Document numbering
-- ============================================================================

create table public.document_series (
  kind text primary key check (kind in ('invoice', 'receipt', 'credit_note')),
  prefix text not null check (prefix ~ '^[A-Z0-9]{1,6}$'),
  pattern text not null check (char_length(pattern) between 5 and 40 and pattern like '%{SEQ%'),
  reset text not null default 'financial_year' check (reset in ('financial_year', 'calendar_year', 'never')),
  updated_by uuid references public.profiles (id) on delete set null,
  updated_at timestamptz not null default now()
);

create table public.document_counters (
  kind text not null references public.document_series (kind) on delete cascade,
  period text not null check (char_length(period) between 1 and 10),
  last_number integer not null default 0,
  primary key (kind, period)
);

insert into public.document_series (kind, prefix, pattern, reset)
select 'invoice', coalesce((select number_prefix from public.invoice_settings where singleton), 'INV'), '{PREFIX}/{FY}/{SEQ:4}', 'financial_year';
insert into public.document_series (kind, prefix, pattern, reset) values
  ('receipt', 'RCPT', '{PREFIX}/{FY}/{SEQ:4}', 'financial_year'),
  ('credit_note', 'CN', '{PREFIX}/{FY}/{SEQ:4}', 'financial_year');
-- Invoice numbers carry on from where they were.
insert into public.document_counters (kind, period, last_number)
select 'invoice', fy, last_number from public.invoice_counters;

/** The next number in a series for a period (a financial year, a year, or 'all'), atomically. */
create function public.next_document_number(_kind text, _period text) returns integer
language sql
security definer
set search_path = ''
as $$
  insert into public.document_counters (kind, period, last_number) values (_kind, _period, 1)
  on conflict (kind, period) do update set last_number = public.document_counters.last_number + 1
  returning last_number;
$$;
revoke all on function public.next_document_number(text, text) from public, anon, authenticated;
grant execute on function public.next_document_number(text, text) to service_role;

alter table public.document_series enable row level security;
alter table public.document_counters enable row level security;
create trigger document_series_set_updated_at before update on public.document_series
  for each row execute function public.set_updated_at();

-- Invoices: issued when a booking is confirmed and paid, which may be at either moment.
alter table public.invoices alter column number type text;
alter table public.invoices drop constraint if exists invoices_number_check;
alter table public.invoices add constraint invoices_number_check check (char_length(number) <= 16);
alter table public.invoices add column period text;
update public.invoices set period = fy where period is null;

-- ============================================================================
-- 3. Receipts and credit notes
-- ============================================================================

create table public.receipts (
  id uuid primary key default gen_random_uuid(),
  number text not null unique check (char_length(number) <= 30),
  period text not null,
  sequence integer not null,
  payment_id uuid not null unique references public.payments (id),
  booking_id uuid not null references public.bookings (id),
  user_id uuid references public.profiles (id) on delete set null,
  issued_at timestamptz not null default now(),
  amount_minor_units integer not null check (amount_minor_units >= 0),
  currency text not null default 'INR',
  method text,
  seller jsonb not null,
  received_from jsonb not null,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index receipts_booking_idx on public.receipts (booking_id);
create index receipts_user_idx on public.receipts (user_id, issued_at desc);

create table public.credit_notes (
  id uuid primary key default gen_random_uuid(),
  number text not null unique check (char_length(number) <= 16),
  period text not null,
  sequence integer not null,
  invoice_id uuid not null references public.invoices (id),
  booking_id uuid not null references public.bookings (id),
  refund_id uuid unique references public.payment_refunds (id),
  user_id uuid references public.profiles (id) on delete set null,
  issued_at timestamptz not null default now(),
  amount_minor_units integer not null check (amount_minor_units > 0),
  taxable_minor_units integer not null default 0,
  tax_minor_units integer not null default 0,
  currency text not null default 'INR',
  reason text check (reason is null or char_length(reason) <= 500),
  seller jsonb not null,
  billed_to jsonb not null,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index credit_notes_booking_idx on public.credit_notes (booking_id);
create index credit_notes_user_idx on public.credit_notes (user_id, issued_at desc);

alter table public.receipts enable row level security;
alter table public.credit_notes enable row level security;
comment on table public.receipts is 'One numbered receipt per successful payment. Service role only; the API serves bookers their own.';
comment on table public.credit_notes is 'Credit notes against tax invoices, one per refund. Service role only.';

-- ============================================================================
-- 4. Booking pass, check-in, completion and the booking activity log
-- ============================================================================

alter table public.bookings
  add column checked_in_at timestamptz,
  add column checked_in_by uuid references public.profiles (id) on delete set null,
  add column check_in_method text check (check_in_method is null or check_in_method in ('qr', 'code', 'manual')),
  add column completed_at timestamptz,
  add column completed_by uuid references public.profiles (id) on delete set null,
  add column cancelled_by_role text check (cancelled_by_role is null or cancelled_by_role in ('booker', 'host', 'admin', 'system'));

update public.bookings b
   set cancelled_by_role = case
     when b.cancelled_by is null then 'system'
     when b.cancelled_by = b.booker_id then 'booker'
     when exists (select 1 from public.locations l where l.id = b.location_id and l.host_id = b.cancelled_by) then 'host'
     else 'admin' end
 where b.status = 'cancelled' and b.cancelled_by_role is null;

create table public.booking_events (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references public.bookings (id) on delete cascade,
  kind text not null check (char_length(kind) between 1 and 60),
  actor_id uuid references public.profiles (id) on delete set null,
  actor_role text not null check (actor_role in ('booker', 'host', 'admin', 'system')),
  note text check (note is null or char_length(note) <= 1000),
  data jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index booking_events_booking_idx on public.booking_events (booking_id, created_at desc);
alter table public.booking_events enable row level security;
comment on table public.booking_events is 'What happened to a booking, by whom and how (check-in, completion, admin sends, cancellations). Service role only.';

-- ============================================================================
-- 5. Messages sent, labelled; scheduled host reminders
-- ============================================================================

alter table public.email_outbox
  add column booking_id uuid references public.bookings (id) on delete set null,
  add column audience text check (audience is null or audience in ('booker', 'host', 'team', 'other')),
  add column triggered_by uuid references public.profiles (id) on delete set null,
  add column opened_at timestamptz;
alter table public.sms_outbox
  add column booking_id uuid references public.bookings (id) on delete set null,
  add column audience text check (audience is null or audience in ('booker', 'host', 'team', 'other')),
  add column triggered_by uuid references public.profiles (id) on delete set null;
alter table public.notifications
  add column triggered_by uuid references public.profiles (id) on delete set null;

update public.email_outbox e set booking_id = (e.data ->> 'bookingId')::uuid
 where e.booking_id is null and e.data ? 'bookingId'
   and (e.data ->> 'bookingId') ~ '^[0-9a-f-]{36}$'
   and exists (select 1 from public.bookings b where b.id = (e.data ->> 'bookingId')::uuid);
update public.sms_outbox s set booking_id = (s.data ->> 'bookingId')::uuid
 where s.booking_id is null and s.data ? 'bookingId'
   and (s.data ->> 'bookingId') ~ '^[0-9a-f-]{36}$'
   and exists (select 1 from public.bookings b where b.id = (s.data ->> 'bookingId')::uuid);
update public.email_outbox e set audience = case
    when b.booker_id = e.user_id then 'booker'
    when l.host_id = e.user_id then 'host' else 'other' end
  from public.bookings b join public.locations l on l.id = b.location_id
 where e.booking_id = b.id and e.audience is null;
update public.sms_outbox s set audience = case
    when b.booker_id = s.user_id then 'booker'
    when l.host_id = s.user_id then 'host' else 'other' end
  from public.bookings b join public.locations l on l.id = b.location_id
 where s.booking_id = b.id and s.audience is null;

create index email_outbox_booking_idx on public.email_outbox (booking_id, created_at desc) where booking_id is not null;
create index sms_outbox_booking_idx on public.sms_outbox (booking_id, created_at desc) where booking_id is not null;
create index if not exists email_outbox_user_idx on public.email_outbox (user_id, created_at desc);
create index if not exists sms_outbox_user_idx on public.sms_outbox (user_id, created_at desc);

create table public.booking_scheduled_messages (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references public.bookings (id) on delete cascade,
  kind text not null check (kind in ('host_reminder')),
  step integer not null default 1,
  recipient_id uuid references public.profiles (id) on delete set null,
  send_at timestamptz not null,
  status text not null default 'scheduled' check (status in ('scheduled', 'sent', 'cancelled', 'skipped')),
  sent_at timestamptz,
  cancelled_at timestamptz,
  cancelled_by uuid references public.profiles (id) on delete set null,
  note text check (note is null or char_length(note) <= 300),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (booking_id, kind, step)
);
create index booking_scheduled_due_idx on public.booking_scheduled_messages (send_at) where status = 'scheduled';
alter table public.booking_scheduled_messages enable row level security;
create trigger booking_scheduled_messages_set_updated_at before update on public.booking_scheduled_messages
  for each row execute function public.set_updated_at();

-- ============================================================================
-- Audit vocabulary
-- ============================================================================

do $$
declare
  _def text;
begin
  select pg_get_constraintdef(oid) into _def from pg_constraint where conname = 'admin_audit_log_action_check';
  alter table public.admin_audit_log drop constraint admin_audit_log_action_check;
  execute 'alter table public.admin_audit_log add constraint admin_audit_log_action_check check (action in ('
    || (select string_agg(quote_literal(a), ', ') from (
          select unnest(regexp_matches(_def, '''([A-Z_]+)''', 'g')) as a
          union select unnest(array[
            'ADMIN_UPDATED_NUMBERING', 'ADMIN_SENT_BOOKING_MESSAGE', 'ADMIN_CANCELLED_SCHEDULED_MESSAGE',
            'ADMIN_CHECKED_IN_BOOKING', 'ADMIN_ISSUED_DOCUMENT'])
        ) actions)
    || '))';

  select pg_get_constraintdef(oid) into _def from pg_constraint where conname = 'admin_audit_log_target_type_check';
  alter table public.admin_audit_log drop constraint admin_audit_log_target_type_check;
  execute 'alter table public.admin_audit_log add constraint admin_audit_log_target_type_check check (target_type in ('
    || (select string_agg(quote_literal(a), ', ') from (
          select unnest(regexp_matches(_def, '''([a-z_]+)''', 'g')) as a
          union select unnest(array['document_series', 'receipt', 'credit_note'])
        ) types)
    || '))';
end $$;

-- ============================================================================
-- Texts for the new messages (wording editable under Messaging -> SMS texts & DLT)
-- ============================================================================

insert into public.sms_templates (key, name, audience, category, sort_order, body) values
  ('host_request_reminder', 'Reminder to answer a request (host)', 'host', 'transactional', 125,
   'Reminder: {booker} is waiting for your answer on request {ref} for {place}, {when}. Accept or decline on {site} or the app. - {brand}'),
  ('booking_details', 'Booking details (sent by the team)', 'booker', 'transactional', 95,
   'Your booking {ref}: {place}, {when}. Your pass and details are on {site} and in the app. - {brand}'),
  ('host_booking_details', 'Booking details (host, sent by the team)', 'host', 'transactional', 128,
   'Booking {ref} at {place}: {when}, crew of {crew}, booked by {booker}. Details on {site} or the app. - {brand}')
on conflict (key) do nothing;
