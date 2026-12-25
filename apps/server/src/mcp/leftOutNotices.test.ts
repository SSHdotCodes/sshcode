import { ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { makeLeftOutNotices } from "./leftOutNotices.ts";

it("says a left-out server once per chat, and again when its reason changes or it was back", () => {
  const leftOutNotices = makeLeftOutNotices();
  const notices = (...input: Parameters<typeof leftOutNotices>) => {
    const { notices, told } = leftOutNotices(...input);
    told();
    return notices;
  };
  const [one, two] = [ThreadId.make("one"), ThreadId.make("two")];
  const unset = [{ name: "docs", reason: "TOKEN is not set on this computer" }];
  const line = "The MCP server “docs” is left out of this chat: TOKEN is not set on this computer.";
  // Not saved yet: the next look says it still.
  expect(leftOutNotices(one, unset).notices).toEqual([line]);
  expect(notices(one, unset)).toEqual([line]);
  expect(notices(one, unset)).toEqual([]);
  expect(notices(two, unset)).toEqual([line]);
  expect(notices(one, [{ name: "docs", reason: "A is not set on this computer" }])).toHaveLength(1);
  expect(notices(one, [])).toEqual([]);
  expect(notices(one, unset)).toEqual([line]);
});
