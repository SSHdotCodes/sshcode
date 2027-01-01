// @vitest-environment jsdom
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Activity, act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { useRightPanelStore } from "../../rightPanelStore";
import { Dialog, DialogPopup } from "../ui/dialog";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { PopoverCreateHandle } from "../ui/popover";
import { KeptChatPane } from "./KeptChatPane";
import { SplitChatPaneContext } from "./SplitChatPaneContext";
import { ThreadDetailsCard } from "./ThreadDetailsCard";

const canvas = vi.hoisted(() => ({
  container: { width: 1600, height: 900 },
  lane: { padding: 48, minChatWidth: 640 },
  layout: { frame: null, overlapsDetailsCard: false },
  detailsCardTopInset: 0,
  reportDetailsCard: vi.fn(),
}));
vi.mock("./ChatCanvasContext", () => ({ useChatCanvas: () => canvas }));
vi.mock("../ui/scroll-area", () => ({
  ScrollArea: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

const threadRef = { environmentId: EnvironmentId.make("mac"), threadId: ThreadId.make("draft") };
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useRightPanelStore.setState({ byThreadKey: {}, threadPanelVisibilityByThreadKey: {} });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function renderCard(defaultInlineOpen: boolean) {
  await act(async () =>
    root.render(
      <ThreadDetailsCard
        threadRef={threadRef}
        anchor={{ current: null }}
        handle={PopoverCreateHandle()}
        onPresentationChange={() => {}}
        defaultInlineOpen={defaultInlineOpen}
      >
        {() => <p>Project scripts</p>}
      </ThreadDetailsCard>,
    ),
  );
}

it("keeps draft details off the canvas until opened and lets them close again", async () => {
  await renderCard(false);
  expect(container.querySelector('aside[aria-label="Thread details"]')).toBeNull();
  await act(async () =>
    useRightPanelStore.getState().setThreadPanelOpen(threadRef, "inline", true),
  );
  expect(container.querySelector("aside")?.textContent).toBe("Project scripts");
  await act(async () =>
    useRightPanelStore.getState().setThreadPanelOpen(threadRef, "inline", false),
  );
  expect(container.querySelector("aside")).toBeNull();
});

it("preserves the default and remembered visibility for existing chats", async () => {
  await renderCard(true);
  expect(container.querySelector("aside")?.textContent).toBe("Project scripts");
  await act(async () =>
    useRightPanelStore.getState().setThreadPanelOpen(threadRef, "inline", false),
  );
  await renderCard(true);
  expect(container.querySelector("aside")).toBeNull();
});

it("keeps its space on the canvas while an Activity hides it, and gives it back on unmount", async () => {
  const card = (
    <ThreadDetailsCard
      threadRef={threadRef}
      anchor={{ current: null }}
      handle={PopoverCreateHandle()}
      onPresentationChange={() => {}}
      defaultInlineOpen
    >
      {() => <p>Project scripts</p>}
    </ThreadDetailsCard>
  );
  await act(async () => root.render(<Activity mode="visible">{card}</Activity>));
  canvas.reportDetailsCard.mockClear();

  await act(async () => root.render(<Activity mode="hidden">{card}</Activity>));
  expect(canvas.reportDetailsCard).not.toHaveBeenCalled();

  await act(async () => root.render(null));
  expect(canvas.reportDetailsCard).toHaveBeenLastCalledWith(null);
});

it("uses popover presentation instead of inline cards whenever split view is shown", async () => {
  const presentations: string[] = [];
  await act(async () =>
    root.render(
      <SplitChatPaneContext value={{ focused: true, splitShown: true, dock: null, controls: null }}>
        <ThreadDetailsCard
          threadRef={threadRef}
          anchor={{ current: null }}
          handle={PopoverCreateHandle()}
          onPresentationChange={(mode) => presentations.push(mode)}
          defaultInlineOpen
        >
          {() => <p>Project scripts</p>}
        </ThreadDetailsCard>
      </SplitChatPaneContext>,
    ),
  );
  expect(presentations.at(-1)).toBe("popover");
  expect(container.querySelector("aside")).toBeNull();
});

it("keeps a card the user opened while narrow open once it fits beside chat again", async () => {
  const wide = canvas.container;
  // The user closed the inline card, the canvas narrowed, and they opened the popover.
  useRightPanelStore.getState().setThreadPanelOpen(threadRef, "inline", false);
  canvas.container = { width: 1000, height: 900 };
  try {
    await renderCard(true);
    expect(container.querySelector("aside")).toBeNull();
    await act(async () =>
      useRightPanelStore.getState().setThreadPanelOpen(threadRef, "popover", true),
    );

    canvas.container = wide;
    await renderCard(true);
    expect(container.querySelector("aside")?.textContent).toBe("Project scripts");
    const visibility = useRightPanelStore.getState().threadPanelVisibilityByThreadKey["mac:draft"];
    expect(visibility).toEqual({ inlineOpen: true, popoverOpen: false });
  } finally {
    canvas.container = wide;
  }
});

it("leaves a closed card closed across a narrow canvas and back", async () => {
  const wide = canvas.container;
  useRightPanelStore.getState().setThreadPanelOpen(threadRef, "inline", false);
  canvas.container = { width: 1000, height: 900 };
  try {
    await renderCard(true);
    canvas.container = wide;
    await renderCard(true);
    expect(container.querySelector("aside")).toBeNull();
  } finally {
    canvas.container = wide;
  }
});

it("takes a kept chat's popover card off the chat that is now on screen", async () => {
  const wide = canvas.container;
  canvas.container = { width: 1000, height: 900 };
  useRightPanelStore.getState().setThreadPanelOpen(threadRef, "popover", true);
  const handle = PopoverCreateHandle();
  const pane = (hidden: boolean) => (
    <KeptChatPane hidden={hidden}>
      <ThreadDetailsCard
        threadRef={threadRef}
        anchor={{ current: null }}
        handle={handle}
        onPresentationChange={() => {}}
      >
        {() => <p>Project scripts</p>}
      </ThreadDetailsCard>
    </KeptChatPane>
  );
  const card = () => document.querySelector('[data-thread-details-panel="popover"]');
  try {
    await act(async () => root.render(pane(false)));
    expect(card()).not.toBeNull();
    await act(async () => root.render(pane(true)));
    expect(card()).toBeNull();
    await act(async () => root.render(pane(false)));
    expect(card()).not.toBeNull();
  } finally {
    canvas.container = wide;
  }
});

it("builds details once when opened and updates them when their data changes", async () => {
  const handle = PopoverCreateHandle();
  const details = vi.fn((density: string) => <p>{density} · Build</p>);
  const show = (render: (density: string) => ReactNode) =>
    act(async () =>
      root.render(
        <ThreadDetailsCard
          threadRef={threadRef}
          anchor={{ current: null }}
          handle={handle}
          onPresentationChange={() => {}}
          defaultInlineOpen={false}
        >
          {render}
        </ThreadDetailsCard>,
      ),
    );
  await show(details);
  expect.soft(details).not.toHaveBeenCalled();
  await act(async () =>
    useRightPanelStore.getState().setThreadPanelOpen(threadRef, "inline", true),
  );
  expect(container.querySelector("aside")?.textContent).toBe("full · Build");
  await show(details);
  expect(details).toHaveBeenCalledTimes(1);

  await show((density) => <p>{density} · Test</p>);
  expect(container.querySelector("aside")?.textContent).toBe("full · Test");
});

function renderGitActions() {
  const handle = PopoverCreateHandle();
  const render = (step: "menu" | "commit" | "done") =>
    act(async () =>
      root.render(
        <ThreadDetailsCard
          threadRef={threadRef}
          anchor={{ current: container }}
          handle={handle}
          onPresentationChange={() => {}}
        >
          {() => (
            <>
              <Menu open={step === "menu"}>
                <MenuTrigger>Git actions</MenuTrigger>
                <MenuPopup>
                  <MenuItem>Commit</MenuItem>
                </MenuPopup>
              </Menu>
              <Dialog open={step === "commit"}>
                <DialogPopup aria-label="Commit">
                  <textarea aria-label="Commit message" />
                </DialogPopup>
              </Dialog>
            </>
          )}
        </ThreadDetailsCard>,
      ),
    );
  return render;
}

it.each(["inline", "popover"])(
  "keeps a dialog opened from %s details through a resize",
  async (from) => {
    const wide = canvas.container;
    const narrow = { width: 960, height: 600 };
    const render = renderGitActions();
    try {
      if (from === "popover") {
        canvas.container = narrow;
        useRightPanelStore.getState().setThreadPanelOpen(threadRef, "popover", true);
      }
      await render("commit");
      const message = document.querySelector("textarea")!;
      message.value = "Keep the review open";
      await act(async () => message.focus());
      message.setSelectionRange(9, 15, "backward");
      canvas.container = from === "inline" ? narrow : wide;
      await render("commit");
      expect(document.activeElement === message).toBe(true);
      expect(message.value.slice(message.selectionStart, message.selectionEnd)).toBe("review");
      expect(message.selectionDirection).toBe("backward");
      await render("done");
      expect(document.querySelector("textarea")).toBeNull();
      expect(Boolean(container.querySelector("aside"))).toBe(from === "popover");
    } finally {
      canvas.container = wide;
    }
  },
);

it("lets the menu hand off to a dialog after the card no longer fits", async () => {
  const wide = canvas.container;
  const render = renderGitActions();
  try {
    await render("menu");
    canvas.container = { width: 980, height: 560 };
    await render("menu");
    expect(document.querySelector('[role="menu"]')?.textContent).toBe("Commit");
    await render("commit");
    expect(document.querySelector("textarea")).not.toBeNull();
    await render("done");
    expect(container.querySelector("aside")).toBeNull();
  } finally {
    canvas.container = wide;
  }
});
