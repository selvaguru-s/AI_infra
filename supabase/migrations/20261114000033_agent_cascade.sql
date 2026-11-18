-- Module 3.14a: model cascade. An agent can name a cheap model that answers first; the gateway checks the answer and,
-- when a check fails, retries once on the agent's normal ("strong") model. Stored as one jsonb object on the agent:
--   {"model": "gpt-5-nano", "checks": ["empty", "refusal", "json"]}   ({} = no cascade; "checks" missing = all three)
-- The table's grants and RLS policies already cover the new column (agents: owners, admins, developers write; analysts read).

create function private.valid_cascade(c jsonb) returns boolean language sql immutable set search_path = ''
as $$
  select jsonb_typeof(c) = 'object' and pg_column_size(c) <= 1024 and (
    c = '{}'::jsonb or (
      c ? 'model'
      and jsonb_typeof(c -> 'model') = 'string'
      and private.valid_model_name(c ->> 'model')
      and (c - 'model' - 'checks') = '{}'::jsonb
      and (not c ? 'checks' or (
        jsonb_typeof(c -> 'checks') = 'array'
        and jsonb_array_length(c -> 'checks') <= 3
        and not exists (select 1 from jsonb_array_elements(c -> 'checks') e where e not in ('"empty"'::jsonb, '"refusal"'::jsonb, '"json"'::jsonb))
      ))
    )
  )
$$;

alter table public.model_profiles add column cascade jsonb not null default '{}' check (private.valid_cascade(cascade));

comment on column public.model_profiles.cascade is 'Cascade settings (module 3.14a): {"model": cheap model, "checks": [empty, refusal, json]}; {} = off.';
