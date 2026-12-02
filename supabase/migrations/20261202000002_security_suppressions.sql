-- M6: a suppress list for known false alarms. An owner or admin looks at a finding on the Review page and says "never flag this again". We keep a KEYED HASH of the
-- text the finding came from (never the text): HMAC-SHA256 of the normalized chunk with a secret salt that belongs to the organization, computed by the gateway,
-- written to the security event as chunk_hash, and copied here by the dashboard. The gateway reads the list inside the effective policy and skips a model finding
-- whose hash is on it. Only the injection and harm models (they work on chunks of text) honor the list for now.
--   security_org_salts        one secret salt per organization; nobody reads it but the gateway (through the effective policy, service role only)
--   security_suppressions     the list. Owners and admins read it; every write goes through add_security_suppression / delete_security_suppression.
-- The effective policy gets "suppress": {"salt": "...", "items": [{"g":"injection","l":"injection.user","h":"<32 hex>"}]} (salt only for the gateway; at most 200 items,
-- newest first, unexpired, for the whole organization or this project). The policy base is kept as effective_security_policy_nosuppress.

create table public.security_org_salts (
  org_id uuid primary key references public.orgs(id) on delete cascade,
  salt   text not null default encode(extensions.gen_random_bytes(16), 'hex')
);
alter table public.security_org_salts enable row level security; alter table public.security_org_salts force row level security;
revoke all on public.security_org_salts from anon, authenticated;
insert into public.security_org_salts (org_id) select id from public.orgs on conflict do nothing;
create function private.new_org_salt() returns trigger language plpgsql security definer set search_path = '' as $$
begin insert into public.security_org_salts (org_id) values (new.id) on conflict do nothing; return new; end $$;
revoke all on function private.new_org_salt() from public, anon, authenticated;
create trigger orgs_new_salt after insert on public.orgs for each row execute function private.new_org_salt();

create table public.security_suppressions (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references public.orgs(id) on delete cascade,
  project_id  uuid references public.projects(id) on delete cascade,        -- null = the whole organization
  guardrail   text not null check (guardrail in ('injection', 'harm')),
  label       text not null check (char_length(label) between 1 and 60),
  chunk_hash  text not null check (chunk_hash ~ '^[0-9a-f]{32}$'),
  note        text not null default '' check (char_length(note) <= 200),
  created_by  uuid references auth.users(id) on delete set null,
  created_at  timestamptz not null default now(),
  expires_at  timestamptz
);
create unique index security_suppressions_one on public.security_suppressions (org_id, coalesce(project_id, '00000000-0000-0000-0000-000000000000'::uuid), guardrail, label, chunk_hash);
create index security_suppressions_org on public.security_suppressions (org_id, created_at desc);

create function private.add_security_suppression(p_org uuid, p_project uuid, p_guardrail text, p_label text, p_hash text, p_note text, p_days int) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  if p_org is null or not private.has_role(p_org, array['owner', 'admin']) then raise exception 'not allowed' using errcode = '42501'; end if;
  if p_project is not null and not exists (select 1 from public.projects where id = p_project and org_id = p_org) then raise exception 'not allowed' using errcode = '42501'; end if;
  if p_guardrail is null or p_guardrail not in ('injection', 'harm') then raise exception 'Only prompt injection and harmful content findings can be silenced.' using errcode = '22023'; end if;
  if p_label is null or char_length(p_label) not between 1 and 60 then raise exception 'Say what was found.' using errcode = '22023'; end if;
  if p_hash is null or p_hash !~ '^[0-9a-f]{32}$' then raise exception 'That finding has no fingerprint (it was recorded before this feature, or by a check that cannot be silenced).' using errcode = '22023'; end if;
  if char_length(coalesce(p_note, '')) > 200 then raise exception 'The note is too long (200 characters at most).' using errcode = '22023'; end if;
  if p_days is not null and p_days not between 1 and 365 then raise exception 'Choose 1 to 365 days, or no end date.' using errcode = '22023'; end if;
  if (select count(*) from public.security_suppressions where org_id = p_org) >= 200 then raise exception 'An organization can silence up to 200 findings. Remove some first.' using errcode = '22023'; end if;
  insert into public.security_suppressions as t (org_id, project_id, guardrail, label, chunk_hash, note, created_by, expires_at)
  values (p_org, p_project, p_guardrail, p_label, p_hash, coalesce(p_note, ''), auth.uid(), case when p_days is null then null else now() + make_interval(days => p_days) end)
  on conflict (org_id, coalesce(project_id, '00000000-0000-0000-0000-000000000000'::uuid), guardrail, label, chunk_hash) do update
    set note = excluded.note, created_by = excluded.created_by, expires_at = excluded.expires_at
  returning id into v_id;
  return v_id;
end $$;
revoke all on function private.add_security_suppression(uuid, uuid, text, text, text, text, int) from public, anon;
grant execute on function private.add_security_suppression(uuid, uuid, text, text, text, text, int) to authenticated;
create function public.add_security_suppression(p_org uuid, p_project uuid, p_guardrail text, p_label text, p_hash text, p_note text, p_days int) returns uuid
language sql security invoker set search_path = '' as $$ select private.add_security_suppression(p_org, p_project, p_guardrail, p_label, p_hash, p_note, p_days) $$;
revoke all on function public.add_security_suppression(uuid, uuid, text, text, text, text, int) from public, anon;
grant execute on function public.add_security_suppression(uuid, uuid, text, text, text, text, int) to authenticated;

create function private.delete_security_suppression(p_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare v_org uuid;
begin
  select org_id into v_org from public.security_suppressions where id = p_id;
  if v_org is null or not private.has_role(v_org, array['owner', 'admin']) then raise exception 'not allowed' using errcode = '42501'; end if;
  delete from public.security_suppressions where id = p_id;
end $$;
revoke all on function private.delete_security_suppression(uuid) from public, anon;
grant execute on function private.delete_security_suppression(uuid) to authenticated;
create function public.delete_security_suppression(p_id uuid) returns void
language sql security invoker set search_path = '' as $$ select private.delete_security_suppression(p_id) $$;
revoke all on function public.delete_security_suppression(uuid) from public, anon;
grant execute on function public.delete_security_suppression(uuid) to authenticated;

alter table public.security_suppressions enable row level security; alter table public.security_suppressions force row level security;
revoke all on public.security_suppressions from anon, authenticated;
grant select on public.security_suppressions to authenticated;
create policy security_suppressions_select on public.security_suppressions for select to authenticated using (private.has_role(org_id, array['owner', 'admin']));
create trigger security_suppressions_audit after insert or update or delete on public.security_suppressions
  for each row execute function private.audit_row();

-- what the effective policy carries: the list, and for the gateway (service role) the salt it needs to compute fingerprints
create function private.suppress_part(p_org uuid, p_project uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_strip_nulls(jsonb_build_object(
    'salt', case when coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '') = 'service_role' then (select s.salt from public.security_org_salts s where s.org_id = p_org) end,
    'items', (select jsonb_agg(jsonb_build_object('g', x.guardrail, 'l', x.label, 'h', x.chunk_hash)) from (
                select guardrail, label, chunk_hash from public.security_suppressions
                where org_id = p_org and (project_id is null or project_id = p_project) and (expires_at is null or expires_at > now())
                order by created_at desc limit 200) x)))
$$;
revoke all on function private.suppress_part(uuid, uuid) from public, anon;
grant execute on function private.suppress_part(uuid, uuid) to authenticated, service_role;

alter function public.effective_security_policy(public.projects) rename to effective_security_policy_nosuppress;
create function public.effective_security_policy(p public.projects) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select case when b.pol is null then null
              else b.pol || case when sp = '{}'::jsonb then '{}'::jsonb else jsonb_build_object('suppress', sp) end end
  from (select public.effective_security_policy_nosuppress(p) as pol) b, (select private.suppress_part(p.org_id, p.id) as sp) s
$$;
revoke all on function public.effective_security_policy_nosuppress(public.projects) from public, anon;
grant execute on function public.effective_security_policy_nosuppress(public.projects) to authenticated, service_role;
revoke all on function public.effective_security_policy(public.projects) from public, anon;
grant execute on function public.effective_security_policy(public.projects) to authenticated, service_role;
