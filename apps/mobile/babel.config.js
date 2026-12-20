const path = require("node:path");

/**
 * The only files the React Compiler memoizes (`experiments.reactCompiler` in app.config.ts turns
 * it on). Each one was checked for what memoization would freeze: a `useMemo`/`useCallback` dep
 * the callback never reads (the compiler drops it), a store, clock or module value read during
 * render, or a ref read during render. Check a file the same way before adding it.
 * vitest.config.ts compiles the same files, so the tests run what the phone runs.
 */
const reactCompilerFiles = [
  // The chat's feed while an agent streams.
  "src/features/threads/ThreadFeed.tsx",
  "src/features/threads/AgentCard.tsx",
  "src/features/threads/LiveWorkIndicator.tsx",
  "src/features/threads/MessageCopyButton.tsx",
  "src/features/threads/UserMessageBubble.tsx",
  "src/features/threads/WorkingStatusIndicator.tsx",
  "src/features/threads/thread-command-output.tsx",
  "src/features/threads/thread-subagent-group.tsx",
  "src/features/threads/thread-work-log.tsx",
  "src/features/threads/work-log-layout.tsx",
  // The composer's controls and its iPhone editor. ThreadComposer and the ComposerEditor wrapper
  // in src/components are not compiler-ready yet.
  "src/components/ComposerAttachmentButton.tsx",
  "src/components/ComposerAttachmentStrip.tsx",
  "src/components/ComposerModelControl.tsx",
  "src/components/ComposerToolbar.tsx",
  "src/features/threads/ComposerCommandPopover.tsx",
  "src/features/threads/ComposerQueuedEdit.tsx",
  "src/native/T3ComposerEditor.ios.tsx",
  // Chat list rows.
  "src/features/sessionBoxes/SessionBoxTile.tsx",
  "src/features/threads/ThreadRowStateFill.tsx",
  "src/features/threads/ThreadRowStatusText.tsx",
  "src/features/threads/ThreadSearchResultRow.tsx",
];
const reactCompilerPaths = new Set(reactCompilerFiles.map((file) => path.join(__dirname, file)));

const reactCompiler = {
  // A function the compiler cannot handle stays as written instead of failing the build.
  panicThreshold: "none",
  sources: (filename) => reactCompilerPaths.has(filename),
};

module.exports = function (api) {
  api.cache(true);
  return {
    presets: [
      [
        "babel-preset-expo",
        { unstable_transformImportMeta: true, "react-compiler": reactCompiler },
      ],
    ],
  };
};
module.exports.reactCompiler = reactCompiler;
module.exports.reactCompilerFiles = reactCompilerFiles;
