import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";

import { toastManager } from "../components/ui/toast";
import { stackedThreadToast } from "../components/ui/toastHelpers";

/**
 * Says that a click did not take effect, with the server's reason. A command only logs its
 * failure, so an action that nothing else on screen reports needs this.
 */
export function toastCommandFailure(
  result: AtomCommandResult<unknown, unknown>,
  title: string,
): void {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  const error = squashAtomCommandFailure(result);
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      ...(error instanceof Error && error.message.trim() ? { description: error.message } : {}),
    }),
  );
}
