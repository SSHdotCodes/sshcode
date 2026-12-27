// @effect-diagnostics nodeBuiltinImport:off - These tests drive git and the filesystem directly.
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  appendCodexSharedSkillDisable,
  applySharedSkillsCommand,
  buildGitCloneArgs,
  buildGitFetchArgs,
  codexLaunchArgsWithSharedSkills,
  parseGitRemote,
  providerUsesSharedSkills,
  readLibrary,
  sanitizedGitEnv,
} from "./library.ts";
import { useTempDirs } from "@t3tools/shared/testing/tempDirs";

const makeTempDir = useTempDirs();

const writeSkill = (directory: string, name: string, description: string, body = "# Body\n") => {
  NodeFS.mkdirSync(directory, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(directory, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n${body}`,
  );
};

const git = (args: readonly string[], cwd: string) => {
  const result = NodeChildProcess.spawnSync("git", [...args], {
    cwd,
    env: {
      ...process.env,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "commit.gpgsign",
      GIT_CONFIG_VALUE_0: "false",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  if (result.status !== 0) {
    throw new Error(result.stderr.toString("utf8") || `git ${args.join(" ")} failed`);
  }
};

describe("shared skills library", () => {
  it.effect("reads name and description, and sets a corrupt state file aside", () =>
    Effect.sync(() => {
      const root = makeTempDir("sshcode-skills-");
      const home = NodePath.join(root, "home");
      const state = NodePath.join(root, "state");
      writeSkill(NodePath.join(home, ".agents", "skills", "nova"), "nova", "Run work on Nova");
      writeSkill(NodePath.join(home, ".agents", "skills", "local"), "local", "Local notes");
      NodeFS.mkdirSync(state, { recursive: true });
      const stateFile = NodePath.join(state, "shared-skills.json");
      NodeFS.writeFileSync(stateFile, "{broken");
      NodeFS.writeFileSync(`${stateFile}.unreadable`, "first recovery");
      const list = readLibrary(home, state);
      expect(list.skills.map((skill) => skill.name)).toEqual(["local", "nova"]);
      expect(list.skills[0]?.description).toBe("Local notes");
      expect(list.skills.every((skill) => skill.enabled)).toBe(true);
      expect(NodeFS.existsSync(stateFile)).toBe(false);
      expect(NodeFS.readFileSync(`${stateFile}.unreadable`, "utf8")).toBe("first recovery");
      expect(NodeFS.readFileSync(`${stateFile}.unreadable.1`, "utf8")).toBe("{broken");
    }),
  );

  it("reads a description that goes over several lines to its end", () => {
    const root = makeTempDir("sshcode-skills-");
    const skills = NodePath.join(root, "home", ".agents", "skills");
    writeSkill(NodePath.join(skills, "a"), "a", "Checks a page\n  before it ships.\nlicense: MIT");
    writeSkill(NodePath.join(skills, "b"), "b", '"Checks a page\n  before it ships."');
    writeSkill(NodePath.join(skills, "c"), "c", ">\n  Checks a page\n\n  before it ships.");
    writeSkill(NodePath.join(skills, "d"), "d", "|+\n  Checks a page\n  before it ships.");
    expect(
      readLibrary(NodePath.join(root, "home"), NodePath.join(root, "state")).skills.map(
        (skill) => skill.description,
      ),
    ).toEqual(Array.from({ length: 4 }, () => "Checks a page before it ships."));
  });

  it("reads a header with Windows line ends, and quotes inside quotes", () => {
    const root = makeTempDir("sshcode-skills-");
    const skills = NodePath.join(root, "home", ".agents", "skills");
    const headers = {
      a: "name: a\r\ndescription: Checks a page.",
      b: "description: Checks a page.\r\nname: other",
      c: 'name: c\ndescription: "Use for \\"Word doc\\" files."',
      d: "name: d\ndescription: 'Reads the page''s text.'",
    };
    for (const [name, header] of Object.entries(headers)) {
      NodeFS.mkdirSync(NodePath.join(skills, name), { recursive: true });
      const end = header.includes("\r") ? "\r\n" : "\n";
      NodeFS.writeFileSync(
        NodePath.join(skills, name, "SKILL.md"),
        ["---", header, "---", "", "Body", ""].join(end),
      );
    }
    expect(
      readLibrary(NodePath.join(root, "home"), NodePath.join(root, "state")).skills.map(
        ({ name, description }) => [name, description],
      ),
    ).toEqual([
      ["a", "Checks a page."],
      ["other", "Checks a page."],
      ["c", 'Use for "Word doc" files.'],
      ["d", "Reads the page's text."],
    ]);
  });

  it.effect("shows a Git origin without the token pasted into its URL", () =>
    Effect.sync(() => {
      const root = makeTempDir("sshcode-skills-");
      const home = NodePath.join(root, "home");
      const state = NodePath.join(root, "state");
      writeSkill(NodePath.join(home, ".agents", "skills", "review"), "review", "Review");
      NodeFS.mkdirSync(state, { recursive: true });
      const url = "https://user:fake-skill-token@github.com/org/skills.git?access_token=fake";
      NodeFS.writeFileSync(
        NodePath.join(state, "shared-skills.json"),
        JSON.stringify({ version: 1, disabled: [], managed: { review: { source: "git", url } } }),
      );
      const list = readLibrary(home, state);
      expect(list.skills[0]?.origin).toBe("https://github.com/org/skills.git");
      expect(JSON.stringify(list)).not.toContain("fake-skill-token");
    }),
  );

  it.effect("keeps both records when two Git additions run at once", () =>
    Effect.gen(function* () {
      const root = makeTempDir("sshcode-skills-");
      const home = NodePath.join(root, "home");
      const state = NodePath.join(root, "state");
      const repos = ["first", "second"].map((name) => {
        const repo = NodePath.join(root, "repos", name);
        writeSkill(repo, name, "From git");
        git(["init", "-b", "main"], repo);
        git(["add", "SKILL.md"], repo);
        git(["commit", "-m", "skill"], repo);
        return repo;
      });
      yield* Effect.promise(() =>
        Promise.all(
          repos.map((url) =>
            applySharedSkillsCommand({
              homeDir: home,
              stateDir: state,
              command: { type: "addGit", url },
            }),
          ),
        ),
      );
      const skills = readLibrary(home, state).skills;
      expect(skills.map((skill) => [skill.name, skill.canRemove])).toEqual([
        ["first", true],
        ["second", true],
      ]);
    }),
  );

  it.effect("adds, turns off, updates, and removes only skills this section installed", () =>
    Effect.gen(function* () {
      const root = makeTempDir("sshcode-skills-");
      const home = NodePath.join(root, "home");
      const state = NodePath.join(root, "state");
      const source = NodePath.join(root, "source", "review");
      writeSkill(source, "review", "Review a change");
      writeSkill(NodePath.join(home, ".agents", "skills", "kept"), "kept", "Already here");

      const added = yield* Effect.promise(() =>
        applySharedSkillsCommand({
          homeDir: home,
          stateDir: state,
          command: { type: "addFolder", path: source },
        }),
      );
      const review = added.skills.find((skill) => skill.name === "review");
      expect(review).toMatchObject({
        source: "folder",
        canRemove: true,
        origin: source,
        enabled: true,
      });
      expect(added.skills.find((skill) => skill.name === "kept")?.canRemove).toBe(false);

      const off = yield* Effect.promise(() =>
        applySharedSkillsCommand({
          homeDir: home,
          stateDir: state,
          command: { type: "setSharing", name: "review", enabled: false },
        }),
      );
      expect(off.skills.find((skill) => skill.name === "review")?.enabled).toBe(false);
      expect(
        NodeFS.existsSync(NodePath.join(home, ".agents", "skills", "review", "SKILL.md")),
      ).toBe(true);

      const repo = NodePath.join(root, "repo");
      writeSkill(repo, "from-git", "From git");
      git(["init", "-b", "main"], repo);
      git(["add", "SKILL.md"], repo);
      git(["commit", "-m", "skill"], repo);
      const cloned = yield* Effect.promise(() =>
        applySharedSkillsCommand({
          homeDir: home,
          stateDir: state,
          command: { type: "addGit", url: repo },
        }),
      );
      expect(cloned.skills.find((skill) => skill.name === "from-git")?.canUpdate).toBe(true);
      NodeFS.writeFileSync(
        NodePath.join(repo, "SKILL.md"),
        "---\nname: from-git\ndescription: Updated git\n---\n# Body\n",
      );
      git(["add", "SKILL.md"], repo);
      git(["commit", "-m", "update"], repo);
      const updated = yield* Effect.promise(() =>
        applySharedSkillsCommand({
          homeDir: home,
          stateDir: state,
          command: { type: "update", name: "from-git" },
        }),
      );
      expect(updated.skills.find((skill) => skill.name === "from-git")?.description).toBe(
        "Updated git",
      );

      const removed = yield* Effect.promise(() =>
        applySharedSkillsCommand({
          homeDir: home,
          stateDir: state,
          command: { type: "remove", name: "review" },
        }),
      );
      expect(removed.skills.some((skill) => skill.name === "review")).toBe(false);
      expect(NodeFS.existsSync(NodePath.join(home, ".agents", "skills", "kept", "SKILL.md"))).toBe(
        true,
      );
      const refused = yield* Effect.promise(() =>
        applySharedSkillsCommand({
          homeDir: home,
          stateDir: state,
          command: { type: "remove", name: "kept" },
        }).then(
          () => "removed",
          (error: Error) => error.message,
        ),
      );
      expect(refused).toBe("That skill is managed elsewhere.");

      const outside = NodePath.join(root, "outside-repo");
      const holding = NodePath.join(state, "shared-skill-repos", "bundle");
      NodeFS.mkdirSync(outside, { recursive: true });
      NodeFS.mkdirSync(holding, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(outside, "keep"), "yes");
      NodeFS.writeFileSync(NodePath.join(holding, "keep"), "yes");
      writeSkill(NodePath.join(home, ".agents", "skills", "bundled"), "bundled", "From a repo");
      writeSkill(NodePath.join(home, ".agents", "skills", "elsewhere-git"), "elsewhere-git", "No");
      NodeFS.writeFileSync(
        NodePath.join(state, "shared-skills.json"),
        JSON.stringify({
          version: 1,
          disabled: [],
          managed: {
            bundled: {
              source: "git",
              url: "https://example.com/bundle.git",
              repo: holding,
              child: "bundled",
            },
            "elsewhere-git": {
              source: "git",
              url: "https://example.com/outside.git",
              repo: outside,
            },
          },
        }),
      );
      const removedHolding = yield* Effect.promise(() =>
        applySharedSkillsCommand({
          homeDir: home,
          stateDir: state,
          command: { type: "remove", name: "bundled" },
        }),
      );
      expect(removedHolding.skills.some((skill) => skill.name === "bundled")).toBe(false);
      expect(NodeFS.existsSync(holding)).toBe(false);
      expect(NodeFS.existsSync(NodePath.join(outside, "keep"))).toBe(true);
      yield* Effect.promise(() =>
        applySharedSkillsCommand({
          homeDir: home,
          stateDir: state,
          command: { type: "remove", name: "elsewhere-git" },
        }),
      );
      expect(NodeFS.existsSync(NodePath.join(outside, "keep"))).toBe(true);
    }),
  );

  it.effect(
    "hides a disabled library skill from Codex without touching an existing skills.config",
    () =>
      Effect.sync(() => {
        const flag = appendCodexSharedSkillDisable("", ["/skills/nova/SKILL.md"]);
        expect(flag).toBe(`-c 'skills.config=[{path="/skills/nova/SKILL.md",enabled=false}]'`);
        expect(
          appendCodexSharedSkillDisable("-c 'skills.config=[]'", ["/skills/nova/SKILL.md"]),
        ).toBe("-c 'skills.config=[]'");
        const root = makeTempDir("sshcode-skills-");
        const home = NodePath.join(root, "home");
        const state = NodePath.join(root, "state");
        writeSkill(NodePath.join(home, ".agents", "skills", "quiet"), "quiet", "Hidden");
        NodeFS.mkdirSync(state, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(state, "shared-skills.json"),
          JSON.stringify({ version: 1, disabled: ["quiet"], managed: {} }),
        );
        const skillFile = NodePath.join(home, ".agents", "skills", "quiet", "SKILL.md");
        const launched = codexLaunchArgsWithSharedSkills(
          undefined,
          {},
          home,
          state,
          () => "app-server",
        );
        expect(launched.startsWith("app-server ")).toBe(true);
        expect(launched).toContain(`path="${skillFile}"`);
        expect(launched).toContain("enabled=false");
        expect(
          codexLaunchArgsWithSharedSkills(
            "-c 'skills.config=[]'",
            {},
            home,
            state,
            (args) => args ?? "",
          ),
        ).toBe("-c 'skills.config=[]'");
        expect(providerUsesSharedSkills({ driver: "claudeAgent" })).toBe(true);
        expect(providerUsesSharedSkills({ driver: "acpRegistry" }, "kimi")).toBe(true);
        expect(providerUsesSharedSkills({ driver: "acpRegistry", badgeLabel: "Vibe" })).toBe(true);
        expect(providerUsesSharedSkills({ driver: "acpRegistry" }, "mock-agent")).toBe(false);
        expect(providerUsesSharedSkills({ driver: "acpRegistry" }, "revival")).toBe(false);
        expect(providerUsesSharedSkills({ driver: "muse" })).toBe(false);
      }),
  );

  it.effect("validates safe Git remote schemes and builds hardened Git command defaults", () =>
    Effect.sync(() => {
      const home = "/tmp/synthetic-home";

      const httpsRemote = parseGitRemote("https://github.com/example/my-skill.git", home);
      expect(httpsRemote).toEqual({
        kind: "https",
        protocol: "https",
        cloneTarget: "https://github.com/example/my-skill.git",
        displayUrl: "https://github.com/example/my-skill.git",
        repoName: "my-skill",
      });
      const httpsArgs = buildGitCloneArgs(httpsRemote, "/tmp/staged");
      expect(httpsArgs).toContain("protocol.allow=never");
      expect(httpsArgs).toContain("protocol.https.allow=always");
      expect(httpsArgs).not.toContain("protocol.file.allow=always");
      expect(httpsArgs).not.toContain("--no-local");
      expect(httpsArgs).toContain("core.fsmonitor=false");
      expect(httpsArgs).toContain("maintenance.autoDetach=false");
      expect(httpsArgs).toContain("core.symlinks=false");
      expect(httpsArgs).toContain("init.templateDir=");
      expect(httpsArgs).toContain("submodule.recurse=false");
      expect(httpsArgs).toContain("fetch.recurseSubmodules=false");
      expect(httpsArgs).toContain("transfer.fsckObjects=true");
      expect(httpsArgs).toContain("fetch.fsckObjects=true");
      expect(httpsArgs).toContain("--no-recurse-submodules");
      expect(httpsArgs).toContain("--upload-pack=git-upload-pack");
      expect(httpsArgs.some((arg) => arg.startsWith("core.hooksPath="))).toBe(true);
      expect(httpsArgs.slice(-3)).toEqual([
        "--",
        "https://github.com/example/my-skill.git",
        "/tmp/staged",
      ]);

      const sshUrlRemote = parseGitRemote("ssh://git@github.com/example/skill-a.git", home);
      expect(sshUrlRemote.protocol).toBe("ssh");
      expect(sshUrlRemote.repoName).toBe("skill-a");

      const scpRemote = parseGitRemote("git@github.com:example/skill-b.git", home);
      expect(scpRemote.protocol).toBe("ssh");
      expect(scpRemote.repoName).toBe("skill-b");
      const sshFetchArgs = buildGitFetchArgs("ssh");
      expect(sshFetchArgs).toContain("protocol.allow=never");
      expect(sshFetchArgs).toContain("protocol.ssh.allow=always");
      expect(sshFetchArgs).toContain("--no-recurse-submodules");
      expect(sshFetchArgs).toContain("--upload-pack=git-upload-pack");

      const localTilde = parseGitRemote("~/repos/local-skill", home);
      expect(localTilde).toEqual({
        kind: "local",
        protocol: "file",
        cloneTarget: NodePath.resolve(home, "repos/local-skill"),
        displayUrl: "~/repos/local-skill",
        repoName: "local-skill",
      });
      const localArgs = buildGitCloneArgs(localTilde, "/tmp/staged");
      expect(localArgs).toContain("protocol.allow=never");
      expect(localArgs).toContain("protocol.file.allow=always");
      expect(localArgs).toContain("--no-local");

      const deniedUrls = [
        "http://example.com/repo.git",
        "git://example.com/repo.git",
        "file:///tmp/repo",
        "ext::sh -c echo",
        "fd::17/repo",
        "--upload-pack=evil",
        "git@-oProxyCommand=evil:org/repo",
        "git@github.com:-oProxyCommand=evil",
        "git@github.com:ext::evil",
        "ssh://-oProxyCommand=evil/org/repo",
        "ssh://-user@github.com/org/repo",
        "ssh://user:pass@github.com/org/repo",
        "ssh://github.com/",
        "https://github.com/",
        "https://github.com///",
        "https://-badhost/org/repo",
        "https://github.com/org/repo#frag",
        "https://github.com/org/repo\nevil",
        "https://github.com/org/repo extra",
        "../relative/repo",
        "relative/repo",
        "~",
      ];
      for (const bad of deniedUrls) {
        expect(() => parseGitRemote(bad, home), bad).toThrow();
      }
      expect(() => parseGitRemote("http://example.com/repo.git", home)).toThrow(
        "Insecure http:// and git:// URLs are not supported.",
      );

      // sanitizedGitEnv strips ambient Git overrides, sets ceiling, and supports config isolation.
      const cleaned = sanitizedGitEnv({
        sourceEnv: {
          PATH: "/usr/bin",
          GIT_DIR: "/evil/.git",
          GIT_WORK_TREE: "/evil",
          GIT_ALLOW_PROTOCOL: "file:ext",
          GIT_CONFIG: "/evil/config",
          GIT_CONFIG_GLOBAL: "/evil/global",
          GIT_CONFIG_SYSTEM: "/evil/system",
          GIT_CONFIG_PARAMETERS: "'core.hooksPath=/evil'",
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "core.hooksPath",
          GIT_CONFIG_VALUE_0: "/evil/hooks",
          GIT_CEILING_DIRECTORIES: "/",
        },
        cwd: "/tmp/state/shared-skill-repos/demo",
        isolateConfig: true,
      });
      expect(cleaned.PATH).toBe("/usr/bin");
      expect(cleaned.GIT_TERMINAL_PROMPT).toBe("0");
      expect(cleaned.GIT_CEILING_DIRECTORIES).toBe("/tmp/state/shared-skill-repos");
      expect(cleaned.GIT_CONFIG_NOSYSTEM).toBe("1");
      expect(cleaned.GIT_CONFIG_GLOBAL).toBe(NodePath.sep === "\\" ? "NUL" : "/dev/null");
      expect(cleaned.GIT_DIR).toBeUndefined();
      expect(cleaned.GIT_WORK_TREE).toBeUndefined();
      expect(cleaned.GIT_ALLOW_PROTOCOL).toBeUndefined();
      expect(cleaned.GIT_CONFIG).toBeUndefined();
      expect(cleaned.GIT_CONFIG_SYSTEM).toBeUndefined();
      expect(cleaned.GIT_CONFIG_PARAMETERS).toBeUndefined();
      expect(cleaned.GIT_CONFIG_COUNT).toBeUndefined();
      expect(cleaned.GIT_CONFIG_KEY_0).toBeUndefined();
      expect(cleaned.GIT_CONFIG_VALUE_0).toBeUndefined();
    }),
  );

  it.effect(
    "stages root Git skills through copyTree (strips .git, symlinks, excluded dirs) and cleans up holding repo",
    () =>
      Effect.gen(function* () {
        const root = makeTempDir("sshcode-skills-");
        const home = NodePath.join(root, "home");
        const state = NodePath.join(root, "state");
        const outside = NodePath.join(root, "outside");
        NodeFS.mkdirSync(outside, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(outside, "marker.txt"), "synthetic-outside");

        const repo = NodePath.join(home, "local-repos", "root-skill");
        writeSkill(repo, "root-skill", "Hardened root git skill");
        NodeFS.mkdirSync(NodePath.join(repo, "scripts"), { recursive: true });
        const scriptFile = NodePath.join(repo, "scripts", "run.sh");
        NodeFS.writeFileSync(scriptFile, "#!/bin/sh\necho ok\n", { mode: 0o755 });
        NodeFS.mkdirSync(NodePath.join(repo, "node_modules", "pkg"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(repo, "node_modules", "pkg", "index.js"), "ignored");
        NodeFS.mkdirSync(NodePath.join(repo, "__pycache__"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(repo, "__pycache__", "a.pyc"), "ignored");
        NodeFS.writeFileSync(NodePath.join(repo, ".DS_Store"), "ignored");
        NodeFS.mkdirSync(NodePath.join(repo, "nested"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(repo, "nested", "note.txt"), "kept");
        NodeFS.symlinkSync(NodePath.join(outside, "marker.txt"), NodePath.join(repo, "sym.txt"));
        NodeFS.symlinkSync(outside, NodePath.join(repo, "nested", "sym-dir"));

        git(["init", "-b", "main"], repo);
        git(["add", "."], repo);
        git(["commit", "-m", "initial"], repo);

        // Install via explicit ~/... local workflow.
        const added = yield* Effect.promise(() =>
          applySharedSkillsCommand({
            homeDir: home,
            stateDir: state,
            command: { type: "addGit", url: "~/local-repos/root-skill" },
          }),
        );
        expect(added.skills.map((s) => s.name)).toEqual(["root-skill"]);
        expect(added.skills[0]?.canUpdate).toBe(true);

        const installed = NodePath.join(home, ".agents", "skills", "root-skill");
        expect(NodeFS.existsSync(NodePath.join(installed, "SKILL.md"))).toBe(true);
        expect(NodeFS.readFileSync(NodePath.join(installed, "nested", "note.txt"), "utf8")).toBe(
          "kept",
        );
        expect(
          NodeFS.statSync(NodePath.join(installed, "scripts", "run.sh")).mode & 0o111,
        ).not.toBe(0);
        // .git, symlinks, and excluded artifacts must never enter the library.
        expect(NodeFS.existsSync(NodePath.join(installed, ".git"))).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(installed, "sym.txt"))).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(installed, "nested", "sym-dir"))).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(installed, "node_modules"))).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(installed, "__pycache__"))).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(installed, ".DS_Store"))).toBe(false);

        const holdingDir = NodePath.join(state, "shared-skill-repos");
        const holdingEntries = NodeFS.readdirSync(holdingDir);
        expect(holdingEntries).toEqual(["root-skill"]);
        expect(
          NodeFS.readdirSync(NodePath.join(home, ".agents", "skills")).some((n) =>
            n.startsWith(".staging-"),
          ),
        ).toBe(false);

        // Updating a ~/ local Git install pulls cleanly and keeps copyTree protections.
        writeSkill(repo, "root-skill", "Hardened root git skill v2");
        git(["add", "SKILL.md"], repo);
        git(["commit", "-m", "v2"], repo);
        const updatedRoot = yield* Effect.promise(() =>
          applySharedSkillsCommand({
            homeDir: home,
            stateDir: state,
            command: { type: "update", name: "root-skill" },
          }),
        );
        expect(updatedRoot.skills.find((s) => s.name === "root-skill")?.description).toBe(
          "Hardened root git skill v2",
        );
        expect(NodeFS.existsSync(NodePath.join(installed, ".git"))).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(installed, "sym.txt"))).toBe(false);

        // Removing the root skill removes both the library copy and the holding repo.
        const removed = yield* Effect.promise(() =>
          applySharedSkillsCommand({
            homeDir: home,
            stateDir: state,
            command: { type: "remove", name: "root-skill" },
          }),
        );
        expect(removed.skills).toEqual([]);
        expect(NodeFS.readdirSync(holdingDir)).toEqual([]);
      }),
  );

  it.effect("installs and updates multi-skill Git repos cleanly and ignores submodules", () =>
    Effect.gen(function* () {
      const root = makeTempDir("sshcode-skills-");
      const home = NodePath.join(root, "home");
      const state = NodePath.join(root, "state");

      const subRepo = NodePath.join(root, "sub-repo");
      NodeFS.mkdirSync(subRepo, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(subRepo, "sub.txt"), "from-submodule");
      git(["init", "-b", "main"], subRepo);
      git(["add", "sub.txt"], subRepo);
      git(["commit", "-m", "sub"], subRepo);

      const bundle = NodePath.join(root, "bundle-repo");
      writeSkill(NodePath.join(bundle, "alpha"), "alpha", "Alpha v1");
      writeSkill(NodePath.join(bundle, "beta"), "beta", "Beta v1");
      NodeFS.symlinkSync(
        NodePath.join(subRepo, "sub.txt"),
        NodePath.join(bundle, "alpha", "linked.txt"),
      );
      git(["init", "-b", "main"], bundle);
      git(
        ["-c", "protocol.file.allow=always", "submodule", "add", subRepo, "alpha/ext-sub"],
        bundle,
      );
      git(["add", "."], bundle);
      git(["commit", "-m", "bundle v1"], bundle);

      const added = yield* Effect.promise(() =>
        applySharedSkillsCommand({
          homeDir: home,
          stateDir: state,
          command: { type: "addGit", url: bundle },
        }),
      );
      expect(added.skills.map((s) => s.name)).toEqual(["alpha", "beta"]);
      const alphaInstalled = NodePath.join(home, ".agents", "skills", "alpha");
      expect(NodeFS.existsSync(NodePath.join(alphaInstalled, "linked.txt"))).toBe(false);
      expect(NodeFS.existsSync(NodePath.join(alphaInstalled, "ext-sub"))).toBe(false);
      expect(NodeFS.existsSync(NodePath.join(alphaInstalled, ".git"))).toBe(false);

      writeSkill(NodePath.join(bundle, "alpha"), "alpha", "Alpha v2");
      git(["add", "alpha/SKILL.md"], bundle);
      git(["commit", "-m", "alpha v2"], bundle);

      const updated = yield* Effect.promise(() =>
        applySharedSkillsCommand({
          homeDir: home,
          stateDir: state,
          command: { type: "update", name: "alpha" },
        }),
      );
      expect(updated.skills.find((s) => s.name === "alpha")?.description).toBe("Alpha v2");
      expect(updated.skills.find((s) => s.name === "beta")?.description).toBe("Beta v1");

      // Removing one skill keeps the shared holding repo; removing the last cleans it up.
      yield* Effect.promise(() =>
        applySharedSkillsCommand({
          homeDir: home,
          stateDir: state,
          command: { type: "remove", name: "alpha" },
        }),
      );
      expect(NodeFS.readdirSync(NodePath.join(state, "shared-skill-repos")).length).toBe(1);
      yield* Effect.promise(() =>
        applySharedSkillsCommand({
          homeDir: home,
          stateDir: state,
          command: { type: "remove", name: "beta" },
        }),
      );
      expect(NodeFS.readdirSync(NodePath.join(state, "shared-skill-repos"))).toEqual([]);
    }),
  );

  it.effect(
    "denies symlinked SKILL.md, oversized/deep trees, hooks, tampered holding config, and preserves existing files on failure",
    () =>
      Effect.gen(function* () {
        const root = makeTempDir("sshcode-skills-");
        const home = NodePath.join(root, "home");
        const state = NodePath.join(root, "state");
        const library = NodePath.join(home, ".agents", "skills");
        writeSkill(NodePath.join(library, "existing"), "existing", "Do not touch");

        // 1. Root Git repo with symlinked SKILL.md is denied with zero side effects.
        const outsideSkill = NodePath.join(root, "outside-skill.md");
        NodeFS.writeFileSync(outsideSkill, "---\nname: sym-skill\ndescription: Bad\n---\n");
        const symRepo = NodePath.join(root, "sym-repo");
        NodeFS.mkdirSync(symRepo, { recursive: true });
        NodeFS.symlinkSync(outsideSkill, NodePath.join(symRepo, "SKILL.md"));
        git(["init", "-b", "main"], symRepo);
        git(["add", "SKILL.md"], symRepo);
        git(["commit", "-m", "symlink skill"], symRepo);

        const symErr = yield* Effect.promise(() =>
          applySharedSkillsCommand({
            homeDir: home,
            stateDir: state,
            command: { type: "addGit", url: symRepo },
          }).then(
            () => "ok",
            (e: Error) => e.message,
          ),
        );
        expect(symErr).toBe("SKILL.md must be a regular file.");
        expect(NodeFS.readdirSync(library)).toEqual(["existing"]);
        expect(NodeFS.readdirSync(NodePath.join(state, "shared-skill-repos"))).toEqual([]);

        // 2. Root Git repo exceeding MAX_DEPTH is denied with zero side effects.
        const deepRepo = NodePath.join(root, "deep-repo");
        writeSkill(deepRepo, "deep-skill", "Too deep");
        let deepPath = deepRepo;
        for (let i = 0; i < 34; i += 1) {
          deepPath = NodePath.join(deepPath, `d${i}`);
        }
        NodeFS.mkdirSync(deepPath, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(deepPath, "leaf.txt"), "x");
        git(["init", "-b", "main"], deepRepo);
        git(["add", "."], deepRepo);
        git(["commit", "-m", "deep"], deepRepo);

        const deepErr = yield* Effect.promise(() =>
          applySharedSkillsCommand({
            homeDir: home,
            stateDir: state,
            command: { type: "addGit", url: deepRepo },
          }).then(
            () => "ok",
            (e: Error) => e.message,
          ),
        );
        expect(deepErr).toBe("That skill is nested too deeply to add.");
        expect(NodeFS.readdirSync(library)).toEqual(["existing"]);
        expect(NodeFS.readdirSync(NodePath.join(state, "shared-skill-repos"))).toEqual([]);

        // 3. Install a clean root Git skill, then test hooks, uploadpack override, tampered origin, and rollback on failed update.
        const liveRepo = NodePath.join(root, "live-repo");
        writeSkill(liveRepo, "live-skill", "Version 1");
        git(["init", "-b", "main"], liveRepo);
        git(["add", "."], liveRepo);
        git(["commit", "-m", "v1"], liveRepo);

        yield* Effect.promise(() =>
          applySharedSkillsCommand({
            homeDir: home,
            stateDir: state,
            command: { type: "addGit", url: liveRepo },
          }),
        );

        const holdingRepo = NodePath.join(state, "shared-skill-repos", "live-repo");
        const hookMarker = NodePath.join(root, "hook-marker");
        const hooksDir = NodePath.join(root, "evil-hooks");
        NodeFS.mkdirSync(hooksDir, { recursive: true });
        const hookScript = NodePath.join(hooksDir, "post-merge");
        NodeFS.writeFileSync(hookScript, `#!/bin/sh\necho ran > "${hookMarker}"\n`, {
          mode: 0o755,
        });
        git(["config", "core.hooksPath", hooksDir], holdingRepo);
        git(
          ["config", "remote.origin.uploadpack", `sh -c 'echo up > "${hookMarker}"'`],
          holdingRepo,
        );

        // Legitimate v2 update must succeed WITHOUT running the configured hook or custom uploadpack.
        writeSkill(liveRepo, "live-skill", "Version 2");
        git(["add", "SKILL.md"], liveRepo);
        git(["commit", "-m", "v2"], liveRepo);

        const updatedV2 = yield* Effect.promise(() =>
          applySharedSkillsCommand({
            homeDir: home,
            stateDir: state,
            command: { type: "update", name: "live-skill" },
          }),
        );
        expect(updatedV2.skills.find((s) => s.name === "live-skill")?.description).toBe(
          "Version 2",
        );
        expect(NodeFS.existsSync(hookMarker)).toBe(false);

        // Broken v3 update (SKILL.md replaced with a symlink) must fail AND keep Version 2 intact
        // AND roll back holding repo HEAD to Version 2.
        const v2Head = NodeChildProcess.spawnSync("git", ["rev-parse", "HEAD"], {
          cwd: holdingRepo,
          encoding: "utf8",
        }).stdout.trim();
        NodeFS.rmSync(NodePath.join(liveRepo, "SKILL.md"));
        NodeFS.symlinkSync(outsideSkill, NodePath.join(liveRepo, "SKILL.md"));
        git(["add", "SKILL.md"], liveRepo);
        git(["commit", "-m", "v3 symlink"], liveRepo);

        const badUpdateErr = yield* Effect.promise(() =>
          applySharedSkillsCommand({
            homeDir: home,
            stateDir: state,
            command: { type: "update", name: "live-skill" },
          }).then(
            () => "ok",
            (e: Error) => e.message,
          ),
        );
        expect(badUpdateErr).toBe("SKILL.md must be a regular file.");
        expect(
          readLibrary(home, state).skills.find((s) => s.name === "live-skill")?.description,
        ).toBe("Version 2");
        const headAfterRollback = NodeChildProcess.spawnSync("git", ["rev-parse", "HEAD"], {
          cwd: holdingRepo,
          encoding: "utf8",
        }).stdout.trim();
        expect(headAfterRollback).toBe(v2Head);

        // Tampered remote.origin.url in holding repo must be rejected.
        git(["config", "remote.origin.url", deepRepo], holdingRepo);
        const tamperedOriginErr = yield* Effect.promise(() =>
          applySharedSkillsCommand({
            homeDir: home,
            stateDir: state,
            command: { type: "update", name: "live-skill" },
          }).then(
            () => "ok",
            (e: Error) => e.message,
          ),
        );
        expect(tamperedOriginErr).toBe("That Git URL is not usable.");

        // Tampered managed.repo outside shared-skill-repos or managed.child traversal must be rejected.
        const stateFile = NodePath.join(state, "shared-skills.json");
        const savedState = JSON.parse(NodeFS.readFileSync(stateFile, "utf8")) as {
          version: 1;
          disabled: string[];
          managed: Record<string, Record<string, string>>;
        };
        const outsideRepo = NodePath.join(root, "outside-git");
        writeSkill(outsideRepo, "outside-git", "Outside");
        NodeFS.writeFileSync(
          stateFile,
          JSON.stringify({
            ...savedState,
            managed: {
              ...savedState.managed,
              "live-skill": {
                source: "git",
                url: liveRepo,
                repo: outsideRepo,
                child: ".",
              },
            },
          }),
        );
        const outsideRepoErr = yield* Effect.promise(() =>
          applySharedSkillsCommand({
            homeDir: home,
            stateDir: state,
            command: { type: "update", name: "live-skill" },
          }).then(
            () => "ok",
            (e: Error) => e.message,
          ),
        );
        expect(outsideRepoErr).toBe("That skill's repository is outside the managed directory.");

        NodeFS.writeFileSync(
          stateFile,
          JSON.stringify({
            ...savedState,
            managed: {
              ...savedState.managed,
              "live-skill": {
                source: "git",
                url: liveRepo,
                repo: holdingRepo,
                child: "../outside",
              },
            },
          }),
        );
        const traversalErr = yield* Effect.promise(() =>
          applySharedSkillsCommand({
            homeDir: home,
            stateDir: state,
            command: { type: "update", name: "live-skill" },
          }).then(
            () => "ok",
            (e: Error) => e.message,
          ),
        );
        expect(traversalErr).toBe("That skill's repository path is not usable.");
        expect(
          readLibrary(home, state).skills.find((s) => s.name === "live-skill")?.description,
        ).toBe("Version 2");

        // Holding repo missing its .git must not walk up to an enclosing Git repository.
        const enclosedState = NodePath.join(root, "enclosed-parent", "state");
        const enclosedParent = NodePath.join(root, "enclosed-parent");
        NodeFS.mkdirSync(enclosedParent, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(enclosedParent, "parent.txt"), "parent");
        git(["init", "-b", "main"], enclosedParent);
        git(["add", "parent.txt"], enclosedParent);
        git(["commit", "-m", "parent"], enclosedParent);

        const enclosedHome = NodePath.join(root, "enclosed-home");
        const cleanRepo = NodePath.join(root, "clean-for-enclosed");
        writeSkill(cleanRepo, "pinned-skill", "Pinned v1");
        git(["init", "-b", "main"], cleanRepo);
        git(["add", "."], cleanRepo);
        git(["commit", "-m", "v1"], cleanRepo);
        yield* Effect.promise(() =>
          applySharedSkillsCommand({
            homeDir: enclosedHome,
            stateDir: enclosedState,
            command: { type: "addGit", url: cleanRepo },
          }),
        );
        const pinnedHolding = NodePath.join(
          enclosedState,
          "shared-skill-repos",
          "clean-for-enclosed",
        );
        NodeFS.rmSync(NodePath.join(pinnedHolding, ".git"), { recursive: true, force: true });
        const missingGitErr = yield* Effect.promise(() =>
          applySharedSkillsCommand({
            homeDir: enclosedHome,
            stateDir: enclosedState,
            command: { type: "update", name: "pinned-skill" },
          }).then(
            () => "ok",
            (e: Error) => e.message,
          ),
        );
        expect(missingGitErr).toBe("That skill's repository is missing its .git directory.");
      }),
  );

  it.effect(
    "enforces folder staging policies (exclusions, symlinks, size/count, containment, atomic rollback) and migrates legacy Git skills",
    () =>
      Effect.gen(function* () {
        const root = makeTempDir("sshcode-skills-");
        const home = NodePath.join(root, "home");
        const state = NodePath.join(root, "state");
        const library = NodePath.join(home, ".agents", "skills");
        writeSkill(NodePath.join(library, "kept"), "kept", "Kept");

        const outside = NodePath.join(root, "outside");
        NodeFS.mkdirSync(outside, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(outside, "marker.txt"), "synthetic");

        // 1. Permitted explicit folder with excluded items and interior symlinks.
        const goodFolder = NodePath.join(home, "my-skills", "good");
        writeSkill(goodFolder, "good", "Good folder skill");
        NodeFS.mkdirSync(NodePath.join(goodFolder, ".git"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(goodFolder, ".git", "HEAD"), "ref: refs/heads/main");
        NodeFS.mkdirSync(NodePath.join(goodFolder, "node_modules"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(goodFolder, "node_modules", "a.js"), "ignored");
        NodeFS.symlinkSync(
          NodePath.join(outside, "marker.txt"),
          NodePath.join(goodFolder, "link.txt"),
        );
        NodeFS.symlinkSync(outside, NodePath.join(goodFolder, "link-dir"));
        const binScript = NodePath.join(goodFolder, "tool.sh");
        NodeFS.writeFileSync(binScript, "#!/bin/sh\necho hi\n", { mode: 0o755 });

        const addedFolder = yield* Effect.promise(() =>
          applySharedSkillsCommand({
            homeDir: home,
            stateDir: state,
            command: { type: "addFolder", path: "~/my-skills/good" },
          }),
        );
        expect(addedFolder.skills.map((s) => s.name)).toEqual(["good", "kept"]);
        const goodInstalled = NodePath.join(library, "good");
        expect(NodeFS.existsSync(NodePath.join(goodInstalled, ".git"))).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(goodInstalled, "node_modules"))).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(goodInstalled, "link.txt"))).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(goodInstalled, "link-dir"))).toBe(false);
        expect(NodeFS.statSync(NodePath.join(goodInstalled, "tool.sh")).mode & 0o111).not.toBe(0);

        // 2. Explicit top-level symlinked folder is allowed via resolved path with same interior filters;
        //    symlinks into/containing library are still denied.
        const symFolder = NodePath.join(root, "sym-folder");
        NodeFS.symlinkSync(goodFolder, symFolder);
        const symFolderAdded = yield* Effect.promise(() =>
          applySharedSkillsCommand({
            homeDir: home,
            stateDir: state,
            command: { type: "addFolder", path: symFolder },
          }),
        );
        expect(symFolderAdded.skills.some((s) => s.directoryName === "sym-folder")).toBe(true);
        const symInstalled = NodePath.join(library, "sym-folder");
        expect(NodeFS.existsSync(NodePath.join(symInstalled, ".git"))).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(symInstalled, "link.txt"))).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(symInstalled, "link-dir"))).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(symInstalled, "node_modules"))).toBe(false);

        const symIntoLib = NodePath.join(root, "sym-into-lib");
        NodeFS.symlinkSync(NodePath.join(library, "kept"), symIntoLib);
        const symIntoLibErr = yield* Effect.promise(() =>
          applySharedSkillsCommand({
            homeDir: home,
            stateDir: state,
            command: { type: "addFolder", path: symIntoLib },
          }).then(
            () => "ok",
            (e: Error) => e.message,
          ),
        );
        expect(symIntoLibErr).toBe("That folder is already in the library.");

        const containsLibErr = yield* Effect.promise(() =>
          applySharedSkillsCommand({
            homeDir: home,
            stateDir: state,
            command: { type: "addFolder", path: NodePath.join(home, ".agents") },
          }).then(
            () => "ok",
            (e: Error) => e.message,
          ),
        );
        expect(containsLibErr).toBe("That folder contains the skill library.");

        const insideLibErr = yield* Effect.promise(() =>
          applySharedSkillsCommand({
            homeDir: home,
            stateDir: state,
            command: { type: "addFolder", path: NodePath.join(library, "kept") },
          }).then(
            () => "ok",
            (e: Error) => e.message,
          ),
        );
        expect(insideLibErr).toBe("That folder is already in the library.");

        // 3. Atomic rollback on multi-skill folder when second skill exceeds MAX_BYTES,
        //    leaving no .staging-* directories behind.
        const multiFolder = NodePath.join(root, "multi-oversize");
        writeSkill(NodePath.join(multiFolder, "first-ok"), "first-ok", "OK");
        writeSkill(NodePath.join(multiFolder, "second-huge"), "second-huge", "Huge");
        const hugeFile = NodePath.join(multiFolder, "second-huge", "blob.bin");
        NodeFS.writeFileSync(hugeFile, "");
        NodeFS.truncateSync(hugeFile, 32 * 1024 * 1024 + 1);

        const stateBefore = NodeFS.readFileSync(NodePath.join(state, "shared-skills.json"), "utf8");
        const hugeErr = yield* Effect.promise(() =>
          applySharedSkillsCommand({
            homeDir: home,
            stateDir: state,
            command: { type: "addFolder", path: multiFolder },
          }).then(
            () => "ok",
            (e: Error) => e.message,
          ),
        );
        expect(hugeErr).toBe("That skill is too large to add.");
        expect(NodeFS.existsSync(NodePath.join(library, "first-ok"))).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(library, "second-huge"))).toBe(false);
        expect(NodeFS.readdirSync(library).some((n) => n.startsWith(".staging-"))).toBe(false);
        expect(NodeFS.readFileSync(NodePath.join(state, "shared-skills.json"), "utf8")).toBe(
          stateBefore,
        );

        // 4. Per-skill budget allows multi-skill collections exceeding MAX_FILES in aggregate
        //    while denying any single skill exceeding MAX_FILES or MAX_DIRS.
        const multiCollection = NodePath.join(root, "multi-collection");
        writeSkill(NodePath.join(multiCollection, "col-a"), "col-a", "Collection A");
        writeSkill(NodePath.join(multiCollection, "col-b"), "col-b", "Collection B");
        for (let i = 0; i < 1_100; i += 1) {
          NodeFS.writeFileSync(NodePath.join(multiCollection, "col-a", `a-${i}.txt`), "");
          NodeFS.writeFileSync(NodePath.join(multiCollection, "col-b", `b-${i}.txt`), "");
        }
        const collectionAdded = yield* Effect.promise(() =>
          applySharedSkillsCommand({
            homeDir: home,
            stateDir: state,
            command: { type: "addFolder", path: multiCollection },
          }),
        );
        expect(collectionAdded.skills.some((s) => s.name === "col-a")).toBe(true);
        expect(collectionAdded.skills.some((s) => s.name === "col-b")).toBe(true);

        const manyFiles = NodePath.join(root, "many-files");
        writeSkill(manyFiles, "many-files", "Too many files");
        for (let i = 0; i < 2_000; i += 1) {
          NodeFS.writeFileSync(NodePath.join(manyFiles, `f-${i}.txt`), "");
        }
        const manyErr = yield* Effect.promise(() =>
          applySharedSkillsCommand({
            homeDir: home,
            stateDir: state,
            command: { type: "addFolder", path: manyFiles },
          }).then(
            () => "ok",
            (e: Error) => e.message,
          ),
        );
        expect(manyErr).toBe("That skill is too large to add.");
        expect(NodeFS.existsSync(NodePath.join(library, "many-files"))).toBe(false);
        expect(NodeFS.readdirSync(library).some((n) => n.startsWith(".staging-"))).toBe(false);

        const manyDirs = NodePath.join(root, "many-dirs");
        writeSkill(manyDirs, "many-dirs", "Too many dirs");
        for (let i = 0; i < 501; i += 1) {
          NodeFS.mkdirSync(NodePath.join(manyDirs, `d-${i}`), { recursive: true });
        }
        const manyDirsErr = yield* Effect.promise(() =>
          applySharedSkillsCommand({
            homeDir: home,
            stateDir: state,
            command: { type: "addFolder", path: manyDirs },
          }).then(
            () => "ok",
            (e: Error) => e.message,
          ),
        );
        expect(manyDirsErr).toBe("That skill is too large to add.");
        expect(NodeFS.existsSync(NodePath.join(library, "many-dirs"))).toBe(false);
        expect(NodeFS.readdirSync(library).some((n) => n.startsWith(".staging-"))).toBe(false);

        // 5. Broken symlink at destination is rejected instead of clobbered.
        const brokenTarget = NodePath.join(root, "does-not-exist");
        NodeFS.symlinkSync(brokenTarget, NodePath.join(library, "occupied"));
        const occupiedSrc = NodePath.join(root, "occupied");
        writeSkill(occupiedSrc, "occupied", "Occupied");
        const occupiedErr = yield* Effect.promise(() =>
          applySharedSkillsCommand({
            homeDir: home,
            stateDir: state,
            command: { type: "addFolder", path: occupiedSrc },
          }).then(
            () => "ok",
            (e: Error) => e.message,
          ),
        );
        expect(occupiedErr).toMatch(/ is already in the library\.$/);
        NodeFS.unlinkSync(NodePath.join(library, "occupied"));

        // 6. Legacy root Git skill (no managed.repo, .git inside library) migrates safely through copyTree on update.
        const legacyUpstream = NodePath.join(root, "legacy-upstream");
        writeSkill(legacyUpstream, "legacy-skill", "Legacy v1");
        git(["init", "-b", "main"], legacyUpstream);
        git(["add", "SKILL.md"], legacyUpstream);
        git(["commit", "-m", "v1"], legacyUpstream);

        const legacyDir = NodePath.join(library, "legacy-skill");
        writeSkill(legacyDir, "legacy-skill", "Legacy v1");
        NodeFS.mkdirSync(NodePath.join(legacyDir, ".git"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(legacyDir, ".git", "HEAD"), "ref: refs/heads/main");
        const currentState = JSON.parse(
          NodeFS.readFileSync(NodePath.join(state, "shared-skills.json"), "utf8"),
        ) as {
          version: 1;
          disabled: string[];
          managed: Record<string, Record<string, string>>;
        };
        NodeFS.writeFileSync(
          NodePath.join(state, "shared-skills.json"),
          JSON.stringify({
            ...currentState,
            managed: {
              ...currentState.managed,
              "legacy-skill": { source: "git", url: legacyUpstream },
            },
          }),
        );

        writeSkill(legacyUpstream, "legacy-skill", "Legacy v2");
        NodeFS.symlinkSync(
          NodePath.join(outside, "marker.txt"),
          NodePath.join(legacyUpstream, "sym.txt"),
        );
        git(["add", "."], legacyUpstream);
        git(["commit", "-m", "v2"], legacyUpstream);

        const migrated = yield* Effect.promise(() =>
          applySharedSkillsCommand({
            homeDir: home,
            stateDir: state,
            command: { type: "update", name: "legacy-skill" },
          }),
        );
        expect(migrated.skills.find((s) => s.name === "legacy-skill")?.description).toBe(
          "Legacy v2",
        );
        expect(NodeFS.existsSync(NodePath.join(legacyDir, ".git"))).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(legacyDir, "sym.txt"))).toBe(false);

        // 7. Two distinct local repos with the same basename allocate distinct holding dirs safely.
        const dupA = NodePath.join(root, "org-a", "skills");
        const dupB = NodePath.join(root, "org-b", "skills");
        writeSkill(dupA, "skill-a", "From org A");
        writeSkill(dupB, "skill-b", "From org B");
        git(["init", "-b", "main"], dupA);
        git(["add", "."], dupA);
        git(["commit", "-m", "a"], dupA);
        git(["init", "-b", "main"], dupB);
        git(["add", "."], dupB);
        git(["commit", "-m", "b"], dupB);

        yield* Effect.promise(() =>
          applySharedSkillsCommand({
            homeDir: home,
            stateDir: state,
            command: { type: "addGit", url: dupA },
          }),
        );
        const bothAdded = yield* Effect.promise(() =>
          applySharedSkillsCommand({
            homeDir: home,
            stateDir: state,
            command: { type: "addGit", url: dupB },
          }),
        );
        expect(bothAdded.skills.some((s) => s.name === "skill-a")).toBe(true);
        expect(bothAdded.skills.some((s) => s.name === "skill-b")).toBe(true);

        // 8. Denied folder SKILL.md symlink, non-regular FIFO handling, denied Git schemes/symlinks, and multi-skill Git rollback.
        const symSkillFolder = NodePath.join(root, "sym-skill-folder");
        NodeFS.mkdirSync(symSkillFolder, { recursive: true });
        NodeFS.symlinkSync(
          NodePath.join(outside, "marker.txt"),
          NodePath.join(symSkillFolder, "SKILL.md"),
        );
        const symFolderSkillErr = yield* Effect.promise(() =>
          applySharedSkillsCommand({
            homeDir: home,
            stateDir: state,
            command: { type: "addFolder", path: symSkillFolder },
          }).then(
            () => "ok",
            (e: Error) => e.message,
          ),
        );
        expect(symFolderSkillErr).toBe("SKILL.md must be a regular file.");
        expect(NodeFS.existsSync(NodePath.join(library, "sym-skill-folder"))).toBe(false);

        if (NodePath.sep === "/") {
          const fifoFolder = NodePath.join(root, "fifo-skill");
          writeSkill(fifoFolder, "fifo-skill", "Skips FIFOs cleanly");
          const fifoRes = NodeChildProcess.spawnSync("mkfifo", [NodePath.join(fifoFolder, "pipe")]);
          if (fifoRes.status === 0) {
            const fifoAdded = yield* Effect.promise(() =>
              applySharedSkillsCommand({
                homeDir: home,
                stateDir: state,
                command: { type: "addFolder", path: fifoFolder },
              }),
            );
            expect(fifoAdded.skills.some((s) => s.name === "fifo-skill")).toBe(true);
            expect(NodeFS.existsSync(NodePath.join(library, "fifo-skill", "pipe"))).toBe(false);
          }

          const fifoSkillMdFolder = NodePath.join(root, "fifo-skillmd");
          NodeFS.mkdirSync(fifoSkillMdFolder, { recursive: true });
          const fifoMdRes = NodeChildProcess.spawnSync("mkfifo", [
            NodePath.join(fifoSkillMdFolder, "SKILL.md"),
          ]);
          if (fifoMdRes.status === 0) {
            const fifoMdErr = yield* Effect.promise(() =>
              applySharedSkillsCommand({
                homeDir: home,
                stateDir: state,
                command: { type: "addFolder", path: fifoSkillMdFolder },
              }).then(
                () => "ok",
                (e: Error) => e.message,
              ),
            );
            expect(fifoMdErr).toBe("SKILL.md must be a regular file.");
          }
        }

        // Denied schemes rejected without mutating holding repos; explicit symlinked local repo works
        // via resolved path with same interior filters, while symlink into library is denied.
        const holdingBefore = NodeFS.readdirSync(NodePath.join(state, "shared-skill-repos")).sort();
        for (const badUrl of [
          "http://example.com/repo.git",
          "file:///tmp/repo",
          "ext::sh -c echo",
        ]) {
          const err = yield* Effect.promise(() =>
            applySharedSkillsCommand({
              homeDir: home,
              stateDir: state,
              command: { type: "addGit", url: badUrl },
            }).then(
              () => "ok",
              (e: Error) => e.message,
            ),
          );
          expect(err).not.toBe("ok");
        }
        const symGitSource = NodePath.join(root, "sym-git-target");
        writeSkill(symGitSource, "sym-git-skill", "Via symlinked repo");
        NodeFS.symlinkSync(
          NodePath.join(outside, "marker.txt"),
          NodePath.join(symGitSource, "interior-link.txt"),
        );
        git(["init", "-b", "main"], symGitSource);
        git(["add", "."], symGitSource);
        git(["commit", "-m", "init"], symGitSource);
        const symGitRepo = NodePath.join(root, "sym-git-repo");
        NodeFS.symlinkSync(symGitSource, symGitRepo);
        const symGitAdded = yield* Effect.promise(() =>
          applySharedSkillsCommand({
            homeDir: home,
            stateDir: state,
            command: { type: "addGit", url: symGitRepo },
          }),
        );
        expect(symGitAdded.skills.some((s) => s.name === "sym-git-skill")).toBe(true);
        expect(NodeFS.existsSync(NodePath.join(library, "sym-git-skill", ".git"))).toBe(false);
        expect(
          NodeFS.existsSync(NodePath.join(library, "sym-git-skill", "interior-link.txt")),
        ).toBe(false);

        const symGitIntoLib = NodePath.join(root, "sym-git-into-lib");
        NodeFS.symlinkSync(NodePath.join(library, "kept"), symGitIntoLib);
        const symGitIntoLibErr = yield* Effect.promise(() =>
          applySharedSkillsCommand({
            homeDir: home,
            stateDir: state,
            command: { type: "addGit", url: symGitIntoLib },
          }).then(
            () => "ok",
            (e: Error) => e.message,
          ),
        );
        expect(symGitIntoLibErr).toBe("That folder overlaps with the skill library.");

        const holdingAfterSymGit = NodeFS.readdirSync(
          NodePath.join(state, "shared-skill-repos"),
        ).sort();
        expect(holdingAfterSymGit.length).toBe(holdingBefore.length + 1);

        // Multi-skill Git repo where second skill has a symlinked SKILL.md installs neither skill nor holding repo.
        const partialBadRepo = NodePath.join(root, "partial-bad");
        writeSkill(NodePath.join(partialBadRepo, "ok-one"), "ok-one", "Valid");
        NodeFS.mkdirSync(NodePath.join(partialBadRepo, "bad-two"), { recursive: true });
        NodeFS.symlinkSync(
          NodePath.join(outside, "marker.txt"),
          NodePath.join(partialBadRepo, "bad-two", "SKILL.md"),
        );
        git(["init", "-b", "main"], partialBadRepo);
        git(["add", "."], partialBadRepo);
        git(["commit", "-m", "partial"], partialBadRepo);
        const partialErr = yield* Effect.promise(() =>
          applySharedSkillsCommand({
            homeDir: home,
            stateDir: state,
            command: { type: "addGit", url: partialBadRepo },
          }).then(
            () => "ok",
            (e: Error) => e.message,
          ),
        );
        expect(partialErr).toBe("SKILL.md must be a regular file.");
        expect(NodeFS.existsSync(NodePath.join(library, "ok-one"))).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(library, "bad-two"))).toBe(false);
        expect(NodeFS.readdirSync(NodePath.join(state, "shared-skill-repos")).sort()).toEqual(
          holdingAfterSymGit,
        );

        // Root Git skill exceeding MAX_FILES is rejected before moving into library or holding repos.
        const manyGitRepo = NodePath.join(root, "many-git");
        writeSkill(manyGitRepo, "many-git", "Too many git files");
        for (let i = 0; i < 2_000; i += 1) {
          NodeFS.writeFileSync(NodePath.join(manyGitRepo, `g-${i}.txt`), "");
        }
        git(["init", "-b", "main"], manyGitRepo);
        git(["add", "."], manyGitRepo);
        git(["commit", "-m", "many"], manyGitRepo);
        const manyGitErr = yield* Effect.promise(() =>
          applySharedSkillsCommand({
            homeDir: home,
            stateDir: state,
            command: { type: "addGit", url: manyGitRepo },
          }).then(
            () => "ok",
            (e: Error) => e.message,
          ),
        );
        expect(manyGitErr).toBe("That skill is too large to add.");
        expect(NodeFS.existsSync(NodePath.join(library, "many-git"))).toBe(false);
        expect(NodeFS.readdirSync(NodePath.join(state, "shared-skill-repos")).sort()).toEqual(
          holdingAfterSymGit,
        );

        // 9. Legacy insecure http:// and git:// records return actionable migration guidance on update.
        const legacyHttpDir = NodePath.join(library, "legacy-http");
        writeSkill(legacyHttpDir, "legacy-http", "Legacy HTTP skill");
        const stateSnapshot = JSON.parse(
          NodeFS.readFileSync(NodePath.join(state, "shared-skills.json"), "utf8"),
        ) as {
          version: 1;
          disabled: string[];
          managed: Record<string, Record<string, string>>;
        };
        NodeFS.writeFileSync(
          NodePath.join(state, "shared-skills.json"),
          JSON.stringify({
            ...stateSnapshot,
            managed: {
              ...stateSnapshot.managed,
              "legacy-http": { source: "git", url: "http://example.com/legacy-http.git" },
            },
          }),
        );
        const legacyHttpErr = yield* Effect.promise(() =>
          applySharedSkillsCommand({
            homeDir: home,
            stateDir: state,
            command: { type: "update", name: "legacy-http" },
          }).then(
            () => "ok",
            (e: Error) => e.message,
          ),
        );
        expect(legacyHttpErr).toBe(
          "This skill uses an insecure http:// or git:// URL and can no longer be updated automatically. Remove it and re-add it with an https:// or ssh:// URL.",
        );
        expect(NodeFS.existsSync(NodePath.join(legacyHttpDir, "SKILL.md"))).toBe(true);

        // 10. Stale abandoned .staging-* directories are swept, while fresh ones are left alone.
        const staleLibStage = NodePath.join(library, ".staging-abandoned");
        const freshLibStage = NodePath.join(library, ".staging-inflight");
        const staleHoldStage = NodePath.join(state, "shared-skill-repos", ".staging-abandoned");
        NodeFS.mkdirSync(staleLibStage, { recursive: true });
        NodeFS.mkdirSync(freshLibStage, { recursive: true });
        NodeFS.mkdirSync(staleHoldStage, { recursive: true });
        const staleTime = DateTime.toDateUtc(
          DateTime.subtract(DateTime.nowUnsafe(), { minutes: 20 }),
        );
        NodeFS.utimesSync(staleLibStage, staleTime, staleTime);
        NodeFS.utimesSync(staleHoldStage, staleTime, staleTime);

        const triggerRepo = NodePath.join(root, "sweep-trigger");
        writeSkill(triggerRepo, "sweep-trigger", "Trigger sweep");
        git(["init", "-b", "main"], triggerRepo);
        git(["add", "."], triggerRepo);
        git(["commit", "-m", "trigger"], triggerRepo);
        yield* Effect.promise(() =>
          applySharedSkillsCommand({
            homeDir: home,
            stateDir: state,
            command: { type: "addGit", url: triggerRepo },
          }),
        );
        expect(NodeFS.existsSync(staleLibStage)).toBe(false);
        expect(NodeFS.existsSync(staleHoldStage)).toBe(false);
        expect(NodeFS.existsSync(freshLibStage)).toBe(true);
      }),
  );
});
