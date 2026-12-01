-- Phase 4 G13a follow-up: the "check streamed answers before showing them" switch must survive when the project has topic rules but no guardrail.
-- merge_security_policy returns null when no guardrail is on (the switch alone meant nothing before rules existed), so the effective policy now adds
-- the switch back itself whenever there is something for it to act on (a guardrail or a rule). Same merge as before: on if the organization or the project has it on.
create or replace function public.effective_security_policy(p public.projects) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select case
    when r.rules = '[]'::jsonb then m.pol
    else coalesce(m.pol, '{"v":1,"guardrails":{}}'::jsonb) || jsonb_build_object('rules', r.rules)
         || case when h.hold then jsonb_build_object('streaming', jsonb_build_object('hold_back', true)) else '{}'::jsonb end
  end
  from (select private.merge_security_policy(
          (select o.policy from public.org_security_policies o where o.org_id = p.org_id),
          (select s.policy from public.project_security_policies s where s.project_id = p.id)) as pol) m,
       (select private.effective_security_rules(p.org_id, p.id) as rules) r,
       (select coalesce((select (o.policy -> 'streaming' ->> 'hold_back')::boolean from public.org_security_policies o where o.org_id = p.org_id), false)
            or coalesce((select (s.policy -> 'streaming' ->> 'hold_back')::boolean from public.project_security_policies s where s.project_id = p.id), false) as hold) h
$$;
