// @vitest-environment jsdom
import { EnvironmentId, MessageId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts";
import { act, createElement, memo, useContext } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const spies = vi.hoisted(() => ({
  itemSupportTargets: [] as Array<unknown>,
  itemSupportResult: {
    run: undefined as { status: string } | undefined,
    providerSession: undefined as { capabilities: unknown } | undefined,
  },
  threadAtomReads: 0,
}));

vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: vi.fn() }),
}));
vi.mock("react-native", () => ({
  Alert: { alert: vi.fn() },
}));
vi.mock("../../state/v2-item-support", () => ({
  useV2ItemSupport: (target: unknown) => {
    spies.itemSupportTargets.push(target);
    return spies.itemSupportResult;
  },
}));
vi.mock("../../state/threads", async () => {
  const { Atom: ReactAtom } = await import("effect/reactivity");
  const nullThreadAtom = ReactAtom.make(null as { projection: unknown } | null);
  return {
    environmentThreadDetails: {
      threadAtom: () => {
        spies.threadAtomReads += 1;
        return nullThreadAtom;
      },
    },
    environmentThreadShells: {
      threadShellAtom: () => ReactAtom.make(null),
    },
    threadEnvironment: {
      forkFromRun: {},
      revertCheckpoint: {},
    },
  };
});
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => vi.fn(),
}));
vi.mock("../../state/use-atom-query-runner", () => ({
  useAtomQueryRunner: () => vi.fn(),
}));
vi.mock("../../state/assets", () => ({
  assetEnvironment: { createUrl: {} },
}));
vi.mock("../../state/session", async () => {
  const { Atom: ReactAtom } = await import("effect/reactivity");
  return {
    environmentSession: {
      preparedConnectionValueAtom: () => ReactAtom.make(null),
    },
  };
});
vi.mock("../../lib/uuid", () => ({
  uuidv4: () => "uuid-1",
}));
vi.mock("../../lib/environmentFileCache", () => ({
  downloadEnvironmentFile: vi.fn(),
  environmentFileIdentity: vi.fn(),
}));

import { MessageMenuContext, type MessageMenuAction } from "../../native/MessageMenuContext";
import type { ThreadFeedMessage } from "../../lib/threadActivity";
import { MessageWorkflowProvider } from "./MessageWorkflowProvider";

const ENV_ID = EnvironmentId.make("env-1");
const THREAD_ID = ThreadId.make("thread-1");
const RUN_ID = RunId.make("run-1");

function makeMessage(
  role: "user" | "assistant",
  status: "completed" | "running" = "completed",
): ThreadFeedMessage {
  const sourceItemId = TurnItemId.make(`${role}-item-${status}`);
  return {
    id: MessageId.make(`${role}-msg-${status}`),
    role,
    text: "Hello",
    attachments: [],
    createdAt: "2026-12-03T12:00:00.000Z",
    streaming: status === "running",
    runId: RUN_ID,
    sourceThreadId: THREAD_ID,
    visibility: "local",
    inputIntent: role === "user" ? "turn_start" : undefined,
    projectedItem: {
      sourceThreadId: THREAD_ID,
      sourceItemId,
      item:
        role === "assistant"
          ? {
              type: "assistant_message",
              id: sourceItemId,
              runId: RUN_ID,
              status,
            }
          : {
              type: "user_message",
              id: sourceItemId,
              runId: RUN_ID,
              status,
            },
    },
  } as unknown as ThreadFeedMessage;
}

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  spies.itemSupportTargets.length = 0;
  spies.itemSupportResult = { run: undefined, providerSession: undefined };
  spies.threadAtomReads = 0;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

const MenuProbe = memo(function MenuProbe(props: {
  readonly onRender: (menu: ReadonlyArray<MessageMenuAction>) => void;
}) {
  const menu = useContext(MessageMenuContext);
  props.onRender(menu);
  return createElement("span", null, "row");
});

it("skips threadAtom subscriptions on streaming assistant rows and active user rows and preserves MessageMenuContext identity", () => {
  const seenMenus: Array<ReadonlyArray<MessageMenuAction>> = [];
  const onRender = vi.fn((menu: ReadonlyArray<MessageMenuAction>) => {
    seenMenus.push(menu);
  });

  const streamingAssistant = makeMessage("assistant", "running");
  const renderAssistant = (threadTitle: string) =>
    act(() =>
      root.render(
        <MessageWorkflowProvider
          message={streamingAssistant}
          projectedItem={streamingAssistant.projectedItem!}
          environmentId={ENV_ID}
          threadId={THREAD_ID}
          threadTitle={threadTitle}
          draftKey="draft-1"
          canOperate
          supportsRollback
          active
          rewindInProgress={false}
          onRewindingChange={() => {}}
        >
          <MenuProbe onRender={onRender} />
        </MessageWorkflowProvider>,
      ),
    );

  renderAssistant("Chat 1");
  renderAssistant("Chat 1 renamed");

  expect(spies.itemSupportTargets).toEqual([null, null]);
  expect(spies.threadAtomReads).toBe(0);
  expect(onRender).toHaveBeenCalledTimes(1);
  expect(seenMenus[0]).toEqual([]);

  // Active user row also skips both useV2ItemSupport and threadAtom edit-target subscription.
  const userMessage = makeMessage("user", "completed");
  spies.itemSupportTargets.length = 0;
  onRender.mockClear();
  seenMenus.length = 0;
  act(() =>
    root.render(
      <MessageWorkflowProvider
        message={userMessage}
        projectedItem={userMessage.projectedItem!}
        environmentId={ENV_ID}
        threadId={THREAD_ID}
        threadTitle="Chat 1"
        draftKey="draft-1"
        canOperate
        supportsRollback
        active
        rewindInProgress={false}
        onRewindingChange={() => {}}
      >
        <MenuProbe onRender={onRender} />
      </MessageWorkflowProvider>,
    ),
  );
  expect(spies.itemSupportTargets).toEqual([null]);
  expect(spies.threadAtomReads).toBe(0);
});

it("exposes a stable Fork action for completed assistant messages without churning child renders", () => {
  spies.itemSupportResult = {
    run: { status: "completed" },
    providerSession: undefined,
  };
  const seenMenus: Array<ReadonlyArray<MessageMenuAction>> = [];
  const onRender = vi.fn((menu: ReadonlyArray<MessageMenuAction>) => {
    seenMenus.push(menu);
  });

  const completedAssistant = makeMessage("assistant", "completed");
  const renderRow = (threadTitle: string) =>
    act(() =>
      root.render(
        <MessageWorkflowProvider
          message={completedAssistant}
          projectedItem={completedAssistant.projectedItem!}
          environmentId={ENV_ID}
          threadId={THREAD_ID}
          threadTitle={threadTitle}
          draftKey="draft-1"
          canOperate
          supportsRollback
          active={false}
          rewindInProgress={false}
          onRewindingChange={() => {}}
        >
          <MenuProbe onRender={onRender} />
        </MessageWorkflowProvider>,
      ),
    );

  renderRow("Chat 1");
  renderRow("Chat 1 renamed");

  expect(spies.threadAtomReads).toBe(0);
  expect(spies.itemSupportTargets[0]).toEqual({
    environmentId: ENV_ID,
    sourceThreadId: THREAD_ID,
    sourceItemId: completedAssistant.projectedItem!.sourceItemId,
  });
  expect(seenMenus[0]?.map((action) => action.text)).toEqual(["Fork from here"]);
  expect(onRender).toHaveBeenCalledTimes(1);
});

it("enables Fork from here as soon as a streaming assistant message transitions to completed", () => {
  spies.itemSupportResult = {
    run: { status: "completed" },
    providerSession: undefined,
  };
  const seenMenus: Array<ReadonlyArray<MessageMenuAction>> = [];
  const onRender = vi.fn((menu: ReadonlyArray<MessageMenuAction>) => {
    seenMenus.push(menu);
  });

  const streamingAssistant = makeMessage("assistant", "running");
  act(() =>
    root.render(
      <MessageWorkflowProvider
        message={streamingAssistant}
        projectedItem={streamingAssistant.projectedItem!}
        environmentId={ENV_ID}
        threadId={THREAD_ID}
        threadTitle="Chat 1"
        draftKey="draft-1"
        canOperate
        supportsRollback
        active
        rewindInProgress={false}
        onRewindingChange={() => {}}
      >
        <MenuProbe onRender={onRender} />
      </MessageWorkflowProvider>,
    ),
  );
  expect(spies.itemSupportTargets).toEqual([null]);
  expect(seenMenus.at(-1)).toEqual([]);

  const completedAssistant = makeMessage("assistant", "completed");
  act(() =>
    root.render(
      <MessageWorkflowProvider
        message={completedAssistant}
        projectedItem={completedAssistant.projectedItem!}
        environmentId={ENV_ID}
        threadId={THREAD_ID}
        threadTitle="Chat 1"
        draftKey="draft-1"
        canOperate
        supportsRollback
        active={false}
        rewindInProgress={false}
        onRewindingChange={() => {}}
      >
        <MenuProbe onRender={onRender} />
      </MessageWorkflowProvider>,
    ),
  );
  expect(spies.itemSupportTargets.at(-1)).toEqual({
    environmentId: ENV_ID,
    sourceThreadId: THREAD_ID,
    sourceItemId: completedAssistant.projectedItem!.sourceItemId,
  });
  expect(seenMenus.at(-1)?.map((action) => action.text)).toEqual(["Fork from here"]);
});
