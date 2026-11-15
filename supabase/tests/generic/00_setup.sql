-- Generic RLS suite setup. Everything runs in ONE transaction that is rolled back.
begin;
insert into auth.users (id, email) values
 ('00000000-0000-0000-0000-00000000aa01','tenant-a@t.test'),
 ('00000000-0000-0000-0000-00000000bb01','tenant-b@t.test');
-- the signup trigger created one org per user (each user is its owner)
create temp table ctx as select
  '00000000-0000-0000-0000-00000000aa01'::uuid as user_a,
  '00000000-0000-0000-0000-00000000bb01'::uuid as user_b,
  (select org_id from public.org_members where user_id='00000000-0000-0000-0000-00000000aa01') as org_a,
  (select org_id from public.org_members where user_id='00000000-0000-0000-0000-00000000bb01') as org_b;
