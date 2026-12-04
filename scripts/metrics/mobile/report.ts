/**
 * Pure reopen timeline extraction and summary/comparison formatting for mobile reopen benchmarks.
 * Ported from upstream T3 Code PR #47395 (`scripts/metrics/mobile/report.ts`).
 */

export interface Timeline {
  readonly bootId?: string | null;
  readonly nativeStart?: number | null;
  readonly bundleStart?: number | null;
  readonly now?: number;
  readonly sync?: Readonly<Record<string, string>>;
  readonly marks: ReadonlyArray<{ readonly at: number; readonly mark: string }>;
}

export interface Reopen {
  readonly case: string;
  readonly round: number;
  readonly nativePreJsMs: number | null;
  readonly splashMs: number | null;
  readonly homeRowsCommittedMs: number | null;
  readonly homeRowsMs: number | null;
  readonly contentMs: number | null;
  readonly connectedMs: number | null;
  readonly shellMs: number | null;
  readonly freshMs: number | null;
  readonly heapMB?: number | null;
}

export interface ReopenInput {
  readonly thread?: string | null;
  readonly messages?: number;
  readonly origin?: "js-start" | "app:active";
  readonly afterAt?: number;
}

function round(value: number, digits = 0): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function median(values: ReadonlyArray<number>): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function reopenOf(
  timeline: Timeline,
  reopen: Pick<Reopen, "case" | "round">,
  input: ReopenInput = {},
): Reopen {
  const warm = input.origin === "app:active";
  let start: number | undefined;
  if (warm) {
    if (input.afterAt !== undefined) {
      start = timeline.marks.find(
        (entry) => entry.at > input.afterAt! && entry.mark === "app:active",
      )?.at;
    } else {
      for (let i = timeline.marks.length - 1; i >= 0; i--) {
        if (timeline.marks[i]!.mark === "app:active") {
          start = timeline.marks[i]!.at;
          break;
        }
      }
    }
  } else {
    let jsStart: number | undefined;
    for (let i = timeline.marks.length - 1; i >= 0; i--) {
      if (timeline.marks[i]!.mark === "js-start") {
        jsStart = timeline.marks[i]!.at;
        break;
      }
    }
    start = jsStart === undefined ? undefined : Math.min(jsStart, timeline.bundleStart ?? jsStart);
  }
  const since = (found: (mark: string) => boolean) => {
    if (start === undefined) return null;
    const at = timeline.marks.find((entry) => entry.at >= start && found(entry.mark))?.at;
    return at === undefined ? null : round(Math.max(0, at - start), 0);
  };
  const nativePreJsMs =
    !warm &&
    typeof timeline.nativeStart === "number" &&
    typeof timeline.bundleStart === "number" &&
    Number.isFinite(timeline.nativeStart) &&
    Number.isFinite(timeline.bundleStart) &&
    timeline.bundleStart >= timeline.nativeStart
      ? round(timeline.bundleStart - timeline.nativeStart, 0)
      : null;
  const homeRowsCommittedMs = warm ? null : since((mark) => mark === "home-rows-committed");
  const homeRowsMs = warm
    ? null
    : (since((mark) => mark === "home-rows-loaded") ?? homeRowsCommittedMs);
  const targetThread = input.thread ?? null;
  return {
    ...reopen,
    nativePreJsMs,
    splashMs: warm ? null : since((mark) => mark === "splash-hidden"),
    homeRowsCommittedMs,
    homeRowsMs,
    contentMs: targetThread
      ? since((mark) => mark.startsWith("content:") && mark.endsWith(targetThread))
      : null,
    connectedMs: since((mark) => mark.startsWith("connection:") && mark.endsWith(":connected")),
    shellMs: since((mark) => mark.startsWith("shell:") && mark.endsWith(":live")),
    freshMs: targetThread
      ? since((mark) => {
          const prefix = `thread:${targetThread}:`;
          if (!mark.startsWith(prefix)) return false;
          const rest = mark.slice(prefix.length);
          const sep = rest.indexOf(":");
          if (sep < 0) return false;
          const status = rest.slice(0, sep);
          const count = Number(rest.slice(sep + 1));
          return input.messages === undefined ? status === "live" : count >= input.messages;
        })
      : null,
  };
}

export const REOPEN_METRICS = [
  "splashMs",
  "homeRowsCommittedMs",
  "homeRowsMs",
  "connectedMs",
  "shellMs",
  "heapMB",
] as const;

export function summarizeReopens(
  reopens: ReadonlyArray<Reopen>,
): ReadonlyMap<string, { readonly median: number; readonly values: ReadonlyArray<number> }> {
  const buckets = new Map<string, number[]>();
  for (const row of reopens) {
    for (const metric of REOPEN_METRICS) {
      const value = row[metric];
      if (typeof value !== "number" || !Number.isFinite(value)) continue;
      const key = `${row.case}.${metric}`;
      const list = buckets.get(key) ?? [];
      list.push(value);
      buckets.set(key, list);
    }
  }
  const summary = new Map<
    string,
    { readonly median: number; readonly values: ReadonlyArray<number> }
  >();
  for (const [key, values] of buckets) {
    const med = median(values);
    if (med !== null) summary.set(key, { median: round(med, 1), values });
  }
  return summary;
}

export function formatComparisonMarkdown(
  baseline: ReadonlyArray<Reopen>,
  candidate: ReadonlyArray<Reopen>,
): string {
  const base = summarizeReopens(baseline);
  const cand = summarizeReopens(candidate);
  const keys = [...new Set([...base.keys(), ...cand.keys()])].sort();
  const lines = ["| Metric | Baseline | Branch | Change |", "| :--- | ---: | ---: | ---: |"];
  for (const key of keys) {
    const b = base.get(key)?.median;
    const c = cand.get(key)?.median;
    const unit = key.endsWith("heapMB") ? " MB" : " ms";
    const delta =
      b !== undefined && c !== undefined && b > 0 ? `${round(((c - b) / b) * 100, 0)}%` : "—";
    lines.push(
      `| \`${key}\` | ${b === undefined ? "—" : `${b}${unit}`} | ${c === undefined ? "—" : `${c}${unit}`} | ${delta} |`,
    );
  }
  return lines.join("\n");
}
