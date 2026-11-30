// @effect-diagnostics nodeBuiltinImport:off -- Tests run a local fake HTTP server on 127.0.0.1.
import * as NodeHttp from "node:http";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  MODELSCOPE_API_KEY_ENV,
  MODELSCOPE_QWEN_DISPLAY_NAME,
  MODELSCOPE_QWEN_INSTANCE_ID,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { AcpRegistrySettings } from "../settings.ts";
import * as AcpRegistryRuntimeCoordinator from "./AcpRegistryRuntimeCoordinator.ts";
import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";
import { AcpRegistryDriver } from "./driver.ts";
import { ModelScopeEndpoints } from "./modelscope.ts";

// Review reproducers (modelscope-review-1). Unlike modelscope.test.ts, the HTTP client here is
// wired as apps/server/src/server.ts wires it: FetchHttpClient.layer with no RequestInit. The
// driver then reuses that ambient client (provideModelScopeHttp) instead of its own
// redirect-refusing one.

const decodeSettings = Schema.decodeSync(AcpRegistrySettings);
const TEST_CREDENTIAL = "fixture-auth-credential-review";

interface Captured {
  readonly url: string;
  readonly authorization: string | undefined;
}

const startServer = (
  handler: (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => void,
) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{ server: NodeHttp.Server; baseUrl: string; requests: Array<Captured> }>(
          (resolve, reject) => {
            const requests: Array<Captured> = [];
            const server = NodeHttp.createServer((request, response) => {
              requests.push({
                url: request.url ?? "/",
                authorization: request.headers.authorization,
              });
              handler(request, response);
            });
            server.once("error", reject);
            server.listen(0, "127.0.0.1", () => {
              const address = server.address();
              if (address === null || typeof address === "string") {
                reject(new Error("Expected TCP address"));
                return;
              }
              resolve({ server, baseUrl: `http://127.0.0.1:${address.port}`, requests });
            });
          },
        ),
    ),
    ({ server }) =>
      Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
  );

const fakeAgentSource = `
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
const settings = JSON.parse(readFileSync(join(process.env.QWEN_HOME, "settings.json"), "utf8"));
const availableModels = (settings.modelProviders?.openai ?? []).map((entry) => ({
  modelId: entry.id, name: entry.name ?? entry.id, description: null, _meta: {},
}));
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {
      protocolVersion: 1, agentCapabilities: { loadSession: false }, authMethods: [] } }) + "\\n");
  } else if (message.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {
      sessionId: "fake", models: { currentModelId: settings.model?.name ?? null, availableModels },
      configOptions: [] } }) + "\\n");
  }
});
`;

const catalogFor = (agentScript: string): AcpRegistrySupport.AcpRegistryCatalog["Service"] => ({
  search: () => Effect.die("unused search"),
  prepare: () => Effect.die("unused prepare"),
  inspect: () =>
    Effect.succeed({
      status: "ready",
      agentId: "qwen-code",
      version: "0.28.7",
      distribution: "npx",
    }),
  resolve: (_settings, _cwd, env) =>
    Effect.succeed({
      distribution: "npx" as const,
      spawn: {
        command: process.execPath,
        args: [agentScript],
        ...(env === undefined ? {} : { env }),
      },
    }),
  maintenance: () =>
    Effect.succeed({
      provider: ProviderDriverKind.make("acpRegistry"),
      packageName: null,
      update: null,
      latestVersion: null,
    }),
  pruneManagedVersions: () => Effect.die("unused prune"),
  uninstallManagedBinary: () => Effect.die("unused uninstall"),
});

const productionLikeLayer = TestProviderHost.layer({ runBackgroundWork: false }).pipe(
  Layer.provideMerge(AcpRegistryRuntimeCoordinator.layer),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
);

const waitFor = (
  changes: Stream.Stream<ServerProvider>,
  predicate: (s: ServerProvider) => boolean,
) =>
  changes.pipe(
    Stream.filter(predicate),
    Stream.runHead,
    Effect.timeout("10 seconds"),
    Effect.map(Option.getOrThrow),
  );

it.layer(productionLikeLayer, { excludeTestServices: true })(
  "ModelScope review reproducers",
  (it) => {
    it.effect(
      "refuses a cross-origin redirect from /v1/models with the production HTTP client",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "modelscope-review-" });
          const agentScript = path.join(dir, "fake-qwen.mjs");
          yield* fs.writeFileString(agentScript, fakeAgentSource);
          const other = yield* startServer((_req, res) => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ data: [{ id: "Qwen/Qwen3.5-Redirected-Target" }] }));
          });
          const modelscope = yield* startServer((req, res) => {
            if (req.url === "/v1/models") {
              res.writeHead(302, { location: `${other.baseUrl}/v1/models` });
              res.end();
              return;
            }
            res.writeHead(404);
            res.end();
          });
          const instance = yield* AcpRegistryDriver.create({
            instanceId: ProviderInstanceId.make(MODELSCOPE_QWEN_INSTANCE_ID),
            displayName: MODELSCOPE_QWEN_DISPLAY_NAME,
            enabled: true,
            environment: [
              { name: "QWEN_HOME", value: path.join(dir, "home"), sensitive: false },
              { name: MODELSCOPE_API_KEY_ENV, value: TEST_CREDENTIAL, sensitive: true },
            ],
            config: decodeSettings({ agentId: "qwen-code" }),
          }).pipe(
            Effect.provideService(HostProcess.Environment, {}),
            Effect.provideService(ModelScopeEndpoints, {
              inferenceBaseUrl: `${modelscope.baseUrl}/v1`,
              balanceUrl: `${modelscope.baseUrl}/openapi/v1/magicubes/balance`,
            }),
            Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalogFor(agentScript)),
          );
          const ready = yield* waitFor(
            instance.snapshot.streamChanges,
            (s) => s.status === "ready" && s.models.length > 0,
          ).pipe(Effect.forkChild);
          yield* instance.snapshot.refresh;
          const snapshot = yield* Fiber.join(ready);
          // Evidence for the report: what the other origin received.
          yield* Effect.logInfo(
            "[review] other-origin requests:",
            JSON.stringify(
              other.requests.map((r) => ({
                url: r.url,
                hadAuthorization: r.authorization !== undefined,
              })),
            ),
            "models:",
            JSON.stringify(snapshot.models.map((m) => m.slug)),
          );
          expect(other.requests).toHaveLength(0);
          expect(snapshot.models.map((m) => m.slug)).not.toContain(
            "Qwen/Qwen3.5-Redirected-Target",
          );
        }).pipe(Effect.scoped),
    );

    it.effect("does not overwrite a Qwen home settings file the app did not write", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "modelscope-review-" });
        const agentScript = path.join(dir, "fake-qwen.mjs");
        yield* fs.writeFileString(agentScript, fakeAgentSource);
        // A Qwen home the owner pointed the instance at (or edited by hand): its own settings.
        const home = path.join(dir, "existing-qwen-home");
        yield* fs.makeDirectory(home, { recursive: true });
        const ownerSettings = `${JSON.stringify(
          {
            $version: 4,
            mcpServers: { owner: { command: "owner-tool" } },
            security: { auth: { selectedType: "qwen-oauth" } },
            modelProviders: {
              openai: [{ id: "Qwen/Qwen3.5-397B-A17B", envKey: "MODELSCOPE_API_KEY" }],
            },
            model: { name: "Qwen/Qwen3.5-397B-A17B" },
          },
          null,
          2,
        )}\n`;
        yield* fs.writeFileString(path.join(home, "settings.json"), ownerSettings);
        const modelscope = yield* startServer((req, res) => {
          res.writeHead(req.url === "/v1/models" ? 200 : 404, {
            "content-type": "application/json",
          });
          res.end(JSON.stringify({ data: [] }));
        });
        const instance = yield* AcpRegistryDriver.create({
          instanceId: ProviderInstanceId.make(MODELSCOPE_QWEN_INSTANCE_ID),
          displayName: MODELSCOPE_QWEN_DISPLAY_NAME,
          enabled: true,
          environment: [
            { name: "QWEN_HOME", value: home, sensitive: false },
            { name: MODELSCOPE_API_KEY_ENV, value: TEST_CREDENTIAL, sensitive: true },
          ],
          config: decodeSettings({ agentId: "qwen-code" }),
        }).pipe(
          Effect.provideService(HostProcess.Environment, {}),
          Effect.provideService(ModelScopeEndpoints, {
            inferenceBaseUrl: `${modelscope.baseUrl}/v1`,
            balanceUrl: `${modelscope.baseUrl}/openapi/v1/magicubes/balance`,
          }),
          Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalogFor(agentScript)),
        );
        const ready = yield* waitFor(
          instance.snapshot.streamChanges,
          (s) => s.status === "ready" && s.models.length > 0,
        ).pipe(Effect.forkChild);
        yield* instance.snapshot.refresh;
        yield* Fiber.join(ready);
        const after = yield* fs.readFileString(path.join(home, "settings.json"));
        expect(after).toContain("mcpServers");
      }).pipe(Effect.scoped),
    );
  },
);
