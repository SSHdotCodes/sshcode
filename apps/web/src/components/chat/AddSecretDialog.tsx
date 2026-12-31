import { useAtomValue } from "@effect/atom-react";
import { composerSecretInput, apiKeySaveError } from "@t3tools/client-runtime/secret-request";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Redacted from "effect/Redacted";
import { ShieldCheckIcon } from "lucide-react";
import { useId, useRef, useState, type FormEvent } from "react";

import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SecretInput } from "../settings/SecretInput";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { useComposerDialogFinalFocus } from "./composerEventScope";

/**
 * Saves an API key directly from the composer into the same Settings › Providers › API keys
 * store used by `ApiKeysSettings`. The value stays only inside this dialog's
 * state and the redacted RPC payload: it is cleared on submit, wiped in
 * `finally`, never logged or persisted, and only `onSaved(name)` leaves here.
 */
export function AddSecretDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly onSaved: (name: string) => void;
  readonly onClose: () => void;
}) {
  const formId = useId();
  const finalFocus = useComposerDialogFinalFocus();
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);

  const permitted = useAtomValue(serverEnvironment.saveApiKey.permissionAtom(props.environmentId));
  const ownerAccess = useAtomValue(environmentSession.ownerAccessAtom(props.environmentId));
  const remote = ownerAccess === "t3-connect" || ownerAccess === "not-owner";
  const allowed = permitted && !remote;

  const save = useAtomCommand(serverEnvironment.saveApiKey, {
    label: "save api key",
    // Failure causes may contain the redacted request payload; keep them out of console logs and telemetry.
    reportFailure: false,
    reportDefect: false,
  });

  const handleClose = () => {
    if (inFlight.current) return;
    setValue("");
    props.onClose();
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!allowed || inFlight.current) return;
    const prepared = composerSecretInput(name, value);
    if ("error" in prepared) {
      setError(prepared.error);
      return;
    }
    inFlight.current = true;
    setBusy(true);
    setValue("");
    setError(null);
    try {
      const result = await save({
        environmentId: props.environmentId,
        input: prepared.input,
      });
      if (result._tag === "Success") {
        props.onSaved(prepared.name);
        props.onClose();
        return;
      }
      setError(apiKeySaveError(squashAtomCommandFailure(result)));
    } catch (caught) {
      setError(apiKeySaveError(caught));
    } finally {
      Redacted.wipeUnsafe(prepared.input.secret);
      inFlight.current = false;
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) handleClose();
      }}
    >
      <DialogPopup className="max-w-md" finalFocus={finalFocus}>
        <DialogHeader>
          <DialogTitle>Add a secret</DialogTitle>
          <DialogDescription>
            Saved in Settings › Providers for private chats. Only{" "}
            <span className="font-mono">{`{{NAME}}`}</span> is added to this message.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            autoComplete="off"
            className="grid gap-3"
            onSubmit={(event) => void handleSubmit(event)}
          >
            <div className="grid gap-1.5">
              <label className="text-sm font-medium" htmlFor={`${formId}-name`}>
                Key name
              </label>
              <Input
                id={`${formId}-name`}
                font="mono"
                autoFocus
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                placeholder="SERVICE_API_KEY"
                disabled={!allowed || busy}
                value={name}
                onChange={(event) => {
                  // Typed as people write it: "openai key" becomes OPENAI_KEY.
                  setName(event.currentTarget.value.toUpperCase().replace(/[\s-]+/g, "_"));
                  if (error !== null) setError(null);
                }}
              />
            </div>
            <div className="grid gap-1.5">
              <label className="text-sm font-medium" htmlFor={`${formId}-value`}>
                Value
              </label>
              <SecretInput
                id={`${formId}-value`}
                data-1p-ignore
                data-bwignore
                data-lpignore="true"
                autoCapitalize="off"
                autoCorrect="off"
                placeholder="Paste the secret"
                disabled={!allowed || busy}
                value={value}
                onChange={(event) => {
                  setValue(event.currentTarget.value);
                  if (error !== null) setError(null);
                }}
              />
            </div>
            {remote ? (
              <p role="alert" className="text-xs text-warning-foreground">
                Save keys on the computer running SSHCode.{" "}
                {ownerAccess === "not-owner"
                  ? "This window isn’t signed in as its owner."
                  : "Keys are saved only from a direct connection."}
              </p>
            ) : error !== null ? (
              <p role="alert" className="text-xs text-destructive">
                {error}
              </p>
            ) : null}
            <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <ShieldCheckIcon className="size-3.5 shrink-0" aria-hidden />
              Stored securely, never shown to the agent
            </p>
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={handleClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            form={formId}
            disabled={busy || !allowed || !name.trim() || !value.trim()}
          >
            {busy ? "Saving…" : "Save and insert"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
