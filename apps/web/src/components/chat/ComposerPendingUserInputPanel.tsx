import { HarnessMascot, HarnessMascotAgentId, HarnessMascotDriver } from "../HarnessMascot";
import { questionTileAspectRatio } from "@t3tools/client-runtime/state/thread-requests";
import { harnessMascotForDriver } from "@t3tools/shared/harnessMascots";
import {
  type AssetResource,
  type RuntimeRequestId,
  type ScopedThreadRef,
  type UserInputImage,
} from "@t3tools/contracts";
import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useAssetUrls } from "../../assets/assetUrls";
import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { type PendingUserInput } from "../../session-logic";
import { environmentThreadDetails } from "../../state/threads";
import { notifyClosedAnswer } from "./closedAnswerNotice";
import {
  derivePendingUserInputProgress,
  type PendingUserInputDraftAnswer,
} from "../../pendingUserInput";
import { CheckIcon } from "lucide-react";
import { Badge } from "../ui/badge";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { isEditableFocused } from "~/lib/editableFocus";
import { ignoreSecondClick } from "~/lib/secondClick";
import { cn } from "~/lib/utils";
import { ComposerBanner } from "./ComposerBanner";
import ChatMarkdown from "../ChatMarkdown";
import { isInsideComposerFloatingLayer } from "./composerEventScope";
import type { ExpandedImagePreview } from "./ExpandedImagePreview";
import { useSplitChatPane } from "./SplitChatPaneContext";
import {
  buildQuestionImagePreview,
  QUESTION_TILE_GRID_CLASS_NAME,
  QUESTION_TILE_GRID_THREE_CLASS_NAME,
  questionImageResource,
  QuestionImageTile,
  QuestionReferenceImage,
} from "./QuestionImages";

const NO_IMAGE_RESOURCES: ReadonlyArray<AssetResource> = [];

/**
 * A number in the middle of a sentence is part of it and never picks an answer: a question can
 * turn the message box off under someone typing, and the rest of their keys then go to the page.
 * Listens from the start, because the keys right before the question came up count too.
 */
const TYPING_PAUSE_MS = 1_000;
let lastTypedAt = -Infinity;
if (typeof document !== "undefined") {
  document.addEventListener(
    "keydown",
    ({ key, metaKey, ctrlKey, timeStamp }) => {
      if (key.length === 1 && !/[1-9]/.test(key) && !metaKey && !ctrlKey) lastTypedAt = timeStamp;
    },
    true,
  );
}

const RECOMMENDED_SUFFIX = /\s*\(Recommended\)\s*$/i;

function splitRecommendedOptionLabel(label: string): { text: string; recommended: boolean } {
  if (!RECOMMENDED_SUFFIX.test(label)) {
    return { text: label, recommended: false };
  }
  const text = label.replace(RECOMMENDED_SUFFIX, "").trim();
  return text.length > 0 ? { text, recommended: true } : { text: label, recommended: false };
}

/**
 * Compared chats stand side by side, each with its own card. A number pressed in one column is
 * for that column, and one pressed outside of them only counts while a single card is open.
 */
function numberIsForOtherColumn(card: Element | null, target: EventTarget | null): boolean {
  const column = card?.closest("[data-comparison-member]");
  if (!column) return false;
  const pressedIn = target instanceof Element && target.closest("[data-comparison-member]");
  if (pressedIn) return pressedIn !== column;
  return (
    document.querySelectorAll(
      '[data-comparison-member] [data-pending-user-input-toggle="expanded"]',
    ).length > 1
  );
}

interface PendingUserInputPanelProps {
  questionTextId?: string | undefined;
  pendingUserInputs: PendingUserInput[];
  /** Resolves file links in the question text. */
  cwd: string | undefined;
  threadRef: ScopedThreadRef;
  disabled?: boolean;
  respondingRequestIds: RuntimeRequestId[];
  answers: Record<string, PendingUserInputDraftAnswer>;
  questionIndex: number;
  onToggleOption: (questionId: string, optionValue: string) => void;
  onAdvance: () => void;
  onDismiss: (requestId: RuntimeRequestId) => void;
  /** The composer's command menu is open over the card: show only its header meanwhile. */
  menuOpen?: boolean;
  /** Opens the chat's image viewer on a picture the agent put on the card. */
  onExpandImage?: (preview: ExpandedImagePreview) => void;
}

export const ComposerPendingUserInputPanel = memo(function ComposerPendingUserInputPanel({
  questionTextId,
  pendingUserInputs,
  cwd,
  threadRef,
  disabled = false,
  respondingRequestIds,
  answers,
  questionIndex,
  onToggleOption,
  onAdvance,
  onDismiss,
  menuOpen = false,
  onExpandImage,
}: PendingUserInputPanelProps) {
  if (pendingUserInputs.length === 0) return null;
  const activePrompt = pendingUserInputs[0];
  if (!activePrompt) return null;

  return (
    <ComposerPendingUserInputCard
      key={activePrompt.requestId}
      questionTextId={questionTextId}
      prompt={activePrompt}
      cwd={cwd}
      threadRef={threadRef}
      disabled={disabled}
      isResponding={respondingRequestIds.includes(activePrompt.requestId)}
      answers={answers}
      questionIndex={questionIndex}
      onToggleOption={onToggleOption}
      onAdvance={onAdvance}
      onDismiss={onDismiss}
      menuOpen={menuOpen}
      onExpandImage={onExpandImage}
    />
  );
});

const ComposerPendingUserInputCard = memo(function ComposerPendingUserInputCard({
  questionTextId,
  prompt,
  cwd,
  threadRef,
  disabled,
  isResponding,
  answers,
  questionIndex,
  onToggleOption,
  onAdvance,
  onDismiss,
  menuOpen,
  onExpandImage,
}: {
  questionTextId: string | undefined;
  prompt: PendingUserInput;
  cwd: string | undefined;
  threadRef: ScopedThreadRef;
  disabled: boolean;
  isResponding: boolean;
  answers: Record<string, PendingUserInputDraftAnswer>;
  questionIndex: number;
  onToggleOption: (questionId: string, optionValue: string) => void;
  onAdvance: () => void;
  onDismiss: (requestId: RuntimeRequestId) => void;
  menuOpen: boolean;
  onExpandImage: ((preview: ExpandedImagePreview) => void) | undefined;
}) {
  const mascotDriver = useContext(HarnessMascotDriver);
  const mascotAgentId = useContext(HarnessMascotAgentId);
  const hasMascot = harnessMascotForDriver(mascotDriver, mascotAgentId) !== null;
  // Message-mode requests remain answerable after their provider turn ends.
  const canRespond = prompt.responseCapability !== "not_resumable";
  const responseDisabled = disabled || isResponding || !canRespond;
  const toggleRef = useRef<HTMLButtonElement>(null);
  const paneFocused = useSplitChatPane()?.focused ?? true;
  const progress = derivePendingUserInputProgress(prompt.questions, answers, questionIndex);
  const activeQuestion = progress.activeQuestion;
  // The question's picture first, then its options', in card order.
  const questionImages = useMemo(
    () =>
      activeQuestion === null
        ? []
        : [
            ...(activeQuestion.image ? [activeQuestion.image] : []),
            ...activeQuestion.options.flatMap((option) => (option.image ? [option.image] : [])),
          ],
    [activeQuestion],
  );
  const imageResources = useMemo(
    () =>
      questionImages.length === 0 ? NO_IMAGE_RESOURCES : questionImages.map(questionImageResource),
    [questionImages],
  );
  const imageUrls = useAssetUrls(threadRef.environmentId, imageResources);
  const imageUrl = (image: UserInputImage) => imageUrls[questionImages.indexOf(image)] ?? null;
  const expandImage = (image: UserInputImage) => {
    const preview = buildQuestionImagePreview(
      questionImages.map((entry) => ({ image: entry, url: imageUrl(entry) })),
      image,
      threadRef.environmentId,
    );
    if (preview) onExpandImage?.(preview);
  };
  const firstClickQuestionRef = useRef<string | null>(null);
  const autoAdvanceTimerRef = useRef<number | null>(null);
  const clearAutoAdvance = useCallback(() => {
    if (autoAdvanceTimerRef.current === null) return;
    window.clearTimeout(autoAdvanceTimerRef.current);
    autoAdvanceTimerRef.current = null;
  }, []);
  const onAdvanceRef = useRef(onAdvance);
  const [optimisticSingleSelect, setOptimisticSingleSelect] = useState<{
    questionId: string;
    optionValue: string;
  } | null>(null);
  // Collapsing hides everything but the header so a tall prompt stops covering
  // the thread the user is trying to read. Scoped to a single question: the card
  // is keyed by request id so the next prompt starts expanded, and storing the
  // collapsed question's id (rather than a bare flag) reopens the card when the
  // prompt advances to its next question, which can happen without a click —
  // sending from the composer advances the active question.
  const [collapsedQuestionId, setCollapsedQuestionId] = useState<string | null>(null);
  // The command menu opens over the same spot, so the options give way while it is open.
  const isCollapsed =
    menuOpen || (collapsedQuestionId !== null && collapsedQuestionId === activeQuestion?.id);

  useEffect(() => {
    onAdvanceRef.current = onAdvance;
  }, [onAdvance]);

  useEffect(() => {
    if (!activeQuestion || activeQuestion.multiSelect || !optimisticSingleSelect) {
      return;
    }
    if (optimisticSingleSelect.questionId !== activeQuestion.id) {
      setOptimisticSingleSelect(null);
      return;
    }
    if (
      progress.customAnswer.trim().length === 0 &&
      progress.selectedOptionValues.includes(optimisticSingleSelect.optionValue)
    ) {
      setOptimisticSingleSelect(null);
    }
  }, [
    activeQuestion,
    optimisticSingleSelect,
    progress.customAnswer,
    progress.selectedOptionValues,
  ]);

  // A delayed answer only advances its own question, while permission remains granted.
  const { environmentId, threadId } = threadRef;
  useEffect(() => {
    if (responseDisabled || activeQuestion?.id === undefined) clearAutoAdvance();
    return () => {
      // A competing answer can close the card before we send anything. Leaving
      // the chat also unmounts it, so check that the request actually closed.
      if (autoAdvanceTimerRef.current !== null && progress.isLastQuestion) {
        const pending = appAtomRegistry.get(
          environmentThreadDetails.pendingRequestsAtom({ environmentId, threadId }),
        );
        if (pending && !pending.userInputs.some((input) => input.requestId === prompt.requestId)) {
          notifyClosedAnswer("resolved");
        }
      }
      clearAutoAdvance();
    };
  }, [
    activeQuestion?.id,
    clearAutoAdvance,
    environmentId,
    progress.isLastQuestion,
    prompt.requestId,
    responseDisabled,
    threadId,
  ]);

  const handleOptionSelection = useCallback(
    (questionId: string, optionValue: string) => {
      if (responseDisabled) return;
      if (activeQuestion?.multiSelect) {
        onToggleOption(questionId, optionValue);
        return;
      }
      setOptimisticSingleSelect({ questionId, optionValue });
      onToggleOption(questionId, optionValue);
      clearAutoAdvance();
      autoAdvanceTimerRef.current = window.setTimeout(() => {
        autoAdvanceTimerRef.current = null;
        onAdvanceRef.current();
      }, 200);
    },
    [activeQuestion, clearAutoAdvance, responseDisabled, onToggleOption],
  );

  // Keyboard shortcut: number keys 1-9 select corresponding options when focus is
  // outside editable fields. Multi-select prompts toggle options in place; single-
  // select prompts keep the existing auto-advance behavior. Collapsed prompts opt
  // out, since the numbers they refer to are not on screen, and so does the half of a
  // split view that is not in use.
  useEffect(() => {
    if (!activeQuestion || responseDisabled || isCollapsed || !paneFocused) return;
    const handler = (event: globalThis.KeyboardEvent) => {
      if (event.timeStamp - lastTypedAt < TYPING_PAUSE_MS) return;
      if (
        event.defaultPrevented ||
        event.repeat ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey
      )
        return;
      const target = event.target;
      if (isEditableFocused(target) || isInsideComposerFloatingLayer(target)) return;
      if (
        target instanceof HTMLElement &&
        target.closest(
          '[contenteditable]:not([contenteditable="false"]), [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]',
        )
      ) {
        return;
      }
      const digit = Number.parseInt(event.key, 10);
      if (Number.isNaN(digit) || digit < 1 || digit > 9) return;
      if (isCommandPaletteOpen() || numberIsForOtherColumn(toggleRef.current, target)) return;
      const optionIndex = digit - 1;
      if (optionIndex >= activeQuestion.options.length) return;
      const option = activeQuestion.options[optionIndex];
      if (!option) return;
      event.preventDefault();
      handleOptionSelection(activeQuestion.id, option.value ?? option.label);
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [activeQuestion, handleOptionSelection, isCollapsed, paneFocused, responseDisabled]);

  const customAnswerActive = progress.customAnswer.trim().length > 0;

  // Typing a custom answer supersedes a pending single-select auto-advance.
  useEffect(() => {
    if (customAnswerActive) clearAutoAdvance();
  }, [clearAutoAdvance, customAnswerActive]);

  if (!activeQuestion) {
    return null;
  }

  const hasOptionImages = activeQuestion.options.some((option) => option.image !== undefined);
  const tileAspectRatio = questionTileAspectRatio(
    activeQuestion.options.map((option) => option.image),
  );

  return (
    <Collapsible
      open={!isCollapsed}
      onOpenChange={(open) => {
        setCollapsedQuestionId(open ? null : activeQuestion.id);
      }}
    >
      <div className="flex items-center px-1.5 pt-1">
        <CollapsibleTrigger
          ref={toggleRef}
          render={<ComposerBanner.Row render={<button type="button" />} />}
          className="min-w-0 flex-1"
          aria-description={
            isCollapsed ? "Show the question and its options" : "Hide the question and its options"
          }
          data-pending-user-input-toggle={isCollapsed ? "collapsed" : "expanded"}
        >
          {/* In the icon column: as a bare child of the row's grid it landed on a line of its own. */}
          {hasMascot ? (
            <ComposerBanner.Icon className="[&>svg]:size-5.5">
              <HarnessMascot state="waiting" size={22} />
            </ComposerBanner.Icon>
          ) : null}
          <ComposerBanner.Content>
            <Tooltip>
              <TooltipTrigger
                render={<span />}
                className={cn(
                  "max-w-full shrink-0 font-medium text-muted-foreground",
                  isCollapsed ? "truncate" : "line-clamp-2 wrap-anywhere",
                )}
              >
                {activeQuestion.header}
              </TooltipTrigger>
              <TooltipPopup>{activeQuestion.header}</TooltipPopup>
            </Tooltip>
            {isCollapsed ? (
              <span id={questionTextId} className="min-w-0 flex-1 truncate text-secondary-label">
                {activeQuestion.question}
              </span>
            ) : null}
          </ComposerBanner.Content>
          <ComposerBanner.Actions>
            {prompt.questions.length > 1 ? (
              <span className="text-3xs font-medium text-muted-foreground tabular-nums">
                {questionIndex + 1}/{prompt.questions.length}
              </span>
            ) : null}
            <ComposerBanner.ToggleIcon expanded={!isCollapsed} />
          </ComposerBanner.Actions>
        </CollapsibleTrigger>
        {prompt.dismissible ? (
          <ComposerBanner.Dismiss
            type="button"
            className="shrink-0"
            aria-label="Dismiss question without answering"
            title="Dismiss question without answering"
            disabled={isResponding}
            data-pending-user-input-dismiss
            onClick={(event) => {
              event.preventDefault();
              if (isResponding) return;
              clearAutoAdvance();
              onDismiss(prompt.requestId);
            }}
          />
        ) : null}
      </div>
      <CollapsiblePanel>
        {/* Pictures are the question: give them room before the card starts to scroll. Either
            way leave the card's header and the composer inside the canvas, which an open
            terminal makes much lower than the window, so it never covers the title bar. */}
        <ComposerBanner.Scroll
          className={
            questionImages.length > 0
              ? "max-h-[min(56rem,calc(var(--chat-canvas-height,100dvh)-13.5rem))]"
              : "max-h-[min(24rem,46dvh,calc(var(--chat-canvas-height,100dvh)-13.5rem))]"
          }
        >
          <ComposerBanner.Body className="@container ps-9 pe-3 pt-0.5 pb-2.5 wrap-anywhere sm:ps-8.5">
            <div id={isCollapsed ? undefined : questionTextId}>
              <ChatMarkdown
                text={activeQuestion.question}
                cwd={cwd}
                threadRef={threadRef}
                className="text-foreground/90"
              />
            </div>
            {activeQuestion.multiSelect ? (
              <p className="mt-0.5 flex flex-wrap justify-between gap-x-2 text-xs text-secondary-label">
                <span>
                  {activeQuestion.allowCustomAnswer === false
                    ? "Choose one or more."
                    : "Choose one or more. You can add your own answer."}
                </span>
                {activeQuestion.options.length > 0 ? (
                  <span role="status" className="tabular-nums">
                    {progress.selectedOptionValues.length} of {activeQuestion.options.length}{" "}
                    selected
                  </span>
                ) : null}
              </p>
            ) : null}
            {activeQuestion.image ? (
              <QuestionReferenceImage
                image={activeQuestion.image}
                url={imageUrl(activeQuestion.image)}
                compact={hasOptionImages}
                onExpand={() => expandImage(activeQuestion.image!)}
              />
            ) : null}
            <div
              role="group"
              aria-labelledby={questionTextId}
              onClickCapture={(event) => {
                const target = event.target;
                if (!(target instanceof Element) || !target.closest("[data-question-option]"))
                  return;
                // A rapid uncheck counts only if this question also got the first click.
                if (event.detail === 1) firstClickQuestionRef.current = activeQuestion.id;
                if (
                  !activeQuestion.multiSelect ||
                  firstClickQuestionRef.current !== activeQuestion.id
                ) {
                  ignoreSecondClick(event);
                }
              }}
              className={
                hasOptionImages
                  ? cn(
                      "mt-2.5",
                      QUESTION_TILE_GRID_CLASS_NAME,
                      activeQuestion.options.length === 3 && QUESTION_TILE_GRID_THREE_CLASS_NAME,
                    )
                  : "-ms-7 mt-1.5 divide-y divide-border/50"
              }
            >
              {activeQuestion.options.map((option, index) => {
                const optionValue = option.value ?? option.label;
                const isOptimisticallySelected =
                  optimisticSingleSelect?.questionId === activeQuestion.id &&
                  optimisticSingleSelect.optionValue === optionValue;
                const isSelected =
                  isOptimisticallySelected ||
                  // Typed text replaces a single choice and adds to a multiple one.
                  ((activeQuestion.multiSelect || !customAnswerActive) &&
                    progress.selectedOptionValues.includes(optionValue));
                const shortcutKey = index < 9 ? index + 1 : null;
                const parsedLabel = splitRecommendedOptionLabel(option.label);
                const labelContent = (
                  <>
                    <span>{parsedLabel.text}</span>
                    {parsedLabel.recommended ? (
                      <Badge variant="info" size="sm">
                        Recommended
                      </Badge>
                    ) : null}
                  </>
                );
                if (hasOptionImages) {
                  const optionImage = option.image;
                  return (
                    <QuestionImageTile
                      key={`${activeQuestion.id}:${optionValue}`}
                      image={optionImage}
                      url={optionImage ? imageUrl(optionImage) : null}
                      selected={isSelected}
                      disabled={responseDisabled}
                      label={labelContent}
                      description={
                        option.description && option.description !== option.label
                          ? option.description
                          : null
                      }
                      shortcutKey={shortcutKey}
                      frameAspectRatio={tileAspectRatio}
                      onSelect={() => handleOptionSelection(activeQuestion.id, optionValue)}
                      onExpand={() => {
                        if (optionImage) expandImage(optionImage);
                      }}
                    />
                  );
                }
                const className = cn(
                  "group flex min-h-8 w-full items-center gap-2 px-1 py-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-11",
                  isSelected
                    ? "bg-primary/[0.08] text-foreground"
                    : "text-foreground/90 enabled:hover:bg-accent/50",
                  responseDisabled ? "cursor-not-allowed opacity-50" : "cursor-pointer",
                );
                const content = (
                  <>
                    <span className="w-4 shrink-0 text-center text-xs text-muted-foreground tabular-nums group-hover:text-foreground">
                      {shortcutKey !== null ? <kbd aria-hidden>{shortcutKey}</kbd> : null}
                    </span>
                    <div className="flex min-w-0 flex-1 flex-col">
                      <span className="flex flex-wrap items-center gap-1.5 text-sm font-medium leading-snug">
                        {labelContent}
                      </span>
                      {option.description && option.description !== option.label ? (
                        <span className="text-secondary-label text-2xs leading-snug">
                          {option.description}
                        </span>
                      ) : null}
                    </div>
                    <CheckIcon
                      aria-hidden
                      className={cn("size-3.5 shrink-0 text-primary", !isSelected && "invisible")}
                    />
                  </>
                );
                return (
                  <button
                    key={`${activeQuestion.id}:${optionValue}`}
                    type="button"
                    aria-pressed={isSelected}
                    aria-keyshortcuts={shortcutKey?.toString()}
                    data-question-option
                    disabled={responseDisabled}
                    onClick={() => {
                      handleOptionSelection(activeQuestion.id, optionValue);
                    }}
                    className={className}
                  >
                    {content}
                  </button>
                );
              })}
            </div>
          </ComposerBanner.Body>
        </ComposerBanner.Scroll>
      </CollapsiblePanel>
    </Collapsible>
  );
});
