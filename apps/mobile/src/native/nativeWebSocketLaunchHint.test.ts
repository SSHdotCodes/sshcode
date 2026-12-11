import {
  BearerConnectionTarget,
  RelayConnectionTarget,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  addressKeepsItsHost,
  launchHintFor,
  launchHintJson,
  LAUNCH_HINT_FORMAT,
  MAX_LAUNCH_HINT_BOOTSTRAP_FRAME_BYTES,
  MAX_LAUNCH_HINT_BOOTSTRAP_FRAMES,
  validateBootstrapFrames,
} from "./nativeWebSocketLaunchHint";

const ENV_ID = EnvironmentId.make("env-early-1");

function makePrepared(overrides: Partial<PreparedConnection> = {}): PreparedConnection {
  return {
    environmentId: ENV_ID,
    label: "Mac",
    httpBaseUrl: "https://mac.ts.net:3773",
    socketUrl: "wss://mac.ts.net:3773/ws",
    socketHeaders: { authorization: "Bearer secret-token" },
    httpAuthorization: { _tag: "Bearer", token: "secret-token" },
    target: new BearerConnectionTarget({
      environmentId: ENV_ID,
      label: "Mac",
      connectionId: "conn-1",
    }),
    ...overrides,
  };
}

describe("nativeWebSocketLaunchHint", () => {
  it("allows TLS and loopback hosts while rejecting plain non-loopback HTTP/WS", () => {
    expect(addressKeepsItsHost("https://mac.ts.net:3773")).toBe(true);
    expect(addressKeepsItsHost("wss://mac.ts.net:3773/ws")).toBe(true);
    expect(addressKeepsItsHost("http://127.0.0.1:3773")).toBe(true);
    expect(addressKeepsItsHost("ws://localhost:3773/ws")).toBe(true);
    expect(addressKeepsItsHost("ws://[::1]:3773/ws")).toBe(true);

    expect(addressKeepsItsHost("http://192.168.1.42:3773")).toBe(false);
    expect(addressKeepsItsHost("http://100.64.0.10:3773")).toBe(false);
    expect(addressKeepsItsHost("ws://192.168.1.42:3773/ws")).toBe(false);
  });

  it("produces a Bearer launch hint for TLS/loopback endpoints using Keychain credential refs", () => {
    const prepared = makePrepared();
    const hint = launchHintFor(
      prepared,
      "wss://mac.ts.net:3773/ws?messageCompression=deflate-raw&messageFraming=chunks-v1",
      {
        bootstrapFrames: [
          JSON.stringify({ _tag: "Request", id: "boot:config", tag: "server.subscribeConfig" }),
        ],
      },
    );
    expect(hint).toEqual({
      format: LAUNCH_HINT_FORMAT,
      route: "direct",
      address: "mac.ts.net:3773",
      url: "wss://mac.ts.net:3773/ws?messageCompression=deflate-raw&messageFraming=chunks-v1",
      protocols: [],
      environmentId: ENV_ID,
      scheme: "Bearer",
      credential: { store: "credentials", key: "conn-1" },
      bootstrapFrames: [
        JSON.stringify({ _tag: "Request", id: "boot:config", tag: "server.subscribeConfig" }),
      ],
    });
    // Never stores the raw token in the persisted launch hint.
    expect(JSON.stringify(hint)).not.toContain("secret-token");
  });

  it("marks a learned tailnet DPoP route as direct and maps it to remoteDpopTokens", () => {
    const prepared = makePrepared({
      httpAuthorization: {
        _tag: "Dpop",
        accessToken: "dpop-access-token",
        expiresAtEpochMs: Date.now() + 300_000,
      },
      socketHeaders: {
        authorization: "DPoP dpop-access-token",
        dpop: "signed-proof",
      },
    });
    const hint = launchHintFor(prepared, "wss://mac.ts.net/ws");
    expect(hint).toEqual({
      format: LAUNCH_HINT_FORMAT,
      route: "direct",
      address: "mac.ts.net:443",
      url: "wss://mac.ts.net/ws",
      protocols: [],
      environmentId: ENV_ID,
      scheme: "DPoP",
      credential: { store: "remoteDpopTokens", key: ENV_ID },
    });
    expect(JSON.stringify(hint)).not.toContain("dpop-access-token");
    expect(JSON.stringify(hint)).not.toContain("signed-proof");
  });

  it("writes no hint for a T3 Connect route, chosen plaintext or not", () => {
    // Bug covered (notes F5): a plaintext T3 Connect hint opens that socket at the next cold
    // launch, before JavaScript tries the encrypted one.
    const relay = makePrepared({
      httpAuthorization: {
        _tag: "Dpop",
        accessToken: "dpop-access-token",
        expiresAtEpochMs: Date.now() + 300_000,
      },
      socketHeaders: { authorization: "DPoP dpop-access-token", dpop: "signed-proof" },
      target: new RelayConnectionTarget({ environmentId: ENV_ID, label: "Mac" }),
    });
    expect(launchHintFor(relay, "wss://env.t3.codes/ws")).toBeNull();
    expect(launchHintFor({ ...relay, plaintextChosen: true }, "wss://env.t3.codes/ws")).toBeNull();
  });

  it("rejects plain non-loopback HTTP/WS routes and E2E encrypted routes", () => {
    const plainLan = makePrepared({
      httpBaseUrl: "http://192.168.1.42:3773",
      socketUrl: "ws://192.168.1.42:3773/ws",
    });
    expect(launchHintFor(plainLan, "ws://192.168.1.42:3773/ws")).toBeNull();
    expect(launchHintJson(plainLan, "ws://192.168.1.42:3773/ws")).toBeNull();

    const e2eRoute = makePrepared({ e2e: true });
    expect(launchHintFor(e2eRoute, "wss://mac.ts.net:3773/ws")).toBeNull();
  });

  it("rejects mismatched authorization headers", () => {
    const prepared = makePrepared({
      socketHeaders: { authorization: "Bearer different-token" },
    });
    expect(launchHintFor(prepared, "wss://mac.ts.net:3773/ws")).toBeNull();
  });

  it("validates bootstrap frames and enforces count and byte-size limits", () => {
    const valid = JSON.stringify({ _tag: "Request", id: "boot:1", tag: "server.subscribeConfig" });
    const oversized = JSON.stringify({
      _tag: "Request",
      id: "boot:big",
      tag: "server.subscribeConfig",
      pad: "x".repeat(MAX_LAUNCH_HINT_BOOTSTRAP_FRAME_BYTES),
    });
    const frames = [
      "not-json",
      JSON.stringify({ _tag: "Ping", id: "p", tag: "t" }),
      JSON.stringify({ _tag: "Request", id: "", tag: "t" }),
      oversized,
      ...Array.from({ length: MAX_LAUNCH_HINT_BOOTSTRAP_FRAMES + 3 }, (_, i) =>
        JSON.stringify({ _tag: "Request", id: `boot:${i}`, tag: "server.subscribeConfig" }),
      ),
      valid,
    ];
    const filtered = validateBootstrapFrames(frames);
    expect(filtered).toHaveLength(MAX_LAUNCH_HINT_BOOTSTRAP_FRAMES);
    expect(filtered[0]).toContain('"boot:0"');
  });
});
