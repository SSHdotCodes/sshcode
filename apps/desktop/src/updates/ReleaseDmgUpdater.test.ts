// @effect-diagnostics nodeBuiltinImport:off - builds fake app bundles on disk for the updater, which uses Node APIs.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  INSTALL_SCRIPT,
  compareReleaseVersions,
  createReleaseDmgUpdater,
  installTarget,
  parseReleaseFeed,
  releaseCandidate,
  spawnDetached,
  type ReleaseDmgUpdaterDeps,
} from "./ReleaseDmgUpdater.ts";

describe("compareReleaseVersions", () => {
  it("orders versions numerically, releases after their prereleases", () => {
    expect(compareReleaseVersions("0.1.10", "0.1.9")).toBe(1);
    expect(compareReleaseVersions("v1.0.0", "1.0.0")).toBe(0);
    expect(compareReleaseVersions("1.0.0-beta.1", "1.0.0")).toBe(-1);
    expect(compareReleaseVersions("1.0.0-beta.10", "1.0.0-beta.2")).toBe(1);
    expect(
      compareReleaseVersions("0.0.46-nightly.20261015.1000", "0.0.46-nightly.20261015.999"),
    ).toBe(1);
    expect(compareReleaseVersions("0.0.46-nightly.20261015.3559", "0.1.0")).toBe(-1);
    expect(compareReleaseVersions("latest", "0.1.0")).toBeNull();
  });
});

describe("parseReleaseFeed", () => {
  it("reads a GitHub feed and ignores anything else", () => {
    expect(
      parseReleaseFeed(
        "owner: SSHdotCodes\nrepo: sshcode\nprovider: github\nreleaseType: release\n",
      ),
    ).toEqual({ owner: "SSHdotCodes", repo: "sshcode" });
    expect(parseReleaseFeed("provider: generic\nurl: http://localhost:3000\n")).toBeNull();
    expect(parseReleaseFeed("provider: github\nowner: a/b\nrepo: c\n")).toBeNull();
  });
});

const release = (version: string, assets: ReadonlyArray<string>, extra: object = {}) => ({
  tag_name: `v${version}`,
  draft: false,
  prerelease: false,
  body: "Fixes things.",
  published_at: "2026-11-23T20:00:00Z",
  assets: assets.map((name) => ({
    name,
    size: 100,
    browser_download_url: `https://github.com/SSHdotCodes/sshcode/releases/download/v${version}/${name}`,
  })),
  ...extra,
});

describe("releaseCandidate", () => {
  it("picks the disk image for this Mac's architecture with its checksum", () => {
    const candidate = releaseCandidate(
      release("0.1.1", ["SSHCode-0.1.1-arm64.dmg", "SSHCode-0.1.1-arm64.dmg.sha256"]),
      "arm64",
    );
    expect(candidate).toMatchObject({ version: "0.1.1", notes: "Fixes things.", dmgSize: 100 });
    expect(candidate?.dmgUrl.endsWith("SSHCode-0.1.1-arm64.dmg")).toBe(true);
  });

  it("skips releases without a checksum, for another chip, or still drafts", () => {
    expect(releaseCandidate(release("0.1.1", ["SSHCode-0.1.1-arm64.dmg"]), "arm64")).toBeNull();
    expect(
      releaseCandidate(
        release("0.1.1", ["SSHCode-0.1.1-arm64.dmg", "SSHCode-0.1.1-arm64.dmg.sha256"]),
        "x64",
      ),
    ).toBeNull();
    expect(
      releaseCandidate(
        release("0.1.1", ["SSHCode-0.1.1-arm64.dmg", "SSHCode-0.1.1-arm64.dmg.sha256"], {
          draft: true,
        }),
        "arm64",
      ),
    ).toBeNull();
  });
});

describe("installTarget", () => {
  it("names the running bundle and refuses places it can't replace itself", () => {
    expect(installTarget("/Applications/SSHCode.app/Contents/MacOS/SSHCode")).toEqual({
      app: "/Applications/SSHCode.app",
    });
    expect(
      installTarget(
        "/private/var/folders/x/AppTranslocation/ABC/d/SSHCode.app/Contents/MacOS/SSHCode",
      ),
    ).toHaveProperty("blocked");
    expect(installTarget("/Volumes/SSHCode/SSHCode.app/Contents/MacOS/SSHCode")).toHaveProperty(
      "blocked",
    );
  });
});

describe("createReleaseDmgUpdater", () => {
  const roots: Array<string> = [];
  afterEach(async () => {
    await Promise.all(
      roots.splice(0).map((root) => NodeFSP.rm(root, { recursive: true, force: true })),
    );
  });

  const setup = async (
    options: {
      readonly checksum?: string;
      readonly latest?: string;
      readonly feed?: boolean;
      readonly arch?: "x64" | "arm64";
      readonly format?: string;
    } = {},
  ) => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "release-updater-"));
    roots.push(root);
    const app = NodePath.join(root, "Applications", "SSHCode.app");
    await NodeFSP.mkdir(NodePath.join(app, "Contents", "MacOS"), { recursive: true });
    const appUpdateYml = NodePath.join(root, "app-update.yml");
    if (options.feed !== false) {
      await NodeFSP.writeFile(
        appUpdateYml,
        "owner: SSHdotCodes\nrepo: sshcode\nprovider: github\n",
      );
    }
    const latest = options.latest ?? "0.1.1";
    const arch = options.arch ?? "arm64";
    const dmgBytes = new TextEncoder().encode("disk image bytes");
    const checksum =
      options.checksum ?? NodeCrypto.createHash("sha256").update(dmgBytes).digest("hex");
    const calls: Array<string> = [];
    const spawned: Array<ReadonlyArray<string>> = [];
    let quit = 0;
    const plist: Record<string, string> = {};
    const deps: ReleaseDmgUpdaterDeps = {
      fetch: (async (url: string) => {
        calls.push(`fetch ${url}`);
        if (url.endsWith("/releases/latest")) {
          return Response.json(
            release(latest, [
              `SSHCode-${latest}-${arch}.dmg`,
              `SSHCode-${latest}-${arch}.dmg.sha256`,
            ]),
          );
        }
        if (url.endsWith(".sha256"))
          return new Response(`${checksum}  SSHCode-${latest}-${arch}.dmg\n`);
        return new Response(dmgBytes, { headers: { "content-length": String(dmgBytes.length) } });
      }) as unknown as typeof globalThis.fetch,
      run: async (command, args) => {
        calls.push(`${command} ${args[0]}`);
        if (command === "hdiutil" && args[0] === "attach") {
          const mount = args[args.length - 1]!;
          await NodeFSP.mkdir(NodePath.join(mount, "SSHCode.app", "Contents"), { recursive: true });
        }
        if (command === "ditto") await NodeFSP.cp(args[0]!, args[1]!, { recursive: true });
        if (command === "/usr/bin/file") {
          expect(args[1]).toBe(
            NodePath.join(root, "updates", latest, "SSHCode.app/Contents/MacOS/SSHCode"),
          );
          return options.format ?? "Mach-O 64-bit executable arm64";
        }
        if (command === "plutil") {
          const [, key, , plistPath] = args;
          const staged = !plistPath!.startsWith(app);
          if (key === "CFBundleExecutable") return "SSHCode";
          if (key === "CFBundleShortVersionString") return staged ? "0.1.1\n" : "0.1.0\n";
          return plist.identifier ?? "com.example.sshcode\n";
        }
        return "";
      },
      spawnDetached: (_command, args) => spawned.push(args),
      quit: () => {
        quit += 1;
      },
      currentVersion: () => "0.1.0",
      arch,
      execPath: NodePath.join(app, "Contents", "MacOS", "SSHCode"),
      pid: 4242,
      appUpdateYmlPath: appUpdateYml,
      updatesDir: () => NodePath.join(root, "updates"),
    };
    const updater = createReleaseDmgUpdater(deps);
    const events: Array<[string, unknown]> = [];
    for (const name of [
      "update-available",
      "update-not-available",
      "download-progress",
      "update-downloaded",
    ]) {
      updater.on(name, (info: unknown) => events.push([name, info]));
    }
    return { updater, events, calls, spawned, app, root, quitCount: () => quit };
  };

  it("checks, downloads, verifies and installs a newer release", async () => {
    const { updater, events, calls, spawned, app, root, quitCount } = await setup();
    await updater.checkForUpdates();
    expect(events[0]).toEqual([
      "update-available",
      { version: "0.1.1", releaseNotes: "Fixes things.", releaseDate: "2026-11-23T20:00:00Z" },
    ]);

    await updater.downloadUpdate();
    expect(events.some(([name]) => name === "download-progress")).toBe(true);
    expect(events.at(-1)?.[0]).toBe("update-downloaded");
    expect(calls).toContain("codesign --verify");
    expect(calls.filter((call) => call.startsWith("hdiutil detach"))).toHaveLength(1);
    const staged = NodePath.join(root, "updates", "0.1.1", "SSHCode.app");
    await expect(NodeFSP.stat(staged)).resolves.toBeTruthy();

    updater.quitAndInstall();
    expect(spawned).toEqual([
      [
        NodePath.join(root, "updates", "install.sh"),
        "4242",
        app,
        staged,
        NodePath.join(root, "updates", "previous.app"),
      ],
    ]);
    expect(quitCount()).toBe(1);
  });

  it("claims the download before checking the disk, even for two requests in the same turn", async () => {
    const { updater, calls } = await setup();
    await updater.checkForUpdates();
    const results = await Promise.allSettled([updater.downloadUpdate(), updater.downloadUpdate()]);
    expect(calls.filter((call) => call.endsWith(".sha256"))).toHaveLength(1);
    expect(results[0]?.status).toBe("fulfilled");
    expect(results[1]).toMatchObject({
      status: "rejected",
      reason: { message: expect.stringContaining("already in progress") },
    });
    updater.quitAndInstall();
  });

  it("never hands the same staged bundle to two installers", async () => {
    const { updater, spawned, quitCount } = await setup();
    await updater.checkForUpdates();
    await updater.downloadUpdate();
    updater.quitAndInstall();
    expect(() => updater.quitAndInstall()).toThrow();
    expect(spawned).toHaveLength(1);
    expect(quitCount()).toBe(1);
  });

  it("cannot install while another download is replacing the staged bundle", async () => {
    const { updater, spawned } = await setup();
    await updater.checkForUpdates();
    await updater.downloadUpdate();
    const second = updater.downloadUpdate();
    try {
      expect(() => updater.quitAndInstall()).toThrow();
      expect(spawned).toHaveLength(0);
    } finally {
      await second;
    }
    updater.quitAndInstall();
    expect(spawned).toHaveLength(1);
  });

  it("downloads again after the app ended with the disk image still open", async () => {
    const { updater, calls, root } = await setup();
    const mount = NodePath.join(root, "updates", "0.1.1", "mount");
    await NodeFSP.mkdir(NodePath.join(mount, "SSHCode.app"), { recursive: true });
    await updater.checkForUpdates();
    await updater.downloadUpdate();
    expect(calls.indexOf("hdiutil detach")).toBeLessThan(calls.indexOf("hdiutil attach"));
  });

  it("refuses an image that doesn't match its published checksum", async () => {
    const { updater, events } = await setup({ checksum: "0".repeat(64) });
    await updater.checkForUpdates();
    await expect(updater.downloadUpdate()).rejects.toThrow("didn't match its published checksum");
    expect(events.some(([name]) => name === "update-downloaded")).toBe(false);
  });

  it.each([
    ["arm64", "Mach-O 64-bit executable x86_64"],
    ["x64", "Mach-O 64-bit executable arm64"],
    ["arm64", "data"],
  ] as const)("rejects a mislabeled %s disk image containing %s", async (arch, format) => {
    const { updater, events, quitCount } = await setup({ arch, format });
    await updater.checkForUpdates();
    await expect(updater.downloadUpdate()).rejects.toThrow("this Mac");
    expect(events.some(([name]) => name === "update-downloaded")).toBe(false);
    expect(() => updater.quitAndInstall()).toThrow("No downloaded update");
    expect(quitCount()).toBe(0);
  });

  it.each(["x64", "arm64"] as const)("allows a universal app on %s", async (arch) => {
    const { updater, quitCount } = await setup({
      arch,
      format:
        "Mach-O universal binary with 2 architectures: [x86_64:Mach-O 64-bit executable x86_64] [arm64:Mach-O 64-bit executable arm64]",
    });
    await updater.checkForUpdates();
    await updater.downloadUpdate();
    updater.quitAndInstall();
    expect(quitCount()).toBe(1);
  });

  it("reports no update when the latest release isn't newer", async () => {
    const { updater, events } = await setup({ latest: "0.1.0" });
    await updater.checkForUpdates();
    expect(events).toEqual([["update-not-available", { version: "0.1.0" }]]);
    await expect(updater.downloadUpdate()).rejects.toThrow("Check for updates");
  });

  it("says so when the build has no release feed", async () => {
    const { updater } = await setup({ feed: false });
    await expect(updater.checkForUpdates()).rejects.toThrow("no release feed");
  });

  it("cleans up partial downloads and surfaces plain errors on truncated or interrupted streams", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "release-updater-partial-"));
    roots.push(root);
    const app = NodePath.join(root, "Applications", "SSHCode.app");
    await NodeFSP.mkdir(NodePath.join(app, "Contents", "MacOS"), { recursive: true });
    const appUpdateYml = NodePath.join(root, "app-update.yml");
    await NodeFSP.writeFile(appUpdateYml, "owner: SSHdotCodes\nrepo: sshcode\nprovider: github\n");
    const checksum = "a".repeat(64);
    let mode: "truncated" | "aborted" = "truncated";
    const updater = createReleaseDmgUpdater({
      fetch: (async (url: string) => {
        if (url.endsWith("/releases/latest")) {
          return Response.json(
            release("0.1.1", ["SSHCode-0.1.1-arm64.dmg", "SSHCode-0.1.1-arm64.dmg.sha256"]),
          );
        }
        if (url.endsWith(".sha256")) return new Response(`${checksum}  SSHCode-0.1.1-arm64.dmg\n`);
        if (mode === "truncated") {
          return new Response(new TextEncoder().encode("short"), {
            headers: { "content-length": "500" },
          });
        }
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("partial"));
            controller.error(new Error("ECONNRESET"));
          },
        });
        return new Response(stream, { headers: { "content-length": "500" } });
      }) as unknown as typeof globalThis.fetch,
      run: async () => "",
      spawnDetached: () => {},
      quit: () => {},
      currentVersion: () => "0.1.0",
      arch: "arm64",
      execPath: NodePath.join(app, "Contents", "MacOS", "SSHCode"),
      pid: 4242,
      appUpdateYmlPath: appUpdateYml,
      updatesDir: () => NodePath.join(root, "updates"),
    });

    await updater.checkForUpdates();
    await expect(updater.downloadUpdate()).rejects.toThrow("ended before it finished");
    await expect(NodeFSP.stat(NodePath.join(root, "updates", "0.1.1"))).rejects.toThrow();

    mode = "aborted";
    await expect(updater.downloadUpdate()).rejects.toThrow("interrupted before it finished");
    await expect(NodeFSP.stat(NodePath.join(root, "updates", "0.1.1"))).rejects.toThrow();
  });

  it("reports disk full cleanly and removes staged files when unpacking runs out of space", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "release-updater-enospc-"));
    roots.push(root);
    const app = NodePath.join(root, "Applications", "SSHCode.app");
    await NodeFSP.mkdir(NodePath.join(app, "Contents", "MacOS"), { recursive: true });
    const appUpdateYml = NodePath.join(root, "app-update.yml");
    await NodeFSP.writeFile(appUpdateYml, "owner: SSHdotCodes\nrepo: sshcode\nprovider: github\n");
    const dmgBytes = new TextEncoder().encode("disk image bytes");
    const checksum = NodeCrypto.createHash("sha256").update(dmgBytes).digest("hex");
    const updater = createReleaseDmgUpdater({
      fetch: (async (url: string) => {
        if (url.endsWith("/releases/latest")) {
          return Response.json(
            release("0.1.1", ["SSHCode-0.1.1-arm64.dmg", "SSHCode-0.1.1-arm64.dmg.sha256"]),
          );
        }
        if (url.endsWith(".sha256")) return new Response(`${checksum}  SSHCode-0.1.1-arm64.dmg\n`);
        return new Response(dmgBytes, { headers: { "content-length": String(dmgBytes.length) } });
      }) as unknown as typeof globalThis.fetch,
      run: async (command, args) => {
        if (command === "hdiutil" && args[0] === "attach") {
          const mount = args[args.length - 1]!;
          await NodeFSP.mkdir(NodePath.join(mount, "SSHCode.app", "Contents"), { recursive: true });
          return "";
        }
        if (command === "ditto") {
          await NodeFSP.mkdir(args[1]!, { recursive: true });
          throw new Error("ditto: No space left on device");
        }
        return "";
      },
      spawnDetached: () => {},
      quit: () => {},
      currentVersion: () => "0.1.0",
      arch: "arm64",
      execPath: NodePath.join(app, "Contents", "MacOS", "SSHCode"),
      pid: 4242,
      appUpdateYmlPath: appUpdateYml,
      updatesDir: () => NodePath.join(root, "updates"),
    });

    await updater.checkForUpdates();
    await expect(updater.downloadUpdate()).rejects.toThrow("Not enough free disk space");
    await expect(NodeFSP.stat(NodePath.join(root, "updates", "0.1.1"))).rejects.toThrow();
  });

  it("removes an older uninstalled download before downloading a newer version", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "release-updater-old-"));
    roots.push(root);
    const app = NodePath.join(root, "Applications", "SSHCode.app");
    await NodeFSP.mkdir(NodePath.join(app, "Contents", "MacOS"), { recursive: true });
    const appUpdateYml = NodePath.join(root, "app-update.yml");
    await NodeFSP.writeFile(appUpdateYml, "owner: SSHdotCodes\nrepo: sshcode\nprovider: github\n");
    const stale = NodePath.join(root, "updates", "0.1.1");
    await NodeFSP.mkdir(NodePath.join(stale, "SSHCode.app", "Contents"), { recursive: true });
    let staleExistedAtDownload = true;
    const updater = createReleaseDmgUpdater({
      fetch: (async (url: string) => {
        if (url.endsWith("/releases/latest")) {
          return Response.json(
            release("0.1.2", ["SSHCode-0.1.2-arm64.dmg", "SSHCode-0.1.2-arm64.dmg.sha256"]),
          );
        }
        if (url.endsWith(".sha256")) {
          return new Response(`${"b".repeat(64)}  SSHCode-0.1.2-arm64.dmg\n`);
        }
        staleExistedAtDownload = await NodeFSP.stat(stale)
          .then(() => true)
          .catch(() => false);
        throw Object.assign(new Error("no space"), { code: "ENOSPC" });
      }) as unknown as typeof globalThis.fetch,
      run: async () => "",
      spawnDetached: () => {},
      quit: () => {},
      currentVersion: () => "0.1.0",
      arch: "arm64",
      execPath: NodePath.join(app, "Contents", "MacOS", "SSHCode"),
      pid: 4242,
      appUpdateYmlPath: appUpdateYml,
      updatesDir: () => NodePath.join(root, "updates"),
    });
    await updater.checkForUpdates();
    await expect(updater.downloadUpdate()).rejects.toThrow("Couldn't reach GitHub");
    expect(staleExistedAtDownload).toBe(false);
    await expect(NodeFSP.stat(stale)).rejects.toThrow();
  });

  it("distinguishes GitHub HTTP errors from missing checksums and wraps network check failures", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "release-updater-http-"));
    roots.push(root);
    const app = NodePath.join(root, "Applications", "SSHCode.app");
    await NodeFSP.mkdir(NodePath.join(app, "Contents", "MacOS"), { recursive: true });
    const appUpdateYml = NodePath.join(root, "app-update.yml");
    await NodeFSP.writeFile(appUpdateYml, "owner: SSHdotCodes\nrepo: sshcode\nprovider: github\n");
    let offline = true;
    const updater = createReleaseDmgUpdater({
      fetch: (async (url: string) => {
        if (offline) throw new TypeError("fetch failed");
        if (url.endsWith("/releases/latest")) {
          return Response.json(
            release("0.1.1", ["SSHCode-0.1.1-arm64.dmg", "SSHCode-0.1.1-arm64.dmg.sha256"]),
          );
        }
        return new Response("service unavailable", { status: 503 });
      }) as unknown as typeof globalThis.fetch,
      run: async () => "",
      spawnDetached: () => {},
      quit: () => {},
      currentVersion: () => "0.1.0",
      arch: "arm64",
      execPath: NodePath.join(app, "Contents", "MacOS", "SSHCode"),
      pid: 4242,
      appUpdateYmlPath: appUpdateYml,
      updatesDir: () => NodePath.join(root, "updates"),
    });

    await expect(updater.checkForUpdates()).rejects.toThrow("Couldn't reach GitHub");
    offline = false;
    await updater.checkForUpdates();
    await expect(updater.downloadUpdate()).rejects.toThrow(
      "GitHub answered 503 for the update checksum",
    );
  });

  it("finds the update from the release page when GitHub limits API calls from this network", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "release-updater-limit-"));
    roots.push(root);
    const app = NodePath.join(root, "Applications", "SSHCode.app");
    await NodeFSP.mkdir(NodePath.join(app, "Contents", "MacOS"), { recursive: true });
    const appUpdateYml = NodePath.join(root, "app-update.yml");
    await NodeFSP.writeFile(appUpdateYml, "owner: SSHdotCodes\nrepo: sshcode\nprovider: github\n");
    let pageAnswers = true;
    const asked: Array<string> = [];
    const updater = createReleaseDmgUpdater({
      fetch: (async (url: string, init?: RequestInit) => {
        asked.push(url);
        if (url.startsWith("https://api.github.com/")) {
          return new Response("rate limit exceeded", { status: 403 });
        }
        if (url === "https://github.com/SSHdotCodes/sshcode/releases/latest") {
          expect(init?.redirect).toBe("manual");
          return pageAnswers
            ? new Response(null, {
                status: 302,
                headers: { location: "https://github.com/SSHdotCodes/sshcode/releases/tag/v0.1.1" },
              })
            : new Response("unavailable", { status: 503 });
        }
        return new Response("not found", { status: 404 });
      }) as unknown as typeof globalThis.fetch,
      run: async () => "",
      spawnDetached: () => {},
      quit: () => {},
      currentVersion: () => "0.1.0",
      arch: "arm64",
      execPath: NodePath.join(app, "Contents", "MacOS", "SSHCode"),
      pid: 4242,
      appUpdateYmlPath: appUpdateYml,
      updatesDir: () => NodePath.join(root, "updates"),
    });
    const available: Array<unknown> = [];
    updater.on("update-available", (info: unknown) => available.push(info));

    await updater.checkForUpdates();
    expect(available).toEqual([
      { version: "0.1.1", releaseNotes: undefined, releaseDate: undefined },
    ]);
    // The image and checksum are asked for by the names the release workflow gives them.
    await expect(updater.downloadUpdate()).rejects.toThrow("GitHub answered 404");
    expect(asked).toContain(
      "https://github.com/SSHdotCodes/sshcode/releases/download/v0.1.1/SSHCode-0.1.1-arm64.dmg.sha256",
    );

    pageAnswers = false;
    await expect(updater.checkForUpdates()).rejects.toThrow(
      "GitHub is limiting update checks from this network right now. Try again in an hour.",
    );
  });

  // No process is running for these fixtures. Never probe a made-up PID on the test machine.
  const stopped = 4194300;
  const afterQuit = "kill() { return 1; }\nps() { return 1; }\n" + INSTALL_SCRIPT;
  it("install script restores the original app cleanly when moving the staged app leaves a partial target", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "release-updater-script-"));
    roots.push(root);
    const app = NodePath.join(root, "SSHCode.app");
    const staged = NodePath.join(root, "staged", "SSHCode.app");
    const backup = NodePath.join(root, "previous.app");
    const bin = NodePath.join(root, "bin");
    await NodeFSP.mkdir(NodePath.join(app, "Contents"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(app, "Contents", "marker"), "old-app");
    await NodeFSP.mkdir(NodePath.join(staged, "Contents"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(staged, "Contents", "marker"), "new-app");
    await NodeFSP.mkdir(bin, { recursive: true });

    const script = NodePath.join(root, "install.sh");
    await NodeFSP.writeFile(script, afterQuit, { mode: 0o755 });
    // Simulate cross-device mv failing halfway while leaving a partial target directory behind.
    await NodeFSP.writeFile(
      NodePath.join(bin, "stat"),
      '#!/bin/sh\ncase "$3" in */staged/*) echo 2;; *) echo 1;; esac\n',
      { mode: 0o755 },
    );
    await NodeFSP.writeFile(NodePath.join(bin, "xattr"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const fakeMv = NodePath.join(bin, "mv");
    await NodeFSP.writeFile(
      fakeMv,
      `#!/bin/sh
if [ "$1" = "${staged}" ]; then
  mkdir -p "$2/Contents"
  echo "partial" > "$2/Contents/partial"
  exit 1
fi
exec /bin/mv "$@"
`,
      { mode: 0o755 },
    );
    const openedLog = NodePath.join(root, "opened.log");
    await NodeFSP.writeFile(
      NodePath.join(bin, "open"),
      `#!/bin/sh\necho "$@" >> "${openedLog}"\n`,
      { mode: 0o755 },
    );

    NodeChildProcess.execFileSync("/bin/sh", [script, String(stopped), app, staged, backup], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
    });

    await expect(NodeFSP.readFile(NodePath.join(app, "Contents", "marker"), "utf8")).resolves.toBe(
      "old-app",
    );
    await expect(NodeFSP.stat(NodePath.join(app, "previous.app"))).rejects.toThrow();
    expect(
      (await NodeFSP.readdir(root)).filter((name) => name.startsWith("SSHCode.app.update.")),
    ).toEqual([]);
    await expect(NodeFSP.readFile(openedLog, "utf8")).resolves.toContain(app);
  });

  describe("install script", () => {
    /** Runs it with real bundles and a fake `open`, which refuses the versions in `broken`. */
    const install = async (
      pid: number,
      broken: ReadonlyArray<string> = [],
      fault?: "cut" | "corrupt" | "cannot swap",
    ) => {
      const cut = fault === "cut";
      const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "install-script-"));
      roots.push(root);
      const app = NodePath.join(root, "SSHCode.app");
      const staged = NodePath.join(root, "updates", "SSHCode.app");
      const bin = NodePath.join(root, "bin");
      for (const [bundle, version] of [
        [app, "old"],
        [staged, "new"],
      ] as const) {
        await NodeFSP.mkdir(bundle, { recursive: true });
        await NodeFSP.writeFile(NodePath.join(bundle, "version"), version);
      }
      await NodeFSP.mkdir(bin);
      const log = NodePath.join(root, "log");
      const tool = (name: string, script: string) =>
        NodeFSP.writeFile(NodePath.join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
      await tool(
        "open",
        `for app; do :; done; v=$(cat "$app/version"); echo "open $v" >> "${log}"
case " ${broken.join(" ")} " in *" $v "*) exit 1;; esac`,
      );
      await tool("codesign", fault === "corrupt" ? "exit 1" : "exit 0");
      await tool("stat", "echo 1");
      await tool("xattr", "exit 0");
      // A fake system call. The test never opens a window or swaps a real app.
      await tool(
        "osascript",
        `if [ "$1" = -l ]; then
  ${fault === "cannot swap" ? "echo -1; exit" : ""}
  /bin/mv "$5" "$5.tmp" && /bin/mv "$6" "$5" && /bin/mv "$5.tmp" "$6" && echo 0
else echo "say $*" >> "${log}"; fi`,
      );
      const script = NodePath.join(root, "install.sh");
      if (cut) {
        // Stop immediately after the first move, before the installer can run its next command.
        await tool("mv", '/bin/mv "$@" || exit 1; echo moved; read -r resume');
      }
      await NodeFSP.writeFile(script, pid === stopped ? afterQuit : INSTALL_SCRIPT);
      const installer = NodeChildProcess.spawn(
        "/bin/sh",
        [script, String(pid), app, staged, NodePath.join(root, "updates", "previous.app")],
        {
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH ?? ""}`,
            SSHCODE_QUIT_TENTHS: "5",
          },
          stdio: "pipe",
        },
      );
      const ended = new Promise<void>((resolve, reject) => {
        installer.once("exit", () => resolve());
        installer.once("error", reject);
      });
      if (cut) {
        const moved = await Promise.race([
          new Promise<string>((resolve) =>
            installer.stdout.once("data", (chunk: Buffer) => resolve(chunk.toString().trim())),
          ),
          ended,
        ]);
        installer.kill("SIGKILL");
        installer.stdin.end();
        await ended;
        expect(moved).toBe("moved");
      } else await ended;
      const lines = cut ? [] : (await NodeFSP.readFile(log, "utf8")).trim().split("\n");
      return {
        installed: await NodeFSP.readFile(NodePath.join(app, "version"), "utf8"),
        first: lines[0],
        last: lines.at(-1),
      };
    };

    it("leaves the original app in place if the installer dies after its first move", async () => {
      expect((await install(stopped, [], "cut")).installed).toBe("old");
    });

    it.each(["corrupt", "cannot swap"] as const)(
      "reopens the old app after a failed switch (%s)",
      async (fault) => {
        expect(await install(stopped, [], fault)).toEqual({
          installed: "old",
          first: "open old",
          last: "open old",
        });
      },
    );

    it("ends an app that doesn't quit, then updates and opens it", async () => {
      const stuck = NodeChildProcess.spawn(
        "/bin/sh",
        ["-c", "trap '' TERM; while :; do sleep 1; done"],
        {
          stdio: "ignore",
        },
      );
      expect(await install(stuck.pid!)).toEqual({
        installed: "new",
        first: "open new",
        last: "open new",
      });
      expect(stuck.signalCode).toBe("SIGKILL");
    }, 20_000);

    it("goes back to the old app when the new one can't be opened", async () => {
      expect(await install(stopped, ["new"])).toEqual({
        installed: "old",
        first: "open new",
        last: "open old",
      });
    });

    it("says so when nothing can be opened", async () => {
      const result = await install(stopped, ["new", "old"]);
      expect(result.installed).toBe("old");
      expect(result.last).toContain("Open it from your Applications folder.");
    });
  });

  it("reports an installer that can't be started instead of quitting", () => {
    expect(() => spawnDetached("/no/such/shell", [])).toThrow(
      "Couldn't start the update installer.",
    );
  });

  it("refuses a concurrent second download without clobbering the active one", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "release-updater-dup-"));
    roots.push(root);
    const app = NodePath.join(root, "Applications", "SSHCode.app");
    await NodeFSP.mkdir(NodePath.join(app, "Contents", "MacOS"), { recursive: true });
    const appUpdateYml = NodePath.join(root, "app-update.yml");
    await NodeFSP.writeFile(appUpdateYml, "owner: SSHdotCodes\nrepo: sshcode\nprovider: github\n");
    const dmgBytes = new TextEncoder().encode("disk image bytes");
    const checksum = NodeCrypto.createHash("sha256").update(dmgBytes).digest("hex");
    const started = Promise.withResolvers<void>();
    const releaseDownload = Promise.withResolvers<void>();

    const updater = createReleaseDmgUpdater({
      fetch: (async (url: string) => {
        if (url.endsWith("/releases/latest")) {
          return Response.json(
            release("0.1.1", ["SSHCode-0.1.1-arm64.dmg", "SSHCode-0.1.1-arm64.dmg.sha256"]),
          );
        }
        if (url.endsWith(".sha256")) return new Response(`${checksum}  SSHCode-0.1.1-arm64.dmg\n`);
        started.resolve();
        await releaseDownload.promise;
        return new Response(dmgBytes, { headers: { "content-length": String(dmgBytes.length) } });
      }) as unknown as typeof globalThis.fetch,
      run: async (command, args) => {
        if (command === "hdiutil" && args[0] === "attach") {
          const mount = args[args.length - 1]!;
          await NodeFSP.mkdir(NodePath.join(mount, "SSHCode.app", "Contents"), { recursive: true });
        }
        if (command === "ditto") await NodeFSP.cp(args[0]!, args[1]!, { recursive: true });
        if (command === "/usr/bin/file") return "Mach-O 64-bit executable arm64";
        if (command === "plutil") {
          const [, key, , plistPath] = args;
          if (key === "CFBundleShortVersionString")
            return plistPath!.startsWith(app) ? "0.1.0" : "0.1.1";
          return "com.example.sshcode";
        }
        return "";
      },
      spawnDetached: () => {},
      quit: () => {},
      currentVersion: () => "0.1.0",
      arch: "arm64",
      execPath: NodePath.join(app, "Contents", "MacOS", "SSHCode"),
      pid: 4242,
      appUpdateYmlPath: appUpdateYml,
      updatesDir: () => NodePath.join(root, "updates"),
    });

    await updater.checkForUpdates();
    const first = updater.downloadUpdate();
    await started.promise;
    await expect(updater.downloadUpdate()).rejects.toThrow("already in progress");
    releaseDownload.resolve();
    await first;
    await expect(
      NodeFSP.stat(NodePath.join(root, "updates", "0.1.1", "SSHCode.app")),
    ).resolves.toBeTruthy();
  });

  it("clears a stale staged update when a newer release arrives and checks staged/writable before quitting", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "release-updater-stale-"));
    roots.push(root);
    const app = NodePath.join(root, "Applications", "SSHCode.app");
    await NodeFSP.mkdir(NodePath.join(app, "Contents", "MacOS"), { recursive: true });
    const appUpdateYml = NodePath.join(root, "app-update.yml");
    await NodeFSP.writeFile(appUpdateYml, "owner: SSHdotCodes\nrepo: sshcode\nprovider: github\n");
    const dmgBytes = new TextEncoder().encode("disk image bytes");
    const checksum = NodeCrypto.createHash("sha256").update(dmgBytes).digest("hex");
    let latest = "0.1.1";
    let quits = 0;

    const updater = createReleaseDmgUpdater({
      fetch: (async (url: string) => {
        if (url.endsWith("/releases/latest")) {
          return Response.json(
            release(latest, [`SSHCode-${latest}-arm64.dmg`, `SSHCode-${latest}-arm64.dmg.sha256`]),
          );
        }
        if (url.endsWith(".sha256"))
          return new Response(`${checksum}  SSHCode-${latest}-arm64.dmg\n`);
        return new Response(dmgBytes, { headers: { "content-length": String(dmgBytes.length) } });
      }) as unknown as typeof globalThis.fetch,
      run: async (command, args) => {
        if (command === "hdiutil" && args[0] === "attach") {
          const mount = args[args.length - 1]!;
          await NodeFSP.mkdir(NodePath.join(mount, "SSHCode.app", "Contents"), { recursive: true });
        }
        if (command === "ditto") await NodeFSP.cp(args[0]!, args[1]!, { recursive: true });
        if (command === "/usr/bin/file") return "Mach-O 64-bit executable arm64";
        if (command === "plutil") {
          const [, key, , plistPath] = args;
          if (key === "CFBundleShortVersionString")
            return plistPath!.startsWith(app) ? "0.1.0" : latest;
          return "com.example.sshcode";
        }
        return "";
      },
      spawnDetached: () => {},
      quit: () => {
        quits += 1;
      },
      currentVersion: () => "0.1.0",
      arch: "arm64",
      execPath: NodePath.join(app, "Contents", "MacOS", "SSHCode"),
      pid: 4242,
      appUpdateYmlPath: appUpdateYml,
      updatesDir: () => NodePath.join(root, "updates"),
    });

    await updater.checkForUpdates();
    await updater.downloadUpdate();
    const staged1 = NodePath.join(root, "updates", "0.1.1", "SSHCode.app");
    await expect(NodeFSP.stat(staged1)).resolves.toBeTruthy();

    // Newer release supersedes the staged 0.1.1 bundle.
    latest = "0.1.2";
    await updater.checkForUpdates();
    expect(() => updater.quitAndInstall()).toThrow("No downloaded update");
    expect(quits).toBe(0);

    // Download 0.1.2, then remove its staged folder externally before quitAndInstall.
    await updater.downloadUpdate();
    await expect(NodeFSP.stat(NodePath.join(root, "updates", "0.1.1"))).rejects.toThrow();
    const staged2 = NodePath.join(root, "updates", "0.1.2", "SSHCode.app");
    await NodeFSP.rm(staged2, { recursive: true, force: true });
    expect(() => updater.quitAndInstall()).toThrow("no longer on disk");
    expect(quits).toBe(0);

    // Re-download 0.1.2, then make the app read-only before quitAndInstall.
    await updater.downloadUpdate();
    await NodeFSP.chmod(app, 0o555);
    try {
      expect(() => updater.quitAndInstall()).toThrow("can't replace itself");
      expect(quits).toBe(0);
    } finally {
      await NodeFSP.chmod(app, 0o755);
    }
  });

  it("rejects non-HTTPS release asset URLs, symlinked DMG bundles, and symlinked install.sh", async () => {
    expect(
      releaseCandidate(
        {
          tag_name: "v0.1.1",
          draft: false,
          prerelease: false,
          assets: [
            {
              name: "SSHCode-0.1.1-arm64.dmg",
              browser_download_url: "http://evil.example/SSHCode-0.1.1-arm64.dmg",
            },
            {
              name: "SSHCode-0.1.1-arm64.dmg.sha256",
              browser_download_url:
                "https://github.com/SSHdotCodes/sshcode/releases/download/v0.1.1/SSHCode-0.1.1-arm64.dmg.sha256",
            },
          ],
        },
        "arm64",
      ),
    ).toBeNull();

    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "release-updater-sec-"));
    roots.push(root);
    const app = NodePath.join(root, "Applications", "SSHCode.app");
    await NodeFSP.mkdir(NodePath.join(app, "Contents", "MacOS"), { recursive: true });
    const appUpdateYml = NodePath.join(root, "app-update.yml");
    await NodeFSP.writeFile(appUpdateYml, "owner: SSHdotCodes\nrepo: sshcode\nprovider: github\n");
    const dmgBytes = new TextEncoder().encode("disk image bytes");
    const checksum = NodeCrypto.createHash("sha256").update(dmgBytes).digest("hex");
    const outsideDir = NodePath.join(root, "outside");
    await NodeFSP.mkdir(outsideDir, { recursive: true });
    const victim = NodePath.join(root, "victim.txt");
    await NodeFSP.writeFile(victim, "untouched");
    let symlinkBundle = true;

    const updater = createReleaseDmgUpdater({
      fetch: (async (url: string) => {
        if (url.endsWith("/releases/latest")) {
          return Response.json(
            release("0.1.1", ["SSHCode-0.1.1-arm64.dmg", "SSHCode-0.1.1-arm64.dmg.sha256"]),
          );
        }
        if (url.endsWith(".sha256")) return new Response(`${checksum}  SSHCode-0.1.1-arm64.dmg\n`);
        return new Response(dmgBytes, { headers: { "content-length": String(dmgBytes.length) } });
      }) as unknown as typeof globalThis.fetch,
      run: async (command, args) => {
        if (command === "hdiutil" && args[0] === "attach") {
          const mount = args[args.length - 1]!;
          if (symlinkBundle) {
            await NodeFSP.symlink(outsideDir, NodePath.join(mount, "SSHCode.app"));
          } else {
            await NodeFSP.mkdir(NodePath.join(mount, "SSHCode.app", "Contents"), {
              recursive: true,
            });
          }
        }
        if (command === "ditto") await NodeFSP.cp(args[0]!, args[1]!, { recursive: true });
        if (command === "/usr/bin/file") return "Mach-O 64-bit executable arm64";
        if (command === "plutil") {
          const [, key, , plistPath] = args;
          if (key === "CFBundleShortVersionString")
            return plistPath!.startsWith(app) ? "0.1.0" : "0.1.1";
          return "com.example.sshcode";
        }
        return "";
      },
      spawnDetached: () => {},
      quit: () => {},
      currentVersion: () => "0.1.0",
      arch: "arm64",
      execPath: NodePath.join(app, "Contents", "MacOS", "SSHCode"),
      pid: 4242,
      appUpdateYmlPath: appUpdateYml,
      updatesDir: () => NodePath.join(root, "updates"),
    });

    await updater.checkForUpdates();
    await expect(updater.downloadUpdate()).rejects.toThrow("holds no app");

    // A planted symlink at updates/install.sh must not overwrite its target, and script mode is 0700.
    symlinkBundle = false;
    await updater.downloadUpdate();
    await NodeFSP.symlink(victim, NodePath.join(root, "updates", "install.sh"));
    updater.quitAndInstall();
    expect(await NodeFSP.readFile(victim, "utf8")).toBe("untouched");
    const mode = (await NodeFSP.lstat(NodePath.join(root, "updates", "install.sh"))).mode & 0o777;
    expect(mode).toBe(0o700);
  });
});
