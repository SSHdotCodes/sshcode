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

/** A short date, optionally with the time. Only dates outside the viewer's year need a year. */
export function localShortDateFormatter(
  locale?: string,
  time: Pick<Intl.DateTimeFormatOptions, "hour" | "minute" | "hour12"> = {},
) {
  const options = { month: "short", day: "numeric", ...time } as const;
  const current = localDateTimeFormatter(locale, options);
  const other = localDateTimeFormatter(locale, { ...options, year: "numeric" });
  return (date: Date, currentYear: number) =>
    (date.getFullYear() === currentYear ? current : other).format(date);
}

const comingFormats = new Map<string, ReadonlyArray<(at: number) => string>>();

/**
 * A coming moment that must not read as today's: `5:35 AM` today, `Sat 5:35 AM` this week,
 * `Nov 5, 5:35 AM` from six days on, when a weekday could be this week's or the next. Once it has
 * passed, the time alone. `clock` writes the time, in the same `locale` and `timeZone`.
 */
export function formatComingTime(
  at: number,
  now: number,
  clock: (at: number) => string,
  timeZone?: string,
  locale?: string,
): string {
  const key = `${timeZone} ${locale}`;
  let formats = comingFormats.get(key);
  if (formats === undefined) {
    const make = (options: Intl.DateTimeFormatOptions) => {
      const formatter =
        timeZone === undefined
          ? localDateTimeFormatter(locale, options)
          : new Intl.DateTimeFormat(locale, { ...options, timeZone });
      return (ms: number) => formatter.format(ms);
    };
    formats = [
      make({ year: "numeric", month: "numeric", day: "numeric" }),
      make({ weekday: "short" }),
      make({ month: "short", day: "numeric" }),
    ];
    comingFormats.set(key, formats);
  }
  const [day, weekday, date] = formats as [
    (ms: number) => string,
    (ms: number) => string,
    (ms: number) => string,
  ];
  if (!(at > now) || day(at) === day(now)) return clock(at);
  return at - now < 6 * 86_400_000 ? `${weekday(at)} ${clock(at)}` : `${date(at)}, ${clock(at)}`;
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

/** Inclusive lower bound for reports about this month on the viewer's calendar. */
export function localMonthStart(nowMs: number): string {
  const now = new Date(nowMs);
  return new Date(now.getFullYear(), now.getMonth(), 1).toISOString();
}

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
