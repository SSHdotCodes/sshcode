import { formatLiveElapsed } from "@t3tools/shared/orchestrationTiming";
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { cn } from "../../lib/utils";
import { observeVisibleAnimation } from "../../lib/visibleAnimation";
import { readNowSecond, subscribeNowSecond } from "../../hooks/useNowSecond";
import { WorkLogRow } from "./WorkLog";

export function ActivityShimmerOverlay({ children }: { children: ReactNode }) {
  return (
    <span
      aria-hidden
      inert
      className="live-activity-focus pointer-events-none absolute inset-y-0 select-none"
    >
      <span className="live-activity-focus-counter block">
        {/* A plain label needs no second text node for find or copy. */}
        {typeof children === "string" ? (
          <span
            className="live-activity-focus-aligned block truncate text-foreground after:content-[attr(data-label)]"
            data-label={children}
          />
        ) : (
          <span className="live-activity-focus-aligned block text-foreground">{children}</span>
        )}
      </span>
    </span>
  );
}

export function LiveToolLabel({
  active,
  children,
  className,
}: {
  active: boolean;
  children: ReactNode;
  className?: string | undefined;
}) {
  return (
    <span
      ref={active ? observeVisibleAnimation : undefined}
      className={cn("block truncate", active && "live-tool-shine relative", className)}
    >
      {children}
      {active ? <ActivityShimmerOverlay>{children}</ActivityShimmerOverlay> : null}
    </span>
  );
}

/** Start on commit, even if the virtual list has the live row scrolled out of view. */
export function useLiveStatusClock(workKey: string | null, since?: number) {
  const elapsedMs = useMemo(() => {
    if (workKey === null) return null;
    let start: number | undefined;
    return () => {
      const now = performance.now();
      start ??= now - (since === undefined ? 0 : Math.max(0, Date.now() - since));
      return now - start;
    };
  }, [workKey, since]);
  useLayoutEffect(() => {
    elapsedMs?.();
  }, [elapsedMs]);
  return elapsedMs;
}

type StatusClock = ReturnType<typeof useLiveStatusClock>;

/** Sample the actual elapsed time at each boundary, including after a hidden tab resumes. */
function ActivityElapsed({ elapsedMs, visible }: { elapsedMs: StatusClock; visible: boolean }) {
  const text = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const node = text.current;
    if (!node) return;
    if (!visible || !elapsedMs) {
      node.textContent = "";
      return;
    }
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      const elapsed = elapsedMs();
      const seconds = Math.floor(elapsed / 1_000);
      node.textContent = seconds >= 3 ? `· ${formatLiveElapsed(seconds)}` : "";
      const next = Math.max(3, seconds + 1) * 1_000;
      timer = setTimeout(tick, Math.ceil(next - elapsed));
    };
    tick();
    return () => clearTimeout(timer);
  }, [elapsedMs, visible]);

  return (
    <span
      ref={text}
      aria-hidden
      className="min-w-0 flex-1 truncate text-muted-foreground tabular-nums"
    />
  );
}

/** How long a tool has been running, once that is long enough to wonder. */
export function ToolElapsed({
  startedAtMs,
  serverClockOffsetMs = 0,
}: {
  startedAtMs: number;
  serverClockOffsetMs?: number;
}) {
  const text = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const show = (nowMs: number) => {
      const seconds = Math.floor((nowMs + serverClockOffsetMs - startedAtMs) / 1_000);
      if (text.current)
        text.current.textContent = seconds >= 10 ? `· ${formatLiveElapsed(seconds)}` : "";
    };
    show(readNowSecond());
    return subscribeNowSecond(show);
  }, [startedAtMs, serverClockOffsetMs]);
  return <span ref={text} aria-hidden className="shrink-0 text-muted-foreground tabular-nums" />;
}

export function LiveStatusRow({
  label,
  elapsedMs,
}: {
  label: "Thinking" | "Writing";
  elapsedMs: StatusClock;
}) {
  const [visible, setVisible] = useState(false);
  const observe = useCallback(
    (node: HTMLDivElement | null) => observeVisibleAnimation(node, setVisible),
    [],
  );
  return (
    <WorkLogRow
      ref={observe}
      icon={
        <span aria-hidden className="live-status-mark flex shrink-0 text-foreground">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
            <path d="M12 1.5c.5 0 .9.4 1 .9l1 6.6 6.6 1c.5.1.9.5.9 1s-.4.9-.9 1l-6.6 1-1 6.6c-.1.5-.5.9-1 .9s-.9-.4-1-.9l-1-6.6-6.6-1c-.5-.1-.9-.5-.9-1s.4-.9.9-1l6.6-1 1-6.6c.1-.5.5-.9 1-.9z" />
          </svg>
        </span>
      }
      label={
        <span className="flex items-baseline gap-2 font-sans">
          <span className="live-status-label live-tool-shine relative truncate text-muted-foreground">
            {label}
            <ActivityShimmerOverlay>{label}</ActivityShimmerOverlay>
          </span>
          <ActivityElapsed elapsedMs={elapsedMs} visible={visible} />
        </span>
      }
    />
  );
}
