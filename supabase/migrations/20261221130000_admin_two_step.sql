-- Admin two-step sign-in (December 2026 security review).
--
-- Admin powers live in two places: the API (/v1/admin, and admin overrides on shared routes) and the database's
-- own row rules (has_role(..., 'admin') lets the team read everyone's rows). Both now require a session that was
-- confirmed with an authenticator app (Supabase "aal2"), so a leaked admin password alone opens nothing.
--
-- One switch, on by default: platform_settings.admin_mfa_required. It is deliberately not editable from the admin
-- console (a stolen password must not be able to turn it off); only the automated tests' local database turns it
-- off, because their throwaway admins can't scan a QR code.

alter table public.platform_settings
  add column if not exists admin_mfa_required boolean not null default true;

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
      -- An app user's admin powers need a two-step session.
      and (
        _role <> 'admin'
        or coalesce(auth.role(), '') not in ('anon', 'authenticated')
        or coalesce(auth.jwt() ->> 'aal', '') = 'aal2'
        or not coalesce((select s.admin_mfa_required from public.platform_settings s where s.singleton), true)
      )
  );
$$;
