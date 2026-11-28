// Prints every "Use in your code" snippet as JSON ({kind: {lang: code}}) for tests/e2e/snippets_e2e.py. Run with node_modules/.bin/vite-node.
import { LANGS, SDK_LANG, snippet, type SnippetKind } from "../../dashboard/src/lib/code-snippets";

const [, , baseUrl, agent, slug, model] = process.argv;
const kinds: SnippetKind[] = ["agent", "prompt", "auto", "tags", "feedback"];
const out: Record<string, Record<string, string>> = {};
for (const kind of kinds) {
  out[kind] = {};
  for (const { id } of [...LANGS, SDK_LANG]) out[kind][id] = snippet(kind, id, { baseUrl, model, agent, goal: "cost", prompt: { slug, label: "production", variables: ["customer", "tone"] } });
}
console.log(JSON.stringify(out));
