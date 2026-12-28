// @effect-diagnostics nodeBuiltinImport:off - tests exercise real node:os/node:dns mocks and local fake HTTPS/WSS host.
import * as NodeDnsPromises from "node:dns/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { isLocalAddress, publicAddresses } from "../net/publicAddresses.ts";
import { INVALID_LINK_INVITE_MESSAGE, parseLinkInviteUrl } from "./inviteUrl.ts";
import { LINK_BEARER_TOKEN_PATTERN, makeLiveLinkDialerTransport } from "./LinkDialerTransport.ts";
import { makeLinkRuntime } from "./LinkRuntime.ts";
import { linkCredentialSecretName } from "./LinkRemoteStore.ts";
import {
  makeControllableRequireGate,
  makeFakeLinkHost,
  makeLoopbackAddressChecker,
  makeMemorySecretStore,
  TEST_HOST_CERT,
  TEST_HOST_NAME,
} from "./fakeLinkHost.test-utils.ts";
import { layerFixed as remoteLinksSwitch } from "./RemoteLinksSwitch.ts";

// These tests build link services on their own; a missing switch is off, so turn links on.
const linksOn = remoteLinksSwitch("on");

const OWN_PUBLIC_IPV4 = "198.51.100.42";

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeOS>();
  return {
    ...actual,
    networkInterfaces: () => ({
      ...actual.networkInterfaces(),
      "t3-l4-test": [
        {
          address: OWN_PUBLIC_IPV4,
          netmask: "255.255.255.0",
          family: "IPv4",
          mac: "00:00:00:00:00:00",
          internal: false,
          cidr: `${OWN_PUBLIC_IPV4}/24`,
        },
      ],
    }),
  };
});

const fakeDns = vi.hoisted(() => ({
  answers: new Map<string, Array<{ address: string; family: number }>>(),
}));

vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeDnsPromises>();
  const lookup = (host: string) => {
    const answer = fakeDns.answers.get(host);
    if (answer) return Promise.resolve(answer);
    return Promise.reject(Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }));
  };
  return { ...actual, default: { ...actual, lookup }, lookup };
});

const LOCAL_FACTS = {
  t: "facts" as const,
  rev: 1,
  name: "Dialer chat",
  working: false,
};

describe("LinkDialer negative tests (§6.5, §11, §13 L4)", () => {
  it("refuses http:, userinfo, other ports, wrong paths, query params, and bad fragments", () => {
    const badInvites = [
      // http: downgrade attack
      "http://host.example.test/link#v=1&s=secret123",
      // ws: / wss: wrong scheme
      "wss://host.example.test/link#v=1&s=secret123",
      // userinfo authority spoofing
      "https://user@host.example.test/link#v=1&s=secret123",
      "https://user:pass@host.example.test/link#v=1&s=secret123",
      "https://@host.example.test/link#v=1&s=secret123",
      // non-443 ports
      "https://host.example.test:8443/link#v=1&s=secret123",
      "https://host.example.test:80/link#v=1&s=secret123",
      "https://host.example.test:444/link#v=1&s=secret123",
      // wrong paths / traversal / trailing slash / query
      "https://host.example.test/other#v=1&s=secret123",
      "https://host.example.test/link/extra#v=1&s=secret123",
      "https://host.example.test/link/#v=1&s=secret123",
      "https://host.example.test/a/../link#v=1&s=secret123",
      "https://host.example.test/link?foo=1#v=1&s=secret123",
      "https://host.example.test/link?#v=1&s=secret123",
      // bad fragments: extra keys, missing s, missing v, wrong v, duplicate keys
      "https://host.example.test/link#v=1&s=secret123&extra=1",
      "https://host.example.test/link#v=1",
      "https://host.example.test/link#s=secret123",
      "https://host.example.test/link#v=2&s=secret123",
      "https://host.example.test/link#v=1&s=secret123&s=second",
      "https://host.example.test/link#v=1&s=",
      "https://host.example.test/link",
    ];
    for (const bad of badInvites) {
      expect(parseLinkInviteUrl(bad), bad).toBeUndefined();
    }

    const valid = parseLinkInviteUrl("https://host.example.test/link#v=1&s=secret123");
    expect(valid).toEqual({
      origin: "https://host.example.test",
      host: "host.example.test",
      hostHeader: "host.example.test",
      version: 1,
      secret: "secret123",
    });
    const explicit443 = parseLinkInviteUrl("https://host.example.test:443/link#v=1&s=secret123");
    expect(explicit443?.origin).toBe("https://host.example.test");
  });

  it("refuses loopback, 169.254.169.254, RFC1918, CGNAT, NAT64/6to4 to local, own interface address, and names resolving to any of these", async () => {
    const blockedLiterals = [
      // loopback
      "127.0.0.1",
      "127.0.1.1",
      "::1",
      "::ffff:127.0.0.1",
      // cloud metadata / link-local
      "169.254.169.254",
      "fe80::1",
      // RFC1918
      "10.0.0.1",
      "172.16.0.1",
      "192.168.1.1",
      // CGNAT
      "100.64.0.1",
      "100.127.255.254",
      // NAT64 and 6to4 embedding local IPv4
      "64:ff9b::7f00:1",
      "64:ff9b::a9fe:a9fe",
      "64:ff9b::a00:1",
      "2002:7f00:1::1",
      "2002:a9fe:a9fe::1",
      // own interface public address (direct and embedded)
      OWN_PUBLIC_IPV4,
      `::ffff:${OWN_PUBLIC_IPV4}`,
      "64:ff9b::c633:642a",
    ];
    for (const literal of blockedLiterals) {
      expect(await publicAddresses(literal), `literal ${literal}`).toBeUndefined();
    }

    // Names that resolve to any of these (alone or mixed with a public address)
    for (const [index, address] of blockedLiterals.entries()) {
      const family = NodeNet.isIP(address);
      const singleHost = `l4-local-${index}.example.test`;
      const mixedHost = `l4-mixed-${index}.example.test`;
      fakeDns.answers.set(singleHost, [{ address, family }]);
      fakeDns.answers.set(mixedHost, [
        { address: "93.184.215.14", family: 4 },
        { address, family },
      ]);
      expect(await publicAddresses(singleHost), `dns ${singleHost} -> ${address}`).toBeUndefined();
      expect(await publicAddresses(mixedHost), `dns ${mixedHost} -> ${address}`).toBeUndefined();
    }

    // Public name resolves cleanly
    fakeDns.answers.set("public.example.test", [{ address: "93.184.215.14", family: 4 }]);
    expect(await publicAddresses("public.example.test")).toEqual([
      { address: "93.184.215.14", family: 4 },
    ]);
  });

  it("cannot be disabled by any environment variable (SSRF env-switch bypass)", async () => {
    const envTarget = globalThis.process?.env;
    const keys = [
      "T3CODE_LINK_ALLOW_LOCAL",
      "T3CODE_ALLOW_PRIVATE_ADDRESSES",
      "ALLOW_LOCAL_LINKS",
      "SSHCODE_LINK_DISABLE_BLOCKLIST",
      "DISABLE_SSRF_CHECK",
    ];
    const previous = new Map<string, string | undefined>();
    for (const key of keys) {
      previous.set(key, envTarget?.[key]);
      if (envTarget) envTarget[key] = "1";
    }
    try {
      expect(await publicAddresses("127.0.0.1")).toBeUndefined();
      expect(await publicAddresses("169.254.169.254")).toBeUndefined();
      expect(await publicAddresses(OWN_PUBLIC_IPV4)).toBeUndefined();
    } finally {
      for (const [key, value] of previous) {
        if (!envTarget) continue;
        if (value === undefined) delete envTarget[key];
        else envTarget[key] = value;
      }
    }
  });

  it.live(
    "refuses a 302 redirect on /oauth/token and on /api/link/v1/ws without following it",
    () =>
      Effect.gen(function* () {
        const host = yield* makeFakeLinkHost({
          tokenResponse: {
            statusCode: 302,
            headers: { Location: "https://127.0.0.1/oauth/token" },
          },
          wsUpgradeResponse: {
            statusCode: 302,
            headers: { Location: "wss://127.0.0.1/api/link/v1/ws" },
          },
        });
        const transport = makeLiveLinkDialerTransport({
          addressChecker: makeLoopbackAddressChecker(TEST_HOST_NAME),
          port: host.port,
          tls: { ca: TEST_HOST_CERT, rejectUnauthorized: true },
        });
        const invite = parseLinkInviteUrl(`https://${TEST_HOST_NAME}/link#v=1&s=invite-secret-1`)!;

        const tokenErr = yield* transport.redeemInvite(invite).pipe(Effect.flip);
        expect(tokenErr.reason).toBe("redirect");
        expect(tokenErr.statusCode).toBe(302);
        expect(host.tokenRequests.length).toBe(1);

        const wsErr = yield* transport
          .openSocket(invite.origin, "link-bearer-token-1")
          .pipe(Effect.flip);
        expect(wsErr.reason).toBe("redirect");
        expect(wsErr.statusCode).toBe(302);
        expect(host.upgradeRequests.length).toBe(1);
      }).pipe(Effect.scoped),
  );

  it.live(
    "pins lookup to checked addresses, sends Host + SNI = invite host, sends no Origin header, and ends the link on HTTP 401",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-l4-401-" });
        const secrets = makeMemorySecretStore();
        const host = yield* makeFakeLinkHost({
          validSecret: "invite-secret-1",
          validToken: "link-bearer-token-1",
          wsUpgradeResponse: { statusCode: 401 },
        });
        const ended = yield* Deferred.make<{ readonly linkId: string; readonly reason: string }>();

        const transport = makeLiveLinkDialerTransport({
          addressChecker: makeLoopbackAddressChecker(TEST_HOST_NAME),
          port: host.port,
          tls: { ca: TEST_HOST_CERT, rejectUnauthorized: true },
        });

        const runtime = yield* makeLinkRuntime({
          stateDir,
          transport,
          messageSeam: {
            onMessage: () => Effect.succeed("delivered"),
            onLinkEnded: (linkId, reason) =>
              Deferred.succeed(ended, { linkId, reason }).pipe(Effect.asVoid),
          },
        }).pipe(Effect.provideService(ServerSecretStore.ServerSecretStore, secrets.service));

        yield* runtime.acceptInvite({
          linkId: "link-401",
          inviteUrl: `https://${TEST_HOST_NAME}/link#v=1&s=invite-secret-1`,
          localFacts: LOCAL_FACTS,
        });

        const endedEvent = yield* Deferred.await(ended);
        expect(endedEvent.linkId).toBe("link-401");
        expect(["remote-declined", "remote-ended"]).toContain(endedEvent.reason);

        // Host header matched invite host and no Origin header was sent.
        expect(host.tokenRequests[0]?.hostHeader).toBe(TEST_HOST_NAME);
        expect(host.tokenRequests[0]?.originHeader).toBeUndefined();
        expect(host.upgradeRequests[0]?.hostHeader).toBe(TEST_HOST_NAME);
        expect(host.upgradeRequests[0]?.originHeader).toBeUndefined();
        expect(host.upgradeRequests[0]?.authorization).toBe("Bearer link-bearer-token-1");

        // Credential was deleted after 401 ended the link.
        expect(secrets.has(linkCredentialSecretName("link-401"))).toBe(false);
        const stored = yield* runtime.getLink("link-401");
        expect(stored?.state).toBe("ended");
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, linksOn)),
      ),
  );

  it.live(
    "dialer require gate (on or locked): refuses paste, stops dialing, closes open socket, deletes credential, and turning require off does not revive",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "link-l4-require-" });
        const secrets = makeMemorySecretStore();
        const host = yield* makeFakeLinkHost({
          validSecret: "invite-secret-1",
          validToken: "link-bearer-token-1",
          autoWelcome: { status: "active" },
        });
        const transport = makeLiveLinkDialerTransport({
          addressChecker: makeLoopbackAddressChecker(TEST_HOST_NAME),
          port: host.port,
          tls: { ca: TEST_HOST_CERT, rejectUnauthorized: true },
        });

        // 1. Require already "on" refuses paste before any network call.
        const onGate = yield* makeControllableRequireGate("on");
        const onRuntime = yield* makeLinkRuntime({
          stateDir: `${stateDir}/on`,
          transport,
          requireGate: onGate.gate,
          messageSeam: { onMessage: () => Effect.succeed("delivered") },
        }).pipe(Effect.provideService(ServerSecretStore.ServerSecretStore, secrets.service));

        const pasteOnErr = yield* onRuntime
          .acceptInvite({
            linkId: "refused-on",
            inviteUrl: `https://${TEST_HOST_NAME}/link#v=1&s=invite-secret-1`,
            localFacts: LOCAL_FACTS,
          })
          .pipe(Effect.flip);
        expect(pasteOnErr._tag).toBe("LinkRuntimeError");
        if (pasteOnErr._tag === "LinkRuntimeError") {
          expect(pasteOnErr.reason).toBe("encryption-required");
        }
        expect(host.tokenRequests.length).toBe(0);

        // 2. Require "locked" also refuses paste before any network call.
        const lockedGate = yield* makeControllableRequireGate("locked");
        const lockedRuntime = yield* makeLinkRuntime({
          stateDir: `${stateDir}/locked`,
          transport,
          requireGate: lockedGate.gate,
          messageSeam: { onMessage: () => Effect.succeed("delivered") },
        }).pipe(Effect.provideService(ServerSecretStore.ServerSecretStore, secrets.service));

        const pasteLockedErr = yield* lockedRuntime
          .acceptInvite({
            linkId: "refused-locked",
            inviteUrl: `https://${TEST_HOST_NAME}/link#v=1&s=invite-secret-1`,
            localFacts: LOCAL_FACTS,
          })
          .pipe(Effect.flip);
        expect(pasteLockedErr._tag).toBe("LinkRuntimeError");
        expect(host.tokenRequests.length).toBe(0);

        // 3. Open socket closes and link ends when require switches from "off" -> "on",
        //    and turning require back to "off" does not revive it.
        const liveRequireGate = yield* makeControllableRequireGate("off");
        const endedQueue = yield* Queue.unbounded<{
          readonly linkId: string;
          readonly reason: string;
        }>();
        const activeSignal = yield* Deferred.make<void>();
        const liveRuntime = yield* makeLinkRuntime({
          stateDir: `${stateDir}/live`,
          transport,
          requireGate: liveRequireGate.gate,
          messageSeam: {
            onMessage: () => Effect.succeed("delivered"),
            onLinkStateChanged: (_linkId, snap) =>
              snap.state === "active"
                ? Deferred.succeed(activeSignal, undefined).pipe(Effect.asVoid)
                : Effect.void,
            onLinkEnded: (linkId, reason) =>
              Queue.offer(endedQueue, { linkId, reason }).pipe(Effect.asVoid),
          },
        }).pipe(Effect.provideService(ServerSecretStore.ServerSecretStore, secrets.service));

        yield* liveRuntime.acceptInvite({
          linkId: "live-link",
          inviteUrl: `https://${TEST_HOST_NAME}/link#v=1&s=invite-secret-1`,
          localFacts: LOCAL_FACTS,
        });

        const conn = yield* host.takeConnection;
        yield* Deferred.await(activeSignal);
        expect(secrets.has(linkCredentialSecretName("live-link"))).toBe(true);

        // Flip require to "on": socket closes, unlink {reason:"encryption"} sent, credential deleted.
        yield* liveRequireGate.set("on");
        const closeInfo = yield* conn.waitForClose();
        expect(closeInfo.code).toBeGreaterThanOrEqual(1000);
        const ended = yield* Queue.take(endedQueue);
        expect(ended).toEqual({ linkId: "live-link", reason: "local-encryption-required" });
        expect(secrets.has(linkCredentialSecretName("live-link"))).toBe(false);
        expect(
          conn.receivedFrames.some((raw) => {
            const parsed = JSON.parse(raw) as { readonly t?: string; readonly reason?: string };
            return parsed.t === "unlink" && parsed.reason === "encryption";
          }),
        ).toBe(true);

        // Flip require back to "off": link stays ended and does NOT redial.
        const upgradesBefore = host.upgradeRequests.length;
        yield* liveRequireGate.set("off");
        const afterOff = yield* liveRuntime.getLink("live-link");
        expect(afterOff?.state).toBe("ended");
        expect(host.upgradeRequests.length).toBe(upgradesBefore);

        // 4. Transitioning require to "locked" while connected also closes the open socket and ends the link.
        const lockGate = yield* makeControllableRequireGate("off");
        const lockEnded = yield* Deferred.make<string>();
        const lockActive = yield* Deferred.make<void>();
        const lockRuntime = yield* makeLinkRuntime({
          stateDir: `${stateDir}/lock-live`,
          transport,
          requireGate: lockGate.gate,
          messageSeam: {
            onMessage: () => Effect.succeed("delivered"),
            onLinkStateChanged: (_id, snap) =>
              snap.state === "active"
                ? Deferred.succeed(lockActive, undefined).pipe(Effect.asVoid)
                : Effect.void,
            onLinkEnded: (_id, reason) => Deferred.succeed(lockEnded, reason).pipe(Effect.asVoid),
          },
        }).pipe(Effect.provideService(ServerSecretStore.ServerSecretStore, secrets.service));

        yield* lockRuntime.acceptInvite({
          linkId: "lock-live-link",
          inviteUrl: `https://${TEST_HOST_NAME}/link#v=1&s=invite-secret-1`,
          localFacts: LOCAL_FACTS,
        });
        const lockConn = yield* host.takeConnection;
        yield* Deferred.await(lockActive);
        yield* lockGate.set("locked");
        yield* lockConn.waitForClose();
        expect(yield* Deferred.await(lockEnded)).toBe("local-encryption-required");
        expect(secrets.has(linkCredentialSecretName("lock-live-link"))).toBe(false);

        // Also check invalid invite error message constant matches §6.5 exactly.
        expect(INVALID_LINK_INVITE_MESSAGE).toBe("This is not a SSHCode link invite.");
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, linksOn)),
      ),
  );

  it.live(
    "L2: rejects malformed access_token containing CR/LF or control chars without crashing the dialer",
    () =>
      Effect.gen(function* () {
        const host = yield* makeFakeLinkHost({
          validSecret: "invite-secret-bad-token",
          tokenResponse: {
            accessToken: "evil-token\r\nX-Injected: 1",
          },
        });
        const transport = makeLiveLinkDialerTransport({
          addressChecker: makeLoopbackAddressChecker(TEST_HOST_NAME),
          port: host.port,
          tls: { ca: TEST_HOST_CERT, rejectUnauthorized: true },
        });
        const invite = parseLinkInviteUrl(
          `https://${TEST_HOST_NAME}/link#v=1&s=invite-secret-bad-token`,
        )!;

        const redeemErr = yield* transport.redeemInvite(invite).pipe(Effect.flip);
        expect(redeemErr.reason).toBe("invalid-response");

        // Direct openSocket with a corrupted token also fails cleanly instead of throwing ERR_INVALID_CHAR.
        const openErr = yield* transport
          .openSocket(invite.origin, "bad\r\ntoken")
          .pipe(Effect.flip);
        expect(openErr.reason).toBe("invalid-response");

        // Whitespace and control characters fail the pattern; normal bearer tokens pass.
        expect(LINK_BEARER_TOKEN_PATTERN.test("valid.token_123-abc")).toBe(true);
        expect(LINK_BEARER_TOKEN_PATTERN.test("has space")).toBe(false);
        expect(LINK_BEARER_TOKEN_PATTERN.test("has\r\nnewline")).toBe(false);
        expect(LINK_BEARER_TOKEN_PATTERN.test("has\u0000nul")).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.effect("gives up on a pasted invite whose address never finishes answering", () =>
    Effect.gen(function* () {
      const asked = yield* Deferred.make<void>();
      const transport = makeLiveLinkDialerTransport({
        addressChecker: () => {
          Deferred.doneUnsafe(asked, Effect.void);
          return new Promise(() => {});
        },
      });
      const invite = parseLinkInviteUrl(`https://${TEST_HOST_NAME}/link#v=1&s=invite-secret-1`)!;
      const redeeming = yield* Effect.forkChild(Effect.flip(transport.redeemInvite(invite)));
      yield* Deferred.await(asked);
      yield* TestClock.adjust("30 seconds");
      expect((yield* Fiber.join(redeeming)).reason).toBe("network");
    }),
  );

  it.effect("a stalled lookup on a saved link gives the reconnect loop another try", () =>
    Effect.gen(function* () {
      const asked = yield* Deferred.make<void>();
      const transport = makeLiveLinkDialerTransport({
        addressChecker: () => {
          Deferred.doneUnsafe(asked, Effect.void);
          return new Promise(() => {});
        },
      });
      const opening = yield* transport
        .openSocket(`https://${TEST_HOST_NAME}`, "link-bearer-token-1")
        .pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(asked);
      yield* TestClock.adjust("30 seconds");
      expect(opening.pollUnsafe()).toBeDefined();
      expect((yield* Fiber.join(opening)).reason).toBe("network");
    }),
  );

  it.live("L3: IP-literal invite hosts omit TLS SNI servername (no RFC 6066 warning)", () =>
    Effect.gen(function* () {
      const host = yield* makeFakeLinkHost({
        validSecret: "invite-secret-ip",
        validToken: "token-ip-1",
      });
      const ipLiteral = "93.184.215.14";
      const warnings: Array<Error> = [];
      const onWarning = (warning: Error) => {
        warnings.push(warning);
      };
      process.on("warning", onWarning);
      try {
        const transport = makeLiveLinkDialerTransport({
          addressChecker: makeLoopbackAddressChecker(ipLiteral),
          port: host.port,
          tls: { rejectUnauthorized: false },
        });
        const invite = parseLinkInviteUrl(`https://${ipLiteral}/link#v=1&s=invite-secret-ip`)!;
        const redeemed = yield* transport.redeemInvite(invite);
        expect(redeemed.accessToken).toBe("token-ip-1");

        const socket = yield* transport.openSocket(invite.origin, redeemed.accessToken);
        yield* socket.close(1000, "done");
        yield* Effect.yieldNow;
      } finally {
        process.off("warning", onWarning);
      }
      expect(
        warnings.some((warning) => warning.message.includes("Setting the TLS ServerName to an IP")),
      ).toBe(false);
    }).pipe(Effect.scoped),
  );

  it("L4: isLocalAddress and publicAddresses handle IPv6 %zone IDs and malformed strings fail-closed without throwing", async () => {
    expect(isLocalAddress("fe80::1%en0", 6)).toBe(true);
    expect(isLocalAddress("::1%lo0", 6)).toBe(true);
    expect(isLocalAddress("2606:2800:220:1:248:1893:25c8:1946%en0", 6)).toBe(true);
    expect(isLocalAddress("not-an-ip", 6)).toBe(true);
    expect(isLocalAddress("", 4)).toBe(true);

    fakeDns.answers.set("zone-mdns.example.test", [{ address: "fe80::1%en0", family: 6 }]);
    expect(await publicAddresses("zone-mdns.example.test")).toBeUndefined();
  });
});
