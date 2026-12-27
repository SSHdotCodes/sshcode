import { isValidElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  fields: [] as unknown[],
  fieldIndex: 0,
  files: [] as string[],
  result: null as unknown,
  requests: [] as unknown[],
}));

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useState: (initial: unknown) => {
    const index = state.fieldIndex++;
    if (!(index in state.fields))
      state.fields[index] = typeof initial === "function" ? initial() : initial;
    const set = (value: unknown) =>
      (state.fields[index] = typeof value === "function" ? value(state.fields[index]) : value);
    return [state.fields[index], set];
  },
}));
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  useWindowDimensions: () => ({ height: 800, width: 400 }),
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  View: "View",
}));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ goBack: () => {} }) }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("../../../components/AndroidScreenHeader", () => ({ AndroidSheetHeader: "Header" }));
vi.mock("../../../components/AppSymbol", () => ({ SymbolView: "SymbolView" }));
vi.mock("../../../components/MaterialScreenContent", () => ({ MaterialScreenContent: "Content" }));
vi.mock("../../../native/StackHeader", () => ({ NativeStackScreenOptions: "Options" }));
vi.mock("../../../components/AppText", () => ({ AppText: "Text", AppTextInput: "TextInput" }));
vi.mock("./gitSheetComponents", () => ({ SheetActionButton: "SheetActionButton" }));
vi.mock("../../../state/query", () => ({
  useEnvironmentQuery: () => ({
    data: {
      refName: "topic",
      workingTree: {
        files: state.files.map((path) => ({ path, insertions: 1, deletions: 0 })),
      },
    },
  }),
}));
vi.mock("../../../state/vcs", () => ({ vcsEnvironment: { status: () => null } }));
vi.mock("../../../state/use-thread-selection", () => ({
  useThreadSelection: () => ({ selectedThread: { environmentId: "environment" } }),
}));
vi.mock("../../../state/use-selected-thread-worktree", () => ({
  useSelectedThreadWorktree: () => ({ selectedThreadCwd: "/repo" }),
}));
vi.mock("../../../state/use-selected-thread-git-state", () => ({
  useSelectedThreadGitState: () => ({ gitOperationLabel: null }),
}));
vi.mock("../../../state/use-selected-thread-git-actions", () => ({
  useSelectedThreadGitActions: () => ({
    canWriteSourceControl: true,
    canChangeThreadBranch: true,
    onRunSelectedThreadGitAction: async (request: unknown) => {
      state.requests.push(request);
      return state.result;
    },
  }),
}));

import { GitCommitSheet } from "./GitCommitSheet";

type ControlProps = {
  label?: string;
  accessibilityLabel?: string;
  onPress?: () => unknown;
  onChangeText?: (value: string) => void;
  value?: string;
  children?: ReactNode;
};

function findControl(node: ReactNode, label: string): ControlProps | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const control = findControl(child, label);
      if (control) return control;
    }
    return null;
  }
  if (!isValidElement<ControlProps>(node)) return null;
  const { props } = node;
  if ([props.label, props.accessibilityLabel].includes(label)) return props;
  if (props.onPress && isValidElement<ControlProps>(props.children)) {
    if (props.children.props.children === label) return props;
  }
  return findControl(props.children, label);
}

function control(label: string, threadId = "thread") {
  state.fieldIndex = 0;
  const found = findControl(
    GitCommitSheet({ route: { params: { environmentId: "environment", threadId } } }),
    label,
  );
  if (!found) throw new Error(`Missing sheet control: ${label}`);
  return found;
}

const openSheet = () => (state.fields = []);

describe("commit sheet", () => {
  beforeEach(() => {
    openSheet();
    state.files = ["a.txt", "b.txt"];
    state.requests = [];
    state.result = null;
  });

  it("leaves a file an agent makes meanwhile out of a commit of chosen files", async () => {
    control("Edit").onPress!();
    control("b.txt").onPress!();
    state.files = ["a.txt", "b.txt", "c.txt"];
    await control("Commit").onPress!();
    expect(state.requests).toEqual([
      { action: "commit", expectedBranch: "topic", featureBranch: false, filePaths: ["a.txt"] },
    ]);
  });

  it("keeps the selected paths when the excluded file disappears before committing", async () => {
    control("Edit").onPress!();
    control("b.txt").onPress!();
    state.files = ["a.txt"];
    await control("Commit on new branch").onPress!();
    expect(state.requests).toEqual([
      { action: "commit", expectedBranch: "topic", featureBranch: true, filePaths: ["a.txt"] },
    ]);
  });

  it("does not fall back to committing everything if the last chosen file disappears", async () => {
    control("Edit").onPress!();
    control("b.txt").onPress!();
    state.files = ["b.txt"];
    await control("Commit").onPress!();
    expect(state.requests).toHaveLength(0);
  });

  it("lets a long message be shortened without sending or truncating it", async () => {
    const valid = "x".repeat(10_000);
    control("Commit message", "long").onChangeText!(valid + "y");
    await control("Commit", "long").onPress!();
    await control("Commit on new branch", "long").onPress!();
    expect(state.requests).toHaveLength(0);
    expect(control("Commit message", "long").value).toBe(valid + "y");
    control("Commit message", "long").onChangeText!(` ${valid}\n`);
    await control("Commit", "long").onPress!();
    expect(state.requests).toMatchObject([{ commitMessage: valid }]);
  });

  it("keeps the message of its chat until it is committed", async () => {
    control("Commit message").onChangeText!("Add search");
    await control("Commit").onPress!();

    openSheet();
    expect(control("Commit message", "other").value).toBe("");
    openSheet();
    expect(control("Commit message").value).toBe("Add search");

    state.result = { commit: { status: "created" } };
    await control("Commit").onPress!();
    expect(state.requests.at(-1)).toMatchObject({ commitMessage: "Add search" });
    await vi.waitFor(() => {
      openSheet();
      expect(control("Commit message").value).toBe("");
    });
  });
});
