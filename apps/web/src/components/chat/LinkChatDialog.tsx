import { useAtomValue } from "@effect/atom-react";
import { randomUUID } from "~/lib/utils";
import { useMemo, useState } from "react";
import { CheckIcon, Link2Icon } from "lucide-react";
import {
  CommandId,
  type ScopedThreadRef,
  type ServerProvider,
  type ThreadId,
} from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  presentSessionBoxCached,
  sessionBoxFacesFor,
  sessionBoxFaceThreads,
  sessionBoxSiblingShare,
} from "@t3tools/client-runtime/state/session-boxes";
import {
  linkCandidates,
  linkDirectionNote,
  linkedPeerIds,
  linkModelDisplayName,
  linkShortFolder,
  matchesLinkSearch,
  supportsRemoteThreadLinks,
} from "@t3tools/client-runtime/thread-links";
import { usePrivacyLabel, usePrivacyMode } from "~/hooks/usePrivacyMode";
import { useNowMinuteMs } from "~/hooks/useNowMinute";
import { useProjects, useServerConfigs, useThreadShell, useThreadShells } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatRelativeTimeLabel } from "~/timestampFormat";
import { sidebarSessionActivityAt } from "../Sidebar.logic";
import { SessionBoxPainting } from "../sessionBoxes/SessionBox";
import { toastManager } from "../ui/toast";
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
import { MiddleTruncate } from "../ui/middle-truncate";
import { ScrollArea } from "../ui/scroll-area";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { RemoteLinkPane } from "./RemoteLinkPane";

const EMPTY_PROVIDERS: ReadonlyArray<ServerProvider> = [];

export function LinkChatDialog({
  source,
  onClose,
}: {
  readonly source: EnvironmentThreadShell;
  readonly onClose: () => void;
}) {
  const [pane, setPane] = useState<"this" | "remote">("this");
  const [query, setQuery] = useState("");
  const [peerId, setPeerId] = useState<ThreadId | null>(null);
  const [folder, setFolder] = useState<"from" | "other" | "separate">("from");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const privateLabel = usePrivacyLabel();
  const privacy = usePrivacyMode();
  const nowMs = useNowMinuteMs();
  const threads = useThreadShells();
  const projects = useProjects();
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(source.environmentId)) ?? EMPTY_PROVIDERS;
  const serverConfigs = useServerConfigs();
  const remoteSupported = supportsRemoteThreadLinks(
    serverConfigs.get(source.environmentId)?.environment.capabilities ?? {},
  );
  const linkCommand = useAtomCommand(serverEnvironment.threadLinksCommand);
  const roots = useMemo(
    () =>
      new Map(
        projects
          .filter((project) => project.environmentId === source.environmentId)
          .map((project) => [project.id, project.workspaceRoot]),
      ),
    [projects, source.environmentId],
  );
  const directory = (thread: EnvironmentThreadShell) =>
    thread.worktreePath ?? roots.get(thread.projectId) ?? null;
  const folderLabel = (path: string | null) =>
    path === null ? "No folder" : privacy ? "Folder hidden" : path;
  const shortFolder = (path: string | null) =>
    path === null || privacy ? folderLabel(path) : linkShortFolder(path);
  const modelDisplayName = (thread: EnvironmentThreadShell) =>
    linkModelDisplayName(thread.modelSelection, providers);
  const candidates = useMemo(() => linkCandidates(threads, source), [source, threads]);
  const candidatePaintings = useMemo(() => {
    const siblingShare = sessionBoxSiblingShare(candidates.map((thread) => thread.title));
    const faces = sessionBoxFacesFor(sessionBoxFaceThreads(threads));
    const byId = new Map<ThreadId, ReturnType<typeof presentSessionBoxCached>>();
    for (const thread of candidates) {
      byId.set(
        thread.id,
        presentSessionBoxCached(thread, {
          now: nowMs,
          unseen: false,
          siblingShare,
          face: faces.get(thread.id),
          compact: true,
        }),
      );
    }
    return byId;
  }, [candidates, nowMs, threads]);
  const peer = candidates.find((thread) => thread.id === peerId);
  const sourceTitle = privateLabel("Chat", source.id, source.title);
  const sourcePath = directory(source);
  const peerPath = peer === undefined ? null : directory(peer);
  const sameFolder = sourcePath === peerPath;
  const peerTitle = peer === undefined ? "" : privateLabel("Chat", peer.id, peer.title);
  const direction =
    peer === undefined ? null : linkDirectionNote(source, peer, sourceTitle, peerTitle);
  const visibleCandidates = candidates.filter((thread) =>
    matchesLinkSearch(
      [
        privateLabel("Chat", thread.id, thread.title),
        folderLabel(directory(thread)),
        modelDisplayName(thread),
        thread.modelSelection.model,
      ],
      query,
    ),
  );
  const submit = async () => {
    if (peer === undefined || submitting) return;
    setSubmitting(true);
    setError(null);
    const result = await linkCommand({
      environmentId: source.environmentId,
      input: {
        action: "link",
        commandId: CommandId.make(randomUUID()),
        threadId: source.id,
        peerThreadId: peer.id,
        workspaceThreadId:
          sameFolder || folder === "from" ? source.id : folder === "other" ? peer.id : null,
      },
    });
    if (result._tag === "Success") {
      onClose();
      return;
    }
    const cause = squashAtomCommandFailure(result);
    setError(cause instanceof Error ? cause.message : "Could not link chats.");
    setSubmitting(false);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>Link chats</DialogTitle>
          <DialogDescription>
            Link “{sourceTitle}” with another chat. Their agents can message each other.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {remoteSupported ? (
            <div
              role="tablist"
              aria-label="Link chats"
              className="mb-3 grid grid-cols-2 rounded-lg bg-muted p-1"
            >
              {(
                [
                  ["this", "This computer"],
                  ["remote", "Another computer"],
                ] as const
              ).map(([choice, label]) => (
                <button
                  key={choice}
                  type="button"
                  role="tab"
                  aria-selected={pane === choice}
                  className="rounded-md px-3 py-1.5 text-sm font-medium text-muted-foreground aria-selected:bg-background aria-selected:text-foreground aria-selected:shadow-xs"
                  onClick={() => setPane(choice)}
                >
                  {label}
                </button>
              ))}
            </div>
          ) : null}
          {pane === "remote" && remoteSupported ? (
            <RemoteLinkPane source={source} />
          ) : (
            <div className="grid grid-cols-[minmax(0,1fr)] gap-3">
              <Input
                autoFocus
                aria-label="Search chats"
                placeholder="Search chats"
                value={query}
                onChange={(event) => setQuery(event.currentTarget.value)}
              />
              <div className="overflow-hidden rounded-md border border-border">
                <ScrollArea scrollFade scrollFadePadding={false} className="max-h-84">
                  <div
                    role="group"
                    aria-label="Choose a chat"
                    className="divide-y divide-border/50"
                  >
                    {visibleCandidates.length === 0 ? (
                      <p className="px-3 py-4 text-sm text-muted-foreground">
                        {candidates.length === 0
                          ? "No other chats are available to link."
                          : "No matching chats"}
                      </p>
                    ) : (
                      visibleCandidates.map((thread) => {
                        const path = directory(thread);
                        const folderShort = shortFolder(path);
                        const modelName = modelDisplayName(thread);
                        const activityAt = sidebarSessionActivityAt(thread) ?? thread.updatedAt;
                        const relativeTime = formatRelativeTimeLabel(activityAt, nowMs);
                        const paint = candidatePaintings.get(thread.id);
                        const showPathTooltip = path !== null && !privacy;
                        return (
                          <button
                            key={thread.id}
                            type="button"
                            aria-pressed={peerId === thread.id}
                            className="flex w-full min-w-0 items-center gap-2.5 px-3 py-2 text-left hover:bg-accent focus-visible:bg-accent focus-visible:outline-none aria-pressed:bg-primary/10"
                            onClick={() => {
                              setPeerId(thread.id);
                              setFolder("from");
                            }}
                          >
                            {paint ? <SessionBoxPainting box={paint} size={28} /> : null}
                            <span className="grid min-w-0 flex-1 gap-0.5">
                              <span className="truncate text-sm font-medium text-foreground">
                                {privateLabel("Chat", thread.id, thread.title)}
                              </span>
                              <span className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
                                {showPathTooltip ? (
                                  <Tooltip>
                                    <TooltipTrigger
                                      render={
                                        <span className="min-w-0 truncate">{folderShort}</span>
                                      }
                                    />
                                    <TooltipPopup side="top">{path}</TooltipPopup>
                                  </Tooltip>
                                ) : (
                                  <span className="min-w-0 truncate">{folderShort}</span>
                                )}
                                <span aria-hidden>·</span>
                                <span className="shrink-0 truncate">{modelName}</span>
                                <span aria-hidden>·</span>
                                <span className="shrink-0 tabular-nums">{relativeTime}</span>
                              </span>
                            </span>
                            {peerId === thread.id && (
                              <CheckIcon aria-hidden className="size-4 shrink-0 text-primary" />
                            )}
                          </button>
                        );
                      })
                    )}
                  </div>
                </ScrollArea>
              </div>
              {peer && (
                <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-1.5 text-sm">
                  <div>
                    <div className="font-medium">Shared folder</div>
                    <p className="text-xs text-muted-foreground">
                      Both agents are told to work here.
                    </p>
                  </div>
                  {sameFolder ? (
                    <span className="min-w-0 text-muted-foreground">
                      <MiddleTruncate value={folderLabel(sourcePath)} />
                    </span>
                  ) : (
                    <fieldset aria-label="Shared folder" className="grid min-w-0 gap-1.5">
                      {(
                        [
                          [
                            "from",
                            `This chat's folder · ${shortFolder(sourcePath)}`,
                            folderLabel(sourcePath),
                          ],
                          [
                            "other",
                            `“${peerTitle}” folder · ${shortFolder(peerPath)}`,
                            folderLabel(peerPath),
                          ],
                          ["separate", "Each keeps its own", null],
                        ] as const
                      ).map(([choice, label, path]) => (
                        <label key={choice} className="flex min-w-0 items-center gap-2">
                          <input
                            type="radio"
                            name="link-workspace"
                            checked={folder === choice}
                            onChange={() => setFolder(choice)}
                          />
                          <span className="grid min-w-0 grid-cols-[minmax(0,1fr)]">
                            <span className="truncate">{label}</span>
                            {path !== null && (
                              <span className="min-w-0 text-xs text-muted-foreground">
                                <MiddleTruncate value={path} />
                              </span>
                            )}
                          </span>
                        </label>
                      ))}
                    </fieldset>
                  )}
                </div>
              )}
              {direction && <p className="text-sm text-muted-foreground">{direction}</p>}
              {error && (
                <p role="alert" className="text-sm text-destructive">
                  {error}
                </p>
              )}
            </div>
          )}
        </DialogPanel>
        {pane === "this" || !remoteSupported ? (
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose} disabled={submitting}>
              Cancel
            </Button>
            <Button type="button" onClick={submit} disabled={peer === undefined || submitting}>
              <Link2Icon /> {submitting ? "Linking…" : "Link"}
            </Button>
          </DialogFooter>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

export function linkedChatRef(threadRef: ScopedThreadRef, thread: EnvironmentThreadShell | null) {
  const id = linkedPeerIds(thread)[0];
  return id === undefined ? null : { environmentId: threadRef.environmentId, threadId: id };
}

/** The Link chats dialog for a chat that need not be open, as the sidebar menu shows it. */
export function LinkChatDialogFor({
  threadRef,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const source = useThreadShell(threadRef);
  if (source === null) return null;
  return <LinkChatDialog key={source.id} source={source} onClose={onClose} />;
}

/** Unlinks a chat's link and says so when the server refuses. */
export function useUnlinkChat() {
  const commandLink = useAtomCommand(serverEnvironment.threadLinksCommand);
  return (threadRef: ScopedThreadRef, linkId: CommandId) => {
    void commandLink({
      environmentId: threadRef.environmentId,
      input: {
        action: "unlink",
        commandId: CommandId.make(randomUUID()),
        threadId: threadRef.threadId,
        linkId,
      },
    }).then((result) => {
      if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: "Could not unlink chats",
        description: error instanceof Error ? error.message : "Try again.",
      });
    });
  };
}
