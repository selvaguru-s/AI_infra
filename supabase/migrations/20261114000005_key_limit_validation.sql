-- Module 1.15: validate the per-key limit settings when they are SAVED (the gateway also fails closed on junk).

create function private.valid_ip_list(p text[]) returns boolean
language plpgsql immutable set search_path = ''
as $$
declare e text;
begin
  if p is null then return true; end if;
  if cardinality(p) > 100 then return false; end if;
  foreach e in array p loop
    begin
      perform e::inet;            -- accepts "203.0.113.9", "203.0.113.0/24", "2001:db8::/32"
    exception when others then
      return false;
    end;
  end loop;
  return true;
end $$;

create function private.valid_model_list(p text[]) returns boolean
language plpgsql immutable set search_path = ''
as $$
declare e text;
begin
  if p is null then return true; end if;
  if cardinality(p) > 200 then return false; end if;
  foreach e in array p loop
    if e is null or e !~ '^[a-z0-9*][a-z0-9._/*-]{0,99}$' then return false; end if;   -- names, trailing-* patterns, "*"
  end loop;
  return true;
end $$;

revoke all on function private.valid_ip_list(text[]), private.valid_model_list(text[]) from public, anon;
grant execute on function private.valid_ip_list(text[]), private.valid_model_list(text[]) to authenticated, service_role;

alter table public.api_keys
  add constraint api_keys_ip_allowlist_valid check (private.valid_ip_list(ip_allowlist)),
  add constraint api_keys_allowed_models_valid check (private.valid_model_list(allowed_models));
