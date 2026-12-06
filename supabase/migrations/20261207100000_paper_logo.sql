-- The logo printed at the top of booking passes, booking sheets, receipts, tax invoices and credit
-- notes. Chosen in the admin under Payments -> Invoice template:
--   brand  : the built-in brand wordmark (default)
--   custom : an image the team uploaded (PNG or JPEG, kept here as base64, at most ~1 MB)
--   none   : no logo; the company name is printed as text, as before
alter table public.invoice_settings
  add column if not exists logo_mode text not null default 'brand',
  add column if not exists logo_image text,
  add column if not exists logo_mime text,
  add column if not exists logo_updated_at timestamptz;

alter table public.invoice_settings drop constraint if exists invoice_settings_logo_mode_check;
alter table public.invoice_settings add constraint invoice_settings_logo_mode_check
  check (logo_mode in ('brand', 'custom', 'none'));
alter table public.invoice_settings drop constraint if exists invoice_settings_logo_mime_check;
alter table public.invoice_settings add constraint invoice_settings_logo_mime_check
  check (logo_mime is null or logo_mime in ('image/png', 'image/jpeg'));
alter table public.invoice_settings drop constraint if exists invoice_settings_logo_custom_check;
alter table public.invoice_settings add constraint invoice_settings_logo_custom_check
  check (logo_mode <> 'custom' or (logo_image is not null and logo_mime is not null));
