-- Sign-in methods (admin: Settings -> Sign-in methods). Which ways to log in the website and apps
-- offer. The providers themselves (Google, Apple keys, SMS, code length) are configured in
-- Supabase Auth; these switches only decide which buttons people see.
--
-- email_code_length is learned from the codes Supabase actually issues (the send-email hook
-- records it), so the website and apps always show the right number of boxes.

alter table public.site_settings
  add column auth_methods jsonb not null default
    '{"email_password": true, "email_code": true, "phone": true, "google": false, "apple": false}'::jsonb,
  add column email_code_length smallint not null default 6 check (email_code_length between 6 and 10);

comment on column public.site_settings.auth_methods is
  'Sign-in buttons shown by the website and apps: email_password, email_code, phone, google, apple.';
comment on column public.site_settings.email_code_length is
  'Digits in an email sign-in code; updated automatically from the codes Supabase sends.';
