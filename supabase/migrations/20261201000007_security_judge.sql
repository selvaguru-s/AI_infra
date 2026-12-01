-- Phase 4 G18: the grey-zone second opinion. When a model guardrail in "Watch only" mode finds something whose score is between its two default thresholds
-- (sure enough to record, not sure enough to refuse), an LLM can read just that chunk of text and say whether it looks like a real finding. It only adds a
-- second opinion to the review queue; it never refuses or changes anything.
-- It costs money and sends a short chunk of text to a model, so it is OFF until an owner or admin switches it on, per organization, with a DAILY BUDGET in USD.
-- The calls go through the gateway as the organization's own system key, so they are billed, limited and logged like any traffic.
-- The gateway learns whether it is on from the effective policy ("judge": true). The worker reads the budget and the model from this table.

create table public.security_judge_settings (
  org_id           uuid primary key references public.orgs(id) on delete cascade,
  enabled          boolean not null default false,
  daily_budget_usd numeric(10, 4) not null default 1 check (daily_budget_usd between 0.01 and 1000),
  model            text not null default '' check (model = '' or private.valid_model_name(model)),   -- '' = the worker's default
  updated_by       uuid references auth.users(id) on delete set null,
  updated_at       timestamptz not null default now()
);

create function private.set_security_judge(p_org uuid, p_enabled boolean, p_budget numeric, p_model text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if p_org is null or not private.has_role(p_org, array['owner', 'admin']) then raise exception 'not allowed' using errcode = '42501'; end if;
  if p_budget is null or p_budget not between 0.01 and 1000 then raise exception 'The daily budget must be between $0.01 and $1,000.' using errcode = '22023'; end if;
  if coalesce(btrim(p_model), '') <> '' and not private.valid_model_name(btrim(p_model)) then raise exception 'That is not a model name.' using errcode = '22023'; end if;
  insert into public.security_judge_settings as t (org_id, enabled, daily_budget_usd, model, updated_by, updated_at)
  values (p_org, coalesce(p_enabled, false), p_budget, coalesce(btrim(p_model), ''), auth.uid(), now())
  on conflict (org_id) do update set enabled = excluded.enabled, daily_budget_usd = excluded.daily_budget_usd, model = excluded.model, updated_by = excluded.updated_by, updated_at = now();
end $$;
revoke all on function private.set_security_judge(uuid, boolean, numeric, text) from public, anon;
grant execute on function private.set_security_judge(uuid, boolean, numeric, text) to authenticated;
create function public.set_security_judge(p_org uuid, p_enabled boolean, p_budget numeric, p_model text) returns void
language sql security invoker set search_path = '' as $$ select private.set_security_judge(p_org, p_enabled, p_budget, p_model) $$;
revoke all on function public.set_security_judge(uuid, boolean, numeric, text) from public, anon;
grant execute on function public.set_security_judge(uuid, boolean, numeric, text) to authenticated;

alter table public.security_judge_settings enable row level security; alter table public.security_judge_settings force row level security;
revoke all on public.security_judge_settings from anon, authenticated;
grant select on public.security_judge_settings to authenticated;
create policy security_judge_settings_select on public.security_judge_settings for select to authenticated using (private.has_role(org_id, array['owner', 'admin']));
create trigger security_judge_settings_audit after insert or update or delete on public.security_judge_settings
  for each row execute function private.audit_row();

-- the effective policy carries "judge": true when the organization switched it on AND there is a policy at all (the switch alone does nothing without a guardrail)
alter function public.effective_security_policy(public.projects) rename to effective_security_policy_base;
create function public.effective_security_policy(p public.projects) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select case when b.pol is not null and exists (select 1 from public.security_judge_settings j where j.org_id = p.org_id and j.enabled)
              then b.pol || '{"judge":true}'::jsonb else b.pol end
  from (select public.effective_security_policy_base(p) as pol) b
$$;
revoke all on function public.effective_security_policy_base(public.projects) from public, anon;
grant execute on function public.effective_security_policy_base(public.projects) to authenticated, service_role;
revoke all on function public.effective_security_policy(public.projects) from public, anon;
grant execute on function public.effective_security_policy(public.projects) to authenticated, service_role;
