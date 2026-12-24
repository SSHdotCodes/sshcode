import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { filterArchivedThreadGroups } from "./archivedThreadsState";

describe("filterArchivedThreadGroups", () => {
  const mac = EnvironmentId.make("env-mac");
  const tower = EnvironmentId.make("env-tower");
  const labels = new Map([
    [mac, "MacBook Pro"],
    [tower, "Tower GPU"],
  ]);
  const groups = [
    {
      project: { title: "SSHCode", workspaceRoot: "/work/sshcode" },
      threads: [
        { title: "Fix auth callback", environmentId: mac },
        { title: "Tune sidebar spacing", environmentId: mac },
      ],
    },
    {
      project: { title: "Video Tools", workspaceRoot: "/work/video-tools" },
      threads: [{ title: "Direct Gemini video", environmentId: tower }],
    },
  ];

  it("returns all groups for a blank query", () => {
    expect(filterArchivedThreadGroups(groups, "   ", labels)).toBe(groups);
  });

  it("matches case-insensitively across thread title, project, path, and computer label", () => {
    expect(filterArchivedThreadGroups(groups, "AUTH", labels)).toEqual([
      { project: groups[0]!.project, threads: [groups[0]!.threads[0]!] },
    ]);
    expect(filterArchivedThreadGroups(groups, "video-tools gpu", labels)).toEqual([groups[1]!]);
    expect(filterArchivedThreadGroups(groups, "macbook sidebar", labels)).toEqual([
      { project: groups[0]!.project, threads: [groups[0]!.threads[1]!] },
    ]);
    expect(filterArchivedThreadGroups(groups, "nonexistent", labels)).toEqual([]);
  });
});
