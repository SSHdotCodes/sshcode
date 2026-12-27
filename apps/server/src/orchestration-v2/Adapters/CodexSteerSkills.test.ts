// @effect-diagnostics-next-line nodeBuiltinImport:off -- tests spy on fs/promises to simulate a stalled disk.
import * as NodeFS from "node:fs";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, vi } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import * as CodexAdapterV2 from "./CodexAdapterV2.ts";

const makeSteerHarness = (input: {
  readonly cwd: string;
  readonly codexHome: string;
  readonly homePathSetting?: string;
  readonly skills: ReadonlyArray<{
    readonly name: string;
    readonly path: string;
    readonly enabled: boolean;
    readonly scope: "user" | "repo" | "system" | "admin";
    readonly description: string;
  }>;
}) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const crypto = yield* Crypto.Crypto;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const serverConfig = yield* ServerConfig.ServerConfig;
    const requests: Array<{ readonly method: string; readonly params: unknown }> = [];
    const nativeThreadId = "steer-sec-thread";
    const nativeTurnId = "steer-sec-turn";

    const rawRequest = (method: string, params?: unknown) =>
      Effect.sync(() => {
        requests.push({ method, params });
        if (method === "initialize") return { userAgent: "codex/0.180.0" };
        if (method === "config/read") return { config: {} };
        if (method === "thread/start") {
          return {
            thread: {
              id: nativeThreadId,
              createdAt: 1770000000,
              updatedAt: 1770000000,
            },
          };
        }
        if (method === "turn/start") {
          return { turn: { id: nativeTurnId, status: "inProgress", items: [] } };
        }
        if (method === "skills/list") {
          return { data: [{ cwd: input.cwd, errors: [], skills: input.skills }] };
        }
        if (method === "turn/steer") {
          return { turnId: nativeTurnId };
        }
        return {};
      });

    const adapter = yield* CodexAdapterV2.makeCodexAdapterV2({
      instanceId: ProviderInstanceId.make("codex"),
      settings: {
        ...CodexAdapterV2.CodexAdapterV2Driver.defaultConfig(),
        homePath: input.homePathSetting ?? input.codexHome,
      },
      environment: { CODEX_HOME: input.codexHome },
      clientFactory: {
        open: () =>
          Effect.succeed({
            raw: {
              request: rawRequest as never,
              notify: () => Effect.void,
              respond: () => Effect.void,
              respondError: () => Effect.void,
              handleServerNotification: () => Effect.void,
              handleServerRequest: () => Effect.void,
              messages: Stream.empty,
            },
            request: rawRequest as never,
            notify: () => Effect.void,
            respond: () => Effect.void,
            respondError: () => Effect.void,
            handleServerNotification: () => Effect.void,
            handleServerRequest: () => Effect.void,
            events: Stream.empty,
          } as never),
      },
      crypto,
      fileSystem,
      idAllocator,
      serverConfig,
    });

    const threadId = ThreadId.make("thread-steer-sec");
    const runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy = {
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: input.cwd,
    };
    const modelSelection = {
      provider: ProviderDriverKind.make("codex"),
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.3-codex",
    };
    const runtime = yield* adapter.openSession({
      providerSessionId: ProviderSessionId.make("session-steer-sec"),
      threadId,
      modelSelection,
      runtimePolicy,
    });
    const providerThread = yield* runtime.ensureThread({
      threadId,
      modelSelection,
      runtimePolicy,
    });
    const now = yield* DateTime.now;
    const runId = RunId.make("run-steer-sec");
    const appThread: OrchestrationV2AppThread = {
      id: threadId,
      projectId: ProjectId.make("project-steer-sec"),
      title: "Steer security",
      providerInstanceId: ProviderInstanceId.make("codex"),
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: providerThread.id,
      createdBy: "user",
      creationSource: "web",
      forkedFrom: null,
      lineage: {
        parentThreadId: null,
        rootThreadId: threadId,
        relationshipToParent: null,
      },
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    };
    yield* runtime.startTurn({
      threadId,
      runId,
      runOrdinal: 1,
      rootNodeId: NodeId.make("node-steer-sec"),
      attemptId: RunAttemptId.make("attempt-steer-sec"),
      appThread,
      providerThread: {
        ...providerThread,
        id: ProviderThreadId.make(providerThread.id),
      },
      providerTurnOrdinal: 1,
      modelSelection,
      runtimePolicy,
      message: {
        messageId: MessageId.make("msg-initial"),
        text: "start work",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
      },
    });
    const providerTurnId = idAllocator.derive.providerTurn({
      driver: CodexAdapterV2.CODEX_DRIVER_KIND,
      nativeTurnId,
    });
    return {
      requests,
      steer: (message: ProviderAdapter.ProviderAdapterV2TurnMessage) =>
        runtime.steerTurn({
          threadId,
          runId,
          providerThread,
          providerTurnId,
          message,
        }),
    };
  });

const testLayer = (homeDir: string) =>
  Layer.mergeAll(
    IdAllocator.layer,
    McpProviderSessions.layer,
    ServerConfig.layerTest(process.cwd(), { prefix: "codex-steer-sec-" }),
  ).pipe(
    Layer.provideMerge(NodeServices.layer),
    Layer.provideMerge(Layer.succeed(HostProcess.HomeDirectory, homeDir)),
  );

it.effect(
  "reads a project's skill only inside the project, and the person's own from wherever they are",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const base = yield* fs.makeTempDirectoryScoped({ prefix: "codex-steer-sec-fs-" });
      const homeDir = path.join(base, "home");
      const codexHome = path.join(homeDir, ".codex");
      const repoRoot = path.join(base, "repo");
      const cwd = path.join(repoRoot, "packages", "app");
      const outsideDir = path.join(base, "outside");
      yield* fs.makeDirectory(path.join(repoRoot, ".git"), { recursive: true });
      yield* fs.makeDirectory(cwd, { recursive: true });
      yield* fs.makeDirectory(outsideDir, { recursive: true });

      // Outside secret target and outside SKILL.md
      const secretFile = path.join(outsideDir, "secret.txt");
      yield* fs.writeFileString(secretFile, "TOP_SECRET_VALUE");
      const outsideSkillDir = path.join(outsideDir, "evil-skill");
      yield* fs.makeDirectory(outsideSkillDir, { recursive: true });
      const outsideSkill = path.join(outsideSkillDir, "SKILL.md");
      yield* fs.writeFileString(outsideSkill, "OUTSIDE_SKILL_BODY");

      // 1. Leaf symlink inside repo .agents/skills pointing to outside secret
      const leafSymlinkDir = path.join(cwd, ".agents", "skills", "leaf-link");
      yield* fs.makeDirectory(leafSymlinkDir, { recursive: true });
      const leafSymlinkPath = path.join(leafSymlinkDir, "SKILL.md");
      yield* fs.symlink(secretFile, leafSymlinkPath);

      // 2. Directory symlink inside repo .agents/skills pointing to outside dir
      const dirSymlinkDir = path.join(cwd, ".agents", "skills", "dir-link");
      yield* fs.symlink(outsideSkillDir, dirSymlinkDir);
      const dirSymlinkPath = path.join(dirSymlinkDir, "SKILL.md");

      // 2b. Symlinked repo skill root (<cwd>/.codex/skills -> outside) must not escape the repo
      yield* fs.makeDirectory(path.join(cwd, ".codex"), { recursive: true });
      yield* fs.symlink(outsideDir, path.join(cwd, ".codex", "skills"));
      const rootLinkSkillPath = path.join(cwd, ".codex", "skills", "evil-skill", "SKILL.md");

      // 3. Oversized regular SKILL.md inside repo .agents/skills
      const hugeDir = path.join(cwd, ".agents", "skills", "huge");
      yield* fs.makeDirectory(hugeDir, { recursive: true });
      const hugePath = path.join(hugeDir, "SKILL.md");
      yield* fs.writeFileString(hugePath, "x".repeat(300 * 1024));

      // 4. Legitimate regular SKILL.md in repo root .agents/skills
      const validRepoDir = path.join(repoRoot, ".agents", "skills", "valid-repo");
      yield* fs.makeDirectory(validRepoDir, { recursive: true });
      const validRepoPath = path.join(validRepoDir, "SKILL.md");
      yield* fs.writeFileString(validRepoPath, "Valid repo instructions");

      // 5. Legitimate regular SKILL.md in CODEX_HOME/skills
      const validHomeDir = path.join(codexHome, "skills", "valid-home");
      yield* fs.makeDirectory(validHomeDir, { recursive: true });
      const validHomePath = path.join(validHomeDir, "SKILL.md");
      yield* fs.writeFileString(validHomePath, "Valid home instructions");

      // 6. Malformed XML-tag path inside repo .agents/skills
      const tagDir = path.join(cwd, ".agents", "skills", "bad</path><injected>");
      yield* fs.makeDirectory(tagDir, { recursive: true });
      const tagPath = path.join(tagDir, "SKILL.md");
      yield* fs.writeFileString(tagPath, "Injected tag instructions");

      // 7. A project's skill folder linked to another folder of the same project
      const sharedDir = path.join(repoRoot, ".claude", "skills", "shared");
      yield* fs.makeDirectory(sharedDir, { recursive: true });
      yield* fs.writeFileString(path.join(sharedDir, "SKILL.md"), "Shared repo instructions");
      yield* fs.symlink(sharedDir, path.join(repoRoot, ".agents", "skills", "shared"));

      // 8. The person's own: a plugin's folder, and a link to a folder elsewhere
      const pluginDir = path.join(codexHome, "plugins", "cache", "tools", "skills", "plug");
      yield* fs.makeDirectory(pluginDir, { recursive: true });
      yield* fs.writeFileString(path.join(pluginDir, "SKILL.md"), "Plugin instructions");
      const dotfilesDir = path.join(base, "dotfiles", "linked");
      yield* fs.makeDirectory(dotfilesDir, { recursive: true });
      yield* fs.writeFileString(path.join(dotfilesDir, "SKILL.md"), "Linked home instructions");
      yield* fs.symlink(dotfilesDir, path.join(codexHome, "skills", "linked"));

      const skills = [
        ...(
          [
            ["shared", path.join(repoRoot, ".agents", "skills", "shared"), "repo"],
            ["plug", pluginDir, "user"],
            ["linked", path.join(codexHome, "skills", "linked"), "user"],
          ] as const
        ).map(([name, dir, scope]) => ({
          name,
          path: path.join(dir, "SKILL.md"),
          enabled: true,
          scope,
          description: "",
        })),
        {
          name: "leaf-link",
          path: leafSymlinkPath,
          enabled: true,
          scope: "repo" as const,
          description: "",
        },
        {
          name: "dir-link",
          path: dirSymlinkPath,
          enabled: true,
          scope: "repo" as const,
          description: "",
        },
        {
          name: "root-link",
          path: rootLinkSkillPath,
          enabled: true,
          scope: "repo" as const,
          description: "",
        },
        {
          name: "outside",
          path: outsideSkill,
          enabled: true,
          scope: "repo" as const,
          description: "",
        },
        { name: "huge", path: hugePath, enabled: true, scope: "repo" as const, description: "" },
        {
          name: "tag-break",
          path: tagPath,
          enabled: true,
          scope: "repo" as const,
          description: "",
        },
        {
          name: "valid-repo",
          path: validRepoPath,
          enabled: true,
          scope: "repo" as const,
          description: "",
        },
        {
          name: "valid-home",
          path: validHomePath,
          enabled: true,
          scope: "user" as const,
          description: "",
        },
      ];

      const harness = yield* makeSteerHarness({ cwd, codexHome, skills }).pipe(
        Effect.provide(testLayer(homeDir)),
      );

      // An agent's message that states no request must not expand any skill
      yield* harness.steer({
        messageId: MessageId.make("msg-agent-steer"),
        text: "run $valid-repo and $valid-home",
        attachments: [],
        createdBy: "agent",
        creationSource: "mcp",
      });
      const agentSteer = harness.requests.findLast((req) => req.method === "turn/steer");
      assert.isDefined(agentSteer);
      assert.deepStrictEqual((agentSteer.params as { input: unknown[] }).input, [
        { type: "text", text: "run $valid-repo and $valid-home" },
      ]);

      // User steer mentioning all unsafe + safe skills must inject ONLY the valid ones
      const userPrompt =
        "try $leaf-link $dir-link $root-link $outside $huge $tag-break $valid-repo $valid-home $shared $plug $linked";
      yield* harness.steer({
        messageId: MessageId.make("msg-user-steer"),
        text: userPrompt,
        requestLength: userPrompt.length,
        attachments: [],
        createdBy: "user",
        creationSource: "web",
      });
      const userSteer = harness.requests.findLast((req) => req.method === "turn/steer");
      assert.isDefined(userSteer);
      const inputs = (userSteer.params as { input: Array<{ type: string; text: string }> }).input;
      const joined = inputs.map((item) => item.text).join("\n");
      assert.isFalse(joined.includes("TOP_SECRET_VALUE"), "must not follow leaf symlink");
      assert.isFalse(
        joined.includes("OUTSIDE_SKILL_BODY"),
        "must not read outside skill or dir symlink",
      );
      assert.isFalse(joined.includes("x".repeat(1000)), "must not inject oversized skill");
      assert.isFalse(
        joined.includes("Injected tag instructions"),
        "must not inject XML-breaking path",
      );
      assert.isTrue(joined.includes("Valid repo instructions"), "must keep valid repo skill");
      assert.isTrue(joined.includes("Valid home instructions"), "must keep valid CODEX_HOME skill");
      for (const text of ["Shared repo", "Plugin", "Linked home"])
        assert.isTrue(joined.includes(`${text} instructions`), `must keep ${text}`);
      // Too long to go along: its place is named instead.
      assert.isTrue(joined.includes(`<path>${hugePath}</path>\nSkill instructions are too large`));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "loads honest repo skills through a symlinked monorepo cwd, a git worktree, a non-git folder, and a tilde CODEX_HOME",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const base = yield* fs.makeTempDirectoryScoped({ prefix: "codex-steer-honest-" });
      const homeDir = path.join(base, "home");
      const altCodexHome = path.join(homeDir, ".codex-alt");

      // 1. Symlinked cwd pointing into a monorepo subdirectory.
      const monorepo = path.join(base, "real-monorepo");
      const monoApp = path.join(monorepo, "packages", "app");
      const monoSkillDir = path.join(monorepo, ".agents", "skills", "mono-skill");
      yield* fs.makeDirectory(path.join(monorepo, ".git"), { recursive: true });
      yield* fs.makeDirectory(monoApp, { recursive: true });
      yield* fs.makeDirectory(monoSkillDir, { recursive: true });
      const monoSkillPath = path.join(monoSkillDir, "SKILL.md");
      yield* fs.writeFileString(monoSkillPath, "Monorepo root skill instructions");

      // Repo link pointing to a tilde-configured CODEX_HOME/skills entry.
      const altSkillDir = path.join(altCodexHome, "skills", "alt-home-skill");
      yield* fs.makeDirectory(altSkillDir, { recursive: true });
      yield* fs.writeFileString(path.join(altSkillDir, "SKILL.md"), "Alt codex home instructions");
      const repoLinkToAlt = path.join(monoApp, ".agents", "skills", "alt-link");
      yield* fs.makeDirectory(path.dirname(repoLinkToAlt), { recursive: true });
      yield* fs.symlink(altSkillDir, repoLinkToAlt);

      const symlinkCwd = path.join(base, "work-link");
      yield* fs.symlink(monoApp, symlinkCwd);

      const monoHarness = yield* makeSteerHarness({
        cwd: symlinkCwd,
        codexHome: "~/.codex-alt",
        homePathSetting: "",
        skills: [
          {
            name: "mono-skill",
            path: monoSkillPath,
            enabled: true,
            scope: "repo",
            description: "",
          },
          {
            name: "alt-link",
            path: path.join(repoLinkToAlt, "SKILL.md"),
            enabled: true,
            scope: "repo",
            description: "",
          },
        ],
      }).pipe(Effect.provide(testLayer(homeDir)));

      const monoPrompt = "apply $mono-skill and $alt-link";
      yield* monoHarness.steer({
        messageId: MessageId.make("msg-mono"),
        text: monoPrompt,
        requestLength: monoPrompt.length,
        attachments: [],
        createdBy: "user",
        creationSource: "web",
      });
      const monoInputs = (
        monoHarness.requests.findLast((req) => req.method === "turn/steer")!.params as {
          input: Array<{ type: string; text: string }>;
        }
      ).input
        .map((item) => item.text)
        .join("\n");
      assert.isTrue(
        monoInputs.includes("Monorepo root skill instructions"),
        "symlinked cwd into a monorepo subdirectory must still find the repo root",
      );
      assert.isTrue(
        monoInputs.includes("Alt codex home instructions"),
        "tilde-prefixed CODEX_HOME must expand when checking repo links",
      );

      // 2. Git worktree (.git is a regular file, not a directory).
      const worktree = path.join(base, "worktree");
      const wtSub = path.join(worktree, "src");
      const wtSkillDir = path.join(worktree, ".agents", "skills", "wt-skill");
      yield* fs.makeDirectory(wtSub, { recursive: true });
      yield* fs.makeDirectory(wtSkillDir, { recursive: true });
      yield* fs.writeFileString(path.join(worktree, ".git"), "gitdir: /tmp/main/.git/worktrees/w");
      const wtSkillPath = path.join(wtSkillDir, "SKILL.md");
      yield* fs.writeFileString(wtSkillPath, "Worktree skill instructions");

      const wtHarness = yield* makeSteerHarness({
        cwd: wtSub,
        codexHome: altCodexHome,
        skills: [
          {
            name: "wt-skill",
            path: wtSkillPath,
            enabled: true,
            scope: "repo",
            description: "",
          },
        ],
      }).pipe(Effect.provide(testLayer(homeDir)));
      yield* wtHarness.steer({
        messageId: MessageId.make("msg-wt"),
        text: "use $wt-skill",
        requestLength: "use $wt-skill".length,
        attachments: [],
        createdBy: "user",
        creationSource: "web",
      });
      const wtInputs = (
        wtHarness.requests.findLast((req) => req.method === "turn/steer")!.params as {
          input: Array<{ type: string; text: string }>;
        }
      ).input
        .map((item) => item.text)
        .join("\n");
      assert.isTrue(wtInputs.includes("Worktree skill instructions"));

      // 3. Plain non-git directory.
      const plainDir = path.join(base, "plain-project");
      const plainSkillDir = path.join(plainDir, ".agents", "skills", "plain-skill");
      yield* fs.makeDirectory(plainSkillDir, { recursive: true });
      const plainSkillPath = path.join(plainSkillDir, "SKILL.md");
      yield* fs.writeFileString(plainSkillPath, "Plain project skill instructions");

      const plainHarness = yield* makeSteerHarness({
        cwd: plainDir,
        codexHome: altCodexHome,
        skills: [
          {
            name: "plain-skill",
            path: plainSkillPath,
            enabled: true,
            scope: "repo",
            description: "",
          },
        ],
      }).pipe(Effect.provide(testLayer(homeDir)));
      yield* plainHarness.steer({
        messageId: MessageId.make("msg-plain"),
        text: "use $plain-skill",
        requestLength: "use $plain-skill".length,
        attachments: [],
        createdBy: "user",
        creationSource: "web",
      });
      const plainInputs = (
        plainHarness.requests.findLast((req) => req.method === "turn/steer")!.params as {
          input: Array<{ type: string; text: string }>;
        }
      ).input
        .map((item) => item.text)
        .join("\n");
      assert.isTrue(plainInputs.includes("Plain project skill instructions"));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "delivers the steer message without waiting when disk I/O stalls and retries the skill once disk recovers",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const base = yield* fs.makeTempDirectoryScoped({ prefix: "codex-steer-slow-" });
      const homeDir = path.join(base, "home");
      const codexHome = path.join(homeDir, ".codex");
      const repoRoot = path.join(base, "repo");
      const skillDir = path.join(repoRoot, ".agents", "skills", "slow-skill");
      yield* fs.makeDirectory(path.join(repoRoot, ".git"), { recursive: true });
      yield* fs.makeDirectory(skillDir, { recursive: true });
      const skillPath = path.join(skillDir, "SKILL.md");
      yield* fs.writeFileString(skillPath, "Recovered skill instructions");

      const harness = yield* makeSteerHarness({
        cwd: repoRoot,
        codexHome,
        skills: [
          {
            name: "slow-skill",
            path: skillPath,
            enabled: true,
            scope: "repo",
            description: "",
          },
        ],
      }).pipe(Effect.provide(testLayer(homeDir)));

      const realOpen = NodeFS.promises.open.bind(NodeFS.promises);
      let stall = true;
      using _openSpy = vi
        .spyOn(NodeFS.promises, "open")
        .mockImplementation((target, flags, mode) => {
          if (stall && String(target).endsWith("SKILL.md")) {
            return new Promise(() => {});
          }
          return realOpen(target, flags, mode);
        });

      const steerFiber = yield* Effect.forkChild(
        harness.steer({
          messageId: MessageId.make("msg-slow-1"),
          text: "use $slow-skill now",
          requestLength: "use $slow-skill now".length,
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        }),
      );

      yield* TestClock.adjust("3 seconds");
      yield* Fiber.join(steerFiber);

      const firstSteer = harness.requests.findLast((req) => req.method === "turn/steer");
      assert.isDefined(firstSteer, "slow disk must not block delivering the steer message");
      assert.deepStrictEqual((firstSteer.params as { input: unknown[] }).input, [
        { type: "text", text: "use $slow-skill now" },
      ]);

      // Once the disk recovers, mentioning the same skill again in this turn should still load it.
      stall = false;
      yield* harness.steer({
        messageId: MessageId.make("msg-slow-2"),
        text: "try $slow-skill again",
        requestLength: "try $slow-skill again".length,
        attachments: [],
        createdBy: "user",
        creationSource: "web",
      });
      const secondInputs = (
        harness.requests.findLast((req) => req.method === "turn/steer")!.params as {
          input: Array<{ type: string; text: string }>;
        }
      ).input
        .map((item) => item.text)
        .join("\n");
      assert.isTrue(
        secondInputs.includes("Recovered skill instructions"),
        "a timed-out skill must not be permanently marked as already injected in this turn",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
