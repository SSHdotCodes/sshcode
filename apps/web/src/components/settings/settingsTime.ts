// Made on first use, so settings times follow the viewer's time zone at that moment.
let settingsTimeFormat: Intl.DateTimeFormat | undefined;
const settingsTimeFormatter = () =>
  (settingsTimeFormat ??= new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZoneName: "short",
  }));

/** Absolute status dates in settings, on the viewer's 12-hour clock with its zone. */
export function formatSettingsTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : settingsTimeFormatter().format(date);
}

let clock: { readonly today: Intl.DateTimeFormat; readonly older: Intl.DateTimeFormat } | undefined;

/** A moment on the viewer's own clock: "6:44 PM" today, "Dec 26, 6:44 PM" for another day. */
export function formatConnectionTime(ms: number, now = Date.now()): string {
  const time = { hour: "numeric", minute: "2-digit", hour12: true } as const;
  // Made on first use, so the page's own time zone counts.
  clock ??= {
    today: new Intl.DateTimeFormat("en-US", time),
    older: new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", ...time }),
  };
  const today = new Date(ms).toDateString() === new Date(now).toDateString();
  return (today ? clock.today : clock.older).format(ms);
}
