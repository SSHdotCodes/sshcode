// @effect-diagnostics nodeBuiltinImport:off - compiles real source files from disk.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeURL from "node:url";

import { expect, it } from "vite-plus/test";

/**
 * Components and hooks that must compile under the React Compiler. The compiler skips a whole
 * function without a word when it meets syntax it cannot lower (`try/finally`, `throw` inside
 * `try`, `||=`) or a rule break (a ref read or written during render, a memo whose dependency
 * list is wrong), so a skip goes unseen until this fails.
 */
const MUST_COMPILE: ReadonlyArray<readonly [file: string, functions: ReadonlyArray<string>]> = [
  ["components/chat/ProviderModelPicker.tsx", ["ProviderModelPicker"]],
  ["components/chat/ModelPickerContent.tsx", ["ModelPickerContent"]],
  ["components/chat/ChatHeader.tsx", ["ChatHeader"]],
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
  ["components/chat/useLocalDispatchState.ts", ["useLocalDispatchState"]],
  // ChatView itself (~13k lines in one function) OOMs Babel's 4 GB V8 heap if its BuildHIR
  // try/finally blockers are removed without splitting; keep all its inner hooks/components covered.
  [
    "components/ChatView.tsx",
    [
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

it.each(MUST_COMPILE)(
  "%s compiles under the React Compiler",
  (file, functions) => {
    const path = NodeURL.fileURLToPath(new URL(file, import.meta.url));
    const compiled = new Set<string>();
    const skipped: string[] = [];
    const kept = MUST_KEEP[file] ?? [];
    const output = babel.transformSync(NodeFS.readFileSync(path, "utf8"), {
      filename: path,
      babelrc: false,
      configFile: false,
      code: kept.length > 0,
      parserOpts: { plugins: ["typescript", "jsx"] },
      plugins: [
        [
          require.resolve("babel-plugin-react-compiler"),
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
    const missing = functions.filter((name) => !compiled.has(name));
    // On failure, show why the compiler skipped what it skipped in this file.
    expect({ missing, skipped: missing.length > 0 ? skipped : [] }).toEqual({
      missing: [],
      skipped: [],
    });
    // A kept value is read back from the compiler's cache variable.
    expect(
      kept.filter((name) => !new RegExp(`const ${name} = t\\d+;`).test(output?.code ?? "")),
    ).toEqual([]);
  },
  // ChatComposer alone is a minute of work, which takes far longer on a busy computer.
  600_000,
);
