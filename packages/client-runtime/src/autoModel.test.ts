import {
  type ModelSelection,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ThreadAutoModel,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  autoModelAvailable,
  autoModelListed,
  autoModelMenu,
  autoModelNote,
  autoModelReason,
  autoModelReportLine,
  autoModelSubagentNote,
  draftUsesAutoModel,
} from "./autoModel.ts";

const provider = (instanceId: string, over: Partial<ServerProvider> = {}): ServerProvider => ({
  instanceId: ProviderInstanceId.make(instanceId),
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: "2.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-22T00:00:00.000Z",
  models: [
    {
      slug: "claude-opus-5-6",
      name: "Claude Opus 5.6",
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: "effort",
            label: "Effort",
            type: "select",
            role: "reasoning",
            options: [
              { id: "high", label: "High" },
              { id: "xhigh", label: "Extra High" },
            ],
          },
        ],
      },
    },
  ],
  slashCommands: [],
  skills: [],
  ...over,
});

const selection = (value?: string): ModelSelection => ({
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-opus-5-6",
  ...(value === undefined ? {} : { options: [{ id: "effort", value }] }),
});

describe("autoModelAvailable", () => {
  it("needs the server to say it can pick, so other builds and older servers show nothing", () => {
    expect(autoModelAvailable({ environment: { capabilities: { autoModelRouting: true } } })).toBe(
      true,
    );
    expect(autoModelAvailable({ environment: { capabilities: {} } })).toBe(false);
    expect(autoModelAvailable(null)).toBe(false);
  });
});

describe("autoModelListed", () => {
  const listed = (search: string, inFavorites = false, starred = false) =>
    autoModelListed({ search, inFavorites, starred });

  it("stays out of the lists until it is starred, and then shows only in Favorites", () => {
    expect(listed("")).toBe(false);
    expect(listed("  ", true)).toBe(false);
    expect(listed("", false, true)).toBe(false);
    expect(listed("", true, true)).toBe(true);
  });
  it.each(["auto", "Auto", "au"])("is found by %j", (query) => {
    expect(listed(query)).toBe(true);
  });
  it.each(["opus", "claude auto", "autopilot"])("is not found by %j", (query) => {
    expect(listed(query, true, true)).toBe(false);
  });
});

describe("draftUsesAutoModel", () => {
  const base = {
    available: true,
    draft: undefined,
    lastUsed: true,
    providers: [provider("claudeAgent")],
    harnessDefaults: null,
  };

  it("starts a new chat on Auto only when Auto was last used", () => {
    expect(draftUsesAutoModel(base)).toBe(true);
    expect(draftUsesAutoModel({ ...base, lastUsed: false })).toBe(false);
  });

  it("keeps the draft's own choice over what was last used", () => {
    expect(draftUsesAutoModel({ ...base, draft: false })).toBe(false);
    expect(draftUsesAutoModel({ ...base, draft: true, lastUsed: false })).toBe(true);
  });

  it("falls back to the draft's model on a computer that cannot pick", () => {
    expect(draftUsesAutoModel({ ...base, available: false, draft: true })).toBe(false);
  });

  it("yields to a default harness set in Settings, as a last used model does", () => {
    const harnessDefaults = { defaultHarness: ProviderInstanceId.make("claudeAgent") };
    expect(draftUsesAutoModel({ ...base, harnessDefaults })).toBe(false);
    expect(draftUsesAutoModel({ ...base, harnessDefaults, draft: true })).toBe(true);
    // One that cannot start a chat does not decide new chats either.
    expect(
      draftUsesAutoModel({
        ...base,
        harnessDefaults,
        providers: [provider("claudeAgent", { installed: false })],
      }),
    ).toBe(true);
  });
});

describe("autoModelNote", () => {
  const providers = [provider("claudeAgent")];
  const note = (over: Partial<ThreadAutoModel> = {}, on = providers) =>
    autoModelNote({ picked: true, modelSelection: selection("high"), ...over }, on);

  it("says what Auto picked and for which kind of work", () => {
    expect(note({ modelSelection: selection("xhigh"), work: "design work" })).toBe(
      "Auto picked Opus 5.6 · Extra high for design work",
    );
    // An older record has no kind of work, and a model may have no effort.
    expect(note()).toBe("Auto picked Opus 5.6 · High");
    expect(note({ modelSelection: selection() })).toBe("Auto picked Opus 5.6");
  });

  it("says when Auto could not choose", () => {
    expect(note({ picked: false })).toBe("Auto used your usual model");
  });

  it("still reads after the account or model has gone", () => {
    expect(note({ modelSelection: selection("xhigh") }, [])).toBe(
      "Auto picked Opus 5.6 · Extra high",
    );
    const onGateway = { ...selection(), model: "openrouter/anthropic/claude-opus-5.6" };
    expect(note({ modelSelection: onGateway }, [])).toBe("Auto picked Opus 5.6");
  });
});

describe("autoModelReason", () => {
  const reason = (because: string | undefined, picked = true) =>
    autoModelReason({ picked, modelSelection: selection(), ...(because && { because }) });

  it("explains only what it knows", () => {
    expect(reason("preference")).toBe("It's preferred for this kind of work");
    expect(reason("room")).toBe("Its plan has room left");
    expect(reason("a reason from a newer server")).toBeNull();
    expect(reason(undefined)).toBeNull();
    expect(reason("preference", false)).toBeNull();
  });
});

describe("autoModelSubagentNote", () => {
  it("says why without naming the model again", () => {
    const pick: ThreadAutoModel = { picked: true, modelSelection: selection() };
    expect(autoModelSubagentNote({ ...pick, work: "research", because: "results" })).toBe(
      "Auto picked it for research. It does well at this kind of work",
    );
    expect(autoModelSubagentNote(pick)).toBe("Auto picked its model");
  });
});

describe("autoModelReportLine", () => {
  it("says nothing until there are enough picks to say something", () => {
    expect(autoModelReportLine(null)).toBeNull();
    expect(autoModelReportLine({ picks: 9, kept: 2, mostChanged: ["coding"] })).toBeNull();
  });
  it("counts what was kept and names the work that was changed most", () => {
    expect(
      autoModelReportLine({ picks: 24, kept: 20, mostChanged: ["design work", "coding"] }),
    ).toBe("24 picks this month, 20 kept. You change it most for design work and coding.");
    expect(autoModelReportLine({ picks: 10, kept: 10, mostChanged: [] })).toBe(
      "10 picks this month, all kept.",
    );
  });
});

describe("autoModelMenu", () => {
  const route = (model: string, instanceId = "claudeAgent") => ({
    instanceId: ProviderInstanceId.make(instanceId),
    model,
  });
  const claude = provider("claudeAgent");
  const opus = claude.models[0]!;
  const providers = [
    {
      ...claude,
      models: [opus, { ...opus, slug: "claude-sonnet-5-6", name: "Claude Sonnet 5.6" }],
    },
  ];
  const light: ThreadAutoModel = {
    picked: true,
    modelSelection: { ...route("claude-sonnet-5-6"), options: [{ id: "effort", value: "high" }] },
    work: "quick questions",
    because: "room",
    light: true,
    runnerUps: [route("gpt-6-luna", "codex"), route("gemini-4-flash", "antigravity")],
  };
  const menu = (model: string, over: Partial<ThreadAutoModel> = {}) =>
    autoModelMenu({ autoModel: { ...light, ...over }, model, providers })!;

  it("is only for a chat that started on Auto", () => {
    expect(autoModelMenu({ autoModel: undefined, model: "claude-opus-5-6", providers })).toBeNull();
  });

  it("offers the runner-ups while the chat runs the pick, on whichever account", () => {
    expect(menu("claude-sonnet-5-6")).toEqual({
      line: "Auto picked Sonnet 5.6 · High for quick questions",
      reason: "Its plan has room left",
      onPick: true,
      grown: false,
      routes: light.runnerUps,
    });
  });

  it("offers the pick itself after a manual switch, so there is a way back", () => {
    const switched = menu("gpt-6-luna");
    expect(switched).toMatchObject({
      onPick: false,
      line: "Auto picked Sonnet 5.6 · High for quick questions",
    });
    expect(switched.routes).toEqual([
      route("claude-sonnet-5-6"),
      route("gemini-4-flash", "antigravity"),
    ]);
  });

  it("offers the stronger model once a chat has outgrown its light pick", () => {
    const outgrown = route("claude-opus-5-6");
    const offered = menu("claude-sonnet-5-6", { outgrown });
    expect(offered).toMatchObject({
      grown: true,
      line: "This has grown: Opus 5.6 would suit it better",
      reason: null,
    });
    expect(offered.routes[0]).toEqual(outgrown);
    // Seen: the usual line returns and the model stays on offer, with nothing pointing at it.
    const seen = menu("claude-sonnet-5-6", { outgrown: { ...outgrown, seen: true } });
    expect(seen).toMatchObject({
      grown: false,
      line: "Auto picked Sonnet 5.6 · High for quick questions",
    });
    expect(seen.routes[0]).toEqual(outgrown);
    // Already switched, or a model this computer no longer lists: nothing to offer.
    expect(menu("claude-opus-5-6", { outgrown }).grown).toBe(false);
    expect(menu("claude-sonnet-5-6", { outgrown: route("claude-gone") }).grown).toBe(false);
  });

  it("says so when Auto fell back", () => {
    expect(
      menu("claude-sonnet-5-6", { picked: false, work: undefined, runnerUps: undefined }),
    ).toEqual({
      line: "Auto used your usual model",
      reason: null,
      onPick: true,
      grown: false,
      routes: [],
    });
  });
});
