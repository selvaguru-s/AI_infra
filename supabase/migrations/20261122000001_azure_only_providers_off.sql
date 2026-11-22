-- Azure-only pivot, module Z0 (plan: docs/plans/2026-11-22-azure-only.md).
--   * Every provider except Azure is switched OFF in public.providers. Nothing is deleted: the gateway drops the routes of a switched-off provider
--     (catalog/source.go DropDisabledProviders) and the public catalog hides them, so models that only had those routes are no longer served
--     or listed, and every Azure model keeps working. Reversible in the operator app (Catalog > Providers).
--   * Rows are removed for good later, in modules Z5a/Z5b, after the user agrees.
--   * Two Azure-served aliases replace the old "dotted claude alias" checks in the tests: gpt-4.1-latest and gpt-4.1-mini-latest.
-- The catalog_changes triggers record the changes (who: the migration, no user).

update public.providers set enabled = false where id <> 'azure-openai' and enabled;

insert into public.model_aliases (alias, model_id)
select a.alias, m.id
from (values ('gpt-4.1-latest', 'gpt-4.1'), ('gpt-4.1-mini-latest', 'gpt-4.1-mini')) as a(alias, target)
join public.models m on m.public_name = a.target and m.owner_org_id is null
on conflict (alias) do nothing;
