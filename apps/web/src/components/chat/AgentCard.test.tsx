// @vitest-environment jsdom
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  buildCardReplyContext,
  validateAndNormalizeCardInput,
  type CardLockedState,
  type CardSpec,
} from "@t3tools/shared/cards";
import { RegistryContext } from "@effect/atom-react";
import { type Atom, AtomRegistry } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const linkedThreads = new Map<string, { id: ThreadId; title: string; deletedAt: null }>();

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, className, to }: { children: ReactNode; className?: string; to: string }) => (
    <a href={to} className={className}>
      {children}
    </a>
  ),
}));

// Needs the connections and settings of the whole app; AgentCard.links.test.tsx draws the real one.
vi.mock("../ChatMarkdown", () => ({
  default: ({ text }: { text: string }) => <p>{text}</p>,
}));

vi.mock("../../state/threads", async () => {
  const { Atom } = await import("effect/reactivity");
  const atom = Atom.make({ queuedRuns: [] as unknown[] }).pipe(Atom.keepAlive);
  return { environmentThreadDetails: { queueWorkflowAtom: () => atom } };
});

const toast = vi.hoisted(() => vi.fn());
vi.mock("../ui/toast", () => ({
  stackedThreadToast: (options: unknown) => options,
  toastManager: { add: toast },
}));

vi.mock("../../state/entities", () => ({
  useLinkedThreadShell: (ref: { threadId: ThreadId } | null) =>
    ref ? (linkedThreads.get(ref.threadId) ?? null) : null,
}));

vi.mock("../../assets/assetUrls", () => ({
  useAssetUrlState: (_envId: unknown, resource: unknown) =>
    resource
      ? { _tag: "Success", url: "blob:test-card-image", expiresAt: Date.now() + 60_000 }
      : { _tag: "Idle" },
}));

import { environmentThreadDetails } from "../../state/threads";
import { AgentCard, AgentCardSkeleton } from "./AgentCard";

const envId = EnvironmentId.make("env-1");
const threadId = ThreadId.make("thread-1");

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  linkedThreads.clear();
  toast.mockClear();
  vi.unstubAllGlobals();
});

function makeCard(raw: Record<string, unknown>): CardSpec {
  const result = validateAndNormalizeCardInput(raw);
  if (!result.ok) throw new Error(result.error);
  return result.card;
}

describe("AgentCard (Mac React)", () => {
  it("renders every block type, links only known chats, and opens the image viewer", () => {
    const knownChat = ThreadId.make("thread-known");
    linkedThreads.set(knownChat, { id: knownChat, title: "Phone build", deletedAt: null });
    const onImageExpand = vi.fn();

    const card = makeCard({
      title: "Overnight summary",
      subtitle: "All systems green",
      tone: "good",
      icon: "bot",
      blocks: [
        { text: "Checked **3 runs** overnight." },
        {
          rows: [
            {
              title: "Phone build",
              detail: "iOS 26.5",
              status: "done",
              chat: knownChat,
              value: "2m 10s",
            },
            { title: "Deleted chat", status: "idle", chat: "thread-missing", value: "—" },
          ],
        },
        {
          stats: [
            { label: "Tests", value: "412", delta: "+12" },
            { label: "Errors", value: "0", delta: "−3" },
          ],
        },
        { progress: { percent: 80, label: "Uploading", eta: "12s left" } },
        {
          chart: {
            kind: "bar",
            series: [{ label: "Throughput", points: [10, 22, 18, 30] }],
            xLabels: ["Q1", "Q2", "Q3", "Q4"],
          },
        },
        { image: { path: "shots/home.png", alt: "Home screenshot" } },
      ],
    });

    act(() => {
      root.render(
        <AgentCard
          itemId="item-1"
          card={card}
          lockedState={{ locked: false }}
          environmentId={envId}
          threadId={threadId}
          workspaceRoot="/workspace"
          resolvedTheme="dark"
          onImageExpand={onImageExpand}
          onReply={vi.fn(async () => undefined)}
        />,
      );
    });

    expect(container.textContent).toContain("Overnight summary");
    expect(container.textContent).toContain("All systems green");
    expect(container.textContent).toContain("412");
    expect(container.textContent).toContain("+12");
    expect(container.textContent).toContain("Uploading");
    expect(container.textContent).toContain("12s left");
    // Known chat renders as an <a> link; unknown chat is static text without a link.
    const links = Array.from(container.querySelectorAll("a"));
    expect(links.some((a) => a.textContent?.includes("Phone build"))).toBe(true);
    expect(links.some((a) => a.textContent?.includes("Deleted chat"))).toBe(false);
    expect(container.textContent).toContain("Deleted chat");

    const imageBtn = container.querySelector('button[aria-label="Open Home screenshot"]');
    expect(imageBtn).toBeTruthy();
    act(() => {
      imageBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onImageExpand).toHaveBeenCalledWith(
      expect.objectContaining({
        index: 0,
        images: [expect.objectContaining({ src: "blob:test-card-image", name: "Home screenshot" })],
      }),
    );
  });

  it("shows every weekday when the chart is wide enough", () => {
    const weekdays = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
    const measure = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        return new DOMRect(0, 0, this.tagName === "SPAN" ? 25 : 300, 16);
      });
    const card = makeCard({
      title: "Weekly activity",
      blocks: [
        {
          chart: {
            kind: "bar",
            series: [{ label: "Runs", points: [1, 2, 3, 4, 5, 6, 7] }],
            xLabels: weekdays,
          },
        },
      ],
    });
    try {
      act(() => {
        root.render(
          <AgentCard
            itemId="weekly-chart"
            card={card}
            lockedState={{ locked: false }}
            environmentId={envId}
            threadId={threadId}
            workspaceRoot="/workspace"
            resolvedTheme="light"
            onImageExpand={vi.fn()}
            onReply={vi.fn()}
          />,
        );
      });
      const visibleDays = Array.from(container.querySelectorAll("span"))
        .filter((element) => getComputedStyle(element).visibility !== "hidden")
        .map((element) => element.textContent)
        .filter((label) => label !== null && weekdays.includes(label));
      expect(visibleDays).toEqual(weekdays);
    } finally {
      measure.mockRestore();
    }
  });

  it("sends action reply with hidden card-reply metadata and locks the card", async () => {
    const onReply = vi.fn(async (_reply: { text: string; context?: unknown }) => undefined);
    const card = makeCard({
      title: "Ready to merge?",
      actions: [
        { label: "Merge now", reply: "Merge the branch now.", style: "primary" },
        { label: "Hold", reply: "Hold off for now.", style: "plain" },
      ],
    });

    act(() => {
      root.render(
        <AgentCard
          itemId="item-action-1"
          card={card}
          lockedState={{ locked: false }}
          environmentId={envId}
          threadId={threadId}
          workspaceRoot="/workspace"
          resolvedTheme="light"
          onImageExpand={vi.fn()}
          onReply={onReply}
        />,
      );
    });

    const buttons = Array.from(container.querySelectorAll("button"));
    const mergeBtn = buttons.find((b) => b.textContent?.includes("Merge now"))!;
    const holdBtn = buttons.find((b) => b.textContent?.includes("Hold"))!;

    await act(async () => {
      mergeBtn.click();
    });

    expect(onReply).toHaveBeenCalledTimes(1);
    expect(onReply).toHaveBeenCalledWith({
      text: "Merge the branch now.",
      context: buildCardReplyContext({
        itemId: "item-action-1",
        kind: "action",
        actionIndex: 0,
        label: "Merge now",
        reply: "Merge the branch now.",
      }),
    });
    expect(holdBtn.disabled).toBe(true);
  });

  it("unlocks a card whose reply failed to send, says why, and keeps it locked once one sends", async () => {
    const onReply = vi
      .fn(async (_reply: { text: string; context?: unknown }) => undefined)
      .mockRejectedValueOnce(new Error("offline"));
    const card = makeCard({
      title: "Ready to merge?",
      actions: [{ label: "Merge now", reply: "Merge the branch now.", style: "primary" }],
    });
    act(() => {
      root.render(
        <AgentCard
          itemId="item-action-2"
          card={card}
          lockedState={{ locked: false }}
          environmentId={envId}
          threadId={threadId}
          workspaceRoot="/workspace"
          resolvedTheme="light"
          onImageExpand={vi.fn()}
          onReply={onReply}
        />,
      );
    });
    const mergeBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Merge now"),
    )!;

    await act(async () => {
      mergeBtn.click();
    });
    expect(onReply).toHaveBeenCalledTimes(1);
    expect(mergeBtn.disabled).toBe(false);
    expect(toast).toHaveBeenCalledExactlyOnceWith({
      type: "error",
      title: "Could not send your answer",
      description: "offline",
    });

    await act(async () => {
      mergeBtn.click();
    });
    expect(onReply).toHaveBeenCalledTimes(2);
    expect(mergeBtn.disabled).toBe(true);
  });

  it("tunes inputs and submits compact '<label>: <value>; ...' reply", async () => {
    const onReply = vi.fn(async (_reply: { text: string; context?: unknown }) => undefined);
    const card = makeCard({
      title: "Tune rollout",
      inputs: [
        {
          id: "env",
          kind: "choice",
          label: "Target",
          options: ["Staging", "Prod"],
          default: "Staging",
        },
        {
          id: "pct",
          kind: "slider",
          label: "Traffic",
          min: 0,
          max: 100,
          step: 25,
          unit: "%",
          default: 25,
        },
        { id: "flag", kind: "toggle", label: "Canary", default: false },
        { id: "note", kind: "text", label: "Note", default: "" },
      ],
      submit: "Apply",
    });

    act(() => {
      root.render(
        <AgentCard
          itemId="item-inputs-1"
          card={card}
          lockedState={{ locked: false }}
          environmentId={envId}
          threadId={threadId}
          workspaceRoot="/workspace"
          resolvedTheme="dark"
          onImageExpand={vi.fn()}
          onReply={onReply}
        />,
      );
    });

    const prodRadio = Array.from(container.querySelectorAll('[role="radio"]')).find((el) =>
      el.textContent?.includes("Prod"),
    ) as HTMLButtonElement;
    const slider = container.querySelector('[role="slider"]') as HTMLElement;
    const input = container.querySelector('input[type="text"]') as HTMLInputElement;
    const applyBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Apply"),
    )!;

    act(() => {
      prodRadio.click();
      slider.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, "Ship it");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });

    await act(async () => {
      applyBtn.click();
    });

    expect(onReply).toHaveBeenCalledTimes(1);
    expect(onReply.mock.calls[0]?.[0]?.text).toBe(
      "Target: Prod; Traffic: 50%; Canary: Off; Note: Ship it",
    );
  });

  it("draws a slider's stops where its handle stands on them, also when the steps miss the end", () => {
    // Bug covered: the stops were spread evenly, so on a scale of 1 to 10 by 2 the handle at 9
    // stood beside its dot.
    const card = makeCard({
      title: "Tune",
      inputs: [{ id: "n", kind: "slider", label: "Retries", min: 1, max: 10, step: 2, default: 9 }],
    });
    act(() =>
      root.render(
        <AgentCard
          itemId="item-slider-stops"
          card={card}
          lockedState={{ locked: false }}
          environmentId={envId}
          threadId={threadId}
          workspaceRoot="/workspace"
          resolvedTheme="light"
          onImageExpand={vi.fn()}
          onReply={vi.fn()}
        />,
      ),
    );
    const marks = Array.from(
      container.querySelectorAll<HTMLElement>('[role="slider"] span[style*="left"]'),
      (mark) => Number.parseFloat(mark.style.left),
    );
    const handle = marks.at(-1);
    // The mark of the default, six stops, the handle.
    expect(marks).toHaveLength(8);
    expect(marks.slice(1, -1).some((stop) => Math.abs(stop - handle!) < 0.01)).toBe(true);
  });

  it("keeps what was typed into its fields when the list drops the card and shows it again", () => {
    const card = makeCard({
      title: "Name the release",
      inputs: [{ id: "name", kind: "text", label: "Name", default: "" }],
    });
    const view = (itemId: string) => (
      <AgentCard
        key={itemId}
        itemId={itemId}
        card={card}
        lockedState={{ locked: false }}
        environmentId={envId}
        threadId={threadId}
        workspaceRoot="/workspace"
        resolvedTheme="dark"
        onImageExpand={vi.fn()}
        onReply={vi.fn(async () => undefined)}
      />
    );
    const field = () => container.querySelector('input[type="text"]') as HTMLInputElement;

    act(() => root.render(view("item-draft-1")));
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(field(), "Winter build");
      field().dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(field().value).toBe("Winter build");

    act(() => root.render(null));
    act(() => root.render(view("item-draft-1")));
    expect(field().value).toBe("Winter build");

    act(() => root.render(view("item-draft-2")));
    expect(field().value).toBe("");
  });

  it("sends all that its text field takes", async () => {
    // Bug covered: the field took any length, and the agent got the first 300 characters.
    const onReply = vi.fn(async (_reply: { text: string; context?: unknown }) => undefined);
    act(() =>
      root.render(
        <AgentCard
          itemId="item-long-text"
          card={makeCard({
            title: "Name the release",
            inputs: [{ id: "name", kind: "text", label: "Name", default: "" }],
          })}
          lockedState={{ locked: false }}
          environmentId={envId}
          threadId={threadId}
          workspaceRoot="/workspace"
          resolvedTheme="dark"
          onImageExpand={vi.fn()}
          onReply={onReply}
        />,
      ),
    );
    const field = container.querySelector('input[type="text"]') as HTMLInputElement;
    const typed = "x".repeat(field.maxLength > 0 ? field.maxLength : 1_000);
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(field, typed);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const send = [...container.querySelectorAll("button")].find((b) => b.textContent === "Send")!;
    await act(async () => send.click());
    expect(onReply.mock.calls[0]?.[0].text).toBe(`Name: ${typed}`);
  });

  it("sends on Return in its text field, but not while a keyboard's word list is open", async () => {
    const onReply = vi.fn(async (_reply: { text: string; context?: unknown }) => undefined);
    act(() =>
      root.render(
        <AgentCard
          itemId="item-return"
          card={makeCard({
            title: "Name the release",
            inputs: [{ id: "name", kind: "text", label: "Name", default: "Aurora" }],
          })}
          lockedState={{ locked: false }}
          environmentId={envId}
          threadId={threadId}
          workspaceRoot="/workspace"
          resolvedTheme="dark"
          onImageExpand={vi.fn()}
          onReply={onReply}
        />,
      ),
    );
    const field = container.querySelector('input[type="text"]') as HTMLInputElement;
    const press = (init: KeyboardEventInit) =>
      act(async () => {
        field.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, ...init }));
      });
    await press({ key: "Enter", isComposing: true });
    await press({ key: "a" });
    expect(onReply).not.toHaveBeenCalled();
    await press({ key: "Enter" });
    expect(onReply).toHaveBeenCalledTimes(1);
    expect(onReply.mock.calls[0]?.[0].text).toBe("Name: Aurora");
  });

  it("can be answered again after its answer was undone", async () => {
    const card = makeCard({ title: "Merge?", actions: [{ label: "Merge", reply: "Merge it" }] });
    const view = (lockedState: CardLockedState) => (
      <AgentCard
        itemId="item-undone-1"
        card={card}
        lockedState={lockedState}
        environmentId={envId}
        threadId={threadId}
        workspaceRoot="/workspace"
        resolvedTheme="dark"
        onImageExpand={vi.fn()}
        onReply={vi.fn(async () => undefined)}
      />
    );
    const merge = () =>
      Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Merge")!;

    act(() => root.render(view({ locked: false })));
    await act(async () => merge().click());
    expect(merge().disabled).toBe(true);
    act(() => root.render(view({ locked: true, selectedActionIndex: 0 })));
    expect(merge().disabled).toBe(true);

    act(() => root.render(view({ locked: false })));
    expect(merge().disabled).toBe(false);
  });

  it("stays answered while its answer waits in the queue, and opens when that is taken back", async () => {
    // Bug covered: only the drawn row knew of an answer in the queue. Scrolled away and back, the
    // card offered its buttons again, and a second answer went out.
    const registry = AtomRegistry.make();
    const queue = environmentThreadDetails.queueWorkflowAtom({ environmentId: envId, threadId });
    const setQueue = (queuedRuns: unknown[]) =>
      registry.set(queue as unknown as Atom.Writable<unknown>, { queuedRuns });
    const card = makeCard({
      title: "Merge?",
      actions: [
        { label: "Merge", reply: "Merge it" },
        { label: "Hold", reply: "Hold off" },
      ],
    });
    const view = (
      <RegistryContext value={registry}>
        <AgentCard
          itemId="item-queued-1"
          card={card}
          lockedState={{ locked: false }}
          environmentId={envId}
          threadId={threadId}
          threadRef={{ environmentId: envId, threadId }}
          workspaceRoot="/workspace"
          resolvedTheme="dark"
          onImageExpand={vi.fn()}
          onReply={vi.fn(async () => undefined)}
        />
      </RegistryContext>
    );
    const button = (label: string) =>
      Array.from(container.querySelectorAll("button")).find((b) => b.textContent === label)!;
    const answer = {
      context: buildCardReplyContext({
        itemId: "item-queued-1",
        kind: "action",
        actionIndex: 0,
        label: "Merge",
      }),
    };

    act(() => root.render(view));
    await act(async () => button("Merge").click());
    act(() => setQueue([answer]));
    expect(button("Hold").disabled).toBe(true);

    act(() => root.render(null));
    act(() => root.render(view));
    expect(button("Hold").disabled).toBe(true);
    expect(button("Merge").querySelector("svg")).not.toBeNull();

    act(() => setQueue([]));
    expect(button("Hold").disabled).toBe(false);
  });

  it("renders streaming skeleton with title", () => {
    act(() => {
      root.render(<AgentCardSkeleton title="Preparing report…" />);
    });
    expect(container.textContent).toContain("Preparing report…");
  });
});
