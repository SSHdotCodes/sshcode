import {
  EnvironmentId,
  ProjectId,
  SourceControlProviderKind,
  type PullRequestDetailView,
} from "@t3tools/contracts";
import { Fragment, act, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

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
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("~/state/pullRequests", () => ({ pullRequestEnvironment: {} }));
vi.mock("~/state/session", async (original) => ({
  ...(await original<typeof import("~/state/session")>()),
  useEnvironmentScope: () => true,
}));
vi.mock("~/browser/useOpenLink", () => ({ useOpenLink: () => vi.fn() }));
vi.mock("./PullRequestMarkdown", () => ({
  PullRequestMarkdown: ({ text }: { text: string }) => <p>{text}</p>,
}));
vi.mock("./PullRequestReactions", () => ({ PullRequestReactionBar: () => null }));
vi.mock("../ui/collapsible", () => ({
  Collapsible: ({
    children,
    onOpenChange,
  }: {
    children: ReactNode;
    onOpenChange: (open: boolean) => void;
  }) => <div data-unfold={() => onOpenChange(true)}>{children}</div>,
  CollapsibleTrigger: "button",
  CollapsiblePanel: "div",
}));

import { usePullRequestEdits } from "./pullRequestEdits";
import { PullRequestTimelineTab } from "./PullRequestTimelineTab";

const me = { login: "me", name: null, avatarUrl: null };
const comment = (id: string, minute: number) => ({
  id,
  author: me,
  body: `Comment ${id}`,
  url: null,
  createdAt: `2026-09-01T00:0${minute}:00Z`,
  kind: "issue-comment",
  canEdit: true,
});
const detail = {
  provider: SourceControlProviderKind.make("github"),
  projectId: ProjectId.make("project"),
  repository: "owner/repo",
  number: 1,
  author: me,
  viewer: "me",
  state: "open",
  createdAt: "2026-09-01T00:00:00Z",
  mergedAt: null,
  closedAt: null,
  comments: [comment("one", 1), comment("two", 2)],
  reviewThreads: [],
  commits: [],
  capabilities: { edit: { changeRequest: true, comment: true } },
  viewerPermissions: { comment: true },
} as unknown as PullRequestDetailView;

const typed = (value: string) => ({ target: { value }, currentTarget: { value }, nativeEvent: {} });

let renderer: ReactTestRenderer | undefined;
beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  usePullRequestEdits.setState({}, true);
  vi.unstubAllGlobals();
});

it.each(["newest", "oldest"] as const)(
  "keeps a comment being edited when another one arrives, %s first",
  (order) => {
    const tab = (view: PullRequestDetailView) => (
      <PullRequestTimelineTab
        scrollerRef={() => {}}
        detail={view}
        environmentId={EnvironmentId.make("computer")}
        reference={{ projectId: detail.projectId, repository: "owner/repo", number: 1 }}
        order={order}
        onOpenCommit={() => {}}
        onRefresh={() => {}}
      />
    );
    act(() => {
      renderer = create(tab(detail));
    });
    const root = renderer!.root;
    act(() => root.find((node) => node.props["data-unfold"] !== undefined).props["data-unfold"]());
    act(() =>
      root
        .findAll(
          (node) => node.type === "button" && node.props["aria-label"] === "Edit comment",
        )[0]!
        .props.onClick(),
    );
    act(() => root.findByType("textarea").props.onChange(typed("Reworded")));

    act(() =>
      renderer!.update(
        tab({ ...detail, comments: [...detail.comments, comment("three", 3)] as never }),
      ),
    );
    expect(root.findByType("textarea").props.value).toBe("Reworded");

    // The list takes a row that scrolls off the screen away, as it does all of them here.
    act(() => renderer!.update(tab({ ...detail, comments: [] })));
    expect(root.findAllByType("textarea")).toEqual([]);
    act(() => renderer!.update(tab(detail)));
    act(() => root.find((node) => node.props["data-unfold"] !== undefined).props["data-unfold"]());
    expect(root.findByType("textarea").props.value).toBe("Reworded");
  },
);
