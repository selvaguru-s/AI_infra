"""Temporary catalog rows for the two-Azure-resource e2e suites (module A1). Usage: a1_fixture.py create | delete
   create: a second Azure resource as a provider row (azure-eastus2, adapter azure) and two models that have a route on EACH resource:
           a1-chat       azure-openai (priority 1) -> azure-eastus2 (priority 2)
           a1-embed      the same, an embeddings model
           a1-only-b     azure-eastus2 only (a model that exists on resource B alone)
   delete: removes them again, plus their catalog_changes history (it records every change, CLAUDE.md gotcha).
   Run `create` BEFORE the gateways that use them start (a gateway reads the catalog at start), and `delete` when the suites are done.
   Nothing here goes into the seed or a migration: seed-catalog.sh deletes routes it does not list."""
import sys
import supa

PROV = "azure-eastus2"
MODELS = {
    "a1-chat": ({"chat": True, "tools": True, "vision": True, "json": True, "streaming": True}, [("azure-openai", 1), (PROV, 2)], 1.0, 2.0),
    "a1-embed": ({"embeddings": True}, [("azure-openai", 1), (PROV, 2)], 0.02, 0.0),
    "a1-only-b": ({"chat": True, "streaming": True}, [(PROV, 1)], 1.0, 2.0),
    "a1-image": ({}, [("azure-openai", 1)], 5.0, 0.0),  # an image model (kind image): listed, never callable (C3a, kind_e2e.py)
}
KINDS = {"a1-image": "image"}


def ok(st, what):
    assert st in (200, 201, 204), f"{what}: HTTP {st}"


def delete():
    svc = supa.service
    for name in MODELS:
        st, rows = svc("GET", f"/rest/v1/models?public_name=eq.{name}&select=id")
        for r in rows if isinstance(rows, list) else []:
            svc("DELETE", f"/rest/v1/model_routes?model_id=eq.{r['id']}")
            svc("DELETE", f"/rest/v1/models?id=eq.{r['id']}")
    svc("DELETE", f"/rest/v1/model_routes?provider=eq.{PROV}")  # anything else a failed run left on the fixture resource
    svc("DELETE", f"/rest/v1/providers?id=eq.{PROV}")
    svc("DELETE", "/rest/v1/catalog_changes?label=like.a1-*")
    svc("DELETE", f"/rest/v1/catalog_changes?label=like.*{PROV}*")
    svc("DELETE", f"/rest/v1/catalog_changes?row_id=eq.{PROV}")


def create():
    delete()
    svc = supa.service
    st, _ = svc("POST", "/rest/v1/providers", {"id": PROV, "display_name": "Azure East US 2 (e2e)", "badge": "AZ", "kind": "built-in", "adapter": "azure", "enabled": True, "sort": 11})
    ok(st, "provider")
    for name, (caps, routes, pin, pout) in MODELS.items():
        st, rows = svc("POST", "/rest/v1/models", {"public_name": name, "display_name": name, "family": "a1-test", "capabilities": caps, "context_length": 128000,
                                                   "max_output_tokens": 16000, "enabled": True, "kind": KINDS.get(name, "chat")}, {"Prefer": "return=representation"})
        ok(st, f"model {name}")
        for prov, prio in routes:
            st, _ = svc("POST", "/rest/v1/model_routes", {"model_id": rows[0]["id"], "provider": prov, "provider_model_id": name, "priority": prio,
                                                          "input_price": pin, "output_price": pout, "enabled": True})
            ok(st, f"route {name} {prov}")
    print("a1 fixture created:", ", ".join(MODELS), "+ provider", PROV)


if __name__ == "__main__":
    {"create": create, "delete": delete}[sys.argv[1]]()
    if sys.argv[1] == "delete":
        print("a1 fixture removed")
