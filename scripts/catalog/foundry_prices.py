#!/usr/bin/env python3
"""Foundry prices (module C2): token prices for the models in supabase/seed/foundry_models.json, from the public Azure Retail Prices API.

    python3 -I scripts/catalog/foundry_prices.py [--models supabase/seed/foundry_models.json] [--prices-file F]

Reads the models file (module C1) and writes the same file back with a `price` object per model (or `price: null` and a `price_note` that says why not).
Source: https://prices.azure.com/api/retail/prices (no key, public list prices). The `Foundry Models` service, region eastus2, USD, type Consumption;
the same global meters are fetched for eastus, westus and swedencentral to prove that a Global price does not depend on the region.

A WRONG price is worse than none: an unpriced model stays "price not verified" (verified_at = null) and the operator enters the price by hand. So the
matcher is deliberately strict:
  * A meter name is split into tokens; known qualifier tokens (global/data zone, input/output/cached, batch/flex/priority, short/long context) are taken
    out and what remains must EQUAL the stem of the model (see STEMS and stem_for), with at most one extra token that is the model version as MMDD.
    Anything left over (ft, training, hosting, rt, aud, img ...) means "not a plain token price of this model" and the meter is ignored.
  * Only Global deployment, standard tier (not batch, flex or priority) and short context count for the main price. Exactly ONE candidate per component,
    otherwise the component stays empty and the reason is written down. Never the first one, never the cheapest.
  * Long-context and cache-write meters are stored as extra fields; they are NOT folded into the main price (the catalog has one price per direction).
  * Units come from unitOfMeasure ('1K' or '1M'), never from the meter name. Prices are USD per 1M tokens.
  * Only token-metered chat and embedding models are priced. Image, audio, video, rerank, ocr, stt and tts meters use other units (per image, hour,
    1K searches, text and audio tokens apart): they stay unpriced with that reason until the catalog schema can hold the unit (C3a).
Every priced component keeps skuName, meterId, productName, unitOfMeasure, effectiveStartDate, region and the fetch time, so it can be re-checked.
Standard library only. fetch is separate from the matching, so the tests run offline. Nothing is written to the database (that is C3b).
"""
import argparse
import datetime
import json
import re
import sys
import urllib.parse
import urllib.request

API = "https://prices.azure.com/api/retail/prices"
SERVICE = "Foundry Models"
REGION = "eastus2"
CHECK_REGIONS = ("eastus", "westus", "swedencentral")

OPENAI_PRODUCTS = ("Azure OpenAI", "Azure OpenAI GPT5", "Azure OpenAI GPT6", "Azure OpenAI Reasoning", "Azure OpenAI Embedding", "Azure OpenAI OSS Models")

# Models whose meter names do not repeat their id. (product, stem tokens) and optionally a different stem for the cached meter. Written from the data:
# a meter name such as "V4 Flash Inp glbl" says nothing about the vendor, so the product name is part of the match.
STEMS = {
    "llama-3.3-70b-instruct": ("Azure Llama Models", ["llama", "3.3", "70b"]),
    "llama-4-maverick-17b-128e-instruct-fp8": ("Azure Llama Models", ["llama", "4", "maverick", "17b"]),
    "deepseek-v3.2": ("Azure Deepseek Models", ["v3.2"]),
    "deepseek-v3.2-speciale": ("Azure Deepseek Models", ["v3.2", "sp"]),
    "deepseek-v4-flash": ("Azure Deepseek Models", ["v4", "flash"]),
    "deepseek-v4-flash-0731": ("Azure Deepseek Models", ["v4", "flash", "0731"]),
    "deepseek-v4-pro": ("Azure Deepseek Models", ["v4", "pro"]),
    "deepseek-v4.1-flash": ("Azure Deepseek Models", ["v4.1", "flash"]),
    "grok-4.7": ("Azure Grok Models", ["4.7"]),
    "grok-4.6": ("Azure Grok Models", ["4.6"]),
    "grok-4.3": ("Azure Grok Models", ["4.3"]),
    "grok-4": ("Azure Grok Models", ["grok", "4"]),
    "grok-code-fast-1": ("Azure Grok Models", ["code", "fast", "1"]),
    "kimi-k3.1-pro": ("Azure Kimi", ["kimi", "3.1", "pro"]),
    "kimi-k2.7-code": ("Azure Kimi", ["k2.7", "code"]),
    "kimi-k2.6": ("Azure Kimi", ["k2.6", "thinking"], ["k2.6"]),
    "kimi-k2.5": ("Azure Kimi", ["k2.5", "thinking"], ["k2.5"]),
    "mistral-large-3": ("Azure Mistral Models", ["large", "3"]),
    "mistral-large-4-latest": ("Azure Mistral Models", ["large", "4"]),
    "cohere-command-a": ("Cohere Models", ["command", "a"]),
    "mai-thinking-1": ("MAI Models", ["mai", "thinking", "1"]),
}

DEPLOY = {"gl": "global", "glbl": "global", "global": "global", "glb": "global", "dz": "datazone", "dzone": "datazone", "dzn": "datazone", "datazone": "datazone",
          "rgnl": "regional", "regnl": "regional", "regional": "regional"}
COMPONENT = {"inp": "input", "inpt": "input", "input": "input", "in": "input", "opt": "output", "outp": "output", "outpt": "output", "output": "output", "out": "output"}
CACHED = {"cd", "cchd", "cached", "cache"}
WRITE = {"wr", "write"}
TIER = {"batch": "batch", "flex": "flex", "fl": "flex", "pp": "priority", "std": "standard"}
CONTEXT = {"shortco": "short", "shco": "short", "longco": "long", "loco": "long", "l": "long"}
NOISE = {"tokens", "token", "1m", "1k"}


# ----------------------------------------------------------------------------- fetching

def fetch_region(region, timeout=60):
    flt = f"serviceName eq '{SERVICE}' and armRegionName eq '{region}' and currencyCode eq 'USD'"
    url = API + "?api-version=2023-01-01-preview&$filter=" + urllib.parse.quote(flt)
    items = []
    while url:
        with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "catalog-script"}), timeout=timeout) as r:
            d = json.load(r)
        items += [i for i in d["Items"] if i.get("type") == "Consumption"]
        url = d.get("NextPageLink")
    return items


# ----------------------------------------------------------------------------- meter names

def tokens(sku):
    s = sku.lower().replace("data zone", "dz")
    return [t for t in re.split(r"[\s\-_/()]+", s) if t]


def classify(sku):
    """Split a meter (sku) name into its model part and its qualifiers. Returns a dict:
    model (list of tokens), deployment, component ('input'/'output'/'cached'/'cache_write'/None), tier, context."""
    model, dep, comp, cached, write, tier, ctx = [], None, None, False, False, None, None
    for t in tokens(sku):
        if t in NOISE:
            continue
        if t in DEPLOY:
            dep = DEPLOY[t]
        elif t in COMPONENT:
            comp = COMPONENT[t]
        elif t in CACHED:
            cached = True
        elif t in WRITE:
            write = True
        elif t in TIER:
            tier = TIER[t]
        elif t in CONTEXT:
            ctx = CONTEXT[t]
        else:
            model.append(t)
    if write:
        component = "cache_write"
    elif cached:
        component = "cached"
    else:
        component = comp
    return {"model": model, "deployment": dep, "component": component, "tier": tier, "context": ctx}


def stem_for(model):
    """(products, stem tokens, cached stem tokens or None, accepted version tokens) for a model record of foundry_models.json.
    A version shows up in meter names as MMDD ('1120') or MMDDYYYY ('10072026') of the model version date."""
    mid = model["id"]
    if mid in STEMS:
        e = STEMS[mid]
        return (e[0],), e[1], (e[2] if len(e) > 2 else None), ()
    versions = ()
    if model.get("version") and re.fullmatch(r"\d{4}-\d{2}-\d{2}", model["version"]):
        y, mo, d = model["version"].split("-")
        versions = (mo + d, mo + d + y)
    return OPENAI_PRODUCTS, [t for t in re.split(r"[\s\-_]+", mid) if t], None, versions


def model_part_matches(part, stem, versions):
    """The model part of a meter equals the stem, optionally with the version date as one extra token. A leading 'gpt' may be missing on either side and
    dots are ignored ('61 terra' is gpt-6.1-terra); nothing else may be left over."""
    def norm(p):
        p = [t.replace(".", "") for t in p]
        return p[1:] if p and p[0] == "gpt" else p
    part, stem = norm(part), norm(stem)
    if part == stem:
        return True
    if len(part) == len(stem) + 1:
        for v in versions:
            if part.count(v) == 1 and [t for t in part if t != v] == stem:
                return True
    return False


def per_million(item):
    unit = item["unitOfMeasure"]
    if unit == "1K":
        return round(item["retailPrice"] * 1000, 10)
    if unit == "1M":
        return round(item["retailPrice"], 10)
    return None


def trace(item, region, fetched_at):
    return {"skuName": item["skuName"], "meterId": item.get("meterId"), "productName": item["productName"], "unitOfMeasure": item["unitOfMeasure"],
            "retailPrice": item["retailPrice"], "effectiveStartDate": item.get("effectiveStartDate"), "region": region, "fetched_at": fetched_at}


def price_model(model, items, region, fetched_at):
    """Returns (price dict or None, note). `price` has per-1M-token USD values for input / output / cached_input (None when absent) plus `sources`."""
    if model["kind"] not in ("chat", "embeddings"):
        return None, "not token-priced here: %s models are billed per image, second, hour, search or page, or by text and audio tokens apart (unit support comes with C3a)" % model["kind"]
    products, stem, cached_stem, versions = stem_for(model)
    cands = {"input": [], "output": [], "cached": [], "cache_write": []}
    long_ctx = {"input": [], "output": [], "cached": []}
    for it in items:
        if it["productName"] not in products:
            continue
        c = classify(it["skuName"])
        if c["deployment"] != "global" or c["tier"] not in (None, "standard"):
            continue
        comp = c["component"]
        if comp is None and model["kind"] == "embeddings":
            comp = "input"  # embedding meters carry no 'input' word
        if comp not in cands:
            continue
        want = cached_stem if (comp == "cached" and cached_stem) else stem
        if not model_part_matches(c["model"], want, versions):
            continue
        if per_million(it) is None:
            continue
        if c["context"] == "long":
            if comp in long_ctx:
                long_ctx[comp].append(it)
            continue
        cands[comp].append(it)
    price, notes = {"unit": "USD per 1M tokens", "sources": {}}, []
    for comp, key in (("input", "input"), ("output", "output"), ("cached", "cached_input")):
        got = cands[comp]
        if len(got) == 1:
            price[key] = per_million(got[0])
            price["sources"][key] = trace(got[0], region, fetched_at)
        else:
            price[key] = None
            if len(got) > 1:
                notes.append("%s: %d candidate meters (%s)" % (key, len(got), "; ".join(g["skuName"] for g in got)))
            elif comp != "cached" and not (comp == "output" and model["kind"] == "embeddings"):
                notes.append("%s: no meter found" % key)
    if cands["cache_write"] and len(cands["cache_write"]) == 1:
        price["cache_write"] = per_million(cands["cache_write"][0])
        price["sources"]["cache_write"] = trace(cands["cache_write"][0], region, fetched_at)
    lc = {k: per_million(v[0]) for k, v in long_ctx.items() if len(v) == 1}
    if lc:
        price["long_context"] = lc  # NOT used in the main price: requests above the short-context limit cost more
    if price["input"] is None or (price["output"] is None and model["kind"] == "chat"):
        return None, "; ".join(notes) or "no matching meter"
    return price, "; ".join(notes) or None


# ----------------------------------------------------------------------------- build

def index_by_region(raw):
    return {r: items for r, items in raw.items()}


def apply_prices(doc, raw, fetched_at):
    """Writes `price` and `price_note` into every model of the models document. raw = {region: [items]}. Returns the report."""
    priced, unpriced, region_diffs, region_missing = [], [], [], []
    for m in doc["models"]:
        price, note = price_model(m, raw[REGION], REGION, fetched_at)
        m["price"], m["price_note"] = price, note
        if price is None:
            unpriced.append((m["id"], m["kind"], note))
            continue
        priced.append(m["id"])
        for r in CHECK_REGIONS:
            if r not in raw:
                continue
            other, _ = price_model(m, raw[r], r, fetched_at)
            if other is None:
                region_missing.append({"id": m["id"], "region": r})
                continue
            if not all(other[k] == price[k] for k in ("input", "output", "cached_input")):
                region_diffs.append({"id": m["id"], "region": r, "eastus2": {k: price[k] for k in ("input", "output", "cached_input")},
                                     "other": {k: other[k] for k in ("input", "output", "cached_input")}})
    doc["price_source"] = {"api": API, "service": SERVICE, "region": REGION, "checked_regions": [r for r in CHECK_REGIONS if r in raw], "currency": "USD",
                           "fetched_at": fetched_at, "tier": "Global, standard (not batch, flex or priority), short context",
                           "note": "list prices from the public Retail Prices API; whether a price counts as verified is decided when the catalog is imported (C3b)"}
    kinds = {}
    for m in doc["models"]:
        k = kinds.setdefault(m["kind"], {"priced": 0, "unpriced": 0})
        k["priced" if m["price"] else "unpriced"] += 1
    doc["price_counts"] = {"priced": len(priced), "unpriced": len(unpriced), "by_kind": kinds, "region_differences": len(region_diffs), "meter_missing_in_a_checked_region": len(region_missing)}
    doc["price_region_differences"] = region_diffs
    doc["price_not_offered_in_region"] = region_missing
    return {"priced": priced, "unpriced": unpriced, "region_diffs": region_diffs, "region_missing": region_missing, "by_kind": kinds}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--models", default="supabase/seed/foundry_models.json")
    ap.add_argument("--prices-file", help="read {region: [items]} from a JSON file instead of calling the API")
    a = ap.parse_args(argv)
    with open(a.models, encoding="utf-8") as f:
        doc = json.load(f)
    fetched_at = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    if a.prices_file:
        raw = json.load(open(a.prices_file, encoding="utf-8"))
    else:
        raw = {r: fetch_region(r) for r in (REGION,) + CHECK_REGIONS}
    rep = apply_prices(doc, raw, fetched_at)
    with open(a.models, "w", encoding="utf-8") as f:
        json.dump(doc, f, indent=1, ensure_ascii=False)
        f.write("\n")
    print(f"priced {len(rep['priced'])} of {len(doc['models'])} models (USD per 1M tokens, Global standard); {len(rep['unpriced'])} stay unpriced")
    for k, v in rep["by_kind"].items():
        print(f"  {k}: {v['priced']} priced, {v['unpriced']} unpriced")
    print(f"global prices that differ between {REGION} and {', '.join(CHECK_REGIONS)}: {len(rep['region_diffs'])}")
    print(f"models with no Global meter in one of the checked regions (not offered there, not a price difference): {len(rep['region_missing'])}")
    for d in rep["region_diffs"][:20]:
        print("  region difference:", d)
    print("unpriced chat and embedding models:")
    for mid, kind, note in rep["unpriced"]:
        if kind in ("chat", "embeddings"):
            print(f"  {mid}: {note}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
