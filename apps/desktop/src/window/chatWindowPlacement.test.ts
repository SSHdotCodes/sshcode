import { assert, it } from "vite-plus/test";

import {
  chatFromWindowUrl,
  chatWindowUrl,
  isInAppPath,
  placeNewChatWindow,
  restoreChatWindowBounds,
} from "./chatWindowPlacement.ts";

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

const laptop = { x: 0, y: 38, width: 1280, height: 760 };

it("fits the whole chat on the laptop when only a strip of it was on that screen", () => {
  const wide = { x: 0, y: 38, width: 2560, height: 1360 };
  const saved = { x: 1150, y: 90, width: 760, height: 660 };
  assert.deepEqual(restoreChatWindowBounds(saved, [wide]), saved);
  assert.deepEqual(restoreChatWindowBounds(saved, [laptop]), { ...saved, x: 520 });
  assert.deepEqual(restoreChatWindowBounds(wide, [laptop]), laptop);
  // Keep the user's off-center placement when the screen still fits the chat.
  const overhang = { ...saved, x: -40 };
  assert.deepEqual(restoreChatWindowBounds(overhang, [laptop]), overhang);
  const left = { ...laptop, x: -1280 };
  const between = { ...saved, x: -940, width: 1880 };
  assert.deepEqual(restoreChatWindowBounds(between, [left, laptop]), between);
});

it("steps away from an occupied corner without putting the new composer's bottom off screen", () => {
  const last = { x: 520, y: 138, width: 760, height: 660 };
  const next = placeNewChatWindow({ last, home: laptop, screens: [laptop], occupied: [last] });
  assert.isTrue("x" in next && "y" in next && next.x < last.x && next.y < last.y);
  assert.strictEqual(next.width, last.width);
  assert.strictEqual(next.height, last.height);
});

it("steps sideways when the chat already fills the available height", () => {
  const last = { ...laptop, x: 260, width: 760 };
  const next = placeNewChatWindow({ last, home: laptop, screens: [laptop], occupied: [last] });
  assert.isTrue("x" in next && "y" in next && next.x > last.x && next.y === last.y);
});
