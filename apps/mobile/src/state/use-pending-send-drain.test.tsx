// @vitest-environment jsdom
import { RegistryContext } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import {
  CommandId,
  EnvironmentId,
  RuntimeRequestId,
  ThreadId,
  SideChatId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { act } from "react";
import { Alert } from "react-native";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { PendingSend } from "./pending-send-model";

const h = vi.hoisted(() => ({
  connected: false,
  permitted: true,
  wake: () => {},
  open: vi.fn(),
  answer: vi.fn(),
  saved: new Map<string, PendingSend>(),
  remove: vi.fn(),
  loads: 0,
}));
vi.mock("react-native", () => ({ Alert: { alert: vi.fn() } }));
vi.mock("../connection/network-recovery", () => ({
  subscribeNetworkRecovery: (wake: () => void) => {
    h.wake = wake;
    return () => {};
  },
}));
vi.mock("./use-remote-environment-registry", () => ({
  useRemoteConnectionStatus: () => ({
    connectedEnvironments: [
      { environmentId: "desk", connectionState: h.connected ? "connected" : "offline" },
    ],
  }),
}));
vi.mock("./session", () => ({
  useEnvironmentsWithScope: () => new Set(h.permitted ? ["desk"] : []),
  readEnvironmentScope: () => h.permitted,
}));
vi.mock("./server", () => ({ serverEnvironment: { openSideChat: "open" } }));
vi.mock("./threads", () => ({ threadEnvironment: { respondToUserInput: "answer" } }));
vi.mock("./use-atom-command", () => ({
  useAtomCommand: (command: string) => (command === "open" ? h.open : h.answer),
}));
vi.mock("./pending-sends", async () => {
  const { createPendingSendManager } = await import("./pending-send-manager");
  const { appAtomRegistry } = await import("./atom-registry");
  const pendingSends = createPendingSendManager(appAtomRegistry, {
    load: async () => {
      h.loads++;
      return { sends: [...h.saved.values()], errors: [] };
    },
    write: async (send) => {
      h.saved.set(send.id, send);
    },
    remove: async (send) => {
      await h.remove();
      h.saved.delete(send.id);
    },
  });
  return {
    pendingSends,
    acknowledgedSideChatsAtom: pendingSends.acknowledgedSideChatsAtom,
    acknowledgedUserInputKeysAtom: pendingSends.acknowledgedUserInputKeysAtom,
  };
});

import { appAtomRegistry } from "./atom-registry";
import {
  acknowledgedUserInputKeysAtom,
  acknowledgedSideChatsAtom,
  pendingSends,
} from "./pending-sends";
import { usePendingSendDrain } from "./use-pending-send-drain";
import { isClosedRuntimeRequestMessage } from "./pending-send-model";

const base = {
  id: CommandId.make("stable-id"),
  environmentId: EnvironmentId.make("desk"),
  threadId: ThreadId.make("thread"),
  createdAt: "2026-10-20T12:00:00.000Z",
};
let root: Root;
function Worker() {
  usePendingSendDrain();
  return null;
}
async function render() {
  await act(async () =>
    root.render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <Worker />
      </RegistryContext.Provider>,
    ),
  );
}
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  h.connected = false;
  h.permitted = true;
  h.saved.clear();
  h.remove.mockReset();
  h.loads = 0;
  h.open.mockReset();
  h.answer.mockReset();
  vi.mocked(Alert.alert).mockClear();
  appAtomRegistry.set(pendingSends.sendsAtom, []);
  appAtomRegistry.set(acknowledgedUserInputKeysAtom, new Set<string>());
  appAtomRegistry.set(acknowledgedSideChatsAtom, {});
  root = createRoot(document.createElement("div"));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
});

it.each(["side-question", "user-input"] as const)(
  "sends a restored offline %s automatically with its persisted id",
  async (kind) => {
    const send: PendingSend =
      kind === "side-question"
        ? { ...base, kind, prompt: "question" }
        : {
            ...base,
            kind,
            requestId: RuntimeRequestId.make("card"),
            answers: { choice: "keep this answer" },
          };
    h.saved.set(send.id, send);
    h.open.mockResolvedValue(
      AsyncResult.success({
        sideChatId: SideChatId.make("side"),
        threadId: base.threadId,
        kind: "btw",
        status: "running",
        messages: [],
        error: null,
      }),
    );
    h.answer.mockResolvedValue(AsyncResult.success({ sequence: 1 }));
    await render();
    expect(h.open).not.toHaveBeenCalled();
    expect(h.answer).not.toHaveBeenCalled();
    h.connected = true;
    await render();
    const command = kind === "side-question" ? h.open : h.answer;
    expect(command).toHaveBeenCalledOnce();
    expect(command.mock.calls[0]?.[0].input).toMatchObject(
      kind === "side-question"
        ? { messageId: send.id, prompt: "question" }
        : { commandId: send.id, answers: { choice: "keep this answer" } },
    );
    expect(h.saved.size).toBe(0);
  },
);

it("keeps a delayed answer for retry when another device archived its chat", async () => {
  const message = "This chat was archived. Unarchive it to send your answer.";
  const send: PendingSend = {
    ...base,
    kind: "user-input",
    requestId: RuntimeRequestId.make("card"),
    answers: { a: "keep these words" },
    requireUnarchived: true,
  };
  h.connected = true;
  h.saved.set(send.id, send);
  h.answer.mockImplementation(async ({ input }) =>
    input.requireUnarchived
      ? AsyncResult.failure(Cause.fail(new Error(message)))
      : AsyncResult.success({ sequence: 1 }),
  );
  await render();
  await act(async () => h.wake());
  expect(h.saved.get(send.id)).toEqual({ ...send, error: message });
  expect(h.answer).toHaveBeenCalledOnce();
  h.answer.mockResolvedValue(AsyncResult.success({ sequence: 1 }));
  await act(async () => pendingSends.retry(h.saved.get(send.id)!));
  expect(h.saved.size).toBe(0);
  expect(h.answer.mock.calls[1]?.[0].input.answers).toEqual(send.answers);
});

it("retries a lost acknowledgment immediately on a network wake with the same id", async () => {
  h.connected = true;
  h.saved.set(base.id, {
    ...base,
    kind: "user-input",
    requestId: RuntimeRequestId.make("card"),
    answers: { a: "yes" },
  });
  const delivered = new Set<string>();
  let effects = 0;
  h.answer.mockImplementation(async ({ input }: { input: { commandId: string } }) => {
    if (!delivered.has(input.commandId)) {
      delivered.add(input.commandId);
      effects++;
    }
    return h.answer.mock.calls.length === 1
      ? AsyncResult.failure(Cause.fail({ _tag: "EnvironmentRpcUnavailableError" }))
      : AsyncResult.success({ sequence: 1 });
  });
  await render();
  expect(h.answer).toHaveBeenCalledOnce();
  expect(h.saved.size).toBe(1);
  await act(async () => h.wake());
  expect(h.answer).toHaveBeenCalledTimes(2);
  expect(h.answer.mock.calls[1]?.[0].input.commandId).toBe(base.id);
  expect(effects).toBe(1);
  expect(h.saved.size).toBe(0);
});

it("reuses the same request across a dropped socket, old in-flight failure, and duplicate wakes", async () => {
  h.connected = true;
  const send: PendingSend = {
    ...base,
    kind: "user-input",
    requestId: RuntimeRequestId.make("card"),
    answers: { a: "keep this answer" },
  };
  h.saved.set(send.id, send);
  const accepted = new Set<string>();
  let acceptedEffects = 0;
  const firstAttempt = Promise.withResolvers<unknown>();
  h.answer.mockImplementation(async ({ input }: { input: { commandId: string } }) => {
    if (!accepted.has(input.commandId)) {
      accepted.add(input.commandId);
      acceptedEffects++;
    }
    if (h.answer.mock.calls.length === 1) return firstAttempt.promise;
    return AsyncResult.success({ sequence: 1 });
  });
  await render();
  expect(acceptedEffects).toBe(1);
  expect(h.saved.size).toBe(1);

  h.connected = false;
  await render();
  h.connected = true;
  await render();
  await act(async () => {
    h.wake();
    h.wake();
  });
  expect(h.answer).toHaveBeenCalledOnce();
  expect(h.saved.size).toBe(1);

  await act(async () => {
    firstAttempt.resolve(
      AsyncResult.failure(Cause.fail({ _tag: "EnvironmentRpcUnavailableError" })),
    );
  });
  expect(h.answer).toHaveBeenCalledTimes(2);
  expect(h.answer.mock.calls.map(([request]) => request.input.commandId)).toEqual([
    send.id,
    send.id,
  ]);
  expect(acceptedEffects).toBe(1);
  expect(h.saved.size).toBe(0);

  await act(async () => {
    h.wake();
    h.wake();
  });
  expect(h.answer).toHaveBeenCalledTimes(2);
});

it("keeps a nonretryable failure visible across wakes and resends only when asked", async () => {
  h.connected = true;
  h.saved.set(base.id, {
    ...base,
    kind: "user-input",
    requestId: RuntimeRequestId.make("card"),
    answers: { a: "keep this answer" },
  });
  h.answer
    .mockResolvedValueOnce(
      AsyncResult.failure(
        Cause.fail(
          Object.assign(new Error("This answer was refused."), {
            _tag: "OrchestrationDispatchCommandError",
          }),
        ),
      ),
    )
    .mockResolvedValueOnce(AsyncResult.success({ sequence: 1 }));
  await render();
  expect(h.answer).toHaveBeenCalledOnce();
  expect(h.saved.get(base.id)?.error).toBe("This answer was refused.");

  await act(async () => {
    h.wake();
    h.wake();
    await vi.advanceTimersByTimeAsync(60_000);
  });
  expect(h.answer).toHaveBeenCalledOnce();
  expect(h.saved.size).toBe(1);
  expect(h.saved.get(base.id)?.error).toBe("This answer was refused.");

  const failed = appAtomRegistry.get(pendingSends.sendsAtom)[0]!;
  await act(async () => {
    await pendingSends.retry(failed);
  });
  expect(h.answer).toHaveBeenCalledTimes(2);
  expect(h.answer.mock.calls[1]?.[0].input.commandId).toBe(base.id);
  expect(h.saved.size).toBe(0);
});

it("keeps a rejected answer visible and does not repeatedly resend it", async () => {
  h.connected = true;
  h.saved.set(base.id, {
    ...base,
    kind: "user-input",
    requestId: RuntimeRequestId.make("card"),
    answers: { a: "yes" },
  });
  h.answer.mockResolvedValue(
    AsyncResult.failure(
      Cause.fail({ _tag: "OrchestrationDispatchCommandError", message: "Question closed" }),
    ),
  );
  await render();
  expect(appAtomRegistry.get(pendingSends.sendsAtom)[0]?.error).toBe("Could not send. Try again.");
  await act(async () => {
    h.wake();
    await vi.advanceTimersByTimeAsync(60_000);
  });
  expect(h.answer).toHaveBeenCalledOnce();
  expect(h.saved.size).toBe(1);
});

it.each(["OrchestrationV2DispatchCommandError", "OrchestrationDispatchCommandError"])(
  "drops a closed-card %s without offering a retry",
  async (tag) => {
    h.connected = true;
    h.saved.set(base.id, {
      ...base,
      kind: "user-input",
      requestId: RuntimeRequestId.make("card"),
      answers: { a: "Restart now (Recommended)" },
    });
    h.answer.mockResolvedValue(
      AsyncResult.failure(
        Cause.fail({
          _tag: tag,
          message: "Runtime request runtime-request:ask-user:thread:card is resolved.",
        }),
      ),
    );
    await render();
    expect(h.answer).toHaveBeenCalledOnce();
    expect(h.saved.size).toBe(0);
    expect(appAtomRegistry.get(pendingSends.sendsAtom)).toEqual([]);
  },
);

it("tells the user once when a queued reply loses to another answer", async () => {
  h.connected = true;
  h.saved.set(base.id, {
    ...base,
    kind: "user-input",
    requestId: RuntimeRequestId.make("card"),
    answers: { a: "yes" },
  });
  h.answer.mockResolvedValue(
    AsyncResult.failure(
      Cause.fail({
        _tag: "OrchestrationV2DispatchCommandError",
        message: "This was already answered.",
      }),
    ),
  );
  h.remove.mockRejectedValueOnce(new Error("Storage busy"));
  await render();
  await act(async () => {
    h.wake();
    await vi.advanceTimersByTimeAsync(60_000);
  });
  expect(Alert.alert).toHaveBeenCalledExactlyOnceWith(
    "This request was already answered or closed.",
    "Check the chat to see which answer went through.",
  );
  expect(h.answer).toHaveBeenCalledOnce();
  expect(h.saved.size).toBe(0);
});

it("clears a saved failed answer to a closed card without resending it", async () => {
  h.connected = true;
  h.saved.set(base.id, {
    ...base,
    kind: "user-input",
    requestId: RuntimeRequestId.make("card"),
    answers: { a: "yes" },
    error: "Runtime request runtime-request:ask-user:thread:card is resolved.",
  });
  await render();
  await act(async () => vi.advanceTimersByTimeAsync(0));
  expect(h.answer).not.toHaveBeenCalled();
  expect(h.saved.size).toBe(0);
});

it.each([
  ["Runtime request runtime-request:ask-user:t:c is resolved.", true],
  ["Runtime request r was not found.", true],
  ["This was already answered.", true],
  ["This no longer needs an answer.", true],
  ["Runtime request r no longer exists on thread t.", true],
  ["Runtime request r is pending.", false],
  ["Runtime request r on thread t is not ready for response execution.", false],
  ["Question closed", false],
] as const)("reads %s as a closed card: %s", (message, closed) => {
  expect(isClosedRuntimeRequestMessage(message)).toBe(closed);
});

it("waits for the destination's operate grant before delivering a restored send", async () => {
  h.connected = true;
  h.permitted = false;
  h.saved.set(base.id, { ...base, kind: "side-question", prompt: "keep me" });
  await render();
  expect(h.open).not.toHaveBeenCalled();
  expect(h.saved.size).toBe(1);
});

it("replays immediately when the old socket fails after the replacement is ready", async () => {
  h.connected = true;
  h.saved.set(base.id, { ...base, kind: "side-question", prompt: "question" });
  const first = Promise.withResolvers<unknown>();
  h.open.mockReturnValueOnce(first.promise).mockResolvedValueOnce(AsyncResult.success({}));
  await render();
  h.connected = false;
  await render();
  h.connected = true;
  await render();
  await act(async () => first.resolve(AsyncResult.failure(Cause.interrupt())));
  expect(h.open).toHaveBeenCalledTimes(2);
  expect(h.saved.size).toBe(0);
  await act(async () => h.wake());
  expect(h.loads).toBe(1);
});

it.each(["user-input", "side-question"] as const)(
  "does not restore a forgotten computer from a late %s delivery",
  async (kind) => {
    const send: PendingSend =
      kind === "user-input"
        ? {
            ...base,
            kind,
            requestId: RuntimeRequestId.make("late-card"),
            answers: { choice: "old answer" },
          }
        : { ...base, kind, prompt: "old question" };
    h.saved.set(send.id, send);
    h.connected = true;
    const gate = Promise.withResolvers<ReturnType<typeof AsyncResult.success>>();
    const command = kind === "user-input" ? h.answer : h.open;
    command.mockReturnValue(gate.promise);
    await render();
    expect(command).toHaveBeenCalledTimes(1);
    h.connected = false;
    await act(async () => pendingSends.clearEnvironment(send.environmentId));
    await act(async () =>
      gate.resolve(AsyncResult.success({ sideChatId: SideChatId.make("old-side") })),
    );
    expect(appAtomRegistry.get(acknowledgedUserInputKeysAtom).size).toBe(0);
    expect(appAtomRegistry.get(acknowledgedSideChatsAtom)).toEqual({});
    expect(h.saved.size).toBe(0);
    expect(h.remove).toHaveBeenCalledOnce();
  },
);

it("clears accepted answers and side chats only for the removed computer", async () => {
  const other = "desk%3Ashared:thread";
  const question = "desk:thread:user-input:question";
  const retained = other + ":user-input:question";
  const snapshot = {
    sideChatId: SideChatId.make("side"),
    threadId: base.threadId,
    kind: "side",
    status: "idle",
    messages: [],
    error: null,
  } as const;
  appAtomRegistry.set(acknowledgedSideChatsAtom, { "desk:thread": snapshot, [other]: snapshot });
  appAtomRegistry.set(acknowledgedUserInputKeysAtom, new Set([question, retained]));
  await pendingSends.clearEnvironment(base.environmentId);
  expect(appAtomRegistry.get(acknowledgedSideChatsAtom)).toEqual({ [other]: snapshot });
  expect(appAtomRegistry.get(acknowledgedUserInputKeysAtom)).toEqual(new Set([retained]));
});

it("finishes acknowledged cleanup offline after a transient disk failure", async () => {
  h.connected = true;
  h.saved.set(base.id, { ...base, kind: "side-question", prompt: "question" });
  h.open.mockResolvedValue(AsyncResult.success({}));
  h.remove.mockRejectedValueOnce(new Error("disk busy"));
  await render();
  expect(h.saved.size).toBe(1);
  expect(appAtomRegistry.get(pendingSends.awaitingAckAtom)).toEqual([]);
  h.connected = false;
  await render();
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  expect(h.saved.size).toBe(0);
  expect(h.open).toHaveBeenCalledOnce();
});
