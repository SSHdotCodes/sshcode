import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act, useLayoutEffect } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { toastManager } from "../components/ui/toast";
import { useNewProject } from "./useNewProject";

const command = vi.hoisted(() => vi.fn());
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => command }));
vi.mock("~/state/entities", () => ({ waitForProject: async () => ({}) }));
vi.mock("~/state/projects", () => ({ projectEnvironment: {} }));
vi.mock("~/state/sourceControl", () => ({ sourceControlEnvironment: {} }));
vi.mock("./useHandleNewThread", () => ({ useNewThreadHandler: () => async () => {} }));

let renderer: ReactTestRenderer;
afterEach(() => {
  act(() => renderer.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function setup() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const add = vi.spyOn(toastManager, "add").mockReturnValue("notice");
  let createProject!: ReturnType<typeof useNewProject>;
  function Probe() {
    const create = useNewProject();
    useLayoutEffect(() => {
      createProject = create;
    }, [create]);
    return null;
  }
  act(() => {
    renderer = create(<Probe />);
  });
  return { createProject, add };
}

async function publish(result: unknown, firstCommit = true) {
  const { createProject, add } = setup();
  command
    .mockResolvedValueOnce(
      AsyncResult.success({
        projectId: "local-project",
        workspaceRoot: "/projects/example",
        ...(!firstCommit ? { commitError: "Set a Git name" } : {}),
      }),
    )
    .mockResolvedValueOnce(result);
  expect(
    await createProject({
      environmentId: EnvironmentId.make("computer"),
      name: "Example",
      publishTo: { definition: sourceControlClients.definitions[0]!, owner: "tester" },
    }),
  ).toBe(true);
  return add.mock.calls.map(([notice]) => notice);
}

it("distinguishes an empty repository from a published first commit", async () => {
  const repository = { nameWithOwner: "tester/example" };
  const [local, remote] = await publish(
    AsyncResult.success({ status: "remote_added", repository }),
    false,
  );
  expect(local?.title).toContain("without a first commit");
  expect(remote?.title).toBe("Repository created on GitHub");
  expect(remote?.description).toMatch(/commit and push/i);
});

it("does not suggest creating a second repository if the push was refused", async () => {
  const detail = "tester/example was created and added as origin, but not pushed yet: push refused";
  const [, remote] = await publish(AsyncResult.fail(new Error(detail)));
  expect(remote?.title).toBe("Could not publish to GitHub");
  expect(remote?.description).toBe(detail);
});

it("reports a missing publication reply after the local project has opened", async () => {
  const [, remote] = await publish(AsyncResult.failure(Cause.interrupt()));
  expect(remote).toMatchObject({
    type: "warning",
    title: "Could not confirm publication on GitHub",
  });
});

it("reports a confirmed push", async () => {
  const repository = { nameWithOwner: "tester/example" };
  const [, remote] = await publish(AsyncResult.success({ status: "pushed", repository }));
  expect(remote).toMatchObject({
    type: "success",
    title: "Published to GitHub",
    description: repository.nameWithOwner,
  });
});

it("asks to check the project list if creation got no reply", async () => {
  const { createProject, add } = setup();
  command.mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()));
  expect(
    await createProject({
      environmentId: EnvironmentId.make("computer"),
      name: "Test",
      publishTo: null,
    }),
  ).toBe(false);
  expect(add).toHaveBeenCalledWith(
    expect.objectContaining({ type: "warning", description: expect.stringContaining("sidebar") }),
  );
});
