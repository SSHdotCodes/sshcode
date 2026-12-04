import { describe, expect, it } from "vite-plus/test";

import { pasteError } from "./RemoteLinkRuntime.ts";

describe("pasteError", () => {
  it("tells a rate-limited paste to wait instead of saying the computer is unreachable", () => {
    expect(
      pasteError({ _tag: "LinkDialError", reason: "http-error", statusCode: 429 }).message,
    ).toBe("Too many tries. Wait a minute, then try the invite again.");
    expect(
      pasteError({ _tag: "LinkDialError", reason: "http-error", statusCode: 502 }).message,
    ).toBe("Can't reach the other computer.");
    expect(
      pasteError({ _tag: "LinkDialError", reason: "http-error", statusCode: 404 }).message,
    ).toBe("This invite is invalid or has expired.");
  });
});
