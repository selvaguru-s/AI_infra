"use client";

import { Tooltip } from "@heroui/react";
import { GLOSSARY, type GlossaryKey } from "@/lib/help";

/** A technical word with a plain-language explanation on hover or keyboard focus. The text itself is unchanged. */
export function Term({ k, children }: { k: GlossaryKey; children: React.ReactNode }) {
  const g = GLOSSARY[k];
  return (
    <Tooltip delay={200}>
      {/* rendered as a <span>: the words sit inside paragraphs, where a <div> is invalid HTML and breaks hydration */}
      <Tooltip.Trigger render={(props) => <span {...props} tabIndex={0} className="cursor-help underline decoration-dotted underline-offset-2">{children}</span>} />
      <Tooltip.Content className="max-w-xs"><b>{g.term}.</b> {g.meaning}</Tooltip.Content>
    </Tooltip>
  );
}
