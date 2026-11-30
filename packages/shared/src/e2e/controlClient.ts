// @effect-diagnostics nodeBuiltinImport:off -- Node's HTTP client accepts a Unix socket path.
import * as NodeHttp from "node:http";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

const MAX_RESPONSE_BYTES = 64 * 1024;
const RuntimeState = Schema.Struct({
  pid: Schema.optional(Schema.Int),
  controlSocketPath: Schema.optional(Schema.String),
});
const Challenge = Schema.Struct({ id: Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/)) });
const decodeRuntimeState = Schema.decodeUnknownOption(Schema.fromJsonString(RuntimeState));
const decodeChallenge = Schema.decodeUnknownOption(Schema.fromJsonString(Challenge));

export class ControlClientError extends Schema.TaggedError<ControlClientError>()(
  "ControlClientError",
  {
    stage: Schema.Literals(["discovery", "challenge", "proof", "request"]),
    status: Schema.optional(Schema.Number),
  },
) {
  override get message(): string {
    if (this.stage === "discovery") return "Local control channel is unavailable.";
    return `Local control ${this.stage} failed${this.status === undefined ? "" : ` (HTTP ${this.status})`}.`;
  }
}

const send = (
  socketPath: string,
  method: "GET" | "POST" | "DELETE",
  path: string,
  stage: "challenge" | "request",
  authorization?: string,
  body?: string,
  maxResponseBytes = MAX_RESPONSE_BYTES,
) =>
  Effect.tryPromise({
    try: (signal) =>
      new Promise<{ readonly status: number; readonly body: string }>((resolve, reject) => {
        const request = NodeHttp.request(
          {
            socketPath,
            method,
            path,
            agent: false,
            signal,
            headers: {
              host: "localhost",
              ...(authorization && { authorization }),
              ...(body === undefined
                ? {}
                : {
                    "content-type": "application/json",
                    "content-length": Buffer.byteLength(body),
                  }),
            },
          },
          (response) => {
            const chunks: Buffer[] = [];
            let size = 0;
            response.once("close", () => {
              for (const chunk of chunks) chunk.fill(0);
            });
            response.on("data", (chunk: Buffer) => {
              size += chunk.byteLength;
              if (size > maxResponseBytes) {
                chunk.fill(0);
                response.destroy(new Error("Control response too large."));
              } else {
                chunks.push(chunk);
              }
            });
            response.once("error", reject);
            response.once("end", () => {
              const bytes = Buffer.concat(chunks);
              try {
                resolve({ status: response.statusCode ?? 0, body: bytes.toString() });
              } finally {
                bytes.fill(0);
              }
            });
          },
        );
        request.once("error", reject);
        request.end(body);
      }),
    // Never attach request options or headers to errors or telemetry.
    catch: () => new ControlClientError({ stage }),
  }).pipe(
    Effect.timeoutOrElse({
      duration: "4 seconds",
      orElse: () => Effect.fail(new ControlClientError({ stage })),
    }),
    Effect.flatMap(({ status, body }) =>
      status >= 200 && status < 300
        ? Effect.succeed(body)
        : Effect.fail(new ControlClientError({ stage, status })),
    ),
  );

const findPublishedSocket = Effect.fnUntraced(function* (
  runtimeStatePaths: ReadonlyArray<string>,
  expectedPid?: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const runtimeStatePath of runtimeStatePaths) {
    const state = yield* fs.readFileString(runtimeStatePath).pipe(
      Effect.map((contents) => Option.getOrUndefined(decodeRuntimeState(contents))),
      Effect.orElseSucceed(() => undefined),
    );
    if (
      state?.controlSocketPath !== undefined &&
      path.isAbsolute(state.controlSocketPath) &&
      (expectedPid === undefined || state.pid === expectedPid)
    ) {
      return { runtimeStatePath, socketPath: state.controlSocketPath };
    }
  }
  return yield* new ControlClientError({ stage: "discovery" });
});

type Target =
  | { readonly runtimeStatePath: string }
  | { readonly runtimeStatePaths: ReadonlyArray<string>; readonly expectedPid: number };

const authorize = Effect.fnUntraced(function* (input: Target) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { runtimeStatePath, socketPath } =
    "runtimeStatePath" in input
      ? yield* findPublishedSocket([input.runtimeStatePath])
      : yield* findPublishedSocket(input.runtimeStatePaths, input.expectedPid);

  const challenge = decodeChallenge(
    yield* send(socketPath, "POST", "/control/challenge", "challenge"),
  );
  if (Option.isNone(challenge)) return yield* new ControlClientError({ stage: "challenge" });

  const { id } = challenge.value;
  const bytes = yield* Effect.scoped(
    Effect.gen(function* () {
      const file = yield* fs.open(path.join(path.dirname(runtimeStatePath), "control", "ch", id), {
        flag: "r",
        noFollow: true,
      });
      return yield* file.readAlloc(33);
    }),
  ).pipe(Effect.mapError(() => new ControlClientError({ stage: "proof" })));
  if (Option.isNone(bytes) || bytes.value.byteLength !== 32) {
    if (Option.isSome(bytes)) bytes.value.fill(0);
    return yield* new ControlClientError({ stage: "proof" });
  }
  const proof = Buffer.from(
    bytes.value.buffer,
    bytes.value.byteOffset,
    bytes.value.byteLength,
  ).toString("base64url");
  bytes.value.fill(0);
  return { socketPath, authorization: `T3-Control ${id}.${proof}` };
});

/** Send one local control request using the published socket and a freshly read proof. */
export const request = Effect.fnUntraced(function* (
  input: Target & {
    readonly method: "GET" | "POST" | "DELETE";
    readonly route: `/${string}`;
    readonly body?: string;
    readonly maxResponseBytes?: number;
  },
) {
  const { socketPath, authorization } = yield* authorize(input);
  return yield* send(
    socketPath,
    input.method,
    input.route,
    "request",
    authorization,
    input.body,
    input.maxResponseBytes,
  );
});

/** Open one owner-authorized stream. Unsubscribing destroys the Unix connection. */
export const requestLines = (
  input: Target & {
    readonly route: `/${string}`;
    readonly accept?: string;
  },
) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const { socketPath, authorization } = yield* authorize(input);
      const error = new ControlClientError({ stage: "request" });
      const response = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: (signal) =>
            new Promise<NodeHttp.IncomingMessage>((resolve, reject) => {
              const request = NodeHttp.request(
                {
                  socketPath,
                  method: "GET",
                  path: input.route,
                  agent: false,
                  signal,
                  headers: {
                    host: "localhost",
                    authorization,
                    ...(input.accept ? { accept: input.accept } : {}),
                  },
                },
                (response) => {
                  response.on("error", () => {});
                  resolve(response);
                },
              );
              request.once("error", reject);
              request.end();
            }),
          catch: () => error,
        }),
        (response) =>
          Effect.sync(() => {
            response.destroy();
          }),
        { interruptible: true },
      );
      const status = response.statusCode ?? 0;
      if (status < 200 || status >= 300)
        return yield* new ControlClientError({ stage: "request", status });
      let total = 0;
      return Stream.fromAsyncIterable<Uint8Array, ControlClientError>(response, () => error).pipe(
        Stream.mapEffect((bytes) => {
          total += bytes.byteLength;
          return total > 1024 * 1024 ? Effect.fail(error) : Effect.succeed(bytes);
        }),
        Stream.decodeText(),
        Stream.splitLines,
      );
    }),
  );
