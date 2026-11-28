import { describe, expect, it } from "vitest";
import { DOCS_LINK, LANGS, promptHeader, SDK_LANG, SDK_PUBLISHED, snippet, tagsHeader, visibleLangs, type SnippetKind } from "./code-snippets";

const base = "https://gw.example.com/";
const kinds: SnippetKind[] = ["agent", "prompt", "auto", "tags", "feedback"];

describe("every kind in every language", () => {
  for (const kind of kinds) for (const { id } of LANGS) {
    it(`${kind} / ${id}: uses the gateway address, the key from the environment, and never a real key`, () => {
      const s = snippet(kind, id, { baseUrl: base, agent: "support-bot", prompt: { slug: "reply", label: "production", variables: ["customer"] } });
      expect(s).toContain("https://gw.example.com/v1");
      expect(s).not.toContain("com//v1");
      expect(s).toContain("GATEWAY_API_KEY");
      expect(s).not.toMatch(/gw_(live|test)_[0-9a-f]{8}/);
    });
  }
});

describe("agent", () => {
  it("asks for @name, which works with any SDK and needs no header", () => {
    expect(snippet("agent", "python", { baseUrl: base, agent: "support-bot" })).toContain('model="@support-bot"');
    expect(snippet("agent", "typescript", { baseUrl: base, agent: "support-bot" })).toContain('model: "@support-bot"');
    expect(snippet("agent", "curl", { baseUrl: base, agent: "support-bot" })).toContain('"model":"@support-bot"');
  });
});

describe("prompt", () => {
  const opts = { baseUrl: base, model: "gpt-6-sol", prompt: { slug: "reply", label: "production", variables: ["customer", "tone"] } };
  it("sends the stored prompt as the prompt field, with one example value per variable", () => {
    const py = snippet("prompt", "python", opts);
    expect(py).toContain('extra_body={"prompt": {');
    expect(py).toContain('"id": "reply"');
    expect(py).toContain('"label": "production"');
    expect(py).toContain('"customer": "your customer"');
    expect(py).toContain('"tone": "your tone"');
    expect(py).toContain('model="gpt-6-sol"');
    const ts = snippet("prompt", "typescript", opts);
    expect(ts).toContain("@ts-expect-error");
    expect(ts).toContain('id: "reply"');
    expect(ts).toContain('customer: "your customer"');
    const curl = snippet("prompt", "curl", opts);
    expect(curl).toContain('"prompt":{"id":"reply","label":"production","variables":{"customer":"your customer","tone":"your tone"}}');
  });
  it("uses a version instead of a label when asked, and leaves out variables when there are none", () => {
    const s = snippet("prompt", "curl", { baseUrl: base, prompt: { slug: "reply", version: 3 } });
    expect(s).toContain('"prompt":{"id":"reply","version":3}');
    expect(s).not.toContain("variables");
    expect(promptHeader({ slug: "reply", version: 3 })).toBe("reply@3");
    expect(promptHeader({ slug: "reply", label: "staging" })).toBe("reply@staging");
    expect(promptHeader({ slug: "reply" })).toBe("reply");
  });
  it("escapes quotes in names so the code still runs", () => {
    const py = snippet("prompt", "python", { baseUrl: base, prompt: { slug: 'a"b', variables: ['x"y'] } });
    expect(py).toContain('"id": "a\\"b"');
    expect(py).toContain('"x\\"y": "your x\\"y"');
  });
});

describe("auto and tags", () => {
  it("auto sends model auto and the goal header", () => {
    expect(snippet("auto", "python", { baseUrl: base, goal: "cost" })).toContain('extra_headers={"x-gateway-goal": "cost"}');
    expect(snippet("auto", "typescript", { baseUrl: base })).toContain('{ headers: { "x-gateway-goal": "balanced" } }');
    expect(snippet("auto", "curl", { baseUrl: base, goal: "speed" })).toContain("-H 'x-gateway-goal: speed'");
    expect(snippet("auto", "curl", { baseUrl: base })).toContain('"model":"auto"');
  });
  it("tags are a key=value list in one header, commas in values are removed", () => {
    expect(tagsHeader({ customer: "acme", feature: "chat" })).toBe("customer=acme,feature=chat");
    expect(tagsHeader({ note: "a,b" })).toBe("note=a b");
    expect(snippet("tags", "python", { baseUrl: base })).toContain('"customer=acme,feature=chat"');
    expect(snippet("tags", "curl", { baseUrl: base, tags: { team: "ops" } })).toContain("-H 'x-gateway-tags: team=ops'");
  });
});

describe("shell quoting", () => {
  it("a single quote in a value cannot break out of the curl command", () => {
    const s = snippet("prompt", "curl", { baseUrl: base, prompt: { slug: "it's", variables: [] } });
    expect(s).toContain(`it'\\''s`);
  });
});

describe("feedback", () => {
  it("reads x-request-id and posts the rating to /v1/feedback", () => {
    expect(snippet("feedback", "python", { baseUrl: base })).toContain('raw.headers["x-request-id"]');
    expect(snippet("feedback", "python", { baseUrl: base })).toContain("/v1/feedback");
    expect(snippet("feedback", "typescript", { baseUrl: base })).toContain('response.headers.get("x-request-id")');
    expect(snippet("feedback", "curl", { baseUrl: base })).toContain("-D -");
    expect(snippet("feedback", "curl", { baseUrl: base })).toContain('"rating":"down"');
  });
});

describe("docs links", () => {
  it("every kind points at a developer docs page", () => { for (const k of kinds) expect(DOCS_LINK[k].href).toMatch(/^\/docs\/developers\/[a-z-]+$/); });
});

describe("our own Python package (qantuslab)", () => {
  const o = { baseUrl: base, model: "gpt-6-sol", agent: "support-bot", goal: "cost" as const, prompt: { slug: "reply", label: "production", variables: ["customer", "tone"] } };
  it("every kind has a snippet that imports the package, names the gateway without /v1 and never holds a key", () => {
    for (const kind of kinds) {
      const s = snippet(kind, "sdk", o);
      expect(s, kind).toContain("from qantuslab import Gateway");
      expect(s, kind).toContain('Gateway(base_url="https://gw.example.com")');
      expect(s, kind).toContain("GATEWAY_API_KEY");
      expect(s, kind).not.toMatch(/gw_(live|test)_[0-9a-f]{8}/);
    }
  });
  it("uses the package's own words for each feature", () => {
    expect(snippet("agent", "sdk", o)).toContain('agent="support-bot"');
    expect(snippet("auto", "sdk", o)).toContain('goal="cost"');
    expect(snippet("tags", "sdk", o)).toContain('tags={\n    "customer": "acme",');
    expect(snippet("prompt", "sdk", o)).toContain('prompt="reply@production"');
    expect(snippet("prompt", "sdk", o)).toContain('"customer": "your customer"');
    expect(snippet("prompt", "sdk", { baseUrl: base, prompt: { slug: "reply", version: 3 } })).toContain('prompt="reply@3"');
    expect(snippet("feedback", "sdk", o)).toContain("gw.feedback(answer, good=False");
  });
  it("the tab stays hidden until the package is published", () => {
    expect(SDK_PUBLISHED).toBe(false);
    expect(visibleLangs().map((l) => l.id)).toEqual(["python", "typescript", "curl"]);
    expect(SDK_LANG.id).toBe("sdk");
  });
});
