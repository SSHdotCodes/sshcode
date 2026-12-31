import { usePrivacyMode } from "../../state/use-privacy-mode";
import { overviewAttention } from "@t3tools/client-runtime/overview-digest";
import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import {
  buildNeedsYouRows,
  NEEDS_YOU_CONTINUE_TEXT,
  needsYouAnswers,
  needsYouButtons,
  needsYouDetailText,
  needsYouLinkCommand,
  needsYouOpensFromRow,
  needsYouPictures,
  needsYouPlanThreadIds,
  needsYouRefreshKey,
  needsYouResetLabel,
  needsYouContinuation,
  waitedLabel,
  withoutResolved,
  type NeedsYouAction,
  type NeedsYouEnvironment,
  type NeedsYouPictures,
  type NeedsYouRow,
} from "@t3tools/client-runtime/needsYou";
import { supportsRemoteThreadLinks } from "@t3tools/client-runtime/thread-links";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  CommandId,
  ThreadId,
  type EnvironmentId,
  type NeedsYouItem,
  type OutsideAgentSignIn,
  type ScheduledTask,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Haptics from "expo-haptics";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, useWindowDimensions, View } from "react-native";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { ProviderIcon } from "../../components/ProviderIcon";
import { cn } from "../../lib/cn";
import { isSecondTap } from "../../lib/secondTap";
import { uuidv4 } from "../../lib/uuid";
import { useServerConfigs, useThreadShells } from "../../state/entities";
import { notifyClosedRequest } from "../../state/closed-request-notice";
import { useEnvironmentDisplayLabel } from "../../state/environment-labels";
import { useEnvironmentQuery } from "../../state/query";
import { runScheduleOnce, sendOnce, sentMessageIds } from "../../state/sendOnce";
import { serverEnvironment } from "../../state/server";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useWorkspaceState } from "../../state/workspace";
import { OutsideAgentSheet } from "../outsideAgents/OutsideAgentPromptHost";
import { QuestionImageThumbnail, useQuestionImageGallery } from "../threads/QuestionImageTiles";
import { RequestActionButton } from "../threads/RequestActionButton";
import { OverviewStateMark } from "./OverviewDigestSections";
import { needsYouLeadTitle, overviewNamesComputers, withoutRepeatedRequests } from "./overviewRows";

type EnvironmentSources = Pick<
  NeedsYouEnvironment,
  "items" | "scheduledTasks" | "outsideAgentSignIns"
> & { readonly ready: boolean };

const NO_TASKS: ReadonlyArray<ScheduledTask> = [];
const NO_SIGN_INS: ReadonlyArray<OutsideAgentSignIn> = [];
const NO_PROVIDERS: ReadonlyArray<ServerProvider> = [];
const EMPTY_SHELLS: ReadonlyArray<EnvironmentThreadShell> = [];
const COMMAND_OPTIONS = { reportFailure: false, reportDefect: false } as const;

/** Reads what one environment's server knows and reports it up; renders nothing. */
function NeedsYouSource(props: {
  readonly environmentId: EnvironmentId;
  readonly shells: ReadonlyArray<EnvironmentThreadShell>;
  readonly onChange: (environmentId: EnvironmentId, sources: EnvironmentSources) => void;
}) {
  const { environmentId, shells, onChange } = props;
  const planKey = needsYouPlanThreadIds(shells).join(",");
  const atom = useMemo(
    () =>
      serverEnvironment.needsYou({
        environmentId,
        input:
          planKey === ""
            ? {}
            : { planThreadIds: planKey.split(",").map((id) => ThreadId.make(id)) },
      }),
    [environmentId, planKey],
  );
  const query = useEnvironmentQuery(atom);
  const refreshKey = needsYouRefreshKey(shells);
  // The chat list may still hold an answer from before Overview opened; that one is asked again.
  const answeredBefore = query.isSuccess || query.error !== null;
  const lastRefreshKey = useRef(answeredBefore ? null : refreshKey);
  const { refresh } = query;
  useEffect(() => {
    if (lastRefreshKey.current === refreshKey) return;
    lastRefreshKey.current = refreshKey;
    refresh();
  }, [refresh, refreshKey]);
  const tasksResult = useAtomValue(
    serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
  );
  const scheduledTasks = Option.getOrNull(AsyncResult.value(tasksResult))?.tasks ?? NO_TASKS;
  const allowed = useAtomValue(
    serverEnvironment.outsideAgentsCommand.permissionAtom(environmentId),
  );
  const outside = useEnvironmentQuery(
    allowed ? serverEnvironment.outsideAgentsState({ environmentId, input: {} }) : null,
  );
  const outsideAgentSignIns = outside.data?.enabled ? outside.data.pending : NO_SIGN_INS;
  // A server that predates the list fails the request; the rest still shows.
  const items: ReadonlyArray<NeedsYouItem> | null = query.data?.items ?? null;
  const ready = query.isSuccess || query.error !== null;
  useEffect(() => {
    onChange(environmentId, { items, scheduledTasks, outsideAgentSignIns, ready });
  }, [environmentId, items, onChange, outsideAgentSignIns, ready, scheduledTasks]);
  return null;
}

/** Re-renders once a minute so time labels stay true without repainting continuously. */
export function useMinuteClock(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

function actionFailure(result: AtomCommandResult<unknown, unknown>): string | null {
  if (result._tag === "Success") return null;
  const fallback = "That didn't go through. Try again.";
  if (isAtomCommandInterrupted(result)) return fallback;
  const cause = squashAtomCommandFailure(result);
  return cause instanceof Error && cause.message.trim() ? cause.message : fallback;
}

/**
 * Overview's list of everything that waits on the person, across every
 * connected machine, with buttons that resolve each one in place.
 */
export function NeedsYouList(props: {
  readonly embedded?: boolean;
  readonly onRowsChange: (rows: ReadonlyArray<NeedsYouRow>, ready: boolean) => void;
  readonly children?: ReactNode;
  readonly checks?: ReadonlyArray<ReactNode>;
  readonly stuckRows: ReadonlyArray<ReactNode>;
  /** The home's quick view shows a few rows and leaves the rest to Overview. */
  readonly limit?: number;
  readonly onMore?: () => void;
  /** Two-line details, for the home's quick view. */
  readonly compact?: boolean;
  /** Overview decides once for all its sections; alone, the list decides from its own rows. */
  readonly namesComputers?: boolean;
}) {
  const navigation = useNavigation();
  const { environments } = useWorkspaceState();
  const environmentIds = useMemo(
    () =>
      environments
        .filter((environment) => environment.connectionState === "connected")
        .map((environment) => environment.environmentId),
    [environments],
  );
  const shells = useThreadShells();
  const configs = useServerConfigs();
  const now = useMinuteClock();
  const [sources, setSources] = useState<ReadonlyMap<EnvironmentId, EnvironmentSources>>(
    () => new Map(),
  );
  const onSourceChange = useCallback((environmentId: EnvironmentId, next: EnvironmentSources) => {
    setSources((current) => {
      const previous = current.get(environmentId);
      if (
        previous?.items === next.items &&
        previous.ready === next.ready &&
        previous.scheduledTasks === next.scheduledTasks &&
        previous.outsideAgentSignIns === next.outsideAgentSignIns
      )
        return current;
      return new Map(current).set(environmentId, next);
    });
  }, []);
  const shellsByEnvironment = useMemo(() => {
    const grouped = new Map<EnvironmentId, EnvironmentThreadShell[]>();
    for (const shell of shells) {
      const list = grouped.get(shell.environmentId);
      if (list) list.push(shell);
      else grouped.set(shell.environmentId, [shell]);
    }
    return grouped;
  }, [shells]);
  const [resolved, setResolved] = useState<ReadonlySet<string>>(() => new Set());
  const [errors, setErrors] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set());
  const [reviewing, setReviewing] = useState<EnvironmentId | null>(null);

  const rows = useMemo(
    () =>
      withoutResolved(
        buildNeedsYouRows(
          environmentIds.map((environmentId) => {
            const source = sources.get(environmentId);
            return {
              environmentId,
              includePausedLinks: true,
              includeRemoteLinks: supportsRemoteThreadLinks(
                configs.get(environmentId)?.environment.capabilities ?? {},
              ),
              shells: shellsByEnvironment.get(environmentId) ?? EMPTY_SHELLS,
              items: source?.items ?? null,
              providers: configs.get(environmentId)?.providers ?? NO_PROVIDERS,
              scheduledTasks: source?.scheduledTasks ?? NO_TASKS,
              outsideAgentSignIns: source?.outsideAgentSignIns ?? NO_SIGN_INS,
            };
          }),
          now,
        ),
        resolved,
      ),
    [environmentIds, configs, now, resolved, shellsByEnvironment, sources],
  );
  const { onRowsChange } = props;
  const ready = environmentIds.every((id) => sources.get(id)?.ready === true);
  useEffect(() => onRowsChange(rows, ready), [onRowsChange, ready, rows]);

  const respondToApproval = useAtomCommand(threadEnvironment.respondToApproval, COMMAND_OPTIONS);
  const respondToUserInput = useAtomCommand(threadEnvironment.respondToUserInput, COMMAND_OPTIONS);
  const startTurn = useAtomCommand(threadEnvironment.startTurn, COMMAND_OPTIONS);
  const runNow = useAtomCommand(serverEnvironment.runScheduledTaskNow, COMMAND_OPTIONS);
  const changeLink = useAtomCommand(serverEnvironment.threadLinksCommand, COMMAND_OPTIONS);
  const changeRemoteLink = useAtomCommand(serverEnvironment.threadLinksRemote, COMMAND_OPTIONS);

  const openSettings = (screen: "SettingsScheduledTasks" | "SettingsProviderAccounts") => {
    if (!props.embedded && !props.compact) navigation.goBack();
    navigation.navigate("SettingsSheet", {
      screen: "SettingsContent",
      params: { screen, initial: false },
    });
  };
  const open = (row: NeedsYouRow) => {
    if (row.openThreadId !== null) {
      if (!props.embedded && !props.compact) navigation.goBack();
      navigation.navigate("Thread", {
        environmentId: String(row.environmentId),
        threadId: String(row.openThreadId),
      });
    } else if (row.kind === "scheduled-task") {
      openSettings("SettingsScheduledTasks");
    }
  };

  // Row keys carry the request, run or task they are about, so a key never comes back.
  const act = async (row: NeedsYouRow, action: NeedsYouAction) => {
    if (isSecondTap()) return;
    void Haptics.selectionAsync();
    if (action.type === "open") return open(row);
    if (action.type === "sign-in") return openSettings("SettingsProviderAccounts");
    if (action.type === "outside-agent") return setReviewing(row.environmentId);
    const { environmentId, threadId } = row;
    let result: AtomCommandResult<unknown, unknown> | null = null;
    setBusy((current) => new Set(current).add(row.key));
    try {
      const linkInput = needsYouLinkCommand(row, action, CommandId.make(uuidv4()));
      if (linkInput !== null) {
        result = await changeLink({ environmentId, input: linkInput });
      } else if (
        (action.type === "remote-approve" || action.type === "remote-decline") &&
        threadId !== null
      ) {
        result = await changeRemoteLink({
          environmentId,
          input: {
            action: action.type === "remote-approve" ? "approve" : "decline",
            commandId: CommandId.make(uuidv4()),
            threadId,
            linkId: action.linkId,
          },
        });
      } else if (
        (action.type === "remote-deliver-held" || action.type === "remote-discard-held") &&
        threadId !== null
      ) {
        const listed = await changeRemoteLink({
          environmentId,
          input: {
            action: "list-held",
            commandId: CommandId.make(uuidv4()),
            threadId,
            linkId: action.linkId,
          },
        });
        const heldId = listed._tag === "Success" ? listed.value.held?.[0]?.heldId : undefined;
        result =
          heldId === undefined
            ? listed
            : await changeRemoteLink({
                environmentId,
                input: {
                  action: action.type === "remote-deliver-held" ? "deliver-held" : "discard-held",
                  commandId: CommandId.make(uuidv4()),
                  threadId,
                  linkId: action.linkId,
                  heldId,
                },
              });
      } else if (action.type === "approval" && threadId && row.item?.requestId) {
        result = await respondToApproval({
          environmentId,
          input: { threadId, requestId: row.item.requestId, decision: action.decision },
        });
      } else if (action.type === "answer" && threadId && row.item?.requestId) {
        result = await respondToUserInput({
          environmentId,
          input: {
            threadId,
            requestId: row.item.requestId,
            answers: needsYouAnswers(action),
            requireUnarchived: row.shell?.archivedAt === null,
            resendAfterSocketLoss: true,
          },
        });
      } else if ((action.type === "retry" || action.type === "continue") && row.shell) {
        const continuation = needsYouContinuation(row);
        if (continuation === null && action.type === "retry") return open(row);
        const { shell } = row;
        result = await sendOnce(["continue", row.key], (id) => {
          const { commandId, messageId } = sentMessageIds(id);
          return startTurn({
            environmentId,
            input: {
              commandId,
              threadId: shell.id,
              ...continuation,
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
      } else if (action.type === "run-now" && row.scheduledTask) {
        result = await runScheduleOnce(environmentId, row.scheduledTask.id, (input) =>
          runNow({ environmentId, input }),
        );
      }
    } finally {
      setBusy((current) => {
        const next = new Set(current);
        next.delete(row.key);
        return next;
      });
    }
    if (result === null) return;
    if ((action.type === "answer" || action.type === "approval") && notifyClosedRequest(result)) {
      setResolved((current) => new Set(current).add(row.key));
      return;
    }
    const failure = actionFailure(result);
    setErrors((current) => {
      const next = new Map(current);
      if (failure === null) next.delete(row.key);
      else next.set(row.key, failure);
      return next;
    });
    if (failure === null) setResolved((current) => new Set(current).add(row.key));
  };

  const reviewingSignIns =
    reviewing === null ? NO_SIGN_INS : (sources.get(reviewing)?.outsideAgentSignIns ?? NO_SIGN_INS);
  const outsideCommand = useAtomCommand(serverEnvironment.outsideAgentsCommand, COMMAND_OPTIONS);

  const hidden = usePrivacyMode();
  const [showEarlier, setShowEarlier] = useState(false);
  const shown = useMemo(() => withoutRepeatedRequests(rows), [rows]);
  const { current, earlier } = overviewAttention(shown, now);
  const olderCount = earlier.length + props.stuckRows.length;
  const namesComputers = props.namesComputers ?? overviewNamesComputers(environmentIds, rows);
  // The home's quick view keeps its own card; Overview lists flat hairline rows.
  const listClassName = props.compact
    ? "overflow-hidden rounded-[18px] border border-border bg-card-alt"
    : undefined;
  const renderRequest = (row: NeedsYouRow, index: number) => (
    <NeedsYouRowView
      key={row.key}
      row={row}
      now={now}
      first={index === 0}
      namesComputers={namesComputers}
      driver={
        row.providerInstanceId === null
          ? null
          : (configs
              .get(row.environmentId)
              ?.providers.find((provider) => provider.instanceId === row.providerInstanceId)
              ?.driver ?? null)
      }
      error={errors.get(row.key) ?? null}
      busy={busy.has(row.key)}
      compact={props.compact === true}
      onAction={act}
    />
  );

  return (
    <>
      {environmentIds.map((environmentId) => (
        <NeedsYouSource
          key={environmentId}
          environmentId={environmentId}
          shells={shellsByEnvironment.get(environmentId) ?? EMPTY_SHELLS}
          onChange={onSourceChange}
        />
      ))}
      {!hidden && (current.length > 0 || props.checks?.length) ? (
        <View className={props.compact ? "gap-2 px-4 pb-3 pt-1" : "gap-1"}>
          {/* Full colour, unlike the other headings: this is the list the owner acts on. */}
          <Text accessibilityRole="header" className="text-sm font-t3-semibold text-foreground">
            Needs you
          </Text>
          <View className={listClassName}>
            {(props.limit === undefined ? current : current.slice(0, props.limit)).map(
              renderRequest,
            )}
            {props.checks}
            {props.limit !== undefined && current.length > props.limit && props.onMore ? (
              <Pressable
                accessibilityRole="button"
                onPress={props.onMore}
                className={cn(
                  "min-h-11 justify-center border-t border-border active:opacity-60",
                  props.compact && "px-4",
                )}
              >
                <Text className="text-sm text-foreground-muted">
                  {current.length - props.limit} more
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : null}
      {props.children}
      {!hidden && olderCount > 0 && !props.compact ? (
        <View>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: showEarlier }}
            onPress={() => setShowEarlier(!showEarlier)}
            className="min-h-11 flex-row items-center gap-2 active:opacity-60"
          >
            <SymbolView
              name={showEarlier ? "chevron.down" : "chevron.right"}
              size={11}
              tintColorClassName="accent-chevron"
              type="monochrome"
            />
            <Text className="flex-1 text-sm font-t3-medium text-foreground-muted">
              Earlier requests and stops
            </Text>
            <Text className="text-sm tabular-nums text-foreground-muted">{olderCount}</Text>
          </Pressable>
          {showEarlier ? (
            <View className={listClassName}>
              {earlier.map(renderRequest)}
              {props.stuckRows}
            </View>
          ) : null}
        </View>
      ) : null}
      {reviewing !== null && reviewingSignIns.length > 0 ? (
        <OutsideAgentSheet
          pending={reviewingSignIns}
          onLater={() => setReviewing(null)}
          onAnswer={async (input) => {
            const result = await outsideCommand({ environmentId: reviewing, input });
            return result._tag === "Success";
          }}
        />
      ) : null}
    </>
  );
}

function NeedsYouRowView(props: {
  readonly row: NeedsYouRow;
  readonly now: number;
  readonly first: boolean;
  readonly namesComputers: boolean;
  readonly driver: string | null;
  readonly error: string | null;
  readonly busy: boolean;
  readonly compact: boolean;
  readonly onAction: (row: NeedsYouRow, action: NeedsYouAction) => Promise<void> | void;
}) {
  const { row, now, driver, error, busy, onAction } = props;
  // A right-aligned label would squeeze the title into broken words at large text sizes.
  const largeText = useWindowDimensions().fontScale > 1.35;
  const waited = waitedLabel(row.since, now);
  const opens = needsYouOpensFromRow(row);
  const buttons = needsYouButtons(row);
  const pictures = needsYouPictures(row);
  const lead = needsYouLeadTitle(row);
  const label = useEnvironmentDisplayLabel(row.environmentId);
  const machine = props.namesComputers ? label : null;
  const canChangeLink = useAtomValue(
    serverEnvironment.threadLinksCommand.permissionAtom(
      row.kind === "link-paused" ? row.environmentId : null,
    ),
  );
  return (
    <View
      className={cn(
        "gap-2.5",
        props.compact ? "p-4" : "py-4",
        !props.first && "border-t border-border-subtle",
      )}
    >
      {/* The text opens the chat; the answer buttons stay separate so VoiceOver reaches each one. */}
      <Pressable
        disabled={!opens}
        onPress={() => void onAction(row, OPEN_ACTION)}
        accessibilityRole={opens ? "button" : undefined}
        accessibilityHint={opens ? "Opens it" : undefined}
        className="flex-row items-center gap-2 active:opacity-70"
      >
        <View className="min-w-0 flex-1 gap-1">
          {/* Titles wrap instead of truncating, so large text never hides them. The wait sits
              on the title's baseline. */}
          <View className="flex-row items-baseline gap-2">
            <OverviewStateMark tone="act" lineClassName="text-sm">
              {driver ? (
                <ProviderIcon model={row.shell?.modelSelection.model} provider={driver} size={14} />
              ) : undefined}
            </OverviewStateMark>
            <View className="min-w-0 flex-1">
              <Text className="text-sm font-t3-bold text-foreground">
                {row.title}
                {lead ? (
                  <Text className="font-sans text-foreground-muted">{`  ${lead}`}</Text>
                ) : null}
                {machine ? (
                  <Text className="font-sans text-xs text-foreground-muted">{`  ${machine}`}</Text>
                ) : null}
                {largeText ? (
                  <Text className="font-sans text-xs text-foreground-muted">{`  ${waited}`}</Text>
                ) : null}
              </Text>
            </View>
            {largeText ? null : (
              <Text className="shrink-0 text-xs text-foreground-muted">{waited}</Text>
            )}
          </View>
          <Text
            numberOfLines={
              props.compact ? 2 : buttons.some(({ type }) => type === "answer") ? undefined : 6
            }
            className="pl-5.5 text-sm leading-normal text-foreground-secondary"
          >
            {needsYouDetailText(row)}
            {row.resetsAt !== null ? ` · ${needsYouResetLabel(row.resetsAt, now)}` : ""}
          </Text>
          {error ? (
            <Text
              accessibilityRole="alert"
              className="pl-5.5 text-xs leading-normal text-danger-foreground"
            >
              {error}
            </Text>
          ) : null}
        </View>
        {opens ? (
          <SymbolView
            name="chevron.right"
            size={14}
            tintColorClassName="accent-chevron"
            type="monochrome"
          />
        ) : null}
      </Pressable>
      {pictures !== null ? (
        <NeedsYouRowPictures
          row={row}
          pictures={pictures}
          buttons={buttons}
          busy={busy}
          onAction={onAction}
        />
      ) : buttons.length > 0 ? (
        <View className="flex-row flex-wrap gap-2 pl-5.5">
          {buttons.map((action, index) => (
            <View key={`${action.type}:${action.label}`} className="min-w-[30%] flex-grow">
              <NeedsYouRowButton
                row={row}
                action={action}
                primary={index === 0}
                disabled={busy || (row.kind === "link-paused" && !canChangeLink)}
                onAction={onAction}
              />
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
}

function NeedsYouRowButton(props: {
  readonly row: NeedsYouRow;
  readonly action: NeedsYouAction;
  readonly primary: boolean;
  readonly disabled: boolean;
  readonly onAction: (row: NeedsYouRow, action: NeedsYouAction) => Promise<void> | void;
}) {
  const { row, action } = props;
  return (
    <RequestActionButton
      label={action.label}
      tone={props.primary ? "primary" : "secondary"}
      disabled={props.disabled}
      accessibilityHint={action.type === "answer" && action.recommended ? "Recommended" : undefined}
      onPress={() => void props.onAction(row, action)}
    />
  );
}

/**
 * A question row's pictures, small: the question's own above the options, each option's
 * above its answer button, or the first few on their own with "+N" when the row cannot
 * answer in place. Any picture opens the chat card's full-screen viewer.
 */
function NeedsYouRowPictures(props: {
  readonly row: NeedsYouRow;
  readonly pictures: NeedsYouPictures;
  readonly buttons: ReadonlyArray<NeedsYouAction>;
  readonly busy: boolean;
  readonly onAction: (row: NeedsYouRow, action: NeedsYouAction) => Promise<void> | void;
}) {
  const { row, pictures, buttons } = props;
  const viewer = useQuestionImageGallery(row.environmentId, pictures.gallery);
  return (
    <View className="gap-2 pl-5.5">
      {pictures.reference ? (
        <QuestionImageThumbnail
          environmentId={row.environmentId}
          image={pictures.reference}
          onPress={() => viewer.open(pictures.reference!)}
        />
      ) : null}
      {buttons.length > 0 ? (
        <View className="flex-row flex-wrap items-end gap-2">
          {buttons.map((action, index) => {
            const image = action.type === "answer" ? action.image : undefined;
            return (
              <View
                key={`${action.type}:${action.label}`}
                className="min-w-[30%] flex-grow gap-1.5"
              >
                {image ? (
                  <QuestionImageThumbnail
                    environmentId={row.environmentId}
                    image={image}
                    wide
                    onPress={() => viewer.open(image)}
                  />
                ) : null}
                <NeedsYouRowButton
                  row={row}
                  action={action}
                  primary={index === 0}
                  disabled={props.busy}
                  onAction={props.onAction}
                />
              </View>
            );
          })}
        </View>
      ) : null}
      {pictures.options.length > 0 ? (
        <View className="flex-row flex-wrap gap-2">
          {pictures.options.map((image) => (
            <QuestionImageThumbnail
              key={image.attachmentId}
              environmentId={row.environmentId}
              image={image}
              onPress={() => viewer.open(image)}
            />
          ))}
          {pictures.more > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${pictures.more} more pictures`}
              accessibilityHint="Opens the chat"
              onPress={() => void props.onAction(row, OPEN_ACTION)}
              className="h-12 w-[76px] items-center justify-center rounded-lg border-continuous border border-border bg-subtle active:opacity-80"
            >
              <Text className="font-t3-medium text-sm text-foreground-muted">{`+${pictures.more}`}</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
      {viewer.modal}
    </View>
  );
}

const OPEN_ACTION: NeedsYouAction = { type: "open", label: "Open" };
