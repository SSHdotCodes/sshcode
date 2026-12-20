import {
  AuthAdministrativeScopes,
  AuthOwnerConnectScopes,
  AuthStandardClientScopes,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { requestProvenance } from "../requestProvenance.ts";
import { canManageApiKeys } from "./ApiKeyAccess.ts";

const desktop = {
  subject: "desktop",
  method: "bearer-access-token",
  desktopBootstrap: true,
  scopes: AuthAdministrativeScopes,
} as const;
const paired = {
  subject: "one-time-token",
  method: "bearer-access-token",
  scopes: AuthAdministrativeScopes,
} as const;
const phone = {
  subject: "cloud-connect",
  method: "dpop-access-token",
  proofKeyThumbprint: "test-device",
  scopes: AuthOwnerConnectScopes,
} as const;
const loopback = requestProvenance({
  remoteAddress: "127.0.0.1",
  hostname: "localhost",
  headers: {},
});
const direct = requestProvenance({
  remoteAddress: "100.64.0.2",
  hostname: "desktop.example",
  headers: {},
});
describe("private key access", () => {
  it("allows the local desktop and its owner pairing; a T3 Connect phone never by route", () => {
    expect(canManageApiKeys(desktop, loopback)).toBe(true);
    expect(canManageApiKeys(paired, loopback)).toBe(true);
    expect(canManageApiKeys(paired, direct)).toBe(true);
    // The relay mints phone sessions and can reach this server through another of the
    // owner's machines; a phone needs a key the owner added, inside the encrypted socket.
    expect(canManageApiKeys(phone, direct)).toBe(false);
  });
  it("refuses a desktop bootstrap session over a non-local socket", () => {
    expect(canManageApiKeys(desktop, direct)).toBe(false);
  });
  it("rejects missing or inconsistent endpoints and loopback cloud transport", () => {
    for (const owner of [desktop, paired, phone]) {
      for (const route of [
        { ...direct, hasHost: false },
        { ...direct, hasRemoteAddress: false },
        { ...direct, hostLocal: true },
        { ...loopback, hostLocal: false },
      ]) {
        expect(canManageApiKeys(owner, route)).toBe(false);
      }
    }
    expect(canManageApiKeys(phone, loopback)).toBe(false);
  });
  it("refuses a forwarded owner handshake, including a local relay socket", () => {
    for (const session of [desktop, paired, phone]) {
      for (const header of [
        "forwarded",
        "cf-connecting-ip",
        "x-forwarded-for",
        "x-forwarded-proto",
        "cf-ray",
      ]) {
        const via = requestProvenance({
          hostname: "localhost",
          remoteAddress: "127.0.0.1",
          headers: { [header]: "proxy" },
        });
        expect(canManageApiKeys(session, via)).toBe(false);
      }
      expect(canManageApiKeys(session, { ...loopback, hostLocal: false })).toBe(false);
    }
  });
  it("refuses guests, ordinary paired clients, controller and link sessions", () => {
    for (const subject of [
      "guest:example",
      "link-peer",
      "remote-controller",
      "mcp-client",
      "cli-issued-session",
    ]) {
      expect(canManageApiKeys({ ...paired, subject }, loopback)).toBe(false);
    }
    expect(canManageApiKeys({ ...paired, scopes: AuthStandardClientScopes }, direct)).toBe(false);
    expect(canManageApiKeys({ ...phone, scopes: AuthStandardClientScopes }, direct)).toBe(false);
    expect(canManageApiKeys({ ...phone, proofKeyThumbprint: "" }, direct)).toBe(false);
    expect(canManageApiKeys({ ...desktop, scopes: [] }, loopback)).toBe(false);
  });
});
