import { expect, it } from "vite-plus/test";

import {
  BrowserRecordingConflictError,
  BrowserRecordingOperationError,
} from "~/browser/browserRecording";
import { previewFailureMessage } from "./previewFailureMessage";

it.each([
  [
    new Error("Desktop preview operation failed: capturePage (tab tab_1, WebContents 12)"),
    "The browser tab did not answer. Reload the page, then try again.",
  ],
  [
    new Error("WebContents 12 not found for preview tab tab_1"),
    "The browser tab did not answer. Reload the page, then try again.",
  ],
  [
    new BrowserRecordingConflictError({ requestedTabId: "tab_1", activeTabId: "tab_2" }),
    "Another browser tab is being recorded. Stop that recording first.",
  ],
  [
    new BrowserRecordingOperationError({
      operation: "start-screencast",
      tabId: "tab_1",
      cause: new Error("no frames"),
    }),
    "The recording did not work. Reload the page, then try again.",
  ],
  [new Error("The disk is full."), "The disk is full."],
  [undefined, "Try again."],
])("says %s without ids", (error, words) => {
  expect(previewFailureMessage(error)).toBe(words);
});
