// @effect-diagnostics nodeBuiltinImport:off -- scans the server's own sources.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  AuthAdministrativeScopes,
  AuthOwnerConnectScopes,
  AuthSessionId,
  AuthStandardClientScopes,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import { HttpServerRequest } from "effect/http";
import {
  hasDirectLocalHost,
  httpRequestProvenance,
  isDirectLocalRequest,
  isDirectNetworkRequest,
  isDirectOwnerProof,
  isDirectOwnerRoute,
  isLoopbackIpAddress,
  noteOwnerPhone,
  requestProvenance,
  setThisMachinesAddressesForTest,
} from "./requestProvenance.ts";
import {
  claimOwnerPhonePairing,
  currentOwnerPhonePairing,
  isTrustedOwnerKey,
  listOwnerKeys,
  loadTrustedOwnerKeys,
  ownerKeyForSession,
  ownerKeyRemoved,
  ownerKeySessions,
  noteOwnerPhoneSession,
  ownerPhonePairingProof,
  removeOwnerKey,
  resetTrustedOwnerKeysForTest,
  startOwnerPhonePairing,
} from "./auth/TrustedOwnerKeys.ts";
import { sessionCookieOptions } from "./httpSecurity.ts";

it.each([
  { route: "this machine", peer: "127.0.0.1", headers: {}, direct: true },
  { route: "a LAN peer", peer: "192.168.1.20", headers: {}, direct: true },
  { route: "a tailnet peer", peer: "::ffff:100.101.102.103", headers: {}, direct: true },
  { route: "a public peer", peer: "203.0.113.7", headers: {}, direct: false },
  { route: "a tunnel", peer: "127.0.0.1", headers: { "cf-ray": "8f1-SJC" }, direct: false },
  {
    route: "a proxy on the LAN",
    peer: "192.168.1.20",
    headers: { "x-forwarded-for": "203.0.113.7" },
    direct: false,
  },
  { route: "an unknown peer", peer: undefined, headers: {}, direct: false },
])("$route is a direct network request: $direct", ({ peer, headers, direct }) => {
  const request = { headers, originalUrl: "/", remoteAddress: Option.fromUndefinedOr(peer) };
  expect(isDirectNetworkRequest(request as never)).toBe(direct);
});

const local = { hostname: "localhost", remoteAddress: "127.0.0.1", protocol: "http:", headers: {} };
it("requires both local host and socket for local capabilities", () => {
  expect(isDirectLocalRequest(requestProvenance(local))).toBe(true);
  for (const input of [
    { ...local, hostname: "relay.example" },
    { ...local, hostname: undefined },
    { ...local, remoteAddress: undefined },
    { ...local, remoteAddress: "203.0.113.1" },
    { ...local, hostname: "studio.localhost" },
  ])
    expect(isDirectLocalRequest(requestProvenance(input))).toBe(false);
});

it.each([
  "cf-connecting-ip",
  "cf-ray",
  "x-forwarded-for",
  "x-real-ip",
  "forwarded",
  "x-forwarded-host",
  "x-forwarded-proto",
])("treats a loopback relay with %s as non-local, even with an empty header", (header) => {
  for (const value of ["fake-relay", ""]) {
    const provenance = requestProvenance({ ...local, headers: { [header]: value } });
    expect(provenance.socketLocal).toBe(true);
    expect(provenance.proxied).toBe(true);
    expect(isDirectLocalRequest(provenance)).toBe(false);
    expect(hasDirectLocalHost(provenance)).toBe(false);
  }
});

const SOURCE_ROOT = NodePath.dirname(new URL(import.meta.url).pathname);
const sources = (directory: string): ReadonlyArray<string> =>
  NodeFS.readdirSync(NodePath.join(SOURCE_ROOT, directory), { withFileTypes: true }).flatMap(
    (entry) => {
      const relative = NodePath.join(directory, entry.name);
      if (entry.isDirectory()) return sources(relative);
      return entry.name.endsWith(".ts") && !entry.name.includes(".test.") ? [relative] : [];
    },
  );
const using = (pattern: RegExp, directory = ".") =>
  sources(directory)
    .filter((file) => pattern.test(NodeFS.readFileSync(NodePath.join(SOURCE_ROOT, file), "utf8")))
    .map((file) => NodePath.normalize(file))
    .toSorted();

// Attack (§9.1, §18 E0b): the relay repoints the tunnel at the main port with `Host: 127.0.0.1`
// and no forwarding headers, so every locality test passes. Nothing that issues or accepts a
// session may read the request's address, Host or forwarding headers.
it("no auth code grants a session for being local", () => {
  const locality =
    /requestProvenance|isDirectLocalRequest|hasDirectLocalHost|isLoopbackHost|remoteAddress|cf-connecting-ip|x-forwarded|peerKindOf/;
  // utils.ts reads the peer address only to show it in the client list (§9.2 row 8);
  // http.ts uses httpRequestProvenance only to deny relayed access:write pairing links.
  expect(using(locality, "auth")).toEqual(["auth/http.ts", "auth/utils.ts"]);
  const utils = NodeFS.readFileSync(NodePath.join(SOURCE_ROOT, "auth/utils.ts"), "utf8");
  expect(utils.match(/remoteAddress/g)).toHaveLength(4);
  expect(utils).toMatch(/return normalizeIpAddress\(candidate\.socket\?\.remoteAddress/);
  const authHttp = NodeFS.readFileSync(NodePath.join(SOURCE_ROOT, "auth/http.ts"), "utf8");
  expect(authHttp.match(/requestProvenance/g)).toHaveLength(1);
  expect(authHttp.match(/httpRequestProvenance\(/g)).toHaveLength(1);
  expect(authHttp).not.toMatch(
    /isDirectLocalRequest|hasDirectLocalHost|isLoopbackHost|remoteAddress|cf-connecting-ip|x-forwarded|peerKindOf/,
  );
  expect(authHttp).toMatch(
    /if \(delegatedScopes\.includes\(AuthAccessWriteScope\)\)[\s\S]*httpRequestProvenance\(request\)/,
  );
});

// §9.2: locality is at most an extra condition. Each remaining direct-local check also needs a
// credential (row 1 a ticket, row 3 the desktop subject) or yields to one under require
// (row 2 answers 404, row 4 needs OwnerSession). A new caller must be classified in §9.2 before it lands.
it("pins the direct-local checks to §9.2's rows", () => {
  expect(using(/isDirectLocalRequest\(/)).toEqual([
    // Row 4 only while require is off (ruling 4 of review 1); OwnerSession under require.
    "cloud/CloudLink.ts",
    // Relayed MCP command servers require the session's bearer token and a direct loopback caller.
    "mcp/CommandRelay.ts",
    "orchestration-v2/TerminalHandoffService.ts",
    "orchestration-v2/WorkingThreadsHttp.ts",
    "secrets/ApiKeyHttp.ts",
    // Per-launch private MCP streams and approved model requests also require a scoped handle.
    "secrets/ToolGate.ts",
  ]);
  expect(using(/hasDirectLocalHost\(/)).toEqual(["httpSecurity.ts"]);
});

const incomingRequest = (url: string, headers: Record<string, string>) =>
  HttpServerRequest.fromWeb(new Request("http://remote.example:3774/", { headers })).modify({
    url,
    remoteAddress: Option.some("127.0.0.1"),
  });

it.each([
  "//localhost/api/auth/session",
  "http://localhost/api/auth/session",
  "http://127.0.0.1:3774/api/auth/session",
  "//[::1]/api/auth/session",
])(
  "does not let request target %s spoof loopback Host or downgrade cookie Secure",
  (requestUrl) => {
    const req = incomingRequest(requestUrl, { host: "remote.example:3774" });
    const provenance = httpRequestProvenance(req);
    expect(provenance.hostLocal).toBe(false);
    expect(provenance.localhostHost).toBe(false);
    expect(isDirectLocalRequest(provenance)).toBe(false);
    expect(hasDirectLocalHost(provenance)).toBe(false);
    expect(sessionCookieOptions(req).secure).toBe(true);
  },
);

it("does not let http:// request target downgrade https:// transport protocol", () => {
  const req = incomingRequest("http://localhost:3774/cookie", {
    host: "localhost:3774",
    "x-forwarded-proto": "https",
  });
  const provenance = httpRequestProvenance(req);
  expect(provenance.protocol).toBe("https:");
  expect(sessionCookieOptions(req).secure).toBe(true);
});

it("recognizes all IPv4 and IPv6 loopback representations and rejects non-loopback addresses", () => {
  for (const addr of [
    "127.0.0.1",
    "127.0.0.2",
    "127.0.1.1",
    "127.255.255.254",
    "::1",
    "[::1]",
    "::1%lo0",
    "0:0:0:0:0:0:0:1",
    "0000:0000:0000:0000:0000:0000:0000:0001",
    "::ffff:127.0.0.1",
    "::FFFF:127.0.0.2",
    "0:0:0:0:0:ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:7fff:fffe",
    " 127.0.0.1 ",
  ]) {
    expect(isLoopbackIpAddress(addr), addr).toBe(true);
  }
  for (const addr of [
    "",
    "0.0.0.0",
    "::",
    "100.64.0.2",
    "192.168.1.50",
    "203.0.113.1",
    "::ffff:100.64.0.2",
    "::ffff:7e00:1",
    "fe80::1",
    "127.0.0.256",
    "127.00.0.1",
    ":::1",
    "::1::1",
  ]) {
    expect(isLoopbackIpAddress(addr), addr).toBe(false);
  }
});

it.each([
  "via",
  "cdn-loop",
  "true-client-ip",
  "cf-visitor",
  "cf-ipcountry",
  "cf-worker",
  "x-forwarded-port",
  "x-forwarded-server",
  "x-t3-relay-delivery",
  "x-t3-relay-delivery-id",
  "tailscale-user-login",
  "x-envoy-external-address",
  "X-Forwarded-For",
  "CF-Ray",
  "Via",
  "X-T3-Relay-Delivery",
])("treats %s (including mixed case and empty values) as proxied", (header) => {
  for (const value of ["relay-hop", ""]) {
    const provenance = requestProvenance({ ...local, headers: { [header]: value } });
    expect(provenance.proxied).toBe(true);
    expect(isDirectLocalRequest(provenance)).toBe(false);
    expect(isDirectOwnerRoute(provenance)).toBe(false);
  }
});

it("rejects obfuscated IPv4 and multi-value Host headers and preserves multi-hop HTTPS protocol", () => {
  for (const host of [
    "2130706433",
    "0x7f000001",
    "127.1",
    "0177.0.0.1",
    "localhost:3774, evil.example",
  ]) {
    const req = incomingRequest("/api/auth/session", { host });
    const provenance = httpRequestProvenance(req);
    expect(provenance.hostLocal, host).toBe(false);
    expect(provenance.hasHost, host).toBe(false);
    expect(isDirectLocalRequest(provenance), host).toBe(false);
    expect(isDirectOwnerRoute(provenance), host).toBe(false);
  }

  expect(requestProvenance({ ...local, hostname: ".localhost" }).localhostHost).toBe(false);
  expect(requestProvenance({ ...local, hostname: "App.LOCALHOST" }).localhostHost).toBe(true);

  const multiHop = incomingRequest("/api/auth/session", {
    host: "remote.example",
    "x-forwarded-proto": "https, http",
  });
  expect(httpRequestProvenance(multiHop).protocol).toBe("https:");
  expect(sessionCookieOptions(multiHop).secure).toBe(true);

  const rfcForwarded = incomingRequest("/api/auth/session", {
    host: "remote.example",
    forwarded: "for=203.0.113.10;proto=https;host=remote.example",
  });
  expect(httpRequestProvenance(rfcForwarded).protocol).toBe("https:");
  expect(sessionCookieOptions(rfcForwarded).secure).toBe(true);
});

it("enforces direct-owner proofs across loopback, direct phone, proxy, relay, and untrusted sessions", () => {
  const desktop = {
    subject: "desktop-bootstrap",
    method: "bearer-access-token" as const,
    desktopBootstrap: true as const,
    scopes: AuthAdministrativeScopes,
  };
  const ownerPaired = {
    subject: "one-time-token",
    method: "bearer-access-token" as const,
    scopes: AuthAdministrativeScopes,
  };
  const ownerPhone = {
    subject: "cloud-connect",
    method: "dpop-access-token" as const,
    proofKeyThumbprint: "synthetic-phone-jkt",
    scopes: AuthOwnerConnectScopes,
  };

  const directLoopback = requestProvenance({
    remoteAddress: "127.0.0.1",
    hostname: "localhost",
    headers: {},
  });
  const directTailscale = requestProvenance({
    remoteAddress: "100.64.0.2",
    hostname: "mac.tailnet.invalid",
    headers: {},
  });

  // Legitimate direct owner connections
  expect(isDirectOwnerProof(desktop, directLoopback)).toBe(true);
  expect(isDirectOwnerProof(ownerPaired, directLoopback)).toBe(true);
  expect(isDirectOwnerProof(ownerPaired, directTailscale)).toBe(true);
  // A T3 Connect phone is never direct from the route: the relay mints its sessions and
  // can reach this server through another of the owner's machines.
  expect(isDirectOwnerProof(ownerPhone, directTailscale)).toBe(false);

  // T3 Connect phone arriving on loopback (e.g., tunnel repointed with Host: 127.0.0.1 and stripped headers)
  expect(isDirectOwnerProof(ownerPhone, directLoopback)).toBe(false);
  // Desktop bootstrap cannot be used over a non-loopback peer
  expect(isDirectOwnerProof(desktop, directTailscale)).toBe(false);

  // Alternate loopback addresses with non-local Host (relay without forwarding headers)
  for (const addr of ["127.0.0.1", "127.0.0.2", "::ffff:7f00:1", "0:0:0:0:0:0:0:1"]) {
    const relayRoute = requestProvenance({
      remoteAddress: addr,
      hostname: "tunnel.t3.invalid",
      headers: {},
    });
    expect(relayRoute.socketLocal, addr).toBe(true);
    expect(isDirectOwnerRoute(relayRoute), addr).toBe(false);
    for (const session of [desktop, ownerPaired, ownerPhone]) {
      expect(isDirectOwnerProof(session, relayRoute)).toBe(false);
    }
  }

  // Remote peer spoofing Host: localhost, missing remoteAddress, or missing Host
  for (const badRoute of [
    requestProvenance({ remoteAddress: "203.0.113.1", hostname: "localhost", headers: {} }),
    requestProvenance({ remoteAddress: undefined, hostname: "mac.tailnet.invalid", headers: {} }),
    requestProvenance({ remoteAddress: "100.64.0.2", hostname: undefined, headers: {} }),
    requestProvenance({
      remoteAddress: "100.64.0.2",
      hostname: "mac.tailnet.invalid",
      headers: { "X-T3-Relay-Delivery": "delivery-1" },
    }),
  ]) {
    expect(isDirectOwnerRoute(badRoute)).toBe(false);
    for (const session of [desktop, ownerPaired, ownerPhone]) {
      expect(isDirectOwnerProof(session, badRoute)).toBe(false);
    }
  }

  // Untrusted identities never gain owner access even on clean direct routes
  for (const untrusted of [
    { ...ownerPaired, subject: "guest:share-1" },
    { ...ownerPaired, subject: "mcp-client" },
    { ...ownerPaired, subject: "cli-issued-session" },
    { ...ownerPaired, subject: "administrative-bootstrap" },
    { ...ownerPaired, subject: "reusable-dev-token" },
    { ...ownerPaired, subject: "remote-controller" },
    { ...ownerPaired, subject: "link-peer" },
    { ...ownerPaired, scopes: AuthStandardClientScopes },
    { ...ownerPhone, method: "bearer-access-token" as const },
    { ...ownerPhone, proofKeyThumbprint: "   " },
    { ...ownerPhone, scopes: AuthStandardClientScopes },
  ]) {
    expect(isDirectOwnerProof(untrusted, directLoopback)).toBe(false);
    expect(isDirectOwnerProof(untrusted, directTailscale)).toBe(false);
  }
});

it("a cloud-connect phone is never direct from this machine's own address", () => {
  const ownerPhone = {
    subject: "cloud-connect",
    method: "dpop-access-token" as const,
    proofKeyThumbprint: "synthetic-phone-jkt",
    scopes: AuthOwnerConnectScopes,
  };
  const ownerPaired = {
    subject: "one-time-token",
    method: "bearer-access-token" as const,
    scopes: AuthAdministrativeScopes,
  };
  setThisMachinesAddressesForTest(["192.168.50.201", "100.90.80.70", "fd7a::1"]);
  try {
    for (const self of ["192.168.50.201", "::ffff:192.168.50.201", "100.90.80.70", "fd7a::1"]) {
      // A tunnel on this machine repointed at its own LAN or tailnet address.
      const route = requestProvenance({
        remoteAddress: self,
        hostname: "remote.invalid",
        headers: {},
      });
      expect(route.socketSelf, self).toBe(true);
      expect(isDirectOwnerProof(ownerPhone, route), self).toBe(false);
      expect(isDirectOwnerProof(ownerPaired, route), self).toBe(false);
    }
    const phone = requestProvenance({
      remoteAddress: "100.90.80.72",
      hostname: "remote.invalid",
      headers: {},
    });
    expect(phone.socketSelf).toBe(false);
    expect(isDirectOwnerProof(ownerPaired, phone)).toBe(true);
    expect(isDirectOwnerProof(ownerPhone, phone)).toBe(false);
  } finally {
    setThisMachinesAddressesForTest(undefined);
  }
});

it("a phone gets owner rights only with the Mac's code, and only inside the encrypted socket", () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeFS.realpathSync("/tmp"), "trusted-keys-"));
  const file = NodePath.join(directory, "trusted-owner-keys.json");
  try {
    loadTrustedOwnerKeys(file);
    const phone = {
      sessionId: AuthSessionId.make("session-phone"),
      subject: "cloud-connect",
      method: "dpop-access-token" as const,
      proofKeyThumbprint: "phone-key-thumbprint-0000000000000000000000",
      scopes: AuthOwnerConnectScopes,
    } as const;
    const relayKey = "relay-minted-key-thumbprint-000000000000000";
    const relay = requestProvenance({
      remoteAddress: "127.0.0.1",
      hostname: "tunnel.t3.invalid",
      headers: { "x-t3-relay-route": "r" },
    });
    const encrypted = { encrypted: true } as const;
    expect(isDirectOwnerProof(phone, relay, encrypted)).toBe(false);

    // No code, or a wrong one: nothing changes.
    expect(claimOwnerPhonePairing(phone.proofKeyThumbprint, "x")).toBe("no-code");
    const { code } = startOwnerPhonePairing();
    expect(code).toMatch(/^(?:[0-9A-HJKMNP-TV-Z]{4}-){3}[0-9A-HJKMNP-TV-Z]{4}$/u);
    expect(currentOwnerPhonePairing()?.code).toBe(code);
    expect(claimOwnerPhonePairing(phone.proofKeyThumbprint, "not-the-proof")).toBe("wrong-code");
    // The relay reads the phone's proof on the way: bound to the phone's key, useless for its own.
    const phoneProof = ownerPhonePairingProof(code, phone.proofKeyThumbprint);
    expect(claimOwnerPhonePairing(relayKey, phoneProof)).toBe("wrong-code");
    expect(isTrustedOwnerKey(relayKey)).toBe(false);

    // Typed loosely on the phone, the same proof comes out.
    expect(
      ownerPhonePairingProof(code.toLowerCase().replaceAll("-", " "), phone.proofKeyThumbprint),
    ).toBe(phoneProof);
    expect(claimOwnerPhonePairing(phone.proofKeyThumbprint, phoneProof)).toBe("trusted");
    // One code adds one phone.
    expect(currentOwnerPhonePairing()).toBeUndefined();
    expect(claimOwnerPhonePairing(relayKey, ownerPhonePairingProof(code, relayKey))).toBe(
      "no-code",
    );

    // Added: owner inside the encrypted socket on any route, never on plaintext.
    expect(isDirectOwnerProof(phone, relay, encrypted)).toBe(true);
    expect(isDirectOwnerProof(phone, relay)).toBe(false);
    for (const other of [
      { ...phone, method: "bearer-access-token" as const },
      { ...phone, scopes: AuthStandardClientScopes },
      { ...phone, subject: "link-peer" },
      { ...phone, proofKeyThumbprint: relayKey },
    ]) {
      expect(isDirectOwnerProof(other, relay, encrypted)).toBe(false);
    }

    // Its sessions are known, so removing it can end them.
    noteOwnerPhone(phone);
    noteOwnerPhone({ ...phone, sessionId: AuthSessionId.make("session-phone-2") });
    noteOwnerPhone({
      ...phone,
      scopes: AuthStandardClientScopes,
      sessionId: AuthSessionId.make("x"),
    });
    expect(ownerKeySessions(phone.proofKeyThumbprint)).toEqual([
      "session-phone",
      "session-phone-2",
    ]);

    // Saved privately, read back after a restart.
    expect(NodeFS.statSync(file).mode & 0o777).toBe(0o600);
    resetTrustedOwnerKeysForTest();
    loadTrustedOwnerKeys(file);
    expect(isDirectOwnerProof(phone, relay, encrypted)).toBe(true);
    expect(listOwnerKeys().map(({ thumbprint }) => thumbprint)).toEqual([phone.proofKeyThumbprint]);
    // Its sessions are saved too, so revoking one in Connections still finds the phone.
    expect(ownerKeySessions(phone.proofKeyThumbprint)).toEqual([
      "session-phone",
      "session-phone-2",
    ]);
    expect(ownerKeyForSession("session-phone-2")).toBe(phone.proofKeyThumbprint);
    expect(ownerKeyForSession("x")).toBeUndefined();
    // A 64-bit name, so a relay can't make a key that lists the same.
    expect(listOwnerKeys()[0]?.label).toMatch(/^Phone (?:[0-9A-F]{4}-){3}[0-9A-F]{4}$/u);

    // A link left at the temporary path is replaced, never followed.
    const elsewhere = NodePath.join(directory, "elsewhere");
    NodeFS.writeFileSync(elsewhere, "untouched", { mode: 0o644 });
    NodeFS.symlinkSync(elsewhere, `${file}.${process.pid}.tmp`);
    noteOwnerPhone({ ...phone, sessionId: AuthSessionId.make("session-phone-3") });
    expect(NodeFS.readFileSync(elsewhere, "utf8")).toBe("untouched");
    expect(NodeFS.lstatSync(file).isSymbolicLink()).toBe(false);
    expect(NodeFS.statSync(file).mode & 0o777).toBe(0o600);
    expect(ownerKeyForSession("session-phone-3")).toBe(phone.proofKeyThumbprint);

    // Five wrong tries end a code.
    const second = startOwnerPhonePairing();
    for (let index = 0; index < 5; index++)
      expect(claimOwnerPhonePairing(relayKey, `guess-${index}`)).toBe("wrong-code");
    expect(claimOwnerPhonePairing(relayKey, ownerPhonePairingProof(second.code, relayKey))).toBe(
      "no-code",
    );

    // Removing it, or deleting the file, revokes it.
    expect(removeOwnerKey(phone.proofKeyThumbprint)).toBe(true);
    expect(isDirectOwnerProof(phone, relay, encrypted)).toBe(false);
    const third = startOwnerPhonePairing();
    expect(
      claimOwnerPhonePairing(
        phone.proofKeyThumbprint,
        ownerPhonePairingProof(third.code, phone.proofKeyThumbprint),
      ),
    ).toBe("trusted");
    NodeFS.rmSync(file);
    expect(listOwnerKeys()).toEqual([]);
    expect(isTrustedOwnerKey(phone.proofKeyThumbprint)).toBe(false);
  } finally {
    resetTrustedOwnerKeysForTest();
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

it.live("an owner phone's live connections end when its key stops being trusted", () =>
  Effect.gen(function* () {
    const directory = NodeFS.mkdtempSync(
      NodePath.join(NodeFS.realpathSync("/tmp"), "trusted-keys-"),
    );
    const file = NodePath.join(directory, "trusted-owner-keys.json");
    try {
      loadTrustedOwnerKeys(file);
      const key = "phone-key-thumbprint-1111111111111111111111";
      const add = () => {
        const { code } = startOwnerPhonePairing();
        expect(claimOwnerPhonePairing(key, ownerPhonePairingProof(code, key))).toBe("trusted");
      };
      add();
      // Removed in Settings, or revoked in Connections.
      const removed = yield* ownerKeyRemoved(key).pipe(Effect.forkChild);
      yield* Effect.sleep("20 millis");
      expect(removeOwnerKey(key)).toBe(true);
      expect(
        yield* Fiber.join(removed).pipe(Effect.timeout("30 seconds"), Effect.exit),
      ).toMatchObject({ _tag: "Success" });

      // The file deleted by hand: the next check ends them too, and a phone session noted
      // right after never writes the old list back.
      add();
      const deleted = yield* ownerKeyRemoved(key).pipe(Effect.forkChild);
      yield* Effect.sleep("20 millis");
      NodeFS.rmSync(file);
      noteOwnerPhoneSession(key, "session-after-delete");
      expect(NodeFS.existsSync(file)).toBe(false);
      expect(isTrustedOwnerKey(key)).toBe(false);
      expect(
        yield* Fiber.join(deleted).pipe(Effect.timeout("30 seconds"), Effect.exit),
      ).toMatchObject({ _tag: "Success" });

      // Removed before anyone waited: it resolves at once.
      yield* ownerKeyRemoved(key).pipe(Effect.timeout("30 seconds"));
    } finally {
      resetTrustedOwnerKeysForTest();
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  }),
);
