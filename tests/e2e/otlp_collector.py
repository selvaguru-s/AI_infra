"""A strict local OTLP/HTTP (JSON) trace collector for the e2e tests. It REJECTS payloads that do not follow the OTLP JSON
encoding (so a malformed exporter fails loudly) and appends every accepted span to a JSON-lines file.
usage: otlp_collector.py PORT OUTFILE"""
import json, re, sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT, OUT = int(sys.argv[1]), sys.argv[2]
HEX = lambda n: re.compile(rf"^[0-9a-f]{{{n}}}$")

def validate(doc):
    assert isinstance(doc.get("resourceSpans"), list) and doc["resourceSpans"], "resourceSpans"
    for rs in doc["resourceSpans"]:
        keys = {a["key"] for a in rs["resource"]["attributes"]}
        assert "service.name" in keys, "resource needs service.name"
        for ss in rs["scopeSpans"]:
            for sp in ss["spans"]:
                assert HEX(32).match(sp["traceId"]) and sp["traceId"] != "0" * 32, "traceId"
                assert HEX(16).match(sp["spanId"]) and sp["spanId"] != "0" * 16, "spanId"
                assert "parentSpanId" not in sp or HEX(16).match(sp["parentSpanId"]), "parentSpanId"
                assert sp["name"], "name"
                assert sp["kind"] in (1, 2, 3, 4, 5), "kind"
                st, en = sp["startTimeUnixNano"], sp["endTimeUnixNano"]
                assert isinstance(st, str) and isinstance(en, str) and st.isdigit() and en.isdigit(), "64-bit ints are strings in OTLP/JSON"
                assert int(en) >= int(st), "end before start"
                assert sp["status"]["code"] in (0, 1, 2), "status"
                for a in sp["attributes"]:
                    assert len(a["value"]) == 1 and next(iter(a["value"])) in ("stringValue", "intValue", "boolValue", "doubleValue"), "attribute value"
                    if "intValue" in a["value"]:
                        assert isinstance(a["value"]["intValue"], str), "intValue is a string"

class H(BaseHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        if self.path != "/v1/traces" or self.headers.get("Content-Type") != "application/json":
            self.send_response(404); self.end_headers(); return
        try:
            doc = json.loads(body)
            validate(doc)
        except Exception as e:  # noqa
            self.send_response(400); self.end_headers(); self.wfile.write(f"invalid OTLP: {e!r}".encode()); return
        with open(OUT, "a") as f:
            for rs in doc["resourceSpans"]:
                svc = {a["key"]: a["value"] for a in rs["resource"]["attributes"]}
                for ss in rs["scopeSpans"]:
                    for sp in ss["spans"]:
                        f.write(json.dumps({"service": svc["service.name"]["stringValue"], **sp}) + "\n")
        self.send_response(200); self.send_header("Content-Type", "application/json"); self.end_headers(); self.wfile.write(b"{}")
    def log_message(self, *a): pass

ThreadingHTTPServer(("127.0.0.1", PORT), H).serve_forever()
