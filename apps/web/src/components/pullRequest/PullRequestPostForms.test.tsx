import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import { EnvironmentId, type PullRequestDetailView, type PullRequestRef } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act, type ReactElement } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

interface Post {
  readonly environmentId: string;
  readonly input: { readonly clientRequestId?: string };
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
