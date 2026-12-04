// @effect-diagnostics nodeBuiltinImport:off - proxies Metro's HTTP and inspector sockets.
/**
 * Serves Metro's production bundle compiled to `hermesc -O` bytecode on a proxy port
 * while forwarding manifests, assets, and Hermes inspector WebSockets to Metro.
 * Ported from upstream T3 Code PR #47395 (`scripts/mobile-behavior/release-bytecode.ts`).
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class ReleaseBytecodeError extends Schema.TaggedError<ReleaseBytecodeError>()(
  "ReleaseBytecodeError",
  { message: Schema.String },
) {}

export function releaseBundlePath(input: {
  readonly platform: "ios" | "android";
  readonly minify: boolean;
}): string {
  return `/apps/mobile/index.ts.bundle?platform=${input.platform}&dev=false&hot=false&minify=${input.minify ? "true" : "false"}&transform.engine=hermes&transform.bytecode=1&transform.routerRoot=app&transform.reactCompiler=true&unstable_transformProfile=hermes-stable`;
}

function hermescPath(checkout: string, hostPlatform: string): string {
  const fromApp = NodeModule.createRequire(NodePath.join(checkout, "apps/mobile/package.json"));
  const fromReactNative = NodeModule.createRequire(fromApp.resolve("react-native/package.json"));
  const platform = hostPlatform === "darwin" ? "osx-bin" : "linux64-bin";
  return NodePath.join(
    NodePath.dirname(fromReactNative.resolve("hermes-compiler/package.json")),
    "hermesc",
    platform,
    "hermesc",
  );
}

const metroGet = (port: number, path: string) =>
  Effect.callback<Buffer, ReleaseBytecodeError>((resume) => {
    // Metro on macOS binds IPv6 localhost (::1) as well as IPv4; use "localhost" so either works.
    const request = NodeHttp.get({ host: "localhost", port, path }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => {
        const body = Buffer.concat(chunks);
        resume(
          response.statusCode === 200
            ? Effect.succeed(body)
            : Effect.fail(
                new ReleaseBytecodeError({
                  message: `Metro production bundle failed (${response.statusCode}): ${body.toString().slice(0, 500)}`,
                }),
              ),
        );
      });
    });
    request.on("error", (error) =>
      resume(
        Effect.fail(
          new ReleaseBytecodeError({ message: `Metro did not answer: ${error.message}` }),
        ),
      ),
    );
    return Effect.sync(() => request.destroy());
  });

const compile = Effect.fn("releaseBytecode.compile")(function* (input: {
  readonly metroPort: number;
  readonly checkout: string;
  readonly out: string;
  readonly platform: "ios" | "android";
  readonly minify: boolean;
  readonly cachePath?: string;
}) {
  if (input.cachePath && NodeFS.existsSync(input.cachePath)) {
    return { bytecode: NodeFS.readFileSync(input.cachePath), cached: true as const };
  }
  NodeFS.mkdirSync(input.out, { recursive: true });
  const js = NodePath.join(input.out, "release.bundle.js");
  const hbc = `${js}.hbc`;
  const bundle = yield* metroGet(
    input.metroPort,
    releaseBundlePath({ platform: input.platform, minify: input.minify }),
  );
  NodeFS.writeFileSync(js, bundle);
  const hostPlatform = yield* HostProcess.Platform;
  yield* Effect.try({
    try: () => {
      const result = NodeChildProcess.spawnSync(
        hermescPath(input.checkout, hostPlatform),
        ["-O", "-emit-binary", "-w", "-out", hbc, js],
        { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
      );
      if (result.status !== 0) {
        throw new Error(result.error?.message ?? result.stderr ?? `exit ${result.status}`);
      }
    },
    catch: (cause) => new ReleaseBytecodeError({ message: `hermesc failed: ${String(cause)}` }),
  });
  const bytecode = NodeFS.readFileSync(hbc);
  if (input.cachePath) {
    NodeFS.mkdirSync(NodePath.dirname(input.cachePath), { recursive: true });
    const tmp = `${input.cachePath}.tmp`;
    NodeFS.writeFileSync(tmp, bytecode);
    NodeFS.renameSync(tmp, input.cachePath);
  }
  return { bytecode, cached: false as const };
});

function forward(metroPort: number, port: number) {
  return (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => {
    const headers = { ...request.headers };
    delete headers["accept-encoding"];
    const upstream = NodeHttp.request(
      { host: "localhost", port: metroPort, method: request.method, path: request.url, headers },
      (answer) => {
        const chunks: Buffer[] = [];
        answer.on("data", (chunk: Buffer) => chunks.push(chunk));
        answer.on("end", () => {
          let body = Buffer.concat(chunks);
          if (/json|text|multipart/.test(String(answer.headers["content-type"] ?? "")))
            body = Buffer.from(body.toString("utf8").replaceAll(`:${metroPort}`, `:${port}`));
          const out = { ...answer.headers, "content-length": String(body.length) };
          delete out["transfer-encoding"];
          response.writeHead(answer.statusCode ?? 502, out);
          response.end(body);
        });
      },
    );
    upstream.on("error", (error) => {
      response.writeHead(502);
      response.end(String(error));
    });
    request.pipe(upstream);
  };
}

function forwardUpgrade(metroPort: number, port: number, activeSockets: Set<NodeNet.Socket>) {
  return (request: NodeHttp.IncomingMessage, socket: NodeNet.Socket, head: Buffer) => {
    activeSockets.add(socket);
    socket.once("close", () => activeSockets.delete(socket));
    const upstream = NodeNet.connect(metroPort, "localhost", () => {
      const lines = [`${request.method} ${request.url} HTTP/${request.httpVersion}`];
      for (let index = 0; index < request.rawHeaders.length; index += 2)
        lines.push(
          `${request.rawHeaders[index]}: ${request.rawHeaders[index + 1]?.replaceAll(`:${port}`, `:${metroPort}`)}`,
        );
      upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head.length > 0) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
    activeSockets.add(upstream);
    upstream.once("close", () => activeSockets.delete(upstream));
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
  };
}

export const serveReleaseBytecode = Effect.fn("releaseBytecode.serve")(function* (input: {
  readonly port: number;
  readonly metroPort: number;
  readonly checkout: string;
  readonly out: string;
  readonly platform?: "ios" | "android";
  readonly minify?: boolean;
  readonly cachePath?: string;
}) {
  const { bytecode, cached } = yield* compile({
    metroPort: input.metroPort,
    checkout: input.checkout,
    out: input.out,
    platform: input.platform ?? "ios",
    minify: input.minify ?? true,
    ...(input.cachePath ? { cachePath: input.cachePath } : {}),
  });
  const activeSockets = new Set<NodeNet.Socket>();
  const toMetro = forward(input.metroPort, input.port);
  const server = NodeHttp.createServer((request, response) => {
    if (!/\.bundle(\?|$)/.test(request.url ?? "")) return toMetro(request, response);
    response.writeHead(200, {
      "content-type": "application/javascript",
      "content-length": String(bytecode.length),
    });
    response.end(bytecode);
  });
  server.on("upgrade", forwardUpgrade(input.metroPort, input.port, activeSockets));
  yield* Effect.acquireRelease(
    Effect.callback<void, ReleaseBytecodeError>((resume) => {
      server.once("error", (error) =>
        resume(Effect.fail(new ReleaseBytecodeError({ message: error.message }))),
      );
      server.listen(input.port, "0.0.0.0", () => resume(Effect.void));
    }),
    () =>
      Effect.sync(() => {
        for (const s of activeSockets) s.destroy();
        activeSockets.clear();
        server.closeAllConnections();
        server.close();
      }),
  );
  return { bytes: bytecode.length, cached } as const;
});
