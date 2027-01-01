import { privacyLabel } from "@t3tools/client-runtime/privacy";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  deriveThreadQueueWorkflowState,
  queueHoldExplanation,
} from "@t3tools/client-runtime/state/thread-workflows";
import { typedMessageText } from "@t3tools/client-runtime/user-message";
import type {
  ChatAttachment as ContractChatAttachment,
  EnvironmentId,
  MessageId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import {
  Clock3Icon,
  CornerUpRightIcon,
  GripVerticalIcon,
  ListOrderedIcon,
  PencilIcon,
  SendIcon,
} from "lucide-react";
import {
  useId,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type Ref,
} from "react";

import { useAssetUrls } from "../../assets/assetUrls";
import { useCommittedRef } from "../../hooks/useCommittedRef";
import { usePrivacyMode } from "../../hooks/usePrivacyMode";
import { useStableCallback } from "../../hooks/useStableCallback";
import { readLocalApi } from "../../localApi";
import { toastCommandFailure } from "../../state/commandFailureToast";
import { threadEnvironment } from "../../state/threads";
import { useThreadProjection } from "../../state/entities";
import { useAtomCommand } from "../../state/use-atom-command";
import { isImageAttachment, type ChatImageAttachment, type ChatMessage } from "../../types";
import { ignoreSecondClick } from "~/lib/secondClick";
import { cn } from "~/lib/utils";
import { ComposerBanner } from "./ComposerBanner";
import { promptWithVisibleLabels } from "./composerPromptHistory";
import { buildExpandedImagePreview, type ExpandedImagePreview } from "./ExpandedImagePreview";
import { MessageCopyButton } from "./MessageCopyButton";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

export interface EditQueuedRunRequest {
  readonly runId: RunId;
  readonly messageId: MessageId;
  readonly text: string;
  readonly attachments: ReadonlyArray<ContractChatAttachment>;
}

const QUEUED_RUN_DRAG_TYPE = "application/x-t3code-queued-run";

export interface QueuedRunsControlHandle {
  steerNext: (repeat: boolean) => boolean;
  editLatest: (repeat: boolean) => boolean;
}

export function QueuedRunsControl({
  ref,
  ...props
}: {
  readonly ref?: Ref<QueuedRunsControlHandle>;
  readonly steerShortcutLabel?: string | null;
  readonly editShortcutLabel?: string | null;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly cwd?: string | undefined;
  readonly optimisticMessages: ReadonlyArray<
    Pick<ChatMessage, "id" | "inputIntent" | "text" | "attachments" | "context"> & {
      readonly acknowledged?: boolean;
    }
  >;
  /** The saved queue entry stays visible while its draft is edited in the composer. */
  readonly editingRunId: RunId | null;
  /** What that entry said when its edit began, or null while the edit is being saved. */
  readonly editingFromText?: string | null;
  readonly onEditQueuedRun: (request: EditQueuedRunRequest) => void;
  readonly onCancelEdit: () => void;
  readonly onImageExpand: (preview: ExpandedImagePreview) => void;
}) {
  const privacy = usePrivacyMode();
  const projection = useThreadProjection(
    scopeThreadRef(props.environmentId, props.threadId),
  )?.projection;
  const reorder = useAtomCommand(threadEnvironment.reorderQueuedRun);
  const promote = useAtomCommand(threadEnvironment.promoteQueuedRun);
  const cancel = useAtomCommand(threadEnvironment.cancelQueuedRun);
  const interrupt = useAtomCommand(threadEnvironment.interruptTurn);
  const resume = useAtomCommand(threadEnvironment.resumeThreadQueue);
  const [expanded, setExpanded] = useState(true);
  const [resuming, setResuming] = useState(false);
  const queueListId = useId();
  const [busyRunId, setBusyRunId] = useState<RunId | null>(null);
  // A run can leave the queue between dragover and drop. Follow the marked row.
  const [dragState, setDragState] = useState<{
    readonly runId: RunId;
    readonly over: RunId | null;
    readonly after: boolean;
  } | null>(null);
  // Drags must start from the grip, not from an accidental text-drag on the
  // row. The grip arms its run id on pointerdown; dragstart verifies it.
  const dragArmedRunIdRef = useRef<RunId | null>(null);
  const workflow = useMemo(
    () => (projection ? deriveThreadQueueWorkflowState(projection) : null),
    [projection],
  );
  const queued = workflow?.queuedRuns ?? [];
  const overIndex = dragState?.over ? queued.findIndex(({ run }) => run.id === dragState.over) : -1;
  const insertIndex = overIndex < 0 ? null : overIndex + (dragState?.after ? 1 : 0);
  const queuedRef = useCommittedRef(queued);
  // A message that started or left on its own needs no notice: the click has nothing left to do.
  const reportRefusal = (
    result: Parameters<typeof toastCommandFailure>[0],
    title: string,
    runId?: RunId,
  ) => {
    if (runId === undefined || queuedRef.current.some(({ run }) => run.id === runId))
      toastCommandFailure(result, title);
  };
  const activeRun = workflow?.activeRun ?? null;
  const canReorder = workflow?.canReorder === true;
  const isHeld = workflow?.isHeld === true;
  const holdExplanation = workflow ? queueHoldExplanation(workflow) : null;
  const queueLabel = isHeld ? "Queue paused" : "Queued";
  const deliveryAction = workflow?.canSendNow
    ? "sendNow"
    : workflow?.canPromoteToSteer
      ? "steer"
      : null;
  const queuedImageAttachmentIds = useMemo(() => {
    const ids: string[] = [];
    for (const { attachments } of workflow?.queuedRuns ?? []) {
      for (const attachment of attachments) {
        if (isImageAttachment(attachment)) ids.push(attachment.id);
      }
    }
    return ids;
  }, [workflow]);
  const queuedImageAttachmentResources = useMemo(
    () =>
      queuedImageAttachmentIds.map((attachmentId) => ({
        _tag: "attachment" as const,
        attachmentId,
      })),
    [queuedImageAttachmentIds],
  );
  const queuedImageAttachmentUrls = useAssetUrls(
    props.environmentId,
    queuedImageAttachmentResources,
  );
  const queuedImageUrlById = useMemo(
    () =>
      new Map(
        queuedImageAttachmentIds.flatMap((attachmentId, index) => {
          const url = queuedImageAttachmentUrls[index];
          return url ? [[attachmentId, url] as const] : [];
        }),
      ),
    [queuedImageAttachmentIds, queuedImageAttachmentUrls],
  );
  // Once the projection holds the message the optimistic copy is stale no
  // matter what happened to its run — keying on still-queued runs alone would
  // resurrect a phantom "pending" row after the run is cancelled or started.
  const acknowledgedMessageIds = useMemo(
    () => new Set((projection?.messages ?? []).map((message) => message.id)),
    [projection],
  );
  const optimisticQueued = props.optimisticMessages.filter(
    (message) => message.inputIntent === "queued_turn" && !acknowledgedMessageIds.has(message.id),
  );
  const pendingById = new Map(optimisticQueued.map((message) => [message.id, message]));
  const items = [
    ...queued.map(({ run, text, attachments, context }, serverIndex) => {
      // A run can stream before its message. Keep the sent text and thumbnails in that row.
      const local = pendingById.get(run.userMessageId);
      pendingById.delete(run.userMessageId);
      return {
        key: run.id,
        runId: run.id,
        messageId: run.userMessageId,
        serverIndex,
        text: typedMessageText(local?.text ?? text, local?.attachments ?? attachments),
        records: local?.context?.records ?? context?.records,
        attachments,
        thumbnails: local
          ? (local.attachments ?? []).filter(isImageAttachment)
          : attachments.filter(isImageAttachment).map<ChatImageAttachment>((attachment) => {
              const previewUrl = queuedImageUrlById.get(attachment.id);
              return {
                ...attachment,
                type: "image",
                ...(previewUrl ? { previewUrl } : {}),
              };
            }),
        steerWhenLive: run.steerWhenLiveRunId === activeRun?.id && workflow?.canSendSteer === true,
        sendNext: run.sendNext === true,
        pending: false,
      };
    }),
    ...Array.from(pendingById.values(), (message) => ({
      key: message.id,
      runId: null,
      messageId: null,
      serverIndex: null,
      text: typedMessageText(message.text, message.attachments),
      records: message.context?.records,
      attachments: [] as ReadonlyArray<ContractChatAttachment>,
      thumbnails: (message.attachments ?? []).filter(isImageAttachment),
      steerWhenLive: false,
      sendNext: false,
      pending: !message.acknowledged,
    })),
  ];

  const move = async (runId: RunId, beforeRunId: RunId | null, toFront = false) => {
    setBusyRunId(runId);
    try {
      const result = await reorder({
        environmentId: props.environmentId,
        input: {
          threadId: props.threadId,
          runId,
          beforeRunId,
          ...(toFront ? { toFront: true } : {}),
        },
      });
      reportRefusal(result, "Could not move the queued message", runId);
    } finally {
      setBusyRunId(null);
    }
  };

  const firstMovable = queued[0]?.run.sendNext ? 1 : 0;
  const showMoveMenu = useStableCallback(async (event: MouseEvent<HTMLElement>, runId: RunId) => {
    const api = readLocalApi();
    if (!api || busyRunId !== null) return;
    event.preventDefault();
    event.stopPropagation();
    const rect = event.currentTarget.getBoundingClientRect();
    const action = await api.contextMenu.show(
      [
        { id: "front", label: "Move to front", disabled: queued[firstMovable]?.run.id === runId },
        { id: "back", label: "Move to back", disabled: queued.at(-1)?.run.id === runId },
      ],
      event.clientX || event.clientY
        ? { x: event.clientX, y: event.clientY }
        : { x: rect.left, y: rect.bottom },
    );
    if (!action) return;
    // A menu can outlive its row. Keep the chosen id, and refresh the anchor for older computers.
    const current = queuedRef.current;
    if (!current.some(({ run }) => run.id === runId && !run.sendNext)) return;
    const first = current.find(({ run }) => !run.sendNext);
    if (action === "front" && first && first.run.id !== runId)
      await move(runId, first.run.id, true);
    if (action === "back" && current.at(-1)?.run.id !== runId) await move(runId, null);
  });

  const completeDrag = (runId: RunId, target: RunId | null) => {
    setDragState(null);
    dragArmedRunIdRef.current = null;
    if (target !== dragState?.over || insertIndex === null || busyRunId !== null || !canReorder)
      return;
    const draggedIndex = queued.findIndex(({ run }) => run.id === runId);
    if (draggedIndex === -1) return;
    // Inserting immediately before or after itself is a no-op.
    if (insertIndex === draggedIndex || insertIndex === draggedIndex + 1) return;
    void move(runId, queued[insertIndex]?.run.id ?? null);
  };

  const deliveryInFlightRef = useRef(false);
  const deliver = async (queuedRunId: RunId, action: "steer" | "sendNow") => {
    const allowed = action === "steer" ? workflow?.canPromoteToSteer : workflow?.canSendNow;
    if (activeRun === null || !allowed || deliveryInFlightRef.current) return;
    deliveryInFlightRef.current = true;
    setBusyRunId(queuedRunId);
    try {
      if (action === "sendNow") {
        const result = await interrupt({
          environmentId: props.environmentId,
          input: { threadId: props.threadId, runId: activeRun.id, sendQueuedRunId: queuedRunId },
        });
        reportRefusal(result, "Could not send the queued message", queuedRunId);
      } else {
        const result = await promote({
          environmentId: props.environmentId,
          input: { threadId: props.threadId, queuedRunId, targetRunId: activeRun.id },
        });
        reportRefusal(result, "Could not steer with the queued message", queuedRunId);
      }
    } finally {
      deliveryInFlightRef.current = false;
      setBusyRunId(null);
    }
  };

  useImperativeHandle(ref, () => ({
    steerNext(repeat) {
      const next = queued[0];
      if (!next || !workflow?.canPromoteToSteer) return false;
      if (!repeat && busyRunId === null) void deliver(next.run.id, "steer");
      return true;
    },
    // Declines while a queued message is already being edited so the key keeps
    // moving the caret inside that draft.
    editLatest(repeat) {
      const latest = queued.at(-1);
      if (
        !latest ||
        !acknowledgedMessageIds.has(latest.messageId) ||
        props.editingRunId !== null ||
        busyRunId !== null
      )
        return false;
      if (!repeat) {
        setExpanded(true);
        props.onEditQueuedRun({
          runId: latest.run.id,
          messageId: latest.run.userMessageId,
          text: typedMessageText(latest.text, latest.attachments),
          attachments: latest.attachments,
        });
      }
      return true;
    },
  }));

  if (items.length === 0) return null;

  const remove = async (runId: RunId) => {
    setBusyRunId(runId);
    try {
      const result = await cancel({
        environmentId: props.environmentId,
        input: { threadId: props.threadId, runId },
      });
      reportRefusal(result, "Could not remove the queued message", runId);
    } finally {
      setBusyRunId(null);
    }
  };

  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root
        density="comfortable"
        role="region"
        aria-label={`${items.length} queued message${items.length === 1 ? "" : "s"}`}
        aria-live="polite"
        data-chat-composer-collapsed-controls="true"
        className="relative z-0"
      >
        <ComposerBanner.Row
          render={<button type="button" />}
          aria-label={expanded ? "Collapse queued messages" : "Expand queued messages"}
          aria-expanded={expanded}
          aria-controls={queueListId}
          onPointerDown={(event) => event.preventDefault()}
          onClick={() => setExpanded((value) => !value)}
        >
          <ComposerBanner.Icon>
            <ListOrderedIcon />
          </ComposerBanner.Icon>
          <ComposerBanner.Content className="text-muted-foreground">
            {queueLabel}
          </ComposerBanner.Content>
          <ComposerBanner.Actions>
            <ComposerBanner.Count>{items.length}</ComposerBanner.Count>
            <ComposerBanner.ToggleIcon expanded={expanded} />
          </ComposerBanner.Actions>
        </ComposerBanner.Row>
        {isHeld ? (
          <ComposerBanner.Row>
            {holdExplanation && (
              <ComposerBanner.Content className="text-2xs text-muted-foreground">
                {holdExplanation}
              </ComposerBanner.Content>
            )}
            <ComposerBanner.Actions className="ml-auto">
              <Button
                size="xs"
                variant="ghost-muted"
                // The button disappears on success. Keep the caret in the composer.
                onPointerDown={(event) => event.preventDefault()}
                disabled={resuming || busyRunId !== null}
                onClick={async () => {
                  setResuming(true);
                  try {
                    const result = await resume({
                      environmentId: props.environmentId,
                      input: { threadId: props.threadId },
                    });
                    reportRefusal(result, "Could not send the queued messages");
                  } finally {
                    setResuming(false);
                  }
                }}
              >
                Send queued messages
              </Button>
            </ComposerBanner.Actions>
          </ComposerBanner.Row>
        ) : expanded && workflow?.steeringUnavailableReason ? (
          <ComposerBanner.Row>
            <ComposerBanner.Content className="text-2xs text-muted-foreground">
              {workflow.steeringUnavailableReason}
            </ComposerBanner.Content>
          </ComposerBanner.Row>
        ) : null}
        <ComposerBanner.Scroll className={cn("max-h-32", !expanded && "hidden")}>
          <ComposerBanner.Children
            render={<ol />}
            id={queueListId}
            onClickCapture={ignoreSecondClick}
          >
            {items.map((item) => {
              const visibleText = promptWithVisibleLabels(
                item.text,
                item.records,
                privacy,
                item.thumbnails.length > 0,
                props.cwd,
              );
              const previewText = visibleText.trim();
              const rowRunId = item.runId;
              const rowServerIndex = item.serverIndex;
              const isEditing = rowRunId !== null && rowRunId === props.editingRunId;
              // Words typed here stay, so saving them would take the other device's away unseen.
              const changedElsewhere =
                isEditing && props.editingFromText != null && item.text !== props.editingFromText;
              const rowDraggable =
                rowRunId !== null && rowServerIndex !== null && canReorder && busyRunId === null;
              const openMenu =
                rowDraggable && !item.sendNext && queued.length - firstMovable > 1
                  ? (event: MouseEvent<HTMLElement>) => void showMoveMenu(event, rowRunId)
                  : undefined;
              return (
                <ComposerBanner.Row
                  render={<li />}
                  key={item.key}
                  aria-current={isEditing ? "true" : undefined}
                  className={cn(
                    "relative rounded-sm",
                    isEditing && "bg-accent text-accent-foreground",
                    dragState !== null && dragState.runId === item.runId && "opacity-50",
                  )}
                  draggable={rowDraggable}
                  onContextMenu={openMenu}
                  onDragStart={(event) => {
                    if (item.runId === null || dragArmedRunIdRef.current !== item.runId) {
                      event.preventDefault();
                      return;
                    }
                    event.dataTransfer.setData(QUEUED_RUN_DRAG_TYPE, item.runId);
                    event.dataTransfer.effectAllowed = "move";
                    setDragState({ runId: item.runId, over: null, after: false });
                  }}
                  onDragEnd={() => {
                    dragArmedRunIdRef.current = null;
                    setDragState(null);
                  }}
                  onDragOver={(event) => {
                    if (dragState === null || item.serverIndex === null) return;
                    event.preventDefault();
                    event.dataTransfer.dropEffect = "move";
                    const rect = event.currentTarget.getBoundingClientRect();
                    const after = event.clientY >= rect.top + rect.height / 2;
                    if (dragState.over !== item.runId || dragState.after !== after) {
                      setDragState({ runId: dragState.runId, over: item.runId, after });
                    }
                  }}
                  onDrop={(event) => {
                    if (dragState === null) return;
                    event.preventDefault();
                    completeDrag(dragState.runId, item.runId);
                  }}
                >
                  {item.serverIndex !== null && insertIndex === item.serverIndex ? (
                    <span
                      aria-hidden
                      className="pointer-events-none absolute inset-x-0 top-0 h-0.5 rounded bg-primary/70"
                    />
                  ) : null}
                  {item.serverIndex === queued.length - 1 && insertIndex === queued.length ? (
                    <span
                      aria-hidden
                      className="pointer-events-none absolute inset-x-0 bottom-0 h-0.5 rounded bg-primary/70"
                    />
                  ) : null}
                  <ComposerBanner.Icon aria-hidden={false}>
                    {canReorder && rowRunId !== null && rowServerIndex !== null ? (
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        aria-label="Reorder queued message (drag, or press the arrow keys)"
                        aria-haspopup={openMenu ? "menu" : undefined}
                        title={
                          openMenu
                            ? "Click to move to front or back, or drag to reorder"
                            : undefined
                        }
                        onClick={openMenu}
                        className="cursor-grab active:cursor-grabbing disabled:cursor-default"
                        disabled={busyRunId !== null}
                        onPointerDown={() => {
                          dragArmedRunIdRef.current = rowRunId;
                        }}
                        onKeyDown={(event) => {
                          if (busyRunId !== null) return;
                          if (event.key === "ArrowUp" && rowServerIndex > 0) {
                            event.preventDefault();
                            void move(rowRunId, queued[rowServerIndex - 1]?.run.id ?? null);
                          }
                          if (event.key === "ArrowDown" && rowServerIndex < queued.length - 1) {
                            event.preventDefault();
                            void move(rowRunId, queued[rowServerIndex + 2]?.run.id ?? null);
                          }
                        }}
                      >
                        <GripVerticalIcon />
                      </Button>
                    ) : null}
                  </ComposerBanner.Icon>
                  <ComposerBanner.Content className="text-foreground/80">
                    {isEditing ? <span className="sr-only">Editing queued message: </span> : null}
                    {item.pending ? (
                      <Clock3Icon
                        aria-label="Saving queued message"
                        className="size-3 shrink-0 text-muted-foreground/60"
                      />
                    ) : null}
                    {item.thumbnails.length > 0 ? (
                      <span className="flex max-w-[4.375rem] shrink-0 items-center gap-0.5 overflow-hidden">
                        {item.thumbnails.map((thumbnail) => {
                          const name = privacyLabel(
                            privacy,
                            "File",
                            thumbnail.name,
                            thumbnail.name,
                          );
                          return (
                            <button
                              key={thumbnail.id}
                              type="button"
                              aria-label={`Preview ${name}`}
                              disabled={!thumbnail.previewUrl}
                              className="size-4 shrink-0 overflow-hidden rounded border border-border/70 bg-background enabled:cursor-zoom-in"
                              onPointerDown={(event) => event.preventDefault()}
                              onClick={() => {
                                const preview = buildExpandedImagePreview(
                                  item.thumbnails,
                                  thumbnail.id,
                                );
                                if (preview) props.onImageExpand(preview);
                              }}
                            >
                              {thumbnail.previewUrl ? (
                                <img
                                  src={thumbnail.previewUrl}
                                  alt={name}
                                  className="size-full object-cover"
                                />
                              ) : (
                                <span
                                  role="img"
                                  aria-label={name}
                                  className="block size-full bg-muted/60"
                                />
                              )}
                            </button>
                          );
                        })}
                      </span>
                    ) : null}
                    {changedElsewhere ? (
                      <Tooltip>
                        <TooltipTrigger
                          render={<span className="text-xs text-warning-foreground" />}
                        >
                          Changed on another device
                        </TooltipTrigger>
                        <TooltipPopup side="top">
                          Saving replaces it with your text. Cancel keeps it.
                        </TooltipPopup>
                      </Tooltip>
                    ) : null}
                    {item.steerWhenLive ? (
                      <span className="text-xs text-muted-foreground">
                        Steers when the agent starts
                      </span>
                    ) : null}
                    {item.sendNext && !isHeld ? (
                      <span className="text-xs text-muted-foreground">Sending next</span>
                    ) : null}
                    <Tooltip>
                      <TooltipTrigger render={<span className="min-w-0 flex-1 truncate" />}>
                        {previewText || "Attachments"}
                      </TooltipTrigger>
                      <TooltipPopup side="top" className="max-w-96 break-words">
                        {previewText || "Attachments"}
                      </TooltipPopup>
                    </Tooltip>
                  </ComposerBanner.Content>
                  <ComposerBanner.Actions>
                    {previewText ? (
                      <span
                        className="flex shrink-0"
                        onPointerDown={(event) => event.preventDefault()}
                      >
                        <MessageCopyButton
                          key={visibleText}
                          text={visibleText}
                          label="Copy queued text"
                          size="icon-xs"
                          variant="ghost"
                        />
                      </span>
                    ) : null}
                    {isEditing ? (
                      <Button
                        size="xs"
                        variant="ghost"
                        aria-label="Cancel editing queued message"
                        onClick={props.onCancelEdit}
                      >
                        Cancel
                      </Button>
                    ) : (
                      <>
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <Button
                                size="icon-xs"
                                variant="ghost-muted"
                                aria-label="Edit queued message"
                                disabled={
                                  item.messageId === null ||
                                  !acknowledgedMessageIds.has(item.messageId) ||
                                  busyRunId !== null ||
                                  props.editingRunId !== null
                                }
                                onClick={() => {
                                  if (item.runId !== null && item.messageId !== null) {
                                    props.onEditQueuedRun({
                                      runId: item.runId,
                                      messageId: item.messageId,
                                      text: item.text,
                                      attachments: item.attachments,
                                    });
                                  }
                                }}
                              />
                            }
                          >
                            <PencilIcon />
                          </TooltipTrigger>
                          <TooltipPopup>
                            {props.editingRunId !== null
                              ? "Save or cancel the current edit first"
                              : `Edit in the composer${item.serverIndex === queued.length - 1 && props.editShortcutLabel ? ` (${props.editShortcutLabel})` : ""}`}
                          </TooltipPopup>
                        </Tooltip>
                        {deliveryAction && rowRunId !== null ? (
                          <Tooltip>
                            <TooltipTrigger render={<span className="flex shrink-0" />}>
                              <Button
                                size="xs"
                                variant="ghost-muted"
                                disabled={busyRunId !== null}
                                onPointerDown={(event) => event.preventDefault()}
                                onClick={() => void deliver(rowRunId, deliveryAction)}
                              >
                                {deliveryAction === "sendNow" ? (
                                  <SendIcon />
                                ) : (
                                  <CornerUpRightIcon />
                                )}
                                {deliveryAction === "sendNow" ? "Send now" : "Steer"}
                              </Button>
                            </TooltipTrigger>
                            <TooltipPopup>
                              {deliveryAction === "sendNow"
                                ? "Stops the current reply and sends this message"
                                : `Send as a steer instead${item.serverIndex === 0 && props.steerShortcutLabel ? ` (${props.steerShortcutLabel})` : ""}`}
                            </TooltipPopup>
                          </Tooltip>
                        ) : null}
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <ComposerBanner.Dismiss
                                aria-label="Remove queued message"
                                onPointerDown={(event) => event.preventDefault()}
                                disabled={item.runId === null || busyRunId !== null}
                                onClick={() => {
                                  if (item.runId !== null) void remove(item.runId);
                                }}
                              />
                            }
                          />
                          <TooltipPopup>Remove from queue</TooltipPopup>
                        </Tooltip>
                      </>
                    )}
                  </ComposerBanner.Actions>
                </ComposerBanner.Row>
              );
            })}
          </ComposerBanner.Children>
        </ComposerBanner.Scroll>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}
