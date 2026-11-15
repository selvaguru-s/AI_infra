-- Module 2.8b: the dashboard Playground. It sends requests through the normal gateway path with a per-project system key named
-- "Playground", so its requests are logged, limited and billed like any other. The key's secret is derived by the gateway
-- (HMAC of the project id), never stored; only its hash is.

-- may this user use the playground for this project? (same people who may create API keys)
create function public.can_use_playground(p_org uuid, p_project uuid) returns boolean language sql stable security invoker set search_path = ''
as $$ select private.has_role(p_org, array['owner','admin','developer']) and exists (select 1 from public.projects pr where pr.id = p_project and pr.org_id = p_org) $$;
revoke all on function public.can_use_playground(uuid, uuid) from public, anon;
grant execute on function public.can_use_playground(uuid, uuid) to authenticated;

-- service role only: make sure the project's Playground key exists (and is active)
create function public.playground_ensure_key(p_org uuid, p_project uuid, p_hash text, p_prefix text) returns uuid
language plpgsql security invoker set search_path = '' as $$
declare v_id uuid;
begin
  insert into public.api_keys (org_id, project_id, name, environment, prefix, secret_hash, default_tags)
  values (p_org, p_project, 'Playground', 'test', p_prefix, p_hash, '{"source":"playground"}')
  on conflict (secret_hash) do update set revoked_at = null, expires_at = null
  returning id into v_id;
  return v_id;
end $$;
revoke all on function public.playground_ensure_key(uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.playground_ensure_key(uuid, uuid, text, text) to service_role;
