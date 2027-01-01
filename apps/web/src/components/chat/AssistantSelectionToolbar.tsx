import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  MessageId,
  type AssistantCitation,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { isUnconfirmed } from "@t3tools/client-runtime/state/send-once";
import { ListChecksIcon, MessagesSquareIcon, QuoteIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useAddNote, useNotesComputer } from "~/hooks/useNotes";
import { usePrivacyLabel } from "~/hooks/usePrivacyMode";
import {
  captureAssistantTextSelection,
  type AssistantCitationSourceAnchor,
} from "~/lib/assistantTextSelection";
import { useKeptViewHidden } from "~/lib/keptViewHidden";
import {
  observeSelectionActions,
  resolveSelectionActionPosition,
  type SelectionActionPoint,
} from "~/lib/selectionActions";
import { useEnvironment } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";

function SaveSelectionToNotes({
  citation,
  dismiss,
}: {
  citation: AssistantCitation;
  dismiss: () => void;
}) {
  const { environmentId } = citation;
  const allowed = useAtomValue(serverEnvironment.mutateNotes.permissionAtom(environmentId));
  const computer = useEnvironment(environmentId);
  const privateLabel = usePrivacyLabel();
  const add = useAddNote(environmentId);
  const [, selectComputer] = useNotesComputer();
  const navigate = useNavigate();
  if (!allowed || !computer) return null;
  const text = citation.text.trim();
  const tooLong = text.length > 10_000;
  const offline = computer.connection.phase !== "connected";
  const destination = privateLabel("Computer", environmentId, computer.label);
  const save = async () => {
    // Leave the native selection intact. The save may fail, or a new selection may
    // already have replaced it when the answer arrives.
    dismiss();
    const result = await add(text);
    if (result._tag !== "Success") {
      toastManager.add({
        type: "error",
        title: isUnconfirmed(result)
          ? "Couldn’t confirm the save. Check Notes."
          : "Couldn’t save to Notes",
      });
      return;
    }
    const toastId = toastManager.add({
      type: "success",
      title: "Saved to Notes",
      actionProps: {
        children: "Open Notes",
        onClick: () => {
          toastManager.close(toastId);
          selectComputer(environmentId);
          void navigate({ to: "/notes" });
        },
      },
    });
  };
  const label = tooLong
    ? "Shorten the selection to save it to Notes"
    : offline
      ? "Reconnect to save to Notes"
      : "Save selection to Notes";
  return (
    <Button
      type="button"
      size="xs"
      variant="glass"
      disabled={tooLong || offline}
      aria-label={label}
      title={tooLong || offline ? label : `Save to Notes on ${destination}`}
      onClick={() => void save()}
    >
      <ListChecksIcon aria-hidden className="size-3.5" />
      Save to Notes
    </Button>
  );
}

export function AssistantSelectionToolbar({
  viewport,
  threadRef,
  onCite,
  onAskAbout,
}: {
  viewport: HTMLElement | null;
  threadRef: ScopedThreadRef;
  onCite: (citation: AssistantCitation, sourceAnchor: AssistantCitationSourceAnchor) => boolean;
  /** Opens a side question about the selected text; absent where there is no side chat. */
  onAskAbout?: ((text: string) => void) | undefined;
}) {
  const viewHidden = useKeptViewHidden();
  const [selection, setSelection] = useState<{
    citation: AssistantCitation;
    position: SelectionActionPoint;
    sourceAnchor: AssistantCitationSourceAnchor;
  } | null>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const actionsRef = useRef<ReturnType<typeof observeSelectionActions> | null>(null);

  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar || !selection) return;
    const rect = toolbar.getBoundingClientRect();
    toolbar.style.left = `${Math.max(8, Math.min(selection.position.x, window.innerWidth - rect.width - 8))}px`;
    toolbar.style.top = `${Math.max(8, Math.min(selection.position.y, window.innerHeight - rect.height - 8))}px`;
  }, [selection]);

  useEffect(() => {
    if (!viewport) return;
    const clear = () => setSelection(null);
    const update = (pointer: SelectionActionPoint | null) => {
      const nativeSelection = window.getSelection();
      const captured = captureAssistantTextSelection(viewport, nativeSelection);
      const messageId = captured?.source.dataset.assistantCitationSource;
      if (!captured || !messageId) {
        clear();
        return;
      }
      const rect = captured.range.getBoundingClientRect();
      const viewportRect = viewport.getBoundingClientRect();
      if (rect.bottom < viewportRect.top || rect.top > viewportRect.bottom || rect.width === 0) {
        clear();
        return;
      }
      const rects = captured.range.getClientRects();
      const pointerOnText =
        pointer !== null &&
        Array.from(rects).some(
          (line) =>
            pointer.x >= line.left - 8 &&
            pointer.x <= line.right + 8 &&
            pointer.y >= line.top - 8 &&
            pointer.y <= line.bottom + 8,
        );
      setSelection({
        sourceAnchor: { source: captured.source, range: captured.range, viewport },
        citation: {
          version: 1,
          ...threadRef,
          messageId: MessageId.make(messageId),
          ...captured.selector,
        },
        position: resolveSelectionActionPosition({
          bounds: viewportRect,
          selectionRect: rects.item(rects.length - 1) ?? rect,
          pointer: pointerOnText ? pointer : null,
          viewport: { width: window.innerWidth, height: window.innerHeight },
        }),
      });
    };
    const actions = observeSelectionActions({
      element: viewport,
      getActionElement: () => toolbarRef.current,
      onSelection: update,
      onDismiss: clear,
    });
    actionsRef.current = actions;
    const focusActions = (event: KeyboardEvent) => {
      const toolbar = toolbarRef.current;
      if (
        event.key !== "Tab" ||
        event.shiftKey ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.isComposing ||
        event.defaultPrevented ||
        !toolbar ||
        toolbar.contains(event.target as Node)
      ) {
        return;
      }
      const first = toolbar.querySelector<HTMLButtonElement>("button:not(:disabled)");
      if (!first) return;
      event.preventDefault();
      event.stopPropagation();
      first.focus({ preventScroll: true });
    };
    document.addEventListener("keydown", focusActions, true);
    document.addEventListener("selectionchange", actions.selectionChanged);
    return () => {
      document.removeEventListener("keydown", focusActions, true);
      document.removeEventListener("selectionchange", actions.selectionChanged);
      actions.dispose();
      actionsRef.current = null;
    };
  }, [threadRef, viewport]);

  if (!selection) return null;
  const tooLong = selection.citation.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH;
  const dismiss = () => {
    actionsRef.current?.cancel();
    setSelection(null);
  };
  const cite = () => {
    if (tooLong || !onCite(selection.citation, selection.sourceAnchor)) return false;
    window.getSelection()?.removeAllRanges();
    dismiss();
    return true;
  };
  const askAbout = () => {
    if (!onAskAbout) return;
    const text = selection.citation.text;
    window.getSelection()?.removeAllRanges();
    dismiss();
    onAskAbout(text);
  };
  return createPortal(
    <div
      ref={toolbarRef}
      hidden={viewHidden}
      role="toolbar"
      aria-label="Selection actions"
      className="fixed z-50 flex w-max max-w-[calc(100vw-1rem)] flex-wrap items-center gap-1 [-webkit-app-region:no-drag]"
      style={{ left: selection.position.x, top: selection.position.y }}
      onPointerDown={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          dismiss();
        }
      }}
    >
      <Button
        type="button"
        size="xs"
        variant="glass"
        disabled={tooLong}
        aria-label={tooLong ? "Selection is too long to cite" : "Cite selection in composer"}
        onClick={cite}
      >
        <QuoteIcon aria-hidden="true" className="size-3.5" />
        {tooLong ? "Shorten selection" : "Cite"}
      </Button>
      {onAskAbout ? (
        <Button
          type="button"
          size="xs"
          variant="glass"
          aria-label="Ask about the selection in a side chat"
          onClick={askAbout}
        >
          <MessagesSquareIcon aria-hidden="true" className="size-3.5" />
          Ask about this
        </Button>
      ) : null}
      <SaveSelectionToNotes citation={selection.citation} dismiss={dismiss} />
    </div>,
    document.body,
  );
}
