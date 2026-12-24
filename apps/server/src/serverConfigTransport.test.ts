import {
  DEFAULT_AGENT_BEHAVIOR,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerConfigStreamEvent,
  ServerProviderUpdatedPayload,
  ServerSettingsPatch,
  type ServerConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import { ServerConfigStreamWireEvent } from "@t3tools/contracts/serverConfigWire";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as ServerSettingsService from "./serverSettings.ts";
import * as ServerConfigService from "./config.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import { syncedChatListTabsEnabled } from "../../../packages/client-runtime/src/state/chatTabs.ts";
import {
  autoModelSwitchSeedPatch,
  resolveAutoModelEnabled,
} from "../../../packages/client-runtime/src/state/sharedSettings.ts";
import {
  agentBehaviorPatch,
  agentBehaviorSyncPatch,
  syncedAgentBehavior,
} from "../../../packages/client-runtime/src/state/agentBehavior.ts";
import {
  providerCatalogDigest,
  providerRefreshReply,
  serverConfigDigest,
  serverConfigTransport,
  serverSettingsConfigUpdates,
} from "./serverConfigTransport.ts";
import {
  applyServerConfigProjection,
  type ServerConfigProjection,
} from "../../../packages/client-runtime/src/state/serverConfigProjection.ts";

const provider: ServerProvider = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: "2.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-10-18T00:00:00.000Z",
  models: [],
  skills: [{ name: "review", path: "/skills/review", enabled: true }],
  slashCommands: [{ name: "help", description: "Show help" }],
};
const matchingSnapshot = {
  cwd: "/workspace/one",
  checkedAt: provider.checkedAt,
  // Different object identities and property order must still deduplicate.
  skills: [{ enabled: true, path: "/skills/review", name: "review" }],
  slashCommands: [{ description: "Show help", name: "help" }],
};
const withSnapshots: ServerProvider = {
  ...provider,
  workspaceSnapshots: [
    matchingSnapshot,
    { ...matchingSnapshot, cwd: "/workspace/two", slashCommandsPending: true },
    { ...matchingSnapshot, cwd: "/workspace/three", skills: [] },
    { ...matchingSnapshot, cwd: "/workspace/four", slashCommands: [] },
  ],
};

it("keeps legacy refresh replies and trims the two opt-in reply shapes", () => {
  const heavy: ServerProvider = {
    ...provider,
    slashCommands: Array.from({ length: 250 }, (_, index) => ({
      name: `command-${index}`,
      description: "d".repeat(400),
    })),
    skills: Array.from({ length: 200 }, (_, index) => ({
      name: `skill-${index}`,
      description: "d".repeat(500),
      path: `/home/user/.claude/skills/skill-${index}/SKILL.md`,
      enabled: true,
    })),
    workspaceSnapshots: withSnapshots.workspaceSnapshots!.slice(0, 2),
  };
  const providers = [heavy, { ...provider, instanceId: ProviderInstanceId.make("other-claude") }];
  const target = { instanceId: heavy.instanceId, cwd: matchingSnapshot.cwd };
  const encode = Schema.encodeSync(Schema.fromJsonString(ServerProviderUpdatedPayload));
  const legacy = providerRefreshReply(providers, {});
  const omitted = providerRefreshReply(providers, { omitProviders: true });
  const workspaceOnly = providerRefreshReply(providers, {
    ...target,
    omitProviders: true,
    workspaceSnapshotOnly: true,
  });
  expect(legacy.providers).toEqual(providers);
  expect(providerRefreshReply(providers, { ...target, omitProviders: true })).toEqual(legacy);
  expect(omitted).toEqual({ providers: [] });
  expect(workspaceOnly.providers).toEqual([
    {
      ...heavy,
      models: [],
      skills: [],
      slashCommands: [],
      workspaceSnapshots: [matchingSnapshot],
    },
  ]);
  const legacyJson = encode(legacy);
  const omittedJson = encode(omitted);
  const workspaceJson = encode(workspaceOnly);
  expect(Buffer.byteLength(legacyJson)).toBeGreaterThan(230_000);
  expect(Buffer.byteLength(omittedJson)).toBe(16);
  expect(Buffer.byteLength(workspaceJson)).toBeLessThan(1024);
});

const config: ServerConfig = {
  environment: {
    environmentId: EnvironmentId.make("test"),
    label: "Test",
    platform: { os: "linux", arch: "x64", machine: "server" },
    orchestrationProtocolVersion: 2,
    serverVersion: "0.0.0",
    capabilities: { repositoryIdentity: true },
  },
  cwd: "/workspace",
  auth: {
    policy: "loopback-browser",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["browser-session-cookie", "bearer-access-token"],
    sessionCookieName: "t3_session",
  },
  keybindingsConfigPath: "/workspace/keybindings.json",
  keybindings: [],
  issues: [],
  providers: [withSnapshots],
  availableEditors: [],
  observability: {
    logsDirectoryPath: "/logs",
    localTracingEnabled: false,
    otlpTracesEnabled: false,
    otlpMetricsEnabled: false,
    otlpLogsEnabled: false,
  },
  settings: DEFAULT_SERVER_SETTINGS,
};
const snapshot: ServerConfigStreamEvent = { version: 1, type: "snapshot", config };
const statuses = (providers: ReadonlyArray<ServerProvider>): ServerConfigStreamEvent => ({
  version: 1,
  type: "providerStatuses",
  payload: { providers },
});
const encodeLegacy = Schema.encodeSync(ServerConfigStreamEvent);
const encodeWire = Schema.encodeSync(ServerConfigStreamWireEvent);
const decodeWire = Schema.decodeSync(ServerConfigStreamWireEvent);
const decodeSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);
const decodeWireJson = Schema.decodeEffect(Schema.fromJsonString(ServerConfigStreamWireEvent));
const run = (
  events: ReadonlyArray<ServerConfigStreamEvent>,
  compactProviders?: boolean,
  reuseProviderCatalogs?: boolean,
  reuseWorkspaceCatalogs?: boolean,
) =>
  serverConfigTransport(Stream.fromIterable(events), {
    compactProviders,
    reuseProviderCatalogs,
    reuseWorkspaceCatalogs,
  }).pipe(Stream.runCollect);

it.effect(
  "streams a phone's tab change to an open Mac and the Mac's change back to the phone",
  () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsService.ServerSettingsService;
      const connect = Effect.gen(function* () {
        const changes = serverSettingsConfigUpdates(yield* service.subscribeChanges);
        const initial = { ...config, settings: yield* service.getSettings };
        let state = applyServerConfigProjection(
          Option.none(),
          decodeWire(
            encodeWire({
              version: 1,
              type: "snapshot",
              config: initial,
            }),
          ),
        );
        return {
          enabled: () =>
            syncedChatListTabsEnabled(new Map([["shared", Option.getOrThrow(state).config]])),
          setEnabled: (enabled: boolean) =>
            service.updateSettings(decodeSettingsPatch({ chatListTabsEnabled: enabled })),
          receive: changes.pipe(
            Stream.runHead,
            Effect.map((update) => {
              state = applyServerConfigProjection(
                state,
                decodeWire(encodeWire(Option.getOrThrow(update))),
              );
            }),
          ),
        };
      });
      const phone = yield* connect;
      const mac = yield* connect;
      expect(mac.enabled()).toBe(true);
      yield* phone.setEnabled(false);
      yield* mac.receive;
      yield* phone.receive;
      expect(mac.enabled()).toBe(false);
      expect((yield* connect).enabled()).toBe(false);
      const fs = yield* FileSystem.FileSystem;
      const server = yield* ServerConfigService.ServerConfig;
      expect(JSON.parse(yield* fs.readFileString(server.settingsPath))).toMatchObject({
        chatListTabsEnabled: false,
        chatListTabsChangedAt: expect.any(Number),
      });
      yield* mac.setEnabled(true);
      yield* phone.receive;
      expect(phone.enabled()).toBe(true);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerSettingsService.layer.pipe(
          Layer.provide(ServerSecretStore.layer),
          Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
          Layer.provideMerge(
            ServerConfigService.layerTest(process.cwd(), { prefix: "chat-list-tabs-sync-" }),
          ),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);

it.effect(
  "syncs the owner's Auto switch between a Mac and a phone, seeded by the first device's own choice",
  () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsService.ServerSettingsService;
      const switchConfig = {
        ...config,
        environment: {
          ...config.environment,
          capabilities: { ...config.environment.capabilities, autoModelSwitch: true },
        },
      };
      // `saved` is the device's own switch from before the server held one.
      const connect = (saved: boolean | undefined) =>
        Effect.gen(function* () {
          const changes = serverSettingsConfigUpdates(yield* service.subscribeChanges);
          const initial = { ...switchConfig, settings: yield* service.getSettings };
          let state = applyServerConfigProjection(
            Option.none(),
            decodeWire(encodeWire({ version: 1, type: "snapshot", config: initial })),
          );
          const current = () => Option.getOrThrow(state).config;
          return {
            enabled: () => resolveAutoModelEnabled(current().settings, saved),
            seedPatch: () => autoModelSwitchSeedPatch(current(), saved),
            send: (patch: unknown) => service.updateSettings(decodeSettingsPatch(patch)),
            receive: changes.pipe(
              Stream.runHead,
              Effect.map((update) => {
                state = applyServerConfigProjection(
                  state,
                  decodeWire(encodeWire(Option.getOrThrow(update))),
                );
              }),
            ),
          };
        });
      // The Mac switched Auto off on its own; the phone has its own explicit choice too.
      const mac = yield* connect(false);
      const phone = yield* connect(true);
      expect([mac.enabled(), phone.enabled()]).toEqual([false, true]);
      const lateSeed = phone.seedPatch();
      expect(lateSeed).toEqual({ migrateModelPreferences: { autoModelEnabled: true } });
      yield* mac.send(mac.seedPatch());
      yield* phone.receive;
      yield* mac.receive;
      expect([mac.enabled(), phone.enabled()]).toEqual([false, false]);
      expect([mac.seedPatch(), phone.seedPatch()]).toEqual([null, null]);
      // Each write reaches both devices before the next one.
      const write = (from: typeof mac, patch: unknown) =>
        from.send(patch).pipe(Effect.andThen(mac.receive), Effect.andThen(phone.receive));
      // A seed sent from a stale view loses: the first device's choice stays.
      yield* write(phone, lateSeed);
      expect([mac.enabled(), phone.enabled()]).toEqual([false, false]);

      // The phone turns Auto on; the open Mac follows even though its own copy says off.
      yield* write(phone, { autoModelEnabled: true });
      expect(mac.enabled()).toBe(true);
      // An old client knows only its own switch: its settings writes leave the owner's alone.
      yield* write(mac, { autoModelDecision: false });
      expect(phone.enabled()).toBe(true);
      expect((yield* connect(false)).enabled()).toBe(true);
      const fs = yield* FileSystem.FileSystem;
      const server = yield* ServerConfigService.ServerConfig;
      expect(JSON.parse(yield* fs.readFileString(server.settingsPath))).toMatchObject({
        autoModelEnabled: true,
      });
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerSettingsService.layer.pipe(
          Layer.provide(ServerSecretStore.layer),
          Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
          Layer.provideMerge(
            ServerConfigService.layerTest(process.cwd(), { prefix: "auto-switch-sync-" }),
          ),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);

it.effect(
  "stamps Settings > Agents writes so a phone seeing several servers shows the latest",
  () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsService.ServerSettingsService;
      const changes = serverSettingsConfigUpdates(yield* service.subscribeChanges);
      let state = applyServerConfigProjection(
        Option.none(),
        decodeWire(
          encodeWire({
            version: 1,
            type: "snapshot",
            config: { ...config, settings: yield* service.getSettings },
          }),
        ),
      );
      const shown = () => syncedAgentBehavior(new Map([["mac", Option.getOrThrow(state).config]]));
      const receive = changes.pipe(
        Stream.runHead,
        Effect.map((update) => {
          state = applyServerConfigProjection(
            state,
            decodeWire(encodeWire(Option.getOrThrow(update))),
          );
        }),
      );
      expect(shown()).toEqual(DEFAULT_AGENT_BEHAVIOR);
      // The Mac moves one slider on its own server; the phone writes all five everywhere.
      yield* service.updateSettings(decodeSettingsPatch(agentBehaviorPatch("tokens", "high")));
      yield* receive;
      const first = (yield* service.getSettings).agentBehaviorChangedAt ?? 0;
      expect(first).toBeGreaterThan(0);
      expect(shown()).toEqual({ ...DEFAULT_AGENT_BEHAVIOR, tokens: "high" });
      yield* service.updateSettings(
        decodeSettingsPatch(agentBehaviorSyncPatch(shown()!, "subagents", "none")),
      );
      yield* receive;
      expect(shown()).toEqual({ ...DEFAULT_AGENT_BEHAVIOR, tokens: "high", subagents: "none" });
      const settings = yield* service.getSettings;
      expect(settings.agentBehaviorChangedAt).toBeGreaterThan(first);
      // A write that touches nothing in Settings > Agents keeps the stamp.
      yield* service.updateSettings(decodeSettingsPatch({ subagentGrading: false }));
      expect((yield* service.getSettings).agentBehaviorChangedAt).toBe(
        settings.agentBehaviorChangedAt,
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerSettingsService.layer.pipe(
          Layer.provide(ServerSecretStore.layer),
          Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
          Layer.provideMerge(
            ServerConfigService.layerTest(process.cwd(), { prefix: "agent-behavior-sync-" }),
          ),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);

it("preserves receipt-first replay support across config transport and older snapshots", () => {
  for (const advertised of [true, undefined]) {
    const wire = encodeWire({
      ...snapshot,
      config: {
        ...config,
        ...(advertised === undefined ? {} : { attachmentReceiptReplay: advertised }),
      },
    });
    const decoded = decodeWire(wire);
    expect(decoded.type === "snapshot" && decoded.config?.attachmentReceiptReplay).toBe(advertised);
  }
});

it.effect(
  "reuses workspace catalogs across status refreshes without losing changes or removals",
  () =>
    Effect.gen(function* () {
      const populated = {
        ...provider,
        workspaceSnapshots: Array.from({ length: 12 }, (_, index) => ({
          cwd: `/workspace/${index}`,
          checkedAt: provider.checkedAt,
          skills: [],
          slashCommands: [
            {
              name: "workspace",
              description: "Workspace-specific command documentation. ".repeat(1000).trim(),
            },
          ],
        })),
      };
      const changed = {
        ...populated,
        checkedAt: "2026-10-18T00:01:00.000Z",
        workspaceSnapshots: populated.workspaceSnapshots.map((entry) => ({
          ...entry,
          checkedAt: "2026-10-18T00:01:00.000Z",
        })),
      };
      const edited = {
        ...changed,
        workspaceSnapshots: [
          { ...changed.workspaceSnapshots[1]!, skills: [], slashCommands: [] },
          ...changed.workspaceSnapshots.slice(2).reverse(),
        ],
      };
      const events: ServerConfigStreamEvent[] = [
        { ...snapshot, config: { ...config, providers: [populated] } },
        statuses([changed]),
        statuses([edited]),
        statuses([]),
        { ...snapshot, config: { ...config, providers: [populated] } },
        statuses([changed]),
      ];
      const legacy = yield* run(events, true, true, false);
      const compact = yield* run(events, true, true, true);
      expect(JSON.stringify(legacy)).not.toContain("inheritsPreviousCatalog");
      expect(JSON.stringify(compact[1]).length).toBeLessThan(JSON.stringify(legacy[1]).length / 5);
      let state = Option.none<ServerConfigProjection>();
      for (const [index, event] of compact.entries()) {
        state = applyServerConfigProjection(state, decodeWire(encodeWire(event)));
        const original = events[index]!;
        expect(Option.getOrThrow(state).config.providers).toEqual(
          original.type === "snapshot"
            ? original.config.providers
            : original.type === "providerStatuses"
              ? original.payload.providers
              : [],
        );
      }
    }),
);

describe("server config transport", () => {
  it.effect.each([false, true])(
    "round-trips full configs and subsequent provider lists through the client (compact: %s)",
    (compactProviders) =>
      Effect.gen(function* () {
        const second = { ...provider, instanceId: ProviderInstanceId.make("second") };
        const changed = { ...withSnapshots, checkedAt: "2026-10-18T00:01:00.000Z" };
        const events: ReadonlyArray<ServerConfigStreamEvent> = [
          snapshot,
          statuses([second, changed]),
          statuses([changed, second]),
          statuses([second]),
          { ...snapshot, config: { ...config, availableEditors: ["vscode"] } },
          statuses([]),
        ];
        const sent = yield* run(events, compactProviders);
        let projected = Option.none<ServerConfigProjection>();
        let expected = config;
        for (const [index, wireEvent] of sent.entries()) {
          // Exercise the actual transport codec, not shared object identities.
          const decoded = yield* decodeWireJson(JSON.stringify(encodeWire(wireEvent)));
          projected = applyServerConfigProjection(projected, decoded);
          const original = events[index]!;
          if (original.type === "snapshot") expected = original.config;
          if (original.type === "providerStatuses")
            expected = { ...expected, providers: original.payload.providers };
          expect(Option.getOrThrow(projected).config).toEqual(expected);
          expect(Option.getOrThrow(projected).latestEvent).toEqual(original);
        }
      }),
  );

  it.effect.each([undefined, false])("preserves legacy bytes with opt-in %s", (optIn) =>
    Effect.gen(function* () {
      const events = [snapshot, statuses([withSnapshots]), statuses([])];
      const actual = yield* run(events, optIn);
      expect(actual).toEqual(events);
      for (const [index, event] of actual.entries()) {
        expect(event).toBe(events[index]);
        expect(JSON.stringify(encodeWire(event))).toBe(
          JSON.stringify(encodeLegacy(events[index]!)),
        );
      }
    }),
  );

  it.effect("deduplicates only identical catalogs, preserving each workspace's metadata", () =>
    Effect.gen(function* () {
      const events = yield* run([snapshot], true);
      const event = decodeWire(encodeWire(events[0]!));
      expect(event.type).toBe("snapshot");
      if (event.type !== "snapshot" || event.config === undefined)
        throw new Error("Expected snapshot");
      expect(event.config.providers[0]?.workspaceSnapshots).toEqual([
        {
          cwd: "/workspace/one",
          checkedAt: provider.checkedAt,
          inheritsProviderCatalog: true,
        },
        {
          cwd: "/workspace/two",
          checkedAt: provider.checkedAt,
          slashCommandsPending: true,
          inheritsProviderCatalog: true,
        },
        withSnapshots.workspaceSnapshots![2],
        withSnapshots.workspaceSnapshots![3],
      ]);
      expect(withSnapshots.workspaceSnapshots![0]).toHaveProperty("skills");
    }),
  );

  it.effect("leaves out catalogs the subscriber holds, and the client restores them", () =>
    Effect.gen(function* () {
      const model = { slug: "big", name: "Big model", isCustom: false, capabilities: null };
      const withModels: ServerProvider = { ...withSnapshots, models: [model] };
      const refreshed = { ...withModels, checkedAt: "2026-10-18T00:01:00.000Z" };
      const newModel = { ...refreshed, models: [model, { ...model, slug: "bigger" }] };
      const events: ReadonlyArray<ServerConfigStreamEvent> = [
        { ...snapshot, config: { ...config, providers: [withModels] } },
        statuses([refreshed]),
        statuses([newModel]),
      ];
      const sent = yield* run(events, true, true);
      const sentProviders = sent.map((event) =>
        event.type === "providerStatuses" ? event.payload.providers : [],
      );
      expect(sentProviders[1]).toMatchObject([
        {
          models: [],
          skills: [],
          slashCommands: [],
          unchangedCatalogs: ["models", "skills", "slashCommands"],
        },
      ]);
      expect(sentProviders[2]).toMatchObject([
        { models: newModel.models, skills: [], unchangedCatalogs: ["skills", "slashCommands"] },
      ]);
      let projected = Option.none<ServerConfigProjection>();
      for (const [index, wireEvent] of sent.entries()) {
        const decoded = yield* decodeWireJson(JSON.stringify(encodeWire(wireEvent)));
        projected = applyServerConfigProjection(projected, decoded);
        const original = events[index]!;
        if (original.type === "snapshot")
          expect(Option.getOrThrow(projected).config.providers).toEqual(original.config.providers);
        if (original.type === "providerStatuses")
          expect(Option.getOrThrow(projected).config.providers).toEqual(original.payload.providers);
      }
    }),
  );

  it.effect("leaves catalogs a reconnecting client holds out of its first snapshot", () =>
    Effect.gen(function* () {
      const second = { ...provider, instanceId: ProviderInstanceId.make("second"), skills: [] };
      const digest = providerCatalogDigest(withSnapshots);
      const held: ServerProvider = { ...withSnapshots, catalogDigest: digest };
      const refreshed = { ...withSnapshots, checkedAt: "2026-10-18T00:01:00.000Z" };
      const events: ReadonlyArray<ServerConfigStreamEvent> = [
        { ...snapshot, config: { ...config, providers: [withSnapshots, second] } },
        statuses([refreshed, second]),
      ];
      const sent = yield* serverConfigTransport(Stream.fromIterable(events), {
        compactProviders: true,
        reuseProviderCatalogs: true,
        heldCatalogs: [
          { instanceId: withSnapshots.instanceId, catalogDigest: digest },
          // A stale digest gets the full catalogs.
          { instanceId: second.instanceId, catalogDigest: "stale" },
        ],
      }).pipe(Stream.runCollect);
      const first = sent[0]!;
      if (first.type !== "snapshot" || first.config === undefined)
        throw new Error("Expected snapshot");
      expect(first.config.providers).toMatchObject([
        {
          skills: [],
          slashCommands: [],
          unchangedCatalogs: ["models", "skills", "slashCommands"],
          catalogDigest: digest,
        },
        { slashCommands: second.slashCommands, catalogDigest: providerCatalogDigest(second) },
      ]);
      expect(first.config.providers[1]).not.toHaveProperty("unchangedCatalogs");
      const update = sent[1]!;
      if (update.type !== "providerStatuses") throw new Error("Expected provider statuses");
      expect(update.payload.providers).toMatchObject([{ catalogDigest: digest }]);

      let projected = Option.none<ServerConfigProjection>();
      const expected = [
        [
          { ...withSnapshots, catalogDigest: digest },
          { ...second, catalogDigest: providerCatalogDigest(second) },
        ],
        [
          { ...refreshed, catalogDigest: digest },
          { ...second, catalogDigest: providerCatalogDigest(second) },
        ],
      ];
      for (const [index, wireEvent] of sent.entries()) {
        const decoded = yield* decodeWireJson(JSON.stringify(encodeWire(wireEvent)));
        projected = applyServerConfigProjection(projected, decoded, [held]);
        expect(Option.getOrThrow(projected).config.providers).toEqual(expected[index]);
      }
    }),
  );

  it.effect("compares with the last sent list and resets on a later snapshot", () =>
    Effect.gen(function* () {
      const second = { ...provider, instanceId: ProviderInstanceId.make("second") };
      const changed = { ...withSnapshots, status: "warning" as const };
      const events = yield* run(
        [
          snapshot,
          statuses([second, changed]),
          statuses([changed, second]),
          statuses([second]),
          { ...snapshot, config: { ...config, providers: [changed, second] } },
          statuses([changed, second]),
          statuses([]),
        ],
        true,
      );
      const payloads = events.map((event) => event.type === "providerStatuses" && event.payload);
      expect(payloads[1]).toMatchObject({
        providers: [
          { instanceId: second.instanceId },
          { instanceId: provider.instanceId, status: "warning" },
        ],
        removedProviderIds: [],
        providerOrder: [second.instanceId, provider.instanceId],
      });
      expect(payloads[2]).toEqual({
        providers: [],
        removedProviderIds: [],
        providerOrder: [provider.instanceId, second.instanceId],
      });
      expect(payloads[3]).toEqual({
        providers: [],
        removedProviderIds: [provider.instanceId],
        providerOrder: [second.instanceId],
      });
      expect(payloads[5]).toEqual({
        providers: [],
        removedProviderIds: [],
        providerOrder: [provider.instanceId, second.instanceId],
      });
      expect(payloads[6]).toEqual({
        providers: [],
        removedProviderIds: [provider.instanceId, second.instanceId],
        providerOrder: [],
      });
    }),
  );

  it.effect("keeps independent baselines for subscriptions and repeated stream runs", () =>
    Effect.gen(function* () {
      const update = statuses([withSnapshots]);
      const stream = serverConfigTransport(Stream.fromIterable([update, update]), {
        compactProviders: true,
      });
      const first = yield* Stream.runCollect(stream);
      const second = yield* Stream.runCollect(stream);
      expect(second).toEqual(first);
      expect(first[0]).toMatchObject({
        payload: { providers: [{ instanceId: provider.instanceId }] },
      });
      expect(first[1]).toMatchObject({ payload: { providers: [] } });
    }),
  );

  it.effect(
    "returns compact snapshotUnchanged when knownConfigDigest matches and keeps delta baseline",
    () =>
      Effect.gen(function* () {
        const digest = serverConfigDigest(config);
        expect(serverConfigDigest({ ...config, environmentThemes: [] })).toBe(digest);
        expect(serverConfigDigest({ ...config, availableEditors: ["vscode"] })).not.toBe(digest);

        const refreshed = { ...withSnapshots, status: "warning" as const };
        const sent = yield* serverConfigTransport(
          Stream.fromIterable<ServerConfigStreamEvent>([snapshot, statuses([refreshed])]),
          {
            compactProviders: true,
            reuseProviderCatalogs: true,
            knownConfigDigest: digest,
          },
        ).pipe(Stream.runCollect);

        const first = decodeWire(encodeWire(sent[0]!));
        expect(first).toEqual({
          version: 1,
          type: "snapshot",
          snapshotUnchanged: true,
          configDigest: digest,
          environment: config.environment,
          providerCheckedAt: { [withSnapshots.instanceId]: withSnapshots.checkedAt },
        });

        const second = decodeWire(encodeWire(sent[1]!));
        expect(second.type).toBe("providerStatuses");
        if (second.type !== "providerStatuses") throw new Error("Expected providerStatuses");
        expect(second.configDigest).toBe(serverConfigDigest({ ...config, providers: [refreshed] }));
        expect(second.configDigest).not.toBe(digest);

        let projected = applyServerConfigProjection(Option.none(), first, [], config);
        expect(Option.getOrThrow(projected).config).toEqual(config);
        projected = applyServerConfigProjection(projected, second);
        expect(Option.getOrThrow(projected).config.providers).toEqual([refreshed]);
      }),
  );

  it.effect(
    "matches knownConfigDigest across provider and workspace checkedAt ticks while invalidating on semantic, auth, descriptor, environment, and usageLimits changes",
    () =>
      Effect.gen(function* () {
        const digest = serverConfigDigest(config);
        const heartbeatTicked: ServerConfig = {
          ...config,
          providers: [
            {
              ...withSnapshots,
              checkedAt: "2026-10-18T00:10:00.000Z",
              workspaceSnapshots: withSnapshots.workspaceSnapshots!.map((snap) => ({
                ...snap,
                checkedAt: "2026-10-18T00:10:00.000Z",
              })),
            },
          ],
        };
        expect(serverConfigDigest(heartbeatTicked)).toBe(digest);
        expect(
          serverConfigDigest({
            ...config,
            providers: [
              {
                ...withSnapshots,
                usageLimits: {
                  checkedAt: "2026-10-18T00:10:00.000Z",
                  windows: [],
                },
              },
            ],
          }),
        ).not.toBe(digest);
        expect(
          serverConfigDigest({
            ...config,
            directEndpoints: [{ kind: "tailnet", httpBaseUrl: "http://100.64.0.42:3774/" }],
          }),
        ).not.toBe(digest);
        const signedOutDigest = serverConfigDigest({
          ...config,
          providers: [{ ...withSnapshots, auth: { status: "unauthenticated" } }],
        });
        expect(signedOutDigest).not.toBe(digest);
        expect(
          serverConfigDigest({
            ...config,
            providers: [{ ...withSnapshots, auth: { status: "authenticated" } }],
          }),
        ).toBe(digest);
        expect(
          serverConfigDigest({
            ...config,
            environment: { ...config.environment, label: "Upgraded Mac" },
          }),
        ).not.toBe(digest);

        const sent = yield* serverConfigTransport(
          Stream.fromIterable<ServerConfigStreamEvent>([
            { version: 1, type: "snapshot", config: heartbeatTicked },
          ]),
          {
            compactProviders: true,
            reuseProviderCatalogs: true,
            knownConfigDigest: digest,
          },
        ).pipe(Stream.runCollect);

        const first = decodeWire(encodeWire(sent[0]!));
        expect(first).toEqual({
          version: 1,
          type: "snapshot",
          snapshotUnchanged: true,
          configDigest: digest,
          environment: config.environment,
          providerCheckedAt: { [withSnapshots.instanceId]: "2026-10-18T00:10:00.000Z" },
        });
        const hydrated = Option.getOrThrow(
          applyServerConfigProjection(Option.none(), first, [], config),
        );
        expect(hydrated.config.providers[0]?.checkedAt).toBe("2026-10-18T00:10:00.000Z");
      }),
  );

  it.effect("returns a full config when a different environment takes over the same endpoint", () =>
    Effect.gen(function* () {
      const replacement: ServerConfig = {
        ...config,
        environment: { ...config.environment, environmentId: EnvironmentId.make("replacement") },
      };
      const events = yield* serverConfigTransport(
        Stream.make({
          version: 1,
          type: "snapshot",
          config: replacement,
        } satisfies ServerConfigStreamEvent),
        {
          compactProviders: true,
          reuseProviderCatalogs: true,
          knownConfigDigest: serverConfigDigest(config),
        },
      ).pipe(Stream.runCollect);
      const first = decodeWire(encodeWire(events[0]!));
      expect(first.type).toBe("snapshot");
      if (first.type === "snapshot") {
        expect(first.snapshotUnchanged).not.toBe(true);
        expect(first.config?.environment.environmentId).toBe(replacement.environment.environmentId);
      }
    }),
  );

  it.effect("sends a full snapshot with configDigest when knownConfigDigest is stale", () =>
    Effect.gen(function* () {
      const sent = yield* serverConfigTransport(Stream.fromIterable([snapshot]), {
        compactProviders: true,
        knownConfigDigest: "stale-digest",
      }).pipe(Stream.runCollect);

      const first = decodeWire(encodeWire(sent[0]!));
      expect(first.type).toBe("snapshot");
      if (first.type !== "snapshot") throw new Error("Expected snapshot");
      expect(first.snapshotUnchanged).toBeUndefined();
      expect(first.config).toBeDefined();
      expect(first.configDigest).toBe(serverConfigDigest(config));
    }),
  );
});
