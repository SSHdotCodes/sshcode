import { failureMessage } from "@t3tools/client-runtime/errors";

const RECORDING_ERROR = /^BrowserRecording\w*Error$/;
/** Words for agents and logs: tab ids, WebContents numbers, and the desktop app's own operations. */
const NAMES_INTERNALS =
  /\b(?:WebContents|webview|Desktop preview operation|Preview (?:tab|artifact|control|recording))\b/;

/** What a person reads when a button of the browser panel fails. Agents get the error's own text. */
export function previewFailureMessage(error: unknown): string {
  if (error instanceof Error && error.name === "BrowserRecordingConflictError")
    return "Another browser tab is being recorded. Stop that recording first.";
  if (error instanceof Error && RECORDING_ERROR.test(error.name))
    return "The recording did not work. Reload the page, then try again.";
  const message = failureMessage(error, "Try again.");
  return NAMES_INTERNALS.test(message)
    ? "The browser tab did not answer. Reload the page, then try again."
    : message;
}
