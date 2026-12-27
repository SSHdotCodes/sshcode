import { ChevronDownIcon, ChevronUpIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Button } from "../ui/button";
import { Input } from "../ui/input";

/** What the desktop's `<webview>` offers for finding text in its page. */
interface FindablePage extends HTMLElement {
  findInPage: (text: string, options: { forward: boolean; findNext: boolean }) => number;
  stopFindInPage: (action: "clearSelection" | "keepSelection") => void;
}
interface FoundInPageEvent extends Event {
  readonly result: {
    readonly requestId?: number;
    readonly activeMatchOrdinal: number;
    readonly matches: number;
  };
}

const pageOf = (runtimeTabId: string) =>
  document.querySelector<FindablePage>(`webview[data-preview-tab="${CSS.escape(runtimeTabId)}"]`);

/** Finds text in the page a desktop browser tab shows. A higher `focusNonce` returns to the field. */
export function PreviewFindBar(props: {
  readonly runtimeTabId: string;
  readonly focusNonce: number;
  readonly onClose: () => void;
}) {
  const { runtimeTabId, focusNonce, onClose } = props;
  const inputRef = useRef<HTMLInputElement | null>(null);
  const lastRequestIdRef = useRef<number | null>(null);
  const [text, setText] = useState("");
  const [found, setFound] = useState<FoundInPageEvent["result"] | null>(null);

  useEffect(() => {
    inputRef.current?.focus({ preventScroll: true });
    inputRef.current?.select();
  }, [focusNonce]);

  useEffect(() => {
    const page = pageOf(runtimeTabId);
    if (!page) return;
    const show = (event: Event) => {
      const { result } = event as FoundInPageEvent;
      if (
        lastRequestIdRef.current === null ||
        (result.requestId !== undefined && result.requestId !== lastRequestIdRef.current)
      ) {
        return;
      }
      setFound(result);
    };
    // The matches were the previous page's.
    const forget = () => {
      lastRequestIdRef.current = null;
      setFound(null);
    };
    const forgetInPage = (event: Event) => {
      if ((event as { readonly isMainFrame?: boolean }).isMainFrame === false) return;
      forget();
    };
    page.addEventListener("found-in-page", show);
    page.addEventListener("did-navigate", forget);
    page.addEventListener("did-navigate-in-page", forgetInPage);
    return () => {
      page.removeEventListener("found-in-page", show);
      page.removeEventListener("did-navigate", forget);
      page.removeEventListener("did-navigate-in-page", forgetInPage);
      // The tab may be closing with its page, which then has nothing left to clear.
      try {
        page.stopFindInPage("keepSelection");
      } catch {}
    };
  }, [runtimeTabId]);

  const search = (next: string, from: "start" | "next" | "previous") => {
    const page = pageOf(runtimeTabId);
    if (next) {
      try {
        lastRequestIdRef.current =
          page?.findInPage(next, { forward: from !== "previous", findNext: from === "start" }) ??
          null;
      } catch {
        lastRequestIdRef.current = null;
        setFound(null);
      }
    } else {
      lastRequestIdRef.current = null;
      try {
        page?.stopFindInPage("clearSelection");
      } catch {}
      setFound(null);
    }
  };
  const step = (from: "next" | "previous") => search(text, found ? from : "start");
  const close = () => {
    onClose();
    pageOf(runtimeTabId)?.focus();
  };

  return (
    <div
      role="search"
      aria-label="Find in page"
      className="flex shrink-0 items-center gap-1 border-b bg-background px-2 py-1"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        close();
      }}
    >
      <div className="min-w-0 flex-1">
        <Input
          nativeInput
          ref={inputRef}
          type="search"
          size="compact"
          aria-label="Find in page"
          placeholder="Find in page"
          autoComplete="off"
          spellCheck={false}
          value={text}
          onChange={(event) => {
            setText(event.target.value);
            search(event.target.value, "start");
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
            event.preventDefault();
            step(event.shiftKey ? "previous" : "next");
          }}
        />
      </div>
      <span role="status" className="text-xs text-muted-foreground tabular-nums">
        {!text || !found
          ? null
          : found.matches === 0
            ? "No matches"
            : `${found.activeMatchOrdinal} of ${found.matches}`}
      </span>
      <Button
        size="icon-xs"
        variant="ghost"
        aria-label="Previous match"
        disabled={!text}
        onClick={() => step("previous")}
      >
        <ChevronUpIcon />
      </Button>
      <Button
        size="icon-xs"
        variant="ghost"
        aria-label="Next match"
        disabled={!text}
        onClick={() => step("next")}
      >
        <ChevronDownIcon />
      </Button>
      <Button size="icon-xs" variant="ghost" aria-label="Close find" onClick={close}>
        <XIcon />
      </Button>
    </div>
  );
}
