import type { WrappedSpans } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** A stretch of time in which a zone's clocks stay this many minutes ahead of UTC. */
export interface ZoneStretch {
  readonly from: number;
  readonly until: number;
  readonly minutes: number;
}

const minutesAhead = (zone: DateTime.TimeZone, at: number) =>
  Math.round(DateTime.zonedOffset(DateTime.makeZonedUnsafe(at, { timeZone: zone })) / MINUTE);

/**
 * The person's year as stretches with the same clock, one more per change to or from summer time,
 * so every moment in it can be placed on a day without asking the calendar again. Null for a name
 * that is no time zone.
 */
export function zoneYear(timeZone: string, year: number): readonly ZoneStretch[] | null {
  const zone = DateTime.zoneMakeNamed(timeZone);
  if (zone._tag === "None") return null;
  const newYear = (of: number) =>
    DateTime.toEpochMillis(
      DateTime.makeZonedUnsafe(
        { year: of, month: 1, day: 1 },
        { timeZone: zone.value, adjustForTimeZone: true },
      ),
    );
  const start = newYear(year);
  const end = newYear(year + 1);
  const stretches: ZoneStretch[] = [];
  let from = start;
  let minutes = minutesAhead(zone.value, start);
  for (let at = start; at < end;) {
    const next = Math.min(at + DAY, end);
    const then = minutesAhead(zone.value, next - 1);
    if (then !== minutes) {
      let after: number;
      if (minutesAhead(zone.value, at) !== minutes) {
        after = at;
      } else {
        let before = at;
        after = next - 1;
        while (after - before > 1) {
          const middle = Math.floor((before + after) / 2);
          if (minutesAhead(zone.value, middle) === minutes) before = middle;
          else after = middle;
        }
      }
      stretches.push({ from, until: after, minutes });
      from = after;
      minutes = then;
    }
    at = next;
  }
  stretches.push({ from, until: end, minutes });
  return stretches;
}

/** The local day a moment is on, counted from 1970. A turn may run past the year's end. */
export function dayNumber(stretches: readonly ZoneStretch[], at: number): number {
  const stretch = stretches.find(({ until }) => at < until) ?? stretches.at(-1)!;
  return Math.floor((at + stretch.minutes * MINUTE) / DAY);
}

/** `2026-10-15` for a day counted from 1970, and back. */
export const dayName = (day: number) => DateTime.formatIsoDateUtc(DateTime.makeUnsafe(day * DAY));
export const dayOfName = (name: string) => Math.round(Date.parse(`${name}T00:00:00Z`) / DAY);

/** The moments the number of working agents changed, and by how many. */
function* changes({ from, steps }: WrappedSpans): Generator<readonly [number, number]> {
  let at = from;
  for (const [, seconds, letters] of steps.matchAll(/(\d+)([UD]+)/g)) {
    at += Number(seconds);
    let change = 0;
    for (const letter of letters!) change += letter === "U" ? 1 : -1;
    yield [at, change];
  }
}

/** Most agents working in the same moment, over all computers' spans together: ever and by day. */
export function peakOf(
  spans: readonly WrappedSpans[],
  stretches: readonly ZoneStretch[],
): {
  readonly peak: { readonly agents: number; readonly at: number } | null;
  readonly days: ReadonlyMap<number, number>;
} {
  const all = spans.flatMap((one) => [...changes(one)]);
  if (spans.length > 1) all.sort((a, b) => a[0] - b[0]);
  const days = new Map<number, number>();
  if (stretches.length === 0) return { peak: null, days };
  const yearStart = stretches[0]!.from;
  const yearEnd = stretches.at(-1)!.until;
  const firstDay = dayNumber(stretches, yearStart);
  const lastDay = dayNumber(stretches, yearEnd - 1);
  let peak: { agents: number; at: number } | null = null;
  let agents = 0;
  for (let index = 0; index < all.length; index++) {
    const [at, change] = all[index]!;
    agents += change;
    const next = all[index + 1]?.[0];
    // Several changes in one second are one step: who stops makes room for who begins.
    if (next === at || agents <= 0) continue;
    const atMs = at * 1000;
    if (atMs >= yearEnd) continue;
    if (agents > (peak?.agents ?? 0)) peak = { agents, at: atMs };
    // The same number goes on until the next step, over midnight too, capped to the year.
    const first = Math.max(firstDay, dayNumber(stretches, atMs));
    const endMs = next === undefined ? atMs : Math.min(next * 1000 - 1, yearEnd - 1);
    const last = Math.min(lastDay, dayNumber(stretches, endMs));
    for (let day = first; day <= last; day++)
      if (agents > (days.get(day) ?? 0)) days.set(day, agents);
  }
  return { peak, days };
}
