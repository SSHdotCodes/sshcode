/**
 * E17 ("Public build choice") negative tests first.
 * Covers design-v3 §13.3, §18 row E17, and amendments A-E17.
 */
import { describe, expect, it } from "@effect/vitest";

import { nodeNoisePrimitives } from "../node.ts";
import { generateKeyPair } from "../primitives.ts";
import {
  acceptPlaintextChoice,
  canonicalHostPort,
  DEFAULT_E2E_BUILD_POLICY,
  evaluatePlaintextOffer,
  isSameOriginAddress,
  matchesPlaintextChoice,
  plaintextConnectionLabels,
  resolveClientTransportPolicy,
  stopPlaintextChoice,
} from "./publicPolicy.ts";
import {
  ClientTrustError,
  createClientTrustStore,
  PLAIN_CHOICE_ITEM_PREFIX,
  type ClientTrustStorage,
} from "./trustStore.ts";

function makeMemoryTrust() {
  const items = new Map<string, string | Uint8Array>();
  const broadcasts: string[] = [];
  const watchers = new Map<string, Set<() => void>>();
  const storage: ClientTrustStorage = {
    keyFormat: "bytes",
    transact: async (_keys, _mode, op) =>
      op({
        get: (key) => items.get(key),
        set: (key, value) => {
          items.set(key, typeof value === "string" ? value : value.slice());
        },
        delete: (key) => {
          items.delete(key);
        },
      }),
    announcePinChange: (envId) => {
      broadcasts.push(envId);
      for (const listener of watchers.get(envId) ?? []) listener();
    },
    watchPin: (envId, onChange) => {
      let set = watchers.get(envId);
      if (!set) watchers.set(envId, (set = new Set()));
      set.add(onChange);
      return () => {
        set?.delete(onChange);
      };
    },
  };
  return { trust: createClientTrustStore(storage), items, broadcasts };
}

const samplePin = (n: number) => ({
  v: 1 as const,
  publicKey: new Uint8Array(32).fill(n),
  enrolledAt: "2026-11-29T00:00:00.000Z",
  deviceId: `dev-${n}`,
});

describe("E17 public build client choice (§13.3, A-E17)", () => {
  it("defaults the build constant to strict (owner build stays dark)", () => {
    expect(DEFAULT_E2E_BUILD_POLICY).toBe("strict");
  });

  it("owner build never offers plaintext, never stores a choice, and ignores any pre-existing stored choice (§13.3/A-E17)", async () => {
    const { trust, items } = makeMemoryTrust();
    // Attack: older-server unreachable on LAN in owner build -> must NEVER offer.
    expect(
      evaluatePlaintextOffer({
        buildPolicy: "strict",
        routeKind: "direct",
        address: "https://mac.local:3773",
        hasPin: false,
        outcome: { state: "transient", reason: "unreachable" },
      }),
    ).toBeNull();

    // Attack: LAN plain HTTP page to its own origin in owner build -> must STILL block, never offer (A-E17.1).
    expect(
      evaluatePlaintextOffer({
        buildPolicy: "strict",
        routeKind: "direct",
        address: "http://192.168.1.20:3773",
        pageOrigin: "http://192.168.1.20:3773",
        hasPin: false,
        outcome: { state: "blocked", reason: "insecure-context" },
      }),
    ).toBeNull();

    // Owner build refuses to persist a plaintext choice even on user tap.
    await expect(
      acceptPlaintextChoice({
        buildPolicy: "strict",
        trust,
        environmentId: "env-owner",
        routeKind: "direct",
        address: "http://192.168.1.20:3773",
        chosenAt: "2026-11-29T00:00:00.000Z",
        trigger: "user-tap",
      }),
    ).rejects.toThrow();
    expect(items.size).toBe(0);

    // Even if a plaintext choice item already existed in storage (e.g. from switching builds),
    // owner build ignores it and stays strictly encrypted.
    items.set(
      `${PLAIN_CHOICE_ITEM_PREFIX}env-owner`,
      JSON.stringify({ v: 1, hostPort: "192.168.1.20:3773", chosenAt: "2026-11-29T00:00:00.000Z" }),
    );
    const decision = await resolveClientTransportPolicy({
      buildPolicy: "strict",
      trust,
      environmentId: "env-owner",
      routeKind: "direct",
      address: "http://192.168.1.20:3773",
      hasSecureCrypto: false,
      pageOrigin: "http://192.168.1.20:3773",
    });
    expect(decision.kind).toBe("encrypted");
  });

  it("never offers plaintext for a pinned environment, refuses storing one while pinned, and atomically deletes any stored choice when a pin commits (§13.3/§18)", async () => {
    const { trust, items } = makeMemoryTrust();
    const envId = "env-pinned";

    // Attack: relay blocks /api/e2e/ws on a pinned server to force plaintext offer.
    expect(
      evaluatePlaintextOffer({
        buildPolicy: "public",
        routeKind: "direct",
        address: "https://mac.local:3773",
        hasPin: true,
        outcome: { state: "transient", reason: "unreachable" },
      }),
    ).toBeNull();
    expect(
      evaluatePlaintextOffer({
        buildPolicy: "public",
        routeKind: "direct",
        address: "http://192.168.1.20:3773",
        pageOrigin: "http://192.168.1.20:3773",
        hasPin: true,
        outcome: { state: "blocked", reason: "insecure-context" },
      }),
    ).toBeNull();

    // User accepts plaintext before enrolling.
    await acceptPlaintextChoice({
      buildPolicy: "public",
      trust,
      environmentId: envId,
      routeKind: "direct",
      address: "http://192.168.1.20:3773",
      chosenAt: "2026-11-29T00:00:00.000Z",
      trigger: "user-tap",
    });
    expect(items.has(`${PLAIN_CHOICE_ITEM_PREFIX}${envId}`)).toBe(true);

    // Enrolling the server commits a pin AND atomically deletes t3code.e2e.plain.<id>.
    const staged = await trust.prepareEnrollment(envId, () => generateKeyPair(nodeNoisePrimitives));
    try {
      await staged.commit(samplePin(7));
    } finally {
      staged.key.privateKey.fill(0);
    }
    expect(items.has(`${PLAIN_CHOICE_ITEM_PREFIX}${envId}`)).toBe(false);
    expect(await trust.readPlaintextChoice(envId)).toBeUndefined();

    // While pinned, trying to store a plaintext choice fails closed (must Forget this Mac first).
    await expect(
      acceptPlaintextChoice({
        buildPolicy: "public",
        trust,
        environmentId: envId,
        routeKind: "direct",
        address: "http://192.168.1.20:3773",
        chosenAt: "2026-11-29T00:01:00.000Z",
        trigger: "user-tap",
      }),
    ).rejects.toThrow(ClientTrustError);

    // After explicit Forget this Mac (removePin), the user can choose plaintext again if needed.
    await trust.removePin(envId);
    await acceptPlaintextChoice({
      buildPolicy: "public",
      trust,
      environmentId: envId,
      routeKind: "direct",
      address: "http://192.168.1.20:3773",
      chosenAt: "2026-11-29T00:02:00.000Z",
      trigger: "user-tap",
    });
    expect((await trust.readPlaintextChoice(envId))?.hostPort).toBe("192.168.1.20:3773");
  });

  it("never writes plaintext choice from server or relay input (§13.3/§18)", async () => {
    const { trust, items } = makeMemoryTrust();
    // Attack: server descriptor or relay list attempts to set plaintext choice.
    for (const trigger of [
      "server-descriptor",
      "relay-list",
      "auto",
    ] as unknown as Array<"user-tap">) {
      await expect(
        acceptPlaintextChoice({
          buildPolicy: "public",
          trust,
          environmentId: "env-server-input",
          routeKind: "direct",
          address: "http://192.168.1.20:3773",
          chosenAt: "2026-11-29T00:00:00.000Z",
          trigger,
        }),
      ).rejects.toThrow();
    }
    expect(items.size).toBe(0);
  });

  it("offers LAN plain HTTP same-origin escape in public build only, blocking cross-origin insecure pages (A-E17.1)", async () => {
    const { trust } = makeMemoryTrust();
    // Same-origin LAN HTTP page to its own same-version server gets the exact A-E17.1 offer.
    const sameOriginOffer = evaluatePlaintextOffer({
      buildPolicy: "public",
      routeKind: "direct",
      address: "http://192.168.1.20:3773",
      pageOrigin: "http://192.168.1.20:3773",
      hasPin: false,
      outcome: { state: "blocked", reason: "insecure-context" },
    });
    expect(sameOriginOffer).toEqual({
      kind: "insecure-same-origin",
      host: "192.168.1.20:3773",
      hostPort: "192.168.1.20:3773",
      message:
        "192.168.1.20:3773 can't make an encrypted connection from this page. Connect without encryption?",
      actionLabel: "Connect without encryption",
    });

    // Also surfaced directly by resolveClientTransportPolicy when !hasSecureCrypto.
    const resolved = await resolveClientTransportPolicy({
      buildPolicy: "public",
      trust,
      environmentId: "env-lan",
      routeKind: "direct",
      address: "http://192.168.1.20:3773",
      hasSecureCrypto: false,
      pageOrigin: "http://192.168.1.20:3773",
    });
    expect(resolved).toEqual({ kind: "offer-plaintext", offer: sameOriginOffer });

    // Attack: insecure HTTP page targeting a DIFFERENT host or port must stay blocked (no offer).
    expect(
      evaluatePlaintextOffer({
        buildPolicy: "public",
        routeKind: "direct",
        address: "http://192.168.1.21:3773",
        pageOrigin: "http://192.168.1.20:3773",
        hasPin: false,
        outcome: { state: "blocked", reason: "insecure-context" },
      }),
    ).toBeNull();
    expect(
      evaluatePlaintextOffer({
        buildPolicy: "public",
        routeKind: "direct",
        address: "http://192.168.1.20:3774",
        pageOrigin: "http://192.168.1.20:3773",
        hasPin: false,
        outcome: { state: "blocked", reason: "insecure-context" },
      }),
    ).toBeNull();
    expect(isSameOriginAddress("http://192.168.1.20:3773", "https://192.168.1.20:3773")).toBe(
      false,
    );
  });

  it("binds stored plaintext choice to exact host and port and ignores it on a T3 Connect tunnel route of the same environment (A-E17.2)", async () => {
    const { trust, broadcasts } = makeMemoryTrust();
    const envId = "env-host-bound";

    // Older-server offer on direct route.
    const offer = evaluatePlaintextOffer({
      buildPolicy: "public",
      routeKind: "direct",
      address: "https://mac.local:3773",
      hasPin: false,
      outcome: { state: "transient", reason: "unreachable" },
    });
    expect(offer).toEqual({
      kind: "older-server",
      host: "mac.local:3773",
      hostPort: "mac.local:3773",
      message: "mac.local:3773 can't make an encrypted connection. It may be an older server.",
      actionLabel: "Connect without encryption",
    });

    await acceptPlaintextChoice({
      buildPolicy: "public",
      trust,
      environmentId: envId,
      routeKind: "direct",
      address: "https://mac.local:3773",
      chosenAt: "2026-11-29T00:00:00.000Z",
      trigger: "user-tap",
    });
    const stored = await trust.readPlaintextChoice(envId);
    expect(stored?.hostPort).toBe("mac.local:3773");
    expect(canonicalHostPort("https://MAC.LOCAL")).toBe("mac.local:443");
    expect(canonicalHostPort("http://mac.local")).toBe("mac.local:80");

    // Exact direct host+port matches and surfaces "Not encrypted" labels on all three surfaces.
    const directDecision = await resolveClientTransportPolicy({
      buildPolicy: "public",
      trust,
      environmentId: envId,
      routeKind: "direct",
      address: "https://mac.local:3773",
      hasSecureCrypto: true,
    });
    expect(directDecision.kind).toBe("plaintext-chosen");
    if (directDecision.kind === "plaintext-chosen") {
      expect(directDecision.labels).toEqual({
        header: "Not encrypted",
        details: "Not encrypted",
        environmentList: "Not encrypted",
        stopAction: "Stop connecting without encryption",
      });
    }
    expect(plaintextConnectionLabels(false)).toBeNull();

    // Attack: different port on same host -> ignored!
    expect(
      matchesPlaintextChoice({
        buildPolicy: "public",
        routeKind: "direct",
        address: "https://mac.local:4444",
        hasPin: false,
        choice: stored,
      }),
    ).toBe(false);

    // Attack: T3 Connect tunnel route for the SAME environment -> ALWAYS ignored, even if host/port matched!
    const relayDecision = await resolveClientTransportPolicy({
      buildPolicy: "public",
      trust,
      environmentId: envId,
      routeKind: "relay",
      address: "https://abc.t3.codes",
      hasSecureCrypto: true,
    });
    expect(relayDecision.kind).toBe("encrypted");
    expect(
      matchesPlaintextChoice({
        buildPolicy: "public",
        routeKind: "relay",
        address: "https://mac.local:3773",
        hasPin: false,
        choice: stored,
      }),
    ).toBe(false);

    // Reverse state: "Stop connecting without encryption" clears the stored choice and broadcasts.
    await stopPlaintextChoice({ trust, environmentId: envId });
    expect(await trust.readPlaintextChoice(envId)).toBeUndefined();
    expect(broadcasts).toEqual([envId, envId]);
    const afterStop = await resolveClientTransportPolicy({
      buildPolicy: "public",
      trust,
      environmentId: envId,
      routeKind: "direct",
      address: "https://mac.local:3773",
      hasSecureCrypto: true,
    });
    expect(afterStop.kind).toBe("encrypted");
  });
});
