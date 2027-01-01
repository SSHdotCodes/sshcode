import { isUnconfirmed } from "@t3tools/client-runtime/state/send-once";
import { CONNECTION_DROPPED_MESSAGE } from "@t3tools/client-runtime/errors";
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
  options: {
    readonly cutOffToo?: boolean;
    readonly hiddenTitle?: string;
    readonly unconfirmed?: string;
  } = {},
): void {
  if (result._tag !== "Failure") return;
  if (options.unconfirmed && isUnconfirmed(result)) {
    toastManager.add(
      stackedThreadToast({
        type: "warning",
        title: "Could not confirm the change",
        description: options.unconfirmed,
      }),
    );
    return;
  }
  const interrupted = isAtomCommandInterrupted(result);
  if (interrupted && !options.cutOffToo) return;
  const error = interrupted ? undefined : squashAtomCommandFailure(result);
  const reason = error instanceof Error && error.message.trim() ? error.message : undefined;
  // Server details can quote a path, account or ref. Keep them for Copy and leave
  // the standard lost-reply warning intact.
  const hideReason = reason !== undefined && reason !== CONNECTION_DROPPED_MESSAGE;
  const whenNamesHidden = {
    ...(options.hiddenTitle ? { title: options.hiddenTitle } : {}),
    ...(hideReason ? { description: "Error details hidden." } : {}),
  };
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description: reason,
      ...(hideReason || options.hiddenTitle ? { data: { whenNamesHidden } } : {}),
    }),
  );
}
