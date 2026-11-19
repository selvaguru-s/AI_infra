-- Module 1.21c: Amazon Bedrock routes. Conventions (like the Azure catalog, migration 15):
--   * a bedrock route's provider_model_id is the Bedrock model id or cross-region inference profile ("us.anthropic.claude-...-v1:0").
--   * Bedrock is a SECOND route (priority 2) for models another provider already serves first: Claude (Anthropic first), Llama and
--     Mistral Large 4 (Azure first). So nothing changes for existing traffic; Bedrock is the failover.
--   * Amazon Nova and Mistral Large (2407) are served by Bedrock only (priority 1).
--   * NOTHING here is verified (verified_at stays null): ids and prices are placeholders to check against the AWS console and price list
--     (platform admins can edit prices on Platform pricing > Model prices; fix a wrong model id with an update of provider_model_id).

create temporary table bedrock_routes (public_name text, model_id text, input_price numeric, output_price numeric, cached_price numeric);
insert into bedrock_routes values
  ('claude-opus-5-5',        'us.anthropic.claude-opus-5-5-v1:0',   5.00, 25.00, 0.50),
  ('claude-sonnet-5-5',      'us.anthropic.claude-sonnet-5-5-v1:0', 3.00, 15.00, 0.30),
  ('claude-haiku-5-5',       'us.anthropic.claude-haiku-5-5-v1:0',  1.00,  5.00, 0.10),
  ('llama-3.3-70b-instruct', 'us.meta.llama3-3-70b-instruct-v1:0',  0.72,  0.72, null),
  ('llama-4-maverick',       'us.meta.llama4-maverick-17b-instruct-v1:0', 0.24, 0.97, null),
  ('mistral-large-4-latest', 'mistral.mistral-large-4-v1:0',        2.00,  6.00, null);

insert into public.model_routes (model_id, provider, provider_model_id, priority, input_price, output_price, cached_input_price, region)
select m.id, 'bedrock', b.model_id, 2, b.input_price, b.output_price, b.cached_price, 'us'
  from bedrock_routes b join public.models m on m.public_name = b.public_name and m.owner_org_id is null
on conflict (model_id, provider, provider_model_id) do nothing;
drop table bedrock_routes;

-- models only Bedrock serves
create temporary table bedrock_seed (
  public_name text, model_id text, display_name text, vendor text, family text, description text, context_length int, max_output int,
  inputs text[], caps jsonb, input_price numeric, output_price numeric
);
insert into bedrock_seed values
 ('amazon-nova-pro',   'us.amazon.nova-pro-v1:0',   'Amazon Nova Pro',   'Amazon', 'nova', 'Amazon''s most capable Nova model on Bedrock: text, images and video understanding with a 300K-token context.', 300000, 5120, '{text,image}',
   '{"chat":true,"streaming":true,"vision":true,"tools":true}', 0.80, 3.20),
 ('amazon-nova-lite',  'us.amazon.nova-lite-v1:0',  'Amazon Nova Lite',  'Amazon', 'nova', 'A fast, low-cost Nova model on Bedrock that reads text and images, with a 300K-token context.', 300000, 5120, '{text,image}',
   '{"chat":true,"streaming":true,"vision":true,"tools":true}', 0.06, 0.24),
 ('amazon-nova-micro', 'us.amazon.nova-micro-v1:0', 'Amazon Nova Micro', 'Amazon', 'nova', 'Amazon''s cheapest and fastest Nova model on Bedrock: text only, 128K-token context.', 128000, 5120, '{text}',
   '{"chat":true,"streaming":true,"tools":true}', 0.035, 0.14),
 ('mistral-large-2407','mistral.mistral-large-2407-v1:0', 'Mistral Large (2407)', 'Mistral AI', 'mistral', 'Mistral Large (July 2024) on Bedrock: strong at reasoning, code and tool use, 128K-token context.', 128000, 8192, '{text}',
   '{"chat":true,"streaming":true,"tools":true}', 2.00, 6.00);

insert into public.models (public_name, display_name, vendor, family, description, lifecycle, context_length, max_output_tokens, input_modalities, output_modalities, capabilities)
select public_name, display_name, vendor, family, description, 'ga', context_length, max_output, inputs, '{text}', caps from bedrock_seed
on conflict (public_name) where owner_org_id is null do nothing;

insert into public.model_routes (model_id, provider, provider_model_id, priority, input_price, output_price, region)
select m.id, 'bedrock', s.model_id, 1, s.input_price, s.output_price, 'us'
  from bedrock_seed s join public.models m on m.public_name = s.public_name and m.owner_org_id is null
on conflict (model_id, provider, provider_model_id) do nothing;
drop table bedrock_seed;
