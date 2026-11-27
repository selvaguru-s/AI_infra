# Own models: operator runbook

For the person who prices, trains, delivers and watches customers' own models (Phase 5). Customers read the plain-words version in the public docs
(`/docs/guides/own-models`, `/docs/guides/training-data`, reference: `/docs/developers/own-models`). Decisions and the reasons behind them: `docs/decisions.md`
(sections F1 to F16). The code map and conventions: `docs/team-guide/DEVELOPMENT.md`.

> **Status you must know.** Everything below has been run against a mock vLLM server and a mock judge. **No model has been trained on a real GPU yet.** The training
> script (`training/kit/trainer.py`) and the vLLM options are written from documentation and checked only by the first real run (module F19, which the owner must
> approve first: it costs money and downloads several GB). Treat the "Train" and "Serve" steps as unverified until F19 is done and recorded in `PROGRESS.md`.

## What must be running

| Piece | What it does for own models | Where |
| --- | --- | --- |
| Gateway | collects masked samples (`TRAINING_COLLECT`, on by default), serves own models, fallback | `scripts/dev-up.sh`, port 8086 |
| `collectorworker` | moves masked samples from Redis to ClickHouse | started by `dev-up.sh` |
| `builderworker` | builds training datasets (and the teacher rewrite) | `dev-up.sh` |
| `evalworker` | runs the quality check after delivery | `dev-up.sh` |
| `shadowworker` | replays collected requests against delivered and live models | `dev-up.sh` |
| `logworker` and the ClickHouse worker | request log and analytics (savings estimate, scores) | `dev-up.sh` |
| `monitorworker`, `scoreworker` | judge the two rollout monitors | `dev-up.sh` |
| `billingworker` | posts the usage charges to credit | `dev-up.sh` |

In production run the same binaries; they are all one Go module (`gateway/cmd/*`). The gateway needs `SELFHOST_<NAME>_BASE_URL` and `SELFHOST_<NAME>_API_KEY` for every
self-hosted server (see "One-time setup").

## One-time setup

1. **Base models** (operator app > Base models). Add the models customers may choose: the Hugging Face name, display name, parameter count, context length, minimum
   and maximum training examples, the training price per 1,000 examples (a suggestion for your quote) and the default per-token prices. **Check the licence yourself**
   (the page keeps the licence name, its link and the date you checked it, and marks a licence that was never checked). A model you switch off disappears from the wizard.
2. **Teacher models** (the other list on the Base models page). Training a model on another model's answers can be limited by the provider's terms. A model is offered
   for "better answers" rewriting only after you switch it on and confirm you checked; switching it off stops it at once.
3. **A self-hosted server.** Operator app > Catalog > Providers > Add provider > *Self-hosted (vLLM)*, id `selfhost-<name>` (for example `selfhost-gpu1`). In the gateway's
   environment set `SELFHOST_GPU1_BASE_URL=http://<host>:8000` and `SELFHOST_GPU1_API_KEY=<the vLLM key>` (the id in capitals, `-` as `_`). No restart is needed to add the
   provider row, only for the environment variables. A self-hosted server can serve only customers' private models; the database refuses anything else.

## The path of one request

The queue is Operator app > **Own models** (counts per status, filter, the 200 newest). A request page shows the health report of the dataset, a masked preview, the
history and the buttons that make sense in the current status. Titles say `(version N)` from version 2 on.

1. **Requested** ("Needs a price"). Read the dataset report (examples, held-out, tokens, use cases, warnings). *Send a price*: training price (charged once), input and
   output price per 1M tokens, and a note the customer reads. The dialog suggests numbers from the base model. Prices are **final** for the customer: nothing is added
   on top. You can change the price while the request is *requested* or *quoted*; only then.
2. **Quoted** ("Waiting for the customer"). The customer (owner or admin) accepts. **The training price is charged from their credit at that moment**; they need the
   balance. You cannot accept or cancel for them.
3. **Accepted**. Download the files: *Training files* on the request page gives the **training file** and the **held-out file** (JSONL). Each download is written to an
   audit log (who, when, how many) and is possible only while the request is quoted, accepted or in training. Then *Start training*.
4. **Train** (unverified until F19). Follow `training/README.md`: dry-run the files on any computer, rent one GPU, run `train_lora.py`, serve with `serve.sh`. The adapter
   name is `<request name>-v<version>` (for example `support-bot-v1`, `support-bot-v2`): it is what the Deliver dialog proposes and what the answers show.
5. **Deliver** ("Deliver the model"). Choose the self-hosted server, the name vLLM serves, and the **judge** (default: the model it replaces; it must be a public chat model that
   is on). In one step this creates the private model `<name>-v<version>` (enabled, **not released**), one route at the quoted prices, falls back to the replaced model,
   and starts the **quality check** (held-out examples only, your model against the replaced model, and against the live previous version when there is one; capped at $2 and
   charged to the customer). Delivery is refused if the name is already taken in that organization.
6. **Delivered** ("Ready to check"). Watch the *Quality check* card:
   - **Passed**: the model scored within the allowed difference (default −0.05) of the replaced model. *Go live* appears.
   - **Failed** or **error**: *Go live* is hidden. Options: *Run the check again* (it replaces the old run; after an error such as an empty credit), *Change the allowed difference*
     (until live), *Release without a passing check* (a written reason of at least 10 characters, kept in the audit log with the check as it was; the customer sees only
     that it was released after a review), or *Mark as failed* (the customer is refunded in full).
   - No held-out examples: no check was made; going live needs the override above.
7. **Live**. The model is released: the customer can call it by name, and the Rollout card appears on their page (they choose 5%, 25%, 100% themselves). The shadow test starts
   to collect evidence (see below).
8. **Retired**. Switches the model off and removes every rule that sends requests to it, in the same step. Requests go back to the public model. A live model that is retired
   keeps its charge.

Anything that ends before live (customer cancel before training, *Decline*, *Mark as failed*, a failed check) **refunds the whole training price once**. There are no partial
refunds; correct anything else with a credit adjustment on the Pricing page.

## Watching a live model

- **Rollout card** (operator view): what the customer sent where. You can only **Stop the rollout** (a note of up to 300 characters, written to the audit log). It deletes every rule
  that targets the model, including rules the customer made by hand, closes the trial and pauses its monitors. Requests go back to the old model within one key-cache
  refresh, about a minute by default (`KEY_CACHE_TTL_SECONDS`, `CATALOG_REFRESH_SECONDS`).
- **Shadow test** card: replays a share of the project's collected requests against the model after the fact and has a judge compare. *Shadow test settings*: on or off, the share
  (default 2%) and the daily cap (default 100, up to 5,000). The calls are charged to the customer's credit. If the cap or the share is too high for a customer with little credit, lower it.
- **Versions** card (from version 2): every version with its check, shadow numbers and what it serves. A new version is a new request: price it, deliver it as `<name>-v2`, check it,
  go live. Version 1 keeps answering until retired. Its rule at priority `110 − 10 × version` takes its share first and the rest falls through to version 1.

## When something goes wrong

| Symptom | What it means | What to do |
| --- | --- | --- |
| Customers see no errors but their bill shows the public model | the self-hosted server is failing and the fallback answers; the request is billed as the public model | check the server and `x-gateway-route-trail`; fix or *Stop the rollout* / retire |
| A rollout must stop now | an incident | *Stop the rollout* on the request page (or retire the model); it takes effect within about a minute |
| The check says "error" with "credit ran out" | the customer's credit ended during the check | ask them to top up (or grant credit on the Pricing page), then *Run the check again* |
| The check stays "running" | `evalworker` is not running, or it cannot reach the gateway | start it; check `/tmp/gw-dev/evalworker.log` in development |
| A dataset build never finishes | `builderworker` is not running (a crashed build is taken over after its heartbeat stops) | start it |
| Delivery says the name is taken | the organization already has a model with that name | agree another request name with the customer (a retired model's name can be reused for a new request) |
| A wrong refund or a missing charge | the status machine posts each once (idempotent keys `train:<id>` and `train_refund:<id>`) | look at the credit history; fix with a manual adjustment on the Pricing page and note why |
| A customer asks us to delete their data | owners and admins can delete on the Training data page themselves | if they cannot, check their role; datasets already built are separate and are deleted on the Datasets page |

## What is recorded

- Every status change, with who and the note the customer reads: the request history.
- Every training-file download: `own_model_exports` (append-only; the operator sees it on the request page).
- Every override of the check and every operator stop of a rollout: the audit log.
- Calls made by the check, the shadow test and the teacher rewrite use the project's evaluation key and are logged as source `eval` (tags `shadow=<request id>`, `relabel=<build id>`).

## Before the first real customer (do not skip)

1. Finish F19: one real, cheap run (tiny adapter, small base model, small real dataset), serve with vLLM, register the provider, deliver, call it through the gateway, kill the
   server and see the fallback, and record the cost. Update `training/README.md` where the real vLLM version disagrees with it.
2. Read the data-use note customers accept (`dashboard/src/lib/training-terms.ts`, a first draft) and the public pages above together; the pages describe behaviour, the note is the
   agreement.
3. Decide which GPU host and who runs it, and how a server is monitored (no alert or status check for a self-hosted server was built in Phase 5).
4. Run the full suites once (`make e2e`, `make test-rls`): the module-by-module work used targeted checks.
