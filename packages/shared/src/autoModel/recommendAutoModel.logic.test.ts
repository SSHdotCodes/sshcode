import { describe, expect, it } from "vite-plus/test";
import {
  recommendAutoModel,
  type AutoModelCandidate,
  type RecommendAutoModelInput,
} from "./recommendAutoModel.logic.ts";

const selection = (model: string) => ({ instanceId: "provider", model });
const candidate = (model: string, quality: number): AutoModelCandidate => ({
  selection: selection(model),
  label: model,
  quality,
  available: true,
});
const now = 40 * 86400000;
const base: RecommendAutoModelInput = {
  difficulty: { tier: "fast", confidence: 0.85 },
  text: "rename foo to bar",
  attachmentCount: 0,
  currentSelection: selection("current"),
  candidates: [
    candidate("quality", 100),
    candidate("usual-big", 90),
    candidate("speed", 75),
    candidate("cheap", 60),
    candidate("usual-fast", 70),
  ],
  history: [],
  picks: { quality: selection("quality"), speed: selection("speed"), frugal: selection("cheap") },
  now,
};
const chat = (model: string, extra = {}) => ({
  createdBy: "user",
  createdAt: now - 1000,
  modelSelection: selection(model),
  ...extra,
});

describe("recommendAutoModel", () => {
  it("uses the Speed and Quality picks without owner history", () => {
    expect(recommendAutoModel(base)?.selection.model).toBe("speed");
    expect(
      recommendAutoModel({ ...base, difficulty: { tier: "big", confidence: 0.9 } })?.selection
        .model,
    ).toBe("quality");
  });
  it("stays quiet when the current model is already the kind the task needs", () => {
    const hard = {
      ...base,
      difficulty: { tier: "big" as const, confidence: 0.9 },
      history: [chat("usual-big")],
    };
    // On the strongest model: no nudge towards the usual big one.
    expect(recommendAutoModel({ ...hard, currentSelection: selection("quality") })).toBeNull();
    expect(
      recommendAutoModel({ ...hard, currentSelection: selection("speed") })?.selection.model,
    ).toBe("usual-big");
    // A simple task on a fast model needs nothing; on a big one it gets the fast pick.
    expect(recommendAutoModel({ ...base, currentSelection: selection("usual-fast") })).toBeNull();
    expect(
      recommendAutoModel({ ...base, currentSelection: selection("quality") })?.selection.model,
    ).toBe("speed");
  });

  it("counts owner-started chats in the last 30 days in the matching quality band", () => {
    const history = [
      chat("usual-fast"),
      chat("usual-fast"),
      chat("speed"),
      ...Array.from({ length: 4 }, () => chat("cheap", { createdBy: "agent" })),
      ...Array.from({ length: 4 }, () => chat("cheap", { createdAt: now - 31 * 86400000 })),
      chat("usual-big"),
      chat("usual-big"),
      chat("cheap", { createdAt: now + 1 }),
    ];
    expect(recommendAutoModel({ ...base, history })?.selection.model).toBe("usual-fast");
    expect(
      recommendAutoModel({ ...base, history, difficulty: { tier: "big", confidence: 0.9 } })
        ?.selection.model,
    ).toBe("usual-big");
  });
  it("aggregates model choices across efforts and restores that model's usual options", () => {
    const low = { ...selection("usual-fast"), options: [{ id: "reasoningEffort", value: "low" }] };
    const history = [
      chat("speed"),
      chat("speed"),
      chat("usual-fast"),
      chat("usual-fast", { modelSelection: low }),
      chat("usual-fast", { modelSelection: low }),
    ];
    expect(recommendAutoModel({ ...base, history })?.selection).toEqual(low);
  });
  it("carries speed but leaves a projected effort live even if the usual history says otherwise", () => {
    const speed = { id: "fast", value: true };
    const old = {
      ...selection("usual-fast"),
      options: [{ id: "thought_level", value: "xhigh" }, speed],
    };
    const result = recommendAutoModel({
      ...base,
      history: [chat("usual-fast", { modelSelection: old })],
      candidates: base.candidates.map((c) => ({ ...c, defaultEffortId: "thought_level" })),
    });
    expect(result?.selection).toEqual({ ...selection("usual-fast"), options: [speed] });
  });
  it("breaks tied choices by recency", () => {
    expect(
      recommendAutoModel({
        ...base,
        history: [
          chat("speed", { createdAt: now - 2 }),
          chat("usual-fast", { createdAt: now - 1 }),
        ],
      })?.selection.model,
    ).toBe("usual-fast");
  });
  it.each([10, 0])("uses Low cost when Speed has %s percent remaining", (remainingPercent) => {
    expect(
      recommendAutoModel({
        ...base,
        candidates: base.candidates.map((c) =>
          c.selection.model === "speed" ? { ...c, remainingPercent } : c,
        ),
      })?.selection.model,
    ).toBe("cheap");
  });
  it("keeps Speed below 90% used", () => {
    expect(
      recommendAutoModel({
        ...base,
        candidates: base.candidates.map((c) => ({ ...c, remainingPercent: 10.01 })),
      })?.selection.model,
    ).toBe("speed");
  });
  it.each([
    { available: false },
    { disabled: true },
    { legacy: true },
    { superseded: true },
    { remainingPercent: 0 },
  ])("never returns an ineligible favorite or fallback: %j", (flags) => {
    const candidates = base.candidates.map((c) =>
      ["speed", "usual-fast"].includes(c.selection.model) ? { ...c, ...flags } : c,
    );
    const result = recommendAutoModel({ ...base, candidates, history: [chat("usual-fast")] });
    expect(result?.selection.model === "usual-fast" || result?.selection.model === "speed").toBe(
      false,
    );
  });
  it("suppresses low confidence, empty/short drafts, equal models, and missing evidence", () => {
    expect(
      recommendAutoModel({ ...base, difficulty: { tier: "fast", confidence: 0.69 } }),
    ).toBeNull();
    expect(recommendAutoModel({ ...base, text: "  commit  " })).toBeNull();
    expect(recommendAutoModel({ ...base, text: "", attachmentCount: 1 })).not.toBeNull();
    expect(
      recommendAutoModel({
        ...base,
        currentSelection: { ...selection("speed"), options: [{ id: "effort", value: "high" }] },
      }),
    ).toBeNull();
    expect(recommendAutoModel({ ...base, candidates: [] })).toBeNull();
  });
});

it("counts the same model across routes before choosing its usual selection", () => {
  const alternate = { instanceId: "alternate", model: "usual-fast-alias" };
  const candidates = [
    ...base.candidates.map((c) =>
      c.selection.model === "usual-fast" ? { ...c, key: "same-model" } : c,
    ),
    { ...candidate("usual-fast-alias", 70), key: "same-model", selection: alternate },
  ];
  const history = [
    chat("usual-fast"),
    chat("usual-fast"),
    chat("usual-fast", { modelSelection: alternate }),
    chat("usual-fast", { modelSelection: alternate }),
    chat("speed"),
    chat("speed"),
    chat("speed"),
  ];
  const result = recommendAutoModel({ ...base, candidates, history });
  expect(["usual-fast", "usual-fast-alias"]).toContain(result?.selection.model);
});

describe("model preferences for the work at hand", () => {
  const work = {
    ...base,
    text: "Can you redesign this dashboard layout?",
    currentSelection: selection("quality"),
    difficulty: { tier: "big", confidence: 0.9 } as const,
  };
  const choice = (model: string, starts: number, more = {}) => ({
    task: "design" as const,
    instanceId: "provider",
    model,
    starts,
    overrides: 0,
    declined: 0,
    accepts: 0,
    ...more,
  });
  it("can suggest another strong model for design, preserving the owner's effort and leaving a short reason", () => {
    const variant = { ...selection("usual-big"), options: [{ id: "effort", value: "high" }] };
    const input = {
      ...work,
      history: [
        chat("usual-big", { modelSelection: variant }),
        ...Array.from({ length: 20 }, () => chat("quality")),
      ],
      preferences: [choice("usual-big", 4), choice("quality", 1)],
    };
    expect(recommendAutoModel(input)).toMatchObject({
      selection: variant,
      reason: "Your design pick",
    });
    expect(
      recommendAutoModel({ ...input, text: "Check the latency of my database server" }),
    ).toBeNull();
    expect(recommendAutoModel({ ...input, currentSelection: variant })).toBeNull();
    expect(
      recommendAutoModel({ ...input, difficulty: { tier: "big", confidence: 0.69 } }),
    ).toBeNull();
  });
  it("learns deliberate overrides and avoids changing its mind on thin or divided evidence", () => {
    for (const preferences of [
      [choice("usual-big", 2)],
      [choice("usual-big", 3), choice("quality", 2)],
      [choice("usual-big", 1, { overrides: 1 })],
      [choice("usual-big", 4, { declined: 2 }), choice("quality", 2)],
    ]) {
      expect(recommendAutoModel({ ...work, preferences })).toBeNull();
    }
    expect(
      recommendAutoModel({
        ...work,
        preferences: [
          choice("usual-big", 2, { overrides: 2 }),
          choice("quality", 4, { declined: 2 }),
        ],
      })?.selection.model,
    ).toBe("usual-big");
  });
  it("never favors a hidden, exhausted, retiring or unsuitable model, including after a limits change", () => {
    const preferences = [choice("usual-big", 10)];
    for (const flags of [
      { remainingPercent: 0 },
      { remainingPercent: 9 },
      { available: false },
      { disabled: true },
      { legacy: true },
      { superseded: true },
      { quality: 60 },
    ]) {
      const candidates = base.candidates.map((c) =>
        c.selection.model === "usual-big" ? { ...c, ...flags } : c,
      );
      expect(recommendAutoModel({ ...work, candidates, preferences })).toBeNull();
    }
  });
  it("can learn from local titles offline and never counts agents, future dates or old starts", () => {
    const video = { ...work, text: "Create a short video with a film grain effect" };
    const title = "Make a 12 second animation";
    const starts = Array.from({ length: 3 }, () => chat("usual-big", { title }));
    expect(recommendAutoModel({ ...video, history: starts })?.reason).toBe("Your video pick");
    for (const extra of [
      { createdBy: "agent" },
      { createdAt: now + 1000 },
      { createdAt: 1 },
      { createdAt: NaN },
    ]) {
      expect(
        recommendAutoModel({
          ...video,
          history: [...starts.slice(1), chat("usual-big", { title, ...extra })],
        }),
      ).toBeNull();
    }
  });
  it("uses the same-budget shortlist when an exhausted selection is already on the requested tier", () => {
    const candidates = base.candidates.map((c) =>
      c.selection.model === "quality" ? { ...c, remainingPercent: 0 } : c,
    );
    expect(
      recommendAutoModel({ ...work, candidates, history: [chat("usual-big")] })?.selection.model,
    ).toBe("usual-big");
  });
});
