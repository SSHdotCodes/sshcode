// @effect-diagnostics globalDate:off - Calendar dates and clocks in the reader's time zone.
import type { WrappedComputer } from "../state/wrapped.ts";
import type { WrappedReport } from "./report.ts";

export const wrappedTitle = (year: number) => `Your ${year} in SSHCode`;
export const wrappedPictureTitle = "My year in SSHCode";
export const wrappedHours = ["12 AM", "6 AM", "noon", "6 PM", "12 AM"];
export const countingYear = (year: number) => `Counting your ${year}…`;
export const emptyYear = (year: number) => `Nothing to look back on in ${year} yet.`;

/** Counting takes a second or two. A computer that is slower than this is left out. */
export const WRAPPED_WAIT_MS = 12_000;

const MISSING: Partial<Record<WrappedComputer["state"], string>> = {
  away: "is not connected",
  old: "needs an SSHCode update",
  failed: "could not count its year",
  loading: "is still counting",
};

/** Which computers' years are not in the numbers, in one line. */
export function missingNotice(computers: ReadonlyArray<WrappedComputer>): string | undefined {
  const missing = computers.filter(
    (computer) => !computer.counted && MISSING[computer.state] !== undefined,
  );
  if (missing.length === 0) return undefined;
  if (missing.length === 1) return `Without ${missing[0]!.label}: it ${MISSING[missing[0]!.state]}`;
  return `Without ${missing
    .slice(0, -1)
    .map((computer) => computer.label)
    .join(", ")} and ${missing.at(-1)!.label}, which did not answer`;
}

export type Rgb = readonly [number, number, number];
export interface Look {
  readonly sky: ReadonlyArray<Rgb>;
  readonly rock: ReadonlyArray<Rgb>;
  readonly far: ReadonlyArray<Rgb>;
  readonly ground: ReadonlyArray<Rgb>;
  readonly orb: Rgb;
  readonly digits: readonly [Rgb, Rgb];
  /** How much of the night's stars shows. */
  readonly stars: number;
}
export interface View {
  /** The day in the middle of the picture. */
  readonly day: number;
  /** Pixels a day takes. */
  readonly dayWidth: number;
  /** How tall the highest peak stands, as a share of the picture. */
  readonly rise: number;
  /** The same for the pale range behind it. */
  readonly farRise: number;
  readonly orbX: number;
  readonly orbY: number;
  readonly orbSize: number;
  /** 0: the days; 1: the summits given apart. */
  readonly summits: number;
  /** Share of the lanterns that are lit. */
  readonly lanterns: number;
  /** 0: a scattering of stars; 1: every star at its hour. */
  readonly starHours: number;
  /** How much of the number is there: 0 to 1. */
  readonly digits: number;
  /** How far the pennant is up: 0 to 1. */
  readonly flag: number;
}
export interface Summit {
  /** Both are shares: of the picture's width, and of the highest summit. */
  readonly x: number;
  readonly height: number;
}
const hex = (value: string): Rgb => [
  parseInt(value.slice(1, 3), 16),
  parseInt(value.slice(3, 5), 16),
  parseInt(value.slice(5, 7), 16),
];
const ramp = (...values: ReadonlyArray<string>) => values.map(hex);
const look = (
  sky: string,
  far: string,
  rock: string,
  ground: string,
  orb: string,
  digits: readonly [string, string],
  stars: number,
): Look => ({
  sky: ramp(...sky.split(" ")),
  far: ramp(...far.split(" ")),
  rock: ramp(...rock.split(" ")),
  ground: ramp(...ground.split(" ")),
  orb: hex(orb),
  digits: [hex(digits[0]), hex(digits[1])],
  stars,
});

export const LOOKS = {
  dawn: look(
    "#14151b #1f2028 #34313a #5b4b4b #94705a #cfa27a #f5d9ab",
    "#4a4145 #6d5a55 #96785f",
    "#17181d #26252c #433b3f #75604f #b58f6c #f1cf9f",
    "#0e0f12 #16171b #211f24",
    "#fff0d2",
    ["#fff1d6", "#e9c08e"],
    0.35,
  ),
  day: look(
    "#6f91a5 #86a3b1 #9fb5bc #b8c6c5 #d0d6cb #e6e4d3 #f6efdc",
    "#8ea3a8 #a5b4b3 #bcc4bc",
    "#33434c #4a5b63 #6b7a7d #979d97 #c8c5b5 #f7f1df",
    "#16201f #1f2b29 #2c3a35",
    "#fffaea",
    ["#22323b", "#3c505a"],
    0,
  ),
  gold: look(
    "#585862 #77706f #9b867a #bf9f80 #dcb98a #f0d2a0 #fdeac4",
    "#8b7a72 #a78f7c #c2a585",
    "#26262d #3e3a3e #665853 #977c64 #cda679 #fbdfae",
    "#131316 #1e1c1e #2c2725",
    "#fff4d9",
    ["#2c211d", "#5a4335"],
    0,
  ),
  dusk: look(
    "#101113 #18181b #272423 #42362e #6d553f #a98359 #eec48c",
    "#33291f #4b3b2c #69523b",
    "#121315 #1f1e1f #38312d #5e4d3c #96774f #e3ba83",
    "#0a0b0c #111213 #1a191a",
    "#ffeac8",
    ["#ffeccd", "#dfb27a"],
    0.4,
  ),
  night: look(
    "#0a0b10 #0e1017 #141722 #1c2130 #283046 #39455f #56658a",
    "#1b2030 #252c40 #323b54",
    "#0c0e14 #151923 #232938 #394257 #5f6b85 #a8b2c6",
    "#07080b #0c0e13 #13161e",
    "#f4eedd",
    ["#f4efe2", "#a9b3c9"],
    1,
  ),
  sunrise: look(
    "#2d3246 #494a61 #766875 #ab8179 #dba280 #f6c793 #ffebc4",
    "#75697a #97807f #b9988a",
    "#20222e #373644 #5f5460 #96786f #d9a67f #ffdfb0",
    "#101219 #1a1b24 #272530",
    "#fff6de",
    ["#fff5de", "#ffd9a6"],
    0.08,
  ),
} as const;

/** One tree or star for this many, so a small year is not bare and a large one not a hedge. */
export const treeWorth = (subagents: number) => (subagents > 1500 ? 10 : subagents > 300 ? 5 : 1);
export const starWorth = (prompts: number) => (prompts > 3000 ? 10 : prompts > 600 ? 5 : 1);

export interface WrappedSlide {
  readonly id: string;
  /** Stands in the sky, over the number. */
  readonly above: string;
  /** Drawn into the landscape, behind the mountains. Empty on a slide without one. */
  readonly digits: string;
  /** The number counts up to this. */
  readonly count?: number;
  readonly below: string;
  readonly note?: string;
  readonly look: keyof typeof LOOKS;
  readonly orb: "sun" | "moon";
  readonly view: View;
  /** How tall the number is, and where its foot stands, as shares of the picture. */
  readonly size: number;
  readonly foot: number;
  /** How long the camera takes, and how long the slide stays when nobody turns the page. */
  readonly moveMs: number;
  readonly stayMs: number;
}

export interface WrappedClimber {
  readonly name: string;
  readonly model: string;
  readonly provider: string;
  readonly turns: number;
  /** Space for a name centered under this summit, as a fraction of the picture. */
  readonly labelWidth: number;
  readonly summit: Summit;
}

const HOUR = 24;
export const wholeNumber = (value: number) => Math.round(value).toLocaleString("en-US");
/** One decimal below ten, as a turn of 2.4 hours needs it and one of 15.9 can have it. */
const hoursOf = (hours: number) =>
  hours < 20 ? String(Math.round(hours * 10) / 10) : wholeNumber(hours);
export const shortNumber = (value: number) =>
  value >= 1e12
    ? `${(value / 1e12).toFixed(1)} T`
    : value >= 1e9
      ? `${(value / 1e9).toFixed(value >= 1e11 ? 0 : 1)} B`
      : value >= 1e6
        ? `${(value / 1e6).toFixed(value >= 1e8 ? 0 : 1)} M`
        : wholeNumber(value);
const plural = (count: number, one: string, many = `${one}s`) =>
  `${wholeNumber(count)} ${count === 1 ? one : many}`;

/** A day of the calendar: noon keeps it the same day wherever it is read. */
const calendarDay = (date: string, options: Intl.DateTimeFormatOptions) =>
  new Date(`${date}T12:00:00Z`).toLocaleDateString("en-US", { ...options, timeZone: "UTC" });
export const longDay = (date: string) => calendarDay(date, { month: "long", day: "numeric" });
const localDay = (time: Date) =>
  [time.getFullYear(), time.getMonth() + 1, time.getDate()]
    .map((part, index) => String(part).padStart(index === 0 ? 4 : 2, "0"))
    .join("-");
const clock = (hour: number) => `${hour % 12 === 0 ? 12 : hour % 12} ${hour < 12 ? "AM" : "PM"}`;

const listed = (parts: ReadonlyArray<string>) =>
  parts.length < 2
    ? (parts[0] ?? "")
    : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;

/** The models that took the most turns, each with its mountain. */
export function wrappedClimbers(report: WrappedReport, most = 5): ReadonlyArray<WrappedClimber> {
  const models = report.models.slice(0, most);
  const top = models[0]?.turns ?? 1;
  const spacing = 0.94 / Math.max(1, models.length);
  return models.map((model, index) => ({
    name: model.name,
    model: model.model,
    provider: model.provider,
    turns: model.turns,
    labelWidth: spacing * 0.94,
    summit: {
      x: 0.03 + (index + 0.5) * spacing,
      height: 0.32 + 0.68 * (model.turns / top),
    },
  }));
}

export function wrappedSlides(report: WrappedReport): ReadonlyArray<WrappedSlide> {
  const days = report.daily;
  const last = Math.max(0, days.length - 1);
  const dayAt = (date: string) =>
    Math.max(
      0,
      days.findIndex((day) => day.date === date),
    );
  const view = (part: Partial<View>): View => ({
    day: last / 2,
    dayWidth: 22,
    rise: 0.4,
    farRise: 0.2,
    orbX: 0.1,
    orbY: 0.6,
    orbSize: 0.09,
    summits: 0,
    lanterns: 0,
    starHours: 0,
    digits: 1,
    flag: 0,
    ...part,
  });
  const slides: WrappedSlide[] = [];
  const add = (
    slide: Omit<WrappedSlide, "size" | "foot" | "orb" | "moveMs" | "stayMs"> &
      Partial<WrappedSlide>,
  ) =>
    slides.push({
      size: 0.38,
      foot: 0.56,
      orb: "sun",
      moveMs: 3000,
      stayMs: 6500,
      ...slide,
    });

  const firstBusy = days.findIndex((day) => day.turns > (report.busiest?.turns ?? 0) * 0.3);
  add({
    id: "open",
    above: "Your year in SSHCode",
    digits: String(report.year),
    below:
      report.from === report.to
        ? `It began on ${longDay(report.from)}.`
        : `${longDay(report.from)} to ${longDay(report.to)}. Every peak is a day you worked.`,
    look: "dawn",
    view: view({ day: Math.max(0, firstBusy) + 2, dayWidth: 30, rise: 0.35, orbY: 0.62 }),
    moveMs: 5000,
    stayMs: 6000,
  });

  const several = report.computers.filter((computer) => computer.turns > 0);
  add({
    id: "turns",
    above: `Turns in ${plural(report.spanDays, "day")}`,
    digits: wholeNumber(report.turns),
    count: report.turns,
    below: "The higher the peak, the more your agents did that day.",
    ...(several.length > 1
      ? {
          note: listed(
            several.slice(0, 4).map((one) => `${wholeNumber(one.turns)} on ${one.label}`),
          ),
        }
      : {}),
    look: "day",
    view: view({
      day: Math.max(last / 2, last - 12),
      dayWidth: 17,
      rise: 0.36,
      orbX: 0.07,
      orbY: 0.2,
      orbSize: 0.07,
    }),
    moveMs: 7000,
    stayMs: 9500,
  });

  const { busiest } = report;
  if (busiest !== null && days.length > 2)
    add({
      id: "busiest",
      above: "The highest peak",
      digits: calendarDay(busiest.date, { month: "short", day: "numeric" }),
      below: `${plural(busiest.turns, "turn")} on one ${calendarDay(busiest.date, { weekday: "long" })}.`,
      ...(busiest.subagents > 0 && busiest.prompts > 0
        ? {
            note: `${plural(busiest.prompts, "message")} from you, ${plural(busiest.subagents, "subagent")} started`,
          }
        : {}),
      look: "gold",
      view: view({ day: dayAt(busiest.date) - 4.6, dayWidth: 34, rise: 0.37, orbY: 0.58, flag: 1 }),
      moveMs: 2800,
    });

  if (report.subagents > 0) {
    const planted = days.reduce((a, b) => (b.subagents > a.subagents ? b : a));
    const worth = treeWorth(report.subagents);
    add({
      id: "subagents",
      above: "Subagents",
      digits: wholeNumber(report.subagents),
      count: report.subagents,
      below: `Every tree stands for ${worth === 1 ? "one" : worth === 5 ? "five" : "ten"}. ${longDay(planted.date)} planted the most: ${wholeNumber(planted.subagents)}.`,
      look: "gold",
      view: view({ day: dayAt(planted.date) - 3, dayWidth: 34, rise: 0.3, orbY: 0.68 }),
      moveMs: 3200,
      stayMs: 7000,
    });
  }

  if (report.tokens > 0)
    add({
      id: "tokens",
      above: "Tokens read and written",
      digits: shortNumber(report.tokens),
      below: "The pale range behind the peaks is your tokens, week by week.",
      ...(report.outputTokens > 0
        ? { note: `${shortNumber(report.outputTokens)} of them written by your agents` }
        : {}),
      look: "dusk",
      view: view({
        day: last / 2,
        dayWidth: 13,
        rise: 0.13,
        farRise: 0.52,
        orbY: 0.72,
        orbSize: 0.1,
      }),
      foot: 0.44,
      size: 0.32,
      moveMs: 3400,
    });

  if (report.peak !== null && report.peak.agents > 1) {
    const at = new Date(report.peak.at);
    add({
      id: "together",
      above: "At the same time",
      digits: wholeNumber(report.peak.agents),
      count: report.peak.agents,
      below: `agents were at work on ${longDay(localDay(at))} at ${at.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}. One light for each.`,
      look: "dusk",
      orb: "moon",
      view: view({
        day: dayAt(localDay(at)),
        dayWidth: 36,
        rise: 0.42,
        orbX: 0.86,
        orbY: 0.38,
        lanterns: 1,
      }),
      stayMs: 7500,
    });
  }

  if (report.prompts > 0) {
    const worth = starWorth(report.prompts);
    const night = Math.round(report.nightShare * 100);
    add({
      id: "messages",
      above: "Messages you wrote",
      digits: wholeNumber(report.prompts),
      count: report.prompts,
      below:
        `${night >= 20 ? `${night}% of them between 10 PM and 5 AM` : `Most of them around ${clock(report.topHour)}`}. ${worth === 1 ? "Every star is one" : `Every star is ${worth === 5 ? "five" : "ten"}`}, at the hour you sent it.`.replace(
          /(five|ten), at the hour you sent it\.$/u,
          "$1, at the hour you sent them.",
        ),
      ...(report.fromPhone > 0
        ? { note: `${wholeNumber(report.fromPhone)} came from your phone` }
        : {}),
      look: "night",
      orb: "moon",
      view: view({
        day: last * 0.65,
        dayWidth: 20,
        rise: 0.2,
        orbX: 0.945,
        orbY: 0.52,
        orbSize: 0.045,
        starHours: 1,
      }),
      size: 0.27,
      foot: 0.64,
      moveMs: 3600,
      stayMs: 8500,
    });
  }

  if (report.models.length > 1)
    add({
      id: "models",
      above: "Who climbed with you",
      digits: "",
      below: "The higher the summit, the more turns that model took.",
      look: "night",
      orb: "moon",
      view: view({
        day: last * 0.75,
        dayWidth: 20,
        rise: 0.2,
        orbX: 0.88,
        orbY: 0.14,
        orbSize: 0.05,
        summits: 1,
        digits: 0,
      }),
      moveMs: 2600,
      stayMs: 7500,
    });

  if (report.agentHours >= 1) {
    const { longest } = report;
    const daysOfWork = report.agentHours / HOUR;
    add({
      id: "hours",
      above: "Hours of agent work",
      digits: wholeNumber(report.agentHours),
      count: report.agentHours,
      below:
        daysOfWork > report.spanDays
          ? `That is ${plural(Math.round(daysOfWork), "day")} of work in ${plural(report.spanDays, "day")}.`
          : `About ${hoursOf(report.agentHours / Math.max(1, report.activeDays))} hours on every day you worked.`,
      ...(longest !== null && longest.hours >= 0.5
        ? {
            note: `The longest turn ran ${hoursOf(longest.hours)} hours: ${longest.name}, ${longDay(localDay(new Date(longest.at)))}`,
          }
        : {}),
      look: "dawn",
      view: view({
        day: longest === null ? last / 2 : dayAt(localDay(new Date(longest.at))),
        dayWidth: 26,
        rise: 0.34,
        orbY: 0.6,
      }),
      moveMs: 4000,
      stayMs: 7500,
    });
  }

  add({
    id: "end",
    above: "Your year in SSHCode",
    digits: String(report.year),
    below: "",
    look: "sunrise",
    view: yearView(view({}), days.length, 427),
    size: 0.34,
    foot: 0.5,
    moveMs: 4200,
    stayMs: 0,
  });
  return slides;
}

/** The whole year at once, in a picture this many pixels wide. */
export function yearView(view: View, days: number, width: number): View {
  return {
    ...view,
    day: Math.max(0, days - 1) / 2,
    dayWidth: Math.min(30, width / (days + 4)),
    rise: 0.21,
    farRise: 0.16,
    orbX: 0.1,
    orbY: 0.5,
    orbSize: 0.1,
  };
}

/** The totals under the last picture, only those that say something. */
export function wrappedTotals(report: WrappedReport) {
  const totals: Array<{ readonly label: string; readonly value: string }> = [];
  const add = (count: number, one: string) =>
    totals.push({ label: Math.round(count) === 1 ? one : `${one}s`, value: wholeNumber(count) });
  add(report.turns, "turn");
  add(report.prompts, "message");
  if (report.subagents > 0) add(report.subagents, "subagent");
  if (report.agentHours >= 1) add(report.agentHours, "agent hour");
  if (report.tokens > 0) totals.push({ label: "tokens", value: shortNumber(report.tokens) });
  if (report.peak !== null && report.peak.agents > 1)
    totals.push({ label: "at the same time", value: wholeNumber(report.peak.agents) });
  return totals;
}
