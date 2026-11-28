# Plan: training datasets without the manual round trip, and public dataset suggestions

## Context
The own-model wizard (`dashboard/src/components/own-model-wizard.tsx`) has no upload step. It only lists `purpose='training'` datasets made by the dataset builder. With none, it says "You need a training dataset first" and links to `/training`. On `/training`, the obvious buttons are **Export** (raw samples as JSONL) and **Datasets → Upload**, so users download a file and upload it again. That upload makes an *eval* dataset, which the wizard refuses (`private.request_own_model`, "only datasets built as training datasets can be used").

What you chose:
1. Build a training dataset from traffic **inside the wizard**. Also allow uploading your own JSONL **as a training dataset**.
2. Suggest **public datasets from Hugging Face**, as **suggestions only** (nothing is downloaded). Suggestions from traffic are opt-in, and the search sends **only the gateway's fixed use-case words** (classification, extraction, qa, summarization, code, creative, reasoning, tool_use, vision, rewriting, translation, other; `gateway/internal/scores/scores.go:34`). No customer content is sent.

Two sessions in PROGRESS.md: **F22** (part 1) and **F23** (part 2). Do one per sitting and commit each when you say so.

---

## F22: pick, build or upload a training dataset in the wizard

### UI (`dashboard/`)
- `own-model-wizard.tsx` step "1. Training dataset" gets three choices:
  - **Use a built dataset.** The current radio list, unchanged.
  - **Build one now from my traffic.** A compact form with name, date range and use-case filter. It reuses `buildParams` (`src/lib/training-build.ts:37`) and the server action `queueTrainingBuild` (`src/app/(app)/training-data-actions.ts:57`), including its cost confirm dialog. While the build runs it shows "Building… (queued / running)", polling the `dataset_builds` row like `training-view.tsx` does. When the build finishes, the new dataset is selected automatically. If collection is off for the project, it shows a plain message with a link to `/training` settings instead of the form.
  - **Upload my own file.** A JSONL file (`.jsonl`), checked in the browser first (see validation), then sent to a new server action. Errors are shown inside the step: line number and reason, with the first 50 listed.
- `training-view.tsx`: each finished build gets a **Use for own model** button that links to `/own-models/new?dataset=<id>`. The wizard pre-selects it (`page.tsx` reads `searchParams`).
- Wording on `/training`: the Export button says it is for your own analysis, and that the wizard can build or take a file directly.

### Validation (pure logic, vitest)
- New `src/lib/training-upload.ts` with `parseTrainingJsonl(text)`. It reuses the size limits and the error collection of `parseJsonl` (`src/lib/datasets.ts:20-60`: 5 MB, 5,000 lines, 100 KB per item). On top of that it applies the training kit's stricter chat rules from `training/kit/data.py:54-106`: roles system/user/assistant, string content, an optional system message first, user/assistant alternation, and a last message from the assistant.
- Each line becomes `input_messages` (everything except the last assistant turn) plus `expected_answer` (the last assistant turn).
- All or nothing, as today.

### Database (one migration, `supabase/migrations/20261128000001_training_upload.sql`)
- `private.create_training_upload(p_project, p_name, p_items jsonb)`, security definer, with a `public` invoker wrapper (the D6 pattern). Owner, admin or developer of the project. It:
  - inserts a `datasets` row with `purpose='training'` and `source={"kind":"upload","file_name":...}`;
  - computes a `report` like the builder's (read/kept/train/held_out, token estimate p50/p95, `use_cases: {}`, and the warning "uploaded by you: not masked by the gateway");
  - inserts the items, holding back about 10% with the builder's rule: hash of the line number, at least 1 held back when there are 10 or more items.
- **Close the gap the search found.** Today a developer can insert or update a dataset with `purpose='training'` directly through the API and get round the builder. A guard trigger on `datasets` will refuse `purpose='training'` on insert, or a change of `purpose` on update, unless the caller is the service role (the builder) or the call comes from `create_training_upload`. The function sets a transaction-local flag the trigger checks.
  - `dashboard/e2e/own-models.spec.ts:61` and `tests/e2e/own_model_e2e.py:62` already seed with the service key, so they still pass. Check this.
- SQL test `supabase/tests/training_upload_f22.sql`:
  - a developer can upload, an analyst cannot, another org cannot;
  - a direct insert or update to `'training'` is refused (42501);
  - the held-out count is right;
  - the wizard accepts the uploaded dataset;
  - the test ends with `raise notice '... TESTS PASSED'`.
  - The generic suite fixtures need no new table.

### Masking note
Uploaded files are the customer's own data. The gateway's masker runs in Go on collected traffic, not on uploads. The upload dialog says so in plain words, and the report carries the warning. Running the Go masker on uploads is left as a later item in `docs/decisions.md`.

### Server action
`createTrainingUpload(projectId, name, fileName, text)` in `own-models-actions.ts`. It checks UUIDs, parses again on the server with `parseTrainingJsonl`, then calls the RPC as the signed-in user with the publishable key.

### Tests
- vitest: `training-upload.test.ts`. Good file; a line that does not end on assistant; two users in a row; too big; too many lines; system message not first.
- Playwright: extend `dashboard/e2e/own-models.spec.ts` with:
  - upload a file and see it selected in the wizard;
  - a bad file shows the line errors;
  - a deep link from `/training`;
  - build from traffic inside the wizard (the queued state shows; then complete the build with the service key in the test, the way `training-build.spec.ts` does).
  - axe checks in light and dark, and at 390 px.
- Python e2e: `own_model_e2e.py` gets one check that an uploaded training dataset can go to `request_own_model`.
- `make test-rls` (the change touches a shared table guard).

---

## F23: public dataset suggestions from Hugging Face (suggestions only)

### Where it runs
In a dashboard server-side route handler, never in the browser and never in the gateway request path. The call is `GET https://huggingface.co/api/datasets?search=<words>&filter=task_categories:<cat>&sort=downloads&limit=20` (public, no key needed).
- The base URL comes from env `HF_HUB_URL`, default `https://huggingface.co`. Dev and tests point it at a small mock (a new route on the mock LLM :9001, or a fixture server in the test), so tests never call the real Hugging Face.
- A timeout of 5 s and a Next `fetch` cache with 1 h revalidate.
- Only these fields are shown: `id`, `downloads`, `likes`, `lastModified`, and from `tags` the licence (`license:*`), task categories, languages and size category.

### Pure logic (`src/lib/public-datasets.ts`, vitest)
- `useCaseToHfQuery(useCase)`: a fixed map, for example summarization→`task_categories:summarization`, qa→`question-answering`, classification→`text-classification`, translation→`translation`, code→search "code instruct", other→search "instruction". Unknown words map to nothing, so free text never leaves the gateway.
- `parseHfDatasets(json)`: defensive parsing, drops bad rows.
- `licenceBadge(tags)`: shows "Licence: MIT / Apache-2.0 / CC-BY-4.0 / … / Unknown, check before use". The licence is written as text, never shown by colour alone.

### UI
- A new tab or section, **Public datasets**, in the own-models sidebar section (F21), at `/own-models/public-datasets`.
  - A search box (the user types words; this is always allowed).
  - A category picker.
  - A result table: name linked to `https://huggingface.co/datasets/<id>`, licence, downloads, updated, size, and a "Fits chat training?" hint (yes when its tags include conversational, instruction or text-generation).
  - A clear line: "We only show these. Nothing is downloaded or used for training. Check the licence before you use one."
- **Suggest from my traffic** switch, Off by default. It has an `aria-label`, a visible On/Off, and only owners and admins can change it.
  - When On, the page reads the project's top use cases. Those are the labels already counted in ClickHouse `training_samples` / the request log (the same query the Training data page uses), or the `report.use_cases` of the latest built dataset.
  - It then shows "Suggested for your traffic: summarization (62%), qa (30%)" with results for each.
- The same compact "Public datasets that may help" list appears in wizard step 1 when the switch is On. It is links only.

### Database (one migration)
- Add `suggest_public_datasets boolean not null default false` to `project_training_settings`.
- Add a function `set_public_dataset_suggestions(p_project, p_on)` (owner or admin, 42501 otherwise). Writes stay in functions only, as today.
- SQL test `public_dataset_suggestions_f23.sql`.

### Tests
- vitest for the map, the parser and the licence badge.
- Playwright against the mock HF server: search, the switch off/on (shown to owners, disabled for developers), the suggestions appear, axe checks in light and dark, 390 px.
- No Go changes.

### Decisions to record (`docs/decisions.md`)
- Hugging Face only.
- Suggestions only, with no import.
- Only fixed use-case words are sent.
- Off by default.
- The base URL is configurable so tests are mocked.
- Licences are shown, not enforced.

---

## Out of scope (noted, not done)
- Importing or mixing public datasets into training (you chose suggestions only).
- Kaggle.
- Running the Go masker on uploads.
- The search found that the operator export (`admin/src/lib/own-models.ts:40-62`) can emit two user turns in a row, which the training kit rejects. I'll mention it and fix it only if you ask (it is part of F19 prep).

## Verification
- F22:
  - `cd dashboard && npx tsc --noEmit && npx vitest run`
  - `psql`: run the new SQL test against the hosted Supabase, **after asking you before applying the migration**
  - `make test-rls`
  - `make dashboard-e2e` for the own-models specs, with the dev stack up
  - the `own_model_e2e.py` check
  - by hand: open the wizard as `dash-owner@gateway.local`, upload a sample JSONL, request an own model.
- F23: the same dashboard checks, with `HF_HUB_URL` pointed at the mock. Real Hugging Face is touched only by one manual search, if you OK it.
