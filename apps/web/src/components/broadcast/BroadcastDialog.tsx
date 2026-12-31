import { useAtomValue } from "@effect/atom-react";
import {
  BROADCAST_UNFOLDED_UP_TO,
  broadcastListRows,
  broadcastSharedLabel,
  broadcastStanding,
  broadcastTeamWords,
  broadcastWords,
  createBroadcast,
  isBroadcastTicked,
  NO_BROADCAST_CHOICES,
  tickEveryone,
  tickRecipient,
  tickSelected,
  tickTeam,
  type BroadcastChoices,
  type BroadcastListRow,
  type BroadcastRecipient,
  type BroadcastResult,
  type BroadcastRow,
  type BroadcastTarget,
  type BroadcastTeam,
} from "@t3tools/client-runtime/broadcast";
import { parseThreadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentId, ServerProvider } from "@t3tools/contracts";
import { ChevronRightIcon } from "lucide-react";
import { memo, useCallback, useMemo, useRef, useState, type KeyboardEvent } from "react";

import { usePrivacyLabel, usePrivacyMode } from "../../hooks/usePrivacyMode";
import { cn, randomUUID } from "../../lib/utils";
import {
  broadcastDraft,
  closeBroadcast,
  createBroadcastRowsAtom,
  runBroadcast,
  setBroadcastDraft,
  useBroadcastRequest,
} from "../../state/broadcast";
import { readThreadShell, useServerConfigs } from "../../state/entities";
import { useEnvironmentIdentities } from "../../state/environments";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { ThreadRelationshipIcon } from "../chat/ThreadRelationshipIcon";
import { WindowedRows } from "../chat/WindowedRows";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { ListState } from "../ui/list-state";
import { Textarea } from "../ui/textarea";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { StashedPromptMenu } from "./StashedPromptMenu";
import { Spinner } from "../ui/spinner";

const ROW_HEIGHT = 36;
const FAILED_ROW_HEIGHT = 48;
const LIST_CLASS = "-mx-2 max-h-[min(22.5rem,45dvh)]";

const listRowKey = (row: BroadcastListRow) => row.key;

type RowNames = {
  readonly providerOf: (
    target: Pick<BroadcastTarget, "environmentId" | "providerInstanceId">,
  ) => ServerProvider | undefined;
  readonly titleOf: (target: Pick<BroadcastTarget, "threadId" | "title">) => string;
  /** Named only while the list covers more than one computer. */
  readonly computerOf: (environmentId: EnvironmentId) => string | null;
  readonly sharedOf: (recipient: Pick<BroadcastRecipient, "sharedWith">) => string | null;
};

const INDENT = { 0: "ps-2", 1: "ps-8.5", 2: "ps-15" } as const;
const STATE_CLASS = {
  working: "text-info-foreground/80",
  waiting: "text-muted-foreground",
  "needs-you": "text-warning-foreground",
} as const;

const ChatRow = memo(function ChatRow(
  props: {
    readonly row: BroadcastRow;
    /** Stands in for the state of one that can no longer be sent to. */
    readonly finishedLabel: string;
    readonly depth: 0 | 2;
    readonly ticked: boolean;
    readonly disabled: boolean;
    readonly tabStop: boolean;
    readonly onTick: (key: string, ticked: boolean) => void;
  } & RowNames,
) {
  const { recipient, finished } = props.row;
  const provider = props.providerOf(recipient);
  const computer = props.computerOf(recipient.environmentId);
  const shared = props.sharedOf(recipient);
  return (
    <li data-broadcast-row={recipient.key}>
      <label
        className={cn(
          "flex h-9 items-center gap-2.5 rounded-lg pe-2 text-sm",
          INDENT[props.depth],
          finished ? "opacity-60" : "cursor-pointer hover:bg-accent/50",
        )}
      >
        <Checkbox
          checked={props.ticked}
          disabled={finished || props.disabled}
          tabIndex={props.tabStop ? 0 : -1}
          onCheckedChange={(ticked) => props.onTick(recipient.key, ticked)}
        />
        <ThreadRelationshipIcon
          model={recipient.model}
          driver={provider?.driver}
          provider={provider}
          status={!finished && recipient.state === "working" ? "running" : null}
          needsYou={!finished && recipient.state === "needs-you"}
        />
        <span className="min-w-0 flex-1 truncate">{props.titleOf(recipient)}</span>
        {shared === null ? null : (
          <span className="max-w-40 shrink-0 truncate text-xs text-muted-foreground">{shared}</span>
        )}
        {computer === null ? null : (
          <span className="max-w-28 shrink-0 truncate text-xs text-muted-foreground">
            {computer}
          </span>
        )}
        <span
          className={cn(
            "max-w-1/2 shrink-0 truncate text-xs",
            finished ? "text-muted-foreground" : STATE_CLASS[recipient.state],
          )}
        >
          {finished ? props.finishedLabel : recipient.stateLabel}
        </span>
      </label>
    </li>
  );
});

const TeamRow = memo(function TeamRow(props: {
  readonly rowKey: string;
  readonly team: BroadcastTeam;
  /** Stands in for a lead that is not one to send to. */
  readonly leadTitle: string | null;
  readonly choices: BroadcastChoices;
  readonly open: boolean;
  readonly disabled: boolean;
  readonly tabStop: boolean;
  readonly onTick: (team: BroadcastTeam, ticked: boolean) => void;
  readonly onToggle: (leadKey: string) => void;
}) {
  const { team } = props;
  const { active, ticked, name, tickedLabel, needsYouLabel } = broadcastTeamWords(
    team,
    props.choices,
  );
  return (
    <li
      data-broadcast-row={props.rowKey}
      className={cn(
        "flex h-9 items-center gap-2.5 rounded-lg pe-2 text-sm hover:bg-accent/50",
        INDENT[team.lead === null ? 0 : 1],
      )}
    >
      <Checkbox
        aria-label={props.leadTitle === null ? name : `${name} of ${props.leadTitle}`}
        checked={active > 0 && ticked === active}
        indeterminate={ticked > 0 && ticked < active}
        disabled={active === 0 || props.disabled}
        tabIndex={props.tabStop ? 0 : -1}
        onCheckedChange={() => props.onTick(team, ticked < active)}
      />
      <button
        type="button"
        aria-expanded={props.open}
        tabIndex={props.tabStop ? 0 : -1}
        className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        onClick={() => props.onToggle(team.leadKey)}
      >
        <ChevronRightIcon
          aria-hidden
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
            props.open && "rotate-90",
          )}
        />
        {team.lead !== null || props.leadTitle === null ? null : (
          <span className="min-w-0 truncate">{props.leadTitle}</span>
        )}
        <span className="shrink-0 text-muted-foreground tabular-nums">{name}</span>
        {tickedLabel === null ? null : (
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{tickedLabel}</span>
        )}
        {needsYouLabel === null ? null : (
          <span className="ms-auto shrink-0 text-xs text-warning-foreground tabular-nums">
            {needsYouLabel}
          </span>
        )}
      </button>
    </li>
  );
});

/** Who may not have got it, and why. */
function FailedRows({
  failed,
  providerOf,
  titleOf,
}: Pick<RowNames, "providerOf" | "titleOf"> & Pick<BroadcastResult, "failed">) {
  return (
    <WindowedRows
      label="Not sent to"
      rows={failed}
      rowKey={({ target }) => target.key}
      rowHeight={FAILED_ROW_HEIGHT}
      className={LIST_CLASS}
    >
      {({ target, reason }) => {
        const provider = providerOf(target);
        return (
          <li className="flex h-12 items-center gap-2.5 px-2 text-sm">
            <ThreadRelationshipIcon
              model={target.model}
              driver={provider?.driver}
              provider={provider}
              status="failed"
            />
            <span className="min-w-0 flex-1">
              <span className="block truncate">{titleOf(target)}</span>
              <Tooltip>
                <TooltipTrigger
                  render={<span className="block truncate text-xs text-destructive-foreground" />}
                >
                  {reason}
                </TooltipTrigger>
                <TooltipPopup>{reason}</TooltipPopup>
              </Tooltip>
            </span>
          </li>
        );
      }}
    </WindowedRows>
  );
}

/** One message to every working or waiting agent, to one lead's subagents, or to selected chats. */
export function BroadcastDialog() {
  const request = useBroadcastRequest((state) => state.request);
  const [lead] = useState(() => request?.lead ?? null);
  const [chats] = useState(() => request?.chats);
  const [rowsAtom] = useState(() => createBroadcastRowsAtom(lead, chats));
  const rows = useAtomValue(rowsAtom);
  const [text, setText] = useState(() => broadcastDraft(lead, chats));
  const [choices, setChoices] = useState(() =>
    chats === undefined ? NO_BROADCAST_CHOICES : tickSelected(rows),
  );
  const textRef = useRef<HTMLTextAreaElement>(null);
  const [foldsAt] = useState(() => (rows.length > BROADCAST_UNFOLDED_UP_TO ? "closed" : "open"));
  const [flipped, setFlipped] = useState<ReadonlySet<string>>(() => new Set());
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const sendRef = useRef<HTMLButtonElement>(null);
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const privateMode = usePrivacyMode();
  const privateLabel = usePrivacyLabel();
  const configs = useServerConfigs();
  const identities = useEnvironmentIdentities();

  const providerOf = useCallback<RowNames["providerOf"]>(
    ({ environmentId, providerInstanceId }) =>
      configs
        .get(environmentId)
        ?.providers.find((provider) => provider.instanceId === providerInstanceId),
    [configs],
  );
  const titleOf = useCallback<RowNames["titleOf"]>(
    ({ threadId, title }) => privateLabel("Chat", threadId, title),
    [privateLabel],
  );
  const manyComputers = useMemo(
    () => new Set(rows.map((row) => row.recipient.environmentId)).size > 1,
    [rows],
  );
  const computerOf = useCallback<RowNames["computerOf"]>(
    (environmentId) => {
      const label = manyComputers
        ? identities.find((entry) => entry.environmentId === environmentId)?.label
        : undefined;
      return label === undefined ? null : privateLabel("Computer", environmentId, label);
    },
    [identities, manyComputers, privateLabel],
  );

  const sharedOf = useCallback<RowNames["sharedOf"]>(
    ({ sharedWith }) =>
      sharedWith === null ? null : broadcastSharedLabel(privateMode ? null : sharedWith),
    [privateMode],
  );

  const isOpen = (leadKey: string) => (foldsAt === "open") !== flipped.has(leadKey);
  const oneTeam = lead !== null;
  const words = broadcastWords(oneTeam, chats);
  const listRows = broadcastListRows(rows, oneTeam, isOpen);

  const run = request?.run ?? null;
  const result = run?.result ?? null;
  const { active, ticked, sending, canSend, count, summary, sendLabel } = broadcastStanding({
    rows,
    choices,
    oneTeam,
    selected: chats !== undefined,
    text,
    run,
  });

  const write = (next: string) => {
    setText(next);
    setBroadcastDraft(lead, next, chats);
  };

  const send = () => {
    if (!canSend) return;
    // What had the focus is about to be locked or gone. From here Enter tries again.
    sendRef.current?.focus();
    const broadcast =
      run?.broadcast ??
      createBroadcast({
        text,
        targets: ticked.map((row) => row.recipient),
        wakesIdle: chats !== undefined,
        newId: randomUUID,
        readThread: readThreadShell,
        send: startTurn,
      });
    void runBroadcast(broadcast, titleOf);
  };

  const tickOne = useCallback(
    (key: string, next: boolean) => setChoices((current) => tickRecipient(current, key, next)),
    [],
  );
  const tickSubagents = useCallback(
    (team: BroadcastTeam, next: boolean) => setChoices((current) => tickTeam(current, team, next)),
    [],
  );
  const toggleFold = useCallback(
    (leadKey: string) =>
      setFlipped((current) => {
        const next = new Set(current);
        if (!next.delete(leadKey)) next.add(leadKey);
        return next;
      }),
    [],
  );

  // One tab stop for the whole list; the arrows walk its rows and fold a team.
  const tabStopKey = listRows.some((row) => row.key === focusedKey)
    ? focusedKey
    : (listRows[0]?.key ?? null);
  const onListKeyDown = (event: KeyboardEvent) => {
    const index = listRows.findIndex((row) => row.key === tabStopKey);
    const row = listRows[index];
    if (row === undefined) return;
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      if (row.kind !== "team" || isOpen(row.team.leadKey) === (event.key === "ArrowRight")) return;
      event.preventDefault();
      toggleFold(row.team.leadKey);
      return;
    }
    const next =
      event.key === "ArrowDown"
        ? listRows[index + 1]
        : event.key === "ArrowUp"
          ? listRows[index - 1]
          : undefined;
    if (next === undefined) return;
    event.preventDefault();
    [...(listRef.current?.querySelectorAll<HTMLElement>("[data-broadcast-row]") ?? [])]
      .find((element) => element.dataset["broadcastRow"] === next.key)
      ?.querySelector<HTMLElement>("[role=checkbox]")
      ?.focus();
  };

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : closeBroadcast())}>
      <DialogPopup
        onKeyDown={(event) => {
          if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
          event.preventDefault();
          send();
        }}
      >
        <DialogHeader>
          <DialogTitle>{words.title}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col items-start gap-1">
            <Textarea
              ref={textRef}
              autoFocus
              rows={3}
              aria-label="Message"
              placeholder={words.placeholder}
              value={run?.broadcast.text ?? text}
              // Those who have it got these words, so the rest get the same.
              readOnly={run !== null}
              onChange={(event) => write(event.currentTarget.value)}
            />
            {run === null ? (
              <StashedPromptMenu
                textRef={textRef}
                onPick={(prompt) =>
                  write(text.trim() === "" ? prompt : `${text.trimEnd()}\n\n${prompt}`)
                }
              />
            ) : null}
          </div>
          {result !== null ? (
            <FailedRows failed={result.failed} providerOf={providerOf} titleOf={titleOf} />
          ) : rows.length === 0 ? (
            <ListState size="compact" title={words.empty} />
          ) : (
            <div>
              <div className="mb-1 flex h-7 items-center gap-1 text-xs text-muted-foreground">
                <span className="me-auto tabular-nums">{count}</span>
                {(["All", "None"] as const).map((label) => (
                  <Button
                    key={label}
                    size="xs"
                    variant="ghost-muted"
                    disabled={sending || active.length === 0}
                    onClick={() => setChoices(tickEveryone(label === "All"))}
                  >
                    {label}
                  </Button>
                ))}
              </div>
              <div
                ref={listRef}
                onKeyDown={onListKeyDown}
                onFocus={(event) => {
                  const row = event.target.closest<HTMLElement>("[data-broadcast-row]");
                  if (row) setFocusedKey(row.dataset["broadcastRow"] ?? null);
                }}
              >
                <WindowedRows
                  label="Recipients"
                  rows={listRows}
                  rowKey={listRowKey}
                  rowHeight={ROW_HEIGHT}
                  className={LIST_CLASS}
                >
                  {(row) =>
                    row.kind === "chat" ? (
                      <ChatRow
                        row={row.row}
                        finishedLabel={words.finished}
                        depth={row.depth}
                        ticked={isBroadcastTicked(row.row, choices)}
                        disabled={sending}
                        tabStop={row.key === tabStopKey}
                        onTick={tickOne}
                        providerOf={providerOf}
                        titleOf={titleOf}
                        computerOf={computerOf}
                        sharedOf={sharedOf}
                      />
                    ) : (
                      <TeamRow
                        rowKey={row.key}
                        team={row.team}
                        leadTitle={
                          row.team.leadTitle === null
                            ? null
                            : titleOf({
                                threadId: parseThreadKey(row.team.leadKey).threadId,
                                title: row.team.leadTitle,
                              })
                        }
                        choices={choices}
                        open={isOpen(row.team.leadKey)}
                        disabled={sending}
                        tabStop={row.key === tabStopKey}
                        onTick={tickSubagents}
                        onToggle={toggleFold}
                      />
                    )
                  }
                </WindowedRows>
              </div>
            </div>
          )}
        </DialogPanel>
        {rows.length === 0 && result === null ? null : (
          <p
            className="px-6 pb-4 text-xs text-muted-foreground tabular-nums"
            data-broadcast-summary
          >
            {summary}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={closeBroadcast}>
            {run === null ? "Cancel" : "Close"}
          </Button>
          <Button
            ref={sendRef}
            // Disabled for real, it would drop the focus out of the dialog.
            disabled={!sending && !canSend}
            aria-disabled={sending}
            aria-keyshortcuts="Meta+Enter Control+Enter"
            onClick={send}
          >
            {sending ? <Spinner aria-hidden /> : null}
            {sendLabel}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
