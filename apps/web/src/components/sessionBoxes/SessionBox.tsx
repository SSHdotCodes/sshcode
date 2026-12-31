import { usePrivacyMode, usePrivacyLabel } from "~/hooks/usePrivacyMode";
import type { SessionBoxPresentation } from "@t3tools/client-runtime/state/session-boxes";
import { sessionBoxBaseIconId, type SessionBoxIconId } from "@t3tools/shared/sessionBoxes";
import { PinIcon } from "lucide-react";
import { type CSSProperties, type ReactNode, useState } from "react";

import { useProgressClock } from "~/hooks/useProgressClock";
import { cn } from "~/lib/utils";
import { observeVisibleAnimation } from "~/lib/visibleAnimation";
import { HarnessMascot } from "../HarnessMascot";
import { SESSION_BOX_FALLBACK_ICONS } from "./sessionBoxFallbackIcons";
import { sessionBoxIconUrl } from "./sessionBoxIcons";

/** Painted icons that failed to load this session draw their line fallback instead. */
const missingIcons = new Set<SessionBoxIconId>();

export function PaintedIcon({
  id,
  size,
  className,
}: {
  readonly id: SessionBoxIconId;
  readonly size: number;
  readonly className?: string;
}) {
  const [failedId, setFailedId] = useState<SessionBoxIconId | null>(null);
  if (failedId === id || missingIcons.has(id)) {
    const Fallback = SESSION_BOX_FALLBACK_ICONS[sessionBoxBaseIconId(id)];
    return (
      <span
        aria-hidden
        className={cn("inline-flex items-center justify-center", className)}
        style={{ width: size, height: size }}
      >
        <Fallback className="size-[62%] text-(--box-paint)" strokeWidth={2.2} />
      </span>
    );
  }
  return (
    <img
      aria-hidden
      alt=""
      draggable={false}
      src={sessionBoxIconUrl(id)}
      width={size}
      height={size}
      className={cn("pointer-events-none block object-contain select-none", className)}
      onError={() => {
        missingIcons.add(id);
        setFailedId(id);
      }}
    />
  );
}

export type SessionBoxPaint = Pick<SessionBoxPresentation, "hue" | "face" | "badge" | "tone">;

/**
 * A chat's painting for the start of a list row: its topic face, which never changes, and
 * a badge with what it is doing now. The same art as the boxes, at a size that reads.
 */
export function SessionBoxPainting({
  box,
  size,
  showBadge = true,
  inSidebarBox = false,
}: {
  readonly box: SessionBoxPaint;
  readonly identity?: string;
  readonly size: number;
  /** The chat list's picture rows leave it off: their status column already says it. */
  readonly showBadge?: boolean;
  readonly inSidebarBox?: boolean;
}) {
  return (
    <span
      aria-hidden
      data-tone={box.tone}
      style={{ "--box-hue": box.hue, width: size, height: size } as CSSProperties}
      className={cn("relative shrink-0", !inSidebarBox && "session-box-colors")}
    >
      {/* A list and the board redraw these on every return and scroll. Only sidebar boxes animate. */}
      <PaintedIcon
        key={box.face}
        id={box.face}
        size={size}
        className={inSidebarBox ? "session-box-paint-in" : ""}
      />
      {showBadge && box.badge !== null ? (
        <span
          key={box.badge}
          data-working={box.tone === "working"}
          className="session-box-badge session-box-paint-in absolute -right-1.5 -bottom-1 inline-flex rounded-full bg-(--box-surface) p-px leading-none shadow-sm ring-1 ring-(--box-edge)"
        >
          <PaintedIcon id={box.badge} size={Math.round(size * 0.5)} />
        </span>
      ) : null}
    </span>
  );
}

/** Whole minutes of work so far ("12m", "1h 5m"); nothing in the first minute. */
export function useElapsed(since: string | null): string | null {
  const started = since === null ? NaN : Date.parse(since);
  const minutes = useProgressClock(Number.isFinite(started), (now) =>
    Math.floor(Math.max(0, now - started) / 60_000),
  );
  if (minutes < 1) return null;
  return minutes < 60
    ? `${minutes}m`
    : `${Math.floor(minutes / 60)}h${minutes % 60 ? ` ${minutes % 60}m` : ""}`;
}

// Drop offscreen loops altogether. Once the window has paused and played a CSS animation,
// its play state can override the card's own CSS pause on the next scroll.
const watchBox = (box: HTMLDivElement | null) =>
  observeVisibleAnimation(box, (visible) => box?.toggleAttribute("data-box-offscreen", !visible));

/**
 * One chat as a box. The face (topic painting) and hue never change for a chat, so it
 * stays easy to find; the badge, status line and motion show what happens now.
 */
export function SessionBox({
  box,
  driver,
  agentId,
  isActive,
  isSelected,
  isPinned,
  machineLabel,
  identity,
  size = "sidebar",
  accessory,
}: {
  readonly box: SessionBoxPresentation;
  readonly identity?: string;
  /** Harness driver, for the agent's mascot. */
  readonly driver: string | null;
  readonly agentId?: string | null | undefined;
  readonly isActive: boolean;
  readonly isSelected: boolean;
  readonly isPinned: boolean;
  /** Where the chat runs, when not on this machine (e.g. "Studio"). */
  readonly machineLabel: string | null;
  readonly size?: "sidebar" | "board";
  /** Extra controls, e.g. a draft marker, shown in the top row. */
  readonly accessory?: ReactNode;
}) {
  const privacy = usePrivacyMode();
  const privateLabel = usePrivacyLabel();
  const elapsed = useElapsed(box.tone === "working" ? box.since : null);
  const board = size === "board";
  const name = privateLabel("Chat", identity ?? box.label, box.label);
  const machine = machineLabel && privateLabel("Computer", machineLabel, machineLabel);
  const marks = (
    <span className="flex shrink-0 items-center gap-1">
      {accessory}
      {isPinned ? <PinIcon aria-label="Pinned" className="size-3 shrink-0 opacity-60" /> : null}
      {driver ? (
        <HarnessMascot
          driver={driver}
          agentId={agentId}
          size={17}
          state={box.mascot}
          still={box.mascot === "idle"}
          workingCard={box.tone === "working"}
        />
      ) : null}
    </span>
  );
  // A reported stage may name the project or repeat the request.
  const status = (
    <span
      className={cn(
        "flex min-w-0 gap-1 opacity-70",
        board ? "items-end text-xs leading-4" : "mt-0.5 items-center text-3xs leading-tight",
        box.tone === "asking" && "font-medium text-(--box-asking-ink) opacity-100",
        box.tone === "failed" && "font-medium text-(--box-failed-ink) opacity-100",
      )}
    >
      {/* "2 subagents paused until 6:17 AM" is wider than a Board box. */}
      <span className={board ? "line-clamp-2 min-w-0 text-balance" : "truncate"}>
        {board && !privacy ? box.status : box.statusShort}
      </span>
      {elapsed ? <span className="shrink-0 tabular-nums">{elapsed}</span> : null}
      {box.tone === "unread" ? (
        <span
          role="img"
          aria-label="Unread"
          className="ml-auto size-1.5 shrink-0 self-center rounded-full bg-primary"
        />
      ) : null}
    </span>
  );
  const request =
    box.now && !privacy ? (
      <div
        className={cn(
          "truncate opacity-65",
          board ? "text-xs leading-4" : "text-3xs leading-tight",
        )}
      >
        ↳ {box.now}
      </div>
    ) : null;
  return (
    <div className={cn("@container w-full", board && "h-full")}>
      <div
        ref={box.tone === "working" || box.tone === "asking" ? watchBox : undefined}
        data-tone={box.tone}
        style={{ "--box-hue": box.hue } as CSSProperties}
        className={cn(
          "session-box relative flex w-full flex-col overflow-hidden text-left",
          board
            ? "h-full gap-0.5 border-b bg-transparent px-1 py-1.25 group-hover/sidebar-row:bg-accent/50 group-focus-visible/sidebar-row:ring-2 group-focus-visible/sidebar-row:ring-inset group-focus-visible/sidebar-row:ring-ring"
            : "session-box-shape rounded-xl border p-1.5 transition-[box-shadow,transform] duration-150 group-hover/sidebar-row:-translate-y-px group-hover/sidebar-row:shadow-md",
          isActive && "ring-2 ring-primary/70 ring-inset",
          !isActive && isSelected && "ring-2 ring-primary/40 ring-inset",
        )}
      >
        {board ? (
          <>
            <div className="flex items-start gap-2">
              <SessionBoxPainting box={box} size={30} />
              <div className="min-w-0 flex-1">
                <div className="line-clamp-2 text-sm leading-tight font-medium text-balance wrap-anywhere">
                  {name}
                </div>
                {request}
              </div>
            </div>
            <div className="mt-auto flex min-w-0 flex-wrap items-center gap-x-2">
              {/* A computer's name may take the next line; a long status stays beside the mascot. */}
              <span className="flex max-w-full min-w-0 items-center gap-2">
                <span className="flex min-w-[30px] shrink-0 justify-center">{marks}</span>
                {status}
              </span>
              {machine ? (
                <span className="ml-auto max-w-full truncate text-xs text-muted-foreground">
                  {machine}
                </span>
              ) : null}
            </div>
          </>
        ) : (
          <>
            <div className="relative flex items-start justify-between gap-1">
              <SessionBoxPainting box={box} size={30} inSidebarBox />
              <span className="flex min-w-0 flex-col items-end gap-0.5">
                {marks}
                {machine ? (
                  <span className="max-w-full truncate rounded-sm bg-(--box-edge) px-1 text-4xs leading-3.25 font-semibold tracking-wide uppercase opacity-80">
                    {machine}
                  </span>
                ) : null}
              </span>
            </div>
            <div className="relative mt-auto min-w-0">
              <div
                className={cn(
                  "text-xs leading-tight font-semibold tracking-tight break-words",
                  box.now ? "line-clamp-1" : "line-clamp-2",
                )}
              >
                {name}
              </div>
              {request}
              {status}
            </div>
          </>
        )}
        {box.tone === "working" ? (
          <span aria-hidden className="session-box-paintline absolute inset-x-2 bottom-0 h-1.5" />
        ) : null}
      </div>
    </div>
  );
}
