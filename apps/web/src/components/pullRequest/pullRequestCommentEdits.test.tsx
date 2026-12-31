import {
  EnvironmentId,
  ProjectId,
  type PullRequestDetailView,
  type PullRequestReviewThread,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { Fragment, act, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const { saved, addToast } = vi.hoisted(() => ({ saved: vi.fn(), addToast: vi.fn() }));
vi.mock("@legendapp/list/react", () => ({
  LegendList: (props: {
    data: ReadonlyArray<object>;
    keyExtractor: (row: object) => string;
    renderItem: (input: { item: object }) => ReactNode;
  }) =>
    props.data.map((row) => (
      <Fragment key={props.keyExtractor(row)}>{props.renderItem({ item: row })}</Fragment>
    )),
}));
vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand:
    () =>
    async ({ input }: { input: { body: string } }) => {
      await saved(input.body);
      return AsyncResult.success(null);
    },
}));
vi.mock("~/state/pullRequests", () => ({ pullRequestEnvironment: {} }));
vi.mock("~/state/session", async (original) => ({
  ...(await original<typeof import("~/state/session")>()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock("../ui/toast", async (original) => ({
  ...(await original<typeof import("../ui/toast")>()),
  toastManager: { add: addToast },
}));
vi.mock("~/lib/editableFocus", () => ({ isEditableFocused: () => false }));
vi.mock("~/browser/useOpenLink", () => ({ useOpenLink: () => vi.fn() }));
vi.mock("./PullRequestMarkdown", () => ({
  PullRequestMarkdown: ({ text }: { text: string }) => <p>{text}</p>,
}));
vi.mock("./PullRequestReactions", () => ({ PullRequestReactionBar: () => null }));
vi.mock("../ui/collapsible", () => ({
  Collapsible: (props: { children: ReactNode; onOpenChange: (open: boolean) => void }) => (
    <div data-unfold={() => props.onOpenChange(true)}>{props.children}</div>
  ),
  CollapsibleTrigger: "button",
  CollapsiblePanel: "div",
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
import { ReviewThreadCard } from "./PullRequestReviewAnnotation";
import { PullRequestSummaryTab } from "./PullRequestSummaryTab";
import { PullRequestTimelineTab } from "./PullRequestTimelineTab";

const environmentId = EnvironmentId.make("computer");
const reference = { projectId: ProjectId.make("project"), repository: "owner/repo", number: 1 };
const comment = (body: string) => ({
  id: "comment",
  author: { login: "me", name: null, avatarUrl: null },
  body,
  url: null,
  createdAt: "2026-09-01T00:01:00Z",
  kind: "issue-comment",
  canEdit: true,
});
const detail = (body: string) =>
  ({
    ...reference,
    provider: SourceControlProviderKind.make("github"),
    url: "https://github.com/owner/repo/pull/1",
    title: "Test",
    body: "",
    author: comment("").author,
    viewer: "me",
    state: "open",
    createdAt: "2026-09-01T00:00:00Z",
    mergedAt: null,
    closedAt: null,
    reviewers: [],
    labels: [],
    checks: [],
    comments: [comment(body)],
    commentCount: 1,
    reviewThreads: [],
    commits: [],
    mergeCapabilities: { merge: false, squash: false, rebase: false },
    capabilities: {
      actions: [],
      mergeMethods: [],
      review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
      reviewers: { request: false, listCandidates: false },
      edit: { changeRequest: false, comment: true },
    },
    viewerPermissions: { actions: [], comment: true, verdicts: [] },
  }) as unknown as PullRequestDetailView;
const nothing = () => undefined;

const summary = (current: PullRequestDetailView) => (
  <PullRequestSummaryTab
    scrollerRef={nothing}
    environmentId={environmentId}
    threadRef={null}
    reference={reference}
    detail={current}
    activityPending={false}
    activityError={null}
    onRefresh={nothing}
  />
);
const places: Record<string, (body: string) => ReactElement> = {
  "the summary": (body) => summary(detail(body)),
  "the timeline": (body) => (
    <PullRequestTimelineTab
      scrollerRef={nothing}
      detail={detail(body)}
      environmentId={environmentId}
      reference={reference}
      order="newest"
      onOpenCommit={nothing}
      onRefresh={nothing}
    />
  ),
  "the code": (body) => (
    <ReviewThreadCard
      thread={
        {
          id: "thread",
          isResolved: false,
          comments: [comment(body)],
        } as unknown as PullRequestReviewThread
      }
      workspaceRoot={undefined}
      canReply={false}
      canResolve={false}
      canReact={false}
      environmentId={environmentId}
      reference={reference}
      pending={false}
      onReply={async () => true}
      onLoadMore={async () => null}
      canEditComment={() => true}
      onEditComment={async (_id, text) => {
        await saved(text);
        return true;
      }}
      onToggleResolved={nothing}
      onReacted={nothing}
    />
  ),
};

let renderer: ReactTestRenderer | undefined;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const storage = { getItem: () => null, setItem: nothing, removeItem: nothing };
  vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage: storage }));
  saved.mockReset();
  addToast.mockReset();
});
afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  usePullRequestEdits.setState({}, true);
  vi.unstubAllGlobals();
});

function editIn(place: (body: string) => ReactElement, label = "Edit comment") {
  const open = (body: string) => {
    act(() => {
      renderer = create(place(body));
    });
    const folded = renderer!.root.findAll((node) => node.props["data-unfold"] !== undefined);
    act(() => folded[0]?.props["data-unfold"]());
    return renderer!.root;
  };
  open("First words");
  const shows = (body: string) => act(() => renderer!.update(place(body)));
  const button = (is: (props: Record<string, unknown>) => boolean) =>
    renderer!.root.findAll((node) => node.type === "button" && is(node.props))[0]!;
  const edit = () => act(() => button((props) => props["aria-label"] === label).props.onClick());
  const type = (value: string) =>
    act(() =>
      renderer!.root.findByType("textarea").props.onChange({
        target: { value },
        currentTarget: { value },
        nativeEvent: {},
      }),
    );
  const save = () =>
    act(async () => {
      button((props) => props.children === "Save").props.onClick();
    });

  return { open, shows, edit, type, save };
}

it.each(
  Object.entries({
    ...places,
    "the description": (body: string) => {
      const current = detail("");
      return summary({
        ...current,
        body,
        capabilities: { ...current.capabilities, edit: { changeRequest: true, comment: true } },
      });
    },
  }),
)(
  "keeps a later rewrite in %s when the first save finishes after reopening",
  async (name, place) => {
    let posted!: () => void;
    saved.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        posted = resolve;
      }),
    );
    const { open, edit, type, save, shows } = editIn(
      place,
      name === "the description" ? "Edit description" : "Edit comment",
    );
    edit();
    type("First rewrite");
    await save();
    expect(saved).toHaveBeenCalledWith("First rewrite");
    act(() => renderer!.unmount());
    const root = open("First words");
    type("Next rewrite");
    await act(async () => posted());
    shows("First rewrite");
    expect(root.findByType("textarea").props.value).toBe("Next rewrite");
  },
);

it.each(Object.entries(places))(
  "keeps a half-written comment in %s when that comment changes on the host",
  async (_name, place) => {
    const { open, edit, type, save, shows } = editIn(place);
    const root = renderer!.root;
    edit();
    type("My long rewrite");
    shows("Somebody else's words");
    expect(root.findByType("textarea").props.value).toBe("My long rewrite");

    // The newer words are not replaced unseen.
    await save();
    expect(saved).not.toHaveBeenCalled();
    expect(addToast.mock.calls[0]?.[0].description).toBe(
      "Someone changed the comment while you were editing. Save again to replace it.",
    );
    expect(root.findByType("textarea").props.value).toBe("My long rewrite");
    await save();
    expect(saved.mock.calls).toEqual([["My long rewrite"]]);

    // One whose saving got no answer is over once the comment reads like it.
    edit();
    type("My longer rewrite");
    act(() => renderer!.unmount());
    expect(open("My longer rewrite").findAllByType("textarea")).toEqual([]);
  },
);

it.each(["open", "reopened", "retyped"])(
  "keeps the next reply while sending (card %s)",
  async (view) => {
    const answers: Array<(sent: boolean) => void> = [];
    const card = places["the code"]!("Words").props as ComponentProps<typeof ReviewThreadCard>;
    const open = () => {
      act(() => {
        renderer = create(
          <ReviewThreadCard
            {...card}
            canReply
            onReply={() => new Promise<boolean>((resolve) => answers.push(resolve))}
          />,
        );
      });
      return renderer!.root;
    };
    let root = open();
    const press = (label: string) =>
      act(async () =>
        root
          .findAll((node) => node.type === "button" && node.props.children === label)[0]!
          .props.onClick(),
      );
    const type = (value: string) =>
      act(() =>
        root.findByType("textarea").props.onChange({
          target: { value },
          currentTarget: { value },
          nativeEvent: {},
        }),
      );
    await press("Reply");
    type("First reply");
    await press("Reply");
    if (view !== "open") {
      act(() => renderer!.unmount());
      root = open();
    }
    const next = view === "retyped" ? "First reply" : "Second reply";
    if (view === "retyped") type("");
    type(next);
    await act(async () => answers[0]!(true));
    expect(root.findByType("textarea").props.value).toBe(next);
    await press("Reply");
    await act(async () => answers[1]!(true));
    expect(root.findAllByType("textarea")).toEqual([]);
  },
);
