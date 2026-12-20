import {
  AuthAccessWriteScope,
  AuthAdministrativeScopes,
  AuthOwnerConnectScopes,
  AuthSettingsWriteScope,
  AuthSharingWriteScope,
  AuthStandardClientScopes,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { isOwnerSession } from "./ownerAccess.ts";

describe("isOwnerSession", () => {
  it("allows desktop bootstrap, owner-paired access:write grants, and proof-bound cloud-connect phones", () => {
    expect(
      isOwnerSession({
        subject: "desktop-bootstrap",
        method: "bearer-access-token",
        desktopBootstrap: true,
        scopes: AuthAdministrativeScopes,
      }),
    ).toBe(true);

    expect(
      isOwnerSession({
        subject: "one-time-token",
        method: "bearer-access-token",
        scopes: [AuthSettingsWriteScope, AuthAccessWriteScope],
      }),
    ).toBe(true);

    expect(
      isOwnerSession({
        subject: "cloud-connect",
        method: "dpop-access-token",
        proofKeyThumbprint: "synthetic-owner-phone-thumbprint",
        scopes: AuthOwnerConnectScopes,
      }),
    ).toBe(true);
  });

  it("rejects untrusted identities, missing scopes, and unbound or whitespace proof keys", () => {
    for (const session of [
      // Restricted subjects are refused even if desktopBootstrap were somehow set
      {
        subject: "guest:synthetic",
        method: "bearer-access-token" as const,
        desktopBootstrap: true as const,
        scopes: AuthAdministrativeScopes,
      },
      {
        subject: "mcp-client",
        method: "bearer-access-token" as const,
        desktopBootstrap: true as const,
        scopes: AuthAdministrativeScopes,
      },
      // Non-owner administrative subjects
      {
        subject: "cli-issued-session",
        method: "bearer-access-token" as const,
        scopes: AuthAdministrativeScopes,
      },
      {
        subject: "administrative-bootstrap",
        method: "browser-session-cookie" as const,
        scopes: AuthAdministrativeScopes,
      },
      {
        subject: "reusable-dev-token",
        method: "browser-session-cookie" as const,
        scopes: AuthAdministrativeScopes,
      },
      {
        subject: "reusable-dev-token-child",
        method: "bearer-access-token" as const,
        scopes: AuthAdministrativeScopes,
      },
      {
        subject: "workstation-controller",
        method: "bearer-access-token" as const,
        scopes: AuthAdministrativeScopes,
      },
      {
        subject: "link-peer",
        method: "bearer-access-token" as const,
        scopes: AuthAdministrativeScopes,
      },
      // Pairing without access:write or without settings:write
      {
        subject: "one-time-token",
        method: "bearer-access-token" as const,
        scopes: AuthStandardClientScopes,
      },
      {
        subject: "one-time-token",
        method: "bearer-access-token" as const,
        scopes: [AuthAccessWriteScope],
      },
      // cloud-connect without DPoP, without sharing:write, or with blank/whitespace proof key
      {
        subject: "cloud-connect",
        method: "bearer-access-token" as const,
        proofKeyThumbprint: "synthetic-owner-phone-thumbprint",
        scopes: AuthOwnerConnectScopes,
      },
      {
        subject: "cloud-connect",
        method: "browser-session-cookie" as const,
        proofKeyThumbprint: "synthetic-owner-phone-thumbprint",
        scopes: AuthOwnerConnectScopes,
      },
      {
        subject: "cloud-connect",
        method: "dpop-access-token" as const,
        scopes: AuthOwnerConnectScopes,
      },
      {
        subject: "cloud-connect",
        method: "dpop-access-token" as const,
        proofKeyThumbprint: "",
        scopes: AuthOwnerConnectScopes,
      },
      {
        subject: "cloud-connect",
        method: "dpop-access-token" as const,
        proofKeyThumbprint: "   ",
        scopes: AuthOwnerConnectScopes,
      },
      {
        subject: "cloud-connect",
        method: "dpop-access-token" as const,
        proofKeyThumbprint: "synthetic-owner-phone-thumbprint",
        scopes: AuthStandardClientScopes,
      },
      {
        subject: "cloud-connect",
        method: "dpop-access-token" as const,
        proofKeyThumbprint: "synthetic-owner-phone-thumbprint",
        scopes: [AuthSharingWriteScope],
      },
    ]) {
      expect(isOwnerSession(session), JSON.stringify(session)).toBe(false);
    }
  });
});
