import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";

import { toastManager } from "../components/ui/toast";
import { stackedThreadToast } from "../components/ui/toastHelpers";

/**
 * Says that a click did not take effect, with the server's reason. A command only logs its
 * failure, so an action that nothing else on screen reports needs this. A command that was cut
 * off says nothing, as the lost connection is on screen already; `cutOffToo` still says so, for
 * words or a choice the person would believe saved.
 */
export function toastCommandFailure(
  result: AtomCommandResult<unknown, unknown>,
  title: string,
  options: { readonly cutOffToo?: boolean } = {},
): void {
  if (result._tag !== "Failure") return;
  if (isAtomCommandInterrupted(result)) {
    if (options.cutOffToo) toastManager.add(stackedThreadToast({ type: "error", title }));
    return;
  }
  const error = squashAtomCommandFailure(result);
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      ...(error instanceof Error && error.message.trim() ? { description: error.message } : {}),
    }),
  );
}
