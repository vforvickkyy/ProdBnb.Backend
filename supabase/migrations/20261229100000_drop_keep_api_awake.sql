-- Measured on staging: with a visit every 4 minutes the first request after a quiet spell was as slow as
-- without it (still slow 51 seconds after a visit). It changed nothing, so it goes.
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule(jobid) from cron.job where jobname = 'prodbnb-keep-api-awake';
  end if;
end $$;

drop function if exists public.keep_api_awake();
