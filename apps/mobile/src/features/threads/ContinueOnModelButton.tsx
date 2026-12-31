import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { continueOnOtherPlan } from "@t3tools/client-runtime/plan-tip";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { latestUnheldRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Haptics from "expo-haptics";
import { useMemo, useRef, useState } from "react";
import { Pressable } from "react-native";
import Animated, { FadeInDown } from "react-native-reanimated";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { ControlPillMenu } from "../../components/ControlPillMenu";
import {
  buildModelOptions,
  groupByProvider,
  resolveProvidersEnabledForProject,
} from "../../lib/modelOptions";
import { useCoarseNow } from "../../lib/useCoarseNow";
import { appAtomRegistry } from "../../state/atom-registry";
import { sendOnce, sentMessageIds } from "../../state/sendOnce";
import { environmentServerConfigsAtom } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { threadAllowsProviderSwitch } from "../../state/thread-provider-switching";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  type PhoneContinueCandidate,
  phoneContinueCandidates,
  resolvePhoneContinueDispatch,
} from "./continueOnModelCandidates";

/**
 * "Continue on <model>" under the latest failed run when its provider refused or hit a limit:
 * one tap sends "Continue." on another model, which gets the chat through the handoff. The
 * choices are the models the owner starts chats with. "Try again" beside it stays on the model.
 */
export function ContinueOnModelButton(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  /** Whether the same model may get past this failure when asked again. */
  readonly sameModel: boolean;
  /** Whether another model may. */
  readonly otherModels: boolean;
}) {
  const ref = scopeThreadRef(props.environmentId, props.threadId);
  const thread = useAtomValue(
    environmentThreadDetails.threadAtom(ref),
    (detail) => detail?.projection.thread ?? null,
  );
  const latestFailedRun = useAtomValue(environmentThreadDetails.threadAtom(ref), (detail) => {
    const latest = detail ? latestUnheldRun(detail.projection.runs) : null;
    return latest?.id === props.runId && latest.status === "failed" ? latest : null;
  });
  const latestFailed = latestFailedRun !== null;
  const automaticRetryScheduled = latestFailedRun?.automaticProviderRetry?.status === "scheduled";
  const allowsProviderSwitch = useAtomValue(environmentThreadDetails.threadAtom(ref), (detail) =>
    detail?.projection
      ? threadAllowsProviderSwitch({ thread: null, projection: detail.projection })
      : false,
  );
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  // Eases in under a run that failed just now; history shows it at rest, since the list
  // remounts rows that scroll back into view.
  const [justFailed] = useState(() => {
    const completedAt = appAtomRegistry
      .get(environmentThreadDetails.threadAtom(ref))
      ?.projection.runs.at(-1)?.completedAt;
    return completedAt != null && Date.now() - DateTime.toEpochMillis(completedAt) < 3_000;
  });
  const config = useAtomValue(environmentServerConfigsAtom).get(props.environmentId);
  const failedInstanceId = thread?.modelSelection.instanceId ?? null;
  const failedModel = thread?.modelSelection.model ?? null;
  const failedOptions = thread?.modelSelection.options;
  const projectId = thread?.projectId ?? null;
  const { environmentId, otherModels } = props;
  const now = useCoarseNow();
  const candidates = useMemo(() => {
    if (!config || !latestFailed || !allowsProviderSwitch || !otherModels) return [];
    // The chat list is read once a run has failed, not subscribed to: other chats' updates
    // must not re-render this row.
    const history = appAtomRegistry.get(environmentThreadShells.threadShellsAtom).flatMap((chat) =>
      chat.environmentId === environmentId
        ? [
            {
              createdBy: chat.source.createdBy,
              createdAt: Date.parse(chat.createdAt),
              modelSelection: chat.modelSelection,
            },
          ]
        : [],
    );
    const projectProviders = resolveProvidersEnabledForProject(config, projectId);
    const plan =
      failedInstanceId !== null && failedModel !== null
        ? continueOnOtherPlan(
            config.settings.balanceAccounts,
            projectProviders,
            {
              instanceId: failedInstanceId,
              model: failedModel,
            },
            now,
          )
        : null;
    return phoneContinueCandidates(
      groupByProvider(buildModelOptions(config, null, undefined, projectId)),
      failedInstanceId,
      history,
      now,
      plan !== null && failedModel !== null
        ? {
            ...plan,
            model: failedModel,
            ...(failedOptions ? { options: failedOptions } : {}),
          }
        : null,
      projectProviders,
      config.settings.balanceAccounts ? null : failedModel,
    );
  }, [
    allowsProviderSwitch,
    config,
    environmentId,
    failedInstanceId,
    failedModel,
    failedOptions,
    latestFailed,
    now,
    otherModels,
    projectId,
  ]);
  const startTurn = useAtomCommand(threadEnvironment.startTurn, "continue on another model");
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [first, ...others] = candidates;
  const showSameModel = props.sameModel && !automaticRetryScheduled;
  if (!latestFailed || !canOperate || thread === null) return null;
  if (first === undefined && !showSameModel) return null;

  /** Without a candidate the chat stays on its own model. */
  const continueOn = (candidate?: PhoneContinueCandidate) => {
    if (busy || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    void Haptics.selectionAsync();
    const { interactionMode } = thread;
    const dispatch = candidate
      ? resolvePhoneContinueDispatch({ config, selection: candidate.selection, interactionMode })
      : { interactionMode };
    const words = ["continue on", props.environmentId, props.runId, candidate?.selection ?? null];
    void sendOnce(words, (id) => {
      const { commandId, messageId } = sentMessageIds(id);
      return startTurn({
        environmentId: props.environmentId,
        input: {
          commandId,
          threadId: props.threadId,
          continueWorkOfRunId: props.runId,
          message: { messageId, role: "user", text: "Continue.", attachments: [] },
          ...dispatch,
          runtimeMode: thread.runtimeMode,
          dispatchMode: "auto",
        },
      });
    }).finally(() => {
      busyRef.current = false;
      setBusy(false);
    });
  };

  return (
    <Animated.View
      className="mt-2 flex-row flex-wrap items-center gap-2"
      style={{ opacity: busy ? 0.5 : 1 }}
      {...(justFailed ? { entering: FadeInDown.duration(240) } : {})}
    >
      {showSameModel ? (
        <Pressable
          accessibilityRole="button"
          disabled={busy}
          onPress={() => continueOn()}
          className="min-h-11 flex-row items-center gap-1.5 self-start rounded-full border border-border px-4"
        >
          <SymbolView name="arrow.clockwise" size={13} tintColorClassName="accent-icon" />
          <Text className="font-t3-medium text-sm text-foreground">Try again</Text>
        </Pressable>
      ) : null}
      {first ? (
        <Pressable
          accessibilityRole="button"
          disabled={busy}
          onPress={() => continueOn(first)}
          className="min-h-11 flex-row items-center gap-1.5 self-start rounded-full border border-border px-4"
        >
          <SymbolView name="arrow.right" size={13} tintColorClassName="accent-icon" />
          <Text className="font-t3-medium text-sm text-foreground">
            {busy ? "Continuing…" : `Continue on ${first.label}`}
          </Text>
        </Pressable>
      ) : null}
      {others.length > 0 ? (
        <ControlPillMenu
          accessibilityLabel="Continue on another model"
          actions={others.map((candidate) => ({
            id: candidate.key,
            title: candidate.label,
          }))}
          onPressAction={({ nativeEvent }) => {
            const picked = others.find((candidate) => candidate.key === nativeEvent.event);
            if (picked) continueOn(picked);
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Continue on another model"
            disabled={busy}
            className="min-h-11 min-w-11 items-center justify-center rounded-full border border-border"
          >
            <SymbolView name="chevron.down" size={12} tintColorClassName="accent-icon" />
          </Pressable>
        </ControlPillMenu>
      ) : null}
    </Animated.View>
  );
}
