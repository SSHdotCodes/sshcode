import { assert, describe, it } from "@effect/vitest";

import {
  gitHubApiHostForRemote,
  parseGitHubRepositorySelector,
  parsePullRequestReference,
  selectGitHubBaseRepository,
} from "./gitHubRepositoryResolution.ts";

describe("selectGitHubBaseRepository", () => {
  const remotes = (...entries: ReadonlyArray<readonly [string, string]>) =>
    entries
      .flatMap(([name, url]) => [`${name}\t${url} (fetch)`, `${name}\t${url} (push)`])
      .join("\n");
  const select = (input: { remotes: string; resolved?: string }) =>
    selectGitHubBaseRepository({ resolved: "", host: "github.com", ...input });

  it("picks the repository gh reads without a prompt", () => {
    assert.deepStrictEqual(select({ remotes: remotes(["fork", "git@github.com:me/web.git"]) }), {
      owner: "me",
      name: "web",
    });
    const fork = remotes(
      ["origin", "git@github.com:me/web.git"],
      ["upstream", "https://github.com/Acme/Web.git"],
    );
    assert.deepStrictEqual(select({ remotes: fork }), { owner: "acme", name: "web" });
    assert.deepStrictEqual(select({ remotes: fork, resolved: "remote.origin.gh-resolved base" }), {
      owner: "me",
      name: "web",
    });
    assert.deepStrictEqual(
      select({ remotes: fork, resolved: "remote.origin.gh-resolved acme/other" }),
      { owner: "acme", name: "other" },
    );
    // gh ranks remote names in any case.
    assert.deepStrictEqual(
      select({
        remotes: remotes(
          ["origin", "git@github.com:me/web.git"],
          ["Upstream", "git@github.com:acme/web.git"],
        ),
      }),
      { owner: "acme", name: "web" },
    );
  });

  it("reads the remotes of a partial clone, which name their filter", () => {
    const partial = remotes(
      ["origin", "git@github.com:me/web.git"],
      ["upstream", "https://github.com/acme/web.git"],
    ).replaceAll("(fetch)", "(fetch) [blob:none]");
    assert.deepStrictEqual(select({ remotes: partial }), { owner: "acme", name: "web" });
  });

  it("leaves gh to choose when it might weigh the remotes differently", () => {
    for (const input of [
      { remotes: "" },
      {
        remotes: remotes(["a", "git@github.com:me/web.git"], ["b", "git@github.com:acme/web.git"]),
      },
      {
        remotes: remotes(
          ["origin", "git@github.com:me/web.git"],
          ["mirror", "git@gitlab.com:me/web.git"],
        ),
      },
      { remotes: remotes(["origin", "git@github-work:me/web.git"]) },
      {
        remotes: remotes(
          ["origin", "git@github.com:me/web.git"],
          ["Origin", "git@github.com:acme/web.git"],
        ),
      },
      {
        remotes: remotes(
          ["origin", "git@github.com:me/web.git"],
          ["upstream", "git@github.com:acme/web.git"],
        ),
        resolved: "remote.origin.gh-resolved base\nremote.upstream.gh-resolved base",
      },
    ]) {
      assert.strictEqual(select(input), null);
    }
  });
});

describe("gitHubApiHostForRemote", () => {
  it("reads an SSH alias through github.com and a real host as itself", () => {
    assert.strictEqual(gitHubApiHostForRemote("git@github:acme/web.git"), "github.com");
    assert.strictEqual(gitHubApiHostForRemote("git@github.com-work:acme/web.git"), "github.com");
    assert.strictEqual(
      gitHubApiHostForRemote("ssh://git@ssh.github.com:443/acme/web.git"),
      "github.com",
    );
    assert.strictEqual(
      gitHubApiHostForRemote("git@github.example.com:a/b.git"),
      "github.example.com",
    );
    assert.strictEqual(
      gitHubApiHostForRemote("ssh://git@ssh.github.com:443/acme/web.git"),
      "github.com",
    );
    assert.strictEqual(gitHubApiHostForRemote("git@gitlab.com:a/b.git"), null);
  });
});

describe("parseGitHubRepositorySelector", () => {
  it("reads an SSH address as its host, owner and name", () => {
    for (const [selector, expected] of [
      ["git@github.com:Acme/Web.git", { host: "github.com", owner: "Acme", name: "Web" }],
      ["git@github.com-work_user:acme/web.git", { host: "github.com", owner: "acme", name: "web" }],
      ["git@gitlab.com:acme/web.git", null],
      ["git@github.com#other:acme/web", null],
      ["git@github.com:acme/web/tree", null],
      ["acme/web", { host: "github.com", owner: "acme", name: "web" }],
    ] as const)
      assert.deepStrictEqual(
        parseGitHubRepositorySelector(selector, "github.com"),
        expected,
        selector,
      );
    assert.deepStrictEqual(
      parseGitHubRepositorySelector("git@GHE.corp.example:acme/web.git", "ghe.corp.example"),
      { host: "ghe.corp.example", owner: "acme", name: "web" },
    );
  });
});

it("keeps a number followed by a nonbreaking space as a branch reference", () => {
  assert.deepStrictEqual(parsePullRequestReference(" 42\u00a0\n"), {
    kind: "branch",
    headSelector: "42\u00a0",
  });
});
