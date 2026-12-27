import type { EnvironmentId } from "@t3tools/contracts";
import type { ClientSettingsPatch } from "@t3tools/contracts/settings";
import type { AutocorrectFix, AutocorrectRequest } from "@t3tools/shared/autocorrect";

/** What the app's open windows tell each other. Only pages of the same origin can listen. */
export type WindowMessage =
  | { readonly type: "settings"; readonly patch: ClientSettingsPatch; readonly privacySaved?: true }
  | { readonly type: "connections-changed" }
  | { readonly type: "connection-removed"; readonly environmentId: EnvironmentId }
  /** A browser popup says which chat it shows; "who" asks all of them to. */
  | {
      readonly type: "chat-popup";
      readonly name: string;
      readonly environmentId: string;
      readonly threadId: string;
      readonly focused: boolean;
      readonly place: { readonly left: number; readonly top: number };
    }
  | { readonly type: "chat-popup-gone"; readonly name: string }
  | { readonly type: "chat-popup-who" }
  /** A chat's own window has the main window check its words; see sharedAutocorrect.ts. */
  | {
      readonly type: "autocorrect-ask";
      readonly id: string;
      readonly request: AutocorrectRequest;
    }
  | {
      readonly type: "autocorrect-answer";
      readonly id: string;
      readonly fix: AutocorrectFix | "skipped" | null;
    }
  | { readonly type: "autocorrect-learn"; readonly words: ReadonlyArray<string> };

const listeners = new Set<(message: WindowMessage) => void>();
let channel: BroadcastChannel | null = null;

/** Hands a message to this window's listeners. The channel calls it; tests may too. */
export function receiveWindowMessage(message: WindowMessage): void {
  for (const listener of listeners) listener(message);
}

export function onWindowMessage(listener: (message: WindowMessage) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Reaches every other window of the app, never this one. Nothing before `connectWindows`. */
export function postToOtherWindows(message: WindowMessage): void {
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- A channel has no target; only this origin hears it.
  channel?.postMessage(message);
}

/** Called once by the app's entry; a page without it, such as a test, stays on its own. */
export function connectWindows(): void {
  if (channel !== null || typeof BroadcastChannel === "undefined") return;
  channel = new BroadcastChannel("sshcode:windows");
  channel.addEventListener("message", (event: MessageEvent<WindowMessage>) =>
    receiveWindowMessage(event.data),
  );
}
