-- Module 3.4c: delete expired semantic-cache entries every day (stores already clean their own namespace; this catches
-- namespaces that are no longer used). pg_cron runs inside the database, so no extra worker is needed.
create extension if not exists pg_cron with schema pg_catalog;
select cron.schedule('semantic-cache-purge', '17 3 * * *', 'select public.semantic_cache_purge_expired()');
