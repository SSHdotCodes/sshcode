import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import * as Option from "effect/Option";

import {
  BearerConnectionProfile,
  type ConnectionCatalogEntry,
  type ConnectionRoute,
} from "./catalog.ts";
import { gitHubRoutingConnectionKey } from "./githubRoutingPermissions.ts";
import { BearerConnectionTarget, RelayConnectionTarget } from "./model.ts";
import {
  addressAuthenticatesByTlsDnsName,
  addressKeepsItsHost,
  connectionRouteId,
  connectionRouteKind,
  connectionRouteLabel,
  credentialConnectionId,
  insertRoute,
  entryWithRoutes,
  isLearned,
  mergeLearnedRoutes,
  removedWithRelay,
  routeHttpBaseUrl,
  routeAuthenticatesByTlsDnsName,
  routeKeepsItsHost,
  routesAfterRemoving,
  sessionTrusted,
  connectionRoutes as connectionRoutesOf,
  upsertRoute,
} from "./routes.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");

function direct(id: string, httpBaseUrl: string): ConnectionRoute {
  return {
    target: new BearerConnectionTarget({
      environmentId: ENVIRONMENT_ID,
      label: "Desk",
      connectionId: id,
    }),
    profile: Option.some(
      new BearerConnectionProfile({
        connectionId: id,
        environmentId: ENVIRONMENT_ID,
        label: "Desk",
        httpBaseUrl,
        wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
      }),
    ),
  };
}

const RELAY: ConnectionRoute = {
  target: new RelayConnectionTarget({ environmentId: ENVIRONMENT_ID, label: "Desk" }),
  profile: Option.none(),
};
const LAN = direct("lan", "http://192.168.1.10:3773/");
const TAILNET = direct("tailnet", "https://desk.tail1234.ts.net/");
const PUBLIC = direct("public", "https://desk.example.com/");

describe("connection routes", () => {
  it("classifies direct routes by address", () => {
    expect(connectionRouteKind(LAN)).toBe("lan");
    // Tailscale, Cloudflare WARP and Mesh, and other VPNs share 100.64.0.0/10.
    expect(connectionRouteKind(direct("ip", "http://100.101.102.103:3773/"))).toBe("vpn");
    expect(connectionRouteLabel(direct("mesh", "http://100.96.0.1:3773/"))).toBe("VPN");
    expect(connectionRouteKind(TAILNET)).toBe("tailnet");
    expect(connectionRouteKind(PUBLIC)).toBe("public");
    expect(connectionRouteKind(direct("lo", "http://127.0.0.1:3773/"))).toBe("loopback");
    expect(connectionRouteKind(direct("ts6", "http://[fd7a:115c:a1e0::1]:3773/"))).toBe("tailnet");
    expect(connectionRouteLabel(TAILNET)).toBe("Tailscale");
    expect(connectionRouteLabel(RELAY)).toBe("T3 Connect");
  });

  it("places a new route after faster kinds and ahead of T3 Connect", () => {
    expect(insertRoute([RELAY], LAN)).toEqual([LAN, RELAY]);
    expect(insertRoute([LAN, RELAY], TAILNET)).toEqual([LAN, TAILNET, RELAY]);
    expect(insertRoute([TAILNET], LAN)).toEqual([LAN, TAILNET]);
    expect(insertRoute([LAN, TAILNET], RELAY)).toEqual([LAN, TAILNET, RELAY]);
  });

  it("puts a newly paired route ahead of saved routes of the same kind", () => {
    const pasted = direct("lan-2", "http://192.168.1.11:3773/");
    expect(upsertRoute([LAN, TAILNET], pasted)).toEqual([pasted, LAN, TAILNET]);
  });

  it("keeps a newly paired route behind a different kind of the same rank", () => {
    const vpn = direct("vpn", "http://100.101.102.103:3773/");
    const pasted = direct("ts-2", "http://[fd7a:115c:a1e0::2]:3773/");
    expect(upsertRoute([vpn, TAILNET], pasted)).toEqual([vpn, pasted, TAILNET]);
  });

  it("keeps a user's order when a saved route is replaced", () => {
    // The user preferred T3 Connect over the LAN; re-pairing the LAN keeps that.
    const repaired = direct("lan", "http://192.168.1.11:3773/");
    expect(upsertRoute([RELAY, LAN], repaired)).toEqual([RELAY, repaired]);
  });
});

describe("learned routes", () => {
  const relayOnly: ConnectionCatalogEntry = {
    target: RELAY.target,
    profile: RELAY.profile,
    enabled: true,
  };
  const ids = (routes: ReadonlyArray<ConnectionRoute> | null) =>
    routes?.map((route) => connectionRouteId(route.target)) ?? null;
  const profileOf = (route: ConnectionRoute) => Option.getOrThrow(route.profile);

  it("learns a LAN address over T3 Connect, ahead of it, using the T3 Connect credential", () => {
    const routes = mergeLearnedRoutes({
      entry: relayOnly,
      activeRoute: RELAY,
      reported: [{ httpBaseUrl: "http://192.168.1.10:3773/" }],
      allowInsecure: true,
    });
    expect(ids(routes)).toEqual([`learned:${ENVIRONMENT_ID}:http://192.168.1.10:3773`, "relay"]);
    expect(profileOf(routes![0]!)).toMatchObject({
      learned: true,
      authorization: "t3-connect",
      wsBaseUrl: "ws://192.168.1.10:3773/",
    });
  });

  it("records that a route was learned on a trusted session, also on one an older build saved", () => {
    const routes = mergeLearnedRoutes({
      entry: relayOnly,
      activeRoute: RELAY,
      reported: [{ httpBaseUrl: "http://192.168.1.10:3773/" }],
      allowInsecure: true,
    })!;
    expect(profileOf(routes[0]!)).toMatchObject({ learnedOn: "trusted-session" });
    // The same address saved by an older build, with no recorded origin.
    const legacyProfile = profileOf(routes[0]!) as BearerConnectionProfile;
    const { learnedOn: _dropped, ...rest } = legacyProfile;
    const legacy = entryWithRoutes(relayOnly, [
      { target: routes[0]!.target, profile: Option.some(new BearerConnectionProfile(rest)) },
      RELAY,
    ]);
    expect(sessionTrusted({ target: routes[0]!.target }, connectionRoutesOf(legacy)[0])).toBe(
      false,
    );
    expect(
      sessionTrusted({ target: routes[0]!.target, e2e: true }, connectionRoutesOf(legacy)[0]),
    ).toBe(true);
    // A trusted session reporting it again vouches for it.
    const refreshed = mergeLearnedRoutes({
      entry: legacy,
      activeRoute: RELAY,
      reported: [{ httpBaseUrl: "http://192.168.1.10:3773/" }],
      allowInsecure: true,
    })!;
    expect(profileOf(refreshed[0]!)).toMatchObject({ learnedOn: "trusted-session" });
    expect(sessionTrusted({ target: refreshed[0]!.target }, refreshed[0])).toBe(true);
    expect(sessionTrusted({ target: RELAY.target }, RELAY)).toBe(false);
    expect(sessionTrusted({ target: LAN.target }, LAN)).toBe(true);
  });

  it("replaces a learned LAN address when the server reports a new one", () => {
    const first = mergeLearnedRoutes({
      entry: relayOnly,
      activeRoute: RELAY,
      reported: [{ httpBaseUrl: "http://192.168.1.10:3773/" }],
      allowInsecure: true,
    })!;
    const entry: ConnectionCatalogEntry = {
      ...relayOnly,
      target: first[0]!.target,
      profile: first[0]!.profile,
      alternateRoutes: first.slice(1),
    };
    const moved = mergeLearnedRoutes({
      entry,
      activeRoute: RELAY,
      reported: [{ httpBaseUrl: "http://10.0.0.42:3773/" }],
      allowInsecure: true,
    });
    expect(ids(moved)).toEqual([`learned:${ENVIRONMENT_ID}:http://10.0.0.42:3773`, "relay"]);
  });

  it("keeps a learned route where the user moved it while the server reports it", () => {
    const lan = { httpBaseUrl: "http://192.168.1.10:3773/" };
    const first = mergeLearnedRoutes({
      entry: relayOnly,
      activeRoute: RELAY,
      reported: [lan],
      allowInsecure: true,
    })!;
    // The user prefers T3 Connect over the learned LAN address.
    const reordered = entryWithRoutes(relayOnly, [first[1]!, first[0]!]);
    expect(
      mergeLearnedRoutes({
        entry: reordered,
        activeRoute: RELAY,
        reported: [lan],
        allowInsecure: true,
      }),
    ).toBeNull();
    // A newly reported address is still placed by speed.
    const next = mergeLearnedRoutes({
      entry: reordered,
      activeRoute: RELAY,
      reported: [lan, { httpBaseUrl: "http://100.101.102.103:3773/" }],
      allowInsecure: true,
    });
    expect(ids(next)).toEqual([
      `learned:${ENVIRONMENT_ID}:http://100.101.102.103:3773`,
      "relay",
      `learned:${ENVIRONMENT_ID}:http://192.168.1.10:3773`,
    ]);
  });

  it("learns only addresses a server advertises, whatever kind the config claims", () => {
    // A plain-HTTP LAN session: another host on that LAN can change its config.
    const learned = mergeLearnedRoutes({
      entry: entryWithRoutes(relayOnly, [LAN, RELAY]),
      activeRoute: LAN,
      reported: [
        { kind: "tailnet", httpBaseUrl: "http://203.0.113.9:3773/" },
        { kind: "tailnet", httpBaseUrl: "https://desk.example.com/" },
        { kind: "tailnet", httpBaseUrl: "http://desk.local:3773/" },
        { kind: "tailnet", httpBaseUrl: "http://169.254.1.2:3773/" },
        { kind: "tailnet", httpBaseUrl: "http://[fd00::1]:3773/" },
        { kind: "tailnet", httpBaseUrl: "http://10.0.0.42:3773/" },
        { kind: "tailnet", httpBaseUrl: "http://100.101.102.103:3773/" },
        { kind: "lan", httpBaseUrl: "https://desk.tail1234.ts.net/" },
      ],
      allowInsecure: true,
    })!;
    // A `.ts.net` name is not learned here: Tailscale Funnel can serve one to the internet.
    expect(learned.map(routeHttpBaseUrl)).toEqual([
      "http://192.168.1.10:3773/",
      "http://10.0.0.42:3773/",
      "http://100.101.102.103:3773/",
      null,
    ]);
    // Each is saved as what its address is, not as the claimed kind; a claimed tailnet only
    // labels a shared 100.64.0.0/10 address.
    expect(learned.map(connectionRouteKind)).toEqual(["lan", "lan", "vpn", "relay"]);
    expect(learned.map(connectionRouteLabel)).toEqual(["LAN", "LAN", "Tailscale", "T3 Connect"]);
    expect(profileOf(learned[1]!)).not.toHaveProperty("network");
    for (const route of learned.slice(1, 3)) {
      expect(profileOf(route)).toMatchObject({ learnedOn: "trusted-session" });
    }
  });

  it.each([
    ["http://10.0.0.42:3773/", true],
    ["http://172.16.0.1:3773/", true],
    ["http://192.168.1.11:3773/", true],
    ["http://100.101.102.103:3773/", true],
    ["http://10.0.0.42.:3773/", true],
    ["https://desk.tail1234.ts.net/", true],
    ["https://desk.tail1234.ts.net./", true],
    ["http://0.1.2.3:3773/", false],
    ["http://0.0.0.0:3773/", false],
    ["http://198.18.0.1:3773/", false],
    ["http://198.19.255.1:3773/", false],
    ["http://012.0.0.1:3773/", false],
    ["http://10.0.0.042:3773/", false],
    ["http://10.0.0.42..:3773/", false],
    ["https://desk.tail1234.ts.net../", false],
    ["https://ts.net/", false],
    ["https://.ts.net/", false],
    ["https://-desk.ts.net/", false],
    ["https://desk..ts.net/", false],
    ["http://127.0.0.1:3773/", false],
    ["http://169.254.1.2:3773/", false],
    ["http://203.0.113.9:3773/", false],
  ])("learns %s: %s", (httpBaseUrl, accepted) => {
    const learned = mergeLearnedRoutes({
      entry: relayOnly,
      activeRoute: RELAY,
      reported: [{ httpBaseUrl }],
      allowInsecure: true,
      encrypted: true,
    });
    expect(learned !== null && learned.some(isLearned)).toBe(accepted);
  });

  it("learns a .ts.net name only on a session the LAN cannot change, and records it", () => {
    const tailnetName = { httpBaseUrl: "https://desk.tail1234.ts.net/" };
    const lan = { httpBaseUrl: "http://10.0.0.42:3773/" };
    const httpsRoute = direct("https", "https://desk.example.com/");
    for (const [entry, activeRoute, encrypted] of [
      [relayOnly, RELAY, true],
      [entryWithRoutes(relayOnly, [LAN, RELAY]), LAN, true],
      [entryWithRoutes(relayOnly, [httpsRoute, RELAY]), httpsRoute, false],
    ] as const) {
      const learned = mergeLearnedRoutes({
        entry,
        activeRoute,
        reported: [tailnetName, lan],
        allowInsecure: true,
        encrypted,
      })!;
      const name = learned.find((route) => connectionRouteKind(route) === "tailnet")!;
      expect(profileOf(name)).toMatchObject({ learned: true, learnedOn: "secure-session" });
      // Trusted afterwards even when its own session is not encrypted.
      expect(sessionTrusted({ target: name.target }, name)).toBe(true);
    }
  });

  it("does not trust an unencrypted session on a .ts.net route learned without that record", () => {
    // Learned over a secure session, then re-recorded as if a plain session had taught it.
    const learned = mergeLearnedRoutes({
      entry: relayOnly,
      activeRoute: RELAY,
      reported: [{ httpBaseUrl: "https://desk.tail1234.ts.net/" }],
      allowInsecure: true,
      encrypted: true,
    })!;
    const recorded = profileOf(learned[0]!) as BearerConnectionProfile;
    const withRecord = (learnedOn?: "trusted-session"): ConnectionRoute => {
      const { learnedOn: _dropped, ...rest } = recorded;
      return {
        target: learned[0]!.target,
        profile: Option.some(
          new BearerConnectionProfile({
            ...rest,
            ...(learnedOn === undefined ? {} : { learnedOn }),
          }),
        ),
      };
    };
    for (const route of [withRecord("trusted-session"), withRecord()]) {
      expect(sessionTrusted({ target: route.target }, route)).toBe(false);
      expect(sessionTrusted({ target: route.target, e2e: true }, route)).toBe(true);
    }
    // A route the user added that uses the T3 Connect credential on a `.ts.net` name.
    const added = direct("added", "https://desk.tail1234.ts.net/");
    const addedWithConnect: ConnectionRoute = {
      target: added.target,
      profile: Option.some(
        new BearerConnectionProfile({
          ...(profileOf(added) as BearerConnectionProfile),
          authorization: "t3-connect",
        }),
      ),
    };
    expect(sessionTrusted({ target: added.target }, addedWithConnect)).toBe(false);
    // The user's own `.ts.net` route stays trusted.
    expect(sessionTrusted({ target: TAILNET.target }, TAILNET)).toBe(true);
  });

  it("learns a .ts.net name only over HTTPS, and trusts a saved plain-HTTP one only encrypted", () => {
    // Off the tailnet, a hostile network can answer the name's DNS and speak plain HTTP.
    const plain = "http://desk.tail1234.ts.net:3773/";
    expect(
      mergeLearnedRoutes({
        entry: relayOnly,
        activeRoute: RELAY,
        reported: [{ httpBaseUrl: plain }],
        allowInsecure: true,
        encrypted: true,
      }),
    ).toBeNull();
    const https = mergeLearnedRoutes({
      entry: relayOnly,
      activeRoute: RELAY,
      reported: [{ httpBaseUrl: "https://desk.tail1234.ts.net/" }],
      allowInsecure: true,
      encrypted: true,
    })!;
    expect(sessionTrusted({ target: https[0]!.target }, https[0])).toBe(true);
    // Saved by a build before this check, recorded as learned on a secure session.
    const saved = direct(`learned:${ENVIRONMENT_ID}:http://desk.tail1234.ts.net:3773`, plain);
    const savedLearned: ConnectionRoute = {
      target: saved.target,
      profile: Option.some(
        new BearerConnectionProfile({
          ...(profileOf(saved) as BearerConnectionProfile),
          learned: true,
          learnedOn: "secure-session",
        }),
      ),
    };
    expect(sessionTrusted({ target: saved.target }, savedLearned)).toBe(false);
    expect(sessionTrusted({ target: saved.target, e2e: true }, savedLearned)).toBe(true);
  });

  it.each([
    "http://user@10.0.0.5:3773/",
    "http://10.0.0.1:x@012.0.0.1:3773/",
    "http://:pw@10.0.0.5:3773/",
  ])("does not learn an address with user info: %s", (httpBaseUrl) => {
    expect(
      mergeLearnedRoutes({
        entry: relayOnly,
        activeRoute: RELAY,
        reported: [{ httpBaseUrl }],
        allowInsecure: true,
        encrypted: true,
      }),
    ).toBeNull();
  });

  it("learns a plain private address without user info", () => {
    const learned = mergeLearnedRoutes({
      entry: relayOnly,
      activeRoute: RELAY,
      reported: [{ httpBaseUrl: "http://10.0.0.5:3773/" }],
      allowInsecure: true,
      encrypted: true,
    });
    expect(learned?.map(routeHttpBaseUrl)).toEqual(["http://10.0.0.5:3773/", null]);
  });

  it("keeps a learned .ts.net route a plain LAN session does not report, as it was", () => {
    const entry = entryWithRoutes(relayOnly, [LAN, RELAY]);
    const first = mergeLearnedRoutes({
      entry,
      activeRoute: LAN,
      reported: [{ httpBaseUrl: "https://desk.tail1234.ts.net/" }],
      allowInsecure: true,
      encrypted: true,
    })!;
    expect(
      mergeLearnedRoutes({
        entry: entryWithRoutes(relayOnly, first),
        activeRoute: LAN,
        reported: [],
        allowInsecure: true,
      }),
    ).toBeNull();
  });

  it("labels a learned address Tailscale only while the server reports it as tailnet", () => {
    const tailscale = { kind: "tailnet", httpBaseUrl: "http://100.101.102.103:3773/" };
    const mesh = { kind: "lan", httpBaseUrl: "http://100.96.0.1:3773/" };
    const first = mergeLearnedRoutes({
      entry: relayOnly,
      activeRoute: RELAY,
      reported: [tailscale, mesh],
      allowInsecure: true,
    })!;
    expect(first.map(connectionRouteLabel)).toEqual(["Tailscale", "VPN", "T3 Connect"]);

    // The server later finds the address is not on its Tailscale interface.
    const corrected = mergeLearnedRoutes({
      entry: entryWithRoutes(relayOnly, first),
      activeRoute: RELAY,
      reported: [{ ...tailscale, kind: "lan" }, mesh],
      allowInsecure: true,
    })!;
    expect(ids(corrected)).toEqual(ids(first));
    expect(corrected.map(connectionRouteLabel)).toEqual(["VPN", "VPN", "T3 Connect"]);
    expect(
      mergeLearnedRoutes({
        entry: entryWithRoutes(relayOnly, corrected),
        activeRoute: RELAY,
        reported: [{ ...tailscale, kind: "lan" }, mesh],
        allowInsecure: true,
      }),
    ).toBeNull();
  });

  it("labels a paired numeric Tailscale address Tailscale once the server confirms it", () => {
    const paired = direct("paired", "http://100.101.102.103:3773/");
    const other = direct("other", "http://100.96.0.1:3773/");
    const entry = entryWithRoutes(relayOnly, [paired, other, RELAY]);
    expect(connectionRouteLabel(paired)).toBe("VPN");
    const confirmed = mergeLearnedRoutes({
      entry,
      activeRoute: paired,
      reported: [{ kind: "tailnet", httpBaseUrl: "http://100.101.102.103:3773/" }],
      allowInsecure: true,
    })!;
    // Same routes in the same order; only the label of the confirmed one changes.
    expect(ids(confirmed)).toEqual(["paired", "other", "relay"]);
    expect(confirmed.map(connectionRouteLabel)).toEqual(["Tailscale", "VPN", "T3 Connect"]);
  });

  it("ignores a Tailscale mark on any address outside 100.64.0.0/10", () => {
    const marked = (route: ConnectionRoute): ConnectionRoute => ({
      target: route.target,
      profile: Option.some(
        new BearerConnectionProfile({
          ...(profileOf(route) as BearerConnectionProfile),
          network: "tailscale",
        }),
      ),
    });
    const paired = marked(direct("paired", "http://100.101.102.103:3773/"));
    const lan = marked(direct("lan", "http://192.168.1.10:3773/"));
    const entry = entryWithRoutes(relayOnly, [lan, paired, RELAY]);
    // An older build marked a LAN address from a claimed kind; it reads LAN and ranks as LAN.
    expect(connectionRouteLabel(lan)).toBe("LAN");
    expect(connectionRouteKind(lan)).toBe("lan");
    const cleared = mergeLearnedRoutes({
      entry,
      activeRoute: lan,
      reported: [
        { kind: "tailnet", httpBaseUrl: "http://192.168.1.10:3773/" },
        { kind: "tailnet", httpBaseUrl: "http://100.101.102.103:3773/" },
      ],
      allowInsecure: true,
    })!;
    // Same routes in the same order; the LAN address's mark is cleared.
    expect(ids(cleared)).toEqual(["lan", "paired", "relay"]);
    expect(profileOf(cleared[0]!)).not.toHaveProperty("network");
    expect(cleared.map(connectionRouteLabel)).toEqual(["LAN", "Tailscale", "T3 Connect"]);
    expect(
      mergeLearnedRoutes({
        entry: entryWithRoutes(relayOnly, cleared),
        activeRoute: cleared[0]!,
        reported: [
          { kind: "tailnet", httpBaseUrl: "http://192.168.1.10:3773/" },
          { kind: "tailnet", httpBaseUrl: "http://100.101.102.103:3773/" },
        ],
        allowInsecure: true,
      }),
    ).toBeNull();
  });

  it("trusts an unencrypted session on a learned or T3 Connect route only on a private host", () => {
    // A public address an older build learned and recorded as learned on a trusted session.
    const planted = (authorization?: "t3-connect"): ConnectionRoute => {
      const route = direct(
        "learned:environment-1:http://203.0.113.9:3773",
        "http://203.0.113.9:3773/",
      );
      return {
        target: route.target,
        profile: Option.some(
          new BearerConnectionProfile({
            ...(profileOf(route) as BearerConnectionProfile),
            learned: true,
            learnedOn: "trusted-session",
            network: "tailscale",
            ...(authorization === undefined ? {} : { authorization }),
          }),
        ),
      };
    };
    for (const route of [planted(), planted("t3-connect")]) {
      expect(sessionTrusted({ target: route.target }, route)).toBe(false);
      expect(sessionTrusted({ target: route.target, e2e: true }, route)).toBe(true);
    }
    // A route the user added that uses the T3 Connect credential, on a public host.
    const added = direct("added", "https://desk.example.com/");
    const addedWithConnect: ConnectionRoute = {
      target: added.target,
      profile: Option.some(
        new BearerConnectionProfile({
          ...(profileOf(added) as BearerConnectionProfile),
          authorization: "t3-connect",
        }),
      ),
    };
    expect(sessionTrusted({ target: added.target }, addedWithConnect)).toBe(false);
    // The user's own direct routes are unchanged, public ones included.
    expect(sessionTrusted({ target: PUBLIC.target }, PUBLIC)).toBe(true);
    const learnedLan = mergeLearnedRoutes({
      entry: relayOnly,
      activeRoute: RELAY,
      reported: [{ httpBaseUrl: "http://192.168.1.10:3773/" }],
      allowInsecure: true,
    })![0]!;
    expect(sessionTrusted({ target: learnedLan.target }, learnedLan)).toBe(true);
  });

  it("leaves user routes alone and does not learn an address already saved", () => {
    const entry: ConnectionCatalogEntry = {
      target: LAN.target,
      profile: LAN.profile,
      alternateRoutes: [RELAY],
      enabled: true,
    };
    expect(
      mergeLearnedRoutes({
        entry,
        activeRoute: RELAY,
        reported: [{ httpBaseUrl: "http://192.168.1.10:3773" }],
        allowInsecure: true,
      }),
    ).toBeNull();
    // The server stops reporting the LAN address; the paired route stays.
    expect(
      mergeLearnedRoutes({ entry, activeRoute: RELAY, reported: [], allowInsecure: true }),
    ).toBeNull();
  });

  it("borrows the paired token when learned over a bearer route", () => {
    const entry: ConnectionCatalogEntry = {
      ...relayOnly,
      target: LAN.target,
      profile: LAN.profile,
    };
    const routes = mergeLearnedRoutes({
      entry,
      activeRoute: LAN,
      reported: [{ httpBaseUrl: "https://desk.tail1234.ts.net/" }],
      allowInsecure: true,
      encrypted: true,
    })!;
    const learned = routes.find((route) => connectionRouteKind(route) === "tailnet")!;
    expect(profileOf(learned)).not.toHaveProperty("authorization");
    expect(credentialConnectionId(connectionRouteId(learned.target))).toBe("lan");
  });

  it("skips plain HTTP from an HTTPS page and never learns loopback", () => {
    expect(
      mergeLearnedRoutes({
        entry: relayOnly,
        activeRoute: RELAY,
        reported: [
          { httpBaseUrl: "http://192.168.1.10:3773/" },
          { httpBaseUrl: "http://127.0.0.1:3773/" },
        ],
        allowInsecure: false,
      }),
    ).toBeNull();
  });

  it("removes learned routes along with the route whose credential they borrow", () => {
    const overRelay = mergeLearnedRoutes({
      entry: relayOnly,
      activeRoute: RELAY,
      reported: [{ httpBaseUrl: "http://192.168.1.10:3773/" }],
      allowInsecure: true,
    })!;
    expect(routesAfterRemoving(overRelay, "relay")).toEqual([]);

    const paired: ConnectionCatalogEntry = {
      ...relayOnly,
      target: LAN.target,
      profile: LAN.profile,
      alternateRoutes: [RELAY],
    };
    const overLan = mergeLearnedRoutes({
      entry: paired,
      activeRoute: LAN,
      reported: [{ httpBaseUrl: "https://desk.tail1234.ts.net/" }],
      allowInsecure: true,
      encrypted: true,
    })!;
    expect(ids(routesAfterRemoving(overLan, "lan"))).toEqual(["relay"]);
    // Removing T3 Connect keeps the paired LAN and what it learned.
    expect(ids(routesAfterRemoving(overLan, "relay"))).toHaveLength(2);
  });

  it("counts an environment reached only through T3 Connect as removed with it", () => {
    const learned = mergeLearnedRoutes({
      entry: relayOnly,
      activeRoute: RELAY,
      reported: [{ httpBaseUrl: "http://192.168.1.10:3773/" }],
      allowInsecure: true,
    })!;
    expect(removedWithRelay(relayOnly)).toBe(true);
    expect(removedWithRelay(entryWithRoutes(relayOnly, learned))).toBe(true);
    expect(removedWithRelay(entryWithRoutes(relayOnly, [LAN, RELAY]))).toBe(false);
  });

  it("keeps GitHub routing trust when a route is learned", () => {
    const learned = mergeLearnedRoutes({
      entry: relayOnly,
      activeRoute: RELAY,
      reported: [{ httpBaseUrl: "http://192.168.1.10:3773/" }],
      allowInsecure: true,
    })!;
    const withLearned: ConnectionCatalogEntry = {
      ...relayOnly,
      target: learned[0]!.target,
      profile: learned[0]!.profile,
      alternateRoutes: learned.slice(1),
    };
    expect(gitHubRoutingConnectionKey(withLearned)).toBe(gitHubRoutingConnectionKey(relayOnly));
  });

  it("keeps the T3 Connect credential when learning over a learned T3 Connect route", () => {
    const first = mergeLearnedRoutes({
      entry: relayOnly,
      activeRoute: RELAY,
      reported: [{ httpBaseUrl: "http://192.168.1.10:3773/" }],
      allowInsecure: true,
    })!;
    const learnedLan = first[0]!;
    const entry: ConnectionCatalogEntry = {
      ...relayOnly,
      target: learnedLan.target,
      profile: learnedLan.profile,
      alternateRoutes: first.slice(1),
    };
    const next = mergeLearnedRoutes({
      entry,
      activeRoute: learnedLan,
      reported: [
        { httpBaseUrl: "http://192.168.1.10:3773/" },
        { httpBaseUrl: "https://desk.tail1234.ts.net/" },
      ],
      allowInsecure: true,
      encrypted: true,
    })!;
    for (const route of next.filter((candidate) => connectionRouteKind(candidate) !== "relay")) {
      expect(profileOf(route)).toMatchObject({ authorization: "t3-connect" });
      expect(connectionRouteId(route.target)).not.toContain("@");
    }
  });

  it("saves a scheme change on the same host as a new address", () => {
    const first = mergeLearnedRoutes({
      entry: relayOnly,
      activeRoute: RELAY,
      reported: [{ httpBaseUrl: "http://192.168.1.10:3773/" }],
      allowInsecure: true,
    })!;
    const entry: ConnectionCatalogEntry = {
      ...relayOnly,
      target: first[0]!.target,
      profile: first[0]!.profile,
      alternateRoutes: first.slice(1),
    };
    const moved = mergeLearnedRoutes({
      entry,
      activeRoute: RELAY,
      reported: [{ httpBaseUrl: "https://192.168.1.10:3773/" }],
      allowInsecure: true,
    });
    expect(moved).not.toBeNull();
    expect(profileOf(moved![0]!)).toMatchObject({ httpBaseUrl: "https://192.168.1.10:3773/" });
  });

  it("identifies TLS and loopback addresses as keeping their host while plain LAN does not", () => {
    expect(addressKeepsItsHost("https://mac.tailnet.ts.net:3773")).toBe(true);
    expect(addressKeepsItsHost("wss://mac.tailnet.ts.net:3773/ws")).toBe(true);
    expect(addressKeepsItsHost("http://127.0.0.1:3773")).toBe(true);
    expect(addressKeepsItsHost("http://localhost:3773")).toBe(true);
    expect(addressKeepsItsHost("http://[::1]:3773")).toBe(true);
    expect(addressKeepsItsHost("http://192.168.1.10:3773")).toBe(false);
    expect(addressKeepsItsHost("ws://10.0.0.5:3773/ws")).toBe(false);
    expect(addressKeepsItsHost("not a url")).toBe(false);

    expect(routeKeepsItsHost(RELAY)).toBe(true);
    expect(routeKeepsItsHost(direct("tailnet", "https://mac.tailnet.ts.net:3773"))).toBe(true);
    expect(routeKeepsItsHost(direct("loopback", "http://127.0.0.1:3773"))).toBe(true);
    expect(routeKeepsItsHost(direct("lan", "http://192.168.1.10:3773"))).toBe(false);
  });

  it("authenticates host by TLS DNS name only for non-loopback non-IP https/wss URLs", () => {
    expect(addressAuthenticatesByTlsDnsName("https://mac.tailnet.ts.net:3773")).toBe(true);
    expect(addressAuthenticatesByTlsDnsName("wss://mac.tailnet.ts.net:3773/ws")).toBe(true);
    expect(addressAuthenticatesByTlsDnsName("https://route.test:3774/")).toBe(true);
    // Loopback, IP literals (IPv4/IPv6/numeric), and plain HTTP must all verify the descriptor.
    expect(addressAuthenticatesByTlsDnsName("http://127.0.0.1:3773")).toBe(false);
    expect(addressAuthenticatesByTlsDnsName("https://127.0.0.1:3773")).toBe(false);
    expect(addressAuthenticatesByTlsDnsName("https://localhost:3773")).toBe(false);
    expect(addressAuthenticatesByTlsDnsName("https://app.localhost:3773")).toBe(false);
    expect(addressAuthenticatesByTlsDnsName("https://[::1]:3773")).toBe(false);
    expect(addressAuthenticatesByTlsDnsName("https://100.127.204.68:3774")).toBe(false);
    expect(addressAuthenticatesByTlsDnsName("https://[fd7a:115c:a1e0::1]:3773")).toBe(false);
    expect(addressAuthenticatesByTlsDnsName("https://2130706433:3773")).toBe(false);
    expect(addressAuthenticatesByTlsDnsName("http://mac.tailnet.ts.net:3773")).toBe(false);
    expect(addressAuthenticatesByTlsDnsName("http://192.168.1.10:3773")).toBe(false);
    expect(addressAuthenticatesByTlsDnsName("not a url")).toBe(false);

    expect(routeAuthenticatesByTlsDnsName(RELAY)).toBe(false);
    expect(routeAuthenticatesByTlsDnsName(direct("tailnet", "https://mac.tailnet.ts.net:3773"))).toBe(
      true,
    );
    expect(routeAuthenticatesByTlsDnsName(direct("ip", "https://100.127.204.68:3774"))).toBe(false);
    expect(routeAuthenticatesByTlsDnsName(direct("loopback", "http://127.0.0.1:3773"))).toBe(false);
    expect(routeAuthenticatesByTlsDnsName(direct("lan", "http://192.168.1.10:3773"))).toBe(false);
  });
});
