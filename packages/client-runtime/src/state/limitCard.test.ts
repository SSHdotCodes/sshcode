import {
  type EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import { collectLimitAccounts, collectLimitPools } from "@t3tools/shared/usageLimits";
import { expect, it } from "vite-plus/test";

import {
  isAwaitingLimits,
  limitAccountName,
  limitBarFill,
  limitCard,
  limitUnreadNotice,
} from "./limitCard.ts";

const checkedAt = "2026-12-22T15:00:00.000Z";
const now = Date.parse(checkedAt);

function provider(
  driver: string,
  id: string,
  usageLimits: Partial<NonNullable<ServerProvider["usageLimits"]>>,
  extra: Partial<ServerProvider> = {},
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(id),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: "1.0",
    status: "ready",
    auth: { status: "authenticated", email: `${id}@example.com` },
    checkedAt,
    models: [],
    skills: [],
    slashCommands: [],
    usageLimits: { checkedAt, windows: [], ...usageLimits },
    ...extra,
  };
}

function pools(...providers: ServerProvider[]) {
  const presentations = new Map([
    [
      "mac" as EnvironmentId,
      { entry: { target: { label: "Computer" } }, serverConfig: { providers } },
    ],
  ]);
  return collectLimitPools(collectLimitAccounts(presentations, { withNotices: true }), now);
}

const weekly = (usedPercent: number, more: Partial<ServerProviderUsageWindow> = {}) => ({
  id: "weekly",
  label: "Weekly",
  kind: "weekly" as const,
  usedPercent,
  resetsAt: "2026-12-25T15:00:00.000Z",
  windowDurationMins: 7 * 24 * 60,
  ...more,
});

it("says almost out rather than rounding a limit to spent", () => {
  const [pool] = pools(provider("codex", "codex", { windows: [weekly(99.6)] }));
  expect(limitCard(pool!, now, "Codex").bars[0]).toMatchObject({
    used: "<1% left",
    fill: 99,
    meta: "Resets in 3d 0h",
  });
  expect(limitBarFill({ usedPercent: 0.2 })).toBe(2);
  expect(limitBarFill({ usedPercent: 0 })).toBe(0);
  expect(limitBarFill({ usedPercent: 140 })).toBe(100);
  expect(limitBarFill({ usedPercent: 97, limited: true })).toBe(100);
  expect(limitBarFill({ usedPercent: 0, limited: true })).toBe(100);
});

it("shows Cursor's two pools by name and leaves out their combined share", () => {
  const month = { kind: "monthly" as const, usedPercent: 40 };
  const [pool] = pools(
    provider("cursor", "cursor", {
      windows: [
        { ...month, id: "totalPercentUsed", label: "Total" },
        { ...month, id: "apiPercentUsed", label: "apiPercentUsed" },
        { ...month, id: "autoPercentUsed", label: "autoPercentUsed" },
      ],
    }),
  );
  const { bars } = limitCard(pool!, now, "Cursor");
  expect(bars.map((bar) => bar.window.id)).not.toContain("totalPercentUsed");
  expect(bars).toHaveLength(2);
  expect(bars.every((bar) => bar.label !== bar.window.id && bar.meta)).toBe(true);
});

it("names the account behind each warning when a plan has several", () => {
  const shared = { continuation: { groupKey: "codex" } };
  const both = collectLimitAccounts(
    new Map([
      [
        "mac" as EnvironmentId,
        {
          entry: { target: { label: "Computer" } },
          serverConfig: {
            providers: [
              provider("codex", "codex", { windows: [weekly(10)] }, shared),
              provider(
                "codex",
                "codex-work",
                { windows: [weekly(100)] },
                { ...shared, displayName: "Work" },
              ),
            ],
          },
        },
      ],
    ]),
  );
  // Accounts a hub reports share the native plan's card.
  const [first] = collectLimitPools(both, now);
  const pool = { ...first!, accounts: both, unread: [] };
  const card = limitCard(pool, now, "Codex");
  expect(card.verdicts).toHaveLength(1);
  expect(card.verdicts[0]).toMatchObject({ attention: true });
  expect(card.verdicts[0]!.text).toMatch(/^Work: Weekly limit reached until /);
  expect(card.accounts[0]!.displayName).toBe("Work");
  expect(
    limitAccountName(
      pool,
      both.find((account) => account.displayName !== "Work")!,
    ),
  ).toMatch(/^Account \d$/);
});

it("tells an unread plan what is missing instead of calling it empty", () => {
  const [pool] = pools(
    provider("codex", "codex", {
      requiredApiKey: "MISTRAL_KEY",
      unavailable: { reason: "probeFailed", message: "Could not read limits." },
    }),
  );
  expect(limitUnreadNotice(pool!.unread[0]!)).toBe(
    "Could not read limits. Add MISTRAL_KEY to this provider’s environment variables in web or desktop Settings.",
  );
});

it("waits for a first connection, not for a computer that keeps failing", () => {
  const at = (phase: string, serverConfig: object | null) =>
    isAwaitingLimits(new Map([["mac", { serverConfig, connection: { phase } }]]));
  expect(at("connecting", null)).toBe(true);
  expect(at("connected", null)).toBe(true);
  expect(at("reconnecting", null)).toBe(false);
  expect(at("connected", {})).toBe(false);
});
