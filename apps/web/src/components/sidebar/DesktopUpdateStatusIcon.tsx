import { RefreshIcon } from "~/components/ui/refresh-icon";
import { CheckIcon, CircleArrowUpIcon, DownloadIcon, RotateCwIcon } from "lucide-react";
import { useEffect, useState } from "react";

/** One turn of `animate-spin`. */
const CHECK_TURN_MS = 1_000;
const DOWNLOAD_PROGRESS_RADIUS = 14;
const DOWNLOAD_PROGRESS_CIRCUMFERENCE = 2 * Math.PI * DOWNLOAD_PROGRESS_RADIUS;

export type DesktopUpdateStatusIconState =
  | "idle"
  | "checking"
  | "available"
  | "downloading"
  | "downloaded"
  // Other machines or providers have updates. Matches the server update icon
  // in Connections settings; the download arrow stays for this app's own file.
  | "everything";

function normalizeDesktopUpdateDownloadPercent(percent: number | null): number {
  if (percent === null || !Number.isFinite(percent)) return 0;
  return Math.min(100, Math.max(0, percent));
}

export function shouldShowDesktopUpdateCheckIcon({
  isAnimationLatched,
  isChecking,
  prefersReducedMotion,
}: {
  readonly isAnimationLatched: boolean;
  readonly isChecking: boolean;
  readonly prefersReducedMotion: boolean;
}): boolean {
  return isChecking || (isAnimationLatched && !prefersReducedMotion);
}

function DesktopUpdateAvailableIcon() {
  return (
    <span className="relative grid size-4 place-items-center">
      <DownloadIcon className="size-4" />
      <span
        aria-hidden="true"
        className="absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-current ring-2 ring-sidebar-control-surface"
      />
    </span>
  );
}

function DesktopUpdateDownloadingIcon({ percent }: { readonly percent: number | null }) {
  const normalizedPercent = normalizeDesktopUpdateDownloadPercent(percent);
  const progressOffset = DOWNLOAD_PROGRESS_CIRCUMFERENCE * (1 - normalizedPercent / 100);

  return (
    <span className="relative grid size-8 place-items-center">
      <svg
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 size-full -rotate-90"
        viewBox="0 0 32 32"
      >
        <circle
          cx="16"
          cy="16"
          r={DOWNLOAD_PROGRESS_RADIUS}
          fill="none"
          className="stroke-current/22"
          strokeWidth="1.5"
        />
        <circle
          cx="16"
          cy="16"
          r={DOWNLOAD_PROGRESS_RADIUS}
          fill="none"
          stroke="currentColor"
          strokeDasharray={DOWNLOAD_PROGRESS_CIRCUMFERENCE}
          strokeDashoffset={progressOffset}
          strokeLinecap="round"
          strokeWidth="1.5"
          className="transition-[stroke-dashoffset] duration-300 ease-out motion-reduce:transition-none"
        />
      </svg>
      <DownloadIcon className="size-4" />
    </span>
  );
}

function DesktopUpdateDownloadedIcon() {
  return (
    <span className="relative grid size-4 place-items-center">
      <RotateCwIcon className="size-4" />
      <span className="absolute -right-1 -bottom-1 grid size-2.5 place-items-center rounded-full bg-foreground text-background ring-2 ring-background">
        <CheckIcon className="size-2" strokeWidth={3} />
      </span>
    </span>
  );
}

/** The arrow turns from the moment it appears. After the check it finishes its turn. */
function DesktopUpdateCheckIcon({
  isAnimating,
  isChecking,
  onTurned,
}: {
  readonly isAnimating: boolean;
  readonly isChecking: boolean;
  readonly onTurned: () => void;
}) {
  const [startedAt] = useState(() => performance.now());
  useEffect(() => {
    if (!isAnimating || isChecking) return;
    const turned = (performance.now() - startedAt) % CHECK_TURN_MS;
    const timer = window.setTimeout(onTurned, CHECK_TURN_MS - turned);
    return () => window.clearTimeout(timer);
  }, [isAnimating, isChecking, onTurned, startedAt]);
  return <RefreshIcon className="size-4" refreshing={isAnimating} />;
}

export function DesktopUpdateStatusIcon({
  downloadPercent,
  isCheckAnimating,
  isChecking,
  onCheckTurned,
  status,
}: {
  readonly downloadPercent?: number | null;
  readonly isCheckAnimating: boolean;
  readonly isChecking: boolean;
  /** The check is over and the arrow is upright again. */
  readonly onCheckTurned: () => void;
  readonly status: DesktopUpdateStatusIconState;
}) {
  if (status === "available") return <DesktopUpdateAvailableIcon />;
  if (status === "downloading") {
    return <DesktopUpdateDownloadingIcon percent={downloadPercent ?? null} />;
  }
  if (status === "downloaded") return <DesktopUpdateDownloadedIcon />;
  if (status === "everything") return <CircleArrowUpIcon className="size-4" />;

  return (
    <DesktopUpdateCheckIcon
      isAnimating={status === "checking" && isCheckAnimating}
      isChecking={isChecking}
      onTurned={onCheckTurned}
    />
  );
}
