import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { ClaudeRcEvent } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";
import * as ProcessRunner from "../processRunner.ts";
import {
  ClaudeRcClient,
  ClaudeRcService,
  claudeRcInputPlatform,
  layer as layerClaudeRc,
} from "./ClaudeRcService.ts";

const live = {
  id: "cse_test",
  title: "CLI task",
  updated_at: "2026-10-27",
  environment_kind: "bridge",
  status: "active",
  connection_status: "connected",
  worker_status: "idle",
  config: { origin: "claude_code_cli" },
  tags: ["remote-control-auto"],
};

it("never sends a prompt to an SDK/cloud or disconnected session", async () => {
  const requests: string[] = [];
  const client = new ClaudeRcClient(async (url) => {
    requests.push(String(url));
    return Response.json({ data: [{ ...live, config: { origin: "claude_code_sdk" } }] });
  });
  await expect(
    client.command(
      "native-login",
      { action: "send", sessionId: "cse_test", text: "hello" },
      "desktop_app",
    ),
  ).rejects.toThrow("This session is closed");
  expect(requests).toHaveLength(1);
  expect(requests[0]).toContain("statuses=active");
});

it("marks keyboard input as human using the native CLI input contract", async () => {
  const posts: unknown[] = [];
  const client = new ClaudeRcClient(async (_url, options) => {
    if (options?.method === "POST") {
      posts.push(JSON.parse(String(options.body)));
      return Response.json({});
    }
    return Response.json({ data: [live] });
  });
  await client.command(
    "native-login",
    { action: "send", sessionId: "cse_test", text: "hello" },
    "desktop_app",
  );
  expect(posts[0]).toMatchObject({ session_id: "cse_test" });
  const sent = posts[0] as { events: { payload: Record<string, unknown> }[] };
  expect(sent.events[0]?.payload.session_id).toBeUndefined();
  expect(posts[0]).toMatchObject({
    events: [
      { payload: { type: "user", origin: { kind: "human" }, message: { content: "hello" } } },
    ],
  });
});

it("sends a reply once when its answer was lost and the app sends it again", async () => {
  const uuids: unknown[] = [];
  let answerPost!: (response: Response) => void;
  let posted!: () => void;
  const firstPost = new Promise<void>((resolve) => (posted = resolve));
  const client = new ClaudeRcClient(async (_url, options) => {
    if (options?.method !== "POST") return Response.json({ data: [live] });
    uuids.push(JSON.parse(String(options.body)).events[0].payload.uuid);
    if (uuids.length > 1) return Response.json({}, { status: uuids.length === 2 ? 500 : 200 });
    posted();
    return new Promise<Response>((resolve, reject) => {
      answerPost = resolve;
      options.signal?.addEventListener("abort", () => reject(options.signal?.reason));
    });
  });
  const send = (requestId: string, signal?: AbortSignal) =>
    client.command(
      "native-login",
      { action: "send", sessionId: "cse_test", text: "yes", requestId },
      "ios",
      signal,
    );
  const first = "5b0d4b80-0d0c-4b57-9d5e-111111111111";
  const second = "5b0d4b80-0d0c-4b57-9d5e-222222222222";

  // The phone loses its connection while Claude still takes the reply, and sends it again.
  const connection = new AbortController();
  const lost = send(first, connection.signal);
  await firstPost;
  connection.abort();
  const again = send(first);
  answerPost(Response.json({}));
  await Promise.all([lost, again]);
  await send(first);
  expect(uuids).toEqual([first]);

  // A reply Claude refused goes out again, under the same id.
  await expect(send(second)).rejects.toThrow("error 500");
  await send(second);
  expect(uuids).toEqual([first, second, second]);
});

it("keeps an already-running CLI session working when Terminal attaches", async () => {
  const abort = new AbortController();
  const statuses: ClaudeRcEvent[] = [];
  const client = new ClaudeRcClient(async (url) =>
    String(url).endsWith("/events/stream")
      ? new Response(
          'event: delivery_update\ndata: {"status":"DELIVERY_STATUS_PENDING"}\n\n' +
            'event: delivery_update\ndata: {"status":"DELIVERY_STATUS_PROCESSED"}\n\n',
          { headers: { "Content-Type": "text/event-stream" } },
        )
      : Response.json({ data: [{ ...live, worker_status: "running" }] }),
  );

  await client.watch("native-login", "cse_test", abort.signal, (event) => {
    if (event.type !== "status" || event.phase !== "connected") return;
    statuses.push(event);
    if (statuses.length === 3) abort.abort();
  });

  expect(statuses).toEqual([
    { type: "status", phase: "connected", working: true },
    { type: "status", phase: "connected", working: true },
    { type: "status", phase: "connected", working: false },
  ]);
});

it("attaches as an RC client and approves only the original worker request", async () => {
  const posts: Record<string, unknown>[] = [];
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let permissionReady!: () => void;
  const permission = new Promise<void>((resolve) => {
    permissionReady = resolve;
  });
  const body = new ReadableStream<Uint8Array>({
    start(value) {
      controller = value;
    },
  });
  const client = new ClaudeRcClient(async (url, options) => {
    const target = String(url);
    expect(target).not.toContain("/bridge");
    if (options?.method === "POST") {
      posts.push(JSON.parse(String(options.body)));
      return Response.json({});
    }
    if (target.endsWith("/events/stream"))
      return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
    return Response.json({ data: [live] });
  });
  const abort = new AbortController();
  const events: string[] = [];
  const watching = client
    .watch("native-login", "cse_test", abort.signal, (event) => {
      events.push(event.type);
      if (event.type === "permission") permissionReady();
    })
    .catch((error) => error);
  controller.enqueue(
    new TextEncoder().encode(
      `event: client_event\ndata: ${JSON.stringify({ source: "worker", payload: { type: "control_request", request_id: "approval", request: { subtype: "can_use_tool", tool_name: "Bash", tool_use_id: "tool-pwd", input: { command: "pwd" } } } })}\n\n`,
    ),
  );
  await permission;
  await expect(
    client.command(
      "native-login",
      {
        action: "permission",
        sessionId: "cse_test",
        requestId: "invented",
        allow: true,
      },
      "ios",
    ),
  ).rejects.toThrow("no longer pending");
  await client.command(
    "native-login",
    {
      action: "permission",
      sessionId: "cse_test",
      requestId: "approval",
      allow: true,
    },
    "ios",
  );
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({
    session_id: "cse_test",
    events: [
      {
        payload: {
          type: "control_response",
          response: {
            request_id: "approval",
            response: {
              behavior: "allow",
              updatedInput: { command: "pwd" },
              toolUseID: "tool-pwd",
            },
          },
        },
      },
    ],
  });
  expect(events).toContain("permissionResolved");
  abort.abort();
  controller.close();
  await watching;
});

it("uses the actual app surface for keyboard input and rejects generic web input", async () => {
  expect(claudeRcInputPlatform("desktop", "macOS")).toBe("desktop_app");
  expect(claudeRcInputPlatform("mobile", "iOS")).toBe("ios");
  expect(claudeRcInputPlatform("mobile", "Android")).toBe("android");
  expect(claudeRcInputPlatform("web", "macOS")).toBeNull();
  expect(claudeRcInputPlatform("mobile", undefined)).toBeNull();
  const platforms: string[] = [];
  const payloads: unknown[] = [];
  const client = new ClaudeRcClient(async (_url, options) => {
    if (options?.method === "POST") {
      platforms.push(new Headers(options.headers).get("anthropic-client-platform") ?? "");
      expect(new Headers(options.headers).get("User-Agent")).toBe("SSHCode/terminal-rc");
      payloads.push(JSON.parse(String(options.body)));
      return Response.json({});
    }
    return Response.json({ data: [live] });
  });
  for (const platform of ["desktop_app", "ios", "android"] as const)
    await client.command(
      "native-login",
      { action: "send", sessionId: "cse_test", text: "hi" },
      platform,
    );
  await expect(
    client.command("native-login", { action: "send", sessionId: "cse_test", text: "hi" }, null),
  ).rejects.toThrow("Mac or mobile");
  expect(platforms).toEqual(["desktop_app", "ios", "android"]);
  expect(JSON.stringify(payloads)).not.toContain("inbound_origin");
  expect(JSON.stringify(payloads)).not.toContain("initialize");
});

const layerSignedIn = layerClaudeRc.pipe(
  Layer.provide(
    Layer.mergeAll(
      NodeServices.layer,
      FileSystem.layerNoop({
        readFileString: () => Effect.succeed('{"claudeAiOauth":{"accessToken":"native-login"}}'),
      }),
      Layer.succeed(HostProcess.Environment, {}),
      Layer.succeed(HostProcess.HomeDirectory, "/home/made-up"),
      Layer.succeed(HostProcess.Platform, "linux"),
      Layer.mock(ProcessRunner.ProcessRunner)({}),
    ),
  ),
);

it.effect("says why a closed session cannot be watched, and asks less and less often", () =>
  Effect.gen(function* () {
    let open: readonly unknown[] = [];
    let asked = 0;
    let hangUp = () => {};
    vi.stubGlobal("fetch", async (url: URL | string) => {
      if (!String(url).endsWith("/events/stream")) {
        asked += 1;
        return Response.json({ data: open });
      }
      return new Response(
        new ReadableStream({
          start: (controller) => {
            hangUp = () => controller.close();
          },
        }),
      );
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
    yield* Effect.gen(function* () {
      const events = yield* Queue.unbounded<ClaudeRcEvent>();
      yield* (yield* ClaudeRcService).watch("cse_test").pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const next = Queue.take(events);
      const closed = {
        type: "status",
        phase: "disconnected",
        working: false,
        message: expect.stringContaining("This session is closed"),
      };
      expect(yield* next).toMatchObject({ phase: "connecting" });
      expect(yield* next).toEqual(closed);
      // It never says "connecting" again while the session is gone.
      for (const seconds of [1, 2, 4, 8, 16, 30, 30]) {
        yield* TestClock.adjust(`${seconds} seconds`);
        expect(yield* next).toEqual(closed);
      }
      expect(asked).toBe(8);
      open = [live];
      yield* TestClock.adjust("30 seconds");
      expect(yield* next).toEqual({ type: "status", phase: "connected", working: false });
      // A session that was there a moment ago is only looked for again.
      hangUp();
      expect(yield* next).toEqual({ type: "status", phase: "connecting", working: false });
      yield* TestClock.adjust("1 second");
      expect(yield* next).toMatchObject({ phase: "connecting" });
      expect(yield* next).toMatchObject({ phase: "connected" });
    }).pipe(Effect.provide(layerSignedIn));
  }),
);
