/** Supplement a lagging bundled manifest from the running CLI and fixed public
 * publisher documents. This data cannot add a route, select a model, grant
 * capabilities, retire another release or change an installed executable. */
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts";
import { modelFamilySupersessions, modelRankingSelectionKey } from "@t3tools/shared/modelRankings";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type { ModelManifestData } from "./ModelManifest.ts";
import { publishedInfo, type Source, type PublishedFacts } from "./PublisherModels.ts";

const slugFormat = /^[\w][a-zA-Z0-9._+/-]{1,127}$/;
const id = Schema.String.check(Schema.isPattern(slugFormat));
const price = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100_000 }));
const fields = Schema.Struct({
  driver: id,
  slug: id,
  name: Schema.String.check(Schema.isMaxLength(160)),
  maker: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(80))),
  contextWindow: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 256, maximum: 1_000_000_000 })),
  ),
  efforts: Schema.optionalKey(Schema.Array(id).check(Schema.isMaxLength(24))),
  prices: Schema.optionalKey(
    Schema.Struct({ input: price, output: price, cachedInput: Schema.optionalKey(price) }),
  ),
  supersededBy: Schema.optionalKey(id),
});
type Entry = typeof fields.Type;
const disk = Schema.Struct({
  version: Schema.Literal(1),
  updated: Schema.Int,
  models: Schema.Array(fields).check(Schema.isMaxLength(768)),
});
const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(disk));
const encode = Schema.encodeSync(Schema.fromJsonString(disk));
const encodeModels = Schema.encodeSync(Schema.fromJsonString(Schema.Array(fields)));
const validEntry = Schema.is(fields);
const eligibleDriver = new Set([
  "codex",
  "claudeAgent",
  "antigravity",
  "grok",
  "acpRegistry",
  "pi",
  "opencode",
  "stepCode",
  "muse",
]);
const direct = new Set(["codex", "claudeAgent", "antigravity", "grok"]);
const byKey = (driver: string, slug: string) => driver + ":" + slug;

function publisher(slug: string) {
  const key = slug.toLowerCase();
  if (key.startsWith("openrouter/")) return { id: key, sources: ["openrouter"] } as const;
  const base = key.split("/").at(-1)!;
  if (base.startsWith("claude-")) return { id: base, sources: ["claude", "claudePrice"] } as const;
  if (/^(?:gpt-|o\d)/.test(base)) return { id: base, sources: ["codex", "openai"] } as const;
  if (base.startsWith("grok-")) return { id: base, sources: ["x"] } as const;
  if (base.startsWith("gemini-")) return { id: base, sources: ["google"] } as const;
  return undefined;
}
function effortsFor(model: ServerProviderModel) {
  const d = model.capabilities?.optionDescriptors?.find(
    (o) =>
      o.type === "select" && /^(effort|reasoning[-_]?effort|thinking(?:[-_]?level)?)$/i.test(o.id),
  );
  if (d?.type !== "select") return [];
  return d.options
    .map((o) => o.id)
    .filter((k) => slugFormat.test(k))
    .slice(0, 24);
}

export function observedModels(providers: readonly ServerProvider[], manifest: ModelManifestData) {
  const ready = providers.filter(
    (p) =>
      p.enabled &&
      p.installed &&
      p.status === "ready" &&
      !p.refreshing &&
      p.auth.status !== "unauthenticated" &&
      p.availability !== "unavailable" &&
      eligibleDriver.has(p.driver),
  );
  const superseded = modelFamilySupersessions(ready);
  const seen = new Map<string, Entry>();
  for (const p of ready.toSorted(
    (a, b) => Number(direct.has(b.driver)) - Number(direct.has(a.driver)),
  )) {
    const listed = new Set(
      manifest.providers?.[p.driver]?.models.flatMap((m) => [m.slug, ...(m.aliases ?? [])]) ?? [],
    );
    for (const m of p.models) {
      if (m.isCustom || m.slug === "default" || m.unavailableReason || !slugFormat.test(m.slug))
        continue;
      const replacement = superseded.get(
        modelRankingSelectionKey({ instanceId: p.instanceId, model: m.slug }),
      );
      // Keep a known predecessor for its replacement edge, not as another discovery.
      if ((listed.has(m.slug) || m.isLegacy) && !replacement) continue;
      if (!direct.has(p.driver) && !publisher(m.slug) && !replacement) continue;
      const key = byKey(p.driver, m.slug);
      const effort = effortsFor(m);
      const entry: Entry = {
        slug: m.slug,
        driver: p.driver,
        name:
          m.name
            .replace(/\p{Cc}/gu, " ")
            .trim()
            .slice(0, 160) || m.slug,
        ...(m.capabilities?.contextWindow ? { contextWindow: m.capabilities.contextWindow } : {}),
        ...(effort.length ? { efforts: effort } : {}),
        ...(replacement && slugFormat.test(replacement.model)
          ? { supersededBy: replacement.model }
          : {}),
      };
      if (validEntry(entry) && !seen.has(key)) seen.set(key, entry);
      if (seen.size === 768) return [...seen.values()];
    }
  }
  return [...seen.values()];
}

export function mergeReported(
  rows: readonly Entry[],
  info: ReadonlyMap<string, PublishedFacts>,
  prior: ReadonlyMap<string, Entry>,
) {
  return rows.map((row) => {
    const source = publisher(row.slug);
    const facts = source && info.get(source.id);
    const before = prior.get(byKey(row.driver, row.slug));
    const maker = facts?.maker ?? before?.maker;
    const prices = facts?.prices ?? before?.prices;
    const contextWindow = row.contextWindow ?? facts?.contextWindow ?? before?.contextWindow;
    return {
      ...row,
      ...(maker ? { maker } : {}),
      ...(prices ? { prices } : {}),
      ...(contextWindow ? { contextWindow } : {}),
    };
  });
}
export function withPublishedFacts(
  providers: readonly ServerProvider[],
  data: ReadonlyMap<string, Entry>,
) {
  if (!data.size) return providers;
  return providers.map((p) => {
    let changed = false;
    const models = p.models.map((m) => {
      const match = data.get(byKey(p.driver, m.slug));
      if (!match || m.isCustom || m.unavailableReason) return m;
      const contextWindow = m.capabilities?.contextWindow ? undefined : match.contextWindow;
      if (!contextWindow && !match.maker) return m;
      changed = true;
      return {
        ...m,
        ...(contextWindow ? { capabilities: { ...m.capabilities, contextWindow } } : {}),
        ...(match.maker
          ? { published: { maker: match.maker, ...(match.prices ? { prices: match.prices } : {}) } }
          : {}),
      };
    });
    return changed ? { ...p, models } : p;
  });
}

/** Load locally at boot, then refresh in the existing maintenance pass. No
 * request contains a model id or anything from the local computer. */
export const makeModelDiscovery = Effect.fn("makeModelDiscovery")(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(stateDir, "model-discovery.json");
  const lock = yield* Semaphore.make(1);
  const stored = yield* Effect.gen(function* () {
    const stat = yield* fs.stat(file);
    if (stat.type !== "File" || Number(stat.size) > 1024 * 1024) return;
    return yield* decode(yield* fs.readFileString(file));
  }).pipe(Effect.orElseSucceed(() => undefined));
  const index = (rows: readonly Entry[]) =>
    new Map(rows.map((m) => [byKey(m.driver, m.slug), m] as const));
  let data = index(stored?.models ?? []);
  let last = stored?.updated ?? 0;
  let lastSaved = encodeModels(stored?.models ?? []);
  const refresh = <R>(
    providers: readonly ServerProvider[],
    manifest: ModelManifestData,
    load: (source: Source) => Effect.Effect<string | undefined, never, R>,
  ) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const observations = observedModels(providers, manifest);
        if (!observations.length) return false;
        // Keep last-good data when one account is offline. Fresh detections precede
        // older, disused rows in the bounded on-disk file.
        const requested = new Set<Source>();
        for (const row of observations) {
          const source = publisher(row.slug);
          const previous = data.get(byKey(row.driver, row.slug));
          if (!source || row.supersededBy) continue;
          if (
            previous?.maker &&
            previous.prices &&
            previous.contextWindow &&
            now >= last &&
            now - last < 6 * 60 * 60_000
          )
            continue;
          for (const doc of source.sources) requested.add(doc);
        }
        const responses = yield* Effect.forEach(
          [...requested],
          (doc) => load(doc).pipe(Effect.map((text) => [doc, text] as const)),
          { concurrency: 2 },
        );
        const rows = mergeReported(
          observations,
          publishedInfo(Object.fromEntries(responses)),
          data,
        );
        const updated = index(rows);
        for (const [key, prev] of data) {
          if (updated.size >= 768) break;
          if (!updated.has(key)) updated.set(key, prev);
        }
        if (responses.some(([, body]) => body)) last = now;
        const models = [...updated.values()];
        const next = encodeModels(models);
        if (next === lastSaved) return false;
        data = updated;
        const saved = yield* Effect.scoped(
          Effect.gen(function* () {
            const dir = yield* Effect.acquireRelease(
              fs.makeTempDirectory({ directory: stateDir, prefix: ".model-discovery-" }),
              (d) => fs.remove(d, { recursive: true }).pipe(Effect.ignore),
            );
            const tmp = path.join(dir, "catalog");
            yield* fs.writeFileString(tmp, encode({ version: 1, updated: last, models }) + "\n", {
              mode: 0o600,
              flag: "wx",
            });
            yield* fs.rename(tmp, file);
            return true;
          }),
        ).pipe(Effect.orElseSucceed(() => false));
        if (saved) lastSaved = next;
        return true;
      }),
    );
  return {
    refresh,
    present: (providers: readonly ServerProvider[]) => withPublishedFacts(providers, data),
    /** Changes identity whenever `present` would say something new. */
    facts: () => data,
  };
});
