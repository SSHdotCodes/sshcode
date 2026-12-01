import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ThreadLinkRemoteFolder, ThreadLinkRemotePolicy } from "./threadLinks.ts";

const decodePolicy = Schema.decodeUnknownSync(ThreadLinkRemotePolicy);
const decodeFolder = Schema.decodeUnknownSync(ThreadLinkRemoteFolder);
const decodeOldPolicy = Schema.decodeUnknownSync(
  Schema.Struct({
    folder: Schema.Literals(["off", "read"]),
    showModel: Schema.Boolean,
    incoming: Schema.Literals(["deliver", "hold"]),
  }),
);
const decodeOldFolder = Schema.decodeUnknownSync(
  Schema.Struct({ access: Schema.Literal("read"), label: Schema.String }),
);

describe("Link write version skew", () => {
  it("keeps grants from before write access shipped at Read", () => {
    const stored = { folder: "read", showModel: false, incoming: "hold" };
    expect(decodePolicy(stored)).toEqual(stored);
  });

  it("keeps both folder enums decodable by an old client", () => {
    const policy = decodePolicy({
      folder: "read",
      folderWrite: true,
      incoming: "deliver",
      showModel: true,
    });
    const peer = decodeFolder({
      access: "read",
      write: true,
      label: "project",
    });
    expect(decodeOldPolicy(policy)).toEqual({
      folder: "read",
      incoming: "deliver",
      showModel: true,
    });
    expect(decodeOldFolder(peer)).toEqual({ access: "read", label: "project" });
  });
});
