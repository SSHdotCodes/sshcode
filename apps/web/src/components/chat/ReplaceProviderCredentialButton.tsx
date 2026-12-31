import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { gotNoAnswer } from "@t3tools/client-runtime/errors";
import { isUnanswered } from "@t3tools/client-runtime/state/send-once";
import {
  type OrchestrationV2Run,
  type OrchestrationV2AppThread,
  type ProviderCredentialRecovery,
  type RunId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { ArrowUpRightIcon } from "lucide-react";
import { useContext, useEffect, useId, useRef, useState } from "react";

import { serverEnvironment } from "../../state/server";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "../../state/threads";
import { sendOnce, sentMessageIds } from "../../state/sendOnce";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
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

/** Keeps credential entry local to the latest failed run, including on desktop. */
export function ReplaceProviderCredentialButton(props: {
  readonly threadRef: ScopedThreadRef;
  readonly runId: RunId;
}) {
  const run = useAtomValue(environmentThreadDetails.threadAtom(props.threadRef), (detail) => {
    const latest = detail?.projection.runs.at(-1);
    return latest?.id === props.runId && latest.status === "failed" ? latest : null;
  });
  const thread = useAtomValue(
    environmentThreadDetails.threadAtom(props.threadRef),
    (detail) => detail?.projection.thread ?? null,
  );
  const latestFailed = useAtomValue(
    environmentThreadShells.threadShellAtom(props.threadRef),
    (shell) => shell?.latestRun?.runId === props.runId && shell.latestRun.status === "failed",
  );
  const allowed = useAtomValue(
    serverEnvironment.replaceProviderCredential.permissionAtom(props.threadRef.environmentId),
  );
  const [open, setOpen] = useState(false);
  if (
    !allowed ||
    !latestFailed ||
    thread === null ||
    run?.id !== props.runId ||
    run.status !== "failed" ||
    run.credentialRecovery === undefined
  )
    return null;

  return (
    <>
      <Button type="button" size="xs" onClick={() => setOpen(true)}>
        Replace API key
      </Button>
      {open ? (
        <ReplaceCredentialDialog
          key={run.credentialRecovery.credentialRef}
          threadRef={props.threadRef}
          run={run}
          thread={thread}
          recovery={run.credentialRecovery}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}

// Never display the error itself here. It can include the key.
function recoveryFailure(keySaved: boolean, unanswered: boolean) {
  if (keySaved) {
    return unanswered
      ? "“Continue” may have arrived. Check the chat before trying again."
      : "The key is saved, but the message was not sent again. Try again.";
  }
  return unanswered
    ? "SSHCode couldn’t confirm that the key was saved. Try again with the same key."
    : "Could not save the API key. Try again.";
}

function ReplaceCredentialDialog(props: {
  readonly threadRef: ScopedThreadRef;
  readonly run: OrchestrationV2Run;
  readonly thread: Pick<OrchestrationV2AppThread, "runtimeMode" | "interactionMode">;
  readonly recovery: ProviderCredentialRecovery;
  readonly onClose: () => void;
}) {
  // Credential-bearing failures stay out of the command reporter.
  const registry = useContext(RegistryContext);
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
    reportDefect: false,
  });
  const [value, setValue] = useState("");
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  // False once closed, replaced by newer work, or while its chat is hidden: nothing is sent then.
  const active = useRef(true);
  const inputId = useId();
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const close = () => {
    active.current = false;
    setValue("");
    props.onClose();
  };
  const submit = async () => {
    if (inFlight.current || (!saved && !value.trim())) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    let keySaved = saved;
    try {
      if (!keySaved) {
        const result = await serverEnvironment.replaceProviderCredential.run(registry, {
          environmentId: props.threadRef.environmentId,
          input: { credentialRef: props.recovery.credentialRef, value: value.trim() },
        });
        if (result._tag !== "Success") {
          setError(recoveryFailure(false, isUnanswered(result)));
          return;
        }
        keySaved = true;
        setValue("");
        setSaved(true);
      }
      if (!active.current) return;
      const words = ["continue", props.threadRef.environmentId, props.run.id];
      const result = await sendOnce(words, (id) => {
        const { commandId, messageId } = sentMessageIds(id);
        return startTurn({
          environmentId: props.threadRef.environmentId,
          input: {
            commandId,
            threadId: props.threadRef.threadId,
            continueWorkOfRunId: props.run.id,
            message: { messageId, role: "user", text: "Continue.", attachments: [] },
            modelSelection: props.run.modelSelection,
            runtimeMode: props.thread.runtimeMode,
            interactionMode: props.thread.interactionMode,
            dispatchMode: "auto",
          },
        });
      });
      if (result._tag !== "Success") setError(recoveryFailure(true, isUnanswered(result)));
      // Closed by hand, it may have been opened again since.
      else if (active.current) close();
    } catch (cause) {
      setError(recoveryFailure(keySaved, gotNoAnswer(cause)));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <DialogPopup>
        {/* The popup lays out header, panel and footer as a column; the form
            must keep that column, or the footer slips out of the card. */}
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>Replace API key</DialogTitle>
            <DialogDescription>{props.recovery.label}</DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {!saved ? (
              <div className="space-y-2">
                <div className="flex items-baseline justify-between gap-3">
                  <label htmlFor={inputId} className="text-sm font-medium">
                    New API key
                  </label>
                  {props.recovery.consoleUrl ? (
                    <a
                      href={props.recovery.consoleUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-0.5 text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                    >
                      Get API key
                      <ArrowUpRightIcon aria-hidden="true" className="size-3.5" />
                    </a>
                  ) : null}
                </div>
                <Input
                  id={inputId}
                  type="password"
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  value={value}
                  onChange={(event) => setValue(event.target.value)}
                  disabled={busy}
                  autoFocus
                />
                {props.recovery.alsoUsedBy.length > 0 ? (
                  <p className="text-xs text-muted-foreground">
                    Also used by: {props.recovery.alsoUsedBy.join(", ")}
                  </p>
                ) : null}
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">API key saved.</p>
            )}
            {error ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={close}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy || (!saved && !value.trim())}>
              {busy
                ? saved
                  ? "Sending again…"
                  : "Saving…"
                : saved
                  ? "Try again"
                  : "Save and try again"}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
