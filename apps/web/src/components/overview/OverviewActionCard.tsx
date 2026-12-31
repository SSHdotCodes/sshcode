import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import {
  confirmOverviewAction,
  overviewActionCommand,
  overviewActionCopy,
  OVERVIEW_DONE_ACTIONS_STORAGE_KEY,
  type OverviewActionFailure,
  type OverviewOfferedAction,
} from "@t3tools/client-runtime/overview-actions";
import { markOverviewDone } from "@t3tools/client-runtime/state/shared-choices";
import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useRef, useState } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { usePrivacyLabel } from "../../hooks/usePrivacyMode";
import { randomUUID } from "../../lib/utils";
import { useThreadShells } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
import { updateSharedChoices, useSharedChoices } from "../../state/sharedChoices";
import { createdChatShellAtom, threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { Button } from "../ui/button";

export function OverviewActionCard({
  offer,
  environmentId,
}: {
  readonly offer: OverviewOfferedAction;
  readonly environmentId: EnvironmentId;
}) {
  // Marks from before devices shared them stay in this older key.
  const [doneBefore] = useLocalStorage(
    `${OVERVIEW_DONE_ACTIONS_STORAGE_KEY}:${environmentId}:${offer.id}`,
    false,
    Schema.Boolean,
  );
  const done = useSharedChoices().overviewDone?.[offer.id] !== undefined || doneBefore;
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<OverviewActionFailure | null>(null);
  const pending = useRef(false);
  const navigate = useNavigate();
  const local = useAtomValue(createdChatShellAtom({ environmentId, threadId: offer.threadId }));
  const remoteShells = useThreadShells(local === null && offer.action === "open");
  const remote = remoteShells.find((shell) => shell.id === offer.threadId);
  const target = local
    ? { environmentId, shell: local }
    : remote
      ? { environmentId: remote.environmentId, shell: remote.source }
      : undefined;
  const start = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const stop = useOrchestrationCommand(threadEnvironment.interruptTurn, { reportFailure: false });
  const mayOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const command = overviewActionCommand(offer, target?.shell, local != null);
  const allowed = command?.type === "open" || mayOperate;
  const label = usePrivacyLabel();
  const copy = overviewActionCopy(
    { ...offer, title: label("Chat", offer.threadId, offer.title) },
    done,
  );

  const confirm = async () => {
    if (!allowed || command === null || pending.current || done) return;
    pending.current = true;
    setBusy(true);
    try {
      const failed = await confirmOverviewAction(
        offer,
        target,
        environmentId,
        {
          open: (environmentId, threadId) =>
            void navigate({
              to: "/$environmentId/$threadId",
              params: { environmentId, threadId },
            }),
          start,
          stop,
          newId: randomUUID,
        },
        failure?.attempt,
      );
      setFailure(failed);
      if (failed === null)
        updateSharedChoices((saved) => markOverviewDone(saved, offer.id, Date.now()));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  return (
    // A flat row in the answer's hairline list: what it would do, then the one button that does it.
    <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
      {copy.detail ? <p className="min-w-0 flex-1 wrap-break-word text-sm">{copy.detail}</p> : null}
      <Button
        size="sm"
        variant="outline"
        disabled={done || busy || command === null || !allowed}
        onClick={() => void confirm()}
      >
        {copy.label}
      </Button>
      {failure && !busy ? (
        <p role="alert" className="w-full text-xs text-destructive">
          {failure.reason ?? "That didn't go through. Try again."}
        </p>
      ) : null}
    </div>
  );
}
