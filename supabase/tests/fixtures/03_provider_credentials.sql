-- BYOK credential fixtures for both orgs (real Vault secrets; the whole suite is rolled back)
insert into public.provider_credentials (org_id, provider, label, secret_id, key_hint)
select org_a, 'azure-openai', 'fixture-a', vault.create_secret('fixture-secret-aaaaaaaa', 'fx-a-' || org_a::text), '…aaaa' from ctx;
insert into public.provider_credentials (org_id, provider, label, secret_id, key_hint)
select org_b, 'azure-openai', 'fixture-b', vault.create_secret('fixture-secret-bbbbbbbb', 'fx-b-' || org_b::text), '…bbbb' from ctx;
