import {
  MODELSCOPE_API_KEY_ENV,
  MODELSCOPE_BALANCE_URL,
  MODELSCOPE_FIXED_QWEN4_MAX_DISPLAY_NAME,
  MODELSCOPE_FIXED_QWEN4_MAX_MODEL_ID,
  MODELSCOPE_INFERENCE_BASE_URL,
  MODELSCOPE_SHARED_KEY_ID,
  type ServerProviderUsageLimits,
} from "@t3tools/contracts";
import { makeUnavailableUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Hex from "effect/encoding/Hex";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

/** Maximum response payload read from ModelScope endpoints (1 MiB). */
export const MODELSCOPE_MAX_RESPONSE_BYTES = 1024 * 1024;

/** Neutral generic client User-Agent (not a browser string, app name, or owner identity). */
export const MODELSCOPE_GENERIC_USER_AGENT = "http-client/1.0";

export const MODELSCOPE_NOT_SET_UP_MESSAGE = `Not set up. Paste your ModelScope API key in Settings › Providers › Shared keys under "${MODELSCOPE_SHARED_KEY_ID}".`;

export const MODELSCOPE_AUTH_REJECTED_MESSAGE = `ModelScope rejected the API key. Update the "${MODELSCOPE_SHARED_KEY_ID}" key in Settings › Providers › Shared keys.`;

export interface ModelScopeEndpointConfig {
  readonly inferenceBaseUrl: string;
  readonly balanceUrl: string;
}

export class ModelScopeEndpoints extends Context.Service<
  ModelScopeEndpoints,
  ModelScopeEndpointConfig
>()("@t3tools/provider-acp-registry/server/modelscope/ModelScopeEndpoints") {}

export const DEFAULT_MODELSCOPE_ENDPOINTS: ModelScopeEndpointConfig = {
  inferenceBaseUrl: MODELSCOPE_INFERENCE_BASE_URL,
  balanceUrl: MODELSCOPE_BALANCE_URL,
};

export interface ModelScopeCatalogModel {
  readonly id: string;
  readonly name: string;
  readonly fixed?: boolean;
  readonly imageInput?: boolean;
  readonly thinking?: boolean;
}

export const MODELSCOPE_FIXED_QWEN4_MAX: ModelScopeCatalogModel = {
  id: MODELSCOPE_FIXED_QWEN4_MAX_MODEL_ID,
  name: MODELSCOPE_FIXED_QWEN4_MAX_DISPLAY_NAME,
  fixed: true,
  imageInput: true,
  thinking: true,
};

export type ModelScopeModelDiscoveryResult =
  | {
      readonly status: "ok";
      readonly models: ReadonlyArray<ModelScopeCatalogModel>;
    }
  | {
      readonly status: "auth_failed";
      readonly message: string;
    }
  | {
      readonly status: "models_unavailable";
      readonly models: ReadonlyArray<ModelScopeCatalogModel>;
      readonly warning: string;
    };

const NON_CHAT_MODEL_PATTERN =
  /(?:^|[-_.])(embedding|embed|rerank|reranker|image|edit|video|wan|diffusion|t2i|i2i|i2v|t2v|layered|audio|asr|tts|speech|voice|captioner|realtime|guard|safety|moderation|reward|prm|orm|base|gguf|awq|gptq|mlx|exl2)(?:$|[-_.])/u;

const SUPERSEDED_QWEN_PATTERN =
  /^qwen(?:1(?:\.5)?|2(?:\.5)?)(?:[-_.]|$)|^qwen-(?:\d+(?:_\d+)?b|vl(?:-chat)?)(?:[-_]|$)/u;

const CURRENT_QWEN_CHAT_PATTERN = /^qwen(?:3\.(?:[5-9]|\d{2,})|[4-9](?:\.\d+)?)(?:[-_.]|$)/u;

/**
 * Keeps Qwen 3.5+ chat/coding/multimodal models returned by `/v1/models`
 * while excluding non-Qwen families, embeddings, rerankers, media generators,
 * guards, base checkpoints, and superseded Qwen 1/2/3.0 generations.
 */
export function isCurrentModelScopeQwenChatModel(modelId: string): boolean {
  const trimmed = modelId.trim();
  if (trimmed.length === 0) return false;
  const lower = trimmed.toLowerCase();
  const slashIndex = lower.lastIndexOf("/");
  const basename = slashIndex >= 0 ? lower.slice(slashIndex + 1) : lower;
  if (!basename.startsWith("qwen")) return false;
  if (SUPERSEDED_QWEN_PATTERN.test(basename)) return false;
  if (NON_CHAT_MODEL_PATTERN.test(basename)) return false;
  return CURRENT_QWEN_CHAT_PATTERN.test(basename);
}

export function displayNameForModelScopeModel(modelId: string): string {
  const trimmed = modelId.trim();
  if (trimmed === MODELSCOPE_FIXED_QWEN4_MAX_MODEL_ID) {
    return MODELSCOPE_FIXED_QWEN4_MAX_DISPLAY_NAME;
  }
  const slashIndex = trimmed.indexOf("/");
  return slashIndex >= 0 && slashIndex < trimmed.length - 1
    ? trimmed.slice(slashIndex + 1)
    : trimmed;
}

const OpenAiModelsResponse = Schema.Struct({
  data: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
});
const decodeOpenAiModelsJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OpenAiModelsResponse),
);

function entryAdvertisesImageInput(entry: Record<string, unknown>): boolean {
  const hasImageInArray = (value: unknown) =>
    Array.isArray(value) &&
    value.some((item) => typeof item === "string" && item.toLowerCase() === "image");
  if (hasImageInArray(entry.input_modalities)) return true;
  if (hasImageInArray(entry.modalities)) return true;
  const modalities = asPlainRecord(entry.modalities);
  if (modalities.image === true) return true;
  const architecture = asPlainRecord(entry.architecture);
  if (hasImageInArray(architecture.input_modalities)) return true;
  const capabilities = asPlainRecord(entry.capabilities);
  if (capabilities.vision === true || capabilities.image === true) return true;
  if (hasImageInArray(capabilities.input)) return true;
  return false;
}

const FiniteNumber = Schema.Union([Schema.Number, Schema.NumberFromString]).check(
  Schema.isFinite(),
);

const ModelScopeBalanceResponse = Schema.Struct({
  success: Schema.Boolean,
  message: Schema.optional(Schema.NullOr(Schema.String)),
  data: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        available_balance: FiniteNumber.check(Schema.isGreaterThanOrEqualTo(0)),
        total_balance: Schema.optional(FiniteNumber),
        frozen_amount: Schema.optional(FiniteNumber),
      }),
    ),
  ),
});
const decodeBalanceResponseJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ModelScopeBalanceResponse),
);

function modelScopeHeaders() {
  return HttpClientRequest.setHeaders({
    accept: "application/json",
    "user-agent": MODELSCOPE_GENERIC_USER_AGENT,
  });
}

/**
 * Always uses a dedicated redirect-refusing FetchHttpClient so ModelScope
 * requests never inherit the server's ambient redirect-following client.
 */
function runModelScopeHttp<A, E>(
  effect: Effect.Effect<A, E, HttpClient.HttpClient>,
): Effect.Effect<A, E> {
  return effect.pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
  );
}

const readBoundedResponseText = (
  response: HttpClientResponse.HttpClientResponse,
  maxBytes: number = MODELSCOPE_MAX_RESPONSE_BYTES,
) =>
  Effect.gen(function* () {
    const contentLengthHeader = response.headers["content-length"];
    if (contentLengthHeader !== undefined) {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > maxBytes) {
        return yield* Effect.fail("response_too_large" as const);
      }
    }
    const { chunks, totalBytes } = yield* Stream.runFoldEffect(
      response.stream,
      () => ({ chunks: [] as Array<Uint8Array>, totalBytes: 0 }),
      (state, chunk) => {
        const nextTotal = state.totalBytes + chunk.byteLength;
        if (nextTotal > maxBytes) {
          return Effect.fail("response_too_large" as const);
        }
        state.chunks.push(chunk);
        return Effect.succeed({ chunks: state.chunks, totalBytes: nextTotal });
      },
    );
    const combined = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(combined);
  });

function resolveEndpoints(
  override?: Partial<ModelScopeEndpointConfig>,
): Effect.Effect<ModelScopeEndpointConfig> {
  return Effect.serviceOption(ModelScopeEndpoints).pipe(
    Effect.map((fromContext) => {
      const base = Option.getOrElse(fromContext, () => DEFAULT_MODELSCOPE_ENDPOINTS);
      return {
        inferenceBaseUrl: override?.inferenceBaseUrl ?? base.inferenceBaseUrl,
        balanceUrl: override?.balanceUrl ?? base.balanceUrl,
      };
    }),
  );
}

/**
 * Fetches current Qwen chat models from ModelScope's authenticated `/v1/models`
 * and always leads with the fixed gated `Qwen-Ambassador/Qwen4-Max` entry.
 */
export const discoverModelScopeModels = Effect.fnUntraced(function* (
  apiKey: Redacted.Redacted<string>,
  options?: { readonly endpoints?: Partial<ModelScopeEndpointConfig> },
) {
  const token = Redacted.value(apiKey).trim();
  const { inferenceBaseUrl } = yield* resolveEndpoints(options?.endpoints);
  const modelsUrl = `${inferenceBaseUrl.replace(/\/+$/u, "")}/models`;
  const request = HttpClientRequest.get(modelsUrl).pipe(
    HttpClientRequest.bearerToken(Redacted.make(token)),
    modelScopeHeaders(),
  );

  const responseResult = yield* runModelScopeHttp(
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const response = yield* client.execute(request);
      if (response.status === 401 || response.status === 403) {
        return { kind: "auth_failed" as const, status: response.status };
      }
      if (response.status < 200 || response.status >= 300) {
        return { kind: "http_error" as const, status: response.status };
      }
      const text = yield* readBoundedResponseText(response);
      const decoded = yield* decodeOpenAiModelsJson(text);
      return { kind: "ok" as const, data: decoded.data };
    }),
  ).pipe(Effect.timeout("15 seconds"), Effect.result);

  if (responseResult._tag === "Failure") {
    return {
      status: "models_unavailable",
      models: [MODELSCOPE_FIXED_QWEN4_MAX],
      warning: "Could not read additional models from ModelScope; offering Qwen4 Max.",
    } satisfies ModelScopeModelDiscoveryResult;
  }

  const outcome = responseResult.success;
  if (outcome.kind === "auth_failed") {
    return {
      status: "auth_failed",
      message: MODELSCOPE_AUTH_REJECTED_MESSAGE,
    } satisfies ModelScopeModelDiscoveryResult;
  }

  if (outcome.kind === "http_error") {
    return {
      status: "models_unavailable",
      models: [MODELSCOPE_FIXED_QWEN4_MAX],
      warning: `Could not read additional models from ModelScope (HTTP ${outcome.status}); offering Qwen4 Max.`,
    } satisfies ModelScopeModelDiscoveryResult;
  }

  const seen = new Set<string>([MODELSCOPE_FIXED_QWEN4_MAX.id]);
  const models: ModelScopeCatalogModel[] = [MODELSCOPE_FIXED_QWEN4_MAX];
  for (const entry of outcome.data) {
    if (typeof entry.id !== "string") continue;
    const id = entry.id.trim();
    if (seen.has(id) || !isCurrentModelScopeQwenChatModel(id)) continue;
    seen.add(id);
    const imageInput = entryAdvertisesImageInput(entry);
    models.push({
      id,
      name: displayNameForModelScopeModel(id),
      ...(imageInput ? { imageInput: true } : {}),
    });
  }
  return { status: "ok", models } satisfies ModelScopeModelDiscoveryResult;
});

/**
 * Builds Qwen Code v0.28.7 `$version: 4` OpenAI-compatible settings JSON for
 * the isolated ModelScope home. Credentials stay in `envKey` and are never
 * written to disk.
 */
export function buildModelScopeQwenHomeSettings(input: {
  readonly models: ReadonlyArray<ModelScopeCatalogModel>;
  readonly inferenceBaseUrl?: string;
}): Record<string, unknown> {
  const baseUrl = input.inferenceBaseUrl ?? MODELSCOPE_INFERENCE_BASE_URL;
  const models = input.models.length > 0 ? input.models : [MODELSCOPE_FIXED_QWEN4_MAX];
  return {
    $version: 4,
    modelProviders: {
      openai: models.map((model) => ({
        id: model.id,
        name: model.name,
        baseUrl,
        envKey: MODELSCOPE_API_KEY_ENV,
        ...(model.imageInput || model.thinking
          ? {
              capabilities: {
                ...(model.imageInput ? { vision: true } : {}),
                ...(model.thinking
                  ? {
                      reasoning: {
                        profile: "qwen-chat-template",
                      },
                    }
                  : {}),
              },
            }
          : {}),
        ...(model.imageInput
          ? {
              generationConfig: {
                modalities: { image: true },
              },
            }
          : {}),
      })),
    },
    security: {
      auth: {
        selectedType: "openai",
      },
    },
    privacy: {
      usageStatisticsEnabled: false,
    },
    model: {
      name: models[0]!.id,
    },
  };
}

const encodePrettyJson = Schema.encodeSync(fromJsonStringPretty(Schema.Unknown));
const decodeJsonObject = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

function asPlainRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * Merges only the ModelScope-owned keys into an existing Qwen settings object,
 * preserving user-managed fields such as `mcpServers` or other provider sections.
 */
export function mergeModelScopeQwenHomeSettings(
  existing: Record<string, unknown>,
  input: {
    readonly models: ReadonlyArray<ModelScopeCatalogModel>;
    readonly inferenceBaseUrl?: string;
  },
): Record<string, unknown> {
  const models = input.models.length > 0 ? input.models : [MODELSCOPE_FIXED_QWEN4_MAX];
  const managed = buildModelScopeQwenHomeSettings({
    models,
    ...(input.inferenceBaseUrl ? { inferenceBaseUrl: input.inferenceBaseUrl } : {}),
  });
  const managedProviders = asPlainRecord(managed.modelProviders);
  const existingProviders = asPlainRecord(existing.modelProviders);
  const existingSecurity = asPlainRecord(existing.security);
  const existingAuth = asPlainRecord(existingSecurity.auth);
  const existingPrivacy = asPlainRecord(existing.privacy);
  const existingModel = asPlainRecord(existing.model);
  const validModelIds = new Set(models.map((model) => model.id));
  const preservedModelName =
    typeof existingModel.name === "string" && validModelIds.has(existingModel.name)
      ? existingModel.name
      : models[0]!.id;

  return {
    ...existing,
    $version: 4,
    modelProviders: {
      ...existingProviders,
      openai: managedProviders.openai,
    },
    security: {
      ...existingSecurity,
      auth: {
        ...existingAuth,
        selectedType: "openai",
      },
    },
    privacy: {
      ...existingPrivacy,
      usageStatisticsEnabled: false,
    },
    model: {
      ...existingModel,
      name: preservedModelName,
    },
  };
}

/** Whether these settings already offer every one of `models` at `baseUrl`. */
function listsModels(
  settings: Record<string, unknown>,
  models: ReadonlyArray<ModelScopeCatalogModel>,
  baseUrl: string,
): boolean {
  const listed = asPlainRecord(settings.modelProviders).openai;
  return (
    Array.isArray(listed) &&
    models.every((model) =>
      listed.some((entry) => {
        const { id, baseUrl: entryBaseUrl } = asPlainRecord(entry);
        return id === model.id && entryBaseUrl === baseUrl;
      }),
    )
  );
}

/**
 * Atomically updates `<qwenHome>/settings.json`, merging only app-owned keys
 * into valid existing settings and moving unparseable files aside to
 * `settings.json.bak`. Never writes API keys or touches any other Qwen home.
 */
export const syncModelScopeQwenHomeSettings = Effect.fn("syncModelScopeQwenHomeSettings")(
  function* (input: {
    readonly qwenHome: string;
    readonly models: ReadonlyArray<ModelScopeCatalogModel>;
    readonly inferenceBaseUrl?: string;
    /** `models` is only the fallback of a failed read: models listed before stay. */
    readonly keepListed?: boolean;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { inferenceBaseUrl } = yield* resolveEndpoints(
      input.inferenceBaseUrl ? { inferenceBaseUrl: input.inferenceBaseUrl } : undefined,
    );
    const settingsPath = path.join(input.qwenHome, "settings.json");
    const existing = yield* fs
      .readFileString(settingsPath)
      .pipe(
        Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed<string | null>(null)),
      );

    let nextObject: Record<string, unknown>;
    if (existing !== null) {
      const parsed = decodeJsonObject(existing);
      if (
        input.keepListed &&
        Option.isSome(parsed) &&
        listsModels(parsed.value, input.models, inferenceBaseUrl)
      )
        return settingsPath;
      if (Option.isSome(parsed)) {
        nextObject = mergeModelScopeQwenHomeSettings(parsed.value, {
          models: input.models,
          inferenceBaseUrl,
        });
      } else {
        const backupPath = path.join(input.qwenHome, "settings.json.bak");
        yield* fs.rename(settingsPath, backupPath);
        nextObject = buildModelScopeQwenHomeSettings({ models: input.models, inferenceBaseUrl });
      }
    } else {
      nextObject = buildModelScopeQwenHomeSettings({ models: input.models, inferenceBaseUrl });
    }

    const contents = `${encodePrettyJson(nextObject)}\n`;
    if (existing === contents) return settingsPath;
    yield* fs.makeDirectory(input.qwenHome, { recursive: true });
    yield* writeFileStringAtomically({ filePath: settingsPath, contents });
    return settingsPath;
  },
);

/**
 * Reads the account's remaining Magicube balance (`available_balance`) from
 * ModelScope's official OpenAPI endpoint. Never estimates calls left or prices.
 */
export const readModelScopeUsageLimits = Effect.fnUntraced(function* (
  resolveApiKey: Effect.Effect<Redacted.Redacted<string> | undefined>,
  options?: { readonly endpoints?: Partial<ModelScopeEndpointConfig> },
) {
  const apiKey = yield* resolveApiKey;
  const token = apiKey === undefined ? undefined : Redacted.value(apiKey).trim();
  if (!token) {
    const now = yield* DateTime.now;
    return {
      ...makeUnavailableUsageLimits({
        checkedAt: DateTime.formatIso(now),
        reason: "unsupported",
        message: MODELSCOPE_NOT_SET_UP_MESSAGE,
      }),
      requiredApiKey: MODELSCOPE_API_KEY_ENV,
    } satisfies ServerProviderUsageLimits;
  }

  const { balanceUrl } = yield* resolveEndpoints(options?.endpoints);
  const crypto = yield* Crypto.Crypto;
  const credentialFingerprint = yield* crypto
    .digest("SHA-256", new TextEncoder().encode(`modelscope-balance:${token}`))
    .pipe(Effect.map(Hex.encode), Effect.orDie);
  const request = HttpClientRequest.get(balanceUrl).pipe(
    HttpClientRequest.bearerToken(Redacted.make(token)),
    modelScopeHeaders(),
  );

  const responseResult = yield* runModelScopeHttp(
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const response = yield* client.execute(request);
      if (response.status < 200 || response.status >= 300) {
        return null;
      }
      const text = yield* readBoundedResponseText(response);
      return yield* decodeBalanceResponseJson(text);
    }),
  ).pipe(Effect.timeout("15 seconds"), Effect.result);

  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  if (responseResult._tag === "Failure" || responseResult.success === null) {
    return {
      credentialFingerprint,
      ...makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: "ModelScope could not report remaining magicubes.",
      }),
    } satisfies ServerProviderUsageLimits;
  }

  const body = responseResult.success;
  if (!body.success || body.data === undefined || body.data === null) {
    return {
      credentialFingerprint,
      ...makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: "ModelScope could not report remaining magicubes.",
      }),
    } satisfies ServerProviderUsageLimits;
  }

  return {
    checkedAt,
    windows: [],
    balance: {
      available: body.data.available_balance,
      unit: "magicubes",
      label: "Magicubes",
    },
    credentialFingerprint,
  } satisfies ServerProviderUsageLimits;
});
