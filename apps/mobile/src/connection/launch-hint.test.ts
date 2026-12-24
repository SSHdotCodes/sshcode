import {
  BearerConnectionTarget,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";
import { savedDigest } from "@t3tools/client-runtime/platform";
import { canonicalPayloadKey } from "@t3tools/client-runtime/rpc";
import { EnvironmentId, ORCHESTRATION_V2_WS_METHODS, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("../native/nativeWebSocket", () => ({
  setLaunchHint: vi.fn(),
  forgetLaunchHint: vi.fn(),
  hasMatchingEarlySocket: vi.fn(() => false),
  earlyConnectionStatus: vi.fn(() => undefined),
}));

import * as NativeWebSocket from "../native/nativeWebSocket";
import {
  resetBootSnapshotMemoryCacheForTests,
  setBootSnapshotDatabaseProvider,
  updateBootSnapshot,
} from "../persistence/boot-snapshot";
import {
  buildBootstrapFramesForEnvironment,
  forgetEnvironmentLaunchHint,
  recordValidatedHeaderSocket,
  refreshActiveLaunchHint,
  refreshLaunchHintForEnvironment,
  resetLaunchHintStateForTests,
} from "./launch-hint";
import { MOBILE_SERVER_CONFIG_SUBSCRIPTION_OPTIONS } from "./server-config-options";

const ENV_ID = EnvironmentId.make("env-hint-1");

function makePrepared(overrides: Partial<PreparedConnection> = {}): PreparedConnection {
  return {
    environmentId: ENV_ID,
    label: "Mac",
    httpBaseUrl: "https://mac.ts.net:3773",
    socketUrl: "wss://mac.ts.net:3773/ws",
    socketHeaders: { authorization: "Bearer token-1" },
    httpAuthorization: { _tag: "Bearer", token: "token-1" },
    target: new BearerConnectionTarget({
      environmentId: ENV_ID,
      label: "Mac",
      connectionId: "conn-1",
    }),
    ...overrides,
  };
}

describe("launch-hint", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setBootSnapshotDatabaseProvider(null);
    resetBootSnapshotMemoryCacheForTests();
    resetLaunchHintStateForTests();
  });

  afterEach(() => {
    resetBootSnapshotMemoryCacheForTests();
    resetLaunchHintStateForTests();
  });

  it("encodes boot:config and boot:shell frames matching RpcSession and EnvironmentShellState payloads", () => {
    const frames = buildBootstrapFramesForEnvironment(ENV_ID, {
      syncCursors: {
        [ENV_ID]: {
          serverConfigDigest: savedDigest("sha256-cfg-1"),
          shellSequence: 42,
          decorationCursor: { epoch: "ep-1", revision: 7 },
          knownProjectIdentities: "proj-hash-1",
          idleSubagentsOmitted: true,
          idleAppOwnedSubagentsOmitted: true,
        },
      },
    });

    expect(frames).toHaveLength(2);
    const configFrame = JSON.parse(frames[0]!);
    const shellFrame = JSON.parse(frames[1]!);

    expect(configFrame._tag).toBe("Request");
    expect(configFrame.id).toBe("boot:config");
    expect(configFrame.tag).toBe(WS_METHODS.subscribeServerConfig);
    expect(canonicalPayloadKey(configFrame.payload)).toBe(
      canonicalPayloadKey({
        ...MOBILE_SERVER_CONFIG_SUBSCRIPTION_OPTIONS,
        reuseProviderCatalogs: true,
        reuseWorkspaceCatalogs: true,
        knownConfigDigest: "sha256-cfg-1",
      }),
    );

    expect(shellFrame._tag).toBe("Request");
    expect(shellFrame.id).toBe("boot:shell");
    expect(shellFrame.tag).toBe(ORCHESTRATION_V2_WS_METHODS.subscribeShell);
    expect(canonicalPayloadKey(shellFrame.payload)).toBe(
      canonicalPayloadKey({
        afterSequence: 42,
        decorationCursor: { epoch: "ep-1", revision: 7 },
        knownProjectIdentities: "proj-hash-1",
        omitIdleSubagents: true,
        omitIdleAppOwnedSubagents: true,
        requestCompletionMarker: true,
      }),
    );
  });

  it.each([
    ["is absent so heldCatalogs cannot drift", undefined],
    ["was saved by another version of the app", "zz123:sha256-cfg-1"],
  ])("omits boot:config when serverConfigDigest %s", (_case, serverConfigDigest) => {
    const frames = buildBootstrapFramesForEnvironment(ENV_ID, {
      syncCursors: {
        [ENV_ID]: {
          shellSequence: 12,
          ...(serverConfigDigest === undefined ? {} : { serverConfigDigest }),
        },
      },
    });
    expect(frames).toHaveLength(1);
    expect(JSON.parse(frames[0]!).id).toBe("boot:shell");
  });

  it("writes native hint, refreshes when sync cursors advance, preserves TLS hint across plain-HTTP fallback, and forgets on removal", () => {
    const setLaunchHint = vi.mocked(NativeWebSocket.setLaunchHint);
    const forgetLaunchHint = vi.mocked(NativeWebSocket.forgetLaunchHint);

    updateBootSnapshot({
      syncCursors: {
        [ENV_ID]: { serverConfigDigest: savedDigest("digest-1"), shellSequence: 10 },
      },
    });

    recordValidatedHeaderSocket({
      prepared: makePrepared(),
      socketUrl: "wss://mac.ts.net:3773/ws?messageCompression=deflate-raw",
    });
    expect(setLaunchHint).toHaveBeenCalledTimes(1);
    const firstHint = JSON.parse(setLaunchHint.mock.calls[0]![0]);
    expect(firstHint.bootstrapFrames).toHaveLength(2);
    expect(firstHint.url).toBe("wss://mac.ts.net:3773/ws?messageCompression=deflate-raw");

    // Advance shell cursor and refresh.
    updateBootSnapshot({
      syncCursors: {
        [ENV_ID]: { shellSequence: 15 },
      },
    });
    refreshLaunchHintForEnvironment(ENV_ID);
    expect(setLaunchHint).toHaveBeenCalledTimes(2);
    const secondHint = JSON.parse(setLaunchHint.mock.calls[1]![0]);
    expect(JSON.parse(secondHint.bootstrapFrames[1]).payload.afterSequence).toBe(15);

    // Calling refreshActiveLaunchHint with no changes deduplicates the write.
    refreshActiveLaunchHint();
    expect(setLaunchHint).toHaveBeenCalledTimes(2);

    // Temporary plain-HTTP fallback must not write an insecure hint or wipe the TLS hint.
    recordValidatedHeaderSocket({
      prepared: makePrepared({
        httpBaseUrl: "http://192.168.1.42:3773",
        socketUrl: "ws://192.168.1.42:3773/ws",
      }),
      socketUrl: "ws://192.168.1.42:3773/ws",
    });
    expect(forgetLaunchHint).not.toHaveBeenCalled();
    expect(setLaunchHint).toHaveBeenCalledTimes(2);

    // Explicitly forgetting clears the native hint.
    forgetEnvironmentLaunchHint(ENV_ID);
    expect(forgetLaunchHint).toHaveBeenCalledWith(ENV_ID);
  });

  it("forgets the hint once the route connects inside the encrypted socket", () => {
    // Bug covered: the next cold launch opens the saved plaintext socket natively and sends
    // the first config and chat-list requests outside the encryption that route now uses.
    const setLaunchHint = vi.mocked(NativeWebSocket.setLaunchHint);
    const forgetLaunchHint = vi.mocked(NativeWebSocket.forgetLaunchHint);
    updateBootSnapshot({
      syncCursors: { [ENV_ID]: { serverConfigDigest: savedDigest("digest-1"), shellSequence: 10 } },
    });
    const plain = makePrepared();
    recordValidatedHeaderSocket({ prepared: plain, socketUrl: plain.socketUrl });
    expect(setLaunchHint).toHaveBeenCalledTimes(1);

    // The same route, now in session mode: the login it had on its headers is inside.
    const { socketHeaders: _headers, ...rest } = plain;
    recordValidatedHeaderSocket({
      prepared: {
        ...rest,
        httpBaseUrl: "https://env-hint-1.e2e.invalid",
        displayBaseUrl: plain.httpBaseUrl,
        socketUrl: plain.httpBaseUrl,
        httpAuthorization: null,
        e2e: true,
        session: {
          url: "/ws",
          authorization: "DPoP token-1",
          prove: () => Effect.succeed("proof"),
        },
        plain,
      },
      socketUrl: plain.httpBaseUrl,
    });
    expect(forgetLaunchHint).toHaveBeenCalledWith(ENV_ID);
    // And nothing brings it back: a later cursor save has no validated socket to re-encode.
    updateBootSnapshot({ syncCursors: { [ENV_ID]: { shellSequence: 11 } } });
    refreshLaunchHintForEnvironment(ENV_ID);
    refreshActiveLaunchHint();
    expect(setLaunchHint).toHaveBeenCalledTimes(1);
  });

  it("saves no hint for a plaintext socket the user chose over the encrypted one", () => {
    // Attack covered (review F1, amplifier): the server's key is remembered, the encrypted
    // socket was blocked once and the user connected without it. A hint saved from that
    // socket would open it at every later launch, before anything tried the encrypted one.
    const setLaunchHint = vi.mocked(NativeWebSocket.setLaunchHint);
    const forgetLaunchHint = vi.mocked(NativeWebSocket.forgetLaunchHint);
    updateBootSnapshot({
      syncCursors: { [ENV_ID]: { serverConfigDigest: savedDigest("digest-1"), shellSequence: 10 } },
    });
    const chosen = makePrepared({ plaintextChosen: true });
    recordValidatedHeaderSocket({ prepared: chosen, socketUrl: chosen.socketUrl });
    expect(setLaunchHint).not.toHaveBeenCalled();
    expect(forgetLaunchHint).toHaveBeenCalledWith(ENV_ID);
    updateBootSnapshot({ syncCursors: { [ENV_ID]: { shellSequence: 11 } } });
    refreshLaunchHintForEnvironment(ENV_ID);
    refreshActiveLaunchHint();
    expect(setLaunchHint).not.toHaveBeenCalled();
  });
});
