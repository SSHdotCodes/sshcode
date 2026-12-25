// @vitest-environment jsdom
import { RegistryContext } from "@effect/atom-react";
import { act, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const fixture = vi.hoisted(() => ({ pending: true, keepUserInputOpen: vi.fn() }));
vi.mock("./pending-sends", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    acknowledgedUserInputKeysAtom: Atom.make(new Set<string>()),
    pendingSends: { sendsAtom: Atom.make([]), enqueue: vi.fn() },
    pendingSendMetadata: () => ({ id: "stable-answer-id", createdAt: "2026-10-20T12:00:00.000Z" }),
  };
});
vi.mock("react-native", () => ({ Alert: { alert: vi.fn() }, Platform: { OS: "ios" } }));
vi.mock("../lib/atomic-file", () => ({ writeFileAtomically: vi.fn(async () => {}) }));
vi.mock("./thread-outbox", () => ({
  flushThreadOutbox: vi.fn(async () => {}),
  threadOutboxManager: { subscribe: () => () => {} },
}));
vi.mock("./composer-attachment-uploads", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    ...(await import("../lib/composerAttachmentUploadQueue")),
    composerAttachmentUploadsAtom: Atom.make({}).pipe(Atom.keepAlive),
  };
});
vi.mock("./entities", () => ({
  useServerConfigs: () =>
    new Map([
      [
        "environment-1",
        {
          environment: {
            capabilities: {
              questionAttachments: true,
              questionKeepOpen: true,
              attachmentUploads: true,
              fileAttachments: { maxUploadBytes: 20_000_000 },
            },
          },
        },
      ],
    ]),
}));
vi.mock("./session", () => ({ readEnvironmentScope: () => true }));
vi.mock("./threads", () => ({
  threadEnvironment: { keepUserInputOpen: fixture.keepUserInputOpen },
}));
vi.mock("./use-atom-command", () => ({
  useAtomCommand: (command: unknown) => command ?? vi.fn(),
}));
vi.mock("./use-thread-selection", () => {
  const selectedThread = { environmentId: "environment-1", id: "thread-1" };
  return { useThreadSelection: () => ({ selectedThread }) };
});
vi.mock("./use-thread-detail", () => {
  const empty = { approvals: [], userInputs: [] };
  const pending = {
    approvals: [],
    userInputs: [
      {
        requestId: "request-1",
        createdAt: "2026-09-08T00:00:00Z",
        responseCapability: "live",
        dismissible: false,
        questions: ["first", "second"].map((id) => ({
          id,
          header: id,
          question: `Attach ${id} file`,
          options: [],
          allowCustomAnswer: true,
          multiSelect: false,
        })),
      },
    ],
  };
  return { useSelectedThreadPendingRequests: () => (fixture.pending ? pending : empty) };
});

import { RuntimeRequestId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  questionAttachmentDraftKey,
  questionAttachmentPreparationAtom,
} from "./question-attachments";
import { appAtomRegistry } from "./atom-registry";
import { composerAttachmentUploadsAtom } from "./composer-attachment-uploads";
import {
  composerDraftsAtom,
  resetComposerDraftsLoadState,
  setComposerDraftText,
  useComposerDraft,
  type ComposerDraft,
} from "./use-composer-drafts";
import {
  sentAnswerStillInBox,
  typedAnswerForSubmit,
  useSelectedThreadRequests,
} from "./use-selected-thread-requests";

const environmentId = EnvironmentId.make("environment-1");
const key = (question: string) =>
  questionAttachmentDraftKey(
    environmentId,
    ThreadId.make("thread-1"),
    RuntimeRequestId.make("request-1"),
    question,
  );
let root: Root | undefined;
const draftKey = "environment-1:thread-1";
function mountRequests() {
  let renders = 0;
  let current: ReturnType<typeof useSelectedThreadRequests>;
  const host = document.createElement("div");
  function Requests() {
    const requests = useSelectedThreadRequests();
    useLayoutEffect(() => {
      current = requests;
      renders++;
    });
    return null;
  }
  function Composer() {
    const draft = useComposerDraft(draftKey);
    return <span>{draft.text}</span>;
  }
  const mounted = createRoot(host);
  root = mounted;
  act(() =>
    mounted.render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <Requests />
        <Composer />
      </RegistryContext.Provider>,
    ),
  );
  return {
    requests: () => current,
    canSubmit: () => current.activePendingUserInputAnswers !== null,
    renderCount: () => renders,
    host,
  };
}
function attached(id: string): ComposerDraft {
  return {
    text: "",
    attachments: [
      {
        id,
        type: "file",
        name: `${id}.txt`,
        mimeType: "text/plain",
        sizeBytes: 4,
        fileUri: `file:///${id}.txt`,
      },
    ],
  };
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.pending = true;
  resetComposerDraftsLoadState();
  appAtomRegistry.set(questionAttachmentPreparationAtom, {});
  appAtomRegistry.set(composerDraftsAtom, {
    [key("first")]: attached("first"),
    [key("second")]: attached("second"),
  });
  appAtomRegistry.set(composerAttachmentUploadsAtom, {
    "environment-1:first": { status: "ready" },
  });
});
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});
describe("question attachment submission readiness", () => {
  const finished = {
    "environment-1:first": { status: "ready" },
    "environment-1:second": { status: "ready" },
  } as const;
  it.each([
    undefined,
    { status: "uploading", progress: 0.5 },
    { status: "failed", reason: "Offline" },
  ] as const)("keeps Submit disabled until all question uploads finish: %j", (state) => {
    if (state)
      appAtomRegistry.set(composerAttachmentUploadsAtom, {
        ...finished,
        "environment-1:second": state,
      });
    const probe = mountRequests();
    expect(probe.canSubmit()).toBe(false);
    act(() => appAtomRegistry.set(composerAttachmentUploadsAtom, finished));
    expect(probe.canSubmit()).toBe(true);
  });
  it("ignores an upload in another environment", () => {
    appAtomRegistry.set(composerAttachmentUploadsAtom, {
      ...finished,
      "environment-2:second": { status: "uploading", progress: 0.5 },
    });
    expect(mountRequests().canSubmit()).toBe(true);
  });
  it("waits for attachment preparation even when uploads are ready", () => {
    appAtomRegistry.set(composerAttachmentUploadsAtom, finished);
    appAtomRegistry.set(questionAttachmentPreparationAtom, { [key("first")]: 1 });
    const probe = mountRequests();
    expect(probe.canSubmit()).toBe(false);
    act(() => appAtomRegistry.set(questionAttachmentPreparationAtom, {}));
    expect(probe.canSubmit()).toBe(true);
    act(() => appAtomRegistry.set(composerDraftsAtom, { [key("first")]: attached("first") }));
    expect(probe.canSubmit()).toBe(false);
  });

  it.each([false, true])(
    "keeps the request view idle for unrelated draft edits (pending %s)",
    (pending) => {
      fixture.pending = pending;
      if (!pending) appAtomRegistry.set(composerDraftsAtom, {});
      const probe = mountRequests();
      act(() => setComposerDraftText(draftKey, "x"));
      const initial = probe.renderCount();
      const iterations = process.env.PHONE_TYPING_BENCH ? 200 : 25;
      const elapsed: number[] = [];
      for (let i = 1; i <= iterations; i++) {
        const start = performance.now();
        act(() => setComposerDraftText(draftKey, "x".repeat(i + 1)));
        elapsed.push(performance.now() - start);
      }
      const renders = probe.renderCount() - initial;
      if (process.env.PHONE_TYPING_BENCH) {
        elapsed.sort((a, b) => a - b);
        console.log(
          JSON.stringify({ pending, iterations, renders, p50: elapsed[99], p90: elapsed[179] }),
        );
      }
      expect(probe.host.textContent).toBe("x".repeat(iterations + 1));
      expect(renders).toBe(0);
    },
  );

  it("keeps a typed answer and its matching message box in sync", () => {
    const probe = mountRequests();
    act(() =>
      probe
        .requests()
        .onChangeUserInputCustomAnswer(RuntimeRequestId.make("request-1"), "second", "Yes"),
    );
    expect(probe.host.textContent).toBe("Yes");
    expect(probe.requests().activePendingUserInputDrafts.second?.customAnswer).toBe("Yes");
  });

  it("keeps a waiting card open while the user works on it, at most every two minutes", () => {
    vi.useFakeTimers({ now: Date.parse("2026-09-08T00:01:00Z"), toFake: ["Date"] });
    try {
      fixture.keepUserInputOpen.mockClear();
      const probe = mountRequests();
      const type = (text: string) =>
        act(() =>
          probe
            .requests()
            .onChangeUserInputCustomAnswer(RuntimeRequestId.make("request-1"), "first", text),
        );
      type("Y");
      expect(fixture.keepUserInputOpen).not.toHaveBeenCalled();
      vi.setSystemTime(Date.parse("2026-09-08T00:09:00Z"));
      type("Ye");
      type("Yes");
      expect(fixture.keepUserInputOpen.mock.calls).toEqual([
        [{ environmentId, input: { threadId: "thread-1", requestId: "request-1" } }],
      ]);
      vi.setSystemTime(Date.parse("2026-09-08T00:11:00Z"));
      type("Yes!");
      expect(fixture.keepUserInputOpen).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears a late attachment draft for a closed question only in this thread", () => {
    fixture.pending = false;
    appAtomRegistry.set(composerDraftsAtom, {});
    mountRequests();
    const other = questionAttachmentDraftKey(
      environmentId,
      ThreadId.make("thread-2"),
      "request-1",
      "first",
    );
    act(() =>
      appAtomRegistry.set(composerDraftsAtom, {
        [key("first")]: { text: "pending", attachments: [] },
        [other]: { text: "elsewhere", attachments: [] },
      }),
    );
    expect(Object.keys(appAtomRegistry.get(composerDraftsAtom))).toEqual([other]);
  });
});

describe("a typed answer and the message box", () => {
  it("sends what is in the message box, where the answer is typed", () => {
    expect(typedAnswerForSubmit("use the second plan", "use the sec")).toBe("use the second plan");
  });

  it("keeps the card's answer when the box is empty, as on a retry after a failed send", () => {
    expect(typedAnswerForSubmit("", "use the second plan")).toBe("use the second plan");
    expect(typedAnswerForSubmit("", undefined)).toBe("");
  });

  it("clears the box only while it still holds the sent answer", () => {
    expect(sentAnswerStillInBox("use the second plan", "use the second plan")).toBe(true);
    // Something typed after sending is a new draft, and an option answer leaves the box alone.
    expect(sentAnswerStillInBox("and one more thing", "use the second plan")).toBe(false);
    expect(sentAnswerStillInBox("", "")).toBe(false);
  });
});
