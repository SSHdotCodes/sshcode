import {
  memo,
  useEffect,
  useState,
  useRef,
  type MouseEventHandler,
  type PointerEventHandler,
  type ReactNode,
} from "react";
import { CheckIcon, ChevronDownIcon, ChevronLeftIcon, PlayIcon } from "lucide-react";
import { CornerUpRight, ListPlus } from "lucide";
import { MorphIcon } from "~/components/MorphIcon";
import { useEnvironmentIdentificationMode } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { useShortcutModifierState } from "../../shortcutModifierState";
import { StageBackdropButtonArt, useSidebarStageBackdropVariant } from "../SidebarStageBackdrop";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { composerFloatingLayerProps } from "./composerEventScope";
import {
  alternateComposerDispatchAction,
  resolveComposerDispatchMode,
} from "@t3tools/client-runtime/state/composer-dispatch";

interface PendingActionState {
  questionIndex: number;
  isLastQuestion: boolean;
  canAdvance: boolean;
  isResponding: boolean;
  isComplete: boolean;
}

interface ComposerPrimaryActionsProps {
  compact: boolean;
  canOperateThread: boolean;
  pendingAction: PendingActionState | null;
  /** The turn is running: sending steers or queues instead of starting a turn. */
  isRunning: boolean;
  /** Stop can reach a run, including one still preparing or starting. */
  canInterrupt: boolean;
  waitingForConnection?: boolean | undefined;
  /** The run Stop targets; a new run clears a Stop left over from the previous one. */
  runId?: string | null;
  canSteer?: boolean;
  followUpBehavior?: "queue" | "steer";
  alternateShortcutLabel?: string | null;
  showPlanFollowUpPrompt: boolean;
  promptHasText: boolean;
  isSendBusy: boolean;
  sendDisabledReason: string | null;
  isConnecting: boolean;
  isEnvironmentUnavailable: boolean;
  /** Why sending is unavailable when the computer itself is connected. */
  unavailableReason?: string | null | undefined;
  isPreparingWorktree: boolean;
  hasSendableContent: boolean;
  canResume?: boolean;
  preserveComposerFocusOnPointerDown?: boolean;
  isEditingQueuedMessage?: boolean;
  onSubmitMessage?: MouseEventHandler<HTMLButtonElement>;
  onResume?: () => void;
  onPreviousPendingQuestion: () => void;
  onInterrupt: () => void | Promise<boolean>;
  onStopReply?: (() => void) | undefined;
  stopHelperSummary?: string | null | undefined;
  onImplementPlanInNewThread: () => void;
}

const formatPendingPrimaryActionLabel = (input: {
  isLastQuestion: boolean;
  isResponding: boolean;
  questionIndex: number;
}) => {
  if (input.isResponding) {
    return "Sending…";
  }
  if (!input.isLastQuestion) {
    return "Next";
  }
  return input.questionIndex > 0 ? "Send answers" : "Send answer";
};

// The composer's labeled primary actions (Submit, Refine, Implement) share the send button's
// message-action pill, so they are composer-owned buttons rather than restyled Buttons.
const messageActionPillClassName =
  "inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-full bg-message-action font-medium text-base text-message-action-foreground shadow-xs shadow-message-action/24 outline-none transition-[background-color,color,box-shadow,scale] duration-120 ease-out motion-reduce:transition-none hover:bg-message-action-hover active:scale-[0.97] active:shadow-none motion-reduce:active:scale-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:pointer-events-none disabled:bg-foreground/12 disabled:text-muted-foreground disabled:shadow-none sm:text-sm";

// Long enough for a slow host to settle an interrupt; after it, Stop can be retried.
const STOP_PENDING_MAX_MS = 10_000;
// Stopped only has to outlast a double click; then the composer is back to normal.
const STOP_LANDED_SHOWN_MS = 1_500;

const preventPointerFocus: PointerEventHandler<HTMLElement> = (event) => {
  event.preventDefault();
};

export const ComposerPrimaryActions = memo(function ComposerPrimaryActions({
  compact,
  canOperateThread,
  pendingAction,
  isRunning,
  canInterrupt,
  waitingForConnection = false,
  runId = null,
  followUpBehavior = "steer",
  canSteer = true,
  alternateShortcutLabel = null,
  showPlanFollowUpPrompt,
  promptHasText,
  isSendBusy,
  sendDisabledReason,
  isConnecting,
  isEnvironmentUnavailable,
  unavailableReason,
  isPreparingWorktree,
  hasSendableContent,
  canResume = false,
  preserveComposerFocusOnPointerDown = false,
  isEditingQueuedMessage = false,
  onSubmitMessage,
  onResume,
  onPreviousPendingQuestion,
  onInterrupt,
  onStopReply,
  stopHelperSummary,
  onImplementPlanInNewThread,
}: ComposerPrimaryActionsProps) {
  // Stop stays one disabled target from the click until the interrupt lands, so a repeat click
  // cannot hit whatever Send or Resume button would otherwise take its place.
  const [stopPhase, setStopPhase] = useState<"pending" | "timedOut" | "landed" | null>(null);
  const [stopRunId, setStopRunId] = useState(runId);
  if (runId !== null && stopRunId !== runId) {
    setStopRunId(runId);
    setStopPhase(null);
  } else if (canOperateThread) {
    // Losing permission also clears canInterrupt; it does not acknowledge the stop.
    if ((stopPhase === "pending" || stopPhase === "timedOut") && !canInterrupt)
      setStopPhase("landed");
    else if (stopPhase === "landed" && canInterrupt) setStopPhase(null);
  }
  const isStopDisabled = stopPhase === "pending" || stopPhase === "landed";
  const canStop = canInterrupt || stopPhase === "pending" || stopPhase === "timedOut";
  const isStopPrimary = canStop && !hasSendableContent && !isEditingQueuedMessage;
  // Typing during a run turns the button into Send. A small Stop then stands before it, so the
  // run can still be stopped without clearing the box. A clicked Stop keeps its side of Send.
  const [stopBeforeSend, setStopBeforeSend] = useState(false);
  const cancelRetry = waitingForConnection && !isRunning;
  const stopLabel =
    stopPhase === "landed"
      ? "Stopped"
      : stopPhase === "pending"
        ? "Stopping"
        : cancelRetry
          ? "Cancel retry"
          : "Stop generation";
  const stopTooltip =
    stopPhase === "pending"
      ? "Stopping…"
      : stopPhase === "landed"
        ? "Stopped"
        : cancelRetry
          ? "Cancel retry"
          : "Interrupt";
  // Re-enables Stop if the interrupt never settles.
  useEffect(() => {
    if (stopPhase !== "pending") return;
    const timeout = setTimeout(() => setStopPhase("timedOut"), STOP_PENDING_MAX_MS);
    return () => clearTimeout(timeout);
  }, [stopPhase]);
  useEffect(() => {
    if (stopPhase !== "landed") return;
    const timeout = setTimeout(() => setStopPhase(null), STOP_LANDED_SHOWN_MS);
    return () => clearTimeout(timeout);
  }, [stopPhase]);
  const stopAttempt = useRef(0);
  const stopEverything = async () => {
    if (!canOperateThread || isStopDisabled) return;
    setStopPhase("pending");
    setStopBeforeSend(!isStopPrimary);
    const attempt = ++stopAttempt.current;
    const accepted = await onInterrupt();
    // A refusal can arrive after a retry, or after the next run has started.
    if (accepted === false && attempt === stopAttempt.current) {
      setStopPhase((phase) => (phase === "pending" ? null : phase));
    }
  };
  // Stop takes Send's place as soon as a message goes out, so the second click of a
  // double click on Send lands here. Only a fresh click stops.
  const stopOnClick: MouseEventHandler<HTMLButtonElement> = (event) => {
    if (event.detail > 1) return;
    void stopEverything();
  };
  // Continue takes Stop's place a moment after the stop lands: the last of several impatient
  // clicks on Stop must not set the agent going again.
  const resumeOnClick: MouseEventHandler<HTMLButtonElement> = (event) => {
    if (event.detail > 1) return;
    onResume?.();
  };
  const pointerFocusProps = preserveComposerFocusOnPointerDown
    ? { onPointerDown: preventPointerFocus }
    : undefined;
  // Stop disables itself on click. Letting it take the caret first drops focus to the page.
  const stopFocusProps =
    stopHelperSummary && onStopReply ? pointerFocusProps : { onPointerDown: preventPointerFocus };
  const environmentIdentificationMode = useEnvironmentIdentificationMode();
  const shortcutModifiers = useShortcutModifierState();
  const isQueuing =
    !isEditingQueuedMessage &&
    resolveComposerDispatchMode({
      running: isRunning,
      activeTurnDefault: followUpBehavior,
      canSteer,
      alternateModifier: shortcutModifiers.metaKey || shortcutModifiers.ctrlKey,
    }) === "queue";
  const alternateAction = alternateComposerDispatchAction(followUpBehavior);
  const isSendDisabled = !canOperateThread || sendDisabledReason !== null;
  const stageBackdropVariant = useSidebarStageBackdropVariant(
    environmentIdentificationMode === "artwork",
  );

  const renderStopGenerationButton = (place: "question" | "primary" | "beforeSend") => {
    const stopButton = (
      <button
        type="button"
        className={cn(
          "flex shrink-0 cursor-pointer items-center justify-center rounded-full transition-[background-color,box-shadow,opacity,scale] duration-120 ease-out motion-reduce:transition-none",
          place === "beforeSend"
            ? "bg-foreground/10 text-foreground hover:bg-foreground/16 starting:scale-75 starting:opacity-0"
            : // Neutral, like the native apps: stopping is routine, not an alarm.
              "bg-foreground text-background shadow-xs inset-shadow-control-highlight hover:bg-foreground/85",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
          "active:scale-[0.94] active:inset-shadow-control-pressed active:shadow-none motion-reduce:active:scale-100 disabled:cursor-default disabled:opacity-50 disabled:active:scale-100 [&_svg]:pointer-events-none",
          place === "question" ? "size-8 sm:size-7" : "size-8",
        )}
        {...stopFocusProps}
        disabled={!canOperateThread || isStopDisabled}
        onClick={stopHelperSummary && onStopReply ? undefined : stopOnClick}
        aria-label={stopLabel}
      >
        <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
          <rect x="2" y="2" width="8" height="8" rx="1.5" />
        </svg>
      </button>
    );
    if (stopHelperSummary && onStopReply) {
      return (
        <Menu key="interrupt">
          <MenuTrigger render={stopButton} />
          <MenuPopup align="end" side="top" {...composerFloatingLayerProps}>
            <MenuItem onClick={onStopReply}>
              <span className="flex max-w-72 flex-col gap-0.5">
                <span>Stop reply</span>
                <span className="text-xs text-muted-foreground">{stopHelperSummary}</span>
              </span>
            </MenuItem>
            <MenuItem variant="destructive" onClick={stopEverything}>
              Stop everything
            </MenuItem>
          </MenuPopup>
        </Menu>
      );
    }
    return (
      <Tooltip key="interrupt">
        <TooltipTrigger render={stopButton} />
        <TooltipPopup>{stopTooltip}</TooltipPopup>
      </Tooltip>
    );
  };

  if (pendingAction) {
    return (
      <div className={cn("flex items-center justify-end", compact ? "gap-1.5" : "gap-2")}>
        {canInterrupt || stopPhase !== null ? renderStopGenerationButton("question") : null}
        {pendingAction.questionIndex > 0 ? (
          compact ? (
            <Button
              size="icon-sm"
              variant="outline"
              {...pointerFocusProps}
              onClick={onPreviousPendingQuestion}
              disabled={pendingAction.isResponding}
              aria-label="Previous question"
            >
              <ChevronLeftIcon className="size-3.5" />
            </Button>
          ) : (
            <Button
              size="sm"
              variant="outline"
              {...pointerFocusProps}
              onClick={onPreviousPendingQuestion}
              disabled={pendingAction.isResponding}
            >
              Previous
            </Button>
          )
        ) : null}
        <button
          type="submit"
          className={cn(messageActionPillClassName, "h-8 sm:h-7", compact ? "px-3" : "px-4")}
          {...pointerFocusProps}
          disabled={
            !canOperateThread ||
            isEnvironmentUnavailable ||
            pendingAction.isResponding ||
            (pendingAction.isLastQuestion ? !pendingAction.isComplete : !pendingAction.canAdvance)
          }
        >
          {formatPendingPrimaryActionLabel({
            isLastQuestion: pendingAction.isLastQuestion,
            isResponding: pendingAction.isResponding,
            questionIndex: pendingAction.questionIndex,
          })}
        </button>
      </div>
    );
  }

  if (showPlanFollowUpPrompt && (promptHasText || !canResume)) {
    if (promptHasText) {
      return (
        <button
          type="submit"
          className={cn(messageActionPillClassName, "h-9 sm:h-8", compact ? "px-3" : "px-4")}
          {...pointerFocusProps}
          disabled={isSendBusy || isSendDisabled || isConnecting || isEnvironmentUnavailable}
        >
          {isConnecting || isSendBusy ? "Sending…" : "Refine"}
        </button>
      );
    }

    return (
      <div data-chat-composer-implement-actions="true" className="flex items-center justify-end">
        <button
          type="submit"
          className={cn(messageActionPillClassName, "h-9 rounded-r-none px-4 sm:h-8")}
          {...pointerFocusProps}
          disabled={isSendBusy || isSendDisabled || isConnecting || isEnvironmentUnavailable}
        >
          {isConnecting || isSendBusy ? "Sending…" : "Implement"}
        </button>
        <Menu>
          <MenuTrigger
            render={
              <button
                type="button"
                className={cn(
                  messageActionPillClassName,
                  "h-9 rounded-l-none border-l border-message-action-foreground/20 px-2 sm:h-8",
                )}
                aria-label="Implementation actions"
                {...pointerFocusProps}
                disabled={isSendBusy || isSendDisabled || isConnecting || isEnvironmentUnavailable}
              />
            }
          >
            <ChevronDownIcon className="size-3.5" />
          </MenuTrigger>
          <MenuPopup align="end" side="top" {...composerFloatingLayerProps}>
            <MenuItem
              disabled={isSendBusy || isSendDisabled || isConnecting || isEnvironmentUnavailable}
              onClick={() => {
                if (canOperateThread) onImplementPlanInNewThread();
              }}
            >
              Implement in a new chat
            </MenuItem>
          </MenuPopup>
        </Menu>
      </div>
    );
  }

  const stopOpensMenu = isStopPrimary && Boolean(stopHelperSummary && onStopReply);

  if (stopOpensMenu) {
    return renderStopGenerationButton("primary");
  }

  const showResume = canResume && !hasSendableContent && !isEditingQueuedMessage;

  const submitLabel = showResume
    ? "Resume chat"
    : isEditingQueuedMessage
      ? "Update queued message"
      : isQueuing
        ? "Queue message"
        : isRunning
          ? "Steer message"
          : "Submit message";
  const submitStatus = isEnvironmentUnavailable
    ? (unavailableReason ?? "Computer disconnected")
    : (sendDisabledReason ??
      (isConnecting
        ? "Connecting"
        : isPreparingWorktree
          ? "Preparing worktree"
          : isSendBusy
            ? isEditingQueuedMessage
              ? "Updating queued message"
              : "Submitting message"
            : null));
  const submitTooltip =
    submitStatus ??
    (isRunning && !isEditingQueuedMessage
      ? canSteer
        ? `Click to ${followUpBehavior}, Ctrl/⌘-click${alternateShortcutLabel ? ` or ${alternateShortcutLabel}` : ""} to ${alternateAction}`
        : "Queue after the current turn"
      : submitLabel);
  const primaryDisabled = isStopPrimary
    ? !canOperateThread || isStopDisabled
    : isSendBusy ||
      isSendDisabled ||
      isConnecting ||
      isEnvironmentUnavailable ||
      (!hasSendableContent && !showResume);

  // Keep one persistent button node across Send <-> Stop transitions so the
  // circle fill and glyph morph smoothly instead of remounting in a single frame.
  const primaryButton = (
    <button
      type={isStopPrimary || showResume ? "button" : "submit"}
      data-composer-primary-mode={isStopPrimary ? "stop" : "send"}
      className={cn(
        "relative isolate flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-full shadow-xs transition-[background-color,color,box-shadow,scale,filter] duration-150 ease-motion motion-reduce:transition-none enabled:cursor-pointer enabled:inset-shadow-control-highlight",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
        "active:scale-[0.94] active:inset-shadow-control-pressed active:shadow-none motion-reduce:hover:scale-100 motion-reduce:active:scale-100 disabled:shadow-none disabled:hover:scale-100 disabled:active:scale-100 sm:h-8 sm:w-8 [&_svg]:pointer-events-none",
        isStopPrimary
          ? // Neutral, like the native apps: stopping is routine, not an alarm.
            "bg-foreground text-background hover:bg-foreground/85 disabled:cursor-default disabled:opacity-50"
          : cn(
              "hover:scale-105 disabled:pointer-events-none",
              stageBackdropVariant
                ? "bg-transparent text-white enabled:shadow-black/24 enabled:hover:brightness-110 disabled:opacity-40 disabled:saturate-50"
                : // With nothing to send it reads as a quiet grey circle rather than a faded accent.
                  "bg-message-action text-message-action-foreground enabled:shadow-message-action/24 hover:bg-message-action-hover disabled:bg-foreground/12 disabled:text-muted-foreground",
            ),
      )}
      {...(isStopPrimary ? stopFocusProps : pointerFocusProps)}
      onClick={isStopPrimary ? stopOnClick : showResume ? resumeOnClick : onSubmitMessage}
      disabled={primaryDisabled}
      aria-label={isStopPrimary ? stopLabel : (submitStatus ?? submitLabel)}
    >
      {!isStopPrimary && stageBackdropVariant ? (
        <span className="pointer-events-none absolute inset-0 -z-10" aria-hidden="true">
          <StageBackdropButtonArt variant={stageBackdropVariant} />
        </span>
      ) : null}
      <span className="relative flex size-4 items-center justify-center" aria-hidden="true">
        <span
          className={cn(
            "absolute inset-0 flex items-center justify-center transition-[opacity,transform] duration-150 ease-motion motion-reduce:transition-none",
            isStopPrimary
              ? "translate-y-0 opacity-100"
              : "pointer-events-none translate-y-0.5 opacity-0",
          )}
        >
          <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
            <rect x="2" y="2" width="8" height="8" rx="1.5" />
          </svg>
        </span>
        <span
          className={cn(
            "flex items-center justify-center transition-[opacity,transform] duration-150 ease-motion motion-reduce:transition-none",
            isStopPrimary
              ? "pointer-events-none -translate-y-0.5 opacity-0"
              : "translate-y-0 opacity-100",
          )}
        >
          {isConnecting || isSendBusy ? (
            <Spinner size="sm" aria-hidden="true" />
          ) : showResume ? (
            <PlayIcon className="size-4 fill-current" aria-hidden="true" />
          ) : isEditingQueuedMessage ? (
            <CheckIcon className="size-4" aria-hidden="true" />
          ) : isRunning ? (
            <MorphIcon className="size-4" icon={isQueuing ? ListPlus : CornerUpRight} />
          ) : (
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
              <path
                d="M7 11.5V2.5M7 2.5L3 6.5M7 2.5L11 6.5"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          )}
        </span>
      </span>
    </button>
  );

  const primaryControl: ReactNode = (
    <Tooltip key="primary-action">
      <TooltipTrigger render={<span className="inline-flex" />}>{primaryButton}</TooltipTrigger>
      <TooltipPopup>{isStopPrimary ? stopTooltip : submitTooltip}</TooltipPopup>
    </Tooltip>
  );
  // Keep the clicked Stop at the right edge even when typing turns the primary action into Send.
  const stopAfterSend = !isStopPrimary && stopPhase !== null && !stopBeforeSend;
  const showStopBeforeSend =
    !isStopPrimary &&
    !stopAfterSend &&
    (stopPhase !== null || (canStop && !isEditingQueuedMessage));
  return (
    <>
      {showStopBeforeSend ? (
        <span key="stop-before-send" className="me-1.5 inline-flex">
          {renderStopGenerationButton("beforeSend")}
        </span>
      ) : null}
      {primaryControl}
      {stopAfterSend ? renderStopGenerationButton("primary") : null}
    </>
  );
});
