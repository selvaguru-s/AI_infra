// Feedback helpers safe for client components (module 3.2b). Rows come from the feedback_summary RPC.
export type FeedbackRow = { model: string; ratings: number; ups: number; downs: number; avg_score: number | string };

/** Thumbs-up rate among thumbs (numeric-only scores are not thumbs); null when nobody used a thumb. */
export function upRate(r: Pick<FeedbackRow, "ups" | "downs">): number | null {
  const thumbs = Number(r.ups) + Number(r.downs);
  return thumbs > 0 ? Number(r.ups) / thumbs : null;
}
