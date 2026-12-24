import type { ComponentProps } from "react";

import { cn } from "../../lib/utils";

/** Shared settings card surface, with optional separators between rows. */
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
        // A group whose rows all chose to show nothing leaves no empty card behind.
        "relative overflow-visible text-foreground empty:hidden",
        variant === "grouped"
          ? "rounded-xl border border-border/60 bg-card/45 shadow-xs/5 dark:inset-shadow-card-highlight"
          : "space-y-1",
        variant === "grouped" &&
          divided &&
          "*:not-first:border-t *:not-first:border-border/50 [&>[data-slot=settings-row]]:rounded-none",
        className,
      )}
    />
  );
}
