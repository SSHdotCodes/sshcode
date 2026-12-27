// @effect-diagnostics nodeBuiltinImport:off - These tests drive git and the filesystem directly.
import { describe, expect, it, vi } from "vite-plus/test";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { useTempDirs } from "@t3tools/shared/testing/tempDirs";
import type { SharedSkillsCommand } from "@t3tools/contracts";
import {
  applySharedSkillsCommand,
  buildGitCloneArgs,
  parseGitRemote,
  readLibrary,
  syncClaudeSharedSkillDirectory,
} from "./library.ts";

const makeTempDir = useTempDirs();

function setUp() {
  const root = makeTempDir("sshcode-skills-");
  const homeDir = NodePath.join(root, "home");
  const stateDir = NodePath.join(root, "state");
  const write = (folder: string, name: string, description = name) => {
    const directory = NodePath.join(root, folder);
    NodeFS.mkdirSync(directory, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(directory, "SKILL.md"),
      `---\nname: ${name}\ndescription: ${description}\n---\n`,
    );
  };
  const git = (cwd: string, ...args: ReadonlyArray<string>) =>
    NodeChildProcess.execFileSync(
      "git",
      [
        "-c",
        "user.name=T",
        "-c",
        "user.email=t@example.com",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd: NodePath.join(root, cwd), stdio: "pipe" },
    );
  const commit = (repo: string, ...options: ReadonlyArray<string>) => {
    if (!NodeFS.existsSync(NodePath.join(root, repo, ".git")))
      git(repo, "init", "-q", "-b", "main");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "change", ...options);
  };
  const run = (command: SharedSkillsCommand) =>
    applySharedSkillsCommand({ homeDir, stateDir, command }).then(
      (list) => list.skills.map((skill) => `${skill.name}${skill.enabled ? "" : " (off)"}`),
      (error: Error) => error.message,
    );
  const library = NodePath.join(homeDir, ".agents", "skills");
  return { root, homeDir, stateDir, library, write, git, commit, run };
}

describe("skill collections", () => {
  it("adds the skills of a repository's skills folder, not its template", async () => {
    const { root, write, commit, run } = setUp();
    write("repo/skills/pdf", "pdf");
    write("repo/skills/docx", "docx");
    write("repo/template", "template-skill");
    commit("repo");
    expect(await run({ type: "addGit", url: NodePath.join(root, "repo") })).toEqual([
      "docx",
      "pdf",
    ]);
    write("repo/skills/pdf", "pdf", "Second");
    commit("repo");
    await run({ type: "update", name: "pdf" });
    expect(
      readLibrary(NodePath.join(root, "home"), NodePath.join(root, "state")).skills.map(
        (skill) => skill.description,
      ),
    ).toEqual(["docx", "Second"]);
  });

  it("adds the skills of a folder's skills folder", async () => {
    const { root, write, run } = setUp();
    write("work/skills/pdf", "pdf");
    write("work/template", "template-skill");
    expect(await run({ type: "addFolder", path: NodePath.join(root, "work") })).toEqual(["pdf"]);
  });

  it("brings the skills a repository gained when it is added again", async () => {
    const { root, write, commit, run } = setUp();
    const url = NodePath.join(root, "repo");
    write("repo/one", "one");
    commit("repo");
    expect(await run({ type: "addGit", url })).toEqual(["one"]);
    expect(await run({ type: "addGit", url })).toBe("The library has all its skills.");
    write("repo/two", "two");
    commit("repo");
    expect(await run({ type: "addGit", url })).toEqual(["one", "two"]);
  });

  it("adds a repository's skill again after its folder was deleted by hand", async () => {
    const { root, library, write, commit, run } = setUp();
    const url = NodePath.join(root, "repo");
    write("repo/one", "one");
    write("repo/two", "two");
    commit("repo");
    expect(await run({ type: "addGit", url })).toEqual(["one", "two"]);
    NodeFS.rmSync(NodePath.join(library, "one"), { recursive: true });
    expect(await run({ type: "addGit", url })).toEqual(["one", "two"]);
    write("repo/one", "one", "Second");
    commit("repo");
    expect(await run({ type: "update", name: "one" })).toEqual(["one", "two"]);
    // The copies of the repository that no skill uses any more go.
    NodeFS.rmSync(library, { recursive: true });
    expect(await run({ type: "addGit", url })).toEqual(["one", "two"]);
    expect(NodeFS.readdirSync(NodePath.join(root, "state", "shared-skill-repos"))).toHaveLength(1);
  });

  it("updates a skill whose repository rewrote its history", async () => {
    const { root, library, write, commit, run } = setUp();
    write("repo/one", "one", "First");
    commit("repo");
    await run({ type: "addGit", url: NodePath.join(root, "repo") });
    write("repo/one", "one", "Rewritten");
    commit("repo", "--amend");
    expect(await run({ type: "update", name: "one" })).toEqual(["one"]);
    expect(NodeFS.readFileSync(NodePath.join(library, "one", "SKILL.md"), "utf8")).toContain(
      "Rewritten",
    );
  });

  it("starts a skill on when it is added again after it was removed while off", async () => {
    const { root, write, run } = setUp();
    write("one", "one");
    const add = { type: "addFolder", path: NodePath.join(root, "one") } as const;
    await run(add);
    expect(await run({ type: "setSharing", name: "one", enabled: false })).toEqual(["one (off)"]);
    expect(await run({ type: "remove", name: "one" })).toEqual([]);
    expect(await run(add)).toEqual(["one"]);
  });

  it("removes the skill whose row was used when two folders name the same one", async () => {
    const { root, homeDir, library, write, run } = setUp();
    for (const folder of ["first", "second"]) {
      write(folder, "notes");
      await run({ type: "addFolder", path: NodePath.join(root, folder) });
    }
    await run({ type: "remove", name: "notes", directoryName: "second" });
    expect(NodeFS.readdirSync(library)).toEqual(["first"]);
    // An app without the folder still removes the one it added, not another program's.
    write(NodePath.relative(root, NodePath.join(homeDir, ".agents/skills/a-notes")), "notes");
    expect(await run({ type: "remove", name: "notes" })).toEqual(["notes"]);
    expect(NodeFS.readdirSync(library)).toEqual(["a-notes"]);
  });

  it("lists a linked skill folder and gives it to Claude", () => {
    const { root, homeDir, stateDir, library, write } = setUp();
    write("dev/linked", "linked");
    NodeFS.mkdirSync(library, { recursive: true });
    NodeFS.symlinkSync(NodePath.join(root, "dev/linked"), NodePath.join(library, "linked"));
    NodeFS.symlinkSync(NodePath.join(root, "gone"), NodePath.join(library, "gone"));
    expect(readLibrary(homeDir, stateDir).skills).toMatchObject([
      { name: "linked", source: "elsewhere", canRemove: false },
    ]);
    const claude = syncClaudeSharedSkillDirectory({
      homeDir,
      stateDir,
      nativeNames: new Set(),
      platform: "linux",
    });
    expect(NodeFS.readdirSync(NodePath.join(claude!, ".claude/skills"))).toEqual(["linked"]);
  });

  it("reads a GitHub link to one skill's folder", () => {
    const parse = (url: string) => {
      const { cloneTarget, ref, folder } = parseGitRemote(url, "/home/me");
      return { cloneTarget, ref, folder };
    };
    const pdf = {
      cloneTarget: "https://github.com/anthropics/skills",
      ref: "main",
      folder: "skills/pdf",
    };
    expect(parse("https://github.com/anthropics/skills/tree/main/skills/pdf")).toEqual(pdf);
    expect(parse("https://github.com/anthropics/skills/blob/main/skills/pdf/SKILL.md")).toEqual(
      pdf,
    );
    expect(parse("https://github.com/anthropics/skills").folder).toBeUndefined();
    expect(() => parse("https://github.com/a/b/tree/main/skills/../../x%2F..")).toThrow();
    expect(
      buildGitCloneArgs(
        parseGitRemote("https://github.com/anthropics/skills/tree/main/skills/pdf", "/home/me"),
        "/tmp/x",
      ),
    ).toContain("--branch");
  });

  it("adds a skill from a GitHub link to one commit, and keeps it there", async () => {
    const { root, library, write, commit, git, run } = setUp();
    write("repo/skills/pdf", "pdf", "First");
    commit("repo");
    const first = git("repo", "rev-parse", "HEAD").toString().trim();
    write("repo/skills/pdf", "pdf", "Second");
    commit("repo");
    // A Git for which this address is the folder above.
    const real = NodeChildProcess.execFileSync("sh", ["-c", "command -v git"]).toString().trim();
    const program = NodePath.join(root, "bin", "git");
    NodeFS.mkdirSync(NodePath.dirname(program));
    NodeFS.writeFileSync(
      program,
      `#!/bin/sh\nexec '${real}' -c protocol.file.allow=always -c 'url.file://${root}/repo.insteadOf=https://github.com/acme/skills' "$@"\n`,
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", `${NodePath.dirname(program)}${NodePath.delimiter}${process.env.PATH}`);
    try {
      const link = (commitId: string) =>
        `https://github.com/acme/skills/blob/${commitId}/skills/pdf/SKILL.md`;
      const description = () =>
        NodeFS.readFileSync(NodePath.join(library, "pdf", "SKILL.md"), "utf8");
      expect(await run({ type: "addGit", url: link("0".repeat(39) + "1") })).toBe(
        "That repository no longer has that commit.",
      );
      expect(await run({ type: "addGit", url: link(first) })).toEqual(["pdf"]);
      expect(description()).toContain("First");
      expect(await run({ type: "update", name: "pdf" })).toEqual(["pdf"]);
      expect(description()).toContain("First");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps what is known of the skills while their file can't be opened", async () => {
    const { stateDir, write, root, run } = setUp();
    write("one", "one");
    write("two", "two");
    await run({ type: "addFolder", path: NodePath.join(root, "one") });
    await run({ type: "setSharing", name: "one", enabled: false });
    const file = NodePath.join(stateDir, "shared-skills.json");
    const saved = NodeFS.readFileSync(file, "utf8");
    // As when the computer has no more open files left, or a disk doesn't answer for a moment.
    NodeFS.chmodSync(file, 0o000);
    expect(await run({ type: "addFolder", path: NodePath.join(root, "two") })).toBe(
      "The list of your skills can't be read right now. Try again.",
    );
    expect(readLibrary(NodePath.join(root, "home"), stateDir).skills).toMatchObject([
      { name: "one", enabled: false, canRemove: true },
    ]);
    NodeFS.chmodSync(file, 0o600);
    expect(NodeFS.readdirSync(stateDir)).toEqual(["shared-skills.json"]);
    expect(NodeFS.readFileSync(file, "utf8")).toBe(saved);
    expect(await run({ type: "addFolder", path: NodePath.join(root, "two") })).toEqual([
      "one (off)",
      "two",
    ]);
  });

  it("updates two skills of one repository at the same moment", async () => {
    const { root, library, write, commit, run } = setUp();
    write("repo/skills/one", "one", "First");
    write("repo/skills/two", "two", "First");
    commit("repo");
    await run({ type: "addGit", url: NodePath.join(root, "repo") });
    write("repo/skills/one", "one", "Second");
    write("repo/skills/two", "two", "Second");
    commit("repo");
    expect(await Promise.all(["one", "two"].map((name) => run({ type: "update", name })))).toEqual([
      ["one", "two"],
      ["one", "two"],
    ]);
    for (const name of ["one", "two"])
      expect(NodeFS.readFileSync(NodePath.join(library, name, "SKILL.md"), "utf8")).toContain(
        "Second",
      );
  });

  it("reads the address of a GitHub page as the browser shows it", () => {
    const parse = (url: string) => {
      const { cloneTarget, displayUrl, ref, folder } = parseGitRemote(url, "/home/me");
      return { cloneTarget, displayUrl, ref, folder };
    };
    const address = "https://github.com/anthropics/skills";
    const repository = { cloneTarget: address, displayUrl: address };
    expect(parse(`${address}?tab=readme-ov-file`)).toEqual(repository);
    expect(parse(`${address}?tab=readme-ov-file#readme`)).toEqual(repository);
    expect(parse(`${address}/tree/main/skills/pdf#readme`)).toEqual({
      ...repository,
      ref: "main",
      folder: "skills/pdf",
    });
  });

  it("says why Git could not reach a repository, whatever language Git speaks", async () => {
    const { root, run } = setUp();
    // A Git that answers in English only when it is asked to.
    const program = NodePath.join(root, "git");
    NodeFS.writeFileSync(
      program,
      '#!/bin/sh\n[ "$LC_ALL" = C ] && echo "$GIT_SAYS" >&2 || echo "Schwerwiegend" >&2\nexit 128\n',
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", `${root}${NodePath.delimiter}${process.env.PATH}`);
    vi.stubEnv("LC_ALL", "de_DE.UTF-8");
    try {
      for (const [says, message] of [
        ["fatal: repository 'https://example.com/a/' not found", "That repository was not found."],
        [
          "Host key verification failed.\nfatal: Could not read from remote repository.",
          "Git does not know the SSH key of that address yet. Connect to it once with ssh on this computer, then try again.",
        ],
        [
          "fatal: Remote branch gone not found in upstream origin",
          "That repository no longer has that branch.",
        ],
      ] as const) {
        vi.stubEnv("GIT_SAYS", says);
        expect(await run({ type: "addGit", url: "https://example.com/a" })).toBe(message);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
