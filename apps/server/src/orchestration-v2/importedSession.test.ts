import {
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import { expect, it } from "vite-plus/test";

import {
  continuesImportedSession,
  importedSessionThreadId,
  onlyInAgentSession,
} from "./importedSession.ts";

const imported = "0b9f3c1e-6a2d-4c58-9d07-1f2e3a4b5c6d";
const driver = ProviderDriverKind.make("codex");
const goesOnIn = (nativeId: string | null, named = imported) =>
  ({
    id: derive.providerThread({ driver, nativeThreadId: named }),
    driver,
    nativeThreadRef: nativeId === null ? null : { driver, nativeId, strength: "strong" },
  }) satisfies Pick<OrchestrationV2ProviderThread, "id" | "driver" | "nativeThreadRef">;

it.each([
  ["the chat it was imported as", "", goesOnIn(imported), true],
  ["a chat it was opened in again after that one was deleted", ":2", goesOnIn(imported), true],
  ["a chat that goes on in a full copy of it", "", goesOnIn("own-copy"), true],
  ["a chat whose session was given up by an undo", "", goesOnIn(null), false],
  ["a chat that moved on to another agent", "", goesOnIn("another", "another"), false],
  ["a chat of a session whose id only begins the same", "-more", goesOnIn(imported), false],
])("%s continues its session", (_chat, behind, providerThread, continues) => {
  const threadId = ThreadId.make(`${importedSessionThreadId("codex", imported)}${behind}`);
  expect(continuesImportedSession(threadId, providerThread)).toBe(continues);
});

it("a chat made here continues no imported session", () => {
  expect(continuesImportedSession(ThreadId.make("chat"), goesOnIn(imported))).toBe(false);
});

it.each([
  ["a chat opened from it", "", undefined, true],
  ["a chat it was opened in again after that one was deleted", ":2", undefined, true],
  ["a chat that has the messages", "", "v1_import", false],
  ["a chat of a session whose id only begins the same", "-more", undefined, false],
] as const)("%s: are its messages only in the session?", (_chat, behind, historyOrigin, only) => {
  const providerInstanceId = ProviderInstanceId.make("acp");
  const id = ThreadId.make(
    `${derive.threadFromProviderThread({ driver, providerInstanceId, nativeThreadId: imported })}${behind}`,
  );
  const providerThread = { ...goesOnIn(imported), providerInstanceId };
  const thread = historyOrigin === undefined ? { id } : { id, historyOrigin };
  expect(onlyInAgentSession(thread, providerThread)).toBe(only);
  expect(onlyInAgentSession({ id: ThreadId.make("chat") }, providerThread)).toBe(false);
  expect(onlyInAgentSession(thread, { ...providerThread, nativeThreadRef: null })).toBe(false);
});
