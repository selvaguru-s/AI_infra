import { Binary, Braces, Brain, Eye, Wrench, Zap, type LucideIcon } from "lucide-react";

/** One small icon per capability, shared by the filter toggles and the badges. Always decorative: the capability's name is written next to it. */
export const CAP_ICON: Record<string, LucideIcon> = { streaming: Zap, tools: Wrench, vision: Eye, json: Braces, reasoning: Brain, embeddings: Binary };

export function CapIcon({ cap }: { cap: string }) {
  const I = CAP_ICON[cap];
  return I ? <I aria-hidden /> : null;
}
