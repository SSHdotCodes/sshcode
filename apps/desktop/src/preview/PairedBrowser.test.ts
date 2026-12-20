import { describe, expect, it, vi } from "vite-plus/test";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- private synthetic pairing fixture
import * as NodeFSP from "node:fs/promises";
import type { Session } from "electron";
import { useTempDirs } from "@t3tools/shared/testing/tempDirs";
import {
  BrowserPeer,
  browserPeerKey,
  browserOutbox,
  MacBrowserImports,
  type ProfileCookie,
} from "@t3tools/shared/browserPeer";
import { ownerProfile, desktopProfilePort, pairedSessions } from "./PairedBrowser.ts";

const tempDir = useTempDirs();

describe("Mac browser pairing", () => {
  it("only recognizes the local owner's default and saved profile ids", () => {
    const saved = ["office"];
    expect(ownerProfile("local", "local", false, saved)).toBe("default");
    expect(ownerProfile("local", '["local","office"]', true, saved)).toBe("office");
    for (const scope of [
      '["local","unknown"]',
      '["guest","office"]',
      '["local","incognito"]',
      '["local","default"]',
      "wrong",
    ]) {
      expect(ownerProfile("local", scope, true, saved)).toBeUndefined();
    }
    expect(ownerProfile("local", "other", false, saved)).toBeUndefined();
    expect(ownerProfile("shared", "shared", false, saved)).toBeUndefined();
  });
  it("publishes an import into a new partition only after that owner's profile is saved", async () => {
    const state = tempDir("mac-profile-registration-");
    await NodeFSP.mkdir(state + "/secrets", { mode: 0o700 });
    const loadKey = async () => browserPeerKey(Buffer.alloc(32, 7));
    const peer = new BrowserPeer(state, "Mac", loadKey);
    const sessions = pairedSessions(peer);
    const makeSession = () =>
      ({
        cookies: {
          on: vi.fn(),
          get: vi.fn(async () => [
            {
              domain: "login.example.com",
              hostOnly: true,
              name: "session",
              httpOnly: true,
              secure: true,
              path: "/",
              session: false,
              sameSite: "strict",
              expirationDate: 2_000_000_000,
              value: "synthetic",
            },
          ]),
        },
      }) as unknown as Session;
    const work = makeSession();
    const failed = makeSession();
    const remote = makeSession();
    const attached = vi.spyOn(peer, "attach");
    try {
      await sessions.attach("a", "local", '["local","work"]', true, work, []);
      await sessions.attach("b", "local", '["local","other"]', true, failed, []);
      await sessions.attach("c", "local", '["remote","work"]', true, remote, []);
      await sessions.flushImported(work);
      await sessions.clear("b");
      await sessions.profilesSaved(["unrelated"]);
      expect(await browserOutbox(state)).toBeNull();
      await sessions.profilesSaved(["work", "other"]);
      await sessions.profilesSaved(["work", "other"]);
      expect(work.cookies.on).toHaveBeenCalledOnce();
      expect(remote.cookies.get).not.toHaveBeenCalled();
      expect(failed.cookies.get).not.toHaveBeenCalled();
      const warn = vi.fn();
      const apply = vi.fn(
        async (_remove: readonly ProfileCookie[], _put: readonly ProfileCookie[]) => {},
      );
      const binding = new MacBrowserImports(state, loadKey).attach(
        "work",
        { read: async () => [], apply },
        warn,
      );
      try {
        await binding.ready;
        expect(apply.mock.calls[0]?.[1].map((item) => item.domain)).toEqual(["login.example.com"]);
        expect(warn).not.toHaveBeenCalled();
      } finally {
        binding.close();
      }
    } finally {
      for (const binding of attached.mock.results)
        if (binding.type === "return") binding.value.close();
    }
  });

  it("omits the Electron domain for host-only sign-ins and expires only the target", async () => {
    const host: ProfileCookie = {
      name: "session",
      value: "dummy",
      domain: "login.example.com",
      secure: true,
      httpOnly: true,
      expires: 2_000_000_000,
      path: "/user",
      sameSite: "Strict",
    };
    const domain: ProfileCookie = { ...host, domain: ".example.com", sameSite: "None" };
    const set = vi.fn().mockResolvedValue(undefined);
    const flushStore = vi.fn().mockResolvedValue(undefined);
    const port = desktopProfilePort({
      get: vi.fn().mockResolvedValue([
        {
          ...host,
          session: false,
          hostOnly: true,
          expirationDate: host.expires,
          sameSite: "strict",
        },
      ]),
      set,
      flushStore,
    });
    expect(await port.read()).toEqual([host]);
    await port.apply([host], [domain]);
    expect(set.mock.calls[0]![0]).not.toHaveProperty("domain");
    expect(set.mock.calls[0]![0]).toMatchObject({
      url: "https://login.example.com/",
      path: "/user",
      value: "",
      expirationDate: 1,
      secure: true,
      httpOnly: true,
      sameSite: "strict",
    });
    expect(set.mock.calls[1]![0]).toMatchObject({
      url: "https://example.com/",
      domain: ".example.com",
      path: "/user",
      expirationDate: domain.expires,
      secure: true,
      httpOnly: true,
      sameSite: "no_restriction",
    });
    expect(flushStore).toHaveBeenCalledOnce();
  });
});
