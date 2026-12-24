import { useAtomValue } from "@effect/atom-react";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { OrchestrationV2Subagent, ScopedThreadRef } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
import { useCallback, useMemo, useState } from "react";

import { useLocalStorage } from "../hooks/useLocalStorage";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentThreadDetails } from "./threads";

/** The chat each subagent was opened from. A subagent that never started has no record of its own. */
const leadsAtom = Atom.make<ReadonlyMap<string, ScopedThreadRef>>(new Map()).pipe(
  Atom.keepAlive,
  Atom.withLabel("web-subagent-leads"),
);

/** Call when a subagent is opened from its lead. */
export function rememberSubagentLead(child: ScopedThreadRef, lead: ScopedThreadRef): void {
  const key = threadKey(child);
  const leads = appAtomRegistry.get(leadsAtom);
  const known = leads.get(key);
  if (known?.threadId === lead.threadId && known.environmentId === lead.environmentId) return;
  appAtomRegistry.set(leadsAtom, new Map(leads).set(key, lead));
}

const NO_AGENTS_ATOM = Atom.make(null);

export interface SubagentStart {
  readonly lead: ScopedThreadRef;
  readonly agent: OrchestrationV2Subagent;
}

/**
 * Whether a missing chat can mean that the subagent has not started. Here a subagent gets its chat
 * together with its record, and one that finished had a chat: those chats were deleted.
 */
const mayNotHaveStarted = (agent: OrchestrationV2Subagent) =>
  agent.remote !== undefined && agent.status !== "completed";

/**
 * Whether the start page can show before its computer has said if the chat exists. A record that
 * only says "failed" may be of a subagent that ran, whose chat is still loading.
 */
export const isKnownNotToHaveRun = (agent: OrchestrationV2Subagent) => agent.status === "pending";

/** What the lead recorded about a subagent whose own chat does not exist yet, or never will. */
export function useSubagentStart(child: ScopedThreadRef | null): SubagentStart | null {
  const lead = useAtomValue(leadsAtom, (leads) =>
    child === null ? null : (leads.get(threadKey(child)) ?? null),
  );
  const agent = useAtomValue(
    lead === null ? NO_AGENTS_ATOM : environmentThreadDetails.threadAtom(lead),
    (thread) =>
      child === null
        ? undefined
        : thread?.projection.subagents.find(
            (candidate) => candidate.childThreadId === child.threadId,
          ),
  );
  return useMemo(
    () =>
      lead === null || agent === undefined || !mayNotHaveStarted(agent) ? null : { lead, agent },
    [agent, lead],
  );
}

const NO_STATE_ATOM = Atom.make(null);

/**
 * Keeps the start page up until its chat, which now exists, has its messages (or an error to
 * show), so the page never turns into an empty chat first.
 */
export function useHeldSubagentStart(
  child: ScopedThreadRef | null,
  start: SubagentStart | null,
  chatExists: boolean,
): SubagentStart | null {
  const key = child === null ? null : threadKey(child);
  const [held, setHeld] = useState<{ readonly key: string; readonly start: SubagentStart } | null>(
    null,
  );
  const opening = child !== null && chatExists && held !== null && held.key === key;
  const loading = useAtomValue(
    opening ? environmentThreadDetails.stateAtom(child) : NO_STATE_ATOM,
    (state) =>
      state !== null &&
      state.status !== "deleted" &&
      Option.isNone(state.data) &&
      Option.isNone(state.error),
  );
  const next =
    start !== null && key !== null
      ? held?.key === key && held.start === start
        ? held
        : { key, start }
      : opening && loading
        ? held
        : null;
  if (next !== held) setHeld(next);
  return next?.start ?? null;
}

const REMOVED_KEY = "sshcode:removed-subagents";
/** Enough for months of failed starts without growing forever. */
const REMOVED_LIMIT = 200;
const RemovedSchema = Schema.Array(Schema.String);
const NONE_REMOVED: ReadonlyArray<string> = [];

/** Subagents taken off this app's lists by hand: ones that never started leave no chat to archive. */
export function useRemovedSubagents(): {
  readonly removed: ReadonlySet<string>;
  readonly remove: (subagentId: string) => void;
} {
  const [ids, setIds] = useLocalStorage(REMOVED_KEY, NONE_REMOVED, RemovedSchema);
  const removed = useMemo(() => new Set(ids), [ids]);
  const remove = useCallback(
    (subagentId: string) =>
      setIds((current) => [
        ...current.filter((id) => id !== subagentId).slice(1 - REMOVED_LIMIT),
        subagentId,
      ]),
    [setIds],
  );
  return { removed, remove };
}
