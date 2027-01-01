import { act, type ReactElement, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("../ui/dialog", () => ({
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) => (open ? children : null),
  DialogPopup: ({
    render,
    children,
  }: {
    render?: ReactElement<{ children?: ReactNode }>;
    children: ReactNode;
  }) => (render ? { ...render, props: { ...render.props, children } } : <div>{children}</div>),
  DialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  DialogDescription: ({ children }: { children: ReactNode }) => <p>{children}</p>,
  DialogPanel: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

vi.mock("./DiscordNavigation", () => ({
  DiscordServerArt: () => <span data-art />,
}));

import { DiscordServerSettings } from "./DiscordServerSettings";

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

describe("DiscordServerSettings", () => {
  it("clears the invalid emoji error when clicking Use default", async () => {
    await act(async () => {
      renderer = create(
        <DiscordServerSettings tab={null} onClose={vi.fn()} onSave={vi.fn(async () => true)} />,
      );
    });

    const emojiInput = renderer!.root.findByProps({ placeholder: "Choose one emoji" });
    await act(async () => {
      emojiInput.props.onChange({ target: { value: "not-an-emoji" } });
    });
    expect(renderer!.root.findByProps({ role: "alert" }).children.join("")).toBe(
      "Choose a single emoji.",
    );

    await act(async () => {
      buttonByText("Use default").props.onClick();
    });
    expect(renderer!.root.findAllByProps({ role: "alert" })).toHaveLength(0);
  });

  it("resets busy state and shows an error when onSave rejects instead of freezing the dialog", async () => {
    const onClose = vi.fn();
    const onSave = vi.fn(async () => {
      throw new Error("Connection lost");
    });
    await act(async () => {
      renderer = create(
        <DiscordServerSettings tab={null} initialName="Alpha" onClose={onClose} onSave={onSave} />,
      );
    });

    const form = renderer!.root.findByType("form");
    await act(async () => {
      form.props.onSubmit({ preventDefault: vi.fn() });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onClose).not.toHaveBeenCalled();
    expect(buttonByText("Cancel").props.disabled).toBe(false);
    expect(renderer!.root.findByProps({ role: "alert" }).children.join("")).toContain(
      "Couldn’t save this server",
    );
  });

  it("shows a specific error message returned by onSave", async () => {
    const onSave = vi.fn(async () => "A server with that name already exists.");
    await act(async () => {
      renderer = create(
        <DiscordServerSettings tab={null} initialName="Alpha" onClose={vi.fn()} onSave={onSave} />,
      );
    });

    const form = renderer!.root.findByType("form");
    await act(async () => {
      form.props.onSubmit({ preventDefault: vi.fn() });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(renderer!.root.findByProps({ role: "alert" }).children.join("")).toBe(
      "A server with that name already exists.",
    );
  });
});
