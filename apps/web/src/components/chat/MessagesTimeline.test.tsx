import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { expandDebugCommand } from "@t3tools/shared/debugCommand";
// @vitest-environment jsdom

import {
  ApprovalRequestId,
  CheckpointRef,
  ComposerContextId,
  EnvironmentId,
  MessageId,
  PlanId,
  ProjectId,
  RunId,
  ThreadId,
  WorkflowId,
  type OrchestrationMessageContext,
  type OrchestrationV2ThreadProjection,
  type TurnItemId,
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
import { useAttachmentUploadStore } from "../../lib/attachmentUploadQueue";
import type { AttachmentUploadState } from "../../lib/attachmentUploadState";
import type { TimelineEntry, WorkLogEntry } from "../../session-logic";
import { makeStreamingTimelineFixture } from "../../test-fixtures";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { shouldUseRestingComposerLayout } from "../composerFooterLayout";
import { useComposerFocusState } from "./useComposerFocusState";
import { KeptChatPane } from "./KeptChatPane";
import { ThreadFindTimelineContext } from "./ThreadFindProvider";
import { collectThreadFindRanges } from "./threadFindHighlights";
import { TIMELINE_ARRIVAL_MS } from "./timelineArrivals";
import { rememberTimelinePosition } from "./timelineScrollAnchoring";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { LegendListRef } from "@legendapp/list/react";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";
import { environmentThreadDetails } from "../../state/threads";
import { environmentSummaries } from "../../state/presentation";

const activityTestState = vi.hoisted(() => ({
  expanded: false,
  expandedRuns: false,
  subagentTooltips: false,
}));

/** Draws of the timeline itself, which reads this once per draw. */
const timelineDraws = vi.hoisted(() => ({ count: 0 }));
vi.mock("./KeptChatPane", async (importOriginal) => {
  const original = await importOriginal<typeof import("./KeptChatPane")>();
  return {
    ...original,
    useKeptChatPaneHidden: () => {
      timelineDraws.count++;
      return original.useKeptChatPaneHidden();
    },
  };
});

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
  onRowRender: undefined as ((id: string) => void) | undefined,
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
          <div key={props.keyExtractor(item)}>
            {legendListTestState.onRowRender ? (
              <Profiler id={item.id} onRender={legendListTestState.onRowRender}>
                {props.renderItem({ item })}
              </Profiler>
            ) : (
              props.renderItem({ item })
            )}
          </div>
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

const diffViewer = vi.hoisted(() => ({ loaded: false }));
vi.mock("@pierre/diffs/react", () => {
  diffViewer.loaded = true;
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
    addEventListener: () => {},
    removeEventListener: () => {},
  });
}

// Static markup otherwise uses the unhydrated server snapshot and masks every name.
vi.mock("../../hooks/useSettings", async (original) => ({
  ...(await original<typeof import("../../hooks/useSettings")>()),
  useClientSettingsHydrated: () => true,
}));
beforeEach(stubDomGlobals);
// Load the chat graph outside the hook budget, which should measure test setup rather than
// cold Vite transforms. matchMedia must be available before the timeline's dependencies load.
Object.defineProperty(window, "matchMedia", { value: matchMedia, configurable: true });
({ MessagesTimeline } = await import("./MessagesTimeline"));
const loadedWithTimeline = diffViewer.loaded;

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

function createLiveTimeline(overrides: { workspaceRoot?: string } = {}) {
  vi.unstubAllGlobals();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", () => 0);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.useFakeTimers();
  const host = document.createElement("div");
  const root = createRoot(host);
  const props = { ...buildProps(), ...overrides };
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
  it("loads the diff viewer for a review comment without making every chat load it", async () => {
    expect(loadedWithTimeline).toBe(false);
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const comment = buildUserTimelineEntry(
      [
        '<review_comment sectionId="turn:1" sectionTitle="Turn 1" filePath="src/example.ts" startIndex="0" endIndex="1" rangeLabel="+1">',
        "Change this",
        "```diff",
        "@@ -0,0 +1 @@",
        "+const n = 1;",
        "```",
        "</review_comment>",
      ].join("\n"),
    );
    try {
      await act(() =>
        root.render(<MessagesTimeline {...buildProps()} timelineEntries={[comment]} />),
      );
      await vi.dynamicImportSettled();
      expect(diffViewer.loaded).toBe(true);
      const button = host.querySelector<HTMLButtonElement>('button[aria-label^="Review comment"]');
      await act(() => button!.click());
      expect(document.querySelector('[data-testid="file-diff"]')?.textContent).toContain(
        "example.ts",
      );
    } finally {
      await act(() => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ["failed", "Failed"],
    ["interrupted", "Stopped"],
  ] as const)("says how a turn that just ended %s went", async (status, label) => {
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const host = document.createElement("div");
    const root = createRoot(host);
    const props = buildProps();
    const entries = [buildUserTimelineEntry("First prompt")];
    const runId = RunId.make("run-1");
    const run = { runId, startedAt: MESSAGE_CREATED_AT };
    try {
      await act(() =>
        root.render(
          <MessagesTimeline
            {...props}
            isWorking
            runningRunId={runId}
            activeTurnStartedAt={MESSAGE_CREATED_AT}
            latestRun={{ ...run, status: "running", completedAt: null }}
            timelineEntries={entries}
          />,
        ),
      );
      await act(() =>
        root.render(
          <MessagesTimeline
            {...props}
            mascotState="failed"
            latestRun={{ ...run, status, completedAt: MESSAGE_CREATED_AT }}
            timelineEntries={entries}
          />,
        ),
      );
      expect(host.querySelector('[data-timeline-row-kind="working"]')?.textContent).toBe(label);
    } finally {
      await act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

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

  it("animates a new chat's first prompt, and ends that without drawing the timeline again", async () => {
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const host = document.createElement("div");
    const root = createRoot(host);
    const props = buildProps();
    try {
      await act(() => root.render(<MessagesTimeline {...props} timelineEntries={[]} />));
      expect(host.querySelector("[data-empty-chat-hint]")).not.toBeNull();
      const prompt = [buildUserTimelineEntry("First prompt")];
      await act(() => root.render(<MessagesTimeline {...props} timelineEntries={prompt} />));
      expect(host.querySelector("[data-arrived]")?.textContent).toContain("First prompt");
      timelineDraws.count = 0;
      await act(() => vi.advanceTimersByTime(TIMELINE_ARRIVAL_MS));
      expect(host.querySelector("[data-arrived]")).toBeNull();
      expect(timelineDraws.count).toBe(0);
    } finally {
      await act(() => root.unmount());
      vi.useRealTimers();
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
    const draws: string[] = [];
    legendListTestState.onRowRender = (id) => draws.push(id);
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
      draws.length = 0;
      await act(() => vi.advanceTimersByTime(TIMELINE_ARRIVAL_MS));
      expect(host.querySelector("[data-arrived]")).toBeNull();
      expect(new Set(draws)).toEqual(new Set(["live-reply"]));
      expect(host.textContent).toContain("Live reply");
    } finally {
      legendListTestState.onRowRender = undefined;
      await act(() => root.unmount());
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("copies messages as Markdown when the selection starts beside them, without their times", async () => {
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const reply = buildAssistantTimelineEntry("Use **this**:\n\n- one\n- two");
    const entries = [
      buildUserTimelineEntry("Which one?"),
      { ...reply, id: "reply", message: { ...reply.message, id: MessageId.make("reply") } },
    ];
    const copy = (from: Node, to: Node) => {
      window.getSelection()!.setBaseAndExtent(from, 0, to, to.childNodes.length);
      const copied: Record<string, string> = {};
      const event = new Event("copy", { bubbles: true, cancelable: true });
      Object.assign(event, {
        clipboardData: {
          setData: (type: string, value: string) => (copied[type] = value),
          getData: (type: string) => copied[type] ?? "",
        },
      });
      // The browser sends the event to where the selection starts.
      from.dispatchEvent(event);
      return copied;
    };
    try {
      await act(() =>
        root.render(<MessagesTimeline {...buildProps()} timelineEntries={entries} />),
      );
      const row = (id: string) => host.querySelector(`[data-timeline-row-id="${id}"]`)!;
      const sentAt = row(entries[0]!.id).querySelector('[data-message-actions="user"] p')!;
      expect(sentAt.textContent).toMatch(/\d:\d\d/);
      expect(copy(sentAt, row("reply"))["text/plain"]).toBe("Use **this**:\n\n- one\n- two");

      const both = copy(row(entries[0]!.id), row("reply"));
      expect(both["text/plain"]).toBe("Which one?\n\nUse **this**:\n\n- one\n- two");
      expect(both["text/html"]).toContain("<strong>this</strong>");
      expect(both["text/html"]).not.toMatch(/\d:\d\d|position:/);
      // Nothing of a message is selected, so the browser copies as it always does.
      expect(copy(sentAt, sentAt)).toEqual({});
    } finally {
      window.getSelection()!.removeAllRanges();
      await act(() => root.unmount());
      host.remove();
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

  it("keeps a second Discord reply's date and time in its author line, clear of the avatar", async () => {
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers();
    vi.setSystemTime(new Date(MESSAGE_CREATED_AT));
    const host = document.createElement("div");
    const root = createRoot(host);
    const entries = ["First reply", "Next reply"].map((id) => {
      const entry = buildAssistantTimelineEntry(id);
      return { ...entry, id, message: { ...entry.message, id: MessageId.make(id) } };
    });
    setUiModePreference("discord");
    try {
      await act(() =>
        root.render(<MessagesTimeline {...buildProps()} timelineEntries={entries} />),
      );
      const times = [...host.querySelectorAll("[data-dc-message-header] time")].map(
        (time) => time.textContent,
      );
      expect(times).toEqual([
        expect.stringContaining("Today at"),
        expect.stringContaining("Today at"),
      ]);
    } finally {
      await act(() => root.unmount());
      setUiModePreference("default");
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it.each(["default", "discord"] as const)(
    "moves an open chat's days and times on at midnight in %s mode",
    async (uiMode) => {
      vi.unstubAllGlobals();
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      vi.useFakeTimers();
      vi.setSystemTime(new Date(2026, 2, 17, 23, 58, 30));
      const host = document.createElement("div");
      const root = createRoot(host);
      const at = (id: string, date: Date): TimelineEntry => {
        const entry = buildUserTimelineEntry(id);
        const createdAt = date.toISOString();
        return {
          ...entry,
          id,
          createdAt,
          message: { ...entry.message, id: MessageId.make(id), createdAt, updatedAt: createdAt },
        };
      };
      const entries = [
        at("earlier", new Date(2026, 2, 16, 12)),
        at("evening", new Date(2026, 2, 17, 21, 5)),
      ];
      const dividers = () =>
        [...host.querySelectorAll('[data-timeline-divider="day"]')].map((node) => node.textContent);
      const eveningTime = () =>
        host.querySelector('[data-timeline-row-id="evening"]')!.textContent!.match(/yesterday/i) !==
        null;
      setUiModePreference(uiMode);
      try {
        await act(() =>
          root.render(<MessagesTimeline {...buildProps()} timelineEntries={entries} />),
        );
        expect(dividers()).toEqual(["Yesterday", "Today"]);
        expect(eveningTime()).toBe(false);
        await act(() => vi.advanceTimersByTimeAsync(2 * 60_000));
        expect(dividers()).toEqual([expect.stringMatching(/16/), "Yesterday"]);
        expect(eveningTime()).toBe(true);
      } finally {
        await act(() => root.unmount());
        setUiModePreference("default");
        vi.useRealTimers();
        vi.unstubAllGlobals();
      }
    },
  );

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

  it("lands at the measured end if the opening scroll overshot a shorter list", async () => {
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const root = createRoot(document.createElement("div"));
    const props = buildProps();
    // Before the final measurements, the browser clamped 3813 to 3625. The actual
    // last row needs a scroll of 3639, but the list still reports its estimate.
    const state = { scroll: 3813, contentLength: 4487, scrollLength: 848 };
    let scrollTop = 3625;
    const list = {
      getState: () => state,
      scrollToEnd: () => {
        scrollTop = state.contentLength - state.scrollLength;
      },
    };
    try {
      await act(() =>
        root.render(
          <MessagesTimeline {...props} timelineEntries={[buildUserTimelineEntry("last")]} />,
        ),
      );
      props.listRef.current = list as unknown as LegendListRef;
      await act(() => legendListTestState.onLoad?.());
      expect(scrollTop).toBe(3639);
      // A reader who scrolls up never overshoots the measured end.
      state.scroll = scrollTop = 3000;
      await act(() => legendListTestState.onLoad?.());
      expect(scrollTop).toBe(3000);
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

  it("keeps a turn's steps open when the agent wakes for another turn", async () => {
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const host = document.createElement("div");
    const root = createRoot(host);
    const [first, second] = [RunId.make("first-run"), RunId.make("second-run")];
    const prompt = buildUserTimelineEntry("Check the build");
    const answer = buildAssistantTimelineEntry("Built");
    const work = (id: string, runId: RunId): TimelineEntry => ({
      kind: "work",
      id,
      createdAt: MESSAGE_CREATED_AT,
      entry: {
        id,
        runId,
        createdAt: MESSAGE_CREATED_AT,
        label: "Ran command",
        command: `build ${id}`,
        tone: "tool",
        itemType: "command_execution",
        toolLifecycleStatus: "completed",
      },
    });
    const settled: TimelineEntry[] = [
      { ...prompt, id: "prompt", message: { ...prompt.message, runId: first } },
      work("step-1", first),
      {
        ...answer,
        id: "answer",
        message: { ...answer.message, id: MessageId.make("answer"), runId: first },
      },
    ];
    const latestRun = (runId: RunId, status: "running" | "completed") => ({
      runId,
      status,
      startedAt: MESSAGE_CREATED_AT,
      completedAt: status === "running" ? null : MESSAGE_CREATED_AT,
    });
    try {
      await act(() =>
        root.render(
          <MessagesTimeline
            {...buildProps()}
            timelineEntries={settled}
            latestRun={latestRun(first, "completed")}
          />,
        ),
      );
      expect(host.textContent).not.toContain("build step-1");
      await act(() => host.querySelector<HTMLButtonElement>("[data-turn-fold] button")!.click());
      expect(host.textContent).toContain("build step-1");
      await act(() =>
        root.render(
          <MessagesTimeline
            {...buildProps()}
            isWorking
            runningRunId={second}
            timelineEntries={[
              ...settled,
              {
                kind: "work",
                id: "wake",
                createdAt: MESSAGE_CREATED_AT,
                entry: {
                  id: "wake",
                  runId: second,
                  createdAt: MESSAGE_CREATED_AT,
                  label: "Timer went off",
                  tone: "info",
                  itemType: "notification",
                },
              },
            ]}
            latestRun={latestRun(second, "running")}
          />,
        ),
      );
      expect(host.textContent).toContain("Timer went off");
      expect(host.textContent).toContain("build step-1");
    } finally {
      await act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ["Claude was killed by signal SIGKILL.", null, "Claude stopped unexpectedly"],
    ["Codex exited unexpectedly with code 101.", null, "Codex stopped unexpectedly"],
    ["Pi process exited unexpectedly with code 0.", null, "Pi stopped unexpectedly"],
    [
      "The agent's program stopped unexpectedly after signal SIGKILL. Try again to go on.",
      null,
      "The agent stopped unexpectedly",
    ],
    [
      "The agent's program stopped unexpectedly with code 1. Try again to go on.",
      null,
      "The agent stopped unexpectedly",
    ],
    ["Codex stopped unexpectedly (out of memory).", null, "Codex ran out of memory"],
    ["Killed: out of memory.", "oom_kill", "The agent ran out of memory"],
  ])("explains %s once and keeps the original in Error details", async (message, code, reason) => {
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const host = document.createElement("div");
    const root = createRoot(host);
    const item = {
      id: "exit",
      type: "error",
      status: "failed",
      title: "Provider error",
      runId: null,
      failure: {
        class: "provider_error",
        message,
        code,
        // The server can learn about a memory kill after the first diagnosis.
        summary: code
          ? "Claude was killed by signal SIGKILL. Try again to go on."
          : message.endsWith(" Try again to go on.")
            ? message
            : `${message} Try again to go on.`,
      },
    };
    const row: TimelineEntry = {
      id: item.id,
      kind: "work",
      createdAt: MESSAGE_CREATED_AT,
      entry: {
        id: item.id,
        createdAt: MESSAGE_CREATED_AT,
        label: item.title,
        tone: "info",
        itemType: "error",
        toolLifecycleStatus: "failed",
        projectedItem: { visibility: "local", item } as never,
      },
    };
    try {
      await act(async () =>
        root.render(<MessagesTimeline {...buildProps()} timelineEntries={[row]} />),
      );
      expect(host.textContent).toContain(`${reason}. Check what it finished, then try again.`);
      expect(host.querySelector("details pre")?.textContent).toBe(message);
      expect(host.querySelector("details")?.open).toBe(false);
      expect(host.textContent).not.toContain("Provider error");
      // Only the details keep the agent's own words.
      host.querySelector("details")?.remove();
      expect(host.textContent).not.toContain("Try again to go on.");
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("opens an error's details in place, and keeps them open when the row leaves and returns", async () => {
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const props = { ...buildProps(), routeThreadKey: "environment-local:error-details" };
    const failure: TimelineEntry = {
      kind: "work",
      id: "failure",
      createdAt: MESSAGE_CREATED_AT,
      entry: {
        id: "failure",
        createdAt: MESSAGE_CREATED_AT,
        label: "The agent stopped",
        tone: "info",
        itemType: "error",
        toolLifecycleStatus: "failed",
        projectedItem: {
          item: {
            id: "failure",
            type: "error",
            status: "failed",
            title: null,
            runId: null,
            parentItemId: null,
            failure: {
              class: "provider_error",
              message: "Every line of the long answer",
              summary: "The service is busy",
              code: null,
              retryable: true,
            },
          },
        } as never,
      },
    };
    const render = (withFailure: boolean) =>
      root.render(
        <MessagesTimeline
          {...props}
          timelineEntries={[buildUserTimelineEntry("Go on"), ...(withFailure ? [failure] : [])]}
        />,
      );
    const details = () => host.querySelector("details")!;
    const following = () =>
      host
        .querySelector('[data-testid="legend-list"]')!
        .getAttribute("data-maintain-scroll-at-end");
    try {
      await act(() => render(true));
      expect(details().open).toBe(false);
      expect(following()).toBe("enabled");
      await act(() => {
        host.querySelector("summary")!.click();
        details().open = true;
        details().dispatchEvent(new Event("toggle"));
      });
      // Held in place, so the list does not run to the end of what just opened.
      expect(following()).toBeNull();
      expect(details().open).toBe(true);
      await act(() => render(false));
      expect(host.querySelector("details")).toBeNull();
      await act(() => render(true));
      expect(details().open).toBe(true);
    } finally {
      await act(() => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it.each(["visible", "undone"])("fills a gap with the last turn %s", async (last) => {
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const host = document.createElement("div");
    const root = createRoot(host);
    const point = (ordinal: number) => ({ id: `item-${ordinal}` as TurnItemId, ordinal });
    const entry = (ordinal: number) => {
      const user = buildUserTimelineEntry(`Question ${ordinal}`);
      return {
        ...user,
        id: `user-${ordinal}`,
        message: { ...user.message, id: MessageId.make(`user-${ordinal}`) },
        projectedItem: { item: { ...point(ordinal), type: "user_message" } } as never,
      };
    };
    function Chat() {
      const [next, show] = useState(false);
      return (
        <MessagesTimeline
          {...buildProps()}
          timelineEntries={[1, ...(next ? [2] : []), ...(last === "visible" ? [3] : [])].map(entry)}
          historyControls={
            next
              ? undefined
              : {
                  hasMoreHistory: true,
                  historyCursor: "c3",
                  loading: false,
                  error: null,
                  windows: [
                    { first: point(1), next: point(2), cursor: null },
                    { first: point(3), next: null, cursor: "c3" },
                  ],
                  onLoadEarlier: (target) => {
                    if (target === "item-2") show(true);
                  },
                }
          }
        />
      );
    }
    try {
      await act(() => root.render(<Chat />));
      expect(host.textContent).not.toContain("Load earlier turns");
      const more = host.querySelector<HTMLButtonElement>('button[aria-label="Load more turns"]');
      expect(more).not.toBeNull();
      await act(() => more!.click());
      if (last === "visible")
        expect(host.textContent).toMatch(/Question 1.*Question 2.*Question 3/s);
      else {
        expect(host.textContent).toMatch(/Question 1.*Question 2/s);
        expect(host.textContent).not.toContain("Question 3");
      }
      expect(host.textContent).not.toContain("Load more turns");
    } finally {
      await act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("retries scrolling into a gap after an offline error clears", async () => {
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const host = document.createElement("div");
    const root = createRoot(host);
    const point = (ordinal: number) => ({ id: `item-${ordinal}` as TurnItemId, ordinal });
    const entry = (ordinal: number) => {
      const user = buildUserTimelineEntry(`Question ${ordinal}`);
      return {
        ...user,
        id: `user-${ordinal}`,
        message: { ...user.message, id: MessageId.make(`user-${ordinal}`) },
        projectedItem: { item: { ...point(ordinal), type: "user_message" } } as never,
      };
    };
    const windows = [
      { first: point(1), next: point(2), cursor: null },
      { first: point(9), next: null, cursor: "c9" },
    ];
    const onLoadEarlier = vi.fn();
    const listRef = {
      current: {
        getState: () => ({
          data: legendListTestState.data,
          scroll: 100,
          scrollLength: 500,
          contentLength: 1000,
          start: 0,
          end: 1,
          positionAtIndex: (index: number) => index * 500,
        }),
        getScrollableNode: () => host.querySelector<HTMLElement>('[data-testid="legend-list"]'),
      } as unknown as LegendListRef,
    };
    const render = (error: string | null) =>
      root.render(
        <MessagesTimeline
          {...buildProps()}
          listRef={listRef}
          timelineEntries={[1, 9].map(entry)}
          historyControls={{
            hasMoreHistory: true,
            historyCursor: "c9",
            loading: false,
            error,
            windows,
            onLoadEarlier,
          }}
        />,
      );
    try {
      await act(() => render(null));
      const container = host.querySelector<HTMLElement>('[data-testid="legend-list"]');
      expect(container).not.toBeNull();
      // First downward wheel near the gap triggers a read.
      await act(() => {
        container!.dispatchEvent(new WheelEvent("wheel", { deltaY: 120, bubbles: true }));
      });
      expect(onLoadEarlier).toHaveBeenCalledTimes(1);
      // Offline error occurs, then clears on reconnect while windows stays the same reference.
      await act(() => render("Computer is not connected."));
      await act(() => render(null));
      // Scrolling near the gap again must retry instead of staying wedged.
      await act(() => {
        container!.dispatchEvent(new WheelEvent("wheel", { deltaY: 120, bubbles: true }));
      });
      expect(onLoadEarlier).toHaveBeenCalledTimes(2);
    } finally {
      await act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("opens a cited reply beyond the loaded turns, even with a later page in flight", async () => {
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const host = document.createElement("div");
    const root = createRoot(host);
    const props = buildProps();
    const source = buildAssistantTimelineEntry("The amber toolkit was held at the gate.");
    const last = buildAssistantTimelineEntry("Today's delivery is complete.");
    const recent = {
      ...last,
      id: "last",
      message: { ...last.message, id: MessageId.make("last") },
    };
    const request = {
      key: "from-another-chat",
      citation: {
        version: 1 as const,
        environmentId: ACTIVE_THREAD_ENVIRONMENT_ID,
        threadId: ThreadId.make("thread-1"),
        messageId: source.message.id,
        text: "amber toolkit",
        start: 4,
        end: 17,
        prefix: "The ",
        suffix: " was held at the gate.",
      },
    };
    const reads: Array<string | undefined> = [];
    function Chat({ loading }: { loading: boolean }) {
      const [entries, show] = useState<TimelineEntry[]>([recent]);
      return (
        <MessagesTimeline
          {...props}
          timelineEntries={entries}
          citationRequest={request}
          historyControls={{
            hasMoreHistory: true,
            historyCursor: "middle",
            error: null,
            loading,
            onLoadEarlier: (target) => {
              reads.push(target);
              if (target === source.message.id) show([source, recent]);
            },
          }}
        />
      );
    }
    try {
      await act(() => root.render(<Chat loading />));
      expect(reads).toEqual([]);
      await act(() => root.render(<Chat loading={false} />));
      expect(host.textContent).toContain(source.message.text);
      expect(reads).toEqual([source.message.id]);
    } finally {
      await act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("lands on the requested message when run history opens a chat before its first layout", async () => {
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const host = document.createElement("div");
    const root = createRoot(host);
    const props = buildProps();
    const viewport = document.createElement("div");
    const item = {
      sourceThreadId: ThreadId.make("thread-1"),
      sourceItemId: "scheduled" as TurnItemId,
    };
    const scheduled = {
      ...buildUserTimelineEntry("Saved edit"),
      projectedItem: { ...item, item: { id: item.sourceItemId, type: "user_message" } } as never,
    };
    let measured = false;
    let animatedJump: boolean | undefined;
    props.listRef.current = {
      getScrollableNode: () => viewport,
      getState: () => ({
        data: [],
        scroll: 900_000,
        scrollLength: 900,
        positionAtIndex: () => 1000,
      }),
      scrollToIndex: async ({ index, animated }: { index: number; animated: boolean }) => {
        animatedJump = animated;
        viewport.scrollTop = measured ? index * 1000 : 0;
      },
    } as unknown as LegendListRef;
    try {
      await act(() =>
        root.render(
          <MessagesTimeline
            {...props}
            timelineEntries={[EARLIER_PROMPT, scheduled]}
            mediaJump={{ item, sequence: 1, highlight: true }}
          />,
        ),
      );
      expect(host.querySelector("[data-search-jump-highlight]")).toBeNull();
      measured = true;
      await act(() => legendListTestState.onLoad?.());
      expect(viewport.scrollTop).toBe(1000);
      expect(animatedJump).toBe(false);
      expect(host.querySelector("[data-search-jump-highlight]")?.textContent).toContain(
        "Saved edit",
      );
    } finally {
      await act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("opens an imported turn to show the picture a jump asks for", async () => {
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const host = document.createElement("div");
    const root = createRoot(host);
    const props = buildProps();
    const threadId = ThreadId.make("thread-1");
    const prompt = buildUserTimelineEntry("Look at the page");
    const answer = buildAssistantTimelineEntry("Looks right");
    const shots: TimelineEntry[] = [1, 2].map((index) => ({
      kind: "work",
      id: `shot-${index}`,
      createdAt: MESSAGE_CREATED_AT,
      entry: {
        id: `shot-${index}`,
        createdAt: MESSAGE_CREATED_AT,
        label: "Ran command",
        command: `screenshot page-${index}`,
        tone: "tool",
        itemType: "command_execution",
        toolLifecycleStatus: "completed",
        projectedItem: {
          position: index,
          visibility: "local",
          sourceThreadId: threadId,
          sourceItemId: `shot-${index}`,
          item: { id: `shot-${index}`, type: "command_execution", runId: null },
        } as never,
      },
    }));
    const timelineEntries: TimelineEntry[] = [
      { ...prompt, id: "prompt" },
      ...shots,
      { ...answer, id: "answer", message: { ...answer.message, id: MessageId.make("answer") } },
    ];
    const render = (jumping: boolean) =>
      root.render(
        <MessagesTimeline
          {...props}
          timelineEntries={timelineEntries}
          mediaJump={
            jumping
              ? {
                  sequence: 1,
                  item: { sourceThreadId: threadId, sourceItemId: "shot-2" as TurnItemId },
                }
              : null
          }
        />,
      );
    try {
      await act(() => render(false));
      expect(host.textContent).not.toContain("screenshot page-2");
      await act(() => render(true));
      expect(host.textContent).toContain("screenshot page-2");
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

  it("says how much of a sent file has arrived, and claims no work until the message has", async () => {
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    const root = createRoot(host);
    const environmentId = ACTIVE_THREAD_ENVIRONMENT_ID;
    const film = {
      type: "file" as const,
      id: "film",
      name: "film.mov",
      mimeType: "video/quicktime",
      sizeBytes: 100,
    };
    const show = (upload: AttachmentUploadState) =>
      act(async () => useAttachmentUploadStore.setState({ uploadsByImageId: { film: upload } }));
    try {
      await show({ status: "uploading", environmentId, progress: 0.4 });
      await act(async () =>
        root.render(
          <MessagesTimeline
            {...buildProps()}
            isWorking
            isSending
            sendingAttachments={[film]}
            activeTurnStartedAt={MESSAGE_CREATED_AT}
            timelineEntries={[buildUserTimelineEntry("Cut the silence")]}
          />,
        ),
      );
      expect(host.textContent).toContain("Uploading 40%");
      await show({ status: "uploading", environmentId, progress: 0.75 });
      expect(host.textContent).toContain("Uploading 75%");
      await show({ status: "ready", environmentId, attachmentId: "arrived" });
      expect(host.textContent).toContain("Sending…");
      expect(host.textContent).not.toMatch(/Working|Thinking/);
    } finally {
      await act(async () => root.unmount());
      useAttachmentUploadStore.setState({ uploadsByImageId: {} });
      vi.unstubAllGlobals();
    }
  });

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

  it("names the file of a lone read from the project folder, as a group of reads does", async () => {
    const runId = RunId.make("lone-read");
    const root = "/home/me/worktrees/shop";
    const read = (id: string, running = false): TimelineEntry => ({
      kind: "work",
      id,
      createdAt: MESSAGE_CREATED_AT,
      entry: {
        id,
        runId,
        createdAt: MESSAGE_CREATED_AT,
        label: "Read",
        tone: "tool",
        itemType: "dynamic_tool",
        toolLifecycleStatus: running ? "inProgress" : "completed",
        structuredPayload: {
          type: "dynamic_tool",
          toolName: "Read",
          input: { file_path: `${root}/src/cart.ts` },
        } as never,
      },
    });
    const reply: TimelineEntry = {
      kind: "message",
      id: "reply",
      createdAt: MESSAGE_CREATED_AT,
      message: {
        id: MessageId.make("reply"),
        runId,
        role: "assistant",
        text: "Now the tests.",
        createdAt: MESSAGE_CREATED_AT,
        updatedAt: MESSAGE_CREATED_AT,
        streaming: false,
      },
    };
    const timeline = createLiveTimeline({ workspaceRoot: root });
    try {
      // Browser Find cannot join text across flex items. Exclude decorative copies.
      const labels = (excludeSelector = "[inert]") => {
        const walker = document.createTreeWalker(timeline.host, NodeFilter.SHOW_TEXT);
        const found: string[] = [];
        while (walker.nextNode()) {
          const node = walker.currentNode;
          if (
            node.textContent?.includes("cart.ts") &&
            !node.parentElement?.closest(excludeSelector)
          )
            found.push(node.textContent);
        }
        return found;
      };
      await timeline.render(runId, [read("read", true)]);
      expect(labels()).toEqual(["Read shop/src/cart.ts…"]);
      expect(labels('[aria-hidden="true"]')).toEqual(["Read shop/src/cart.ts…"]);
      expect(timeline.slot().textContent).not.toContain(root);
      await timeline.render(runId, [read("read"), reply]);
      expect(labels()).toEqual(["Read shop/src/cart.ts"]);
      expect(labels('[aria-hidden="true"]')).toEqual(["Read shop/src/cart.ts"]);
      expect(timeline.host.querySelector('[inert][aria-hidden="true"]')?.className).not.toContain(
        "contents",
      );
      expect(timeline.host.textContent).toContain("Read shop/src/cart.ts");
      expect(timeline.host.textContent).not.toContain(root);
    } finally {
      await timeline.dispose();
    }
  });

  it("counts thinking from when the agent's own subagent finished, not from before it", async () => {
    const timeline = createLiveTimeline();
    const runId = RunId.make("subagent-run");
    const start = Date.now();
    const at = (ms: number) => DateTime.makeUnsafe(start + ms);
    const subagent = (completedAt: number | null, origin = "provider_native"): TimelineEntry => ({
      kind: "event",
      id: "subagent",
      createdAt: MESSAGE_CREATED_AT,
      projectedItem: {
        position: 0,
        visibility: "local",
        sourceThreadId: "thread-1",
        sourceItemId: "subagent",
        item: {
          id: "subagent",
          type: "subagent",
          threadId: "thread-1",
          runId,
          providerTurnId: null,
          parentItemId: null,
          status: completedAt === null ? "running" : "completed",
          title: "Look around",
          startedAt: at(0),
          completedAt: completedAt === null ? null : at(completedAt),
          updatedAt: at(completedAt ?? 0),
          subagentId: "subagent",
          origin,
          driver: "claudeAgent",
          providerInstanceId: "claudeAgent",
          childThreadId: null,
          prompt: "Look around",
          progress: null,
          result: null,
        },
      } as never,
    });
    const command: TimelineEntry = {
      kind: "work",
      id: "command",
      createdAt: MESSAGE_CREATED_AT,
      entry: {
        id: "command",
        runId,
        createdAt: MESSAGE_CREATED_AT,
        label: "Run command",
        command: "echo ready",
        tone: "tool",
        itemType: "command_execution",
        toolLifecycleStatus: "completed",
        projectedItem: {
          item: { id: "command", type: "command_execution", runId, completedAt: at(0) },
        } as never,
      },
    };
    try {
      await timeline.render(runId, [command, subagent(null)]);
      await timeline.advance(300_000);
      await timeline.render(runId, [command, subagent(300_000)]);
      await timeline.advance(4_000);
      expect(timeline.slot().textContent).toBe("Thinking· 4s");
      // One it handed work to and did not wait for says nothing about its own thinking.
      await timeline.render(runId, [command, subagent(300_000, "app_owned")]);
      expect(timeline.slot().textContent).toBe("Thinking· 5m 04s");
    } finally {
      await timeline.dispose();
    }
  });

  it("reads only the start of a long live thought for its label", async () => {
    const timeline = createLiveTimeline();
    const runId = RunId.make("long-thought");
    const common = { runId, createdAt: MESSAGE_CREATED_AT };
    const command = {
      ...common,
      id: "command",
      label: "Run command",
      command: "echo ready",
      tone: "tool" as const,
      itemType: "command_execution" as const,
    };
    const thought = {
      ...common,
      id: "thought",
      label: "Thinking",
      detail: `First **idea**.\n\n${"Then I look at one more file.\n\n".repeat(2_000)}`,
      tone: "thinking" as const,
      itemType: "reasoning" as const,
      liveThought: true,
      toolLifecycleStatus: "inProgress" as const,
    };
    try {
      await timeline.render(
        runId,
        [command, thought].map((entry) => ({
          kind: "work" as const,
          id: entry.id,
          createdAt: entry.createdAt,
          entry,
        })),
      );
      const label = timeline.host.querySelector('[data-timeline-row-kind="work-live"]')!;
      expect(label.textContent).toContain("First idea. Then I look at one more file. Then");
      expect(label.textContent!.length).toBeLessThan(3_000);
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

      await render({
        ...tool,
        createdAt: new Date().toISOString(),
        toolLifecycleStatus: "inProgress",
      });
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

  it("offers to change an answer an agent got, without folding its row", async () => {
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const entry = buildUserTimelineEntry("Which one?\nThe first one");
    const onChangeAnswer = vi.fn();
    const show = (requestId: string, changes: boolean) =>
      act(async () =>
        root.render(
          <MessagesTimeline
            {...buildProps()}
            {...(changes ? { onChangeAnswer } : {})}
            timelineEntries={[
              {
                ...entry,
                message: {
                  ...entry.message,
                  questionAnswer: {
                    requestId,
                    questionTextById: { one: "Which one?" },
                    answers: { one: "The first one" },
                    attachmentsByQuestionId: {},
                  },
                },
              },
            ]}
          />,
        ),
      );
    const change = () => host.querySelector<HTMLElement>('[aria-label="Change answer"]');
    try {
      await show("card", true);
      const folded = host.querySelectorAll('[aria-expanded="true"]').length;
      await act(async () => change()!.click());
      expect(onChangeAnswer).toHaveBeenCalledExactlyOnceWith("card");
      expect(host.querySelectorAll('[aria-expanded="true"]')).toHaveLength(folded);
      await show("card", false);
      expect(change()).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("keeps the way to change an answer in sight for the newest answer alone", () => {
    const answered = (id: string) => {
      const entry = buildUserTimelineEntry("Which one?\nThe first one");
      return {
        ...entry,
        id,
        message: {
          ...entry.message,
          id: MessageId.make(id),
          questionAnswer: {
            requestId: id,
            questionTextById: { one: "Which one?" },
            answers: { one: "The first one" },
            attachmentsByQuestionId: {},
          },
        },
      };
    };
    const html = renderToStaticMarkup(
      <MessagesTimeline
        {...buildProps()}
        onChangeAnswer={vi.fn()}
        timelineEntries={[answered("older"), answered("newest")]}
      />,
    );
    // The older answer's button waits in a hidden wrapper until its row is pointed at.
    const buttons = html.match(/(?:<span[^>]*>)?<button[^>]*aria-label="Change answer"[^>]*>/g);
    expect(buttons?.map((button) => button.includes("opacity-0"))).toEqual([true, false]);
  });

  it("recognizes the end when a folded answer is measured after the settling frames", async () => {
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (frame: FrameRequestCallback) => frames.push(frame));
    const flushFrame = () =>
      act(async () => {
        for (const frame of frames.splice(0)) frame(0);
      });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const props = { ...buildProps(), routeThreadKey: "environment-local:delayed-answer" };
    const entry = buildUserTimelineEntry("Which one?\nThe first one");
    const message = { ...entry.message, id: MessageId.make("async-answer:delayed") };
    const reachedEnd = vi.fn();
    let measured = 112;
    const row = document.createElement("div");
    row.getBoundingClientRect = () => ({ height: 36 }) as DOMRect;
    props.listRef.current = {
      getScrollableNode: () => host,
      getState: () => ({
        isAtEnd: measured === 36,
        indexByKey: () => 0,
        elementAtIndex: () => row,
        sizeAtIndex: () => measured,
      }),
    } as unknown as LegendListRef;
    const toggle = () =>
      host.querySelector<HTMLElement>('[aria-label^="Answered question"]')!.click();
    try {
      await act(async () =>
        root.render(
          <MessagesTimeline
            {...props}
            onToolOutputCollapsedAtEnd={reachedEnd}
            timelineEntries={[{ ...entry, message }]}
          />,
        ),
      );
      await act(async () => toggle());
      await flushFrame();
      await flushFrame();
      await act(async () => toggle());
      await flushFrame();
      await flushFrame();
      expect(reachedEnd).not.toHaveBeenCalled();
      measured = 36;
      await flushFrame();
      await flushFrame();
      expect(reachedEnd).toHaveBeenCalledOnce();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("restores the composer when closing a turn's steps brings the end into view", async () => {
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrame = 0;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.set(++nextFrame, callback);
      return nextFrame;
    });
    vi.stubGlobal("cancelAnimationFrame", (frame: number) => frames.delete(frame));
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const settle = async () => {
      for (let frame = 0; frame < 2; frame += 1) {
        await act(() => {
          const callbacks = [...frames.values()];
          frames.clear();
          callbacks.forEach((callback) => callback(0));
        });
      }
    };
    const props = buildProps();
    props.listRef.current = {
      getState: () => ({ isAtEnd: true }),
      getScrollableNode: () => null,
    } as unknown as LegendListRef;
    const onToolOutputCollapsedAtEnd = vi.fn();
    const runId = RunId.make("folded-run");
    const prompt = buildUserTimelineEntry("Check it");
    const answer = buildAssistantTimelineEntry("Checked");
    let renderer: ReactTestRenderer | undefined;
    try {
      await act(() => {
        renderer = create(
          <MessagesTimeline
            {...props}
            onToolOutputCollapsedAtEnd={onToolOutputCollapsedAtEnd}
            timelineEntries={[
              { ...prompt, id: "prompt", message: { ...prompt.message, runId } },
              {
                id: "tool",
                kind: "work",
                createdAt: MESSAGE_CREATED_AT,
                entry: {
                  id: "tool",
                  runId,
                  createdAt: MESSAGE_CREATED_AT,
                  label: "Run command",
                  tone: "tool",
                  toolLifecycleStatus: "completed",
                },
              },
              {
                ...answer,
                id: "answer",
                message: { ...answer.message, id: MessageId.make("answer"), runId },
              },
            ]}
          />,
        );
      });
      const fold = () =>
        renderer!.root
          .findByProps({ "data-turn-fold": true })
          .find((node) => node.type === "button");
      await settle();
      await act(() => fold().props.onClick());
      await settle();
      expect(fold().props["aria-expanded"]).toBe(true);
      expect(onToolOutputCollapsedAtEnd).not.toHaveBeenCalled();
      await act(() => fold().props.onClick());
      await settle();
      expect(fold().props["aria-expanded"]).toBe(false);
      expect(onToolOutputCollapsedAtEnd).toHaveBeenCalledOnce();
    } finally {
      await act(() => renderer?.unmount());
    }
  });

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
      measureRow: vi.fn((): { top: number } => ({ top: -timeline.scrollTop })),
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
        elementAtIndex: () => ({ getBoundingClientRect: timeline.measureRow }),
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

  it("does not pull a keyboard-focused earlier message back to the live end on remeasure", async () => {
    const { readTimelinePosition } = await import("./timelineScrollAnchoring");
    const timeline = stubFollowTimeline("environment-local:keyboard-scroll");
    const { props } = timeline;
    const viewport = props.listRef.current!.getScrollableNode()!;
    const button = { matches: (selector: string) => selector === ":focus-visible" };
    Object.assign(viewport, {
      clientHeight: 600,
      scrollHeight: 2000,
      contains: (node: unknown) => node === button,
    });
    function ChatProbe() {
      const [following, setFollowing] = useState(true);
      return (
        <MessagesTimeline
          {...props}
          timelineEntries={[buildUserTimelineEntry("First prompt")]}
          liveFollowEnabled={following}
          onManualNavigation={() => setFollowing(false)}
        />
      );
    }
    let renderer: ReactTestRenderer | undefined;
    try {
      await act(() => {
        renderer = create(<ChatProbe />);
      });
      await timeline.flushFrame();
      const focus = () =>
        renderer!.root
          .findByProps({ "data-assistant-citation-viewport": "true" })
          .props.onFocusCapture?.({ target: button });
      await act(() => focus());
      await timeline.flushFrame();
      expect(readTimelinePosition(props.routeThreadKey)?.atEnd).toBe(true);
      // Tab scrolls the control into view before the list gets its scroll event.
      timeline.scrollTop = 350;
      await act(() => focus());
      await timeline.flushFrame();
      expect(readTimelinePosition(props.routeThreadKey)).toMatchObject({
        atEnd: false,
        scrollOffset: 350,
      });
    } finally {
      await act(() => renderer?.unmount());
    }
  });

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
      expect(timeline.measureRow).not.toHaveBeenCalled();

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
        offsetWithinRow: 1300,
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

  // Only a chat's first message is held at the top, over an empty screen. A long turn can fill all
  // loaded rows, which makes a later message look like the first.
  it("holds a sent message at the top only when the chat has no earlier messages", async () => {
    const { MessagesTimeline } = await import("./MessagesTimeline");
    const heldAt = (hasMoreHistory: boolean) =>
      renderToStaticMarkup(
        <MessagesTimeline
          {...buildProps()}
          historyControls={{
            hasMoreHistory,
            historyCursor: null,
            loading: false,
            error: null,
            onLoadEarlier: vi.fn(),
          }}
          timelineEntries={[buildUserTimelineEntry("Go on")]}
          anchorMessageId={MessageId.make("message-1")}
        />,
      ).match(/data-anchor-index="(\d+)"/)?.[1];
    expect(heldAt(false)).toBe("0");
    expect(heldAt(true)).toBeUndefined();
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

  it("shows a saved annotation picture that was attached by itself", () => {
    const entry = buildUserTimelineEntry("What is wrong here?");
    const markup = (context?: OrchestrationMessageContext) =>
      renderToStaticMarkup(
        <MessagesTimeline
          {...buildProps()}
          timelineEntries={[
            {
              ...entry,
              message: {
                ...entry.message,
                ...(context === undefined ? {} : { context }),
                attachments: [
                  {
                    type: "image" as const,
                    id: "attachment-1",
                    name: "preview-annotation-42.png",
                    mimeType: "image/png",
                    sizeBytes: 1,
                    previewUrl: "data:image/png;base64,iVBORw0KGgo=",
                  },
                ],
              },
            },
          ]}
        />,
      );
    const picture = 'aria-label="Preview preview-annotation-42.png"';
    expect(markup()).toContain(picture);
    // With its annotation it shows behind the annotation's chip instead.
    expect(
      markup({
        version: 1,
        records: [
          {
            version: 1,
            contextId: ComposerContextId.make("preview-annotation-42"),
            kind: "preview-annotation",
            label: "Annotation",
            annotationId: "42",
            pageUrl: "https://example.com",
            pageTitle: null,
            comment: "Too wide",
            targetSummary: "1 element",
            styleChanges: [],
          },
        ],
      }),
    ).not.toContain(picture);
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
      expect(collectThreadFindRanges(host, "photo").map(({ range }) => range.toString())).toEqual([
        "photo",
      ]);
      expect(collectThreadFindRanges(host, "70 B")).toHaveLength(0);
      expect(collectThreadFindRanges(host, "photo.jpg.")).toHaveLength(0);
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

  it.each([
    [
      "agent message",
      { createdBy: "agent" as const, creationSource: "provider" as const },
      "[data-agent-message]",
    ],
    ["answered question", { id: MessageId.make("async-answer:1") }, "[data-question-answer]"],
  ])("keeps an opened %s open after its virtual row remounts", async (kind, message, selector) => {
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const props = { ...buildProps(), routeThreadKey: `environment-local:opened ${kind}` };
    const entry = buildUserTimelineEntry("Which one?\nThe first one");
    const folded = { ...entry, message: { ...entry.message, ...message } };
    const render = (visible: boolean) =>
      act(async () =>
        root.render(
          <MessagesTimeline
            {...props}
            timelineEntries={visible ? [EARLIER_PROMPT, folded] : [EARLIER_PROMPT]}
          />,
        ),
      );
    const row = () => host.querySelector(selector)!;
    const state = () =>
      row().getAttribute("data-agent-message") ?? row().getAttribute("data-question-answer");
    try {
      await render(true);
      expect(state()).toBe("collapsed");
      await act(async () => row().querySelector<HTMLElement>('[role="button"]')!.click());
      expect(state()).toBe("expanded");
      await render(false);
      await render(true);
      expect(state()).toBe("expanded");
      await act(async () => row().querySelector<HTMLElement>('[role="button"]')!.click());
      await render(false);
      await render(true);
      expect(state()).toBe("collapsed");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it.each([true, false])(
    "opens a folded answer on a search jump and lets Find reveal it again (card loaded: %s)",
    async (loaded) => {
      vi.unstubAllGlobals();
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      vi.stubGlobal("requestAnimationFrame", () => 0);
      vi.stubGlobal("cancelAnimationFrame", () => {});
      const host = document.body.appendChild(document.createElement("div"));
      const root = createRoot(host);
      const props = {
        ...buildProps(),
        routeThreadKey: `environment-local:search-answer-${loaded}`,
      };
      props.listRef.current = {
        getScrollableNode: () => host,
        getState: () => ({ data: [], scroll: 0, scrollLength: 900, positionAtIndex: () => 100 }),
        scrollToIndex: async () => {},
      } as unknown as LegendListRef;
      const entry = buildUserTimelineEntry("Which pigment?\nVermilion");
      const id = MessageId.make("async-answer:palette");
      const item = { sourceItemId: "answer-item" as TurnItemId, messageId: id };
      const folded = {
        ...entry,
        id,
        projectedItem: { ...item, item: { type: "user_message", messageId: id } } as never,
        message: {
          ...entry.message,
          id,
          ...(loaded
            ? {
                questionAnswer: {
                  requestId: "palette",
                  questionTextById: { one: "Which pigment?" },
                  answers: { one: "Vermilion" },
                  attachmentsByQuestionId: {},
                },
              }
            : {}),
        },
      };
      const render = (sequence: number) =>
        act(async () =>
          root.render(
            <MessagesTimeline
              {...props}
              timelineEntries={[EARLIER_PROMPT, folded]}
              mediaJump={{ item, sequence, highlight: true }}
              findOpen
              findExpanded
              findQuery="vermilion"
            />,
          ),
        );
      const row = () => host.querySelector("[data-question-answer]")!;
      const fold = () =>
        act(async () => row().querySelector<HTMLElement>('[role="button"]')!.click());
      try {
        await render(1);
        await act(() => legendListTestState.onLoad?.());
        expect(row().getAttribute("data-question-answer")).toBe("expanded");
        await fold();
        expect(row().getAttribute("data-question-answer")).toBe("collapsed");
        await render(2);
        expect(row().getAttribute("data-question-answer")).toBe("expanded");
        await fold();
        const hits = collectThreadFindRanges(host, "vermilion");
        expect(hits.map((hit) => hit.rowId)).toEqual([id]);
        const hidden = hits[0]!.range.startContainer.parentElement!.closest("[hidden]")!;
        await act(async () => {
          hidden.dispatchEvent(new Event("beforematch"));
        });
        expect(row().getAttribute("data-question-answer")).toBe("expanded");
        expect(collectThreadFindRanges(host, "pigment")).toHaveLength(1);
      } finally {
        await act(async () => root.unmount());
        host.remove();
        vi.unstubAllGlobals();
      }
    },
  );

  it.each([
    [
      "loaded question card",
      {
        id: MessageId.make("async-answer:links-card"),
        questionAnswer: {
          requestId: ApprovalRequestId.make("req-links"),
          answers: {
            scope:
              "See [Other chat](t3-thread://v1/other) and https://example.com/docs, keep <em>this</em>",
          },
          questionTextById: { scope: "Check [Guide](https://example.com/guide)?" },
          attachmentsByQuestionId: {},
        },
      },
    ],
    [
      "unloaded fallback text",
      {
        id: MessageId.make("async-answer:links-fallback"),
      },
    ],
  ])(
    "renders links inside an expanded answered question (%s) instead of raw markdown",
    async (label, overrides) => {
      vi.unstubAllGlobals();
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      const host = document.body.appendChild(document.createElement("div"));
      const root = createRoot(host);
      const props = { ...buildProps(), routeThreadKey: `environment-local:links-${label}` };
      const entry = buildUserTimelineEntry(
        "Check [Guide](https://example.com/guide)?\nSee [Other chat](t3-thread://v1/other) and https://example.com/docs, keep <em>this</em>",
      );
      const folded = { ...entry, message: { ...entry.message, ...overrides } };
      const rootRoute = createRootRoute({
        component: () => <MessagesTimeline {...props} timelineEntries={[folded]} />,
      });
      const router = createRouter({
        routeTree: rootRoute.addChildren([
          createRoute({ getParentRoute: () => rootRoute, path: "/$" }),
        ]),
        history: createMemoryHistory({ initialEntries: ["/environment-local/thread-1"] }),
      });
      try {
        await act(async () => root.render(<RouterProvider router={router as never} />));
        await act(async () =>
          host.querySelector<HTMLElement>('[data-question-answer] [role="button"]')!.click(),
        );
        const container = host.querySelector("[data-question-answer]")!;
        expect(container.textContent).not.toContain("t3-thread://v1/other");
        expect(container.textContent).not.toContain("[Other chat]");
        expect(container.textContent).toContain("Other chat");
        // Typed words stay as typed, as in any message of theirs.
        expect(container.textContent).toContain("keep <em>this</em>");
        const links = [...container.querySelectorAll<HTMLAnchorElement>("a")];
        expect(links.some((a) => a.textContent?.includes("Other chat"))).toBe(true);
        expect(links.some((a) => a.getAttribute("href") === "https://example.com/docs")).toBe(true);
        expect(links.some((a) => a.getAttribute("href") === "https://example.com/guide")).toBe(
          true,
        );
      } finally {
        await act(async () => root.unmount());
        host.remove();
      }
    },
  );

  it.each([
    [
      "plan",
      {
        id: "plan-1",
        kind: "proposed-plan" as const,
        createdAt: MESSAGE_CREATED_AT,
        proposedPlan: {
          id: PlanId.make("plan-1"),
          runId: null,
          planMarkdown: `# Ship it\n\n${"- One more step\n".repeat(40)}`,
          status: "active" as const,
          createdAt: MESSAGE_CREATED_AT,
          updatedAt: MESSAGE_CREATED_AT,
        },
      },
      "Expand plan",
      "Collapse plan",
    ],
    [
      "cut notice",
      {
        id: "terminal:notice-1",
        kind: "work" as const,
        createdAt: MESSAGE_CREATED_AT,
        entry: {
          id: "terminal:notice-1",
          createdAt: MESSAGE_CREATED_AT,
          label: "The answer was cut",
          cutText: "The rest of it",
          tone: "info" as const,
          itemType: "system_notice" as const,
        },
      },
      "Show cut text",
      "Hide cut text",
    ],
  ])(
    "holds its place as a %s opens and keeps it open after its row remounts",
    async (kind, entry, open, close) => {
      vi.unstubAllGlobals();
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      vi.stubGlobal("requestAnimationFrame", () => 0);
      const host = document.body.appendChild(document.createElement("div"));
      const root = createRoot(host);
      const props = { ...buildProps(), routeThreadKey: `environment-local:held ${kind}` };
      const render = (visible: boolean) =>
        act(async () =>
          root.render(
            <MessagesTimeline
              {...props}
              timelineEntries={visible ? [EARLIER_PROMPT, entry] : [EARLIER_PROMPT]}
            />,
          ),
        );
      const button = (label: string) =>
        Array.from(host.querySelectorAll("button")).find((item) => item.textContent === label);
      const follows = () => host.querySelector("[data-maintain-scroll-at-end]") !== null;
      try {
        await render(true);
        expect(follows()).toBe(true);
        await act(async () => button(open)!.click());
        expect(button(close)).toBeDefined();
        expect(follows()).toBe(false);
        await render(false);
        await render(true);
        expect(button(close)).toBeDefined();
      } finally {
        await act(async () => root.unmount());
        host.remove();
      }
    },
  );

  it.each([
    [
      "details",
      "<details><summary>More</summary>\n\nInside\n\n</details>",
      "[data-markdown-details-summary]",
    ],
    [
      "line wrapping",
      "```txt\none line\n```",
      '[aria-label="Wrap lines"], [aria-label="Disable line wrap"]',
    ],
    ["Markdown preview", "```md\n# Title\n```", '[aria-label="Show rendered Markdown"]'],
    ["changed folders", "Done.", '[aria-label="Expand all folders"]'],
  ])("holds its place as %s inside the last answer open", async (kind, text, selector) => {
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("requestAnimationFrame", () => 0);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const runId = RunId.make("run-held");
    const answer = buildAssistantTimelineEntry(text);
    const follows = () => host.querySelector("[data-maintain-scroll-at-end]") !== null;
    try {
      await act(async () =>
        root.render(
          <MessagesTimeline
            {...buildProps()}
            routeThreadKey={`environment-local:inside ${kind}`}
            timelineEntries={[EARLIER_PROMPT, { ...answer, message: { ...answer.message, runId } }]}
            turnDiffSummaries={[
              {
                runId,
                checkpointTurnCount: 1,
                checkpointRef: CheckpointRef.make("checkpoint-held"),
                status: "ready",
                files: [{ path: "src/deep/a.ts", kind: "modified", additions: 1, deletions: 0 }],
                assistantMessageId: answer.message.id,
                completedAt: MESSAGE_CREATED_AT,
              },
            ]}
          />,
        ),
      );
      expect(follows()).toBe(true);
      await act(async () => host.querySelector<HTMLElement>(selector)!.click());
      expect(follows()).toBe(false);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("leaves the sections of an answer as they were when its row comes back", async () => {
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("requestAnimationFrame", () => 0);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const answer = buildAssistantTimelineEntry(
      [
        "<details><summary>Output</summary>\n\nfirst\n\n</details>",
        "<details><summary>Output</summary>\n\nsecond\n\n</details>",
        "<details open><summary>Plan</summary>\n\nthird\n\n</details>",
      ].join("\n\n"),
    );
    const render = (timelineEntries: TimelineEntry[]) =>
      act(async () =>
        root.render(
          <MessagesTimeline
            {...buildProps()}
            routeThreadKey="environment-local:sections"
            timelineEntries={timelineEntries}
          />,
        ),
      );
    const openStates = () =>
      [...host.querySelectorAll("[data-markdown-details-open]")].map((node) =>
        node.getAttribute("data-markdown-details-open"),
      );
    try {
      await render([EARLIER_PROMPT, answer]);
      expect(openStates()).toEqual(["false", "false", "true"]);
      const summaries = host.querySelectorAll<HTMLElement>("[data-markdown-details-summary]");
      await act(async () => summaries[1]!.click());
      await act(async () => summaries[2]!.click());
      expect(openStates()).toEqual(["false", "true", "false"]);
      // The list drops rows that scroll away.
      await render([EARLIER_PROMPT]);
      expect(openStates()).toEqual([]);
      await render([EARLIER_PROMPT, answer]);
      expect(openStates()).toEqual(["false", "true", "false"]);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("holds its place until a details block has finished opening", async () => {
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
      frames.push(callback),
    );
    const flushFrames = () =>
      act(async () => {
        for (let count = 0; count < 4; count++) {
          const callbacks = frames;
          frames = [];
          callbacks.forEach((callback) => callback(0));
        }
      });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    let playState = "running";
    Object.defineProperty(Element.prototype, "getAnimations", {
      configurable: true,
      value: () => [{ playState, finished: new Promise(() => {}) }],
    });
    const props = buildProps();
    props.listRef.current = {
      getScrollableNode: () => host,
      getState: () => ({ data: [], isAtEnd: false }),
    } as unknown as LegendListRef;
    const follows = () => host.querySelector("[data-maintain-scroll-at-end]") !== null;
    try {
      await act(async () =>
        root.render(
          <MessagesTimeline
            {...props}
            routeThreadKey="environment-local:slow-details"
            timelineEntries={[
              EARLIER_PROMPT,
              buildAssistantTimelineEntry(
                "<details><summary>More</summary>\n\nInside\n\n</details>",
              ),
            ]}
          />,
        ),
      );
      await act(async () =>
        host.querySelector<HTMLElement>("[data-markdown-details-summary]")!.click(),
      );
      await flushFrames();
      expect(follows()).toBe(false);
      playState = "finished";
      await flushFrames();
      expect(follows()).toBe(true);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      Reflect.deleteProperty(Element.prototype, "getAnimations");
    }
  });

  it("goes straight to the end for what a chat missed while it was hidden", async () => {
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers();
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const props = { ...buildProps(), isWorking: true };
    const render = (hidden: boolean, answer: string) =>
      act(async () =>
        root.render(
          <KeptChatPane hidden={hidden}>
            <MessagesTimeline
              {...props}
              routeThreadKey="environment-local:missed"
              timelineEntries={[EARLIER_PROMPT, buildAssistantTimelineEntry(answer)]}
            />
          </KeptChatPane>,
        ),
      );
    const wait = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
    const glides = () =>
      host
        .querySelector("[data-maintain-scroll-at-end]")
        ?.getAttribute("data-maintain-scroll-at-end-animated") === "true";
    try {
      await render(false, "One.");
      await act(async () => legendListTestState.onLoad?.());
      await wait(200);
      expect(glides()).toBe(false);
      await wait(1_000);
      expect(glides()).toBe(true);
      await render(true, "One.");
      // Shown with what it held, then with what the server still had for it.
      await render(false, "One.");
      await wait(200);
      expect(glides()).toBe(false);
      await render(false, "One. Two. Three.");
      expect(glides()).toBe(false);
      await wait(1_000);
      expect(glides()).toBe(true);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.useRealTimers();
    }
  });

  it("keeps a live thought closed after its row remounts", async () => {
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    activityTestState.expanded = true;
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const runId = RunId.make("closed-thought");
    const thought = {
      id: "thought-1",
      kind: "work" as const,
      createdAt: MESSAGE_CREATED_AT,
      entry: {
        id: "thought-1",
        runId,
        createdAt: MESSAGE_CREATED_AT,
        label: "Thinking",
        detail: "Checking the result",
        tone: "thinking" as const,
        itemType: "reasoning" as const,
        liveThought: true,
        toolLifecycleStatus: "inProgress" as const,
      },
    };
    const command = {
      id: "command-1",
      kind: "work" as const,
      createdAt: MESSAGE_CREATED_AT,
      entry: {
        id: "command-1",
        runId,
        createdAt: MESSAGE_CREATED_AT,
        label: "Run command",
        command: "echo ready",
        tone: "tool" as const,
        itemType: "command_execution" as const,
      },
    };
    const render = (visible: boolean) =>
      act(async () =>
        root.render(
          <MessagesTimeline
            {...buildProps()}
            routeThreadKey="environment-local:closed-thought"
            isWorking
            runningRunId={runId}
            activeTurnStartedAt={MESSAGE_CREATED_AT}
            timelineEntries={visible ? [EARLIER_PROMPT, command, thought] : [EARLIER_PROMPT]}
          />,
        ),
      );
    const row = () =>
      Array.from(host.querySelectorAll<HTMLElement>('[role="button"][aria-expanded]')).at(-1)!;
    try {
      await render(true);
      expect(row().getAttribute("aria-expanded")).toBe("true");
      await act(async () => row().click());
      expect(row().getAttribute("aria-expanded")).toBe("false");
      await render(false);
      await render(true);
      expect(row().getAttribute("aria-expanded")).toBe("false");
      await act(async () => row().click());
      expect(row().getAttribute("aria-expanded")).toBe("true");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("aligns an opening row before a second index scroll could finish measuring", async () => {
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (frame: FrameRequestCallback) => frames.push(frame));
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const viewport = document.createElement("div");
    Object.defineProperties(viewport, {
      scrollHeight: { value: 5000 },
      clientHeight: { value: 800 },
    });
    const row = document.createElement("div");
    row.getBoundingClientRect = () => new DOMRect(0, 1000 - viewport.scrollTop, 300, 200);
    const props = { ...buildProps(), routeThreadKey: "environment-local:opening-row" };
    let finishScroll = () => {};
    const indexScroll = new Promise<void>((resolve) => {
      finishScroll = resolve;
    });
    props.listRef.current = {
      getScrollableNode: () => viewport,
      getState: () => ({ data: [], indexByKey: () => 1, elementAtIndex: () => row }),
      scrollToIndex: () => indexScroll,
      scrollToOffset: async ({ offset }: { offset: number }) => {
        viewport.scrollTop = offset;
      },
    } as unknown as LegendListRef;
    const entry = buildAssistantTimelineEntry("Return here");
    rememberTimelinePosition(props.routeThreadKey, {
      rowId: entry.id,
      offsetWithinRow: 38,
      scrollOffset: 997,
      atEnd: false,
    });
    try {
      await act(async () =>
        root.render(<MessagesTimeline {...props} timelineEntries={[EARLIER_PROMPT, entry]} />),
      );
      await act(async () => {
        for (const frame of frames.splice(0)) frame(0);
      });
      expect(row.getBoundingClientRect().top).toBe(-38);
    } finally {
      finishScroll();
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("returns to the saved place once a list that had no height yet mounts its row", async () => {
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
      frames.push(callback),
    );
    const flushFrame = () =>
      act(async () => {
        const callbacks = frames;
        frames = [];
        callbacks.forEach((callback) => callback(0));
      });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const viewport = document.createElement("div");
    Object.defineProperties(viewport, {
      scrollHeight: { value: 5_000 },
      clientHeight: { value: 800 },
    });
    let row: HTMLElement | undefined;
    const scrollToOffset = vi.fn(async () => {});
    const props = { ...buildProps(), routeThreadKey: "environment-local:saved-place" };
    props.listRef.current = {
      getScrollableNode: () => viewport,
      getState: () => ({ data: [], indexByKey: () => 1, elementAtIndex: () => row }),
      scrollToIndex: async () => {},
      scrollToItem: async () => {},
      scrollToOffset,
    } as unknown as LegendListRef;
    const entry = buildAssistantTimelineEntry("An answer");
    rememberTimelinePosition(props.routeThreadKey, {
      rowId: entry.id,
      offsetWithinRow: 106,
      scrollOffset: 1_106,
      atEnd: false,
    });
    try {
      await act(async () =>
        root.render(<MessagesTimeline {...props} timelineEntries={[EARLIER_PROMPT, entry]} />),
      );
      await flushFrame();
      await flushFrame();
      expect(scrollToOffset).not.toHaveBeenCalled();
      row = document.createElement("div");
      row.getBoundingClientRect = () => ({ top: 1_000 }) as DOMRect;
      await flushFrame();
      expect(scrollToOffset).toHaveBeenCalledWith({ offset: 1_106, animated: false });
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it.each([
    ["message", buildUserTimelineEntry(buildLongUserMessageText()), "Show more", "Show less"],
    [
      "plan",
      {
        id: "plan-closing",
        kind: "proposed-plan" as const,
        createdAt: MESSAGE_CREATED_AT,
        proposedPlan: {
          id: PlanId.make("plan-closing"),
          runId: null,
          planMarkdown: `# Ship it\n\n${"- One more step\n".repeat(40)}`,
          status: "active" as const,
          createdAt: MESSAGE_CREATED_AT,
          updatedAt: MESSAGE_CREATED_AT,
        },
      },
      "Expand plan",
      "Collapse plan",
    ],
  ])("keeps the button in place as a tall %s closes above it", async (kind, entry, open, close) => {
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
      frames.push(callback),
    );
    const flushFrame = () =>
      act(async () => {
        const callbacks = frames;
        frames = [];
        callbacks.forEach((callback) => callback(0));
      });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const scrollToOffset = vi.fn(async () => {});
    const props = { ...buildProps(), routeThreadKey: `environment-local:closing ${kind}` };
    props.listRef.current = {
      getScrollableNode: () => host,
      getState: () => ({ data: [], isAtEnd: false }),
      scrollToOffset,
    } as unknown as LegendListRef;
    const button = (label: string) =>
      Array.from(host.querySelectorAll("button")).find((item) => item.textContent === label)!;
    try {
      await act(async () =>
        root.render(<MessagesTimeline {...props} timelineEntries={[EARLIER_PROMPT, entry]} />),
      );
      await act(async () => button(open).click());
      for (let frame = 0; frame < 4; frame++) await flushFrame();
      expect(scrollToOffset).not.toHaveBeenCalled();

      host.scrollTop = 4_000;
      host.getBoundingClientRect = () => ({ top: 0, bottom: 800 }) as DOMRect;
      let top = 0;
      const closeFrom = async (start: number) => {
        top = start;
        const control = button(close);
        control.getBoundingClientRect = () => ({ top }) as DOMRect;
        await act(async () => control.click());
        top -= 1_400;
        for (let frame = 0; frame < 4; frame++) await flushFrame();
      };
      // Pressed out of view, as a screen reader can: the row comes to the reader instead.
      await closeFrom(1_600);
      expect(scrollToOffset).not.toHaveBeenCalled();
      await act(async () => button(open).click());
      for (let frame = 0; frame < 4; frame++) await flushFrame();
      await closeFrom(600);
      expect(scrollToOffset).toHaveBeenCalledWith({ offset: 2_600, animated: false });
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it.each([
    { list: "leaves the view alone", movesTo: 4_000, scrollsTo: 2_600 },
    { list: "is already moving the view itself", movesTo: 2_600, scrollsTo: null },
  ])("waits for the list to measure a closed row, which $list", async ({ movesTo, scrollsTo }) => {
    vi.unstubAllGlobals();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
      frames.push(callback),
    );
    const flushFrame = () =>
      act(async () => {
        const callbacks = frames;
        frames = [];
        callbacks.forEach((callback) => callback(0));
      });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const scrollToOffset = vi.fn(async () => {});
    const row = document.createElement("div");
    let height = 1_700;
    row.getBoundingClientRect = () => ({ height }) as DOMRect;
    let measured = 1_700;
    let scroll = 4_000;
    const props = { ...buildProps(), routeThreadKey: `environment-local:measured ${movesTo}` };
    props.listRef.current = {
      getScrollableNode: () => host,
      getState: () => ({
        data: [],
        isAtEnd: false,
        scroll,
        indexByKey: () => 1,
        elementAtIndex: () => row,
        sizeAtIndex: () => measured,
      }),
      scrollToOffset,
    } as unknown as LegendListRef;
    const button = (label: string) =>
      Array.from(host.querySelectorAll("button")).find((item) => item.textContent === label)!;
    try {
      await act(async () =>
        root.render(
          <MessagesTimeline
            {...props}
            timelineEntries={[EARLIER_PROMPT, buildUserTimelineEntry(buildLongUserMessageText())]}
          />,
        ),
      );
      await act(async () => button("Show more").click());
      for (let frame = 0; frame < 4; frame++) await flushFrame();

      host.scrollTop = 4_000;
      host.getBoundingClientRect = () => ({ top: 0, bottom: 800 }) as DOMRect;
      Object.defineProperties(host, {
        scrollHeight: { value: 9_000 },
        clientHeight: { value: 800 },
      });
      const control = button("Show less");
      let top = 600;
      control.getBoundingClientRect = () => ({ top }) as DOMRect;
      await act(async () => control.click());
      top = -800;
      height = 300;
      for (let frame = 0; frame < 3; frame++) await flushFrame();
      expect(scrollToOffset).not.toHaveBeenCalled();

      measured = 300;
      scroll = movesTo;
      for (let frame = 0; frame < 2; frame++) await flushFrame();
      expect(scrollToOffset.mock.calls).toEqual(
        scrollsTo === null ? [] : [[{ offset: scrollsTo, animated: false }]],
      );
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

  it.each(["steer", "promoted_queued_to_steer"] as const)(
    "explains a possibly unread %s until the next turn delivers it",
    async (inputIntent) => {
      const { visibleTurnItems, runId } = makeStreamingTimelineFixture();
      const projected = visibleTurnItems.find((entry) => entry.item.type === "user_message")!;
      const item = projected.item;
      if (item.type !== "user_message") throw new Error("Expected a user message");
      const entry = buildUserTimelineEntry(item.text);
      const timeline = createLiveTimeline();
      const show = (status: "cancelled" | "completed") =>
        timeline.render(runId, [
          {
            ...entry,
            message: { ...entry.message, id: item.messageId, runId: item.runId, inputIntent },
            projectedItem: { ...projected, item: { ...item, inputIntent, status } },
          },
        ]);
      try {
        await show("cancelled");
        expect(timeline.host.textContent).toContain("Agent may have missed this");
        expect(timeline.host.textContent).not.toContain("cancelled");
        await show("completed");
        expect(timeline.host.textContent).not.toContain("Agent may have missed this");
      } finally {
        await timeline.dispose();
      }
    },
  );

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

  it.each([
    "paged",
    "inherited",
    "retry",
    "remote retry",
    "later question",
    "mixed tasks",
  ] as const)(
    "shows the saved team and its results when a child has newer work (%s)",
    async (scenario) => {
      activityTestState.expandedRuns = true;
      activityTestState.subagentTooltips = true;
      vi.stubGlobal("HTMLElement", ElementStub);
      window.HTMLElement = ElementStub as typeof HTMLElement;
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      vi.stubGlobal("requestAnimationFrame", () => 0);
      vi.stubGlobal("cancelAnimationFrame", () => {});
      const inherited = scenario === "inherited";
      const remote = scenario === "remote retry";
      const retry = scenario === "retry" || remote;
      const computer = EnvironmentId.make("other");
      const titles =
        scenario === "mixed tasks" ? ["Review totals", "Test payments", "Check receipts"] : null;
      if (scenario === "later question") {
        entityTestState.childThreadInputs = [
          { id: "child-0", lineage: { parentThreadId: "thread-1" } },
        ];
      }
      const timelineEntries = Array.from({ length: 3 }, (_, index) => ({
        id: `team-${scenario}-${index}`,
        kind: "event" as const,
        createdAt: MESSAGE_CREATED_AT,
        projectedItem: {
          position: index,
          visibility: inherited ? "inherited" : "local",
          sourceThreadId: "thread-1",
          sourceItemId: `team-${scenario}-${index}`,
          item: {
            id: `team-${scenario}-${index}`,
            threadId: "thread-1",
            runId: "run-1",
            providerTurnId: "turn-1",
            ordinal: index,
            status: retry && index === 0 ? "failed" : "completed",
            title: titles?.[index] ?? "Package audit",
            startedAt: null,
            completedAt: null,
            type: "subagent",
            subagentId: `node-${index}`,
            origin: "app_owned",
            driver: "claudeAgent",
            providerInstanceId: "claudeAgent",
            childThreadId: `child-${index}`,
            prompt: "Audit",
            result: `Saved result ${index}`,
          },
        } as never,
      }));
      // A page carries the old cards but no old roster. A fork may even have a
      // live update of the exact same assignment in its original chat.
      const roster = vi.spyOn(environmentThreadDetails, "threadAtom").mockReturnValue(
        Atom.make({
          environmentId: ACTIVE_THREAD_ENVIRONMENT_ID,
          projection: {
            subagents: [
              {
                id: inherited ? "node-0" : "follow-up",
                ...(remote ? { remote: { environmentId: computer } } : {}),
                origin: "app_owned",
                childThreadId: "child-0",
                status: "running",
                progress: "Later work",
                title: "Package audit",
                updatedAt: DateTime.makeUnsafe(MESSAGE_CREATED_AT),
                startedAt: null,
                completedAt: null,
                result: null,
              },
            ],
          } as unknown as OrchestrationV2ThreadProjection,
        }),
      );
      const open = vi.fn();
      let renderer: ReactTestRenderer | undefined;
      const phases = environmentSummaries.shownPhasesAtom;
      if (remote)
        environmentSummaries.shownPhasesAtom = Atom.make(
          new Map([[computer, "reconnecting" as const]]),
        );
      try {
        await act(() => {
          renderer = create(
            <MessagesTimeline
              {...buildProps()}
              timelineEntries={timelineEntries}
              onOpenThread={open}
            />,
          );
        });
        const group = renderer!.root.find(
          (node) => node.type === "button" && node.props["aria-label"]?.startsWith("3 subagents:"),
        );
        const summary = remote ? "1 unreachable · 2 done" : retry ? "1 working · 2 done" : "3 done";
        expect(group.props["aria-label"]).toBe(
          `3 subagents: ${titles?.join(", ") ?? "Package audit"}, ${summary}`,
        );
        expect(group.props["aria-expanded"]).toBe(false);
        await act(() => group.props.onClick({ nativeEvent: new Event("click") }));
        const visibleText = () =>
          renderer!.root
            .findAll((node) => typeof node.type === "string")
            .flatMap((node) => node.children.filter((child) => typeof child === "string"))
            .join("");
        const text = visibleText();
        expect(text).toContain(retry ? "Later work" : "Saved result 0");
        if (!retry) expect(text).not.toContain("Later work");
        if (titles) {
          const second = renderer!.root.find(
            (node) => node.type === "button" && node.props["aria-label"] === "Open Test payments",
          );
          await act(() => second.props.onClick());
          expect(open).toHaveBeenCalledWith(
            "child-1",
            [0, 1, 2].map((i) => ({
              environmentId: ACTIVE_THREAD_ENVIRONMENT_ID,
              threadId: `child-${i}`,
            })),
          );
          // The expanded roster already gives each task a line of its own.
          for (const title of titles) expect(text).toContain(title);
          expect(text).not.toContain(titles.join(", "));
          await act(() => group.props.onClick({ nativeEvent: new Event("click") }));
          expect(group.props["aria-label"]).toContain(titles.join(", "));
        }
        if (titles || scenario === "paged") {
          const { receiveWindowMessage } = await import("../../chatWindow/windowMessages");
          const toggle = (screenRecordingPrivacy: boolean) =>
            act(async () =>
              receiveWindowMessage({ type: "settings", patch: { screenRecordingPrivacy } }),
            );
          const original = group.props["aria-label"];
          try {
            await toggle(true);
            expect(group.props["aria-label"]).toBe("3 subagents, 3 done");
            expect(visibleText()).not.toMatch(/Review totals|Package audit/);
          } finally {
            await toggle(false);
          }
          expect(group.props["aria-label"]).toBe(original);
        }
      } finally {
        await act(() => renderer?.unmount());
        environmentSummaries.shownPhasesAtom = phases;
        roster.mockRestore();
      }
    },
  );

  it("opens a folded team for the member that find in chat goes to, past the first 24 too", async () => {
    activityTestState.expandedRuns = true;
    vi.stubGlobal("HTMLElement", ElementStub);
    window.HTMLElement = ElementStub as typeof HTMLElement;
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const timelineEntries = Array.from({ length: 30 }, (_, index) => ({
      id: `subagent-found-${index}`,
      kind: "event" as const,
      createdAt: MESSAGE_CREATED_AT,
      projectedItem: {
        position: 0,
        visibility: "local",
        sourceThreadId: "thread-1",
        sourceItemId: `subagent-found-${index}`,
        item: {
          id: `subagent-found-${index}`,
          threadId: "thread-1",
          runId: "run-1",
          providerTurnId: "provider-turn-1",
          ordinal: index,
          status: "completed",
          title: `Package audit ${index + 1}`,
          startedAt: null,
          completedAt: null,
          updatedAt: {},
          type: "subagent",
          subagentId: `node-found-${index}`,
          origin: "app_owned",
          driver: "claudeAgent",
          providerInstanceId: "claudeAgent",
          childThreadId: `thread-found-${index}`,
          prompt: "Audit",
          result: `Audit ${index + 1} finished`,
        },
      } as never,
    }));
    const props = buildProps();
    const timeline = (found: number | null, navigationId = found ?? 0) => (
      <ThreadFindTimelineContext
        value={{
          findOpen: found !== null,
          findExpanded: found !== null,
          findPositionReaderRef: { current: null },
          findSelectionReaderRef: { current: null },
          findQuery: found === null ? "" : "audit",
          activeFindMatch:
            found === null
              ? null
              : { entryId: `subagent-found-${found}`, runId: null, occurrence: 0 },
          findNavigationId: navigationId,
        }}
      >
        <MessagesTimeline {...props} timelineEntries={timelineEntries} />
      </ThreadFindTimelineContext>
    );
    let renderer: ReactTestRenderer | undefined;
    const shown = (entry: number) =>
      renderer!.root
        .findAll((node) => node.props["data-thread-find-entry"] === `subagent-found-${entry}`)
        .flatMap((node) => (typeof node.type === "string" ? node.children : []))
        .join("|");
    try {
      await act(() => {
        renderer = create(timeline(null));
      });
      expect(shown(2)).toBe("");
      await act(() => renderer!.update(timeline(2)));
      expect(shown(2)).toBe("Package audit 3|Audit 3 finished");
      const fold = () =>
        act(() =>
          renderer!.root
            .findAllByType("button")
            .find((node) => node.props["aria-label"]?.startsWith("30 subagents:"))!
            .props.onClick({ nativeEvent: new Event("click") }),
        );
      await fold();
      await act(() => renderer!.update(timeline(2)));
      expect(shown(2)).toBe("");
      // Another navigation to the same member should reveal it again.
      await act(() => renderer!.update(timeline(2, 3)));
      expect(shown(2)).toBe("Package audit 3|Audit 3 finished");
      await fold();
      expect(shown(28)).toBe("");
      await act(() => renderer!.update(timeline(28)));
      expect(shown(28)).toBe("Package audit 29|Audit 29 finished");
      // It stays as find left it, like a folded turn does.
      await act(() => renderer!.update(timeline(null)));
      expect(shown(28)).toBe("Package audit 29|Audit 29 finished");
    } finally {
      await act(() => renderer?.unmount());
      vi.stubGlobal("HTMLElement", undefined);
    }
  });

  it.each([9, 30])("keeps questions and failures visible among %i subagents", async (count) => {
    const waiting = count === 9 ? 0 : count - 2;
    const failed = waiting + 1;
    activityTestState.expandedRuns = true;
    activityTestState.subagentTooltips = true;
    entityTestState.childThreadInputs = [
      { id: `thread-subagent-${waiting}`, lineage: { parentThreadId: "thread-1" } },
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
            timelineEntries={Array.from({ length: count }, (_, index) => {
              const status: "waiting" | "failed" | "completed" =
                index === waiting ? "waiting" : index === failed ? "failed" : "completed";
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
                    progress: index === waiting ? "Which migration should ship?" : null,
                    result:
                      index === failed
                        ? "The package audit failed"
                        : index !== waiting
                          ? `Audit ${index + 1} finished`
                          : null,
                  },
                } as never,
              };
            })}
          />,
        );
      });
      const groupLabel = `${count} subagents: Package audit, 1 needs you · ${count - 2} done · 1 failed`;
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
      const urgent = [`Open Package audit ${waiting + 1}`, `Open Package audit ${failed + 1}`];
      const labels = () => memberButtons().map((node) => node.props["aria-label"]);
      expect(labels()).toEqual(urgent);
      expect(memberButtons()[0]?.props["aria-description"]).toBe("Needs your answer");
      expect(memberButtons()[1]?.props["aria-description"]).toBe("Failed");

      await act(() => group().props.onClick({ nativeEvent: new Event("click") }));
      expect(group().props["aria-expanded"]).toBe(true);
      expect(labels()).toEqual(expect.arrayContaining(urgent));
      if (count === 30) {
        const more = renderer!.root.find(
          (node) => node.type === "button" && node.children.join("") === "Show 4 more",
        );
        await act(() => more.props.onClick());
      }
      expect(labels()).toEqual(
        Array.from({ length: count }, (_, index) => `Open Package audit ${index + 1}`),
      );

      await act(() => group().props.onClick({ nativeEvent: new Event("click") }));
      expect(group().props["aria-expanded"]).toBe(false);
      expect(labels()).toEqual(urgent);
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

  it("says when a failed turn is tried again by itself, and how to stop that", () => {
    const item = {
      id: "provider-failure",
      type: "error",
      status: "failed",
      runId: null,
      failure: {
        class: "provider_error",
        summary: "The provider is temporarily unavailable, so try again in a moment.",
        message: "529 Overloaded.",
        code: null,
        retryable: true,
      },
      automaticProviderRetry: {
        attempt: 1,
        status: "scheduled",
        scheduledAt: "2026-06-20T00:01:00.000Z",
      },
    } as const;
    const markup = renderToStaticMarkup(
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
                label: "Automatic provider retry (1/5)",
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
    expect(markup).toContain("Retrying the same model at");
    expect(markup).toContain("Stop to cancel.");
  });

  it.each([
    {
      summary: "The provider’s rate limit was reached, so wait before you try again.",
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

describe("compaction summary disclosure", () => {
  it("opens a keyboard-scrollable compaction summary from the chat divider", async () => {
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
                id: "entry-compaction",
                kind: "work",
                createdAt: MESSAGE_CREATED_AT,
                entry: {
                  id: "work-compaction",
                  createdAt: MESSAGE_CREATED_AT,
                  label: "Context compacted 899K → 19K tokens",
                  detail: "Summary line 1\nSummary line 2",
                  tone: "info",
                  sourceActivityKind: "context-compaction",
                  toolLifecycleStatus: "completed",
                },
              },
            ]}
          />,
        );
      });
      const toggle = renderer!.root.findByProps({
        "aria-label": "Context compacted 899K → 19K tokens. Show summary",
      });
      await act(() => toggle.props.onClick());
      const panel = renderer!.root.findByProps({ "aria-label": "Compaction summary" });
      expect(panel.props.tabIndex).toBe(0);
      expect(panel.children.join("")).toContain("Summary line 1");
    } finally {
      await act(() => renderer?.unmount());
      vi.unstubAllGlobals();
    }
  });
});

it("uses the run's alias for a sent workflow even if its context record is gone", async () => {
  vi.unstubAllGlobals();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { __setClientSettingsForTests } = await import("../../hooks/useSettings");
  const { DEFAULT_CLIENT_SETTINGS } = await import("@t3tools/contracts/settings");
  const { receiveWindowMessage } = await import("../../chatWindow/windowMessages");
  const { privacyLabel } = await import("@t3tools/client-runtime/privacy");
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const label = "Orchard reports";
  const alias = privacyLabel(true, "Task", label, label);
  const link = `[${label}](t3-context://v1/workflow/plan)`;
  const entry = buildUserTimelineEntry(
    `Check ${link} and [Orchard draft](t3-context://v1/workflow/other)`,
  );
  const context: OrchestrationMessageContext = {
    version: 1,
    records: [
      {
        version: 1,
        kind: "workflow",
        contextId: ComposerContextId.make("plan"),
        label,
        workflowId: WorkflowId.make("orchard"),
      },
    ],
  };
  const message = { ...entry.message, context };
  try {
    await act(async () =>
      root.render(<MessagesTimeline {...buildProps()} timelineEntries={[{ ...entry, message }]} />),
    );
    expect(host.textContent).toContain(label);
    await act(async () =>
      receiveWindowMessage({ type: "settings", patch: { screenRecordingPrivacy: true } }),
    );
    expect(host.textContent).not.toContain("Orchard");
    expect(host.querySelector('[aria-label*="Orchard"]')).toBeNull();
    const chip = host.querySelector(`[aria-label="Workflow, ${alias}"]`);
    expect(chip?.textContent).toContain(alias);
    expect(chip?.getAttribute("data-markdown-copy")).toBe(link);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  }
});

it("keeps the real attachment for preview after a privacy change", async () => {
  vi.unstubAllGlobals();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { __setClientSettingsForTests } = await import("../../hooks/useSettings");
  const { DEFAULT_CLIENT_SETTINGS } = await import("@t3tools/contracts/settings");
  const { receiveWindowMessage } = await import("../../chatWindow/windowMessages");
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const onFileOpen = vi.fn();
  const entry = buildUserTimelineEntry(ATTACHMENT_ONLY_BOOTSTRAP_PROMPT);
  const attachment = {
    type: "file" as const,
    id: "report",
    name: "zuqreport.pdf",
    mimeType: "application/pdf",
    sizeBytes: 20,
    downloadable: true,
  };
  const message = { ...entry.message, attachments: [attachment] };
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
    expect(host.textContent).toContain(attachment.name);
    await act(async () =>
      receiveWindowMessage({ type: "settings", patch: { screenRecordingPrivacy: true } }),
    );
    expect(host.textContent).not.toMatch(/zuq/i);
    expect(host.querySelector('[aria-label*="zuq" i]')).toBeNull();
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[aria-label^="Preview File "]')!.click(),
    );
    expect(onFileOpen).toHaveBeenCalledExactlyOnceWith(attachment);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  }
});

it("redraws expanded changes and review cards when a window starts hiding names", async () => {
  vi.unstubAllGlobals();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { __setClientSettingsForTests, persistClientSettingsPatch } =
    await import("../../hooks/useSettings");
  const { DEFAULT_CLIENT_SETTINGS } = await import("@t3tools/contracts/settings");
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  activityTestState.expanded = true;
  activityTestState.expandedRuns = true;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const createdAt = "2026-03-17T19:12:28.000Z";
  try {
    await act(async () =>
      root.render(
        <MessagesTimeline
          {...buildProps()}
          workspaceRoot="/project"
          timelineEntries={[
            {
              id: "context",
              kind: "work",
              createdAt,
              entry: { id: "session", createdAt, label: "Session started", tone: "info" },
            },
            {
              id: "updates",
              kind: "work",
              createdAt,
              entry: {
                id: "updated",
                createdAt,
                label: "Updated files",
                tone: "tool",
                itemType: "file_change",
                toolLifecycleStatus: "completed",
                changedFiles: ["/project/marble/change.ts"],
              },
            },
            buildUserTimelineEntry(
              [
                '<review_comment sectionId="turn:2" sectionTitle="Turn 2" filePath="marble/note.ts" startIndex="3" endIndex="14" rangeLabel="+47 to +58">',
                "Please review",
                "```diff",
                "@@ -0,0 +47,2 @@",
                "+ example",
                "```",
                "</review_comment>",
              ].join("\n"),
            ),
          ]}
        />,
      ),
    );
    expect(host.textContent).toContain("note.ts");
    expect(host.textContent).toContain("change.ts");
    await act(async () =>
      persistClientSettingsPatch({ screenRecordingPrivacy: true }, async () => {}),
    );
    expect(host.textContent).not.toMatch(/marble|change\.ts|note\.ts/);
    expect(host.textContent).toContain("L47");
    expect(host.textContent).toMatch(/File \w+/);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  }
});
