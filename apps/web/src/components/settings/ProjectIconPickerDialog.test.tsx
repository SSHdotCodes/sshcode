import { act, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("../ui/dialog", () => ({
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) => (open ? children : null),
  DialogPopup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  DialogDescription: ({ children }: { children: ReactNode }) => <p>{children}</p>,
  DialogPanel: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

vi.mock("../ui/scroll-area", () => ({
  ScrollArea: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

vi.mock("../ui/toggle-group", () => ({
  ToggleGroup: ({
    children,
    onValueChange,
  }: {
    children: ReactNode;
    onValueChange?: (next: string[]) => void;
  }) => (
    <div
      data-toggle-group
      onClick={() => undefined}
      data-on-change={String(Boolean(onValueChange))}
    >
      {children}
    </div>
  ),
  Toggle: ({ value, children }: { value: string; children: ReactNode }) => (
    <button type="button" data-toggle-value={value}>
      {children}
    </button>
  ),
}));

import { ProjectIconPickerDialog } from "./ProjectIconPickerDialog";

let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = undefined;
  vi.unstubAllGlobals();
});

function buttonByText(label: string) {
  return renderer!.root.find((node) => node.type === "button" && node.children.join("") === label);
}

describe("ProjectIconPickerDialog", () => {
  it("refuses invalid custom emoji text instead of silently saving the fallback emoji", async () => {
    const onSelect = vi.fn();
    const onOpenChange = vi.fn();
    await act(async () => {
      renderer = create(
        <ProjectIconPickerDialog
          current={{ kind: "emoji", emoji: "💻" }}
          projectName="Alpha"
          open
          onOpenChange={onOpenChange}
          onSelect={onSelect}
        />,
      );
    });

    const input = renderer!.root.findByProps({ "aria-label": "Custom emoji" });
    await act(async () => {
      input.props.onChange({ currentTarget: { value: "not-an-emoji" } });
    });

    const save = buttonByText("Save icon");
    expect(save.props.disabled).toBe(true);
    expect(input.props["aria-invalid"]).toBe(true);
    expect(renderer!.root.findByProps({ role: "alert" }).children.join("")).toContain("emoji");

    await act(async () => {
      save.props.onClick();
    });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("shows an existing custom emoji when reopened and clears it when picking a preset", async () => {
    const onSelect = vi.fn();
    await act(async () => {
      renderer = create(
        <ProjectIconPickerDialog
          current={{ kind: "emoji", emoji: "🦊" }}
          projectName="Alpha"
          open
          onOpenChange={() => undefined}
          onSelect={onSelect}
        />,
      );
    });

    const input = renderer!.root.findByProps({ "aria-label": "Custom emoji" });
    expect(input.props.value).toBe("🦊");

    const rocket = renderer!.root.findByProps({ "aria-label": "Rocket" });
    await act(async () => {
      rocket.props.onClick();
    });
    expect(renderer!.root.findByProps({ "aria-label": "Custom emoji" }).props.value).toBe("");

    await act(async () => {
      buttonByText("Save icon").props.onClick();
    });
    expect(onSelect).toHaveBeenCalledWith({ kind: "emoji", emoji: "🚀" });
  });
});
