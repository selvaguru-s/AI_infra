// Cost estimate for an evaluation run (module 3.9a). Pure: lib/eval-store.ts loads the inputs (dataset sizes, tenant prices).
//
// A run makes, for every included item and every candidate model, one candidate call and one judge call. Token counts are estimated
// from text length (4 characters per token); prices are USD per 1M tokens as the tenant pays them (provider price plus markup) for the
// model's first-choice provider route, the same rule as `providers.Cost` without cached tokens. The result is a range, because real
// answers are longer or shorter than the logged ones.

export const CHARS_PER_TOKEN = 4;
export const TOKENS_PER_MESSAGE = 4;          // role and framing overhead per message
export const DEFAULT_ANSWER_TOKENS = 200;     // when no item has a logged answer to learn from
export const JUDGE_OVERHEAD_TOKENS = 200;     // the judge's own instructions and JSON-format request
export const JUDGE_OUTPUT_TOKENS = 60;        // {"score": 0.8, "reason": "..."}
export const LOW_FACTOR = 0.7;
export const HIGH_FACTOR = 1.6;

export type Price = { model: string; inputPrice: number; outputPrice: number };
export type DatasetStats = { items: number; inputChars: number; answerChars: number; answers: number; expectedChars: number; messages: number };
export type EstimateLine = { calls: number; inputTokens: number; outputTokens: number; usd: number };
export type Estimate = {
  items: number; calls: number; candidates: ({ model: string } & EstimateLine)[]; judge: { model: string } & EstimateLine;
  totalUsd: number; lowUsd: number; highUsd: number;
};

const tokens = (chars: number) => Math.ceil(chars / CHARS_PER_TOKEN);
const usd = (inTok: number, outTok: number, p: Price) => (inTok * p.inputPrice + outTok * p.outputPrice) / 1e6;

export function estimateEval(p: { stats: DatasetStats; candidates: Price[]; judge: Price; rubricChars: number; compareOriginal: boolean }): Estimate {
  const { stats: s } = p;
  const items = s.items;
  const questionTok = tokens(s.inputChars) + s.messages * TOKENS_PER_MESSAGE; // all items together
  const avgAnswerTok = s.answers > 0 ? tokens(s.answerChars) / s.answers : DEFAULT_ANSWER_TOKENS; // per item
  const expectedTok = tokens(s.expectedChars);
  const lines = p.candidates.map((c) => {
    const inputTokens = questionTok;
    const outputTokens = Math.ceil(items * avgAnswerTok);
    return { model: c.model, calls: items, inputTokens, outputTokens, usd: usd(inputTokens, outputTokens, c) };
  });
  const judgeCalls = items * p.candidates.length;
  // each judge call reads: the question, the candidate's answer, (optionally) the logged answer, the expected answer, the rubric, its own overhead
  const perItemFixed = (p.compareOriginal ? avgAnswerTok : 0) + avgAnswerTok;
  const judgeIn = Math.ceil(p.candidates.length * (questionTok + items * perItemFixed + expectedTok) + judgeCalls * (tokens(p.rubricChars) + JUDGE_OVERHEAD_TOKENS));
  const judgeOut = judgeCalls * JUDGE_OUTPUT_TOKENS;
  const judge = { model: p.judge.model, calls: judgeCalls, inputTokens: judgeIn, outputTokens: judgeOut, usd: usd(judgeIn, judgeOut, p.judge) };
  const totalUsd = lines.reduce((a, l) => a + l.usd, 0) + judge.usd;
  return { items, calls: items * p.candidates.length + judgeCalls, candidates: lines, judge, totalUsd, lowUsd: totalUsd * LOW_FACTOR, highUsd: totalUsd * HIGH_FACTOR };
}

/** USD text with enough digits for small runs. */
export function usdText(v: number): string {
  if (v === 0) return "$0";
  return v < 0.01 ? `$${v.toFixed(4)}` : `$${v.toFixed(2)}`;
}
