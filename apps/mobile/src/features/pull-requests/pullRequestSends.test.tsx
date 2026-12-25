// @vitest-environment jsdom
import { ConnectionTransientError } from "@t3tools/client-runtime/connection";
import type { PullRequestDetail } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const h = vi.hoisted(() => ({
  send: vi.fn(),
  draft: { summary: "Looks right", comment: "Thank you", comments: [] },
}));
const Box = vi.hoisted(() => (props: { children?: ReactNode }) => <div>{props.children}</div>);
vi.mock("@effect/atom-react", () => ({ useAtomRefresh: () => vi.fn() }));
vi.mock("@react-navigation/native", () => ({
  useFocusEffect: vi.fn(),
  useNavigation: () => ({ goBack: vi.fn() }),
}));
vi.mock("react-native", () => ({
  Alert: { alert: vi.fn() },
  Platform: { OS: "ios" },
  Pressable: Box,
  ScrollView: Box,
  View: Box,
}));
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardAvoidingView: Box,
  useKeyboardState: () => false,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("../../components/AndroidScreenHeader", () => ({ AndroidScreenHeader: () => null }));
vi.mock("../../components/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/AppText", () => ({
  AppText: Box,
  AppTextInput: (props: { value: string; onChangeText: (text: string) => void }) => (
    <input value={props.value} onInput={(event) => props.onChangeText(event.currentTarget.value)} />
  ),
}));
vi.mock("../../components/ComposerToolbar", () => ({
  ComposerActionButton: (props: { accessibilityLabel: string; onPress: () => void }) => (
    <button type="button" onClick={props.onPress}>
      {props.accessibilityLabel}
    </button>
  ),
}));
vi.mock("../../components/MaterialButton", () => ({
  MaterialButton: (props: { label: string; onPress: () => void }) => (
    <button type="button" onClick={props.onPress}>
      {props.label}
    </button>
  ),
}));
vi.mock("../../components/SegmentedControl", () => ({ SegmentedControl: () => null }));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => crypto.randomUUID() }));
vi.mock("../../native/StackHeader", () => ({ NativeStackScreenOptions: () => null }));
vi.mock("../../state/pull-requests", () => ({
  composerPullRequests: new Proxy({}, { get: () => () => null }),
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({
    data: {
      headSha: "abc1234",
      provider: "github",
      url: "https://github.com/o/r/pull/1",
      reviewThreads: [{ id: "thread", comments: [], isResolved: false, nextCommentsCursor: null }],
    },
    error: null,
    isPending: false,
    refresh: vi.fn(),
  }),
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => h.send }));
vi.mock("./PullRequestMarkdown", () => ({
  PullRequestMarkdown: () => null,
  PullRequestMarkdownRepository: Box,
}));
vi.mock("./PullRequestSheetContent", () => ({
  PullRequestSheetContent: (props: { footer: ReactNode }) => <div>{props.footer}</div>,
}));
vi.mock("./usePullRequestDiff", () => ({
  pullRequestTarget: () => ({ environmentId: "mac", input: { repository: "o/r", number: 1 } }),
}));
vi.mock("./usePullRequestPermissions", () => ({
  usePullRequestPermissions: () => ({
    canWrite: true,
    canComment: true,
    canReply: true,
    canInlineComment: true,
    verdicts: ["comment"],
  }),
}));
vi.mock("./usePullRequestReviewDraft", () => ({
  usePullRequestReviewDraft: () => ({
    ready: true,
    draft: h.draft,
    update: vi.fn(),
    flush: vi.fn(async () => undefined),
  }),
}));
vi.mock("@t3tools/client-runtime/pull-request-actions", async (original) => ({
  ...(await original<object>()),
  canPerformPullRequestAction: () => true,
}));

import { PullRequestReviewSheet } from "./PullRequestReviewSheet";
import { usePullRequestAction } from "./usePullRequestAction";

const params = { environmentId: "mac", repository: "o/r", number: 1 };
const host = document.createElement("div");
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  h.send.mockReset().mockResolvedValue({
    _tag: "Failure",
    cause: Cause.fail(new ConnectionTransientError({ reason: "timeout", detail: "No answer." })),
  });
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

const press = () => act(async () => host.querySelector("button")!.click());
const sentIds = () => h.send.mock.calls.map(([{ input }]) => input.clientRequestId);

it.each(["comment", "review"] as const)(
  "posts a %s once when it is sent again after a lost answer",
  async (mode) => {
    act(() =>
      root.render(<PullRequestReviewSheet route={{ params: { ...params, mode } } as never} />),
    );
    await press();
    await press();
    expect(sentIds()).toEqual([expect.any(String), sentIds()[0]]);
  },
);

it("opens one pull request for a revert that is pressed again after a lost answer", async () => {
  function Revert() {
    const { perform } = usePullRequestAction(params, {} as PullRequestDetail);
    return <button type="button" onClick={() => void perform("revert")} />;
  }
  act(() => root.render(<Revert />));
  await press();
  await press();
  expect(sentIds()).toEqual([expect.any(String), sentIds()[0]]);
});
