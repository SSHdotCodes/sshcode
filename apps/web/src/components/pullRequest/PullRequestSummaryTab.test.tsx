import { SourceControlProviderKind } from "@t3tools/contracts";
import {
  EnvironmentId,
  ProjectId,
  PullRequestOperationError,
  type PullRequestDetailView,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const { update, addToast } = vi.hoisted(() => ({ update: vi.fn(), addToast: vi.fn() }));
vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) => (command === "update" ? update : vi.fn()),
}));
vi.mock("~/state/pullRequests", () => ({ pullRequestEnvironment: { update: "update" } }));
vi.mock("~/state/session", async (original) => ({
  ...(await original<typeof import("~/state/session")>()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock("../ui/toast", async (original) => ({
  ...(await original<typeof import("../ui/toast")>()),
  toastManager: { add: addToast },
}));
vi.mock("~/browser/useOpenLink", () => ({ useOpenLink: () => vi.fn() }));
vi.mock("./PullRequestMarkdown", () => ({
  PullRequestMarkdown: ({ text }: { text: string }) => <p>{text}</p>,
}));
vi.mock("../ui/menu", () => ({
  Menu: "div",
  MenuCheckboxItem: "div",
  MenuGroup: "div",
  MenuGroupLabel: "div",
  MenuPopup: "div",
  MenuTrigger: "div",
}));
vi.mock("../ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => children,
  TooltipTrigger: ({ children }: { children: ReactNode }) => children,
  TooltipPopup: () => null,
}));

import { usePullRequestEdits } from "./pullRequestEdits";
import { PullRequestSummaryTab } from "./PullRequestSummaryTab";

const detail: PullRequestDetailView = {
  provider: SourceControlProviderKind.make("github"),
  projectId: ProjectId.make("project"),
  projectTitle: "Project",
  workspaceRoot: "/workspace",
  repository: "owner/repo",
  number: 1,
  title: "Test pull request",
  body: "Original description",
  url: "https://github.com/owner/repo/pull/1",
  author: { login: "author", name: null, avatarUrl: null },
  viewer: "author",
  state: "open",
  isDraft: false,
  mergeability: "mergeable",
  additions: 1,
  deletions: 0,
  changedFiles: 1,
  headBranch: "feature",
  baseBranch: "main",
  createdAt: "2026-09-01T00:00:00Z",
  updatedAt: "2026-09-01T00:00:00Z",
  mergedAt: null,
  closedAt: null,
  reviewers: [],
  labels: [],
  checks: [{ name: "Unit tests", status: "success", description: null, url: null }],
  comments: [],
  commentCount: 0,
  commentsTruncated: false,
  reviewThreads: [],
  commits: [],
  mergeCapabilities: { merge: false, squash: false, rebase: false },
  capabilities: {
    diff: true,
    comment: true,
    search: true,
    actions: [],
    mergeMethods: [],
    review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
    reviewers: { request: false, listCandidates: false },
    edit: { changeRequest: true, comment: true },
  },
  viewerPermissions: {
    actions: [],
    comment: true,
    resolve: false,
    verdicts: [],
    requestReviewers: false,
  },
};

let renderer: ReactTestRenderer;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const store = new Map<string, string>();
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => store.set(key, value),
        removeItem: (key: string) => store.delete(key),
      },
    }),
  );
});
afterEach(() => {
  act(() => renderer?.unmount());
  usePullRequestEdits.setState({}, true);
  vi.unstubAllGlobals();
});

function render(value = detail) {
  return (
    <PullRequestSummaryTab
      scrollerRef={() => {}}
      environmentId={EnvironmentId.make("environment")}
      threadRef={null}
      reference={value}
      detail={value}
      activityPending={false}
      activityError={null}
      onRefresh={() => {}}
    />
  );
}

function heading(title: string) {
  const section = renderer.root
    .findAllByType("section")
    .find((section) => section.props["aria-label"] === title)!;
  return section
    .findAllByType("button")
    .find((button) => button.findAllByType("span").some((span) => span.children.includes(title)))!;
}

function click(title: string) {
  act(() =>
    heading(title).props.onClick({ nativeEvent: {}, preventDefault() {}, stopPropagation() {} }),
  );
}

it("toggles checks from their heading and resets sections for another pull request", () => {
  act(() => {
    renderer = create(render());
  });
  expect(
    renderer.root.findAllByType("span").some((span) => span.children.includes("Unit tests")),
  ).toBe(false);
  click("Checks");
  expect(
    renderer.root.findAllByType("span").some((span) => span.children.includes("Unit tests")),
  ).toBe(true);
  click("Checks");
  expect(heading("Checks").props["aria-expanded"]).toBe(false);
  click("Checks");
  click("Description");
  act(() =>
    renderer.update(render({ ...detail, url: "https://github.com/owner/repo/pull/2", number: 2 })),
  );
  expect(heading("Checks").props["aria-expanded"]).toBe(false);
  expect(heading("Description").props["aria-expanded"]).toBe(true);
});

it("keeps an unsaved description when collapsed and reopened", () => {
  act(() => {
    renderer = create(render());
  });
  act(() => renderer.root.findByProps({ "aria-label": "Edit description" }).props.onClick());
  act(() =>
    renderer.root.findByType("textarea").props.onChange({
      target: { value: "Unsaved description" },
      currentTarget: { value: "Unsaved description" },
      nativeEvent: {},
    }),
  );
  click("Description");
  expect(heading("Description").props["aria-expanded"]).toBe(false);
  click("Description");
  expect(renderer.root.findByType("textarea").props.value).toBe("Unsaved description");
});

it("still has a half-written description and comment after a look at another tab or chat", async () => {
  const remark = {
    id: "remark",
    author: { login: "author", name: null, avatarUrl: null },
    body: "Original comment",
    url: null,
    createdAt: "2026-09-01T00:00:00Z",
    kind: "issue-comment",
    canEdit: true,
  };
  const value = { ...detail, comments: [remark], commentCount: 1 } as never;
  const boxes = () => renderer.root.findAllByType("textarea").map((box) => box.props.value);
  const open = () =>
    act(() => {
      renderer = create(render(value));
    });
  const type = (label: string, text: string) => {
    act(() => renderer.root.findByProps({ "aria-label": label }).props.onClick());
    act(() =>
      renderer.root
        .findAllByType("textarea")
        .find((box) => box.props.value.startsWith("Original"))!
        .props.onChange({
          target: { value: text },
          currentTarget: { value: text },
          nativeEvent: {},
        }),
    );
  };
  open();
  type("Edit description", "New description");
  type("Edit comment", "New comment");
  act(() => renderer.unmount());
  open();
  expect(boxes().toSorted()).toEqual(["New comment", "New description"]);

  // Saved or given up, it does not come back.
  update.mockResolvedValue(AsyncResult.success(undefined));
  const buttons = (label: string) =>
    renderer.root.findAll((node) => node.type === "button" && node.props.children === label);
  await act(async () => buttons("Save")[0]!.props.onClick());
  await act(async () => buttons("Cancel")[0]!.props.onClick());
  expect(boxes()).toEqual([]);
  act(() => renderer.unmount());
  open();
  expect(boxes()).toEqual([]);
});

it("keeps the words being typed when the description changes on the host, and asks before replacing it", async () => {
  act(() => {
    renderer = create(render());
  });
  act(() => renderer.root.findByProps({ "aria-label": "Edit description" }).props.onClick());
  act(() =>
    renderer.root.findByType("textarea").props.onChange({
      target: { value: "My words" },
      currentTarget: { value: "My words" },
      nativeEvent: {},
    }),
  );
  // An agent rewrote the description, and the page read it again.
  act(() => renderer.update(render({ ...detail, body: "The agent's words" })));
  expect(renderer.root.findByType("textarea").props.value).toBe("My words");

  const save = () =>
    act(async () => {
      const button = renderer.root.findAll(
        (node) => node.type === "button" && node.children.includes("Save"),
      )[0]!;
      button.props.onClick({});
    });
  const refusal =
    "Someone changed the description while you were editing. Save again to replace it.";
  update.mockResolvedValueOnce(
    AsyncResult.failure(
      Cause.fail(
        new PullRequestOperationError({ operation: "update", reason: "changed", detail: refusal }),
      ),
    ),
  );
  await save();
  expect(update.mock.lastCall?.[0].input).toMatchObject({
    body: "My words",
    expectedBody: detail.body,
  });
  expect(addToast.mock.lastCall?.[0]).toMatchObject({ description: refusal });
  expect(renderer.root.findByType("textarea").props.value).toBe("My words");

  // Any other refusal says its reason too.
  const reason = "Your GitHub sign-in may not change this pull request.";
  update.mockResolvedValueOnce(
    AsyncResult.failure(
      Cause.fail(new PullRequestOperationError({ operation: "update", detail: reason })),
    ),
  );
  await save();
  expect(addToast.mock.lastCall?.[0]).toMatchObject({
    title: "Could not save the description",
    description: reason,
  });

  update.mockResolvedValueOnce(AsyncResult.success(undefined));
  await save();
  expect(update.mock.lastCall?.[0].input).not.toHaveProperty("expectedBody");
  expect(renderer.root.findAllByType("textarea")).toEqual([]);
});

function texts() {
  return renderer.root
    .findAllByType("p")
    .map((p) => p.children.join(""))
    .filter((text) => text !== detail.body);
}

function filterItem(label: string) {
  return renderer.root.find(
    (node) => typeof node.props.onCheckedChange === "function" && node.children.includes(label),
  );
}

it("hides bot and resolved comments until the filter shows them, and remembers the choice", () => {
  const comment = (index: number, login: string, body: string, isBot = false) => ({
    id: `comment-${index}`,
    kind: "issue-comment" as const,
    author: { login, name: null, avatarUrl: null, isBot },
    body,
    createdAt: `2026-09-01T00:00:${String(index).padStart(2, "0")}Z`,
    url: null,
    path: null,
    reviewState: null,
  });
  const resolved = {
    ...comment(13, "reviewer", "Resolved remark"),
    kind: "review-comment" as const,
  };
  const value: PullRequestDetailView = {
    ...detail,
    commentCount: 14,
    comments: [
      ...Array.from({ length: 12 }, (_, index) =>
        comment(index, "review-app", `Bot report ${index}`, true),
      ),
      comment(12, "human", "Human comment"),
      resolved,
    ],
    reviewThreads: [
      {
        id: "thread",
        path: "src/index.ts",
        line: 1,
        side: "right",
        isResolved: true,
        isOutdated: false,
        comments: [resolved],
      },
    ],
  };
  act(() => {
    renderer = create(render(value));
  });
  expect(texts()).toEqual(["Human comment"]);
  expect(
    renderer.root.findByProps({ "aria-label": "Filter comments" }).children.join(""),
  ).toContain("13 hidden");

  act(() => filterItem("Bot comments").props.onCheckedChange(true));
  // Bots now share the human comment's pages: the ten most recent, the oldest left behind.
  expect(texts().filter((text) => text.startsWith("Bot report"))).toHaveLength(9);
  expect(texts()).toContain("Human comment");
  expect(texts()).not.toContain("Bot report 0");

  act(() => filterItem("Resolved or dismissed").props.onCheckedChange(true));
  expect(
    renderer.root.findAllByType("button").some((button) => button.children.includes("Resolved")),
  ).toBe(true);

  // Another pull request, or the same one opened again, keeps the reader's choice.
  act(() => renderer.unmount());
  act(() => {
    renderer = create(render({ ...value, url: `${value.url}0`, number: 10 }));
  });
  expect(filterItem("Bot comments").props.checked).toBe(true);
  expect(texts()).toContain("Bot report 11");
});
