import { useEffect, useSyncExternalStore } from "react";

import {
  completeConfirmDialogClose,
  readConfirmDialogState,
  registerConfirmDialogHost,
  respondToConfirmDialog,
  subscribeConfirmDialog,
} from "../confirmDialog";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "./ui/alert-dialog";
import { Button } from "./ui/button";
import { restoreSidebarFocus } from "./sidebar/restoreSidebarFocus";

type ConfirmationCopy = {
  readonly title: string;
  readonly description: string | null;
};

// Name the action on the button when the question leads with it ("Delete chat?"
// -> "Delete"). "Cancel …?" keeps "Confirm" so it can't read like the Cancel button.
const CONFIRM_VERB =
  /^(delete|remove|archive|restore|roll back|discard|stop|revoke|reset|clear|replace|overwrite|disconnect|sign out|unpair|forget|quit|restart|move|merge|rename|install|update|rotate|close|send|save|allow|switch|check out)\b/i;

export function confirmButtonLabel(title: string): string {
  const verb = CONFIRM_VERB.exec(title.trim())?.[1];
  return verb === undefined
    ? "Confirm"
    : verb.charAt(0).toUpperCase() + verb.slice(1).toLowerCase();
}

function resolveConfirmDialogCopy(message: string): ConfirmationCopy {
  const normalizedMessage = message.trim();
  const lines = normalizedMessage.split("\n");
  const questionLineIndex = lines.findIndex((line) => line.trim().endsWith("?"));

  if (questionLineIndex >= 0) {
    const title = lines[questionLineIndex]!.trim();
    const description = lines
      .filter((_, index) => index !== questionLineIndex)
      .join("\n")
      .trim();
    return { title, description: description || null };
  }

  const questionMarkIndex = normalizedMessage.indexOf("?");
  if (questionMarkIndex >= 0) {
    return {
      title: normalizedMessage.slice(0, questionMarkIndex + 1).trim(),
      description: normalizedMessage.slice(questionMarkIndex + 1).trim() || null,
    };
  }

  return {
    title: "Confirm action",
    description: normalizedMessage || "This action requires your confirmation.",
  };
}

// The server can remove the row while the confirmation is still fading out.
// Remember its list before the dialog takes focus, while both are still mounted.
function rememberSidebarRow(popup: HTMLElement | null) {
  if (!popup) return;
  const row = document.activeElement?.closest("[data-sidebar-thread-row]");
  if (!row) return;
  const list = row.closest('[data-sidebar="content"]');
  return () => restoreSidebarFocus(row, list);
}

export function ConfirmDialogHost() {
  const state = useSyncExternalStore(
    subscribeConfirmDialog,
    readConfirmDialogState,
    readConfirmDialogState,
  );

  useEffect(() => registerConfirmDialogHost(), []);

  const copy = resolveConfirmDialogCopy(state.status === "idle" ? "" : state.message);
  const confirmVariant = state.status === "idle" ? "default" : state.variant;
  const choices = state.status === "idle" ? undefined : state.choices;
  const onCancel = () => respondToConfirmDialog(false);
  const onConfirm = () => respondToConfirmDialog(true);

  return (
    <AlertDialog
      open={state.status === "confirming"}
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
      onOpenChangeComplete={(open) => {
        if (!open) completeConfirmDialogClose();
      }}
    >
      <AlertDialogPopup aboveMedia ref={rememberSidebarRow}>
        <AlertDialogHeader>
          <AlertDialogTitle>{copy.title}</AlertDialogTitle>
          {copy.description ? (
            <AlertDialogDescription className="whitespace-pre-line">
              {copy.description}
            </AlertDialogDescription>
          ) : null}
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
          {choices ? (
            choices.map((choice) => (
              <Button
                key={choice.id}
                variant={choice.variant}
                onClick={() => respondToConfirmDialog(choice.id)}
              >
                {choice.label}
              </Button>
            ))
          ) : (
            <Button variant={confirmVariant} onClick={onConfirm}>
              {confirmButtonLabel(copy.title)}
            </Button>
          )}
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
