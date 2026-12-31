import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
  ProjectId,
  ThreadId,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as RpcTest from "effect/rpc/RpcTest";

import { createPendingAttachmentId } from "../attachmentStore.ts";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { workspaceFileRpcHandlers } from "../ws.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "./WorkspaceFileSystem.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";
import { recycledWorktreeRecordName, WARM_WORKTREES_DIRECTORY } from "../worktreesDirectory.ts";
import * as WorkspaceScope from "./WorkspaceScope.ts";

const TESTED_METHODS = [
  WS_METHODS.projectsSearchEntries,
  WS_METHODS.projectsSearchContents,
  WS_METHODS.projectsListEntries,
  WS_METHODS.projectsReadFile,
  WS_METHODS.projectsWriteFile,
  WS_METHODS.projectsChangeEntry,
  WS_METHODS.filesystemGetMetadata,
  WS_METHODS.filesystemBrowse,
  WS_METHODS.assetsCreateUrl,
  WS_METHODS.assetsCreateUrls,
] as const;

const FileScopeRpcGroup = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (
      tag,
    ): tag is Exclude<
      keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
      (typeof TESTED_METHODS)[number]
    > => !(TESTED_METHODS as readonly string[]).includes(tag),
  ),
);

const READ_ONLY_SCOPES: ReadonlyArray<AuthEnvironmentScope> = [AuthFilesystemReadScope];
const RESTRICTED_READ_WRITE_SCOPES: ReadonlyArray<AuthEnvironmentScope> = [
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
];
const FULL_SCOPES: ReadonlyArray<AuthEnvironmentScope> = [
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
];

const writeFile = Effect.fn("WorkspaceScope.test.writeFile")(function* (
  filePath: string,
  contents: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.dirname(filePath), { recursive: true });
  yield* fs.writeFileString(filePath, contents);
});

const makeFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-file-scope-base-" });
  const homeDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-file-scope-home-" });
  const outsideDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-file-scope-outside-" });
  const tempReportDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-file-scope-temp-" });
  const projectRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-file-scope-project-" });
  const threadWorktreeRoot = yield* fs.makeTempDirectoryScoped({
    prefix: "t3-file-scope-thread-wt-",
  });

  const configLayer = ServerConfig.layerTest(projectRoot, baseDir);
  const config = yield* ServerConfig.ServerConfig.pipe(Effect.provide(configLayer));
  const managedWorktreeRoot = path.join(config.worktreesDir, "repo", "wt-managed");
  const scratchRoot = path.join(baseDir, "scratch");
  const scratchThreadFolder = path.join(scratchRoot, "2026-11-29-notes-t1");

  yield* fs.makeDirectory(config.attachmentsDir, { recursive: true });
  yield* fs.makeDirectory(managedWorktreeRoot, { recursive: true });
  yield* fs.makeDirectory(scratchThreadFolder, { recursive: true });

  const secretKeyPath = path.join(outsideDir, "id_ed25519");
  const secretPdfPath = path.join(outsideDir, "taxes.pdf");
  const homeSecretPdfPath = path.join(homeDir, "private.pdf");
  const tempReportPath = path.join(tempReportDir, "agent-report.md");
  const tempImagePath = path.join(tempReportDir, "chart.png");
  const projectFilePath = path.join(projectRoot, "src/app.ts");
  const projectPdfPath = path.join(projectRoot, "docs/guide.pdf");
  const siblingOutsidePdfPath = path.join(
    path.dirname(projectRoot),
    `${path.basename(projectRoot)}-escape.pdf`,
  );
  const managedWorktreeFilePath = path.join(managedWorktreeRoot, "branch.txt");
  const threadWorktreeFilePath = path.join(threadWorktreeRoot, "feature.txt");
  const scratchFilePath = path.join(scratchThreadFolder, "draft.md");
  const attachmentFilePath = path.join(config.attachmentsDir, "att-1.txt");

  yield* writeFile(secretKeyPath, "BEGIN PRIVATE KEY SECRET-TOKEN-123\n");
  yield* writeFile(secretPdfPath, "%PDF-1.4 secret");
  yield* writeFile(homeSecretPdfPath, "%PDF-1.4 home-secret");
  yield* writeFile(tempReportPath, "# Agent summary\n");
  yield* writeFile(tempImagePath, "png-bytes");
  yield* writeFile(projectFilePath, "export const ok = true;\n");
  yield* writeFile(projectPdfPath, "%PDF-1.4 project-doc");
  yield* writeFile(siblingOutsidePdfPath, "%PDF-1.4 sibling-escape");
  yield* Effect.addFinalizer(() => fs.remove(siblingOutsidePdfPath).pipe(Effect.ignore));
  yield* writeFile(managedWorktreeFilePath, "managed worktree\n");
  yield* writeFile(threadWorktreeFilePath, "thread worktree\n");
  yield* writeFile(scratchFilePath, "scratch note\n");
  yield* writeFile(attachmentFilePath, "attachment payload\n");

  const symlinkFileInProject = path.join(projectRoot, "leak-link.txt");
  const symlinkPdfInProject = path.join(projectRoot, "leak-link.pdf");
  const symlinkDirInProject = path.join(projectRoot, "leak-dir");
  if (symlinksSupported) {
    yield* fs.symlink(secretKeyPath, symlinkFileInProject);
    yield* fs.symlink(secretPdfPath, symlinkPdfInProject);
    yield* fs.symlink(outsideDir, symlinkDirInProject);
  }

  const projectId = ProjectId.make("project-registered");
  const threadId = ThreadId.make("thread-registered");

  const workspaceEntriesLayer = WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer));
  const workspaceFileSystemLayer = WorkspaceFileSystem.layer.pipe(
    Layer.provide(WorkspacePaths.layer),
    Layer.provide(workspaceEntriesLayer),
  );
  const workspaceScopeLayer = WorkspaceScope.layer.pipe(
    Layer.provide(
      Layer.mock(ProjectStore.ProjectStoreV2)({
        listShells: () =>
          Effect.succeed([
            {
              id: projectId,
              title: "Registered Project",
              workspaceRoot: projectRoot,
              defaultModelSelection: null,
              scripts: [],
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
          ]),
      }),
    ),
    Layer.provide(
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        getThreadWorktreePaths: () =>
          Effect.succeed([{ threadId, worktreePath: threadWorktreeRoot }]),
      }),
    ),
    Layer.provide(
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        scratchRoot: Effect.succeed(Option.some(scratchRoot)),
        namedProjectsRoot: path.join(baseDir, "projects"),
      }),
    ),
    Layer.provide(
      ServerSettings.ServerSettingsService.layerTest({
        worktreesDirectory: "",
        previousWorktreesDirectories: [],
      }),
    ),
  );
  const sharedServices = Layer.mergeAll(
    WorkspacePaths.layer,
    workspaceEntriesLayer,
    workspaceFileSystemLayer,
    workspaceScopeLayer,
    ServerSecretStore.layer,
    VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer)),
    Layer.mock(ProjectFaviconResolver.ProjectFaviconResolver)({}),
    Layer.mock(Orchestrator.OrchestratorV2)({}),
    Layer.succeed(HostProcess.HomeDirectory, homeDir),
  ).pipe(Layer.provideMerge(configLayer), Layer.provideMerge(NodeServices.layer));

  const sharedContext = yield* Layer.build(sharedServices);
  const workspaceScope = yield* WorkspaceScope.WorkspaceScope.pipe(Effect.provide(sharedContext));

  const makeClient = (
    scopes: ReadonlyArray<AuthEnvironmentScope>,
    options?: {
      readonly workspaceScope?: WorkspaceScope.WorkspaceScope["Service"];
      readonly isOwner?: boolean;
    },
  ) =>
    Effect.gen(function* () {
      const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
      const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
      const workspaceScope = options?.workspaceScope ?? (yield* WorkspaceScope.WorkspaceScope);
      const handlers = workspaceFileRpcHandlers({
        sessionScopes: scopes,
        isOwner: options?.isOwner === true,
        workspaceScope,
        workspaceEntries,
        workspaceFileSystem,
        projectStore: {
          findActiveByWorkspaceRoot: () => Effect.succeed(Option.none()),
        },
        projectCloneTracker: {
          get: () => Effect.succeed(null),
        },
        threadManagement: {
          getThreadRecords: () =>
            Effect.succeed({
              thread: { id: threadId, projectId, worktreePath: null },
            } as never),
        },
        projectService: {
          getById: () =>
            Effect.succeed(
              Option.some({
                id: projectId,
                workspaceRoot: projectRoot,
              } as never),
            ),
        },
        vcsStatus: { refreshLocalStatus: () => Effect.never },
      });
      return yield* RpcTest.makeClient(FileScopeRpcGroup).pipe(
        Effect.provide(
          Layer.mergeAll(FileScopeRpcGroup.toLayer(handlers), RpcAuthorization.layer(scopes)),
        ),
      );
    }).pipe(Effect.provide(sharedContext));

  return {
    workspaceScope,
    baseDir,
    homeDir,
    outsideDir,
    tempReportDir,
    projectRoot,
    managedWorktreeRoot,
    threadWorktreeRoot,
    scratchRoot,
    scratchThreadFolder,
    attachmentsDir: config.attachmentsDir,
    secretKeyPath,
    secretPdfPath,
    homeSecretPdfPath,
    tempReportPath,
    tempImagePath,
    projectFilePath,
    projectPdfPath,
    siblingOutsidePdfPath,
    managedWorktreeFilePath,
    threadWorktreeFilePath,
    scratchFilePath,
    attachmentFilePath,
    symlinkFileInProject,
    symlinkPdfInProject,
    symlinkDirInProject,
    threadId,
    makeClient,
  };
});

describe("Workspace file-scope confinement", () => {
  it.effect(
    "attack: blocks a read-only-scoped session from listing folders outside workspaces",
    () =>
      Effect.gen(function* () {
        const fx = yield* makeFixture;
        const reader = yield* fx.makeClient(READ_ONLY_SCOPES);

        for (const partialPath of [
          "~",
          "~/",
          `${fx.outsideDir}/`,
          // A prefix lists its parent, which holds every other temp folder.
          fx.outsideDir,
          `${fx.outsideDir}/missing/`,
        ]) {
          const error = yield* reader[WS_METHODS.filesystemBrowse]({ partialPath }).pipe(
            Effect.flip,
          );
          assert.strictEqual(error._tag, "EnvironmentAuthorizationError", partialPath);
        }
        const inside = yield* reader[WS_METHODS.filesystemBrowse]({
          partialPath: `${fx.projectRoot}/`,
        });
        assert.isTrue(inside.entries.some((entry) => entry.name === "src"));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(!symlinksSupported)(
    "attack: a folder swapped for a symlink after the check cannot redirect a read-only browse",
    () =>
      Effect.gen(function* () {
        // Bug covered: the check resolved the real path, but the browse listed the path again,
        // so a symlink swapped in between listed folders outside every workspace.
        const fx = yield* makeFixture;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.makeDirectory(path.join(fx.outsideDir, "outside-folder"));
        yield* fs.makeDirectory(path.join(fx.projectRoot, "src", "inside-folder"));
        let swap: Effect.Effect<void> = Effect.void;
        const reader = yield* fx.makeClient(READ_ONLY_SCOPES, {
          workspaceScope: {
            ...fx.workspaceScope,
            resolveReadPath: (target, options) =>
              fx.workspaceScope.resolveReadPath(target, options).pipe(Effect.tap(() => swap)),
          },
        });

        // A symlink inside the workspace is pointed outside it.
        const link = path.join(fx.projectRoot, "swap-link");
        yield* fs.symlink(path.join(fx.projectRoot, "src"), link);
        swap = fs.remove(link).pipe(Effect.andThen(fs.symlink(fx.outsideDir, link)), Effect.orDie);
        const listed = yield* reader[WS_METHODS.filesystemBrowse]({ partialPath: `${link}/` });
        // Listed as the client asked for it, with what the check allowed.
        assert.deepStrictEqual(listed, {
          parentPath: link,
          entries: [{ name: "inside-folder", fullPath: path.join(link, "inside-folder") }],
        });

        // A real folder is moved away and a symlink put in its place.
        const folder = path.join(fx.projectRoot, "docs");
        swap = fs
          .rename(folder, path.join(fx.projectRoot, "docs-moved"))
          .pipe(Effect.andThen(fs.symlink(fx.outsideDir, folder)), Effect.orDie);
        const error = yield* reader[WS_METHODS.filesystemBrowse]({
          partialPath: `${folder}/`,
        }).pipe(Effect.flip);
        assert.strictEqual(error._tag, "FilesystemBrowseError");
        assert.notInclude(JSON.stringify(error), "outside-folder");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "attack: blocks a read-only-scoped session from reading a host key file by absolute path",
    () =>
      Effect.gen(function* () {
        const fx = yield* makeFixture;
        const reader = yield* fx.makeClient(READ_ONLY_SCOPES);

        const error = yield* reader[WS_METHODS.projectsReadFile]({
          cwd: fx.projectRoot,
          relativePath: fx.secretKeyPath,
        }).pipe(Effect.flip);

        assert.strictEqual(error._tag, "EnvironmentAuthorizationError");
        if (error._tag === "EnvironmentAuthorizationError") {
          assert.strictEqual(error.requiredPermission, AuthOrchestrationOperateScope);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "attack: blocks a read-only-scoped session from reading outside known roots via arbitrary cwd",
    () =>
      Effect.gen(function* () {
        const fx = yield* makeFixture;
        const reader = yield* fx.makeClient(READ_ONLY_SCOPES);

        const error = yield* reader[WS_METHODS.projectsReadFile]({
          cwd: fx.outsideDir,
          relativePath: "id_ed25519",
        }).pipe(Effect.flip);

        assert.strictEqual(error._tag, "EnvironmentAuthorizationError");
        if (error._tag === "EnvironmentAuthorizationError") {
          assert.strictEqual(error.requiredPermission, AuthOrchestrationOperateScope);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(!symlinksSupported)(
    "attack: blocks a read-only-scoped session from reading a host key file through symlinks",
    () =>
      Effect.gen(function* () {
        const fx = yield* makeFixture;
        const reader = yield* fx.makeClient(READ_ONLY_SCOPES);

        // Absolute path pointing at a symlink inside a registered project
        const absLinkError = yield* reader[WS_METHODS.projectsReadFile]({
          cwd: fx.projectRoot,
          relativePath: fx.symlinkFileInProject,
        }).pipe(Effect.flip);
        assert.strictEqual(absLinkError._tag, "EnvironmentAuthorizationError");

        // Relative path through a symlink inside a registered project
        const relLinkError = yield* reader[WS_METHODS.projectsReadFile]({
          cwd: fx.projectRoot,
          relativePath: "leak-link.txt",
        }).pipe(Effect.flip);
        assert.strictEqual(relLinkError._tag, "ProjectReadFileError");
        if (relLinkError._tag === "ProjectReadFileError") {
          assert.strictEqual(relLinkError.failure, "resolved_path_outside_root");
        }

        // Symlinked cwd inside a registered project pointing outside
        const dirLinkError = yield* reader[WS_METHODS.projectsReadFile]({
          cwd: fx.symlinkDirInProject,
          relativePath: "id_ed25519",
        }).pipe(Effect.flip);
        assert.strictEqual(dirLinkError._tag, "EnvironmentAuthorizationError");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "attack: blocks a restricted filesystem:write session (without orchestration:operate) from writing outside known folders",
    () =>
      Effect.gen(function* () {
        const fx = yield* makeFixture;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const writer = yield* fx.makeClient(RESTRICTED_READ_WRITE_SCOPES);

        const outsideError = yield* writer[WS_METHODS.projectsWriteFile]({
          cwd: fx.outsideDir,
          relativePath: "pwned.txt",
          contents: "evil",
        }).pipe(Effect.flip);
        assert.strictEqual(outsideError._tag, "ProjectWriteFileError");
        assert.isFalse(yield* fs.exists(path.join(fx.outsideDir, "pwned.txt")));

        // Attachments dir is read-only for restricted sessions and never writable via projects.writeFile
        const attachmentError = yield* writer[WS_METHODS.projectsWriteFile]({
          cwd: fx.attachmentsDir,
          relativePath: "pwned.txt",
          contents: "evil",
        }).pipe(Effect.flip);
        assert.strictEqual(attachmentError._tag, "ProjectWriteFileError");
        assert.isFalse(yield* fs.exists(path.join(fx.attachmentsDir, "pwned.txt")));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("lets only the owner with write access rename, copy and delete files", () =>
    Effect.gen(function* () {
      const fx = yield* makeFixture;
      const fs = yield* FileSystem.FileSystem;
      const entry = { path: "src/app.ts", deletedId: "00000000-0000-4000-8000-000000000001" };
      const deletion = {
        cwd: fx.projectRoot,
        change: { kind: "delete", ...entry },
      } as const;
      for (const client of [
        yield* fx.makeClient(FULL_SCOPES),
        yield* fx.makeClient(RESTRICTED_READ_WRITE_SCOPES, { isOwner: true }),
        yield* fx.makeClient(
          FULL_SCOPES.filter((scope) => scope !== AuthFilesystemWriteScope),
          { isOwner: true },
        ),
      ]) {
        const error = yield* client[WS_METHODS.projectsChangeEntry](deletion).pipe(Effect.flip);
        assert.strictEqual(error._tag, "EnvironmentAuthorizationError");
      }
      assert.isTrue(yield* fs.exists(fx.projectFilePath));

      const owner = yield* fx.makeClient(FULL_SCOPES, { isOwner: true });
      yield* owner[WS_METHODS.projectsChangeEntry](deletion);
      assert.isFalse(yield* fs.exists(fx.projectFilePath));
      yield* owner[WS_METHODS.projectsChangeEntry]({
        cwd: fx.projectRoot,
        change: { kind: "restore", ...entry },
      });
      assert.strictEqual(yield* fs.readFileString(fx.projectFilePath), "export const ok = true;\n");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(!symlinksSupported)(
    "attack: blocks a restricted filesystem:write session from writing through symlinked cwd or symlinked target escaping a project",
    () =>
      Effect.gen(function* () {
        const fx = yield* makeFixture;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const writer = yield* fx.makeClient(RESTRICTED_READ_WRITE_SCOPES);

        const symlinkCwdError = yield* writer[WS_METHODS.projectsWriteFile]({
          cwd: fx.symlinkDirInProject,
          relativePath: "pwned-via-cwd.txt",
          contents: "evil",
        }).pipe(Effect.flip);
        assert.strictEqual(symlinkCwdError._tag, "ProjectWriteFileError");
        assert.isFalse(yield* fs.exists(path.join(fx.outsideDir, "pwned-via-cwd.txt")));

        const symlinkTargetError = yield* writer[WS_METHODS.projectsWriteFile]({
          cwd: fx.projectRoot,
          relativePath: "leak-dir/pwned-via-target.txt",
          contents: "evil",
        }).pipe(Effect.flip);
        assert.strictEqual(symlinkTargetError._tag, "ProjectWriteFileError");
        assert.isFalse(yield* fs.exists(path.join(fx.outsideDir, "pwned-via-target.txt")));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "attack: blocks projects.listEntries, projects.searchEntries, and projects.searchContents outside known folders",
    () =>
      Effect.gen(function* () {
        const fx = yield* makeFixture;
        const reader = yield* fx.makeClient(READ_ONLY_SCOPES);

        const listError = yield* reader[WS_METHODS.projectsListEntries]({
          cwd: fx.outsideDir,
          directoryPath: "",
        }).pipe(Effect.flip);
        assert.strictEqual(listError._tag, "ProjectListEntriesError");

        const searchEntriesError = yield* reader[WS_METHODS.projectsSearchEntries]({
          cwd: fx.outsideDir,
          query: "id_ed25519",
          limit: 10,
        }).pipe(Effect.flip);
        assert.strictEqual(searchEntriesError._tag, "ProjectSearchEntriesError");

        const searchContentsError = yield* reader[WS_METHODS.projectsSearchContents]({
          cwd: fx.outsideDir,
          query: "SECRET-TOKEN-123",
          limit: 10,
          caseSensitive: true,
          wholeWord: false,
          useRegex: false,
        }).pipe(Effect.flip);
        assert.strictEqual(searchContentsError._tag, "ProjectSearchContentsError");

        if (symlinksSupported) {
          const symlinkSearchError = yield* reader[WS_METHODS.projectsSearchContents]({
            cwd: fx.symlinkDirInProject,
            query: "SECRET-TOKEN-123",
            limit: 10,
            caseSensitive: true,
            wholeWord: false,
            useRegex: false,
          }).pipe(Effect.flip);
          assert.strictEqual(symlinkSearchError._tag, "ProjectSearchContentsError");
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "attack: blocks read-only session from minting asset URLs for outside host files via media-file or draft-workspace-file",
    () =>
      Effect.gen(function* () {
        const fx = yield* makeFixture;
        const path = yield* Path.Path;
        const reader = yield* fx.makeClient(READ_ONLY_SCOPES);

        // Absolute media-file outside known folders
        const absMediaError = yield* reader[WS_METHODS.assetsCreateUrl]({
          resource: { _tag: "media-file", threadId: fx.threadId, path: fx.secretPdfPath },
        }).pipe(Effect.flip);
        assert.strictEqual(absMediaError._tag, "EnvironmentAuthorizationError");

        // Home-relative ~/ media-file outside known folders
        const homeMediaError = yield* reader[WS_METHODS.assetsCreateUrl]({
          resource: { _tag: "media-file", threadId: fx.threadId, path: "~/private.pdf" },
        }).pipe(Effect.flip);
        assert.strictEqual(homeMediaError._tag, "EnvironmentAuthorizationError");

        // Relative traversal media-file escaping the thread workspace
        const relEscapeError = yield* reader[WS_METHODS.assetsCreateUrl]({
          resource: {
            _tag: "media-file",
            threadId: fx.threadId,
            path: `../${path.basename(fx.siblingOutsidePdfPath)}`,
          },
        }).pipe(Effect.flip);
        assert.strictEqual(relEscapeError._tag, "EnvironmentAuthorizationError");

        if (symlinksSupported) {
          const symlinkMediaError = yield* reader[WS_METHODS.assetsCreateUrl]({
            resource: { _tag: "media-file", threadId: fx.threadId, path: fx.symlinkPdfInProject },
          }).pipe(Effect.flip);
          assert.strictEqual(symlinkMediaError._tag, "EnvironmentAuthorizationError");
        }

        // draft-workspace-file with arbitrary cwd outside known folders (blocked for restricted session)
        const draftCwdError = yield* reader[WS_METHODS.assetsCreateUrl]({
          resource: { _tag: "draft-workspace-file", cwd: fx.outsideDir, path: "taxes.pdf" },
        }).pipe(Effect.flip);
        assert.strictEqual(draftCwdError._tag, "AssetWorkspacePathValidationError");

        // draft-workspace-file with absolute path outside known folders (blocked for read-only)
        const draftAbsError = yield* reader[WS_METHODS.assetsCreateUrl]({
          resource: {
            _tag: "draft-workspace-file",
            cwd: fx.projectRoot,
            path: fx.secretPdfPath,
          },
        }).pipe(Effect.flip);
        assert.strictEqual(draftAbsError._tag, "EnvironmentAuthorizationError");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("saves a pending upload only for an owner who can upload and edit", () =>
    Effect.gen(function* () {
      const fx = yield* makeFixture;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = fx.projectRoot;
      const attachmentId = createPendingAttachmentId(".bin");
      const bytes = new Uint8Array(256 * 1024 + 1);
      bytes.set([0, 255, 128, 1]);
      bytes[bytes.length - 1] = 9;
      yield* fs.writeFile(path.join(fx.attachmentsDir, attachmentId + ".bin"), bytes);
      const input = {
        cwd,
        relativePath: "src/photo.bin",
        upload: { attachmentId, sizeBytes: bytes.length },
      };
      const target = path.join(cwd, input.relativePath);
      for (const client of [
        yield* fx.makeClient(FULL_SCOPES),
        yield* fx.makeClient(RESTRICTED_READ_WRITE_SCOPES, { isOwner: true }),
        yield* fx.makeClient(
          FULL_SCOPES.filter((s) => s !== AuthFilesystemWriteScope),
          { isOwner: true },
        ),
      ]) {
        const error = yield* client[WS_METHODS.projectsWriteFile](input).pipe(Effect.flip);
        assert.strictEqual(error._tag, "EnvironmentAuthorizationError");
      }
      assert.isFalse(yield* fs.exists(target));
      const owner = yield* fx.makeClient(FULL_SCOPES, { isOwner: true });
      const write = owner[WS_METHODS.projectsWriteFile];
      const results = yield* Effect.all([write(input), write(input)], { concurrency: 2 });
      assert.strictEqual(results.filter((r) => r.conflict).length, 1);
      assert.isTrue(Buffer.from(yield* fs.readFile(target)).equals(bytes));
      // Like any file made here, not the private mode of the copy in progress.
      const plain = path.join(cwd, "plain");
      yield* fs.writeFileString(plain, "");
      assert.strictEqual((yield* fs.stat(target)).mode, (yield* fs.stat(plain)).mode);

      const replace = { ...input, relativePath: "src/app.ts" };
      const asked = yield* write(replace);
      assert.isString(asked.conflict?.revision);
      assert.strictEqual(yield* fs.readFileString(fx.projectFilePath), "export const ok = true;\n");
      yield* writeFile(fx.projectFilePath, "a later edit");
      const again = yield* write({ ...replace, ifRevision: asked.conflict!.revision! });
      assert.notStrictEqual(again.conflict?.revision, asked.conflict?.revision);
      assert.strictEqual(yield* fs.readFileString(fx.projectFilePath), "a later edit");
      yield* write({ ...replace, ifRevision: again.conflict!.revision! });
      assert.isTrue(Buffer.from(yield* fs.readFile(fx.projectFilePath)).equals(bytes));
      yield* write({ ...input, relativePath: "empty", upload: null });
      assert.strictEqual((yield* fs.stat(path.join(cwd, "empty"))).size, 0n);

      yield* write({ ...input, relativePath: "../outside" }).pipe(Effect.flip);
      yield* write({
        ...input,
        relativePath: "src/broken",
        upload: { attachmentId, sizeBytes: 5 },
      }).pipe(Effect.flip);
      assert.isFalse(yield* fs.exists(path.join(cwd, "src/broken")));
      if (symlinksSupported) {
        yield* write({ ...input, relativePath: "leak-dir/new.bin" }).pipe(Effect.flip);
        assert.isFalse(yield* fs.exists(path.join(fx.outsideDir, "new.bin")));
        yield* fs.symlink(target, path.join(cwd, "alias"));
        assert.deepStrictEqual((yield* write({ ...input, relativePath: "alias" })).conflict, {});
      }
      assert.deepStrictEqual((yield* fs.readDirectory(path.join(cwd, "src"))).sort(), [
        "app.ts",
        "photo.bin",
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("gives a ticket to save any file to the owner's own login alone", () =>
    Effect.gen(function* () {
      const fx = yield* makeFixture;
      const ask = (path: string, save: boolean) => ({
        resource: {
          _tag: "media-file" as const,
          threadId: fx.threadId,
          path,
          ...(save ? { save: true as const } : {}),
        },
      });
      const others = [
        // A device with fewer rights.
        ["read-only", yield* fx.makeClient(READ_ONLY_SCOPES)],
        ["read and write", yield* fx.makeClient(RESTRICTED_READ_WRITE_SCOPES)],
        // A linked computer, an agent's login or a paired client: full scopes, not the owner.
        ["full scopes", yield* fx.makeClient(FULL_SCOPES)],
        // Even the owner's login gets nothing new without the operate scope.
        ["owner, read-only", yield* fx.makeClient(READ_ONLY_SCOPES, { isOwner: true })],
      ] as const;
      for (const [name, client] of others) {
        // Neither a secret outside, nor a file inside the project they may preview.
        for (const path of [fx.secretKeyPath, fx.projectFilePath, fx.projectPdfPath]) {
          const error = yield* client[WS_METHODS.assetsCreateUrl](ask(path, true)).pipe(
            Effect.flip,
          );
          assert.include(
            ["EnvironmentAuthorizationError", "AssetFileSaveError"],
            error._tag,
            `${name}: ${path}`,
          );
          if (error._tag === "AssetFileSaveError") assert.strictEqual(error.reason, "not_owner");
        }
        // What they could open before still opens, and nothing else does.
        const preview = yield* client[WS_METHODS.assetsCreateUrl](ask(fx.projectPdfPath, false));
        assert.match(preview.relativeUrl, /^\/api\/assets\//);
        const key = yield* client[WS_METHODS.assetsCreateUrl](ask(fx.secretKeyPath, false)).pipe(
          Effect.flip,
        );
        assert.include(
          ["EnvironmentAuthorizationError", "AssetPreviewTypeValidationError"],
          key._tag,
        );
      }
      // Asked for together with others, it is refused the same way.
      const linked = yield* fx.makeClient(FULL_SCOPES);
      const { answers } = yield* linked[WS_METHODS.assetsCreateUrls]({
        resources: [ask(fx.secretKeyPath, true).resource, ask(fx.projectPdfPath, false).resource],
      });
      assert.deepStrictEqual(
        answers.map((answer) => (answer._tag === "url" ? "url" : answer.error._tag)),
        ["AssetFileSaveError", "url"],
      );

      const owner = yield* fx.makeClient(FULL_SCOPES, { isOwner: true });
      for (const path of [fx.secretKeyPath, fx.projectFilePath, "src/app.ts"]) {
        const ticket = yield* owner[WS_METHODS.assetsCreateUrl](ask(path, true));
        assert.match(ticket.relativeUrl, /^\/api\/assets\/.+\/download$/);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "attack: read-only session cannot probe outside host file metadata via filesystem.getMetadata",
    () =>
      Effect.gen(function* () {
        const fx = yield* makeFixture;
        const reader = yield* fx.makeClient(READ_ONLY_SCOPES);

        const result = yield* reader[WS_METHODS.filesystemGetMetadata]({
          paths: [fx.secretKeyPath, fx.projectFilePath],
        });
        assert.strictEqual(result.entries[0], null);
        assert.deepStrictEqual(result.entries[1], { kind: "file", byteLength: 24 });
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "owner full session still opens absolute temp-folder files and edits inside projects, worktrees, and scratch folders",
    () =>
      Effect.gen(function* () {
        const fx = yield* makeFixture;
        const full = yield* fx.makeClient(FULL_SCOPES);

        // Absolute temp-folder file read works for full session
        const tempRead = yield* full[WS_METHODS.projectsReadFile]({
          cwd: fx.projectRoot,
          relativePath: fx.tempReportPath,
        });
        assert.strictEqual(tempRead.contents, "# Agent summary\n");

        // Absolute temp-folder media preview works for full session
        const tempMedia = yield* full[WS_METHODS.assetsCreateUrl]({
          resource: { _tag: "media-file", threadId: fx.threadId, path: fx.tempImagePath },
        });
        assert.match(tempMedia.relativeUrl, /^\/api\/assets\//);

        // Metadata for absolute temp-folder file works for full session
        const meta = yield* full[WS_METHODS.filesystemGetMetadata]({ paths: [fx.tempReportPath] });
        assert.deepStrictEqual(meta.entries, [{ kind: "file", byteLength: 16 }]);

        // File editor writes inside registered project, managed worktree, thread worktree, and scratch folder
        for (const cwd of [
          fx.projectRoot,
          fx.managedWorktreeRoot,
          fx.threadWorktreeRoot,
          fx.scratchThreadFolder,
        ]) {
          const write = yield* full[WS_METHODS.projectsWriteFile]({
            cwd,
            relativePath: "edited.txt",
            contents: `saved in ${cwd}`,
          });
          assert.strictEqual(write.relativePath, "edited.txt");
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "read-only session still reads inside registered projects, worktrees, scratch folders, and attachmentsDir",
    () =>
      Effect.gen(function* () {
        const fx = yield* makeFixture;
        const reader = yield* fx.makeClient(READ_ONLY_SCOPES);

        const relProject = yield* reader[WS_METHODS.projectsReadFile]({
          cwd: fx.projectRoot,
          relativePath: "src/app.ts",
        });
        assert.strictEqual(relProject.contents, "export const ok = true;\n");

        for (const [allowedPath, expected] of [
          [fx.projectFilePath, "export const ok = true;\n"],
          [fx.managedWorktreeFilePath, "managed worktree\n"],
          [fx.threadWorktreeFilePath, "thread worktree\n"],
          [fx.scratchFilePath, "scratch note\n"],
          [fx.attachmentFilePath, "attachment payload\n"],
        ] as const) {
          const read = yield* reader[WS_METHODS.projectsReadFile]({
            cwd: fx.projectRoot,
            relativePath: allowedPath,
          });
          assert.strictEqual(read.contents, expected);
        }

        // Listing inside a registered project still works
        const listed = yield* reader[WS_METHODS.projectsListEntries]({
          cwd: fx.projectRoot,
          directoryPath: "",
        });
        assert.isTrue(listed.entries.some((entry) => entry.path === "src"));

        // Media preview inside a registered project still works for read-only session
        const projectMedia = yield* reader[WS_METHODS.assetsCreateUrl]({
          resource: { _tag: "media-file", threadId: fx.threadId, path: fx.projectPdfPath },
        });
        assert.match(projectMedia.relativeUrl, /^\/api\/assets\//);

        // Asked for together, a file outside is still refused, and only that one.
        const { answers } = yield* reader[WS_METHODS.assetsCreateUrls]({
          resources: [fx.secretPdfPath, fx.projectPdfPath].map((filePath) => ({
            _tag: "media-file" as const,
            threadId: fx.threadId,
            path: filePath,
          })),
        });
        assert.deepStrictEqual(
          answers.map((answer) => (answer._tag === "url" ? answer._tag : answer.error._tag)),
          ["EnvironmentAuthorizationError", "url"],
        );

        // Restricted filesystem:write session still edits inside registered project, worktrees, and scratch folder
        const writer = yield* fx.makeClient(RESTRICTED_READ_WRITE_SCOPES);
        for (const cwd of [
          fx.projectRoot,
          fx.managedWorktreeRoot,
          fx.threadWorktreeRoot,
          fx.scratchThreadFolder,
        ]) {
          const write = yield* writer[WS_METHODS.projectsWriteFile]({
            cwd,
            relativePath: "restricted-edit.txt",
            contents: `saved in ${cwd}`,
          });
          assert.strictEqual(write.relativePath, "restricted-edit.txt");
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  describe("full session with orchestration:operate", () => {
    it.effect("projects.listEntries succeeds in an unregistered cwd", () =>
      Effect.gen(function* () {
        const fx = yield* makeFixture;
        const full = yield* fx.makeClient(FULL_SCOPES);

        const listed = yield* full[WS_METHODS.projectsListEntries]({
          cwd: fx.outsideDir,
          directoryPath: "",
        });
        assert.isTrue(listed.entries.some((entry) => entry.path === "id_ed25519"));
      }).pipe(Effect.provide(NodeServices.layer)),
    );

    it.live("projects.searchEntries succeeds in an unregistered cwd", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fx = yield* makeFixture;
          const full = yield* fx.makeClient(FULL_SCOPES);

          const searched = yield* full[WS_METHODS.projectsSearchEntries]({
            cwd: fx.outsideDir,
            query: "id_ed25519",
            limit: 10,
          });
          assert.isTrue(searched.entries.some((entry) => entry.path === "id_ed25519"));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    );

    it.live("projects.searchContents succeeds in an unregistered cwd", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fx = yield* makeFixture;
          const full = yield* fx.makeClient(FULL_SCOPES);

          const matches = yield* full[WS_METHODS.projectsSearchContents]({
            cwd: fx.outsideDir,
            query: "SECRET-TOKEN-123",
            limit: 10,
            caseSensitive: true,
            wholeWord: false,
            useRegex: false,
          });
          assert.isTrue(matches.matches.some((match) => match.path === "id_ed25519"));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    );

    it.effect("projects.writeFile succeeds in an unregistered cwd", () =>
      Effect.gen(function* () {
        const fx = yield* makeFixture;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const full = yield* fx.makeClient(FULL_SCOPES);

        const written = yield* full[WS_METHODS.projectsWriteFile]({
          cwd: fx.outsideDir,
          relativePath: "unregistered-edit.txt",
          contents: "owner write",
        });
        assert.strictEqual(written.relativePath, "unregistered-edit.txt");
        assert.strictEqual(
          yield* fs.readFileString(path.join(fx.outsideDir, "unregistered-edit.txt")),
          "owner write",
        );
      }).pipe(Effect.provide(NodeServices.layer)),
    );

    it.effect("assets.createUrl draft-workspace-file succeeds in an unregistered cwd", () =>
      Effect.gen(function* () {
        const fx = yield* makeFixture;
        const full = yield* fx.makeClient(FULL_SCOPES);

        const relDraft = yield* full[WS_METHODS.assetsCreateUrl]({
          resource: { _tag: "draft-workspace-file", cwd: fx.outsideDir, path: "taxes.pdf" },
        });
        assert.match(relDraft.relativeUrl, /^\/api\/assets\//);

        const absDraft = yield* full[WS_METHODS.assetsCreateUrl]({
          resource: { _tag: "draft-workspace-file", cwd: fx.outsideDir, path: fx.secretPdfPath },
        });
        assert.match(absDraft.relativeUrl, /^\/api\/assets\//);
      }).pipe(Effect.provide(NodeServices.layer)),
    );

    it.live("makes zero WorkspaceScope lookups across every file and asset method", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fx = yield* makeFixture;
          const failingScope: WorkspaceScope.WorkspaceScope["Service"] = {
            allowedRoots: Effect.die(
              "unexpected WorkspaceScope.allowedRoots lookup for full session",
            ),
            assertWorkspaceCwd: () =>
              Effect.die("unexpected WorkspaceScope.assertWorkspaceCwd lookup for full session"),
            isReadPathAllowed: () =>
              Effect.die("unexpected WorkspaceScope.isReadPathAllowed lookup for full session"),
            resolveReadPath: () =>
              Effect.die("unexpected WorkspaceScope.resolveReadPath lookup for full session"),
          };
          const full = yield* fx.makeClient(FULL_SCOPES, { workspaceScope: failingScope });

          assert.isTrue(
            (yield* full[WS_METHODS.projectsListEntries]({
              cwd: fx.outsideDir,
              directoryPath: "",
            })).entries.some((entry) => entry.path === "id_ed25519"),
          );
          assert.isTrue(
            (yield* full[WS_METHODS.projectsSearchEntries]({
              cwd: fx.outsideDir,
              query: "id_ed25519",
              limit: 10,
            })).entries.some((entry) => entry.path === "id_ed25519"),
          );
          assert.isTrue(
            (yield* full[WS_METHODS.projectsSearchContents]({
              cwd: fx.outsideDir,
              query: "SECRET-TOKEN-123",
              limit: 10,
              caseSensitive: true,
              wholeWord: false,
              useRegex: false,
            })).matches.some((match) => match.path === "id_ed25519"),
          );
          assert.strictEqual(
            (yield* full[WS_METHODS.projectsReadFile]({
              cwd: fx.outsideDir,
              relativePath: "id_ed25519",
            })).contents,
            "BEGIN PRIVATE KEY SECRET-TOKEN-123\n",
          );
          assert.strictEqual(
            (yield* full[WS_METHODS.projectsReadFile]({
              cwd: fx.projectRoot,
              relativePath: fx.tempReportPath,
            })).contents,
            "# Agent summary\n",
          );
          assert.strictEqual(
            (yield* full[WS_METHODS.projectsWriteFile]({
              cwd: fx.outsideDir,
              relativePath: "zero-lookup.txt",
              contents: "fast path",
            })).relativePath,
            "zero-lookup.txt",
          );
          assert.deepStrictEqual(
            (yield* full[WS_METHODS.filesystemGetMetadata]({ paths: [fx.tempReportPath] })).entries,
            [{ kind: "file", byteLength: 16 }],
          );
          assert.isTrue(
            (yield* full[WS_METHODS.filesystemBrowse]({
              partialPath: `${fx.homeDir}/`,
            })).parentPath === fx.homeDir,
          );
          assert.match(
            (yield* full[WS_METHODS.assetsCreateUrl]({
              resource: { _tag: "media-file", threadId: fx.threadId, path: fx.tempImagePath },
            })).relativeUrl,
            /^\/api\/assets\//,
          );
          assert.match(
            (yield* full[WS_METHODS.assetsCreateUrl]({
              resource: { _tag: "media-file", threadId: fx.threadId, path: "docs/guide.pdf" },
            })).relativeUrl,
            /^\/api\/assets\//,
          );
          assert.match(
            (yield* full[WS_METHODS.assetsCreateUrl]({
              resource: { _tag: "draft-workspace-file", cwd: fx.outsideDir, path: "taxes.pdf" },
            })).relativeUrl,
            /^\/api\/assets\//,
          );
          assert.match(
            (yield* full[WS_METHODS.assetsCreateUrl]({
              resource: {
                _tag: "draft-workspace-file",
                cwd: fx.outsideDir,
                path: fx.secretPdfPath,
              },
            })).relativeUrl,
            /^\/api\/assets\//,
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    );
  });

  it.effect(
    "WorkspaceScope rejects filesystem roots, warm-pool folders, parent worktreesDir, and dangling symlinks",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-scope-edge-base-" });
        const projectRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-scope-edge-project-",
        });
        const outsideDir = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-scope-edge-outside-",
        });

        const configLayer = ServerConfig.layerTest(projectRoot, baseDir);
        const config = yield* ServerConfig.ServerConfig.pipe(Effect.provide(configLayer));
        const warmDir = path.join(config.worktreesDir, ".warm-worktrees", "slot-1");
        const parkedDir = path.join(config.worktreesDir, ".parked", "slot-2");
        const realWorktree = path.join(config.worktreesDir, "repo", "wt-1");
        yield* fs.makeDirectory(warmDir, { recursive: true });
        yield* fs.makeDirectory(parkedDir, { recursive: true });
        yield* fs.makeDirectory(realWorktree, { recursive: true });

        const rootLink = path.join(baseDir, "root-link");
        const danglingLink = path.join(projectRoot, "dangling.txt");
        if (symlinksSupported) {
          yield* fs.symlink("/", rootLink);
          yield* fs.symlink(path.join(outsideDir, "never-existed"), danglingLink);
        }

        const scopeLayer = WorkspaceScope.layer.pipe(
          Layer.provide(
            Layer.mock(ProjectStore.ProjectStoreV2)({
              listShells: () =>
                Effect.succeed([
                  {
                    id: ProjectId.make("p1"),
                    title: "Project",
                    workspaceRoot: projectRoot,
                    defaultModelSelection: null,
                    scripts: [],
                    createdAt: "2026-01-01T00:00:00.000Z",
                    updatedAt: "2026-01-01T00:00:00.000Z",
                  },
                ]),
            }),
          ),
          Layer.provide(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadWorktreePaths: () => Effect.succeed([]),
            }),
          ),
          Layer.provide(
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              scratchRoot: Effect.succeed(Option.none()),
              namedProjectsRoot: path.join(baseDir, "projects"),
            }),
          ),
          Layer.provide(
            ServerSettings.ServerSettingsService.layerTest({
              worktreesDirectory: symlinksSupported ? rootLink : "/",
              previousWorktreesDirectories: ["/"],
            }),
          ),
          Layer.provide(configLayer),
          Layer.provide(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const scope = yield* WorkspaceScope.WorkspaceScope;
          // Root-link / "/" never grants access to outsideDir
          assert.isFalse(yield* scope.isReadPathAllowed(path.join(outsideDir, "missing.txt")));
          // Parent worktreesDir and private warm/parked pool dirs are rejected
          for (const forbidden of [config.worktreesDir, warmDir, parkedDir]) {
            const err = yield* scope.assertWorkspaceCwd(forbidden).pipe(Effect.flip);
            assert.strictEqual(err._tag, "WorkspaceRootOutsideAllowedScopeError");
          }
          // Real worktree under worktreesDir is allowed
          const allowed = yield* scope.assertWorkspaceCwd(realWorktree);
          assert.strictEqual(allowed, yield* fs.realPath(realWorktree));
          // Dangling symlink inside project is rejected (never resolves to projectRoot)
          if (symlinksSupported) {
            assert.isFalse(yield* scope.isReadPathAllowed(danglingLink));
          }
        }).pipe(Effect.provide(scopeLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("WorkspaceScope rejects an unclaimed spare worktree until the pool releases it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-scope-spare-base-" });
      const projectRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-scope-spare-project-" });
      const configLayer = ServerConfig.layerTest(projectRoot, baseDir);
      const config = yield* ServerConfig.ServerConfig.pipe(Effect.provide(configLayer));
      yield* fs.makeDirectory(config.worktreesDir, { recursive: true });
      const worktreesDir = yield* fs.realPath(config.worktreesDir);
      const spare = path.join(worktreesDir, "repo", "t3-spare");
      const spareFile = path.join(spare, "README.md");
      yield* writeFile(spareFile, "spare\n");
      const marker = path.join(
        worktreesDir,
        WARM_WORKTREES_DIRECTORY,
        recycledWorktreeRecordName(spare, worktreesDir, path)!,
      );
      yield* writeFile(marker, "{}");

      const scopeLayer = WorkspaceScope.layer.pipe(
        Layer.provide(
          Layer.mock(ProjectStore.ProjectStoreV2)({ listShells: () => Effect.succeed([]) }),
        ),
        Layer.provide(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThreadWorktreePaths: () => Effect.succeed([]),
          }),
        ),
        Layer.provide(
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            scratchRoot: Effect.succeed(Option.none()),
            namedProjectsRoot: path.join(baseDir, "projects"),
          }),
        ),
        Layer.provide(ServerSettings.ServerSettingsService.layerTest({})),
        Layer.provide(configLayer),
        Layer.provide(NodeServices.layer),
      );

      yield* Effect.gen(function* () {
        const scope = yield* WorkspaceScope.WorkspaceScope;
        const err = yield* scope.assertWorkspaceCwd(spare).pipe(Effect.flip);
        assert.strictEqual(err._tag, "WorkspaceRootOutsideAllowedScopeError");
        assert.isFalse(yield* scope.isReadPathAllowed(spareFile));
        // A published claim removes the pool record; the checkout is then an ordinary worktree.
        yield* fs.remove(marker);
        assert.strictEqual(yield* scope.assertWorkspaceCwd(spare), spare);
        assert.isTrue(yield* scope.isReadPathAllowed(spareFile));
      }).pipe(Effect.provide(scopeLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "attack: blocks a restricted session from reading or writing an unclaimed spare via its repo worktree container",
    () =>
      Effect.gen(function* () {
        const fx = yield* makeFixture;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const repoContainer = path.dirname(fx.managedWorktreeRoot);
        const worktreesDir = yield* fs.realPath(path.dirname(repoContainer));
        const spare = path.join(worktreesDir, "repo", "t3-spare");
        const spareFile = path.join(spare, "README.md");
        yield* writeFile(spareFile, "spare secret\n");
        const marker = path.join(
          worktreesDir,
          WARM_WORKTREES_DIRECTORY,
          recycledWorktreeRecordName(spare, worktreesDir, path)!,
        );
        yield* writeFile(marker, "{}");

        const restricted = yield* fx.makeClient(RESTRICTED_READ_WRITE_SCOPES);
        const readError = yield* restricted[WS_METHODS.projectsReadFile]({
          cwd: path.join(worktreesDir, "repo"),
          relativePath: "t3-spare/README.md",
        }).pipe(Effect.flip);
        assert.strictEqual(readError._tag, "EnvironmentAuthorizationError");

        const writeError = yield* restricted[WS_METHODS.projectsWriteFile]({
          cwd: path.join(worktreesDir, "repo"),
          relativePath: "t3-spare/poison.txt",
          contents: "poisoned",
        }).pipe(Effect.flip);
        assert.strictEqual(writeError._tag, "ProjectWriteFileError");
        assert.isFalse(yield* fs.exists(path.join(spare, "poison.txt")));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
