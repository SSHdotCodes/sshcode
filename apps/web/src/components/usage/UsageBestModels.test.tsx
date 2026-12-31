import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  pending: true,
  empty: false,
  /** A second computer that has not answered: still being connected to, or out of reach. */
  second: null as null | { phase: string; error: string | null },
  report: "none" as "none" | "pending" | "ready",
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) =>
    atom === "guidance"
      ? {
          pending: state.report === "pending",
          guidance:
            state.report === "ready"
              ? { byWork: [{ model: "test-model", work: "coding", count: 13 }] }
              : {},
        }
      : atom === "presentations"
        ? new Map([
            [
              "env",
              {
                connection: { phase: "connected", error: null },
                serverConfig: {
                  providers: [
                    {
                      instanceId: "codex",
                      driver: "codex",
                      displayName: "Pro",
                      enabled: true,
                      installed: true,
                      status: "ready",
                      auth: { status: "authenticated", label: "ChatGPT Pro 20x Subscription" },
                      models: [],
                    },
                  ],
                },
              },
            ],
            ...(state.second ? [["second", { connection: state.second }] as const] : []),
          ] as Array<[string, object]>)
        : [],
}));
vi.mock("@t3tools/client-runtime/state/model-picks", () => ({
  createModelPickGuidanceAtom: () => (day: string | null) => (day ? "guidance" : null),
}));
vi.mock("../../state/session", () => ({ environmentSession: {} }));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: { presentationsAtom: "presentations" },
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {},
  subagentRankingsEnvironment: { snapshotAtom: () => "rankings" },
}));
vi.mock("../../hooks/useSettings", () => ({
  usePrimarySettings: (select: (s: unknown) => unknown) =>
    select({ usagePlanPrices: {}, defaultModelSelection: null }),
  useUpdatePrimarySettings: () => vi.fn(),
}));
vi.mock("./useBenchmarkTable", () => ({
  useBenchmarkTable: () => ({
    asOf: "2026-11-17",
    metrics: {},
    models:
      state.report === "none"
        ? []
        : [{ id: "test-model", label: "Test model", scores: { index: 80 } }],
  }),
}));
vi.mock("./UsageDither", () => ({ UsageDither: () => null }));
vi.mock("../chat/ProviderInstanceIcon", () => ({ ProviderInstanceIcon: () => null }));
vi.mock("../ui/popover", () => ({ Popover: "div", PopoverPopup: "div", PopoverTrigger: "div" }));
vi.mock("../../state/usage", () => ({
  useUsage: () => ({
    shown: {},
    selectedEnvironments: [
      {
        environmentId: "env",
        label: "Env",
        isConnected: true,
        isPending: state.pending,
        error: null,
        summary: {
          contractVersion: 6,
          readAt: "2026-11-17T16:00:00Z",
          timeZone: "America/New_York",
          sinceDay: "2026-10-19",
          untilDay: "2026-11-17",
          buckets: state.empty
            ? []
            : [
                {
                  day: "2026-11-17",
                  provider: "codex",
                  model: "test-model",
                  sourcePath: "/shared",
                  totals: {
                    uncachedInputTokens: 1000000,
                    cachedInputTokens: 0,
                    cacheCreationTokens: 0,
                    outputTokens: 1000000,
                    reasoningTokens: 0,
                  },
                  costUsd: 0.32,
                  cacheSavingsUsd: 0,
                  costSource: "modelPriced",
                  records: 1,
                  unpricedRecords: 0,
                  sessions: 1,
                },
              ],
          sources: [
            {
              instanceId: "codex",
              fingerprint: {
                hostId: "host",
                provider: "codex",
                resolvedHomePath: "/shared",
                volumeId: "vol",
              },
              status: "ok",
              scannedFiles: 1,
              skippedFiles: 0,
              malformedRecords: 0,
              distinctSessions: 1,
              message: null,
              ...(state.pending ? { refreshing: true } : {}),
            },
          ],
          pricing: { status: "fresh", source: "test", fetchedAt: null, knownModels: 1 },
          scanDurationMs: 1,
        },
      },
      ...(state.second
        ? [
            {
              environmentId: "second",
              label: "Second",
              isConnected: false,
              isPending: true,
              error: null,
              summary: null,
            },
          ]
        : []),
    ],
  }),
}));

import { UsageBestModels } from "./UsageBestModels";
let renderer: ReactTestRenderer | undefined;
function renderedText(node: ReturnType<ReactTestRenderer["toJSON"]>): string {
  if (node === null) return "";
  if (Array.isArray(node)) return node.map(renderedText).join("");
  return (node.children ?? [])
    .map((child) => (typeof child === "string" ? child : renderedText(child)))
    .join("");
}

afterEach(async () => {
  await act(() => renderer?.unmount());
  state.empty = false;
  state.report = "none";
  state.second = null;
});

it("does not wait for a computer it can't reach", async () => {
  const element = () => (
    <UsageBestModels
      selectedEnvironmentIds={null}
      hiddenProviders={new Set()}
      now={Date.parse("2026-11-17T16:00:00Z")}
    />
  );
  state.pending = false;
  state.second = { phase: "connecting", error: null };
  await act(() => {
    renderer = create(element());
  });
  expect(renderedText(renderer!.toJSON())).toContain("Updating usage");
  state.second = { phase: "reconnecting", error: "No route answered." };
  await act(() => {
    renderer!.update(element());
  });
  expect(renderedText(renderer!.toJSON())).toContain("of work at API prices");
  expect(renderedText(renderer!.toJSON())).not.toContain("Updating usage");
});

it("withholds partial plan totals and model prices until its own evidence window finishes", async () => {
  const element = () => (
    <UsageBestModels
      selectedEnvironmentIds={null}
      hiddenProviders={new Set()}
      now={Date.parse("2026-11-17T16:00:00Z")}
    />
  );
  state.pending = true;
  await act(() => {
    renderer = create(element());
  });
  expect(renderedText(renderer!.toJSON())).not.toContain("of work at API prices");
  expect(renderedText(renderer!.toJSON())).not.toContain("$");
  expect(renderedText(renderer!.toJSON())).toContain("Updating usage");
  state.pending = false;
  await act(() => {
    renderer!.update(element());
  });
  expect(renderedText(renderer!.toJSON())).toContain("of work at API prices");
  expect(renderedText(renderer!.toJSON())).not.toContain("Updating usage");
});

it("keeps the heading and evidence note when no picks are available", async () => {
  state.pending = false;
  state.empty = true;
  await act(() => {
    renderer = create(
      <UsageBestModels
        selectedEnvironmentIds={null}
        hiddenProviders={new Set()}
        now={Date.parse("2026-11-17T16:00:00Z")}
      />,
    );
  });
  expect(renderedText(renderer!.toJSON())).toContain("Best models for you");
  expect(renderedText(renderer!.toJSON())).toContain("Not enough evidence yet");
  expect(renderedText(renderer!.toJSON())).not.toContain("subagents");
  expect(renderer!.root.findAllByType("article")).toHaveLength(0);
});

it("does not flash an unfiltered winner while Auto is answering and then shows the work it chose", async () => {
  state.pending = false;
  state.report = "pending";
  const element = () => (
    <UsageBestModels
      selectedEnvironmentIds={null}
      hiddenProviders={new Set()}
      now={Date.parse("2026-11-17T16:00:00Z")}
    />
  );
  await act(() => {
    renderer = create(element());
  });
  expect(renderedText(renderer!.toJSON())).not.toContain("Test model");
  state.report = "ready";
  await act(() => {
    renderer!.update(element());
  });
  const text = renderedText(renderer!.toJSON());
  expect(text).toContain("Auto chose it 13 times for coding");
  expect(text).toContain("train on your content");
  expect(text).toContain("80%");
});
