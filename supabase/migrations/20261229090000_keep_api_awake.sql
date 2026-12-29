-- The API runs on servers that go to sleep after a few quiet minutes, and the next visitor then waits
-- for one to start. A light visit every 4 minutes keeps one awake. It calls /health/ready on the same
-- API the background jobs use, and stops with them (background_jobs_config.enabled).
create or replace function public.keep_api_awake()
returns boolean
language plpgsql
security definer
set search_path to ''
as $$
declare
  _base text;
begin
  select substring(dispatch_url from '^https://[^/]+') into _base
    from public.background_jobs_config where singleton and enabled;
  if _base is null or not exists (select 1 from pg_extension where extname = 'pg_net') then
    return false;
  end if;
  execute 'select net.http_get(url := $1, timeout_milliseconds := 20000)' using _base || '/health/ready';
  return true;
end $$;

revoke all on function public.keep_api_awake() from public, anon, authenticated;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule('prodbnb-keep-api-awake', '*/4 * * * *', 'select public.keep_api_awake()');
    -- Every run is logged; keep three days of it.
    perform cron.schedule('prodbnb-prune-cron-log', '43 3 * * *',
      $cron$delete from cron.job_run_details where end_time < now() - interval '3 days'$cron$);
  end if;
end $$;
