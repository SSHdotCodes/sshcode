import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { BOT_SEND_NOTE_MAX } from "@t3tools/contracts";
import { useId, useState } from "react";

import { useKeptMessage } from "../../hooks/useKeptMessage";
import { privateNameNow, usePrivacyLabel } from "../../hooks/usePrivacyMode";
import { readThreadShell } from "../../state/entities";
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
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { BotAvatar } from "./BotAvatar";
import { BotSheetHost } from "./BotSheet";
import { displayBot } from "./botName";
import { closeSendToBot, useSendToBotRequest, type SendToBotRequest } from "./botRequests";
import { environmentBotsAtom, useBotCommand } from "./useBots";

/** Every bot dialog, mounted once at the root. Renders nothing until one is asked for. */
export function BotDialogsHost() {
  return (
    <>
      <BotSheetHost />
      <SendToBotDialogHost />
    </>
  );
}

function SendToBotDialogHost() {
  const request = useSendToBotRequest((state) => state.request);
  if (request === null) return null;
  const box = `send-bot-${encodeURIComponent(request.botId)}:${scopedThreadKey(request)}`;
  return <SendToBotDialog key={box} box={box} request={request} />;
}

function SendToBotDialog({
  request,
  box,
}: {
  readonly request: SendToBotRequest;
  readonly box: string;
}) {
  const id = useId();
  const runBotCommand = useBotCommand();
  const { text: note, setText: setNote, clearSent } = useKeptMessage(box);
  const [sending, setSending] = useState(false);
  const savedBot = useAtomValue(environmentBotsAtom(request.environmentId)).list.find(
    (candidate) => candidate.id === request.botId,
  );
  const privateLabel = usePrivacyLabel();
  const chatTitle = privateLabel(
    "Chat",
    request.threadId,
    readThreadShell({ environmentId: request.environmentId, threadId: request.threadId })?.title ??
      "this chat",
  );
  const bot = savedBot && displayBot(savedBot, privateLabel);
  const trimmed = note.trim();
  const over = trimmed.length - BOT_SEND_NOTE_MAX;

  const send = async () => {
    if (sending || over > 0 || !bot || !savedBot) return;
    setSending(true);
    const result = await runBotCommand(
      request.environmentId,
      {
        type: "send",
        botId: bot.id,
        threadId: request.threadId,
        ...(trimmed ? { note: trimmed } : {}),
      },
      `Couldn't send to ${bot.name}`,
    );
    setSending(false);
    if (!result.ok) return;
    if (clearSent() && useSendToBotRequest.getState().request === request) closeSendToBot();
    toastManager.add({
      type: "success",
      title: `Sent to ${privateNameNow("Bot", savedBot.id, savedBot.name)}`,
    });
  };

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : closeSendToBot())}>
      <DialogPopup className="max-w-sm">
        <DialogHeader>
          <div className="flex items-center gap-3">
            {bot && <BotAvatar color={bot.color} size={36} animate={false} />}
            <div className="min-w-0">
              <DialogTitle>{bot ? `Send to ${bot.name}` : "Bot unavailable"}</DialogTitle>
              <DialogDescription>
                {bot ? `${bot.name} gets a link to ${chatTitle}.` : "You can still copy your note."}
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>
        <DialogPanel>
          <Textarea
            id={`${id}-note`}
            aria-label="Note"
            autoFocus
            value={note}
            disabled={sending}
            readOnly={!bot}
            aria-invalid={over > 0}
            placeholder="Add a note (optional)"
            rows={3}
            onChange={(event) => setNote(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                if (!event.repeat) void send();
              }
            }}
          />
          {over > 0 ? (
            <p role="alert" className="text-xs text-destructive">
              {over} over {BOT_SEND_NOTE_MAX}
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={closeSendToBot}>
            Cancel
          </Button>
          <Button disabled={!bot || sending || over > 0} onClick={() => void send()}>
            Send
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
