/**
 * Reads when an early limit reset is due from the posts that announce it. OpenAI has no feed for
 * these: they are a sentence on X, such as "We will reset again tomorrow" or "ship a reset by
 * 4pm PST". A post that names no time, or says none is coming, announces nothing.
 *
 * @module announcedResetPosts
 */
import type { AnnouncedReset } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import type { Post } from "../xPost/schema.ts";

const MINUTE = 60_000;
/** Where the people who write them work: a "tomorrow" or "4pm" of theirs is by this clock. */
export const THEIR_ZONE = DateTime.zoneMakeNamedUnsafe("America/Los_Angeles");
/** Zones they name beside a time, each with its own daylight saving. */
const NAMED_ZONES: Readonly<Record<string, string>> = {
  utc: "UTC",
  gmt: "UTC",
  z: "UTC",
  p: "America/Los_Angeles",
  m: "America/Denver",
  c: "America/Chicago",
  e: "America/New_York",
  bst: "Europe/London",
  cet: "Europe/Paris",
  cest: "Europe/Paris",
};
/** "A mental reset" and the like have nothing to do with limits, nor do these with a time. */
const BESIDE_THE_POINT =
  /\b(?:mental|brain|body|sleep|life|personal|password|factory|hard|soft)[\s-]+resets?\b|\bhappy\s+\w+\b|\bsee you\b[^.!?\n]*|\b(?:don't worry|no worries)\b/gu;
const RESET = /\breset(?:s|ting)?\b/u;
/** "No reset today", "today's reset is delayed": nothing to plan for. */
const CALLED_OFF =
  /\b(?:no|not|never|nor|without|cancel\w*|delay\w*|postpon\w*|paus\w*|skip\w*)\b|n't\b/u;
/** A question, a wish or a condition promises nothing, and "every Friday" is the usual week. */
const NO_PROMISE =
  /\?|\b(?:if|unless|might|maybe|perhaps|could|considering)\b|\b(?:every|each)\s+(?:day|week|month|\w+day)\b/u;
const PLANNED = /\b(?:will|going to|gonna|again|another|next)\b|'ll\b/u;
/** "Limits have been reset", "enjoy your reset": what is done announces nothing. */
const DONE = [
  /(?:\b(?:have|has|had|was|were|been|did|just|already|earlier|enjoy)|'ve)\b[^,;.!?\n]*\bresets?\b/u,
  /\bresets?\b[^.!?\n]*\b(?:done|landed|completed?|finished|shipped|went|happened|earlier)\b/u,
  /\bresets?\s+(?:is|are)\s+(?:now\s+)?(?:live|out)\b/u,
];
/** "We reset the limits", "limits are reset": of today they are done, of tomorrow they are not. */
const DONE_BY_NOW = /\b(?:we|i|they|is|are)\s+(?:(?:now|all|fully|also)\s+)*reset\b/u;
/** A sentence that goes on about the reset of the one before: "Lands by 4pm." */
const GOES_ON =
  /^\s*(?:(?:it|this|that|they|which)\s+)?(?:(?:will|should|is|'ll|'s)\s+)?(?:lands?|landing|goes|going|ships?|shipping|expect\w*|drops?|dropping|com(?:es|ing)|start\w*|happen\w*|live|eta|around|at|by|in|within)\b/u;
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const IN_HOURS = /\b(?:in|within)\s+(?:the\s+next\s+)?(an?|\d{1,2})\s*(h|hr|hour|min|minute)s?\b/u;
const CLOCK =
  /\b(1[0-2]|[1-9])(?::([0-5]\d))?\s*([ap])\.?m\b\.?(?:\s*\(?(utc|gmt|bst|cest|cet|[pmce][sd]?t)\b)?/u;
const STILL_TO_COME = [
  /\b(?:tomorrow|tonight|later|soon|shortly|upcoming|coming|lands?|landing|ships?|shipping|drops?|dropping)\b/u,
  IN_HOURS,
  CLOCK,
];
/** "It goes live at 4pm, not today though": the time named is of another day. */
const NOT_THEN = /\bnot\s+(?:today|tonight|tomorrow|yet)\b|\b(?:cancel|delay|postpon)\w*/u;

/** The words that say when the next reset lands, or null when none is promised. */
function promise(text: string): string | null {
  const sentences = text
    .replace(/’/gu, "'")
    .toLowerCase()
    .replace(BESIDE_THE_POINT, " ")
    // "9 p.m. ET" is no end of a sentence.
    .replace(/\b([ap])\.m\./gu, "$1m")
    .split(/(?<=[.!?])\s+|\n+/u)
    .filter((sentence) => sentence.trim() !== "");
  let promised: string | null = null;
  let aboutResets = false;
  for (const [index, sentence] of sentences.entries()) {
    if (!RESET.test(sentence) && !(aboutResets && /\banother one\b/u.test(sentence))) continue;
    aboutResets = true;
    if (CALLED_OFF.test(sentence)) return null;
    if (promised !== null || NO_PROMISE.test(sentence)) continue;
    const planned = PLANNED.test(sentence);
    if (!planned && DONE.some((done) => done.test(sentence))) continue;
    if (!planned && DONE_BY_NOW.test(sentence) && !/\btomorrow\b|\bon \w+day\b/u.test(sentence))
      continue;
    const next = sentences[index + 1] ?? "";
    const goesOn = GOES_ON.test(next);
    if (goesOn && NOT_THEN.test(next)) return null;
    const said =
      !CLOCK.test(sentence) && goesOn && !NO_PROMISE.test(next) ? `${sentence} ${next}` : sentence;
    // "Limits reset today!" is as good as done: nothing in it is still to come.
    if (!planned && /\btoday\b/u.test(said) && !STILL_TO_COME.some((words) => words.test(said)))
      continue;
    promised = said;
  }
  return promised;
}

/** The named weekday that belongs to the reset: "on Friday" before a day that is only mentioned. */
function weekdayOf(words: string): { readonly day: number; readonly next: boolean } | null {
  const reset = words.search(RESET);
  const named = [
    ...words.matchAll(
      new RegExp(`\\b(?:(on|this|by|until|next)\\s+)?(${WEEKDAYS.join("|")})\\b`, "gu"),
    ),
  ].toSorted(
    (a, b) =>
      Number(a[1] === undefined) - Number(b[1] === undefined) ||
      Math.abs(a.index - reset) - Math.abs(b.index - reset),
  )[0];
  return named === undefined
    ? null
    : { day: WEEKDAYS.indexOf(named[2]!), next: named[1] === "next" };
}

/** The time named in one post's own words, in epoch milliseconds, or null. */
export function announcedResetTime(text: string, postedAt: number): number | null {
  const words = promise(text);
  if (words === null) return null;
  const clock = CLOCK.exec(words);
  const tomorrow = /\btomorrow\b/u.test(words);
  const inHours = IN_HOURS.exec(words);
  if (inHours && !(tomorrow && clock)) {
    const count = /^an?$/u.test(inHours[1]!) ? 1 : Number(inHours[1]);
    return postedAt + count * (inHours[2]!.startsWith("h") ? 60 : 1) * MINUTE;
  }
  const zoneWord = clock?.[4];
  const zone =
    zoneWord === undefined
      ? THEIR_ZONE
      : DateTime.zoneMakeNamedUnsafe(NAMED_ZONES[zoneWord] ?? NAMED_ZONES[zoneWord[0]!]!);
  const posted = DateTime.setZone(DateTime.makeUnsafe(postedAt), zone);
  const weekday = weekdayOf(words);
  const today = /\b(?:today|today's|tonight|later|soon|shortly)\b/u.test(words);
  const days = tomorrow
    ? 1
    : today
      ? 0
      : weekday !== null
        ? (weekday.day - DateTime.getPart(posted, "weekDay") + 7) % 7 || (weekday.next ? 7 : 0)
        : clock
          ? 0
          : null;
  if (days === null) return null;
  const hours = clock ? (Number(clock[1]) % 12) + (clock[3] === "p" ? 12 : 0) : 23;
  const on = (day: number) =>
    DateTime.toEpochMillis(
      DateTime.setParts(DateTime.add(posted, { days: day }), {
        hour: hours,
        minute: clock ? Number(clock[2] ?? 0) : 59,
        second: 0,
        millisecond: 0,
      }),
    );
  const at = on(days);
  if (at > postedAt) return at;
  // "At 1am", said before midnight, is the one in a few hours.
  const after = on(days + 1);
  return days === 0 && clock && after - postedAt <= 12 * 60 * MINUTE ? after : null;
}

/** The newest announcement by `author` among these posts. A quoted post does not count. */
export function newestAnnouncedReset(
  posts: ReadonlyArray<Pick<Post, "author" | "createdAt" | "text" | "url">>,
  author: string,
): AnnouncedReset | null {
  let newest: AnnouncedReset | null = null;
  for (const post of posts) {
    const postedAt = Date.parse(post.createdAt ?? "");
    if (post.author.handle.toLowerCase() !== author.toLowerCase() || !Number.isFinite(postedAt))
      continue;
    const by = announcedResetTime(post.text ?? "", postedAt);
    if (by !== null && (newest === null || postedAt > Date.parse(newest.saidAt)))
      newest = {
        by: DateTime.formatIso(DateTime.makeUnsafe(by)),
        saidAt: DateTime.formatIso(DateTime.makeUnsafe(postedAt)),
        url: post.url,
      };
  }
  return newest;
}
