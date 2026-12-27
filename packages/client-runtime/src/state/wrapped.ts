import {
  AuthDiagnosticsReadScope,
  AuthSettingsWriteScope,
  type EnvironmentId,
  type ServerProvider,
  sessionGrantsScope,
  type WrappedYear,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { getDisplayModelName } from "../composerModelDisplay.ts";
import {
  wrappedReport,
  type WrappedModelNames,
  type WrappedPart,
  type WrappedReport,
} from "../wrapped/report.ts";
import { wrappedSeason } from "../wrapped/season.ts";
import type { createEnvironmentPresentationAtoms } from "./presentation.ts";
import type { createServerEnvironmentAtoms } from "./server.ts";
import type { createEnvironmentSessionAtoms } from "./session.ts";

/**
 * - `ready`: its year is in the report.
 * - `loading`: it is still counting, or connecting.
 * - `away`: not connected now.
 * - `old`: its SSHCode does not have Wrapped yet.
 * - `refused`: this device is not one of its owner's.
 * - `failed`: it could not count.
 */
export type WrappedComputerState = "ready" | "loading" | "away" | "old" | "refused" | "failed";

export interface WrappedComputer {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly state: WrappedComputerState;
  /** In the report. An earlier answer of a computer that is away, or failed since, stays in. */
  readonly counted: boolean;
}

export interface WrappedView {
  /** Null until the first computer answers. The same object as long as no number changes. */
  readonly report: WrappedReport | null;
  /** Every computer this app knows, also the ones that are missing from the report. */
  readonly computers: readonly WrappedComputer[];
  /** A computer is still counting, so the numbers can grow. */
  readonly loading: boolean;
}

/** The names the computers' own model lists use. */
function modelNames(lists: Iterable<readonly ServerProvider[]>): WrappedModelNames {
  const names = new Map<string, string>();
  for (const { driver, models } of [...lists].flat())
    for (const model of models) {
      const key = `${driver}\0${model.slug}`;
      if (!names.has(key)) names.set(key, getDisplayModelName(model));
    }
  // `acpRegistry:kimi` is listed as acpRegistry.
  return (provider, model) => names.get(`${provider.split(":")[0]}\0${model}`);
}

export function createWrappedAtoms(
  server: Pick<ReturnType<typeof createServerEnvironmentAtoms>, "wrapped">,
  presentations: Pick<
    ReturnType<typeof createEnvironmentPresentationAtoms>,
    "presentationAtom" | "presentationsAtom"
  >,
  sessions: Pick<ReturnType<typeof createEnvironmentSessionAtoms>, "sessionStateAtom">,
) {
  /** Whether this device is one of the computer's owner's: null until the computer says. */
  const ownerAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): boolean | null => {
      const session = get(sessions.sessionStateAtom(environmentId));
      const grants = Option.getOrNull(AsyncResult.value(session));
      if (grants === null) return null;
      return (
        sessionGrantsScope(grants, AuthSettingsWriteScope) &&
        sessionGrantsScope(grants, AuthDiagnosticsReadScope)
      );
    }).pipe(Atom.withLabel(`wrapped:owner:${environmentId}`)),
  );

  // Keep the answer for an offline reopening without keeping a reader on
  // the computer. A new reader can then revalidate a stale year on mount.
  const lastYearAtom = Atom.family((_key: string) =>
    Atom.make<WrappedYear | null>(null).pipe(Atom.setIdleTTL("1 day")),
  );
  const computerAtom = Atom.family((key: string) => {
    const [environmentId, year, timeZone] = JSON.parse(key) as [EnvironmentId, number, string];
    const lastYear = lastYearAtom(key);
    return Atom.make((get): { state: WrappedComputerState; year: WrappedYear | null } => {
      const presentation = get(presentations.presentationAtom(environmentId));
      const phase = presentation?.connection.phase;
      const owner = get(ownerAtom(environmentId));
      const before = get.once(lastYear);
      if (phase === "connecting" || phase === "reconnecting")
        return { state: "loading", year: before };
      if (phase !== "connected") return { state: "away", year: before };
      if (owner === false) {
        get.set(lastYear, null);
        return { state: "refused", year: null };
      }
      const capabilities = presentation?.serverConfig?.environment.capabilities;
      if (owner === null || capabilities === undefined) return { state: "loading", year: before };
      if (capabilities.wrapped !== true) {
        get.set(lastYear, null);
        return { state: "old", year: null };
      }
      const answer = get(server.wrapped({ environmentId, input: { year, timeZone } }));
      const value = Option.getOrNull(AsyncResult.value(answer)) ?? before;
      if (value !== before) get.set(lastYear, value);
      if (AsyncResult.isFailure(answer) && !answer.waiting) return { state: "failed", year: value };
      return { state: value === null || answer.waiting ? "loading" : "ready", year: value };
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`wrapped:computer:${environmentId}`));
  });

  /** The year of all computers together; `key` comes from `wrappedKey`. */
  const viewAtom = Atom.family((key: string) => {
    const [year, timeZone] = JSON.parse(key) as [number, string];
    let last: { readonly parts: readonly WrappedPart[]; readonly report: WrappedReport } | null =
      null;
    return Atom.make((get): WrappedView => {
      const parts: WrappedPart[] = [];
      const computers: WrappedComputer[] = [];
      const lists: Array<readonly ServerProvider[]> = [];
      for (const [environmentId, presentation] of get(presentations.presentationsAtom)) {
        const { label } = presentation.entry.target;
        const computer = get(computerAtom(JSON.stringify([environmentId, year, timeZone])));
        computers.push({
          environmentId,
          label,
          state: computer.state,
          counted: computer.year !== null,
        });
        if (computer.year === null) continue;
        const os = presentation.serverConfig?.environment.platform.os ?? "unknown";
        parts.push({ environmentId, label, os, year: computer.year });
        lists.push(presentation.serverConfig?.providers ?? []);
      }
      // Limits and connections change all the time. A story on screen must not start over for that.
      const same =
        last !== null &&
        last.parts.length === parts.length &&
        parts.every((part, index) => {
          const then = last!.parts[index]!;
          return (
            then.environmentId === part.environmentId &&
            then.label === part.label &&
            then.year === part.year &&
            (then.os === part.os || part.os === "unknown")
          );
        });
      if (parts.length === 0) last = null;
      else if (!same)
        // @effect-diagnostics-next-line globalDate:off
        last = { parts, report: wrappedReport(parts, Date.now(), modelNames(lists)) };
      return {
        report: last?.report ?? null,
        computers,
        loading: computers.some(({ state }) => state === "loading"),
      };
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`wrapped:view:${key}`));
  });

  /** The year to offer in menus: only in its season, and only to an owner of a computer that can. */
  const offerAtom = Atom.make((get): number | null => {
    // @effect-diagnostics-next-line globalDate:off
    const season = wrappedSeason(new Date());
    if (!season.open) return null;
    for (const [environmentId, { serverConfig }] of get(presentations.presentationsAtom))
      if (
        serverConfig?.environment.capabilities.wrapped === true &&
        get(ownerAtom(environmentId)) === true
      )
        return season.year;
    return null;
  }).pipe(Atom.setIdleTTL("10 seconds"), Atom.withLabel("wrapped:offer"));

  return { viewAtom, offerAtom };
}

export const wrappedKey = (year: number, timeZone: string) => JSON.stringify([year, timeZone]);
