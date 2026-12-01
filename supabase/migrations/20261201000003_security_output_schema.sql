-- Phase 4 G13b: an output JSON schema per project. When a project has one, a non-streamed /v1/chat/completions answer must be JSON that matches it; if it does not,
-- the gateway asks the model once more (both calls are paid) and, if the second answer is wrong too, refuses with a clear error.
-- The schema is a row of security_rules (kind 'schema', one per project, never for the whole organization), so audit, RLS and deletion are the ones of G13a.
-- The gateway understands a SUBSET of JSON Schema and this function refuses everything outside it with a sentence, so a keyword is never silently ignored:
--   type (one or a list of: string number integer boolean object array null), properties, required, items, enum, const, minimum, maximum,
--   minLength, maxLength, minItems, maxItems, additionalProperties (true/false or a schema), anyOf, and the notes title, description, default, examples, $schema.

create function private.json_schema_problem(s jsonb, depth int default 0) returns text language plpgsql immutable set search_path = '' as $$
declare k text; v jsonb; t jsonb; x jsonb; r text;
begin
  if depth > 6 then return 'The schema is nested too deeply (6 levels at most).'; end if;
  if jsonb_typeof(s) <> 'object' then return 'Each part of the schema must be an object.'; end if;
  for k, v in select key, value from jsonb_each(s) loop
    if k not in ('type', 'properties', 'required', 'items', 'enum', 'const', 'minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems',
                 'additionalProperties', 'anyOf', 'title', 'description', 'default', 'examples', '$schema') then
      return format('The keyword "%s" is not supported. Supported: type, properties, required, items, enum, const, minimum, maximum, minLength, maxLength, minItems, maxItems, additionalProperties, anyOf.', left(k, 40));
    end if;
    if k = 'type' then
      for t in select value from jsonb_array_elements(case when jsonb_typeof(v) = 'array' then v else jsonb_build_array(v) end) loop
        if jsonb_typeof(t) <> 'string' or (t #>> '{}') not in ('string', 'number', 'integer', 'boolean', 'object', 'array', 'null') then
          return 'type must be string, number, integer, boolean, object, array or null (or a list of them).'; end if;
      end loop;
    elsif k = 'properties' then
      if jsonb_typeof(v) <> 'object' then return 'properties must be an object.'; end if;
      if (select count(*) from jsonb_object_keys(v)) > 100 then return 'At most 100 properties per object.'; end if;
      for x in select value from jsonb_each(v) loop
        r := private.json_schema_problem(x, depth + 1); if r is not null then return r; end if;
      end loop;
    elsif k = 'required' then
      if jsonb_typeof(v) <> 'array' then return 'required must be a list of property names.'; end if;
      for x in select value from jsonb_array_elements(v) loop
        if jsonb_typeof(x) <> 'string' then return 'required must be a list of property names.'; end if;
      end loop;
    elsif k = 'items' then
      r := private.json_schema_problem(v, depth + 1); if r is not null then return r; end if;
    elsif k = 'anyOf' then
      if jsonb_typeof(v) <> 'array' or jsonb_array_length(v) not between 1 and 10 then return 'anyOf must be a list of 1 to 10 schemas.'; end if;
      for x in select value from jsonb_array_elements(v) loop
        r := private.json_schema_problem(x, depth + 1); if r is not null then return r; end if;
      end loop;
    elsif k = 'additionalProperties' then
      if jsonb_typeof(v) = 'object' then
        r := private.json_schema_problem(v, depth + 1); if r is not null then return r; end if;
      elsif jsonb_typeof(v) <> 'boolean' then return 'additionalProperties must be true, false or a schema.'; end if;
    elsif k = 'enum' then
      if jsonb_typeof(v) <> 'array' or jsonb_array_length(v) not between 1 and 100 then return 'enum must be a list of 1 to 100 values.'; end if;
    elsif k in ('minimum', 'maximum') then
      if jsonb_typeof(v) <> 'number' then return format('%s must be a number.', k); end if;
    elsif k in ('minLength', 'maxLength', 'minItems', 'maxItems') then
      if jsonb_typeof(v) <> 'number' or (v #>> '{}')::numeric < 0 or (v #>> '{}')::numeric <> trunc((v #>> '{}')::numeric) then return format('%s must be a whole number, 0 or more.', k); end if;
    end if;
  end loop;
  return null;
end $$;
revoke all on function private.json_schema_problem(jsonb, int) from public, anon, authenticated;

-- ---------------------------------------------------------------- the rule kind 'schema'
create or replace function private.security_rule_problem(p_kind text, c jsonb) returns text language plpgsql immutable set search_path = '' as $$
declare k text; w jsonb; n int; v_action text; v_stage text;
begin
  if p_kind is null or p_kind not in ('keywords', 'schema') then return 'Unknown kind of rule.'; end if;
  if c is null or jsonb_typeof(c) <> 'object' then return 'The rule must be a JSON object.'; end if;
  if octet_length(c::text) > 8192 then return 'The rule is too large (8 KB at most).'; end if;
  if p_kind = 'schema' then
    for k in select jsonb_object_keys(c) loop
      if k <> 'schema' then return format('Unknown setting "%s".', left(k, 40)); end if;
    end loop;
    if not (c ? 'schema') then return 'Give the schema.'; end if;
    if jsonb_typeof(c -> 'schema') <> 'object' or not (c -> 'schema' ? 'type') then return 'The schema must be a JSON object with a "type", for example {"type":"object", ...}.'; end if;
    return private.json_schema_problem(c -> 'schema');
  end if;
  for k in select jsonb_object_keys(c) loop
    if k not in ('words', 'stage', 'action', 'reply') then return format('Unknown setting "%s".', left(k, 40)); end if;
  end loop;
  if jsonb_typeof(c -> 'words') is distinct from 'array' then return 'Give a list of words or phrases.'; end if;
  n := jsonb_array_length(c -> 'words');
  if n < 1 or n > 50 then return 'A rule needs 1 to 50 words or phrases.'; end if;
  for w in select value from jsonb_array_elements(c -> 'words') loop
    if jsonb_typeof(w) <> 'string' or char_length(btrim(w #>> '{}')) not between 2 and 60 then return 'Each word or phrase must be 2 to 60 characters.'; end if;
  end loop;
  v_stage := c ->> 'stage'; v_action := c ->> 'action';
  if jsonb_typeof(c -> 'stage') is distinct from 'string' or v_stage not in ('in', 'out', 'both') then return 'Say where to look: in, out or both.'; end if;
  if jsonb_typeof(c -> 'action') is distinct from 'string' or v_action not in ('flag', 'block', 'replace') then return 'Say what to do: flag, block or replace.'; end if;
  if v_action = 'replace' then
    if v_stage <> 'out' then return 'Replacing the answer only works for answers (stage out).'; end if;
    if jsonb_typeof(c -> 'reply') is distinct from 'string' or char_length(btrim(c ->> 'reply')) not between 1 and 500 then return 'Write the sentence to answer with (1 to 500 characters).'; end if;
  elsif c ? 'reply' then
    return 'A reply is only used when the rule replaces the answer.';
  end if;
  return null;
end $$;

alter table public.security_rules drop constraint security_rules_kind_check;
alter table public.security_rules add constraint security_rules_kind_check check (kind in ('keywords', 'schema'));
alter table public.security_rules add constraint security_rules_schema_scope check (kind <> 'schema' or project_id is not null);   -- a schema belongs to a project
create unique index security_rules_one_schema on public.security_rules (project_id) where kind = 'schema';

-- the one write of a schema: create it, change it, switch it on or off (owner or admin of the project's org)
create function private.save_output_schema(p_project uuid, p_enabled boolean, p_schema jsonb) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_org uuid; v_problem text; v_id uuid; v_config jsonb;
begin
  select org_id into v_org from public.projects where id = p_project;
  if v_org is null or not private.has_role(v_org, array['owner', 'admin']) then raise exception 'not allowed' using errcode = '42501'; end if;   -- same answer for "no such project" and "not yours"
  v_config := jsonb_build_object('schema', p_schema);
  v_problem := private.security_rule_problem('schema', v_config);
  if v_problem is not null then raise exception '%', v_problem using errcode = '22023'; end if;
  insert into public.security_rules as t (org_id, project_id, kind, name, enabled, config, created_by)
  values (v_org, p_project, 'schema', 'Output schema', coalesce(p_enabled, true), v_config, auth.uid())
  on conflict (project_id) where kind = 'schema' do update set enabled = excluded.enabled, config = excluded.config, updated_at = now()
  returning id into v_id;
  return v_id;
end $$;
revoke all on function private.save_output_schema(uuid, boolean, jsonb) from public, anon;
grant execute on function private.save_output_schema(uuid, boolean, jsonb) to authenticated;
create function public.save_output_schema(p_project uuid, p_enabled boolean, p_schema jsonb) returns uuid
language sql security invoker set search_path = '' as $$ select private.save_output_schema(p_project, p_enabled, p_schema) $$;
revoke all on function public.save_output_schema(uuid, boolean, jsonb) from public, anon;
grant execute on function public.save_output_schema(uuid, boolean, jsonb) to authenticated;

-- keyword rules and the schema travel in the effective policy as two separate parts
create or replace function private.effective_security_rules(p_org uuid, p_project uuid) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('n', r.name, 'w', r.config -> 'words', 's', r.config ->> 'stage', 'a', r.config ->> 'action', 'r', r.config ->> 'reply'))), '[]'::jsonb)
  from (select * from public.security_rules where kind = 'keywords' and enabled and org_id = p_org and (project_id is null or project_id = p_project)
        order by project_id nulls first, created_at, id limit 100) r
$$;

create or replace function public.effective_security_policy(p public.projects) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select case
    when r.rules = '[]'::jsonb and sc.schema is null then m.pol
    else coalesce(m.pol, '{"v":1,"guardrails":{}}'::jsonb)
         || case when r.rules = '[]'::jsonb then '{}'::jsonb else jsonb_build_object('rules', r.rules) end
         || case when sc.schema is null then '{}'::jsonb else jsonb_build_object('schema', sc.schema) end
         || case when h.hold then jsonb_build_object('streaming', jsonb_build_object('hold_back', true)) else '{}'::jsonb end
  end
  from (select private.merge_security_policy(
          (select o.policy from public.org_security_policies o where o.org_id = p.org_id),
          (select s.policy from public.project_security_policies s where s.project_id = p.id)) as pol) m,
       (select private.effective_security_rules(p.org_id, p.id) as rules) r,
       (select (select x.config -> 'schema' from public.security_rules x where x.kind = 'schema' and x.enabled and x.project_id = p.id) as schema) sc,
       (select coalesce((select (o.policy -> 'streaming' ->> 'hold_back')::boolean from public.org_security_policies o where o.org_id = p.org_id), false)
            or coalesce((select (s.policy -> 'streaming' ->> 'hold_back')::boolean from public.project_security_policies s where s.project_id = p.id), false) as hold) h
$$;
