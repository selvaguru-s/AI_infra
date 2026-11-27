# Training kit: make a customer's own model

You (the operator) train a **LoRA adapter** on a customer's data by hand, serve it with **vLLM**, and hand it to the gateway. This folder is the training part.
It turns the two files you download from a request into an adapter, and tells you the exact command to serve it.

> **Status.** The checking, the settings, the plan and the commands are tested (`make training-test`, no GPU needed). The training run itself (`kit/trainer.py`)
> has **not been run yet**: this machine has no GPU. It is checked by reading only until the first real run (plan module F19, which needs the owner's OK first).
> The vLLM options are written from its documentation; run `vllm serve --help` on your version if one is refused.

## The whole path

1. **Get the files.** Operator app > Own models > the request > *Training files*: download the **training file** and the **held-out file** (JSONL). Each download is logged.
   The request page also shows the **base model** (a Hugging Face name like `Qwen/Qwen2.5-1.5B-Instruct`). The request must be Waiting for the customer, Ready to train or Training.
2. **Check them on any computer (no GPU, no installs).**
   ```bash
   python3 train_lora.py --train train.jsonl --held-out held-out.jsonl \
     --base-model Qwen/Qwen2.5-1.5B-Instruct --name support-bot-v1 --dry-run
   ```
   It lists any bad line (with its number), prints the plan (examples, tokens, steps, a rough GPU memory need) and the vLLM command. Nothing is downloaded or trained.
   `--name` is the **adapter name**: what vLLM serves it as and what you type in the Deliver dialog. Use letters, digits, `.` `_` `-`. The gateway shows it in answers, so
   `<request name>-v<version>` (for a request called `support-bot`, `support-bot-v1`, and `support-bot-v2` for its next version) is the best choice.
3. **Rent a GPU** (the host is not decided yet: choose with the owner, keep it cheap, one GPU is enough for small models). On it:
   ```bash
   python3 -m venv .venv && . .venv/bin/activate
   pip install -r requirements.txt          # torch, transformers, peft, trl ... (downloads several GB)
   # copy this folder and the two JSONL files to the machine, then the same command without --dry-run:
   python3 train_lora.py --train train.jsonl --held-out held-out.jsonl \
     --base-model Qwen/Qwen2.5-1.5B-Instruct --name support-bot-v1
   ```
   The first run also downloads the base model. If it does not fit in GPU memory, add `--load-in-4bit` (QLoRA), or lower `--max-seq-len` or `--batch-size` (and raise `--grad-accum`).
   When it finishes you have `out/support-bot-v1/adapter/` (the adapter), `training_report.json` (settings, losses, library versions, time) and `serve.sh`.
4. **Serve it with vLLM** on a machine with a GPU (the same one is fine):
   ```bash
   export VLLM_API_KEY=<a long random secret>
   bash out/support-bot-v1/serve.sh
   ```
   That runs `vllm serve <base model> --enable-lora --lora-modules support-bot-v1=out/support-bot-v1/adapter --max-lora-rank 16 --api-key "$VLLM_API_KEY" --port 8000`.
   Serve the **same base model** the adapter was trained on. Test it: `curl http://localhost:8000/v1/models -H "Authorization: Bearer $VLLM_API_KEY"` lists `support-bot-v1`.
5. **Connect the gateway** (once per server). Operator app > Catalog > Providers > Add provider > **Self-hosted (vLLM)**, id `selfhost-<name>` (for example `selfhost-gpu1`).
   In the gateway's environment set `SELFHOST_GPU1_BASE_URL=http://<host>:8000` and `SELFHOST_GPU1_API_KEY=<the VLLM_API_KEY>` (the id in capitals, `-` as `_`).
   The gateway picks the provider up within about a minute. Only the owner of the GPU and the gateway should be able to reach port 8000: use a firewall or a private network.
6. **Deliver.** Operator app > Own models > the request > *Deliver the model*: choose the server, type the adapter name from step 2, pick a judge model, Deliver.
   That creates the customer's model `<request name>-v1`, starts the **quality check** on the held-out examples (the customer's credit pays, up to $2), and the model goes live
   when it passes (or when you release it by hand with a written reason).

## What the data must look like

One example per line: `{"messages": [{"role": "system"|"user"|"assistant", "content": "..."}, ...]}`. After an optional system message the roles alternate user, assistant, and the **last
message is the assistant's answer**, which is what the model learns. The text is already masked by the gateway (emails, phones, cards and keys are replaced). Only the answer is learned
(the loss is on the last answer, not on the question).

## Choices (and why)

- **TRL + PEFT, not Unsloth.** The standard Hugging Face stack runs on any CUDA GPU you rent and has no custom kernels that tie it to a GPU or library version. Unsloth is faster and
  lighter on memory and can be added later as an option.
- **LoRA settings by dataset size**: under 100 examples 4 passes, under 1,000 3, under 5,000 2, more 1; rank 16 (32 from 1,000 examples); alpha = 2 x rank; learning rate 0.0002;
  adapters on all linear layers. Override with `--epochs`, `--rank`, `--learning-rate` and the rest (`--help`).
- **The sequence length** covers the 95th-percentile example (rounded up, 512 to 8,192 tokens). Longer examples are cut.
- **Token counts are estimates** (about 4 characters per token); the real tokenizer is used only during training.

## If a library complains

`requirements.txt` gives minimum versions. TRL renames options between releases (the kit already handles `max_length` / `max_seq_length`). If it names another option, check the
installed version's `SFTConfig` and fix `kit/trainer.py`; that is the only file that touches these libraries. Every run writes the exact versions into `training_report.json`.

## Privacy and cost

- The files hold your customer's masked data: keep them on the GPU machine only as long as the run needs them, and delete the machine (or its disk) afterwards. Every download is logged
  with who and when on the request page.
- You pay the GPU while it is rented, including while it downloads the model. A small model on a few hundred examples is minutes; stop the machine as soon as the adapter is copied off.
- The training price on the customer's quote is what they pay for this; the quality check is billed to their credit separately.

## Tests

`make training-test` (from the repository root) runs the checks with Python's own `unittest`: the file checks, the settings, the plan, the vLLM command and the command-line dry run
(which also proves a dry run loads none of the heavy libraries). No GPU, no packages.
