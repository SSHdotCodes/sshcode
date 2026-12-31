// @effect-diagnostics nodeBuiltinImport:off -- Exercise the actual private process and socket boundary with fixture data.
// @effect-diagnostics globalFetch:off -- Fixture loopback only.
import { describe, it, expect } from "@effect/vitest";
import { afterEach, beforeEach } from "vite-plus/test";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeStream from "node:stream";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import {
  McpServerName,
  type ApiKeyMetadata,
  type ResolvedMcpServer,
  ProviderInstanceId,
  ProviderDriverKind,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import {
  connectedMcpServers,
  connectionsFor,
  harnessEnvironment,
  missingKeyReasons,
} from "./ConnectedTools.ts";
import { bridge, credentialFetch } from "../cli/connectedMcp.ts";
import { launchTool, runConnectedTool, selectToolBindings } from "../cli/connectedTool.ts";
import {
  chatPrivacyChanged,
  registerThreadLinkAndLineageCheck,
  unregisterThreadLinkAndLineageCheck,
} from "../bots/botsRuntime.ts";
import { apiKeyProvider } from "./ApiKeyProvider.ts";
import { makeToolGate, resource } from "./ToolGate.ts";
import { argumentDigest, pinConnection, destinationMatches } from "./ToolDestination.ts";
import { validateConnection, type Peer } from "./ApiKeyLedger.ts";

const working = ThreadId.make("owner");
const fake = "disposable-private-fixture";
let disabled = false,
  reads = 0,
  sharedNow = false;
const link = {
  isLive: () => true,
  isLinked: (id: string) => sharedNow || id === "guest" || id === "link",
  lineageOf: () => undefined,
};
const invocation = { command: "/usr/bin/node", entrypoint: "/opt/t3/bin.mjs" };
const url = "https://example.invalid/api";
const model = {
  device: "Remote",
  kind: "harness",
  tool: "pi",
  variable: "TEST_TOKEN",
  baseVariable: "TEST_BASE_URL",
  delivery: "env",
  target: url,
} as const;
const remote = {
  device: "Remote",
  kind: "mcp",
  tool: "test",
  variable: "X_API_KEY",
  delivery: "env",
  target: url,
} as const;
const key: ApiKeyMetadata = {
  name: "FIXTURE_SECRET",
  id: "fixture",
  label: "Fixture",
  scope: "all",
  threadId: null,
  createdAt: 1,
  expiresAt: null,
  connections: [model, remote],
};
const access = (gate: ReturnType<typeof makeToolGate>, row = key) => ({
  peer: { machine: "Remote" } as Peer,
  gate,
  list: () => Effect.succeed([row]),
  resolveTool: () =>
    Effect.sync(() => {
      reads++;
      return disabled ? undefined : Redacted.make(fake);
    }),
});
let gates: ReturnType<typeof makeToolGate>[] = [];
function gateWith(...args: Parameters<typeof makeToolGate>) {
  const gate = makeToolGate(...args);
  gates.push(gate);
  return gate;
}
beforeEach(() => {
  disabled = false;
  reads = 0;
  sharedNow = false;
  registerThreadLinkAndLineageCheck(link);
});
afterEach(() => {
  for (const gate of gates) gate.close();
  gates = [];
  unregisterThreadLinkAndLineageCheck(link);
});

const useStream = (
  handle: string,
  proxy = false,
  authHeader: "authorization" | "x-api-key" = "authorization",
) =>
  new Promise<string>((resolve) => {
    const [, port, id] = handle.split(":");
    const req = NodeHttp.request({
      hostname: "127.0.0.1",
      port: Number(port),
      path: "/connect",
      agent: false,
      headers: {
        Connection: "Upgrade",
        Upgrade: "sshcode-mcp",
        ...(authHeader === "authorization"
          ? { authorization: "Bearer " + id }
          : { "x-api-key": id }),
        ...(proxy ? { "cf-ray": "fake" } : {}),
      },
    });
    req.on("error", () => resolve("refused"));
    req.once("upgrade", (_, socket, head) => {
      let output = head.toString();
      socket.on("error", () => resolve("refused"));
      socket.on("data", (part) => {
        output += part;
      });
      socket.on("close", () => resolve(output || "refused"));
    });
    req.end();
  });

describe("provider requests", () => {
  it("resolves only exact key names or the current computer's approved API service", () => {
    const api = { ...remote, kind: "api" as const, tool: "api", variable: "API_KEY" };
    expect(validateConnection(api, "CUSTOM")).toBe(true);
    expect(validateConnection(api, "OPENROUTER_API_KEY")).toBe(false);
    expect(validateConnection(api, "GEMINI_API_KEY_AUTO")).toBe(false);
    expect(
      apiKeyProvider({ name: "GEMINI_API_KEY_AUTO", connections: [api] }, "Remote"),
    ).toBeUndefined();
    expect(apiKeyProvider({ name: "OPENROUTER_API_KEY", connections: [api] }, "Remote")).toBe(
      "https://openrouter.ai",
    );
    expect(apiKeyProvider({ name: "NOT_OPENROUTER_API_KEY" }, "Remote")).toBeUndefined();
    expect(apiKeyProvider({ name: "CUSTOM", connections: [api] }, "Remote")).toBe(api.target);
    expect(apiKeyProvider({ name: "CUSTOM", connections: [api] }, "Mac")).toBeUndefined();
  });
  it("attaches project metadata only to the right origin and counts a final provider amount once", async () => {
    const received: Headers[] = [];
    const usage: Array<{ cost?: number | undefined; failed: boolean }> = [];
    const gate = gateWith(async (endpoint, init) => {
      received.push(new Headers(init.headers));
      if (endpoint.origin === "https://openrouter.ai")
        return new Response(
          'data: {"choices":[{"text":"not a bill","usage":{"cost":50}}]}\n\ndata: {"usage":{"cost":0.25}}\n\ndata: {"usage":{"cost":0.25}}\n\ndata: [DONE]\n\n',
          { headers: { "content-type": "text/event-stream" } },
        );
      return new Response('{"usage":{"cost":1.23}}', {
        headers: { "content-type": "application/json" },
      });
    });
    for (const target of [
      "https://openrouter.ai",
      "https://api.openai.com",
      "https://custom.invalid",
    ]) {
      const { base, token } = await gate.oneRequest(
        {
          thread: working,
          target,
          use: async () => fake,
          valid: () => true,
          project: {
            id: "internal-1",
            name: "Demo project",
            record: async (r) => {
              usage.push(r);
            },
          },
        },
        60_000,
      );
      const res = await fetch(
        base + (target === "https://openrouter.ai" ? "/api" : "") + "/v1/chat/completions",
        {
          method: "POST",
          headers: {
            authorization: "Bearer " + token,
            "x-title": "wrong",
            "http-referer": "https://app.example/",
            "openai-project": "proj_fixture",
          },
          body: "{}",
        },
      );
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('"usage"');
    }
    expect(received[0]!.get("x-title")).toBe("Demo project");
    expect(received[0]!.get("http-referer")).toBe("https://app.example");
    expect(received[0]!.has("openai-project")).toBe(false);
    expect(received[1]!.get("openai-project")).toBe("proj_fixture");
    expect(received[1]!.get("x-client-request-id")).toMatch(/^Demo-project-/);
    expect(received[1]!.has("x-title")).toBe(false);
    expect(
      [...received[2]!.keys()].filter((x) => /title|referer|project|request-id/.test(x)),
    ).toEqual([]);
    expect(usage).toEqual([
      { cost: 0.25, failed: false },
      { cost: undefined, failed: false },
      { cost: undefined, failed: false },
    ]);
  });
  it("authorizes exactly one simultaneous use, sends only to the fixed origin and redacts echoes", async () => {
    const seen: string[] = [];
    const gate = gateWith(async (endpoint, init) => {
      expect(init.redirect).toBe("error");
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer " + fake);
      seen.push(endpoint.href);
      return new Response("ok " + fake);
    });
    const grant = await gate.oneRequest(
      { thread: working, target: url, use: async () => fake, valid: () => true },
      60_000,
    );
    expect(JSON.stringify(grant)).not.toContain(fake);
    const run = () =>
      fetch(grant.base + "/v1/models", { headers: { authorization: "Bearer " + grant.token } });
    const results = await Promise.all([run(), run()]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 403]);
    expect(await results.find((r) => r.ok)!.text()).toBe("ok [REDACTED]");
    expect((await run()).status).toBe(403);
    expect(seen).toEqual([url + "/v1/models"]);
  });
  it("rejects expired, revoked, guest and forwarded requests and does not follow redirects", async () => {
    let time = 1,
      calls = 0;
    const gate = gateWith(
      async () => {
        calls++;
        return new Response(null, {
          status: 302,
          headers: { location: "https://elsewhere.invalid" },
        });
      },
      () => time,
    );
    const grant = (thread: string = working) =>
      gate.oneRequest({ thread, target: url, use: async () => fake, valid: () => false }, 1000);
    const run = (
      { base, token }: { base: string; token: string },
      headers: Record<string, string> = {},
    ) => fetch(base + "/v1/chat", { headers: { ...headers, authorization: "Bearer " + token } });
    for (const thread of ["link", "guest"]) await expect(grant(thread)).rejects.toThrow();
    const first = await grant();
    expect((await run(first, { "x-real-ip": "192.0.2.5" })).status).toBe(403);
    time += 1100;
    expect((await run(first)).status).toBe(403);
    const revoked = await grant();
    gate.changed([]);
    expect((await run(revoked)).status).toBe(403);
    const sharedGrant = await grant();
    sharedNow = true;
    expect((await run(sharedGrant)).status).toBe(403);
    sharedNow = false;
    expect(calls).toBe(0);
    expect((await run(await grant())).status).toBe(403);
    expect(calls).toBe(1);
  });
});

describe("owner-approved destinations", () => {
  it.effect(
    "binds public MCP options and rejects unapproved process overrides before reading credentials",
    () =>
      Effect.gen(function* () {
        const gate = gateWith();
        const exe = yield* Effect.promise(() => NodeFSP.realpath(process.execPath));
        const args = [
          "-e",
          "process.stdout.write(process.env.QA_REGION+' '+process.env.X_API_KEY)",
        ];
        const options = [{ name: "QA_REGION", value: "us-test" }];
        const connection = pinConnection({ ...remote, target: exe }, args, options)!;
        const keys = access(gate, { ...key, connections: [connection] });
        const withOptions = (env: typeof options) =>
          connectedMcpServers(
            [
              {
                name: McpServerName.make("test"),
                transport: {
                  type: "stdio",
                  command: exe,
                  args,
                  env: env.map((e) => ({ ...e, sensitive: false })),
                },
              },
            ],
            keys,
            working,
            invocation,
          );
        expect(connection.optionsDigest).toHaveLength(64);
        expect(JSON.stringify(connection)).not.toContain("us-test");
        expect(yield* withOptions([])).toEqual([]);
        expect(yield* withOptions([{ name: "QA_REGION", value: "changed" }])).toEqual([]);
        for (const value of [
          "https://site.test",
          "@host",
          "../folder",
          "a/b",
          "x".repeat(129),
          "x\n",
        ]) {
          const option = [{ name: "QA_REGION", value }];
          expect(pinConnection({ ...remote, target: exe }, args, option)).toBeUndefined();
          expect(pinConnection(remote, [], [{ name: "Region", value }])).toBeUndefined();
          expect(yield* withOptions(option)).toEqual([]);
        }
        for (const name of [
          "PATH",
          "HOME",
          "npm_config_registry",
          "GIT_SSH_COMMAND",
          "JAVA_TOOL_OPTIONS",
          "UV_INDEX_URL",
          "pip_extra_index_url",
          "BUN_CONFIG_REGISTRY",
          "GOPROXY",
          "NPM_CONFIG_LOG_LEVEL",
          "NODE_OPTIONS",
          "CA_CERT",
          "DYLD_INSERT_LIBRARIES",
          "TOOL_STARTUP_SCRIPT",
        ]) {
          const override = [...options, { name, value: "unapproved" }];
          expect(pinConnection({ ...remote, target: exe }, args, override)).toBeUndefined();
          expect(yield* withOptions(override)).toEqual([]);
        }
        expect(reads).toBe(0);
        const [approved] = yield* withOptions(options);
        if (approved?.transport.type !== "stdio") throw Error();
        const grant = approved.transport.env[0]!.value;
        expect(yield* Effect.promise(() => useStream(grant))).toBe("us-test [REDACTED]");
      }),
  );
  it("allows fixed public headers while keeping routing and credentials out of the extras", () => {
    const version = pinConnection(remote, [], [{ name: "Notion-Version", value: "2025-09-03" }]);
    expect(version?.optionsDigest).toHaveLength(64);
    for (const name of [
      "Host",
      "x-Forwarded-Host",
      "proxy-authorization",
      "Authorization",
      "Cookie",
      "X-Custom-Token",
      "X-API-Key",
    ]) {
      expect(pinConnection(remote, [], [{ name, value: "ignored" }])).toBeUndefined();
    }
  });
  it("disconnects an already-open private stream and invalidates pending launches on a share", async () => {
    const gate = gateWith();
    const socket = new NodeStream.PassThrough();
    gate.guard(socket, { thread: working, valid: () => true });
    const pending = await gate.mcp(working, async (stream) => {
      stream.write("should not run");
    });
    sharedNow = true;
    chatPrivacyChanged();
    expect(socket.destroyed).toBe(true);
    expect(gate.needsRefresh(working)).toBe(true);
    sharedNow = false;
    expect(await useStream("stamp:" + pending)).toBe("refused");
  });
  it.effect(
    "invalidates local harness handles on idle release, including overlapping provider sessions",
    () =>
      Effect.gen(function* () {
        const gate = gateWith(async () => new Response("ok"));
        const request = () =>
          harnessEnvironment(
            access(gate),
            {
              threadId: working,
              driver: ProviderDriverKind.make("pi"),
              instanceId: ProviderInstanceId.make("pi"),
              environment: {},
            },
            {},
          );
        const send = (env: NodeJS.ProcessEnv) =>
          Effect.promise(async () => {
            // @effect-diagnostics-next-line globalFetchInEffect:off -- Real isolated socket fixture.
            const response = await fetch(env.TEST_BASE_URL + "/v1/messages", {
              headers: { Authorization: "Bearer " + env.TEST_TOKEN },
            });
            return response.status;
          });
        const close1 = gate.beginSession(working, "pi");
        const a = yield* request();
        expect(yield* send(a)).toBe(200);
        const close2 = gate.beginSession(working, "pi");
        const b = yield* request();
        expect(a.TEST_TOKEN).not.toBe(b.TEST_TOKEN);
        close1();
        expect(yield* send(a)).toBe(403);
        expect(yield* send(b)).toBe(200);
        close2();
        expect(yield* send(b)).toBe(403);
      }),
  );

  it("only allows file templates at explicit, approved config or credential variables", () => {
    const proposal = {
      device: "Remote",
      kind: "command",
      tool: "formatter",
      variable: "FORMATTER_CONFIG_FILE",
      delivery: "file",
      fileTemplate: "token={{KEY}}",
      target: "/usr/bin/example",
    } as const;
    const binding = pinConnection(proposal, ["--config", "{{FORMATTER_CONFIG_FILE}}"])!;
    expect(validateConnection(binding, "TEST_API_KEY")).toBe(true);
    expect(validateConnection({ ...binding, delivery: "env" }, "TEST_API_KEY")).toBe(false);
    for (const fileTemplate of ["", "{{KEY}} {{KEY}}", "{{KEY}}\\0bad".replace("\\0", "\0")]) {
      expect(validateConnection({ ...binding, fileTemplate }, "TEST_API_KEY")).toBe(false);
    }
    for (const variable of ["GIT_CONFIG", "XDG_CONFIG_HOME", "PATH", "U_V", "BASH_ENV"]) {
      expect(validateConnection({ ...binding, variable }, "TEST_API_KEY")).toBe(false);
    }
  });
  it("refuses offline harness or MCP launches without a private session", async () => {
    for (const kind of ["harness", "mcp"])
      await expect(
        runConnectedTool({ kind, tool: "test", command: ["/usr/bin/false"] }, "linux"),
      ).rejects.toThrow();
  });
  it("checks full program and arguments, including non-ASCII, and rejects plan wrappers and unsafe variables", () => {
    const proposed = {
      device: "Remote",
      kind: "service",
      tool: "worker",
      target: "/usr/bin/python3.12",
      variable: "DEMO_API_KEY",
      delivery: "env",
    } as const;
    const c = pinConnection(proposed, ["report.py", "A:☀"])!;
    expect(destinationMatches(c, [proposed.target, "report.py", "A:☀"])).toBe(true);
    for (const bad of [
      ["/bin/sh", "report.py", "A:☀"],
      [proposed.target, "report.pyA:", "☀"],
      [proposed.target, "other.py"],
    ])
      expect(destinationMatches(c, bad)).toBe(false);
    for (const arg of [
      ["-c", "claude"],
      ["codex"],
      ["npx", "@openai/codex"],
      ["/usr/local/lib/@anthropic-ai/claude-code/cli.js"],
    ])
      expect(pinConnection(proposed, arg)).toBeUndefined();
    for (const variable of [
      "PATH",
      "NODE_OPTIONS",
      "PYTHONSTARTUP",
      "LD_PRELOAD",
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "NODE_EXTRA_CA_CERTS",
      "SSL_CERT_FILE",
      "RUBYOPT",
      "PERL5OPT",
      "NPM_CONFIG_AUTH_TOKEN",
      "GIT_ASKPASS",
      "ZDOTDIR",
      "ENV",
      "PROMPT_COMMAND",
      "HOME",
    ])
      expect(validateConnection({ ...c, variable }, "TEST_KEY")).toBe(false);
    for (const target of [
      "https://user@example.invalid",
      "http://example.invalid",
      "https://example.invalid?value",
      "https://example.invalid/#secret",
    ])
      expect(validateConnection({ ...remote, target }, "TEST_KEY")).toBe(false);
  });
  it.effect(
    "pins a server to its endpoint, passes only a handle to the provider, and refuses redirects",
    () =>
      Effect.gen(function* () {
        const keys = access(gateWith());
        const resolve = (endpoint: string) =>
          connectedMcpServers(
            [
              {
                name: McpServerName.make("test"),
                transport: { type: "http", url: endpoint, headers: [] },
              },
            ],
            keys,
            working,
            invocation,
          );
        const [approved] = yield* resolve(url);
        expect(approved?.transport.type).toBe("stdio");
        expect(yield* resolve("https://other.invalid/api")).toEqual([]);
        expect(yield* resolve(url + "/changed")).toEqual([]);
        expect(JSON.stringify(approved)).not.toContain(fake);
        expect(JSON.stringify(approved)).not.toContain(url);
        expect(reads).toBe(0);
        const send: typeof fetch = async (dest, init) => {
          expect(dest).toBe(url);
          expect(init?.redirect).toBe("error");
          expect(new Headers(init?.headers).get("x-api-key")).toBe(fake);
          return new Response("ok");
        };
        const fetchOne = credentialFetch(
          url,
          [{ variable: "X_API_KEY", value: fake, delivery: "env" }],
          [],
          send,
        );
        yield* Effect.promise(() => fetchOne(url, { method: "POST", body: "{}" }));
        expect(() => fetchOne(url + "/changed")).toThrow();
        expect(() => credentialFetch("http://example.invalid", [], [], send)).toThrow();
      }),
  );
  it.effect("says why a saved key keeps a server out, without reading a key", () =>
    Effect.gen(function* () {
      const keys = access(gateWith());
      const why = (name: string, endpoint: string, value?: string) =>
        missingKeyReasons(
          [
            {
              name: McpServerName.make(name),
              transport: {
                type: "http",
                url: endpoint,
                headers: value ? [{ name: "X-Api-Key", value, sensitive: false }] : [],
              },
            },
          ],
          keys,
        ).pipe(Effect.map((reasons) => reasons.get(name)));
      expect(yield* why("test", url, "{{FIXTURE_SECRET}}")).toBeUndefined();
      expect(yield* why("test", url + "/changed", "{{FIXTURE_SECRET}}")).toBe(
        "its key is connected to another command, address or option",
      );
      expect(yield* why("other", url, "{{FIXTURE_SECRET}}")).toBe(
        "the key FIXTURE_SECRET is not connected to it. Ask an agent to connect it",
      );
      expect(yield* why("other", url, "{{NO_SUCH_KEY}}")).toBe(
        "there is no key NO_SUCH_KEY for all chats",
      );
      expect(yield* why("other", url)).toBeUndefined();
      expect(reads).toBe(0);
    }),
  );
  it.effect(
    "grants one private MCP stream with filtered output, re-checks sharing and expires unused grants",
    () =>
      Effect.gen(function* () {
        let now = 0;
        const gate = gateWith(undefined, () => now);
        const exe = yield* Effect.promise(() => NodeFSP.realpath(process.execPath));
        const args = ["-e", "process.stdout.write(process.env.X_API_KEY+' ok')"];
        const server: ResolvedMcpServer = {
          name: McpServerName.make("test"),
          transport: { type: "stdio", command: exe, args, env: [] },
        };
        const keys = access(gate, {
          ...key,
          connections: [{ ...remote, target: exe, argsDigest: argumentDigest(args) }],
        });
        const handle = () =>
          Effect.gen(function* () {
            const [wrapped] = yield* connectedMcpServers([server], keys, working, invocation);
            if (wrapped?.transport.type !== "stdio") throw new Error();
            expect(wrapped.transport.args).toEqual([invocation.entrypoint, "secret", "mcp"]);
            return wrapped.transport.env[0]!.value;
          });
        const a = yield* handle();
        expect(yield* Effect.promise(() => useStream(a, true))).toBe("refused");
        expect(reads).toBe(0);
        expect(yield* Effect.promise(() => useStream(a))).toBe("[REDACTED] ok");
        expect(yield* Effect.promise(() => useStream(a))).toBe("refused");
        const b = yield* handle();
        now = 200_000;
        expect(yield* Effect.promise(() => useStream(b))).toBe("refused");
        const c = yield* handle();
        sharedNow = true;
        expect(yield* Effect.promise(() => useStream(c))).toBe("refused");
        expect(reads).toBe(1);
      }),
  );
  it.effect(
    "keeps values out of agent shells and limits the model handle to an approved base, direct chat and active connection",
    () =>
      Effect.gen(function* () {
        let count = 0;
        const gate = gateWith(async (endpoint, init) => {
          count++;
          expect(endpoint.href).toBe(url + "/v1/messages");
          expect(init.redirect).toBe("error");
          expect(new Headers(init.headers).get("authorization")).toBe("Bearer " + fake);
          return new Response("ok " + fake);
        });
        const keys = access(gate);
        gate.beginSession(working, "pi");
        const env = { EXISTING: "original" };
        const deliver = (name: string, driver: string) =>
          harnessEnvironment(
            keys,
            {
              instanceId: ProviderInstanceId.make("pi"),
              driver: ProviderDriverKind.make(driver),
              threadId: ThreadId.make(name),
              environment: env,
            },
            env,
          );
        for (const id of ["guest", "link"]) expect(yield* deliver(id, "pi")).toBe(env);
        for (const driver of ["codex", "claudeAgent", "claude"])
          expect(yield* deliver("owner", driver)).toBe(env);
        const output = yield* deliver("owner", "pi");
        expect(reads).toBe(0);
        expect(output.TEST_TOKEN).not.toBe(fake);
        const shell = NodeChildProcess.execFileSync("/usr/bin/env", [], {
          env: output,
          encoding: "utf8",
        });
        expect(shell.includes(fake)).toBe(false);
        const call = (extra: Record<string, string> = {}) =>
          fetch(output.TEST_BASE_URL + "/v1/messages", {
            headers: { authorization: "Bearer " + output.TEST_TOKEN, ...extra },
          });
        yield* Effect.promise(async () => {
          expect((await call({ forwarded: "host=test" })).status).toBe(403);
          expect((await call({ origin: "http://localhost" })).status).toBe(403);
          expect((await call({ authorization: "Bearer unknown" })).status).toBe(403);
          expect(await (await call()).text()).toBe("ok [REDACTED]");
          sharedNow = true;
          expect((await call()).status).toBe(403);
          sharedNow = false;
          disabled = true;
          expect((await call()).status).toBe(403);
        });
        expect(count).toBe(1);
        for (const path of [
          "/../../",
          "//another.invalid",
          "/%2e%2e/",
          "/a%2F..",
          "/..;/v1",
          "/v1%00",
          "/v1%0d%0a",
          "/a?key=bad",
          "/a?x-api-key=bad",
          "/a?x-goog-api-key=bad",
          "https://other.invalid",
        ])
          expect(() => resource(url, path)).toThrow();
      }),
  );

  it("redacts encoded and split echoes in ToolGate responses, enforces auth header consistency, and aborts mid-stream on revocation", async () => {
    const marker = 'synth+gate/key="secret"';
    const b64 = Buffer.from(marker, "utf8").toString("base64");
    const pct = encodeURIComponent(marker);
    const seenHeaders: Array<Headers> = [];
    let aborted = false;
    let streamStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      streamStarted = resolve;
    });
    const gate = gateWith(async (endpoint, init) => {
      seenHeaders.push(new Headers(init.headers));
      if (endpoint.pathname.endsWith("/stream")) {
        init.signal?.addEventListener("abort", () => {
          aborted = true;
        });
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("data: first\n\n"));
              streamStarted();
            },
          }),
          { headers: { "content-type": "Text/Event-Stream; charset=utf-8" } },
        );
      }
      if (endpoint.pathname.endsWith("/redirected")) {
        const res = new Response("ok");
        Object.defineProperty(res, "redirected", { value: true });
        return res;
      }
      // Split encoded secrets across tiny chunks to verify streaming redaction.
      const body = `b64:${b64} pct:${pct} hex:${Buffer.from(marker).toString("hex")}`;
      return new Response(
        new ReadableStream({
          start(controller) {
            const bytes = new TextEncoder().encode(body);
            for (let i = 0; i < bytes.length; i += 3) {
              controller.enqueue(bytes.subarray(i, i + 3));
            }
            controller.close();
          },
        }),
        { headers: { "content-type": "Application/JSON; charset=utf-8" } },
      );
    });
    const grant = await gate.oneRequest(
      { thread: working, target: url, use: async () => marker, valid: () => true },
      60_000,
    );
    // Browser sec-fetch-dest and conflicting auth headers are rejected without consuming the grant.
    expect(
      (
        await fetch(grant.base + "/v1/echo", {
          headers: { "x-api-key": grant.token, "sec-fetch-dest": "empty" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(grant.base + "/v1/echo", {
          headers: { authorization: "Bearer " + grant.token, "x-api-key": "0".repeat(64) },
        })
      ).status,
    ).toBe(403);
    const echoed = await fetch(grant.base + "/v1/echo", {
      headers: {
        "x-api-key": grant.token,
        // Dual-header compatibility: unrelated Authorization must not break key-header auth or leak upstream.
        authorization: "Bearer unrelated-sdk-token",
      },
    });
    expect(echoed.status).toBe(200);
    expect(echoed.headers.get("content-type")).toBe("application/json");
    expect(await echoed.text()).toBe("b64:[REDACTED] pct:[REDACTED] hex:[REDACTED]");
    expect(seenHeaders[0]?.get("x-api-key")).toBe(marker);
    expect(seenHeaders[0]?.get("authorization")).toBeNull();

    // Dual-header compatibility for x-goog-api-key as well, never relaying unrelated Authorization.
    const googGrant = await gate.oneRequest(
      { thread: working, target: url, use: async () => marker, valid: () => true },
      60_000,
    );
    const googRes = await fetch(googGrant.base + "/v1/echo", {
      headers: {
        "x-goog-api-key": googGrant.token,
        authorization: "Bearer unrelated-sdk-token",
      },
    });
    expect(googRes.status).toBe(200);
    expect(seenHeaders[1]?.get("x-goog-api-key")).toBe(marker);
    expect(seenHeaders[1]?.get("authorization")).toBeNull();

    // Redirected responses are refused even if a transport ignores redirect: "error".
    const redirGrant = await gate.oneRequest(
      { thread: working, target: url, use: async () => marker, valid: () => true },
      60_000,
    );
    expect(
      (
        await fetch(redirGrant.base + "/redirected", {
          headers: { "x-goog-api-key": redirGrant.token },
        })
      ).status,
    ).toBe(403);
    expect(seenHeaders[2]?.get("x-goog-api-key")).toBe(marker);

    // Mid-stream revocation aborts upstream and closes the client response.
    const streamGrant = await gate.oneRequest(
      { thread: working, target: url, use: async () => marker, valid: () => false },
      60_000,
    );
    const pending = fetch(streamGrant.base + "/stream", {
      headers: { authorization: "Bearer " + streamGrant.token },
    });
    await started;
    const res = await pending;
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    gate.changed([]);
    await expect(res.text()).rejects.toThrow();
    expect(aborted).toBe(true);
  });

  it.effect(
    "revokes pending unattached MCP launches on key disconnect, enforces device/expiry bounds, and preserves approved provider proxies",
    () =>
      Effect.gen(function* () {
        const gate = gateWith();
        const now = yield* Clock.currentTimeMillis;
        const expiredKey: ApiKeyMetadata = { ...key, expiresAt: now - 1000 };
        expect(connectionsFor([expiredKey], "Remote", "mcp", now)).toEqual([]);
        expect(connectionsFor([key], "RaspberryPi" as unknown as "Remote", "mcp")).toEqual([]);
        expect(
          pinConnection({ ...remote, device: "RaspberryPi" as unknown as "Remote" }, []),
        ).toBeUndefined();

        // Owner-approved custom proxy for a known provider key works when providerProxy is set,
        // and is refused without explicit providerProxy approval.
        const proxyTarget = "https://proxy.example.invalid/v1";
        const proxyBinding = {
          device: "Remote",
          kind: "mcp",
          tool: "test",
          variable: "AUTHORIZATION",
          delivery: "env",
          target: proxyTarget,
          providerProxy: true,
        } as const;
        expect(
          destinationMatches(
            { ...proxyBinding, providerProxy: undefined },
            ["@sshcode-streamable-http", proxyTarget],
            [],
            "OPENAI_API_KEY",
          ),
        ).toBe(false);
        expect(
          destinationMatches(
            proxyBinding,
            ["@sshcode-streamable-http", proxyTarget],
            [],
            "OPENAI_API_KEY",
          ),
        ).toBe(true);

        // Key-order differences in stored connection JSON do not cause false disconnects,
        // while removing the connection revokes even a pending (unattached) MCP launch.
        const exe = yield* Effect.promise(() => NodeFSP.realpath(process.execPath));
        const args = ["-e", "process.stdout.write('ok')"];
        const bound = { ...remote, target: exe, argsDigest: argumentDigest(args) };
        const server: ResolvedMcpServer = {
          name: McpServerName.make("test"),
          transport: { type: "stdio", command: exe, args, env: [] },
        };
        const keys = access(gate, { ...key, connections: [bound] });
        const [wrapped1] = yield* connectedMcpServers([server], keys, working, invocation);
        if (wrapped1?.transport.type !== "stdio") throw new Error();
        const grant1 = wrapped1.transport.env[0]!.value;
        const reordered = {
          target: bound.target,
          argsDigest: bound.argsDigest,
          delivery: bound.delivery,
          variable: bound.variable,
          tool: bound.tool,
          kind: bound.kind,
          device: bound.device,
        };
        gate.changed([{ ...key, connections: [reordered] }]);
        expect(gate.needsRefresh(working)).toBe(false);
        // /connect upgrade requires Authorization: Bearer; x-api-key is refused without consuming the handle.
        expect(yield* Effect.promise(() => useStream(grant1, false, "x-api-key"))).toBe("refused");
        expect(yield* Effect.promise(() => useStream(grant1))).toBe("ok");

        const [wrapped2] = yield* connectedMcpServers([server], keys, working, invocation);
        if (wrapped2?.transport.type !== "stdio") throw new Error();
        const grant2 = wrapped2.transport.env[0]!.value;
        gate.changed([{ ...key, connections: [] }]);
        expect(gate.needsRefresh(working)).toBe(true);
        expect(yield* Effect.promise(() => useStream(grant2))).toBe("refused");
      }),
  );

  it("redacts encoded and split echoes in BoundCommand and supports anonymous JSON file templates without disk files", async () => {
    const exe = await NodeFSP.realpath(process.execPath);
    const marker = 'synth+bound/κ="val"';
    const args = [
      "-e",
      [
        "const fs = require('node:fs');",
        "const cfg = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));",
        "const k = cfg.token;",
        "const raw = Buffer.from(k, 'utf8');",
        "const out = ['raw:' + k, 'b64:' + raw.toString('base64'), 'pct:' + encodeURIComponent(k), 'hex:' + raw.toString('hex'), 'basic:' + Buffer.from(':' + k).toString('base64')].join(' ');",
        "for (let i = 0; i < out.length; i += 2) process.stdout.write(out.slice(i, i + 2));",
      ].join(""),
      "{{TOOL_CONFIG_FILE}}",
    ];
    const binding = {
      device: "Remote",
      kind: "command",
      tool: "demo",
      variable: "TOOL_CONFIG_FILE",
      delivery: "file",
      fileTemplate: '{"token":"{{KEY}}"}',
      target: exe,
      argsDigest: argumentDigest(args),
      name: "DEMO_API_KEY",
      value: marker,
    };
    const stream = new NodeStream.PassThrough();
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    const code = await launchTool([exe, ...args], Redacted.make(JSON.stringify([binding])), stream);
    expect(code).toBe(0);
    expect(Buffer.concat(chunks).toString("utf8")).toBe(
      "raw:[REDACTED] b64:[REDACTED] pct:[REDACTED] hex:[REDACTED] basic:[REDACTED]",
    );
    // Rejects invalid device and fileTemplate on env delivery inside the launcher itself.
    for (const bad of [
      { ...binding, device: "RaspberryPi" },
      { ...binding, delivery: "env" },
      { ...binding, kind: "api" },
    ]) {
      const badStream = new NodeStream.PassThrough();
      const badCode = await launchTool(
        [exe, ...args],
        Redacted.make(JSON.stringify([bad])),
        badStream,
      );
      expect(badCode).not.toBe(0);
    }
  });

  it.effect(
    "evaluates harness valid() on gate.changed for reordered, removed, rotated, and expired rows",
    () =>
      Effect.gen(function* () {
        const gate = gateWith(async () => new Response("ok"));
        const call = (env: NodeJS.ProcessEnv) =>
          Effect.promise(async () => {
            // @effect-diagnostics-next-line globalFetchInEffect:off -- Isolated loopback gate fixture.
            const res = await fetch(env.TEST_BASE_URL + "/v1/messages", {
              headers: { authorization: "Bearer " + env.TEST_TOKEN },
            });
            return res.status;
          });
        const openHarness = () =>
          Effect.gen(function* () {
            gate.beginSession(working, "pi");
            return yield* harnessEnvironment(
              access(gate),
              {
                threadId: working,
                driver: ProviderDriverKind.make("pi"),
                instanceId: ProviderInstanceId.make("pi"),
                environment: {},
              },
              {},
            );
          });

        // Reordered connection object keys keep the handle active.
        const env1 = yield* openHarness();
        const reorderedModel = {
          target: model.target,
          delivery: model.delivery,
          baseVariable: model.baseVariable,
          variable: model.variable,
          tool: model.tool,
          kind: model.kind,
          device: model.device,
        };
        gate.changed([{ ...key, connections: [reorderedModel] }]);
        expect(gate.needsRefresh(working)).toBe(false);
        expect(yield* call(env1)).toBe(200);

        // Removing the connection revokes the handle and marks refresh.
        gate.changed([{ ...key, connections: [] }]);
        expect(gate.needsRefresh(working)).toBe(true);
        expect(yield* call(env1)).toBe(403);

        // Rotating the key id revokes the handle and marks refresh.
        const env2 = yield* openHarness();
        expect(yield* call(env2)).toBe(200);
        gate.changed([{ ...key, id: "rotated-id" }]);
        expect(gate.needsRefresh(working)).toBe(true);
        expect(yield* call(env2)).toBe(403);

        // Expiring the row revokes the handle and marks refresh.
        const env3 = yield* openHarness();
        expect(yield* call(env3)).toBe(200);
        gate.changed([{ ...key, expiresAt: (yield* Clock.currentTimeMillis) - 1000 }]);
        expect(gate.needsRefresh(working)).toBe(true);
        expect(yield* call(env3)).toBe(403);
      }),
  );

  it("preserves exit status when a tool closes stdout/stderr early and keeps headless jobs in the caller process group", async () => {
    const sh = await NodeFSP.realpath("/bin/sh");
    const earlyCloseArgs = ["-c", "exec >/dev/null 2>&1; sleep 0.2; exit 3"];
    const binding = {
      device: "Remote",
      kind: "command",
      tool: "quiet-job",
      variable: "DEMO_API_KEY",
      delivery: "env",
      target: sh,
      argsDigest: argumentDigest(earlyCloseArgs),
      name: "DEMO_API_KEY",
      value: "synth-early-close-123456",
    };
    const payload = Redacted.make(JSON.stringify([binding]));
    const usageFile = "project-job-" + "a".repeat(64) + ".json";
    const verifyFile = async (kind: string, file: string, expected: string) => {
      const argv = ["-c", 'test "${SSHCODE_JOB_USAGE_FILE##*/}" = "' + expected + '"'];
      const event = { ...binding, kind, usageFile: file, argsDigest: argumentDigest(argv) };
      return launchTool([sh, ...argv], Redacted.make(JSON.stringify([event])));
    };
    expect(await verifyFile("job", usageFile, usageFile)).toBe(0);
    expect(await verifyFile("command", usageFile, "")).toBe(0);
    expect(await verifyFile("job", "../" + usageFile, usageFile)).not.toBe(0);
    // Both attached stream mode and standalone headless mode wait for the real exit code.
    expect(await launchTool([sh, ...earlyCloseArgs], payload, new NodeStream.PassThrough())).toBe(
      3,
    );
    expect(await launchTool([sh, ...earlyCloseArgs], payload)).toBe(3);

    // Headless launchTool (no stream) must keep the tool in the caller's process group
    // so supervisor group kills (timeout -k, harness interrupts) reach it.
    const py = await NodeFSP.realpath("/usr/bin/python3");
    const callerPgid = Number(
      NodeChildProcess.execFileSync(py, ["-I", "-c", "import os; print(os.getpgrp())"], {
        encoding: "utf8",
      }).trim(),
    );
    const server = NodeNet.createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no test listener");
    try {
      const pgidPromise = new Promise<number>((resolve) => {
        server.once("connection", (socket) => {
          let buf = "";
          socket.on("data", (chunk) => {
            buf += chunk.toString("utf8");
          });
          socket.once("end", () => resolve(Number(buf.trim())));
        });
      });
      const pgidArgs = [
        "-I",
        "-c",
        `import os,socket; s=socket.create_connection(('127.0.0.1',${address.port})); s.sendall(str(os.getpgrp()).encode()); s.close()`,
      ];
      const pgidBinding = {
        ...binding,
        target: py,
        argsDigest: argumentDigest(pgidArgs),
      };
      expect(
        await launchTool([py, ...pgidArgs], Redacted.make(JSON.stringify([pgidBinding]))),
      ).toBe(0);
      expect(await pgidPromise).toBe(callerPgid);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it.effect(
    "terminates attached stdio MCP children and descendants on revocation and on server gate.close() without polling",
    () =>
      Effect.gen(function* () {
        const exe = yield* Effect.promise(() => NodeFSP.realpath(process.execPath));
        const withStubbornPair = <A, E = never>(
          run: (input: {
            readonly args: readonly string[];
            readonly bothConnected: Promise<void>;
            readonly bothClosed: Promise<void>;
          }) => Effect.Effect<A, E>,
        ) =>
          Effect.gen(function* () {
            const trackedPids: number[] = [];
            const closed: Promise<void>[] = [];
            let connected = 0;
            let resolveConnected!: () => void;
            const bothConnected = new Promise<void>((resolve) => {
              resolveConnected = resolve;
            });
            const server = NodeNet.createServer((socket) => {
              let buf = "";
              socket.on("data", (chunk) => {
                buf += chunk.toString("utf8");
                const nl = buf.indexOf("\n");
                if (nl >= 0) {
                  const pid = Number(buf.slice(0, nl));
                  if (Number.isInteger(pid) && pid > 0) trackedPids.push(pid);
                  buf = "";
                  if (++connected === 2) resolveConnected();
                }
              });
              closed.push(
                new Promise<void>((resolve) => {
                  socket.once("close", () => resolve());
                }),
              );
            });
            yield* Effect.promise(
              () => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)),
            );
            const address = server.address();
            if (!address || typeof address === "string") throw new Error("no test listener");
            const args = [
              "-e",
              [
                "const cp = require('node:child_process');",
                "const net = require('node:net');",
                "process.on('SIGTERM', () => {});",
                "process.stdin.resume();",
                `const s = net.connect(${address.port}, '127.0.0.1', () => s.write(process.pid + '\\n'));`,
                `cp.spawn(process.execPath, ['-e', "const net=require('node:net');process.on('SIGTERM',()=>{});const s=net.connect(${address.port},'127.0.0.1',()=>s.write(process.pid+'\\\\n'));setInterval(()=>{},60000);"], { stdio: 'ignore' });`,
                "setInterval(() => {}, 60000);",
              ].join(""),
            ];
            const bothClosed = bothConnected.then(async () => {
              await Promise.all(closed);
            });
            return yield* run({ args, bothConnected, bothClosed }).pipe(
              Effect.ensuring(
                Effect.promise(async () => {
                  for (const pid of trackedPids) {
                    try {
                      process.kill(pid, "SIGKILL");
                    } catch {
                      // Already dead.
                    }
                  }
                  await new Promise<void>((resolve) => server.close(() => resolve()));
                }),
              ),
            );
          });

        // Case 1: bridge revocation (stream.destroy) kills child and descendant via process-group escalation.
        yield* withStubbornPair(({ args, bothConnected, bothClosed }) =>
          Effect.promise(async () => {
            const binding = {
              device: "Remote",
              kind: "mcp",
              tool: "stubborn",
              variable: "DEMO_API_KEY",
              delivery: "env",
              target: exe,
              argsDigest: argumentDigest(args),
              name: "DEMO_API_KEY",
              value: "synth-stubborn-marker-123456",
            };
            const stream = new NodeStream.PassThrough();
            const running = launchTool(
              [exe, ...args],
              Redacted.make(JSON.stringify([binding])),
              stream,
              150,
            );
            await bothConnected;
            stream.destroy();
            await Promise.all([running, bothClosed]);
          }),
        );

        // Case 2: server shutdown (gate.close) synchronously propagates SIGKILL to the attached MCP group.
        yield* withStubbornPair(({ args, bothConnected, bothClosed }) =>
          Effect.gen(function* () {
            const gate = gateWith();
            const bound = { ...remote, target: exe, argsDigest: argumentDigest(args) };
            const keys = access(gate, { ...key, connections: [bound] });
            const [wrapped] = yield* connectedMcpServers(
              [
                {
                  name: McpServerName.make("test"),
                  transport: { type: "stdio", command: exe, args, env: [] },
                },
              ],
              keys,
              working,
              invocation,
            );
            if (wrapped?.transport.type !== "stdio") throw new Error("expected wrapped stdio MCP");
            const grant = wrapped.transport.env[0]!.value;
            yield* Effect.promise(async () => {
              const attached = useStream(grant);
              await bothConnected;
              gate.close();
              await Promise.all([attached, bothClosed]);
            });
          }),
        );
      }),
  );

  it("runs a virtual environment's python as approved, and names what differs otherwise", async () => {
    const home = await NodeFSP.realpath(
      await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "connected-venv-")),
    );
    try {
      // Not /usr/bin/python3 itself: on a Mac that is a stub which runs under no other name.
      const [system, version] = NodeChildProcess.execFileSync(
        "/usr/bin/python3",
        [
          "-c",
          "import os,sys;print(os.path.realpath(sys.executable));print('python%d.%d' % sys.version_info[:2])",
        ],
        { encoding: "utf8" },
      )
        .trim()
        .split("\n") as [string, string];
      const packages = NodePath.join(home, ".venv", "lib", version, "site-packages");
      await NodeFSP.mkdir(packages, { recursive: true });
      await NodeFSP.mkdir(NodePath.join(home, ".venv", "bin"));
      await NodeFSP.writeFile(
        NodePath.join(home, ".venv", "pyvenv.cfg"),
        `home = ${NodePath.dirname(system)}\n`,
      );
      await NodeFSP.writeFile(NodePath.join(packages, "only_here.py"), "found = 'package'\n");
      const python = NodePath.join(home, ".venv", "bin", "python");
      await NodeFSP.symlink(system, python);
      const script = NodePath.join(home, "run_probe.py");
      await NodeFSP.writeFile(
        script,
        "import os, sys, only_here\nprint(only_here.found, len(os.environ['PARALLEL_API_KEY']), sys.argv[1:])\n",
      );
      const args = [script, "--effort", "xhigh"];
      const proposal = {
        device: "Remote",
        kind: "service",
        tool: "probe",
        variable: "PARALLEL_API_KEY",
        target: python,
        delivery: "env",
      } as const;
      const connection = pinConnection(proposal, args, [], system)!;
      expect(connection).toMatchObject({ target: python, resolved: system });
      const select = async (
        command: readonly string[],
        approved = connection,
        asked: { kind: string; tool: string } = proposal,
      ) =>
        selectToolBindings(
          [{ ...key, name: "PARALLEL_API_KEY", connections: [approved] }],
          asked,
          command,
          "Remote",
          1,
          await NodeFSP.realpath(command[0]!),
        );
      const launch = async (binding = connection, command = [python, ...args]) => {
        const stream = new NodeStream.PassThrough();
        let out = "";
        stream.on("data", (chunk: Buffer) => (out += chunk.toString()));
        const bindings = [{ ...binding, name: "PARALLEL_API_KEY", value: fake }];
        const code = await launchTool(command, Redacted.make(JSON.stringify(bindings)), stream);
        return { code, out };
      };
      expect(await select([python, ...args])).toHaveLength(1);
      expect(await launch()).toEqual({
        code: 0,
        out: `package ${fake.length} ['--effort', 'xhigh']\n`,
      });
      // The refusal says which part it is, and what works.
      await expect(select([python, script])).rejects.toThrow(/arguments differ.*prepare_api_key/);
      await expect(select([system, ...args])).rejects.toThrow(`approved as ${python}`);
      await expect(
        select([python, ...args], connection, { kind: "service", tool: "other" }),
      ).rejects.toThrow("No service named other is connected here.");
      // The file behind the link is no stand-in for it, and a link that moved needs a new approval.
      expect((await launch(connection, [system, ...args])).code).not.toBe(0);
      const other = await NodeFSP.realpath("/bin/sh");
      await NodeFSP.rm(python);
      await NodeFSP.symlink(other, python);
      await expect(select([python, ...args])).rejects.toThrow(`leads to ${other} now`);
      expect((await launch()).code).not.toBe(0);
      // An approval from before links were followed never started, and still does not.
      const { resolved: _, ...old } = connection;
      await expect(select([python, ...args], old)).rejects.toThrow("The program differs");
      expect((await launch(old)).code).not.toBe(0);
      // A link cannot hide a program that keeps its own plan sign-in.
      expect(pinConnection(proposal, args, [], "/opt/bin/claude")).toBeUndefined();
      expect(validateConnection({ ...connection, resolved: "/opt/bin/codex" }, "X_KEY")).toBe(
        false,
      );
    } finally {
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  });

  it("enforces BoundCommand and selectToolBindings duplicate-variable, option-limit, stdin, and helper paths", async () => {
    const exe = await NodeFSP.realpath(process.execPath);
    const noopArgs = ["-e", "process.stdout.write(process.env.QA_REGION ?? 'ok')"];
    const baseBinding = {
      device: "Remote",
      kind: "mcp",
      tool: "demo",
      variable: "DEMO_API_KEY",
      delivery: "env",
      target: exe,
      argsDigest: argumentDigest(noopArgs),
      name: "DEMO_API_KEY",
      value: "synth-value-123456",
    };
    const runRaw = (bindings: unknown[], stream = new NodeStream.PassThrough()) =>
      launchTool([exe, ...noopArgs], Redacted.make(JSON.stringify(bindings)), stream);

    // Positive control: valid MCP binding with publicOptions succeeds and passes the approved option.
    const goodOpts = [{ name: "QA_REGION", value: "us-1" }];
    const okStream = new NodeStream.PassThrough();
    const okChunks: Buffer[] = [];
    okStream.on("data", (c: Buffer) => okChunks.push(c));
    expect(
      await runRaw(
        [
          {
            ...baseBinding,
            optionsDigest: argumentDigest(goodOpts.flatMap((o) => [o.name, o.value])),
            publicOptions: goodOpts,
          },
        ],
        okStream,
      ),
    ).toBe(0);
    expect(Buffer.concat(okChunks).toString("utf8")).toBe("us-1");

    // Negative controls: duplicate variables, multiple stdin bindings, duplicate options, >32 options.
    expect(await runRaw([baseBinding, { ...baseBinding, name: "OTHER_KEY" }])).not.toBe(0);
    expect(
      await runRaw([
        { ...baseBinding, delivery: "stdin", variable: "FIRST_TOKEN" },
        { ...baseBinding, delivery: "stdin", variable: "SECOND_TOKEN" },
      ]),
    ).not.toBe(0);
    const dupOpts = [
      { name: "QA_REGION", value: "us-1" },
      { name: "QA_REGION", value: "us-2" },
    ];
    expect(
      await runRaw([
        {
          ...baseBinding,
          optionsDigest: argumentDigest(dupOpts.flatMap((o) => [o.name, o.value])),
          publicOptions: dupOpts,
        },
      ]),
    ).not.toBe(0);
    const manyOpts = Array.from({ length: 33 }, (_, i) => ({
      name: `OPT${i}_REGION`,
      value: `v${i}`,
    })).toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    expect(
      await runRaw([
        {
          ...baseBinding,
          optionsDigest: argumentDigest(manyOpts.flatMap((o) => [o.name, o.value])),
          publicOptions: manyOpts,
        },
      ]),
    ).not.toBe(0);

    // TS selectToolBindings (used by runConnectedTool) enforces the same duplicate-variable,
    // single-stdin, expiry, and device checks before reading the vault.
    const cmdBinding = {
      device: "Remote",
      kind: "command",
      tool: "demo",
      variable: "DEMO_API_KEY",
      delivery: "env",
      target: exe,
      argsDigest: argumentDigest(noopArgs),
    } as const;
    const rowA = { ...key, id: "a", name: "KEY_A", connections: [cmdBinding] };
    const rowB = { ...key, id: "b", name: "KEY_B", connections: [cmdBinding] };
    expect(
      selectToolBindings(
        [rowA],
        { kind: "command", tool: "demo" },
        [exe, ...noopArgs],
        "Remote",
        10,
      ),
    ).toHaveLength(1);
    expect(() =>
      selectToolBindings(
        [rowA, rowB],
        { kind: "command", tool: "demo" },
        [exe, ...noopArgs],
        "Remote",
        10,
      ),
    ).toThrow();
    expect(() =>
      selectToolBindings(
        [
          { ...rowA, connections: [{ ...cmdBinding, variable: "FIRST_TOKEN", delivery: "stdin" }] },
          {
            ...rowB,
            connections: [{ ...cmdBinding, variable: "SECOND_TOKEN", delivery: "stdin" }],
          },
        ],
        { kind: "command", tool: "demo" },
        [exe, ...noopArgs],
        "Remote",
        10,
      ),
    ).toThrow();
    expect(() =>
      selectToolBindings(
        [{ ...rowA, expiresAt: 5 }],
        { kind: "command", tool: "demo" },
        [exe, ...noopArgs],
        "Remote",
        10,
      ),
    ).toThrow();

    // Succeeds with helper pipe delivery and redacts echoed output.
    const sh = await NodeFSP.realpath("/bin/sh");
    const helperArgs = ["-c", 'printf "got:%s" "$(eval "$DEMO_TOKEN_HELPER")"'];
    const helperStream = new NodeStream.PassThrough();
    const helperChunks: Buffer[] = [];
    helperStream.on("data", (c: Buffer) => helperChunks.push(c));
    expect(
      await launchTool(
        [sh, ...helperArgs],
        Redacted.make(
          JSON.stringify([
            {
              ...baseBinding,
              kind: "command",
              target: sh,
              variable: "DEMO_TOKEN_HELPER",
              delivery: "helper",
              argsDigest: argumentDigest(helperArgs),
              value: "synth-helper-secret-999",
            },
          ]),
        ),
        helperStream,
      ),
    ).toBe(0);
    expect(Buffer.concat(helperChunks).toString("utf8")).toBe("got:[REDACTED]");

    // Succeeds with multi-chunk (>64 KiB) nonblocking stdin delivery and redacts output.
    const bigSecret = "synth-stdin-chunk-" + "x".repeat(80_000);
    const stdinArgs = [
      "-e",
      "const chunks=[];process.stdin.on('data',c=>chunks.push(c));process.stdin.on('end',()=>{const s=Buffer.concat(chunks).toString();process.stdout.write(s.length+':'+s);});",
    ];
    const stdinStream = new NodeStream.PassThrough();
    const stdinChunks: Buffer[] = [];
    stdinStream.on("data", (c: Buffer) => stdinChunks.push(c));
    expect(
      await launchTool(
        [exe, ...stdinArgs],
        Redacted.make(
          JSON.stringify([
            {
              ...baseBinding,
              kind: "command",
              variable: "DEMO_STDIN_TOKEN",
              delivery: "stdin",
              argsDigest: argumentDigest(stdinArgs),
              value: bigSecret,
            },
          ]),
        ),
        stdinStream,
      ),
    ).toBe(0);
    expect(Buffer.concat(stdinChunks).toString("utf8")).toBe(`${bigSecret.length}:[REDACTED]`);
  });

  it("redacts encoded HTTP MCP bridge echoes and blocks post-revocation DELETE on re-initialize", async () => {
    const marker = 'synth+mcp/key="tok"';
    const b64 = Buffer.from(marker, "utf8").toString("base64");
    const calls: string[] = [];
    let aborted = 0;
    let initCount = 0;
    let callStarted!: () => void;
    let secondInitStarted!: () => void;
    const waitCall = new Promise<void>((resolve) => {
      callStarted = resolve;
    });
    const waitSecondInit = new Promise<void>((resolve) => {
      secondInitStarted = resolve;
    });
    const send: typeof fetch = async (_target, init) => {
      const body = String(init?.body ?? "");
      const tag =
        init?.method === "DELETE"
          ? "DELETE"
          : body.includes("tools/call")
            ? "POST:call"
            : body.includes("initialize")
              ? "POST:init"
              : "POST:other";
      calls.push(tag);
      if (tag === "POST:init" && ++initCount === 1) {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              protocolVersion: "2025-06-18",
              echoRaw: marker,
              echoB64: b64,
              echoPct: encodeURIComponent(marker),
            },
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
              "mcp-session-id": "sess-1",
            },
          },
        );
      }
      return new Promise<Response>((_resolve, reject) => {
        if (tag === "POST:call") callStarted();
        else if (tag === "POST:init") secondInitStarted();
        init?.signal?.addEventListener("abort", () => {
          aborted++;
          reject(new Error("aborted"));
        });
      });
    };

    // Also verify credentialFetch rejects redirects, CRLF values, and forbidden proxy/origin headers.
    expect(() =>
      credentialFetch(
        url,
        [{ variable: "X_API_KEY", value: "bad\r\nheader", delivery: "env" }],
        [],
        send,
      ),
    ).toThrow();
    expect(() =>
      credentialFetch(
        url,
        [{ variable: "X_API_KEY", value: marker, delivery: "env" }],
        [{ name: "X-Forwarded-Host", value: "evil.invalid" }],
        send,
      ),
    ).toThrow();
    const redirectFetch = credentialFetch(
      url,
      [{ variable: "X_API_KEY", value: marker, delivery: "env" }],
      [],
      async () =>
        new Response(null, { status: 302, headers: { location: "https://other.invalid" } }),
    );
    await expect(redirectFetch(url)).rejects.toThrow();

    const serverSide = new NodeStream.PassThrough();
    const clientSide = new NodeStream.PassThrough();
    const duplex = NodeStream.Duplex.from({ writable: clientSide, readable: serverSide });
    const received: string[] = [];
    clientSide.on("data", (chunk: Buffer) => received.push(chunk.toString("utf8")));

    const running = bridge(
      url,
      [{ variable: "X_API_KEY", value: marker, delivery: "env" }],
      [],
      duplex,
      send,
    );
    serverSide.write(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n",
    );
    await new Promise<void>((resolve) => {
      const check = () => {
        if (received.join("").includes("\n")) resolve();
        else clientSide.once("data", check);
      };
      check();
    });
    const initLine = received.join("");
    expect(initLine).not.toContain(marker);
    expect(initLine).not.toContain(b64);
    expect(initLine).not.toContain(encodeURIComponent(marker));
    expect(initLine).toContain("[REDACTED]");

    // Start an in-flight call on sess-1, then send a second initialize so AcpMcpStdioBridge
    // marks sess-1 as retired (which invokes DELETE on retire once pending drops to 0).
    serverSide.write(
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: {} }) + "\n",
    );
    await waitCall;
    serverSide.write(
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "initialize", params: {} }) + "\n",
    );
    await waitSecondInit;
    // Revoke mid-flight: both active fetches abort and retire's DELETE is blocked before reaching send.
    duplex.destroy();
    await running;
    expect(aborted).toBe(2);
    expect(calls).toEqual(["POST:init", "POST:call", "POST:init"]);
  });
});

it("accepts the handle in each provider SDK's own auth header", async () => {
  const marker = "private-fixture-example";
  for (const [provider, target, inbound, wanted] of [
    [
      "ELEVENLABS_API_KEY",
      "https://api.elevenlabs.io",
      (token: string) => ({ "xi-api-key": token }),
      { "xi-api-key": marker },
    ],
    [
      "FAL_KEY",
      "https://queue.fal.run",
      (token: string) => ({ authorization: "Key " + token }),
      { authorization: "Key " + marker },
    ],
    [
      "WANDB_API_KEY",
      "https://api.wandb.ai",
      (token: string) => ({
        authorization: "Basic " + Buffer.from("api:" + token).toString("base64"),
      }),
      { authorization: "Basic " + Buffer.from("api:" + marker).toString("base64") },
    ],
  ] as const) {
    const gate = gateWith(async (url, init) => {
      expect(url.origin).toBe(target);
      const headers = new Headers(init.headers);
      for (const [name, value] of Object.entries(wanted)) expect(headers.get(name)).toBe(value);
      return new Response("ok");
    });
    const { base, token } = await gate.oneRequest(
      { thread: working, target, provider, use: async () => marker, valid: () => true },
      60_000,
    );
    const response = await fetch(base + "/example", { headers: inbound(token) });
    expect(response.status).toBe(200);
    await response.text();
    const other = await fetch(base + "/example", {
      headers: inbound("0".repeat(64)),
    });
    expect(other.status).toBe(403);
    await other.text();
  }
});

it("authenticates provider-specific project requests and redacts each returned part", async () => {
  const marker = "private-fixture-example";
  const tokenId = "private-fixture-public-id";
  const basic = Buffer.from("api:" + marker).toString("base64");
  for (const [provider, target, wanted] of [
    [
      "MODAL_TOKEN_SECRET",
      "https://api.modal.com",
      { "x-modal-token-id": tokenId, "x-modal-token-secret": marker },
    ],
    ["ELEVENLABS_API_KEY", "https://api.elevenlabs.io", { "xi-api-key": marker }],
    ["EXA_API_KEY", "https://api.exa.ai", { "x-api-key": marker }],
    ["FAL_KEY", "https://queue.fal.run", { authorization: "Key " + marker }],
    ["WANDB_API_KEY", "https://api.wandb.ai", { authorization: "Basic " + basic }],
    ["VAST_API_KEY", "https://console.vast.ai", { authorization: "Bearer " + marker }],
    ["EXA_API_KEY", "https://proxy.example.test", { authorization: "Bearer " + marker }],
  ] as const) {
    const gate = gateWith(async (url, init) => {
      expect(url.origin).toBe(target);
      const headers = new Headers(init.headers);
      for (const name of [
        "x-modal-token-id",
        "x-modal-token-secret",
        "xi-api-key",
        "x-api-key",
        "authorization",
      ]) {
        expect(headers.get(name)).toBe(new Headers(wanted).get(name));
      }
      return new Response(Object.values(wanted).join(", "));
    });
    const { base, token } = await gate.oneRequest(
      {
        thread: working,
        target,
        provider,
        use: async () =>
          provider.startsWith("MODAL") ? { modalId: tokenId, modalSecret: marker } : marker,
        valid: () => true,
      },
      60_000,
    );
    const response = await fetch(base + "/example", {
      headers: {
        authorization: "Bearer " + token,
        "xi-api-key": "untrusted",
        "x-modal-token-id": "untrusted",
      },
    });
    expect(response.status).toBe(200);
    const out = await response.text();
    expect(out).toContain("[REDACTED]");
    for (const v of [marker, tokenId, basic]) expect(out).not.toContain(v);
  }
});
