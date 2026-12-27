import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  collectComposerModelMentions,
  collectModelMentionsOutsideCodeBlocks,
  detectComposerModelPlanTrigger,
  formatComposerModelMention,
  rankComposerModelMentions,
  rankComposerModelRoutes,
} from "./composerModelMentions.ts";

const models = [
  { id: "traex:gpt", name: "GPT-6.1", driverKind: "codex", providerDisplayName: "Traex" },
  {
    id: "opencode:traex-gpt",
    name: "GPT-6.1",
    subProvider: "Traex",
    driverKind: "opencode",
    providerDisplayName: "OpenCode",
  },
  {
    id: "opencode:opus",
    name: "Claude Opus 5.5",
    subProvider: "Anthropic",
    driverKind: "opencode",
    providerDisplayName: "OpenCode",
  },
];

function rank(query: string): string[] {
  return rankComposerModelMentions(models, query, (model) => model).map((model) => model.id);
}

describe("rankComposerModelMentions", () => {
  it("names no models for a bare @", () => {
    expect(rank("")).toEqual([]);
  });

  it.each(["-", "---", ":/-/:"])("offers no models for separator-only @%s", (query) => {
    expect(rank(query)).toEqual([]);
  });

  it("finds a model under every provider that serves it", () => {
    expect(rank("gpt").toSorted()).toEqual(["opencode:traex-gpt", "traex:gpt"]);
  });

  it("finds a model by its provider-qualified slug even when the display name omits it", () => {
    const candidate = {
      name: "Kimi K2.5",
      slug: "moonshotai/kimi-k2.5",
      driverKind: "pi",
      providerDisplayName: "Pi",
    };
    expect(rankComposerModelMentions([candidate], candidate.slug, (model) => model)).toEqual([
      candidate,
    ]);
  });

  it("splits words a mention joins with :, / or -", () => {
    expect(rank("opencode:traex")).toEqual(["opencode:traex-gpt"]);
    expect(rank("opencode/gpt")).toEqual(["opencode:traex-gpt"]);
    expect(rank("opencode-gpt")).toEqual(["opencode:traex-gpt"]);
  });

  it("keeps a hyphenated model name whole when it matches", () => {
    expect(rank("gpt-6.1").toSorted()).toEqual(["opencode:traex-gpt", "traex:gpt"]);
  });

  it("does not fuzzy-match words that only resemble a model", () => {
    expect(rank("src")).toEqual([]);
  });
});

describe("rankComposerModelRoutes", () => {
  const main = {
    driver: "codex",
    instanceId: "codex",
    instanceName: "Max 1",
    slug: "gpt-6.1",
    name: "GPT-6.1",
  };
  const second = { ...main, instanceId: "codex2", instanceName: "Max 2" };
  const plans = [main, second];
  const checkedAt = "2026-11-17T08:00:00.000Z";
  const now = Date.parse(checkedAt);
  const catalog = { providers: [], now };

  it("finds a provider-qualified id before folding matching plans", () => {
    const options = plans.map((plan) => ({
      ...plan,
      driver: "opencode",
      name: "Kimi K2.5",
      slug: "moonshotai/kimi-k2.5",
    }));
    const matches = rankComposerModelRoutes(options, "moonshotai/kimi", catalog, () => ({}));
    expect(matches.map(({ source }) => source)).toEqual([options[0]]);
  });

  it("shows one unlabelled row across accounts", () => {
    expect(rankComposerModelRoutes(plans, "gpt", catalog, () => ({}))).toEqual([
      { source: main, description: "" },
    ]);
  });

  it("keeps the plan label for repeated entries from just one account", () => {
    expect(rankComposerModelRoutes([main, main], "gpt", catalog, () => ({}))).toEqual([
      { source: main, description: "Max 1" },
    ]);
  });

  it("counts four distinct results in picker order and includes late accounts", () => {
    const rest = ["alpha", "beta", "gamma", "delta"].map((slug) => ({
      ...main,
      slug,
      name: `GPT ${slug}`,
    }));
    const rows = rankComposerModelRoutes(
      [main, ...rest, second],
      "gpt",
      { ...catalog, favorites: [main, second, rest[3]!] },
      () => ({}),
    );
    expect(rows.map(({ source }) => source.slug)).toEqual(["gpt-6.1", "delta", "alpha", "beta"]);
    expect(rows[0]?.description).toBe("");
    expect(rows[1]?.description).toBe("Max 1");
    const late = rankComposerModelRoutes([main, ...rest, second], "gpt", catalog, () => ({}));
    expect(late[0]?.description).toBe("");
  });

  it("keeps the matching plan and its label when the query names it", () => {
    const text = "Ask @gpt 2";
    const trigger = detectComposerModelPlanTrigger(text, text.length);
    expect(trigger).toEqual({
      kind: "path",
      query: "gpt 2",
      rangeStart: 4,
      rangeEnd: text.length,
    });
    expect(rankComposerModelRoutes(plans, trigger!.query, catalog, () => ({}))).toEqual([
      { source: second, description: "Max 2" },
    ]);
  });

  it("does not extend paths, email addresses or a previous line into model queries", () => {
    for (const text of ["@src/gpt 20", "user@gpt 20", "@gpt\n20", "@gpt ", "@[gpt 20"]) {
      expect(detectComposerModelPlanTrigger(text, text.length)).toBeNull();
    }
  });

  it("keeps separate labels for the same slug on different drivers", () => {
    const other = { ...main, instanceId: "opencode", driver: "opencode", instanceName: "OpenCode" };
    expect(rankComposerModelRoutes([main, other], "gpt", catalog, () => ({}))).toEqual([
      { source: main, description: "Max 1" },
      { source: other, description: "OpenCode" },
    ]);
  });

  it("balances new sessions, or uses the remembered route when balancing is off", () => {
    const providers = plans.map((plan): ServerProvider => ({
      instanceId: ProviderInstanceId.make(plan.instanceId),
      driver: ProviderDriverKind.make(plan.driver),
      displayName: plan.instanceName,
      continuation: { groupKey: "codex:home" },
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt,
      models: [{ slug: plan.slug, name: plan.name, isCustom: false, capabilities: null }],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt,
        windows: [
          {
            id: "weekly",
            kind: "weekly",
            label: "Weekly",
            usedPercent: plan === main ? 95 : 5,
            windowDurationMins: 10080,
          },
        ],
      },
    }));
    const pick = (balanceAccounts: boolean, remembered = main) =>
      rankComposerModelRoutes(plans, "gpt", { providers, balanceAccounts, now }, () => ({
        "openai:gpt-6-1": remembered,
      }))[0]?.source.instanceId;
    expect(pick(true)).toBe("codex2");
    expect(pick(false)).toBe("codex");
    expect(pick(false, second)).toBe("codex2");
  });
});

describe("formatComposerModelMention", () => {
  it("names the provider instance and the model", () => {
    expect(formatComposerModelMention("opencode", "anthropic/opus")).toBe(
      "model:opencode/anthropic/opus",
    );
  });
});

describe("collectComposerModelMentions", () => {
  it("reads back what formatComposerModelMention writes, inside prose", () => {
    const text = `use ${formatComposerModelMention("opencode", "anthropic/opus")}, then model:codex/gpt-5.4.`;
    expect(collectComposerModelMentions(text)).toEqual([
      {
        instanceId: "opencode",
        model: "anthropic/opus",
        source: "model:opencode/anthropic/opus",
        start: 4,
        end: 33,
      },
      { instanceId: "codex", model: "gpt-5.4", source: "model:codex/gpt-5.4", start: 40, end: 59 },
    ]);
  });

  it.each([
    ["(model:codex/gpt-6.1).", ["codex/gpt-6.1"]],
    ['"model:codex/gpt-6.1"', ["codex/gpt-6.1"]],
    ["model:codex/gpt-6.1,model:claudeAgent/sonnet", ["codex/gpt-6.1", "claudeAgent/sonnet"]],
    ["model:codex/gpt-6.1's output", ["codex/gpt-6.1"]],
    ["model:opencode/foo(bar)", ["opencode/foo(bar)"]],
  ])("bounds the reference in %s", (text, expected) => {
    expect(
      collectComposerModelMentions(text).map(({ instanceId, model }) => `${instanceId}/${model}`),
    ).toEqual(expected);
  });

  it.each(["remodel:codex/gpt", "model:codex", "model:/gpt", "model:codex/.", "model:1x/gpt"])(
    "ignores %s",
    (text) => {
      expect(collectComposerModelMentions(text)).toEqual([]);
    },
  );

  it("excludes model mentions inside closed or unclosed fenced code blocks", () => {
    const text = [
      "Use model:codex/gpt-5.4 here",
      "```ts",
      "const x = 'model:claude/sonnet-4';",
      "```",
      "~~~",
      "model:codex/ignored",
    ].join("\n");
    expect(
      collectModelMentionsOutsideCodeBlocks(text).map(
        ({ instanceId, model }) => `${instanceId}/${model}`,
      ),
    ).toEqual(["codex/gpt-5.4"]);
  });
});

describe("model mention picker rules", () => {
  const candidates = [
    { id: "favorite", name: "Muse Ember", driverKind: "muse", providerDisplayName: "My Muse" },
    ...Array.from({ length: 5 }, (_, index) => ({
      id: `muse-${index}`,
      name: `Muse Ember ${index}`,
      driverKind: "muse",
      providerDisplayName: "Muse",
    })),
  ];
  it.each(["mu", "ember", "muse", "MU", "my"])(
    "matches a display or provider word prefix: %s",
    (query) => {
      expect(rankComposerModelMentions(candidates, query, (model) => model)[0]?.id).toBe(
        "favorite",
      );
    },
  );
  it("preserves picker order and caps matches at four", () => {
    expect(
      rankComposerModelMentions(candidates, "muse", (model) => model).map((model) => model.id),
    ).toEqual(["favorite", "muse-0", "muse-1", "muse-2"]);
  });
  it.each(["", " ", "src", "use", "mber"])(
    "keeps files alone for an empty or nonmatching query: %s",
    (query) => {
      expect(rankComposerModelMentions(candidates, query, (model) => model)).toEqual([]);
    },
  );
});
