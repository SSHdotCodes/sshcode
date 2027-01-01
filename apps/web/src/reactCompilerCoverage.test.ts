// @effect-diagnostics nodeBuiltinImport:off - compiles real source files from disk.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { useTempDirs } from "@t3tools/shared/testing/tempDirs";
import { persistentTestCaches } from "../../../scripts/lib/vitest-module-cache.ts";
import { expect, it } from "vite-plus/test";

/**
 * Components and hooks that must compile under the React Compiler. The compiler skips a whole
 * function without a word when it meets syntax it cannot lower (`try/finally`, `throw` inside
 * `try`, `||=`) or a rule break (a ref read or written during render, a memo whose dependency
 * list is wrong), so a skip goes unseen until this fails.
 */
const MUST_COMPILE: ReadonlyArray<readonly [file: string, functions: ReadonlyArray<string>]> = [
  ["panelAnimations.ts", ["usePanelPresence"]],
  ["components/workflows/WorkflowEditor.tsx", ["WorkflowEditor"]],
  ["components/AppSidebarLayout.tsx", ["AppSidebarLayout"]],
  ["routes/__root.tsx", ["RootRouteView"]],
  ["components/ComposerPromptEditorTiptap.tsx", ["ComposerPromptEditorTiptapInner"]],
  ["components/CommandPalette.tsx", ["OpenCommandPaletteDialog"]],
  ["components/chat/ProviderModelPicker.tsx", ["ProviderModelPicker"]],
  ["components/chat/ModelPickerContent.tsx", ["ModelPickerContent"]],
  ["components/chat/ChatHeader.tsx", ["ChatHeader"]],
  ["components/chat/LongCodeBlock.tsx", ["LongCodeBlock"]],
  [
    "components/chat/ChatComposer.tsx",
    [
      "ComposerVideoThumbnail",
      "SnapShotAttachmentFrame",
      "useComposerRestingTransition",
      "ComposerCommandMenuLayer",
      "useRestingComposerControlsLayout",
      "ComposerFooterModeControls",
      "ComposerFooterPrimaryActions",
      "ChatComposer",
    ],
  ],
  [
    "components/ChatMarkdown.tsx",
    [
      "ChatMarkdown",
      "MarkdownTable",
      "MarkdownCodeBlock",
      "UncachedShikiCodeBlock",
      "SettledCodeBlock",
      "MarkdownFileLink",
    ],
  ],
  [
    "components/chat/MessagesTimeline.tsx",
    [
      "MessagesTimeline",
      "ConversationTimeline",
      "UserVideoAttachment",
      "useStableHandoffRuns",
      "useStableRows",
    ],
  ],
  [
    "components/Sidebar.tsx",
    [
      "Sidebar",
      "SidebarDraftBlock",
      "SidebarThreadRow",
      "useQuietTurn",
      "useSidebarPrefetchIntent",
    ],
  ],
  ["components/chat/AgentCard.tsx", ["AgentCard"]],
  ["components/ui/input.tsx", ["Input"]],
  ["components/ui/tooltip.tsx", ["EagerTooltip", "EagerTooltipTrigger"]],
  ["components/sidebar/SidebarBotsGroup.tsx", ["SidebarBotsGroup", "SidebarBotRow"]],
  ["components/bots/BotAvatar.tsx", ["BotAvatar"]],
  ["components/bots/BotChat.tsx", ["BotChatHeader", "BotInfoPanel"]],
  ["components/chat/useChatTranscript.ts", ["useChatTranscript", "useChatHasMedia"]],
  ["components/chat/useBranchMismatchBanner.ts", ["useBranchMismatchBanner"]],
  ["components/settings/ProviderModelsSection.tsx", ["ProviderModelsSection"]],
  ["components/chat/useLocalDispatchState.ts", ["useLocalDispatchState"]],
  // ChatView itself (~13k lines in one function) OOMs Babel's 4 GB V8 heap if its BuildHIR
  // try/finally blockers are removed without splitting; keep all its inner hooks/components covered.
  [
    "components/ChatView.tsx",
    [
      "LiveMessagesTimeline",
      "useThreadMonitors",
      "useDraftHeroLayoutTransition",
      "PersistentThreadTerminalDrawer",
      "PersistentThreadTerminalPanel",
      "PreviewSessionSync",
      "OpenTerminalThreadsFilter",
      "MountedTerminalThreadsReconciler",
    ],
  ],
];

/**
 * Values inside a compiled component that must be kept between renders. The compiler gives up on
 * a value without a word when a hook call sits between the first thing it is made of and its
 * use; these would then be made anew, and everything they show redrawn, for each key typed.
 */
const MUST_KEEP: Readonly<Record<string, ReadonlyArray<string>>> = {
  "components/CommandPalette.tsx": ["allThreadItems", "settingsSearchItems"],
  "components/chat/ChatComposer.tsx": [
    "composerControls",
    "modelReasoningColumn",
    "pickerModelDisabledReason",
  ],
};

type CompilerEvent = {
  readonly kind: string;
  readonly fnName?: string | null;
  readonly fnLoc?: { readonly start: { readonly line: number } } | null;
  readonly detail?: {
    readonly reason?: string;
    readonly options?: { readonly reason?: string };
  };
};

const require = NodeModule.createRequire(import.meta.url);
// The Vite config runs the compiler through this Babel plugin host; `@babel/core` is its peer.
const babel = NodeModule.createRequire(require.resolve("@rolldown/plugin-babel"))(
  "@babel/core",
) as typeof import("@babel/core");

const compiler = require.resolve("babel-plugin-react-compiler");

function compile(path: string, source: string, emitCode: boolean) {
  const compiled = new Set<string>();
  const skipped: string[] = [];
  const output = babel.transformSync(source, {
    filename: path,
    babelrc: false,
    configFile: false,
    code: emitCode,
    parserOpts: { plugins: ["typescript", "jsx"] },
    plugins: [
      [
        compiler,
        {
          logger: {
            logEvent(_filename: string | null, event: CompilerEvent) {
              if (event.kind === "CompileSuccess" && event.fnName) compiled.add(event.fnName);
              if (event.kind === "CompileError") {
                const reason = event.detail?.options?.reason ?? event.detail?.reason;
                skipped.push(`function at line ${event.fnLoc?.start.line}: ${reason}`);
              }
            },
          },
        },
      ],
    ],
  });

  return { compiled: [...compiled], skipped, code: output?.code ?? "" };
}

// Babel config lookup is off, so each transform depends on one component and the
// compiler below. The parent cache already changes with the lockfile and manifests.
const version = NodeCrypto.createHash("sha256")
  .update(process.version)
  .update(babel.version)
  .update(process.env.BABEL_ENV ?? process.env.NODE_ENV ?? "development")
  .update(NodeFS.readFileSync(compiler))
  .update(compile.toString())
  .digest("hex");

function reportFor(
  path: string,
  emitCode: boolean,
  cache = persistentTestCaches.fsModuleCachePath,
) {
  const source = NodeFS.readFileSync(path, "utf8");
  if (!cache) return compile(path, source, emitCode);

  // One slot per component. A concurrent run can replace it, but only a matching
  // source and intact output can be read back, even after an interrupted write.
  const file = NodePath.join(cache, `compiler-${NodeCrypto.hash("sha256", path)}.report`);
  const key = NodeCrypto.hash("sha256", JSON.stringify([version, path, emitCode, source]));
  const digest = (json: string) => NodeCrypto.hash("sha256", key + json);
  try {
    const [hash, json] = NodeFS.readFileSync(file, "utf8").split("\n");
    if (json && hash === digest(json)) return JSON.parse(json) as ReturnType<typeof compile>;
  } catch {
    // First use, or the cache was cleared.
  }
  const report = compile(path, source, emitCode);
  const json = JSON.stringify(report);
  try {
    NodeFS.writeFileSync(file, `${digest(json)}\n${json}`);
  } catch {
    // Saving work for the next run is optional.
  }
  return report;
}

const tempDir = useTempDirs();
it("recompiles an edited component and ignores an incomplete compiler report", () => {
  const cache = tempDir("compiler-report-");
  const path = NodePath.join(cache, "component.tsx");
  const render = (name: string) => `export function ${name}() { return <div />; }`;
  NodeFS.writeFileSync(path, render("First"));
  expect(reportFor(path, false, cache).compiled).toEqual(["First"]);
  NodeFS.writeFileSync(path, render("After"));
  const fresh = reportFor(path, false, cache);
  expect(fresh.compiled).toEqual(["After"]);
  const reports = NodeFS.readdirSync(cache).filter((name) => name.endsWith(".report"));
  expect(reports).toHaveLength(1);
  const file = NodePath.join(cache, reports[0]!);
  NodeFS.truncateSync(file, NodeFS.statSync(file).size - 1);
  expect(reportFor(path, false, cache)).toEqual(fresh);
  expect(reportFor(path, true, cache).code).toContain("After");
});

it.each(MUST_COMPILE)(
  "%s compiles under the React Compiler",
  (file, functions) => {
    const path = NodeURL.fileURLToPath(new URL(file, import.meta.url));
    const kept = MUST_KEEP[file] ?? [];
    const { compiled, skipped, code } = reportFor(path, kept.length > 0);
    const missing = functions.filter((name) => !compiled.includes(name));
    // On failure, show why the compiler skipped what it skipped in this file.
    expect({ missing, skipped: missing.length > 0 ? skipped : [] }).toEqual({
      missing: [],
      skipped: [],
    });
    // A kept value is read back from the compiler's cache variable.
    expect(kept.filter((name) => !new RegExp(`const ${name} = t\\d+;`).test(code))).toEqual([]);
  },
  // ChatComposer alone is a minute of work, which takes far longer on a busy computer.
  600_000,
);
