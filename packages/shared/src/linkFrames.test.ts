import { LINK_LIMITS } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  decodeLinkFrame,
  LINK_FRAME_MAX_DEPTH,
  linkFileOpOffered,
  readLinkFolderAccess,
} from "./linkFrames.ts";

const frame = (value: unknown) => JSON.stringify(value);

const hello = {
  t: "hello",
  proto: "sshcode-link",
  versions: [1],
  caps: ["msg/1", "facts/1", "files.read/1"],
  build: "sshcode 0.3.0",
};

describe("decodeLinkFrame: rejections", () => {
  it("rejects a frame over 200 KiB before parsing (flood with one huge frame)", () => {
    const text = "x".repeat(LINK_LIMITS.frameBytes);
    const verdict = decodeLinkFrame(frame({ t: "msg", id: "m1", text, sentAt: "now" }));
    expect(verdict).toEqual({ kind: "rejected", reason: "size" });
  });

  it("counts frame size in UTF-8 bytes, not UTF-16 units (multi-byte padding)", () => {
    // 70k three-byte characters = 210 KB in UTF-8 but only 70k string units.
    const text = "€".repeat(70_000);
    const verdict = decodeLinkFrame(frame({ t: "unlink", reason: text }));
    expect(verdict).toEqual({ kind: "rejected", reason: "size" });
  });

  it("rejects a raw NUL anywhere in the frame (NUL smuggling)", () => {
    const verdict = decodeLinkFrame(`{"t":"ping","n":1}\u0000`);
    expect(verdict).toEqual({ kind: "rejected", reason: "nul" });
  });

  it("rejects an escaped NUL inside a string field (NUL smuggled through JSON escapes)", () => {
    const verdict = decodeLinkFrame(frame({ t: "msg", id: "m1", text: "a\u0000b", sentAt: "x" }));
    expect(verdict).toEqual({ kind: "rejected", reason: "nul" });
  });

  it("rejects an escaped NUL inside an unknown field of a known frame", () => {
    const verdict = decodeLinkFrame(frame({ t: "ping", n: 1, extra: ["\u0000"] }));
    expect(verdict).toEqual({ kind: "rejected", reason: "nul" });
  });

  it.each([
    ["path traversal id", "../../x"],
    ["empty id", ""],
    ["over 64 characters", "a".repeat(65)],
    ["space", "a b"],
    ["newline", "a\nb"],
    ["slash", "a/b"],
  ])("rejects a msg with a bad id (%s) as malformed", (_label, id) => {
    const verdict = decodeLinkFrame(frame({ t: "msg", id, text: "hi", sentAt: "x" }));
    expect(verdict).toEqual({ kind: "rejected", reason: "malformed" });
  });

  it("rejects bad ids on ack and file frames too", () => {
    expect(decodeLinkFrame(frame({ t: "ack", id: "../x", status: "delivered" }))).toEqual({
      kind: "rejected",
      reason: "malformed",
    });
    expect(decodeLinkFrame(frame({ t: "file", id: "x y", op: "list", args: {} }))).toEqual({
      kind: "rejected",
      reason: "malformed",
    });
  });

  it("rejects a hello that offers no version this build speaks", () => {
    const verdict = decodeLinkFrame(frame({ ...hello, versions: [2, 3] }));
    expect(verdict).toEqual({ kind: "rejected", reason: "version" });
  });

  it("rejects a hello for another protocol", () => {
    const verdict = decodeLinkFrame(frame({ ...hello, proto: "other" }));
    expect(verdict).toEqual({ kind: "rejected", reason: "malformed" });
  });

  it("rejects a welcome for an unknown version", () => {
    const verdict = decodeLinkFrame(frame({ t: "welcome", v: 2, caps: [], status: "active" }));
    expect(verdict).toEqual({ kind: "rejected", reason: "version" });
  });

  it("rejects a message over 16 KiB of UTF-8 (message size limit)", () => {
    const text = "é".repeat(LINK_LIMITS.messageBytes / 2 + 1);
    const verdict = decodeLinkFrame(frame({ t: "msg", id: "m1", text, sentAt: "x" }));
    expect(verdict).toEqual({ kind: "rejected", reason: "size", id: "m1" });
  });

  it.each([
    ["not JSON", "{"],
    ["a JSON array", "[]"],
    ["a JSON string", '"hello"'],
    ["null", "null"],
    ["no type", frame({ n: 1 })],
    ["a non-string type", frame({ t: 7 })],
  ])("rejects %s as malformed", (_label, raw) => {
    expect(decodeLinkFrame(raw)).toEqual({ kind: "rejected", reason: "malformed" });
  });

  it("treats a known frame that fails its schema as malformed", () => {
    expect(decodeLinkFrame(frame({ t: "ping", n: "one" }))).toEqual({
      kind: "rejected",
      reason: "malformed",
    });
    expect(decodeLinkFrame(frame({ t: "ack", id: "m1", status: "eaten" }))).toEqual({
      kind: "rejected",
      reason: "malformed",
    });
    expect(
      decodeLinkFrame(
        frame({ t: "file", id: "f1", op: "read", args: { lineCount: 2001, path: "a" } }),
      ),
    ).toEqual({ kind: "rejected", reason: "malformed" });
    expect(
      decodeLinkFrame(
        frame({ t: "file", id: "f1", op: "search", args: { query: "q".repeat(257) } }),
      ),
    ).toEqual({ kind: "rejected", reason: "malformed" });
    expect(decodeLinkFrame(frame({ t: "file", id: "f1", op: "list", args: { depth: 3 } }))).toEqual(
      { kind: "rejected", reason: "malformed" },
    );
  });

  it("does not accept a stage 2 write op on a stage 1 build", () => {
    const verdict = decodeLinkFrame(
      frame({ t: "file", id: "f1", op: "write", args: { path: "a", baseVersion: null } }),
    );
    expect(verdict.kind).toBe("rejected");
  });

  it("makes a welcome malformed unless its match code is four digits (L1)", () => {
    // Bug this covers: a host could put any text, controls included, where the code is shown.
    const welcome = (matchCode: string) =>
      decodeLinkFrame(frame({ t: "welcome", v: 1, caps: [], status: "pending", matchCode }));
    expect(welcome("0427").kind).toBe("frame");
    for (const bad of ["427", "04271", "04a7", "Approve now", "\u202e0427", "０４２７"])
      expect(welcome(bad)).toEqual({ kind: "rejected", reason: "malformed" });
  });

  it("makes a file frame malformed when its path is over 4,096 bytes or a segment over 255 (H1)", () => {
    // Bug this covers: a 110 KB path segment reached the secret patterns and froze the server.
    const read = (path: string) =>
      decodeLinkFrame(frame({ t: "file", id: "f1", op: "read", args: { path } }));
    const segment = (bytes: number) => "a".repeat(bytes);
    expect(read(`${segment(255)}/b`).kind).toBe("frame");
    expect(read(segment(256))).toEqual({ kind: "rejected", reason: "malformed" });
    // Bytes, not characters: 128 two-byte letters are 256 bytes.
    expect(read("é".repeat(128))).toEqual({ kind: "rejected", reason: "malformed" });
    const longest = Array.from({ length: 16 }, () => segment(255)).join("/");
    expect(Buffer.byteLength(longest)).toBe(4095);
    expect(read(longest).kind).toBe("frame");
    expect(read(`${longest}/ab`)).toEqual({ kind: "rejected", reason: "malformed" });
    expect(read(`${"token".repeat(22_000)}x`)).toEqual({ kind: "rejected", reason: "malformed" });
    expect(
      decodeLinkFrame(
        frame({ t: "file", id: "f2", op: "search", args: { query: "q", path: segment(256) } }),
      ),
    ).toEqual({ kind: "rejected", reason: "malformed" });
    expect(
      decodeLinkFrame(frame({ t: "file", id: "f3", op: "list", args: { path: segment(256) } })),
    ).toEqual({ kind: "rejected", reason: "malformed" });
  });
});

describe("decodeLinkFrame: forward compatibility", () => {
  it.each(["moved", "token", "noise/1", "future-frame"])(
    "ignores an unknown frame type %s without calling it malformed",
    (t) => {
      expect(decodeLinkFrame(frame({ t, url: "https://evil.example", token: "x" }))).toEqual({
        kind: "ignored",
        type: t,
      });
    },
  );

  it("still rejects an oversized unknown frame (unknown frames count toward the size limit)", () => {
    const verdict = decodeLinkFrame(frame({ t: "moved", pad: "x".repeat(LINK_LIMITS.frameBytes) }));
    expect(verdict).toEqual({ kind: "rejected", reason: "size" });
  });

  it("drops hello.linkId and other unknown fields of a known frame", () => {
    const verdict = decodeLinkFrame(frame({ ...hello, linkId: "link:abc", future: { a: 1 } }));
    expect(verdict.kind).toBe("frame");
    if (verdict.kind !== "frame") return;
    expect(verdict.frame).toEqual(hello);
    expect("linkId" in verdict.frame).toBe(false);
  });

  it("drops facts.deliver (removed field) instead of failing the facts frame", () => {
    const verdict = decodeLinkFrame(
      frame({ t: "facts", rev: 3, name: "B", working: false, deliver: "auto" }),
    );
    expect(verdict).toEqual({
      kind: "frame",
      frame: { t: "facts", rev: 3, name: "B", working: false },
    });
  });

  it("ignores a search regex field: the search stays plain text", () => {
    const verdict = decodeLinkFrame(
      frame({ t: "file", id: "f1", op: "search", args: { query: "(a+)+$", regex: true } }),
    );
    expect(verdict).toEqual({
      kind: "frame",
      frame: { t: "file", id: "f1", op: "search", args: { query: "(a+)+$" } },
    });
  });

  it("keeps unknown capability names in hello (a newer build may list more)", () => {
    const verdict = decodeLinkFrame(frame({ ...hello, caps: [...hello.caps, "files.write/1"] }));
    expect(verdict.kind).toBe("frame");
  });

  it("accepts a hello that offers a newer version alongside 1", () => {
    const verdict = decodeLinkFrame(frame({ ...hello, versions: [2, 1] }));
    expect(verdict.kind).toBe("frame");
  });

  it('accepts facts.folder.access "write" from a newer peer and reads it as "read"', () => {
    const verdict = decodeLinkFrame(
      frame({
        t: "facts",
        rev: 1,
        name: "B",
        working: true,
        folder: { label: "app", access: "write" },
      }),
    );
    expect(verdict.kind).toBe("frame");
    if (verdict.kind !== "frame" || verdict.frame.t !== "facts") return;
    expect(readLinkFolderAccess(verdict.frame, "read")).toBe("read");
    expect(readLinkFolderAccess(verdict.frame)).toBe("write");
  });
});

describe("readLinkFolderAccess", () => {
  const facts = (folder?: { label: string; access: string }) => ({
    t: "facts" as const,
    rev: 1,
    name: "B",
    working: false,
    ...(folder ? { folder } : {}),
  });

  it("reads each known level as itself", () => {
    expect(readLinkFolderAccess(facts({ label: "a", access: "read" }))).toBe("read");
    expect(readLinkFolderAccess(facts({ label: "a", access: "off" }))).toBe("off");
  });

  it("reads a missing folder as off", () => {
    expect(readLinkFolderAccess(facts())).toBe("off");
  });

  it("reads a level it cannot place on the ladder as off, never as read", () => {
    expect(readLinkFolderAccess(facts({ label: "a", access: "admin" }))).toBe("off");
    expect(readLinkFolderAccess(facts({ label: "a", access: "" }))).toBe("off");
  });
});

describe("linkFileOpOffered", () => {
  const caps = ["msg/1", "facts/1", "files.read/1"];
  const facts = (access: string) => ({
    t: "facts" as const,
    rev: 1,
    name: "x",
    working: false,
    folder: { label: "f", access },
  });

  it("asymmetric access: A off, B read offers only B's folder", () => {
    // A's tools read B's folder: B owns it and says read.
    expect(
      linkFileOpOffered({ op: "read", localCaps: caps, peerCaps: caps, ownerFacts: facts("read") }),
    ).toBe(true);
    // B's tools read A's folder: A owns it and says off.
    expect(
      linkFileOpOffered({ op: "read", localCaps: caps, peerCaps: caps, ownerFacts: facts("off") }),
    ).toBe(false);
  });

  it("needs both builds to list the op", () => {
    expect(
      linkFileOpOffered({
        op: "search",
        localCaps: caps,
        peerCaps: ["msg/1", "facts/1"],
        ownerFacts: facts("read"),
      }),
    ).toBe(false);
  });

  it("is off until the owner has sent facts", () => {
    expect(
      linkFileOpOffered({ op: "list", localCaps: caps, peerCaps: caps, ownerFacts: undefined }),
    ).toBe(false);
  });

  it("a policy change in the next facts applies with the same caps (no reconnect)", () => {
    const sameSocketCaps = { localCaps: caps, peerCaps: caps };
    expect(linkFileOpOffered({ op: "list", ...sameSocketCaps, ownerFacts: facts("read") })).toBe(
      true,
    );
    expect(linkFileOpOffered({ op: "list", ...sameSocketCaps, ownerFacts: facts("off") })).toBe(
      false,
    );
    expect(linkFileOpOffered({ op: "list", ...sameSocketCaps, ownerFacts: facts("read") })).toBe(
      true,
    );
  });
});

describe("decodeLinkFrame: known frames", () => {
  it.each([
    [hello],
    [{ t: "welcome", v: 1, caps: ["msg/1"], status: "pending", matchCode: "1234" }],
    [{ t: "approved" }],
    [
      {
        t: "facts",
        rev: 0,
        name: "A",
        model: "m",
        working: true,
        folder: { label: "a", access: "read" },
      },
    ],
    [
      {
        t: "msg",
        id: "11111111-2222-3333-4444-555555555555",
        text: "hi",
        sentAt: "2026-11-29T12:00:00Z",
      },
    ],
    [{ t: "ack", id: "m1", status: "held" }],
    [{ t: "refused", reason: "rate" }],
    [{ t: "refused", id: "m1", reason: "size" }],
    [{ t: "file", id: "f1", op: "list", args: { path: "src", depth: 2 } }],
    [{ t: "file", id: "f1", op: "read", args: { path: "a.ts", startLine: 3, lineCount: 2000 } }],
    [{ t: "file", id: "f1", op: "search", args: { query: "x", caseSensitive: true, path: "src" } }],
    [{ t: "file-res", id: "f1", ok: false, error: "denied" }],
    [
      {
        t: "file-res",
        id: "f1",
        ok: true,
        result: { text: "a", version: "0".repeat(32), totalLines: 1 },
      },
    ],
    [{ t: "unlink" }],
    [{ t: "unlink", reason: "bye" }],
    [{ t: "ping", n: 4 }],
    [{ t: "pong", n: 4 }],
  ])("decodes %j", (value) => {
    expect(decodeLinkFrame(frame(value))).toEqual({ kind: "frame", frame: value });
  });

  it("rejects an error code outside the closed list", () => {
    expect(
      decodeLinkFrame(
        frame({ t: "file-res", id: "f1", ok: false, error: "/Users/me/.env missing" }),
      ),
    ).toEqual({ kind: "rejected", reason: "malformed" });
  });
});

describe("decodeLinkFrame: hostile input", () => {
  const nested = (depth: number) =>
    `{"t":"ping","n":1,"x":${"[".repeat(depth - 1)}${"]".repeat(depth - 1)}}`;

  it("accepts nesting up to the depth limit and calls one level more malformed (stack exhaustion)", () => {
    expect(decodeLinkFrame(nested(LINK_FRAME_MAX_DEPTH)).kind).toBe("frame");
    expect(decodeLinkFrame(nested(LINK_FRAME_MAX_DEPTH + 1))).toEqual({
      kind: "rejected",
      reason: "malformed",
    });
  });

  it("does not count brackets inside strings toward the depth", () => {
    const verdict = decodeLinkFrame(frame({ t: "unlink", reason: "[".repeat(1000) }));
    expect(verdict.kind).toBe("frame");
  });

  it("finds an escaped NUL in a key of an unknown field", () => {
    expect(decodeLinkFrame('{"t":"ping","n":1,"a\\u0000":1}')).toEqual({
      kind: "rejected",
      reason: "nul",
    });
  });

  it("does not read an escaped backslash followed by u0000 as a NUL", () => {
    const verdict = decodeLinkFrame(frame({ t: "unlink", reason: "a\\u0000" }));
    expect(verdict).toEqual({ kind: "frame", frame: { t: "unlink", reason: "a\\u0000" } });
  });

  it("returns a verdict and never throws for thousands of generated hostile inputs", () => {
    // Deterministic generator: no flakiness, same inputs every run.
    let seed = 0x5eed;
    const random = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const pick = <T>(items: ReadonlyArray<T>) => items[Math.floor(random() * items.length)] as T;
    const atoms = [
      "[",
      "]",
      "{",
      "}",
      ",",
      ":",
      '"',
      "\\",
      "\\u0000",
      "\\u12",
      "\u0000",
      "\ud800",
      "t",
      '"t"',
      '"ping"',
      '"msg"',
      '"file"',
      "1e308",
      "-0",
      "2e-400",
      "null",
      "true",
      "__proto__",
      '"constructor"',
      "\u2028",
      "€",
      "\uffff",
      " ",
      "\n",
      "9".repeat(400),
    ];
    const shapes: Array<() => string> = [
      () => Array.from({ length: 1 + Math.floor(random() * 200) }, () => pick(atoms)).join(""),
      () =>
        `{"t":${pick(['"ping"', '"msg"', '"file"', '"x"', "1", "null"])},${Array.from({ length: Math.floor(random() * 50) }, () => pick(atoms)).join("")}}`,
      () => `{"t":"future","a":${"[".repeat(Math.floor(random() * 5000))}`,
      () =>
        `${'{"a":'.repeat(Math.floor(random() * 3000))}1${"}".repeat(Math.floor(random() * 3000))}`,
      () =>
        JSON.stringify({
          t: pick(["msg", "file", "facts", "hello"]),
          id: pick(atoms),
          args: { path: pick(atoms) },
          text: pick(atoms),
        }),
    ];
    for (let index = 0; index < 4000; index += 1) {
      const input = pick(shapes)();
      let verdict: ReturnType<typeof decodeLinkFrame> | undefined;
      expect(() => {
        verdict = decodeLinkFrame(input);
      }).not.toThrow();
      expect(["frame", "ignored", "rejected"]).toContain(verdict?.kind);
    }
  });
});
