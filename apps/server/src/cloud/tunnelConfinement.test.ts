import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Tests check canary socket file cleanup on disk.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Joins test temp directory paths.
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import {
  buildManagedConnectorCommand,
  generateCloudflaredSandboxProfile,
  hasLoopbackNameserver,
  makeSandboxExecProber,
  NC_PROBE_PATH,
  prepareManagedTunnelConfinement,
  runConfinementSelfTest,
  type ConfinementProber,
} from "./tunnelConfinement.ts";

function connectTcp(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = NodeNet.createConnection({ host: "127.0.0.1", port });
    socket.once("close", () => resolve());
    socket.once("error", (error) => {
      // The canary immediately destroys accepted sockets (which can emit ECONNRESET).
      if ((error as NodeJS.ErrnoException).code === "ECONNRESET") {
        resolve();
        return;
      }
      reject(error);
    });
  });
}

function connectUnix(socketPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = NodeNet.createConnection({ path: socketPath });
    socket.once("close", () => resolve());
    socket.once("error", (error) => {
      if ((error as NodeJS.ErrnoException).code === "ECONNRESET") {
        resolve();
        return;
      }
      reject(error);
    });
  });
}

function openEphemeralTcpServer(): Promise<{
  readonly port: number;
  readonly close: () => Promise<void>;
}> {
  return new Promise((resolve, reject) => {
    const server = NodeNet.createServer((socket) => socket.end());
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close(() => reject(new Error("Missing bound port.")));
        return;
      }
      resolve({
        port: address.port,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

describe("tunnelConfinement", () => {
  describe("buildManagedConnectorCommand", () => {
    // Port of upstream b19a84307b (#48046). Without the variable cloudflared lists classical
    // P-256 after its hybrid groups, so a tunnel can still be opened without post-quantum
    // key agreement.
    it("starts cloudflared in post-quantum mode unless the server's environment chose", () => {
      const envOf = (chosen: string | undefined, profile: string | null) =>
        buildManagedConnectorCommand({
          sandboxExecPath: "/usr/bin/sandbox-exec",
          executablePath: "cloudflared",
          connectorToken: "token-1",
          env:
            chosen === undefined ? { PATH: "/bin" } : { PATH: "/bin", TUNNEL_POST_QUANTUM: chosen },
          profile,
          forceKillAfter: Duration.seconds(1),
        }).options.env;

      for (const profile of [null, "(version 1)"]) {
        for (const unset of [undefined, "", " "]) {
          expect(envOf(unset, profile)?.TUNNEL_POST_QUANTUM).toBe("true");
        }
        // The owner's own value wins either way, so a tunnel that cannot agree can be reopened.
        expect(envOf("false", profile)?.TUNNEL_POST_QUANTUM).toBe("false");
        expect(envOf("true", profile)?.TUNNEL_POST_QUANTUM).toBe("true");
        expect(envOf(undefined, profile)).toMatchObject({ PATH: "/bin", TUNNEL_TOKEN: "token-1" });
      }
    });
  });

  describe("generateCloudflaredSandboxProfile", () => {
    it("emits a default-deny Seatbelt profile permitting only the target port, Cloudflare edge 7844, and DNS", () => {
      const profile = generateCloudflaredSandboxProfile({
        port: 41234,
        executablePaths: ["/opt/homebrew/bin/cloudflared", "/opt/homebrew/Cellar/cloudflared/bin"],
      });

      expect(profile).toContain("(version 1)");
      expect(profile).toContain("(deny default)");
      expect(profile).toContain(`(literal "${NC_PROBE_PATH}")`);
      expect(profile).toContain('(literal "/opt/homebrew/bin/cloudflared")');
      expect(profile).toContain('(literal "/opt/homebrew/Cellar/cloudflared/bin")');
      expect(profile).toContain('(literal "/private/var/run/resolv.conf")');
      expect(profile).toContain("(deny network-outbound (remote unix-socket))");
      expect(profile).toContain(
        '(allow network-outbound (literal "/private/var/run/mDNSResponder"))',
      );
      expect(profile).toContain('(allow network-outbound (remote tcp "*:7844"))');
      expect(profile).toContain('(allow network-outbound (remote udp "*:7844"))');
      expect(profile).toContain('(allow network-outbound (remote udp "*:53"))');
      expect(profile).toContain('(allow network-outbound (remote tcp "*:53"))');
      expect(profile).not.toContain('*:443"');
      expect(profile).not.toContain("com.apple.SecurityServer");
      expect(profile).not.toContain('localhost:53"');

      // Deny all localhost ports before allowing only the server's main TCP port.
      const denyLocalhostIndex = profile.indexOf(
        '(deny network-outbound (remote ip "localhost:*"))',
      );
      const allowMainPortIndex = profile.indexOf(
        '(allow network-outbound (remote tcp "localhost:41234"))',
      );
      expect(denyLocalhostIndex).toBeGreaterThan(0);
      expect(allowMainPortIndex).toBeGreaterThan(denyLocalhostIndex);
    });

    it("allows localhost:53 only when allowLoopbackDns is true (F4)", () => {
      const withLoopback = generateCloudflaredSandboxProfile({
        port: 41234,
        allowLoopbackDns: true,
      });
      const denyLocalhostIndex = withLoopback.indexOf(
        '(deny network-outbound (remote ip "localhost:*"))',
      );
      const allowUdp53Index = withLoopback.indexOf(
        '(allow network-outbound (remote udp "localhost:53"))',
      );
      const allowTcp53Index = withLoopback.indexOf(
        '(allow network-outbound (remote tcp "localhost:53"))',
      );
      expect(denyLocalhostIndex).toBeGreaterThan(0);
      expect(allowUdp53Index).toBeGreaterThan(denyLocalhostIndex);
      expect(allowTcp53Index).toBeGreaterThan(denyLocalhostIndex);

      expect(hasLoopbackNameserver("nameserver 1.1.1.1\nnameserver 8.8.8.8\n")).toBe(false);
      expect(hasLoopbackNameserver("nameserver 100.100.100.100\n")).toBe(false);
      expect(hasLoopbackNameserver("# nameserver 127.0.0.1\nnameserver 1.1.1.1\n")).toBe(false);
      expect(hasLoopbackNameserver("nameserver 127.0.0.1\n")).toBe(true);
      expect(hasLoopbackNameserver("nameserver 127.0.0.53\n")).toBe(true);
      expect(hasLoopbackNameserver("nameserver ::1\n")).toBe(true);
      expect(hasLoopbackNameserver("nameserver ::ffff:127.0.0.1\n")).toBe(true);
      expect(hasLoopbackNameserver("nameserver ::1%lo0\n")).toBe(true);
    });

    it("escapes special characters and rejects invalid ports or unsafe paths", () => {
      const escaped = generateCloudflaredSandboxProfile({
        port: 3773,
        executablePaths: ['/tmp/dir "quoted"\\cloudflared', '/tmp/dir "quoted"\\cloudflared'],
      });
      expect(escaped).toContain('(literal "/tmp/dir \\"quoted\\"\\\\cloudflared")');

      expect(() => generateCloudflaredSandboxProfile({ port: 0 })).toThrow(RangeError);
      expect(() => generateCloudflaredSandboxProfile({ port: 65_536 })).toThrow(RangeError);
      expect(() => generateCloudflaredSandboxProfile({ port: 3773.5 })).toThrow(RangeError);
      expect(() =>
        generateCloudflaredSandboxProfile({
          port: 3773,
          executablePaths: ["/tmp/bad\npath"],
        }),
      ).toThrow(RangeError);
      expect(() =>
        generateCloudflaredSandboxProfile({
          port: 3773,
          executablePaths: ["/tmp/bad\x00path"],
        }),
      ).toThrow(RangeError);
    });
  });

  describe("prepareManagedTunnelConfinement (F5)", () => {
    it.effect(
      "returns a failure result instead of throwing when a path has control characters",
      () =>
        Effect.gen(function* () {
          const neverCalled = () => Effect.die("self-test should not run");
          const badExec = yield* prepareManagedTunnelConfinement({
            originPort: 41234,
            executablePath: "/tmp/bad\ncloudflared",
            confinement: {
              platform: "darwin",
              sandboxExecPath: "/usr/bin/sandbox-exec",
              resolveExecutablePaths: (p) => Effect.succeed([p]),
              allowLoopbackDns: () => false,
              runSelfTest: neverCalled,
            },
          });
          expect(badExec.ok).toBe(false);
          if (!badExec.ok) {
            expect(badExec.reason).toContain("control");
          }

          const badControl = yield* prepareManagedTunnelConfinement({
            originPort: 41234,
            executablePath: "/opt/homebrew/bin/cloudflared",
            controlDir: "/tmp/bad\x00dir",
            confinement: {
              platform: "darwin",
              sandboxExecPath: "/usr/bin/sandbox-exec",
              resolveExecutablePaths: (p) => Effect.succeed([p]),
              allowLoopbackDns: () => false,
              runSelfTest: neverCalled,
            },
          });
          expect(badControl.ok).toBe(false);
          if (!badControl.ok) {
            expect(badControl.reason).toContain("control");
          }
        }),
    );
  });

  describe("runConfinementSelfTest", () => {
    const makeShortControlDir = Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const platform = yield* HostProcess.Platform;
      return yield* fs.makeTempDirectoryScoped({
        ...(platform === "win32" ? {} : { directory: "/tmp" }),
        prefix: "t3-cf-",
      });
    });

    it.effect("passes only when the main port connects and both canaries stay untouched", () =>
      Effect.gen(function* () {
        const controlDir = yield* makeShortControlDir;
        yield* TestClock.setTime(Date.parse("2026-11-28T23:00:00.000Z"));

        const probedTargets: Array<string> = [];
        let observedUnixPath: string | null = null;
        const fakeProber: ConfinementProber = ({ target }) =>
          Effect.sync(() => {
            if (target.kind === "tcp") {
              probedTargets.push(`tcp:${target.port}`);
              return { connected: target.port === 41234 };
            }
            observedUnixPath = target.socketPath;
            probedTargets.push("unix");
            return { connected: false };
          });

        const result = yield* runConfinementSelfTest({
          mainPort: 41234,
          profile: generateCloudflaredSandboxProfile({ port: 41234 }),
          prober: fakeProber,
          controlDir,
          platform: "darwin",
          checkBinaries: () => true,
        });

        expect(result).toEqual({
          passed: true,
          checkedAt: "2026-11-28T23:00:00.000Z",
          mainPort: 41234,
          mainPortConnected: true,
          tcpCanaryUntouched: true,
          unixCanaryUntouched: true,
        });
        expect(probedTargets).toHaveLength(3);
        expect(probedTargets[0]).toBe("tcp:41234");
        expect(probedTargets[2]).toBe("unix");
        // Canary socket file must be cleaned up after the self-test finishes.
        expect(observedUnixPath).not.toBeNull();
        expect(NodeFS.existsSync(observedUnixPath!)).toBe(false);
      }).pipe(Effect.provide(Layer.merge(NodeServices.layer, TestClock.layer()))),
    );

    it.effect("fails when the main port probe does not connect", () =>
      Effect.gen(function* () {
        const controlDir = yield* makeShortControlDir;
        const fakeProber: ConfinementProber = () => Effect.succeed({ connected: false });
        const result = yield* runConfinementSelfTest({
          mainPort: 41234,
          profile: generateCloudflaredSandboxProfile({ port: 41234 }),
          prober: fakeProber,
          controlDir,
          platform: "darwin",
          checkBinaries: () => true,
        });

        expect(result.passed).toBe(false);
        expect(result.mainPortConnected).toBe(false);
        expect(result.tcpCanaryUntouched).toBe(true);
        expect(result.unixCanaryUntouched).toBe(true);
      }).pipe(Effect.provide(NodeServices.layer)),
    );

    it.effect(
      "fails when the TCP canary receives a connection even if the probe reports false",
      () =>
        Effect.gen(function* () {
          const controlDir = yield* makeShortControlDir;
          const fakeProber: ConfinementProber = ({ target }) =>
            Effect.gen(function* () {
              if (target.kind === "tcp" && target.port === 41234) {
                return { connected: true };
              }
              if (target.kind === "tcp") {
                yield* Effect.promise(() => connectTcp(target.port));
                return { connected: false };
              }
              return { connected: false };
            });

          const result = yield* runConfinementSelfTest({
            mainPort: 41234,
            profile: generateCloudflaredSandboxProfile({ port: 41234 }),
            prober: fakeProber,
            controlDir,
            platform: "darwin",
            checkBinaries: () => true,
          });

          expect(result.passed).toBe(false);
          expect(result.mainPortConnected).toBe(true);
          expect(result.tcpCanaryUntouched).toBe(false);
          expect(result.unixCanaryUntouched).toBe(true);
        }).pipe(Effect.provide(NodeServices.layer)),
    );

    it.effect(
      "fails when the Unix canary receives a connection even if the probe reports false",
      () =>
        Effect.gen(function* () {
          const controlDir = yield* makeShortControlDir;
          const fakeProber: ConfinementProber = ({ target }) =>
            Effect.gen(function* () {
              if (target.kind === "tcp") {
                return { connected: target.port === 41234 };
              }
              yield* Effect.promise(() => connectUnix(target.socketPath));
              return { connected: false };
            });

          const result = yield* runConfinementSelfTest({
            mainPort: 41234,
            profile: generateCloudflaredSandboxProfile({ port: 41234 }),
            prober: fakeProber,
            controlDir,
            platform: "darwin",
            checkBinaries: () => true,
          });

          expect(result.passed).toBe(false);
          expect(result.mainPortConnected).toBe(true);
          expect(result.tcpCanaryUntouched).toBe(true);
          expect(result.unixCanaryUntouched).toBe(false);
        }).pipe(Effect.provide(NodeServices.layer)),
    );

    it.effect("fails on non-macOS platforms and when sandbox-exec is missing", () =>
      Effect.gen(function* () {
        const neverCalled: ConfinementProber = () => Effect.die("prober should not run");

        const nonMac = yield* runConfinementSelfTest({
          mainPort: 41234,
          profile: generateCloudflaredSandboxProfile({ port: 41234 }),
          prober: neverCalled,
          platform: "linux",
          checkBinaries: () => true,
        });
        expect(nonMac.passed).toBe(false);
        expect(nonMac.reason).toContain("linux");

        const missingBinaries = yield* runConfinementSelfTest({
          mainPort: 41234,
          profile: generateCloudflaredSandboxProfile({ port: 41234 }),
          prober: neverCalled,
          platform: "darwin",
          checkBinaries: () => false,
        });
        expect(missingBinaries.passed).toBe(false);
        expect(missingBinaries.reason).toContain("sandbox-exec");
      }),
    );

    it.effect("passes end-to-end with real macOS sandbox-exec and /usr/bin/nc", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) !== "darwin") {
          return;
        }
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const controlDir = yield* makeShortControlDir;
        const mainServer = yield* Effect.acquireRelease(
          Effect.promise(() => openEphemeralTcpServer()),
          (server) => Effect.promise(() => server.close()).pipe(Effect.ignore),
        );

        const profile = generateCloudflaredSandboxProfile({ port: mainServer.port });
        const result = yield* runConfinementSelfTest({
          mainPort: mainServer.port,
          profile,
          prober: makeSandboxExecProber(spawner),
          controlDir: NodePath.join(controlDir, "control"),
        });

        expect(result.passed).toBe(true);
        expect(result.mainPortConnected).toBe(true);
        expect(result.tcpCanaryUntouched).toBe(true);
        expect(result.unixCanaryUntouched).toBe(true);
      }).pipe(Effect.provide(NodeServices.layer)),
    );
  });
});
