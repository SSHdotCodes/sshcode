// @vitest-environment jsdom
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  ThreadId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import type { SubagentStart } from "../../state/subagentStart";
import { SubagentStartView } from "./SubagentStartView";

const send = vi.hoisted(() => vi.fn());
vi.mock("../../state/use-orchestration-command", () => ({ useOrchestrationCommand: () => send }));
vi.mock("../../state/entities", () => ({
  useThreadShell: () => ({ title: "Lead" }),
  useProject: () => null,
  useServerConfig: () => null,
}));
vi.mock("../../hooks/useSettings", () => ({ useEnvironmentSettings: () => ({}) }));
vi.mock("../../hooks/useTheme", () => ({ useResolvedTheme: () => "light" }));
vi.mock("../../state/environments", () => ({ useEnvironment: () => null }));
vi.mock("../../state/subagentStart", () => ({ useRemovedSubagents: () => ({}) }));
vi.mock("~/hooks/usePrivacyMode", () => import("~/test/namesShown"));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("./MessagesTimeline", () => ({
  MessagesTimeline: ({ footer }: { footer: ReactNode }) => footer,
}));
vi.mock("./ProviderInstanceIcon", () => ({ ProviderInstanceIcon: () => null }));

it("asks to check the lead after a lost reply and reuses the request on retry", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const environmentId = EnvironmentId.make("computer");
  const start: SubagentStart = {
    lead: scopeThreadRef(environmentId, ThreadId.make("lead")),
    agent: {
      id: NodeId.make("task"),
      threadId: ThreadId.make("lead"),
      runId: null,
      parentNodeId: NodeId.make("parent"),
      origin: "app_owned",
      createdBy: "agent",
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerThreadId: null,
      childThreadId: null,
      nativeTaskRef: null,
      model: null,
      result: null,
      prompt: "Review this change",
      title: "Review",
      status: "failed",
      startedAt: null,
      completedAt: null,
      updatedAt: DateTime.makeUnsafe(0),
    },
  };
  const retry = () =>
    act(async () =>
      [...host.querySelectorAll("button")].find((b) => b.textContent === "Try again")!.click(),
    );
  send
    .mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()))
    .mockResolvedValueOnce(AsyncResult.success({}));
  try {
    await act(async () =>
      root.render(
        <SubagentStartView
          start={start}
          child={scopeThreadRef(environmentId, ThreadId.make("child"))}
        />,
      ),
    );
    await retry();
    expect(send).toHaveBeenCalledOnce();
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/check the lead/i);
    await retry();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
