import {
  TAKE_OVER_SUBAGENTS_EMPTY,
  TAKE_OVER_SUBAGENTS_LABEL,
  subagentTakeoverSourceDetail,
  subagentTakeoverSummary,
} from "@t3tools/client-runtime/state/subagent-takeover";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  CommandId,
  type EnvironmentId,
  type OrchestrationV2SubagentTakeoverSource,
  type ThreadId,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import * as Haptics from "expo-haptics";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActionSheetIOS, Alert, Platform } from "react-native";

import { uuidv4 } from "../../lib/uuid";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useAtomCommand } from "../../state/use-atom-command";

export const SUBAGENT_TAKEOVER_MESSAGE =
  "Their results, questions and follow-ups come to this chat.";

function sourceLine(source: OrchestrationV2SubagentTakeoverSource): string {
  const title = source.title.length <= 48 ? source.title : `${source.title.slice(0, 47)}…`;
  return `${title} · ${subagentTakeoverSourceDetail(source.count)}`;
}

/** Android's list of every chat to take over from, open after the menu entry is pressed. */
export interface SubagentTakeoverPicker {
  readonly sources: ReadonlyArray<OrchestrationV2SubagentTakeoverSource>;
  readonly onPick: (source: OrchestrationV2SubagentTakeoverSource) => void;
  readonly onClose: () => void;
}

/**
 * "Take over subagents" from the chat's More menu: lists this computer's other chats with
 * subagents still working or holding an unread result, and brings the picked chat's here.
 * Read when pressed, so nothing is kept up to date in the background.
 */
export function useSubagentTakeover(
  headerEnvironmentId: EnvironmentId,
  thread: { readonly environmentId: EnvironmentId; readonly id: ThreadId } | null,
): {
  readonly label: string;
  readonly onPress: () => void;
  readonly picker: SubagentTakeoverPicker | null;
} | null {
  const allowed = useAtomValue(
    orchestrationEnvironment.takeOverSubagents.permissionAtom(headerEnvironmentId),
  );
  const loadSources = useAtomCommand(orchestrationEnvironment.subagentTakeoverSources, {
    reportFailure: false,
  });
  const takeOver = useAtomCommand(orchestrationEnvironment.takeOverSubagents, {
    reportFailure: false,
  });
  const environmentId = thread?.environmentId;
  const threadId = thread?.id;
  const [androidSources, setAndroidSources] = useState<{
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly sources: ReadonlyArray<OrchestrationV2SubagentTakeoverSource>;
  } | null>(null);
  const currentTargetRef = useRef({ environmentId, threadId });
  useEffect(() => {
    currentTargetRef.current = { environmentId, threadId };
  }, [environmentId, threadId]);

  const run = useCallback(
    async (source: OrchestrationV2SubagentTakeoverSource) => {
      if (environmentId === undefined || threadId === undefined) return;
      const result = await takeOver({
        environmentId,
        input: {
          commandId: CommandId.make(`take-over-subagents:${uuidv4()}`),
          threadId,
          fromThreadId: source.threadId,
        },
      });
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) return;
        const cause = squashAtomCommandFailure(result);
        Alert.alert(
          "Couldn't take over the subagents",
          cause instanceof Error && cause.message.length > 0 ? cause.message : undefined,
        );
        return;
      }
      const summary = subagentTakeoverSummary(source.title, result.value);
      if (result.value.moved > 0)
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      Alert.alert(summary.title, summary.description);
    },
    [environmentId, takeOver, threadId],
  );

  const onPress = useCallback(() => {
    if (environmentId === undefined || threadId === undefined) return;
    void (async () => {
      const result = await loadSources({ environmentId, input: { threadId } });
      if (
        currentTargetRef.current.environmentId !== environmentId ||
        currentTargetRef.current.threadId !== threadId
      ) {
        return;
      }
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) return;
        Alert.alert("Couldn't list chats with subagents");
        return;
      }
      const sources = result.value;
      if (sources.length === 0) {
        Alert.alert(TAKE_OVER_SUBAGENTS_LABEL, TAKE_OVER_SUBAGENTS_EMPTY);
        return;
      }
      if (Platform.OS === "ios") {
        ActionSheetIOS.showActionSheetWithOptions(
          {
            title: TAKE_OVER_SUBAGENTS_LABEL,
            message: SUBAGENT_TAKEOVER_MESSAGE,
            options: [...sources.map(sourceLine), "Cancel"],
            cancelButtonIndex: sources.length,
          },
          (index) => {
            const source = sources[index];
            if (source !== undefined) void run(source);
          },
        );
        return;
      }
      // Android alerts hold only three buttons, so every chat goes in a sheet instead.
      setAndroidSources({ environmentId, threadId, sources });
    })();
  }, [environmentId, loadSources, run, threadId]);

  const picker: SubagentTakeoverPicker | null =
    androidSources === null ||
    androidSources.environmentId !== environmentId ||
    androidSources.threadId !== threadId
      ? null
      : {
          sources: androidSources.sources,
          onPick: (source) => {
            setAndroidSources(null);
            void run(source);
          },
          onClose: () => setAndroidSources(null),
        };

  return thread === null || !allowed ? null : { label: TAKE_OVER_SUBAGENTS_LABEL, onPress, picker };
}
