import { useNavigation } from "@react-navigation/native";
import { NEEDS_YOU_CONTINUE_TEXT } from "@t3tools/client-runtime/needsYou";
import {
  formatOverviewElapsed,
  formatOverviewTime,
  OVERVIEW_FINISHED_LIMIT,
  type OverviewScopedRow,
  type OverviewScopedStuckRow,
} from "@t3tools/client-runtime/overview-digest";
import { MessageId, type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { uuidv4 } from "../../lib/uuid";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { RequestActionButton } from "../threads/RequestActionButton";

export function useOpenOverviewChat(embedded = false) {
  const navigation = useNavigation();
  return (environmentId: EnvironmentId, threadId: ThreadId) => {
    if (!embedded) navigation.goBack();
    navigation.navigate("Thread", { environmentId, threadId });
  };
}

export function OverviewDigestSection({
  title,
  embedded,
  rows,
  now,
}: {
  readonly embedded?: boolean;
  readonly title: "Finished" | "Working";
  readonly rows: ReadonlyArray<OverviewScopedRow>;
  readonly now: number;
}) {
  const [showAll, setShowAll] = useState(false);
  const open = useOpenOverviewChat(embedded);
  if (rows.length === 0) return null;
  const limited = title === "Finished" && rows.length > OVERVIEW_FINISHED_LIMIT && !showAll;
  return (
    <View className="gap-2.5">
      <View className="flex-row items-baseline justify-between">
        <Text accessibilityRole="header" className="text-sm font-t3-bold text-foreground">
          {title}
        </Text>
        <Text className="text-sm tabular-nums text-foreground-muted">{rows.length}</Text>
      </View>
      <View className="overflow-hidden rounded-[20px] border border-border bg-card">
        {(limited ? rows.slice(0, OVERVIEW_FINISHED_LIMIT) : rows).map((row, index) => (
          <Pressable
            key={`${row.environmentId}:${row.shell.id}`}
            accessibilityRole="button"
            onPress={() => open(row.environmentId, row.shell.id)}
            className={
              index === 0
                ? "flex-row gap-3 p-3.5 active:bg-subtle"
                : "flex-row gap-3 border-t border-border-subtle p-3.5 active:bg-subtle"
            }
          >
            <View className="min-w-0 flex-1 gap-0.5">
              <Text className="text-sm font-t3-semibold text-foreground">{row.shell.title}</Text>
              {row.detail ? (
                <Text numberOfLines={1} className="text-sm text-foreground-muted">
                  {row.detail}
                </Text>
              ) : null}
            </View>
            <Text className="shrink-0 text-xs tabular-nums text-foreground-muted">
              {title === "Finished"
                ? formatOverviewTime(row.at)
                : formatOverviewElapsed(row.at, now)}
            </Text>
          </Pressable>
        ))}
      </View>
      {limited ? (
        <Pressable
          accessibilityRole="button"
          onPress={() => setShowAll(true)}
          className="min-h-10 justify-center self-start px-2 active:opacity-60"
        >
          <Text className="text-sm font-t3-semibold text-foreground">Show all {rows.length}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function OverviewStuckChat({
  row,
  embedded,
  first,
}: {
  readonly embedded?: boolean;
  readonly row: OverviewScopedStuckRow;
  readonly first: boolean;
}) {
  const open = useOpenOverviewChat(embedded);
  const stop = useAtomCommand(threadEnvironment.interruptTurn);
  const start = useAtomCommand(threadEnvironment.startTurn);
  const [busy, setBusy] = useState(false);
  const { shell, environmentId, kind } = row;
  const change = async () => {
    if (busy) return;
    setBusy(true);
    try {
      if (kind === "no-progress" && shell.activeRunId !== null) {
        await stop({ environmentId, input: { threadId: shell.id, runId: shell.activeRunId } });
      } else if (kind === "failed") {
        await start({
          environmentId,
          input: {
            threadId: shell.id,
            ...(shell.lastErrorClass === "usage_limit" && shell.latestRunId
              ? { manualContinuationOfRunId: shell.latestRunId }
              : {}),
            message: {
              messageId: MessageId.make(uuidv4()),
              role: "user",
              text: NEEDS_YOU_CONTINUE_TEXT,
              attachments: [],
            },
            runtimeMode: shell.runtimeMode,
            interactionMode: shell.interactionMode,
            dispatchMode: "start",
          },
        });
      }
    } finally {
      setBusy(false);
    }
  };
  return (
    <View className={first ? "gap-2.5 p-4" : "gap-2.5 border-t border-border-subtle p-4"}>
      <View className="gap-0.5">
        <Text className="text-sm font-t3-semibold text-foreground">{shell.title}</Text>
        <Text
          className="text-sm text-foreground-muted"
          numberOfLines={kind === "failed" ? 1 : undefined}
        >
          {row.detail}
        </Text>
      </View>
      <View className="flex-row flex-wrap gap-2">
        {kind === "failed" ? (
          <RequestActionButton
            label="Retry"
            tone="primary"
            disabled={busy}
            onPress={() => void change()}
          />
        ) : null}
        <RequestActionButton label="Open" onPress={() => open(environmentId, shell.id)} />
        {kind === "no-progress" && shell.activeRunId !== null ? (
          <RequestActionButton label="Stop" disabled={busy} onPress={() => void change()} />
        ) : null}
      </View>
    </View>
  );
}
