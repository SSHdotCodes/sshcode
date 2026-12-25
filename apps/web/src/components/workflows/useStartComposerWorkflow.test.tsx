// @vitest-environment jsdom
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId, WorkflowId, WorkflowRunId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const router = vi.hoisted(() => ({
  navigate: vi.fn(),
  state: { location: { href: "/draft/one" } },
}));
const start = vi.hoisted(() => vi.fn());
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => router.navigate,
  useRouter: () => router,
}));
vi.mock("./useWorkflows", () => ({
  useWorkflowCommands: () => ({ start }),
  useWorkflowsState: () => ({ state: { workflows: [] }, loading: false }),
}));
vi.mock("./workflowModels", () => ({ useWorkflowModelCatalog: () => ({ describe: () => null }) }));

import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { setComposerWorkflow, useStartComposerWorkflow } from "./ComposerWorkflow";

const mac = EnvironmentId.make("mac");
const draft = DraftId.make("one");
let send: ReturnType<typeof useStartComposerWorkflow>;
let answer: (value: unknown) => void;
let root: Root;
function Composer() {
  // oxlint-disable-next-line react/globals -- The test calls the hook's function itself.
  send = useStartComposerWorkflow(mac);
  return null;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  router.navigate.mockReset();
  router.state.location.href = "/draft/one";
  start.mockReset().mockReturnValue(new Promise((resolve) => (answer = resolve)));
  const drafts = useComposerDraftStore.getState();
  drafts.setProjectDraftThreadId(scopeProjectRef(mac, ProjectId.make("project")), draft, {
    threadId: ThreadId.make("draft-thread"),
  });
  drafts.setPrompt(draft, "Ship it");
  setComposerWorkflow("box", { workflowId: WorkflowId.make("wf_team"), name: "Team" });
  root = createRoot(document.createElement("div"));
  act(() => root.render(<Composer />));
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});
const startRun = async (meanwhile: () => void) => {
  const done = send({ targetKey: "box", target: draft, chatThreadId: null });
  meanwhile();
  answer({ ok: true, value: { runId: WorkflowRunId.make("run") } });
  await done;
};

it("opens the run it started", async () => {
  await startRun(() => {});
  expect(router.navigate).toHaveBeenCalledExactlyOnceWith({
    to: "/workflows/$environmentId/runs/$runId",
    params: { environmentId: mac, runId: "run" },
  });
});

it("leaves you in the chat you opened while the run was starting", async () => {
  await startRun(() => {
    router.state.location.href = "/mac/other-chat";
  });
  expect(start).toHaveBeenCalledOnce();
  expect(router.navigate).not.toHaveBeenCalled();
});
