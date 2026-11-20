"use client";

import { Tooltip, TooltipContent, TooltipTrigger } from "@gateway/ui/components/ui/tooltip";
import { GLOSSARY, type GlossaryKey } from "@/lib/help";

/** A technical word with a plain-language explanation on hover or keyboard focus. The text itself is unchanged. */
export function Term({ k, children }: { k: GlossaryKey; children: React.ReactNode }) {
  const g = GLOSSARY[k];
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {/* a <span>, not a button: these words sit inside paragraphs */}
        <span tabIndex={0} className="cursor-help underline decoration-dotted underline-offset-2">{children}</span>
      </TooltipTrigger>
      <TooltipContent className="max-w-xs"><b>{g.term}.</b> {g.meaning}</TooltipContent>
    </Tooltip>
  );
}
