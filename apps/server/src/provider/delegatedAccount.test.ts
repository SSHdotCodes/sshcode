import {
  type OrchestratorMcpTarget,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import { pickDelegatedAccount } from "./delegatedAccount.ts";

const START = Date.parse("2026-12-23T12:00:00.000Z");
const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));
const opus = "claude-opus-5-6";

const account = (
  instanceId: string,
  usedPercent: number,
  more: Partial<ServerProvider> = {},
): ServerProvider => ({
  instanceId: ProviderInstanceId.make(instanceId),
  driver: ProviderDriverKind.make("claudeAgent"),
  displayName: instanceId,
  continuation: { groupKey: "claude:home:/synthetic/.claude" },
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated", label: "Claude Ultra Subscription" },
  checkedAt: iso(START),
  models: [{ slug: opus, name: opus, isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
  usageLimits: {
    checkedAt: iso(START),
    windows: [
      {
        id: "weekly",
        kind: "weekly",
        label: "Weekly",
        usedPercent,
        resetsAt: iso(START + 4 * 24 * 60 * 60_000),
        windowDurationMins: 10_080,
      },
    ],
  },
  ...more,
});

const pick = (
  providers: ReadonlyArray<ServerProvider>,
  target?: OrchestratorMcpTarget,
  more: Partial<Parameters<typeof pickDelegatedAccount>[1]> = {},
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const moved = yield* pickDelegatedAccount(Option.none(), {
      provider: providers[0]!,
      modelSelection: { instanceId: providers[0]!.instanceId, model: opus },
      target,
      routed: false,
      providers,
      balance: true,
      acceptsModel: () => true,
      supportsOrchestrationV2: () => true,
      ...more,
    });
    return moved?.provider.instanceId;
  });
const named = { providerInstanceId: ProviderInstanceId.make("busy"), model: opus };

it.effect("keeps the user's account, and one an agent names until it is out", () =>
  Effect.gen(function* () {
    const providers = [account("busy", 80), account("free", 10)];
    assert.equal(yield* pick(providers), "free");
    assert.equal(yield* pick(providers, { model: opus }), "free");
    assert.isUndefined(yield* pick(providers, named));
    // The router's choice is of a model; which account runs it is open.
    assert.equal(yield* pick(providers, named, { routed: true }), "free");
    assert.isUndefined(yield* pick(providers, undefined, { balance: false }));

    const out = [account("busy", 100), providers[1]!];
    assert.equal(yield* pick(out, named), "free");
    assert.isUndefined(yield* pick(out, { ...named, userNamedAccount: true }));

    const refusing = account("busy", 30, {
      recentFailure: { kind: "usage_limit", message: "Limit reached", occurredAt: iso(START) },
    } as Partial<ServerProvider>);
    assert.equal(yield* pick([refusing, providers[1]!], named), "free");
  }),
);

it.effect("only takes a ready account of the same harness with the same model", () =>
  Effect.gen(function* () {
    const busy = account("busy", 90);
    for (const more of [
      { status: "error" },
      { status: "warning" },
      { enabled: false },
      { installed: false },
      { auth: { status: "unauthenticated" } },
      { driver: ProviderDriverKind.make("codex") },
      { continuation: { groupKey: "claude:home:/elsewhere" } },
      { models: [{ slug: "claude-fable-5-2", name: "", isCustom: false, capabilities: null }] },
    ] satisfies ReadonlyArray<Partial<ServerProvider>>)
      assert.isUndefined(yield* pick([busy, account("free", 0, more)]), Object.keys(more)[0]);
    const free = account("free", 0);
    assert.isUndefined(
      yield* pick([busy, free], undefined, { acceptsModel: (p) => p.instanceId !== "free" }),
    );
    assert.isUndefined(
      yield* pick([busy, free], undefined, {
        modelSelection: {
          instanceId: busy.instanceId,
          model: opus,
          options: [
            { id: "effort", value: "high" },
            { id: "effort", value: "low" },
          ],
        },
      }),
    );
    assert.equal(yield* pick([busy, free]), "free");
  }),
);

it.effect("holds a backup account back while the one it backs up has a week left", () =>
  Effect.gen(function* () {
    const pro = account("busy", 0, { backupFor: ProviderInstanceId.make("ultra") });
    const ultra = account("ultra", 60);
    const error = yield* pick([pro, ultra], named).pipe(Effect.flip);
    assert.equal(error.code, "account_unavailable");
    assert.include(error.message, "Use ultra.");
    // The user asked for it by name, and it is what remains once the other is used up.
    assert.isUndefined(yield* pick([pro, ultra], { ...named, userNamedAccount: true }));
    assert.isUndefined(yield* pick([pro, account("ultra", 100)], named));
    assert.isUndefined(yield* pick([ultra, pro]));
  }),
);

it.effect(
  "never balances onto a sibling account ruled out by owner preferences unless user-named",
  () =>
    Effect.gen(function* () {
      const providers = [account("busy", 90), account("ruled_out", 0)];
      assert.isUndefined(
        yield* pick(providers, undefined, {
          rulesOut: (_model, instanceId) => instanceId === "ruled_out",
        }),
      );
      assert.equal(
        yield* pick(
          providers,
          { model: opus, userNamedModel: true },
          {
            rulesOut: (_model, instanceId) => instanceId === "ruled_out",
          },
        ),
        "ruled_out",
      );
    }),
);
