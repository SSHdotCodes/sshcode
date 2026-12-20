import { turnWaitClock, type TurnWait } from "@t3tools/shared/chatControls";

import { useNowSecond } from "../hooks/useNowSecond";
import { workingDurationShownMs } from "./Sidebar.logic";

/**
 * A waiting turn's clock: time left on a sleep ("34m left"), else time waited ("12m"). It runs
 * on the clock every running row shares and re-renders only when the shown label changes.
 */
export function TurnWaitClock(props: { readonly wait: TurnWait; readonly prefix?: string }) {
  const { endsAtMs, sinceMs } = props.wait;
  const shownMs = useNowSecond(true, (now) =>
    workingDurationShownMs(
      endsAtMs !== null ? endsAtMs - now : sinceMs !== null ? now - sinceMs : Number.NaN,
    ),
  );
  const label = turnWaitClock(
    props.wait,
    endsAtMs !== null ? endsAtMs - shownMs : (sinceMs ?? 0) + shownMs,
  );
  return label === null ? null : (
    <span className="tabular-nums">
      {props.prefix}
      {label}
    </span>
  );
}
