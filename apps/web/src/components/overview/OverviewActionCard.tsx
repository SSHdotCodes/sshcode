import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import {
  confirmOverviewAction,
  overviewActionCommand,
  overviewActionCopy,
  OVERVIEW_DONE_ACTIONS_STORAGE_KEY,
  type OverviewOfferedAction,
} from "@t3tools/client-runtime/overview-actions";
import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useRef, useState } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useThreadShells } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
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
  const [done, setDone] = useLocalStorage(
    `${OVERVIEW_DONE_ACTIONS_STORAGE_KEY}:${environmentId}:${offer.id}`,
    false,
    Schema.Boolean,
  );
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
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
  const copy = overviewActionCopy(offer, done);

  const confirm = async () => {
    if (!allowed || command === null || pending.current || done) return;
    pending.current = true;
    setBusy(true);
    setFailed(false);
    try {
      const succeeded = await confirmOverviewAction(offer, target, environmentId, {
        open: (environmentId, threadId) =>
          void navigate({
            to: "/$environmentId/$threadId",
            params: { environmentId, threadId },
          }),
        start,
        stop,
      });
      if (succeeded) setDone(true);
      else setFailed(true);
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
      {failed ? (
        <p role="alert" className="w-full text-xs text-destructive">
          That didn't go through. Try again.
        </p>
      ) : null}
    </div>
  );
}
