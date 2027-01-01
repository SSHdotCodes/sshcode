import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import {
  EnvironmentId,
  PullRequestOperationError,
  SourceControlProviderKind,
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
  answers: [] as Array<{ readonly _tag: string } | Promise<{ readonly _tag: string }>>,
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
vi.mock("../ui/popover", () => ({
  Popover: "section",
  PopoverClose: "div",
  PopoverPopup: "div",
  PopoverTitle: "h2",
  PopoverTrigger: "div",
}));
vi.mock("../ui/toggle-group", () => ({ Toggle: "div", ToggleGroup: "nav" }));

import { deferred } from "../../test/deferred";
import { PullRequestComposer } from "./PullRequestComposer";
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

const commentForm = (
  <PullRequestCommentForm
    environmentId={environmentId}
    reference={reference}
    detail={detail}
    actionPending={false}
    textareaRef={{ current: null }}
    onCommentAction={async () => ({ commentPosted: false })}
    onCommented={() => {}}
    onClose={() => {}}
  />
);

it("posts a comment again under the id it had when its answer was lost", async () => {
  await open(commentForm);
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

it.each(["Second", "First"])(
  "keeps the next comment (%s) after reopening while a post is still going out",
  async (next) => {
    let posted!: () => void;
    host.answers = [
      new Promise<{ readonly _tag: string }>((resolve) => {
        posted = () => resolve(AsyncResult.success(undefined));
      }),
    ];
    await open(commentForm);
    await write("First");
    await post();
    await act(() => renderer!.unmount());
    await open(commentForm);
    if (next === "First") await write("");
    await write(next);
    await act(async () => posted());
    expect(renderer!.root.findByType("textarea").props.value).toBe(next);
    await write("");
  },
);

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
    data: { whenNamesHidden: { description: "Error details hidden." } },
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
    data: { whenNamesHidden: { description: "Error details hidden." } },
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

it.each([
  ["a push", "second", "trunk"],
  ["a different base branch", "first", "release"],
])("requires a fresh approval after %s while keeping the review text", async (_, head, base) => {
  const form = (headSha: string, baseBranch: string) => (
    <PullRequestReviewForm
      environmentId={environmentId}
      reference={reference}
      headSha={headSha}
      baseBranch={baseBranch}
      onRefused={() => {}}
      verdicts={["comment", "approve"]}
      requestChangesSummaryRequired={false}
      textareaRef={{ current: null }}
      pending={false}
      onPendingChange={() => {}}
      onSubmitted={() => {}}
    />
  );
  const approve = () =>
    act(() => {
      renderer!.root
        .find((node) => typeof node.props.onValueChange === "function")
        .props.onValueChange("approve");
    });
  await open(form("first", "trunk"));
  host.answers = [AsyncResult.success(undefined), AsyncResult.success(undefined)];
  await write("Checked these lines");
  await approve();
  await act(() => renderer!.update(form(head, base)));
  await post();
  expect(host.posts).toHaveLength(0);
  expect(renderer!.root.findByType("textarea").props.value).toBe("Checked these lines");

  await approve();
  await post();
  expect(host.posts[0]?.input).toMatchObject({ verdict: "approve", headSha: head });
  // The composer stays mounted. The next review must not repeat a previous approval.
  await write("One more question");
  await post();
  expect(host.posts[1]?.input).toMatchObject({ verdict: "comment", body: "One more question" });
});

it("does not silently change an approval into a comment when the verdicts change", async () => {
  const form = (canApprove: boolean) => (
    <PullRequestReviewForm
      environmentId={environmentId}
      reference={reference}
      headSha="first"
      verdicts={canApprove ? ["comment", "approve"] : ["comment"]}
      requestChangesSummaryRequired={false}
      textareaRef={{ current: null }}
      pending={false}
      onPendingChange={() => {}}
      onSubmitted={() => {}}
      onRefused={() => {}}
    />
  );
  const choose = (value: string) =>
    act(() => {
      renderer!.root
        .find((node) => typeof node.props.onValueChange === "function")
        .props.onValueChange(value);
    });
  await open(form(true));
  host.answers = [AsyncResult.success(undefined)];
  await write("Checked these lines");
  await choose("approve");
  await act(() => renderer!.update(form(false)));
  await post();
  expect(host.posts).toHaveLength(0);
  expect(renderer!.root.findByType("textarea").props.value).toBe("Checked these lines");
  await choose("comment");
  await post();
  expect(host.posts[0]?.input).toMatchObject({ verdict: "comment", body: "Checked these lines" });
});

it.each(["comment", "edited summary", "retyped summary", "reopened", "unchanged"])(
  "a late review closes only its own composer (%s)",
  async (next) => {
    const reply = deferred<{ _tag: string }>();
    host.answers = [reply.promise];
    const refreshed = vi.fn();
    usePullRequestReviewStore.setState({ drafts: {}, summaries: {} });
    await open(
      <PullRequestComposer
        environmentId={environmentId}
        reference={reference}
        detail={{
          ...detail,
          provider: SourceControlProviderKind.make("github"),
          capabilities: {
            ...detail.capabilities,
            comment: true,
            review: { ...detail.capabilities.review, verdicts: ["comment"] },
          },
          viewerPermissions: { ...detail.viewerPermissions, comment: true, verdicts: ["comment"] },
        }}
        actionPending={false}
        onCommented={vi.fn()}
        onReviewRefused={vi.fn()}
        onReviewSubmitted={refreshed}
        onCommentAction={async () => ({ commentPosted: false })}
      />,
    );
    const popup = () => renderer!.root.findByType("section").props;
    const mode = (value: string) =>
      act(() => renderer!.root.findByType("nav").props.onValueChange([value]));
    const summary = () => renderer!.root.findByProps({ "aria-label": "Review summary" }).props;
    const writeSummary = (value: string) => act(() => summary().onChange({ target: { value } }));
    act(() => popup().onOpenChange(true));
    mode("review");
    writeSummary("Looks good");
    const submitReview = renderer!.root
      .findAllByType("button")
      .find((button) => button.props.children === "Submit review")!;
    await act(async () => submitReview.props.onClick());
    expect(host.posts).toHaveLength(1);
    if (next === "reopened") {
      act(() => popup().onOpenChange(false));
      act(() => popup().onOpenChange(true));
    }
    if (next === "comment") mode("comment");
    if (next === "edited summary") writeSummary("One more thing");
    if (next === "retyped summary") {
      writeSummary("");
      writeSummary("Looks good");
    }
    await act(async () => reply.resolve(AsyncResult.success(undefined)));
    expect(refreshed).toHaveBeenCalledOnce();
    expect(summary().value).toBe(
      next === "edited summary" ? "One more thing" : next === "retyped summary" ? "Looks good" : "",
    );
    expect(popup().open).toBe(next !== "unchanged");
  },
);

it("submits the selected verdict with Command+Return only when the button can submit", async () => {
  const form = (headSha: string) => (
    <PullRequestReviewForm
      environmentId={environmentId}
      reference={reference}
      headSha={headSha}
      verdicts={["comment", "approve"]}
      requestChangesSummaryRequired={false}
      textareaRef={{ current: null }}
      pending={false}
      onPendingChange={() => {}}
      onSubmitted={() => {}}
      onRefused={() => {}}
    />
  );
  const enter = (extra = {}) =>
    act(async () => {
      renderer!.root.findByType("textarea").props.onKeyDown?.({
        key: "Enter",
        metaKey: true,
        nativeEvent: {},
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
        ...extra,
      });
    });
  const approve = () =>
    act(() => {
      renderer!.root
        .find((node) => typeof node.props.onValueChange === "function")
        .props.onValueChange("approve");
    });
  await open(form("first"));
  host.answers = [AsyncResult.success(undefined)];
  await write("");
  await enter();
  await approve();
  await enter({ nativeEvent: { isComposing: true } });
  await enter({ keyCode: 229 });
  await enter({ repeat: true });
  await enter({ shiftKey: true });
  await enter({ metaKey: false });
  await act(() => renderer!.update(form("pushed")));
  await enter();
  expect(host.posts).toHaveLength(0);
  await approve();
  await enter();
  expect(host.posts.map((post) => post.input)).toEqual([
    expect.objectContaining({ headSha: "pushed", verdict: "approve", body: "" }),
  ]);
});

it.each(["comment", "approve", "request-changes"] as const)(
  "keeps the draft and asks to check an unanswered %s review",
  async (verdict) => {
    await open(
      <PullRequestReviewForm
        environmentId={environmentId}
        reference={reference}
        headSha="new-head"
        verdicts={[verdict]}
        requestChangesSummaryRequired={false}
        textareaRef={{ current: null }}
        pending={false}
        onPendingChange={() => {}}
        onSubmitted={() => {}}
        onRefused={() => {}}
      />,
    );
    host.answers = [lost()];
    await write("One more note");
    await post();
    expect(renderer!.root.findByType("textarea").props.value).toBe("One more note");
    expect(toastManager.add).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: "warning",
        description: expect.stringContaining("before trying again"),
      }),
    );
    await write("");
  },
);
