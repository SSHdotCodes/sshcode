import { useAtomValue } from "@effect/atom-react";
import { createDayActivityReader, dayActivitySummary } from "@t3tools/client-runtime/day-activity";
import { harnessIdentityTint } from "@t3tools/shared/harnessMascots";
import { Atom } from "effect/reactivity";
import { memo } from "react";

import { useNowMinuteMs } from "../../hooks/useNowMinute";
import { environmentPresentations } from "../../state/presentation";
import { environmentThreadShells, subagentDayRunsAtom } from "../../state/threads";

const HOURS = 24;
const HOUR = 3_600_000;
/** The strip's bars are this tall at their busiest hour, in CSS pixels. */
const BAR_HEIGHT = 18;

const readDayActivity = createDayActivityReader();
/**
 * The 24 hours that end on the one `now` is in. While agents work the list changes several times
 * a second, and hardly ever what it adds to the day: the answer stays the same object then, so
 * the strip draws nothing.
 */
const dayActivityAtom = Atom.family((now: number) =>
  Atom.make((get) =>
    readDayActivity(
      // Subagents count too, though the list above hides them.
      [...get(environmentThreadShells.threadShellsAtom), ...get(subagentDayRunsAtom)],
      now,
      new Date(now).setMinutes(0, 0, 0) - (HOURS - 1) * HOUR,
    ),
  ).pipe(Atom.withLabel("web-sidebar-day-activity")),
);

/** The identity colour of the provider behind an `environment:instance`. */
function leadTint(
  presentations: ReadonlyMap<
    string,
    {
      readonly serverConfig: {
        readonly providers: ReadonlyArray<{ readonly instanceId: string; readonly driver: string }>;
      } | null;
    }
  >,
  source: string | null,
): string | null {
  for (const [environmentId, presentation] of presentations) {
    for (const provider of presentation.serverConfig?.providers ?? []) {
      if (`${environmentId}:${provider.instanceId}` === source) {
        return harnessIdentityTint(provider.driver);
      }
    }
  }
  return null;
}

/**
 * The day up to now in one slim strip over the sidebar's footer: a bar per hour, as tall
 * as the hour was busy, and a line saying how much ran. The 24 hours end on the current
 * one, so the strip is never empty just after midnight. A narrow sidebar keeps the bars
 * and leaves the count to the strip's label for screen readers.
 */
export const SidebarDayStrip = memo(function SidebarDayStrip() {
  const activity = useAtomValue(dayActivityAtom(useNowMinuteMs()));
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  // The colour of whichever provider did the most of the day's work.
  const tint = leadTint(presentations, activity.leadSource);
  const summary = dayActivitySummary(activity);
  const { levels, currentHour } = activity;

  return (
    <section
      aria-label={`Last 24 hours: ${summary}`}
      className="@container flex h-9.5 shrink-0 items-center gap-2.5 border-t border-sidebar-border/60 px-3.5 text-xs"
    >
      <h3 className="shrink-0 font-medium text-muted-foreground">Last 24h</h3>
      <div
        aria-hidden
        className="flex h-4.5 min-w-0 flex-1 items-end gap-0.5 text-info"
        style={{ color: tint ?? undefined }}
      >
        {levels.map((level, hour) => (
          <span
            // oxlint-disable-next-line react/no-array-index-key -- an hour's bar is its place in the day
            key={hour}
            className={
              level === 0 || hour > currentHour
                ? "h-0.5 min-w-0 flex-1 rounded-xs bg-sidebar-foreground/10"
                : "min-w-0 flex-1 rounded-xs bg-current opacity-75"
            }
            style={
              level === 0 || hour > currentHour ? undefined : { height: (level / 4) * BAR_HEIGHT }
            }
          />
        ))}
      </div>
      <span
        aria-hidden
        className="hidden shrink-0 text-muted-foreground tabular-nums @[19rem]:inline"
      >
        {summary}
      </span>
    </section>
  );
});
