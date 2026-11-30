// @effect-diagnostics nodeBuiltinImport:off -- scans the server's own sources.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";
import {
  hasDirectLocalHost,
  isDirectLocalRequest,
  requestProvenance,
} from "./requestProvenance.ts";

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
  // utils.ts reads the peer address only to show it in the client list (§9.2 row 8).
  expect(using(locality, "auth")).toEqual(["auth/utils.ts"]);
  const utils = NodeFS.readFileSync(NodePath.join(SOURCE_ROOT, "auth/utils.ts"), "utf8");
  expect(utils.match(/remoteAddress/g)).toHaveLength(4);
  expect(utils).toMatch(/return normalizeIpAddress\(candidate\.socket\?\.remoteAddress/);
});

// §9.2: locality is at most an extra condition. Each remaining direct-local check also needs a
// credential (row 1 a ticket, row 3 the desktop subject) or yields to one under require
// (row 2 answers 404, row 4 needs OwnerSession). A new caller must be classified in §9.2 before it lands.
it("pins the direct-local checks to §9.2's rows", () => {
  expect(using(/isDirectLocalRequest\(/)).toEqual([
    // Row 4 only while require is off (ruling 4 of review 1); OwnerSession under require.
    "cloud/CloudLink.ts",
    "orchestration-v2/TerminalHandoffService.ts",
    "orchestration-v2/WorkingThreadsHttp.ts",
    "secrets/ApiKeyHttp.ts",
  ]);
  expect(using(/hasDirectLocalHost\(/)).toEqual(["httpSecurity.ts"]);
});
