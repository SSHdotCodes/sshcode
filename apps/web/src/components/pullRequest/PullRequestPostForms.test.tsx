import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import {
  EnvironmentId,
  PullRequestOperationError,
  type PullRequestDetailView,
  type PullRequestRef,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act, type ReactElement } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

interface Post {
  readonly environmentId: string;
  readonly input: { readonly clientRequestId?: string; readonly headSha?: string };
}
const host = vi.hoisted(() => ({
  posts: [] as Array<Post>,
  answers: [] as Array<{ readonly _tag: string }>,
}));
vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: () => async (post: Post) => {
    host.posts.push(post);
    return host.answers.shift();
  },
}));
vi.mock("~/state/pullRequests", () => ({ pullRequestEnvironment: {} }));
vi.mock("../ui/button", () => ({ Button: "button" }));
vi.mock("../ui/textarea", () => ({ Textarea: "textarea" }));
vi.mock("../ui/select", () => ({
  Select: "div",
  SelectItem: "div",
  SelectPopup: "div",
  SelectTrigger: "div",
}));
vi.mock("../ui/toast", () => ({ toastManager: { add: vi.fn() } }));

import { PullRequestCommentForm } from "./PullRequestCommentForm";
import { PullRequestReviewForm } from "./PullRequestReviewForm";
import { toastManager } from "../ui/toast";
import { pullRequestReviewKey, usePullRequestReviewStore } from "./pullRequestReviewStore";

const environmentId = EnvironmentId.make("mac");
const reference = { repository: "made/up", number: 7 } as PullRequestRef;
const detail = {
  state: "open",
  capabilities: { actions: [] },
  viewerPermissions: { actions: [] },
} as unknown as PullRequestDetailView;
const lost = () =>
  AsyncResult.failure(
    Cause.fail(new EnvironmentRpcUnavailableError({ environmentId, message: "No answer." })),
  );
let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
  host.posts = [];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
afterEach(async () => {
  await act(() => renderer?.unmount());
  vi.unstubAllGlobals();
});

async function open(form: ReactElement) {
  await act(() => {
    renderer = create(form);
  });
}
async function write(text: string) {
  await act(() =>
    renderer!.root.findByType("textarea").props.onChange({ target: { value: text } }),
  );
}
async function post() {
  const button = renderer!.root.findAllByType("button").at(-1)!;
  await act(async () => button.props.onClick());
}
const refused = (detail: string) =>
  AsyncResult.failure(
    Cause.fail(new PullRequestOperationError({ operation: "submitReview", detail })),
  );
const sentIds = () => host.posts.map((sent) => sent.input.clientRequestId);

it("posts a comment again under the id it had when its answer was lost", async () => {
  await open(
    <PullRequestCommentForm
      environmentId={environmentId}
      reference={reference}
      detail={detail}
      actionPending={false}
      textareaRef={{ current: null }}
      onCommentAction={async () => ({ commentPosted: false })}
      onCommented={() => {}}
      onClose={() => {}}
    />,
  );
  host.answers = [lost(), AsyncResult.success(undefined), AsyncResult.success(undefined)];
  await write("Looks good");
  await post();
  await post();
  // The same words on purpose, after the first ones arrived, are another comment.
  await write("Looks good");
  await post();
  const [first, again, another] = sentIds();
  expect(first).toBeTruthy();
  expect(again).toBe(first);
  expect(another).toBeTruthy();
  expect(another).not.toBe(first);
});

it("submits a review again under the id it had when its answer was lost", async () => {
  await open(
    <PullRequestReviewForm
      environmentId={environmentId}
      reference={reference}
      headSha="abc123"
      onRefused={() => {}}
      verdicts={["comment"]}
      requestChangesSummaryRequired={false}
      textareaRef={{ current: null }}
      pending={false}
      onPendingChange={() => {}}
      onSubmitted={() => {}}
    />,
  );
  host.answers = [lost(), lost(), AsyncResult.success(undefined)];
  await write("One remark");
  await post();
  await write("Two remarks");
  await post();
  await post();
  const [first, changed, again] = sentIds();
  expect(first).toBeTruthy();
  expect(changed).not.toBe(first);
  expect(again).toBe(changed);
});

it("approves the next push too when the answer to the last approval was lost", async () => {
  const form = (headSha: string) => (
    <PullRequestReviewForm
      environmentId={environmentId}
      reference={reference}
      headSha={headSha}
      onRefused={() => {}}
      verdicts={["approve"]}
      requestChangesSummaryRequired={false}
      textareaRef={{ current: null }}
      pending={false}
      onPendingChange={() => {}}
      onSubmitted={() => {}}
    />
  );
  await open(form("first"));
  host.answers = [lost(), lost(), AsyncResult.success(undefined)];
  await post();
  await post();
  await act(() => renderer!.update(form("pushed")));
  await post();
  const [first, again, pushed] = sentIds();
  expect(again).toBe(first);
  expect(pushed).not.toBe(first);
});

it("reviews the commit on the page, and says why a review was refused", async () => {
  const onRefused = vi.fn();
  await open(
    <PullRequestReviewForm
      environmentId={environmentId}
      reference={reference}
      headSha="abc123"
      verdicts={["comment"]}
      requestChangesSummaryRequired={false}
      textareaRef={{ current: null }}
      pending={false}
      onPendingChange={() => {}}
      onSubmitted={() => {}}
      onRefused={onRefused}
    />,
  );
  host.answers = [refused("GitHub returned an error: Line could not be resolved")];
  await write("One remark");
  await post();
  expect(host.posts[0]?.input.headSha).toBe("abc123");
  expect(toastManager.add).toHaveBeenLastCalledWith({
    type: "error",
    title: "The review could not be submitted",
    description: "GitHub returned an error: Line could not be resolved",
  });
  expect(onRefused).toHaveBeenCalled();
});

it("says why a comment was refused", async () => {
  await open(
    <PullRequestCommentForm
      environmentId={environmentId}
      reference={reference}
      detail={detail}
      actionPending={false}
      textareaRef={{ current: null }}
      onCommentAction={async () => ({ commentPosted: false })}
      onCommented={() => {}}
      onClose={() => {}}
    />,
  );
  host.answers = [refused("GitHub returned an error: Issue is locked")];
  await write("One remark");
  await post();
  expect(toastManager.add).toHaveBeenLastCalledWith({
    type: "error",
    title: "Could not post the comment",
    description: "GitHub returned an error: Issue is locked",
  });
});

it("reviews the commit its line comments were written on, unless the host refuses that", async () => {
  const key = pullRequestReviewKey(reference);
  const store = usePullRequestReviewStore.getState();
  const comment = (id: string, headSha?: string) =>
    store.addComment(key, {
      id,
      body: "Rename this",
      path: "src/app.ts",
      position: { kind: "added", newLine: 4 },
      ...(headSha ? { headSha } : {}),
    });
  comment("one", "before-push");
  await open(
    <PullRequestReviewForm
      environmentId={environmentId}
      reference={reference}
      headSha="after-push"
      verdicts={["comment"]}
      requestChangesSummaryRequired={false}
      textareaRef={{ current: null }}
      pending={false}
      onPendingChange={() => {}}
      onSubmitted={() => {}}
      onRefused={() => {}}
    />,
  );
  host.answers = [refused("Not part of the pull request"), refused("No"), refused("No")];
  await post();
  await post();
  // Comments from two commits cannot share either, so the page's own commit decides.
  await act(() => comment("two", "after-push"));
  await post();
  expect(host.posts.map((sent) => sent.input.headSha)).toEqual([
    "before-push",
    "after-push",
    "after-push",
  ]);
  store.clear(key);
});
