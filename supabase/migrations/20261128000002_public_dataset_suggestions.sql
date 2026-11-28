-- Module F23 (Phase 5): per-project switch "suggest public datasets from my traffic" (default OFF).
-- When it is on, the Public datasets page looks up the project's most used use-case words (a fixed list such as 'summarization') and
-- shows matching public datasets from Hugging Face. Only those fixed words ever leave the gateway; never a prompt or an answer.
-- The column lives on project_training_settings (owner/admin writes only, through the function; members read).

alter table public.project_training_settings add column suggest_public_datasets boolean not null default false;

create function private.set_public_dataset_suggestions(p_project uuid, p_on boolean) returns void
language plpgsql security definer set search_path = '' as $$
declare v_org uuid;
begin
  select org_id into v_org from public.projects where id = p_project;
  if v_org is null or not private.has_role(v_org, array['owner', 'admin']) then
    raise exception 'not allowed' using errcode = '42501';   -- same answer for "no such project" and "not yours"
  end if;
  if p_on is null then raise exception 'on or off is required' using errcode = '22023'; end if;
  insert into public.project_training_settings as s (project_id, org_id, suggest_public_datasets, updated_at)
  values (p_project, v_org, p_on, now())
  on conflict (project_id) do update set suggest_public_datasets = excluded.suggest_public_datasets, updated_at = now();
end $$;
revoke all on function private.set_public_dataset_suggestions(uuid, boolean) from public, anon;
grant execute on function private.set_public_dataset_suggestions(uuid, boolean) to authenticated;

create function public.set_public_dataset_suggestions(p_project uuid, p_on boolean) returns void
language sql security invoker set search_path = '' as $$ select private.set_public_dataset_suggestions(p_project, p_on) $$;
revoke all on function public.set_public_dataset_suggestions(uuid, boolean) from public, anon;
grant execute on function public.set_public_dataset_suggestions(uuid, boolean) to authenticated;
