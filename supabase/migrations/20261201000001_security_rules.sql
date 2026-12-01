-- Phase 4 G13a: topic and keyword rules. An owner or admin writes plain-words rules about what may be asked and what may be answered:
--   "Never discuss: bitcoin, crypto"  -> watch it, refuse it, or (for answers) replace the answer with a fixed sentence.
-- A rule belongs to the whole organization (project_id null: every project of the org gets it, and a project cannot remove it) or to one
-- project (adds to the org's). Rules are separate rows, so "never weaker than the baseline" holds by construction: a project can only ADD rules.
-- Nobody writes the table directly: owners and admins call save_security_rule / delete_security_rule. The gateway reads the enabled rules as part
-- of the EFFECTIVE policy (public.effective_security_policy now adds a "rules" array), so it still makes one read.
-- Rule config (kind 'keywords'):
--   {"words":["bitcoin","crypto"], "stage":"in|out|both", "action":"flag|block|replace", "reply":"..."}
--   words are matched case-insensitively as whole words or phrases; replace needs stage out and a reply (the sentence the caller gets instead of the answer).
-- Later: kind 'schema' (G13b, output JSON schema).

create function private.security_rule_problem(p_kind text, c jsonb) returns text language plpgsql immutable set search_path = '' as $$
declare k text; w jsonb; n int; v_action text; v_stage text;
begin
  if p_kind is distinct from 'keywords' then return 'Unknown kind of rule.'; end if;
  if c is null or jsonb_typeof(c) <> 'object' then return 'The rule must be a JSON object.'; end if;
  if octet_length(c::text) > 8192 then return 'The rule is too large (8 KB at most).'; end if;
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
revoke all on function private.security_rule_problem(text, jsonb) from public, anon, authenticated;

create table public.security_rules (
  id         uuid primary key default gen_random_uuid(),
  org_id     uuid not null references public.orgs(id) on delete cascade,
  project_id uuid references public.projects(id) on delete cascade,   -- null = the whole organization
  kind       text not null check (kind = 'keywords'),
  name       text not null check (char_length(btrim(name)) between 1 and 60),
  enabled    boolean not null default true,
  config     jsonb not null check (private.security_rule_problem(kind, config) is null),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index security_rules_org on public.security_rules (org_id, project_id);

-- ---------------------------------------------------------------- the writes (owner or admin)
create function private.save_security_rule(p_org uuid, p_project uuid, p_id uuid, p_name text, p_enabled boolean, p_config jsonb) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_problem text; v_id uuid;
begin
  if p_org is null or not private.has_role(p_org, array['owner', 'admin']) then raise exception 'not allowed' using errcode = '42501'; end if;
  if p_project is not null and not exists (select 1 from public.projects where id = p_project and org_id = p_org) then raise exception 'not allowed' using errcode = '42501'; end if;
  if p_name is null or char_length(btrim(p_name)) not between 1 and 60 then raise exception 'Give the rule a name (up to 60 characters).' using errcode = '22023'; end if;
  v_problem := private.security_rule_problem('keywords', p_config);
  if v_problem is not null then raise exception '%', v_problem using errcode = '22023'; end if;
  if p_id is null then
    if (select count(*) from public.security_rules where org_id = p_org) >= 50 then raise exception 'An organization can have up to 50 rules.' using errcode = '22023'; end if;
    insert into public.security_rules (org_id, project_id, kind, name, enabled, config, created_by)
    values (p_org, p_project, 'keywords', btrim(p_name), coalesce(p_enabled, true), p_config, auth.uid()) returning id into v_id;
  else
    update public.security_rules set name = btrim(p_name), enabled = coalesce(p_enabled, true), config = p_config, updated_at = now()
    where id = p_id and org_id = p_org and project_id is not distinct from p_project returning id into v_id;
    if v_id is null then raise exception 'not allowed' using errcode = '42501'; end if;   -- same answer for "no such rule" and "not yours"
  end if;
  return v_id;
end $$;
revoke all on function private.save_security_rule(uuid, uuid, uuid, text, boolean, jsonb) from public, anon;
grant execute on function private.save_security_rule(uuid, uuid, uuid, text, boolean, jsonb) to authenticated;
create function public.save_security_rule(p_org uuid, p_project uuid, p_id uuid, p_name text, p_enabled boolean, p_config jsonb) returns uuid
language sql security invoker set search_path = '' as $$ select private.save_security_rule(p_org, p_project, p_id, p_name, p_enabled, p_config) $$;
revoke all on function public.save_security_rule(uuid, uuid, uuid, text, boolean, jsonb) from public, anon;
grant execute on function public.save_security_rule(uuid, uuid, uuid, text, boolean, jsonb) to authenticated;

create function private.delete_security_rule(p_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare v_org uuid;
begin
  select org_id into v_org from public.security_rules where id = p_id;
  if v_org is null or not private.has_role(v_org, array['owner', 'admin']) then raise exception 'not allowed' using errcode = '42501'; end if;
  delete from public.security_rules where id = p_id;
end $$;
revoke all on function private.delete_security_rule(uuid) from public, anon;
grant execute on function private.delete_security_rule(uuid) to authenticated;
create function public.delete_security_rule(p_id uuid) returns void
language sql security invoker set search_path = '' as $$ select private.delete_security_rule(p_id) $$;
revoke all on function public.delete_security_rule(uuid) from public, anon;
grant execute on function public.delete_security_rule(uuid) to authenticated;

-- ---------------------------------------------------------------- the effective rules, added to the effective policy
-- A compact array, whole-organization rules first: [{"n":name,"w":[words],"s":stage,"a":action,"r":reply}]. Disabled rules are left out. At most 100.
create function private.effective_security_rules(p_org uuid, p_project uuid) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('n', r.name, 'w', r.config -> 'words', 's', r.config ->> 'stage', 'a', r.config ->> 'action', 'r', r.config ->> 'reply'))), '[]'::jsonb)
  from (select * from public.security_rules where enabled and org_id = p_org and (project_id is null or project_id = p_project)
        order by project_id nulls first, created_at, id limit 100) r
$$;
revoke all on function private.effective_security_rules(uuid, uuid) from public, anon;
grant execute on function private.effective_security_rules(uuid, uuid) to authenticated, service_role;

create or replace function public.effective_security_policy(p public.projects) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select case when r.rules = '[]'::jsonb then m.pol
              else coalesce(m.pol, '{"v":1,"guardrails":{}}'::jsonb) || jsonb_build_object('rules', r.rules) end
  from (select private.merge_security_policy(
          (select o.policy from public.org_security_policies o where o.org_id = p.org_id),
          (select s.policy from public.project_security_policies s where s.project_id = p.id)) as pol) m,
       (select private.effective_security_rules(p.org_id, p.id) as rules) r
$$;

-- ---------------------------------------------------------------- RLS: read only; every write goes through the functions
alter table public.security_rules enable row level security; alter table public.security_rules force row level security;
revoke all on public.security_rules from anon, authenticated;
grant select on public.security_rules to authenticated;
create policy security_rules_select on public.security_rules for select to authenticated
  using (private.has_role(org_id, array['owner', 'admin', 'developer', 'analyst']));
create trigger security_rules_audit after insert or update or delete on public.security_rules
  for each row execute function private.audit_row();
