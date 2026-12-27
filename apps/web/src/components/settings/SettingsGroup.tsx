import type { ComponentProps } from "react";

import { cn } from "../../lib/utils";

/** A list of settings, or a single surface for a self-contained panel. */
export function SettingsGroup({
  variant = "grouped",
  divided = true,
  className,
  ...props
}: ComponentProps<"div"> & {
  variant?: "grouped" | "plain";
  divided?: boolean;
}) {
  return (
    <div
      {...props}
      className={cn(
        // A group whose rows all chose to show nothing leaves no separator behind.
        "relative overflow-visible text-foreground empty:hidden",
        variant === "plain"
          ? "space-y-1"
          : divided
            ? "border-t border-border/60 *:not-first:border-t *:not-first:border-border/50 [&>[data-slot=settings-row]]:rounded-none"
            : "rounded-xl border border-border/60 bg-card/45 shadow-xs/5 dark:inset-shadow-card-highlight",
        className,
      )}
    />
  );
}
