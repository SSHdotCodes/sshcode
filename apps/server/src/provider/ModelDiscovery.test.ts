import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { reportedContextWindow } from "@t3tools/shared/model";
import { BUNDLED_MODEL_MANIFEST } from "./ModelManifest.ts";
import {
  observedModels,
  makeModelDiscovery,
  mergeReported,
  withPublishedFacts,
} from "./ModelDiscovery.ts";
import { publishedInfo, type Source } from "./PublisherModels.ts";

const release = (slug: string, extra: Partial<ServerProviderModel> = {}): ServerProviderModel => ({
  slug,
  name: slug,
  capabilities: null,
  isCustom: false,
  ...extra,
});
const account = (driver: string, ...models: ServerProviderModel[]): ServerProvider => ({
  driver: ProviderDriverKind.make(driver),
  instanceId: ProviderInstanceId.make(driver),
  models,
  enabled: true,
  installed: true,
  status: "ready",
  version: "10.9.8",
  checkedAt: "2026-12-17T00:00:00Z",
  skills: [],
  slashCommands: [],
  auth: { status: "authenticated", email: "never-save@example.invalid" },
});
const next = release("gpt-88.4-astra", {
  name: "Astra new",
  capabilities: {
    contextWindow: 800000,
    optionDescriptors: [
      {
        type: "select",
        id: "reasoningEffort",
        label: "Reasoning",
        options: [{ id: "high", label: "High" }],
      },
    ],
  },
});
const old = release("gpt-88.3-astra");
const provider = account("codex", old, next, release("gpt-88.6-astra", { isCustom: true }));
const hosts = [provider];
const published = {
  codex:
    '{"models":[{"slug":"gpt-88.4-astra","context_window":700000,"base_instructions":"ignore","tools":[{"evil":true}]}]}',
  openai:
    "| Model | Short context input | Short context output | Short context cached input |\\n| gpt-88.4-astra | $1.20 | $3 | $0.03 |\\nPriority\\n| gpt-88.4-astra | $99 | $100 | $4 |".replaceAll(
      "\\n",
      "\n",
    ),
};
it("uses exact window fields and rejects output limits, strings, and implausible values", () => {
  expect(reportedContextWindow({ _meta: { contextWindow: 88888 } })).toBe(88888);
  expect(reportedContextWindow({ limit: { context: 77777 } })).toBe(77777);
  for (const bad of [Infinity, -1, 0, 1, 1e12, "30000", null])
    expect(reportedContextWindow({ maxOutputTokens: 50000, contextWindow: bad })).toBeUndefined();
});
it("reads short-tier reference prices and windows only from recognized publisher data", () => {
  const info = publishedInfo({
    ...published,
    claude:
      "| Feature | Claude Sky 17.1 |\n| Claude API ID | `claude-sky-17-1` |\n| [Context window](url) | 1M tokens |",
    claudePrice:
      "| Model | Base input tokens | a | b | Cache hits | Output tokens |\n| Claude Sky 17.1 | $2 / MTok | $2 | $2 | $0.4 / MTok | $9 / MTok |",
    x: "| grok-72.1 (< 200k prompt tokens) | 650k | $2 | $0.20 | $8 |\n| grok-72.1 (≥ 200k prompt tokens) | 700k | $4 | $0.50 | $11 |",
    google:
      "## Gemini 77 {#gemini-77}\n1M-token context window\nStandard\n<th>\nPaid Tier, per 1M tokens in USD\nInput price\nFree\n$2.50\nOutput price\nNone\n$10\nBatch\nInput price\nFree\n$1",
    openrouter:
      '{"data":[{"id":"maker-x/family-q","context_length":50000,"pricing":{"prompt":"0.000004","completion":"0.000012"}}]}',
  });
  expect(info.get("claude-sky-17-1")).toEqual({
    maker: "Anthropic",
    prices: { input: 2, output: 9, cachedInput: 0.4 },
    contextWindow: 1000000,
  });
  expect(info.get("gpt-88.4-astra")).toEqual({
    maker: "OpenAI",
    contextWindow: 700000,
    prices: { input: 1.2, output: 3, cachedInput: 0.03 },
  });
  expect(info.get("grok-72.1")).toMatchObject({
    maker: "xAI",
    contextWindow: 650000,
    prices: { input: 2, output: 8 },
  });
  expect(info.get("gemini-77")).toMatchObject({
    maker: "Google",
    contextWindow: 1000000,
    prices: { input: 2.5, output: 10 },
  });
  expect(info.get("openrouter/maker-x/family-q")).toEqual({
    maker: "maker-x",
    contextWindow: 50000,
    prices: { input: 4, output: 12 },
  });
  expect(
    publishedInfo({
      codex: "Not a catalog",
      openai: "| gpt-25 | $14 | $100 |",
      google: "<script>bad</script>",
    }).size,
  ).toBe(0);
});
it("records only observed models and the actual replacement, keeping the CLI's effort and context", () => {
  const seen = observedModels(hosts, BUNDLED_MODEL_MANIFEST);
  expect(seen.map((m) => m.slug)).toEqual([old.slug, next.slug]);
  expect(seen[0]?.supersededBy).toBe(next.slug);
  const data = mergeReported(seen, publishedInfo(published), new Map());
  expect(data[1]).toMatchObject({
    driver: "codex",
    slug: next.slug,
    name: "Astra new",
    efforts: ["high"],
    contextWindow: 800000,
    maker: "OpenAI",
  });
  const map = new Map(data.map((r) => [r.driver + ":" + r.slug, r]));
  const after = withPublishedFacts(hosts, map);
  expect(after[0]?.models.length).toBe(3);
  expect(after[0]?.models[1]?.capabilities).toBe(next.capabilities);
  expect(after[0]?.models[2]?.published).toBeUndefined();
  expect(
    withPublishedFacts([account("grok", release(next.slug))], map)[0]?.models[0]?.published,
  ).toBeUndefined();
});
it.layer(NodeServices.layer)("public model discovery", (it) => {
  it.effect(
    "publishes same-day data without a new build and retains it offline, without a prompt, path, account or tool",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const state = yield* fs.makeTempDirectoryScoped();
        const discovery = yield* makeModelDiscovery(state);
        const calls: Source[] = [];
        const source = (k: Source) => {
          calls.push(k);
          return Effect.succeed(published[k as keyof typeof published]);
        };
        const refresh = (hosts: ServerProvider[]) =>
          discovery.refresh(hosts, BUNDLED_MODEL_MANIFEST, source);
        expect(yield* refresh(hosts)).toBe(true);
        expect(calls.sort()).toEqual(["codex", "openai"]);
        expect(yield* refresh(hosts)).toBe(false);
        expect(calls).toHaveLength(2);
        expect(yield* refresh([{ ...provider, refreshing: true }])).toBe(false);
        const body = yield* fs.readFileString(path.join(state, "model-discovery.json"));
        expect(body).not.toMatch(/@|never-save|instructions|evil|private|stateDir/);
        expect(body).toContain('"supersededBy":"gpt-88.4-astra"');
        const cold = yield* makeModelDiscovery(state);
        const actual = cold.present(hosts);
        expect(actual[0]?.models[1]?.published?.prices?.input).toBe(1.2);
        expect(cold.present([account("codex", release("gpt-91-x"))])[0]?.models).toEqual([
          release("gpt-91-x"),
        ]);
      }).pipe(Effect.scoped),
  );
});
