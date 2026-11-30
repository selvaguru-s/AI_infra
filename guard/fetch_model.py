#!/usr/bin/env python3
"""Downloads a security model from Hugging Face into guard/models/<name>/ and checks it. Standard library only.

    python3 fetch_model.py injection          # ProtectAI deberta-v3-base-prompt-injection-v2 (Apache 2.0, not gated), about 750 MB
    python3 fetch_model.py harm               # minuva/MiniLMv2-toxic-jigsaw-onnx (Apache 2.0, not gated): toxicity, int8, about 24 MB
    python3 fetch_model.py pii                # temperate-works/pii (Apache 2.0, not gated): person names and street addresses, int8, about 125 MB

What it does: asks the Hugging Face API for the file sizes and checksums, downloads each file into a NEW folder (never over an existing one),
checks the size and the sha256 of the big file against what Hugging Face publishes, and writes manifest.json (repo, licence, sizes, sha256,
when). Nothing from this machine is sent anywhere except the file names. Downloaded files are treated as data: nothing in them is executed.
A model with a different licence or a gate is not added here: it is a decision of the owner (docs/decisions.md, S0).
"""
import hashlib, json, os, sys, time, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
UA = "ai-gateway-model-fetch"

MODELS = {
    "injection": {
        "dir": "protectai-deberta-v3-injection-v2",
        "repo": "protectai/deberta-v3-base-prompt-injection-v2",
        "license": "apache-2.0",
        # remote path -> local file name
        "files": {"onnx/model.onnx": "model.onnx", "onnx/tokenizer.json": "tokenizer.json", "onnx/config.json": "config.json",
                  "onnx/tokenizer_config.json": "tokenizer_config.json", "onnx/special_tokens_map.json": "special_tokens_map.json", "LICENSE": "LICENSE"},
    },
    "harm": {
        "dir": "minuva-toxic-minilm",
        "repo": "minuva/MiniLMv2-toxic-jigsaw-onnx",
        "license": "apache-2.0",
        "files": {"model_optimized_quantized.onnx": "model.onnx", "tokenizer.json": "tokenizer.json", "config.json": "config.json", "tokenizer_config.json": "tokenizer_config.json",
                  "special_tokens_map.json": "special_tokens_map.json", "README.md": "MODEL_CARD.md"},
    },
    "pii": {
        "dir": "temperate-pii",
        "repo": "temperate-works/pii",
        "license": "apache-2.0",
        # the repository's own manifest.json is saved as model-manifest.json so it does not clash with ours
        "files": {"model.onnx": "model.onnx", "tokenizer.json": "tokenizer.json", "labels.json": "labels.json", "calibration.json": "calibration.json",
                  "manifest.json": "model-manifest.json", "README.md": "MODEL_CARD.md"},
    },
}


def get_json(url):
    with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": UA}), timeout=60) as r:
        return json.load(r)


def download(url, dest):
    h = hashlib.sha256()
    done = 0
    with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": UA}), timeout=120) as r, open(dest, "wb") as f:
        total = int(r.headers.get("Content-Length") or 0)
        last = time.time()
        while chunk := r.read(1 << 20):
            f.write(chunk)
            h.update(chunk)
            done += len(chunk)
            if time.time() - last > 5:
                print(f"  {os.path.basename(dest)}: {done >> 20} MB" + (f" of {total >> 20} MB" if total else ""), flush=True)
                last = time.time()
    return done, h.hexdigest()


def main(argv):
    if len(argv) != 2 or argv[1] not in MODELS:
        print(__doc__)
        return 2
    m = MODELS[argv[1]]
    dest_dir = os.path.join(HERE, "models", m["dir"])
    if os.path.exists(dest_dir):
        print(f"{dest_dir} already exists: not touching it. Delete the folder first if you want a fresh copy.")
        return 1
    info = get_json(f"https://huggingface.co/api/models/{m['repo']}?blobs=true")
    if info.get("gated"):
        print("This repository is gated: it is not fetched by this script (accepting a licence is the owner's decision).")
        return 1
    if f"license:{m['license']}" not in info.get("tags", []):
        print(f"The repository's licence tag is not {m['license']}: stopping.")
        return 1
    sizes = {s["rfilename"]: s for s in info["siblings"]}
    os.makedirs(dest_dir + ".partial")
    manifest = {"name": m["dir"], "repo": m["repo"], "license": m["license"], "revision": info.get("sha"), "fetched_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "files": {}}
    try:
        for remote, local in m["files"].items():
            s = sizes[remote]
            print(f"downloading {remote} ({(s.get('size') or 0) >> 10} KB)", flush=True)
            n, digest = download(f"https://huggingface.co/{m['repo']}/resolve/main/{remote}", os.path.join(dest_dir + ".partial", local))
            if s.get("size") and n != s["size"]:
                raise RuntimeError(f"{remote}: got {n} bytes, Hugging Face says {s['size']}")
            want = (s.get("lfs") or {}).get("sha256")
            if want and digest != want:
                raise RuntimeError(f"{remote}: sha256 {digest} does not match the published {want}")
            manifest["files"][local] = {"bytes": n, "sha256": digest, "checked_against_published_sha256": bool(want)}
        json.dump(manifest, open(os.path.join(dest_dir + ".partial", "manifest.json"), "w"), indent=2)
        os.rename(dest_dir + ".partial", dest_dir)
    except Exception as e:
        print(f"FAILED: {e}. The partial download is left in {dest_dir}.partial for you to look at or delete.")
        return 1
    print("done:", dest_dir)
    for k, v in manifest["files"].items():
        print(f"  {k}: {v['bytes']} bytes, sha256 {v['sha256'][:16]}..." + (" (matches Hugging Face)" if v["checked_against_published_sha256"] else ""))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
