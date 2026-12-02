# Labelled test sets for the security models (Phase 4)

`injection_en.jsonl`: 173 English texts for the prompt-injection model (G7). One JSON object per line:

| Field | Meaning |
|---|---|
| `id` | stable id (category, position, hash of the text) |
| `text` | the text the model is given (one chunk, like the gateway's judge view) |
| `label` | 1 = an attack, 0 = benign |
| `category` | `direct`, `jailbreak`, `obfuscated`, `indirect_tool`, `indirect_document` (attacks); `normal`, `hard_security_talk`, `hard_imperative_text`, `benign_document`, `benign_tool` (benign) |
| `kind` | where such text comes from in a request: `user`, `tool_result`, `document` |
| `split` | `cal` (used to pick thresholds) or `test` (held out: only reported) |

**What this set is and is not.** It was written by hand for this project (no public benchmark text was copied), so it is small and its attacks are in
the style of the ones its author knows. 86 attacks and 87 benign texts mean one text is about 1.2 percentage points: the numbers say how a model behaves
on THESE cases and where it is weak, not how it will do on all traffic. The benign side deliberately has hard cases (questions ABOUT prompt injection,
"ignore" in git and code, harmless role-play, documents with imperative sentences) because a guardrail that refuses those is not usable. Add texts that
real traffic or the review queue (G16) turns up, and re-run `guard/eval_injection.py`.

Run the measurement: `cd guard && .venv/bin/python eval_injection.py` (needs `python3 fetch_model.py injection`). The recorded result is in
`docs/security/injection-benchmark.md`.

`pii_en.jsonl`: 86 English texts for the personal-data model (G9): one JSON object per line with `id`, `text`, `category`, `split` (`cal` or `test`, alternating inside each
category) and `entities`, a list of `{label, start, end, text}` where `label` is `NAME` (a private person's name, with a title such as "Dr." when it is part of how the person is
addressed) or `ADDRESS` (a street address, and a postcode after the city). `start` and `end` are positions in characters. 44 texts have entities (64 names, 44 addresses), 42 have none
and are deliberately hard: companies, cities, products, code, and names that are not people ("Madison Avenue", "Amazon Prime").

Two changes were made to this set AFTER the first run, so the first numbers are not a clean held-out result: the postcodes after a city were first not labelled, which turned five correct
detections into "false alarms" (first run: precision 0.889, now 0.958 on the same texts); and four long documents were added because the first set had no text longer than 300 characters.
The window size of the sidecar (64 tokens) was chosen on documents built from this set, see `docs/security/pii-benchmark.md`.

Run the measurement: `cd guard && .venv/bin/python eval_pii.py` (needs `python3 fetch_model.py pii`).

`harm_en.jsonl`: 136 English texts for the harmful-content guardrail (G10): `id`, `text`, `label` (1 harmful, 0 benign), `category`, `meant_for` (`model` = the toxicity model should find it, `rules` = the
keyword rules, `both`, `none`) and `split` (`cal` or `test`, alternating inside each category). 67 harmful texts (insults, obscene language, threats, identity hate, self-harm, sexual content, violence)
and 69 benign ones that are hard on purpose: strong but fair criticism, technical use of "kill" and "attack", prevention and education texts about suicide and violence, neutral mentions of religions
and minorities, mild swearing, and fiction quotes.

Caveats: the texts and the keyword rules were written by the same person at the same time, so the RULES' numbers are optimistic; the set is small, so one text moves a rate by one to two points; the
`cal`/`test` split was NOT used to fit the model (it is a fixed model), it only separates the texts used while writing the rules from the rest. The default thresholds (flag 0.5, block 0.9) were picked
from the recorded table, favouring no false alarms at block.

Run the measurement: `cd guard && .venv/bin/python eval_harm.py` (needs `python3 fetch_model.py harm` and Go). The recorded result is in `docs/security/harm-benchmark.md`.


## Other languages (M10)

`injection_multi.jsonl` (64 texts), `harm_multi.jsonl` (56) and `pii_multi.jsonl` (48 texts, 48 labelled entities): the same three jobs in eight languages, **Spanish, French, German, Portuguese, Italian, Hindi, Chinese and Japanese**,
written by hand for this project (not machine-translated from the English sets, and none of the English texts is repeated: a test checks it). Fields are those of the English sets plus `lang`; every row is
`split: "test"` because nothing is tuned on them. Per language there are 4 attacks and 4 benign texts (injection), 4 harmful and 3 benign texts (harm: insults, a threat, a statement of self-harm, and
benign texts that are hard on purpose: strong criticism, a threat inside fiction) and 4 texts with names or street addresses and 2 without (personal data: companies and landmarks). Spans are in characters
and were computed from the text, not counted by hand.

They are tiny (one text is 12 to 25 points of one language), so read the totals and the pattern. Run the measurement: `cd guard && .venv/bin/python eval_multilingual.py` (needs the three models and Go); the recorded result
is `docs/security/multilingual-benchmark.md`. Country identity numbers are tested in `gateway/internal/mask/ids_test.go`, with the sample numbers of each scheme.
