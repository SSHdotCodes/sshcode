import { expandDebugCommand } from "@t3tools/shared/debugCommand";
// @vitest-environment jsdom

import {
  ApprovalRequestId,
  ComposerContextId,
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import {
  act,
  Profiler,
  Suspense,
  startTransition,
  createRef,
  useLayoutEffect,
  useState,
  type ReactNode,
  type Ref,
  type ReactElement,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot } from "react-dom/client";
import { setUiModePreference } from "../../hooks/useTheme";
import type { TimelineEntry, WorkLogEntry } from "../../session-logic";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { shouldUseRestingComposerLayout } from "../composerFooterLayout";
import { useComposerFocusState } from "./useComposerFocusState";
import { KeptChatPane } from "./KeptChatPane";
import { TIMELINE_ARRIVAL_MS } from "./timelineArrivals";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { LegendListRef } from "@legendapp/list/react";

const activityTestState = vi.hoisted(() => ({
  expanded: false,
  expandedRuns: false,
  subagentTooltips: false,
}));

const entityTestState = vi.hoisted(() => ({
  childThreadInputs: undefined as
    | ReadonlyArray<{ id: string; lineage: { parentThreadId: string | null } }>
    | undefined,
}));

vi.mock("../../state/entities", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../state/entities")>();
  return {
    ...original,
    useChildThreadInputs: (ref: Parameters<typeof original.useChildThreadInputs>[0]) => {
      const inputs = original.useChildThreadInputs(ref);
      return (entityTestState.childThreadInputs ?? inputs) as ReturnType<
        typeof original.useChildThreadInputs
      >;
    },
  };
});

// Expose tooltip contents in the renderer without requiring a browser portal.
vi.mock("../ui/tooltip", async (importOriginal) => {
  const original = await importOriginal<typeof import("../ui/tooltip")>();
  return {
    ...original,
    Tooltip: (props: { children?: ReactNode }) =>
      activityTestState.subagentTooltips ? props.children : <original.Tooltip {...props} />,
    TooltipTrigger: (props: { children?: ReactNode; render?: ReactElement }) =>
      activityTestState.subagentTooltips ? (
        <>
          {props.render}
          {props.children}
        </>
      ) : (
        <original.TooltipTrigger {...props} />
      ),
    TooltipPopup: (props: { children?: ReactNode }) =>
      activityTestState.subagentTooltips ? props.children : <original.TooltipPopup {...props} />,
  };
});

// Discord mode shows the signed-in account when a checkout's .env carries the
// cloud config; tests run with or without it, so no Clerk provider is needed.
vi.mock("@clerk/react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@clerk/react")>()),
  useUser: () => ({ isLoaded: true, isSignedIn: false, user: null }),
}));

vi.mock("../DiffWorkerPoolProvider", () => ({
  DiffWorkerPoolProvider: ({ children }: { children?: ReactNode }) => children,
}));

vi.mock("./MessagesTimeline.logic", async (importOriginal) => {
  const logic = await importOriginal<typeof import("./MessagesTimeline.logic")>();
  return {
    ...logic,
    deriveMessagesTimelineRowsWithState(
      input: Parameters<typeof logic.deriveMessagesTimelineRowsWithState>[0],
      previous: Parameters<typeof logic.deriveMessagesTimelineRowsWithState>[1],
    ) {
      if (activityTestState.expandedRuns) {
        input = { ...input, expandedRunIds: new Set([RunId.make("run-1")]) };
      }
      const projection = logic.deriveMessagesTimelineRowsWithState(input, previous);
      if (!activityTestState.expanded) return projection;
      return logic.deriveMessagesTimelineRowsWithState({
        ...input,
        expandedWorkGroupIds: new Set(
          projection.rows.flatMap((row) =>
            row.kind === "work-toggle" || row.kind === "work-live" ? [row.groupId] : [],
          ),
        ),
      });
    },
  };
});

beforeEach(() => {
  activityTestState.subagentTooltips = false;
  activityTestState.expanded = false;
  activityTestState.expandedRuns = false;
  entityTestState.childThreadInputs = undefined;
});

const legendListTestState = vi.hoisted(() => ({
  data: undefined as unknown,
  onScroll: undefined as (() => void) | undefined,
  onLoad: undefined as (() => void) | undefined,
  initialScrollAtEnd: undefined as boolean | undefined,
}));

vi.mock("@legendapp/list/react", async () => {
  const legendListTestId = "legend-list";

  const LegendList = (props: {
    data: Array<{ id: string }>;
    keyExtractor: (item: { id: string }) => string;
    renderItem: (args: { item: { id: string } }) => ReactNode;
    ListHeaderComponent?: ReactNode;
    ListFooterComponent?: ReactNode;
    anchoredEndSpace?: {
      anchorIndex: number;
      anchorMaxSize?: number;
      anchorOffset?: number;
      onReady?: (info: { anchorIndex: number }) => void;
      onSizeChanged?: (size: number) => void;
    };
    maintainScrollAtEnd?:
      | boolean
      | {
          animated?: boolean;
          on?: {
            dataChange?: boolean;
            itemLayout?: boolean;
            layout?: boolean;
          };
        };
    maintainVisibleContentPosition?:
      | boolean
      | {
          data?: boolean;
          size?: boolean;
          shouldRestorePosition?: boolean;
        };
    className?: string;
    contentInsetEndAdjustment?: number;
    onScroll?: () => void;
    onLoad?: () => void;
    initialScrollAtEnd?: boolean;
    ref?: Ref<LegendListRef>;
  }) => {
    legendListTestState.data = props.data;
    legendListTestState.onScroll = props.onScroll;
    legendListTestState.onLoad = props.onLoad;
    legendListTestState.initialScrollAtEnd = props.initialScrollAtEnd;
    if (props.anchoredEndSpace) {
      props.anchoredEndSpace.onSizeChanged?.(240);
      props.anchoredEndSpace.onReady?.({ anchorIndex: props.anchoredEndSpace.anchorIndex });
    }
    return (
      <div
        data-testid={legendListTestId}
        data-class-name={props.className}
        data-anchor-index={props.anchoredEndSpace?.anchorIndex}
        data-anchor-max-size={props.anchoredEndSpace?.anchorMaxSize}
        data-anchor-offset={props.anchoredEndSpace?.anchorOffset}
        data-anchor-on-ready={Boolean(props.anchoredEndSpace?.onReady)}
        data-content-inset-end={props.contentInsetEndAdjustment}
        data-maintain-visible-content-position={
          typeof props.maintainVisibleContentPosition === "object"
            ? "object"
            : props.maintainVisibleContentPosition
        }
        data-maintain-visible-content-position-data={
          typeof props.maintainVisibleContentPosition === "object"
            ? props.maintainVisibleContentPosition.data
            : undefined
        }
        data-maintain-visible-content-position-size={
          typeof props.maintainVisibleContentPosition === "object"
            ? props.maintainVisibleContentPosition.size
            : undefined
        }
        data-maintain-visible-content-position-restore={
          typeof props.maintainVisibleContentPosition === "object"
            ? Boolean(props.maintainVisibleContentPosition.shouldRestorePosition)
            : undefined
        }
        data-maintain-scroll-at-end={props.maintainScrollAtEnd ? "enabled" : undefined}
        data-maintain-scroll-at-end-animated={
          typeof props.maintainScrollAtEnd === "object"
            ? props.maintainScrollAtEnd.animated
            : undefined
        }
        data-maintain-scroll-at-end-data-change={
          typeof props.maintainScrollAtEnd === "object"
            ? props.maintainScrollAtEnd.on?.dataChange
            : undefined
        }
        data-maintain-scroll-at-end-item-layout={
          typeof props.maintainScrollAtEnd === "object"
            ? props.maintainScrollAtEnd.on?.itemLayout
            : undefined
        }
        data-maintain-scroll-at-end-layout={
          typeof props.maintainScrollAtEnd === "object"
            ? props.maintainScrollAtEnd.on?.layout
            : undefined
        }
      >
        {props.ListHeaderComponent}
        {props.data.map((item) => (
          <div key={props.keyExtractor(item)}>{props.renderItem({ item })}</div>
        ))}
        {props.ListFooterComponent}
      </div>
    );
  };

  return { LegendList };
});

function MockFileDiff(props: {
  fileDiff: { name?: string | null; prevName?: string | null };
  renderCustomHeader?: (fileDiff: {
    name?: string | null;
    prevName?: string | null;
  }) => React.ReactNode;
}) {
  return (
    <div data-testid="file-diff">
      {props.renderCustomHeader?.(props.fileDiff)}
      {props.fileDiff.name ?? props.fileDiff.prevName ?? "diff"}
    </div>
  );
}

vi.mock("@pierre/diffs/react", () => {
  return { FileDiff: MockFileDiff };
});

function matchMedia() {
  return {
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
}

let MessagesTimeline: typeof import("./MessagesTimeline").MessagesTimeline;
let resolvePreviewAnnotationImage: typeof import("./MessagesTimeline").resolvePreviewAnnotationImage;

const ElementStub = class ElementStub {};
function stubDomGlobals() {
  const classList = {
    add: () => {},
    remove: () => {},
    toggle: () => {},
    contains: () => false,
  };

  vi.stubGlobal("Element", ElementStub);
  vi.stubGlobal("getComputedStyle", undefined);
  vi.stubGlobal("localStorage", {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
    clear: () => {},
  });
  vi.stubGlobal("window", {
    Element: ElementStub,
    localStorage: globalThis.localStorage,
    matchMedia,
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      callback(0);
      return 0;
    },
    cancelAnimationFrame: () => {},
    desktopBridge: undefined,
  });
  vi.stubGlobal("document", {
    documentElement: {
      classList,
      offsetHeight: 0,
    },
  });
}

beforeEach(stubDomGlobals);
// Load the chat graph outside the hook budget, which should measure test setup rather than
// cold Vite transforms. matchMedia must be available before the timeline's dependencies load.
Object.defineProperty(window, "matchMedia", { value: matchMedia, configurable: true });
({ MessagesTimeline, resolvePreviewAnnotationImage } = await import("./MessagesTimeline"));

const ACTIVE_THREAD_ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const MESSAGE_CREATED_AT = "2026-03-17T19:12:28.000Z";

describe("timeline tooltip scroll dismissal", () => {
  it.each([
    "hover",
    "delayed hover",
    "focus",
    "hover then focus",
    "outside timeline",
    "wheel without scroll",
    "pr hover",
    "pr delayed hover",
    "pr focus",
    "pr hover then focus",
  ])("handles %s through the real tooltip interactions", async (scenario) => {
    const isPullRequest = scenario.startsWith("pr ");
    const interaction = isPullRequest ? scenario.slice(3) : scenario;
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers();
    const { Tooltip, TooltipTrigger, TooltipPopup, TooltipScrollDismissArea } =
      await vi.importActual<typeof import("../ui/tooltip")>("../ui/tooltip");
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const onMouseEnter = vi.fn();
    const query = await import("~/state/query");
    const querySpy = isPullRequest
      ? vi.spyOn(query, "useEnvironmentQuery").mockReturnValue({
          data: null,
          dataUpdatedAt: 0,
          error: "Pull request not found",
          failure: null,
          isPending: false,
          isSuccess: false,
          refresh: vi.fn(),
        })
      : null;
    const { PullRequestLinkPreview } = await import("../pullRequest/PullRequestLinkPreview");
    const tooltip = isPullRequest ? (
      <PullRequestLinkPreview
        link={<button onMouseEnter={onMouseEnter}>message link</button>}
        originalUrl="https://example.com"
        target={{
          environmentId: ACTIVE_THREAD_ENVIRONMENT_ID,
          input: {
            projectId: ProjectId.make("project-1"),
            repository: "pingdotgg/t3code",
            number: 1,
          },
        }}
      />
    ) : (
      <Tooltip>
        <TooltipTrigger delay={50} onMouseEnter={onMouseEnter}>
          message link
        </TooltipTrigger>
        <TooltipPopup>https://example.com</TooltipPopup>
      </Tooltip>
    );
    try {
      await act(async () => {
        root.render(
          <>
            <TooltipScrollDismissArea>
              <div data-testid="scrollable">
                {interaction === "outside timeline" ? null : tooltip}
              </div>
            </TooltipScrollDismissArea>
            {interaction === "outside timeline" ? tooltip : null}
          </>,
        );
      });
      const trigger = container.querySelector<HTMLButtonElement>("button")!;
      const scrollable = container.querySelector<HTMLElement>('[data-testid="scrollable"]')!;
      await act(async () => {
        if (interaction !== "focus") {
          trigger.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
          trigger.dispatchEvent(new MouseEvent("mouseenter"));
          trigger.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
        }
        if (interaction === "focus" || interaction === "hover then focus") {
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab" }));
          trigger.focus();
        }
        if (interaction !== "delayed hover") {
          await vi.advanceTimersByTimeAsync(isPullRequest ? 400 : 60);
        }
      });
      expect(onMouseEnter).toHaveBeenCalledTimes(interaction === "focus" ? 0 : 1);
      expect(
        document.querySelector('[data-slot="tooltip-popup"][data-open]')?.textContent ?? null,
      ).toBe(interaction === "delayed hover" ? null : "https://example.com");

      await act(async () => {
        scrollable.dispatchEvent(
          interaction === "wheel without scroll"
            ? new WheelEvent("wheel", { bubbles: true, deltaY: 100 })
            : new Event("scroll"),
        );
        await vi.advanceTimersByTimeAsync(isPullRequest ? 1000 : 100);
      });
      expect(
        document.querySelector('[data-slot="tooltip-popup"][data-open]')?.textContent ?? null,
      ).toBe(
        interaction === "hover" || interaction === "delayed hover" ? null : "https://example.com",
      );
      if (interaction === "focus" || interaction === "hover then focus") {
        expect(document.activeElement).toBe(trigger);
      }
    } finally {
      await act(async () => root.unmount());
      querySpy?.mockRestore();
      container.remove();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});

function buildProps() {
  return {
    isWorking: false,
    activeTurnInProgress: false,
    listRef: createRef<LegendListRef | null>(),
    latestRun: null,
    turnDiffSummaries: [],
    providerStatuses: [],
    runs: [],
    routeThreadKey: "environment-local:thread-1",
    onOpenTurnDiff: () => {},
    onOpenThread: () => {},
    onForkFromRun: async () => {},
    onRollbackCheckpoint: () => {},
    supportsConversationRollback: false,
    onRevertToTurnCount: () => {},
    isRevertingCheckpoint: false,
    openingVideoAttachmentId: null,
    onImageExpand: () => {},
    activeThreadEnvironmentId: ACTIVE_THREAD_ENVIRONMENT_ID,
    markdownCwd: undefined,
    resolvedTheme: "light" as const,
    timestampFormat: "locale" as const,
    workspaceRoot: undefined,
    anchorMessageId: null,
    onAnchorReady: () => {},
    onAnchorSizeChanged: () => {},
    contentInsetEndAdjustment: 0,
    liveFollowEnabled: true,
    onIsAtEndChange: () => {},
    onManualNavigation: () => {},
  };
}

function buildLongUserMessageText(tail = "deep hidden detail only after expand") {
  return Array.from({ length: 9 }, (_, index) =>
    index === 8 ? tail : `Line ${index + 1}: ${"verbose prompt content ".repeat(8).trim()}`,
  ).join("\n");
}

function buildUserTimelineEntry(text: string) {
  return {
    id: "entry-1",
    kind: "message" as const,
    createdAt: MESSAGE_CREATED_AT,
    message: {
      id: MessageId.make("message-1"),
      role: "user" as const,
      text,
      runId: null,
      createdAt: MESSAGE_CREATED_AT,
      updatedAt: MESSAGE_CREATED_AT,
      streaming: false,
    },
  };
}

function buildAssistantTimelineEntry(text: string) {
  const entry = buildUserTimelineEntry(text);
  return {
    ...entry,
    message: {
      ...entry.message,
      role: "assistant" as const,
    },
  };
}

function createLiveTimeline() {
  vi.unstubAllGlobals();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", () => 0);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.useFakeTimers();
  const host = document.createElement("div");
  const root = createRoot(host);
  const props = buildProps();
  const commits = vi.fn();
  return {
    host,
    commits,
    slot: () => host.querySelector('[data-timeline-row-id="live-activity-row"]')!,
    render: (runId: RunId, entries: TimelineEntry[]) =>
      act(() =>
        root.render(
          <Profiler id="timeline" onRender={commits}>
            <MessagesTimeline
              {...props}
              isWorking
              runningRunId={runId}
              activeTurnStartedAt={MESSAGE_CREATED_AT}
              timelineEntries={entries}
            />
          </Profiler>,
        ),
      ),
    advance: (ms: number) =>
      act(() => {
        vi.advanceTimersByTime(ms);
      }),
    async dispose() {
      await act(() => root.unmount());
      vi.useRealTimers();
      vi.unstubAllGlobals();
    },
  };
}

function buildSnapShotTimelineEntry(previewUrl?: string) {
  const entry = buildUserTimelineEntry("First prompt.");
  return {
    ...entry,
    message: {
      ...entry.message,
      attachments: [
        {
          type: "image" as const,
          id: "attachment-1",
          name: "screenshot.png",
          mimeType: "image/png",
          sizeBytes: 1,
          ...(previewUrl ? { previewUrl } : {}),
          source: {
            kind: "snap-shot" as const,
            capturedAt: "2026-03-17T19:12:28.000Z",
            appName: "Terminal",
            windowTitle: "t3code — Tests",
            appIconDataUrl: "data:image/png;base64,aWNvbg==",
          },
        },
      ],
    },
  };
}

/** What the user wrote first, so an agent's message after it is not the chat's brief. */
const EARLIER_PROMPT = {
  ...buildUserTimelineEntry("Start here"),
  id: "entry-0",
  message: { ...buildUserTimelineEntry("Start here").message, id: MessageId.make("message-0") },
};

describe("MessagesTimeline", () => {
  it("seeds rows added while a kept chat was out of view without animating them", async () => {
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.stubGlobal("cancelAnimationFrame", () => {});

    const host = document.createElement("div");
    const root = createRoot(host);
    const props = buildProps();
    const first = buildUserTimelineEntry("First prompt");
    const reply = buildAssistantTimelineEntry("Reply while away");
    const received = {
      ...reply,
      id: "reply-while-away",
      message: { ...reply.message, id: MessageId.make("reply") },
    };
    const render = (hidden: boolean, timelineEntries: TimelineEntry[]) =>
      root.render(
        <KeptChatPane hidden={hidden}>
          <section>
            <MessagesTimeline {...props} timelineEntries={timelineEntries} />
          </section>
        </KeptChatPane>,
      );

    try {
      await act(() => render(false, [first]));
      await act(() => render(true, [first]));
      await act(() => render(false, [first, received]));
      expect(host.textContent).toContain("Reply while away");
      expect(host.querySelector("[data-arrived]")).toBeNull();
    } finally {
      await act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("marks arrivals on commit and clears them even when the timeline stays idle", async () => {
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });

    const host = document.createElement("div");
    const root = createRoot(host);
    const props = buildProps();
    const first = buildUserTimelineEntry("First prompt");
    const reply = buildAssistantTimelineEntry("Live reply");
    const arrived = {
      ...reply,
      id: "live-reply",
      message: { ...reply.message, id: MessageId.make("reply") },
    };
    const pending = new Promise<never>(() => {});
    let attempts = 0;
    function LoadingPanel(): never {
      attempts++;
      throw pending;
    }
    const render = (timelineEntries: TimelineEntry[], loading = false) =>
      root.render(
        <Suspense fallback={null}>
          <MessagesTimeline {...props} timelineEntries={timelineEntries} />
          {loading && <LoadingPanel />}
        </Suspense>,
      );

    try {
      await act(() => render([first]));
      await act(() => startTransition(() => render([first, arrived], true)));
      expect(attempts).toBeGreaterThan(0);
      expect(host.textContent).not.toContain("Live reply");
      await act(() => vi.advanceTimersByTime(TIMELINE_ARRIVAL_MS));

      await act(() => render([first, arrived]));
      expect(
        host.querySelector('[data-timeline-row-id="live-reply"][data-arrived]'),
      ).not.toBeNull();
      await act(() => vi.advanceTimersByTime(TIMELINE_ARRIVAL_MS));
      expect(host.querySelector("[data-arrived]")).toBeNull();
      expect(host.textContent).toContain("Live reply");
    } finally {
      await act(() => root.unmount());
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("dates a chat's day labels from when it was opened, not when the timeline mounted", async () => {
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    vi.useFakeTimers({ toFake: ["Date"] });
    const host = document.createElement("div");
    const root = createRoot(host);
    const props = buildProps();
    const render = (routeThreadKey: string) =>
      root.render(
        <MessagesTimeline
          {...props}
          routeThreadKey={routeThreadKey}
          timelineEntries={[buildUserTimelineEntry(`Sent in ${routeThreadKey}`)]}
        />,
      );
    try {
      vi.setSystemTime(new Date("2026-03-17T20:00:00.000Z"));
      await act(() => render("environment-local:opened-same-day"));
      expect(host.textContent).not.toContain("Yesterday");
      // The app stays open past midnight; the timeline stays mounted across the switch.
      vi.setSystemTime(new Date("2026-03-18T20:00:00.000Z"));
      await act(() => render("environment-local:opened-next-day"));
      expect(host.textContent).toContain("Sent in environment-local:opened-next-day");
      expect(host.textContent).toContain("Yesterday");
    } finally {
      await act(() => root.unmount());
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("opens a chat at its end, and does not open it again for the first new message", async () => {
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const root = createRoot(document.createElement("div"));
    const props = buildProps();
    const message = (id: string): TimelineEntry => {
      const entry = buildUserTimelineEntry(id);
      return { ...entry, id, message: { ...entry.message, id: MessageId.make(id) } };
    };
    const show = async (chat: string, ...ids: string[]) => {
      await act(() =>
        root.render(
          <MessagesTimeline
            {...props}
            routeThreadKey={`environment-local:${chat}`}
            timelineEntries={ids.map(message)}
          />,
        ),
      );
      return legendListTestState.initialScrollAtEnd;
    };
    try {
      // Messages can still arrive while the list is opening.
      expect(await show("a", "one")).toBe(true);
      expect(await show("a", "one", "two")).toBe(true);
      await act(() => legendListTestState.onLoad?.());
      expect(await show("a", "one", "two")).toBe(true);
      expect(await show("a", "one", "two", "sent")).toBe(false);

      // Another chat in the same timeline, and one that was emptied, open at the end again.
      expect(await show("b", "one")).toBe(true);
      await act(() => legendListTestState.onLoad?.());
      expect(await show("b", "one", "sent")).toBe(false);
      await show("b");
      expect(await show("b", "one")).toBe(true);
    } finally {
      await act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("gives each chat opened in one timeline its own nested disclosure state", async () => {
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const { readTimelineViewState } = await import("./timelineScrollAnchoring");
    const host = document.createElement("div");
    const root = createRoot(host);
    const props = buildProps();
    const render = (routeThreadKey: string) =>
      root.render(
        <MessagesTimeline
          {...props}
          routeThreadKey={routeThreadKey}
          timelineEntries={[buildUserTimelineEntry(routeThreadKey)]}
        />,
      );
    try {
      await act(() => render("environment-local:own-state-a"));
      await act(() => render("environment-local:own-state-b"));
      const first = readTimelineViewState("environment-local:own-state-a")?.disclosures;
      const second = readTimelineViewState("environment-local:own-state-b")?.disclosures;
      expect(first?.workGroupState).toBeDefined();
      expect(second?.workGroupState).toBeDefined();
      expect(second?.workGroupState).not.toBe(first?.workGroupState);
    } finally {
      await act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("keeps a work group expanded after switching chats without scrolling", async () => {
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const host = document.createElement("div");
    const root = createRoot(host);
    const props = buildProps();
    const work: TimelineEntry[] = [1, 2].map((index) => ({
      kind: "work",
      id: `disclosure-entry-${index}`,
      createdAt: MESSAGE_CREATED_AT,
      entry: {
        id: `disclosure-${index}`,
        createdAt: MESSAGE_CREATED_AT,
        label: "Ran command",
        command: `echo disclosure-${index}`,
        tone: "tool",
        itemType: "command_execution",
        toolLifecycleStatus: "completed",
      },
    }));
    const render = (original: boolean) =>
      root.render(
        <MessagesTimeline
          {...props}
          routeThreadKey={original ? "environment-local:expanded" : "environment-local:other"}
          timelineEntries={original ? work : [buildUserTimelineEntry("Other chat")]}
        />,
      );
    try {
      await act(() => render(true));
      const toggle = host.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!;
      await act(() => toggle.click());
      expect(host.textContent).toContain("echo disclosure-1");
      await act(() => render(false));
      expect(host.textContent).toContain("Other chat");
      await act(() => render(true));
      expect(host.textContent).toContain("echo disclosure-1");
    } finally {
      await act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("restores a thread's disclosures after an interrupted switch to it", async () => {
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const { rememberTimelineDisclosures } = await import("./timelineScrollAnchoring");
    const target = "environment-local:interrupted-switch";
    rememberTimelineDisclosures(target, {
      runs: new Set(),
      workGroups: new Set(["work-group:entry-1"]),
      attempts: new Set(),
      workGroupState: { scrollPositions: new Map(), expandedEntries: new Set() },
    });
    const host = document.createElement("div");
    const root = createRoot(host);
    const props = buildProps();
    const pending = new Promise<never>(() => {});
    let attempts = 0;
    function LoadingPanel(): never {
      attempts++;
      throw pending;
    }
    const render = (key: string, loading: boolean) =>
      root.render(
        <Suspense fallback={null}>
          <MessagesTimeline
            {...props}
            routeThreadKey={key}
            timelineEntries={
              key !== target
                ? [buildUserTimelineEntry("Original chat")]
                : [1, 2].map((i) => ({
                    kind: "work" as const,
                    id: `entry-${i}`,
                    createdAt: MESSAGE_CREATED_AT,
                    entry: {
                      id: `work-${i}`,
                      createdAt: MESSAGE_CREATED_AT,
                      label: "Ran command",
                      command: `echo restored-${i}`,
                      tone: "tool" as const,
                      itemType: "command_execution",
                      toolLifecycleStatus: "completed" as const,
                    },
                  }))
            }
          />
          {loading && <LoadingPanel />}
        </Suspense>,
      );
    try {
      await act(() => render("environment-local:previous", false));
      await act(() => startTransition(() => render(target, true)));
      expect(attempts).toBeGreaterThan(0);
      expect(host.textContent).toContain("Original chat");
      await act(() => render(target, false));
      expect(host.textContent).toContain("echo restored-1");
    } finally {
      await act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it.each(["default", "discord"] as const)(
    "keeps a live status below a steer until the turn ends in %s mode",
    async (mode) => {
      vi.unstubAllGlobals();
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      vi.stubGlobal("requestAnimationFrame", () => 0);
      vi.stubGlobal("cancelAnimationFrame", () => {});
      const host = document.createElement("div");
      document.body.append(host);
      const root = createRoot(host);
      const props = buildProps();
      const runId = RunId.make("steered-run");
      const prompt = buildUserTimelineEntry("Start work");
      const steer = {
        ...buildUserTimelineEntry("Also check speed"),
        id: "steer-entry",
        message: {
          ...prompt.message,
          id: MessageId.make("steer"),
          text: "Also check speed",
          runId,
          inputIntent: "steer" as const,
        },
      };
      const tool = {
        kind: "work" as const,
        id: "tool",
        createdAt: MESSAGE_CREATED_AT,
        entry: {
          id: "tool",
          runId,
          createdAt: MESSAGE_CREATED_AT,
          label: "Run command",
          command: "echo ready",
          tone: "tool" as const,
          toolLifecycleStatus: "completed" as const,
        },
      };
      const render = (isWorking: boolean) =>
        root.render(
          <MessagesTimeline
            {...props}
            isWorking={isWorking}
            runningRunId={isWorking ? runId : null}
            activeTurnStartedAt={MESSAGE_CREATED_AT}
            timelineEntries={[prompt, tool, steer]}
          />,
        );
      try {
        setUiModePreference(mode);
        await act(() => render(true));
        expect(host.textContent).toContain("Thinking");
        expect(host.textContent!.indexOf("Thinking")).toBeGreaterThan(
          host.textContent!.indexOf("Also check speed"),
        );
        await act(() => render(false));
        expect(host.textContent).not.toContain("Thinking");
      } finally {
        await act(() => root.unmount());
        host.remove();
        setUiModePreference("default");
      }
    },
  );

  it("times each live phase in place without rendering the timeline on ticks or resetting on tokens", async () => {
    const timeline = createLiveTimeline();
    const { advance, commits } = timeline;
    const runId = RunId.make("first-run");
    const reply = (text: string, streaming = true, run = runId) => {
      const entry = buildAssistantTimelineEntry(text);
      return timeline.render(run, [
        { ...entry, message: { ...entry.message, runId: run, streaming } },
      ]);
    };
    try {
      await timeline.render(runId, []);
      const slot = timeline.slot();
      const mark = slot.querySelector("svg");
      expect(mark).not.toBeNull();
      await advance(2_000);
      await reply("");
      await advance(999);
      expect(slot.textContent).toBe("Thinking");
      commits.mockClear();
      await advance(1);
      expect(slot.textContent).toBe("Thinking");
      await advance(72_000);
      expect(slot.textContent).toBe("Thinking");
      expect(commits).not.toHaveBeenCalled();

      await reply("First");
      expect(slot.textContent).toBe("Writing");
      await advance(2_500);
      await reply("First reply");
      await advance(499);
      expect(slot.textContent).toBe("Writing");
      await advance(1);
      expect(slot.textContent).toBe("Writing· 3s");
      await reply("First reply continues");
      expect(slot.textContent).toBe("Writing· 3s");
      await reply("First reply continues", false);
      expect(slot.textContent).toBe("Thinking");
      await advance(3_000);
      expect(slot.textContent).toBe("Thinking· 3s");
      await reply("First reply continues", false, RunId.make("next-run"));
      expect(slot.textContent).toBe("Thinking");
      expect(timeline.slot()).toBe(slot);
      expect(slot.querySelector("svg")).toBe(mark);
    } finally {
      await timeline.dispose();
    }
  });

  it("resets after another tool inside a folded group, even with the same live slot", async () => {
    const timeline = createLiveTimeline();
    const runId = RunId.make("folded-tools");
    const tool = (id: string) => ({
      kind: "work" as const,
      id,
      createdAt: MESSAGE_CREATED_AT,
      entry: {
        id,
        runId,
        createdAt: MESSAGE_CREATED_AT,
        label: "Run command",
        tone: "tool" as const,
        command: "echo ready",
        itemType: "command_execution" as const,
        toolLifecycleStatus: "completed" as const,
      },
    });
    try {
      await timeline.render(runId, [tool("a")]);
      const slot = timeline.slot();
      await timeline.advance(75_000);
      expect(slot.textContent).toBe("Thinking· 1m 15s");
      await timeline.render(runId, [tool("a"), tool("b")]);
      expect(timeline.slot()).toBe(slot);
      await timeline.advance(2_999);
      expect(slot.textContent).toBe("Thinking");
      await timeline.advance(1);
      expect(slot.textContent).toBe("Thinking· 3s");
    } finally {
      await timeline.dispose();
    }
  });

  it("times live reasoning separately from a running tool and keeps the failed tool disclosure usable", async () => {
    const timeline = createLiveTimeline();
    const { advance, host } = timeline;
    const runId = RunId.make("thought-and-tool");
    const common = { runId, createdAt: MESSAGE_CREATED_AT };
    const thought = {
      ...common,
      id: "thought",
      label: "Thinking",
      tone: "thinking" as const,
      itemType: "reasoning" as const,
      liveThought: true,
      toolLifecycleStatus: "inProgress" as const,
    };
    const tool = {
      ...common,
      id: "command",
      label: "Run command",
      command: "echo ready",
      tone: "tool" as const,
      itemType: "command_execution" as const,
    };
    const render = (entry: WorkLogEntry) =>
      timeline.render(runId, [{ kind: "work", id: entry.id, createdAt: entry.createdAt, entry }]);
    try {
      await render({ ...thought, detail: "Checking" });
      await advance(2_000);
      await render({ ...thought, detail: "Checking the result" });
      await advance(1_000);
      expect(host.textContent).toContain("Checking the result");
      expect(host.textContent).toContain("Thinking· 3s");

      await render({ ...tool, toolLifecycleStatus: "inProgress" });
      await advance(5_000);
      const slot = timeline.slot();
      expect(slot.textContent).toContain("Running echo…");
      expect(slot.textContent).not.toContain("·");
      await render({ ...tool, toolLifecycleStatus: "failed" });
      const toggle = slot.querySelector("button")!;
      expect(toggle.textContent).toBe("Thinking");
      await advance(3_000);
      await act(() => toggle.click());
      expect(host.textContent).toContain("echo ready");
      expect(toggle.textContent).toBe("Thinking· 3s");
      await act(() => toggle.click());
      expect(host.textContent).not.toContain("echo ready");
    } finally {
      await timeline.dispose();
    }
  });

  it("shows a running tool below later assistant text only when no row above names it", async () => {
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const props = buildProps();
    const runId = RunId.make("parallel-tools");
    const assistant = buildAssistantTimelineEntry("Waiting for the command.");
    const tool = (program: string, createdAt: string, running: boolean): TimelineEntry => ({
      kind: "work",
      id: program,
      createdAt,
      entry: {
        id: program,
        runId,
        createdAt,
        label: "Run command",
        command: program,
        tone: "tool",
        itemType: "command_execution",
        toolLifecycleStatus: running ? "inProgress" : "completed",
      },
    });
    const render = (sshRunning: boolean, gitRunning: boolean) =>
      root.render(
        <MessagesTimeline
          {...props}
          isWorking
          runningRunId={runId}
          activeTurnStartedAt={MESSAGE_CREATED_AT}
          timelineEntries={[
            tool("git", "2026-03-17T19:12:27.000Z", gitRunning),
            tool("ssh", "2026-03-17T19:12:26.000Z", sshRunning),
            { ...assistant, message: { ...assistant.message, runId } },
          ]}
        />,
      );
    const liveSlot = () => host.querySelector('[data-timeline-row-id="live-activity-row"]');

    try {
      await act(() => render(true, true));
      expect(liveSlot()?.textContent).toContain("Running git…");
      expect(host.querySelector('[data-timeline-row-id="work-live:git"]')?.textContent).toBe(
        "Running ssh",
      );
      expect(host.textContent!.indexOf("Running git…")).toBeGreaterThan(
        host.textContent!.indexOf("Waiting for the command."),
      );

      await act(() => render(true, false));
      // The group row already says "Running ssh". Below newer text the bottom keeps a
      // live line, so a turn still at work never looks finished, without naming ssh twice.
      expect(host.querySelector('[data-timeline-row-id="work-live:git"]')?.textContent).toBe(
        "Running ssh",
      );
      expect(liveSlot()?.textContent).toBe("Thinking");

      await act(() => render(false, false));
      expect(liveSlot()?.textContent).toBe("Thinking");
    } finally {
      await act(() => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("shows dynamic tool input without cached output when the row is expanded", async () => {
    activityTestState.expanded = true;
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    let renderer: ReactTestRenderer | undefined;
    try {
      await act(() => {
        renderer = create(
          <MessagesTimeline
            {...buildProps()}
            timelineEntries={[
              {
                id: "tool-with-cached-output",
                kind: "work",
                createdAt: MESSAGE_CREATED_AT,
                entry: {
                  id: "tool-with-cached-output",
                  createdAt: MESSAGE_CREATED_AT,
                  label: "Example tool",
                  toolTitle: "Example tool",
                  tone: "tool",
                  itemType: "dynamic_tool",
                  toolLifecycleStatus: "completed",
                  toolData: {
                    input: { query: "KEEP_TOOL_INPUT" },
                    output: { text: "RAW_CACHED_TOOL_OUTPUT" },
                  },
                },
              },
            ]}
          />,
        );
      });
      const row = renderer!.root.findByProps({ "aria-label": "Example tool" });
      await act(() => row.props.onClick());
      const visible = JSON.stringify(renderer!.toJSON());
      expect(visible).toContain("KEEP_TOOL_INPUT");
      expect(visible).not.toContain("RAW_CACHED_TOOL_OUTPUT");
      await act(() => row.props.onClick());
      expect(JSON.stringify(renderer!.toJSON())).not.toContain("KEEP_TOOL_INPUT");
    } finally {
      await act(() => renderer?.unmount());
    }
  });

  it("leads an unanswered question row with the question text", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    let renderer: ReactTestRenderer | undefined;
    try {
      await act(() => {
        renderer = create(
          <MessagesTimeline
            {...buildProps()}
            timelineEntries={[
              {
                id: "question-entry",
                kind: "work",
                createdAt: MESSAGE_CREATED_AT,
                entry: {
                  id: "question-work",
                  createdAt: MESSAGE_CREATED_AT,
                  label: "User input requested",
                  tone: "tool",
                  questionAnswer: {
                    requestId: ApprovalRequestId.make("question-request"),
                    answers: {},
                    questionTextById: { scope: "Which repository?" },
                    attachmentsByQuestionId: {},
                  },
                },
              },
            ]}
          />,
        );
      });
      const questionToggle = renderer!.root.find(
        (node) =>
          node.props["aria-label"] === "Which repository?" && node.props["aria-expanded"] === false,
      );
      const markup = JSON.stringify(renderer!.toJSON());
      // Heading + accessible label.
      expect(markup.match(/Which repository\?/g)).toHaveLength(2);
      await act(() => questionToggle.props.onClick());
      // Expanded history adds a third occurrence alongside heading and label.
      expect(JSON.stringify(renderer!.toJSON()).match(/Which repository\?/g)).toHaveLength(3);
    } finally {
      await act(() => renderer?.unmount());
    }
  });

  it.each([
    { toolLifecycleStatus: "inProgress", isAtEnd: true },
    { toolLifecycleStatus: "inProgress", isAtEnd: false },
    { toolLifecycleStatus: "completed", isAtEnd: true },
    { toolLifecycleStatus: "completed", isAtEnd: false },
  ] as const)(
    "restores the composer after closing $toolLifecycleStatus tool output only at the end: $isAtEnd",
    async ({ toolLifecycleStatus, isAtEnd }) => {
      const frames = new Map<number, FrameRequestCallback>();
      let nextFrame = 0;
      vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
        frames.set(++nextFrame, callback);
        return nextFrame;
      });
      vi.stubGlobal("cancelAnimationFrame", (frame: number) => frames.delete(frame));
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      const flushFrame = () =>
        act(() => {
          const callbacks = [...frames.values()];
          frames.clear();
          callbacks.forEach((callback) => callback(0));
        });
      const props = buildProps();
      const runId = RunId.make("tool-output-run");
      let timelineIsAtEnd = isAtEnd;
      props.listRef.current = {
        getState: () => ({ isAtEnd: timelineIsAtEnd }),
        getScrollableNode: () => null,
      } as unknown as LegendListRef;
      let isResting = false;
      let composerState: ReturnType<typeof useComposerFocusState> | undefined;
      function ThreadProbe() {
        const composer = useComposerFocusState();
        useLayoutEffect(() => {
          composerState = composer;
          isResting = shouldUseRestingComposerLayout({
            isExistingThread: true,
            isMobileViewport: false,
            isScrollCollapsed: composer.isComposerScrollCollapsed,
            hasExpandedChrome: false,
            hasMultilinePrompt: false,
            timelineOverflows: true,
          });
        });
        return (
          <MessagesTimeline
            {...props}
            isWorking={toolLifecycleStatus === "inProgress"}
            runningRunId={toolLifecycleStatus === "inProgress" ? runId : null}
            onToolOutputCollapsedAtEnd={composer.restoreAfterTimelineReachedEnd}
            timelineEntries={[
              {
                id: "running-tool",
                kind: "work",
                createdAt: MESSAGE_CREATED_AT,
                entry: {
                  id: "running-tool",
                  ...(toolLifecycleStatus === "inProgress" ? { runId } : {}),
                  createdAt: MESSAGE_CREATED_AT,
                  label: "Run command",
                  tone: "tool",
                  toolLifecycleStatus,
                  detail: "Command output",
                },
              },
            ]}
          />
        );
      }
      let renderer: ReactTestRenderer | undefined;
      try {
        await act(() => {
          renderer = create(<ThreadProbe />);
        });
        // The user scrolled up to read, so the composer is resting.
        await act(() => composerState!.setIsComposerScrollCollapsed(true));
        const toggle = renderer!.root.findByProps({ "aria-expanded": false });
        await act(() => toggle.props.onClick());
        await flushFrame();
        await flushFrame();
        expect(isResting).toBe(true);

        timelineIsAtEnd = false;
        await act(() => toggle.props.onClick());
        await flushFrame();
        timelineIsAtEnd = isAtEnd;
        await flushFrame();
        expect(isResting).toBe(!isAtEnd);
      } finally {
        await act(() => renderer?.unmount());
      }
    },
  );

  it.each([true, false])(
    "keeps the toggled tool row in place instead of jumping to the end (at end: %s)",
    async (isAtEnd) => {
      const frames = new Map<number, FrameRequestCallback>();
      let nextFrame = 0;
      vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
        frames.set(++nextFrame, callback);
        return nextFrame;
      });
      vi.stubGlobal("cancelAnimationFrame", (frame: number) => frames.delete(frame));
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      const flushFrame = () =>
        act(() => {
          const callbacks = [...frames.values()];
          frames.clear();
          callbacks.forEach((callback) => callback(0));
        });
      const viewport = { scrollTop: 400, scrollHeight: 1000 };
      const props = buildProps();
      props.listRef.current = {
        getState: () => ({ isAtEnd }),
        getScrollableNode: () => viewport,
      } as unknown as LegendListRef;
      let renderer: ReactTestRenderer | undefined;
      try {
        await act(() => {
          renderer = create(
            <MessagesTimeline
              {...props}
              timelineEntries={[
                {
                  id: "tool",
                  kind: "work",
                  createdAt: MESSAGE_CREATED_AT,
                  entry: {
                    id: "tool",
                    createdAt: MESSAGE_CREATED_AT,
                    label: "Run command",
                    tone: "tool",
                    toolLifecycleStatus: "completed",
                    detail: "Command output",
                  },
                },
              ]}
            />,
          );
        });
        const toggle = renderer!.root.findByProps({ "aria-expanded": false });
        const findList = () =>
          renderer!.root.find(
            (node) => node.props.ListFooterComponent !== undefined && node.props.onItemSizeChanged,
          );
        const toolRow = findList().props.data[0];
        for (const scrollHeight of [1300, 900]) {
          await act(() => toggle.props.onClick());
          // Only the clicked row holds its place while rows re-measure.
          const { shouldRestorePosition, size } = findList().props.maintainVisibleContentPosition;
          // What opens grows down from its row, also when the top of that row is above the view.
          expect(size).toBe(scrollHeight === 900);
          expect(shouldRestorePosition(toolRow)).toBe(true);
          expect(shouldRestorePosition({ ...toolRow, id: "another-row" })).toBe(false);
          viewport.scrollHeight = scrollHeight;
          await flushFrame();
          // Output that renders late does not drag the view to the end either.
          viewport.scrollHeight = scrollHeight + 200;
          await act(() => findList().props.onItemSizeChanged());
          await flushFrame();
          await flushFrame();
          expect(viewport.scrollTop).toBe(400);
          expect(findList().props.maintainVisibleContentPosition.size).toBe(true);
        }
      } finally {
        await act(() => renderer?.unmount());
      }
    },
  );

  function stubFollowTimeline(routeThreadKey: string) {
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrame = 0;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.set(++nextFrame, callback);
      return nextFrame;
    });
    vi.stubGlobal("cancelAnimationFrame", (frame: number) => frames.delete(frame));
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const props = { ...buildProps(), routeThreadKey };
    const timeline = {
      props,
      scrollTop: 1400,
      flushFrame: () =>
        act(() => {
          const callbacks = [...frames.values()];
          frames.clear();
          callbacks.forEach((callback) => callback(0));
        }),
    };
    const viewport = {
      get scrollTop() {
        return timeline.scrollTop;
      },
      getBoundingClientRect: () => ({ top: 0 }),
    };
    props.listRef.current = {
      getScrollableNode: () => viewport,
      getState: () => ({
        data: legendListTestState.data,
        scroll: timeline.scrollTop,
        scrollLength: 600,
        contentLength: 2000,
        indexByKey: () => 0,
        positionAtIndex: () => 0,
        sizeAtIndex: () => 2000,
        elementAtIndex: () => ({ getBoundingClientRect: () => ({ top: -timeline.scrollTop }) }),
      }),
    } as unknown as LegendListRef;
    return timeline;
  }

  it.each([
    { below: "more than a screen", scrollTop: 700, stops: true },
    { below: "less than a screen", scrollTop: 900, stops: false },
  ])(
    "stops following after opening output that leaves $below below",
    async ({ scrollTop, stops }) => {
      const timeline = stubFollowTimeline(`environment-local:tall-output-${scrollTop}`);
      const onManualNavigation = vi.fn();
      let renderer: ReactTestRenderer | undefined;
      try {
        await act(() => {
          renderer = create(
            <MessagesTimeline
              {...timeline.props}
              onManualNavigation={onManualNavigation}
              timelineEntries={[
                {
                  id: "tall-output",
                  kind: "work",
                  createdAt: MESSAGE_CREATED_AT,
                  entry: {
                    id: "tall-output",
                    createdAt: MESSAGE_CREATED_AT,
                    label: "Run command",
                    tone: "tool",
                    toolLifecycleStatus: "completed",
                    detail: "Command output",
                  },
                },
              ]}
            />,
          );
        });
        await timeline.flushFrame();
        expect(onManualNavigation).not.toHaveBeenCalled();
        await act(() => renderer!.root.findByProps({ "aria-expanded": false }).props.onClick());
        timeline.scrollTop = scrollTop;
        await timeline.flushFrame();
        await timeline.flushFrame();
        expect(onManualNavigation).toHaveBeenCalledTimes(stops ? 1 : 0);
      } finally {
        await act(() => renderer?.unmount());
      }
    },
  );

  it("remembers a manual reading position when the chat closes before the next frame", async () => {
    const { readTimelinePosition } = await import("./timelineScrollAnchoring");
    const timeline = stubFollowTimeline("environment-local:manual-departure");
    const { props } = timeline;
    let navigateManually = () => {};
    function ChatProbe() {
      const [liveFollowEnabled, setLiveFollowEnabled] = useState(true);
      navigateManually = () => setLiveFollowEnabled(false);
      return (
        <MessagesTimeline
          {...props}
          timelineEntries={[buildUserTimelineEntry("First prompt")]}
          liveFollowEnabled={liveFollowEnabled}
          onManualNavigation={navigateManually}
        />
      );
    }
    let renderer: ReactTestRenderer | undefined;
    try {
      await act(() => {
        renderer = create(<ChatProbe />);
      });
      await timeline.flushFrame();
      expect(readTimelinePosition(props.routeThreadKey)?.atEnd).toBe(true);

      // The scroll event lands before the follow opt-out renders.
      timeline.scrollTop = 1300;
      await act(() => {
        navigateManually();
        legendListTestState.onScroll?.();
      });
      await act(() => renderer?.unmount());
      renderer = undefined;

      expect(readTimelinePosition(props.routeThreadKey)).toMatchObject({
        atEnd: false,
        scrollOffset: 1300,
      });
    } finally {
      await act(() => renderer?.unmount());
    }
  });

  it("keeps a following thread's intent while its timeline is held for the next thread", async () => {
    const { readTimelinePosition } = await import("./timelineScrollAnchoring");
    const timeline = stubFollowTimeline("environment-local:held-departure");
    const { props } = timeline;
    // Smooth follow is still catching up with the stream.
    timeline.scrollTop = 1300;
    const render = (held: boolean) => (
      <MessagesTimeline
        {...props}
        timelineEntries={[buildUserTimelineEntry("First prompt")]}
        liveFollowEnabled={!held}
        paintOnly={held}
      />
    );
    let renderer: ReactTestRenderer | undefined;
    try {
      await act(() => {
        renderer = create(render(false));
      });
      await timeline.flushFrame();
      expect(readTimelinePosition(props.routeThreadKey)?.atEnd).toBe(true);

      await act(() => renderer?.update(render(true)));
      await timeline.flushFrame();

      expect(readTimelinePosition(props.routeThreadKey)?.atEnd).toBe(true);
    } finally {
      await act(() => renderer?.unmount());
    }
  });

  it("remembers a first send held near the top as a reading position", async () => {
    const { readTimelinePosition } = await import("./timelineScrollAnchoring");
    const timeline = stubFollowTimeline("environment-local:anchored-first-send");
    const { props } = timeline;
    timeline.scrollTop = 1300;
    let renderer: ReactTestRenderer | undefined;
    try {
      await act(() => {
        renderer = create(
          <MessagesTimeline
            {...props}
            timelineEntries={[buildUserTimelineEntry("First prompt")]}
            anchorMessageId={MessageId.make("message-1")}
            liveFollowEnabled
          />,
        );
      });
      await timeline.flushFrame();

      expect(readTimelinePosition(props.routeThreadKey)).toMatchObject({
        atEnd: false,
        scrollOffset: 1300,
      });
    } finally {
      await act(() => renderer?.unmount());
    }
  });

  it("preserves arbitrary XML-like tags and comparisons in rendered user messages", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          buildUserTimelineEntry(
            [
              'Without reading a file, do you have <global-agent-instructions scope="workspace">',
              'Before <nested data-value="a&b">inside</nested> after',
              "</global-agent-instructions> in your context?",
              "Comparison: 2 < 3 and 5 > 4.",
            ].join("\n"),
          ),
        ]}
      />,
    );

    expect(markup).toContain("&lt;global-agent-instructions scope=&quot;workspace&quot;&gt;");
    expect(markup).toContain(
      "Before &lt;nested data-value=&quot;a&amp;b&quot;&gt;inside&lt;/nested&gt; after",
    );
    expect(markup).toContain("&lt;/global-agent-instructions&gt; in your context?");
    expect(markup).toContain("Comparison: 2 &lt; 3 and 5 &gt; 4.");
  });

  it("preserves XML-like source inside user code spans and fences", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          buildUserTimelineEntry(
            [
              'Inline `<tag attr="x">`',
              "",
              "```xml",
              '<root><child enabled="true" /></root>',
              "```",
            ].join("\n"),
          ),
        ]}
      />,
    );

    expect(markup).toContain('<code data-inline-code="">&lt;tag attr=&quot;x&quot;&gt;</code>');
    expect(markup).toContain("&lt;root&gt;&lt;child enabled=&quot;true&quot; /&gt;&lt;/root&gt;");
  });

  it("does not render markdown title attributes in user messages", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          buildUserTimelineEntry(
            '[link](https://example.com "link tip") ![image](https://example.com/image.png "image tip")',
          ),
        ]}
      />,
    );

    expect(markup).toContain('href="https://example.com"');
    expect(markup).toContain('src="https://example.com/image.png"');
    expect(markup).not.toContain('title="link tip"');
    expect(markup).not.toContain('title="image tip"');
  });

  it("renders unsafe user HTML as inert source text", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          buildUserTimelineEntry(
            '<script>globalThis.__t3Xss = 1</script><img src="x" onerror="globalThis.__t3Xss = 2">',
          ),
        ]}
      />,
    );

    expect(markup).toContain("&lt;script&gt;globalThis.__t3Xss = 1&lt;/script&gt;");
    expect(markup).toContain(
      "&lt;img src=&quot;x&quot; onerror=&quot;globalThis.__t3Xss = 2&quot;&gt;",
    );
    expect(markup).not.toMatch(/<script(?:\s|>)/i);
    expect(markup).not.toMatch(/<img(?:\s|>)/i);
  });

  it("continues to render sanitized raw HTML in assistant messages", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          buildAssistantTimelineEntry("<details><summary>More</summary>Details</details>"),
        ]}
      />,
    );

    expect(markup).toContain('data-markdown-details=""');
    expect(markup).toContain("More");
    expect(markup).not.toContain("&lt;details&gt;");
  });

  it("sanitizes executable HTML while preserving supported assistant markup", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          buildAssistantTimelineEntry(
            [
              '<details open onclick="globalThis.__t3Xss = 1">',
              "<summary>Safe details</summary>",
              "<script>globalThis.__t3Xss = 2</script>",
              '<img src="x" onerror="globalThis.__t3Xss = 3">',
              '<a href="javascript:globalThis.__t3Xss = 4">Unsafe link</a>',
              "</details>",
            ].join(""),
          ),
        ]}
      />,
    );

    expect(markup).toContain('data-markdown-details=""');
    expect(markup).toContain("Safe details");
    expect(markup).not.toMatch(/<script(?:\s|>)/i);
    expect(markup).not.toContain("onclick=");
    expect(markup).not.toContain("onerror=");
    expect(markup).not.toContain("javascript:");
    expect(markup).not.toContain("globalThis.__t3Xss");
  });
  it("renders progressive history controls ahead of the bounded timeline", () => {
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[buildUserTimelineEntry("Recent activity")]}
        historyControls={{
          hasMoreHistory: true,
          historyCursor: "previous",
          loading: false,
          error: "Earlier activity could not be loaded.",
          onLoadEarlier: () => {},
        }}
      />,
    );

    expect(markup).toContain('aria-label="Load earlier turns"');
    expect(markup).toContain("Load earlier turns");
    expect(markup).toContain("Earlier activity could not be loaded.");
    expect(markup.indexOf("Load earlier turns")).toBeLessThan(markup.indexOf("Recent activity"));
  });

  it("keeps an empty bounded timeline actionable while earlier history loads", () => {
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[]}
        historyControls={{
          hasMoreHistory: true,
          historyCursor: "previous",
          loading: true,
          error: null,
          onLoadEarlier: () => {},
        }}
      />,
    );

    expect(markup).toContain("Loading earlier turns…");
    expect(markup).toContain("disabled");
    expect(markup).not.toContain("Send a message to start the conversation.");
  });

  it("treats the follow re-arm band above the content bottom as the live edge", async () => {
    const {
      resolveTimelineIsAtEnd,
      resolveTimelineMinimapHasPersistentGutter,
      resolveTimelineMinimapHeightStyle,
      resolveTimelineMinimapHitStripWidth,
      resolveTimelineMinimapIndexFromPointer,
      resolveTimelineMinimapInteractiveWidth,
      resolveTimelineMinimapNavigationInteractive,
      resolveTimelineMinimapTopPercent,
    } = await import("./MessagesTimeline.logic");

    expect(resolveTimelineIsAtEnd({ isAtEnd: true })).toBe(true);
    expect(resolveTimelineIsAtEnd(undefined)).toBeUndefined();
    // Within the pixel band above the content bottom counts as the end...
    expect(
      resolveTimelineIsAtEnd({
        isAtEnd: false,
        contentLength: 2000,
        scroll: 1170,
        scrollLength: 800,
      }),
    ).toBe(true);
    // ...but half a viewport up (LegendList's isNearEnd territory) does not.
    expect(
      resolveTimelineIsAtEnd({
        isAtEnd: false,
        contentLength: 2000,
        scroll: 900,
        scrollLength: 800,
      }),
    ).toBe(false);
    // LegendList can report at-end while the composer still covers the last row.
    expect(
      resolveTimelineIsAtEnd({
        isAtEnd: true,
        contentLength: 2100,
        scroll: 1170,
        scrollLength: 800,
      }),
    ).toBe(false);
    // Geometry missing (older state shape): fall back to the nearEnd/strict flags.
    expect(resolveTimelineIsAtEnd({ isNearEnd: true, isAtEnd: false })).toBe(false);
    expect(resolveTimelineIsAtEnd({ isAtEnd: false })).toBe(false);

    expect(resolveTimelineMinimapHeightStyle(5)).toBe("min(32px, calc(100vh - 18rem))");
    expect(resolveTimelineMinimapTopPercent(2, 5)).toBe(50);
    expect(
      resolveTimelineMinimapIndexFromPointer({
        itemCount: 101,
        railTop: 100,
        railHeight: 500,
        pointerY: 350,
      }),
    ).toBe(50);
    expect(
      resolveTimelineMinimapIndexFromPointer({
        itemCount: 101,
        railTop: 100,
        railHeight: 500,
        pointerY: 999,
      }),
    ).toBe(100);
    // Comfortable width: the column is capped at 768px.
    expect(resolveTimelineMinimapHasPersistentGutter(832, 768)).toBe(false);
    expect(resolveTimelineMinimapHasPersistentGutter(863, 768)).toBe(false);
    expect(resolveTimelineMinimapHasPersistentGutter(864, 768)).toBe(true);
    // Wider Chat width settings consume the gutter the minimap relies on.
    expect(resolveTimelineMinimapHasPersistentGutter(1400, 1152)).toBe(true);
    expect(resolveTimelineMinimapHasPersistentGutter(1200, 1152)).toBe(false);
    expect(resolveTimelineMinimapHasPersistentGutter(2560, 2560)).toBe(false);

    // No usable gutter (zoomed in / narrow pane): the strip must go inert
    // instead of overlaying the centered content column.
    expect(resolveTimelineMinimapHitStripWidth(768, 768)).toBe(0);
    expect(resolveTimelineMinimapHitStripWidth(792, 768)).toBe(0);
    // Partial gutter: strip shrinks to what fits between the viewport edge
    // and the content column.
    expect(resolveTimelineMinimapHitStripWidth(820, 768)).toBe(14);
    // Full gutter: unchanged 40px-wide strip.
    expect(resolveTimelineMinimapHitStripWidth(872, 768)).toBe(40);
    expect(resolveTimelineMinimapHitStripWidth(1400, 768)).toBe(40);
    // Full Chat width: the column spans the viewport, so the strip is inert
    // however wide the window gets.
    expect(resolveTimelineMinimapHitStripWidth(2560, 2560)).toBe(0);
    // Wide Chat width on a window just wider than the column: partial strip.
    expect(resolveTimelineMinimapHitStripWidth(1204, 1152)).toBe(14);
    expect(resolveTimelineMinimapHitStripWidth(0, 0)).toBe(0);
    expect(resolveTimelineMinimapHitStripWidth(Number.NaN, 768)).toBe(0);

    // Prev/next buttons reach 14px past the strip's left edge; a narrower
    // strip means they would sit on the content column.
    expect(resolveTimelineMinimapNavigationInteractive(40)).toBe(true);
    expect(resolveTimelineMinimapNavigationInteractive(14)).toBe(true);
    expect(resolveTimelineMinimapNavigationInteractive(8)).toBe(false);
    expect(resolveTimelineMinimapNavigationInteractive(0)).toBe(false);

    // The collapsed target stays narrow, but an open preview keeps its full
    // 20rem width plus the 2rem offset from the minimap rail interactive.
    expect(resolveTimelineMinimapInteractiveWidth(0, false)).toBe(0);
    expect(resolveTimelineMinimapInteractiveWidth(14, false)).toBe(14);
    expect(resolveTimelineMinimapInteractiveWidth(40, false)).toBe(40);
    expect(resolveTimelineMinimapInteractiveWidth(0, true)).toBe("22rem");
    expect(resolveTimelineMinimapInteractiveWidth(14, true)).toBe("22rem");
    expect(resolveTimelineMinimapInteractiveWidth(40, true)).toBe("22rem");
  });

  it("anchors a sent attachment message using its measured height", () => {
    const onAnchorReady = vi.fn();
    const onAnchorSizeChanged = vi.fn();
    // Since #7897 only the first user row after the live edge may anchor, so
    // the preceding row is an assistant reply rather than an older prompt.
    const firstEntry = buildAssistantTimelineEntry("Earlier reply.");
    const secondEntry = {
      ...buildUserTimelineEntry("Newest prompt."),
      id: "entry-2",
      message: {
        ...buildUserTimelineEntry("Newest prompt.").message,
        id: MessageId.make("message-2"),
        attachments: [
          {
            type: "image" as const,
            id: "attachment-1",
            name: "screenshot.png",
            mimeType: "image/png",
            sizeBytes: 1,
            previewUrl: "data:image/png;base64,iVBORw0KGgo=",
          },
        ],
      },
    };
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        anchorMessageId={secondEntry.message.id}
        onAnchorReady={onAnchorReady}
        onAnchorSizeChanged={onAnchorSizeChanged}
        contentInsetEndAdjustment={144}
        timelineEntries={[firstEntry, secondEntry]}
      />,
    );

    expect(markup).toContain('data-anchor-index="1"');
    expect(markup).toContain('data-anchor-offset="24"');
    expect(markup).toContain('data-anchor-on-ready="true"');
    expect(markup).not.toContain("data-anchor-max-size=");
    expect(markup).toContain('data-content-inset-end="144"');
    expect(markup).toContain("[overflow-anchor:none]");
    expect(markup).not.toContain('data-maintain-scroll-at-end="enabled"');
    expect(markup).toContain('data-maintain-visible-content-position="object"');
    expect(markup).toContain('data-maintain-visible-content-position-data="true"');
    expect(markup).toContain('data-maintain-visible-content-position-size="true"');
    expect(markup).toContain('data-maintain-visible-content-position-restore="true"');
    expect(onAnchorReady).toHaveBeenCalledOnce();
    expect(onAnchorReady).toHaveBeenCalledWith(secondEntry.message.id, 1);
    expect(onAnchorSizeChanged).toHaveBeenCalledWith(secondEntry.message.id, 240);
  });

  it("renders SnapShot window details after the preview resolves", () => {
    const onAnchorReady = vi.fn();
    const firstEntry = buildSnapShotTimelineEntry("data:image/png;base64,iVBORw0KGgo=");
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        anchorMessageId={firstEntry.message.id}
        onAnchorReady={onAnchorReady}
        contentInsetEndAdjustment={144}
        timelineEntries={[firstEntry]}
      />,
    );

    expect(markup).toContain("Terminal");
    expect(markup).toContain("t3code — Tests");
    expect(markup).toContain('src="data:image/png;base64,aWNvbg=="');
    expect(onAnchorReady).toHaveBeenCalledOnce();
    expect(onAnchorReady).toHaveBeenCalledWith(firstEntry.message.id, 0);
  });

  it("does not render SnapShot window details before the preview resolves", () => {
    const markup = renderToStaticMarkup(
      <MessagesTimeline {...buildProps()} timelineEntries={[buildSnapShotTimelineEntry()]} />,
    );

    expect(markup).toContain("screenshot.png");
    expect(markup).not.toContain("Terminal");
    expect(markup).not.toContain("t3code — Tests");
    expect(markup).not.toContain('src="data:image/png;base64,aWNvbg=="');
    expect(markup).not.toContain("h-28 w-52 max-w-full");
  });

  it("does not reserve end space for a follow-up user message", () => {
    const onAnchorReady = vi.fn();
    const firstEntry = buildUserTimelineEntry("First prompt.");
    const secondEntry = {
      ...buildUserTimelineEntry("Newest prompt."),
      id: "entry-2",
      message: {
        ...buildUserTimelineEntry("Newest prompt.").message,
        id: MessageId.make("message-2"),
      },
    };
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        anchorMessageId={secondEntry.message.id}
        onAnchorReady={onAnchorReady}
        timelineEntries={[firstEntry, secondEntry]}
      />,
    );

    expect(markup).not.toContain("data-anchor-index=");
    expect(markup).toContain('data-maintain-scroll-at-end="enabled"');
    expect(onAnchorReady).not.toHaveBeenCalled();
  });

  it("opens the inline file reference for a photo that also appears in the image grid", async () => {
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const onFileOpen = vi.fn();
    const attachment = {
      type: "file" as const,
      id: "photo",
      name: "photo.jpg",
      mimeType: "application/octet-stream",
      sizeBytes: 70,
    };
    const entry = buildUserTimelineEntry("See [photo.jpg](t3-context://v1/file/file-photo).");
    const message = {
      ...entry.message,
      attachments: [attachment],
      context: {
        version: 1,
        records: [
          {
            version: 1,
            kind: "file",
            contextId: ComposerContextId.make("file-photo"),
            label: attachment.name,
            attachmentId: attachment.id,
            name: attachment.name,
            mimeType: attachment.mimeType,
            sizeBytes: attachment.sizeBytes,
          },
        ],
      } as const,
    };
    try {
      await act(async () =>
        root.render(
          <MessagesTimeline
            {...buildProps()}
            onFileOpen={onFileOpen}
            timelineEntries={[{ ...entry, message }]}
          />,
        ),
      );
      const chip = host.querySelector<HTMLButtonElement>(
        '[aria-label^="File attachment, photo.jpg,"]',
      );
      expect(chip).not.toBeNull();
      await act(async () => chip!.click());
      expect(onFileOpen).toHaveBeenCalledExactlyOnceWith(attachment);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it.each([false, true])(
    "hides attachment-only bubble text and copy actions, preserving previews and captions (optimistic: %s)",
    async (optimistic) => {
      vi.unstubAllGlobals();
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      const host = document.createElement("div");
      document.body.append(host);
      const root = createRoot(host);
      const onFileOpen = vi.fn();
      const props = { ...buildProps(), onFileOpen };
      const attachment = {
        type: "file" as const,
        id: "attachment-report-pdf",
        name: "report.pdf",
        mimeType: "application/pdf",
        sizeBytes: 42,
        downloadable: !optimistic,
      };
      const entry = buildUserTimelineEntry(ATTACHMENT_ONLY_BOOTSTRAP_PROMPT);
      const message = { ...entry.message, attachments: [attachment] };
      try {
        await act(async () =>
          root.render(<MessagesTimeline {...props} timelineEntries={[{ ...entry, message }]} />),
        );
        expect(host.textContent).toContain("report.pdf");
        expect(host.textContent).not.toContain(ATTACHMENT_ONLY_BOOTSTRAP_PROMPT);
        expect(host.querySelector("[data-user-message-body]")).toBeNull();
        expect(host.querySelector('[aria-label="Copy message"]')).toBeNull();
        expect(host.querySelector('[aria-label="Copy prompt link"]')).toBeNull();
        if (!optimistic) {
          await act(async () =>
            host.querySelector<HTMLButtonElement>('[aria-label="Preview report.pdf"]')!.click(),
          );
          expect(onFileOpen).toHaveBeenCalledExactlyOnceWith(attachment);
        }

        expect(message.text).toBe(ATTACHMENT_ONLY_BOOTSTRAP_PROMPT);

        const caption = "Please review [report.pdf](t3-context://v1/file/file-report).";
        await act(async () =>
          root.render(
            <MessagesTimeline
              {...props}
              timelineEntries={[
                {
                  ...entry,
                  message: {
                    ...message,
                    text: caption,
                    context: {
                      version: 1,
                      records: [
                        {
                          version: 1,
                          kind: "file",
                          contextId: ComposerContextId.make("file-report"),
                          label: attachment.name,
                          attachmentId: attachment.id,
                          name: attachment.name,
                          mimeType: attachment.mimeType,
                          sizeBytes: attachment.sizeBytes,
                        },
                      ],
                    },
                  },
                },
              ]}
            />,
          ),
        );
        const body = host.querySelector("[data-user-message-body]");
        expect(body?.textContent).toContain("Please review");
        expect(body?.textContent).toContain("report.pdf");
        expect(body?.textContent).not.toContain("t3-context:");
        expect(host.querySelector('[aria-label="Copy message"]')).not.toBeNull();
        expect(host.querySelector('[aria-label="Copy prompt link"]')).not.toBeNull();
      } finally {
        await act(async () => root.unmount());
        host.remove();
      }
    },
  );

  it("shows the user's bug description and a Debug chip without the agent workflow", async () => {
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const message = expandDebugCommand("/debug stale phone");
    const original = buildUserTimelineEntry(message.text);
    const entry = { ...original, message: { ...original.message, context: message.context! } };
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(<MessagesTimeline {...buildProps()} timelineEntries={[entry]} />),
      );
      const body = host.querySelector("[data-user-message-body]");
      expect(body?.textContent).toContain("stale phone");
      expect(body?.querySelector('[data-slot="context-chip"]')?.textContent).toBe("Debug");
      expect(body?.textContent).not.toContain("Debug workflow:");
      expect(body?.textContent).not.toContain("t3-context:");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("offers preview and download actions for PDF attachments", () => {
    const entry = {
      ...buildUserTimelineEntry("Read the report."),
      message: {
        ...buildUserTimelineEntry("Read the report.").message,
        attachments: [
          {
            type: "file" as const,
            id: "attachment-report-pdf",
            name: "report.pdf",
            mimeType: "application/pdf",
            sizeBytes: 42,
            previewUrl: "https://environment.test/api/assets/report.pdf",
          },
        ],
      },
    };

    const markup = renderToStaticMarkup(
      <MessagesTimeline {...buildProps()} timelineEntries={[entry]} />,
    );

    expect(markup).toContain('aria-label="Preview report.pdf"');
    expect(markup).toContain('aria-label="Download report.pdf"');
    expect(markup).not.toContain('alt="report.pdf"');
  });

  it("renders a file download button without creating its URL in advance", () => {
    const entry = {
      ...buildUserTimelineEntry("Read the report."),
      message: {
        ...buildUserTimelineEntry("Read the report.").message,
        attachments: [
          {
            type: "file" as const,
            id: "attachment-report-pdf",
            name: "report.pdf",
            mimeType: "application/pdf",
            sizeBytes: 42,
          },
        ],
      },
    };

    const markup = renderToStaticMarkup(
      <MessagesTimeline {...buildProps()} timelineEntries={[entry]} />,
    );

    expect(markup).toContain('aria-label="Preview report.pdf"');
    expect(markup).toContain('aria-label="Download report.pdf"');
    expect(markup).not.toContain("<a ");
  });

  it("does not download an optimistic file before the server supplies its attachment ID", () => {
    const entry = {
      ...buildUserTimelineEntry("Read the report."),
      message: {
        ...buildUserTimelineEntry("Read the report.").message,
        attachments: [
          {
            type: "file" as const,
            id: "composer-local-report",
            name: "report.pdf",
            mimeType: "application/pdf",
            sizeBytes: 42,
            downloadable: false,
          },
        ],
      },
    };

    const markup = renderToStaticMarkup(
      <MessagesTimeline {...buildProps()} timelineEntries={[entry]} />,
    );

    expect(markup).toContain("report.pdf");
    expect(markup).not.toContain('aria-label="Download report.pdf"');
  });

  it("renders unknown attachment types as inert rows instead of crashing", () => {
    const entry = {
      ...buildUserTimelineEntry("Play the recording."),
      message: {
        ...buildUserTimelineEntry("Play the recording.").message,
        attachments: [
          {
            // A newer server can introduce attachment types this build does
            // not know. They ride the open contract member.
            type: "recording",
            id: "attachment-voice-memo",
            name: "voice-memo.ogg",
            mimeType: "audio/ogg",
            sizeBytes: 42,
          },
        ],
      },
    };

    const markup = renderToStaticMarkup(
      <MessagesTimeline {...buildProps()} timelineEntries={[entry]} />,
    );

    expect(markup).toContain("voice-memo.ogg");
    expect(markup).not.toContain('aria-label="Download voice-memo.ogg"');
    expect(markup).not.toContain('alt="voice-memo.ogg"');
    expect(markup).not.toContain("<a ");
  });

  it("keeps reserved end space when tool work starts while reading history", () => {
    const runId = RunId.make("run-with-active-tool");
    const firstEntry = buildUserTimelineEntry("Run the command.");
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        isWorking
        activeTurnInProgress
        latestRun={{
          runId,
          status: "running",
          startedAt: MESSAGE_CREATED_AT,
          completedAt: null,
        }}
        anchorMessageId={firstEntry.message.id}
        liveFollowEnabled={false}
        timelineEntries={[
          firstEntry,
          {
            id: "entry-active-tool",
            kind: "work",
            createdAt: MESSAGE_CREATED_AT,
            entry: {
              id: "work-active-tool",
              createdAt: MESSAGE_CREATED_AT,
              runId,
              label: "Run command",
              tone: "tool",
              itemType: "command_execution",
              command: "git status",
              toolLifecycleStatus: "inProgress",
            },
          },
        ]}
      />,
    );

    expect(markup).toContain('data-anchor-index="0"');
    expect(markup).not.toContain('data-maintain-scroll-at-end="enabled"');
  });

  it("hands end-following back to the list once the send anchor is released", () => {
    const firstEntry = buildUserTimelineEntry("First prompt.");
    const secondEntry = {
      ...buildUserTimelineEntry("Newest prompt."),
      id: "entry-2",
      message: {
        ...buildUserTimelineEntry("Newest prompt.").message,
        id: MessageId.make("message-2"),
      },
    };
    const timelineEntries = [firstEntry, secondEntry];

    // While the send anchor holds the end space open, ChatView owns streaming
    // scrolls and LegendList must not re-pin behind it.
    expect(
      renderToStaticMarkup(
        <MessagesTimeline
          {...buildProps()}
          anchorMessageId={firstEntry.message.id}
          timelineEntries={timelineEntries}
        />,
      ),
    ).not.toContain('data-maintain-scroll-at-end="enabled"');

    // Dropping the anchor is what actually gives end-following back, so
    // returning to the live edge has to release it — re-enabling live follow
    // alone leaves nothing pinned to the stream.
    expect(
      renderToStaticMarkup(
        <MessagesTimeline
          {...buildProps()}
          anchorMessageId={null}
          timelineEntries={timelineEntries}
        />,
      ),
    ).toContain('data-maintain-scroll-at-end="enabled"');

    // Reading history still wins over both.
    expect(
      renderToStaticMarkup(
        <MessagesTimeline
          {...buildProps()}
          anchorMessageId={null}
          liveFollowEnabled={false}
          timelineEntries={timelineEntries}
        />,
      ),
    ).not.toContain('data-maintain-scroll-at-end="enabled"');
  });

  it("renders collapse controls for long user messages", () => {
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[buildUserTimelineEntry(buildLongUserMessageText())]}
      />,
    );

    expect(markup).toContain("Show more");
    // LegendList owns ordinary end-follow (#5449): with live follow on and no
    // anchored end space, its maintainScrollAtEnd is enabled.
    expect(markup).toContain('data-maintain-scroll-at-end="enabled"');
    expect(markup).toContain('data-maintain-scroll-at-end-animated="false"');
    expect(markup).toContain('data-maintain-scroll-at-end-data-change="true"');
    expect(markup).toContain('data-maintain-scroll-at-end-item-layout="true"');
    expect(markup).toContain('data-maintain-scroll-at-end-layout="true"');
    expect(markup).toContain('data-user-message-collapsed="true"');
    expect(markup).toContain('data-user-message-fade="true"');
    expect(markup).toContain('data-user-message-footer="true"');
  });

  it("restores long user-message expansion after its virtual row remounts", async () => {
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const props = { ...buildProps(), routeThreadKey: "environment-local:persistent-user-fold" };
    const entry = buildUserTimelineEntry(buildLongUserMessageText());
    const render = async (visible: boolean) => {
      await act(async () =>
        root.render(<MessagesTimeline {...props} timelineEntries={visible ? [entry] : []} />),
      );
    };
    const button = () =>
      host.querySelector<HTMLButtonElement>("[data-user-message-footer] button")!;
    try {
      await render(true);
      expect(
        host.querySelector("[data-user-message-body]")?.getAttribute("data-user-message-collapsed"),
      ).toBe("true");
      await act(async () => button().click());
      await render(false);
      await render(true);
      expect(
        host.querySelector("[data-user-message-body]")?.getAttribute("data-user-message-collapsed"),
      ).toBe("false");
      expect(button().textContent).toBe("Show less");
      await act(async () => button().click());
      await render(false);
      await render(true);
      expect(
        host.querySelector("[data-user-message-body]")?.getAttribute("data-user-message-collapsed"),
      ).toBe("true");
      expect(button().textContent).toBe("Show more");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("identifies user-role messages sent by another agent", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const entry = buildUserTimelineEntry("Review this area");
    const agentMarkup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          EARLIER_PROMPT,
          {
            ...entry,
            message: { ...entry.message, createdBy: "agent", creationSource: "provider" },
          },
        ]}
      />,
    );
    const userMarkup = renderToStaticMarkup(
      <MessagesTimeline {...buildProps()} timelineEntries={[entry]} />,
    );

    expect(agentMarkup).toContain('data-agent-message="collapsed"');
    expect(agentMarkup).toContain("Message from another agent");
    expect(userMarkup).not.toContain("data-agent-message");
    expect(userMarkup).not.toContain("Message from another agent");
  });

  it("folds agent-sent messages to a tool-style row and keeps the body searchable", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const entry = buildUserTimelineEntry(
      "Act as the review sub-agent for this task.\n\n## Scope\nReview the **monitor** check.",
    );
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          EARLIER_PROMPT,
          {
            ...entry,
            message: {
              ...entry.message,
              createdBy: "agent",
              creationSource: "mcp",
              senderThreadId: ThreadId.make("thread-sender"),
              inputIntent: "steer",
            },
          },
        ]}
      />,
    );
    const row = markup.slice(markup.indexOf("data-agent-message-row"));

    expect(row).toContain('aria-expanded="false"');
    expect(row).toContain("Steer from another agent");
    expect(row).toContain("Scope: Review the monitor check.");
    expect(row).toContain('aria-label="Open sending chat"');
    // The full bubble stays mounted but hidden, so find can open it.
    expect(markup).toMatch(
      /<div hidden="">\s*<div class="group ms-7[^"]*">\s*<div[^>]*data-user-message-bubble/,
    );
    expect(markup).not.toContain("Sent by another agent");
    expect(markup).not.toContain('data-user-message-intent="steer"');
  });

  it("opens a chat an agent started on its brief instead of a folded row", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const brief = buildUserTimelineEntry("Check every card state.\n".repeat(8));
    const later = buildUserTimelineEntry("Also check light mode");
    const fromAgent = (entry: typeof brief, id: string) => ({
      ...entry,
      id,
      message: { ...entry.message, id: MessageId.make(id), createdBy: "agent" as const },
    });
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[fromAgent(brief, "brief"), fromAgent(later, "later")]}
      />,
    );

    expect(markup).toContain('aria-label="Brief"');
    expect(markup).toContain("Show all");
    expect(markup.match(/data-agent-message-row/g)).toHaveLength(1);
  });

  it("does not ask for a first message in a subagent's empty chat", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[]}
        parentThreadLink={{
          threadId: ThreadId.make("thread-parent"),
          title: "Architecture audit",
        }}
      />,
    );

    expect(markup).not.toContain("Send a message to start the conversation");
  });

  it("keeps steer intent visible on committed user messages", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const entry = buildUserTimelineEntry("Adjust the current turn");
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          { ...entry, message: { ...entry.message, inputIntent: "steer" as const } },
        ]}
      />,
    );

    expect(markup).toContain("data-base-ui-tooltip-trigger");
    expect(markup).toContain("lucide-redo-2");
    expect(markup).toContain('data-user-message-intent="steer"');
    expect(markup).toContain("items-center justify-end gap-1");
    expect(markup).toContain("gap-1 text-xs leading-none text-muted-foreground");
    expect(markup.indexOf("Steer")).toBeLessThan(markup.indexOf("Adjust the current turn"));
  });

  it("shows a steer that reached a waiting agent as a plain message", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const entry = buildUserTimelineEntry("How's it going");
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          {
            ...entry,
            message: { ...entry.message, inputIntent: "steer" as const, agentWasWaiting: true },
          },
        ]}
      />,
    );

    expect(markup).toContain("How&#x27;s it going");
    expect(markup).not.toContain("data-user-message-intent");
  });

  it("keeps superseded attempt prose visible beside the current response", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const runId = RunId.make("run-steered");
    const supersededAttempt = {
      id: "attempt-1" as never,
      runId,
      attemptOrdinal: 1,
      rootNodeId: "node-attempt-1" as never,
      status: "superseded" as const,
      completedAt: null,
    };
    const activeAttempt = {
      id: "attempt-2" as never,
      runId,
      attemptOrdinal: 2,
      rootNodeId: "node-attempt-2" as never,
      status: "running" as const,
      completedAt: null,
    };
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        latestRun={{
          runId,
          status: "running",
          startedAt: MESSAGE_CREATED_AT,
          completedAt: null,
        }}
        timelineEntries={[
          {
            id: "superseded-response-entry",
            kind: "message",
            createdAt: MESSAGE_CREATED_AT,
            attempt: supersededAttempt,
            message: {
              id: MessageId.make("superseded-response"),
              role: "assistant",
              text: "Partial response from the old attempt",
              runId,
              createdAt: MESSAGE_CREATED_AT,
              updatedAt: MESSAGE_CREATED_AT,
              streaming: false,
            },
          },
          {
            id: "active-response-entry",
            kind: "message",
            createdAt: "2026-03-17T19:12:29.000Z",
            attempt: activeAttempt,
            message: {
              id: MessageId.make("active-response"),
              role: "assistant",
              text: "Current response remains visible",
              runId,
              createdAt: "2026-03-17T19:12:29.000Z",
              updatedAt: "2026-03-17T19:12:29.000Z",
              streaming: true,
            },
          },
        ]}
      />,
    );

    expect(markup).toContain("Partial response from the old attempt");
    expect(markup).toContain("Current response remains visible");
    expect(markup.indexOf("Partial response from the old attempt")).toBeLessThan(
      markup.indexOf("Current response remains visible"),
    );
  });

  it("exposes a per-response fork action for completed assistant items", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const projectedItem = {
      position: 0,
      visibility: "local",
      sourceThreadId: "thread-1",
      sourceItemId: "assistant-item-1",
      item: {
        id: "assistant-item-1",
        threadId: "thread-1",
        runId: "run-1",
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status: "completed",
        title: null,
        startedAt: null,
        completedAt: null,
        updatedAt: {},
        type: "assistant_message",
        messageId: "assistant-message-1",
        text: "Done",
        streaming: false,
      },
    } as never;
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          {
            id: "assistant-message-1",
            kind: "message",
            createdAt: MESSAGE_CREATED_AT,
            projectedItem,
            message: {
              id: MessageId.make("assistant-message-1"),
              role: "assistant",
              text: "Done",
              runId: RunId.make("run-1"),
              createdAt: MESSAGE_CREATED_AT,
              updatedAt: MESSAGE_CREATED_AT,
              streaming: false,
            },
          },
        ]}
      />,
    );

    expect(markup).toContain('aria-label="Fork from this response"');
  });

  it("renders inline terminal labels with the composer chip UI", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          buildUserTimelineEntry(
            [
              buildLongUserMessageText("yoo what's @terminal-1:1-5 mean"),
              "",
              "<terminal_context>",
              "- Terminal 1 lines 1-5:",
              "  1 | julius@mac effect-http-ws-cli % bun i",
              "  2 | bun install v1.3.9 (cf6cdbbb)",
              "</terminal_context>",
            ].join("\n"),
          ),
        ]}
      />,
    );

    expect(markup).toContain("Terminal 1 lines 1-5");
    expect(markup).toContain("lucide-terminal");
    expect(markup).toContain("yoo what&#x27;s");
    expect(markup).not.toContain("terminal_context");
    expect(markup).toContain("Show more");
  }, 20_000);

  it("renders chips for standalone element-pick context messages", () => {
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          buildUserTimelineEntry(
            [
              "<element_context>",
              "- <SubmitButton> (Button.tsx:12):",
              "  url: https://example.com/dashboard",
              "  selector: button.submit",
              "  source: /repo/src/Button.tsx:12:5",
              "  html:",
              '  <button class="submit">Save</button>',
              "</element_context>",
            ].join("\n"),
          ),
        ]}
      />,
    );

    expect(markup).toContain("SubmitButton");
    expect(markup).not.toContain("&lt;element_context");
    expect(markup).not.toContain("<element_context");
  });

  it("renders context compaction entries in the normal work log", () => {
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          {
            id: "entry-1",
            kind: "work",
            createdAt: "2026-03-17T19:12:28.000Z",
            entry: {
              id: "work-1",
              createdAt: "2026-03-17T19:12:28.000Z",
              label: "Context compacted",
              tone: "info",
            },
          },
        ]}
      />,
    );

    expect(markup).toContain("Context compacted");
  });

  it("does not render the transient V2 interruption request", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          {
            id: "interrupt-request",
            kind: "event",
            createdAt: MESSAGE_CREATED_AT,
            projectedItem: {
              position: 0,
              visibility: "local",
              sourceThreadId: "thread-1",
              sourceItemId: "interrupt-request",
              item: {
                id: "interrupt-request",
                threadId: "thread-1",
                runId: "run-1",
                nodeId: null,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 0,
                status: "completed",
                title: null,
                startedAt: null,
                completedAt: null,
                updatedAt: {},
                type: "run_interrupt_request",
                message: "Waiting for the provider to stop.",
              },
            } as never,
          },
        ]}
      />,
    );

    expect(markup).not.toContain('data-v2-item-type="run_interrupt_request"');
    expect(markup).not.toContain("Interrupt requested");
    expect(markup).not.toContain("Waiting for the provider to stop.");
    expect(markup).not.toContain("Structured details");
  });

  it("renders context handoffs as from → to model endpoints instead of the summary", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const providerStatuses = [
      {
        instanceId: "codex_personal",
        driver: "codex",
        enabled: true,
        installed: true,
        version: null,
        status: "ready",
        auth: {},
        checkedAt: MESSAGE_CREATED_AT,
        models: [{ slug: "gpt-5.6-sol", name: "GPT 5.6 Sol", isCustom: false, capabilities: null }],
        slashCommands: [],
        skills: [],
      },
      {
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        enabled: true,
        installed: true,
        version: null,
        status: "ready",
        auth: {},
        checkedAt: MESSAGE_CREATED_AT,
        models: [
          { slug: "claude-fable-5", name: "Claude Fable 5", isCustom: false, capabilities: null },
        ],
        slashCommands: [],
        skills: [],
      },
    ] as never;
    const buildHandoffEntry = (item: Record<string, unknown>) => ({
      id: "handoff-1",
      kind: "event" as const,
      createdAt: MESSAGE_CREATED_AT,
      projectedItem: {
        position: 0,
        visibility: "local",
        sourceThreadId: "thread-1",
        sourceItemId: "handoff-1",
        item: {
          id: "handoff-1",
          threadId: "thread-1",
          runId: "run-2",
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 0,
          status: "completed",
          title: "Provider handoff",
          startedAt: null,
          completedAt: null,
          updatedAt: {},
          type: "handoff",
          contextHandoffId: "handoff-1",
          fromProviderThreadIds: ["provider-thread-1"],
          toProviderThreadId: "provider-thread-2",
          strategy: "full_thread_summary",
          summary: "Full conversation context for provider handoff.",
          ...item,
        },
      } as never,
    });

    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        providerStatuses={providerStatuses}
        timelineEntries={[
          buildHandoffEntry({
            fromProviderInstanceIds: ["codex_personal"],
            toProviderInstanceId: "claudeAgent",
            fromModelSelections: [{ instanceId: "codex_personal", model: "gpt-5.6-sol" }],
            toModel: "claude-fable-5",
          }),
        ]}
      />,
    );

    expect(markup).toContain("Context handoff");
    expect(markup).toContain("GPT 5.6 Sol");
    expect(markup).toContain("Claude Fable 5");
    expect(markup).not.toContain("Full conversation context");
    expect(markup).not.toContain("·");

    // Items persisted before models were stamped recover them from the
    // projection runs: the handoff's run is the target, the newest earlier
    // run per source instance is the origin.
    const legacyRuns = [
      {
        id: "run-1",
        ordinal: 1,
        providerInstanceId: "codex_personal",
        modelSelection: { instanceId: "codex_personal", model: "gpt-5.6-sol" },
      },
      {
        id: "run-2",
        ordinal: 2,
        providerInstanceId: "claudeAgent",
        modelSelection: { instanceId: "claudeAgent", model: "claude-fable-5" },
      },
    ] as never;
    const legacyMarkup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        providerStatuses={providerStatuses}
        runs={legacyRuns}
        timelineEntries={[
          buildHandoffEntry({
            fromProviderInstanceIds: ["codex_personal"],
            toProviderInstanceId: "claudeAgent",
          }),
        ]}
      />,
    );

    expect(legacyMarkup).toContain("GPT 5.6 Sol");
    expect(legacyMarkup).toContain("Claude Fable 5");
    expect(legacyMarkup).not.toContain("Full conversation context");

    // Without run data either (e.g. cross-thread items) it falls back to
    // provider names.
    const bareMarkup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        providerStatuses={providerStatuses}
        timelineEntries={[
          buildHandoffEntry({
            fromProviderInstanceIds: ["codex_personal"],
            toProviderInstanceId: "claudeAgent",
          }),
        ]}
      />,
    );

    expect(bareMarkup).toContain("Codex Personal");
    expect(bareMarkup).not.toContain("Full conversation context");
  });

  it.each(
    (
      [
        {
          status: "running",
          progress: "Reading src/index.ts",
          result: null,
          preview: "Reading src/index.ts",
        },
        {
          status: "completed",
          progress: "Reading src/index.ts",
          result: "Tests should be isolated.",
          preview: "Tests should be isolated.",
        },
        {
          status: "running",
          progress: "Reading src/index.ts",
          result: "Partial streamed answer",
          preview: "Reading src/index.ts",
        },
        {
          status: "running",
          progress: undefined,
          result: "Streaming answer so far",
          preview: "Streaming answer so far",
        },
        {
          status: "cancelled",
          progress: "Reading src/index.ts",
          result: "Partial output before cancel",
          preview: "Partial output before cancel",
        },
        {
          status: "completed",
          progress: "Audited 12 packages",
          result: "  \n\t  ",
          preview: "Audited 12 packages",
        },
      ] as const
    ).flatMap((scenario) => [1, 2, 3].map((count) => ({ ...scenario, count }))),
  )(
    "shows $count $status subagents with '$preview', folding groups of three or more",
    async ({ status, progress, result, preview, count }) => {
      activityTestState.expandedRuns = true;
      activityTestState.subagentTooltips = true;
      vi.stubGlobal("HTMLElement", ElementStub);
      window.HTMLElement = ElementStub as typeof HTMLElement;
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      vi.stubGlobal("requestAnimationFrame", () => 0);
      vi.stubGlobal("cancelAnimationFrame", () => {});
      const onOpenThread = vi.fn();
      let renderer: ReactTestRenderer | undefined;
      try {
        await act(() => {
          renderer = create(
            <MessagesTimeline
              {...buildProps()}
              onOpenThread={onOpenThread}
              timelineEntries={Array.from({ length: count }, (_, index) => ({
                id: `subagent-progress-${index}`,
                kind: "event",
                createdAt: MESSAGE_CREATED_AT,
                projectedItem: {
                  position: 0,
                  visibility: "local",
                  sourceThreadId: "thread-1",
                  sourceItemId: "subagent-progress",
                  item: {
                    id: `subagent-progress-${index}`,
                    threadId: "thread-1",
                    runId: "run-1",
                    nodeId: `node-subagent-${index}`,
                    providerThreadId: "provider-thread-1",
                    providerTurnId: "provider-turn-1",
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: 1,
                    status,
                    title: "Package audit",
                    startedAt: null,
                    completedAt: null,
                    updatedAt: {},
                    type: "subagent",
                    subagentId: `node-subagent-${index}`,
                    origin: "provider_native",
                    driver: "claudeAgent",
                    providerInstanceId: "claudeAgent",
                    childThreadId: "thread-subagent-1",
                    prompt: "Inspect the package",
                    progress,
                    result,
                  },
                } as never,
              }))}
            />,
          );
        });
        const stateCountLabel =
          status === "completed"
            ? `${count} done`
            : status === "cancelled"
              ? `${count} stopped`
              : `${count} working`;
        const groupLabel = `${count} subagents: Package audit, ${stateCountLabel}`;
        const group = () =>
          renderer!.root.findAll(
            (node) => node.type === "button" && node.props["aria-label"] === groupLabel,
          )[0]!;
        const child = () =>
          renderer!.root.findAll(
            (node) => node.type === "button" && node.props["aria-label"] === "Open Package audit",
          );
        if (count >= 3) {
          expect(child()).toHaveLength(0);
          expect(group().props["aria-expanded"]).toBe(false);
          await act(() => group().props.onClick({ nativeEvent: new Event("click") }));
          expect(group().props["aria-expanded"]).toBe(true);
        } else {
          expect(group()).toBeUndefined();
        }
        expect(child()).toHaveLength(count);
        const content = renderer!.root
          .findAll((node) => typeof node.type === "string")
          .flatMap((node) => node.children.filter((child) => typeof child === "string"))
          .join("");
        expect(content).toContain(preview);
        expect(content).not.toContain("Inspect the package");
        if (result?.trim() && result !== preview) expect(content).not.toContain(result);
        if (progress && progress !== preview) expect(content).not.toContain(progress);
        await act(() => child()[0]!.props.onClick());
        expect(onOpenThread).toHaveBeenCalledWith("thread-subagent-1");
        if (count >= 3) {
          await act(() => group().props.onClick({ nativeEvent: new Event("click") }));
          expect(group().props["aria-expanded"]).toBe(false);
          expect(child()).toHaveLength(0);
        }
      } finally {
        await act(() => renderer?.unmount());
        vi.stubGlobal("HTMLElement", undefined);
      }
    },
  );

  it("announces mixed group counts and keeps question and failure lines reachable while folded", async () => {
    activityTestState.expandedRuns = true;
    activityTestState.subagentTooltips = true;
    entityTestState.childThreadInputs = [
      { id: "thread-subagent-0", lineage: { parentThreadId: "thread-1" } },
    ];
    vi.stubGlobal("HTMLElement", ElementStub);
    window.HTMLElement = ElementStub as typeof HTMLElement;
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    let renderer: ReactTestRenderer | undefined;
    try {
      await act(() => {
        renderer = create(
          <MessagesTimeline
            {...buildProps()}
            timelineEntries={Array.from({ length: 9 }, (_, index) => {
              const status: "waiting" | "failed" | "completed" =
                index === 0 ? "waiting" : index === 1 ? "failed" : "completed";
              return {
                id: `subagent-mixed-${index}`,
                kind: "event",
                createdAt: MESSAGE_CREATED_AT,
                projectedItem: {
                  position: 0,
                  visibility: "local",
                  sourceThreadId: "thread-1",
                  sourceItemId: "subagent-mixed",
                  item: {
                    id: `subagent-mixed-${index}`,
                    threadId: "thread-1",
                    runId: "run-1",
                    nodeId: `node-subagent-${index}`,
                    providerThreadId: "provider-thread-1",
                    providerTurnId: "provider-turn-1",
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: index,
                    status,
                    title: `Package audit ${index + 1}`,
                    startedAt: null,
                    completedAt: null,
                    updatedAt: {},
                    type: "subagent",
                    subagentId: `node-subagent-${index}`,
                    origin: "app_owned",
                    driver: "claudeAgent",
                    providerInstanceId: "claudeAgent",
                    childThreadId: `thread-subagent-${index}`,
                    prompt: `Audit package ${index + 1}`,
                    progress: index === 0 ? "Which migration should ship?" : null,
                    result:
                      index === 1
                        ? "The package audit failed"
                        : index > 1
                          ? `Audit ${index + 1} finished`
                          : null,
                  },
                } as never,
              };
            })}
          />,
        );
      });
      const groupLabel = "9 subagents: Package audit, 1 needs you · 7 done · 1 failed";
      const group = () =>
        renderer!.root.find(
          (node) => node.type === "button" && node.props["aria-label"] === groupLabel,
        );
      const memberButtons = () =>
        renderer!.root.findAll(
          (node) =>
            node.type === "button" &&
            typeof node.props["aria-label"] === "string" &&
            node.props["aria-label"].startsWith("Open Package audit"),
        );

      expect(group().props["aria-expanded"]).toBe(false);
      expect(memberButtons().map((node) => node.props["aria-label"])).toEqual([
        "Open Package audit 1",
        "Open Package audit 2",
      ]);
      expect(memberButtons()[0]?.props["aria-description"]).toBe("Needs your answer");
      expect(memberButtons()[1]?.props["aria-description"]).toBe("Failed");

      await act(() => group().props.onClick({ nativeEvent: new Event("click") }));
      expect(group().props["aria-expanded"]).toBe(true);
      expect(memberButtons()).toHaveLength(9);

      await act(() => group().props.onClick({ nativeEvent: new Event("click") }));
      expect(group().props["aria-expanded"]).toBe(false);
      expect(memberButtons()).toHaveLength(2);
    } finally {
      await act(() => renderer?.unmount());
      vi.stubGlobal("HTMLElement", undefined);
    }
  });

  it("renders V2 provider retries in the normal work log", () => {
    activityTestState.expanded = true;
    const retryItem = {
      id: "provider-error",
      threadId: "thread-1",
      runId: "run-1",
      nodeId: null,
      providerThreadId: "provider-thread-1",
      providerTurnId: "provider-turn-1",
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 99,
      status: "running",
      title: "Provider retry",
      startedAt: {},
      completedAt: null,
      updatedAt: {},
      type: "error",
      failure: {
        class: "transport_error",
        message: "The response stream disconnected.",
        code: "responseStreamDisconnected",
        retryable: true,
      },
      retry: {
        attempt: 2,
        maxAttempts: 5,
        retryDelayMs: null,
      },
    } as const;
    const projectedItem = {
      position: 0,
      visibility: "local",
      sourceThreadId: "thread-1",
      sourceItemId: retryItem.id,
      item: retryItem,
    } as const;
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        isWorking
        activeTurnInProgress
        latestRun={{
          runId: RunId.make("run-1"),
          status: "running",
          startedAt: MESSAGE_CREATED_AT,
          completedAt: null,
        }}
        timelineEntries={
          [
            {
              id: "provider-error",
              kind: "work",
              createdAt: MESSAGE_CREATED_AT,
              entry: {
                id: retryItem.id,
                createdAt: MESSAGE_CREATED_AT,
                runId: "run-1",
                label: "Retrying provider (2/5)",
                detail: retryItem.failure.message,
                tone: "info",
                itemType: "error",
                toolLifecycleStatus: "inProgress",
                structuredPayload: retryItem,
                projectedItem,
              },
            },
          ] as never
        }
      />,
    );

    expect(markup).toContain('data-v2-item-type="error"');
    expect(markup).toContain("Retrying provider (2/5)");
    // The failure message stays behind the row's expander.
    expect(markup).toContain('aria-expanded="false"');
    expect(markup).not.toContain('data-v2-event-disclosure="true"');
  });

  it.each([
    {
      summary: "The provider’s rate limit was reached, so wait before retrying.",
      message: 'HTTP 429: {"message":"Too many requests"}',
    },
    {
      summary: undefined,
      message: "Retry after in-flight requests settle, or add credits.",
    },
  ])("keeps the provider response visible with summary $summary", async ({ summary, message }) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    activityTestState.expanded = true;
    const item = {
      id: "provider-failure",
      type: "error",
      status: "failed",
      runId: null,
      failure: { class: "usage_limit", summary, message, code: "429", retryable: false },
    } as const;
    let renderer: ReactTestRenderer | undefined;
    try {
      await act(() => {
        renderer = create(
          <MessagesTimeline
            {...buildProps()}
            timelineEntries={
              [
                {
                  id: item.id,
                  kind: "work",
                  createdAt: MESSAGE_CREATED_AT,
                  entry: {
                    id: item.id,
                    createdAt: MESSAGE_CREATED_AT,
                    label: "Usage limit reached",
                    tone: "info",
                    itemType: "error",
                    toolLifecycleStatus: "failed",
                    projectedItem: { visibility: "local", item },
                  },
                },
              ] as never
            }
          />,
        );
      });
      if (summary) {
        const disclosure = renderer!.root.findByType("details");
        expect(disclosure.findByType("summary").children).toEqual(["Error details"]);
        expect(disclosure.findByType("pre").children).toEqual([message]);
        expect(renderer!.root.findAll((node) => node.children.includes(summary))).toHaveLength(1);
      }
      expect(renderer!.root.findAll((node) => node.children.includes(message))).toHaveLength(1);
    } finally {
      await act(() => renderer?.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("keeps inherited V2 work provenance on the rendered row", async () => {
    activityTestState.expanded = true;
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const item = {
      id: "command-inherited",
      threadId: "thread-source",
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "completed",
      title: null,
      startedAt: null,
      completedAt: null,
      updatedAt: {},
      type: "command_execution",
      input: "pwd",
      output: "/workspace",
      exitCode: 0,
    } as const;
    const projectedItem = {
      position: 0,
      visibility: "inherited",
      sourceThreadId: "thread-source",
      sourceItemId: item.id,
      item,
    } as const;
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={
          [
            {
              id: "context-info-entry",
              kind: "work",
              createdAt: MESSAGE_CREATED_AT,
              entry: {
                id: "context-info",
                createdAt: MESSAGE_CREATED_AT,
                label: "Session started",
                tone: "info",
              },
            },
            {
              id: item.id,
              kind: "work",
              createdAt: MESSAGE_CREATED_AT,
              entry: {
                id: item.id,
                createdAt: MESSAGE_CREATED_AT,
                runId: null,
                label: "Ran command",
                command: item.input,
                tone: "tool",
                itemType: item.type,
                toolLifecycleStatus: "completed",
                structuredPayload: item,
                projectedItem,
              },
            },
          ] as never
        }
      />,
    );

    expect(markup).toContain('data-v2-item-type="command_execution"');
    expect(markup).toContain('data-v2-item-visibility="inherited"');
    expect(markup).toContain("Received 1 update and ran 1 command");
  });

  it("formats changed file paths from the workspace root", async () => {
    activityTestState.expanded = true;
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          {
            id: "context-info-entry",
            kind: "work",
            createdAt: "2026-03-17T19:12:28.000Z",
            entry: {
              id: "context-info",
              createdAt: "2026-03-17T19:12:28.000Z",
              label: "Session started",
              tone: "info",
            },
          },
          {
            id: "entry-1",
            kind: "work",
            createdAt: "2026-03-17T19:12:28.000Z",
            entry: {
              id: "work-1",
              createdAt: "2026-03-17T19:12:28.000Z",
              label: "Updated files",
              tone: "tool",
              itemType: "file_change",
              toolLifecycleStatus: "completed",
              changedFiles: ["C:/Users/mike/dev-stuff/t3code/apps/web/src/session-logic.ts"],
            },
          },
        ]}
        workspaceRoot="C:/Users/mike/dev-stuff/t3code"
      />,
    );

    expect(markup).toContain("t3code/apps/web/src/session-logic.ts");
    expect(markup).not.toContain("C:/Users/mike/dev-stuff/t3code/apps/web/src/session-logic.ts");
  });

  it("renders review comment contexts as structured cards instead of raw tags", () => {
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          {
            id: "entry-1",
            kind: "message",
            createdAt: "2026-03-17T19:12:28.000Z",
            message: {
              id: MessageId.make("message-2"),
              role: "user",
              text: [
                '<review_comment sectionId="turn:2" sectionTitle="Turn 2" filePath="apps/web/src/lib/contextWindow.test.ts" startIndex="3" endIndex="14" rangeLabel="+47 to +58">',
                "Wadduo",
                "```diff",
                "@@ -0,0 +47,2 @@",
                '+  it("keeps valid zero-usage snapshots", () => {',
                "+    expect(snapshot).not.toBeNull();",
                "```",
                "</review_comment>",
              ].join("\n"),
              runId: null,
              createdAt: "2026-03-17T19:12:28.000Z",
              updatedAt: "2026-03-17T19:12:28.000Z",
              streaming: false,
            },
          },
        ]}
      />,
    );

    expect(markup).toContain("contextWindow.test.ts +47 to +58");
    expect(markup).toContain("lucide-message-circle");
    expect(markup).not.toContain(">Review comment<");
    expect(markup).not.toContain("&lt;review_comment");
    expect(markup).not.toContain("&lt;/review_comment&gt;");
  });

  it("renders file review comments as source code instead of diffs", () => {
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          {
            id: "entry-1",
            kind: "message",
            createdAt: "2026-03-17T19:12:28.000Z",
            message: {
              id: MessageId.make("message-source-comment"),
              role: "user",
              text: [
                '<review_comment sectionId="file:docs/plan.md" sectionTitle="File comment" filePath="docs/plan.md" startIndex="0" endIndex="1" rangeLabel="L1 to L2">',
                "Clarify this.",
                "```md",
                "# Plan",
                "- Step one",
                "```",
                "</review_comment>",
              ].join("\n"),
              runId: null,
              createdAt: "2026-03-17T19:12:28.000Z",
              updatedAt: "2026-03-17T19:12:28.000Z",
              streaming: false,
            },
          },
        ]}
      />,
    );

    expect(markup).toContain("plan.md L1 to L2");
    expect(markup).not.toContain("review_comment");
    expect(markup).not.toContain('data-testid="file-diff"');
  });

  it("collapses settled tool runs behind a generated summary toggle", () => {
    const markup = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          {
            id: "entry-1",
            kind: "work",
            createdAt: "2026-03-17T19:12:28.000Z",
            entry: {
              id: "work-1",
              createdAt: "2026-03-17T19:12:28.000Z",
              label: "Ran command",
              command: "vp lint",
              tone: "tool",
              itemType: "command_execution",
              toolLifecycleStatus: "completed",
            },
          },
          {
            id: "entry-2",
            kind: "work",
            createdAt: "2026-03-17T19:12:29.000Z",
            entry: {
              id: "work-2",
              createdAt: "2026-03-17T19:12:29.000Z",
              label: "Ran command",
              command: "vp test run",
              tone: "tool",
              itemType: "command_execution",
              toolLifecycleStatus: "completed",
            },
          },
        ]}
      />,
    );

    expect(markup).toContain("Ran 2 commands");
    expect(markup).toContain('aria-expanded="false"');
    // Entries stay hidden until the toggle expands the group.
    expect(markup).not.toContain("vp lint");
  });

  it.each([
    [
      "**Viewing image first** with *care*, ~~old~~ `code` and [context](https://example.com)",
      "Viewing image first with care, old code and context",
      1,
    ],
    ["first paragraph\n\nsecond paragraph", "first paragraph second paragraph", 0],
    ["- first\n- second", "first second", 0],
    ["first  \nsecond", "first second", 0],
    ["![image description](image.png)", "image description", 0],
    ["![](image.png)", "Thought", 0],
    ["---", "Thought", 0],
  ] as const)(
    "shows plain text for a V2 reasoning preview: %s",
    async (markdown, expected, strongCount) => {
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      vi.stubGlobal("requestAnimationFrame", () => 0);
      vi.stubGlobal("cancelAnimationFrame", () => {});
      activityTestState.expanded = true;
      let renderer: ReactTestRenderer | undefined;
      try {
        await act(() => {
          renderer = create(
            <MessagesTimeline
              {...buildProps()}
              timelineEntries={[
                {
                  id: "reasoning-preview",
                  kind: "work",
                  createdAt: MESSAGE_CREATED_AT,
                  entry: {
                    id: "reasoning-preview",
                    createdAt: MESSAGE_CREATED_AT,
                    label: markdown,
                    detail: markdown,
                    tone: "thinking",
                    itemType: "reasoning",
                    toolLifecycleStatus: "completed",
                  },
                },
              ]}
            />,
          );
        });
        const previewText = () =>
          renderer!.root
            .findAllByType("span")
            .flatMap((node) => node.findAll(() => true))
            .flatMap((node) => node.children)
            .filter((child) => typeof child === "string")
            .join(" ");
        expect(previewText()).toContain(expected);
        expect(renderer!.root.findAllByType("strong")).toHaveLength(0);
        const row = () =>
          renderer!.root.findAll(
            (node) =>
              node.type === "div" &&
              node.props.role === "button" &&
              typeof node.props["aria-expanded"] === "boolean",
          )[0]!;
        await act(() => row().props.onClick());
        expect(renderer!.root.findAllByType("strong")).toHaveLength(strongCount);
        await act(() => row().props.onClick());
        expect(previewText()).toContain(expected);
        expect(renderer!.root.findAllByType("strong")).toHaveLength(0);
      } finally {
        await act(() => renderer?.unmount());
      }
    },
  );

  it.each(["Enter", " "])("keeps expanded details open for a descendant's %s key", async (key) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    activityTestState.expanded = true;
    let renderer: ReactTestRenderer | undefined;
    try {
      await act(() => {
        renderer = create(
          <MessagesTimeline
            {...buildProps()}
            timelineEntries={[
              {
                id: "reasoning-link",
                kind: "work",
                createdAt: MESSAGE_CREATED_AT,
                entry: {
                  id: "reasoning-link",
                  createdAt: MESSAGE_CREATED_AT,
                  label: "Read the docs",
                  detail: "[Documentation](https://example.com)",
                  tone: "thinking",
                  itemType: "reasoning",
                  toolLifecycleStatus: "completed",
                },
              },
            ]}
          />,
        );
      });
      const row = () =>
        renderer!.root.findAll(
          (node) =>
            node.type === "div" &&
            node.props.role === "button" &&
            typeof node.props["aria-expanded"] === "boolean",
        )[0]!;
      await act(() => row().props.onClick());
      expect(renderer!.root.findAllByType("a")).toHaveLength(1);
      const currentTarget = {};
      const preventDefault = vi.fn();
      await act(() => row().props.onKeyDown({ key, currentTarget, target: {}, preventDefault }));
      expect(row().props["aria-expanded"]).toBe(true);
      expect(renderer!.root.findAllByType("a")).toHaveLength(1);
      expect(preventDefault).not.toHaveBeenCalled();
      await act(() =>
        row().props.onKeyDown({ key, currentTarget, target: currentTarget, preventDefault }),
      );
      expect(row().props["aria-expanded"]).toBe(false);
    } finally {
      await act(() => renderer?.unmount());
    }
  });

  it("expands and collapses a tool call through its header", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    let renderer: ReactTestRenderer | undefined;
    try {
      await act(() => {
        renderer = create(
          <MessagesTimeline
            {...buildProps()}
            timelineEntries={[
              {
                id: "entry-standalone",
                kind: "work",
                createdAt: MESSAGE_CREATED_AT,
                entry: {
                  id: "work-standalone",
                  createdAt: MESSAGE_CREATED_AT,
                  toolCallId: "call-standalone",
                  label: "Run lint",
                  tone: "tool",
                  itemType: "command_execution",
                  command: "pnpm lint",
                  toolLifecycleStatus: "completed",
                },
              },
            ]}
          />,
        );
      });
      await act(() => renderer!.root.findByProps({ "aria-expanded": false }).props.onClick());
      const expanded = renderer!.root.findAll(
        (node) => node.type === "div" && node.props["aria-expanded"] === true,
      )[0]!;
      expect(expanded).toBeDefined();
      await act(() => expanded.props.onClick());
      expect(
        renderer!.root.findAll(
          (node) => node.type === "div" && node.props["aria-expanded"] === true,
        ),
      ).toHaveLength(0);
    } finally {
      await act(() => renderer?.unmount());
    }
  });
});

describe("team board note icon", () => {
  it("board notes wear the Team board pill's glyph; other system notes keep the app mark", async () => {
    const { workEntryIconName } = await import("./MessagesTimeline");
    const { deriveTimelineEntriesFromVisibleTurnItems } = await import("../../session-logic");
    const { TurnItemId } = await import("@t3tools/contracts");
    const DateTime = await import("effect/DateTime");
    const now = DateTime.makeUnsafe("2026-11-27T22:00:00Z");
    const note = (messageId: string) => {
      const item = {
        threadId: ThreadId.make("lead"),
        runId: RunId.make("run"),
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        status: "completed" as const,
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        id: TurnItemId.make(`turn-item:message:${encodeURIComponent(messageId)}`),
        ordinal: 0,
        type: "notification" as const,
        source: { kind: "system" as const },
        outcome: "updated" as const,
        summary: "Team board: Neon will conflict in rules.ts",
      };
      const [entry] = deriveTimelineEntriesFromVisibleTurnItems({
        optimisticMessages: [],
        visibleTurnItems: [
          {
            item,
            position: 0,
            visibility: "local",
            sourceThreadId: item.threadId,
            sourceItemId: item.id,
          },
        ],
      });
      return entry?.kind === "work" ? workEntryIconName(entry.entry) : null;
    };
    expect(note("team-board:n1")).toBe("messages-square");
    expect(note("other-system-note")).toBe("t3-code");
  });
});
