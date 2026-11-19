-- Module 1.21c: placeholder baseline quality scores (module 3.12a) for the models migration 39 added. Same formula and the same
-- "not verified" rule as migration 32: a rough guess from the model's tier, replaced by measured values as evaluations and monitors accumulate.
-- Only models that have no global baseline rows yet get rows, so running this twice (or after an admin edited a score) changes nothing.
with tiers(model, tier) as (values
  ('amazon-nova-pro', 3), ('amazon-nova-lite', 4), ('amazon-nova-micro', 4), ('mistral-large-2407', 3)
), tasks(task, hard) as (values
  ('general', 0.5), ('classification', 0), ('extraction', 0), ('qa', 0), ('rewriting', 0), ('summarization', 0), ('translation', 0), ('other', 0.25),
  ('creative', 0.5), ('reasoning', 1), ('code', 1), ('tool_use', 1), ('vision', 1)
)
insert into public.model_task_scores (org_id, model, task, quality, verified, note)
select null, m.public_name, t.task,
       round((case coalesce(ti.tier, 3) when 1 then 0.93 when 2 then 0.88 when 3 then 0.80 else 0.70 end
              - t.hard * (case coalesce(ti.tier, 3) when 1 then 0 when 2 then 0.03 when 3 then 0.08 else 0.16 end)
              - (1 - t.hard) * (case coalesce(ti.tier, 3) when 1 then 0 when 2 then 0 when 3 then 0.02 else 0.06 end))::numeric, 4),
       false, 'Placeholder estimated from the model tier. Replace with a measured value.'
  from public.models m
  cross join tasks t
  left join tiers ti on ti.model = m.public_name
 where m.owner_org_id is null and m.enabled and m.capabilities ->> 'chat' = 'true'
   and (t.task <> 'vision' or m.capabilities ->> 'vision' = 'true')
   and (t.task <> 'tool_use' or m.capabilities ->> 'tools' = 'true')
   and not exists (select 1 from public.model_task_scores s where s.org_id is null and s.model = m.public_name);
