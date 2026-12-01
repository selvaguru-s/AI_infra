// Plain-language help: what each page is for, and what the technical words mean. One place so the wording stays consistent.

export const PAGE_HELP: Record<string, { title: string; text: string }> = {
  "/": { title: "Home", text: "Your starting point: this month at a glance, recent requests and what else the product can do. The Get started button opens the setup steps." },
  "/get-started": { title: "Get started", text: "A short checklist for your first request: create a project and an API key, send a request, then add credit. Each step takes you to the right page." },
  "/projects": { title: "Projects", text: "A project is one app or environment, for example “website” or “staging”. Keys, limits and logs are kept per project." },
  "/keys": { title: "API keys", text: "Your app sends this key with every request instead of the AI providers' own keys. Create one per app, so you can stop one without affecting the others." },
  "/playground": { title: "Playground", text: "Try any model right here without writing code, or switch to Compare models to send one prompt to 2 to 4 models and see answers, speed and cost side by side. Requests are real: they show up in Logs and use your credit." },
  "/credentials": { title: "Provider keys", text: "Optional: add your own Azure key and endpoint, so requests are billed by Azure directly instead of from your credit here." },
  "/models": { title: "Models", text: "Every AI model you can call, with what it can do and how long a conversation it can handle." },
  "/usage": { title: "Usage", text: "How much you spent, how many requests ran, and how fast and reliable they were, by day, model and customer." },
  "/logs": { title: "Logs", text: "Every request your apps made: who, which model, what it cost, how long it took, and whether it worked. Click a row for details." },
  "/intelligence": { title: "Start here", text: "Four goals (spend less, check quality, try a new model safely, keep prompts out of your code), each as a short checklist built from what your project already has. Turning something on always asks first and says what it will do." },
  "/agents": { title: "Agents", text: "An agent is a named setting such as “support-bot”: which model it uses, its backup models, and whether it ignores the model written in the code. Attach it to an API key and you can change the model without touching code." },
  "/routing": { title: "Auto routing", text: "Requests sent with model “auto” (or to an agent in automatic mode). Each row shows the task found, which model the router chose, which one answered, and the score of every candidate." },
  "/advisor": { title: "Recommendations", text: "For each kind of work in this project, other models that cost at least 30% less at about the same quality, or are clearly better at a similar price. Only offered when you have enough scored samples; otherwise run an evaluation." },
  "/savings": { title: "Savings", text: "Ideas for spending less, found in your last 30 days of requests. Each card shows an estimate per month and one button to act on it." },
  "/prompts": { title: "Prompts", text: "Store the text your app sends to a model, with every version kept. Your code sends the prompt's name; moving the production label changes what it uses, and moving it back is an instant rollback." },
  "/training": { title: "Training data", text: "When you switch collection on in Settings, a masked copy of each successful chat request and its answer is saved here in the background; it never slows your requests. Emails, phone numbers, card numbers, IP addresses and keys are replaced by placeholders first. Browse the samples, delete one or all of them, or download them as a JSONL file for fine-tuning. Requests with tools or images are not collected." },
  "/own-models": { title: "Own models", text: "Ask us to train an open-source model on your own training dataset and serve it like any other model. Pick the dataset, say whether you want it cheaper, faster or better, and choose a base model (we recommend one and say why). We send you a price; nothing starts until you accept, and you can cancel until training starts. Your dataset is locked when you send the request so it cannot change while we train." },
  "/datasets": { title: "Datasets", text: "A dataset is a set of test cases: a question, the answer you got and the answer you want. Build one from your real requests or upload a file, then compare models on it before you switch. A dataset used by an evaluation is frozen; make a new version to change it. The training datasets you build on the Training data page for an own model are listed here too." },
  "/evals": { title: "Evaluations", text: "Run a dataset through several models and let a judge score every answer. You see the cost before it starts, then each model's average score, speed and cost, and the test cases where models did worst. Use it to check a cheaper model is good enough before you switch." },
  "/quality": { title: "Quality", text: "A monitor has a judge model score a small share of your real answers. The chart shows each model's average score day by day, so you notice when quality slips. Needs stored prompts and answers (Settings). Add an alert to be told when the average drops." },
  "/rules": { title: "Model rules", text: "Rules swap the model your code asks for, for example “when code asks for gpt-4o, use gpt-5-mini”. Use “Why this model?” to see exactly how a request will be routed." },
  "/alerts": { title: "Alerts", text: "Get told (by email, Slack or webhook) when spending jumps, errors rise, answers get slow or a provider is down." },
  "/billing": { title: "Billing", text: "Your prepaid credit. Requests are paid from it; add more any time. Pricing and every payment are listed here." },
  "/members": { title: "Members", text: "Who can access this organization and what each person may do." },
  "/account": { title: "Account security", text: "Your own sign-in: turn two-factor login on or off." },
  "/security": { title: "Security", text: "Choose which checks protect your requests and answers. Set a baseline for the whole organization and, if you like, stricter rules for one project. A project can add to the baseline but never lower it. Only owners and admins can change it." },
  "/security/events": { title: "Security events", text: "What your security guardrails found: how many requests were refused, changed or only watched, by day and by kind, which keys and users trigger them most, and how that compares with Azure's own content filter. The gateway records the kind and the number, never what was written." },
  "/audit": { title: "Audit log", text: "Who changed what in this organization, and when. Only owners and admins can see it." },
  "/settings": { title: "Settings", text: "Organization-wide choices, such as whether prompts and answers are stored in Logs and for how long." },
};

export type GlossaryKey =
  | "token" | "failover" | "latency" | "p95" | "ttft" | "tags" | "allowlist" | "ratelimit" | "budget" | "cache" | "credit" | "markup"
  | "byok" | "hybrid" | "platform" | "retention" | "trace" | "project" | "feedback";

export const GLOSSARY: Record<GlossaryKey, { term: string; meaning: string }> = {
  token: { term: "Token", meaning: "The unit AI models count and charge by. One token is about ¾ of an English word." },
  failover: { term: "Failover", meaning: "If a provider fails or is too busy, the gateway automatically tries another one so your app still gets an answer." },
  latency: { term: "Latency", meaning: "How long a request takes from sending it to receiving the full answer." },
  p95: { term: "p95", meaning: "The time that 95 out of 100 requests were faster than. It shows what slow requests feel like, better than the average." },
  ttft: { term: "Time to first word", meaning: "How long until the first piece of a streamed answer arrives. This is what makes a chat feel fast or slow." },
  feedback: { term: "Feedback", meaning: "A thumbs up or down (or a score from 0 to 1) on one answer, sent by your app or given by your team in Logs. It shows which models answer well." },
  tags: { term: "Tags", meaning: "Labels you add to requests, like customer=acme, so you can see spending and logs per customer or feature." },
  allowlist: { term: "Allowlist", meaning: "A short list of the only things that are allowed. For IP addresses: requests from anywhere else are refused." },
  ratelimit: { term: "Rate limit", meaning: "A cap on how many requests (or tokens) a key can use per minute, to protect you from runaway code." },
  budget: { term: "Budget", meaning: "A spending cap. When it is reached, further requests are refused until the next period." },
  cache: { term: "Cache", meaning: "If the exact same question was answered before, the saved answer is returned instantly and for free." },
  credit: { term: "Credit", meaning: "Money you add in advance. Each request is paid from it. At zero, requests are refused until you add more." },
  markup: { term: "Markup", meaning: "The percentage added on top of the AI provider's own price when our provider accounts serve your request." },
  byok: { term: "Your own keys", meaning: "You add your own account keys from the AI providers. They bill you directly, and we only charge a small fee (often none) for routing." },
  hybrid: { term: "Hybrid", meaning: "Use your own provider keys first, and fall back to ours if yours fail or run out." },
  platform: { term: "Our keys", meaning: "Requests use our provider accounts. You pay from your credit here, including the markup." },
  retention: { term: "Retention", meaning: "How many days stored prompts and answers are kept before they are deleted automatically." },
  trace: { term: "Trace", meaning: "The step-by-step timeline of one request: which provider was tried, how long each step took, and where time was spent." },
  project: { term: "Project", meaning: "One app or environment. API keys, limits and logs are kept per project." },
};
