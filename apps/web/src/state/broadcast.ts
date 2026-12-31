import {
  createBroadcastAtoms,
  createBroadcastDesk,
  type BroadcastRequest,
} from "@t3tools/client-runtime/broadcast";
import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";
import { create } from "zustand";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSummaries } from "./presentation";
import { environmentServerConfigsAtom } from "./server";
import { environmentSession, sessionHasScope } from "./session";
import { environmentThreadShells } from "./threads";

const atoms = createBroadcastAtoms({
  threadShellsAtom: environmentThreadShells.threadShellsAtom,
  serverConfigsAtom: environmentServerConfigsAtom,
  connectedEnvironmentIdsAtom: environmentSummaries.connectedEnvironmentIdsAtom,
  canOperate: (get, environmentId) =>
    sessionHasScope(
      get(environmentSession.sessionStateAtom(environmentId)),
      AuthOrchestrationOperateScope,
    ),
});

export const createBroadcastRowsAtom = atoms.createRowsAtom;

/** Whether a chat has subagents to message now, for its menus. */
export const hasSubagentsToMessage = (lead: ScopedThreadRef): boolean =>
  atoms.hasSubagentsToMessage(<A>(atom: Atom.Atom<A>) => appAtomRegistry.get(atom), lead);

export const useBroadcastRequest = create<{
  readonly request: BroadcastRequest | null;
  /** Bumped whenever a different dialog opens so BroadcastDialog remounts with fresh state. */
  readonly sessionId: number;
}>(() => ({
  request: null,
  sessionId: 0,
}));

function continuesOpenBroadcast(
  previous: BroadcastRequest | null,
  next: BroadcastRequest | null,
): boolean {
  if (previous === null || next === null) return false;
  if (previous.lead !== next.lead || previous.chats !== next.chats) return false;
  if (previous.run === null) return next.run !== null && next.run.result === null;
  return next.run !== null && previous.run.broadcast === next.run.broadcast;
}

export const {
  open: openBroadcast,
  openForChats: openMessageToChats,
  close: closeBroadcast,
  draft: broadcastDraft,
  setDraft: setBroadcastDraft,
  run: runBroadcast,
} = createBroadcastDesk({
  read: () => useBroadcastRequest.getState().request,
  write: (request) =>
    useBroadcastRequest.setState((current) => ({
      request,
      sessionId:
        request === null || continuesOpenBroadcast(current.request, request)
          ? current.sessionId
          : current.sessionId + 1,
    })),
  notify: ({ tone, title, detail, show }) => {
    if (show === null) {
      toastManager.add({
        type: tone === "sent" ? "success" : "info",
        title,
        ...(detail === null ? {} : { description: detail }),
      });
      return;
    }
    const toastId = toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        actionProps: {
          children: "Show",
          onClick: () => {
            toastManager.close(toastId);
            show();
          },
        },
      }),
    );
  },
});
