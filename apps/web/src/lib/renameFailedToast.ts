import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";

import { stackedThreadToast, toastManager } from "../components/ui/toast";

/**
 * Runs a chat's rename. Its field is closed by then, so a failure offers the typed title once more
 * instead of losing it.
 */
export async function renameOrOfferAgain(
  rename: () => Promise<AtomCommandResult<unknown, unknown>>,
): Promise<void> {
  const result = await rename();
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  const error = squashAtomCommandFailure(result);
  const toastId = toastManager.add(
    stackedThreadToast({
      type: "error",
      title: "Could not rename chat",
      description: error instanceof Error ? error.message : "An error occurred.",
      timeout: 0,
      actionProps: {
        children: "Try again",
        onClick: () => {
          toastManager.close(toastId);
          void renameOrOfferAgain(rename);
        },
      },
    }),
  );
}
