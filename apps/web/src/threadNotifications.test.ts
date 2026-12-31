import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("./assets/notification-completion.mp3", () => ({ default: "completion.mp3" }));
vi.mock("./assets/notification-input.mp3", () => ({ default: "input.mp3" }));

import { messagePreviewLine } from "@t3tools/shared/messagePreview";

import { notificationSoundPlays, replyStart } from "./threadNotifications";

describe("notificationSoundPlays", () => {
  it("pings for a chat that needs the user whenever sound is on", () => {
    for (const notificationMode of ["sound", "notifications-and-sound"] as const)
      for (const notificationSoundEvents of ["needs-you", "all"] as const)
        expect(notificationSoundPlays({ notificationMode, notificationSoundEvents }, "input")).toBe(
          true,
        );
  });

  it("pings for a finished turn only when those are asked for", () => {
    const sound = { notificationMode: "notifications-and-sound" as const };
    expect(
      notificationSoundPlays({ ...sound, notificationSoundEvents: "needs-you" }, "completion"),
    ).toBe(false);
    expect(notificationSoundPlays({ ...sound, notificationSoundEvents: "all" }, "completion")).toBe(
      true,
    );
  });

  it("never pings while sound is off", () => {
    for (const notificationMode of ["off", "notifications"] as const)
      for (const kind of ["input", "completion"] as const)
        expect(
          notificationSoundPlays({ notificationMode, notificationSoundEvents: "all" }, kind),
        ).toBe(false);
  });
});

describe("replyStart", () => {
  it.each([
    ["ghp_madeUp0123456789abcdefABCDEF0123", "ghp_m"],
    ["postgres://me:hunter2secret@db.example.com/x", "hunter2"],
  ])("leaves no part of %s, wherever the server cut the line", (secret, part) => {
    for (let before = 0; before < 120; before++) {
      const line = messagePreviewLine(`${"a".repeat(before)} ${secret} ${"and so on ".repeat(30)}`);
      expect(replyStart(line)).not.toContain(part);
    }
  });

  it("keeps an ending of the reply's own, and words of a language without spaces", () => {
    expect(replyStart("Still working on it…")).toBe("Still working on it…");
    expect(replyStart("修".repeat(119) + "…")).toBe("修".repeat(119) + "…");
    expect(replyStart(messagePreviewLine("x".repeat(400)))).toBe("");
    expect(replyStart(null)).toBe("");
  });
});

describe("playNotificationSound", () => {
  const played: string[] = [];
  let allowed = true;
  let now = 0;

  class FakeAudioContext {
    state = allowed ? "running" : "suspended";
    destination = {};
    // A browser keeps this waiting until the first click.
    resume = () => (allowed ? Promise.resolve() : new Promise<void>(() => {}));
    decodeAudioData = async (url: string) => url;
    createBufferSource = () => {
      const source = {
        buffer: "",
        connect: () => {},
        start: () => played.push(source.buffer.replace(".mp3", "")),
      };
      return source;
    };
  }

  beforeEach(() => {
    played.length = 0;
    allowed = true;
    now = 0;
    vi.resetModules();
    vi.stubGlobal("window", { desktopBridge: {} });
    vi.stubGlobal("AudioContext", FakeAudioContext);
    vi.stubGlobal("performance", { now: () => now });
    vi.stubGlobal("fetch", async (url: string) => ({ arrayBuffer: async () => url }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it("is heard in the desktop app before anybody clicked, as after a restart", async () => {
    const { playNotificationSound } = await import("./threadNotifications");
    await playNotificationSound("input", () => true);
    expect(played).toEqual(["input"]);
  });

  it("stays silent in a browser until the first click", async () => {
    vi.stubGlobal("window", {});
    allowed = false;
    const { playNotificationSound, unlockNotificationAudio } =
      await import("./threadNotifications");
    await playNotificationSound("input", () => true);
    expect(played).toEqual([]);
    allowed = true;
    unlockNotificationAudio();
    await playNotificationSound("input", () => true);
    expect(played).toEqual(["input"]);
  });

  it("still plays for the other question if the first was answered before decoding", async () => {
    const { playNotificationSound } = await import("./threadNotifications");
    await Promise.all([
      playNotificationSound("input", () => false),
      playNotificationSound("input", () => true),
    ]);
    expect(played).toEqual(["input"]);
  });

  it("makes one sound for chats that finish together, and lets a question through", async () => {
    const { playNotificationSound } = await import("./threadNotifications");
    await Promise.all(
      Array.from({ length: 40 }, () => playNotificationSound("completion", () => true)),
    );
    expect(played).toEqual(["completion"]);
    await Promise.all(Array.from({ length: 5 }, () => playNotificationSound("input", () => true)));
    await playNotificationSound("completion", () => true);
    expect(played).toEqual(["completion", "input"]);
    now = 1_000;
    await playNotificationSound("completion", () => true);
    expect(played).toEqual(["completion", "input", "completion"]);
  });
});
