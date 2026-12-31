// @effect-diagnostics globalDate:off -- Names days on the viewer's calendar, from local midnights.
/** A reusable date or time label that follows the device when it travels. Intl captures
 * the zone at construction, so format the local clock fields in UTC using the offset
 * at the displayed instant (which can differ from today's across a DST change). */
export function localDateTimeFormatter(
  locale: string | undefined,
  options: Omit<Intl.DateTimeFormatOptions, "timeZone" | "timeZoneName">,
) {
  const formatter = new Intl.DateTimeFormat(locale, { ...options, timeZone: "UTC" });
  return {
    format: (at: Date | number) => {
      const date = typeof at === "number" ? new Date(at) : at;
      return formatter.format(date.getTime() - date.getTimezoneOffset() * 60_000);
    },
    hour12: formatter.resolvedOptions().hour12,
  };
}

export interface DayTimeFormats {
  /** `3:00 PM` */
  readonly time: (at: Date) => string;
  /** `8/13` */
  readonly date: (at: Date) => string;
  /** `8/13/2027` */
  readonly dateWithYear: (at: Date) => string;
}

const startOfDay = (at: Date) => new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime();

/** Local calendar days from `now` to `at`; negative once it has passed. */
export function calendarDaysUntil(at: Date, now: Date): number {
  // Round so DST-shifted 23/25 hour days still count as whole days.
  return Math.round((startOfDay(at) - startOfDay(now)) / 86_400_000);
}

/**
 * A moment by its day: today `3:00 PM`, `tomorrow at 3:00 PM`, `yesterday at 3:00 PM`,
 * any other day `8/13 3:00 PM`, with the year once it differs. Clients pass their own
 * clock and date formats.
 */
export function formatDayTime(at: Date, now: Date, formats: DayTimeFormats): string {
  const time = formats.time(at);
  switch (calendarDaysUntil(at, now)) {
    case 0:
      return time;
    case 1:
      return `tomorrow at ${time}`;
    case -1:
      return `yesterday at ${time}`;
  }
  const date = at.getFullYear() === now.getFullYear() ? formats.date : formats.dateWithYear;
  return `${date(at)} ${time}`;
}
