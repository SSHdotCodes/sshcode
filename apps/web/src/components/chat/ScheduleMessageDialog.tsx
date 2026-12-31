import { useNowMinuteMs } from "../../hooks/useNowMinute";
import { usePrivacyMode } from "../../hooks/usePrivacyMode";
import { randomUUID } from "../../lib/utils";
import { CommandId, type ThreadContextRecord } from "@t3tools/contracts";
import {
  scheduledMessageInstant,
  scheduledMessageLocalDateTime,
} from "@t3tools/client-runtime/scheduled-message";
import { resolveSnoozePresets } from "@t3tools/client-runtime/state/thread-settled";
import { useRef, useState } from "react";
import { CalendarClockIcon } from "lucide-react";
import { Button, InlineButton } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { useComposerDialogFinalFocus } from "./composerEventScope";
import { promptWithVisibleLabels } from "./composerPromptHistory";

export function ScheduleMessageDialog(props: {
  prompt: string;
  cwd?: string | undefined;
  computer: string;
  editingQueuedMessage?: boolean;
  threadContexts?: readonly ThreadContextRecord[];
  disabledReason: string | null;
  onClose: () => void;
  onSchedule: (runAt: string, commandId: CommandId) => Promise<void>;
  /** Asked for the message at this time of day ("09:00") again and again. */
  onRepeat: (timeOfDay: string) => void;
}) {
  const nowMs = useNowMinuteMs();
  const privacy = usePrivacyMode();
  const finalFocus = useComposerDialogFinalFocus();
  const [when, setWhen] = useState<number | string>(() => nowMs + 3_600_000);
  const selected = scheduledMessageInstant(when, 0);
  const localTime = typeof when === "number" ? scheduledMessageLocalDateTime(when) : when;
  const localNow = scheduledMessageLocalDateTime(nowMs);
  // The browser compares wall times. The second 1:30 can follow the first 1:32.
  const minimum =
    typeof when === "number" && when > nowMs && localTime < localNow ? localTime : localNow;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef(false);
  const [commandId] = useState(() => CommandId.make(randomUUID()));
  // The main window and a pop-out share the draft, even while one is picking a time.
  const [reviewedPrompt] = useState(props.prompt);
  const disabledReason =
    props.disabledReason ??
    (reviewedPrompt !== props.prompt
      ? "The draft changed. Reopen Schedule message to use the new text."
      : null);
  // A repeating task takes a copy. A one-time schedule would consume the draft.
  const canScheduleOnce = !props.editingQueuedMessage && disabledReason === null;
  const submit = async () => {
    if (pending.current || !canScheduleOnce) return;
    const runAt = scheduledMessageInstant(when);
    if (runAt === null) {
      setError("Choose a valid date and time in the future.");
      return;
    }
    pending.current = true;
    setSaving(true);
    setError(null);
    try {
      await props.onSchedule(runAt, commandId);
      props.onClose();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not schedule the message. Your draft is saved.",
      );
    } finally {
      pending.current = false;
      setSaving(false);
    }
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending.current) props.onClose();
      }}
    >
      <DialogPopup finalFocus={finalFocus}>
        <DialogHeader>
          <DialogTitle>Schedule message</DialogTitle>
          <DialogDescription>
            {props.editingQueuedMessage
              ? "This message is already queued. To send it later instead, copy the text, remove the queued message, then schedule the copy."
              : "It goes out at this time. An agent that is still working reads it as it works."}
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex min-h-0 flex-1 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogPanel>
            <div className="space-y-2">
              <Label htmlFor="schedule-message-time">Send on</Label>
              <Input
                id="schedule-message-time"
                type="datetime-local"
                nativeInput
                value={localTime}
                disabled={saving}
                min={minimum}
                onChange={(event) => {
                  setWhen(event.target.value);
                  setError(null);
                }}
              />
              <ToggleGroup
                aria-label="Usual times"
                className="max-w-full flex-wrap"
                value={selected === null ? [] : [selected]}
                disabled={saving}
                onValueChange={([time]) => {
                  // A click on the one that is set takes nothing away.
                  if (time === undefined) return;
                  setWhen(Date.parse(time));
                  setError(null);
                }}
              >
                {resolveSnoozePresets(new Date(nowMs)).map((preset) => (
                  <Toggle key={preset.id} value={preset.snoozedUntil}>
                    {preset.label}
                  </Toggle>
                ))}
              </ToggleGroup>
              <p className="text-xs text-muted-foreground">
                Time zone:{" "}
                {new Intl.DateTimeFormat().resolvedOptions().timeZone.replaceAll("_", " ")}. You can
                close the app. If {props.computer} is offline, the message waits until it is back.
              </p>
              {disabledReason === null ? (
                <p className="text-xs">
                  <InlineButton
                    tone="muted"
                    disabled={saving}
                    onClick={() => {
                      props.onClose();
                      props.onRepeat(localTime.slice(11, 16) || "09:00");
                    }}
                  >
                    Repeat this message…
                  </InlineButton>
                </p>
              ) : null}
            </div>
            {props.prompt.trim() ? (
              <div className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-muted/30 p-3 text-sm">
                {promptWithVisibleLabels(
                  props.prompt,
                  props.threadContexts,
                  privacy,
                  false,
                  props.cwd,
                )}
              </div>
            ) : !disabledReason ? (
              <div className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-muted/30 p-3 text-sm text-muted-foreground">
                Write a message in the composer first.
              </div>
            ) : null}
            {disabledReason ? (
              // Nothing went wrong yet: this says what to do first.
              <p role="status" className="text-sm text-muted-foreground">
                {disabledReason}
              </p>
            ) : error ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={saving} onClick={props.onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={saving || !canScheduleOnce}>
              <CalendarClockIcon />
              {saving ? "Scheduling…" : "Schedule message"}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
