import { CONNECTION_DROPPED_MESSAGE } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { CHAT_TITLE_CHANGED, type EnvironmentId, type ThreadId } from "@t3tools/contracts";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { environmentThreadShells } from "../state/threads";
import { closeOnceSaved } from "./closeOnceSaved";

interface Rename {
  readonly environmentId: EnvironmentId;
  readonly input: { threadId: ThreadId; title: string; expectedTitle: string };
}

/**
 * Runs a chat's rename. Its field is closed by then, so a failure offers the typed title once more
 * instead of losing it.
 */
export async function renameOrOfferAgain(
  rename: (target: Rename) => Promise<AtomCommandResult<unknown, unknown>>,
  target: Rename,
): Promise<void> {
  const result = await rename(target);
  if (result._tag !== "Failure") return;
  const interrupted = isAtomCommandInterrupted(result);
  const error = interrupted ? undefined : squashAtomCommandFailure(result);
  const conflict = error instanceof Error && error.message === CHAT_TITLE_CHANGED;
  if (
    conflict ||
    interrupted ||
    (error instanceof Error && error.message === CONNECTION_DROPPED_MESSAGE)
  ) {
    // Copy keeps the typed title. Trying the same edit against a different title is unsafe.
    const toastId = keepTypedName(
      conflict ? CHAT_TITLE_CHANGED : "Check the chat title before trying again",
      target.input.title,
      "Chat title hidden.",
    );
    if (!conflict)
      closeOnceSaved(
        toastId,
        environmentThreadShells.threadShellAtom({
          environmentId: target.environmentId,
          threadId: target.input.threadId,
        }),
        (shell) => shell?.title === target.input.title,
      );
    return;
  }
  const toastId = toastManager.add(
    stackedThreadToast({
      type: "error",
      title: "Could not rename chat",
      description: error instanceof Error ? error.message : "An error occurred.",
      data: { whenNamesHidden: { description: "Error details hidden." } },
      timeout: 0,
      actionProps: {
        children: "Try again",
        onClick: () => {
          toastManager.close(toastId);
          void renameOrOfferAgain(rename, target);
        },
      },
    }),
  );
}

/** Inline name editors close on submit. Keep the original text available through Copy. */
export function keepTypedName(title: string, name: string, hidden: string, reason?: string) {
  return toastManager.add(
    stackedThreadToast({
      type: "error",
      title: reason ? `${title}: ${reason}` : title,
      description: name,
      data: { whenNamesHidden: { title, description: hidden } },
      timeout: 0,
    }),
  );
}
