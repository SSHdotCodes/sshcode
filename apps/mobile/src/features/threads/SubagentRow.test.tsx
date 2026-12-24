// @vitest-environment jsdom

import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  viewProps: [] as Array<Record<string, unknown>>,
  connectionState: undefined as string | undefined,
}));

vi.mock("react-native", () => ({
  Pressable: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  View: (props: { children?: ReactNode } & Record<string, unknown>) => {
    const { children, ...rest } = props;
    harness.viewProps.push(rest);
    return <div>{children}</div>;
  },
}));
vi.mock("../../components/AppText", () => ({ AppText: "span" }));
vi.mock("../../components/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("expo-image", () => ({
  Image: ({ source }: { source: { uri: string } }) => <img alt="" src={source.uri} />,
}));
vi.mock("react-native-svg", () => ({ Svg: () => null, Path: () => null }));
vi.mock("../../lib/providerClients", () => ({ getProviderClient: () => null }));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeAppearance: "dark" }),
}));
vi.mock("../../state/entities", () => ({
  useEnvironmentServerConfig: () => undefined,
  useThreadShell: () => null,
}));
vi.mock("../../state/presentation", () => ({
  useShownConnectionPhase: () => harness.connectionState ?? undefined,
}));
vi.mock("./LiveProgress", () => ({ LiveProgressCompact: () => null }));
vi.mock("./SubagentSpeedBadge", () => ({ SubagentSpeedBadge: () => null }));
vi.mock("./SubagentStatusDot", () => ({
  SUBAGENT_TONE_TEXT_CLASS: {},
  SubagentStatusDot: () => null,
}));

import { ImageGenerationRow, ResearchRow, SubagentRow } from "./SubagentRow";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

beforeEach(() => {
  harness.viewProps.length = 0;
  harness.connectionState = undefined;
});

function renderRow(input: {
  readonly status: "waiting" | "failed" | "running";
  readonly usageLimitPause?: { readonly resetAt: string; readonly planName: string } | undefined;
  readonly needsYou: boolean;
  readonly progress?: string | undefined;
  readonly result: string | null;
}) {
  const host = document.createElement("div");
  const root: Root = createRoot(host);
  act(() => {
    root.render(
      <SubagentRow
        environmentId={EnvironmentId.make("environment-local")}
        subagent={{
          threadId: ThreadId.make("thread-parent"),
          childThreadId: ThreadId.make("thread-child"),
          model: null,
          driver: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          title: "Package audit",
          prompt: "Audit the package",
          status: input.status,
          usageLimitPause: input.usageLimitPause,
          progress: input.progress,
          result: input.result,
        }}
        needsYou={input.needsYou}
        elapsed={<span>0:07</span>}
      />,
    );
  });
  return { host, root };
}

it("shows a paused plan and local reset time without a timer or needs-you label", () => {
  const { host, root } = renderRow({
    status: "running",
    needsYou: true,
    result: null,
    usageLimitPause: { resetAt: new Date(2026, 11, 20, 3, 5).toISOString(), planName: "Pro" },
  });
  try {
    expect(host.textContent?.replace(/\s/gu, " ")).toContain(
      "Paused · Pro limit · resumes 3:05 AM",
    );
    expect(host.textContent).not.toContain("0:07");
    expect(host.textContent).not.toContain("Needs you");
  } finally {
    act(() => root.unmount());
  }
});

describe("SubagentRow accessibility", () => {
  it.each([
    {
      name: "question",
      status: "waiting",
      needsYou: true,
      progress: "Which migration should ship?",
      result: null,
      label: "Package audit, Needs you, Which migration should ship?",
    },
    {
      name: "failure",
      status: "failed",
      needsYou: false,
      progress: undefined,
      result: "The package audit failed",
      label: "Package audit, Failed, The package audit failed",
    },
  ] as const)("gives a kept $name card a stable action label", (scenario) => {
    const { host, root } = renderRow(scenario);
    try {
      const props = harness.viewProps.find(
        (candidate) => typeof candidate.accessibilityLabel === "string",
      );
      expect(props?.accessibilityLabel).toBe(scenario.label);
      expect(
        harness.viewProps.filter((candidate) => candidate.accessibilityLiveRegion !== undefined),
      ).toHaveLength(0);
      expect(host.textContent).toContain("0:07");
    } finally {
      act(() => root.unmount());
    }
  });
});

it("keeps the research status and updates the maker when a local route changes models", () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const render = (model: string) =>
    act(() => {
      root.render(
        <ResearchRow
          environmentId={EnvironmentId.make("local")}
          subagent={{
            driver: ProviderDriverKind.make("acpRegistry"),
            providerInstanceId: ProviderInstanceId.make("workstation_hermes"),
            model,
          }}
          title="Workstation Nano Hunt"
          status="running"
          pages={0}
          elapsed="1m"
          canOpenThread
        />,
      );
    });
  try {
    render("custom:workstation:mistral-5-nano-preview");
    expect(host.textContent).toContain("Researching…");
    expect(host.querySelector("img")?.src).toMatch(/\/mistral-vibe\.svg$/);
    render("custom:workstation:qwen4-35b");
    expect(host.textContent).toContain("Researching…");
    expect(host.querySelector("img")?.src).toMatch(/\/qwen-code\.svg$/);
  } finally {
    act(() => root.unmount());
  }
});

it("shows disconnection and hides the elapsed timer for active research and image rows", () => {
  harness.connectionState = "offline";
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    act(() => {
      root.render(
        <ResearchRow
          environmentId={EnvironmentId.make("local")}
          subagent={{
            driver: ProviderDriverKind.make("acpRegistry"),
            providerInstanceId: ProviderInstanceId.make("tower_hermes"),
            model: "custom:tower:qwen4-35b",
          }}
          title="Tower Nano Hunt"
          status="running"
          pages={0}
          elapsed={<span>0:42</span>}
          canOpenThread
        />,
      );
    });
    expect(host.textContent).toContain("Offline");
    expect(host.textContent).not.toContain("Researching…");
    expect(host.textContent).not.toContain("0:42");

    act(() => {
      root.render(
        <ImageGenerationRow
          environmentId={EnvironmentId.make("local")}
          subagent={{
            driver: ProviderDriverKind.make("acpRegistry"),
            providerInstanceId: ProviderInstanceId.make("image"),
            model: null,
          }}
          title="Hero image"
          status="running"
          imageCount={0}
          elapsed={<span>0:19</span>}
          canOpenThread={false}
        />,
      );
    });
    expect(host.textContent).toContain("Offline");
    expect(host.textContent).not.toContain("Generating image…");
    expect(host.textContent).not.toContain("0:19");
  } finally {
    act(() => root.unmount());
  }
});
