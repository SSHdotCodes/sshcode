import type { AutocorrectBackendStatus, AutocorrectFix, AutocorrectRequest } from "./types.ts";

/**
 * Messages between the phone and the autocorrect host page (the web app's
 * `autocorrect-host.html` in a hidden WebView), sent as JSON strings. The page
 * runs the same engine and model as the Mac; the phone only asks and learns.
 */

/** Phone to page. */
export type AutocorrectHostRequest =
  | { readonly type: "correct"; readonly id: number; readonly request: AutocorrectRequest }
  | { readonly type: "cancel"; readonly id: number }
  /** Somebody types: a host that waited to load its model does so now. */
  | { readonly type: "typing" }
  /** Words the user undid a fix for: never change them again. */
  | { readonly type: "learn"; readonly words: readonly string[] }
  /** The owner's own words, word -> count, replacing the previous set. */
  | {
      readonly type: "personal-words";
      readonly words: ReadonlyArray<readonly [string, number]>;
    };

/** Page to phone. */
export type AutocorrectHostEvent =
  /** The engine answers from here on (dictionary-only until the model is warm). */
  | { readonly type: "ready" }
  /** Reported once the LM worker finishes booting (or falls back), confirming WebGPU vs WASM. */
  | ({ readonly type: "status" } & AutocorrectBackendStatus)
  | { readonly type: "failed"; readonly message: string }
  | {
      readonly type: "result";
      readonly id: number;
      readonly fix: AutocorrectFix | null;
      /** True when this word needs no right-context recheck (e.g. common dictionary word). */
      readonly skipRecheck?: boolean;
      /** True when this lowercase word is always skipped regardless of context (safe to cache). */
      readonly wordAlwaysSkipped?: boolean;
    };

/** Marks the host page so a server without it (its SPA fallback) is never booted hidden. */
export const AUTOCORRECT_HOST_PAGE_MARKER = 'name="sshcode-autocorrect-host"';
export const AUTOCORRECT_HOST_PAGE_PATH = "autocorrect-host.html";
