import { describe, expect, it } from "vite-plus/test";
import { composerDockFill, resolveNewChatLayout, scratchHeroTextHeight } from "./new-chat-layout";

it("keeps the compact iPhone padding and hero size when the keyboard hides the cards", () => {
  const phone = { platform: "ios", windowHeight: 667 };
  const resting = resolveNewChatLayout({ ...phone, showsDashboard: true });
  const typing = resolveNewChatLayout({ ...phone, showsDashboard: false });

  expect(resting).toEqual({
    compactNewChatLayout: true,
    compactDashboard: true,
    compactProjectHero: false,
    composerPaddingTop: 12,
    heroSize: 70,
    heroViewportHeight: null,
  });
  expect(typing).toEqual({ ...resting, compactDashboard: false });
});

it.each([
  ["ios", 740],
  ["ios", 956],
  ["android", 667],
])("uses standard dimensions on %s at %d points", (platform, windowHeight) => {
  expect(resolveNewChatLayout({ platform, windowHeight, showsDashboard: true })).toEqual({
    compactNewChatLayout: false,
    compactDashboard: false,
    compactProjectHero: false,
    composerPaddingTop: 14,
    heroSize: 96,
    heroViewportHeight: null,
  });
});

it("keeps the project hero above a tall composer without changing its size while typing", () => {
  const draft = { platform: "ios", windowHeight: 956, composerTop: 247, isProjectDraft: true };
  const resting = resolveNewChatLayout({ ...draft, showsDashboard: true });
  const typing = resolveNewChatLayout({ ...draft, showsDashboard: false });

  expect(resting).toMatchObject({
    heroViewportHeight: 235,
    compactProjectHero: true,
    heroSize: 0,
  });
  expect(typing).toEqual({ ...resting, heroViewportHeight: null });
  expect(resolveNewChatLayout({ ...draft, composerTop: 380, showsDashboard: true })).toMatchObject({
    heroViewportHeight: 368,
    compactProjectHero: false,
    heroSize: 96,
  });
});

it("gives larger project titles the room used by the compact mascot", () => {
  const draft = {
    platform: "ios",
    windowHeight: 956,
    composerTop: 285,
    isProjectDraft: true,
    showsDashboard: true,
  };

  expect(resolveNewChatLayout(draft).heroSize).toBe(60);
  expect(resolveNewChatLayout({ ...draft, fontScale: 1.35 }).heroSize).toBe(0);
});

it("shrinks the scratch mascot, then drops it, so the computer row stays above a taller composer", () => {
  const draft = { platform: "ios", windowHeight: 956, showsDashboard: true };
  // Heading, computer row and gaps measure 100; the header inset takes 72.
  const text = scratchHeroTextHeight(196, 96);
  expect(text).toBe(100);
  expect(scratchHeroTextHeight(92, 0)).toBe(100);

  const fits = resolveNewChatLayout({ ...draft, composerTop: 290, scratchHeroTextHeight: text });
  expect(fits.heroSize).toBe(96);
  // A note in the composer raises its top by 40: 238 - 72 - 100 leaves 66 for the mascot.
  const tighter = resolveNewChatLayout({ ...draft, composerTop: 250, scratchHeroTextHeight: text });
  expect(tighter.heroSize).toBe(66);
  const none = resolveNewChatLayout({ ...draft, composerTop: 220, scratchHeroTextHeight: text });
  expect(none.heroSize).toBe(0);

  // Not measured yet, typing (no dashboard) and project drafts keep their own sizes.
  expect(resolveNewChatLayout({ ...draft, composerTop: 250 }).heroSize).toBe(96);
  expect(
    resolveNewChatLayout({
      ...draft,
      showsDashboard: false,
      composerTop: 250,
      scratchHeroTextHeight: text,
    }).heroSize,
  ).toBe(96);
  expect(
    resolveNewChatLayout({
      ...draft,
      composerTop: 380,
      isProjectDraft: true,
      scratchHeroTextHeight: 400,
    }).heroSize,
  ).toBe(96);
});

describe("the new chat's cloud and the keyboard", () => {
  it("leaves the band around the composer clear over the cloud, keyboard open or closed", () => {
    // The cards show only while the keyboard is closed.
    for (const showsDashboard of [true, false]) {
      expect(composerDockFill({ platform: "ios", showsBackdrop: true, showsDashboard })).toBeNull();
    }
    expect(composerDockFill({ platform: "ios", showsBackdrop: false, showsDashboard: false })).toBe(
      "bg-sheet",
    );
    // Android's sheet covers the cloud: its dock still hides the hero while typing.
    expect(
      composerDockFill({ platform: "android", showsBackdrop: true, showsDashboard: false }),
    ).toBe("bg-sheet-solid");
    expect(
      composerDockFill({ platform: "android", showsBackdrop: true, showsDashboard: true }),
    ).toBeNull();
  });
});
