import type { SharedChoices } from "@t3tools/contracts/settings";
import type { ReactNode } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const NOW = new Date(2026, 11, 24, 12, 30).getTime();

const state = vi.hoisted(() => ({
  choices: {} as SharedChoices,
  hidden: false,
  presentations: new Map<string, unknown>(),
  threadReads: 0,
  ringSpace: null as { width: number; height: number } | null,
  navigate: vi.fn(),
  focusPlan: vi.fn(),
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => state.navigate }));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => state.presentations }));
vi.mock("../../state/presentation", () => ({ environmentPresentations: {} }));
vi.mock("../../state/entities", () => ({
  useThreadShells: () => {
    state.threadReads += 1;
    return [];
  },
}));
vi.mock("../../state/sharedChoices", () => ({ useSharedChoices: () => state.choices }));
vi.mock("../../hooks/useNowMinute", () => ({ useNowMinuteMs: () => NOW }));
vi.mock("../../hooks/useSettings", () => ({
  useClientSettingsHydrated: () => true,
  useClientSettings: (select: (settings: { screenRecordingPrivacy: boolean }) => unknown) =>
    select({ screenRecordingPrivacy: state.hidden }),
  usePrimarySettings: (select: (settings: { timestampFormat: string }) => unknown) =>
    select({ timestampFormat: "12-hour" }),
}));
vi.mock("../../lib/observeResize", () => ({
  observeResize: (
    _element: Element,
    notify: (entries: { contentRect: { width: number; height: number } }[]) => void,
  ) => {
    if (state.ringSpace) notify([{ contentRect: state.ringSpace }]);
    return () => {};
  },
}));
vi.mock("../chat/ProviderInstanceIcon", () => ({ ProviderInstanceIcon: () => null }));
vi.mock("../ui/sidebar", () => ({
  useSidebar: () => ({ isMobile: false, setOpenMobile: () => {} }),
}));
vi.mock("../ui/scroll-area", () => ({
  ScrollArea: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => children,
  TooltipTrigger: ({ render }: { render: ReactNode }) => render,
  TooltipPopup: () => null,
}));
vi.mock("../usage/usageLimitsFocus", () => ({ focusUsageLimitsPlan: state.focusPlan }));
vi.mock("../usage/usagePagePreferences", () => ({
  readUsagePagePreferences: () => ({}),
  saveUsagePagePreferences: () => {},
}));

import { SidebarStatusDock } from "./SidebarStatusDock";

let renderer: ReactTestRenderer | undefined;

interface PlanInput {
  readonly driver?: string;
  readonly usedPercent: number;
  readonly resetsAt?: number;
  readonly signedOut?: boolean;
}

/** One connected computer whose accounts are each a plan of their own. */
function plans(entries: Readonly<Record<string, PlanInput>>) {
  const checkedAt = new Date(NOW).toISOString();
  state.presentations = new Map([
    [
      "mac",
      {
        entry: { target: { label: "Mac" } },
        serverConfig: {
          providers: Object.entries(entries).map(([name, plan]) => ({
            instanceId: name.toLowerCase().replaceAll(" ", "-"),
            driver: plan.driver ?? "claudeAgent",
            displayName: name,
            enabled: true,
            installed: true,
            auth: { status: "authenticated", email: `${name}@example.com` },
            ...(plan.signedOut
              ? {
                  recentFailure: {
                    kind: "authentication_error",
                    message: "Signed out.",
                    occurredAt: checkedAt,
                  },
                }
              : {}),
            usageLimits: {
              checkedAt,
              windows: [
                {
                  id: "five_hour",
                  kind: "session",
                  label: "Session",
                  usedPercent: plan.usedPercent,
                  ...(plan.resetsAt === undefined
                    ? {}
                    : { resetsAt: new Date(plan.resetsAt).toISOString() }),
                },
              ],
            },
          })),
        },
      },
    ],
  ]);
}

async function render(needsYou = { here: 0, elsewhere: 0 }) {
  await act(async () => {
    renderer = create(
      <SidebarStatusDock
        needsYouCount={needsYou.here}
        needsYouElsewhere={needsYou.elsewhere}
        needsYouActive={false}
        onToggleNeedsYou={() => {}}
      />,
      { createNodeMock: () => ({}) },
    );
  });
  const planButtons = renderer!.root.findAll(
    (node) => node.type === "button" && /Open limits/.test(String(node.props["aria-label"])),
  );
  return {
    block: renderer!.root.findAll((node) => node.props["data-sidebar"] === "status-dock-bars"),
    buttons: planButtons,
    names: planButtons.map((node) => String(node.props["aria-label"]).split(":")[0]),
    text: planButtons.map((node) =>
      node
        .findAll((child) => typeof child.type === "string")
        .flatMap((child) => child.children)
        .filter((child) => typeof child === "string")
        .join("")
        .replace(/[\u00a0\u202f]/g, " "),
    ),
  };
}

const asBars = { usageShownAs: { value: "bars", at: 1 } } satisfies SharedChoices;

beforeEach(() => {
  state.hidden = false;
  state.choices = {};
  state.threadReads = 0;
  state.ringSpace = null;
  vi.clearAllMocks();
});
afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = undefined;
});

const many = Object.fromEntries(
  Array.from({ length: 10 }, (_, index) => [`Plan ${index}`, { usedPercent: index * 9 }]),
);

it("draws only the track at zero use, and adds an arc as soon as the plan is used", async () => {
  plans({ Fresh: { usedPercent: 0 }, Started: { usedPercent: 1 } });
  const { buttons, names } = await render();
  const circles = (name: string) => buttons[names.indexOf(name)]!.findAllByType("circle");
  expect(circles("Fresh")).toHaveLength(1);
  expect(circles("Started")).toHaveLength(2);
});

it("draws rings and their count unless bars are chosen", async () => {
  plans(many);
  const { block, names } = await render();
  expect(block).toHaveLength(0);
  // Eight places: seven rings and the count of the rest.
  expect(names).toHaveLength(8);
  expect(names.at(-1)).toMatch(/^3 more plans/);
});

it.each([
  [32, 4],
  [40, 3],
  [48, 2],
])("keeps the last button visible with %i pixel ring buttons", async (height, count) => {
  plans(many);
  state.ringSpace = { width: 128, height };
  const { names } = await render();
  expect(names).toHaveLength(count);
  expect(names.at(-1)).toBe(`${10 - (count - 1)} more plans. Open limits.`);
});

it("opens the limits from the count of the rest, whichever tab Usage shows", async () => {
  plans(many);
  const { buttons } = await render();
  await act(async () => buttons.at(-1)!.props.onClick());
  expect(state.focusPlan).toHaveBeenCalledExactlyOnceWith(null);
  expect(state.navigate).toHaveBeenCalledWith({ to: "/usage" });
});

it("draws every chosen plan as a bar, in the rings' order and without a count", async () => {
  plans(many);
  state.choices = {
    ...asBars,
    usageRings: { shown: { "claudeAgent:mac:plan-3": false }, combined: [], at: 1 },
  };
  const { block, names } = await render();
  expect(block).toHaveLength(1);
  expect(names).toEqual([0, 1, 2, 4, 5, 6, 7, 8, 9].map((index) => `Plan ${index}`));
  // The rings rank plans by the chats using them; bars show all, so chats never redraw them.
  expect(state.threadReads).toBe(0);
});

it("combines a provider's plans as the rings do", async () => {
  plans({
    One: { usedPercent: 20 },
    Two: { usedPercent: 60 },
    Codex: { driver: "codex", usedPercent: 5 },
  });
  state.choices = { ...asBars, usageRings: { shown: {}, combined: ["claudeAgent"], at: 1 } };
  const { names, text } = await render();
  expect(names).toEqual(["Claude", "Codex"]);
  expect(text[0]).toBe("Claude60% left");
});

it("says what is left and when it resets, or only what is left", async () => {
  plans({
    Pro: { usedPercent: 77, resetsAt: new Date(2026, 11, 25, 9).getTime() },
    Work: { usedPercent: 100, resetsAt: new Date(2026, 11, 24, 18, 7).getTime() },
    Spare: { usedPercent: 10 },
  });
  state.choices = asBars;
  const { text } = await render();
  expect(text).toEqual(["Pro23% left· Fri 9 AM", "Spare90% left", "Work0% left· 6:07 PM"]);
});

it("leaves a signed-out plan out of both looks", async () => {
  plans({
    Pro: { usedPercent: 10 },
    Gone: { usedPercent: 10, signedOut: true },
    Spare: { usedPercent: 20 },
  });
  const rings = (await render()).names;
  expect(rings).toEqual(["Pro", "Spare"]);
  await act(async () => renderer!.unmount());
  state.choices = asBars;
  expect((await render()).names).toEqual(rings);
});

it("has no block when no plan is shown", async () => {
  plans({});
  state.choices = asBars;
  expect((await render()).block).toHaveLength(0);
});

it("opens the plan's limits from its bar", async () => {
  plans({ Pro: { usedPercent: 10 }, Spare: { usedPercent: 20 } });
  state.choices = asBars;
  const { buttons } = await render();
  await act(async () => buttons[1]!.props.onClick());
  expect(state.focusPlan).toHaveBeenCalledWith("claudeAgent:mac:spare");
  expect(state.navigate).toHaveBeenCalledWith({ to: "/usage" });
});

it.each([
  [0, 0, "Nothing needs you"],
  [1, 0, "1 chat needs you"],
  [0, 1, "Nothing here needs you, but 1 other chat does"],
  [0, 3, "Nothing here needs you, but 3 other chats do"],
  [2, 3, "2 chats need you here, and 3 elsewhere"],
])(
  "the bell says what needs you with %i chats here and %i elsewhere",
  async (here, elsewhere, text) => {
    await render({ here, elsewhere });
    const bell = renderer!.root.findAll(
      (node) => node.type === "button" && node.props["aria-pressed"] !== undefined,
    );
    expect(bell.map((node) => node.props["aria-label"])).toEqual([text]);
  },
);

it.each(["bars", "rings"])(
  "keeps account names out of %s and their button labels",
  async (style) => {
    state.hidden = true;
    if (style === "bars") state.choices = asBars;
    plans({ Claude: { usedPercent: 13 }, "Marble office": { usedPercent: 29 } });
    const { names, text } = await render();
    expect(names).toContain("Claude");
    expect([...names, ...text].join(" ")).not.toContain("Marble office");
    expect(names).toContainEqual(expect.stringMatching(/^Account \w+/));
  },
);
