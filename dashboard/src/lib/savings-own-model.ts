// Savings estimate for an own model (Phase 5, F9). Pure logic (no server-only import) shared by the wizard, the request page and the tests.
// "Now" is what the project really paid over the last 30 days for the model the own model would replace; "own model" is the same tokens priced
// at the base model's per-token prices (the operator's quote when there is one, else the operator's default). It is an estimate: it assumes the
// same traffic and the same answer length, and it leaves out our hosting margin beyond those prices.

export const WINDOW_DAYS = 30;

/** What the project sent through one model in the last 30 days (cache hits and test traffic left out). */
export type Traffic = { requests: number; promptTokens: number; completionTokens: number; costUsd: number };
export type PerMillion = { input: number | string | null; output: number | string | null };

export type Savings =
  | { kind: "none"; why: "no-traffic" | "no-price" }
  | { kind: "ok"; requests: number; nowMonthly: number; ownMonthly: number; savedMonthly: number; cheaper: boolean; trainPrice: number | null; paybackMonths: number | null };

const n = (v: number | string | null | undefined) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const round = (v: number, d = 2) => Math.round(v * 10 ** d) / 10 ** d;

/** Monthly cost now vs. on the own model, the saving, and how many months until the one-time training price is paid back. */
export function estimateSavings(traffic: Traffic | null | undefined, prices: PerMillion, trainPrice: number | string | null): Savings {
  if (!traffic || traffic.requests <= 0 || traffic.promptTokens + traffic.completionTokens <= 0) return { kind: "none", why: "no-traffic" };
  const inP = n(prices.input), outP = n(prices.output);
  if (inP === null || outP === null) return { kind: "none", why: "no-price" };
  const scale = 30 / WINDOW_DAYS; // the window is a month; kept explicit so a different window stays correct
  const nowMonthly = traffic.costUsd * scale;
  const ownMonthly = ((traffic.promptTokens * inP + traffic.completionTokens * outP) / 1e6) * scale;
  const saved = nowMonthly - ownMonthly;
  const train = n(trainPrice);
  return {
    kind: "ok", requests: traffic.requests, nowMonthly: round(nowMonthly), ownMonthly: round(ownMonthly), savedMonthly: round(saved), cheaper: saved > 0, trainPrice: train,
    paybackMonths: saved > 0 && train !== null ? round(train / saved, 1) : null,
  };
}

const usd = (v: number) => `$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** "$120.00/month now → about $30.00/month on your own model." */
export function savingsHeadline(s: Savings): string {
  if (s.kind === "none") {
    return s.why === "no-traffic" ? "We cannot estimate savings yet: this project has no recent traffic on that model." : "We cannot estimate savings yet: there is no price for the base model.";
  }
  return `${usd(s.nowMonthly)}/month now → about ${usd(s.ownMonthly)}/month on your own model.`;
}

/** The second line: what that means, and the payback of the one-time training price. */
export function savingsDetail(s: Savings): string {
  if (s.kind === "none") return "";
  if (!s.cheaper) return "On these numbers your own model would not be cheaper than what you use now. It could still be faster or better.";
  const base = `You would save about ${usd(s.savedMonthly)} a month`;
  if (s.trainPrice === null || s.paybackMonths === null) return `${base}. The training price comes with our quote.`;
  const months = s.paybackMonths < 1 ? "less than a month" : `about ${s.paybackMonths.toLocaleString("en-US", { maximumFractionDigits: 1 })} month${s.paybackMonths === 1 ? "" : "s"}`;
  return `${base}. Training costs ${usd(s.trainPrice)} once, so it pays for itself in ${months}.`;
}
