-- M4: tool allow and deny lists on the tool_abuse guardrail. Policy shape addition:
--   {"guardrails":{"tool_abuse":{"mode":"block","allow":["search","read_file"],"deny":["send_email"]}}}
-- deny: a call to one of these names is a finding. allow: when present, a call to any OTHER name is a finding. Names match exactly.
-- Merge (never weaker than the baseline): deny = UNION of both; allow = INTERSECTION when both list some, else whichever lists some. An empty intersection means
-- "no tool is allowed" and is written as the one name "(no tools)", which contains a space and so never equals a real tool name. Only entries that are ON count,
-- like stage and threshold. The effective policy carries the lists inside its tool_abuse entry. The base merge is kept as merge_security_policy_base.

create or replace function private.security_policy_problem(p jsonb) returns text language plpgsql immutable set search_path = '' as $$
declare
  k text; f record; cat record; e jsonb; r jsonb;
begin
  if p is null or jsonb_typeof(p) <> 'object' then return 'The policy must be a JSON object.'; end if;
  if octet_length(p::text) > 8192 then return 'The policy is too large (8 KB at most).'; end if;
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
        elsif f.key in ('allow', 'deny') and k = 'tool_abuse' then
          if jsonb_typeof(f.value) <> 'array' or jsonb_array_length(f.value) not between 1 and 40 then
            return format('%s: the list must hold 1 to 40 tool names (leave it out for no list).', f.key); end if;
          for r in select value from jsonb_array_elements(f.value) loop
            if jsonb_typeof(r) <> 'string' or (r #>> '{}') !~ '^[A-Za-z0-9_.:-]{1,64}$' then
              return format('%s: a tool name is 1 to 64 letters, digits, dots, dashes, colons or underscores.', f.key); end if;
          end loop;
        else
          return format('%s: unknown setting "%s".', k, left(f.key, 40));
        end if;
      end loop;
    end loop;
  end if;
  return null;
end $$;
revoke all on function private.security_policy_problem(jsonb) from public, anon, authenticated;

alter function private.merge_security_policy(jsonb, jsonb) rename to merge_security_policy_base;
create function private.merge_security_policy(p_org jsonb, p_project jsonb) returns jsonb
language plpgsql immutable set search_path = '' as $$
declare
  res jsonb := private.merge_security_policy_base(p_org, p_project);
  o jsonb := coalesce(p_org, '{}') -> 'guardrails' -> 'tool_abuse'; pr jsonb := coalesce(p_project, '{}') -> 'guardrails' -> 'tool_abuse';
  o_on boolean := coalesce(o ->> 'mode', 'off') <> 'off'; p_on boolean := coalesce(pr ->> 'mode', 'off') <> 'off';
  o_allow jsonb := case when o_on then o -> 'allow' end; p_allow jsonb := case when p_on then pr -> 'allow' end;
  v_allow jsonb; v_deny jsonb;
begin
  if res is null or not (res -> 'guardrails' ? 'tool_abuse') then return res; end if;
  select jsonb_agg(x.v order by x.first) into v_deny from (
    select v, min(ord) as first from (
      select value as v, ord from jsonb_array_elements(case when o_on then coalesce(o -> 'deny', '[]') else '[]'::jsonb end) with ordinality d(value, ord)
      union all
      select value, 1000 + ord from jsonb_array_elements(case when p_on then coalesce(pr -> 'deny', '[]') else '[]'::jsonb end) with ordinality d(value, ord)) u group by v) x;
  if o_allow is not null and p_allow is not null then
    select coalesce(jsonb_agg(x.value order by x.ord), '["(no tools)"]'::jsonb) into v_allow
    from jsonb_array_elements(o_allow) with ordinality x(value, ord) where p_allow @> jsonb_build_array(x.value);
  else
    v_allow := coalesce(o_allow, p_allow);
  end if;
  return jsonb_set(res, '{guardrails,tool_abuse}', (res -> 'guardrails' -> 'tool_abuse')
    || case when v_allow is null then '{}'::jsonb else jsonb_build_object('allow', v_allow) end
    || case when v_deny is null then '{}'::jsonb else jsonb_build_object('deny', v_deny) end);
end $$;
revoke all on function private.merge_security_policy(jsonb, jsonb) from public, anon;
grant execute on function private.merge_security_policy(jsonb, jsonb) to authenticated, service_role;
revoke all on function private.merge_security_policy_base(jsonb, jsonb) from public, anon;
grant execute on function private.merge_security_policy_base(jsonb, jsonb) to authenticated, service_role;
