/** Detects whether an OpenCode instance runs 1.x or 2.x, so the driver can pick its runtime. */
import { parseSemver } from "@t3tools/shared/semver";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import { parseGenericCliVersion } from "@t3tools/provider-core/server/snapshotProbe";

export interface ProbedOpenCode {
  readonly generation: "v1" | "v2";
  readonly version: string;
  /**
   * The binary names a build after its version (`opencode v2.0.28-localai.1`): someone built and
   * pinned it, and its own `upgrade` can't tell how it was installed, so T3 offers no update.
   */
  readonly customBuild?: true;
  /**
   * Channel named in that suffix (`localai`), without a trailing build number.
   * Official releases leave this unset and share one database.
   */
  readonly channel?: string;
}

/** A busy computer needs many seconds to start a program for the first time (as for Claude). */
const OPENCODE_VERSION_PROBE_TIMEOUT = "20 seconds";
const OPENCODE_SERVER_PROBE_TIMEOUT = "5 seconds";
// 2.x's own CLI decodes `{version, pid}` from `/api/info`; requiring both keeps unrelated JSON out.
const decodeApiInfo = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ version: Schema.String, pid: Schema.Int })),
);
const decodeGlobalHealth = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ healthy: Schema.Literal(true), version: Schema.String })),
);

function probed(version: string | null | undefined): ProbedOpenCode | undefined {
  const major = parseSemver(version ?? "")?.major;
  if (!version || major === undefined) return undefined;
  return { generation: major >= 2 ? "v2" : "v1", version };
}

/** Suffix of a pinned build: `opencode v2.0.28-localai.1` → `localai.1`. */
const CUSTOM_VERSION_SUFFIX = /\bv?\d+\.\d+\.\d+-([0-9A-Za-z][0-9A-Za-z._-]*)/;

/**
 * `localai.1` names the `localai` channel and build 1. A trailing number is the
 * build; the rest is the channel OpenCode uses for its database file.
 */
function channelFromCliOutput(output: string): string | undefined {
  const raw = output.match(CUSTOM_VERSION_SUFFIX)?.[1];
  if (raw === undefined) return undefined;
  const parts = raw.split(".").filter((part) => part.length > 0);
  const build = parts.at(-1);
  if (parts.length > 1 && build !== undefined && /^\d+$/.test(build)) parts.pop();
  const channel = parts.join(".");
  return channel.length > 0 ? channel : undefined;
}

/** `opencode --version` prints `1.18.32` on 1.x and `opencode v2.0.18` on 2.x. */
export const classifyOpenCodeCliVersion = (output: string): ProbedOpenCode | undefined => {
  const result = probed(parseGenericCliVersion(output));
  if (!result) return undefined;
  const channel = channelFromCliOutput(output);
  return channel === undefined ? result : { ...result, customBuild: true, channel };
};

/**
 * 2.x answers `/api/info` and 1.x answers `/global/health`. Each serves its web UI's HTML with a
 * 200 on the other's path, so only a JSON body counts. Both versions answer a wrong password with
 * a 401 on either path, so a 401 says nothing about the version.
 */
function classifyOpenCodeProbeResponse(
  path: "/api/info" | "/global/health",
  response: {
    readonly status: number;
    readonly contentType: string | undefined;
    readonly body: string;
  },
): ProbedOpenCode | "unauthorized" | undefined {
  if (response.status === 401) return "unauthorized";
  const mediaType = response.contentType?.split(";")[0]?.trim().toLowerCase();
  if (response.status !== 200 || mediaType !== "application/json") return undefined;
  const version: Option.Option<string> =
    path === "/api/info"
      ? Option.map(decodeApiInfo(response.body), (info) => info.version)
      : Option.map(decodeGlobalHealth(response.body), (health) => health.version);
  return probed(Option.getOrUndefined(version));
}

const probeOpenCodeBinary = Effect.fn("probeOpenCodeBinary")(function* (
  binaryPath: string,
  environment: NodeJS.ProcessEnv | undefined,
) {
  const runtime = yield* OpenCodeRuntime.OpenCodeRuntime;
  const { stdout } = yield* runtime
    .runOpenCodeCommand({
      binaryPath,
      args: ["--version"],
      ...(environment === undefined ? {} : { environment }),
    })
    .pipe(
      Effect.timeoutOrElse({
        duration: OPENCODE_VERSION_PROBE_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new OpenCodeRuntime.OpenCodeRuntimeError({
              operation: "probeOpenCodeBinary",
              detail: "OpenCode took too long to say its version. Try again.",
            }),
          ),
      }),
    );
  const result = classifyOpenCodeCliVersion(stdout);
  if (result) return result;
  return yield* new OpenCodeRuntime.OpenCodeRuntimeError({
    operation: "probeOpenCodeBinary",
    detail: `OpenCode did not say its version. SSHCode needs OpenCode v${OpenCodeRuntime.MINIMUM_OPENCODE_VERSION} or newer.`,
  });
});

// Server failures reach clients through the provider status, so their details are fixed text:
// the underlying error can carry the configured URL, its credentials, or the password header.
const probeOpenCodeServer = Effect.fn("probeOpenCodeServer")(function* (
  serverUrl: string,
  serverPassword: string,
) {
  const client = yield* HttpClient.HttpClient;
  const baseUrl = URL.parse(serverUrl.trim());
  if (baseUrl?.protocol !== "http:" && baseUrl?.protocol !== "https:") {
    return yield* new OpenCodeRuntime.OpenCodeRuntimeError({
      operation: "probeOpenCodeServer",
      detail: "The OpenCode server address must start with http:// or https://.",
    });
  }
  // UTF-8, as the 1.x SDK client sends it; `HttpClientRequest.basicAuth` uses Latin-1 `btoa`.
  const authorization = serverPassword
    ? `Basic ${Buffer.from(`opencode:${serverPassword}`, "utf8").toString("base64")}`
    : undefined;
  for (const path of ["/api/info", "/global/health"] as const) {
    // A path prefix and query on the configured URL are kept: `/base/?x=1` → `/base/api/info?x=1`.
    const url = new URL(baseUrl);
    url.pathname = `${url.pathname.replace(/\/+$/, "")}${path}`;
    const request = HttpClientRequest.get(url.href);
    const result = yield* client
      .execute(
        authorization
          ? HttpClientRequest.setHeader(request, "authorization", authorization)
          : request,
      )
      .pipe(
        Effect.flatMap((response) =>
          Effect.map(response.text, (body) =>
            classifyOpenCodeProbeResponse(path, {
              status: response.status,
              contentType: response.headers["content-type"],
              body,
            }),
          ),
        ),
        Effect.mapError(
          (cause) =>
            new OpenCodeRuntime.OpenCodeRuntimeError({
              operation: "probeOpenCodeServer",
              detail: "Couldn't reach the OpenCode server.",
              cause,
            }),
        ),
        Effect.timeoutOrElse({
          duration: OPENCODE_SERVER_PROBE_TIMEOUT,
          orElse: () =>
            Effect.fail(
              new OpenCodeRuntime.OpenCodeRuntimeError({
                operation: "probeOpenCodeServer",
                detail: "OpenCode took too long to say its version. Try again.",
              }),
            ),
        }),
      );
    if (result === "unauthorized") {
      return yield* new OpenCodeRuntime.OpenCodeRuntimeError({
        operation: "probeOpenCodeServer",
        detail: "The OpenCode server did not accept the password (401).",
      });
    }
    if (result !== undefined) return result;
  }
  return yield* new OpenCodeRuntime.OpenCodeRuntimeError({
    operation: "probeOpenCodeServer",
    detail: `The server did not identify itself as OpenCode. SSHCode needs OpenCode v${OpenCodeRuntime.MINIMUM_OPENCODE_VERSION} or newer.`,
  });
});

/** Probes a configured server when `serverUrl` is set, otherwise the local binary. */
export const probeOpenCodeRuntime = (
  settings: {
    readonly binaryPath: string;
    readonly serverUrl: string;
    readonly serverPassword: string;
  },
  environment?: NodeJS.ProcessEnv,
): Effect.Effect<
  ProbedOpenCode,
  OpenCodeRuntime.OpenCodeRuntimeError,
  HttpClient.HttpClient | OpenCodeRuntime.OpenCodeRuntime
> =>
  settings.serverUrl.trim().length > 0
    ? probeOpenCodeServer(settings.serverUrl, settings.serverPassword)
    : probeOpenCodeBinary(settings.binaryPath, environment);

/** Longest a binary version probe is reused while the executable stat looks unchanged. */
export const OPENCODE_BINARY_PROBE_CACHE_MAX_AGE_MS = 60 * 60_000;

/**
 * One instance's runtime, remembered after the first successful probe. Settings changes rebuild
 * the driver; `refresh` re-probes when `statKey` changed or `maxAgeMs` elapsed (so an in-place
 * upgrade re-routes without spawning `opencode --version` on every idle check). A failed probe
 * is never remembered, and leaves what is known of an unchanged binary. `lastSuccess` never
 * probes, for calls too hot to wait on one.
 */
export const makeOpenCodeRuntimeProbe = <E>(
  probe: Effect.Effect<ProbedOpenCode, E>,
  options?: {
    readonly statKey?: Effect.Effect<string | null>;
    readonly maxAgeMs?: number;
  },
) =>
  Effect.gen(function* () {
    const maxAgeMs = options?.maxAgeMs ?? OPENCODE_BINARY_PROBE_CACHE_MAX_AGE_MS;
    let cached:
      | {
          readonly fingerprint: string;
          readonly probedAt: number;
          readonly value: ProbedOpenCode;
        }
      | undefined;

    const runProbe = Effect.gen(function* () {
      // Read stat before probing so an upgrade during the probe shows on the next check.
      const fingerprint = options?.statKey ? yield* options.statKey : null;
      const now = yield* Clock.currentTimeMillis;
      if (
        fingerprint !== null &&
        cached !== undefined &&
        cached.fingerprint === fingerprint &&
        now - cached.probedAt < maxAgeMs
      ) {
        return cached.value;
      }
      const known = cached !== undefined && cached.fingerprint === fingerprint ? cached : undefined;
      const value = yield* probe.pipe(
        // The same file is the same version: a check that timed out on a busy machine must not
        // send a 2.x instance to the 1.x runtime.
        Effect.catch((error) => (known ? Effect.succeed(known.value) : Effect.fail(error))),
      );
      cached = fingerprint !== null ? { fingerprint, probedAt: now, value } : undefined;
      return value;
    });

    const cache = yield* Cache.makeWith(() => runProbe, {
      capacity: 1,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
    });

    return {
      get: Cache.get(cache, undefined),
      refresh: Cache.refresh(cache, undefined),
      lastSuccess: Cache.getSuccess(cache, undefined),
      invalidate: Effect.sync(() => {
        cached = undefined;
      }).pipe(Effect.andThen(Cache.invalidate(cache, undefined))),
    };
  });
