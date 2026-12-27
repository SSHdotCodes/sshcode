import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  TELL_SUBAGENT_FAILED,
  tellSubagentWords,
} from "@t3tools/client-runtime/state/subagent-list";
import { MessageSquareIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { useKeptText } from "~/hooks/useKeptText";
import { threadEnvironment } from "../../state/threads";
import { sentMessageIds, useSendOnce } from "../../state/sendOnce";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { Textarea } from "../ui/textarea";
import { Spinner } from "../ui/spinner";
import { ThreadDetailsControl } from "./ThreadDetailsControl";

/** Tells one subagent something from the list, without opening its chat. */
export function TellSubagentButton(props: {
  readonly child: Pick<
    EnvironmentThreadShell,
    "environmentId" | "id" | "runtimeMode" | "interactionMode"
  >;
  readonly title: string;
  readonly working: boolean;
  /** Must keep its identity between renders. */
  readonly onOpenChange: (open: boolean) => void;
}) {
  const { child, onOpenChange, title } = props;
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    onOpenChange(true);
    return () => onOpenChange(false);
  }, [onOpenChange, open]);
  // Closing the box does not lose what was typed, nor does its row being redrawn elsewhere when
  // the subagent finishes.
  const [draft, setDraft] = useKeptText(
    `tell-subagent:${threadKey({ environmentId: child.environmentId, threadId: child.id })}`,
  );
  const { sendOnce, edited } = useSendOnce();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const text = draft.trim();
  const words = tellSubagentWords(props.working);
  const send = async () => {
    if (text === "" || sending) return;
    setSending(true);
    setError(null);
    const result = await sendOnce([child.environmentId, child.id, text], (id) => {
      const { commandId, messageId } = sentMessageIds(id);
      return startTurn({
        environmentId: child.environmentId,
        input: {
          commandId,
          threadId: child.id,
          message: { messageId, role: "user", text, attachments: [] },
          runtimeMode: child.runtimeMode,
          interactionMode: child.interactionMode,
          dispatchMode: "auto",
        },
      });
    });
    setSending(false);
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      const cause = squashAtomCommandFailure(result);
      setError(
        cause instanceof Error && cause.message.length > 0 ? cause.message : TELL_SUBAGENT_FAILED,
      );
      return;
    }
    setDraft("");
    setOpen(false);
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <ThreadDetailsControl
            size="icon-xs"
            variant="ghost"
            part="icon"
            aria-label={`Message ${title}`}
          />
        }
      >
        <MessageSquareIcon aria-hidden className="size-3.5" />
      </PopoverTrigger>
      <PopoverPopup side="left" align="start" width="lg">
        <form
          className="flex flex-col gap-2.5"
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        >
          <PopoverTitle>
            <span className="block truncate">{title}</span>
          </PopoverTitle>
          <Textarea
            autoFocus
            size="sm"
            value={draft}
            disabled={sending}
            placeholder={words.placeholder}
            aria-label={`Message to ${title}`}
            onChange={(event) => {
              edited();
              setDraft(event.currentTarget.value);
              if (error !== null) setError(null);
            }}
            onKeyDown={(event) => {
              // As in the composer: Return sends, Shift+Return adds a line.
              if (
                event.key === "Enter" &&
                !event.shiftKey &&
                !event.nativeEvent.isComposing &&
                event.keyCode !== 229
              ) {
                event.preventDefault();
                void send();
              }
            }}
          />
          <div className="flex items-center justify-between gap-3">
            {error === null ? (
              <p className="min-w-0 text-2xs text-muted-foreground">{words.effect}</p>
            ) : (
              <p role="alert" className="min-w-0 text-2xs text-destructive">
                {error}
              </p>
            )}
            <Button type="submit" size="sm" className="shrink-0" disabled={text === "" || sending}>
              {sending ? <Spinner aria-hidden size="sm" /> : null}
              Send
            </Button>
          </div>
        </form>
      </PopoverPopup>
    </Popover>
  );
}
