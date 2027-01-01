import {
  EnvironmentId,
  ProjectId,
  PullRequestOperationError,
  type PullRequestFilesViewedResult,
  type PullRequestRef,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act, StrictMode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { host, setFilesViewed, toastAdd } = vi.hoisted(() => ({
  host: { data: null as unknown, refresh: vi.fn() },
  setFilesViewed: vi.fn(),
  toastAdd: vi.fn(),
}));

vi.mock("~/state/pullRequests", () => ({
  pullRequestEnvironment: { filesViewed: () => null, setFilesViewed: {} },
}));
vi.mock("~/state/query", () => ({
  useEnvironmentQuery: () => ({
    data: host.data,
    error: null,
    isPending: false,
    isSuccess: true,
    refresh: host.refresh,
  }),
}));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => setFilesViewed }));
vi.mock("../ui/toast", () => ({ toastManager: { add: toastAdd } }));

import {
  usePullRequestFilesViewed,
  type PullRequestFilesViewedView,
} from "./usePullRequestFilesViewed";

const environmentId = EnvironmentId.make("pr-files-viewed-audit");
const reference: PullRequestRef = {
  projectId: ProjectId.make("project-a"),
  repository: "acme/web",
  number: 42,
};
const paths = ["a.ts"];

/** What the host answers, as a fresh object each time: a read is only a read if it is a new one. */
function answer(state: "unviewed" | "viewed" | "dismissed"): PullRequestFilesViewedResult {
  return { files: [{ path: "a.ts", state }], truncated: false };
}

let renderer: ReactTestRenderer | null = null;
let headSha: string | undefined;
const onOutdated = vi.fn();
const onReverted = vi.fn();

function Probe(_props: { readonly view: PullRequestFilesViewedView }) {
  return null;
}

function Surface({ target = reference }: { target?: PullRequestRef }) {
  const view = usePullRequestFilesViewed({
    environmentId,
    reference: target,
    enabled: true,
    paths,
    headSha,
    onOutdated,
    onReverted,
  });
  return <Probe view={view} />;
}

function view(): PullRequestFilesViewedView {
  return renderer!.root.findByType(Probe).props.view;
}

/** The host's next answer landing, which is what a `refresh` ends in. */
async function reads(state: "unviewed" | "viewed" | "dismissed") {
  host.data = answer(state);
  await act(async () =>
    renderer!.update(
      <StrictMode>
        <Surface />
      </StrictMode>,
    ),
  );
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host.data = answer("unviewed");
  headSha = undefined;
  onOutdated.mockReset();
  onReverted.mockReset();
  host.refresh.mockReset();
  toastAdd.mockReset();
  setFilesViewed.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  act(() => {
    renderer = create(
      <StrictMode>
        <Surface />
      </StrictMode>,
    );
  });
});

afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("sends a waiting tick to its own host when another host has the same repository and number", async () => {
  const other = { ...reference, host: "other.example" };
  act(() => view().setViewed("a.ts", true));
  await act(async () =>
    renderer!.update(
      <StrictMode>
        <Surface target={other} />
      </StrictMode>,
    ),
  );
  await act(async () => vi.advanceTimersByTimeAsync(500));
  expect(setFilesViewed).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: { ...reference, files: [{ path: "a.ts", viewed: true }] },
  });
  expect(view().viewedCount).toBe(0);
});

describe("a mark whose file was pushed to before the read that followed it", () => {
  it("gives way to the host and shows the file as changed", async () => {
    view().setViewed("a.ts", true);
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(setFilesViewed).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: { ...reference, files: [{ path: "a.ts", viewed: true }] },
    });
    expect(host.refresh).toHaveBeenCalled();

    // The push landed between the write and this read, so the host answers `dismissed` rather
    // than the `viewed` the press asked for.
    await reads("dismissed");

    expect(view().isViewed("a.ts")).toBe(false);
    expect(view().isStale("a.ts")).toBe(true);
    expect(view().viewedCount).toBe(0);
  });

  it("stays given way to on every later read, having nothing left to recover", async () => {
    view().setViewed("a.ts", true);
    await act(async () => vi.advanceTimersByTimeAsync(500));
    await reads("dismissed");

    view().refresh();
    await reads("dismissed");

    expect(view().isViewed("a.ts")).toBe(false);
    expect(view().isStale("a.ts")).toBe(true);
  });
});

describe("a mark the host has not answered for yet", () => {
  it("holds the press while the write is still out", async () => {
    let land = (_result: unknown) => {};
    setFilesViewed.mockReturnValueOnce(new Promise((resolve) => (land = resolve)));

    view().setViewed("a.ts", true);
    await act(async () => vi.advanceTimersByTimeAsync(500));

    // An answer already on its way when the box was ticked must not put it back.
    await reads("unviewed");
    expect(view().isViewed("a.ts")).toBe(true);

    await act(async () => land(AsyncResult.success(undefined)));
    expect(view().isViewed("a.ts")).toBe(true);
  });

  it("holds a press made since the read that would otherwise answer for it", async () => {
    view().setViewed("a.ts", true);
    await act(async () => vi.advanceTimersByTimeAsync(500));

    // Pressed again before the post-write read came back. That press is the one on screen, and
    // the read that answers for the first one says nothing about it.
    view().setViewed("a.ts", true);
    await reads("dismissed");

    expect(view().isViewed("a.ts")).toBe(true);
    expect(view().isStale("a.ts")).toBe(false);
  });
});

describe("a press on a diff that is no longer the newest", () => {
  const sent = (index: number) => setFilesViewed.mock.calls[index]?.[0].input;

  it("names the commit that was on screen when the box was ticked", async () => {
    headSha = "head-1";
    await reads("unviewed");
    view().setViewed("a.ts", true);
    // The page learns of a push before the press has gone out.
    headSha = "head-2";
    await reads("unviewed");
    view().setViewed("b.ts", true);
    await act(async () => vi.advanceTimersByTimeAsync(500));

    expect(sent(0)).toMatchObject({
      files: [{ path: "a.ts", viewed: true }],
      expectedHeadSha: "head-1",
    });
    expect(sent(1)).toMatchObject({
      files: [{ path: "b.ts", viewed: true }],
      expectedHeadSha: "head-2",
    });
    expect(setFilesViewed).toHaveBeenCalledTimes(2);
  });

  it("goes back when it is refused, and the new commits are read", async () => {
    setFilesViewed.mockResolvedValue(
      AsyncResult.fail(
        new PullRequestOperationError({
          operation: "setFilesViewed",
          reason: "changed",
          detail: "New commits were pushed after the ones you saw. Look at them, then try again.",
        }),
      ),
    );
    view().setViewed("a.ts", true);
    await act(async () => vi.advanceTimersByTimeAsync(500));

    expect(view().isViewed("a.ts")).toBe(false);
    expect(toastAdd).toHaveBeenCalledOnce();
    expect(onOutdated).toHaveBeenCalledOnce();
    expect(onReverted).toHaveBeenCalledExactlyOnceWith([{ path: "a.ts", viewed: true }]);
  });
});

it("checks which files were marked after only part of a batch reached the host", async () => {
  setFilesViewed.mockResolvedValueOnce(AsyncResult.fail(new Error("Could not mark b.ts")));
  view().setViewed("a.ts", true);
  view().setViewed("b.ts", true);
  await act(async () => vi.advanceTimersByTimeAsync(500));
  expect(host.refresh).toHaveBeenCalledOnce();
  await reads("viewed");
  expect(view().isViewed("a.ts")).toBe(true);
  expect(view().isViewed("b.ts")).toBe(false);
  expect(toastAdd).toHaveBeenCalledOnce();
});

it("checks the marks and warns when a reply was cut off", async () => {
  setFilesViewed.mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()));
  view().setViewed("a.ts", true);
  await act(async () => vi.advanceTimersByTimeAsync(500));
  expect(toastAdd).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      type: "warning",
      description: expect.stringContaining("viewed"),
    }),
  );
  expect(host.refresh).toHaveBeenCalledOnce();
  await reads("viewed");
  expect(view().viewedCount).toBe(1);
});

it("reports a refused last press after switching pages without changing the new page", async () => {
  setFilesViewed.mockResolvedValueOnce(AsyncResult.fail(new Error("Refused.")));
  act(() => view().setViewed("a.ts", true));
  await act(async () =>
    renderer!.update(
      <StrictMode>
        <Surface target={{ ...reference, number: 43 }} />
      </StrictMode>,
    ),
  );
  expect(view().viewedCount).toBe(0);
  expect(onReverted).not.toHaveBeenCalled();
  expect(toastAdd).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      type: "error",
      // The page on screen is another pull request by now.
      title: `Could not update viewed files in #${reference.number}`,
      description: "Refused.",
    }),
  );
});
