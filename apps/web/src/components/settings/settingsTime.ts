import { localDateTimeFormatter } from "@t3tools/shared/dayTime";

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

const time = { hour: "numeric", minute: "2-digit", hour12: true } as const;
const connectionTime = localDateTimeFormatter("en-US", time);
const connectionDate = localDateTimeFormatter("en-US", { month: "short", day: "numeric", ...time });

/** A moment on the viewer's own clock: "6:44 PM" today, "Dec 26, 6:44 PM" for another day. */
export function formatConnectionTime(ms: number, now = Date.now()): string {
  const today = new Date(ms).toDateString() === new Date(now).toDateString();
  return (today ? connectionTime : connectionDate).format(ms);
}
