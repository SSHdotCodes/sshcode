import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  AuthSessionId,
  LOCAL_DEVICE_HOST_ID,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse, HttpRouter } from "effect/http";
import * as SessionInvalidation from "../auth/SessionInvalidation.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as DeviceService from "./DeviceService.ts";
import * as DeviceHubProxy from "./DeviceHubProxy.ts";

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose();
});

const fixture = (
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  fail = false,
  authError?: EnvironmentAuth.ServerAuthCredentialError | EnvironmentAuth.ServerAuthInternalError,
  invalidated: Effect.Effect<void> = Effect.never,
  body:
    | ConstructorParameters<typeof Response>[0]
    | (() => ConstructorParameters<typeof Response>[0]) = "frame",
  responseInit?: ResponseInit,
) => {
  let finalized = 0;
  const requests: string[] = [];
  const upstreamHeaders: Array<Record<string, string>> = [];
  const client = HttpClient.make((request, _url, signal) =>
    Effect.gen(function* () {
      requests.push(request.url);
      upstreamHeaders.push({ ...request.headers });
      signal.addEventListener("abort", () => {
        finalized++;
      });
      if (fail) return yield* Effect.die(new Error("upstream failed"));
      return HttpClientResponse.fromWeb(
        request,
        new Response(typeof body === "function" ? body() : body, responseInit),
      );
    }),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(
    DeviceHubProxy.layer.pipe(
      Layer.provideMerge(
        Layer.mock(SessionStore.SessionStore, {
          cookieName: "test",
          legacyCookieName: undefined,
          awaitInvalidation: () => invalidated,
        }),
      ),
      Layer.provideMerge(
        Layer.succeed(EnvironmentAuth.EnvironmentAuth, {
          authenticateWebSocketUpgrade: () =>
            authError
              ? Effect.fail(authError)
              : Effect.succeed({
                  sessionId: AuthSessionId.make("test"),
                  subject: "test",
                  method: "bearer-access-token",
                  scopes,
                }),
        } as unknown as EnvironmentAuth.EnvironmentAuth["Service"]),
      ),
      Layer.provideMerge(
        Layer.succeed(DeviceService.DeviceService, {
          currentReadiness: () =>
            Effect.succeed({
              hostId: LOCAL_DEVICE_HOST_ID,
              hub: { origin: "http://hub.test", token: Redacted.make("hub-token") },
            }),
        } as DeviceService.DeviceService["Service"]),
      ),
      Layer.provideMerge(Layer.succeed(HttpClient.HttpClient, client)),
    ),
    { disableLogger: true },
  );
  disposers.push(dispose);
  return { handler, requests, upstreamHeaders, finalized: () => finalized };
};

describe("device hub proxy", () => {
  it("authenticates to the hub with its token and never hands that token to the client", async () => {
    const { handler, upstreamHeaders } = fixture(
      [AuthOrchestrationReadScope],
      false,
      undefined,
      Effect.never,
      "frame",
      { headers: { "set-cookie": "serve_sim_token=hub-token; HttpOnly", "x-hub": "kept" } },
    );
    const response = await handler(
      new Request("http://t3.test/api/device-hub/api/devices", {
        headers: { authorization: "Bearer client-session", cookie: "test=client-cookie" },
      }),
    );
    expect(response.status).toBe(200);
    expect(upstreamHeaders[0]?.authorization).toBe("Bearer hub-token");
    expect(JSON.stringify(upstreamHeaders)).not.toContain("client-session");
    expect(JSON.stringify(upstreamHeaders)).not.toContain("client-cookie");
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.headers.get("x-hub")).toBe("kept");
    expect(JSON.stringify([...response.headers])).not.toContain("hub-token");
    expect(await response.text()).toBe("frame");
  });

  it("answers a device paired by code inside its encrypted session", async () => {
    // `SessionStore` has no row for such a device, so its `awaitInvalidation` returns at once.
    const { handler } = fixture([AuthOrchestrationReadScope], false, undefined, Effect.void);
    const response = await handler(
      new Request("http://t3.test/api/device-hub/api/devices"),
      Context.make(SessionInvalidation.SessionInvalidation, { await: Effect.never }) as never,
    );
    expect(await response.text()).toBe("frame");
  });

  it("ends a long-lived HTTP stream and releases upstream on session invalidation", async () => {
    const revoked = Promise.withResolvers<void>();
    const { handler, finalized } = fixture(
      [AuthOrchestrationReadScope],
      false,
      undefined,
      Effect.promise(() => revoked.promise),
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("frame"));
        },
      }),
    );
    const response = await handler(
      new Request("http://t3.test/api/device-hub/vendor/serve-sim/helper/device/stream.avcc"),
    );
    const reader = response.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    revoked.resolve();
    expect((await reader.read()).done).toBe(true);
    expect(finalized()).toBe(1);
  });
  it("releases the upstream response after forwarding its body and strips tickets", async () => {
    const { handler, requests, finalized } = fixture([AuthOrchestrationReadScope]);
    const response = await handler(
      new Request("http://t3.test/api/device-hub/api/devices?wsTicket=secret"),
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("frame");
    expect(requests).toEqual(["http://hub.test/api/devices"]);
    expect(finalized()).toBe(1);
  });

  it("releases resources when upstream acquisition fails", async () => {
    const { handler, finalized } = fixture([AuthOrchestrationReadScope], true);
    const response = await handler(new Request("http://t3.test/api/device-hub/api/devices"));
    expect(response.status).toBe(500);
    expect(finalized()).toBe(1);
  });

  it.each(["/vendor/serve-sim/helper/ws", "/vendor/serve-emu/ws"])(
    "rejects input socket %s for a read-only session",
    async (path) => {
      const { handler, requests } = fixture([AuthOrchestrationReadScope]);
      const response = await handler(
        new Request(`http://t3.test/api/device-hub${path}`, { headers: { upgrade: "websocket" } }),
      );
      expect(response.status).toBe(403);
      expect(requests).toEqual([]);
    },
  );

  it("requires operate scope for stream tuning", async () => {
    const readOnly = fixture([AuthOrchestrationReadScope]);
    const path = "http://t3.test/api/device-hub/vendor/serve-emu/api/stream-settings";
    expect((await readOnly.handler(new Request(path, { method: "POST" }))).status).toBe(403);
    const operator = fixture([AuthOrchestrationOperateScope]);
    const response = await operator.handler(new Request(path, { method: "POST" }));
    expect(response.status).toBe(200);
    await response.text();
  });

  it("reads Android fold state but requires operate scope to change it", async () => {
    const path = "http://t3.test/api/device-hub/vendor/serve-emu/api/fold?device=emulator-5554";
    const reader = fixture([AuthOrchestrationReadScope]);
    const read = await reader.handler(new Request(path));
    expect(read.status).toBe(200);
    await read.text();
    expect(reader.requests).toEqual([
      "http://hub.test/vendor/serve-emu/api/fold?device=emulator-5554",
    ]);
    const denied = await reader.handler(
      new Request(path, { method: "POST", body: '{"posture":"closed"}' }),
    );
    expect(denied.status).toBe(403);
    expect(reader.requests).toHaveLength(1);

    const operator = fixture([AuthOrchestrationOperateScope]);
    const changed = await operator.handler(
      new Request(path, { method: "POST", body: '{"posture":"closed"}' }),
    );
    expect(changed.status).toBe(200);
    await changed.text();
    expect(operator.requests).toEqual([
      "http://hub.test/vendor/serve-emu/api/fold?device=emulator-5554",
    ]);
  });

  it("never forwards the vendor shell endpoint", async () => {
    const { handler, requests } = fixture([AuthOrchestrationOperateScope]);
    expect(
      (
        await handler(
          new Request("http://t3.test/api/device-hub/vendor/serve-sim/exec", { method: "POST" }),
        )
      ).status,
    ).toBe(404);
    expect(requests).toEqual([]);
  });

  it("masks the hub token on every allowed route, in headers, redirects and split bodies", async () => {
    // A hub that echoes its token everywhere: in a JSON body split across
    // chunks, in a header, in a redirect, and in a cookie.
    const echo = () => {
      const encoder = new TextEncoder();
      return new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('{"execToken":"hub-to'));
          controller.enqueue(encoder.encode('ken","again":"hub-token"}'));
          controller.close();
        },
      });
    };
    const { handler, requests } = fixture(
      [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      false,
      undefined,
      Effect.never,
      echo,
      {
        status: 302,
        headers: {
          location: "http://127.0.0.1:1/?token=hub-token",
          "x-echo": "Bearer hub-token",
          "set-cookie": "t=hub-token",
          "content-type": "application/json",
        },
      },
    );
    // One concrete path per allowed pattern, and the methods each accepts.
    const routes: Array<[string, string]> = [
      ["GET", "/api/devices"],
      ["GET", "/vendor/serve-sim/api/screenshot?device=SIM-1"],
      ["POST", "/vendor/serve-sim/api/screenshot?device=SIM-1"],
      ["GET", "/vendor/serve-sim/api/event-log?device=SIM-1"],
      ["GET", "/vendor/serve-sim/api/event-log/events?device=SIM-1"],
      ...["stream.mjpeg", "stream.avcc", "config", "health", "ax", "foreground"].map(
        (leaf): [string, string] => ["GET", `/vendor/serve-sim/helper/SIM-1/${leaf}`],
      ),
      ["GET", "/vendor/serve-sim/helper/SIM-1/panel/1/stream.avcc"],
      ["GET", "/vendor/serve-sim/helper/SIM-1/panel/3/stream.avcc"],
      ["GET", "/vendor/serve-sim/appstate?device=SIM-1"],
      ...["devices", "screenshot", "stream-mode", "stream-settings", "accessibility", "fold"].map(
        (leaf): [string, string] => ["GET", `/vendor/serve-emu/api/${leaf}`],
      ),
      ...["screenshot", "stream-mode", "stream-settings", "fold"].map((leaf): [string, string] => [
        "POST",
        `/vendor/serve-emu/api/${leaf}`,
      ]),
      ["GET", "/vendor/serve-emu/health"],
    ];
    for (const [method, path] of routes) {
      const response = await handler(
        new Request(`http://t3.test/api/device-hub${path}`, { method }),
      );
      const body = await response.text();
      const seen = `${response.status} ${JSON.stringify([...response.headers])} ${body}`;
      expect(seen, `${method} ${path}`).not.toContain("hub-token");
      expect(body, `${method} ${path}`).toBe('{"execToken":"xxxxxxxxx","again":"xxxxxxxxx"}');
    }
    expect(requests).toHaveLength(routes.length);
  });

  it("never exposes the hub session token via /vendor/serve-sim/api execToken", async () => {
    // Real expo-device-hub@0.15.3 with --require-token sets simMiddleware's
    // execToken to SESSION_TOKEN and returns it in GET /vendor/serve-sim/api
    // whenever a simulator helper state file exists.
    const { handler } = fixture(
      [AuthOrchestrationReadScope],
      false,
      undefined,
      Effect.never,
      JSON.stringify({
        device: "SIM-1",
        execToken: "hub-token",
        requireToken: true,
      }),
      { headers: { "content-type": "application/json; charset=utf-8" } },
    );
    const response = await handler(
      new Request("http://t3.test/api/device-hub/vendor/serve-sim/api"),
    );
    const body = await response.text();
    expect(body).not.toContain("hub-token");
  });
});

it.each([
  [new EnvironmentAuth.ServerAuthMissingCredentialError({}), 401],
  [
    new EnvironmentAuth.ServerAuthSessionCredentialValidationError({
      cause: new Error("private credential diagnostic"),
    }),
    500,
  ],
] as const)("translates authentication failure to HTTP %s", async (error, status) => {
  const { handler, requests } = fixture([], false, error);
  const response = await handler(new Request("http://t3.test/api/device-hub/api/devices"));
  expect(response.status).toBe(status);
  expect(await response.text()).not.toContain("private credential diagnostic");
  expect(requests).toEqual([]);
});

it.each([1, 3])(
  "forwards fixed Duo display %s through the authenticated read proxy",
  async (panel) => {
    const { handler, requests } = fixture([AuthOrchestrationReadScope]);
    const route = `/vendor/serve-sim/helper/duo/panel/${panel}/stream.avcc`;
    const response = await handler(
      new Request(`http://t3.test/api/device-hub${route}?wsTicket=secret`),
    );
    expect(response.status).toBe(200);
    await response.text();
    expect(requests).toEqual([`http://hub.test${route}`]);
  },
);

it.each(["/panel/2/stream.avcc", "/panel/1/webrtc/offer", "/panel/3/exec"])(
  "rejects unsupported Duo route %s",
  async (route) => {
    const { handler, requests } = fixture([AuthOrchestrationReadScope]);
    const response = await handler(
      new Request(`http://t3.test/api/device-hub/vendor/serve-sim/helper/duo${route}`),
    );
    expect(response.status).toBe(404);
    expect(requests).toEqual([]);
  },
);

it.each([
  "..%2f..%2fapi",
  "%2e%2e%2fexec",
  "U%2F1",
  "foo%3fbar=1",
  "foo%23bar",
  "..%5capi",
  "..",
  ".",
])("rejects percent-encoded or traversal udid segment %s", async (udid) => {
  const { handler, requests } = fixture([AuthOrchestrationReadScope]);
  const response = await handler(
    new Request(`http://t3.test/api/device-hub/vendor/serve-sim/helper/${udid}/health`),
  );
  expect(response.status).toBe(404);
  expect(requests).toEqual([]);
});
