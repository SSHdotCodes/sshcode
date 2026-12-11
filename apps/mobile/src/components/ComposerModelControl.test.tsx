// @vitest-environment jsdom
import { ProviderInstanceId, type ModelSelection } from "@t3tools/contracts";
import { isClaudeUltrathinkPrompt } from "@t3tools/shared/model";
import { act, useCallback, useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { ComposerModelControl } from "./ComposerModelControl";
import { useModelListSelection } from "../lib/modelOptions";

vi.mock("react-native", () => ({
  View: (props: { children?: React.ReactNode }) => <span>{props.children}</span>,
  Pressable: (props: {
    accessibilityLabel?: string;
    accessibilityState?: { checked?: boolean };
    className?: string;
    hitSlop?: { top?: number; bottom?: number; left?: number; right?: number };
    children?: React.ReactNode;
    onPress?: () => void;
  }) => (
    <button
      aria-label={props.accessibilityLabel}
      aria-pressed={props.accessibilityState?.checked}
      className={props.className}
      data-hit-slop={props.hitSlop ? JSON.stringify(props.hitSlop) : undefined}
      onClick={props.onPress}
    >
      {props.children}
    </button>
  ),
}));
vi.mock("./ComposerToolbar", () => ({
  ComposerInlineControl: (props: {
    label: string;
    accessibilityLabel: string;
    renderIcon?: (size: number) => React.ReactNode;
    trailingAccessory?: React.ReactNode;
  }) => (
    <button aria-label={props.accessibilityLabel}>
      {props.renderIcon?.(14)}
      {props.label}
      {props.trailingAccessory}
    </button>
  ),
}));
vi.mock("./ControlPillMenu", () => ({ ControlPillMenu: () => null }));
vi.mock("./FastModeBolt", () => ({ FastModeBolt: () => null }));
vi.mock("./EffortGauge", () => ({ EffortGauge: () => null }));

it("updates an open phone's model selector selection and composer label after a Mac pick", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const instanceId = ProviderInstanceId.make("claudeAgent");
  const phoneChoice: ModelSelection = { instanceId, model: "claude-fable-5-2" };
  const macChoice: ModelSelection = {
    instanceId,
    model: "claude-opus-5-5",
    options: [{ id: "effort", value: "high" }],
  };
  let pickerSelection: ModelSelection | null = null;
  const capabilities = {
    optionDescriptors: [
      {
        id: "effort",
        label: "Effort",
        type: "select" as const,
        currentValue: "medium",
        options: [
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
        ],
      },
    ],
  };
  function Probe(props: { selection: ModelSelection; label: string }) {
    // Both the real settings sheet and composer build their picker around this hook.
    const selection = useModelListSelection(props.selection);
    useLayoutEffect(() => {
      pickerSelection = selection;
    }, [selection]);
    return (
      <ComposerModelControl
        capabilities={capabilities}
        selection={props.selection}
        label={props.label}
        onPress={() => {}}
      />
    );
  }
  try {
    act(() => root.render(<Probe selection={phoneChoice} label="Claude Fable 5.2" />));
    expect(pickerSelection).toBe(phoneChoice);
    expect(host.textContent).toContain("Fable 5.2");
    // Update the mounted component, without navigating, remounting, or sending.
    act(() => root.render(<Probe selection={macChoice} label="Claude Opus 5.5" />));
    expect(pickerSelection).toBe(macChoice);
    expect(host.textContent).toBe("Opus 5.5");
    expect(host.querySelector("button")?.getAttribute("aria-label")).toContain(
      "Opus 5.5, Effort: High",
    );
    expect(host.textContent).not.toContain("Fable");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("toggles the ACP composer's speed in place and preserves the selected work mode", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const instanceId = ProviderInstanceId.make("acpRegistry_fixture");
  const capabilities = {
    optionDescriptors: [
      {
        id: "speed",
        label: "Speed",
        type: "select" as const,
        currentValue: "standard",
        options: [
          { id: "standard", label: "Standard" },
          { id: "fast", label: "Ultrafast" },
        ],
      },
      {
        id: "mode",
        label: "Work mode",
        type: "select" as const,
        options: [
          { id: "code", label: "Code" },
          { id: "ask", label: "Ask" },
        ],
      },
    ],
  };
  const selectedWorkMode = { id: "mode", value: "ask" };
  const saved = vi.fn();
  function Probe() {
    const [selection, setSelection] = useState<ModelSelection>({
      instanceId,
      model: "qa-balanced",
      options: [selectedWorkMode],
    });
    return (
      <ComposerModelControl
        capabilities={capabilities}
        selection={selection}
        label="QA Balanced"
        onAcpSpeedChange={(options) => {
          saved(options);
          setSelection({ ...selection, options });
        }}
      />
    );
  }
  try {
    act(() => root.render(<Probe />));
    const toggle = () => host.querySelector<HTMLButtonElement>('button[aria-label="Ultrafast"]')!;
    // Keep the compact 38.5x31.5 pt visual footprint and expand only the hit area past 44 pt.
    expect(toggle().className).toContain("min-h-11");
    expect(toggle().className).toContain("min-w-9");
    const hitSlop = JSON.parse(toggle().getAttribute("data-hit-slop") ?? "{}");
    expect(38.5 + (hitSlop.top ?? 0) + (hitSlop.bottom ?? 0)).toBeGreaterThanOrEqual(44);
    expect(31.5 + (hitSlop.left ?? 0) + (hitSlop.right ?? 0)).toBeGreaterThanOrEqual(44);
    expect(toggle().getAttribute("aria-pressed")).toBe("false");
    act(() => toggle().click());
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
    expect(saved).toHaveBeenLastCalledWith([{ id: "speed", value: "fast" }, selectedWorkMode]);
    act(() => toggle().click());
    expect(toggle().getAttribute("aria-pressed")).toBe("false");
    expect(saved).toHaveBeenLastCalledWith([{ id: "speed", value: "standard" }, selectedWorkMode]);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("skips re-rendering across ordinary composer keystrokes and updates when ultrathink is typed", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const instanceId = ProviderInstanceId.make("claudeAgent");
  const selection: ModelSelection = { instanceId, model: "claude-opus-5-5" };
  const capabilities = {
    optionDescriptors: [
      {
        id: "effort",
        label: "Effort",
        type: "select" as const,
        currentValue: "medium",
        promptInjectedValues: ["ultrathink"],
        options: [
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
          { id: "ultrathink", label: "Ultrathink" },
        ],
      },
    ],
  };
  let inlineControlRenders = 0;
  function CountingIcon() {
    inlineControlRenders += 1;
    return null;
  }
  let setDraft!: (text: string) => void;
  function ComposerHarness() {
    const [draft, setDraftState] = useState("");
    useLayoutEffect(() => {
      setDraft = setDraftState;
    }, []);
    const onPress = useCallback(() => {}, []);
    const renderIcon = useCallback(() => <CountingIcon />, []);
    return (
      <>
        <span data-draft={draft} />
        <ComposerModelControl
          capabilities={capabilities}
          selection={selection}
          label="Claude Opus 5.5"
          prompt={isClaudeUltrathinkPrompt(draft) ? "ultrathink" : undefined}
          renderIcon={renderIcon}
          onPress={onPress}
        />
      </>
    );
  }
  try {
    act(() => root.render(<ComposerHarness />));
    expect(host.querySelector("button")?.getAttribute("aria-label")).toContain("Effort: Medium");
    expect(inlineControlRenders).toBe(1);
    // Simulating 5 keystrokes without ultrathink must not re-render ComposerModelControl.
    for (const next of ["h", "he", "hel", "hell", "hello world"]) {
      act(() => setDraft(next));
    }
    expect(inlineControlRenders).toBe(1);
    // Typing ultrathink updates the effort indicator immediately.
    act(() => setDraft("please ultrathink this"));
    expect(inlineControlRenders).toBe(2);
    expect(host.querySelector("button")?.getAttribute("aria-label")).toContain(
      "Effort: Ultrathink",
    );
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
