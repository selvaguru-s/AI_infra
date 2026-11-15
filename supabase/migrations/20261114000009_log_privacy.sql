-- Module 2.3: per-org privacy switch for the request log and configurable retention.
-- store_bodies = false (default): only metadata is logged. true: prompt and response bodies are logged too (needed for the
-- detail drawer and, later, evals/replay). retention_days already exists (default 30); here owners/admins may change both.
alter table public.orgs add column store_bodies boolean not null default false;
alter table public.orgs add constraint orgs_retention_days_range check (retention_days between 1 and 365);
grant update (store_bodies, retention_days) on public.orgs to authenticated;   -- the orgs_update policy still limits this to owner/admin
