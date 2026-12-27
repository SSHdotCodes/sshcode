import {
  type OrchestrationV2LimitRecovery,
  type OrchestrationV2LimitRecoveryUpdate,
  type RunId,
} from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { GaugeIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { atWallTime } from "../../lib/atWallTime";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

type RecoveryProps = {
  runId: RunId;
  resetAt: string | null;
  stoppedAt: string;
  snoozedUntil: string | null;
  recovery: OrchestrationV2LimitRecovery | null;
  timestampFormat: TimestampFormat;
  nowMs?: number;
  onChange: (recovery: OrchestrationV2LimitRecoveryUpdate) => Promise<void>;
  onResumeNow?: (() => Promise<void> | void) | undefined;
};

export function usageLimitRecoveryBannerItem(props: RecoveryProps): ComposerBannerStackItem {
  const { runId, resetAt, stoppedAt, timestampFormat, onResumeNow } = props;
  const nowMs = props.nowMs ?? Date.now();
  const resetMs = resetAt === null ? Number.NaN : Date.parse(resetAt);
  const canSchedule =
    resetAt !== null && Number.isFinite(resetMs) && resetMs > Date.parse(stoppedAt);
  const hasReset = canSchedule && resetMs <= nowMs;
  const actions = canSchedule ? (
    <RecoveryActions key={`${runId}:${resetAt}`} {...props} />
  ) : onResumeNow ? (
    <ResumeNowAction key={`${runId}:retry`} label="Try again" onResumeNow={onResumeNow} />
  ) : null;
  return {
    id: `usage-limit-recovery:${runId}`,
    variant: "warning",
    priority: "urgent",
    icon: <GaugeIcon />,
    title: hasReset ? "Limit has reset" : "Usage limit reached",
    description: hasReset
      ? "You can resume this chat now."
      : canSchedule
        ? `Resets ${formatUpcomingTimestamp(resetAt, timestampFormat)}`
        : "The reset time is not known. Send your message again later.",
    actions,
  };
}

function ResumeNowAction({
  label,
  onResumeNow,
}: {
  label: string;
  onResumeNow: () => Promise<void> | void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function resume() {
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      await onResumeNow();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not resume chat.");
    }
    setPending(false);
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button size="xs" variant="ghost" disabled={pending} onClick={() => void resume()}>
        {pending ? "Resuming…" : label}
      </Button>
      {error ? (
        <p role="alert" className="basis-full text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function RecoveryActions({
  runId,
  resetAt,
  recovery,
  snoozedUntil,
  nowMs: initialNowMs,
  onChange,
  onResumeNow,
}: RecoveryProps) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => initialNowMs ?? Date.now());
  const effectiveNowMs = Math.max(nowMs, initialNowMs ?? 0);
  useEffect(() => {
    const reset = Date.parse(resetAt ?? "");
    if (!(reset > Math.max(effectiveNowMs, Date.now()))) return;
    return atWallTime(reset, () => setNowMs(Date.now()));
  }, [resetAt, effectiveNowMs]);

  const resetMs = resetAt === null ? Number.NaN : Date.parse(resetAt);
  const hasReset = Number.isFinite(resetMs) && resetMs <= effectiveNowMs;
  const scheduled =
    recovery?.runId === runId && recovery.resetAt === resetAt && recovery.autoResume;
  const snoozed =
    recovery?.snooze === true &&
    recovery.runId === runId &&
    recovery.resetAt === resetAt &&
    resetAt !== null &&
    snoozedUntil !== null &&
    Date.parse(snoozedUntil) === resetMs;
  async function toggle(action: "resume" | "snooze") {
    if (resetAt === null || pending) return;
    if (action === "resume" && Date.parse(resetAt) <= Date.now()) {
      setPending(true);
      setError(null);
      try {
        if (onResumeNow) {
          await onResumeNow();
        } else {
          await onChange({ runId, resetAt, autoResume: true });
        }
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Could not resume chat.");
      }
      setPending(false);
      return;
    }
    if (action === "snooze" && !snoozed && Date.parse(resetAt) <= Date.now()) {
      setError("The limit has reset. Resume this chat now.");
      setNowMs(Date.now());
      return;
    }
    setPending(true);
    setError(null);
    try {
      await onChange({
        runId,
        resetAt,
        ...(action === "resume" ? { autoResume: !scheduled } : { snooze: !snoozed }),
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not change limit recovery.");
    }
    setPending(false);
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button size="xs" variant="ghost" disabled={pending} onClick={() => void toggle("resume")}>
        {pending
          ? hasReset
            ? "Resuming…"
            : "Saving…"
          : hasReset
            ? "Resume now"
            : scheduled
              ? "Cancel auto-resume"
              : "Resume at reset"}
      </Button>
      {!hasReset && !snoozed ? (
        <Button size="xs" variant="ghost" disabled={pending} onClick={() => void toggle("snooze")}>
          {pending ? "Saving…" : "Snooze until reset"}
        </Button>
      ) : null}
      {error ? (
        <p role="alert" className="basis-full text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
