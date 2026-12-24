import { assert, it } from "vite-plus/test";

import { chatFromWindowUrl, chatWindowUrl, isInAppPath } from "./chatWindowPlacement.ts";

it("reads the chat back from a chat window's address, and no other page as one", () => {
  const chat = { environmentId: "remote mac/1", threadId: "a#b?c" };
  assert.deepStrictEqual(chatFromWindowUrl(chatWindowUrl("t3code://app/", chat)), chat);
  assert.deepStrictEqual(chatFromWindowUrl("t3code://app/#/mac/chat?panel=files"), {
    environmentId: "mac",
    threadId: "chat",
  });
  for (const other of ["#/", "", "#/draft/x", "#/settings/general", "#/mac", "#/mac/%E0%A4%A"])
    assert.isNull(chatFromWindowUrl(`t3code://app/${other}`), other);
});

it("takes only addresses inside the app for the main window", () => {
  assert.isTrue(isInAppPath("/settings/general?x=1"));
  for (const path of [
    "https://example.com/",
    "//example.com",
    "/\\example.com",
    "/settings\r\n/evil",
    "/settings\0",
    "javascript:alert(1)",
    "",
  ])
    assert.isFalse(isInAppPath(path), path);
});
