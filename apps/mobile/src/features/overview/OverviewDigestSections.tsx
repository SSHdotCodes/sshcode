import { useActiveClock } from "../../lib/useCoarseNow";
import { useIsFocused, useNavigation } from "@react-navigation/native";
import { failedRunContinuation, NEEDS_YOU_CONTINUE_TEXT } from "@t3tools/client-runtime/needsYou";
import {
  overviewJob,
  overviewMinute,
  overviewReportAt,
  overviewWorkInput,
  OVERVIEW_FINISHED_LIMIT,
  type OverviewScopedRow,
  type OverviewScopedStuckRow,
} from "@t3tools/client-runtime/overview-digest";
import { AuthOrchestrationReadScope, type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import { privacyLabel } from "@t3tools/client-runtime/privacy";
import { type ReactNode, useCallback, useState } from "react";
import { Pressable, View } from "react-native";

import { useServerConfigs } from "../../state/entities";
import { usePrivacyMode } from "../../state/use-privacy-mode";
import { useEnvironmentScope } from "../../state/session";
import { useEnvironmentDisplayLabel } from "../../state/environment-labels";
import { useEnvironmentQuery } from "../../state/query";
import { sendOnce, sentMessageIds } from "../../state/sendOnce";
import { serverEnvironment } from "../../state/server";
import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { cn } from "../../lib/cn";
import { isSecondTap } from "../../lib/secondTap";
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

/**
 * Centres a mark on the first line of the text beside it at every text size: a blank
 * line of that text sets the slot's height. Every title then starts at one edge.
 */
export function OverviewFirstLine(props: {
  readonly lineClassName: string;
  readonly className?: string;
  readonly children: ReactNode;
}) {
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className={cn("self-start", props.className)}
    >
      <Text className={props.lineClassName}> </Text>
      <View className="absolute inset-0 items-center justify-center">{props.children}</View>
    </View>
  );
}

const MARK_TONES = {
  act: "bg-warning-foreground",
  working: "bg-adaptive-blue-600-400",
  finished: "bg-adaptive-emerald-600-400",
  stopped: "bg-danger-foreground",
} as const;

/** A row's state in a fixed slot on its first line. Amber is only for what the owner must act on. */
export function OverviewStateMark(props: {
  readonly tone: keyof typeof MARK_TONES;
  readonly lineClassName: string;
  readonly children?: ReactNode;
}) {
  return (
    <OverviewFirstLine lineClassName={props.lineClassName} className="w-3.5">
      {props.children ?? <View className={cn("size-2 rounded-full", MARK_TONES[props.tone])} />}
    </OverviewFirstLine>
  );
}

export function OverviewDigestSection({
  title,
  embedded,
  rows,
  now,
  since,
  opened,
  namesComputers,
}: {
  readonly embedded?: boolean;
  readonly title: "Recently finished" | "In progress";
  readonly rows: ReadonlyArray<OverviewScopedRow | OverviewScopedStuckRow>;
  readonly now: number;
  readonly since: number | null;
  readonly opened: number;
  readonly namesComputers: boolean;
}) {
  const [showAll, setShowAll] = useState(false);
  const hidden = usePrivacyMode();
  if (!rows.length) return null;
  const limited = rows.length > OVERVIEW_FINISHED_LIMIT && !showAll;
  return (
    <View className="gap-1">
      <Text accessibilityRole="header" className="text-sm font-t3-semibold text-foreground-muted">
        {title}
      </Text>
      <View>
        {(limited ? rows.slice(0, OVERVIEW_FINISHED_LIMIT) : rows).map((row, index) => {
          const key = row.environmentId + ":" + row.shell.id;
          if (!hidden && "kind" in row && row.kind === "no-progress")
            return (
              <OverviewStuckChat
                key={key}
                row={row}
                embedded={embedded}
                first={index === 0}
                namesComputers={namesComputers}
              />
            );
          return (
            <OverviewJob
              key={key}
              row={row}
              first={index === 0}
              working={title === "In progress"}
              embedded={!!embedded}
              now={now}
              since={since}
              opened={opened}
              namesComputers={namesComputers}
              readHistory={index < OVERVIEW_FINISHED_LIMIT}
            />
          );
        })}
      </View>
      {limited ? (
        <Pressable
          accessibilityRole="button"
          onPress={() => setShowAll(true)}
          className="min-h-11 justify-center self-start px-2 active:opacity-60"
        >
          <Text className="text-sm font-t3-semibold text-foreground">Show all {rows.length}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function OverviewJob({
  row,
  first,
  working,
  embedded,
  now,
  since,
  opened,
  namesComputers,
  readHistory,
}: {
  row: OverviewScopedRow;
  first: boolean;
  working: boolean;
  embedded: boolean;
  now: number;
  since: number | null;
  opened: number;
  namesComputers: boolean;
  readHistory: boolean;
}) {
  const open = useOpenOverviewChat(embedded);
  const [expanded, setExpanded] = useState(false);
  const { shell, environmentId } = row;
  const configs = useServerConfigs();
  const hidden = usePrivacyMode();
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const input =
    !hidden &&
    canRead &&
    (readHistory || expanded) &&
    configs.get(environmentId)?.environment.capabilities.threadCatchUp
      ? overviewWorkInput(shell, opened)
      : null;
  const { data } = useEnvironmentQuery(
    input ? serverEnvironment.threadCatchUp({ environmentId, input }) : null,
  );
  const label = useEnvironmentDisplayLabel(environmentId);
  const machine = namesComputers ? label : null;
  const title = privacyLabel(hidden, "Chat", shell.id, shell.title);
  const reportedAt = overviewReportAt(row, input ? (data ?? undefined) : undefined);
  const focused = useIsFocused();
  const project = useCallback(
    (ms: number) => overviewMinute(ms, row.at, reportedAt),
    [row.at, reportedAt],
  );
  const minute = useActiveClock(focused && working, 1_000, project);
  const job = overviewJob(
    row,
    working,
    Math.max(now, opened, working ? minute : 0),
    since,
    hidden,
    machine,
    input ? (data ?? undefined) : undefined,
  );
  // Where it runs and when it last spoke; a row with neither keeps no empty line.
  const footer = job.source !== "" || job.expandable;
  return (
    <View className={cn("pt-3", !first && "border-t border-border-subtle", !footer && "pb-3")}>
      <Pressable
        accessibilityRole="button"
        accessibilityHint="Opens chat"
        onPress={() => open(environmentId, shell.id)}
        className="gap-1.5 active:opacity-60"
      >
        <View className="flex-row items-baseline gap-2">
          <OverviewStateMark tone={working ? "working" : "finished"} lineClassName="text-base" />
          <Text
            numberOfLines={2}
            className="min-w-0 flex-1 text-base font-t3-semibold text-foreground"
          >
            {title}
          </Text>
          <Text className="text-xs tabular-nums text-foreground-muted">{job.time}</Text>
          <OverviewFirstLine lineClassName="text-base" className="w-3">
            <SymbolView
              name="chevron.right"
              size={12}
              tintColorClassName="accent-chevron"
              type="monochrome"
            />
          </OverviewFirstLine>
        </View>
        {job.latest ? (
          <Text className="pl-5.5 text-sm leading-normal text-foreground">
            {expanded ? job.latest.text : job.excerpt}
          </Text>
        ) : null}
        {job.current ? (
          <Text
            numberOfLines={expanded ? undefined : 2}
            className="pl-5.5 text-sm font-t3-medium text-adaptive-blue-600-400"
          >
            {job.current}
          </Text>
        ) : null}
      </Pressable>
      {footer ? (
        <View className="flex-row items-center gap-1.5 pl-5.5">
          <Text numberOfLines={2} className="min-w-0 flex-1 py-3 text-xs text-foreground-muted">
            {job.source}
          </Text>
          {job.expandable ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={"Updates for " + title}
              accessibilityState={{ expanded }}
              onPress={() => setExpanded(!expanded)}
              className="min-h-11 flex-row items-center gap-1.5 pl-2 active:opacity-60"
            >
              <Text className="text-xs font-t3-medium text-foreground">
                {expanded ? "Less" : job.earlier.length ? "History" : "More"}
              </Text>
              <SymbolView
                name={expanded ? "chevron.up" : "chevron.down"}
                size={10}
                tintColorClassName="accent-icon"
                type="monochrome"
              />
            </Pressable>
          ) : null}
        </View>
      ) : null}
      {expanded && job.earlier.length ? (
        <View className="ml-5.5 gap-3 border-t border-border-subtle py-3">
          {job.earlier.map((item) => (
            <View key={String(item.at) + item.text} className="gap-1">
              <Text className="text-xs tabular-nums text-foreground-muted">{item.when}</Text>
              <Text className="text-sm leading-normal text-foreground">{item.text}</Text>
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
}

export function OverviewStuckChat({
  row,
  embedded,
  first,
  namesComputers,
}: {
  readonly embedded?: boolean;
  readonly row: OverviewScopedStuckRow;
  readonly first: boolean;
  readonly namesComputers: boolean;
}) {
  const open = useOpenOverviewChat(embedded);
  const label = useEnvironmentDisplayLabel(row.environmentId);
  const stop = useAtomCommand(threadEnvironment.interruptTurn);
  const start = useAtomCommand(threadEnvironment.startTurn);
  const [busy, setBusy] = useState(false);
  const { shell, environmentId, kind } = row;
  const change = async () => {
    if (isSecondTap() || busy) return;
    setBusy(true);
    try {
      if (kind === "no-progress" && shell.activeRunId !== null) {
        await stop({ environmentId, input: { threadId: shell.id, runId: shell.activeRunId } });
      } else if (kind === "failed") {
        await sendOnce(["continue", environmentId, shell.id, shell.latestRunId], (id) => {
          const { commandId, messageId } = sentMessageIds(id);
          return start({
            environmentId,
            input: {
              commandId,
              threadId: shell.id,
              ...failedRunContinuation(shell),
              message: {
                messageId,
                role: "user",
                text: NEEDS_YOU_CONTINUE_TEXT,
                attachments: [],
              },
              runtimeMode: shell.runtimeMode,
              interactionMode: shell.interactionMode,
              dispatchMode: "start",
            },
          });
        });
      }
    } finally {
      setBusy(false);
    }
  };
  return (
    <View className={cn("gap-2.5 py-4", !first && "border-t border-border-subtle")}>
      <View className="flex-row gap-2">
        <OverviewStateMark
          tone={kind === "failed" ? "stopped" : kind === "no-progress" ? "working" : "act"}
          lineClassName="text-sm"
        />
        <View className="min-w-0 flex-1 gap-0.5">
          <Text className="text-sm font-t3-semibold text-foreground">
            {shell.title}
            {namesComputers && label ? (
              <Text className="font-sans text-xs text-foreground-muted">{`  ${label}`}</Text>
            ) : null}
          </Text>
          <Text
            className="text-sm text-foreground-muted"
            numberOfLines={kind === "failed" ? 1 : undefined}
          >
            {row.detail}
          </Text>
        </View>
      </View>
      <View className="flex-row flex-wrap gap-2 pl-5.5">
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
