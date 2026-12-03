-- PostHog product analytics, managed from the admin console (Website -> Analytics).
--
-- Stored like the other website integrations: the project key (phc_...) is public by design -- every
-- visitor's browser and every app install receives it -- so it lives in `config`. The optional
-- personal API key (phx_...) is a real secret and goes to Supabase Vault through
-- site_integration_save; only this backend can read it back.

alter table public.site_integrations drop constraint if exists site_integrations_provider_check;
alter table public.site_integrations
  add constraint site_integrations_provider_check check (provider in ('google_maps', 'vercel', 'posthog'));

create or replace function public.site_integration_save(
  _provider text,
  _config jsonb,
  _secret text,
  _actor_id uuid
) returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  _row public.site_integrations;
  _secret_id uuid;
  _name text := 'site_integration_' || _provider;
begin
  if _provider not in ('google_maps', 'vercel', 'posthog') then
    raise exception 'invalid_provider';
  end if;

  select * into _row from public.site_integrations where provider = _provider for update;
  _secret_id := _row.secret_id;

  if _secret is not null then
    if _secret_id is null then
      select id into _secret_id from vault.secrets where name = _name;
    end if;
    if _secret_id is null then
      _secret_id := vault.create_secret(_secret, _name, 'Website integration credential');
    else
      perform vault.update_secret(_secret_id, _secret, _name, 'Website integration credential');
    end if;
  end if;

  if _row.id is null then
    insert into public.site_integrations (provider, config, secret_id, connected_by)
    values (_provider, coalesce(_config, '{}'::jsonb), _secret_id, _actor_id)
    returning * into _row;
  else
    update public.site_integrations
    set config = coalesce(_config, config),
        secret_id = _secret_id,
        enabled = true,
        connected_by = _actor_id,
        last_tested_at = null,
        last_test_ok = null,
        last_test_error = null
    where id = _row.id
    returning * into _row;
  end if;

  return _row.id;
end $$;

revoke all on function public.site_integration_save(text, jsonb, text, uuid) from public, anon, authenticated;
