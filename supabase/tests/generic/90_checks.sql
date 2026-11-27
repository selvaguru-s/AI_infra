-- Generic cross-tenant checks over EVERY table in public. New tables are picked up automatically.
-- A table without an org_id column must be listed in global_tables (deliberately shared data).
do $$
declare
  global_tables text[] := array['models','model_aliases','model_routes','billing_settings','platform_admins','payment_events','providers','catalog_changes','tunable_base_models','tunable_base_model_changes','teacher_models'];  -- deliberately shared platform data
  org_a uuid; org_b uuid; ua uuid; ub uuid;
  t record; p record; n bigint; i int;
  attacker uuid; victim uuid; own uuid;
  failures text[] := '{}';
  tables_checked int := 0;
begin
  select c.org_a, c.org_b, c.user_a, c.user_b into org_a, org_b, ua, ub from pg_temp.ctx c;

  -- global structural rules
  for p in select fn.proname from pg_proc fn join pg_namespace s on s.oid = fn.pronamespace
           where s.nspname = 'public' and fn.prosecdef loop
    failures := failures || format('SECURITY DEFINER function in public schema: %s (move to private schema)', p.proname);
  end loop;
  for p in select c.relname from pg_class c join pg_namespace s on s.oid = c.relnamespace
           where s.nspname = 'public' and c.relkind = 'v'
             and not coalesce((select option_value = 'true' from pg_options_to_table(c.reloptions)
                               where option_name = 'security_invoker'), false) loop
    failures := failures || format('view %s lacks security_invoker=true (bypasses RLS)', p.relname);
  end loop;
  for p in select c.relname from pg_class c join pg_namespace s on s.oid = c.relnamespace
           where s.nspname = 'public' and c.relkind = 'm' loop
    failures := failures || format('materialized view %s in public schema (ignores RLS)', p.relname);
  end loop;

  for t in
    select c.relname, c.relrowsecurity, c.relforcerowsecurity,
           case when c.relname = 'orgs' then 'id'
                when exists (select 1 from pg_attribute a where a.attrelid = c.oid
                             and a.attname = 'org_id' and not a.attisdropped) then 'org_id' end as tkey
    from pg_class c join pg_namespace s on s.oid = c.relnamespace
    where s.nspname = 'public' and c.relkind in ('r','p') and c.relname <> 'schema_migrations'
    order by c.relname
  loop
    tables_checked := tables_checked + 1;
    if t.tkey is null and not (t.relname = any (global_tables)) then
      failures := failures || format('%s: no org_id column and not in global_tables', t.relname); continue;
    end if;
    if not t.relrowsecurity or not t.relforcerowsecurity then
      failures := failures || format('%s: RLS not enabled+forced', t.relname); continue;
    end if;

    -- policy hygiene
    for p in select policyname, cmd, roles, qual, with_check from pg_policies
             where schemaname = 'public' and tablename = t.relname loop
      if p.roles && array['public','anon']::name[] then
        failures := failures || format('%s: policy %s applies to public/anon', t.relname, p.policyname); end if;
      if coalesce(p.qual,'') ilike '%user_metadata%' or coalesce(p.with_check,'') ilike '%user_metadata%' then
        failures := failures || format('%s: policy %s trusts user_metadata', t.relname, p.policyname); end if;
      if p.cmd = 'UPDATE' and p.with_check is null then
        failures := failures || format('%s: UPDATE policy %s has no WITH CHECK', t.relname, p.policyname); end if;
    end loop;

    if t.relname = any (global_tables) then   -- shared data: RLS + hygiene + anon only; see module tests for visibility rules
      execute 'set local role anon';
      begin
        execute format('select count(*) from public.%I', t.relname) into n;
        if n > 0 then failures := failures || format('%s: anon can read rows', t.relname); end if;
      exception when insufficient_privilege then null; end;
      execute 'reset role';
      continue;
    end if;

    -- fixtures must exist for both tenants, else the attack checks would pass vacuously
    execute format('select count(*) from public.%I where %I = $1', t.relname, t.tkey) into n using org_a;
    if n = 0 then failures := failures || format('%s: no fixture rows for org A (add a numbered file in supabase/tests/fixtures/, parents first)', t.relname); continue; end if;
    execute format('select count(*) from public.%I where %I = $1', t.relname, t.tkey) into n using org_b;
    if n = 0 then failures := failures || format('%s: no fixture rows for org B (add a numbered file in supabase/tests/fixtures/, parents first)', t.relname); continue; end if;

    -- attack from both directions: A -> B, then B -> A
    for i in 1..2 loop
      if i = 1 then attacker := ua; victim := org_b; own := org_a; else attacker := ub; victim := org_a; own := org_b; end if;
      perform set_config('request.jwt.claims', json_build_object('sub', attacker, 'role', 'authenticated')::text, true);
      perform set_config('request.jwt.claim.sub', attacker::text, true);
      execute 'set local role authenticated';

      begin  -- read victim rows
        execute format('select count(*) from public.%I where %I = $1', t.relname, t.tkey) into n using victim;
        if n > 0 then failures := failures || format('%s: tenant can READ %s rows of another tenant', t.relname, n); end if;
      exception when insufficient_privilege then null; end;

      begin  -- sanity: tenant sees own rows (guards against a vacuous pass)
        execute format('select count(*) from public.%I where %I = $1', t.relname, t.tkey) into n using own;
        if n = 0 then failures := failures || format('%s: tenant cannot read its own rows (check grants/policies)', t.relname); end if;
      exception when insufficient_privilege then null; end;

      begin  -- update victim rows
        execute format('update public.%I set %I = %I where %I = $1', t.relname, t.tkey, t.tkey, t.tkey) using victim;
        get diagnostics n = row_count;
        if n > 0 then failures := failures || format('%s: tenant can UPDATE rows of another tenant', t.relname); end if;
      exception when insufficient_privilege then null; end;

      begin  -- delete victim rows
        execute format('delete from public.%I where %I = $1', t.relname, t.tkey) using victim;
        get diagnostics n = row_count;
        if n > 0 then failures := failures || format('%s: tenant can DELETE rows of another tenant', t.relname); end if;
      exception when insufficient_privilege then null; end;

      if t.tkey = 'org_id' then
        begin  -- move own rows into the other tenant (needs WITH CHECK)
          execute format('update public.%I set org_id = $1 where org_id = $2', t.relname) using victim, own;
          get diagnostics n = row_count;
          if n > 0 then raise exception 'moved'; end if;
        exception
          when insufficient_privilege or unique_violation or foreign_key_violation then null;
          when raise_exception then failures := failures || format('%s: tenant can MOVE rows into another tenant (missing WITH CHECK)', t.relname);
        end;
      end if;
      execute 'reset role';
    end loop;

    execute 'set local role anon';
    begin
      execute format('select count(*) from public.%I', t.relname) into n;
      if n > 0 then failures := failures || format('%s: anon can read rows', t.relname); end if;
    exception when insufficient_privilege then null; end;
    execute 'reset role';
  end loop;

  if cardinality(failures) > 0 then
    raise exception E'RLS CHECK FAILED:\n  - %', array_to_string(failures, E'\n  - ');
  end if;
  raise notice 'generic RLS checks passed for % tables', tables_checked;
end $$;
