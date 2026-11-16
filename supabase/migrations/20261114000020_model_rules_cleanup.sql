-- Module 3.3a follow-up: rules scoped to an agent or project are removed with it (no orphaned, inert rules).
-- (Keys are never deleted, only revoked; a revoked key cannot send requests, so its rules are inert by design.)
create function private.model_rules_cleanup() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  delete from public.model_rules r
   where r.scope = case tg_table_name when 'model_profiles' then 'agent' else 'project' end
     and r.scope_id = old.id;
  return old;
end $$;
revoke all on function private.model_rules_cleanup() from public, anon, authenticated;
create trigger model_profiles_rules_cleanup after delete on public.model_profiles for each row execute function private.model_rules_cleanup();
create trigger projects_rules_cleanup after delete on public.projects for each row execute function private.model_rules_cleanup();

-- moving an agent or rule to another org is a permission error (42501), like RLS's own refusal
create or replace function private.selection_org_fixed() returns trigger language plpgsql set search_path = '' as $$
begin
  if new.org_id <> old.org_id then raise exception 'org_id cannot change' using errcode = '42501'; end if;
  return new;
end $$;
