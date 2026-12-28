export const START_PICK_CHANNEL = "preview:start-pick";
export const CANCEL_PICK_CHANNEL = "preview:cancel-pick";
export const ELEMENT_PICKED_CHANNEL = "preview:element-picked";
export const ANNOTATION_CAPTURED_CHANNEL = "preview:annotation-captured";
export const ANNOTATION_THEME_CHANNEL = "preview:annotation-theme";
export const ANNOTATION_SEND_ENABLED_CHANNEL = "preview:annotation-send-enabled";
export const HUMAN_INPUT_CHANNEL = "preview:human-input";
export const MOUSE_NAVIGATE_CHANNEL = "preview:mouse-navigate";
export const RECORDING_CURSOR_CHANNEL = "preview:recording-cursor";
export const RECORDING_POINTER_CHANNEL = "preview:recording-pointer";
export const RECORDING_KEY_CHANNEL = "preview:recording-key";
export const RECORDING_INPUT_CHANNEL = "preview:recording-input";
export const RECORDING_CONTROLLER_CHANNEL = "preview:recording-controller";
export const PASSKEY_CREATE_CHANNEL = "preview:passkey-create";
export const PASSKEY_GET_CHANNEL = "preview:passkey-get";
/** Renderer argument that turns on the guest passkey bridge; see Passkeys.ts. */
export const PASSKEY_BRIDGE_ARGUMENT = "--t3code-preview-passkey-bridge";

export const SHORTCUT_RESULT_CHANNEL = "preview:shortcut-result";

/** Option can type a character on a Mac. Leave plain typing and composition alone. */
export function isPageShortcut(input: {
  readonly key: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
}) {
  if (["Meta", "Control", "Shift", "Alt", "Process"].includes(input.key)) return false;
  return (
    input.metaKey ||
    input.ctrlKey ||
    (input.altKey && input.key.startsWith("Arrow")) ||
    /^F\d{1,2}$/.test(input.key)
  );
}

/** Names one press on both sides, so an answer finds its key even after another was lost. */
export function shortcutId(input: {
  readonly code?: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
}) {
  return [input.code, input.metaKey, input.ctrlKey, input.shiftKey, input.altKey].join();
}
