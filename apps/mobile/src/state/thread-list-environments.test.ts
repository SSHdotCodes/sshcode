import {
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  ProviderDriverKind,
  type ServerConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { Atom, AtomRegistry } from "effect/reactivity";
import { makeThreadShellFixture } from "../test-fixtures";
import {
  computeThreadMoveAvailability,
  createThreadMovePlanner,
} from "../features/threads/threadOrder";
import { createThreadListEnvironmentsAtom } from "./thread-list-environments";

const ID = EnvironmentId.make("one");
const OTHER_ID = EnvironmentId.make("two");
const provider: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-09-01T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};
const config = {
  providers: [provider],
  environment: { capabilities: {}, platform: { machine: "laptop" } },
  settings: {},
} as unknown as ServerConfig;

function harness() {
  const registry = AtomRegistry.make();
  const configs = Atom.make<ReadonlyMap<EnvironmentId, ServerConfig>>(
    new Map([
      [ID, config],
      [OTHER_ID, config],
    ]),
  );
  const connected = Atom.make<ReadonlyArray<EnvironmentId>>([ID, OTHER_ID]);
  const list = createThreadListEnvironmentsAtom(configs, connected);
  let sourceNotifications = 0;
  let listNotifications = 0;
  registry.subscribe(configs, () => sourceNotifications++);
  registry.subscribe(list, () => listNotifications++);
  registry.get(list);
  sourceNotifications = 0;
  listNotifications = 0;
  return {
    registry,
    configs,
    connected,
    list,
    read: () => registry.get(list),
    write: (next: ServerConfig) =>
      registry.set(
        configs,
        new Map([
          [ID, next],
          [OTHER_ID, config],
        ]),
      ),
    notifications: () => ({ source: sourceNotifications, list: listNotifications }),
  };
}

describe("thread list environment projection", () => {
  it.each(["active", "pinned"] as const)(
    "updates %s reorder availability on disconnect without discarding cached capabilities",
    (section) => {
      const h = harness();
      try {
        const capable = {
          ...config,
          environment: {
            ...config.environment,
            capabilities: {
              ...config.environment.capabilities,
              threadPinReorder: true,
              threadActiveReorder: true,
              threadPinning: true,
              threadSettlement: true,
            },
          },
        };
        h.registry.set(
          h.configs,
          new Map([
            [ID, capable],
            [OTHER_ID, capable],
          ]),
        );
        const ordered = [ID, OTHER_ID].map((environmentId) =>
          makeThreadShellFixture({
            id: ThreadId.make("thread"),
            environmentId,
            pinnedAt: section === "pinned" ? "2026-09-02T00:00:00.000Z" : null,
          }),
        );
        const movedId = `${ID}:${ordered[0]!.id}`;
        const input = () => ({
          ordered,
          allThreads: ordered,
          section,
          reorderableEnvironmentIds:
            section === "pinned"
              ? h.read().pinReorderEnvironmentIds
              : h.read().activeReorderEnvironmentIds,
        });
        expect(createThreadMovePlanner(input())(movedId, "down")).toHaveLength(2);
        const before = h.read();

        h.registry.set(h.connected, [ID]);

        expect(createThreadMovePlanner(input())(movedId, "down")).toBeNull();
        expect(computeThreadMoveAvailability(input()).get(movedId)?.canMoveDown).toBe(false);
        expect(h.read().pinningEnvironmentIds.has(OTHER_ID)).toBe(true);
        expect(h.read().settlementEnvironmentIds.has(OTHER_ID)).toBe(true);
        expect(h.read().providersByEnvironmentId.get(OTHER_ID)).toBe(
          before.providersByEnvironmentId.get(OTHER_ID),
        );
        const disconnected = h.read();
        h.registry.set(h.connected, [ID]);
        expect(h.read()).toBe(disconnected);

        const keyedThreads = ordered.map((thread, index) => ({
          ...thread,
          pinOrderKey: section === "pinned" ? (index === 0 ? "bb" : "dd") : null,
          activeOrderKey: section === "active" ? (index === 0 ? "bb" : "dd") : null,
        }));
        const keyedInput = { ...input(), ordered: keyedThreads, allThreads: keyedThreads };
        expect(createThreadMovePlanner(keyedInput)(movedId, "down")).toEqual([
          expect.objectContaining({ id: movedId }),
        ]);
        expect(
          createThreadMovePlanner(keyedInput)(`${OTHER_ID}:${ordered[1]!.id}`, "up"),
        ).toBeNull();

        h.registry.set(h.connected, [ID, OTHER_ID]);

        expect(createThreadMovePlanner(input())(movedId, "down")).toHaveLength(2);
      } finally {
        h.registry.dispose();
      }
    },
  );

  it("keeps list state stable when a host without reorder support reconnects", () => {
    const h = harness();
    try {
      const before = h.read();
      h.registry.set(h.connected, [ID]);
      h.registry.set(h.connected, [ID, OTHER_ID]);
      expect(h.notifications().list).toBe(0);
      expect(h.read()).toBe(before);
    } finally {
      h.registry.dispose();
    }
  });

  it("keeps navigation stable while freshness, catalog and workspace updates reach full-config consumers", () => {
    const h = harness();
    try {
      const initial = h.read();
      const changed: ServerConfig = {
        ...config,
        providers: [
          {
            ...provider,
            checkedAt: "2026-09-02T00:00:00.000Z",
            usageLimits: { checkedAt: "2026-09-02T00:00:00.000Z", windows: [] },
            models: [{ slug: "new-model", name: "New model", isCustom: false, capabilities: null }],
            workspaceSnapshots: [
              {
                cwd: "/repo",
                checkedAt: "2026-09-02T00:00:00.000Z",
                slashCommands: [],
                skills: [],
              },
            ],
          },
        ],
      };
      h.write(changed);
      expect(h.read()).toBe(initial);
      expect(h.registry.get(h.configs).get(ID)?.providers[0]?.usageLimits?.checkedAt).toBe(
        "2026-09-02T00:00:00.000Z",
      );
      expect(h.notifications()).toEqual({ source: 1, list: 0 });
    } finally {
      h.registry.dispose();
    }
  });

  it.each([
    ["threadSettlement", "settlementEnvironmentIds"],
    ["threadSnooze", "snoozeEnvironmentIds"],
    ["threadPinning", "pinningEnvironmentIds"],
    ["threadPinReorder", "pinReorderEnvironmentIds"],
    ["threadActiveReorder", "activeReorderEnvironmentIds"],
    ["threadTitleRegeneration", "titleRegenerationEnvironmentIds"],
  ] as const)("tracks enabling and removing %s", (capability, collection) => {
    const h = harness();
    try {
      h.write({
        ...config,
        environment: {
          ...config.environment,
          capabilities: { ...config.environment.capabilities, [capability]: true },
        },
      });
      expect([...h.read()[collection]]).toEqual([ID]);
      h.write({
        ...config,
        environment: {
          ...config.environment,
          capabilities: { ...config.environment.capabilities, [capability]: false },
        },
      });
      expect(h.read()[collection].size).toBe(0);
      const disabled = h.read();
      h.write(config);
      expect(h.read()).toBe(disabled);
      expect(h.notifications().list).toBe(2);
    } finally {
      h.registry.dispose();
    }
  });

  it.each([
    ["instanceId", ProviderInstanceId.make("other")],
    ["driver", ProviderDriverKind.make("claudeAgent")],
    ["displayName", "Work account"],
    ["accentColor", "#123456"],
    ["iconUrl", "https://example.test/icon.png"],
    ["continuation", { groupKey: "claude:main" }],
  ] as const)(
    "updates and restores provider %s without changing another environment's providers",
    (key, value) => {
      const h = harness();
      try {
        const otherProviders = h.read().providersByEnvironmentId.get(OTHER_ID);
        h.write({ ...config, providers: [{ ...provider, [key]: value }] });
        expect(h.read().providersByEnvironmentId.get(ID)?.[0]?.[key]).toBe(value);
        expect(h.read().providersByEnvironmentId.get(OTHER_ID)).toBe(otherProviders);
        h.write(config);
        expect(h.read().providersByEnvironmentId.get(ID)?.[0]?.[key]).toBe(provider[key]);
        expect(h.notifications().list).toBe(2);
      } finally {
        h.registry.dispose();
      }
    },
  );

  it("tracks provider membership and order in both directions", () => {
    const h = harness();
    try {
      const second = { ...provider, instanceId: ProviderInstanceId.make("work") };
      h.write({ ...config, providers: [provider, second] });
      expect(
        h
          .read()
          .providersByEnvironmentId.get(ID)
          ?.map((p) => p.instanceId),
      ).toEqual(["codex", "work"]);
      h.write({ ...config, providers: [second, provider] });
      expect(
        h
          .read()
          .providersByEnvironmentId.get(ID)
          ?.map((p) => p.instanceId),
      ).toEqual(["work", "codex"]);
      h.write({ ...config, providers: [] });
      expect(h.read().providersByEnvironmentId.get(ID)).toEqual([]);
      h.write(config);
      expect(
        h
          .read()
          .providersByEnvironmentId.get(ID)
          ?.map((p) => p.instanceId),
      ).toEqual(["codex"]);
      expect(h.notifications().list).toBe(4);
    } finally {
      h.registry.dispose();
    }
  });

  it("ignores machine identity changes", () => {
    const h = harness();
    try {
      const initial = h.read();
      h.write({ ...config, settings: { ...config.settings, environmentIcon: "server" } });
      expect(h.read()).toBe(initial);
      expect(h.notifications().list).toBe(0);
    } finally {
      h.registry.dispose();
    }
  });

  it("removes forgotten environments and repopulates them after reconnect", () => {
    const h = harness();
    try {
      h.registry.set(h.configs, new Map());
      expect(h.read().providersByEnvironmentId.size).toBe(0);
      h.write(config);
      expect([...h.read().providersByEnvironmentId.keys()]).toEqual([ID, OTHER_ID]);
      expect(h.notifications().list).toBe(2);
    } finally {
      h.registry.dispose();
    }
  });
});
