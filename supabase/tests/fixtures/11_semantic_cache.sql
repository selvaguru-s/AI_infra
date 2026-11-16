insert into public.semantic_cache (org_id, project_id, model, prompt_hash, embedding, response, expires_at)
select p.org_id, p.id, 'gpt-5-mini', md5(p.id::text), ('[' || array_to_string(array_fill(0.0442, array[512]), ',') || ']')::extensions.vector(512),
       '{"fixture":true}', now() + interval '1 hour'
from public.projects p where p.org_id in (select org_a from ctx union select org_b from ctx);
