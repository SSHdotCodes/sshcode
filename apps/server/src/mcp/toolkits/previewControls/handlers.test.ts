import { testThreadLink } from "../../McpToolAccess.testkit.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../../config.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Preview from "../../../preview/Manager.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";
import * as PreviewControlsHandlers from "./handlers.ts";
import { PreviewControlsToolkit } from "./tools.ts";

it.effect.each([
  { name: "project opt-in", globalAccess: false, projectAccess: true },
  { name: "project opt-out", globalAccess: true, projectAccess: false },
])("list and close respect the credential for a $name", ({ globalAccess, projectAccess }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const projectId = ProjectId.make("preview-controls-project");
      const threadId = ThreadId.make("preview-controls-thread");
      const settings = {
        ...DEFAULT_SERVER_SETTINGS,
        enableAgentBrowserAccess: globalAccess,
        projectSettingsOverrides: {
          [projectId]: { enableAgentBrowserAccess: projectAccess },
        },
      };
      const effective = resolveProjectSettings(settings, projectId).settings;
      const scope: McpInvocationContext.McpInvocationScope = {
        environmentId: EnvironmentId.make("preview-controls-environment"),
        requestNamespace: "preview-controls-provider-session",
        thread: {
          threadId,
          providerSessionId: "preview-controls-provider-session",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(effective.enableAgentBrowserAccess ? ["preview"] : []),
        issuedAt: 0,
      };
      const manager = yield* Preview.make.pipe(
        Effect.provide(
          Layer.merge(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-preview-controls-" }).pipe(
              Layer.provide(NodeServices.layer),
            ),
            NodeCrypto.layer,
          ),
        ),
      );
      const tab = yield* manager.open({ threadId, url: "http://localhost:3000" });
      const layerDependencies = Layer.mergeAll(
        PreviewAutomationBroker.layer.pipe(Layer.provide(NodeServices.layer)),
        Layer.succeed(Preview.PreviewManager, manager),
        Layer.succeed(McpInvocationContext.McpInvocationContext, scope),
        McpToolAccessTestkit.liveThreadsLayer,
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.succeed(settings),
        }),
      );
      const toolkit = yield* PreviewControlsToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(PreviewControlsHandlers.layer).pipe(
            Layer.provide(layerDependencies),
          ),
        ),
      );
      const listed = yield* toolkit
        .handle("t3_preview_list", {})
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(layerDependencies));
      const closed = yield* toolkit
        .handle("t3_preview_close", { tabId: tab.tabId })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(layerDependencies));
      if (projectAccess) {
        expect(listed.at(-1)?.result).toMatchObject({ sessions: [tab], nextCursor: null });
        expect(closed.at(-1)?.result).toEqual({});
        expect((yield* manager.list({ threadId })).sessions).toEqual([]);
      } else {
        for (const result of [listed, closed]) {
          expect(result.at(-1)?.result).toMatchObject({
            _tag: "PreviewAutomationUnavailableError",
            capability: "preview",
            threadId,
          });
        }
        expect((yield* manager.list({ threadId })).sessions).toEqual([tab]);
      }
    }),
  ),
);

it.effect(
  "restricts t3_preview_list and t3_preview_close to the caller's own isolated incognito server tabs for shared/linked chats",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const threadId = ThreadId.make("preview-controls-restricted-thread");
        const environmentId = EnvironmentId.make("preview-controls-restricted-env");
        const providerSessionId = "preview-controls-restricted-session";
        const ownAgentSessionId = `${environmentId}\u0000${providerSessionId}`;
        const scope: McpInvocationContext.McpInvocationScope = {
          environmentId,
          requestNamespace: providerSessionId,
          thread: {
            threadId,
            providerSessionId,
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["preview"]),
          issuedAt: 0,
        };
        const manager = yield* Preview.make.pipe(
          Effect.provide(
            Layer.merge(
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-preview-controls-sec14-" }).pipe(
                Layer.provide(NodeServices.layer),
              ),
              NodeCrypto.layer,
            ),
          ),
        );
        // Human-opened tabs (with and without profile), desktop tab, owner-profile and default-profile
        // tabs, other session tab, and caller's own ephemeral server tabs (incognito and pre-share
        // profile-less throwaway tab).
        const humanTab = yield* manager.open({
          threadId,
          url: "https://mail.internal.example",
          runtime: "server",
          profileId: "profile-work",
        });
        const humanProfilelessTab = yield* manager.open({
          threadId,
          url: "https://human-default.internal.example",
          runtime: "server",
        });
        const desktopTab = yield* manager.open({
          threadId,
          url: "https://desktop.internal.example",
        });
        const preShareOwnerProfileTab = yield* manager.open({
          threadId,
          url: "https://preshare.internal.example",
          runtime: "server",
          automationOwner: ownAgentSessionId,
          profileId: "profile-work",
        });
        const preShareDefaultProfileTab = yield* manager.open({
          threadId,
          url: "https://preshare-default.internal.example",
          runtime: "server",
          automationOwner: ownAgentSessionId,
          profileId: "default",
        });
        const otherSessionTab = yield* manager.open({
          threadId,
          url: "https://other-session.example",
          runtime: "server",
          automationOwner: `${environmentId}\u0000other-session`,
          profileId: "incognito",
        });
        const ownIncognitoTab = yield* manager.open({
          threadId,
          url: "http://localhost:3000",
          runtime: "server",
          automationOwner: ownAgentSessionId,
          profileId: "incognito",
        });
        const ownProfilelessTab = yield* manager.open({
          threadId,
          url: "http://localhost:3001",
          runtime: "server",
          automationOwner: ownAgentSessionId,
        });

        const closedViaBroker: Array<{ tabId?: string; restrictedCaller?: boolean }> = [];
        const layerDependencies = Layer.mergeAll(
          Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({
            invoke: (request) =>
              Effect.sync(() => {
                closedViaBroker.push({
                  ...(request.tabId === undefined ? {} : { tabId: request.tabId }),
                  ...((request as { restrictedCaller?: boolean }).restrictedCaller === undefined
                    ? {}
                    : {
                        restrictedCaller: (request as { restrictedCaller?: boolean })
                          .restrictedCaller,
                      }),
                });
                return {} as never;
              }),
          }),
          Layer.succeed(Preview.PreviewManager, manager),
          Layer.succeed(McpInvocationContext.McpInvocationContext, scope),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (id) =>
              Effect.succeed({
                ...McpToolAccessTestkit.liveThreadShell(id),
                threadLink: testThreadLink(id),
              }),
            mayHaveThreadLink: () => Effect.succeed(true),
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
          }),
        );
        const toolkit = yield* PreviewControlsToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(PreviewControlsHandlers.layer).pipe(
              Layer.provide(layerDependencies),
            ),
          ),
        );

        const listed = yield* toolkit
          .handle("t3_preview_list", {})
          .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(layerDependencies));
        expect(listed.at(-1)?.result).toMatchObject({
          sessions: [ownIncognitoTab, ownProfilelessTab],
          nextCursor: null,
        });

        for (const forbidden of [
          humanTab,
          humanProfilelessTab,
          desktopTab,
          preShareOwnerProfileTab,
          preShareDefaultProfileTab,
          otherSessionTab,
        ]) {
          const refused = yield* toolkit
            .handle("t3_preview_close", { tabId: forbidden.tabId })
            .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(layerDependencies));
          expect(refused.at(-1)?.result).toMatchObject({
            _tag: "OrchestratorMcpFailure",
            code: "capability_denied",
          });
        }
        expect(closedViaBroker).toEqual([]);
        // Desktop tab and human tab must still be open in manager.
        expect((yield* manager.list({ threadId })).sessions.map((s) => s.tabId)).toContain(
          desktopTab.tabId,
        );

        const closedOwnIncognito = yield* toolkit
          .handle("t3_preview_close", { tabId: ownIncognitoTab.tabId })
          .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(layerDependencies));
        expect(closedOwnIncognito.at(-1)?.result).toEqual({});
        const closedOwnProfileless = yield* toolkit
          .handle("t3_preview_close", { tabId: ownProfilelessTab.tabId })
          .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(layerDependencies));
        expect(closedOwnProfileless.at(-1)?.result).toEqual({});
        expect(closedViaBroker).toEqual([
          { tabId: ownIncognitoTab.tabId, restrictedCaller: true },
          { tabId: ownProfilelessTab.tabId, restrictedCaller: true },
        ]);
      }),
    ),
);

it.effect(
  "skips DB reads on ordinary t3_preview_list and avoids duplicate caller load on t3_preview_close",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const threadId = ThreadId.make("preview-controls-perf-thread");
        const environmentId = EnvironmentId.make("preview-controls-perf-env");
        const providerSessionId = "preview-controls-perf-session";
        const scope: McpInvocationContext.McpInvocationScope = {
          environmentId,
          requestNamespace: providerSessionId,
          thread: {
            threadId,
            providerSessionId,
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["preview"]),
          issuedAt: 0,
        };
        const manager = yield* Preview.make.pipe(
          Effect.provide(
            Layer.merge(
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-preview-controls-perf-" }).pipe(
                Layer.provide(NodeServices.layer),
              ),
              NodeCrypto.layer,
            ),
          ),
        );
        const tab = yield* manager.open({ threadId, url: "http://localhost:3000" });
        let shellReads = 0;
        let lineageReads = 0;
        const layerDependencies = Layer.mergeAll(
          PreviewAutomationBroker.layer.pipe(Layer.provide(NodeServices.layer)),
          Layer.succeed(Preview.PreviewManager, manager),
          Layer.succeed(McpInvocationContext.McpInvocationContext, scope),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (id) =>
              Effect.sync(() => {
                shellReads++;
                return McpToolAccessTestkit.liveThreadShell(id);
              }),
            getThreadLineageNode: (id) =>
              Effect.sync(() => {
                lineageReads++;
                return McpToolAccessTestkit.liveThreadShell(id);
              }),
            mayHaveThreadLink: () => Effect.succeed(false),
          }),
        );
        const toolkit = yield* PreviewControlsToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(PreviewControlsHandlers.layer).pipe(
              Layer.provide(layerDependencies),
            ),
          ),
        );

        // Ordinary chat: t3_preview_list does 0 DB reads.
        const listed = yield* toolkit
          .handle("t3_preview_list", {})
          .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(layerDependencies));
        expect(listed.at(-1)?.result).toMatchObject({ sessions: [tab], nextCursor: null });
        expect(shellReads).toBe(0);
        expect(lineageReads).toBe(0);
      }),
    ),
);
