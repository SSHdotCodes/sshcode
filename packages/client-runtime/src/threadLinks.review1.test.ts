import { CommandId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { presentThreadShell, type EnvironmentThreadShell } from "./state/models.ts";
import { v2ThreadShell } from "./state/orchestrationV2TestFixtures.ts";
import { linkCandidates } from "./threadLinks.ts";

const mac = EnvironmentId.make("mac");
const shell = (
  id: string,
  overrides: Partial<EnvironmentThreadShell> = {},
): EnvironmentThreadShell => ({
  ...presentThreadShell(mac, {
    ...v2ThreadShell,
    id: ThreadId.make(id),
    title: `Chat ${id}`,
    lineage: { rootThreadId: ThreadId.make(id), parentThreadId: null, relationshipToParent: null },
  }),
  ...overrides,
});
const link = (a: string, b: string) => ({
  id: CommandId.make(`${a}-${b}`),
  anchorThreadId: ThreadId.make(a),
  memberIds: [ThreadId.make(a), ThreadId.make(b)],
});

describe("linkCandidates when source is at the 4-link limit (L1 review 1)", () => {
  // Finding 7: linkCandidates filters out candidates with 4 links, but still offers candidates
  // when `source` itself already holds 4 links (every pick will fail on the server).
  it("Finding 7: returns no candidates when source already has 4 links", () => {
    const four = [link("a", "b"), link("a", "c"), link("a", "d"), link("a", "e")];
    const source = shell("a", { threadLink: four[0]!, threadLinks: four });
    const threads = [source, shell("f"), shell("g")];
    expect(linkCandidates(threads, source)).toEqual([]);
  });
});
