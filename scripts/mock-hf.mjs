#!/usr/bin/env node
// A tiny stand-in for the Hugging Face Hub dataset list (GET /api/datasets), so the dashboard's public dataset search works offline in dev and tests.
// Run: MOCK_HF_PORT=9015 node scripts/mock-hf.mjs   Point the dashboard at it: HF_HUB_URL=http://127.0.0.1:9015
// Answers depend only on the query words, so tests can predict them. GET /_last shows the last query received (tests check that nothing private was sent).
import http from "node:http";

const port = Number(process.env.MOCK_HF_PORT || 9015);
const row = (id, tags, downloads = 1000, extra = {}) => ({ id, author: id.split("/")[0], downloads, likes: 3, lastModified: "2026-10-15T08:00:00.000Z", private: false, tags, ...extra });
const CATALOG = [
  row("mock-org/support-chats", ["license:apache-2.0", "task_categories:question-answering", "task_categories:conversational", "size_categories:10K<n<100K"], 54000, { likes: 120, lastModified: "2026-09-01T08:00:00.000Z" }),
  row("mock-org/news-summaries", ["license:cc-by-4.0", "task_categories:summarization", "size_categories:100K<n<1M"], 31000, { likes: 40, lastModified: "2026-11-20T08:00:00.000Z" }),
  row("mock-org/tickets-labelled", ["license:mit", "task_categories:text-classification", "size_categories:1K<n<10K"], 9000, { likes: 15, lastModified: "2026-05-02T08:00:00.000Z" }),
  row("mock-org/code-instruct", ["license:mit", "task_categories:text-generation", "format:instruction", "size_categories:10K<n<100K"], 72000, { likes: 300, lastModified: "2026-07-07T08:00:00.000Z" }),
  row("mock-org/no-licence-set", ["task_categories:summarization"], 120, { likes: 1, lastModified: "2026-11-27T08:00:00.000Z" }),
  row("mock-org/noncommercial-qa", ["license:cc-by-nc-4.0", "task_categories:question-answering"], 800, { likes: 7, lastModified: "2026-02-02T08:00:00.000Z" }),
  row("mock-org/hidden-one", ["license:mit", "task_categories:summarization"], 5, { private: true }),
];
let last = null;
http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  res.setHeader("Content-Type", "application/json");
  if (u.pathname === "/_last") { res.end(JSON.stringify(last)); return; }
  if (u.pathname !== "/api/datasets") { res.statusCode = 404; res.end(JSON.stringify({ error: "not found" })); return; }
  last = { search: u.searchParams.get("search"), filter: u.searchParams.get("filter"), query: Object.fromEntries(u.searchParams), at: new Date().toISOString() };
  const search = (u.searchParams.get("search") || "").toLowerCase();
  if (search.includes("break-the-hub")) { res.statusCode = 500; res.end(JSON.stringify({ error: "boom" })); return; }
  const filter = u.searchParams.get("filter");
  const words = search.split(/\s+/).filter(Boolean);
  const hits = CATALOG.filter((d) => (!filter || d.tags.includes(filter)) && words.every((w) => d.id.includes(w) || d.tags.some((t) => t.includes(w)) || ["instruction", "chat", "code", "reasoning", "writing", "creative", "paraphrase", "rewrite", "function", "calling", "chain", "of", "thought"].includes(w)));
  const key = ["likes", "lastModified"].includes(u.searchParams.get("sort")) ? u.searchParams.get("sort") : "downloads";
  res.end(JSON.stringify(hits.sort((a, b) => (a[key] < b[key] ? 1 : a[key] > b[key] ? -1 : 0)).slice(0, Number(u.searchParams.get("limit") || 20))));
}).listen(port, "127.0.0.1", () => console.log(`mock hub on :${port}`));
