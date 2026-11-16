-- Module 3.4b: the gateway now logs cache = 'semantic' for semantic-cache hits. The temporary Postgres request log
-- (module 1.18, until ClickHouse fully replaces it) refused that value, so those rows were dropped by the log worker.
alter table public.requests drop constraint requests_cache_check;
alter table public.requests add constraint requests_cache_check check (cache in ('hit', 'miss', 'bypass', 'semantic'));
