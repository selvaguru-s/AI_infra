-- Module 1.14 test: BYOK credentials (Vault) + credential modes. One transaction, rolled back.
\set ON_ERROR_STOP on
begin;
create function pg_temp.as_user(u uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u::text, true);
  execute 'set local role authenticated';
end $$;
create function pg_temp.as_service() returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
  execute 'set local role service_role';
end $$;
create function pg_temp.reset() returns void language plpgsql as $$ begin execute 'reset role'; end $$;
create function pg_temp.check(ok boolean, msg text) returns void language plpgsql as $$
begin if ok is not true then raise exception 'FAIL: %', msg; end if; raise notice 'ok: %', msg; end $$;
create function pg_temp.denied(q text, msg text, state text default '42501') returns void language plpgsql as $$
begin
  begin execute q;
  exception when others then
    if sqlstate = state then raise notice 'ok: %', msg; return; end if;
    raise exception 'FAIL: % (got % %)', msg, sqlstate, sqlerrm;
  end;
  raise exception 'FAIL: % (no error)', msg;
end $$;

insert into auth.users (id, email) values
 ('00000000-0000-0000-0000-0000000000a1','a1@t.test'),('00000000-0000-0000-0000-0000000000b1','b1@t.test'),
 ('00000000-0000-0000-0000-0000000000a2','a2@t.test'),('00000000-0000-0000-0000-0000000000a3','a3@t.test'),
 ('00000000-0000-0000-0000-0000000000a4','a4@t.test'),('00000000-0000-0000-0000-0000000000a5','a5@t.test');
select org_id as org_a from public.org_members where user_id='00000000-0000-0000-0000-0000000000a1' \gset
select org_id as org_b from public.org_members where user_id='00000000-0000-0000-0000-0000000000b1' \gset
-- their personal orgs go too: an org may never be left without an owner (private.keep_one_owner)
delete from public.orgs where id in (select org_id from public.org_members where role = 'owner' and user_id in ('00000000-0000-0000-0000-0000000000a2','00000000-0000-0000-0000-0000000000a3','00000000-0000-0000-0000-0000000000a4','00000000-0000-0000-0000-0000000000a5'));
delete from public.org_members where user_id in ('00000000-0000-0000-0000-0000000000a2','00000000-0000-0000-0000-0000000000a3','00000000-0000-0000-0000-0000000000a4','00000000-0000-0000-0000-0000000000a5');
insert into public.org_members values (:'org_a','00000000-0000-0000-0000-0000000000a2','developer'),(:'org_a','00000000-0000-0000-0000-0000000000a3','admin'),
  (:'org_a','00000000-0000-0000-0000-0000000000a4','billing'),(:'org_a','00000000-0000-0000-0000-0000000000a5','analyst');
insert into public.projects (org_id, name) values (:'org_a', 'pa');
select id as proj_a from public.projects where org_id = :'org_a' \gset

-- ================= creating credentials =================
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select id as c1, key_hint as hint1 from public.create_provider_credential(:'org_a', 'azure-openai', 'prod key', 'sk-test-SECRETVALUE-cdef', 'https://t.openai.azure.com') \gset
select pg_temp.check(:'hint1' = '…cdef', 'owner creates a credential; only the last 4 characters come back as a hint');
select pg_temp.check((select count(*) from public.provider_credentials where org_id = :'org_a' and provider = 'azure-openai' and revoked_at is null) = 1, 'owner can read credential metadata');
select pg_temp.denied('select secret_id from public.provider_credentials', 'secret_id column is unreadable');
select pg_temp.denied('select * from public.provider_credentials', 'select * is denied (secret_id column)');
select pg_temp.denied('select * from vault.decrypted_secrets', 'tenants cannot read decrypted Vault secrets');
select pg_temp.denied('select * from vault.secrets', 'tenants cannot read Vault secrets');
select pg_temp.denied(format('insert into public.provider_credentials (org_id, provider, key_hint, secret_id) values (%L, ''azure-openai'', ''x'', gen_random_uuid())', :'org_a'), 'direct INSERT denied (must use create_provider_credential)');
select pg_temp.denied('update public.provider_credentials set key_hint = ''x''', 'direct UPDATE denied');
select pg_temp.denied('delete from public.provider_credentials', 'direct DELETE denied');
select pg_temp.denied(format('select * from public.get_provider_credentials(%L, ''azure-openai'')', :'org_a'), 'tenants cannot read decrypted credentials (service_role only)');
select pg_temp.reset();

-- the secret is in Vault, decryptable, and nowhere else
select pg_temp.check((select s.decrypted_secret = 'sk-test-SECRETVALUE-cdef' from public.provider_credentials c join vault.decrypted_secrets s on s.id = c.secret_id where c.id = :'c1'), 'the secret is stored (encrypted) in Vault');
select pg_temp.check(not exists (select 1 from public.provider_credentials c where to_jsonb(c)::text like '%SECRETVALUE%'), 'the secret is not in the credentials row');
select pg_temp.check(not exists (select 1 from public.audit_log l where l::text like '%SECRETVALUE%'), 'the secret is not in the audit log');
select pg_temp.check((select count(*) from public.audit_log where action = 'provider_credentials.insert' and org_id = :'org_a') = 1, 'creating a credential is audited');

-- ================= roles =================
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a3');  -- admin
select pg_temp.check((select count(*) from public.provider_credentials where org_id = :'org_a') = 1, 'admin can read credential metadata');
-- the admin saves the key again (a customer has ONE Azure key: this replaces the owner's); the rest of the suite continues with it
select id as c1, key_hint as hint_admin from public.create_provider_credential(:'org_a', 'azure-openai', 'admin key', 'sk-test-SECRETVALUE-cdef', 'https://t.openai.azure.com') \gset
select pg_temp.check(:'hint_admin' = '…cdef', 'admin can create a credential');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a2');  -- developer
select pg_temp.check((select count(*) from public.provider_credentials) = 0, 'developer cannot see credentials');
select pg_temp.denied(format('select * from public.create_provider_credential(%L, ''azure-openai'', null, ''AIza-dev-key-123456'', ''https://t.openai.azure.com'')', :'org_a'), 'developer cannot create credentials');
select pg_temp.denied(format('select public.revoke_provider_credential(%L)', :'c1'), 'developer cannot revoke credentials');
select pg_temp.check((select public.can_manage_provider_credentials(:'org_a')) = false, 'can_manage is false for a developer');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a4');  -- billing
select pg_temp.denied(format('select * from public.create_provider_credential(%L, ''azure-openai'', null, ''AIza-bill-key-123456'', ''https://t.openai.azure.com'')', :'org_a'), 'billing cannot create credentials');
select pg_temp.reset();
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a5');  -- analyst
select pg_temp.check((select count(*) from public.provider_credentials) = 0, 'analyst cannot see credentials');
select pg_temp.reset();

-- ================= cross tenant =================
select pg_temp.as_user('00000000-0000-0000-0000-0000000000b1');
select pg_temp.check((select count(*) from public.provider_credentials where org_id = :'org_a') = 0, 'B cannot see A credentials');
select pg_temp.denied(format('select * from public.create_provider_credential(%L, ''azure-openai'', null, ''sk-evil-key-12345678'', ''https://t.openai.azure.com'')', :'org_a'), 'B cannot create a credential in org A');
select pg_temp.denied(format('select public.revoke_provider_credential(%L)', :'c1'), 'B cannot revoke A credentials');
select pg_temp.check((select public.can_manage_provider_credentials(:'org_a')) = false, 'can_manage is false across tenants');
select pg_temp.check((select public.can_manage_provider_credentials(:'org_b')) = true, 'can_manage is true for the owner of the org');
select pg_temp.reset();
set local role anon;
select pg_temp.denied(format('select * from public.create_provider_credential(%L, ''azure-openai'', null, ''sk-anon-key-1234567'', ''https://t.openai.azure.com'')', :'org_a'), 'anon cannot create credentials');
select pg_temp.denied(format('select * from public.get_provider_credentials(%L, ''azure-openai'')', :'org_a'), 'anon cannot read credentials');
select pg_temp.reset();

-- ================= service role (the gateway) =================
select pg_temp.as_service();
select pg_temp.check((select secret from public.get_provider_credentials(:'org_a', 'azure-openai')) = 'sk-test-SECRETVALUE-cdef', 'service role reads the decrypted key for the right org and provider');
select pg_temp.check((select count(*) from public.get_provider_credentials(:'org_b', 'azure-openai')) = 0 and (select count(*) from public.get_provider_credentials(:'org_a', 'azure-eastus2')) = 0, 'no key for another org or an unconfigured provider');
select public.mark_provider_credential_validated(:'c1');
select pg_temp.reset();
select pg_temp.check((select validated_at is not null from public.provider_credentials where id = :'c1'), 'service role can mark a credential validated');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select pg_temp.denied(format('select public.mark_provider_credential_validated(%L)', :'c1'), 'tenants cannot mark credentials validated');
select pg_temp.reset();

-- ================= validation inside the database =================
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select pg_temp.denied(format('select * from public.create_provider_credential(%L, ''mistral'', null, ''sk-abcdefgh12345'', ''https://t.openai.azure.com'')', :'org_a'), 'unknown provider rejected', '22023');
select pg_temp.denied(format('select * from public.create_provider_credential(%L, ''azure-openai'', null, ''short'', ''https://t.openai.azure.com'')', :'org_a'), 'too-short key rejected', '22023');
select pg_temp.denied(format('select * from public.create_provider_credential(%L, ''azure-openai'', null, ''sk-has space-in-it'', ''https://t.openai.azure.com'')', :'org_a'), 'key with whitespace rejected', '22023');
select pg_temp.denied(format('select * from public.create_provider_credential(%L, ''openai'', null, ''sk-abcdefgh12345'', ''https://x.example.com'')', :'org_a'), 'a provider that is not an Azure resource is rejected (Z5b)', '22023');
select pg_temp.denied(format('select * from public.create_provider_credential(%L, ''azure-openai'', null, ''azurekey12345678'')', :'org_a'), 'azure needs an endpoint', '22023');
select pg_temp.denied(format('select * from public.create_provider_credential(%L, ''azure-openai'', null, ''azurekey12345678'', ''http://res.openai.azure.com'')', :'org_a'), 'azure endpoint must be https', '22023');
select pg_temp.denied(format('select * from public.create_provider_credential(%L, ''azure-openai'', null, ''azurekey12345678'', ''https://evil.example.com'')', :'org_a'), 'azure endpoint must be an Azure host (SSRF guard)', '22023');
select pg_temp.denied(format('select * from public.create_provider_credential(%L, ''azure-openai'', null, ''azurekey12345678'', ''https://res.openai.azure.com.evil.com'')', :'org_a'), 'look-alike hosts rejected', '22023');
select pg_temp.denied(format('select * from public.create_provider_credential(%L, ''azure-openai'', null, ''azurekey12345678'', ''https://169.254.169.254'')', :'org_a'), 'metadata/internal addresses rejected', '22023');
select pg_temp.check((select base_url from public.create_provider_credential(:'org_a', 'azure-openai', 'azure', 'azurekey12345678', 'https://my-res.openai.azure.com')) = 'https://my-res.openai.azure.com', 'a real Azure endpoint is accepted');
select pg_temp.reset();

-- ================= rotation: one active key per provider =================
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select id as c2 from public.create_provider_credential(:'org_a', 'azure-openai', 'rotated', 'sk-test-NEWSECRET-9999', 'https://t.openai.azure.com') \gset
select pg_temp.reset();
select pg_temp.check((select revoked_at is not null and secret_id is null from public.provider_credentials where id = :'c1'), 'creating a new key revokes the previous one');
select pg_temp.check(not exists (select 1 from vault.decrypted_secrets where decrypted_secret = 'sk-test-SECRETVALUE-cdef'), 'the OLD secret is deleted from Vault');
select pg_temp.check((select count(*) from public.provider_credentials where org_id = :'org_a' and provider = 'azure-openai' and revoked_at is null) = 1, 'exactly one active credential per (org, provider)');
select pg_temp.as_service();
select pg_temp.check((select count(*) = 1 and bool_and(secret = 'sk-test-NEWSECRET-9999') from public.get_provider_credentials(:'org_a', 'azure-openai')), 'the gateway only ever sees the active key');
select pg_temp.reset();

-- ================= revoke =================
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a3');  -- admin revokes
select public.revoke_provider_credential(:'c2');
select pg_temp.reset();
select pg_temp.check((select revoked_at is not null and secret_id is null from public.provider_credentials where id = :'c2'), 'revoke marks the row and drops the secret reference');
select pg_temp.check(not exists (select 1 from vault.decrypted_secrets where decrypted_secret = 'sk-test-NEWSECRET-9999'), 'revoke deletes the secret from Vault immediately');
select pg_temp.as_service();
select pg_temp.check((select count(*) from public.get_provider_credentials(:'org_a', 'azure-openai')) = 0, 'a revoked credential is gone for the gateway');
select pg_temp.reset();

-- ================= deleting an org purges its secrets =================
select pg_temp.as_user('00000000-0000-0000-0000-0000000000b1');
select pg_temp.check((select count(*) from public.create_provider_credential(:'org_b', 'azure-openai', null, 'sk-deepseek-ORGBSECRET', 'https://t.openai.azure.com')) = 1, 'B stores a key');
select pg_temp.reset();
select pg_temp.check(exists (select 1 from vault.decrypted_secrets where decrypted_secret = 'sk-deepseek-ORGBSECRET'), 'it is in Vault');
delete from public.orgs where id = :'org_b';
select pg_temp.check(not exists (select 1 from vault.decrypted_secrets where decrypted_secret = 'sk-deepseek-ORGBSECRET' or decrypted_secret = 'fixture-secret-bbbbbbbb'), 'deleting an org purges all its secrets from Vault');

-- ================= credential modes =================
select pg_temp.check((select credential_mode = 'platform' and byok_fallback_to_platform = false from public.orgs where id = :'org_a'), 'new orgs default to platform mode, BYOK fallback off');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a3');  -- admin
update public.orgs set credential_mode = 'hybrid', byok_fallback_to_platform = true where id = :'org_a';
select pg_temp.denied('update public.orgs set plan = ''enterprise''', 'an org admin cannot change their own plan');
select pg_temp.denied('update public.orgs set region = ''eu''', 'nor the data region');
select pg_temp.denied('update public.orgs set credential_mode = ''nonsense''', 'invalid mode rejected', '23514');
update public.projects set credential_mode = 'byok' where id = :'proj_a';
select pg_temp.reset();
select pg_temp.check((select credential_mode = 'hybrid' and byok_fallback_to_platform from public.orgs where id = :'org_a'), 'admin can set the org mode and fallback');
select pg_temp.check((select credential_mode = 'byok' and byok_fallback_to_platform is null from public.projects where id = :'proj_a'), 'admin can set a project mode (null fallback = inherit)');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a2');  -- developer
update public.orgs set credential_mode = 'platform' where id = :'org_a';
select pg_temp.reset();
select pg_temp.check((select credential_mode = 'hybrid' from public.orgs where id = :'org_a'), 'a developer cannot change the org mode');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a2');
select id as k1 from public.create_api_key(:'org_a', :'proj_a', 'mode-key', 'live', '{"credential_mode":"byok","byok_fallback_to_platform":true}') \gset
select pg_temp.check((select credential_mode = 'byok' and byok_fallback_to_platform from public.api_keys where id = :'k1'), 'keys can be created with a mode');
update public.api_keys set credential_mode = 'platform' where id = :'k1';
select pg_temp.check((select credential_mode = 'platform' from public.api_keys where id = :'k1'), 'a developer can change a key''s mode');
update public.api_keys set credential_mode = 'byok' where id = :'k1';
select id as k2 from public.rotate_api_key(:'k1') \gset
select pg_temp.check((select credential_mode = 'byok' and byok_fallback_to_platform from public.api_keys where id = :'k2'), 'rotation keeps the credential mode and fallback (a rotated key must not change who pays)');
select pg_temp.denied('update public.api_keys set credential_mode = ''bogus''', 'invalid key mode rejected', '23514');
select pg_temp.reset();
rollback;
\echo BYOK 1.14 TESTS PASSED
