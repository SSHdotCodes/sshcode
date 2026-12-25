import { useEffect, useMemo, useRef, useState } from "react";
import { CommandId, type ThreadLinkError, type ThreadLinkRemoteShell } from "@t3tools/contracts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  linkWriteWarning,
  remoteLinkErrorText,
  remoteLinkFolderAccess,
  remoteLinkPeerName,
} from "@t3tools/client-runtime/thread-links";
import { visibleGuestPrompt } from "@t3tools/shared/guestPrompt";
import {
  remoteThreadLinkEntries,
  supportsRemoteThreadLinks,
} from "@t3tools/client-runtime/thread-links";
import { usePrivacyLabel } from "~/hooks/usePrivacyMode";
import { useServerConfigs, useThreadShell } from "~/state/entities";
import { useConnectedEnvironmentIds } from "~/state/environments";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { randomUUID } from "~/lib/utils";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { ComposerBanner } from "./ComposerBanner";

type RemoteThreadLinkEntry = ReturnType<typeof remoteThreadLinkEntries>[number];

function failureText(result: AtomCommandResult<unknown, unknown>) {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return null;
  const cause = squashAtomCommandFailure(result);
  if (cause instanceof Error) {
    const reason = (cause as Partial<Pick<ThreadLinkError, "reason">>).reason;
    return remoteLinkErrorText({ message: cause.message, ...(reason ? { reason } : {}) });
  }
  return "Could not update this link.";
}

function cardClassName(ended: boolean, framed: boolean) {
  if (!framed) return "grid w-full gap-2";
  return `grid w-full gap-3 rounded-lg border p-4 ${
    ended ? "border-border/60 bg-muted/20 text-muted-foreground" : "border-border bg-card"
  }`;
}

/** Full-width approval card shown to the invite host before the link becomes active. */
export function RemoteLinkRequestCard({
  environmentId,
  threadId,
  linkId,
  remote,
  onDeclined,
  framed = true,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly linkId: CommandId;
  readonly remote: ThreadLinkRemoteShell;
  readonly onDeclined?: () => void;
  readonly framed?: boolean;
}) {
  const remoteCommand = useAtomCommand(serverEnvironment.threadLinksRemote);
  const [busy, setBusy] = useState<"approve" | "decline" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ended = remote.state === "ended";
  const privateLabel = usePrivacyLabel();
  const name = privateLabel("Chat", linkId, remoteLinkPeerName(remote));

  const answer = async (action: "approve" | "decline") => {
    setBusy(action);
    setError(null);
    const result = await remoteCommand({
      environmentId,
      input: {
        action,
        commandId: CommandId.make(randomUUID()),
        threadId,
        linkId,
        ...(action === "approve" && remote.policy.folderWrite === true
          ? { folderWrite: true }
          : {}),
      },
    });
    setBusy(null);
    if (result._tag !== "Success") {
      const text = failureText(result);
      // A stale approval after the other answer stays in place and explains itself instead of
      // reviving the request.
      if (text !== null) setError(text);
    } else if (action === "decline") onDeclined?.();
  };

  return (
    <section className={cardClassName(ended, framed)} data-remote-link-request>
      <div className="grid gap-1">
        <h3 className="text-sm font-semibold">Link request</h3>
        <p className="text-sm">
          {name}
          {remote.peerModel ? (
            <span className="text-muted-foreground"> · {remote.peerModel}</span>
          ) : null}
        </p>
        <p className="text-sm text-muted-foreground">
          {remote.peerFolder
            ? `Their folder: “${privateLabel("Folder", remote.peerFolder.label, remote.peerFolder.label)}” (${remoteLinkFolderAccess(remote.peerFolder)})`
            : "Their folder: not shared"}
        </p>
      </div>
      {!ended && remote.policy.folderWrite === true ? (
        <p className="text-sm text-muted-foreground">{linkWriteWarning(`Linked chat “${name}”`)}</p>
      ) : null}
      {remote.matchCode ? (
        <>
          <div className="grid gap-1 rounded-xl bg-muted px-3 py-2">
            <div className="text-xs text-muted-foreground">Match code</div>
            <div className="font-mono text-3xl font-semibold tabular-nums">
              {remote.matchCode.split("").join(" ")}
            </div>
          </div>
          <p className="text-sm">
            Compare this code with the other person by phone or message. Links to other computers go
            through Cloudflare and are not end-to-end encrypted; the code shows the right person
            pasted your invite, not that nobody can read the traffic.
          </p>
        </>
      ) : null}
      {ended ? <p className="text-sm">This link has ended</p> : null}
      <div className="flex gap-2">
        <Button
          type="button"
          variant="composer-send"
          onClick={() => void answer("approve")}
          disabled={busy !== null || ended}
        >
          {busy === "approve" ? "Approving…" : "Approve"}
        </Button>
        <Button
          type="button"
          variant="outline"
          onClick={() => void answer("decline")}
          disabled={busy !== null || ended}
        >
          {busy === "decline" ? "Declining…" : "Decline"}
        </Button>
      </div>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
    </section>
  );
}

/** Full-width review card for the newest held incoming remote message. */
export function RemoteLinkHeldMessageCard({
  environmentId,
  threadId,
  linkId,
  remote,
  held,
  onAnswered,
  framed = true,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly linkId: CommandId;
  readonly remote: ThreadLinkRemoteShell;
  readonly held: { readonly heldId: string; readonly text: string; readonly receivedAt: string };
  readonly onAnswered?: () => void;
  readonly framed?: boolean;
}) {
  const remoteCommand = useAtomCommand(serverEnvironment.threadLinksRemote);
  const [busy, setBusy] = useState<"deliver" | "discard" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ended = remote.state === "ended";
  const privateLabel = usePrivacyLabel();
  const name = privateLabel("Chat", linkId, remoteLinkPeerName(remote));
  const visible = visibleGuestPrompt(held.text);

  const answer = async (action: "deliver-held" | "discard-held") => {
    setBusy(action === "deliver-held" ? "deliver" : "discard");
    setError(null);
    const result = await remoteCommand({
      environmentId,
      input: {
        action,
        commandId: CommandId.make(randomUUID()),
        threadId,
        linkId,
        heldId: held.heldId,
      },
    });
    setBusy(null);
    if (result._tag !== "Success") {
      const text = failureText(result);
      // Unlinking makes held rows stale; the server refusal is shown and no message is dispatched.
      if (text !== null) setError(text);
    } else onAnswered?.();
  };

  return (
    <section className={cardClassName(ended, framed)} data-remote-link-held>
      <div className="grid gap-1">
        <h3 className="text-sm font-semibold">
          Message from “{name}” (another computer) is waiting for your review
        </h3>
      </div>
      <div className="whitespace-pre-wrap rounded-md border border-border/70 bg-background p-3 font-mono text-sm">
        {visible.text}
      </div>
      {visible.controlCharacterCount > 0 ? (
        <p className="text-xs text-muted-foreground">
          Hidden control characters are shown as markers so they cannot change how this message
          reads.
        </p>
      ) : null}
      {ended ? <p className="text-sm">This link has ended</p> : null}
      <div className="flex gap-2">
        <Button
          type="button"
          variant="composer-send"
          onClick={() => void answer("deliver-held")}
          disabled={busy !== null || ended}
        >
          {busy === "deliver" ? "Delivering…" : "Deliver"}
        </Button>
        <Button
          type="button"
          variant="outline"
          onClick={() => void answer("discard-held")}
          disabled={busy !== null || ended}
        >
          {busy === "discard" ? "Discarding…" : "Discard"}
        </Button>
      </div>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
    </section>
  );
}

type HeldMessage = { readonly heldId: string; readonly text: string; readonly receivedAt: string };

type ComposerCardDescriptor =
  | {
      readonly id: string;
      readonly kind: "request";
      readonly ordinal: number;
      readonly time: number | null;
      readonly entry: RemoteThreadLinkEntry;
      readonly remote: ThreadLinkRemoteShell;
    }
  | {
      readonly id: string;
      readonly kind: "held";
      readonly ordinal: number;
      readonly time: number | null;
      readonly entry: RemoteThreadLinkEntry;
      readonly remote: ThreadLinkRemoteShell;
      readonly held: HeldMessage;
    };

/** Remote request/review cards docked directly above the composer. */
export function RemoteLinkComposerCards({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const thread = useThreadShell(threadRef);
  const privateLabel = usePrivacyLabel();
  const configs = useServerConfigs();
  const remoteCommand = useAtomCommand(serverEnvironment.threadLinksRemote, {
    reportFailure: false,
  });
  const [cachedEntries, setCachedEntries] = useState<ReadonlyArray<RemoteThreadLinkEntry>>([]);
  // Requests declined here: their card has nothing left to say.
  const [declinedIds, setDeclinedIds] = useState<ReadonlyArray<string>>([]);
  const [heldByLinkId, setHeldByLinkId] = useState<Record<string, ReadonlyArray<HeldMessage>>>({});
  const [manuallyExpandedId, setManuallyExpandedId] = useState<string | null>(null);
  // A chat at work asks again before the last answer is in: each answer newer than the one on
  // screen counts, or a slow line would never show anything.
  const heldReads = useRef({ asked: 0, shown: 0 });
  // What could not be read while the computer was away is read once it is back.
  const connected = useConnectedEnvironmentIds().includes(threadRef.environmentId);
  const liveEntries = useMemo(
    () => (thread === null ? [] : remoteThreadLinkEntries(thread)),
    [thread],
  );

  useEffect(() => {
    if (liveEntries.length === 0) return;
    // oxlint-disable-next-line react/set-state-in-effect -- Adopts shell entries before unlink can remove them.
    setCachedEntries((current) => {
      let changed = false;
      const next = [...current];
      for (const entry of liveEntries) {
        const index = next.findIndex((candidate) => candidate.link.id === entry.link.id);
        if (index < 0) {
          next.push(entry);
          changed = true;
        } else if (next[index]!.link !== entry.link || next[index]!.remote !== entry.remote) {
          next[index] = entry;
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [liveEntries]);

  // Answered here: its card goes now, not once the line has read what still waits.
  const forgetHeld = (linkId: string, heldId: string) =>
    setHeldByLinkId((current) => ({
      ...current,
      [linkId]: (current[linkId] ?? []).filter((message) => message.heldId !== heldId),
    }));

  const liveIds = new Set(liveEntries.map((entry) => entry.link.id));
  const displayEntries = [
    ...liveEntries.map((entry) => ({ entry, stale: false })),
    ...cachedEntries
      .filter((entry) => !liveIds.has(entry.link.id) && !declinedIds.includes(entry.link.id))
      .map((entry) => ({ entry, stale: true })),
  ];
  const heldFetchKey = displayEntries
    .map(({ entry }) => `${entry.link.id}:${entry.remote.heldCount ?? 0}`)
    .join("|");

  useEffect(() => {
    const targets = liveEntries.filter((entry) => (entry.remote.heldCount ?? 0) > 0);
    const reads = heldReads.current;
    const asked = ++reads.asked;
    // Where none waits any more, the next message does not bring the answered ones back.
    if (targets.length === 0) reads.shown = asked;
    const answered = new Set(
      liveEntries.filter((entry) => !targets.includes(entry)).map((entry) => String(entry.link.id)),
    );
    setHeldByLinkId((current) => {
      const waiting = Object.entries(current).filter(([id]) => !answered.has(id));
      return waiting.length === Object.keys(current).length ? current : Object.fromEntries(waiting);
    });
    if (!connected || heldFetchKey === "" || targets.length === 0) return;
    void Promise.all(
      targets.map(async (entry) => {
        const result = await remoteCommand({
          environmentId: threadRef.environmentId,
          input: {
            action: "list-held",
            commandId: CommandId.make(randomUUID()),
            threadId: threadRef.threadId,
            linkId: entry.link.id,
          },
        });
        // Not read is not none: the messages on screen stay.
        return result._tag === "Success"
          ? [[String(entry.link.id), result.value.held ?? []] as const]
          : [];
      }),
    ).then((results) => {
      if (asked < reads.shown || results.every((read) => read.length === 0)) return;
      reads.shown = asked;
      setHeldByLinkId((current) => ({ ...current, ...Object.fromEntries(results.flat()) }));
    });
  }, [
    connected,
    heldFetchKey,
    liveEntries,
    remoteCommand,
    threadRef.environmentId,
    threadRef.threadId,
  ]);

  const remoteSupported = supportsRemoteThreadLinks(
    configs.get(threadRef.environmentId)?.environment.capabilities ?? {},
  );
  if (!remoteSupported || thread === null) return null;

  let ordinal = 0;
  const cards: ComposerCardDescriptor[] = [];
  for (const { entry, stale } of displayEntries) {
    const remote = stale ? { ...entry.remote, state: "ended" as const } : entry.remote;
    if (entry.remote.state === "pending" && entry.remote.role === "host") {
      cards.push({
        id: `request:${entry.link.id}`,
        kind: "request",
        ordinal: ordinal++,
        time: null,
        entry,
        remote,
      });
    }
    if ((entry.remote.heldCount ?? 0) > 0) {
      const held = [...(heldByLinkId[String(entry.link.id)] ?? [])]
        .map((message, index) => ({ message, index, at: Date.parse(message.receivedAt) }))
        .sort((a, b) => {
          const aValid = Number.isFinite(a.at);
          const bValid = Number.isFinite(b.at);
          return aValid && bValid ? a.at - b.at : a.index - b.index;
        })
        .map(({ message }) => message);
      for (const message of held) {
        const parsedTime = Date.parse(message.receivedAt);
        cards.push({
          id: `held:${entry.link.id}:${message.heldId}`,
          kind: "held",
          ordinal: ordinal++,
          time: Number.isFinite(parsedTime) ? parsedTime : null,
          entry,
          remote,
          held: message,
        });
      }
    }
  }
  cards.sort((a, b) => {
    if (a.time !== null && b.time !== null && a.time !== b.time) return a.time - b.time;
    return a.ordinal - b.ordinal;
  });
  if (cards.length === 0) return null;

  const expandedIds = new Set(cards.slice(-2).map((card) => card.id));
  if (manuallyExpandedId !== null && !expandedIds.has(manuallyExpandedId)) {
    const first = expandedIds.values().next().value;
    if (first !== undefined) expandedIds.delete(first);
    expandedIds.add(manuallyExpandedId);
  }

  return (
    <div
      data-remote-link-composer-stack
      // As the strip's last piece the strip itself already tucks it under the composer.
      className="mx-auto -mb-[calc(1rem+1px)] flex max-h-[50vh] w-full flex-col gap-2 overflow-y-auto last:mb-0"
    >
      {cards.map((card, cardIndex) => {
        const expanded = expandedIds.has(card.id);
        const from = privateLabel("Chat", card.entry.link.id, remoteLinkPeerName(card.remote));
        const collapsedLabel =
          card.kind === "request"
            ? `Link request from “${from}”`
            : `Message from “${from}” to review`;
        return (
          <div key={card.id} data-remote-link-composer-card={card.kind} className="flex-none">
            <ComposerBanner.Root
              variant="info"
              placement={cardIndex === cards.length - 1 ? "attached" : "floating"}
              density="spacious"
            >
              {expanded ? (
                card.kind === "request" ? (
                  <RemoteLinkRequestCard
                    environmentId={threadRef.environmentId}
                    threadId={threadRef.threadId}
                    linkId={card.entry.link.id}
                    remote={card.remote}
                    onDeclined={() => setDeclinedIds((ids) => [...ids, card.entry.link.id])}
                    framed={false}
                  />
                ) : (
                  <RemoteLinkHeldMessageCard
                    environmentId={threadRef.environmentId}
                    threadId={threadRef.threadId}
                    linkId={card.entry.link.id}
                    remote={card.remote}
                    held={card.held}
                    onAnswered={() => forgetHeld(String(card.entry.link.id), card.held.heldId)}
                    framed={false}
                  />
                )
              ) : (
                <ComposerBanner.Row
                  render={
                    <button
                      type="button"
                      aria-label={`Expand ${collapsedLabel}`}
                      onClick={() => setManuallyExpandedId(card.id)}
                    />
                  }
                >
                  <ComposerBanner.Content>
                    <span className="truncate">{collapsedLabel}</span>
                  </ComposerBanner.Content>
                  <ComposerBanner.Actions>
                    <ComposerBanner.ToggleIcon expanded={false} />
                  </ComposerBanner.Actions>
                </ComposerBanner.Row>
              )}
            </ComposerBanner.Root>
          </div>
        );
      })}
    </div>
  );
}
