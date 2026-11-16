-- Module 3.3d: who may use the "Why this model?" tester (a dry run of model selection, no model is called):
-- everyone who can see agents and rules (owners, admins, developers, analysts).
create function public.can_view_selection(p_org uuid) returns boolean language sql stable security invoker set search_path = ''
as $$ select private.has_role(p_org, array['owner', 'admin', 'developer', 'analyst']) $$;
revoke all on function public.can_view_selection(uuid) from public, anon;
grant execute on function public.can_view_selection(uuid) to authenticated;
