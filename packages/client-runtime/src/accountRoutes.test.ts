import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { resolveNewChatModelSelection } from "@t3tools/shared/projectSettings";
import { startCpuTimer } from "@t3tools/shared/testing/cpuTime";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  accountsByRoom,
  accountPinAfterPick,
  accountResetLabel,
  accountRoomLabel,
  accountRouteStep,
  balancedStickyModelRerouter,
  chatAccounts,
  foldProviderPlanRoutes,
  pickProviderPlanRoute,
  providerPlanGroupKey,
  rankAccountRoutes,
  accountStandings,
  routeStanding,
  sameAccountPool,
} from "./accountRoutes.ts";
import { favoriteModelOptions, planModelFavoriteToggle } from "./modelFavorites.ts";
import {
  type ModelRouteSource,
  defaultModelRoute,
  groupModelsByMaker,
  rememberChosenModelRoute,
} from "./modelMakers.ts";
import { continueOnOtherPlan } from "./planTip.ts";

// Reset labels read the viewer's clock; pin one that is not New York's.
vi.stubEnv("TZ", "America/Los_Angeles");

const NOW = Date.parse("2026-11-17T08:00:00.000Z");
const model = "claude-fable-5-2";

function account(instanceId: string, displayName: string, usedPercent: number): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName,
    continuation: { groupKey: "claude:home:/synthetic/.claude" },
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-11-17T08:00:00.000Z",
    models: [{ slug: model, name: "Fable 5.2", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: "2026-11-17T08:00:00.000Z",
      windows: [
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent,
          resetsAt: "2026-11-19T08:00:00.000Z",
          windowDurationMins: 10_080,
        },
      ],
    },
  };
}

const first = account("claudeAgent", "Max 1", 90);
const second = account("claudeAgent_work", "Max 2", 10);
const gateway: ServerProvider = {
  ...account("opencode", "OpenCode", 0),
  driver: ProviderDriverKind.make("opencode"),
  continuation: { groupKey: "opencode:instance:opencode" },
};
const providers = [first, second, gateway];

const sources = providers.map((provider): ModelRouteSource => ({
  instanceId: provider.instanceId,
  driver: provider.driver,
  instanceName: provider.displayName ?? provider.instanceId,
  slug: model,
  name: "Fable 5.2",
  isLegacy: false,
}));
const fable = groupModelsByMaker(sources)[0]!.models[0]!;
const routeOn = (instanceId: string) =>
  fable.routes.find((route) => route.source.instanceId === instanceId)!;

describe("accountRouteStep", () => {
  it("opens a new chat's model on the account with the most to spare", () => {
    const route = defaultModelRoute(fable, { account: accountRouteStep(providers, { now: NOW }) });
    expect(route?.source.instanceId).toBe("claudeAgent_work");
    // Without the step the first account is the default.
    expect(defaultModelRoute(fable)?.source.instanceId).toBe("claudeAgent");
  });

  it("keeps a selected option on its capable account even when search begins on the sibling", () => {
    const pool = [first, second].map((provider) => ({
      ...provider,
      models: provider.models.map((entry) => ({
        ...entry,
        capabilities: {
          optionDescriptors: [
            {
              type: "select" as const,
              id: "speed",
              label: "Speed",
              options: (provider === first ? ["standard", "fast"] : ["standard"]).map((id) => ({
                id,
                label: id,
              })),
            },
          ],
        },
      })),
    }));
    const selection = {
      instanceId: first.instanceId,
      model,
      options: [{ id: "speed", value: "fast" }],
    };
    const session = { now: NOW, selection };
    const step = accountRouteStep(pool, session);
    expect(step(routeOn(second.instanceId), fable.routes)?.source.instanceId).toBe(
      first.instanceId,
    );
    const standings = accountStandings(pool, selection, NOW);
    expect([...standings.byInstance.keys()]).toEqual([first.instanceId, second.instanceId]);
    expect(standings.newChatNote).toBeNull();
  });

  it("keeps a running chat on its own account", () => {
    const step = accountRouteStep(providers, { now: NOW, instanceId: "claudeAgent" });
    expect(defaultModelRoute(fable, { account: step })?.source.instanceId).toBe("claudeAgent");
    const onSecond = accountRouteStep(providers, { now: NOW, instanceId: "claudeAgent_work" });
    expect(defaultModelRoute(fable, { account: onSecond })?.source.instanceId).toBe(
      "claudeAgent_work",
    );
    // A chat on another harness has no say between the accounts: its move to this provider
    // is a new session there, on the account with the most to spare.
    const elsewhere = accountRouteStep(providers, { now: NOW, instanceId: "opencode" });
    expect(defaultModelRoute(fable, { account: elsewhere })?.source.instanceId).toBe(
      "claudeAgent_work",
    );
  });

  it("brings a chat back to the account it was on after another provider's model", () => {
    const back = (usedInstanceIds: ReadonlyArray<string>, pool = providers) =>
      defaultModelRoute(fable, {
        account: accountRouteStep(pool, { now: NOW, instanceId: "codex", usedInstanceIds }),
      })?.source.instanceId;
    expect(back(["codex", "claudeAgent"])).toBe("claudeAgent");
    // The latest of the two counts.
    expect(back(["codex", "claudeAgent_work", "claudeAgent"])).toBe("claudeAgent_work");
    expect(back(["codex", "claudeAgent", "claudeAgent_work"])).toBe("claudeAgent");
    // Never on this provider before: the account with the most to spare.
    expect(back(["codex"])).toBe("claudeAgent_work");
    // Used up: the other one goes on with the chat.
    const spent = account("claudeAgent", "Max 1", 100);
    expect(back(["codex", "claudeAgent"], [spent, second, gateway])).toBe("claudeAgent_work");
  });

  it("knows the accounts a chat has talked on, the latest first", () => {
    const thread = (providerInstanceId: string, minute: number, extra: object = {}) =>
      ({
        providerInstanceId,
        ownerNodeId: null,
        nativeThreadRef: { nativeId: providerInstanceId },
        updatedAt: DateTime.makeUnsafe(minute * 60_000),
        ...extra,
      }) as unknown as Parameters<typeof chatAccounts>[0][number];
    expect(
      chatAccounts([
        thread("claudeAgent", 1),
        thread("codex", 3),
        thread("claudeAgent", 2),
        thread("claudeAgent_work", 4, { nativeThreadRef: null }),
        thread("grok", 5, { ownerNodeId: "node:subagent" }),
      ]),
    ).toEqual(["codex", "claudeAgent"]);
  });

  it("moves nothing by the balance where accounts are picked by hand", () => {
    const off = accountRouteStep(providers, { now: NOW, balance: false });
    expect(defaultModelRoute(fable, { account: off })?.source.instanceId).toBe("claudeAgent");
    // An account picked by hand still holds.
    const pinned = accountRouteStep(providers, {
      now: NOW,
      balance: false,
      instanceId: "claudeAgent_work",
    });
    expect(defaultModelRoute(fable, { account: pinned })?.source.instanceId).toBe(
      "claudeAgent_work",
    );
  });

  it("keeps the pinned or running account even when its route is temporarily unavailable", () => {
    const route = defaultModelRoute(fable, {
      isAvailable: (candidate) => candidate.source.instanceId !== "claudeAgent",
      account: accountRouteStep(providers, { now: NOW, instanceId: "claudeAgent" }),
    });
    expect(route?.source.instanceId).toBe("claudeAgent");
  });

  it("only moves to an account whose route can run", () => {
    const route = defaultModelRoute(fable, {
      isAvailable: (candidate) => candidate.source.instanceId !== "claudeAgent_work",
      account: accountRouteStep(providers, { now: NOW }),
    });
    expect(route?.source.instanceId).toBe("claudeAgent");
  });
});

describe("sameAccountPool", () => {
  const same = sameAccountPool(providers);
  const ref = (instanceId: string) => ({ instanceId, slug: model });

  it("knows the user's accounts of one provider from other harnesses", () => {
    expect(same(ref("claudeAgent"), ref("claudeAgent_work"))).toBe(true);
    expect(same(ref("claudeAgent"), ref("opencode"))).toBe(false);
    expect(same(ref("claudeAgent"), ref("claudeAgent"))).toBe(false);
  });

  it("does not remember an account picked over the other", () => {
    const memory = { [fable.key]: ref("opencode") };
    expect(
      rememberChosenModelRoute(memory, fable, ref("claudeAgent_work"), undefined, same),
    ).toEqual({});
    // Another harness picked over the default is still remembered.
    expect(
      rememberChosenModelRoute({}, fable, ref("opencode"), undefined, same)[fable.key],
    ).toMatchObject(ref("opencode"));
    expect(routeOn("opencode").source.instanceId).toBe("opencode");
  });
});

describe("accountStandings", () => {
  it("gives each account's room and the one a new chat would take", () => {
    const standings = accountStandings(
      providers,
      { instanceId: "claudeAgent", model },
      NOW,
      (instanceId) =>
        providers.find((provider) => provider.instanceId === instanceId)!.displayName!,
    );
    expect(standings.pickedInstanceId).toBe("claudeAgent_work");
    expect(standings.newChatNote).toBe(
      "New chats start on Max 2: it has the most left to use before its reset.",
    );
    expect(accountRoomLabel(standings.byInstance.get("claudeAgent"))).toBe("10% left");
    expect(accountRoomLabel(standings.byInstance.get("claudeAgent_work"))).toBe("90% left");
    expect(accountRoomLabel(standings.byInstance.get("opencode"))).toBeNull();
  });

  it("says when the other account is passed over for the agents running on it", () => {
    const load = (running: number, percentPerHour: number) => ({
      accountLoad: {
        running,
        windows: [{ id: "seven_day", percentPerHour, sessionPercentPerHour: 0.5 }],
      },
    });
    const busy = [
      { ...account("claudeAgent", "Max 1", 30), ...load(14, 7) },
      { ...account("claudeAgent_work", "Max 2", 32), ...load(0, 0) },
    ];
    const standings = accountStandings(
      busy,
      { instanceId: "claudeAgent", model },
      NOW,
      (instanceId) => busy.find((provider) => provider.instanceId === instanceId)!.displayName!,
    );
    expect(standings.pickedInstanceId).toBe("claudeAgent_work");
    expect(standings.newChatNote).toBe(
      "New chats start on Max 2: Max 1 already has 14 agents running.",
    );
  });

  it("names the account a draft keeps on a near-tie, matching its This chat row", () => {
    const even = [account("claudeAgent", "Max 1", 40), account("claudeAgent_work", "Max 2", 41)];
    const nameOf = (instanceId: string) =>
      even.find((provider) => provider.instanceId === instanceId)!.displayName!;
    for (const instanceId of ["claudeAgent", "claudeAgent_work"]) {
      const standings = accountStandings(even, { instanceId, model }, NOW, nameOf);
      expect(standings.newChatNote).toMatch(
        new RegExp(`^New chats start on ${nameOf(instanceId)}:`),
      );
    }
  });

  it("is empty for a model on a single account", () => {
    const standings = accountStandings(providers, { instanceId: "opencode", model }, NOW);
    expect(standings.pickedInstanceId).toBeNull();
    expect(standings.byInstance.size).toBe(0);
    expect(standings.newChatNote).toBeNull();
  });
});

it("ranks two account pools independently when one model runs on both harnesses", () => {
  const gateway2 = { ...gateway, instanceId: ProviderInstanceId.make("opencode_work") };
  const busy = { ...gateway, usageLimits: first.usageLimits! };
  const pool = [first, busy, second, gateway2];
  const routes = pool.map((provider) => {
    const source = { ...sources[0]!, instanceId: provider.instanceId, driver: provider.driver };
    return {
      key: provider.instanceId,
      source,
      sources: [source],
      label: provider.displayName!,
    };
  });
  const ranked = rankAccountRoutes(
    routes,
    pool,
    { instanceId: first.instanceId, model },
    NOW,
    () => true,
  );
  expect(ranked.routes.map((route) => route.key)).toEqual([
    second.instanceId,
    gateway2.instanceId,
    first.instanceId,
    busy.instanceId,
  ]);
  expect(ranked.byRoute.size).toBe(4);
  expect(ranked.newChatNote).toContain("Max 2");
});

it("does not say new chats start on another program's accounts", () => {
  // One Claude account, two of a program that also runs the model: the chat opens on Claude Code.
  const gateway2 = { ...gateway, instanceId: ProviderInstanceId.make("opencode_work") };
  const pool = [first, gateway, gateway2];
  const routes = groupModelsByMaker(
    pool.map((provider): ModelRouteSource => ({
      ...sources[0]!,
      instanceId: provider.instanceId,
      driver: provider.driver,
      instanceName: provider.instanceId,
    })),
  )[0]!.models[0]!.routes;
  const rank = (instanceId: string) =>
    rankAccountRoutes(routes, pool, { instanceId, model }, NOW, () => true);
  expect(rank(first.instanceId).newChatNote).toBeNull();
  expect(rank(first.instanceId).byRoute.size).toBe(2);
  expect(rank(gateway.instanceId).newChatNote).toMatch(/^New chats start on opencode:/);
});

describe("accountsByRoom", () => {
  const rows = ["gateway", "claudeAgent", "claudeAgent_work"];
  const idOf = (row: string) => row;

  it("lists the account with the most room first and leaves other routes in place", () => {
    const { byInstance } = accountStandings(
      providers,
      { instanceId: first.instanceId, model },
      NOW,
    );
    expect(accountsByRoom(rows, idOf, byInstance)).toEqual([
      "gateway",
      "claudeAgent_work",
      "claudeAgent",
    ]);
  });

  it("keeps the same order whichever account the chat is on", () => {
    // About the same left on both: the pick keeps the account asked for, the list does not move.
    const close = [account("claudeAgent", "Max 1", 12), account("claudeAgent_work", "Max 2", 10)];
    const from = (instanceId: string) =>
      accountsByRoom(
        ["claudeAgent", "claudeAgent_work"],
        idOf,
        accountStandings(close, { instanceId, model }, NOW).byInstance,
      );
    expect(
      accountStandings(close, { instanceId: "claudeAgent", model }, NOW).pickedInstanceId,
    ).toBe("claudeAgent");
    expect(from("claudeAgent")).toEqual(["claudeAgent_work", "claudeAgent"]);
    expect(from("claudeAgent_work")).toEqual(from("claudeAgent"));
  });

  it("leaves a list without two accounts alone", () => {
    expect(accountsByRoom(rows, idOf, new Map())).toBe(rows);
    expect(accountsByRoom(rows, idOf, null)).toBe(rows);
  });
});

describe("accountPinAfterPick", () => {
  const after = (
    pinned: boolean,
    previousInstanceId: string | null,
    nextInstanceId: string,
    accountPick = false,
  ) => accountPinAfterPick({ pinned, previousInstanceId, nextInstanceId, accountPick });

  it("pins an account picked by name, also the one balancing would choose", () => {
    expect(after(false, "claudeAgent_work", "claudeAgent", true)).toBe(true);
    expect(after(false, "claudeAgent_work", "claudeAgent_work", true)).toBe(true);
    expect(after(false, null, "claudeAgent", true)).toBe(true);
  });

  it("never pins on a model picked alone", () => {
    expect(after(false, "claudeAgent", "claudeAgent")).toBe(false);
    expect(after(false, "claudeAgent", "claudeAgent_work")).toBe(false);
  });

  it("holds while later models stay on the pinned account, and ends when one leaves it", () => {
    expect(after(true, "claudeAgent", "claudeAgent")).toBe(true);
    expect(after(true, "claudeAgent", "opencode")).toBe(false);
    // The pinned account keeps the next model: a pin the balance agrees with is still a pin.
    const step = accountRouteStep(providers, { now: NOW, instanceId: "claudeAgent" });
    expect(defaultModelRoute(fable, { account: step })?.source.instanceId).toBe("claudeAgent");
  });
});

describe("accountRoomLabel", () => {
  const standings = accountStandings(providers, { instanceId: "claudeAgent", model }, NOW);

  it("names the reset beside the room when given the time", () => {
    // The fixture resets two days on, at midnight Pacific starting a Thursday.
    expect(accountRoomLabel(standings.byInstance.get("claudeAgent"), NOW)).toBe(
      "10% left · resets Thu",
    );
    expect(accountRoomLabel(standings.byInstance.get("claudeAgent"))).toBe("10% left");
  });

  it("names trouble with the account instead of a limit", () => {
    const out = {
      instanceId: "claudeAgent",
      state: "out",
      spare: 0,
      limit: { label: "Weekly", remainingPercent: 90, resetsAt: "2026-11-19T08:00:00.000Z" },
      blockedBy: null,
      sessionRemainingPercent: null,
      pace: null,
    } as const;
    expect(accountRoomLabel({ ...out, refusal: "sign-in" }, NOW)).toBe("Signed out");
    expect(accountRoomLabel({ ...out, refusal: "billing" }, NOW)).toBe("Billing problem");
    expect(accountRoomLabel({ ...out, refusal: "plan" }, NOW)).toBe("Plan turned down");
    expect(accountRoomLabel({ ...out, refusal: "limit" }, NOW)).toBe("At limit · resets Thu");
  });

  it("gives the hour within the day and the date past the week, on the viewer's clock", () => {
    expect(accountResetLabel("2026-11-17T12:00:00.000Z", NOW)).toBe("4 AM");
    expect(accountResetLabel("2026-11-17T23:51:00.000Z", NOW)).toBe("3:51 PM");
    expect(accountResetLabel("2026-11-20T23:51:00.000Z", NOW)).toBe("Fri");
    expect(accountResetLabel("2026-12-10T12:00:00.000Z", NOW)).toBe("Dec 10");
    // On a Thursday evening, "Thu" would read as today.
    const thursday = Date.parse("2026-12-24T21:00:00-05:00");
    expect(accountResetLabel("2026-12-31T06:00:00-05:00", thursday)).toBe("Dec 31");
    expect(accountResetLabel("2026-12-30T20:00:00-05:00", thursday)).toBe("Wed");
    // Claude's own check names 4 AM and midnight on Friday like this.
    expect(accountResetLabel("2026-11-17T11:59:58.000Z", NOW)).toBe("4 AM");
    expect(accountResetLabel("2026-11-20T07:59:59.943Z", NOW)).toBe("Fri");
    expect(accountResetLabel("2026-11-17T07:00:00.000Z", NOW)).toBeNull();
    expect(accountResetLabel(undefined, NOW)).toBeNull();
  });
});

describe("accountStandings with accounts a chat cannot use", () => {
  it("leaves them out of the rows and the note", () => {
    const standings = accountStandings(
      providers,
      { instanceId: "claudeAgent", model },
      NOW,
      undefined,
      (provider) => provider.instanceId !== "claudeAgent_work",
    );
    expect(standings.byInstance.size).toBe(0);
    expect(standings.newChatNote).toBeNull();
  });
});

describe("routeStanding", () => {
  it("reads a plan outside the pool by the limit that counts the model", () => {
    const google: ServerProvider = {
      ...account("antigravity", "Google Ultra", 0),
      driver: ProviderDriverKind.make("antigravity"),
      continuation: { groupKey: "antigravity:instance:antigravity" },
      models: [
        { slug: "claude-opus-5-5", name: "Claude Opus 5.5", isCustom: false, capabilities: null },
        { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
      ],
      usageLimits: {
        checkedAt: "2026-11-17T08:00:00.000Z",
        windows: [
          {
            id: "3p-weekly",
            kind: "weekly",
            label: "Claude & GPT (shared) · Weekly",
            usedPercent: 25,
            modelIds: ["claude-opus-5-5"],
          },
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "Gemini · Weekly",
            usedPercent: 80,
            modelIds: ["gemini-4-neon"],
          },
        ],
      },
    };
    const providers = [first, google];
    expect(accountRoomLabel(routeStanding(providers, "antigravity", "claude-opus-5-5", NOW))).toBe(
      "75% left",
    );
    expect(accountRoomLabel(routeStanding(providers, "antigravity", "gemini-4-neon", NOW))).toBe(
      "20% left",
    );
    expect(routeStanding(providers, "missing", "claude-opus-5-5", NOW)).toBeUndefined();
  });
});

describe("foldProviderPlanRoutes and order-independent plan picking", () => {
  const snapNow = Date.parse("2026-12-03T22:44:20.485Z");
  const opus = "claude-opus-5-5";
  const neon = "gemini-4-neon";

  const max1: ServerProvider = {
    ...account("claudeAgent", "Max 1", 35),
    models: [{ slug: opus, name: "Claude Opus 5.5", isCustom: false, capabilities: null }],
    usageLimits: {
      checkedAt: "2026-12-03T22:40:34.000Z",
      windows: [
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 35,
          resetsAt: "2026-12-09T12:00:00.000Z",
          windowDurationMins: 10_080,
        },
      ],
    },
  };
  const max2: ServerProvider = {
    ...max1,
    instanceId: ProviderInstanceId.make("claudeAgent_work"),
    displayName: "Max 2",
    usageLimits: {
      checkedAt: "2026-12-03T22:40:34.000Z",
      windows: [
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 22,
          resetsAt: "2026-12-10T14:00:00.000Z",
          windowDurationMins: 10_080,
        },
      ],
    },
  };
  const googlePro: ServerProvider = {
    ...account("antigravity_pro", "Google Pro", 0),
    driver: ProviderDriverKind.make("antigravity"),
    continuation: { groupKey: "antigravity:instance:antigravity_pro" },
    models: [
      { slug: neon, name: "Gemini 4 Neon", isCustom: false, capabilities: null },
      { slug: opus, name: "Claude Opus 5.5", isCustom: false, capabilities: null },
    ],
    usageLimits: {
      checkedAt: "2026-12-03T22:28:59.000Z",
      unavailable: { reason: "unsupported" },
      windows: [],
    },
  };
  const googleUltra: ServerProvider = {
    ...googlePro,
    instanceId: ProviderInstanceId.make("antigravity"),
    displayName: "Google Ultra",
    continuation: { groupKey: "antigravity:instance:antigravity" },
    usageLimits: {
      checkedAt: "2026-12-03T22:29:10.000Z",
      windows: [
        {
          id: "gemini-weekly",
          kind: "weekly",
          label: "Gemini · Weekly",
          modelIds: [neon],
          usedPercent: 24,
          resetsAt: "2026-12-08T06:10:11.000Z",
          windowDurationMins: 10_080,
        },
      ],
    },
  };
  const devin: ServerProvider = {
    ...account("acpRegistry_devin", "Devin", 0),
    driver: ProviderDriverKind.make("acpRegistry"),
    continuation: { groupKey: "acpRegistry:instance:acpRegistry_devin" },
    models: [
      {
        slug: "claude-opus-5-5-medium",
        name: "Claude Opus 5.5",
        isCustom: false,
        capabilities: null,
      },
    ],
    usageLimits: undefined,
  };
  const makeModel = (list: ReadonlyArray<ServerProvider>, slugFilter?: string) => {
    const modelSources = list.flatMap((provider): ModelRouteSource[] =>
      provider.models
        .filter((entry) => slugFilter === undefined || entry.slug.includes(slugFilter))
        .map((entry) => ({
          instanceId: provider.instanceId,
          driver: provider.driver,
          instanceName: provider.displayName ?? provider.instanceId,
          slug: entry.slug,
          name: entry.name,
          isLegacy: false,
        })),
    );
    return groupModelsByMaker(modelSources)[0]!.models[0]!;
  };

  it("folds near-tie Claude plans and non-continuation Google plans order-independently while keeping harnesses separate", () => {
    const all = [max2, max1, googlePro, googleUltra, devin];
    const opusModel = makeModel(all, "opus");
    const folded = foldProviderPlanRoutes(opusModel.routes, all, {
      now: snapNow,
      instanceId: null,
      balance: true,
    });
    expect(folded.map((entry) => entry.route.source.instanceId)).toEqual([
      "claudeAgent",
      "antigravity",
      "acpRegistry_devin",
    ]);
    // Reversing route order produces the exact same plan per provider.
    const reverseCopy = <T>(items: ReadonlyArray<T>): T[] =>
      items.reduceRight<T[]>((acc, item) => {
        acc.push(item);
        return acc;
      }, []);
    const foldedReversed = foldProviderPlanRoutes(reverseCopy(opusModel.routes), reverseCopy(all), {
      now: snapNow,
      instanceId: null,
      balance: true,
    });
    expect(new Set(foldedReversed.map((entry) => entry.route.source.instanceId))).toEqual(
      new Set(["claudeAgent", "antigravity", "acpRegistry_devin"]),
    );
    // Provider plan keys separate ACP registry agents from cloud plans.
    const claudeGroup = folded.find((entry) => entry.route.source.instanceId === "claudeAgent")!;
    expect(claudeGroup.routes.map((route) => route.source.instanceId).sort()).toEqual([
      "claudeAgent",
      "claudeAgent_work",
    ]);
    expect(providerPlanGroupKey(claudeGroup.route)).not.toBe(
      providerPlanGroupKey(
        folded.find((entry) => entry.route.source.instanceId === "acpRegistry_devin")!.route,
      ),
    );
  });

  it("folds Google Ultra and Google Pro into one row, prefers open Google Ultra, and falls back to Google Pro when Ultra is out", () => {
    const pair = [googlePro, googleUltra];
    const neonModel = makeModel(pair, "gemini");
    expect(
      pickProviderPlanRoute(neonModel.routes, pair, {
        now: snapNow,
        instanceId: null,
        balance: true,
      })?.source.instanceId,
    ).toBe("antigravity");

    // When Google Ultra hits its weekly limit, new chats fold onto Google Pro.
    const ultraOut: ServerProvider = {
      ...googleUltra,
      usageLimits: {
        checkedAt: "2026-12-03T22:29:10.000Z",
        windows: [
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "Gemini · Weekly",
            modelIds: [neon],
            usedPercent: 100,
            limited: true,
            resetsAt: "2026-12-08T06:10:11.000Z",
            windowDurationMins: 10_080,
          },
        ],
      },
    };
    expect(
      pickProviderPlanRoute(neonModel.routes, [googlePro, ultraOut], {
        now: snapNow,
        instanceId: null,
        balance: true,
      })?.source.instanceId,
    ).toBe("antigravity_pro");

    // With more room left, a backup still waits for the account it backs up.
    const emptier = {
      ...googlePro,
      usageLimits: { ...ultraOut.usageLimits!, windows: [] },
      backupFor: googleUltra.instanceId,
    };
    const busier: ServerProvider = {
      ...ultraOut,
      usageLimits: {
        ...ultraOut.usageLimits!,
        windows: ultraOut.usageLimits!.windows.map(({ limited: _, ...window }) => ({
          ...window,
          usedPercent: 85,
        })),
      },
    };
    const pickNew = (accounts: ReadonlyArray<ServerProvider>) =>
      pickProviderPlanRoute(neonModel.routes, accounts, {
        now: snapNow,
        instanceId: null,
        balance: true,
      })?.source.instanceId;
    expect(pickNew([emptier, busier])).toBe("antigravity");
    expect(pickNew([emptier, ultraOut])).toBe("antigravity_pro");

    // Settings that name two accounts as each other's backup still leave one to pick.
    expect(
      pickNew([
        { ...googlePro, backupFor: googleUltra.instanceId },
        { ...busier, backupFor: googlePro.instanceId },
      ]),
    ).toBe("antigravity");

    // A running chat or hand-picked pin on Google Pro stays on Google Pro.
    expect(
      pickProviderPlanRoute(neonModel.routes, pair, {
        now: snapNow,
        instanceId: "antigravity_pro",
        balance: true,
      })?.source.instanceId,
    ).toBe("antigravity_pro");

    // sameAccountPool recognizes Google Ultra + Pro so Runs in picks don't poison routeMemory.
    expect(
      sameAccountPool(pair)(
        { instanceId: "antigravity", slug: neon },
        { instanceId: "antigravity_pro", slug: neon },
      ),
    ).toBe(true);

    // accountStandings ranks Google Ultra and Pro together with a clear note.
    const standings = accountStandings(
      pair,
      { instanceId: "antigravity_pro", model: neon },
      snapNow,
      (id) => (id === "antigravity" ? "Google Ultra" : "Google Pro"),
    );
    expect(standings.pickedInstanceId).toBe("antigravity");
    expect(standings.newChatNote).toBe("New chats start on Google Ultra: it has room.");
  });

  it("folds separate-home Claude plans (e.g. Tower own sign-in without shareMainFolder) into one picker row", () => {
    const unlinkedMax2: ServerProvider = {
      ...max2,
      continuation: { groupKey: "claude:home:/tower/.claude-max2" },
    };
    const pair = [unlinkedMax2, max1];
    const opusModel = makeModel(pair, "opus");
    const folded = foldProviderPlanRoutes(opusModel.routes, pair, {
      now: snapNow,
      instanceId: null,
      balance: true,
    });
    expect(folded).toHaveLength(1);
    expect(folded[0]!.route.source.instanceId).toBe("claudeAgent");
    expect(folded[0]!.routes).toHaveLength(2);
  });

  it("keeps a pinned plan even when it is temporarily unavailable or out", () => {
    const pair = [max1, max2];
    const opusModel = makeModel(pair, "opus");
    const isRunnable = (route: (typeof opusModel.routes)[number]) =>
      route.source.instanceId !== "claudeAgent_work";

    const chosen = pickProviderPlanRoute(
      opusModel.routes,
      pair,
      { now: snapNow, instanceId: "claudeAgent_work", balance: true },
      isRunnable,
    );
    expect(chosen?.source.instanceId).toBe("claudeAgent_work");

    const folded = foldProviderPlanRoutes(
      opusModel.routes,
      pair,
      { now: snapNow, instanceId: "claudeAgent_work", balance: true },
      isRunnable,
    );
    expect(folded).toHaveLength(1);
    expect(folded[0]!.route.source.instanceId).toBe("claudeAgent_work");

    const browsed = defaultModelRoute(opusModel, {
      isAvailable: isRunnable,
      account: accountRouteStep(pair, {
        now: snapNow,
        instanceId: "claudeAgent_work",
        balance: true,
      }),
    });
    expect(browsed?.source.instanceId).toBe("claudeAgent_work");

    expect(
      accountPinAfterPick({
        pinned: true,
        previousInstanceId: "claudeAgent_work",
        nextInstanceId: chosen!.source.instanceId,
        accountPick: false,
      }),
    ).toBe(true);
  });

  it("breaks ties deterministically between numeric-equivalent instance IDs (claude-01 vs claude-001)", () => {
    const p1: ServerProvider = {
      ...max1,
      instanceId: ProviderInstanceId.make("claude-01"),
      displayName: "Ultra",
      usageLimits: undefined,
    };
    const p2: ServerProvider = {
      ...max1,
      instanceId: ProviderInstanceId.make("claude-001"),
      displayName: "Ultra",
      usageLimits: undefined,
    };
    const mForward = makeModel([p1, p2], "opus");
    const mReverse = makeModel([p2, p1], "opus");
    expect(
      pickProviderPlanRoute(mForward.routes, [p1, p2], {
        now: snapNow,
        instanceId: null,
        balance: false,
      })?.source.instanceId,
    ).toBe(
      pickProviderPlanRoute(mReverse.routes, [p2, p1], {
        now: snapNow,
        instanceId: null,
        balance: false,
      })?.source.instanceId,
    );
  });

  it("requires continuation compatibility in continueOnOtherPlan even without a clock override", () => {
    const ultraLow: ServerProvider = {
      ...googleUltra,
      usageLimits: {
        checkedAt: "2026-12-03T22:29:10.000Z",
        windows: [
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "Gemini · Weekly",
            modelIds: ["gemini-4-neon"],
            usedPercent: 96,
            resetsAt: "2026-12-08T06:10:11.000Z",
            windowDurationMins: 10_080,
          },
        ],
      },
    };
    const proOpen: ServerProvider = {
      ...googlePro,
      usageLimits: {
        checkedAt: "2026-12-03T22:29:10.000Z",
        windows: [
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "Gemini · Weekly",
            modelIds: ["gemini-4-neon"],
            usedPercent: 5,
            resetsAt: "2026-12-08T06:10:11.000Z",
            windowDurationMins: 10_080,
          },
        ],
      },
    };
    expect(
      continueOnOtherPlan(true, [ultraLow, proOpen], {
        instanceId: ultraLow.instanceId,
        model: "gemini-4-neon",
      }),
    ).toBeNull();
  });

  it("folds two 600-model OpenCode profiles in linear catalog reads and within perf budget", () => {
    const size = 600;
    const driver = ProviderDriverKind.make("opencode");
    const slugs = Array.from({ length: size }, (_, index) => `opencode-go/qwen-${index + 1}`);
    let slugReads = 0;
    const makeOpenCode = (id: string): ServerProvider => ({
      instanceId: ProviderInstanceId.make(id),
      driver,
      displayName: id,
      continuation: { groupKey: `opencode:instance:${id}` },
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-03T22:44:20.485Z",
      models: slugs.map((slug) => ({
        get slug() {
          slugReads++;
          return slug;
        },
        name: slug,
        isCustom: false,
        capabilities: null,
      })),
      slashCommands: [],
      skills: [],
    });
    const providers = [makeOpenCode("opencode"), makeOpenCode("opencode_work")];
    const groups = groupModelsByMaker(
      providers.flatMap(({ instanceId }) =>
        slugs.map((slug) => ({
          instanceId,
          driver,
          instanceName: instanceId,
          name: slug,
          slug,
          isLegacy: false,
        })),
      ),
    );
    const models = groups.flatMap((group) => group.models);
    slugReads = 0;
    const spent = startCpuTimer();
    const folded = models.flatMap((entry) =>
      foldProviderPlanRoutes(entry.routes, providers, {
        now: snapNow,
        instanceId: null,
        balance: true,
      }),
    );
    const elapsedMs = spent();
    expect(folded).toHaveLength(size);
    expect(slugReads).toBeLessThanOrEqual(size * providers.length);
    expect(elapsedMs).toBeLessThan(200);
  });

  it("stars one ACP harness without starring or clearing a different ACP harness", () => {
    const id = EnvironmentId.make("mac");
    const driver = ProviderDriverKind.make("acpRegistry");
    const slug = "claude-opus-5-5";
    const instances = ["acpRegistry_alpha", "acpRegistry_beta"].map((entry) =>
      ProviderInstanceId.make(entry),
    );
    const options = instances.map((instanceId) => ({
      providerDriver: driver,
      selection: { instanceId, model: slug },
    }));
    const configsWith = (starred: typeof instances) =>
      new Map([
        [
          id,
          {
            providers: [],
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              providerInstances: Object.fromEntries(
                instances.map((instanceId) => [instanceId, { driver, config: {} }]),
              ),
              favorites: starred.map((provider) => ({ provider, model: slug })),
            },
          },
        ],
      ]);
    const starred = favoriteModelOptions(options, configsWith(instances.slice(0, 1)), id, []);
    const patches = planModelFavoriteToggle({
      option: options[0]!,
      configs: configsWith(instances),
      pickerEnvironmentId: id,
      connectedEnvironmentIds: new Set([id]),
      legacyFavorites: [],
      favorite: false,
    });
    expect({
      starred: starred.map((option) => option.selection.instanceId),
      removed: patches.get(id)?.setModelFavorites?.map((favorite) => favorite.provider),
    }).toEqual({ starred: [instances[0]], removed: [instances[0]] });
  });
});

describe("native harness first with nearly-out fallback", () => {
  const sonnet = "claude-sonnet-5-5";
  const gpt = "gpt-6.2-sol";

  const makeClaude = (
    instanceId: string,
    displayName: string,
    usageLimits: ServerProvider["usageLimits"],
  ): ServerProvider => ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName,
    continuation: { groupKey: "claude:home:/synthetic/.claude" },
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", label: "Claude Ultra Subscription" },
    checkedAt: "2026-11-17T08:00:00.000Z",
    models: [{ slug: sonnet, name: "Claude Sonnet 5.5", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    ...(usageLimits ? { usageLimits } : {}),
  });

  const makeGoogle = (
    instanceId: string,
    displayName: string,
    usedPercent: number,
    options?: {
      readonly limited?: boolean;
      readonly modelSlugs?: ReadonlyArray<readonly [string, string]>;
    },
  ): ServerProvider => {
    const models = options?.modelSlugs ?? [[sonnet, "Claude Sonnet 5.5"]];
    return {
      instanceId: ProviderInstanceId.make(instanceId),
      driver: ProviderDriverKind.make("antigravity"),
      displayName,
      continuation: { groupKey: `antigravity:instance:${instanceId}` },
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated", type: "oauth-personal", label: "Google AI Ultra" },
      checkedAt: "2026-11-17T08:00:00.000Z",
      models: models.map(([slug, name]) => ({ slug, name, isCustom: false, capabilities: null })),
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt: "2026-11-17T08:00:00.000Z",
        windows: [
          {
            id: "3p-weekly",
            kind: "weekly",
            label: "Claude & GPT (shared) · Weekly",
            modelIds: models.map(([slug]) => slug),
            usedPercent,
            ...(options?.limited ? { limited: true } : {}),
            resetsAt: "2026-11-22T08:00:00.000Z",
            windowDurationMins: 10_080,
          },
        ],
      },
    };
  };

  const weekly = (usedPercent: number, limited = false): ServerProvider["usageLimits"] => ({
    checkedAt: "2026-11-17T08:00:00.000Z",
    windows: [
      {
        id: "seven_day",
        kind: "weekly",
        label: "Weekly",
        usedPercent,
        ...(limited ? { limited: true } : {}),
        resetsAt: "2026-11-19T08:00:00.000Z",
        windowDurationMins: 10_080,
      },
    ],
  });

  const makeModel = (list: ReadonlyArray<ServerProvider>) =>
    groupModelsByMaker(
      list.flatMap((provider): ModelRouteSource[] =>
        provider.models.map((entry) => ({
          instanceId: provider.instanceId,
          driver: provider.driver,
          instanceName: provider.displayName ?? provider.instanceId,
          slug: entry.slug,
          name: entry.name,
          isLegacy: false,
        })),
      ),
    )[0]!.models[0]!;

  it("picks Claude Code over a remembered Google Ultra route when Max 1 is open and Max 2 is unknown", () => {
    const max1 = makeClaude("claudeAgent", "Max 1", weekly(76)); // 24% left (open)
    const max2 = makeClaude("claudeAgent_work", "Max 2", undefined); // no reading (unknown)
    const googleUltra = makeGoogle("antigravity", "Google Ultra", 10); // 90% left (open)
    const all = [max1, max2, googleUltra];
    const sonnetModel = makeModel(all);

    const rememberedWithOver = {
      instanceId: "antigravity",
      slug: sonnet,
      over: { instanceId: "claudeAgent", slug: sonnet },
    };
    const rememberedPlain = { instanceId: "antigravity", slug: sonnet };

    for (const lastUsed of [rememberedWithOver, rememberedPlain]) {
      const route = defaultModelRoute(sonnetModel, {
        lastUsed,
        account: accountRouteStep(all, { now: NOW, instanceId: null, balance: true }),
      });
      expect(["claudeAgent", "claudeAgent_work"]).toContain(route?.source.instanceId);
      // Max 1 is open (24% left), Max 2 is unknown -> balancer picks open Max 1.
      expect(route?.source.instanceId).toBe("claudeAgent");
    }

    // Even when Max 1 is out and Max 2 is unknown, unknown counts as available -> Claude Code (Max 2).
    const max1Out = makeClaude("claudeAgent", "Max 1", weekly(100, true));
    const allOneUnknown = [max1Out, max2, googleUltra];
    const routeUnknown = defaultModelRoute(makeModel(allOneUnknown), {
      lastUsed: rememberedWithOver,
      account: accountRouteStep(allOneUnknown, { now: NOW, instanceId: null, balance: true }),
    });
    expect(routeUnknown?.source.instanceId).toBe("claudeAgent_work");
  });

  it("stays on Claude Code while both accounts are only busy, not nearly out", () => {
    const busy = ["claudeAgent", "claudeAgent_work"].map((id, index) => ({
      ...makeClaude(id, `Ultra ${index + 1}`, weekly(60)),
      accountLoad: {
        running: 60,
        windows: [{ id: "seven_day", percentPerHour: 40, sessionPercentPerHour: 0.5 }],
      },
    }));
    const all = [...busy, makeGoogle("antigravity", "Google Ultra", 20)];
    const route = defaultModelRoute(makeModel(all), {
      account: accountRouteStep(all, { now: NOW, instanceId: null, balance: true }),
    });
    expect(["claudeAgent", "claudeAgent_work"]).toContain(route?.source.instanceId);
  });

  it("falls back to Google Ultra when both Claude accounts are tight or out and Google Ultra is open", () => {
    const max1Tight = makeClaude("claudeAgent", "Max 1", weekly(97)); // 3% left (tight)
    const max2Out = makeClaude("claudeAgent_work", "Max 2", weekly(100, true)); // out
    const max2Tight = makeClaude("claudeAgent_work", "Max 2", weekly(96)); // 4% left (tight)
    const max1Out = makeClaude("claudeAgent", "Max 1", weekly(100, true)); // out
    const googleUltra = makeGoogle("antigravity", "Google Ultra", 20); // 80% left (open)

    for (const claudePair of [
      [max1Tight, max2Out],
      [max1Tight, max2Tight],
      [max1Out, max2Out],
    ]) {
      const all = [...claudePair, googleUltra];
      const route = defaultModelRoute(makeModel(all), {
        account: accountRouteStep(all, { now: NOW, instanceId: null, balance: true }),
      });
      expect(route?.source.instanceId).toBe("antigravity");
    }

    // Never moves a running chat or pinned account away from Claude Code even when both are tight/out.
    const pinnedRoute = defaultModelRoute(makeModel([max1Tight, max2Out, googleUltra]), {
      account: accountRouteStep([max1Tight, max2Out, googleUltra], {
        now: NOW,
        instanceId: "claudeAgent",
        balance: true,
      }),
    });
    expect(pinnedRoute?.source.instanceId).toBe("claudeAgent");

    // Never falls back to Devin over Claude Code (Devin's never-default rule).
    const devin: ServerProvider = {
      ...makeGoogle("acpRegistry_devin", "Devin", 0),
      driver: ProviderDriverKind.make("acpRegistry"),
      continuation: { groupKey: "acpRegistry:instance:acpRegistry_devin" },
      usageLimits: undefined,
    };
    const onlyDevin = [max1Out, max2Out, devin];
    expect(
      defaultModelRoute(makeModel(onlyDevin), {
        account: accountRouteStep(onlyDevin, { now: NOW, instanceId: null, balance: true }),
      })?.source.instanceId,
    ).toBe("claudeAgent");

    // Stays on Claude Code if Google Ultra is also out.
    const googleOut = makeGoogle("antigravity", "Google Ultra", 100, { limited: true });
    const allOut = [max1Out, max2Out, googleOut];
    expect(
      defaultModelRoute(makeModel(allOut), {
        account: accountRouteStep(allOut, { now: NOW, instanceId: null, balance: true }),
      })?.source.instanceId,
    ).toBe("claudeAgent");
  });

  it("stays on Claude Code on the open account when one Claude account is out and the other is open", () => {
    const max1Out = makeClaude("claudeAgent", "Max 1", weekly(100, true));
    const max2Open = makeClaude("claudeAgent_work", "Max 2", weekly(30));
    const googleUltra = makeGoogle("antigravity", "Google Ultra", 5);
    const all = [max1Out, max2Open, googleUltra];

    const route = defaultModelRoute(makeModel(all), {
      lastUsed: {
        instanceId: "antigravity",
        slug: sonnet,
        over: { instanceId: "claudeAgent", slug: sonnet },
      },
      account: accountRouteStep(all, { now: NOW, instanceId: null, balance: true }),
    });
    expect(route?.source.instanceId).toBe("claudeAgent_work");
  });

  it("applies the same native-first and nearly-out fallback generically to Codex", () => {
    const codexOpen: ServerProvider = {
      ...makeClaude("codex", "Home", weekly(20)),
      driver: ProviderDriverKind.make("codex"),
      continuation: { groupKey: "codex:home:/synthetic/.codex" },
      models: [{ slug: gpt, name: "GPT-6.2 Sol", isCustom: false, capabilities: null }],
    };
    const codexTight: ServerProvider = { ...codexOpen, usageLimits: weekly(97) };
    const googleUltra = makeGoogle("antigravity", "Google Ultra", 15, {
      modelSlugs: [[gpt, "GPT-6.2 Sol"]],
    });

    // Remembered Google Ultra does not override open Codex.
    const openAll = [codexOpen, googleUltra];
    expect(
      defaultModelRoute(makeModel(openAll), {
        lastUsed: {
          instanceId: "antigravity",
          slug: gpt,
          over: { instanceId: "codex", slug: gpt },
        },
        account: accountRouteStep(openAll, { now: NOW, instanceId: null, balance: true }),
      })?.source.instanceId,
    ).toBe("codex");

    // When Codex is tight, falls back to open Google Ultra.
    const tightAll = [codexTight, googleUltra];
    expect(
      defaultModelRoute(makeModel(tightAll), {
        account: accountRouteStep(tightAll, { now: NOW, instanceId: null, balance: true }),
      })?.source.instanceId,
    ).toBe("antigravity");
  });

  it("keeps composer new-chat defaults in agreement via balancedStickyModelRerouter and resolveNewChatModelSelection", () => {
    const max1Open = makeClaude("claudeAgent", "Max 1", weekly(76));
    const max2Unknown = makeClaude("claudeAgent_work", "Max 2", undefined);
    const max1Tight = makeClaude("claudeAgent", "Max 1", weekly(97));
    const max2Out = makeClaude("claudeAgent_work", "Max 2", weekly(100, true));
    const max1Out = makeClaude("claudeAgent", "Max 1", weekly(100, true));
    const max2Open = makeClaude("claudeAgent_work", "Max 2", weekly(20));
    const googleUltra = makeGoogle("antigravity", "Google Ultra", 15);
    const sonnetModel = makeModel([max1Open, max2Unknown, googleUltra]);
    const memory = {
      [sonnetModel.key]: {
        instanceId: "antigravity",
        slug: sonnet,
        over: { instanceId: "claudeAgent", slug: sonnet },
      },
    };
    const rerouteSticky = balancedStickyModelRerouter({ memory: () => memory });

    // Sticky on Google Ultra, Max 1 open & Max 2 unknown -> new chat starts in Claude Code.
    expect(
      resolveNewChatModelSelection({
        providers: [max1Open, max2Unknown, googleUltra],
        stickyActiveProvider: googleUltra.instanceId,
        stickyModelSelectionByProvider: {
          [googleUltra.instanceId]: { instanceId: googleUltra.instanceId, model: sonnet },
        },
        rerouteSticky,
        balanceAccounts: { now: NOW },
      })?.instanceId,
    ).toBe("claudeAgent");

    // Sticky on Claude Code, both Claude accounts tight/out & Google Ultra open -> starts in Google Ultra.
    expect(
      resolveNewChatModelSelection({
        providers: [max1Tight, max2Out, googleUltra],
        stickyActiveProvider: max1Tight.instanceId,
        stickyModelSelectionByProvider: {
          [max1Tight.instanceId]: { instanceId: max1Tight.instanceId, model: sonnet },
        },
        rerouteSticky,
        balanceAccounts: { now: NOW },
      })?.instanceId,
    ).toBe("antigravity");

    // Sticky on Google Ultra, both Claude accounts tight/out & Google Ultra open -> stays in Google Ultra.
    expect(
      resolveNewChatModelSelection({
        providers: [max1Tight, max2Out, googleUltra],
        stickyActiveProvider: googleUltra.instanceId,
        stickyModelSelectionByProvider: {
          [googleUltra.instanceId]: { instanceId: googleUltra.instanceId, model: sonnet },
        },
        rerouteSticky,
        balanceAccounts: { now: NOW },
      })?.instanceId,
    ).toBe("antigravity");

    // Sticky on Google Ultra, Max 1 out & Max 2 open -> starts on open Max 2.
    expect(
      resolveNewChatModelSelection({
        providers: [max1Out, max2Open, googleUltra],
        stickyActiveProvider: googleUltra.instanceId,
        stickyModelSelectionByProvider: {
          [googleUltra.instanceId]: { instanceId: googleUltra.instanceId, model: sonnet },
        },
        rerouteSticky,
        balanceAccounts: { now: NOW },
      })?.instanceId,
    ).toBe("claudeAgent_work");
  });
});
