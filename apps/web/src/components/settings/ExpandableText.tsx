import { usePrivacyMode } from "../../hooks/usePrivacyMode";
import { copyHiddenField } from "../../lib/copyHiddenField";
import { InlineButton } from "../ui/button";
import { useId, useState } from "react";

import { cn } from "../../lib/utils";

/**
 * Long error text clamped to a few lines with a toggle to reveal the rest.
 * Short single-line text renders as-is without the toggle.
 */
export function ExpandableText({
  text,
  className,
  collapsedClassName = "line-clamp-3",
  expandLabel = "Show full error",
}: {
  text: string;
  className?: string;
  collapsedClassName?: string;
  expandLabel?: string;
}) {
  const textId = useId();
  const [expanded, setExpanded] = useState(false);
  const hidden = usePrivacyMode() && text.length > 0;
  const canExpand = !hidden && (text.length > 180 || text.includes("\n"));

  return (
    <div className={cn("min-w-0", className)}>
      <div
        id={textId}
        onCopy={copyHiddenField(hidden, text)}
        className={cn(
          "whitespace-pre-wrap break-words",
          !expanded && canExpand ? collapsedClassName : null,
        )}
      >
        {hidden ? "Details hidden." : text}
      </div>
      {canExpand ? (
        <InlineButton
          aria-expanded={expanded}
          aria-controls={textId}
          tone="muted"
          className="mt-1"
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? "Show less" : expandLabel}
        </InlineButton>
      ) : null}
    </div>
  );
}
