// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- Disposable native browser state, never the installed profile.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import { compactDecrypt, CompactEncrypt } from "jose";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  BrowserPeer,
  MacBrowserImports,
  browserOutbox,
  browserOutboxStamp,
  browserPeerKey,
  browserPeerAccount,
  browserPacketPrefix,
  deliverBrowserPacket,
  rewrapBrowserPacket,
  type ProfileCookie,
  type BrowserProfilePort,
} from "./browserPeer.ts";

const cleanups: string[] = [];
afterEach(async () => {
  await Promise.all(
    cleanups.splice(0).map((dir) => NodeFSP.rm(dir, { recursive: true, force: true })),
  );
});
const sample = (value: string, patch: Partial<ProfileCookie> = {}): ProfileCookie => ({
  name: "auth",
  value,
  domain: ".example.com",
  path: "/",
  httpOnly: true,
  secure: true,
  sameSite: "Strict",
  expires: Math.floor(Date.now() / 1000) + 10_000,
  ...patch,
});
const machine = async (name: "Mac" | "Remote", n = 3) => {
  const state = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "profile-owner-"));
  cleanups.push(state);
  await NodeFSP.mkdir(NodePath.join(state, "secrets"), { mode: 0o700 });
  const key = browserPeerKey(Buffer.alloc(32, n));
  const peer = new BrowserPeer(state, name, async () => key);
  const jar = new Map<string, ProfileCookie>();
  const port: BrowserProfilePort = {
    read: async () => [...jar.values()],
    apply: async (remove, put) => {
      for (const c of remove) jar.delete(c.name);
      for (const c of put) jar.set(c.name, c);
    },
  };
  return {
    state,
    key,
    peer,
    port,
    jar,
    merge: (id = "default") => peer.update(id, port),
    clear: (id = "default") => peer.update(id, null),
    set: (c: ProfileCookie) => jar.set(c.name, c),
    box: async () => (await browserOutbox(state))!,
    get: (token: string) => deliverBrowserPacket(state, token),
    stamp: () => browserOutboxStamp(state),
  };
};

describe("SSHCode browser profile pairing", () => {
  it("keeps direct Google accounts in a Remote chat through Mac deliveries, sign-outs and reconnects", async () => {
    const m = await machine("Mac"),
      v = await machine("Remote");
    const direct = [
      sample("local-one", { name: "__Secure-1PSID", domain: ".google.com" }),
      sample("local-two", { name: "LSID", domain: "accounts.google.com" }),
    ];
    for (const c of direct) v.set(c);
    await v.merge();
    expect(await v.box()).toBeNull();
    m.set(sample("remote", { name: "__Secure-1PSID", domain: ".google.com" }));
    m.set(sample("portable"));
    await m.merge();
    const outgoing = await m.box();
    expect(outgoing.startsWith(browserPacketPrefix)).toBe(true);
    const opened = await compactDecrypt(outgoing, Buffer.from(m.key, "base64url"));
    expect(Buffer.from(opened.plaintext).includes("google.com")).toBe(false);
    await v.get(outgoing);
    await v.merge();
    expect(v.jar.has("auth")).toBe(true);
    await m.clear();
    await v.get(await m.box());
    const restarted = new BrowserPeer(v.state, "Remote", async () => v.key);
    await restarted.update("default", v.port);
    expect(v.jar.has("auth")).toBe(false);
    for (const c of direct) expect(v.jar.get(c.name) === c).toBe(true);
    const back = await compactDecrypt(await v.box(), Buffer.from(v.key, "base64url"));
    expect(Buffer.from(back.plaintext).includes("google.com")).toBe(false);
  });
  it("discards legacy Google sites on receipt, replay and rotation without erasing a local sign-in", async () => {
    const m = await machine("Mac"),
      v = await machine("Remote"),
      agent = await machine("Mac");
    const direct = sample("local", { name: "SID", domain: ".google.com" });
    const old = await new CompactEncrypt(
      new TextEncoder().encode(
        JSON.stringify({
          from: "Mac",
          sites: [
            {
              profile: "default",
              site: "google.com",
              Mac: 4,
              Remote: 0,
              at: Date.now(),
              by: "Mac",
              cookies: [{ ...direct, value: "imported" }],
            },
            {
              profile: "default",
              site: "example.com",
              Mac: 4,
              Remote: 0,
              at: Date.now(),
              by: "Mac",
              cookies: [sample("portable")],
            },
          ],
        }),
      ),
    )
      .setProtectedHeader({ alg: "dir", enc: "A256GCM", typ: browserPeerAccount })
      .encrypt(Buffer.from(m.key, "base64url"));
    await NodeFSP.writeFile(NodePath.join(m.state, "secrets/preview-out.bin"), old, {
      mode: 0o600,
    });
    v.set(direct);
    agent.set(direct);
    await v.get(old);
    await v.merge();
    const attachment = new MacBrowserImports(m.state, async () => m.key).attach(
      "default",
      agent.port,
      () => {
        throw new Error("delivery");
      },
    );
    try {
      await attachment.ready;
    } finally {
      attachment.close();
    }
    for (const side of [agent, v]) {
      expect(side.jar.has("auth")).toBe(true);
      expect(side.jar.get("SID") === direct).toBe(true);
    }
    const rotated = await rewrapBrowserPacket(old, "Mac", m.key, v.key);
    m.set(direct);
    m.set(sample("portable"));
    await m.merge();
    for (const packet of [rotated, await m.box()]) {
      expect(packet.startsWith(browserPacketPrefix)).toBe(true);
      const opened = await compactDecrypt(packet, Buffer.from(m.key, "base64url"));
      expect(Buffer.from(opened.plaintext).includes("google.com")).toBe(false);
    }
  });
  it("converges in both directions, persists sign-out and ignores resends across restarts", async () => {
    const m = await machine("Mac"),
      v = await machine("Remote");
    m.set(sample("first-example"));
    m.set(
      sample("second-example", {
        domain: "accounts.example.com",
        name: "csrf",
        path: "/auth",
        httpOnly: false,
        sameSite: "None",
      }),
    );
    await m.merge();
    const first = await m.box();
    for (const text of ["first-example", "second-example", "example.com", "default"])
      expect(first).not.toContain(text);
    expect(
      (await NodeFSP.stat(NodePath.join(m.state, "secrets/preview-out.bin"))).mode & 0o777,
    ).toBe(0o600);
    await v.get(first);
    await v.merge();
    expect(v.jar).toEqual(m.jar);
    const stamp = await v.stamp();
    await v.merge();
    expect(await v.stamp()).toBe(stamp);
    v.set(sample("remote-rotated"));
    await v.merge();
    const rotated = await v.box();
    await m.get(rotated);
    await m.merge();
    expect(m.jar).toEqual(v.jar);
    expect(m.jar.get("auth")?.value).toBe("remote-rotated");
    await v.get(first);
    await v.merge();
    expect(v.jar.get("auth")?.value).toBe("remote-rotated");
    m.jar.clear();
    await m.merge();
    await v.get(await m.box());
    await v.merge();
    expect(v.jar.size).toBe(0);
    await m.get(rotated);
    await new BrowserPeer(m.state, "Mac", async () => browserPeerKey(Buffer.alloc(32, 3))).update(
      "default",
      m.port,
    );
    expect(m.jar.size).toBe(0);
  });
  it("applies a waiting sign-out before the first tab even if local unsealing takes over 180ms", async () => {
    const m = await machine("Mac"),
      v = await machine("Remote");
    m.set(sample("old"));
    await m.merge();
    await v.get(await m.box());
    await v.merge();
    expect(v.jar.size).toBe(1);
    m.jar.clear();
    await m.merge();
    await v.get(await m.box());
    let release!: (s: string) => void;
    const waiting = new Promise<string>((resolve) => {
      release = resolve;
    });
    const delayed = new BrowserPeer(v.state, "Remote", () => waiting);
    const binding = delayed.attach("default", v.port);
    try {
      let ready = false;
      void binding.ready.then(() => {
        ready = true;
      });
      await NodeTimersPromises.setTimeout(260);
      expect(ready).toBe(false);
      release(browserPeerKey(Buffer.alloc(32, 3)));
      await binding.ready;
      expect(v.jar.size).toBe(0);
    } finally {
      binding.close();
    }
  });
  it("preserves a pending sign-out across re-enrollment and an interrupted vault write", async () => {
    const m = await machine("Mac"),
      v = await machine("Remote");
    m.set(sample("before-rekey"));
    await m.merge();
    await v.get(await m.box());
    await v.merge();
    m.jar.clear();
    await m.merge();
    const key = browserPeerKey(Buffer.alloc(32, 3)),
      next = browserPeerKey(Buffer.alloc(32, 4));
    const msg = await m.box();
    const rotated = await rewrapBrowserPacket(msg, "Mac", key, next);
    expect(rotated).not.toBe(msg);
    expect(await rewrapBrowserPacket(rotated, "Mac", key, next)).toBe(rotated);
    await expect(rewrapBrowserPacket(msg, "Remote", key, next)).rejects.toThrow();
    await expect(
      rewrapBrowserPacket(msg, "Mac", browserPeerKey(Buffer.alloc(32, 5)), next),
    ).rejects.toThrow();
    const path = NodePath.join(v.state, "secrets", "preview-out.bin");
    const out = await rewrapBrowserPacket(await v.box(), "Remote", key, next);
    expect(out).not.toContain("before-rekey");
    await NodeFSP.writeFile(path, out);
    await v.get(rotated);
    expect(v.jar.size).toBe(1);
    await new BrowserPeer(v.state, "Remote", async () => next).update("default", v.port);
    expect(v.jar.size).toBe(0);
  });
  it("recovers from a stale browser writer without missing the peer's pending sign-out", async () => {
    const m = await machine("Mac", 6),
      v = await machine("Remote", 6);
    const old = await machine("Remote", 3);
    old.set(sample("stale-key"));
    await old.merge();
    m.set(sample("current"));
    await m.merge();
    await v.get(await m.box());
    await v.merge();
    expect(v.jar.size).toBe(1);
    m.jar.clear();
    await m.merge();
    await v.get(await m.box());
    const file = NodePath.join(v.state, "secrets", "preview-out.bin");
    await NodeFSP.writeFile(file, await old.box());
    await v.merge();
    expect(v.jar.size).toBe(0);
    expect(await v.box()).not.toBe(await old.box());
    await NodeFSP.writeFile(file, "damaged");
    v.set(sample("different-site", { domain: "login.example.org" }));
    await v.merge();
    await m.get(await v.box());
    await m.merge();
    expect(m.jar.get("auth")?.value).toBe("different-site");
  });
  it("keeps each named profile separate, including explicit clears while closed", async () => {
    const m = await machine("Mac"),
      v = await machine("Remote");
    v.set(sample("fixture-personal"));
    await v.merge("personal");
    v.set(sample("fixture-work"));
    await v.merge("work");
    await m.get(await v.box());
    await m.merge();
    expect(m.jar.size).toBe(0);
    await m.clear("personal");
    await m.merge("work");
    expect(m.jar.get("auth")?.value).toBe("fixture-work");
    await v.get(await m.box());
    v.set(sample("fixture-personal"));
    await v.merge("personal");
    expect(v.jar.size).toBe(0);
  });
  it("disconnected revocation beats even a more recent refresh, then allows a fresh login", async () => {
    const m = await machine("Mac"),
      v = await machine("Remote");
    m.set(sample("initial"));
    await m.merge();
    await v.get(await m.box());
    await v.merge();
    m.jar.clear();
    await m.merge();
    v.set(sample("offline"));
    await v.merge();
    await m.get(await v.box());
    await m.merge();
    await v.get(await m.box());
    await v.merge();
    expect(v.jar.size + m.jar.size).toBe(0);
    v.set(sample("new"));
    await v.merge();
    await m.get(await v.box());
    await m.merge();
    expect(m.jar.get("auth")?.value).toBe("new");
  });
  it("does not take a cookie that ran out for a sign-out that undoes a newer sign-in", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 0, 1) });
    try {
      // Many sites set one for half an hour, signed in or not.
      const guard = () =>
        sample("guard", { name: "challenge", expires: Math.floor(Date.now() / 1000) + 1_800 });
      for (const signedInBefore of [false, true]) {
        const m = await machine("Mac"),
          v = await machine("Remote");
        m.set(guard());
        if (signedInBefore) m.set(sample("old"));
        await m.merge();
        await v.get(await m.box());
        await v.merge();
        vi.setSystemTime(Date.now() + 3_600_000);
        v.set(sample("new"));
        await v.merge();
        // The Mac looks at its browser again only now, with the sign-in already waiting.
        vi.setSystemTime(Date.now() + 60_000);
        await m.get(await v.box());
        await m.merge();
        await v.get(await m.box());
        await v.merge();
        expect(v.jar.get("auth")?.value).toBe("new");
        expect(m.jar.get("auth")?.value).toBe("new");
        // A real sign-out still counts, also beside a cookie that ran out.
        m.set(guard());
        await m.merge();
        await v.get(await m.box());
        await v.merge();
        vi.setSystemTime(Date.now() + 3_600_000);
        m.jar.delete("auth");
        await m.merge();
        await v.get(await m.box());
        await v.merge();
        expect(v.jar.has("auth")).toBe(false);
      }
    } finally {
      vi.useRealTimers();
    }
  });
  it("does not answer a cookie that ran out on the way with a sign-out of its own", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 0, 1) });
    try {
      const m = await machine("Mac"),
        v = await machine("Remote");
      v.set(sample("guard", { name: "challenge", expires: Math.floor(Date.now() / 1000) + 1_800 }));
      await v.merge();
      await m.get(await v.box());
      vi.setSystemTime(Date.now() + 3_600_000);
      // Signed in on Remote while the Mac only now reads the delivery from before.
      v.set(sample("new"));
      await v.merge();
      vi.setSystemTime(Date.now() + 60_000);
      await m.merge();
      await v.get(await m.box());
      await v.merge();
      await m.get(await v.box());
      await m.merge();
      expect(v.jar.get("auth")?.value).toBe("new");
      expect(m.jar.get("auth")?.value).toBe("new");
      expect(m.jar.has("challenge")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
  it("keeps temporary, untrusted, unrelated and local app data off the transport", async () => {
    const m = await machine("Mac");
    for (const changes of [
      { secure: false },
      { partitionKey: "https://top.example.com" },
      { expires: -1 },
      { expires: 1 },
      { domain: ".com" },
      { domain: "localhost" },
      { domain: "192.168.1.99" },
      { domain: ".personal.ts.net" },
      { domain: "app.t3.codes" },
      { domain: "local.test" },
      { name: "t3_session_ab" },
      { name: "analytics", httpOnly: false },
    ]) {
      m.jar.clear();
      m.set(sample("excluded", changes));
      await m.merge();
      expect(await m.stamp(), JSON.stringify(changes)).toBe("");
    }
    m.set(sample("private-session"));
    await m.merge("incognito");
    expect(await m.stamp()).toBe("");
  });
  it("drops reflection, tampering and a different enrollment and never follows a mailbox symlink", async () => {
    const m = await machine("Mac"),
      v = await machine("Remote", 8),
      same = await machine("Mac");
    m.set(sample("fixture"));
    await m.merge();
    const box = await m.box();
    for (const peer of [v, same]) {
      await peer.get(box);
      await peer.merge();
      expect(peer.jar.size).toBe(0);
    }
    const fresh = await machine("Remote");
    await fresh.get(box.slice(0, -6) + "ABCDEF");
    await fresh.merge();
    expect(fresh.jar.size).toBe(0);
    await NodeFSP.symlink(
      NodePath.join(m.state, "secrets/preview-out.bin"),
      NodePath.join(fresh.state, "secrets/preview-out.bin"),
    );
    await expect(browserOutbox(fresh.state)).rejects.toThrow();
    await expect(fresh.get("plaintext")).rejects.toThrow();
    expect(await m.box()).toBe(box);
  });
  it("applies new packets to an open profile, has no browser work after detach", async () => {
    const m = await machine("Mac"),
      v = await machine("Remote");
    const read = vi.fn(v.port.read);
    const session = v.peer.attach("default", { ...v.port, read });
    try {
      await session.ready;
      m.set(sample("incoming"));
      await m.merge();
      await v.get(await m.box());
      // macOS can report the new file seconds late, or drop a report: put it down again meanwhile.
      const packet = await m.box();
      const arrived = () => v.jar.get("auth")?.value === "incoming";
      for (let wait = 0; wait < 6 && !arrived(); wait++) {
        if (wait > 0) await v.get(packet);
        await vi.waitUntil(arrived, { timeout: 5_000 }).catch(() => undefined);
      }
      expect(arrived()).toBe(true);
    } finally {
      session.close();
      // The browser applies changes before the durable outbox rename.
      await v.merge();
    }
    expect(read.mock.calls.length).toBeLessThanOrEqual(3);
  }, 40_000);
  it("ignores duplicate file watch reports when the incoming packet stamp did not change", async () => {
    const m = await machine("Mac"),
      v = await machine("Remote");
    m.set(sample("incoming"));
    await m.merge();
    await v.get(await m.box());
    const read = vi.fn(v.port.read);
    const session = v.peer.attach("default", { ...v.port, read });
    try {
      await session.ready;
      expect(v.jar.get("auth")?.value).toBe("incoming");
      expect(read).toHaveBeenCalledTimes(1);
      // A metadata/duplicate watcher event (like a late macOS FSEvent) leaves mtimeNs+ino unchanged.
      await NodeFSP.chmod(NodePath.join(v.state, "secrets", "preview-in.bin"), 0o600);
      await NodeTimersPromises.setTimeout(500);
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      session.close();
    }
  });
});

describe("Mac agent browser imports", () => {
  it("consumes an existing desktop import once without ever publishing the agent jar", async () => {
    const mac = await machine("Mac");
    const agent = await machine("Mac");
    const other = await machine("Mac");
    const work = sample("work");
    mac.set(work);
    await mac.merge("other");
    mac.set(sample("desktop"));
    mac.set(sample("ephemeral", { name: "sid", expires: -1 }));
    mac.set(sample("private", { name: "token", partitionKey: "https://example.org" }));
    await mac.merge();
    agent.set(sample("independent", { name: "my_auth", domain: "example.org" }));
    const outbox = await mac.box();
    const warn = vi.fn();
    const open = () => new MacBrowserImports(mac.state, async () => mac.key);
    const first = open().attach("default", agent.port, warn);
    await first.ready;
    first.close();
    expect([...agent.jar.keys()].sort()).toEqual(["auth", "my_auth"]);
    expect(agent.jar.get("auth")).toEqual(mac.jar.get("auth"));
    expect(await mac.box()).toEqual(outbox);
    const appliedFiles = (await NodeFSP.readdir(NodePath.join(mac.state, "secrets"))).filter(
      (name) => name.startsWith("preview-applied-"),
    );
    expect(appliedFiles).toHaveLength(1);
    const path = NodePath.join(mac.state, "secrets", appliedFiles[0]!);
    expect((await NodeFSP.stat(path)).mode & 0o777).toBe(0o600);
    const receipt = await NodeFSP.readFile(path, "utf8");
    for (const text of ["desktop", "example.com", "default"]) expect(receipt).not.toContain(text);
    agent.jar.delete("auth");
    const reopened = open().attach("default", agent.port, warn);
    const named = open().attach("other", other.port, warn);
    try {
      await Promise.all([reopened.ready, named.ready]);
      expect(agent.jar.has("auth")).toBe(false);
      expect(other.jar.get("auth")).toEqual(work);
      mac.set(sample("updated"));
      await mac.merge();
      await reopened.refresh!();
      expect(agent.jar.get("auth")).toEqual(mac.jar.get("auth"));
      expect(other.jar.get("auth")?.value).toBe("work");
      expect(warn).not.toHaveBeenCalled();
    } finally {
      reopened.close();
      named.close();
    }
  });

  it("keeps a Remote sign-out ahead of an older Mac packet and honors a clear while closed", async () => {
    const mac = await machine("Mac"),
      remote = await machine("Remote"),
      agent = await machine("Mac");
    mac.set(sample("first"));
    await mac.merge();
    await remote.get(await mac.box());
    await remote.merge();
    const imports = new MacBrowserImports(mac.state, async () => mac.key);
    const warn = vi.fn();
    const active = imports.attach("default", agent.port, warn);
    try {
      await active.ready;
      expect(agent.jar.size).toBe(1);
      await remote.clear();
      await mac.get(await remote.box());
      await active.refresh!();
      expect(agent.jar.size).toBe(0);
    } finally {
      active.close();
    }
    await mac.merge();
    mac.set(sample("new"));
    await mac.merge();
    await imports.clear("default");
    const next = imports.attach("default", agent.port, warn);
    try {
      await next.ready;
      expect(agent.jar.size).toBe(0);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      next.close();
    }
  });

  it("does not overwrite a temporary cookie or reveal invalid packets and can retry", async () => {
    const mac = await machine("Mac"),
      agent = await machine("Mac");
    mac.set(sample("incoming"));
    await mac.merge();
    const token = await mac.box();
    const warn = vi.fn();
    const file = NodePath.join(mac.state, "secrets", "preview-out.bin");
    await NodeFSP.writeFile(file, "malformed");
    const imports = new MacBrowserImports(mac.state, async () => mac.key);
    agent.set(sample("session", { expires: -1 }));
    const active = imports.attach("default", agent.port, warn);
    try {
      await active.ready;
      expect(warn).toHaveBeenCalled();
      await NodeFSP.writeFile(file, token);
      await active.refresh!();
      expect(agent.jar.get("auth")?.expires).toBe(-1);
      agent.jar.clear();
      await active.refresh!();
      expect(agent.jar.get("auth")).toEqual(mac.jar.get("auth"));
      for (const args of warn.mock.calls) expect(args).toHaveLength(0);
    } finally {
      active.close();
    }
  });

  it("does not split a failed save or acknowledge it, and retries the same delivery before navigating", async () => {
    const mac = await machine("Mac"),
      agent = await machine("Remote");
    for (let i = 0; i < 32; i++)
      mac.set(sample("fixture", { name: "auth" + i, domain: "site" + i + ".com" }));
    await mac.merge();
    await agent.get(await mac.box());
    const flush = vi.fn(async () => {}).mockRejectedValueOnce(new Error("disk full"));
    const apply = vi.fn(agent.port.apply);
    const session = agent.peer.attach("default", { ...agent.port, batch: true, apply, flush });
    try {
      await session.ready;
      expect(flush).toHaveBeenCalledOnce();
      expect(apply).toHaveBeenCalledOnce();
      expect(await agent.box()).toBeNull();
      agent.jar.clear();
      await session.refresh!();
      expect(flush).toHaveBeenCalledTimes(2);
      expect(agent.jar.size).toBe(32);
      expect(await agent.box()).not.toBeNull();
    } finally {
      session.close();
    }
  });

  it("saves one large delivery once on Remote and retries only a rejected site", async () => {
    const mac = await machine("Mac"),
      remote = await machine("Remote");
    for (let i = 0; i < 400; ++i)
      mac.set(sample("entry", { name: "auth" + i, domain: "site" + i + ".com" }));
    await mac.merge();
    await remote.get(await mac.box());
    const apply = vi.fn(remote.port.apply);
    await remote.peer.update("default", { ...remote.port, batch: true, apply });
    expect(apply).toHaveBeenCalledOnce();
    expect(remote.jar.size).toBe(400);
    mac.set(sample("changed", { name: "auth4", domain: "site4.com" }));
    mac.set(sample("changed", { name: "auth6", domain: "site6.com" }));
    await mac.merge();
    await remote.get(await mac.box());
    await remote.peer.update("default", {
      ...remote.port,
      batch: true,
      apply: async (remove, put) => {
        if (put.some((c) => c.name === "auth4")) throw new Error("rejected");
        await remote.port.apply(remove, put);
      },
    });
    expect(remote.jar.get("auth4")?.value).toBe("entry");
    expect(remote.jar.get("auth6")?.value).toBe("changed");
    apply.mockClear();
    await remote.peer.update("default", { ...remote.port, batch: true, apply });
    expect(apply.mock.calls.map(([, put]) => put.map((c) => c.name))).toEqual([["auth4"]]);
    expect(remote.jar).toEqual(mac.jar);
  });
});
