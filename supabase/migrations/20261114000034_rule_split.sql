-- Module 3.14b: a rule can apply to only a share of the requests it matches (a canary). split_pct = 100 is a normal rule; 10 means
-- "10% of matching requests use this rule, the other 90% go on as if the rule did not exist". Only "model" rules can be split.
alter table public.model_rules
  add column split_pct smallint not null default 100 check (split_pct between 1 and 100),
  add constraint model_rules_split_only_model check (split_pct = 100 or action = 'model');
comment on column public.model_rules.split_pct is 'Canary share of matching requests (1-99); 100 = every matching request. Only for action = model.';
