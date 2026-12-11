// @vitest-environment jsdom
import { act, useCallback, useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";
import { ComposerAttachmentButton } from "./ComposerAttachmentButton";

vi.mock("react-native", () => ({
  View: (props: {
    accessible?: boolean;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    children?: React.ReactNode;
  }) => (
    <div
      data-accessible={props.accessible === undefined ? undefined : String(props.accessible)}
      aria-label={props.accessibilityLabel}
      role={props.accessibilityRole}
    >
      {props.children}
    </div>
  ),
  Pressable: (props: {
    accessibilityLabel?: string;
    accessibilityRole?: string;
    disabled?: boolean;
    children?: React.ReactNode;
    onPress?: () => void;
  }) => (
    <button
      type="button"
      aria-label={props.accessibilityLabel}
      role={props.accessibilityRole}
      disabled={props.disabled}
      onClick={props.onPress}
    >
      {props.children}
    </button>
  ),
}));
vi.mock("./useAndroidControlSizing", () => ({
  useAndroidControlSizing: () => ({ scale: 1 }),
}));
vi.mock("./AppSymbol", () => ({ SymbolView: () => null }));
let menuRenderCount = 0;
vi.mock("./ControlPill", () => ({
  ControlPillMenu: (props: {
    accessible?: boolean;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    children?: React.ReactNode;
  }) => {
    menuRenderCount += 1;
    return (
      <div data-menu="true" aria-label={props.accessibilityLabel} role={props.accessibilityRole}>
        {props.children}
      </div>
    );
  },
}));

describe("ComposerAttachmentButton", () => {
  it("exposes a single 'Add attachment' accessibility button when wrapped in ControlPillMenu", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    const root = createRoot(host);
    try {
      act(() =>
        root.render(
          <ComposerAttachmentButton
            supportsFiles
            onPickMedia={async () => {}}
            onPickFiles={async () => {}}
          />,
        ),
      );
      const labelled = host.querySelectorAll('[aria-label="Add attachment"]');
      expect(labelled).toHaveLength(1);
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("exposes one 'Add attachment' button when the menu is not shown", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    const root = createRoot(host);
    try {
      act(() =>
        root.render(
          <ComposerAttachmentButton
            supportsFiles={false}
            onPickMedia={async () => {}}
            onPickFiles={async () => {}}
          />,
        ),
      );
      const labelled = host.querySelectorAll('[aria-label="Add attachment"]');
      expect(labelled).toHaveLength(1);
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("stays mounted while hiding from accessibility when accessibilityHidden is true", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    const root = createRoot(host);
    try {
      act(() =>
        root.render(
          <ComposerAttachmentButton
            accessibilityHidden
            supportsFiles
            onPickMedia={async () => {}}
            onPickFiles={async () => {}}
          />,
        ),
      );
      expect(host.querySelector('[data-menu="true"]')).not.toBeNull();
      expect(host.querySelectorAll('[aria-label="Add attachment"]')).toHaveLength(0);
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("does not re-render its menu when parent typing updates with stable callbacks", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    const root = createRoot(host);
    menuRenderCount = 0;
    let setDraft!: (text: string) => void;
    function Harness() {
      const [draft, setDraftState] = useState("");
      useLayoutEffect(() => {
        setDraft = setDraftState;
      }, []);
      const onPickMedia = useCallback(async () => {}, []);
      const onPickFiles = useCallback(async () => {}, []);
      const onScheduleMessage = useCallback(() => {}, []);
      return (
        <>
          <span data-draft={draft} />
          <ComposerAttachmentButton
            supportsFiles
            onScheduleMessage={onScheduleMessage}
            onPickMedia={onPickMedia}
            onPickFiles={onPickFiles}
          />
        </>
      );
    }
    try {
      act(() => root.render(<Harness />));
      expect(menuRenderCount).toBe(1);
      for (const next of ["a", "ab", "abc", "abcd"]) {
        act(() => setDraft(next));
      }
      expect(menuRenderCount).toBe(1);
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });
});
