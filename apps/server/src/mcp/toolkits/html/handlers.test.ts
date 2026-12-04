import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ProviderInstanceId, ThreadId, type RuntimeMode } from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ServerConfig from "../../../config.ts";
import * as HtmlRender from "../../../htmlRender/HtmlRender.ts";
import * as PreviewBrowser from "../../../preview/PreviewBrowser.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as Handlers from "./handlers.ts";
import { HtmlToolkit } from "./tools.ts";

const threadId = ThreadId.make("thread-html-access");
const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("html-access"),
  requestNamespace: "html-access",
  thread: {
    threadId,
    providerSessionId: "session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(),
  issuedAt: 0,
};

it.effect.each([
  "approval-required",
  "auto-accept-edits",
  "auto",
  "guest",
  "share",
  "external",
  "stopped",
  "both",
  "neither",
] as const)("refuses %s path calls before any file or project access", (kind) =>
  Effect.gen(function* () {
    const outside = ["guest", "share", "external"].includes(kind);
    const dependencies = Layer.mergeAll(
      Layer.succeed(
        McpInvocationContext.McpInvocationContext,
        outside
          ? {
              ...scope,
              thread: undefined,
              client:
                kind === "external"
                  ? { sessionId: "external", label: "external", access: "full-access" }
                  : undefined,
            }
          : scope,
      ),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: () =>
          Effect.succeed(
            liveThreadShell(threadId, {
              runtimeMode: ["approval-required", "auto-accept-edits", "auto"].includes(kind)
                ? (kind as RuntimeMode)
                : "full-access",
              ...(kind === "stopped" ? { activeRunId: null } : {}),
            }),
          ),
      }),
      // Missing methods fail if the refusal accidentally reaches either service.
      Layer.mock(HtmlRender.HtmlRender)({}),
      Layer.mock(ProjectService.ProjectService)({}),
    );
    const toolkit = yield* HtmlToolkit.pipe(
      Effect.provide(
        Layer.merge(
          McpToolAccess.HandlersLayer.layer(Handlers.layerPreview),
          McpToolAccess.HandlersLayer.layer(Handlers.layerRender),
        ).pipe(Layer.provide(dependencies)),
      ),
    );
    const input =
      kind === "neither"
        ? {}
        : { path: "/workspace/page.html", ...(kind === "both" ? { html: "<html/>" } : {}) };
    for (const name of ["html_preview", "html_render"] as const) {
      const call = toolkit
        .handle(name, { ...input, title: "Page", height: 240 })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      const result =
        name === "html_preview" ? yield* call.pipe(Effect.flip) : (yield* call).at(-1)?.result;
      expect(result).toMatchObject({
        _tag: "OrchestratorMcpFailure",
        code: outside
          ? "thread_credential_required"
          : kind === "stopped"
            ? "parent_not_active"
            : kind === "both" || kind === "neither"
              ? "invalid_request"
              : "capability_denied",
      });
    }
  }),
);

// 1x1 PNG
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

it.effect.each(["approval-required", "auto-accept-edits", "auto"] as const)(
  "restricted %s chat can inline workspace and attachment images but refuses outside images and escaping symlinks",
  (runtimeMode) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-html-ws-" });
      const outsideDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-html-outside-" });
      const ownImage = path.join(workspaceDir, "screenshot.png");
      const outsideImage = path.join(outsideDir, "secret.png");
      const symlinkImage = path.join(workspaceDir, "escape.png");
      yield* fs.writeFile(ownImage, TINY_PNG);
      yield* fs.writeFile(outsideImage, TINY_PNG);
      yield* fs.symlink(outsideImage, symlinkImage);

      const configLayer = ServerConfig.layerTest(workspaceDir, { prefix: "t3-html-cfg-" });
      const dependencies = Layer.mergeAll(
        Layer.succeed(McpInvocationContext.McpInvocationContext, scope),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: () =>
            Effect.succeed({
              ...liveThreadShell(threadId, { runtimeMode }),
              worktreePath: workspaceDir,
            }),
        }),
        configLayer,
        HtmlRender.layer.pipe(
          Layer.provide(configLayer),
          Layer.provide(
            Layer.mock(PreviewBrowser.PreviewBrowser)({
              installed: Effect.succeed(Option.none()),
            }),
          ),
          Layer.provide(
            Layer.mock(McpProviderSessions.McpProviderSessions)({
              recordHtmlRender: () => Effect.void,
              takeHtmlRender: () => Effect.succeed(undefined),
            }),
          ),
          Layer.provide(NodeServices.layer),
        ),
        Layer.mock(ProjectService.ProjectService)({}),
      );

      yield* Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        yield* fs.makeDirectory(config.attachmentsDir, { recursive: true });
        const attachmentImage = path.join(config.attachmentsDir, "attached.png");
        yield* fs.writeFile(attachmentImage, TINY_PNG);

        const toolkit = yield* HtmlToolkit.pipe(
          Effect.provide(
            Layer.merge(
              McpToolAccess.HandlersLayer.layer(Handlers.layerPreview),
              McpToolAccess.HandlersLayer.layer(Handlers.layerRender),
            ),
          ),
        );

        const render = (html: string) =>
          toolkit
            .handle("html_render", { html, title: "Page", height: 240 })
            .pipe(Stream.unwrap, Stream.runCollect)
            .pipe(Effect.map((items) => items.at(-1)?.result));

        // Own workspace image and attachment image both succeed.
        expect(yield* render(`<img src="${ownImage}">`)).toMatchObject({
          htmlRender: { title: "Page" },
        });
        expect(yield* render(`<img src="${attachmentImage}">`)).toMatchObject({
          htmlRender: { title: "Page" },
        });

        // Outside image and symlink escaping workspace are refused with a truthful one-sentence message.
        for (const blocked of [outsideImage, symlinkImage]) {
          const result = yield* render(`<img src="${blocked}">`);
          expect(result).toMatchObject({
            _tag: "OrchestratorMcpFailure",
            code: "capability_denied",
            message: "Images outside this chat's folder need a full-access chat.",
          });
        }

        // html_preview refuses outside images too, before touching the browser.
        const previewFailure = yield* toolkit
          .handle("html_preview", { html: `<img src="${outsideImage}">` })
          .pipe(Stream.unwrap, Stream.runCollect, Effect.flip);
        expect(previewFailure).toMatchObject({
          _tag: "OrchestratorMcpFailure",
          code: "capability_denied",
          message: "Images outside this chat's folder need a full-access chat.",
        });
      }).pipe(Effect.provide(dependencies));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "restricted chat without worktreePath uses project workspaceRoot; full-access allows outside images",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const projectDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-html-proj-" });
      const outsideDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-html-full-" });
      const projectImage = path.join(projectDir, "chart.png");
      const outsideImage = path.join(outsideDir, "outside.png");
      yield* fs.writeFile(projectImage, TINY_PNG);
      yield* fs.writeFile(outsideImage, TINY_PNG);

      const runWith = (runtimeMode: RuntimeMode, imagePath: string) =>
        Effect.gen(function* () {
          const dependencies = Layer.mergeAll(
            Layer.succeed(McpInvocationContext.McpInvocationContext, scope),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: () =>
                Effect.succeed({
                  ...liveThreadShell(threadId, { runtimeMode }),
                  worktreePath: null,
                }),
            }),
            HtmlRender.layer.pipe(
              Layer.provide(ServerConfig.layerTest(projectDir, { prefix: "t3-html-proj-cfg-" })),
              Layer.provide(
                Layer.mock(PreviewBrowser.PreviewBrowser)({
                  installed: Effect.succeed(Option.none()),
                }),
              ),
              Layer.provide(
                Layer.mock(McpProviderSessions.McpProviderSessions)({
                  recordHtmlRender: () => Effect.void,
                  takeHtmlRender: () => Effect.succeed(undefined),
                }),
              ),
              Layer.provide(NodeServices.layer),
            ),
            Layer.mock(ProjectService.ProjectService)({
              getById: () => Effect.succeed(Option.some({ workspaceRoot: projectDir } as never)),
            }),
          );
          const toolkit = yield* HtmlToolkit.pipe(
            Effect.provide(
              Layer.merge(
                McpToolAccess.HandlersLayer.layer(Handlers.layerPreview),
                McpToolAccess.HandlersLayer.layer(Handlers.layerRender),
              ).pipe(Layer.provide(dependencies)),
            ),
          );
          return (yield* toolkit
            .handle("html_render", { html: `<img src="${imagePath}">`, title: "Page", height: 240 })
            .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies))).at(-1)?.result;
        });

      expect(yield* runWith("auto", projectImage)).toMatchObject({ htmlRender: { title: "Page" } });
      expect(yield* runWith("auto", outsideImage)).toMatchObject({
        _tag: "OrchestratorMcpFailure",
        code: "capability_denied",
        message: "Images outside this chat's folder need a full-access chat.",
      });
      expect(yield* runWith("full-access", outsideImage)).toMatchObject({
        htmlRender: { title: "Page" },
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "refuses an outside image referenced through a workspace symlink followed by '..' in auto mode",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-html-ws-" });
      const outsideDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-html-outside-" });
      const secret = Buffer.concat([TINY_PNG, Buffer.from("OUTSIDE-SECRET-MARKER")]);
      yield* fs.writeFile(path.join(outsideDir, "secret.png"), secret);
      yield* fs.symlink(outsideDir, path.join(workspaceDir, "l"));
      // Lexically resolves inside workspaceDir (missing there), physically resolves to outsideDir/secret.png.
      const reference =
        path.join(workspaceDir, "l") + `/../${path.basename(outsideDir)}/secret.png`;
      expect(path.resolve(reference).startsWith(workspaceDir)).toBe(true);

      const configLayer = ServerConfig.layerTest(workspaceDir, { prefix: "t3-html-cfg-" });
      const dependencies = Layer.mergeAll(
        Layer.succeed(McpInvocationContext.McpInvocationContext, scope),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: () =>
            Effect.succeed({
              ...liveThreadShell(threadId, { runtimeMode: "auto" }),
              worktreePath: workspaceDir,
            }),
        }),
        configLayer,
        HtmlRender.layer.pipe(
          Layer.provide(configLayer),
          Layer.provide(
            Layer.mock(PreviewBrowser.PreviewBrowser)({ installed: Effect.succeed(Option.none()) }),
          ),
          Layer.provide(
            Layer.mock(McpProviderSessions.McpProviderSessions)({
              recordHtmlRender: () => Effect.void,
              takeHtmlRender: () => Effect.succeed(undefined),
            }),
          ),
          Layer.provide(NodeServices.layer),
        ),
        Layer.mock(ProjectService.ProjectService)({}),
      );
      yield* Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const toolkit = yield* HtmlToolkit.pipe(
          Effect.provide(
            Layer.merge(
              McpToolAccess.HandlersLayer.layer(Handlers.layerPreview),
              McpToolAccess.HandlersLayer.layer(Handlers.layerRender),
            ),
          ),
        );
        const result = (yield* toolkit
          .handle("html_render", { html: `<img src="${reference}">`, title: "Page", height: 240 })
          .pipe(Stream.unwrap, Stream.runCollect)).at(-1)?.result;
        expect(result).toMatchObject({
          _tag: "OrchestratorMcpFailure",
          message: expect.stringContaining("These local images could not be read:"),
        });
        const entries = yield* fs
          .readDirectory(config.attachmentsDir)
          .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
        const stored = (yield* Effect.forEach(
          entries.filter((name) => name.includes("html")),
          (name) => fs.readFileString(path.join(config.attachmentsDir, name)),
        )).join("");
        expect(stored.includes(secret.toString("base64"))).toBe(false);
      }).pipe(Effect.provide(dependencies));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
