-- Help & Support: FAQs everyone can read, and support chats between a signed-in person and the team.
--
--  * faq_categories / faq_articles: help articles for bookers, hosts or everyone, edited in the admin.
--  * faq_votes: "Was this helpful?" -- one vote per person (or per anonymous device) per article.
--  * support_topics: the reasons someone picks before starting a chat ("Payment problem"...), each
--    with its own priority, whether it needs a booking, and the articles to suggest first.
--  * support_tickets / support_messages: one chat per ticket (SUP-1001...). Messages are from the
--    customer, the team or the system (the automatic first reply); the team can add internal notes
--    the customer never sees.
--  * support_saved_replies: ready answers the team reuses.
--  * support_settings: hours, the automatic reply and the support email (one row).
--
-- Everything is read and written by the backend with the service role; RLS is on with no client
-- policies, except Realtime: a customer may listen to their own ticket's channel `support:<id>`,
-- and the support team to `support-team` (every ticket change and message, notes included).

-- FAQs ---------------------------------------------------------------------------------------------

create table public.faq_categories (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and char_length(slug) <= 80),
  title text not null check (char_length(title) between 1 and 80),
  description text check (description is null or char_length(description) <= 200),
  -- A symbol name the apps map to an icon ("calendar", "card", "home", "person", "shield", "help").
  icon text not null default 'help' check (char_length(icon) <= 40),
  audience text not null default 'all' check (audience in ('all', 'booker', 'host')),
  sort_order integer not null default 0,
  is_published boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.faq_articles (
  id uuid primary key default gen_random_uuid(),
  category_id uuid not null references public.faq_categories (id) on delete cascade,
  slug text not null unique check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and char_length(slug) <= 120),
  question text not null check (char_length(question) between 1 and 200),
  -- Plain text; a blank line starts a new paragraph.
  answer text not null check (char_length(answer) between 1 and 6000),
  -- An optional link shown under the answer ("Read the refund policy" -> /refund-policy).
  link_label text check (link_label is null or char_length(link_label) <= 60),
  link_url text check (link_url is null or char_length(link_url) <= 500),
  audience text not null default 'all' check (audience in ('all', 'booker', 'host')),
  is_popular boolean not null default false,
  sort_order integer not null default 0,
  is_published boolean not null default true,
  updated_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index faq_articles_category_idx on public.faq_articles (category_id, sort_order);

create table public.faq_votes (
  article_id uuid not null references public.faq_articles (id) on delete cascade,
  -- The user id when signed in, otherwise an id the app or browser keeps for itself.
  voter text not null check (char_length(voter) between 8 and 80),
  helpful boolean not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (article_id, voter)
);

-- Support ------------------------------------------------------------------------------------------

create table public.support_topics (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and char_length(slug) <= 80),
  title text not null check (char_length(title) between 1 and 80),
  description text check (description is null or char_length(description) <= 200),
  icon text not null default 'help' check (char_length(icon) <= 40),
  audience text not null default 'all' check (audience in ('all', 'booker', 'host')),
  -- 'required': pick a booking first; 'optional': may pick one; 'none': no booking step.
  booking text not null default 'none' check (booking in ('none', 'optional', 'required')),
  priority text not null default 'normal' check (priority in ('normal', 'urgent')),
  suggested_article_ids uuid[] not null default '{}',
  sort_order integer not null default 0,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create sequence public.support_ticket_number_seq start 1001;

create table public.support_tickets (
  id uuid primary key default gen_random_uuid(),
  ref text not null unique default ('SUP-' || nextval('public.support_ticket_number_seq')::text),
  user_id uuid not null references public.profiles (id) on delete cascade,
  -- Which side of the app they wrote from.
  audience text not null default 'booker' check (audience in ('booker', 'host')),
  topic_id uuid references public.support_topics (id) on delete set null,
  topic_title text not null check (char_length(topic_title) between 1 and 80),
  booking_id uuid references public.bookings (id) on delete set null,
  subject text not null check (char_length(subject) between 1 and 120),
  status text not null default 'open' check (status in ('open', 'waiting', 'resolved')),
  priority text not null default 'normal' check (priority in ('normal', 'urgent')),
  assigned_to uuid references public.profiles (id) on delete set null,
  source text not null default 'web' check (source in ('ios', 'android', 'web')),
  last_message_at timestamptz not null default now(),
  last_message_preview text not null default '' check (char_length(last_message_preview) <= 160),
  last_customer_message_at timestamptz,
  last_team_message_at timestamptz,
  customer_last_read_at timestamptz,
  team_last_read_at timestamptz,
  resolved_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index support_tickets_user_idx on public.support_tickets (user_id, last_message_at desc);
create index support_tickets_queue_idx on public.support_tickets (status, last_message_at desc);

create table public.support_messages (
  id uuid primary key default gen_random_uuid(),
  ticket_id uuid not null references public.support_tickets (id) on delete cascade,
  author text not null check (author in ('customer', 'team', 'system')),
  -- Null for the automatic reply, or once the person who wrote it is deleted.
  sender_id uuid references public.profiles (id) on delete set null,
  body text not null default '' check (char_length(body) <= 4000),
  -- [{ "key": "support/<user>/<id>", "content_type": "image/jpeg", "width": 1200, "height": 900 }]
  attachments jsonb not null default '[]'::jsonb check (jsonb_typeof(attachments) = 'array' and jsonb_array_length(attachments) <= 4),
  -- A note for the team only. Never returned to the customer, never sent on their channel.
  is_internal boolean not null default false,
  client_message_id text check (client_message_id is null or char_length(client_message_id) <= 80),
  created_at timestamptz not null default now(),
  check (char_length(body) > 0 or jsonb_array_length(attachments) > 0),
  check (not is_internal or author = 'team')
);
create index support_messages_ticket_idx on public.support_messages (ticket_id, created_at);
create unique index support_messages_client_id_idx on public.support_messages (ticket_id, client_message_id) where client_message_id is not null;

create table public.support_saved_replies (
  id uuid primary key default gen_random_uuid(),
  title text not null check (char_length(title) between 1 and 80),
  body text not null check (char_length(body) between 1 and 4000),
  created_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.support_settings (
  id boolean primary key default true check (id),
  hours_text text not null default 'Every day, 10am–7pm IST' check (char_length(hours_text) <= 120),
  reply_time_text text not null default 'We usually reply within a few hours' check (char_length(reply_time_text) <= 120),
  -- {ref} and {hours} are filled in.
  auto_reply text not null default 'Thanks for writing to us. Your chat number is {ref}. We usually reply within a few hours ({hours}). You''ll get a notification when we answer.'
    check (char_length(auto_reply) <= 1000),
  support_email text not null default 'support@heken.co' check (char_length(support_email) <= 200),
  chat_enabled boolean not null default true,
  updated_by uuid references public.profiles (id) on delete set null,
  updated_at timestamptz not null default now()
);
insert into public.support_settings (id) values (true);

alter table public.faq_categories enable row level security;
alter table public.faq_articles enable row level security;
alter table public.faq_votes enable row level security;
alter table public.support_topics enable row level security;
alter table public.support_tickets enable row level security;
alter table public.support_messages enable row level security;
alter table public.support_saved_replies enable row level security;
alter table public.support_settings enable row level security;
revoke all on public.faq_categories, public.faq_articles, public.faq_votes, public.support_topics, public.support_tickets,
  public.support_messages, public.support_saved_replies, public.support_settings from anon, authenticated;

-- Notifications: a reply from the team ----------------------------------------------------------

alter table public.notifications drop constraint notifications_type_check;
alter table public.notifications add constraint notifications_type_check check (
  type in (
    'booking_request_received',
    'booking_confirmed',
    'booking_declined',
    'booking_cancelled',
    'booking_updated',
    'payment_success',
    'payment_failed',
    'refund_processed',
    'new_message',
    'announcement',
    'support_reply'
  )
);

alter table public.notifications drop constraint notifications_entity_type_check;
alter table public.notifications add constraint notifications_entity_type_check check (
  entity_type in ('booking', 'conversation', 'announcement', 'support_ticket')
);

-- Realtime -----------------------------------------------------------------------------------------

create function public.is_support_team()
returns boolean
language sql
security definer
set search_path = public
stable
as $$
  select exists (
    select 1 from public.admin_team_members
    where user_id = auth.uid() and team_role in ('super_admin', 'support')
  );
$$;

create function public.can_access_support_topic(_topic text)
returns boolean
language plpgsql
security definer
set search_path = public
stable
as $$
declare
  _ticket_id uuid;
begin
  if _topic is null then
    return false;
  end if;
  if _topic = 'support-team' then
    return public.is_support_team();
  end if;
  if _topic !~ '^support:.+$' then
    return false;
  end if;
  begin
    _ticket_id := substring(_topic from 9)::uuid;   -- len('support:') = 8
  exception when others then
    return false;
  end;
  return exists (select 1 from public.support_tickets where id = _ticket_id and user_id = auth.uid())
    or public.is_support_team();
end;
$$;
grant execute on function public.is_support_team() to authenticated, service_role;
grant execute on function public.can_access_support_topic(text) to authenticated, service_role;

create policy "support_broadcast_select"
  on realtime.messages
  for select
  to authenticated
  using (
    realtime.messages.extension = 'broadcast'
    and public.can_access_support_topic(realtime.topic())
  );

-- A new message: the customer's channel gets it unless it's an internal note; the team gets all.
create function public.broadcast_support_message()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  _payload jsonb := jsonb_build_object(
    'id', new.id,
    'ticket_id', new.ticket_id,
    'author', new.author,
    'sender_id', new.sender_id,
    'body', new.body,
    'attachments', new.attachments,
    'is_internal', new.is_internal,
    'client_message_id', new.client_message_id,
    'created_at', new.created_at
  );
begin
  if not new.is_internal then
    perform realtime.send(_payload - 'is_internal', 'support.message', 'support:' || new.ticket_id::text, true);
  end if;
  perform realtime.send(_payload, 'support.message', 'support-team', true);
  return null;
end;
$$;

create trigger on_support_message_broadcast
  after insert on public.support_messages
  for each row execute function public.broadcast_support_message();

-- A ticket changed (status, assignee, new message): the team list refreshes, the customer sees the status.
create function public.broadcast_support_ticket()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  _payload jsonb := jsonb_build_object('id', new.id, 'ref', new.ref, 'status', new.status, 'priority', new.priority,
    'assigned_to', new.assigned_to, 'last_message_at', new.last_message_at, 'updated_at', new.updated_at);
begin
  perform realtime.send(_payload - 'assigned_to' - 'priority', 'support.ticket', 'support:' || new.id::text, true);
  perform realtime.send(_payload, 'support.ticket', 'support-team', true);
  return null;
end;
$$;

create trigger on_support_ticket_broadcast
  after insert or update on public.support_tickets
  for each row execute function public.broadcast_support_ticket();

-- Starting content (editable in the admin) --------------------------------------------------------

insert into public.faq_categories (slug, title, description, icon, audience, sort_order) values
  ('booking', 'Booking a location', 'Finding a place, requests and instant bookings', 'calendar', 'booker', 10),
  ('payments-refunds', 'Payments & refunds', 'Paying, receipts, cancellations and refunds', 'card', 'booker', 20),
  ('shoot-day', 'On the shoot day', 'Your pass, check-in, address and the host', 'camera', 'booker', 30),
  ('account', 'Your account', 'Signing in, your details, notifications', 'person', 'all', 40),
  ('hosting', 'Hosting your space', 'Listing, requests, prices and calendar', 'home', 'host', 50),
  ('payouts', 'Earnings & payouts', 'Bank details and getting paid', 'bank', 'host', 60),
  ('trust-safety', 'Trust & safety', 'Privacy, problems and reporting', 'shield', 'all', 70);

insert into public.faq_articles (category_id, slug, question, answer, link_label, link_url, audience, is_popular, sort_order)
select c.id, a.slug, a.question, a.answer, a.link_label, a.link_url, a.audience, a.is_popular, a.sort_order
from (values
  ('booking', 'how-booking-works', 'How does booking a location work?',
   E'Search for a place, pick a date and time, add a few details about your shoot (type of shoot, how many people on set) and pay.\n\nSome places can be booked instantly: your booking is confirmed as soon as the payment goes through. Others are requests: you pay to send the request, and the host accepts or declines it. If a host declines, what you paid is refunded.',
   null, null, 'booker', true, 10),
  ('booking', 'instant-vs-request', 'What is the difference between instant booking and a request?',
   E'Instant booking: the host has said yes in advance, so your booking is confirmed the moment you pay.\n\nRequest: the host checks your shoot details first. You pay when you send the request and we tell you as soon as the host answers. If they decline or don''t answer in time, you get your money back.',
   null, null, 'booker', false, 20),
  ('booking', 'price-on-request', 'Some places say "Price on request". What does that mean?',
   E'The host prices each shoot individually. Send a request with your date, time and shoot details; nothing is charged yet.\n\nThe host sends you a price. If it works for you, pay from the booking to confirm it.',
   null, null, 'booker', true, 30),
  ('booking', 'change-booking', 'Can I change the date or time of a booking?',
   E'Dates and times can''t be edited after booking yet. Message the host from the booking to agree a change, or cancel and book the new time.\n\nIf you need help, contact support and choose "Change or cancel a booking".',
   null, null, 'booker', false, 40),
  ('booking', 'hold-expired', 'My booking was cancelled before I paid. Why?',
   E'A booking holds the time slot for a short while so you can pay. If the payment isn''t completed in that time, the booking is cancelled automatically so others can book the slot. Nothing is charged. You can book again if the time is still free.',
   null, null, 'booker', false, 50),

  ('payments-refunds', 'payment-methods', 'How can I pay?',
   E'You can pay with UPI, cards, net banking and popular wallets through our secure payment partner. Your total, including taxes, is shown before you pay.',
   null, null, 'booker', false, 10),
  ('payments-refunds', 'payment-failed-money-deducted', 'My payment failed but money was deducted. What now?',
   E'Don''t worry: this usually means the bank is still confirming the payment. Open the booking after a few minutes; it often updates by itself.\n\nIf the booking still shows unpaid, the bank returns the money automatically, usually within a few working days. If it doesn''t, contact support with the booking and we''ll check it with our payment partner.',
   null, null, 'booker', true, 20),
  ('payments-refunds', 'cancel-and-refund', 'How do I cancel, and will I get a refund?',
   E'Open the booking and tap Cancel. What you get back depends on how close to the shoot you cancel; the amount is shown before you confirm.\n\nIf the host cancels, you always get a full refund.',
   'Read the cancellation & refund policy', '/refund-policy', 'booker', true, 30),
  ('payments-refunds', 'refund-timing', 'When will I get my refund?',
   E'Refunds go back to the way you paid. Once we send a refund you''ll get a notification, and banks usually take a few working days to show it. Each booking shows its refunds and credit notes.',
   'Read the cancellation & refund policy', '/refund-policy', 'booker', false, 40),
  ('payments-refunds', 'invoices-receipts', 'Where can I find my receipt or invoice?',
   E'Open the booking: the receipt is there as soon as you pay, and the tax invoice once the booking is confirmed. You can download both as PDFs. They are also emailed to you.',
   null, null, 'booker', false, 50),

  ('shoot-day', 'booking-pass', 'What is the booking pass?',
   E'Every confirmed booking has a pass with your booking code and a QR code. Show it to the host when you arrive; they scan it to check you in. You can find it on the booking and download it as a PDF.',
   null, null, 'booker', true, 10),
  ('shoot-day', 'exact-address', 'Why can''t I see the exact address?',
   E'To protect hosts, some places show only the area until your booking is confirmed. Once it''s confirmed, the full address and directions appear on the booking.',
   null, null, 'booker', false, 20),
  ('shoot-day', 'contact-host', 'How do I contact the host?',
   E'Open the booking and tap Message host. Keep all conversations in the app so we can help if anything goes wrong.',
   null, null, 'booker', false, 30),
  ('shoot-day', 'problem-at-location', 'There is a problem at the location. What should I do?',
   E'First message the host from the booking. If the space is very different from the listing or you can''t get in, contact support straight away and choose "Problem at the location", with photos if you can. We''ll help as quickly as possible.',
   null, null, 'booker', true, 40),

  ('account', 'sign-in', 'How do I sign in?',
   E'You can sign in with your email, your mobile number (we send a code), Google or Apple. Use the same method each time to reach the same account.',
   null, null, 'all', false, 10),
  ('account', 'notifications', 'How do I control notifications and text messages?',
   E'Go to Profile > Notifications. You can choose which push notifications you get and switch optional text messages on or off. Important messages about your bookings and payments are always sent.',
   null, null, 'all', false, 20),
  ('account', 'delete-account', 'How do I delete my account?',
   E'Go to Profile > Account > Delete account. We''ll confirm the request and remove your data, except what we must keep by law (such as invoices).',
   null, null, 'all', false, 30),

  ('hosting', 'list-your-space', 'How do I list my space?',
   E'Switch to hosting and add your place: photos, details, prices and the times it''s available. When you submit it, our team reviews it, usually within a couple of days, and lets you know when it''s live.\n\nWant help? Ask for a callback from the hosting guide and our team will call you.',
   null, null, 'host', true, 10),
  ('hosting', 'accept-requests', 'How do I accept or decline a booking request?',
   E'You get a notification for every request (it rings until you answer, if you turn that on). Open it and tap Accept or Decline. The booker has already paid, so answer quickly; we remind you if a request is waiting.',
   null, null, 'host', true, 20),
  ('hosting', 'instant-booking', 'Should I turn on instant booking?',
   E'With instant booking, bookers can confirm without waiting for you, so you get more bookings. Keep your calendar up to date and block the times you aren''t available.',
   null, null, 'host', false, 30),
  ('hosting', 'check-in-guests', 'How do I check a booker in?',
   E'On the shoot day, open the booking and tap Check in, then scan the QR code on the booker''s pass. You can also enter their booking code by hand.',
   null, null, 'host', false, 40),
  ('hosting', 'listing-rejected', 'My listing was not approved. What now?',
   E'You''ll see the reason on the listing. Make the changes and submit it again. If you''re not sure what to change, contact support and choose "Listing review".',
   null, null, 'host', false, 50),

  ('payouts', 'bank-details', 'How do I add my bank details?',
   E'Go to Earnings > Payout details and add your bank account. We check the account before the first payout.',
   null, null, 'host', true, 10),
  ('payouts', 'when-paid', 'When do I get paid?',
   E'Payouts are sent to your bank account after the shoot is completed. Each payout shows in Earnings with the bookings it covers.',
   'Read the host terms', '/host-terms', 'host', true, 20),

  ('trust-safety', 'privacy', 'Who can see my phone number and address?',
   E'Bookers see a place''s exact address only after their booking is confirmed. Contact details are shared only between the booker and host of a confirmed booking, and never after it''s cancelled.',
   'Read the privacy policy', '/privacy', 'all', false, 10),
  ('trust-safety', 'report-problem', 'How do I report a problem or a person?',
   E'Contact support and choose the reason that fits best. Tell us what happened and add screenshots if you can. Everything you send is private between you and our team.',
   null, null, 'all', false, 20)
) as a(category_slug, slug, question, answer, link_label, link_url, audience, is_popular, sort_order)
join public.faq_categories c on c.slug = a.category_slug;

insert into public.support_topics (slug, title, description, icon, audience, booking, priority, sort_order, suggested_article_ids) values
  ('location-problem', 'Problem at the location', 'Can''t get in, or it''s not as listed', 'exclamation', 'booker', 'required', 'urgent', 10,
    array(select id from public.faq_articles where slug in ('problem-at-location', 'contact-host'))),
  ('payment', 'Payment problem', 'Failed payment, money deducted, charges', 'card', 'booker', 'optional', 'normal', 20,
    array(select id from public.faq_articles where slug in ('payment-failed-money-deducted', 'payment-methods'))),
  ('refund', 'Refund', 'Where is my refund, or asking for one', 'refund', 'booker', 'required', 'normal', 30,
    array(select id from public.faq_articles where slug in ('refund-timing', 'cancel-and-refund'))),
  ('change-cancel', 'Change or cancel a booking', 'Date, time or cancelling', 'calendar', 'booker', 'required', 'normal', 40,
    array(select id from public.faq_articles where slug in ('change-booking', 'cancel-and-refund'))),
  ('booking-help', 'Help with a booking', 'Requests, prices, the pass', 'ticket', 'booker', 'optional', 'normal', 50,
    array(select id from public.faq_articles where slug in ('instant-vs-request', 'price-on-request', 'booking-pass'))),
  ('booker-issue', 'A problem with a booker', 'Damage, behaviour, no-show', 'exclamation', 'host', 'required', 'urgent', 10,
    array(select id from public.faq_articles where slug in ('report-problem'))),
  ('payouts', 'Payouts', 'Missing or wrong payout, bank details', 'bank', 'host', 'none', 'normal', 20,
    array(select id from public.faq_articles where slug in ('when-paid', 'bank-details'))),
  ('listing-review', 'Listing review', 'Approval, changes, going live', 'home', 'host', 'none', 'normal', 30,
    array(select id from public.faq_articles where slug in ('listing-rejected', 'list-your-space'))),
  ('host-booking', 'Help with a booking', 'Requests, check-in, cancelling', 'ticket', 'host', 'optional', 'normal', 40,
    array(select id from public.faq_articles where slug in ('accept-requests', 'check-in-guests'))),
  ('account', 'Account & sign-in', 'Signing in, your details, deleting', 'person', 'all', 'none', 'normal', 80,
    array(select id from public.faq_articles where slug in ('sign-in', 'delete-account'))),
  ('other', 'Something else', 'Anything we haven''t listed', 'help', 'all', 'optional', 'normal', 90, '{}');

