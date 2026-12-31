// @effect-diagnostics nodeBuiltinImport:off -- Private Node stream and process boundary. Never registered with a relay.
import type { ApiKeyMetadata } from "@t3tools/contracts";
import * as NodeHttp from "node:http";
import * as NodeCrypto from "node:crypto";
import type * as NodeStream from "node:stream";
import type * as NodeNet from "node:net";
import * as NodeTimers from "node:timers";
import { directHttpClient } from "../outboundHttp.ts";
import { isDirectLocalRequest, requestProvenance } from "../requestProvenance.ts";
import { createSecretRedactor } from "./SecretRedactor.ts";
import { validEndpoint } from "./ApiKeyLedger.ts";
import { tagProject, observeCost, type RequestProject } from "./ProjectKeyUsage.ts";
import { privateToolChat, onChatPrivacyChange } from "../bots/botsRuntime.ts";

// This private listener is never mounted on an SSHCode or relay socket.
// Keep dispatch and the separate-listener inventory in sync.
export const TOOL_GATE_ROUTES = {
  stream: { method: "GET", path: "/connect" },
  model: { methods: ["GET", "POST"] as readonly string[], path: "/*" },
} as const;

type Launch = (stream: NodeStream.Duplex, request: NodeHttp.IncomingMessage) => Promise<void>;
type Use = () => Promise<string | { modalId: string; modalSecret: string } | undefined>;
type Privacy = { thread: string; privateNow?: (() => boolean) | undefined };
const privateCaller = (entry: Privacy) =>
  entry.privateNow ? entry.privateNow() : privateToolChat(entry.thread);
type Grant = Privacy & { valid: (rows: readonly ApiKeyMetadata[]) => boolean };
type Endpoint = Grant & {
  provider?: string | undefined;
  target: string;
  use: Use;
  instance: string;
  project?: RequestProject;
  command?: true;
};
type ModelGrant = Endpoint & {
  identity: string;
  responses: Set<NodeHttp.ServerResponse>;
  once?: { until: number; used: boolean; timeout: ReturnType<typeof NodeTimers.setTimeout> };
};
type AuthHeader = "authorization" | "x-api-key" | "x-goog-api-key" | "xi-api-key";
type ParsedAuth = { readonly token: string; readonly header: AuthHeader };

function extractAuth(req: NodeHttp.IncomingMessage): ParsedAuth | undefined {
  const found: ParsedAuth[] = [];
  const rawAuth = req.headers.authorization;
  if (Array.isArray(rawAuth)) return undefined;
  if (typeof rawAuth === "string") {
    // SDKs send the handle in their provider's own form: fal's `Key` and
    // W&B's Basic `api:<key>` as well as Bearer.
    const basic = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(rawAuth)?.[1];
    const match =
      /^(?:Bearer|Key) ([0-9a-f]{64})$/i.exec(rawAuth) ??
      (basic === undefined
        ? null
        : /^api:([0-9a-f]{64})$/i.exec(Buffer.from(basic, "base64").toString("latin1")));
    if (match) found.push({ token: match[1]!.toLowerCase(), header: "authorization" });
  }
  for (const header of ["x-api-key", "x-goog-api-key", "xi-api-key"] as const) {
    const raw = req.headers[header];
    if (raw === undefined) continue;
    if (Array.isArray(raw)) return undefined;
    if (/^[0-9a-f]{64}$/i.test(raw)) {
      found.push({ token: raw.toLowerCase(), header });
    }
  }
  if (!found.length) return undefined;
  const first = found[0]!;
  if (found.some((entry) => entry.token !== first.token)) return undefined;
  return found.find((entry) => entry.header !== "authorization") ?? first;
}

// Allow API resource paths below the owner's chosen base. Do not forward
// arbitrary headers, browser credentials, alternate hosts or redirects.
export function resource(base: string, path: string) {
  if (
    !validEndpoint(base) ||
    !/^\/(?!\/)/.test(path) ||
    /(?:[\\#]|%(?:0[0-9a-f]|1[0-9a-f]|7f|2e|2f|5c|25)|\/\.{1,2}(?:\/|\?|;|$))/i.test(path)
  )
    throw new Error();
  const root = new URL(base);
  const prefix = root.pathname.replace(/\/$/, "");
  const url = new URL(root.origin + prefix + path);
  if (
    url.origin !== root.origin ||
    !url.pathname.startsWith(prefix + "/") ||
    Array.from(path).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) ||
    [...url.searchParams.keys()].some((k) =>
      /^(?:x-goog-api-key|x-api-key|xi-api-key|x-modal-token-id|x-modal-token-secret|(?:api[_-]?)?key|access_token|auth|authorization)$/i.test(
        k,
      ),
    )
  )
    throw new Error();
  return url;
}

type Send = (url: URL, init: RequestInit) => Promise<Response>;

/** The provider never answered, which says nothing about the key. */
class ProviderUnreachable extends Error {
  override readonly name = "ProviderUnreachable";
  constructor(host: string) {
    super(`SSHCode could not reach ${host}. This is a network problem, not the key.`);
  }
}

/** Only a failed connection has a code here; a refused redirect has none. */
const isNetworkFailure = (error: unknown) =>
  error instanceof Error &&
  error.cause instanceof Error &&
  "code" in error.cause &&
  typeof error.cause.code === "string";

async function model(
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
  entry: Endpoint,
  authHeader: AuthHeader,
  send: Send,
) {
  if (!TOOL_GATE_ROUTES.model.methods.includes(request.method ?? "")) throw new Error();
  const url = resource(entry.target, request.url ?? "");
  const value = await entry.use();
  if (!value || response.destroyed || !privateCaller(entry)) throw new Error();
  const headers = new Headers();
  for (const name of [
    "accept",
    "content-type",
    "anthropic-version",
    "anthropic-beta",
    "openai-beta",
  ]) {
    const v = request.headers[name];
    if (typeof v === "string") headers.set(name, v);
  }
  if (typeof value === "string" && url.origin === "https://api.modal.com") throw new Error();
  const secrets = typeof value === "string" ? [value] : [value.modalId, value.modalSecret];
  if (typeof value !== "string") {
    if (url.origin !== "https://api.modal.com" || !value.modalId || !value.modalSecret)
      throw new Error();
    headers.set("x-modal-token-id", value.modalId);
    headers.set("x-modal-token-secret", value.modalSecret);
  } else if (entry.provider === "ELEVENLABS_API_KEY" && url.origin === "https://api.elevenlabs.io")
    headers.set("xi-api-key", value);
  else if (entry.provider === "EXA_API_KEY" && url.origin === "https://api.exa.ai")
    headers.set("x-api-key", value);
  else if (entry.provider === "FAL_KEY" && url.origin === "https://queue.fal.run")
    headers.set("authorization", "Key " + value);
  else if (entry.provider === "WANDB_API_KEY" && url.origin === "https://api.wandb.ai") {
    const basic = Buffer.from("api:" + value).toString("base64");
    secrets.push(basic);
    headers.set("authorization", "Basic " + basic);
  } else if (entry.command && url.origin === "https://generativelanguage.googleapis.com")
    headers.set("x-goog-api-key", value);
  else if (entry.command && url.origin === "https://api.anthropic.com")
    headers.set("x-api-key", value);
  else if (authHeader === "x-api-key") headers.set("x-api-key", value);
  else if (authHeader === "x-goog-api-key") headers.set("x-goog-api-key", value);
  else headers.set("authorization", "Bearer " + value);
  const abort = new AbortController();
  response.once("close", () => abort.abort());
  const init: RequestInit & { duplex: "half" } = {
    method: request.method!,
    duplex: "half",
    headers,
    redirect: "error",
    credentials: "omit",
    referrerPolicy: "no-referrer",
    ...(request.method === "POST"
      ? { body: request as unknown as NonNullable<RequestInit["body"]> }
      : {}),
    signal: abort.signal,
  };
  const project = entry.project;
  if (project) tagProject(url, request.headers, headers, project.name);
  let failed = true;
  let usage: ReturnType<typeof observeCost>;
  try {
    const upstream = await send(url, init).catch((error: unknown) => {
      throw isNetworkFailure(error) ? new ProviderUnreachable(url.hostname) : error;
    });
    if (upstream.redirected || (upstream.status >= 300 && upstream.status < 400)) throw new Error();
    response.statusCode = upstream.status;
    response.setHeader("cache-control", "no-store");
    const type = upstream.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (
      type &&
      ["application/json", "text/event-stream", "text/plain", "application/x-ndjson"].includes(type)
    )
      response.setHeader("content-type", type);
    if (project && upstream.ok) usage = observeCost(url, type);
    const filter = createSecretRedactor(secrets, (chunk) => {
      usage?.push(chunk);
      if (!response.destroyed) response.write(chunk);
    });
    const reader = upstream.body?.getReader();
    if (reader) {
      try {
        while (!response.destroyed) {
          const chunk = await reader.read();
          if (chunk.done) break;
          filter.push(chunk.value);
          if (response.writableNeedDrain && !response.destroyed)
            await new Promise<void>((resolve) => {
              const done = () => {
                response.off("drain", done);
                response.off("close", done);
                resolve();
              };
              response.once("drain", done);
              response.once("close", done);
            });
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
    }
    if (!response.destroyed) {
      filter.end();
      response.end();
      failed = !upstream.ok;
    }
  } finally {
    if (project) void project.record({ failed, cost: usage?.end() }).catch(() => {});
  }
}

// A single lazy loopback listener per server, absent when no tool is
// connected. The handle authorizes one fixed destination in a private chat.
// There is no operation for reading the underlying credential.
export function makeToolGate(transport?: Send, now = () => performance.now()) {
  const send = transport ?? globalThis.fetch;
  let commandClient: ReturnType<typeof directHttpClient> | undefined;
  const sendCommand: Send =
    transport ?? ((url, init) => (commandClient ??= directHttpClient(send)).send(url, init));
  const sessions = new Map<
    string,
    Privacy & { until: number; launch: Launch; valid?: Grant["valid"] }
  >();
  const models = new Map<string, ModelGrant>();
  const registered = new Map<string, string>();
  const sockets = new Set<NodeNet.Socket>();
  const pipes = new Map<NodeStream.Duplex, Grant & { end?: (() => void) | undefined }>();
  const shutdowns = new Set<() => void>();
  const scopes = new Map<string, symbol>();
  const scopeKey = (thread: string, instance: string) => thread + "\0" + instance;
  const refresh = new Set<string>();
  const forgetModel = (token: string, model: ModelGrant) => {
    if (model.once) NodeTimers.clearTimeout(model.once.timeout);
    models.delete(token);
    registered.delete(model.identity);
    for (const res of model.responses) res.destroy();
  };
  const dropModels = (thread: string, instance: string) => {
    for (const [token, model] of models)
      if (model.thread === thread && model.instance === instance) forgetModel(token, model);
  };
  const changed = (rows?: readonly ApiKeyMetadata[]) => {
    const invalid = (grant: Grant) =>
      !privateCaller(grant) || (rows !== undefined && !grant.valid(rows));
    for (const [token, lease] of sessions)
      if (
        !privateCaller(lease) ||
        (rows !== undefined && lease.valid !== undefined && !lease.valid(rows))
      ) {
        refresh.add(lease.thread);
        sessions.delete(token);
      }
    for (const [stream, grant] of pipes)
      if (invalid(grant)) {
        refresh.add(grant.thread);
        if (grant.end) grant.end();
        else stream.destroy();
      }
    for (const [token, model] of models)
      if (invalid(model)) {
        refresh.add(model.thread);
        forgetModel(token, model);
      }
  };
  const stop = onChatPrivacyChange(changed);
  let port = 0;
  let listening: Promise<void> | undefined;
  const direct = (request: NodeHttp.IncomingMessage) => {
    if (
      request.headers.host !== "127.0.0.1:" + port ||
      request.headers.origin !== undefined ||
      request.headers["sec-fetch-site"] !== undefined ||
      request.headers["sec-fetch-dest"] !== undefined
    )
      return false;
    return isDirectLocalRequest(
      requestProvenance({
        hostname: "127.0.0.1",
        remoteAddress: request.socket.remoteAddress,
        headers: request.headers as Record<string, string | undefined>,
      }),
    );
  };
  const server = NodeHttp.createServer((req, res) => {
    const auth = extractAuth(req);
    const entry = auth && direct(req) ? models.get(auth.token) : undefined;
    if (
      !entry ||
      !auth ||
      !privateCaller(entry) ||
      (entry.once && (entry.once.used || entry.once.until <= now()))
    ) {
      res.writeHead(403).end();
      return;
    }
    // Consume the lease before any asynchronous read, so two simultaneous
    // requests cannot both use it. Keep it revocable until the stream ends.
    if (entry.once) {
      entry.once.used = true;
      NodeTimers.clearTimeout(entry.once.timeout);
    }
    entry.responses.add(res);
    res.once("close", () => {
      entry.responses.delete(res);
      if (entry.once) forgetModel(auth.token, entry);
    });
    void model(req, res, entry, auth.header, entry.command ? sendCommand : send).catch((error) => {
      if (res.headersSent) res.destroy();
      else if (error instanceof ProviderUnreachable)
        res
          .writeHead(502, { "content-type": "application/json", "cache-control": "no-store" })
          .end(JSON.stringify({ error: { message: error.message } }));
      else res.writeHead(403).end();
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    const auth = extractAuth(req);
    if (
      !direct(req) ||
      req.method !== TOOL_GATE_ROUTES.stream.method ||
      req.url !== TOOL_GATE_ROUTES.stream.path ||
      req.headers.upgrade !== "sshcode-mcp" ||
      auth?.header !== "authorization" ||
      head.length > 0
    ) {
      socket.destroy();
      return;
    }
    const lease = sessions.get(auth.token);
    sessions.delete(auth.token);
    if (!lease || lease.until <= now() || !privateCaller(lease)) {
      socket.destroy();
      return;
    }
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: sshcode-mcp\r\n\r\n",
    );
    void lease.launch(socket, req).then(
      () => socket.end(),
      () => socket.destroy(),
    );
  });
  const ready = async () => {
    if (!listening)
      listening = new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          const address = server.address();
          if (!address || typeof address === "string") {
            reject(new Error());
            return;
          }
          port = address.port;
          server.unref();
          resolve();
        });
      });
    await listening;
  };
  return {
    // A replacement session can open before the previous process exits.
    // Its finalizer must not remove the replacement's handles.
    beginSession(thread: string, instance: string) {
      const key = scopeKey(thread, instance);
      const owner = Symbol();
      dropModels(thread, instance);
      scopes.set(key, owner);
      refresh.delete(thread);
      return () => {
        if (scopes.get(key) !== owner) return;
        scopes.delete(key);
        dropModels(thread, instance);
        refresh.delete(thread);
      };
    },
    needsRefresh: (thread: string) => refresh.has(thread),
    /** The chat let go of its old tools. A program it shares with other chats runs on, so no
     * `beginSession` says so. */
    refreshed: (thread: string) => {
      refresh.delete(thread);
    },
    /** `end` closes the stream in place of a plain destroy once its grant no longer holds. */
    guard(stream: NodeStream.Duplex, grant: Grant, end?: () => void) {
      pipes.set(stream, { ...grant, end });
      stream.once("close", () => pipes.delete(stream));
    },
    onClose(fn: () => void) {
      shutdowns.add(fn);
      return () => {
        shutdowns.delete(fn);
      };
    },
    changed,
    async mcp(
      thread: string,
      launch: Launch,
      valid?: Grant["valid"],
      privateNow?: Grant["privateNow"],
      kind: "command" | "mcp" = "mcp",
    ) {
      await ready();
      const at = now();
      for (const [id, item] of sessions) if (item.until <= at) sessions.delete(id);
      if (sessions.size >= 2048) throw new Error();
      const id = NodeCrypto.randomBytes(32).toString("hex");
      if (!privateCaller({ thread, privateNow })) throw new Error();
      sessions.set(id, {
        until: at + (kind === "command" ? 60_000 : 120_000),
        launch,
        thread,
        privateNow,
        ...(valid ? { valid } : {}),
      });
      return port + ":" + id;
    },
    async oneRequest(entry: Omit<Endpoint, "instance">, ttl: number) {
      if (!validEndpoint(entry.target) || !Number.isFinite(ttl) || ttl <= 0 || ttl > 60_000)
        throw new Error();
      const until = now() + ttl;
      await ready();
      if (!privateCaller(entry) || models.size >= 2048 || now() >= until) throw new Error();
      const token = NodeCrypto.randomBytes(32).toString("hex");
      // @effect-diagnostics-next-line globalTimers:off -- This unrefed timer belongs to the Node listener and is cancelled on socket close.
      const timeout = NodeTimers.setTimeout(() => {
        const grant = models.get(token);
        if (grant) forgetModel(token, grant);
      }, ttl);
      timeout.unref();
      models.set(token, {
        ...entry,
        instance: "",
        identity: token,
        responses: new Set(),
        once: { until, used: false, timeout },
      });
      return { base: "http://127.0.0.1:" + port, token };
    },
    /** No sharing across commands, including two in the same chat. Closing
     * the launcher socket cancels replies and invalidates every placeholder. */
    command(stream: NodeStream.Duplex, entry: Omit<Endpoint, "instance">) {
      if (
        !port ||
        stream.destroyed ||
        !pipes.has(stream) ||
        !privateCaller(entry) ||
        !validEndpoint(entry.target) ||
        models.size >= 2048
      )
        throw new Error();
      const token = NodeCrypto.randomBytes(32).toString("hex");
      const model: ModelGrant = {
        ...entry,
        command: true,
        instance: "",
        identity: token,
        responses: new Set(),
      };
      models.set(token, model);
      stream.once("close", () => forgetModel(token, model));
      return { base: "http://127.0.0.1:" + port, token };
    },
    async harness(identity: string, entry: Endpoint) {
      const scope = scopeKey(entry.thread, entry.instance);
      const owner = scopes.get(scope);
      if (!owner || !validEndpoint(entry.target)) throw new Error();
      await ready();
      if (
        scopes.get(scope) !== owner ||
        !privateCaller(entry) ||
        (!registered.has(identity) && models.size >= 2048)
      )
        throw new Error();
      const token = registered.get(identity) ?? NodeCrypto.randomBytes(32).toString("hex");
      models.set(token, {
        ...entry,
        identity,
        responses: models.get(token)?.responses ?? new Set(),
      });
      registered.set(identity, token);
      return { base: "http://127.0.0.1:" + port, token };
    },
    close() {
      stop();
      scopes.clear();
      refresh.clear();
      sessions.clear();
      pipes.clear();
      for (const fn of shutdowns) fn();
      shutdowns.clear();
      for (const [token, model] of models) forgetModel(token, model);
      registered.clear();
      for (const socket of sockets) socket.destroy();
      if (commandClient) void commandClient.destroy().catch(() => {});
      server.close();
    },
  };
}
export type ToolGate = ReturnType<typeof makeToolGate>;
