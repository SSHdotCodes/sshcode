import type { CommandId, OrchestrationV2AppThread, OrchestrationV2Run } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

/** A wait the setting armed, not the chat's owner. */
export const armedBySetting = (requestId: CommandId | undefined) =>
  requestId !== undefined && /^(?:limit-arm|delegated-reset):/.test(requestId);

/**
 * Whether the turn that ended at its usage limit is still going to be resumed, as
 * `limitRecoveryCommand` decides it. However late: a computer can sleep over the reset.
 */
export function limitResumeComing(input: {
  readonly limited: OrchestrationV2Run;
  readonly pause: OrchestrationV2AppThread["limitRecovery"];
  readonly failureResetAt: string | null | undefined;
  /** The setting as it is now. It may have been turned off since the wait was armed. */
  readonly autoResume: boolean;
  readonly leadManaged: boolean;
  readonly now: DateTime.Utc;
}): boolean {
  const { limited, autoResume } = input;
  const armed = input.pause?.runId === limited.id ? input.pause : undefined;
  const resetMs = Date.parse(armed?.resetAt ?? input.failureResetAt ?? "");
  // A reset that lay in the past when the turn failed starts no resume.
  if (!(resetMs > DateTime.toEpochMillis(limited.completedAt ?? limited.requestedAt))) return false;
  if (armed === undefined)
    return (
      !input.leadManaged &&
      // Turned on since: only a reset still to come counts then.
      autoResume &&
      (limited.autoResumeAtLimit === true || resetMs > DateTime.toEpochMillis(input.now))
    );
  return (
    armed.autoResume &&
    (autoResume || armed.delegated !== undefined || !armedBySetting(armed.requestId))
  );
}
