-- Module F4 (Phase 5): who may delete collected training data. The gateway checks this with the caller's own session token before it
-- deletes from ClickHouse (the dashboard has a read-only ClickHouse user). Same roles as switching collection on or off (F1).
create function public.can_manage_training(p_org uuid) returns boolean language sql stable security invoker set search_path = ''
as $$ select private.has_role(p_org, array['owner', 'admin']) $$;
revoke all on function public.can_manage_training(uuid) from public, anon;
grant execute on function public.can_manage_training(uuid) to authenticated;
