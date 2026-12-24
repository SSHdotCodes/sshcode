import { useAtomSet, useAtomValue } from "@effect/atom-react";
import {
  confirmOverviewAction,
  overviewActionCommand,
  overviewActionCopy,
  type OverviewActionFailure,
  type OverviewOfferedAction,
} from "@t3tools/client-runtime/overview-actions";
import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import * as Haptics from "expo-haptics";
import { useRef, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { cn } from "../../lib/cn";
import { uuidv4 } from "../../lib/uuid";
import { useThreadShells } from "../../state/entities";
import { mobilePreferencesAtom, updateMobilePreferencesAtom } from "../../state/preferences";
import { useEnvironmentScope } from "../../state/session";
import { createdChatShellAtom, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { RequestActionButton } from "../threads/RequestActionButton";
import { useOpenOverviewChat } from "./OverviewDigestSections";

const COMMAND_OPTIONS = { reportFailure: false, reportDefect: false } as const;

export function OverviewActionCard({
  offer,
  environmentId,
  first,
}: {
  readonly offer: OverviewOfferedAction;
  readonly environmentId: EnvironmentId;
  /** Offers stack as flat hairline rows under their answer. */
  readonly first: boolean;
}) {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const save = useAtomSet(updateMobilePreferencesAtom);
  const key = `${environmentId}:${offer.id}`;
  const ready = AsyncResult.isSuccess(preferences);
  const done = ready && preferences.value.overviewDoneActions?.includes(key) === true;
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<OverviewActionFailure | null>(null);
  const open = useOpenOverviewChat();
  const local = useAtomValue(createdChatShellAtom({ environmentId, threadId: offer.threadId }));
  const remoteShells = useThreadShells(local === null && offer.action === "open");
  const remote = remoteShells.find((shell) => shell.id === offer.threadId);
  const target = local
    ? { environmentId, shell: local }
    : remote
      ? { environmentId: remote.environmentId, shell: remote.source }
      : undefined;
  const start = useAtomCommand(threadEnvironment.startTurn, COMMAND_OPTIONS);
  const stop = useAtomCommand(threadEnvironment.interruptTurn, COMMAND_OPTIONS);
  const mayOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const command = overviewActionCommand(offer, target?.shell, local != null);
  const permitted = command?.type === "open" || mayOperate;
  const copy = overviewActionCopy(offer, done);

  const confirm = async () => {
    if (!ready || !permitted || command === null || pending.current || done) return;
    pending.current = true;
    setBusy(true);
    void Haptics.selectionAsync();
    try {
      const failed = await confirmOverviewAction(
        offer,
        target,
        environmentId,
        {
          open,
          start,
          stop,
          newId: uuidv4,
        },
        failure?.attempt,
      );
      setFailure(failed);
      if (failed === null)
        save({
          transform: (current) => ({
            overviewDoneActions: [...new Set([...(current.overviewDoneActions ?? []), key])],
          }),
        });
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  return (
    <View className={cn("gap-2 py-3", !first && "border-t border-border-subtle")}>
      {copy.detail ? (
        <Text className="text-sm leading-normal text-foreground">{copy.detail}</Text>
      ) : null}
      <View className="self-start">
        <RequestActionButton
          label={copy.label}
          tone="secondary"
          disabled={!ready || done || busy || command === null || !permitted}
          onPress={() => void confirm()}
        />
      </View>
      {failure && !busy ? (
        <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
          {failure.reason ?? "That didn't go through. Try again."}
        </Text>
      ) : null}
    </View>
  );
}
