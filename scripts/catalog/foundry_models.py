#!/usr/bin/env python3
"""Foundry model data (module C1): the models Azure sells directly, with their documented limits, as JSON.

    python3 -I scripts/catalog/foundry_models.py [--out supabase/seed/foundry_models.json] [--models-file F --retire-file F]

Source (the public Microsoft Learn pages, fetched as their MARKDOWN rendering with "Accept: text/markdown"):
  * Foundry Models sold by Azure   .../foundry/foundry-models/concepts/models-sold-directly-by-azure   (both pivots: Azure OpenAI and other collections)
  * Model retirement schedule      .../foundry/openai/concepts/model-retirement-schedule
The plan asked for the docs source markdown on GitHub; neither MicrosoftDocs/azure-ai-docs nor the -pr repo can be read from here (404), so the
rendered markdown that Learn serves for the same page is used. The page's updated_at and git commit id are stored in the output.

Standard library only. fetch() is separate from parse_models() / parse_retirements() / build(), so the tests run offline.
Nothing is written to the database: importing the catalog is module C3b.

Output rules (decisions in docs/decisions.md, 2026-11-24 C1):
  * one record per model id (page spelling lower-cased); when the page lists several versions, the NEWEST version fills the record and
    `versions` lists all of them with their own lifecycle and retirement date;
  * a bool flag is True/False only when the page says so; None means "the page does not say";
  * rows marked Retired on the page, or whose retirement date is before today, are left out and counted;
  * rows that are not catalog rows (decision/classification models, fine-tuning, regions) go into `skipped` with the reason.
"""
import argparse
import datetime
import html
import json
import re
import sys
import urllib.request

BASE = "https://learn.microsoft.com/en-us/azure/foundry/"
MODELS_URL = BASE + "foundry-models/concepts/models-sold-directly-by-azure"
RETIRE_URL = BASE + "openai/concepts/model-retirement-schedule"

KINDS = ("chat", "audio", "embeddings", "image", "stt", "tts", "realtime", "rerank", "ocr", "video")
LIFECYCLES = ("ga", "preview")


# ----------------------------------------------------------------------------- fetching

def fetch(url, timeout=30):
    req = urllib.request.Request(url, headers={"Accept": "text/markdown", "User-Agent": "catalog-script"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read().decode("utf-8")


def front_matter(md):
    m = re.match(r"---\n(.*?)\n---\n", md, re.S)
    out = {}
    if m:
        for line in m.group(1).split("\n"):
            k, _, v = line.partition(":")
            if k in ("updated_at", "git_commit_id", "ms.date") and v.strip():
                out[k] = v.strip()
    return out


# ----------------------------------------------------------------------------- small parsers

def clean(cell):
    """One table cell as plain text: entities decoded, links reduced to their text, markup noise dropped."""
    s = html.unescape(cell)
    s = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", s)  # [text](url) -> text
    return s.strip()


def num(s):
    """'1,050,000' -> 1050000; '1M' -> 1000000; '262K' -> 262000; None when there is no number."""
    m = re.search(r"(\d[\d,]*(?:\.\d+)?)\s*([MK])?\b", s)
    if not m:
        return None
    v = float(m.group(1).replace(",", ""))
    if m.group(2) == "M":
        v *= 1_000_000
    elif m.group(2) == "K":
        v *= 1_000
    return int(v)


def parse_context(cell):
    """The context cells of the Azure OpenAI tables have lost their separators, for example
    '1,050,000 Input: 922,000Output: 128,000', '400,000Input: 272,000Output: 128,000', 'Input: 200,000  Output: 100,000' or
    '- 1,047,576  - 300,000 (standard deployments) ...'. Returns (context, max_input, max_output); missing parts are None."""
    s = clean(cell)
    inp = re.search(r"Input:\s*([\d,]+)", s)
    out = re.search(r"Output:\s*([\d,]+)", s)
    head = re.match(r"\s*-?\s*([\d,]+)", s)
    max_input = int(inp.group(1).replace(",", "")) if inp else None
    max_output = int(out.group(1).replace(",", "")) if out else None
    context = int(head.group(1).replace(",", "")) if head and not s.lstrip().lower().startswith("input") else None
    if context is None and max_input is not None:
        context = max_input  # only 'Input: N Output: M' is given: N is the usable window
    return context, max_input, max_output


MONTHS = {m: i for i, m in enumerate(["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"], 1)}


def parse_cutoff(cell):
    """'February 2026' -> '2026-02'; 'May 31, 2024' -> '2024-05-31'; 'Sep 2021' -> '2021-09'; anything else -> None."""
    s = clean(cell)
    m = re.match(r"([A-Za-z]+)\.?\s+(\d{1,2}),\s*(\d{4})$", s)
    if m and m.group(1).lower()[:3] in [k[:3] for k in MONTHS]:
        mon = [v for k, v in MONTHS.items() if k[:3] == m.group(1).lower()[:3]][0]
        return f"{m.group(3)}-{mon:02d}-{int(m.group(2)):02d}"
    m = re.match(r"([A-Za-z]+)\.?\s+(\d{4})$", s)
    if m and m.group(1).lower()[:3] in [k[:3] for k in MONTHS]:
        mon = [v for k, v in MONTHS.items() if k[:3] == m.group(1).lower()[:3]][0]
        return f"{m.group(2)}-{mon:02d}"
    return None


def model_refs(cell):
    """The model ids in the first cell, each with its version and lifecycle: '`gpt-5` (2025-08-07)', '`o1-preview`^1^ (2024-09-12)**Retired July 28, 2025**',
    '`gpt-audio`(2025-08-28)`gpt-audio-mini`(2025-10-06)', '`tts`**Preview**', '`text-embedding-ada-002` (version 2)', '[`Microsoft-Decision-1.1`](..) Generally available'.
    Returns a list of dicts {id, version, lifecycle, retired}."""
    s = html.unescape(cell)
    s = re.sub(r"\[(`[^`]+`)\]\([^)]*\)", r"\1", s)
    out = []
    ids = list(re.finditer(r"`([^`]+)`", s))
    for i, m in enumerate(ids):
        end = ids[i + 1].start() if i + 1 < len(ids) else len(s)
        tail = s[m.end():end]
        version = None
        lifecycle = "ga"
        for p in re.findall(r"\(([^)]*)\)", tail):
            p = p.strip()
            if p.lower() == "preview":
                lifecycle = "preview"
            elif p.lower() == "ga":
                pass
            elif re.fullmatch(r"version\s+\w+", p, re.I):
                version = p.split()[-1]
            elif re.fullmatch(r"[\w.-]+", p) and version is None:  # '2025-08-07', 'turbo-2024-04-09'
                version = p
        if re.search(r"\*\*Preview\*\*", tail, re.I):
            lifecycle = "preview"
        retired = re.search(r"\*\*Retired", tail) is not None
        out.append({"id": m.group(1).strip(), "version": version, "lifecycle": lifecycle, "retired": retired})
    return out


def input_modalities(text):
    """Explicit phrases only. Returns a sorted list, or None when the text says nothing about modalities."""
    t = text.lower()
    mods = set()
    m = re.search(r"\*\*input:?\*\*:?\s*([^\n*]*?)(?:\s{2,}|\s-\s|$)", text, re.I)
    scope = m.group(1).lower() if m else None
    if scope is not None:
        for key, name in (("text", "text"), ("image", "image"), ("audio", "audio"), ("pdf", "image"), ("video", "video"), ("forms", "image"), ("tables", "image")):
            if key in scope:
                mods.add(name)
        return sorted(mods) or None
    if "text in/text out" in t or "text-only" in t or "text only processing" in t:
        return ["text"]
    if "text and image" in t or "image input" in t or "input: text/image" in t or "image processing" in t or "(input" in t and "image" in t:
        return ["image", "text"]
    if "text input" in t or "text (input" in t:
        return ["text"]
    return None


def output_modalities(text):
    m = re.search(r"\*\*output:?\*\*:?\s*([^\n*]*?)(?:\s{2,}|\s-\s|$)", text, re.I)
    if not m:
        return None
    scope = m.group(1).lower()
    mods = sorted(n for k, n in (("text", "text"), ("image", "image"), ("markdown", "text"), ("audio", "audio"), ("video", "video")) if k in scope)
    return mods or None


# ----------------------------------------------------------------------------- tables

def tables(md):
    """Yield (zone, h2, h3, header, rows) for every markdown table. zone is the pivot: 'azure-openai' or 'azure-direct-others'."""
    zone = h2 = h3 = ""
    lines = md.split("\n")
    i = 0
    while i < len(lines):
        ln = lines[i]
        m = re.match(r'::: zone pivot="([^"]+)"', ln)
        if m:
            zone = m.group(1)
        elif ln.startswith(":::"):
            zone = ""
        elif ln.startswith("## "):
            h2, h3 = ln[3:].strip(), ""
        elif re.match(r"#{3,4} ", ln):
            h3 = ln.lstrip("#").strip()
        elif ln.startswith("|") and i + 1 < len(lines) and re.match(r"\|\s*-{3}", lines[i + 1]):
            header = [clean(c).lower() for c in split_row(ln)]
            rows = []
            j = i + 2
            while j < len(lines) and lines[j].startswith("|"):
                rows.append(split_row(lines[j]))
                j += 1
            yield zone, h2, h3, header, rows
            i = j
            continue
        i += 1


def split_row(line):
    body = line.strip()
    if body.startswith("|"):
        body = body[1:]
    if body.endswith("|"):
        body = body[:-1]
    return [c.strip() for c in re.split(r"(?<!\\)\|", body)]


def base(vendor, family, kind, ref, source):
    return {"id": ref["id"].lower(), "page_id": ref["id"], "vendor": vendor, "family": family, "kind": kind, "version": ref["version"], "lifecycle": ref["lifecycle"],
            "context": None, "max_input": None, "max_output": None, "input_modalities": None, "output_modalities": None,
            "tools": None, "reasoning": None, "vision": None, "training_cutoff": None, "source": source}


def caps_from_description(rec, desc):
    d = clean(desc)
    low = d.lower()
    if re.search(r"function|tools|tool calling", low):
        rec["tools"] = True
    if "reasoning" in low:
        rec["reasoning"] = True
    mods = input_modalities(d)
    rec["input_modalities"] = mods
    if mods is not None:
        rec["vision"] = "image" in mods
    if "text output" in low or "output: text" in low or "output**: text" in low or "text in/text out" in low or "text-only" in low:
        rec["output_modalities"] = ["text"]


def parse_models(md):
    """The catalog rows of the page. Returns (records, skipped, retired_rows): every row, one dict per (id, version); merging comes later."""
    recs, skipped, retired = [], [], []

    def add(rec, ref):
        if ref["retired"]:
            retired.append({"id": rec["id"], "version": rec["version"], "reason": "marked Retired on the page"})
        else:
            recs.append(rec)

    for zone, h2, h3, header, rows in tables(md):
        sect = f"{h2} / {h3}" if h3 else h2
        # ---- Azure OpenAI tables
        if zone == "azure-openai" and header[:1] == ["model id"]:
            for cells in rows:
                refs = model_refs(cells[0])
                if not refs:
                    skipped.append({"section": sect, "row": clean(cells[0])[:60], "reason": "no model id in the first cell"})
                    continue
                for ref in refs:
                    kind, fam = "chat", h2.lower()
                    if h2 == "Embeddings":
                        kind = "embeddings"
                    elif h2 == "Image generation models":
                        kind = "image"
                    elif h2 == "Video generation models":
                        kind = "video"
                    elif h3 == "GPT-4o audio models":
                        kind = "realtime" if "realtime" in ref["id"] else "audio"
                    elif h3.startswith("Speech-to-text") or h3.startswith("Speech translation"):
                        kind = "stt"
                    elif h3.startswith("Text-to-speech"):
                        kind = "tts"
                    elif h2 in ("Fine-tuning models", "Assistants (preview)") or "region" in h3.lower():
                        continue
                    rec = base("openai", fam, kind, ref, "azure-openai: " + sect)
                    if header == ["model id", "description", "context window", "max output tokens", "training data (up to)"]:
                        rec["context"], rec["max_input"], rec["max_output"] = parse_context(cells[2])
                        mo = num(clean(cells[3]))
                        rec["max_output"] = mo if mo is not None else rec["max_output"]
                        rec["training_cutoff"] = parse_cutoff(cells[4])
                        caps_from_description(rec, cells[1])
                    elif header == ["model id", "description", "max request (tokens)", "training data (up to)"]:
                        rec["context"], rec["max_input"], rec["max_output"] = parse_context(cells[2])
                        rec["training_cutoff"] = parse_cutoff(cells[3])
                        if kind == "chat":
                            caps_from_description(rec, cells[1])
                        else:  # audio rows: one cell may carry several models; modalities are audio and text
                            rec["input_modalities"], rec["output_modalities"] = ["audio", "text"], ["audio", "text"]
                    elif header == ["model id", "max request (tokens)", "output dimensions", "training data (up to)"]:
                        rec["context"] = num(clean(cells[1]))
                        rec["training_cutoff"] = parse_cutoff(cells[3])
                        rec["input_modalities"], rec["output_modalities"] = ["text"], None
                        rec["dimensions"] = num(clean(cells[2]))
                    elif header == ["model id", "max request (characters)"]:
                        rec["max_request_chars"] = num(clean(cells[1]))
                        rec["input_modalities"], rec["output_modalities"] = ["text"], ["video" if kind == "video" else "image"]
                    elif header == ["model id", "description", "max request (audio file size)"]:
                        rec["input_modalities"], rec["output_modalities"] = ["audio"], ["text"]
                        rec["max_request_bytes"] = (num(clean(cells[2])) or 0) * 1_000_000 or None
                    elif header == ["model id", "description"]:
                        rec["input_modalities"], rec["output_modalities"] = ["text"], ["audio"]
                    else:
                        skipped.append({"section": sect, "row": ref["id"], "reason": "table shape not recognised: " + " | ".join(header)})
                        continue
                    add(rec, ref)
            continue
        # ---- other collections: Model | Type | Capabilities (BFL has 'type & api endpoint')
        if zone == "azure-direct-others" and header[:1] == ["model"] and len(header) == 3:
            vendor = re.sub(r"\s+models sold by azure$", "", h2, flags=re.I)
            for cells in rows:
                refs = model_refs(cells[0])
                if not refs:
                    skipped.append({"section": sect, "row": clean(cells[0])[:60], "reason": "no model id in the first cell"})
                    continue
                ref = refs[0]
                typ, caps = clean(cells[1]).lower(), clean(cells[2])
                row_text = clean(cells[0]).lower()
                if "generally available" in row_text:
                    ref["lifecycle"] = "ga"
                if "rerank" in typ:
                    kind = "rerank"
                elif "image generation" in typ or "text-to-image" in typ:
                    kind = "image"
                elif "image-to-text" in typ:
                    kind = "ocr"
                elif typ.startswith("embedding"):
                    kind = "embeddings"
                elif "chat" in typ:
                    kind = "chat"
                else:
                    skipped.append({"section": sect, "row": ref["id"], "reason": "type '%s' has no gateway endpoint" % typ[:50]})
                    continue
                rec = base(vendor, vendor.lower(), kind, ref, "others: " + sect)
                ctx = re.search(r"context (?:length|window)\W*\**\s*:?\**\s*([\d,.]+\s*[MK]?)", caps, re.I)
                bullet = lambda label: re.search(r"\*\*" + label + r":\*\*(.*?)(?=\s-\s\*\*|$)", caps, re.I)  # one bullet only, never the next one
                inp = re.search(r"\(([\d,.]+\s*[MK]?)\s*tokens", bullet("input").group(1)) if bullet("input") else None
                out = re.search(r"\(([\d,.]+\s*[MK]?)\s*tokens", bullet("output").group(1)) if bullet("output") else None
                rec["max_input"] = num(inp.group(1)) if inp else None
                rec["max_output"] = num(out.group(1)) if out else None
                rec["context"] = num(ctx.group(1)) if ctx else rec["max_input"]
                rec["input_modalities"] = input_modalities(caps)
                rec["output_modalities"] = output_modalities(caps)
                tc = re.search(r"tool calling:?\**:?\s*(yes|no)", caps, re.I)
                rec["tools"] = (tc.group(1).lower() == "yes") if tc else None
                if kind == "chat":
                    rec["reasoning"] = True if "reasoning" in (clean(cells[1]).lower() + " " + ref["id"].lower()) else None
                    if rec["input_modalities"] is not None:
                        rec["vision"] = "image" in rec["input_modalities"]
                add(rec, ref)
            continue
        if zone and header[:1] in (["model id"], ["model"]):
            skipped.append({"section": sect, "row": "(table)", "reason": "not a catalog table: " + " | ".join(header)})
    return recs, skipped, retired


# ----------------------------------------------------------------------------- retirement schedule

def norm_id(s):
    return re.sub(r"[.\s]", "-", s.lower())


def parse_retirements(md):
    """The 'Foundry Models sold by Azure' part of the schedule: {normalised id: [{version, status, retires_at, replacement}]}."""
    end = md.find("## Foundry Models from partners")
    md = md[: end if end > 0 else len(md)]
    out = {}
    for _zone, _h2, _h3, header, rows in tables(md.replace("\n### ", "\n### ")):
        if header != ["model", "version", "lifecycle", "retirement date", "replacement"]:
            continue
        for cells in rows:
            if len(cells) < 5:
                continue
            date = re.search(r"(\d{4}-\d{2}-\d{2})", clean(cells[3]))
            out.setdefault(norm_id(clean(cells[0])), []).append({"version": clean(cells[1]), "status": clean(cells[2]), "retires_at": date.group(1) if date else None,
                                                                    "replacement": re.sub(r"\^\d+\^", "", clean(cells[4])) if clean(cells[4]) not in ("—", "-") else None})
    return out


def retirement_for(sched, model_id, version):
    rows = sched.get(norm_id(model_id), [])
    if version:
        for r in rows:
            if r["version"] == version:
                return r
        return None
    dated = [r for r in rows if r["retires_at"]]
    return max(dated, key=lambda r: r["retires_at"]) if dated else None


# ----------------------------------------------------------------------------- build

def vkey(v):
    return (v or "", )


def build(models_md, retire_md, today=None, fetched_at=None):
    today = today or datetime.date.today().isoformat()
    rows, skipped, retired = parse_models(models_md)
    sched = parse_retirements(retire_md)
    by_id = {}
    for r in rows:
        ret = retirement_for(sched, r["id"], r["version"])
        r["retires_at"] = ret["retires_at"] if ret else None
        r["retirement_status"] = ret["status"] if ret else None
        r["replacement"] = ret["replacement"] if ret else None
        if r["retires_at"] and r["retires_at"] < today:
            retired.append({"id": r["id"], "version": r["version"], "reason": "retirement date %s is before %s" % (r["retires_at"], today)})
            continue
        by_id.setdefault(r["id"], []).append(r)
    models = []
    for mid, vs in by_id.items():
        vs.sort(key=lambda r: (r["version"] or ""))
        newest = dict(vs[-1])
        seen, versions = set(), []
        for v in vs:  # the same model can sit in two tables (whisper: transcription and translation): list a version once
            key = (v["version"], v["lifecycle"], v["retires_at"])
            if key not in seen:
                seen.add(key)
                versions.append({"version": v["version"], "lifecycle": v["lifecycle"], "retires_at": v["retires_at"], "retirement_status": v["retirement_status"]})
        newest["versions"] = versions
        models.append(newest)
    models.sort(key=lambda m: (m["vendor"], m["id"]))
    unknown_mod = sorted(m["id"] for m in models if m["kind"] == "chat" and m["input_modalities"] is None)
    no_retire = sorted(m["id"] for m in models if m["retires_at"] is None)
    fm = front_matter(models_md)
    return {
        "source": {"models_url": MODELS_URL, "retirement_url": RETIRE_URL, "page_updated_at": fm.get("updated_at"), "page_git_commit": fm.get("git_commit_id"),
                   "fetched_at": fetched_at or datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), "today": today,
                   "note": "rendered markdown from learn.microsoft.com (GitHub source not readable); a flag of null means the page does not say"},
        "counts": {"models": len(models), "rows_parsed": len(rows), "retired_left_out": len(retired), "skipped": len(skipped),
                   "by_kind": {k: sum(1 for m in models if m["kind"] == k) for k in KINDS if any(m["kind"] == k for m in models)},
                   "chat_without_modality_info": len(unknown_mod), "without_retirement_date": len(no_retire)},
        "chat_without_modality_info": unknown_mod,
        "without_retirement_date": no_retire,
        "retired": retired,
        "skipped": skipped,
        "models": models,
    }


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--out", default="supabase/seed/foundry_models.json")
    ap.add_argument("--models-file", help="read the models page markdown from a file instead of fetching it")
    ap.add_argument("--retire-file", help="read the retirement schedule markdown from a file instead of fetching it")
    a = ap.parse_args(argv)
    models_md = open(a.models_file, encoding="utf-8").read() if a.models_file else fetch(MODELS_URL)
    retire_md = open(a.retire_file, encoding="utf-8").read() if a.retire_file else fetch(RETIRE_URL)
    doc = build(models_md, retire_md)
    with open(a.out, "w", encoding="utf-8") as f:
        json.dump(doc, f, indent=1, ensure_ascii=False)
        f.write("\n")
    c = doc["counts"]
    print(f"wrote {a.out}: {c['models']} models from {c['rows_parsed']} rows; {c['retired_left_out']} retired left out; {c['skipped']} rows skipped")
    print("by kind:", ", ".join(f"{k} {v}" for k, v in c["by_kind"].items()))
    print(f"chat models without modality info: {c['chat_without_modality_info']}; models without a retirement date: {c['without_retirement_date']}")
    for s in doc["skipped"]:
        print("  skipped:", s["section"], "|", s["row"], "|", s["reason"])
    return 0


if __name__ == "__main__":
    sys.exit(main())
