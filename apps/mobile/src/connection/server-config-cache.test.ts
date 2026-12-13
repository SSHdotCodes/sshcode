import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { cachedConfigFixture } from "./server-config-cache.test-fixtures";
import {
  decodeStoredServerConfig,
  encodeStoredServerConfig,
  StoredServerConfig,
} from "./server-config-cache";

const legacyDecode = Schema.decodeUnknownEffect(Schema.fromJsonString(StoredServerConfig));
const encodeLegacy = Schema.encodeEffect(StoredServerConfig);

it.effect("keeps canonical provider bytes across replacements, omissions and reordering", () =>
  Effect.gen(function* () {
    const config = cachedConfigFixture(3, 2);
    const [a, b, c] = config.providers;
    const changed = { ...b!, displayName: "Changed", skills: [] };
    const invalid = { ...c!, displayName: "" };
    const sparse = config.providers.slice();
    delete sparse[1];
    const full = Schema.encodeEffect(Schema.fromJsonString(StoredServerConfig));
    for (const providers of [
      config.providers,
      [c!, b!, a!],
      [a!, changed, c!],
      [invalid, a!, b!],
      [c!, b!],
      [],
      config.providers,
    ]) {
      const stored = {
        schemaVersion: 1 as const,
        environmentId: "cache-fixture",
        config: { ...config, providers },
      };
      expect(yield* encodeStoredServerConfig(stored)).toBe(yield* full(stored));
    }
    const incomplete = {
      schemaVersion: 1 as const,
      environmentId: "cache-fixture",
      config: { ...config, providers: sparse },
    };
    expect(yield* Effect.isFailure(full(incomplete))).toBe(true);
    expect(yield* Effect.isFailure(encodeStoredServerConfig(incomplete))).toBe(true);
  }),
);

it.effect("keeps the canonical cache format and restores complete workspace catalogs", () =>
  Effect.gen(function* () {
    const config = cachedConfigFixture(3, 10);
    const provider = config.providers[0]!;
    const stored = {
      schemaVersion: 1 as const,
      environmentId: "cache-fixture",
      config: {
        ...config,
        providers: [
          {
            ...provider,
            workspaceSnapshots: [
              ...provider.workspaceSnapshots!,
              { ...provider.workspaceSnapshots![0]!, cwd: "/different", skills: [] },
              { ...provider.workspaceSnapshots![0]!, cwd: "/pending", slashCommandsPending: true },
              { ...provider.workspaceSnapshots![0]!, cwd: "/no-commands", slashCommands: [] },
            ],
          },
          ...config.providers.slice(1),
        ],
      },
    };
    const raw = yield* encodeStoredServerConfig(stored);
    const legacy = yield* legacyDecode(raw);
    const current = yield* decodeStoredServerConfig(raw);
    expect(current).toEqual(legacy);
    expect(yield* encodeStoredServerConfig(current)).toBe(raw);
    expect(raw).not.toContain("inheritsProviderCatalog");
  }),
);

it.effect(
  "preserves validation and forward-compatible provider filtering for old cache records",
  () =>
    Effect.gen(function* () {
      const config = cachedConfigFixture();
      const provider = config.providers[0]!;
      const encoded = yield* encodeLegacy({
        schemaVersion: 1,
        environmentId: "cache-fixture",
        config,
      });
      const cases = [
        {
          ...provider,
          workspaceSnapshots: [
            { cwd: "/bad", checkedAt: provider.checkedAt, inheritsProviderCatalog: true },
          ],
        },
        { ...provider, skills: [{ name: 123 }], workspaceSnapshots: [] },
        { ...provider, models: [{ id: 123 }] },
        {
          ...provider,
          workspaceSnapshots: [{ ...provider.workspaceSnapshots![0]!, checkedAt: "invalid" }],
        },
        { ...provider, unchangedCatalogs: ["models"], workspaceSnapshots: undefined },
      ];
      for (const invalid of cases) {
        const raw = JSON.stringify({
          schemaVersion: 1,
          environmentId: "cache-fixture",
          config: {
            ...encoded.config,
            providers: [invalid, provider],
          },
        });
        expect(yield* decodeStoredServerConfig(raw)).toEqual(yield* legacyDecode(raw));
      }
      for (const raw of [
        "{",
        "{}",
        JSON.stringify({ schemaVersion: 2, environmentId: "cache-fixture", config }),
      ]) {
        expect((yield* Effect.result(decodeStoredServerConfig(raw)))._tag).toBe("Failure");
      }
    }),
);

it.effect("catalogs stay with their provider when Schema trims a legacy id", () =>
  Effect.gen(function* () {
    const config = cachedConfigFixture(2, 2);
    const encoded = yield* encodeLegacy({ schemaVersion: 1, environmentId: "review", config });
    const [first, second] = encoded.config.providers;
    const raw = JSON.stringify({
      schemaVersion: 1,
      environmentId: "review",
      config: {
        ...encoded.config,
        providers: [first, { ...second, instanceId: ` ${first!.instanceId} `, skills: [] }],
      },
    });
    const canonical = yield* legacyDecode(raw);
    expect(canonical.config.providers.map((provider) => provider.skills.length)).toEqual([30, 0]);
    expect((yield* decodeStoredServerConfig(raw)).config.providers).toEqual(
      canonical.config.providers,
    );
  }),
);
