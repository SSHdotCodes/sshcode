import {
  createTeamBoardAtoms,
  createTeamBoardViewAtoms,
  teamBoardHistory,
  teamBoardPill,
  type TeamBoardSeenStorage,
} from "@t3tools/client-runtime/state/team-board";
import {
  createTeamBoardFixtureSource,
  type TeamBoardFixturePhase,
} from "@t3tools/client-runtime/state/team-board-fixture";
import type { NodeId, ScopedThreadRef, TeamBoardPush } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentThreadDetails } from "./threads";

const SEEN_STORAGE_KEY = "t3code:team-board-seen:v1";
/** Dev QA only: "active", "ended", "readonly" or "repos" swaps the server board for a local fixture. */
const FIXTURE_STORAGE_KEY = "t3code:qa:team-board-fixture";

function localStorageOrNull(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

const seenStorage: TeamBoardSeenStorage = {
  read: () => localStorageOrNull()?.getItem(SEEN_STORAGE_KEY) ?? null,
  write: (value) => {
    try {
      localStorageOrNull()?.setItem(SEEN_STORAGE_KEY, value);
    } catch {
      // A full or blocked store only costs the new-posts dot after a restart.
    }
  },
};

function devFixturePhase(): TeamBoardFixturePhase | null {
  if (!import.meta.env.DEV) return null;
  const value = localStorageOrNull()?.getItem(FIXTURE_STORAGE_KEY);
  return value === "active" ||
    value === "ended" ||
    value === "readonly" ||
    value === "repos" ||
    value === "team"
    ? value
    : null;
}

const fixturePhase = devFixturePhase();
const subagentsFamily = Atom.family((key: string) => {
  const ref = parseThreadKey(key);
  return Atom.make(
    (get) => get(environmentThreadDetails.threadAtom(ref))?.projection.subagents ?? null,
  );
});

export const teamBoardEnvironment = createTeamBoardViewAtoms({
  board: createTeamBoardAtoms(connectionAtomRuntime),
  subagentsAtom: (ref) => subagentsFamily(threadKey(ref)),
  seenStorage,
  fixture: fixturePhase === null ? undefined : createTeamBoardFixtureSource(fixturePhase),
});

/** The live push (optionally one subagent's share), the list of past pushes, or one of them. */
export type TeamBoardView =
  | { readonly kind: "live"; readonly taskId: NodeId | null }
  | { readonly kind: "history" }
  | { readonly kind: "push"; readonly push: TeamBoardPush; readonly taskId: NodeId | null };

/** What of a chat's board is open, in a dialog over the chat. */
export const teamBoardOpenAtom = Atom.family((_key: string) =>
  Atom.make<TeamBoardView | null>(null),
);

/** Opens the live board. */
export function openTeamBoard(ref: ScopedThreadRef, taskId: NodeId | null) {
  appAtomRegistry.set(teamBoardOpenAtom(threadKey(ref)), { kind: "live", taskId });
}

/** The header menu's entry: the live board while one is open, else past pushes (or the one ended board a server without history keeps). */
export function openTeamBoardHistory(ref: ScopedThreadRef) {
  const summary = appAtomRegistry.get(teamBoardEnvironment.summaryAtom(ref));
  if (teamBoardPill(summary, null) !== null) {
    openTeamBoard(ref, null);
    return;
  }
  const history = teamBoardHistory(summary);
  if (history === null) return;
  appAtomRegistry.set(
    teamBoardOpenAtom(threadKey(ref)),
    history.kind === "pushes" ? { kind: "history" } : { kind: "live", taskId: null },
  );
}
