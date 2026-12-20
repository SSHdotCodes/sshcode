import type { AutoModelPreference } from "@t3tools/contracts";
import { autoTaskKind, taskReason } from "./autoTaskKind.ts";
import type { TaskDifficulty } from "./classifyTaskDifficulty.logic.ts";

export interface AutoModelSelection {
  readonly instanceId: string;
  readonly model: string;
  readonly options?: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>;
}

export interface AutoModelCandidate {
  /** Canonical identity from modelPicks, shared across provider routes and aliases. */
  readonly key?: string;
  readonly selection: AutoModelSelection;
  readonly label: string;
  /** Quality from modelPicks, scaled against its best model (0–100). */
  readonly quality: number;
  /** An effort preference advertised by the destination, newer than device history. */
  readonly defaultEffortId?: string | undefined;
  readonly available: boolean;
  readonly disabled?: boolean;
  readonly legacy?: boolean;
  readonly superseded?: boolean;
  readonly remainingPercent?: number;
}

export interface AutoModelHistoryEntry {
  readonly title?: string | undefined;
  readonly createdBy: string;
  readonly createdAt: number;
  readonly modelSelection: AutoModelSelection;
}

export interface RecommendAutoModelInput {
  readonly preferences?: ReadonlyArray<AutoModelPreference> | undefined;
  readonly difficulty: TaskDifficulty;
  readonly text: string;
  readonly attachmentCount: number;
  readonly currentSelection: AutoModelSelection;
  readonly candidates: ReadonlyArray<AutoModelCandidate>;
  readonly history: ReadonlyArray<AutoModelHistoryEntry>;
  readonly picks: {
    readonly quality: AutoModelSelection | null;
    readonly speed: AutoModelSelection | null;
    readonly frugal: AutoModelSelection | null;
  };
  readonly now: number;
}

export interface AutoModelRecommendation {
  readonly reason?: string;
  readonly tier: "fast" | "big";
  readonly confidence: number;
  readonly selection: AutoModelSelection;
  readonly label: string;
}

const keyOf = (selection: AutoModelSelection) => `${selection.instanceId}\0${selection.model}`;
const MONTH_MS = 30 * 24 * 60 * 60 * 1000;
// Same quality band as modelPicks' Value pick: within 15% of the best needs power.
const BIG_QUALITY_FLOOR = 85;
const tierOf = (candidate: AutoModelCandidate): "fast" | "big" =>
  candidate.quality >= BIG_QUALITY_FLOOR ? "big" : "fast";

const family = (candidate: AutoModelCandidate) => candidate.key ?? candidate.selection.model;

// The catalog can change underneath an open draft. Re-evaluate a pill if
// its route becomes unavailable or enters/exits the low-quota band.
export function autoCandidateState(candidates: readonly AutoModelCandidate[]) {
  return candidates
    .map((c) =>
      [
        keyOf(c.selection),
        c.defaultEffortId ?? "",
        c.available && !c.legacy && !c.superseded && !c.disabled ? 1 : 0,
        tierOf(c),
        (c.remainingPercent ?? 100) <= 0 ? 0 : (c.remainingPercent ?? 100) <= 10 ? 1 : 2,
      ].join(":"),
    )
    .join("|");
}

function preferredForTask(
  input: RecommendAutoModelInput,
  byKey: ReadonlyMap<string, AutoModelCandidate>,
) {
  const task = autoTaskKind(input.text);
  if (task === "general") return;
  const evidence = new Map<
    string,
    { candidate: AutoModelCandidate; starts: number; deliberate: number; score: number }
  >();
  const add = (s: AutoModelSelection, starts: number, deliberate: number, declined: number) => {
    const c = byKey.get(keyOf(s));
    if (!c || tierOf(c) !== input.difficulty.tier || (c.remainingPercent ?? 100) <= 10) return;
    const id = family(c);
    const prev = evidence.get(id);
    evidence.set(id, {
      candidate:
        prev && (prev.candidate.remainingPercent ?? 100) >= (c.remainingPercent ?? 100)
          ? prev.candidate
          : c,
      starts: (prev?.starts ?? 0) + starts,
      deliberate: (prev?.deliberate ?? 0) + deliberate,
      score: (prev?.score ?? 0) + starts + 2 * deliberate - 2 * declined,
    });
  };
  const signals = input.preferences?.filter((row) => row.task === task);
  if (signals?.length) {
    for (const row of signals) add(row, row.starts, row.overrides + row.accepts, row.declined);
  } else {
    // Offline and older servers still know the titles of recent owner chats.
    // Never double-count those chats alongside their first-send records.
    for (const chat of input.history) {
      if (
        chat.createdBy !== "user" ||
        !chat.title ||
        !Number.isFinite(chat.createdAt) ||
        chat.createdAt < input.now - MONTH_MS ||
        chat.createdAt > input.now
      )
        continue;
      if (autoTaskKind(chat.title) === task) add(chat.modelSelection, 1, 0, 0);
    }
  }
  const entries = [...evidence.values()].sort((a, b) => b.score - a.score);
  const best = entries[0];
  if (
    !best ||
    best.starts < (best.deliberate ? 2 : 3) ||
    best.score < (entries[1]?.score ?? 0) + 2 ||
    best.score * 2 <= entries.reduce((sum, row) => sum + Math.max(0, row.score), 0)
  )
    return;
  return { candidate: best.candidate, reason: taskReason[task] };
}

/** Counts only owner-started chats; ties prefer the most recent choice, then a stable key. */
export function recommendAutoModel(input: RecommendAutoModelInput): AutoModelRecommendation | null {
  const { difficulty } = input;
  if (
    !Number.isFinite(difficulty.confidence) ||
    difficulty.confidence < 0.7 ||
    (input.text.trim().length < 12 && input.attachmentCount === 0)
  )
    return null;
  const candidates = input.candidates.filter(
    (candidate) =>
      candidate.available &&
      !candidate.disabled &&
      !candidate.legacy &&
      !candidate.superseded &&
      Number.isFinite(candidate.quality) &&
      (candidate.remainingPercent ?? 100) > 0,
  );
  const byKey = new Map(candidates.map((candidate) => [keyOf(candidate.selection), candidate]));
  const current = byKey.get(keyOf(input.currentSelection));
  const preferred = preferredForTask(input, byKey);
  // Change within one tier only on a strong task preference. Routes to
  // the same working model are interchangeable here.
  if (
    current &&
    tierOf(current) === difficulty.tier &&
    (!preferred || family(preferred.candidate) === family(current))
  )
    return null;
  const counts = new Map<
    string,
    {
      count: number;
      at: number;
      selections: Map<string, { count: number; at: number; selection: AutoModelSelection }>;
    }
  >();
  for (const chat of input.history) {
    if (
      chat.createdBy !== "user" ||
      !Number.isFinite(chat.createdAt) ||
      chat.createdAt < input.now - MONTH_MS ||
      chat.createdAt > input.now
    )
      continue;
    const key = keyOf(chat.modelSelection);
    const candidate = byKey.get(key);
    if (
      !candidate ||
      tierOf(candidate) !== difficulty.tier ||
      (candidate.remainingPercent ?? 100) <= 10
    )
      continue;
    const modelKey = candidate.key ?? candidate.selection.model;
    const count = counts.get(modelKey) ?? { count: 0, at: 0, selections: new Map() };
    count.count++;
    count.at = Math.max(count.at, chat.createdAt);
    const optionsKey = JSON.stringify([
      chat.modelSelection.instanceId,
      chat.modelSelection.model,
      (chat.modelSelection.options ?? []).slice().sort((a, b) => a.id.localeCompare(b.id)),
    ]);
    const variant = count.selections.get(optionsKey) ?? {
      count: 0,
      at: 0,
      selection: chat.modelSelection,
    };
    variant.count++;
    variant.at = Math.max(variant.at, chat.createdAt);
    count.selections.set(optionsKey, variant);
    counts.set(modelKey, count);
  }
  const favorite = Array.from(counts)
    .filter(([model]) => !preferred || model === family(preferred.candidate))
    .sort((a, b) => b[1].count - a[1].count || b[1].at - a[1].at || a[0].localeCompare(b[0]))[0];
  let selection: AutoModelSelection | null;
  if (favorite) {
    selection =
      Array.from(favorite[1].selections)
        .filter(
          ([, v]) => !preferred || keyOf(preferred.candidate.selection) === keyOf(v.selection),
        )
        .sort(
          (a, b) => b[1].count - a[1].count || b[1].at - a[1].at || a[0].localeCompare(b[0]),
        )[0]?.[1].selection ??
      preferred?.candidate.selection ??
      null;
  } else if (preferred) {
    selection = preferred.candidate.selection;
  } else if (difficulty.tier === "big") {
    selection = input.picks.quality;
  } else {
    const speed = input.picks.speed;
    // Inspect even an exhausted Speed pick: it should fall back to Low cost too.
    const remaining = input.candidates.find(
      (candidate) => speed && keyOf(candidate.selection) === keyOf(speed),
    )?.remainingPercent;
    selection = remaining !== undefined && remaining <= 10 ? input.picks.frugal : speed;
  }
  if (!selection || keyOf(selection) === keyOf(input.currentSelection)) return null;
  const candidate = byKey.get(keyOf(selection));
  if (!candidate) return null;
  if (
    candidate.defaultEffortId &&
    selection.options?.some((o) => o.id === candidate.defaultEffortId)
  ) {
    const options = selection.options.filter((o) => o.id !== candidate.defaultEffortId);
    selection = {
      instanceId: selection.instanceId,
      model: selection.model,
      ...(options.length ? { options } : {}),
    };
  }
  return {
    tier: difficulty.tier,
    confidence: Math.min(1, difficulty.confidence),
    selection,
    label: candidate.label,
    ...(preferred ? { reason: preferred.reason } : {}),
  };
}
