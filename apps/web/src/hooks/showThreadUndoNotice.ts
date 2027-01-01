import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { create } from "zustand";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import * as ThreadUndo from "./threadUndo";

type UndoOptions = {
  action: "Settled" | "Snoozed" | "Unpinned" | "Archived" | "Discarded" | "Moved";
  undo: () => Promise<AtomCommandResult<unknown, unknown>>;
  failureTitle: string;
  claim: ReturnType<typeof ThreadUndo.begin>;
  /** Read just before sending. A restore already sent can have succeeded without a reply. */
  offlineComputer?: () => string | null;
  /** Runs once the action can no longer be undone. */
  commit?: () => void;
};

type UndoNotice = {
  action: UndoOptions["action"];
  count: number;
  undo: () => Promise<void>;
};

export const useThreadUndoNotice = create<{ notice: UndoNotice | null }>(() => ({ notice: null }));

// Shared across sidebar, header and menu actions. Consecutive actions of the
// same kind share one notice and can be restored together.
let liveUndos: UndoOptions[] = [];
let expiry: ReturnType<typeof setTimeout> | undefined;
const RECONNECT_TO_UNDO = "reconnect-to-undo";
let retryFor: UndoOptions | undefined;

function refreshNotice() {
  const stale = liveUndos.filter(({ claim }) => !claim.isCurrent());
  liveUndos = liveUndos.filter((entry) => !stale.includes(entry));
  for (const entry of stale) entry.commit?.();
  const latest = liveUndos.at(-1);
  // An earlier action can take the same shortcut as soon as this retry succeeds or expires.
  if (retryFor && retryFor !== latest) {
    toastManager.close(RECONNECT_TO_UNDO);
    retryFor = undefined;
  }
  if (!latest) {
    clearTimeout(expiry);
    useThreadUndoNotice.setState({ notice: null });
    return;
  }
  const group: UndoOptions[] = [];
  for (let index = liveUndos.length - 1; index >= 0; index--) {
    const entry = liveUndos[index]!;
    if (entry.action !== latest.action) break;
    group.push(entry);
  }
  useThreadUndoNotice.setState({
    notice: {
      action: latest.action,
      count: group.length,
      undo: async () => {
        const offline = new Set<string>();
        const current = group.filter((entry) => {
          if (!liveUndos.includes(entry) || !entry.claim.isCurrent()) return false;
          const computer = entry.offlineComputer?.();
          if (!computer) return true;
          offline.add(computer);
          return false;
        });
        liveUndos = liveUndos.filter((entry) => !current.includes(entry));
        // Consume each attempted claim before awaiting, so repeated clicks or shortcuts
        // cannot restore the same group twice.
        for (const entry of current) entry.claim.finish();
        refreshNotice();
        if (offline.size) {
          restartExpiry();
          retryFor = liveUndos.at(-1);
          toastManager.add({
            id: RECONNECT_TO_UNDO,
            ...stackedThreadToast({
              type: "warning",
              title: "Undo needs a connection",
              description: `Reconnect ${[...offline].join(", ")} and try Undo again.`,
            }),
          });
        }
        await Promise.all(
          current.map(async ({ undo, failureTitle }) => {
            const reportFailure = (error: unknown) => {
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: failureTitle,
                  description: error instanceof Error ? error.message : "An error occurred.",
                }),
              );
            };
            try {
              const result = await undo();
              if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
                reportFailure(squashAtomCommandFailure(result));
              }
            } catch (error) {
              reportFailure(error);
            }
          }),
        );
      },
    },
  });
}

ThreadUndo.subscribe(refreshNotice);

/** Runs the group displayed in the sidebar; false when nothing is left to undo. */
export function undoLatestThreadAction(click?: Pick<MouseEvent, "detail">): boolean {
  // The next group can appear under the pointer before the second click lands.
  if (click && click.detail > 1) return false;
  const notice = useThreadUndoNotice.getState().notice;
  if (!notice) return false;
  void notice.undo();
  return true;
}

/** Shows one compact confirmation for the currently undoable thread actions. */
export function showThreadUndoNotice(options: UndoOptions) {
  if (!options.claim.isCurrent()) return;
  // A slower computer can confirm an earlier click after the latest one.
  const next = liveUndos.findIndex((entry) => entry.claim.order > options.claim.order);
  if (next === -1) liveUndos.push(options);
  else liveUndos.splice(next, 0, options);
  refreshNotice();
  restartExpiry();
}

function restartExpiry() {
  clearTimeout(expiry);
  expiry = setTimeout(() => {
    const expired = liveUndos;
    liveUndos = [];
    for (const { claim, commit } of expired) {
      claim.finish();
      commit?.();
    }
    refreshNotice();
  }, 5_000);
}
