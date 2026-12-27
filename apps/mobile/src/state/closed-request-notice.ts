import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import { Alert } from "react-native";
import { isClosedRuntimeRequestError } from "./pending-send-model";

/** A closed card may already be off screen. A lost receipt can also precede a resend. */
export function notifyClosedRequest(result: AtomCommandResult<unknown, unknown>): boolean {
  if (result._tag !== "Failure" || !isClosedRuntimeRequestError(Cause.squash(result.cause))) {
    return false;
  }
  Alert.alert(
    "This request was already answered or closed.",
    "Check the chat to see which answer went through.",
  );
  return true;
}
