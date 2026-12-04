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

  it("maps DPoP connections (relay or learned Tailscale t3-connect) to remoteDpopTokens", () => {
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
      target: new RelayConnectionTarget({
        environmentId: ENV_ID,
        label: "Mac",
      }),
    });
    const hint = launchHintFor(prepared, "wss://relay.t3.codes/ws");
    expect(hint).toEqual({
      url: "wss://relay.t3.codes/ws",
      protocols: [],
      environmentId: ENV_ID,
      scheme: "DPoP",
      credential: { store: "remoteDpopTokens", key: ENV_ID },
    });
    expect(JSON.stringify(hint)).not.toContain("dpop-access-token");
    expect(JSON.stringify(hint)).not.toContain("signed-proof");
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
