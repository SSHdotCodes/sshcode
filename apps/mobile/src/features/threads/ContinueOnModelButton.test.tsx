// @vitest-environment jsdom
import { ConnectionTransientError } from "@t3tools/client-runtime/connection";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

const h = vi.hoisted(() => ({
  ids: 0,
  start: vi.fn(),
  detail: {
    projection: {
      runs: [
        {
          id: "failed",
          ordinal: 1,
          status: "failed",
          startedAt: null,
          completedAt: null,
          automaticProviderRetry: undefined as { readonly status: string } | undefined,
        },
      ] as Array<Record<string, unknown>>,
      thread: {
        projectId: null,
        runtimeMode: "full-access",
        interactionMode: "default",
        modelSelection: { instanceId: "codex", model: "gpt" },
      },
    },
  },
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (_atom: unknown, select?: (value: unknown) => unknown) =>
    select ? select(h.detail) : new Map([["mac", { providers: [], settings: {} }]]),
}));
vi.mock("expo-haptics", () => ({ selectionAsync: vi.fn() }));
vi.mock("react-native", () => ({
  Pressable: (props: { children: ReactNode; onPress: () => void }) => (
    <button type="button" onClick={props.onPress}>
      {props.children}
    </button>
  ),
}));
vi.mock("react-native-reanimated", () => ({
  default: { View: (props: { children: ReactNode }) => <div>{props.children}</div> },
  FadeInDown: { duration: () => undefined },
}));
vi.mock("../../components/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/AppText", () => ({
  AppText: (props: { children: ReactNode }) => <span>{props.children}</span>,
}));
vi.mock("../../components/ControlPillMenu", () => ({ ControlPillMenu: () => null }));
vi.mock("../../lib/modelOptions", () => ({
  buildModelOptions: () => [],
  groupByProvider: () => [],
  resolveProvidersEnabledForProject: () => [],
}));
vi.mock("../../lib/useCoarseNow", () => ({ useCoarseNow: () => 0 }));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => `id-${++h.ids}` }));
vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: { get: (atom: unknown) => (atom === "detail" ? h.detail : []) },
}));
vi.mock("../../state/server", () => ({ environmentServerConfigsAtom: {} }));
vi.mock("../../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../../state/thread-provider-switching", () => ({
  threadAllowsProviderSwitch: () => true,
}));
vi.mock("../../state/threads", () => ({
  environmentThreadDetails: { threadAtom: () => "detail" },
  environmentThreadShells: { threadShellsAtom: "shells" },
  threadEnvironment: { startTurn: "start" },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => h.start }));
vi.mock("./continueOnModelCandidates", () => ({
  phoneContinueCandidates: () => [
    { key: "claude", label: "Claude", selection: { instanceId: "claudeAgent", model: "claude" } },
  ],
  resolvePhoneContinueDispatch: (input: { selection: unknown }) => ({
    modelSelection: input.selection,
    interactionMode: "default",
  }),
}));

import { ContinueOnModelButton } from "./ContinueOnModelButton";

afterEach(() => {
  vi.unstubAllGlobals();
  h.start.mockClear();
  h.detail.projection.runs = [
    {
      id: "failed",
      ordinal: 1,
      status: "failed",
      startedAt: null,
      completedAt: null,
      automaticProviderRetry: undefined,
    },
  ];
});

it.each([true, false])(
  "is the same message after a lost answer (try again: %s)",
  async (sameModel) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    h.start.mockResolvedValue({
      _tag: "Failure",
      cause: Cause.fail(new ConnectionTransientError({ reason: "timeout", detail: "No answer." })),
    });
    const host = document.createElement("div");
    const root = createRoot(host);
    act(() =>
      root.render(
        <ContinueOnModelButton
          environmentId={EnvironmentId.make("mac")}
          threadId={ThreadId.make("chat")}
          runId={RunId.make("failed")}
          sameModel={sameModel}
          otherModels={!sameModel}
        />,
      ),
    );
    const press = () => act(async () => host.querySelector("button")!.click());
    await press();
    await press();
    expect(host.textContent).toBe(sameModel ? "Try again" : "Continue on Claude");
    // Without a model the chat stays on its own.
    expect(h.start.mock.lastCall![0].input.modelSelection).toEqual(
      sameModel ? undefined : { instanceId: "claudeAgent", model: "claude" },
    );
    const sent = h.start.mock.calls.map(([{ input }]) => [
      input.commandId,
      input.message.messageId,
    ]);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    act(() => root.unmount());
  },
);

it("keeps Try again visible when a held queued message waits behind the failed run, hides it during an automatic retry, and ignores same-tick double taps", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let settle!: () => void;
  h.start.mockImplementation(
    () =>
      new Promise((resolve) => {
        settle = () => resolve({ _tag: "Success", value: undefined });
      }),
  );
  h.detail.projection.runs = [
    { id: "failed", ordinal: 1, status: "failed", startedAt: null, completedAt: null },
    {
      id: "queued",
      ordinal: 2,
      status: "queued",
      queueHeld: true,
      startedAt: null,
      completedAt: null,
    },
  ];
  const host = document.createElement("div");
  const root = createRoot(host);
  act(() =>
    root.render(
      <ContinueOnModelButton
        environmentId={EnvironmentId.make("mac")}
        threadId={ThreadId.make("chat")}
        runId={RunId.make("failed")}
        sameModel
        otherModels
      />,
    ),
  );
  expect(host.textContent).toContain("Try again");
  const [tryAgain, continueOn] = [...host.querySelectorAll("button")];
  act(() => {
    tryAgain!.click();
    tryAgain!.click();
    continueOn!.click();
  });
  expect(h.start).toHaveBeenCalledTimes(1);
  await act(async () => settle());

  // While an automatic retry is scheduled, Try again stays hidden.
  h.detail.projection.runs = [
    {
      id: "failed",
      ordinal: 1,
      status: "failed",
      startedAt: null,
      completedAt: null,
      automaticProviderRetry: { status: "scheduled" },
    },
  ];
  act(() =>
    root.render(
      <ContinueOnModelButton
        environmentId={EnvironmentId.make("mac")}
        threadId={ThreadId.make("chat")}
        runId={RunId.make("failed")}
        sameModel
        otherModels
      />,
    ),
  );
  expect(host.textContent).not.toContain("Try again");
  expect(host.textContent).toContain("Continue on Claude");
  act(() => root.unmount());
});
