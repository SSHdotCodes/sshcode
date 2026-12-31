import type { ProjectChangeEntryInput } from "@t3tools/contracts";
import { useId, useRef, useState, type FormEvent } from "react";

import { usePrivacyLabel, usePrivacyMode } from "~/hooks/usePrivacyMode";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";

/** Asks for the path of a new entry, or for the new path of one that is there. */
export type EntryNameRequest =
  | { readonly kind: "create"; readonly entryKind: "file" | "directory"; readonly folder: string }
  | { readonly kind: "move"; readonly entryKind: "file" | "directory"; readonly path: string };

/** The part of the path that is most likely typed over: the name without its ending. */
function nameRange(request: EntryNameRequest): readonly [number, number] {
  if (request.kind === "create") return [request.folder.length, request.folder.length];
  const start = request.path.lastIndexOf("/") + 1;
  const dot = request.entryKind === "file" ? request.path.lastIndexOf(".") : -1;
  return [start, dot > start ? dot : request.path.length];
}

export function EntryNameDialog(props: {
  readonly request: EntryNameRequest;
  /** Gives what went wrong, or null once it is done. */
  readonly onSubmit: (change: ProjectChangeEntryInput["change"]) => Promise<string | null>;
  readonly onClose: () => void;
}) {
  const { request } = props;
  // A new file takes the keyboard itself.
  const madeFile = useRef(false);
  const formId = useId();
  const initial = request.kind === "create" ? request.folder : request.path;
  const [path, setPath] = useState(initial);
  const hidden = usePrivacyMode();
  const label = usePrivacyLabel();
  // Keep the selected folder as the destination, outside the editable text. A stand-in
  // must never become part of the new path, even when another window changes the setting.
  const prefix = hidden && request.kind === "create" && path.startsWith(initial) ? initial : "";
  const displayed = hidden && path === initial ? "" : path.slice(prefix.length);
  const placeholder =
    !hidden || !initial
      ? undefined
      : request.kind === "create"
        ? label("Folder", initial.slice(0, -1), initial)
        : label(request.entryKind === "file" ? "File" : "Folder", initial, initial);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const what = request.entryKind === "file" ? "file" : "folder";

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (inFlight.current) return;
    if (request.kind === "move" && path === request.path) return props.onClose();
    const to = request.entryKind === "directory" ? path.replace(/\/+$/, "") : path;
    if (to.slice(to.lastIndexOf("/") + 1).trim() === "" || path === initial) {
      setError("Type a name after the last slash.");
      return;
    }
    inFlight.current = true;
    setBusy(true);
    const failure = await props.onSubmit(
      request.kind === "create"
        ? { kind: "create", path: to, entryKind: request.entryKind }
        : { kind: "move", path: request.path, to },
    );
    inFlight.current = false;
    setBusy(false);
    if (failure !== null) return setError(failure);
    madeFile.current = request.kind === "create" && request.entryKind === "file";
    props.onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !inFlight.current) props.onClose();
      }}
    >
      <DialogPopup className="max-w-md" finalFocus={() => !madeFile.current}>
        <DialogHeader>
          <DialogTitle>
            {request.kind === "create" ? `New ${what}` : `Rename or move ${what}`}
          </DialogTitle>
          <DialogDescription>
            {request.kind === "create"
              ? "Folders in the path that are missing are made as well."
              : hidden
                ? "Enter the new path from the project folder."
                : "Change the folders in the path to move it."}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form id={formId} autoComplete="off" onSubmit={(event) => void submit(event)}>
            <Input
              ref={(input: HTMLInputElement | null) => {
                if (input && document.activeElement !== input) {
                  input.focus();
                  if (!hidden) input.setSelectionRange(...nameRange(request));
                }
              }}
              aria-label="Path in the project"
              aria-invalid={error !== null}
              aria-describedby={error === null ? undefined : `${formId}-error`}
              autoCapitalize="off"
              autoComplete="off"
              autoCorrect="off"
              font="mono"
              readOnly={busy}
              spellCheck={false}
              placeholder={placeholder}
              value={displayed}
              onChange={(event) => {
                setPath(prefix + event.currentTarget.value);
                setError(null);
              }}
            />
            {error !== null ? (
              <p id={`${formId}-error`} role="alert" className="mt-2 text-xs text-destructive">
                {error}
              </p>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={props.onClose}>
            Cancel
          </Button>
          <Button type="submit" form={formId} disabled={busy}>
            {request.kind === "create" ? "Create" : "Rename"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
