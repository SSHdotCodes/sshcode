// @vitest-environment jsdom
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  WorkflowId,
  WorkflowRunId,
} from "@t3tools/contracts";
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

import { toastManager } from "../ui/toast";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { setComposerWorkflow, useStartComposerWorkflow } from "./ComposerWorkflow";

const mac = EnvironmentId.make("mac");
const draft = DraftId.make("one");
const updatedAt = "2026-12-23T00:00:00.000Z";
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
  setComposerWorkflow("box", { workflowId: WorkflowId.make("wf_team"), name: "Team", updatedAt });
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

it("keeps a different workflow and a freshly typed task when the previous start finishes", async () => {
  await startRun(() => {
    setComposerWorkflow("box", { workflowId: WorkflowId.make("wf_next"), name: "Next", updatedAt });
    useComposerDraftStore.getState().setPrompt(draft, "Review");
  });
  await send({ targetKey: "box", target: draft, chatThreadId: null });
  expect(start).toHaveBeenCalledTimes(2);
  expect(start).toHaveBeenLastCalledWith(
    expect.objectContaining({ workflowId: "wf_next", task: "Review" }),
  );
  expect(router.navigate).toHaveBeenCalledOnce();
});

it("keeps the next task even if someone retyped the same words", async () => {
  await startRun(() => {
    useComposerDraftStore.getState().setPrompt(draft, "");
    useComposerDraftStore.getState().setPrompt(draft, "Ship it");
  });
  expect(useComposerDraftStore.getState().getComposerDraft(draft)?.prompt).toBe("Ship it");
  expect(router.navigate).not.toHaveBeenCalled();
});

it("takes the sent task out of the box when the app moved the draft to another account", async () => {
  await startRun(() => {
    // ChatView does this by itself when another account has more room.
    useComposerDraftStore.getState().setModelSelection(draft, {
      instanceId: ProviderInstanceId.make("codex-second"),
      model: "gpt-6.1-sol",
    });
  });
  expect(useComposerDraftStore.getState().getComposerDraft(draft)?.prompt ?? "").toBe("");
  expect(router.navigate).toHaveBeenCalledOnce();
});

it("keeps the prompt and points to Runs if the workflow might have started", async () => {
  const add = vi.spyOn(toastManager, "add").mockReturnValue("notice");
  try {
    const done = send({ targetKey: "box", target: draft, chatThreadId: null });
    answer({ ok: false, interrupted: true, issues: [], message: "No answer" });
    await done;
    expect(useComposerDraftStore.getState().getComposerDraft(draft)?.prompt).toBe("Ship it");
    expect(router.navigate).not.toHaveBeenCalled();
    expect(add).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        type: "warning",
        description: expect.stringContaining("before trying again"),
      }),
    );
  } finally {
    add.mockRestore();
  }
});

it("keeps the workflow's name and the reason out of a recording", async () => {
  const add = vi.spyOn(toastManager, "add").mockReturnValue("notice");
  try {
    const done = send({ targetKey: "box", target: draft, chatThreadId: null });
    answer({ ok: false, interrupted: false, issues: [], message: "No folder /work/secret" });
    await done;
    const notice = add.mock.calls[0]![0] as {
      title: string;
      data: { whenNamesHidden: { title: string; description: string } };
    };
    expect(notice.title).toBe("Couldn't start Team");
    expect(JSON.stringify(notice.data.whenNamesHidden)).not.toMatch(/Team|secret/);
    expect(Object.keys(notice.data.whenNamesHidden)).toEqual(["title", "description"]);
  } finally {
    add.mockRestore();
  }
});
