import type { ModelCompaction } from "@t3tools/contracts";

/** A window or a shared prompt budget is not an exact compaction trigger. */
export function compactionLabel(compact: ModelCompaction) {
  if (compact.kind === "off") return "auto-compact off";
  const value = compact.tokens;
  const tokens =
    value % 1_000_000 === 0
      ? value / 1_000_000 + "M"
      : value % 1000 === 0 || (compact.kind === "estimate" && value >= 10000)
        ? Math.round(value / 1000) + "k"
        : value.toLocaleString("en-US");
  switch (compact.kind) {
    case "budget":
      return tokens + " compact budget";
    case "window":
      return tokens + " compact window";
    case "body":
      return "compacts after " + tokens + " new tokens";
    case "estimate":
      return "compacts at ~" + tokens;
    case "limit":
      // Nano’s advertised 512k is a binary threshold.
      return "compacts at " + (value === 512 * 1024 ? "512k" : tokens);
  }
}
