-- Module 1.1 RLS test. Runs in one transaction and rolls back; leaves no data.
\set ON_ERROR_STOP on
begin;

create function pg_temp.as_user(u uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u::text, true);
  execute 'set local role authenticated';
end $$;
create function pg_temp.reset() returns void language plpgsql as $$
begin execute 'reset role'; end $$;
create function pg_temp.check(ok boolean, msg text) returns void language plpgsql as $$
begin if not ok then raise exception 'FAIL: %', msg; end if; raise notice 'ok: %', msg; end $$;

-- fixtures: users A (owner of orgA), B (owner of orgB), plus extra members in orgA
insert into auth.users (id, email) values
 ('00000000-0000-0000-0000-0000000000a1','a@t.test'),('00000000-0000-0000-0000-0000000000b1','b@t.test'),
 ('00000000-0000-0000-0000-0000000000a2','dev@t.test'),('00000000-0000-0000-0000-0000000000a3','adm@t.test'),
 ('00000000-0000-0000-0000-0000000000a4','bill@t.test');
-- trigger made one org per user; move the extra users into A's org with roles
create temp table ctx as select
 (select org_id from public.org_members where user_id='00000000-0000-0000-0000-0000000000a1') as org_a,
 (select org_id from public.org_members where user_id='00000000-0000-0000-0000-0000000000b1') as org_b;
grant select on ctx to authenticated;
-- their personal orgs go too: an org may never be left without an owner (private.keep_one_owner)
delete from public.orgs where id in (select org_id from public.org_members where role = 'owner' and user_id in ('00000000-0000-0000-0000-0000000000a2','00000000-0000-0000-0000-0000000000a3','00000000-0000-0000-0000-0000000000a4'));
delete from public.org_members where user_id in ('00000000-0000-0000-0000-0000000000a2','00000000-0000-0000-0000-0000000000a3','00000000-0000-0000-0000-0000000000a4');
insert into public.org_members select org_a,'00000000-0000-0000-0000-0000000000a2','developer' from ctx;
insert into public.org_members select org_a,'00000000-0000-0000-0000-0000000000a3','admin' from ctx;
insert into public.org_members select org_a,'00000000-0000-0000-0000-0000000000a4','billing' from ctx;
insert into public.projects (org_id,name) select org_a,'pa' from ctx union all select org_b,'pb' from ctx;

-- A sees only org A
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select pg_temp.check((select count(*) from public.orgs)=1 and (select id from public.orgs)=(select org_a from ctx), 'owner A sees only own org');
select pg_temp.check((select count(*) from public.projects where org_id=(select org_b from ctx))=0, 'A cannot read B projects');
select pg_temp.check((select count(*) from public.org_members where org_id=(select org_b from ctx))=0, 'A cannot read B members');
update public.orgs set name='hacked' where id=(select org_b from ctx);
select pg_temp.reset();
select pg_temp.check((select name from public.orgs where id=(select org_b from ctx)) <> 'hacked', 'A cannot update B org');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select pg_temp.check((select count(*) from public.projects)=1, 'A sees own project');
-- A cannot insert a project into B, nor add itself to B
do $$ begin
  begin insert into public.projects(org_id,name) select org_b,'x' from ctx; raise exception 'FAIL: cross-org project insert allowed';
  exception when insufficient_privilege then raise notice 'ok: cross-org project insert blocked'; end;
  begin insert into public.org_members select org_b,'00000000-0000-0000-0000-0000000000a1','owner' from ctx; raise exception 'FAIL: self-join B allowed';
  exception when insufficient_privilege then raise notice 'ok: cannot add self to org B'; end;
end $$;
select pg_temp.reset();

-- roles within org A
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a2'); -- developer
select pg_temp.check((select count(*) from public.projects)=1, 'developer reads projects');
do $$ begin
  begin insert into public.projects(org_id,name) select org_a,'dev-made' from ctx; raise exception 'FAIL: developer created project';
  exception when insufficient_privilege then raise notice 'ok: developer cannot create project'; end;
end $$;
update public.orgs set name='dev-edit';
select pg_temp.reset();
select pg_temp.check((select name from public.orgs where id=(select org_a from ctx)) <> 'dev-edit', 'developer cannot edit org');

select pg_temp.as_user('00000000-0000-0000-0000-0000000000a4'); -- billing
select pg_temp.check((select count(*) from public.projects)=0, 'billing cannot read projects');
select pg_temp.check((select count(*) from public.orgs)=1, 'billing reads own org');
select pg_temp.reset();

select pg_temp.as_user('00000000-0000-0000-0000-0000000000a3'); -- admin
insert into public.projects(org_id,name) select org_a,'adm-made' from ctx;
do $$ begin
  begin insert into public.org_members select org_a,'00000000-0000-0000-0000-0000000000b1','owner' from ctx; raise exception 'FAIL: admin granted owner';
  exception when insufficient_privilege then raise notice 'ok: admin cannot grant owner'; end;
end $$;
update public.org_members set role='developer' where user_id='00000000-0000-0000-0000-0000000000a1';
select pg_temp.reset();
select pg_temp.check((select role from public.org_members where user_id='00000000-0000-0000-0000-0000000000a1')='owner', 'admin cannot demote owner');

-- anon has no access at all
do $$ begin
  set local role anon;
  begin perform count(*) from public.orgs; raise exception 'FAIL: anon read orgs';
  exception when insufficient_privilege then raise notice 'ok: anon blocked'; end;
end $$;
select pg_temp.reset();
rollback;
\echo ALL RLS TESTS PASSED
