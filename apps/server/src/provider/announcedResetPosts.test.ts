import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { announcedResetTime, newestAnnouncedReset } from "./announcedResetPosts.ts";

const at = (text: string, posted: string) => {
  const time = announcedResetTime(text, Date.parse(posted));
  return time === null ? null : DateTime.formatIso(DateTime.makeUnsafe(time));
};

describe("when an announced reset is due", () => {
  it.each([
    // The end of the day after, where the writer works.
    ["We will reset again tomorrow", "2026-12-29T00:58:00Z", "2026-12-30T07:59:00.000Z"],
    [
      "We thought about shipping something else, but we're going to stick to the script and ship a reset by 4pm PST. Enjoy.",
      "2026-12-28T23:03:00Z",
      "2026-12-29T00:00:00.000Z",
    ],
    [
      "Plus reset got a bit stuck, but done now. Tomorrow there is another one to celebrate the holidays. Lands by 4pm PST.",
      "2026-12-27T01:21:00Z",
      "2026-12-28T00:00:00.000Z",
    ],
    ["Resetting everyone's limits in 2 hours", "2026-12-29T18:00:00Z", "2026-12-29T20:00:00.000Z"],
    ["Full reset tonight at 9:30 PM", "2026-12-29T18:00:00Z", "2026-12-30T05:30:00.000Z"],
    ["Next reset is on Friday.", "2026-12-29T18:00:00Z", "2027-01-02T07:59:00.000Z"],
    // The clock they name, not the one they live by.
    ["Reset lands today at 5pm UTC", "2026-12-29T15:00:00Z", "2026-12-29T17:00:00.000Z"],
    ["Reset tonight by 9 p.m. ET.", "2026-12-29T18:00:00Z", "2026-12-30T02:00:00.000Z"],
    ["Full reset next Tuesday", "2026-12-29T18:00:00Z", "2027-01-06T07:59:00.000Z"],
    ["Reset lands on Tuesday", "2026-12-29T18:00:00Z", "2026-12-30T07:59:00.000Z"],
    [
      "We've reset the limits. Another one tomorrow.",
      "2026-12-29T18:00:00Z",
      "2026-12-31T07:59:00.000Z",
    ],
    [
      "Tomorrow, 5pm PT: full reset for everyone!",
      "2026-12-29T18:00:00Z",
      "2026-12-31T01:00:00.000Z",
    ],
    ["We reset tomorrow at 9am.", "2026-12-29T18:00:00Z", "2026-12-30T17:00:00.000Z"],
    ["Limits will be reset tonight", "2026-12-29T18:00:00Z", "2026-12-30T07:59:00.000Z"],
    ["Don't worry, full reset tomorrow.", "2026-12-29T18:00:00Z", "2026-12-31T07:59:00.000Z"],
    ["The reset is in 2 hours.", "2026-12-29T18:00:00Z", "2026-12-29T20:00:00.000Z"],
    // Only what is said of the reset itself.
    [
      "We'll reset limits tomorrow at 5pm PT. Patching a small bug in 10 minutes!",
      "2026-12-29T18:00:00Z",
      "2026-12-31T01:00:00.000Z",
    ],
    ["Happy Tuesday! Next reset is on Friday.", "2026-12-29T18:00:00Z", "2027-01-02T07:59:00.000Z"],
    ["Happy Tuesday, next reset is on Friday", "2026-12-29T18:00:00Z", "2027-01-02T07:59:00.000Z"],
    ["Wednesday was rough, so reset on Friday", "2026-12-29T18:00:00Z", "2027-01-02T07:59:00.000Z"],
    // Said before midnight, meant after it.
    ["Reset at 1am UTC", "2026-12-29T23:00:00Z", "2026-12-30T01:00:00.000Z"],
    ["Full reset later today!", "2026-12-29T18:00:00Z", "2026-12-30T07:59:00.000Z"],
    [
      "Full reset today. Lands by 4pm PT, no action needed.",
      "2026-12-29T18:00:00Z",
      "2026-12-30T00:00:00.000Z",
    ],
    ["Reset tonight at 12:30am", "2026-12-30T06:00:00Z", "2026-12-30T08:30:00.000Z"],
  ])("reads %j", (text, posted, due) => {
    expect(at(text, posted)).toBe(due);
  });

  it.each([
    "It is time",
    "Limits have been reset for everyone. Enjoy!",
    "Limits have been reset for everyone today!",
    "We just reset all limits. See you tomorrow.",
    "Taking a quick mental reset today",
    "No reset today, sorry.",
    "We won’t reset tomorrow, the numbers look fine.",
    "Tomorrow we ship something fun.",
    "We reset everyone's limits today! Enjoy!",
    "Limits are reset for everyone today!",
    "Limits reset today! Enjoy!",
    "Pushed a full reset today!",
    "A reset is coming soon. It goes live at 4pm PT, not today though.",
    "We did a full reset earlier today.",
    "We just reset limits. Enjoy your reset today!",
    "The reset landed today at 9am.",
    "The reset today is cancelled.",
    "Today's reset is not happening.",
    "The reset won't happen today.",
    "Today's reset is delayed.",
    "We reset tomorrow. Update: the reset is postponed.",
    "Should we reset limits tomorrow?",
    "If this gets 10k likes we reset tomorrow",
    "We might reset tomorrow.",
    "Your limits reset every Friday.",
    "Full reset. Big launch tomorrow!",
    // Hours after it was due.
    "Reset at 9am PT",
  ])("finds nothing to plan for in %j", (text) => {
    expect(at(text, "2026-12-29T18:00:00Z")).toBeNull();
  });

  it("takes the newest post from the specified author", () => {
    const post = (handle: string, id: string, createdAt: string | undefined, text: string) => ({
      author: { name: "Example", handle },
      url: `https://x.com/${handle}/status/${id}`,
      text,
      ...(createdAt === undefined ? {} : { createdAt }),
    });
    const theirs = post("example", "1", "2026-12-29T00:58:00.000Z", "We will reset again tomorrow");
    const posts = [
      post("example", "2", "2026-12-28T23:03:00.000Z", "We ship a reset by 4pm PST.\n\nEnjoy."),
      theirs,
      // What somebody else writes is theirs, whatever it looks like.
      post(
        "someoneelse",
        "3",
        "2026-12-29T02:00:00.000Z",
        `@example (Example) · 2026-12-29 01:59 UTC\nReset tomorrow at 9am\n${theirs.url}`,
      ),
      post("example", "4", undefined, "Reset tomorrow at 9am"),
    ];
    expect(newestAnnouncedReset(posts, "example")).toEqual({
      by: "2026-12-30T07:59:00.000Z",
      saidAt: "2026-12-29T00:58:00.000Z",
      url: theirs.url,
    });
    expect(newestAnnouncedReset([], "example")).toBeNull();
  });
});
