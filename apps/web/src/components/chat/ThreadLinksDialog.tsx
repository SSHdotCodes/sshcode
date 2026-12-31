import { usePrivacyLabel, usePrivacyMode } from "~/hooks/usePrivacyMode";
import {
  filterThreadWebLinks,
  shortWebAddress,
  type ThreadWebLink,
  threadWebLinks,
} from "@t3tools/client-runtime/thread-web-links";
import type { ThreadHistoryMeta } from "@t3tools/client-runtime/state/threads";
import type { OrchestrationV2ThreadProjection, ScopedThreadRef } from "@t3tools/contracts";
import { Check, Copy } from "lucide";
import { MessageSquareIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { usePrimarySettings } from "../../hooks/useSettings";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import ChatMarkdown from "../ChatMarkdown";
import { MorphIcon } from "../MorphIcon";
import {
  ANCHORED_COPY_TOAST_TIMEOUT_MS,
  showAnchoredCopyErrorToast,
  showAnchoredCopySuccessToast,
} from "../ui/anchoredCopyToast";
import { Button } from "../ui/button";
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { ListState } from "../ui/list-state";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { WindowedRows } from "./WindowedRows";

const ROW_HEIGHT = 52;
/** Fewer links are read faster than a word is typed. */
const FILTER_FROM = 6;
/** Stop after this many linkless pages per click so a huge chat cannot spin forever. */
const MAX_EMPTY_PAGES_PER_CLICK = 5;
const linkKey = (link: ThreadWebLink) => link.key;

/** The link as the chat would show it, so it opens, previews and is right-clicked the same way. */
function linkMarkdown({ label, url }: ThreadWebLink): string {
  const words = (label ?? shortWebAddress(url)).replace(/[\\[\]`*_~<>&!$:]/gu, "\\$&");
  return `[${words}](<${url.replace(/[\s<>\\]/gu, encodeURIComponent)}>)`;
}

function CopyLinkButton({ url }: { readonly url: string }) {
  const ref = useRef<HTMLButtonElement>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard<void>({
    onCopy: () => showAnchoredCopySuccessToast(ref),
    onError: (error) => showAnchoredCopyErrorToast(ref, error),
    timeout: ANCHORED_COPY_TOAST_TIMEOUT_MS,
  });
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            ref={ref}
            size="icon-sm"
            variant="ghost-muted"
            aria-label="Copy link"
            onClick={() => copyToClipboard(url, undefined)}
          />
        }
      >
        <MorphIcon className="size-4" icon={isCopied ? Check : Copy} />
      </TooltipTrigger>
      <TooltipPopup>{isCopied ? "Copied" : "Copy link"}</TooltipPopup>
    </Tooltip>
  );
}

/** Every web address of a chat in one list, newest first. */
export function ThreadLinksDialog({
  projection,
  threadRef,
  cwd,
  history,
  onLoadEarlier,
  onShowInChat,
  onClose,
}: {
  readonly projection: Pick<OrchestrationV2ThreadProjection, "visibleTurnItems" | "messages">;
  readonly threadRef: ScopedThreadRef;
  readonly cwd: string | undefined;
  readonly history: Pick<ThreadHistoryMeta, "hasMoreHistory" | "loading" | "error">;
  readonly onLoadEarlier: () => void;
  readonly onShowInChat: (link: ThreadWebLink) => void;
  readonly onClose: () => void;
}) {
  const { visibleTurnItems, messages } = projection;
  const links = useMemo(
    () => threadWebLinks({ visibleTurnItems, messages }),
    [messages, visibleTurnItems],
  );
  const [query, setQuery] = useState("");
  const shown = filterThreadWebLinks(links, query);
  const hidden = usePrivacyMode();
  const label = usePrivacyLabel();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);

  // One page of older messages may have no link at all: go on for a few pages until one does.
  const [seek, setSeek] = useState<{
    readonly click: number;
    readonly baseline: number;
    readonly page: number;
    readonly sawLoading: boolean;
    readonly rows: typeof visibleTurnItems;
  } | null>(null);
  const clickCountRef = useRef(0);
  const requestedKeyRef = useRef<string | null>(null);
  if (seek !== null) {
    if (links.length > seek.baseline || !history.hasMoreHistory) {
      setSeek(null);
    } else if (history.loading && !seek.sawLoading) {
      setSeek({ ...seek, sawLoading: true });
    } else if (!history.loading && (seek.sawLoading || visibleTurnItems !== seek.rows)) {
      if (history.error !== null || seek.page >= MAX_EMPTY_PAGES_PER_CLICK) {
        setSeek(null);
      } else {
        setSeek({
          click: seek.click,
          baseline: seek.baseline,
          page: seek.page + 1,
          sawLoading: false,
          rows: visibleTurnItems,
        });
      }
    }
  }
  const seeking = seek !== null && (history.error === null || !seek.sawLoading);
  useEffect(() => {
    if (seek === null) {
      requestedKeyRef.current = null;
      return;
    }
    if (history.loading || seek.sawLoading) return;
    const key = `${seek.click}:${seek.page}`;
    if (requestedKeyRef.current === key) return;
    requestedKeyRef.current = key;
    onLoadEarlier();
  }, [history.loading, onLoadEarlier, seek]);
  const filterable = links.length >= FILTER_FROM || query !== "";
  const popupRef = useRef<HTMLDivElement>(null);

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      {/* The first link would open its tooltip over the title. */}
      <DialogPopup
        ref={popupRef}
        className="sm:max-w-xl"
        initialFocus={filterable ? undefined : popupRef}
      >
        <DialogHeader>
          <DialogTitle>Links in this chat</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          {filterable ? (
            <Input
              type="search"
              aria-label="Filter links"
              placeholder="Filter links"
              value={query}
              onChange={(event) => setQuery(event.currentTarget.value)}
            />
          ) : null}
          {shown.length > 0 ? (
            <WindowedRows
              label="Links"
              rows={shown}
              rowKey={linkKey}
              rowHeight={ROW_HEIGHT}
              className="-mx-2 max-h-[min(26rem,55dvh)]"
            >
              {(link) => (
                <li className="flex h-13 items-center gap-1 rounded-lg ps-2 pe-1 hover:bg-accent/50">
                  <div className="min-w-0 flex-1">
                    <ChatMarkdown
                      text={linkMarkdown(
                        hidden ? { ...link, label: label("Site", link.url, link.url) } : link,
                      )}
                      cwd={cwd}
                      threadRef={threadRef}
                      className="-ms-1 [&_p]:m-0 [&_p]:truncate [&_p]:text-sm [&_[data-link-icon]]:me-1.5"
                    />
                    <p className="truncate text-xs text-muted-foreground">
                      {[
                        hidden || link.label === null ? null : shortWebAddress(link.url),
                        link.byUser ? "You" : null,
                        formatDayAwareTimestamp(new Date(link.at).toISOString(), timestampFormat),
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                  </div>
                  <CopyLinkButton url={link.url} />
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          size="icon-sm"
                          variant="ghost-muted"
                          aria-label="Show in chat"
                          onClick={() => onShowInChat(link)}
                        />
                      }
                    >
                      <MessageSquareIcon className="size-4" />
                    </TooltipTrigger>
                    <TooltipPopup>Show in chat</TooltipPopup>
                  </Tooltip>
                </li>
              )}
            </WindowedRows>
          ) : (
            <ListState
              size="compact"
              align="center"
              title={
                links.length > 0
                  ? "No link matches"
                  : history.hasMoreHistory
                    ? "No links in the newest messages"
                    : "No links in this chat yet"
              }
            />
          )}
          {history.hasMoreHistory ? (
            <Button
              variant="ghost-muted"
              size="sm"
              className="w-full"
              disabled={seeking || history.loading}
              onClick={() => {
                clickCountRef.current += 1;
                setSeek({
                  click: clickCountRef.current,
                  baseline: links.length,
                  page: 1,
                  sawLoading: false,
                  rows: visibleTurnItems,
                });
              }}
            >
              {seeking || history.loading
                ? "Loading…"
                : history.error !== null
                  ? "Could not load older messages. Try again"
                  : "Look in older messages"}
            </Button>
          ) : null}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
