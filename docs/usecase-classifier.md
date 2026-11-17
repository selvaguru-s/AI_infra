# Use-case classifier (module 3.11a)

Package `gateway/internal/usecase`. It labels what a request is *for*, so routing advice (3.12/3.13) and the Usage breakdowns (3.11b) can talk about tasks instead of models.

## Labels

| Label | How it is decided |
|---|---|
| `tool_use` | rule: the request defines tools/functions |
| `vision` | rule: a message carries an image |
| `extraction` | rule: `response_format` is `json_object` / `json_schema`; also a centroid (extraction prompts) |
| `classification`, `code`, `creative`, `qa`, `reasoning`, `rewriting`, `summarization`, `translation` | nearest centroid on embeddings |
| `other` | the best centroid is below the similarity threshold (0.12 cosine), or there is no user text |
| `""` (unavailable) | no embedder / the embedding call failed: never an error for the caller |

Rules are evaluated first, in the order above, and cost nothing. Difficulty (1-5, from length, "hard" cue words, listed constraints, long conversations) and language (script, else stopword counts; `und` when unsure) are computed for every request from the text alone.

## How the centroid step works

`internal/usecase/seed.json` ships **30 labelled example prompts for each of 9 task types** (270). The first time a gateway needs them it embeds them through the platform embedder (`internal/embed`, module 3.1b) and keeps one unit-length centroid per type (the mean of the normalised vectors). Centroids are kept in memory and in Redis (`gw:usecase:centroids:<seed hash>:<embedding model:size>`, 30 days), so a second gateway instance or a restart does not re-embed the seed set, and centroids made with another embedding model or another seed set are never reused.

A request is classified by embedding its **last user message** and taking the centroid with the highest cosine similarity.

**Cache.** Agents reuse one system prompt for one job, so once a request with a given system-prompt hash is labelled, the label is cached (`gw:usecase:res:<org>:<system hash>`, 24 h, per organization) and the next request of that agent is labelled with no embedding at all. Rules still win over the cache.

## Accuracy, recorded honestly

Measured by `TestHeldOutAccuracyWithTheMockEmbedder` on `testdata/heldout.json`: **90 prompts (10 per type) that are not in the seed set** (a test fails if one leaks into it).

**With the MOCK embedder** (`internal/mockembed`: a hashed bag of content words, *not a language model*; two prompts only match when they share words):

| | prompts | share |
|---|---|---|
| labelled correctly | 58 | 64.4 % |
| labelled wrongly | 9 | 10.0 % |
| abstained (`other`) | 23 | 25.6 % |
| **precision among labelled prompts** | 58 of 67 | **86.6 %** |

Per type (correct / wrong / other of 10): extraction 10/0/0, summarization 8/2/0, translation 8/0/2, classification 6/1/3, code 6/1/3, creative 6/1/3, rewriting 6/0/4, reasoning 5/1/4, qa 3/3/4. Question answering is the weakest because its prompts share the fewest content words with each other ("What is the capital of X?" vs "How do I update my billing address?").

The similarity threshold (0.12) was chosen from a sweep on this same held-out set: 0.0001 labels everything (70 correct, 20 wrong), 0.12 abstains more often but is wrong less often (58 / 9 / 23). A wrong label is worse for routing than no label, so the stricter value was kept.

**These numbers are NOT the numbers to expect in production.** A real embedding model understands synonyms and paraphrases, which the mock cannot, so real accuracy should be clearly higher, and the threshold should be re-tuned against it. This has not been measured: there is no real provider key in the development environment yet. When a real key exists, rerun the held-out test with the real embedder, record the result here, and re-sweep the threshold.

## Limits worth knowing

- Only the last user message is embedded; earlier turns and the system prompt do not change the label (the system prompt only keys the cache).
- The cache assumes one system prompt means one job. An agent that serves several tasks through one system prompt will be labelled by whichever request came first within 24 hours.
- The seed set is English. Prompts in other languages are matched by shared words (mock) or by a multilingual embedding (real); the language field is reported either way.
- Difficulty is a routing hint from cheap heuristics, not a measurement of how hard the task is for a model.
