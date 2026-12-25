import { usePrivacyLabel } from "../../hooks/usePrivacyMode";
import type { ScopedThreadRef } from "@t3tools/contracts";
import {
  presentSessionBoxCached,
  sessionBoxFacesFor,
  sessionBoxFaceThreads,
} from "@t3tools/client-runtime/state/session-boxes";
import { useMemo } from "react";

import { useThreadShell, useTopLevelThreadShells } from "../../state/entities";
import { useThreadAppearance } from "../../state/threadAppearance";
import { toastManager } from "../ui/toast";
import {
  ChatLookDialog,
  type ChatLookCurrent,
  type ChatLookPicture,
  type ChatLookValue,
} from "./ChatLookDialog";
import { rowAuraBase } from "./RowAura";

/** The look dialog for one chat, reading and saving its stored appearance. */
export function ChatLookDialogFor({
  threadRef,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const shell = useThreadShell(threadRef);
  const privateLabel = usePrivacyLabel();
  const allThreads = useTopLevelThreadShells();
  const look = useThreadAppearance(threadRef.environmentId, threadRef.threadId);
  const faces = useMemo(() => sessionBoxFacesFor(sessionBoxFaceThreads(allThreads)), [allThreads]);
  const base = useMemo(() => {
    if (shell === null) return undefined;
    const now = Math.floor(Date.now() / 60_000) * 60_000;
    return rowAuraBase(
      shell,
      presentSessionBoxCached(shell, {
        now,
        unseen: false,
        compact: true,
        face: faces.get(shell.id),
      }),
    );
  }, [shell, faces]);
  if (shell === null || base === undefined) return null;

  const setting = look.pictureSetting;
  const shownUrl = look.rowAuraProps.picture;
  const picture: ChatLookPicture =
    setting.kind === "image" ? { kind: "custom", url: shownUrl } : { kind: setting.kind };
  const pictureColor = look.picture.kind === "image" ? (look.picture.color ?? null) : null;
  const current: ChatLookCurrent = {
    suggested: look.suggestedBackground,
    effect: look.background.effect,
    color: look.background.color,
    picture,
    autoPictureUrl: setting.kind === "auto" ? shownUrl : null,
    autoPictureColor: setting.kind === "none" || setting.kind === "topic" ? null : pictureColor,
  };

  const save = async (next: ChatLookValue) => {
    try {
      if (next.effect !== current.effect || next.color !== current.color) {
        await look.setThreadBackground(
          next.effect === "auto" && next.color === "auto"
            ? null
            : { effect: next.effect, color: next.color as "auto" | `#${string}` },
        );
      }
      const pick = next.picture;
      if (pick.kind === "upload") await look.setThreadPicture({ kind: "upload", file: pick.file });
      else if (pick.kind !== "custom" && pick.kind !== current.picture.kind) {
        if (pick.kind === "auto") await look.clearThreadPicture();
        else await look.setThreadPicture({ kind: pick.kind });
      }
    } catch (cause) {
      toastManager.add({
        type: "error",
        title: "Could not change the chat's look",
        description: cause instanceof Error ? cause.message : undefined,
      });
      throw cause;
    }
  };

  return (
    <ChatLookDialog
      title={privateLabel("Chat", shell.id, shell.title)}
      seed={shell.id}
      base={base}
      current={current}
      onSave={save}
      onClose={onClose}
    />
  );
}
