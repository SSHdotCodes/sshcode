import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { toastManager } from "../ui/toast";

/** The question card can disappear before the losing device gets its refusal. */
export function notifyClosedAnswer(result: AtomCommandResult<unknown, unknown> | "resolved") {
  if (result !== "resolved" && result._tag === "Success") return false;
  const error = result === "resolved" ? null : squashAtomCommandFailure(result);
  const title = error instanceof Error ? error.message : null;
  if (
    result !== "resolved" &&
    title !== "This was already answered." &&
    title !== "This no longer needs an answer."
  )
    return false;
  toastManager.add({
    type: "warning",
    title: title ?? "This request is closed.",
    description: "Your answer wasn't sent.",
  });
  return true;
}
