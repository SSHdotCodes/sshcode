import { useAtomValue } from "@effect/atom-react";
import { schedulePauseLine } from "@t3tools/client-runtime/scheduled-message";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  OrchestrationV2TurnItem,
  ScheduledTaskSetEnabledInput,
} from "@t3tools/contracts";
import { CalendarClockIcon } from "lucide-react";
import { useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { InlineButton } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";

/**
 * Asks, in the chat a schedule runs in, whether to pause it. `schedulePauseLine` says what it
 * offers.
 */
export function SchedulePauseRow({
  item,
  environmentId,
}: {
  readonly item: Extract<OrchestrationV2TurnItem, { type: "system_notice" }>;
  readonly environmentId: EnvironmentId;
}) {
  const tasks = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
  ).data?.tasks;
  const { label, actions } = schedulePauseLine(item, tasks);
  const canOperate = useAtomValue(
    serverEnvironment.setScheduledTaskEnabled.permissionAtom(environmentId),
  );
  const setEnabled = useAtomCommand(serverEnvironment.setScheduledTaskEnabled, {
    label: "schedule pause question",
  });
  const [busy, setBusy] = useState(false);
  const answer = async (input: ScheduledTaskSetEnabledInput) => {
    setBusy(true);
    const result = await setEnabled({ environmentId, input });
    setBusy(false);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: "Could not update schedule",
        description: error instanceof Error ? error.message : String(error),
      }),
    );
  };
  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground"
    >
      <span className="flex items-center gap-1.5">
        <CalendarClockIcon aria-hidden className="size-3.5" />
        {label}
      </span>
      {actions.map((action) => (
        <InlineButton
          key={action.label}
          disabled={busy || !canOperate}
          onClick={() => void answer(action.input)}
        >
          {action.label}
        </InlineButton>
      ))}
    </div>
  );
}
