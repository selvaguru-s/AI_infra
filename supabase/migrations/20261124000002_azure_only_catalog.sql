-- Azure-only pivot, module Z5a (plan: docs/plans/2026-11-22-azure-only.md).
--   * Every route of a provider that is not served by the Azure adapter is switched OFF (nothing is deleted).
--   * Every public model left without an enabled route is switched OFF, with its aliases. That is claude-*, gemini-*,
--     deepseek-chat/reasoner, amazon-nova-* and mistral-large-2407 on the current catalog; Azure models are untouched.
--   * Rows that name these models (model_task_scores: 139 rows) are kept; no table has a foreign key to a model name.
-- Reversible in the operator app (Catalog). The catalog_changes triggers record the changes (who: the migration, no user).

update public.model_routes r set enabled = false
where r.enabled
  and not exists (select 1 from public.providers p where p.id = r.provider and p.adapter = 'azure');

update public.models m set enabled = false, updated_at = now()
where m.owner_org_id is null and m.enabled
  and not exists (select 1 from public.model_routes r where r.model_id = m.id and r.enabled);

update public.model_aliases a set enabled = false
where a.enabled and exists (select 1 from public.models m where m.id = a.model_id and not m.enabled);
