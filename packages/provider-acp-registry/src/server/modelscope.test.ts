// @effect-diagnostics nodeBuiltinImport:off -- Tests run a local fake HTTP server on 127.0.0.1.
import * as NodeHttp from "node:http";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  MODELSCOPE_API_KEY_ENV,
  MODELSCOPE_FIXED_QWEN4_MAX_DISPLAY_NAME,
  MODELSCOPE_FIXED_QWEN4_MAX_MODEL_ID,
  MODELSCOPE_INFERENCE_BASE_URL,
  MODELSCOPE_QWEN_DISPLAY_NAME,
  MODELSCOPE_QWEN_INSTANCE_ID,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { describe } from "vite-plus/test";

import { AcpRegistrySettings } from "../settings.ts";
import * as AcpRegistryRuntimeCoordinator from "./AcpRegistryRuntimeCoordinator.ts";
import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";
import { AcpRegistryDriver } from "./driver.ts";
import {
  buildModelScopeQwenHomeSettings,
  discoverModelScopeModels,
  isCurrentModelScopeQwenChatModel,
  MODELSCOPE_FIXED_QWEN4_MAX,
  MODELSCOPE_GENERIC_USER_AGENT,
  MODELSCOPE_MAX_RESPONSE_BYTES,
  MODELSCOPE_NOT_SET_UP_MESSAGE,
  ModelScopeEndpoints,
  readModelScopeUsageLimits,
  syncModelScopeQwenHomeSettings,
} from "./modelscope.ts";
import { normalizeAcpRegistryLiveConfiguration } from "./probe.ts";

const decodeSettings = Schema.decodeSync(AcpRegistrySettings);
const TEST_CREDENTIAL = "fixture-auth-credential-alpha";

interface CapturedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: NodeHttp.IncomingHttpHeaders;
}

const startFakeModelScopeServer = (
  handler: (
    request: NodeHttp.IncomingMessage,
    response: NodeHttp.ServerResponse,
    captured: CapturedRequest,
  ) => void,
) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{
          readonly server: NodeHttp.Server;
          readonly baseUrl: string;
          readonly requests: Array<CapturedRequest>;
        }>((resolve, reject) => {
          const requests: Array<CapturedRequest> = [];
          const server = NodeHttp.createServer((request, response) => {
            const captured: CapturedRequest = {
              method: request.method ?? "GET",
              url: request.url ?? "/",
              headers: request.headers,
            };
            requests.push(captured);
            handler(request, response, captured);
          });
          server.once("error", reject);
          server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            if (address === null || typeof address === "string") {
              reject(new Error("Expected TCP address"));
              return;
            }
            resolve({
              server,
              baseUrl: `http://127.0.0.1:${address.port}`,
              requests,
            });
          });
        }),
    ),
    ({ server }) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
          }),
      ),
  );

const fakeQwenAcpAgentSource = `
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const qwenHome = process.env.QWEN_HOME;
const settings = JSON.parse(readFileSync(join(qwenHome, "settings.json"), "utf8"));
const configuredModels = settings.modelProviders?.openai ?? [];
// Mirrors Qwen Code 0.28.7's formatAcpModelId(modelId, authType) => modelId + "(" + authType + ")".
const formatAcpModelId = (modelId) => modelId + "(openai)";
const availableModels = configuredModels.map((entry) => ({
  modelId: formatAcpModelId(entry.id),
  name: entry.name ?? entry.id,
  description: null,
  _meta: {
    ...(entry.generationConfig?.modalities ? { modalities: entry.generationConfig.modalities } : {}),
  },
}));
const currentModelId = settings.model?.name
  ? formatAcpModelId(settings.model.name)
  : (availableModels[0]?.modelId ?? null);

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: false },
        authMethods: [],
      },
    }) + "\\n");
    return;
  }
  if (message.method === "session/new") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        sessionId: "fake-qwen-session",
        models: { currentModelId, availableModels },
        configOptions: [],
      },
    }) + "\\n");
  }
});
`;

const qwenInspection: AcpRegistrySupport.AcpRegistryInspection = {
  status: "ready",
  agentId: "qwen-code",
  version: "0.28.7",
  distribution: "npx",
};

function makeQwenCatalog(
  resolve: AcpRegistrySupport.AcpRegistryCatalog["Service"]["resolve"],
): AcpRegistrySupport.AcpRegistryCatalog["Service"] {
  return {
    search: () => Effect.die("unused search"),
    prepare: () => Effect.die("unused prepare"),
    inspect: () => Effect.succeed(qwenInspection),
    resolve,
    maintenance: () =>
      Effect.succeed({
        provider: ProviderDriverKind.make("acpRegistry"),
        packageName: null,
        update: null,
        latestVersion: null,
      }),
    pruneManagedVersions: () => Effect.die("unused prune"),
    uninstallManagedBinary: () => Effect.die("unused uninstall"),
  };
}

// Mirrors apps/server/src/server.ts: ambient FetchHttpClient.layer with NO RequestInit.
// ModelScope helpers must provide their own redirect-refusing client regardless.
const baseHttpLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer);

const driverLayer = TestProviderHost.layer({ runBackgroundWork: false }).pipe(
  Layer.provideMerge(AcpRegistryRuntimeCoordinator.layer),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(baseHttpLayer),
);

describe("isCurrentModelScopeQwenChatModel", () => {
  it("keeps Qwen 3.5+ chat models and excludes Qwen 3.0, non-Qwen, non-chat, and older ones", () => {
    expect(isCurrentModelScopeQwenChatModel("Qwen-Ambassador/Qwen4-Max")).toBe(true);
    expect(isCurrentModelScopeQwenChatModel("Qwen/Qwen3.5-397B-A17B")).toBe(true);
    expect(isCurrentModelScopeQwenChatModel("Qwen/Qwen3.6-35B-A3B")).toBe(true);
    expect(isCurrentModelScopeQwenChatModel("Qwen/Qwen3.8-Plus")).toBe(true);

    // Qwen 3.0 models are excluded (keep Qwen 3.5+ only).
    expect(isCurrentModelScopeQwenChatModel("Qwen/Qwen3-Coder-480B-A35B-Instruct")).toBe(false);
    expect(isCurrentModelScopeQwenChatModel("Qwen/Qwen3-235B-A22B-Thinking-2507")).toBe(false);
    expect(isCurrentModelScopeQwenChatModel("Qwen/Qwen3-VL-235B-A22B-Instruct")).toBe(false);
    expect(isCurrentModelScopeQwenChatModel("Qwen/Qwen3.0-72B-Instruct")).toBe(false);
    expect(isCurrentModelScopeQwenChatModel("Qwen/Qwen3.4-72B-Instruct")).toBe(false);

    expect(isCurrentModelScopeQwenChatModel("deepseek-ai/DeepSeek-R1")).toBe(false);
    expect(isCurrentModelScopeQwenChatModel("ZhipuAI/GLM-4.5")).toBe(false);
    expect(isCurrentModelScopeQwenChatModel("Qwen/Qwen3.5-Embedding-8B")).toBe(false);
    expect(isCurrentModelScopeQwenChatModel("Qwen/Qwen3.5-Reranker-8B")).toBe(false);
    expect(isCurrentModelScopeQwenChatModel("Qwen/Qwen3.5-Guard-Gen-8B")).toBe(false);
    expect(isCurrentModelScopeQwenChatModel("Qwen/Qwen3.5-TTS-12Hz")).toBe(false);
    expect(isCurrentModelScopeQwenChatModel("Qwen/Qwen-Image")).toBe(false);
    expect(isCurrentModelScopeQwenChatModel("Qwen/Qwen-Image-Edit")).toBe(false);
    expect(isCurrentModelScopeQwenChatModel("Qwen/Qwen3.5-8B-Base")).toBe(false);
    expect(isCurrentModelScopeQwenChatModel("Qwen/Qwen2.5-72B-Instruct")).toBe(false);
    expect(isCurrentModelScopeQwenChatModel("Qwen/Qwen2-7B-Instruct")).toBe(false);
    expect(isCurrentModelScopeQwenChatModel("Qwen/Qwen1.5-72B-Chat")).toBe(false);
  });
});

describe("normalizeAcpRegistryLiveConfiguration", () => {
  it("leaves generic ACP probe models without ModelScope-specific imageInput metadata", () => {
    const config = normalizeAcpRegistryLiveConfiguration([], undefined, {
      currentModelId: "qwen3-coder-plus",
      availableModels: [
        {
          modelId: "qwen3-coder-plus",
          name: "Qwen3 Coder Plus",
          _meta: { modalities: { image: true } },
        },
      ],
    });
    expect(config.models).toEqual([
      {
        id: "qwen3-coder-plus",
        name: "Qwen3 Coder Plus",
        description: null,
      },
    ]);
  });
});

describe("ModelScope HTTP client & settings sync", () => {
  it.live(
    "discovers Qwen 3.5+ chat models, sets imageInput only when advertised, leads with fixed Qwen4 Max, and sends minimal headers",
    () =>
      Effect.gen(function* () {
        const fake = yield* startFakeModelScopeServer((_req, res) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              object: "list",
              data: [
                { id: "deepseek-ai/DeepSeek-R1", object: "model" },
                { id: "Qwen/Qwen2.5-72B-Instruct", object: "model" },
                { id: "Qwen/Qwen3-Coder-480B-A35B-Instruct", object: "model" },
                { id: "Qwen/Qwen3.5-Embedding-8B", object: "model" },
                {
                  id: "Qwen/Qwen3.5-397B-A17B",
                  object: "model",
                  input_modalities: ["text", "image"],
                },
                { id: MODELSCOPE_FIXED_QWEN4_MAX_MODEL_ID, object: "model" },
                { id: "Qwen/Qwen3.8-Plus", object: "model" },
              ],
            }),
          );
        });

        const result = yield* discoverModelScopeModels(Redacted.make(TEST_CREDENTIAL), {
          endpoints: { inferenceBaseUrl: `${fake.baseUrl}/v1` },
        });

        expect(result).toEqual({
          status: "ok",
          models: [
            MODELSCOPE_FIXED_QWEN4_MAX,
            { id: "Qwen/Qwen3.5-397B-A17B", name: "Qwen3.5-397B-A17B", imageInput: true },
            { id: "Qwen/Qwen3.8-Plus", name: "Qwen3.8-Plus" },
          ],
        });
        expect(fake.requests).toHaveLength(1);
        const [request] = fake.requests;
        expect(request?.url).toBe("/v1/models");
        expect(request?.headers.authorization).toBe(`Bearer ${TEST_CREDENTIAL}`);
        expect(request?.headers["user-agent"]).toBe(MODELSCOPE_GENERIC_USER_AGENT);
        expect(request?.headers["user-agent"]).not.toContain("Mozilla");
        expect(request?.headers.accept).toBe("application/json");
        expect(request?.headers.traceparent).toBeUndefined();
        expect(JSON.stringify(request?.headers).toLowerCase()).not.toContain("t3");
        expect(JSON.stringify(request?.headers).toLowerCase()).not.toContain("sshcode");
      }).pipe(Effect.scoped, Effect.provide(baseHttpLayer)),
  );

  it.live(
    "keeps fixed Qwen4 Max when /v1/models omits gated models, redirects, exceeds 1 MiB, or fails",
    () =>
      Effect.gen(function* () {
        let mode: "empty" | "error" | "auth" | "redirect" | "oversized" = "empty";
        const redirectTarget = yield* startFakeModelScopeServer((_req, res) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ object: "list", data: [{ id: "Qwen/Qwen3.5-Redirected" }] }));
        });
        const fake = yield* startFakeModelScopeServer((_req, res) => {
          if (mode === "empty") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ object: "list", data: [] }));
            return;
          }
          if (mode === "error") {
            res.writeHead(500, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "temporary outage" }));
            return;
          }
          if (mode === "redirect") {
            res.writeHead(302, { location: `${redirectTarget.baseUrl}/v1/models` });
            res.end();
            return;
          }
          if (mode === "oversized") {
            res.writeHead(200, { "content-type": "application/json" });
            const padding = "x".repeat(MODELSCOPE_MAX_RESPONSE_BYTES + 1024);
            res.end(JSON.stringify({ object: "list", data: [{ id: `Qwen/Qwen3.5-${padding}` }] }));
            return;
          }
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unauthorized" }));
        });

        const endpoints = { inferenceBaseUrl: `${fake.baseUrl}/v1` };
        const emptyResult = yield* discoverModelScopeModels(Redacted.make(TEST_CREDENTIAL), {
          endpoints,
        });
        expect(emptyResult).toEqual({ status: "ok", models: [MODELSCOPE_FIXED_QWEN4_MAX] });

        mode = "error";
        const errorResult = yield* discoverModelScopeModels(Redacted.make(TEST_CREDENTIAL), {
          endpoints,
        });
        expect(errorResult.status).toBe("models_unavailable");
        if (errorResult.status === "models_unavailable") {
          expect(errorResult.models).toEqual([MODELSCOPE_FIXED_QWEN4_MAX]);
        }

        mode = "redirect";
        const redirectResult = yield* discoverModelScopeModels(Redacted.make(TEST_CREDENTIAL), {
          endpoints,
        });
        expect(redirectResult.status).toBe("models_unavailable");
        expect(redirectTarget.requests).toHaveLength(0);

        mode = "oversized";
        const oversizedResult = yield* discoverModelScopeModels(Redacted.make(TEST_CREDENTIAL), {
          endpoints,
        });
        expect(oversizedResult.status).toBe("models_unavailable");

        mode = "auth";
        const authResult = yield* discoverModelScopeModels(Redacted.make(TEST_CREDENTIAL), {
          endpoints,
        });
        expect(authResult.status).toBe("auth_failed");
      }).pipe(Effect.scoped, Effect.provide(baseHttpLayer)),
  );

  it.live(
    "writes isolated <QWEN_HOME>/settings.json with envKey, image/thinking metadata, and no secret",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "modelscope-home-" });
        const tokenPlanHome = path.join(dir, "qwen-plan-home");
        const modelScopeHome = path.join(dir, "qwen-modelscope");
        yield* fs.makeDirectory(tokenPlanHome, { recursive: true });
        yield* fs.writeFileString(
          path.join(tokenPlanHome, "settings.json"),
          JSON.stringify({ sentinel: "token-plan-untouched" }),
        );

        const settingsPath = yield* syncModelScopeQwenHomeSettings({
          qwenHome: modelScopeHome,
          models: [
            MODELSCOPE_FIXED_QWEN4_MAX,
            { id: "Qwen/Qwen3.5-397B-A17B", name: "Qwen3.5-397B-A17B" },
          ],
        });

        const raw = yield* fs.readFileString(settingsPath);
        expect(raw).not.toContain(TEST_CREDENTIAL);
        expect(JSON.parse(raw)).toEqual(
          buildModelScopeQwenHomeSettings({
            inferenceBaseUrl: MODELSCOPE_INFERENCE_BASE_URL,
            models: [
              MODELSCOPE_FIXED_QWEN4_MAX,
              { id: "Qwen/Qwen3.5-397B-A17B", name: "Qwen3.5-397B-A17B" },
            ],
          }),
        );
        expect(JSON.parse(raw)).toMatchObject({
          $version: 4,
          security: { auth: { selectedType: "openai" } },
          privacy: { usageStatisticsEnabled: false },
          model: { name: MODELSCOPE_FIXED_QWEN4_MAX_MODEL_ID },
          modelProviders: {
            openai: [
              {
                id: MODELSCOPE_FIXED_QWEN4_MAX_MODEL_ID,
                name: MODELSCOPE_FIXED_QWEN4_MAX_DISPLAY_NAME,
                baseUrl: MODELSCOPE_INFERENCE_BASE_URL,
                envKey: MODELSCOPE_API_KEY_ENV,
                capabilities: {
                  vision: true,
                  reasoning: { profile: "qwen-chat-template" },
                },
                generationConfig: {
                  modalities: { image: true },
                },
              },
              {
                id: "Qwen/Qwen3.5-397B-A17B",
                name: "Qwen3.5-397B-A17B",
                baseUrl: MODELSCOPE_INFERENCE_BASE_URL,
                envKey: MODELSCOPE_API_KEY_ENV,
              },
            ],
          },
        });
        expect(raw).not.toContain("customHeaders");
        expect(raw).not.toContain("Mozilla");
        // Sibling Token Plan home is completely untouched.
        expect(yield* fs.readFileString(path.join(tokenPlanHome, "settings.json"))).toBe(
          JSON.stringify({ sentinel: "token-plan-untouched" }),
        );
      }).pipe(Effect.scoped, Effect.provide(baseHttpLayer)),
  );

  it.live(
    "preserves non-app keys in existing settings.json and moves unparseable files to settings.json.bak",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "modelscope-merge-" });
        const settingsPath = path.join(dir, "settings.json");

        yield* fs.writeFileString(
          settingsPath,
          JSON.stringify({
            $version: 4,
            mcpServers: { owner: { command: "owner-tool" } },
            modelProviders: {
              anthropic: [{ id: "owner-other-model" }],
              openai: [{ id: "stale-model" }],
            },
            security: { auth: { selectedType: "qwen-oauth", keepMe: true } },
            model: { name: "Qwen/Qwen3.5-397B-A17B" },
          }),
        );

        yield* syncModelScopeQwenHomeSettings({
          qwenHome: dir,
          models: [
            MODELSCOPE_FIXED_QWEN4_MAX,
            { id: "Qwen/Qwen3.5-397B-A17B", name: "Qwen3.5-397B-A17B" },
          ],
        });

        const merged = JSON.parse(yield* fs.readFileString(settingsPath));
        expect(merged.mcpServers).toEqual({ owner: { command: "owner-tool" } });
        expect(merged.modelProviders.anthropic).toEqual([{ id: "owner-other-model" }]);
        expect(merged.security.auth).toEqual({ selectedType: "openai", keepMe: true });
        expect(merged.model.name).toBe("Qwen/Qwen3.5-397B-A17B");
        expect(merged.modelProviders.openai.map((entry: { id: string }) => entry.id)).toEqual([
          MODELSCOPE_FIXED_QWEN4_MAX_MODEL_ID,
          "Qwen/Qwen3.5-397B-A17B",
        ]);

        // Unparseable JSON is moved aside to settings.json.bak rather than silently discarded.
        const corrupt = "{not valid json";
        yield* fs.writeFileString(settingsPath, corrupt);
        yield* syncModelScopeQwenHomeSettings({
          qwenHome: dir,
          models: [MODELSCOPE_FIXED_QWEN4_MAX],
        });
        expect(yield* fs.readFileString(path.join(dir, "settings.json.bak"))).toBe(corrupt);
        const recovered = JSON.parse(yield* fs.readFileString(settingsPath));
        expect(recovered.model.name).toBe(MODELSCOPE_FIXED_QWEN4_MAX_MODEL_ID);
      }).pipe(Effect.scoped, Effect.provide(baseHttpLayer)),
  );

  it.live("leaves settings.json alone when it can't be read", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "modelscope-unread-" });
      const settingsPath = `${dir}/settings.json`;
      const owned = JSON.stringify({ mcpServers: { owner: { command: "owner-tool" } } });
      yield* fs.writeFileString(settingsPath, owned);

      const exit = yield* syncModelScopeQwenHomeSettings({
        qwenHome: dir,
        models: [MODELSCOPE_FIXED_QWEN4_MAX],
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readFileString: () =>
            Effect.fail(
              PlatformError.systemError({
                _tag: "Unknown",
                module: "FileSystem",
                method: "readFileString",
                description: "EMFILE: too many open files",
              }),
            ),
        }),
        Effect.exit,
      );

      expect(yield* fs.readFileString(settingsPath)).toBe(owned);
      expect(exit._tag).toBe("Failure");
    }).pipe(Effect.scoped, Effect.provide(baseHttpLayer)),
  );

  it.live(
    "reads remaining magicubes (available_balance), refuses redirects, caps size at 1 MiB, and handles errors",
    () =>
      Effect.gen(function* () {
        let mode: "ok" | "unsuccessful" | "error" | "redirect" | "oversized" = "ok";
        const redirectTarget = yield* startFakeModelScopeServer((_req, res) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ success: true, data: { available_balance: 9999 } }));
        });
        const fake = yield* startFakeModelScopeServer((_req, res) => {
          if (mode === "ok") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                success: true,
                data: {
                  total_balance: 3000,
                  available_balance: 2999.5,
                  frozen_amount: 0.5,
                },
                request_id: "fixture-request-1",
              }),
            );
            return;
          }
          if (mode === "unsuccessful") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ success: false, message: "service busy" }));
            return;
          }
          if (mode === "redirect") {
            res.writeHead(302, {
              location: `${redirectTarget.baseUrl}/openapi/v1/magicubes/balance`,
            });
            res.end();
            return;
          }
          if (mode === "oversized") {
            res.writeHead(200, { "content-type": "application/json" });
            const padding = "x".repeat(MODELSCOPE_MAX_RESPONSE_BYTES + 1024);
            res.end(
              JSON.stringify({
                success: true,
                data: { available_balance: 100 },
                request_id: padding,
              }),
            );
            return;
          }
          res.writeHead(502, { "content-type": "text/plain" });
          res.end("bad gateway");
        });

        const endpoints = { balanceUrl: `${fake.baseUrl}/openapi/v1/magicubes/balance` };
        const limits = yield* readModelScopeUsageLimits(
          Effect.succeed(Redacted.make(TEST_CREDENTIAL)),
          { endpoints },
        );
        expect(limits.windows).toEqual([]);
        expect(limits.unavailable).toBeUndefined();
        expect(limits.balance).toEqual({
          available: 2999.5,
          unit: "magicubes",
          label: "Magicubes",
        });
        expect(limits.credentialFingerprint).toMatch(/^[a-f0-9]{64}$/u);
        expect(fake.requests[0]?.url).toBe("/openapi/v1/magicubes/balance");
        expect(fake.requests[0]?.headers.authorization).toBe(`Bearer ${TEST_CREDENTIAL}`);
        expect(fake.requests[0]?.headers["user-agent"]).toBe(MODELSCOPE_GENERIC_USER_AGENT);
        expect(fake.requests[0]?.headers.traceparent).toBeUndefined();

        mode = "unsuccessful";
        const unsuccessful = yield* readModelScopeUsageLimits(
          Effect.succeed(Redacted.make(TEST_CREDENTIAL)),
          { endpoints },
        );
        expect(unsuccessful.unavailable?.reason).toBe("probeFailed");
        expect(unsuccessful.balance).toBeUndefined();

        mode = "error";
        const failed = yield* readModelScopeUsageLimits(
          Effect.succeed(Redacted.make(TEST_CREDENTIAL)),
          { endpoints },
        );
        expect(failed.unavailable?.reason).toBe("probeFailed");

        mode = "redirect";
        const redirected = yield* readModelScopeUsageLimits(
          Effect.succeed(Redacted.make(TEST_CREDENTIAL)),
          { endpoints },
        );
        expect(redirected.unavailable?.reason).toBe("probeFailed");
        expect(redirectTarget.requests).toHaveLength(0);

        mode = "oversized";
        const oversized = yield* readModelScopeUsageLimits(
          Effect.succeed(Redacted.make(TEST_CREDENTIAL)),
          { endpoints },
        );
        expect(oversized.unavailable?.reason).toBe("probeFailed");

        const missingKey = yield* readModelScopeUsageLimits(Effect.undefined, { endpoints });
        expect(missingKey.unavailable?.reason).toBe("unsupported");
        expect(missingKey.requiredApiKey).toBe(MODELSCOPE_API_KEY_ENV);
      }).pipe(Effect.scoped, Effect.provide(baseHttpLayer)),
  );
});

it.layer(driverLayer, { excludeTestServices: true })(
  "AcpRegistryDriver ModelScope integration",
  (it) => {
    const waitForSnapshot = (
      changes: Stream.Stream<ServerProvider>,
      predicate: (snapshot: ServerProvider) => boolean,
    ) =>
      changes.pipe(
        Stream.filter(predicate),
        Stream.runHead,
        Effect.timeout("10 seconds"),
        Effect.map(Option.getOrThrow),
      );

    it.effect(
      "shows as not set up with no models and makes zero HTTP calls when key is missing",
      () =>
        Effect.gen(function* () {
          const fake = yield* startFakeModelScopeServer((_req, res) => {
            res.writeHead(500);
            res.end();
          });
          const instance = yield* AcpRegistryDriver.create({
            instanceId: ProviderInstanceId.make(MODELSCOPE_QWEN_INSTANCE_ID),
            displayName: MODELSCOPE_QWEN_DISPLAY_NAME,
            enabled: true,
            environment: [],
            config: decodeSettings({ agentId: "qwen-code" }),
          }).pipe(
            // Even an ambient MODELSCOPE_API_KEY in host env must not activate the instance.
            Effect.provideService(HostProcess.Environment, {
              [MODELSCOPE_API_KEY_ENV]: "ambient-ignored-credential",
            }),
            Effect.provideService(ModelScopeEndpoints, {
              inferenceBaseUrl: `${fake.baseUrl}/v1`,
              balanceUrl: `${fake.baseUrl}/openapi/v1/magicubes/balance`,
            }),
            Effect.provideService(
              AcpRegistrySupport.AcpRegistryCatalog,
              makeQwenCatalog(() => Effect.die("must not spawn ACP without key")),
            ),
          );

          const refreshed = yield* instance.snapshot.refresh;
          expect(refreshed.status).toBe("warning");
          expect(refreshed.auth.status).toBe("unauthenticated");
          expect(refreshed.models).toEqual([]);
          expect(refreshed.message).toBe(MODELSCOPE_NOT_SET_UP_MESSAGE);
          expect(refreshed.usageLimits).toBeUndefined();
          expect(fake.requests).toHaveLength(0);
        }).pipe(Effect.scoped),
    );

    it.effect.each([undefined, "48000"])(
      "discovers models in isolated QWEN_HOME with inherited output limit %s and reads magicube balance",
      (override) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const host = yield* ProviderHost.ProviderHost;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "modelscope-driver-" });
          const agentScript = path.join(dir, "fake-qwen.mjs");
          const ignoredHome = path.join(dir, "ignored-user-home");
          const appOwnedHome = path.join(host.paths.stateDir, "qwen-modelscope");
          yield* fs.writeFileString(agentScript, fakeQwenAcpAgentSource);

          let modelsCalls = 0;
          let balanceCalls = 0;
          const fake = yield* startFakeModelScopeServer((req, res) => {
            if (req.url === "/v1/models") {
              modelsCalls++;
              res.writeHead(200, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  object: "list",
                  data: [
                    {
                      id: "Qwen/Qwen3.5-397B-A17B",
                      object: "model",
                      input_modalities: ["text", "image"],
                    },
                    { id: "Qwen/Qwen3.8-Plus", object: "model" },
                    { id: "Qwen/Qwen3-Coder-480B-A35B-Instruct", object: "model" },
                    { id: "deepseek-ai/DeepSeek-R1", object: "model" },
                  ],
                }),
              );
              return;
            }
            if (req.url === "/openapi/v1/magicubes/balance") {
              balanceCalls++;
              res.writeHead(200, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  success: true,
                  data: { total_balance: 3000, available_balance: 2999.5, frozen_amount: 0.5 },
                  request_id: "fixture-req-2",
                }),
              );
              return;
            }
            res.writeHead(404);
            res.end();
          });

          let capturedEnv: NodeJS.ProcessEnv | undefined;
          const instance = yield* AcpRegistryDriver.create({
            instanceId: ProviderInstanceId.make(MODELSCOPE_QWEN_INSTANCE_ID),
            displayName: MODELSCOPE_QWEN_DISPLAY_NAME,
            enabled: true,
            environment: [
              { name: "QWEN_HOME", value: ignoredHome, sensitive: false },
              { name: MODELSCOPE_API_KEY_ENV, value: TEST_CREDENTIAL, sensitive: true },
            ],
            config: decodeSettings({ agentId: "qwen-code" }),
          }).pipe(
            Effect.provideService(HostProcess.Environment, {
              QWEN_CODE_MAX_OUTPUT_TOKENS: override,
            }),
            Effect.provideService(ModelScopeEndpoints, {
              inferenceBaseUrl: `${fake.baseUrl}/v1`,
              balanceUrl: `${fake.baseUrl}/openapi/v1/magicubes/balance`,
            }),
            Effect.provideService(
              AcpRegistrySupport.AcpRegistryCatalog,
              makeQwenCatalog((_settings, _cwd, env) => {
                capturedEnv = env;
                return Effect.succeed({
                  distribution: "npx" as const,
                  spawn: {
                    command: process.execPath,
                    args: [agentScript],
                    ...(env === undefined ? {} : { env }),
                  },
                });
              }),
            ),
          );

          const expectedQwen4MaxSlug = `${MODELSCOPE_FIXED_QWEN4_MAX_MODEL_ID}(openai)`;
          const readyWithBalanceFiber = yield* waitForSnapshot(
            instance.snapshot.streamChanges,
            (snapshot) =>
              snapshot.status === "ready" &&
              snapshot.models.some((model) => model.slug === expectedQwen4MaxSlug) &&
              snapshot.usageLimits?.balance?.available === 2999.5,
          ).pipe(Effect.forkChild);

          yield* instance.snapshot.refresh;
          const snapshot = yield* Fiber.join(readyWithBalanceFiber);

          expect(capturedEnv?.QWEN_HOME).toBe(appOwnedHome);
          expect(capturedEnv?.QWEN_CODE_MAX_OUTPUT_TOKENS).toBe(override ?? "262144");
          expect(capturedEnv?.[MODELSCOPE_API_KEY_ENV]).toBe(TEST_CREDENTIAL);
          expect(yield* fs.exists(ignoredHome)).toBe(false);
          expect(snapshot.models.map((model) => [model.slug, model.name])).toEqual([
            [expectedQwen4MaxSlug, MODELSCOPE_FIXED_QWEN4_MAX_DISPLAY_NAME],
            ["Qwen/Qwen3.5-397B-A17B(openai)", "Qwen3.5-397B-A17B"],
            ["Qwen/Qwen3.8-Plus(openai)", "Qwen3.8-Plus"],
          ]);
          const qwen4Max = snapshot.models.find((model) => model.slug === expectedQwen4MaxSlug);
          const qwen35 = snapshot.models.find(
            (model) => model.slug === "Qwen/Qwen3.5-397B-A17B(openai)",
          );
          const qwen38 = snapshot.models.find(
            (model) => model.slug === "Qwen/Qwen3.8-Plus(openai)",
          );
          expect(qwen4Max?.capabilities?.imageInput).toBe(true);
          expect(qwen35?.capabilities?.imageInput).toBe(true);
          expect(qwen38?.capabilities?.imageInput).toBeUndefined();
          expect(snapshot.usageLimits?.balance).toEqual({
            available: 2999.5,
            unit: "magicubes",
            label: "Magicubes",
          });
          expect(snapshot.usageLimits?.windows).toEqual([]);

          // Settings file was written inside appOwnedHome and never contains the API key.
          const writtenSettings = yield* fs.readFileString(
            path.join(appOwnedHome, "settings.json"),
          );
          expect(writtenSettings).not.toContain(TEST_CREDENTIAL);
          expect(JSON.parse(writtenSettings).privacy).toEqual({ usageStatisticsEnabled: false });
          expect(writtenSettings).not.toContain("customHeaders");
          expect(modelsCalls).toBe(1);
          expect(balanceCalls).toBe(1);

          // Second refresh within TTL reuses cached discovery without calling /v1/models again.
          yield* instance.snapshot.refresh;
          expect(modelsCalls).toBe(1);
        }).pipe(Effect.scoped),
    );

    it.effect("keeps the models it listed before while ModelScope cannot list them", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const host = yield* ProviderHost.ProviderHost;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "modelscope-outage-" });
        const agentScript = path.join(dir, "fake-qwen.mjs");
        yield* fs.writeFileString(agentScript, fakeQwenAcpAgentSource);
        yield* fs.remove(path.join(host.paths.stateDir, "qwen-modelscope"), {
          recursive: true,
          force: true,
        });

        let outage = true;
        const fake = yield* startFakeModelScopeServer((req, res) => {
          res.writeHead(outage || req.url !== "/v1/models" ? 500 : 200, {
            "content-type": "application/json",
          });
          res.end(JSON.stringify({ object: "list", data: [{ id: "Qwen/Qwen3.8-Plus" }] }));
        });
        // Each check is the first one after a start of the server.
        const checkAfterStart = Effect.gen(function* () {
          const instance = yield* AcpRegistryDriver.create({
            instanceId: ProviderInstanceId.make(MODELSCOPE_QWEN_INSTANCE_ID),
            displayName: MODELSCOPE_QWEN_DISPLAY_NAME,
            enabled: true,
            environment: [
              { name: MODELSCOPE_API_KEY_ENV, value: TEST_CREDENTIAL, sensitive: true },
            ],
            config: decodeSettings({ agentId: "qwen-code" }),
          }).pipe(
            Effect.provideService(HostProcess.Environment, {}),
            Effect.provideService(ModelScopeEndpoints, {
              inferenceBaseUrl: `${fake.baseUrl}/v1`,
              balanceUrl: `${fake.baseUrl}/openapi/v1/magicubes/balance`,
            }),
            Effect.provideService(
              AcpRegistrySupport.AcpRegistryCatalog,
              makeQwenCatalog((_settings, _cwd, env) =>
                Effect.succeed({
                  distribution: "npx" as const,
                  spawn: {
                    command: process.execPath,
                    args: [agentScript],
                    ...(env === undefined ? {} : { env }),
                  },
                }),
              ),
            ),
          );
          const checked = yield* waitForSnapshot(
            instance.snapshot.streamChanges,
            (snapshot) => snapshot.status === "ready" && snapshot.models.length > 0,
          ).pipe(Effect.forkChild);
          yield* instance.snapshot.refresh;
          const snapshot = yield* Fiber.join(checked);
          return {
            models: snapshot.models.map((model) => model.name),
            message: snapshot.message,
          };
        }).pipe(Effect.scoped);

        const fixed = MODELSCOPE_FIXED_QWEN4_MAX_DISPLAY_NAME;
        expect(yield* checkAfterStart).toEqual({
          models: [fixed],
          message:
            "Could not read additional models from ModelScope (HTTP 500); offering Qwen4 Max.",
        });
        outage = false;
        expect((yield* checkAfterStart).models).toEqual([fixed, "Qwen3.8-Plus"]);
        outage = true;
        expect(yield* checkAfterStart).toEqual({
          models: [fixed, "Qwen3.8-Plus"],
          message: undefined,
        });
      }).pipe(Effect.scoped),
    );

    it.effect(
      "marks the instance unauthenticated with no models when ModelScope rejects the key",
      () =>
        Effect.gen(function* () {
          const fake = yield* startFakeModelScopeServer((req, res) => {
            res.writeHead(401, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: `unauthorized for ${req.url}` }));
          });

          const instance = yield* AcpRegistryDriver.create({
            instanceId: ProviderInstanceId.make(MODELSCOPE_QWEN_INSTANCE_ID),
            displayName: MODELSCOPE_QWEN_DISPLAY_NAME,
            enabled: true,
            environment: [
              { name: MODELSCOPE_API_KEY_ENV, value: TEST_CREDENTIAL, sensitive: true },
            ],
            config: decodeSettings({ agentId: "qwen-code" }),
          }).pipe(
            Effect.provideService(HostProcess.Environment, {}),
            Effect.provideService(ModelScopeEndpoints, {
              inferenceBaseUrl: `${fake.baseUrl}/v1`,
              balanceUrl: `${fake.baseUrl}/openapi/v1/magicubes/balance`,
            }),
            Effect.provideService(
              AcpRegistrySupport.AcpRegistryCatalog,
              makeQwenCatalog(() =>
                Effect.die("must not spawn ACP when /v1/models rejects the key"),
              ),
            ),
          );

          const rejectedFiber = yield* waitForSnapshot(
            instance.snapshot.streamChanges,
            (snapshot) =>
              snapshot.auth.status === "unauthenticated" &&
              (snapshot.message?.includes("rejected") ?? false),
          ).pipe(Effect.forkChild);

          yield* instance.snapshot.refresh;
          const snapshot = yield* Fiber.join(rejectedFiber);
          expect(snapshot.status).toBe("warning");
          expect(snapshot.models).toEqual([]);
        }).pipe(Effect.scoped),
    );

    it.effect(
      "treats a copied ModelScope registry instance as ModelScope and excludes a plain local command",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const host = yield* ProviderHost.ProviderHost;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "modelscope-copy-" });
          const agentScript = path.join(dir, "fake-qwen.mjs");
          const copiedInstanceHome = path.join(dir, "instances", "qwen_modelscope", ".qwen");
          const appOwnedHome = path.join(host.paths.stateDir, "qwen-modelscope");
          yield* fs.writeFileString(agentScript, fakeQwenAcpAgentSource);

          let modelsCalls = 0;
          let balanceCalls = 0;
          const fake = yield* startFakeModelScopeServer((req, res) => {
            if (req.url === "/v1/models") {
              modelsCalls++;
              res.writeHead(200, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  object: "list",
                  data: [
                    {
                      id: "Qwen/Qwen3.5-397B-A17B",
                      object: "model",
                      input_modalities: ["text", "image"],
                    },
                  ],
                }),
              );
              return;
            }
            if (req.url === "/openapi/v1/magicubes/balance") {
              balanceCalls++;
              res.writeHead(200, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  success: true,
                  data: { total_balance: 3000, available_balance: 2500, frozen_amount: 0 },
                  request_id: "fixture-copy-req",
                }),
              );
              return;
            }
            res.writeHead(404);
            res.end();
          });

          let capturedEnv: NodeJS.ProcessEnv | undefined;
          const copiedConfig = decodeSettings({
            source: "local",
            agentId: "qwen-code",
            copyOfRegistryAgent: true,
            commandPath: "/home/user/.local/share/sshcode/providers/node_modules/.bin/qwen",
            commandArgs: ["--acp"],
          });
          expect(copiedConfig.copyOfRegistryAgent).toBe(true);

          const instance = yield* AcpRegistryDriver.create({
            instanceId: ProviderInstanceId.make(MODELSCOPE_QWEN_INSTANCE_ID),
            displayName: MODELSCOPE_QWEN_DISPLAY_NAME,
            enabled: true,
            environment: [
              { name: "QWEN_HOME", value: copiedInstanceHome, sensitive: false },
              { name: MODELSCOPE_API_KEY_ENV, value: TEST_CREDENTIAL, sensitive: true },
            ],
            config: copiedConfig,
          }).pipe(
            Effect.provideService(HostProcess.Environment, {}),
            Effect.provideService(ModelScopeEndpoints, {
              inferenceBaseUrl: `${fake.baseUrl}/v1`,
              balanceUrl: `${fake.baseUrl}/openapi/v1/magicubes/balance`,
            }),
            Effect.provideService(
              AcpRegistrySupport.AcpRegistryCatalog,
              makeQwenCatalog((_settings, _cwd, env) => {
                capturedEnv = env;
                return Effect.succeed({
                  distribution: "local" as const,
                  spawn: {
                    command: process.execPath,
                    args: [agentScript],
                    ...(env === undefined ? {} : { env }),
                  },
                });
              }),
            ),
          );

          const expectedQwen4MaxSlug = `${MODELSCOPE_FIXED_QWEN4_MAX_MODEL_ID}(openai)`;
          const readyFiber = yield* waitForSnapshot(
            instance.snapshot.streamChanges,
            (snapshot) =>
              snapshot.status === "ready" &&
              snapshot.models.some((model) => model.slug === expectedQwen4MaxSlug) &&
              snapshot.usageLimits?.balance?.available === 2500,
          ).pipe(Effect.forkChild);

          yield* instance.snapshot.refresh;
          const snapshot = yield* Fiber.join(readyFiber);

          expect(capturedEnv?.QWEN_HOME).toBe(appOwnedHome);
          expect(capturedEnv?.QWEN_CODE_MAX_OUTPUT_TOKENS).toBe("262144");
          expect(capturedEnv?.[MODELSCOPE_API_KEY_ENV]).toBe(TEST_CREDENTIAL);
          expect(yield* fs.exists(copiedInstanceHome)).toBe(false);
          expect(snapshot.models.map((model) => [model.slug, model.name])).toEqual([
            [expectedQwen4MaxSlug, MODELSCOPE_FIXED_QWEN4_MAX_DISPLAY_NAME],
            ["Qwen/Qwen3.5-397B-A17B(openai)", "Qwen3.5-397B-A17B"],
          ]);
          expect(
            snapshot.models.find((model) => model.slug === expectedQwen4MaxSlug)?.capabilities
              ?.imageInput,
          ).toBe(true);
          expect(modelsCalls).toBe(1);
          expect(balanceCalls).toBe(1);

          // A copied ModelScope instance without the environment key must not inherit an ambient key.
          const withoutKey = yield* AcpRegistryDriver.create({
            instanceId: ProviderInstanceId.make(MODELSCOPE_QWEN_INSTANCE_ID),
            displayName: MODELSCOPE_QWEN_DISPLAY_NAME,
            enabled: true,
            environment: [{ name: "QWEN_HOME", value: copiedInstanceHome, sensitive: false }],
            config: copiedConfig,
          }).pipe(
            Effect.provideService(HostProcess.Environment, {
              [MODELSCOPE_API_KEY_ENV]: "ambient-must-be-ignored",
            }),
            Effect.provideService(ModelScopeEndpoints, {
              inferenceBaseUrl: `${fake.baseUrl}/v1`,
              balanceUrl: `${fake.baseUrl}/openapi/v1/magicubes/balance`,
            }),
            Effect.provideService(
              AcpRegistrySupport.AcpRegistryCatalog,
              makeQwenCatalog(() => Effect.die("must not spawn without configured key")),
            ),
          );
          const unconfiguredSnapshot = yield* withoutKey.snapshot.refresh;
          expect(unconfiguredSnapshot.auth.status).toBe("unauthenticated");
          expect(unconfiguredSnapshot.models).toEqual([]);

          // A user's own local command (no copyOfRegistryAgent) stays excluded from ModelScope setup.
          let localCapturedEnv: NodeJS.ProcessEnv | undefined;
          const plainLocal = yield* AcpRegistryDriver.create({
            instanceId: ProviderInstanceId.make(MODELSCOPE_QWEN_INSTANCE_ID),
            displayName: MODELSCOPE_QWEN_DISPLAY_NAME,
            enabled: true,
            environment: [{ name: "QWEN_HOME", value: copiedInstanceHome, sensitive: false }],
            config: decodeSettings({
              source: "local",
              agentId: "qwen-code",
              commandPath: "/usr/local/bin/custom-qwen",
            }),
          }).pipe(
            Effect.provideService(HostProcess.Environment, {}),
            Effect.provideService(ModelScopeEndpoints, {
              inferenceBaseUrl: `${fake.baseUrl}/v1`,
              balanceUrl: `${fake.baseUrl}/openapi/v1/magicubes/balance`,
            }),
            Effect.provideService(
              AcpRegistrySupport.AcpRegistryCatalog,
              makeQwenCatalog((_settings, _cwd, env) => {
                localCapturedEnv = env;
                return Effect.succeed({
                  distribution: "local" as const,
                  spawn: {
                    command: process.execPath,
                    args: [agentScript],
                    ...(env === undefined ? {} : { env }),
                  },
                });
              }),
            ),
          );
          const localReady = yield* waitForSnapshot(
            plainLocal.snapshot.streamChanges,
            (s) => s.status === "ready",
          ).pipe(Effect.forkChild);
          yield* plainLocal.snapshot.refresh;
          yield* Fiber.join(localReady);
          expect(localCapturedEnv?.QWEN_HOME).toBe(copiedInstanceHome);
          expect(modelsCalls).toBe(1);
          expect(balanceCalls).toBe(1);
        }).pipe(Effect.scoped),
    );
  },
);
