-- Phase 4 G16: the review queue. An owner or admin looks at what a guardrail found and says whether it was right:
--   confirmed        the finding was correct
--   false_positive   a false alarm (the guardrail should not have fired)
--   false_negative   a MISS (a request the guardrail should have caught and did not; reported by request id)
-- A label is a small labelled example for tuning the detectors later (a suggested threshold now, retraining in G19). It stores WHAT was judged and WHO judged,
-- never the text of the request: the kind found, the stage, what the gateway did, the model's score, the request id. Text, if it is still stored, stays in the
-- request log, where its own retention and access rules apply.
-- One label per finding (request, guardrail, kind found, stage): marking again changes it. Nobody writes the table directly: owners and admins call
-- save_security_label / delete_security_label.

create table public.security_labels (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references public.orgs(id) on delete cascade,
  project_id  uuid references public.projects(id) on delete set null,
  request_id  text not null check (char_length(request_id) between 1 and 80),
  guardrail   text not null check (guardrail ~ '^[a-z_]{2,30}$'),
  finding     text not null default '' check (char_length(finding) <= 80),    -- the kind that was found ("email", "injection.user", a rule's name); empty for a miss
  source      text not null default '' check (source in ('', 'rules', 'model', 'azure', 'llm')),
  stage       text not null default 'in' check (stage in ('in', 'out')),
  action      text not null default '' check (action in ('', 'flag', 'mask', 'block', 'skipped')),   -- what the gateway did
  score       real check (score is null or (score >= 0 and score <= 1)),
  verdict     text not null check (verdict in ('confirmed', 'false_positive', 'false_negative')),
  note        text not null default '' check (char_length(note) <= 500),
  created_by  uuid references auth.users(id) on delete set null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  check (verdict <> 'false_negative' or (finding = '' and action = '' and score is null)),   -- a miss has no finding to describe
  check (verdict = 'false_negative' or finding <> '')                                         -- a judged finding says what it found
);
create unique index security_labels_one_per_finding on public.security_labels (org_id, request_id, guardrail, finding, stage);
create index security_labels_org on public.security_labels (org_id, created_at desc);

create function private.save_security_label(p_org uuid, p_project uuid, p_request_id text, p_guardrail text, p_found text, p_source text, p_stage text, p_action text,
                                            p_score real, p_verdict text, p_note text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  if p_org is null or not private.has_role(p_org, array['owner', 'admin']) then raise exception 'not allowed' using errcode = '42501'; end if;
  if p_project is not null and not exists (select 1 from public.projects where id = p_project and org_id = p_org) then raise exception 'not allowed' using errcode = '42501'; end if;
  if p_verdict is null or p_verdict not in ('confirmed', 'false_positive', 'false_negative') then raise exception 'Choose correct, false alarm or missed.' using errcode = '22023'; end if;
  if p_guardrail is null or not (p_guardrail in (select id from private.security_guardrail_catalog()) or p_guardrail in ('topic', 'schema')) then raise exception 'That is not a guardrail.' using errcode = '22023'; end if;
  if p_request_id is null or char_length(btrim(p_request_id)) not between 1 and 80 then raise exception 'Give the request id.' using errcode = '22023'; end if;
  if char_length(coalesce(p_note, '')) > 500 then raise exception 'The note is too long (500 characters at most).' using errcode = '22023'; end if;
  if (select count(*) from public.security_labels where org_id = p_org) >= 5000 then raise exception 'An organization can keep up to 5,000 labels.' using errcode = '22023'; end if;
  insert into public.security_labels as t (org_id, project_id, request_id, guardrail, finding, source, stage, action, score, verdict, note, created_by)
  values (p_org, p_project, btrim(p_request_id), p_guardrail, coalesce(p_found, ''), coalesce(p_source, ''), coalesce(p_stage, 'in'), coalesce(p_action, ''), p_score, p_verdict, coalesce(p_note, ''), auth.uid())
  on conflict (org_id, request_id, guardrail, finding, stage) do update
    set verdict = excluded.verdict, note = excluded.note, created_by = excluded.created_by, updated_at = now()
  returning id into v_id;
  return v_id;
end $$;
revoke all on function private.save_security_label(uuid, uuid, text, text, text, text, text, text, real, text, text) from public, anon;
grant execute on function private.save_security_label(uuid, uuid, text, text, text, text, text, text, real, text, text) to authenticated;
create function public.save_security_label(p_org uuid, p_project uuid, p_request_id text, p_guardrail text, p_found text, p_source text, p_stage text, p_action text,
                                           p_score real, p_verdict text, p_note text) returns uuid
language sql security invoker set search_path = '' as $$ select private.save_security_label(p_org, p_project, p_request_id, p_guardrail, p_found, p_source, p_stage, p_action, p_score, p_verdict, p_note) $$;
revoke all on function public.save_security_label(uuid, uuid, text, text, text, text, text, text, real, text, text) from public, anon;
grant execute on function public.save_security_label(uuid, uuid, text, text, text, text, text, text, real, text, text) to authenticated;

create function private.delete_security_label(p_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare v_org uuid;
begin
  select org_id into v_org from public.security_labels where id = p_id;
  if v_org is null or not private.has_role(v_org, array['owner', 'admin']) then raise exception 'not allowed' using errcode = '42501'; end if;
  delete from public.security_labels where id = p_id;
end $$;
revoke all on function private.delete_security_label(uuid) from public, anon;
grant execute on function private.delete_security_label(uuid) to authenticated;
create function public.delete_security_label(p_id uuid) returns void
language sql security invoker set search_path = '' as $$ select private.delete_security_label(p_id) $$;
revoke all on function public.delete_security_label(uuid) from public, anon;
grant execute on function public.delete_security_label(uuid) to authenticated;

-- RLS: owners and admins read their organization's labels; every write goes through the functions
alter table public.security_labels enable row level security; alter table public.security_labels force row level security;
revoke all on public.security_labels from anon, authenticated;
grant select on public.security_labels to authenticated;
create policy security_labels_select on public.security_labels for select to authenticated using (private.has_role(org_id, array['owner', 'admin']));
create trigger security_labels_audit after insert or update or delete on public.security_labels
  for each row execute function private.audit_row();
