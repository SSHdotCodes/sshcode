import {
  AuthOrchestrationOperateScope,
  buildRemoteOpenUrl,
  type EditorId,
  type EnvironmentId,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import { useCallback, useEffect } from "react";

import { hasChosenEditor, usePreferredEditor } from "../../editorPreferences";
import { isOpenFavoriteEditorShortcut } from "../../keybindings";
import {
  openRemoteEditorUrl,
  useRemoteCapableEditors,
  useRemoteOpenHint,
  useRemoteOpenState,
} from "../../remoteOpen";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { shellEnvironment } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSplitChatPane } from "./SplitChatPaneContext";

/**
 * Opens a folder or file of `environmentId`: by its server, or from this computer over SSH.
 * `openInEditor(null)` uses the button's editor, which on a computer without the chosen one is
 * another; only an editor picked by name becomes the choice.
 */
export function useOpenInEditor({
  environmentId,
  availableEditors,
  openInCwd,
  isFile = false,
}: {
  environmentId: EnvironmentId;
  availableEditors: ReadonlyArray<EditorId>;
  openInCwd: string | null;
  /** Whether `openInCwd` is a file and not a folder. */
  isFile?: boolean;
}) {
  const openInEditorMutation = useAtomCommand(shellEnvironment.openInEditor, "open in editor");
  const remote = useRemoteOpenState(environmentId);
  const canOperateHost = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const isHostEditorDenied = remote.mode === "local-exec" && !canOperateHost;
  const canOpenEditor = remote.mode !== "remote-unavailable" && !isHostEditorDenied;
  const remoteCapableEditors = useRemoteCapableEditors();
  const [remoteHintSeen, markRemoteHintSeen] = useRemoteOpenHint();
  // Remote mode ignores the server's PATH probe: what matters is what runs on
  // the viewing machine, which only the desktop app can probe.
  const effectiveEditors = remote.mode === "local-exec" ? availableEditors : remoteCapableEditors;
  const [preferredEditor, setPreferredEditor] = usePreferredEditor(effectiveEditors);

  const openInEditor = useCallback(
    (editorId: EditorId | null) => {
      if (!openInCwd) return;
      const editor = editorId ?? preferredEditor;
      if (!editor) return;
      if (remote.mode === "remote-unavailable") return;
      const remember = () => {
        if (editorId || !hasChosenEditor()) setPreferredEditor(editor);
      };
      if (remote.mode === "remote-links") {
        const url = buildRemoteOpenUrl({
          editor,
          host: remote.host.host,
          absolutePath: openInCwd,
          file: isFile,
        });
        if (url === undefined) return;
        // Only record hint-seen/preferred when the shell actually accepted
        // the URL (an older desktop build can refuse the editor scheme).
        void openRemoteEditorUrl(url).then((opened) => {
          if (!opened) return;
          markRemoteHintSeen();
          remember();
        });
        return;
      }
      if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
      const result = openInEditorMutation({
        environmentId,
        input: {
          cwd: openInCwd,
          editor,
        },
      });
      remember();
      return result;
    },
    [
      environmentId,
      isFile,
      markRemoteHintSeen,
      openInCwd,
      openInEditorMutation,
      preferredEditor,
      remote,
      setPreferredEditor,
    ],
  );

  return {
    remote,
    isHostEditorDenied,
    canOpenEditor,
    remoteHintSeen,
    effectiveEditors,
    preferredEditor,
    setPreferredEditor,
    openInEditor,
  };
}

/** The buttons that answer the key: those of the open file. The chat's folder leaves it to them. */
const buttonsWithKey = new Set<object>();

/** The key that opens the favorite editor. Every place that answers it opens one. */
export function useOpenInEditorKey({
  enabled,
  ofChat = false,
  environmentId,
  keybindings,
  openInCwd,
  opener: { canOpenEditor, openInEditor, preferredEditor, remote },
}: {
  enabled: boolean;
  /** For a chat's folder, which has the key only while no file is open beside the chat. */
  ofChat?: boolean;
  environmentId: EnvironmentId;
  keybindings: ResolvedKeybindingsConfig;
  openInCwd: string | null;
  opener: ReturnType<typeof useOpenInEditor>;
}) {
  useEffect(() => {
    if (!enabled || !canOpenEditor) return;
    const button = {};
    if (!ofChat) buttonsWithKey.add(button);
    const handler = (event: globalThis.KeyboardEvent) => {
      if (!isOpenFavoriteEditorShortcut(event, keybindings)) return;
      if (ofChat && buttonsWithKey.size > 0) return;
      if (!openInCwd || !preferredEditor) return;
      if (
        remote.mode === "local-exec" &&
        !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
      )
        return;

      event.preventDefault();
      void openInEditor(null);
    };
    window.addEventListener("keydown", handler);
    return () => {
      buttonsWithKey.delete(button);
      window.removeEventListener("keydown", handler);
    };
  }, [
    canOpenEditor,
    enabled,
    environmentId,
    keybindings,
    ofChat,
    openInCwd,
    openInEditor,
    preferredEditor,
    remote.mode,
  ]);
}

/**
 * The key for a chat's folder. In split view only the chat in use answers it, and a file open
 * beside the chat has the key instead.
 */
export function useOpenFavoriteEditorShortcut({
  enabled,
  environmentId,
  keybindings,
  availableEditors,
  openInCwd,
}: {
  enabled: boolean;
  environmentId: EnvironmentId;
  keybindings: ResolvedKeybindingsConfig;
  availableEditors: ReadonlyArray<EditorId>;
  openInCwd: string | null;
}) {
  const focused = useSplitChatPane()?.focused ?? true;
  const opener = useOpenInEditor({ environmentId, availableEditors, openInCwd });
  useOpenInEditorKey({
    enabled: enabled && focused,
    ofChat: true,
    environmentId,
    keybindings,
    openInCwd,
    opener,
  });
}
