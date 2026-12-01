"""Phase 4 G19: export one organization's review labels as labelled examples (JSONL), with the text read back from the request log.

    SUPABASE_URL=... SUPABASE_SECRET_KEY=... CLICKHOUSE_URL=... \\
      python3 -m retrain.export --org <org uuid> --out /path/to/examples.jsonl [--guardrail injection|harm]

READ THIS FIRST. The output holds customers' text (masked on a best-effort basis: emails, keys, cards, phones, IP addresses; names and street addresses are NOT masked).
Keep it on this machine, do not commit it, and do not use it to train anything that serves OTHER organizations unless this organization has agreed in the data-use terms.
Using it only to measure and calibrate THIS organization's own thresholds needs no such agreement. Nothing leaves this machine: the script talks to your own Supabase
and ClickHouse only. It prints counts, never text.
"""
import argparse
import json
import os
import re
import sys
import urllib.parse
import urllib.request

from . import labels as L

UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.I)


def _get(url, headers):
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read().decode())


def fetch_labels(supabase_url, key, org, guardrail=None, page=1000):
    """All of the organization's labels for the model guardrails (the service key reads past RLS; the org id filter is the scope)."""
    hdr = {"apikey": key, "Authorization": "Bearer " + key}
    gs = guardrail or ",".join(L.GUARDRAILS)
    out, offset = [], 0
    while True:
        q = urllib.parse.urlencode({"org_id": "eq." + org, "guardrail": f"in.({gs})", "select": "request_id,guardrail,finding,source,stage,action,score,verdict,project_id", "order": "created_at", "limit": page, "offset": offset})
        rows = _get(f"{supabase_url.rstrip('/')}/rest/v1/security_labels?{q}", hdr)
        out += rows
        if len(rows) < page:
            return out
        offset += page


def fetch_bodies(clickhouse_url, org, request_ids, user="", password="", batch=100):
    """request_id -> (request_body, response_body) for the ids that still have a stored body (ClickHouse, typed parameters, read-only)."""
    out = {}
    ids = sorted(set(request_ids))
    for i in range(0, len(ids), batch):
        part = ids[i:i + batch]
        qs = urllib.parse.urlencode({"default_format": "JSONEachRow", "readonly": "2", "param_org": org, "param_ids": "[" + ",".join("'" + x.replace("\\", "\\\\").replace("'", "\\'") + "'" for x in part) + "]"})
        hdr = {}
        if user:
            hdr["X-ClickHouse-User"], hdr["X-ClickHouse-Key"] = user, password
        req = urllib.request.Request(clickhouse_url.rstrip("/") + "/?" + qs, data=b"SELECT request_id, request_body, response_body FROM gateway.request_bodies WHERE org_id = {org:UUID} AND request_id IN {ids:Array(String)}", headers=hdr, method="POST")
        with urllib.request.urlopen(req, timeout=60) as r:
            for line in r.read().decode().splitlines():
                if line:
                    j = json.loads(line)
                    out[j["request_id"]] = (j.get("request_body", ""), j.get("response_body", ""))
    return out


def build(label_rows, bodies):
    """(examples, skipped): skipped maps a reason to a count. A request without a stored body is the commonest reason."""
    examples, skipped, seen = [], {}, set()
    for row in label_rows:
        rb, sb = bodies.get(row["request_id"], (None, None))
        ex, why = (None, "no_stored_body") if rb is None else L.example(row, rb, sb)
        if ex is None:
            skipped[why] = skipped.get(why, 0) + 1
        elif ex["id"] in seen:
            skipped["duplicate"] = skipped.get("duplicate", 0) + 1
        else:
            seen.add(ex["id"])
            examples.append(ex)
    return examples, skipped


def summary(examples, skipped):
    by = {}
    for e in examples:
        k = (e["guardrail"], e["split"], e["label"])
        by[k] = by.get(k, 0) + 1
    lines = [f"examples: {len(examples)}"]
    for g in L.GUARDRAILS:
        for sp in ("train", "test"):
            lines.append(f"  {g:9} {sp:5} positive {by.get((g, sp, 1), 0):4}  negative {by.get((g, sp, 0), 0):4}")
    lines.append("skipped: " + (", ".join(f"{k} {v}" for k, v in sorted(skipped.items())) or "none"))
    return "\n".join(lines)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--org", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--guardrail", choices=L.GUARDRAILS)
    a = ap.parse_args(argv)
    env = os.environ
    if not UUID.match(a.org):
        sys.exit("--org must be an organization id (uuid)")
    for k in ("SUPABASE_URL", "SUPABASE_SECRET_KEY", "CLICKHOUSE_URL"):
        if not env.get(k):
            sys.exit(f"{k} is required")
    rows = fetch_labels(env["SUPABASE_URL"], env["SUPABASE_SECRET_KEY"], a.org, a.guardrail)
    bodies = fetch_bodies(env["CLICKHOUSE_URL"], a.org, [r["request_id"] for r in rows], env.get("CLICKHOUSE_USER", ""), env.get("CLICKHOUSE_PASSWORD", ""))
    examples, skipped = build(rows, bodies)
    fd = os.open(a.out, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)  # customers' text: readable by this user only
    with os.fdopen(fd, "w") as f:
        for e in examples:
            f.write(json.dumps(e, ensure_ascii=False) + "\n")
    print(f"{len(rows)} labels read, {len(bodies)} bodies found")
    print(summary(examples, skipped))
    print(f"written to {a.out} (mode 600). It holds customers' text: keep it here, do not commit it.")


if __name__ == "__main__":
    main()
