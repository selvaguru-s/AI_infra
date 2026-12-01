-- Phase 4 G14: a routing policy. Two settings an owner can put in the organization's baseline and in a project's own policy:
--   no_training  never send a request to a route whose provider may train on it (catalog column model_routes.trains_on_data)
--   regions      only use routes whose catalog region is in this list (for example ["eu"]); leave out = any region
-- Merged like everything else, never weaker than the baseline: no_training is on if either has it on; regions are the INTERSECTION when both list some
-- (a project can only narrow the organization's list; an empty result means no route is allowed, and requests are refused with a clear error).
-- The effective policy gets a "routing" part: {"no_training":true,"regions":["eu"]}, left out when neither is set.
-- Policy shape addition: {"routing": {"no_training": true, "regions": ["eu","us"]}}

create or replace function private.security_policy_problem(p jsonb) returns text language plpgsql immutable set search_path = '' as $$
declare
  k text; f record; cat record; e jsonb; r jsonb;
begin
  if p is null or jsonb_typeof(p) <> 'object' then return 'The policy must be a JSON object.'; end if;
  if octet_length(p::text) > 4096 then return 'The policy is too large (4 KB at most).'; end if;
  for k in select jsonb_object_keys(p) loop
    if k not in ('v', 'guardrails', 'streaming', 'routing') then return format('Unknown setting "%s".', left(k, 40)); end if;
  end loop;
  if p ? 'v' and p -> 'v' is distinct from '1'::jsonb then return 'Unsupported policy version.'; end if;
  if p ? 'streaming' then
    if jsonb_typeof(p -> 'streaming') <> 'object' then return 'streaming must be an object.'; end if;
    for k in select jsonb_object_keys(p -> 'streaming') loop
      if k <> 'hold_back' then return format('Unknown streaming setting "%s".', left(k, 40)); end if;
    end loop;
    if p -> 'streaming' ? 'hold_back' and jsonb_typeof(p -> 'streaming' -> 'hold_back') <> 'boolean' then return 'hold_back must be true or false.'; end if;
  end if;
  if p ? 'routing' then
    if jsonb_typeof(p -> 'routing') <> 'object' then return 'routing must be an object.'; end if;
    for k in select jsonb_object_keys(p -> 'routing') loop
      if k not in ('no_training', 'regions') then return format('Unknown routing setting "%s".', left(k, 40)); end if;
    end loop;
    if p -> 'routing' ? 'no_training' and jsonb_typeof(p -> 'routing' -> 'no_training') <> 'boolean' then return 'no_training must be true or false.'; end if;
    if p -> 'routing' ? 'regions' then
      if jsonb_typeof(p -> 'routing' -> 'regions') <> 'array' or jsonb_array_length(p -> 'routing' -> 'regions') not between 1 and 10 then
        return 'regions must be a list of 1 to 10 region names (leave it out to allow any region).'; end if;
      for r in select value from jsonb_array_elements(p -> 'routing' -> 'regions') loop
        if jsonb_typeof(r) <> 'string' or (r #>> '{}') !~ '^[a-z0-9][a-z0-9-]{1,19}$' then return 'A region name is 2 to 20 lower-case letters, digits or dashes, for example eu or us.'; end if;
      end loop;
    end if;
  end if;
  if p ? 'guardrails' then
    if jsonb_typeof(p -> 'guardrails') <> 'object' then return 'guardrails must be an object.'; end if;
    for k in select jsonb_object_keys(p -> 'guardrails') loop
      select * into cat from private.security_guardrail_catalog() c where c.id = k;
      if not found then return format('Unknown guardrail "%s".', left(k, 40)); end if;
      e := p -> 'guardrails' -> k;
      if jsonb_typeof(e) <> 'object' then return format('%s: the settings must be an object.', k); end if;
      for f in select key, value from jsonb_each(e) loop
        if f.key = 'mode' then
          if jsonb_typeof(f.value) <> 'string' or not ((f.value #>> '{}') = any (cat.modes)) then
            return format('%s: mode must be one of %s.', k, array_to_string(cat.modes, ', ')); end if;
        elsif f.key = 'threshold' then
          if jsonb_typeof(f.value) <> 'number' or (f.value #>> '{}')::numeric not between 0.01 and 0.99 then
            return format('%s: threshold must be a number from 0.01 to 0.99.', k); end if;
        elsif f.key = 'fail' then
          if jsonb_typeof(f.value) <> 'string' or (f.value #>> '{}') not in ('open', 'closed') then
            return format('%s: fail must be "open" or "closed".', k); end if;
        elsif f.key = 'stage' then
          if jsonb_typeof(f.value) <> 'string' or not ((f.value #>> '{}') = any (cat.stages)) then
            return format('%s: stage must be one of %s.', k, array_to_string(cat.stages, ', ')); end if;
        else
          return format('%s: unknown setting "%s".', k, left(f.key, 40));
        end if;
      end loop;
    end loop;
  end if;
  return null;
end $$;
revoke all on function private.security_policy_problem(jsonb) from public, anon, authenticated;

create function private.merge_routing(p_org jsonb, p_project jsonb) returns jsonb
language plpgsql immutable set search_path = '' as $$
declare o jsonb := p_org -> 'routing'; p jsonb := p_project -> 'routing'; v_train boolean; v_regions jsonb; res jsonb := '{}';
begin
  v_train := coalesce((o ->> 'no_training')::boolean, false) or coalesce((p ->> 'no_training')::boolean, false);
  if o ? 'regions' and p ? 'regions' then
    select coalesce(jsonb_agg(x.value order by x.ord), '[]'::jsonb) into v_regions
    from jsonb_array_elements(o -> 'regions') with ordinality x(value, ord) where p -> 'regions' @> jsonb_build_array(x.value);
  elsif o ? 'regions' then v_regions := o -> 'regions';
  elsif p ? 'regions' then v_regions := p -> 'regions';
  end if;
  if v_train then res := res || '{"no_training":true}'; end if;
  if v_regions is not null then res := res || jsonb_build_object('regions', v_regions); end if;
  return case when res = '{}'::jsonb then null else res end;
end $$;
revoke all on function private.merge_routing(jsonb, jsonb) from public, anon;
grant execute on function private.merge_routing(jsonb, jsonb) to authenticated, service_role;

create or replace function public.effective_security_policy(p public.projects) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select case
    when r.rules = '[]'::jsonb and sc.schema is null and rt.routing is null then m.pol
    else coalesce(m.pol, '{"v":1,"guardrails":{}}'::jsonb)
         || case when r.rules = '[]'::jsonb then '{}'::jsonb else jsonb_build_object('rules', r.rules) end
         || case when sc.schema is null then '{}'::jsonb else jsonb_build_object('schema', sc.schema) end
         || case when rt.routing is null then '{}'::jsonb else jsonb_build_object('routing', rt.routing) end
         || case when h.hold then jsonb_build_object('streaming', jsonb_build_object('hold_back', true)) else '{}'::jsonb end
  end
  from (select private.merge_security_policy(
          (select o.policy from public.org_security_policies o where o.org_id = p.org_id),
          (select s.policy from public.project_security_policies s where s.project_id = p.id)) as pol) m,
       (select private.effective_security_rules(p.org_id, p.id) as rules) r,
       (select (select x.config -> 'schema' from public.security_rules x where x.kind = 'schema' and x.enabled and x.project_id = p.id) as schema) sc,
       (select private.merge_routing(
          (select o.policy from public.org_security_policies o where o.org_id = p.org_id),
          (select s.policy from public.project_security_policies s where s.project_id = p.id)) as routing) rt,
       (select coalesce((select (o.policy -> 'streaming' ->> 'hold_back')::boolean from public.org_security_policies o where o.org_id = p.org_id), false)
            or coalesce((select (s.policy -> 'streaming' ->> 'hold_back')::boolean from public.project_security_policies s where s.project_id = p.id), false) as hold) h
$$;
