import { expect, it } from "vite-plus/test";

import { isDiskFullMessage } from "./diskFull.ts";

it.each([
  ["ENOSPC: no space left on device, write", true],
  ["failed to write the session: No space left on device (os error 28)", true],
  ["[Errno 122] Disk quota exceeded", true],
  ["SQLITE_FULL: database or disk is full", true],
  ["You exceeded your current quota", false],
  ["The context window is full", false],
])("knows a full disk by its words: %s", (message, full) => {
  expect(isDiskFullMessage(message)).toBe(full);
});
