-- Ringing booking requests (December 2026).
--
-- A new booking request rings the host's phone (Android: a full-screen request over the lock screen;
-- iPhone: a time-sensitive alert with the request ring). Hosts can switch ringing off and set quiet
-- hours, during which a normal notification is sent instead. "Snooze" asks to be rung again in 10, 30
-- or 60 minutes; a request still unanswered 5 minutes after it came in rings once more.

create table public.host_ring_settings (
  user_id uuid primary key references public.profiles (id) on delete cascade,
  ring_enabled boolean not null default true,
  quiet_enabled boolean not null default true,
  quiet_start time not null default '22:00',
  quiet_end time not null default '08:00',
  timezone text not null default 'Asia/Kolkata' check (char_length(timezone) between 1 and 64),
  updated_at timestamptz not null default now()
);
comment on table public.host_ring_settings is 'Whether a host''s phone rings for new booking requests, and their quiet hours. Service role only; a missing row means the defaults.';
alter table public.host_ring_settings enable row level security;
revoke all on public.host_ring_settings from anon, authenticated;
create trigger host_ring_settings_set_updated_at before update on public.host_ring_settings
  for each row execute function public.set_updated_at();

-- Ring-agains (snooze and the 5-minute nudge) share the scheduled-message queue with host reminders.
alter table public.booking_scheduled_messages drop constraint if exists booking_scheduled_messages_kind_check;
alter table public.booking_scheduled_messages
  add constraint booking_scheduled_messages_kind_check check (kind in ('host_reminder', 'ring_again'));
