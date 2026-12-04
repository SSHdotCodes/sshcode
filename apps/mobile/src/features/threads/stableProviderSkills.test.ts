import type { ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveStableProviderSkills } from "./stableProviderSkills";

function makeProvider(skills: ServerProvider["skills"], statusAt = "2026-12-03T12:00:00.000Z") {
  return {
    instanceId: "codex" as ServerProvider["instanceId"],
    driver: "codex" as ServerProvider["driver"],
    status: "ready",
    checkedAt: statusAt,
    skills,
    slashCommands: [],
    models: [],
    workspaceSnapshots: [],
  } as unknown as ServerProvider;
}

describe("resolveStableProviderSkills", () => {
  it("keeps the exact array reference across providerStatuses updates with unchanged skills", () => {
    const key = "env-1:codex:/repo";
    const first = resolveStableProviderSkills(
      key,
      makeProvider([
        { name: "plan", path: "/skills/plan/SKILL.md", scope: "user", enabled: true },
        {
          name: "review",
          description: "Review PRs",
          path: "/skills/review/SKILL.md",
          scope: "user",
          enabled: true,
        },
      ]),
      "/repo",
    );

    // Simulate a fresh ServerProvider object arriving from config.providerStatuses.
    const second = resolveStableProviderSkills(
      key,
      makeProvider(
        [
          { name: "plan", path: "/skills/plan/SKILL.md", scope: "user", enabled: true },
          {
            name: "review",
            description: "Review PRs",
            path: "/skills/review/SKILL.md",
            scope: "user",
            enabled: true,
          },
        ],
        "2026-12-03T12:00:03.000Z",
      ),
      "/repo",
    );

    expect(second).toBe(first);

    // When a skill changes, a new array is returned.
    const third = resolveStableProviderSkills(
      key,
      makeProvider([{ name: "plan", path: "/skills/plan/SKILL.md", scope: "user", enabled: true }]),
      "/repo",
    );

    expect(third).not.toBe(first);
    expect(third).toHaveLength(1);
  });

  it("returns the same empty array reference when provider is missing or has no skills", () => {
    const missing = resolveStableProviderSkills("env-1:missing:/repo", undefined, "/repo");
    const empty = resolveStableProviderSkills("env-1:empty:/repo", makeProvider([]), "/repo");
    expect(empty).toBe(missing);
    expect(empty).toEqual([]);
  });

  it("invalidates when displayName, shortDescription, userInvocable, or userInvocationOnly changes", () => {
    const key = "env-1:codex:/repo-fields";
    const base = {
      name: "deploy",
      path: "/skills/deploy/SKILL.md",
      scope: "user",
      enabled: true,
      displayName: "Deploy",
      shortDescription: "Deploy app",
      userInvocable: true,
      userInvocationOnly: false,
    };
    const first = resolveStableProviderSkills(key, makeProvider([base]), "/repo-fields");

    const updatedDisplayName = resolveStableProviderSkills(
      key,
      makeProvider([{ ...base, displayName: "Deploy Prod" }]),
      "/repo-fields",
    );
    expect(updatedDisplayName).not.toBe(first);
    expect(updatedDisplayName[0]?.displayName).toBe("Deploy Prod");

    const updatedShortDescription = resolveStableProviderSkills(
      key,
      makeProvider([{ ...base, displayName: "Deploy Prod", shortDescription: "Ship prod" }]),
      "/repo-fields",
    );
    expect(updatedShortDescription).not.toBe(updatedDisplayName);
    expect(updatedShortDescription[0]?.shortDescription).toBe("Ship prod");

    const updatedUserInvocable = resolveStableProviderSkills(
      key,
      makeProvider([
        {
          ...base,
          displayName: "Deploy Prod",
          shortDescription: "Ship prod",
          userInvocable: false,
        },
      ]),
      "/repo-fields",
    );
    expect(updatedUserInvocable).not.toBe(updatedShortDescription);
    expect(updatedUserInvocable[0]?.userInvocable).toBe(false);

    const updatedUserInvocationOnly = resolveStableProviderSkills(
      key,
      makeProvider([
        {
          ...base,
          displayName: "Deploy Prod",
          shortDescription: "Ship prod",
          userInvocable: false,
          userInvocationOnly: true,
        },
      ]),
      "/repo-fields",
    );
    expect(updatedUserInvocationOnly).not.toBe(updatedUserInvocable);
    expect(updatedUserInvocationOnly[0]?.userInvocationOnly).toBe(true);
  });
});
