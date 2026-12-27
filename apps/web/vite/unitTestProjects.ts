// @effect-diagnostics nodeBuiltinImport:off - Vitest selects the test files before any Effect runtime exists.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { TestProjectInlineConfiguration } from "vite-plus/test/config";

// Most files can run in fresh VM contexts in reusable workers. Some need Node's
// own realm or the regular jsdom environment, which can replace window and document.
const ownProcess = [
  // Native build tooling, compiler, real worker threads and native model bindings.
  "src/autocorrect/ortAssets.test.ts",
  "src/autocorrect/transformersScorer.live.test.ts",
  "src/bundledDev.test.ts",
  "src/components/diffs/StyledDiffCodeView.test.tsx",
  "src/diffWorkerChunk.test.ts",
  "src/iconChunk.test.ts",
  "src/reactCompilerCoverage.test.ts",
  "src/windowChunks.test.ts",
  // The URL parser throws Node's own TypeError. A VM has a different one.
  "src/environments/primary/bootstrap.test.ts",
  // Browser globals that a jsdom VM lacks or will not let a test replace.
  "src/components/chat/MessagesTimeline.test.tsx",
  "src/components/diffs/diffTextSelection.test.ts",
  "src/lib/chatSwitchTiming.test.ts",
  // These mount the connection runtime. Its asynchronous discovery and retries
  // can still be logging when Vitest closes a VM's channel to the reporter.
  "src/chatWindow/ChatWindowShell.test.tsx",
  "src/components/BranchToolbarBranchSelector.test.tsx",
  "src/components/ChatMarkdown.assets.test.tsx",
  "src/components/ChatView*.test.tsx",
  "src/components/CommandPalette.test.tsx",
  "src/components/DiffPanel*.test.tsx",
  "src/components/ModelComparisonView.test.tsx",
  "src/components/Sidebar.list.test.tsx",
  "src/components/ThreadTerminalDrawer.focus.test.tsx",
  "src/components/bots/BotSheet.test.tsx",
  "src/components/chat/ChatComposer.test.tsx",
  "src/components/chat/ChatHeader.rename.test.tsx",
  "src/components/chat/ComposerAddMenu.test.tsx",
  "src/components/chat/ComposerPendingUserInputPanel*.test.tsx",
  "src/components/chat/ExpandedImageDialog.test.tsx",
  "src/components/chat/HtmlRenderDialog.test.tsx",
  "src/components/chat/ProviderModelPicker*.test.tsx",
  "src/components/files/FilePreviewPanel.editing.test.tsx",
  "src/components/files/projectFilesQueryState.test.ts",
  "src/components/overview/OverviewPage.test.tsx",
  "src/components/preview/PreviewView.test.tsx",
  "src/components/pullRequest/PullRequestCodeTab.test.tsx",
  "src/components/pullRequest/PullRequestsPage.test.tsx",
  "src/components/settings/DataFolderSettings.test.tsx",
  "src/components/settings/DiagnosticsSettings.test.tsx",
  "src/components/settings/FunSettings.test.tsx",
  "src/components/settings/IntegrationsSettings.devices.test.tsx",
  "src/components/settings/KeybindingsSettings.focus.test.tsx",
  "src/components/settings/ProviderEnvironmentSection.test.tsx",
  "src/components/settings/ProviderSettingsForm.refused.test.tsx",
  "src/components/settings/RemoteLinksSwitchSetting.test.tsx",
  "src/components/settings/settingsSearchJumps.test.tsx",
  "src/components/sidebar/useUpdateEverything.test.tsx",
  "src/components/team/TeamPage.test.tsx",
  "src/components/usage/UsagePage.test.tsx",
  "src/components/workflows/WorkflowRunView.test.tsx",
  "src/hooks/useHandleNewThread.progress.test.tsx",
  "src/hooks/useSidebarProjectGroups.test.tsx",
];

// A VM worker can switch environments but caches modules across them. Loading
// a React-compiled browser module in a Node test changes its hook calls. Give
// each environment its own workers, and each file its own fresh module graph.
export function unitTestProjects(root: string) {
  const unitFiles = "src/**/*.test.{ts,tsx}";
  const browserFiles = process.env.VITEST
    ? NodeFS.globSync(unitFiles, { cwd: root })
        .map((path) => path.replaceAll("\\", "/"))
        .filter((path) =>
          /@(?:vitest|jest)-environment\s+jsdom\b/.test(
            NodeFS.readFileSync(NodePath.join(root, path), "utf8"),
          ),
        )
    : [];

  const vmOptions = {
    pool: "vmForks" as const,
    vmMemoryLimit: "512MB",
    setupFiles: ["./src/test/vm.setup.ts"],
  };

  return [
    { extends: true, test: { name: "own", include: ownProcess } },
    {
      extends: true,
      test: { ...vmOptions, name: "dom", include: browserFiles, exclude: ownProcess },
    },
    {
      extends: true,
      test: {
        ...vmOptions,
        name: "node",
        include: [unitFiles],
        exclude: [...ownProcess, ...browserFiles],
      },
    },
  ] satisfies TestProjectInlineConfiguration[];
}
