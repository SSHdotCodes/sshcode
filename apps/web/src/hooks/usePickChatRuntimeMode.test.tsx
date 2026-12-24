import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act, create } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({ pick: vi.fn(), remember: vi.fn(), toast: vi.fn() }));
vi.mock("../state/use-orchestration-command", () => ({
  useOrchestrationCommand: () => harness.pick,
}));
vi.mock("../state/use-atom-command", () => ({ useAtomCommand: () => harness.remember }));
vi.mock("../state/threads", () => ({ threadEnvironment: {} }));
vi.mock("../state/server", () => ({ serverEnvironment: {} }));
vi.mock("../state/session", () => ({ readEnvironmentScope: () => true }));
vi.mock("../components/ui/toast", () => ({ toastManager: { add: harness.toast } }));

import { usePickChatRuntimeMode } from "./usePickChatRuntimeMode";

afterEach(() => vi.unstubAllGlobals());

it("says so and remembers nothing when the server refuses the change", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  harness.pick.mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("Not allowed."))));
  let pick!: ReturnType<typeof usePickChatRuntimeMode>;
  function Host() {
    pick = usePickChatRuntimeMode();
    return null;
  }
  await act(() => {
    create(<Host />);
  });
  await pick({
    environmentId: EnvironmentId.make("local"),
    projectId: ProjectId.make("project"),
    threadId: ThreadId.make("thread"),
    mode: "full-access",
  });
  expect(harness.toast.mock.calls[0]?.[0]).toMatchObject({
    type: "error",
    description: "Not allowed.",
  });
  expect(harness.remember).not.toHaveBeenCalled();
});
