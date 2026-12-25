import {
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2TurnItem,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  forkPresentation,
  handoffBriefPatch,
  handoffBriefWriter,
  handoffModelLabel,
  handoffSummary,
  interruptMarkerPresentation,
  modelSwitchLabel,
  noticeIsDivider,
  runStops,
} from "./chatDividers.ts";

const claude = ProviderInstanceId.make("claudeAgent");
const codex = ProviderInstanceId.make("codex_personal");
const providers = [
  {
    instanceId: claude,
    driver: "claudeAgent",
    displayName: "Claude",
    models: [
      { slug: "opus", name: "Claude Opus 5.5", shortName: "Opus 5.5" },
      { slug: "haiku", name: "Claude Haiku 5.5", shortName: "Haiku 5.5" },
    ],
  },
  { instanceId: codex, driver: "codex", displayName: "Codex", models: [] },
] as unknown as ReadonlyArray<ServerProvider>;

describe("handoff brief writer", () => {
  const leaving = { instanceId: claude, model: "opus" };

  it("is the model being left until another writer is chosen", () => {
    const settings = { handoffBriefEnabled: true, handoffBriefModelSelection: null };
    expect(handoffBriefWriter(settings, leaving, providers)).toEqual({
      choice: "leaving",
      label: "brief by Opus 5.5",
      choices: [
        { id: "leaving", label: "Written by Opus 5.5" },
        { id: "off", label: "No brief, history only" },
      ],
    });
  });

  it("keeps the chosen writer on offer while briefs are off", () => {
    const settings = {
      handoffBriefEnabled: true,
      handoffBriefModelSelection: { instanceId: claude, model: "haiku" },
    };
    expect(handoffBriefWriter(settings, leaving, providers).label).toBe("brief by Haiku 5.5");
    const off = handoffBriefWriter(
      { ...settings, ...handoffBriefPatch("off") },
      leaving,
      providers,
    );
    expect([off.choice, off.label]).toEqual(["off", "no brief"]);
    expect(off.choices.map((choice) => choice.id)).toEqual(["leaving", "chosen", "off"]);
    expect({ ...settings, ...handoffBriefPatch("leaving") }.handoffBriefModelSelection).toBeNull();
  });
});

describe("interrupt marker", () => {
  it("shows a Stop as a quiet Stopped and keeps red for other interruptions", () => {
    expect(interruptMarkerPresentation("Interrupt requested")).toEqual({
      label: "Stopped",
      detail: null,
      tone: "neutral",
    });
    expect(interruptMarkerPresentation("Continued with another comparison chat.")).toEqual({
      label: "Stopped",
      detail: "Continued with another comparison chat.",
      tone: "neutral",
    });
    expect(interruptMarkerPresentation(undefined)).toEqual({
      label: "Run interrupted",
      detail: null,
      tone: "danger",
    });
    expect(interruptMarkerPresentation("Moving to Max 2", true)).toEqual({
      label: "Switching account",
      detail: "Moving to Max 2",
      tone: "neutral",
    });
  });

  it("goes by the run's last request, and only by its own run", () => {
    const request = (runId: string | null, message: string, forAccountMove?: true) =>
      ({
        type: "run_interrupt_request",
        runId: runId === null ? null : RunId.make(runId),
        message,
        forAccountMove,
      }) as OrchestrationV2TurnItem;
    const stops = runStops([
      request("one", "Moving to Max 2", true),
      request("one", "Interrupt requested"),
      request(null, "Interrupt requested"),
    ]);
    expect([...stops]).toEqual([
      [RunId.make("one"), { reason: "Interrupt requested", forAccountMove: false }],
    ]);
  });
});

describe("model names on dividers", () => {
  it("uses the short name, and the id of a model that is gone", () => {
    expect(
      modelSwitchLabel(
        { from: { instanceId: claude, model: "opus" }, to: { instanceId: claude, model: "gone" } },
        providers,
      ),
    ).toBe("Opus 5.5 → gone");
    const same = { instanceId: claude, model: "opus" };
    expect(modelSwitchLabel({ from: same, to: same }, providers)).toBeNull();
  });

  it("names the account when an old handoff recorded no model", () => {
    expect(handoffModelLabel(providers, codex, undefined)).toBe("Codex Personal");
    expect(handoffModelLabel(providers, codex, " ")).toBe("Codex Personal");
    expect(handoffModelLabel(providers, "removed", undefined)).toBe("removed");
  });

  it("reads a handoff in one line", () => {
    const endpoints = {
      from: [{ instanceId: codex, model: "gpt" }, { instanceId: codex }],
      to: { instanceId: claude, model: "opus" },
    };
    expect(handoffSummary(endpoints, providers)).toBe("gpt, Codex Personal → Opus 5.5");
    expect(
      handoffSummary({ from: [], to: endpoints.to }, providers, {
        providerInstanceId: claude,
        model: "haiku",
      }),
    ).toBe("Opus 5.5 with a brief from Haiku 5.5");
  });

  it("tells two accounts with the same model apart", () => {
    const second = ProviderInstanceId.make("claudeAgent_second");
    const both = [
      ...providers,
      { ...providers[0]!, instanceId: second, displayName: "Claude Second" },
    ];
    expect(
      handoffSummary(
        {
          from: [
            { instanceId: claude, model: "haiku" },
            { instanceId: claude, model: "opus" },
          ],
          to: { instanceId: second, model: "opus" },
        },
        both,
      ),
    ).toBe("Haiku 5.5, Opus 5.5 on Claude → Opus 5.5 on Claude Second");
  });
});

it("opens the chat on the other side of a fork", () => {
  const here = ThreadId.make("fork");
  const source = ThreadId.make("source");
  const fork = (from: object) =>
    forkPresentation({ type: "fork", source: from, targetThreadId: here } as Extract<
      OrchestrationV2TurnItem,
      { type: "fork" }
    >);
  expect(fork({ type: "run", threadId: source, runId: "run" })).toMatchObject({
    label: "Forked from conversation",
    threadId: source,
  });
  expect(fork({ type: "node", nodeId: "node" })).toMatchObject({
    label: "Conversation fork",
    threadId: here,
  });
});

it("sets notices about the whole chat apart from the agent's work", () => {
  expect(noticeIsDivider("agent-model:run-1")).toBe(true);
  expect(noticeIsDivider("subagents-moved:run-1")).toBe(true);
  expect(noticeIsDivider("link:peer")).toBe(false);
});
