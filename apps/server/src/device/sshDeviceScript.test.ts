// @effect-diagnostics nodeBuiltinImport:off globalFetchInEffect:off globalFetch:off - verifies generated remote scripts using real shell and Node processes.
import * as Effect from "effect/Effect";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { quoteRemoteArg, remoteDeviceEnvironment, remoteDeviceScript } from "./sshDeviceScript.ts";
import { AGENT_DEVICE_VERSION, DEVICE_HUB_VERSION } from "./DeviceToolchain.ts";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);

it.effect("finds Android Studio Java for a non-interactive SSH session", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    yield* Effect.promise(async () => {
      const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ssh-java-"));
      try {
        const javaHome = NodePath.join(home, ".local/opt/android-studio/jbr");
        await NodeFSP.mkdir(NodePath.join(javaHome, "bin"), { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(javaHome, "bin/java"),
          "#!/bin/sh\necho test-java\n",
          { mode: 0o755 },
        );
        const result = await exec("/bin/sh", ["-c", `${remoteDeviceEnvironment}\njava`], {
          env: { HOME: home, PATH: "/nonexistent", JAVA_HOME: "" },
        });
        expect(result.stdout.trim()).toBe("test-java");
      } finally {
        await NodeFSP.rm(home, { recursive: true, force: true });
      }
    });
  }),
);

it.effect("preserves shell metacharacters and newlines in remote arguments", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    yield* Effect.promise(async () => {
      const value = "quotes ' \" ; $(echo expanded) $HOME\nnext line";
      const result = await exec("sh", ["-c", `printf %s ${quoteRemoteArg(value)}`]);
      expect(result.stdout).toBe(value);
    });
  }),
);

it.effect("a damaged hub file never makes a stop end anything but a hub", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    yield* Effect.promise(async () => {
      const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-remote-hub-"));
      try {
        const state = NodePath.join(home, ".t3/device/hosts/one");
        await NodeFSP.mkdir(state, { recursive: true });
        const script = NodePath.join(home, "stop.cjs");
        // The group of process 1 is every process of this user: signals are only written down.
        await NodeFSP.writeFile(
          script,
          `const sent = []; process.kill = (pid, signal) => { sent.push([pid, signal]); throw Object.assign(new Error(), { code: "ESRCH" }); };
process.on("exit", () => console.log(JSON.stringify(sent)));
${remoteDeviceScript("one", "stop")}`,
        );
        for (const pid of [1, 0, -1]) {
          const hub = { owner: "one", pid, port: "", entryPath: "" };
          await NodeFSP.writeFile(NodePath.join(state, "hub.json"), JSON.stringify(hub));
          const result = await exec(process.execPath, [script], {
            env: { ...process.env, HOME: home },
          });
          expect(JSON.parse(result.stdout), `pid ${pid}`).toEqual([]);
        }
      } finally {
        await NodeFSP.rm(home, { recursive: true, force: true });
      }
    });
  }),
);

describe("remote helper lifecycle", () => {
  it.effect("reuses its own healthy helpers and stops only its own runtime", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      yield* Effect.promise(async () => {
        const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-remote-script-"));
        const bin = NodePath.join(home, "bin");
        await NodeFSP.mkdir(bin);
        const template = NodePath.join(home, "hub-template");
        await NodeFSP.writeFile(
          NodePath.join(bin, "npm"),
          `#!${process.execPath}\nconst fs=require('node:fs');const args=process.argv.slice(2);if(args[0]==='--version'){console.log('10.0.0');process.exit(0);}fs.cpSync(${JSON.stringify(template)},args[args.indexOf('--prefix')+1],{recursive:true});`,
          { mode: 0o755 },
        );
        await NodeFSP.writeFile(NodePath.join(bin, "adb"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        const root = NodePath.join(home, ".t3/device");
        const hubDir = NodePath.join(root, `tools/expo-device-hub@${DEVICE_HUB_VERSION}`);
        const agentDir = NodePath.join(root, `tools/agent-device@${AGENT_DEVICE_VERSION}`);
        const hub = NodePath.join(hubDir, "node_modules/expo-device-hub/dist/server/cli.mjs");
        const agent = NodePath.join(agentDir, "node_modules/agent-device/bin/agent-device.mjs");
        await NodeFSP.mkdir(NodePath.join(hubDir, "node_modules/expo-device-hub/dist/server"), {
          recursive: true,
        });
        await NodeFSP.mkdir(NodePath.join(agentDir, "node_modules/agent-device/bin"), {
          recursive: true,
        });
        await NodeFSP.writeFile(NodePath.join(hubDir, ".install-complete"), DEVICE_HUB_VERSION);
        await NodeFSP.writeFile(NodePath.join(agentDir, ".install-complete"), AGENT_DEVICE_VERSION);
        await NodeFSP.writeFile(
          hub,
          `import http from 'node:http'; import fs from 'node:fs';
if(fs.existsSync('fail-start-once')) {fs.unlinkSync('fail-start-once');process.exit(1);}
const args=process.argv.slice(2); const port=Number(args[args.indexOf('--port')+1]);
const token=args.includes('--require-token')?(await import('node:crypto')).randomBytes(32).toString('base64url'):null;
http.createServer((req,res)=>{
  if(req.url!=='/readyz'&&token&&req.headers.authorization!=='Bearer '+token){res.statusCode=401;res.end('unauthorized');return;}
  res.statusCode=fs.existsSync('unhealthy-'+process.pid)?503:200;res.end('ok');
}).listen(port,'127.0.0.1',()=>{ if(token) console.log('Device hub: http://localhost:'+port+'/?token='+token); });`,
        );
        await NodeFSP.writeFile(
          agent,
          `import fs from 'node:fs'; import path from 'node:path'; import http from 'node:http'; import {spawn} from 'node:child_process';
const args=process.argv.slice(2);
const state=process.env.AGENT_DEVICE_STATE_DIR || args[args.indexOf('--state-dir')+1];
const file=path.join(state,'daemon.json');
if(args[0]==='daemon') { const data=JSON.parse(fs.readFileSync(file,'utf8')); fs.writeFileSync(path.join(state,'stopped-agent'),String(data.pid)); try {process.kill(data.pid,'SIGTERM')} catch {} }
else if(args[0]==='serve') { const server=http.createServer((req,res)=>{res.statusCode=fs.existsSync(path.join(state,'unhealthy-agent-'+process.pid))?503:200;res.end('ok');}); server.listen(0,'127.0.0.1',()=>{fs.writeFileSync(file,JSON.stringify({httpPort:server.address().port,pid:process.pid,token:'test'}));process.send?.('ready');process.disconnect?.();}); }
else { const child=spawn(process.execPath,[path.join(path.dirname(process.argv[1]),'daemon.mjs'),'serve'],{detached:true,stdio:['ignore','ignore','ignore','ipc'],env:process.env});await new Promise((resolve,reject)=>{child.once('message',resolve);child.once('error',reject);});child.unref(); }
`,
        );
        await NodeFSP.copyFile(agent, NodePath.join(NodePath.dirname(agent), "daemon.mjs"));
        const nextHubVersion = DEVICE_HUB_VERSION + "-upgrade";
        const nextAgentVersion = AGENT_DEVICE_VERSION + "-upgrade";
        let invocation = 0;
        const invoke = async (
          owner: string,
          mode: "probe" | "start" | "agent-start" | "stop-agent" | "stop",
          upgraded = false,
        ) => {
          const file = NodePath.join(home, `${owner}-${mode}-${invocation++}.cjs`);
          await NodeFSP.writeFile(
            file,
            `const originalKill = process.kill; process.kill = (pid, signal) => { if (signal === 'SIGTERM') require('node:fs').appendFileSync(${JSON.stringify(NodePath.join(home, "stops"))}, pid+'\\n'); return originalKill(pid, signal); };\n` +
              remoteDeviceScript(owner, mode)
                .replace(DEVICE_HUB_VERSION, upgraded ? nextHubVersion : DEVICE_HUB_VERSION)
                .replace(AGENT_DEVICE_VERSION, upgraded ? nextAgentVersion : AGENT_DEVICE_VERSION),
          );
          const result = await exec(process.execPath, [file], {
            env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` },
          });
          return result.stdout ? JSON.parse(result.stdout) : null;
        };
        const inventory = await invoke("one", "probe");
        expect(inventory.tools.hub.installedVersions).toEqual([DEVICE_HUB_VERSION]);
        expect(inventory.tools.hub.runningVersion).toBeNull();
        expect(inventory.tools.agent.installedVersions).toEqual([AGENT_DEVICE_VERSION]);
        await expect(NodeFSP.stat(NodePath.join(root, "hosts/one/hub.json"))).rejects.toThrow();
        await NodeFSP.cp(hubDir, template, { recursive: true });
        await NodeFSP.rm(NodePath.join(hubDir, ".install-complete"));
        const installLock = hubDir + ".lock";
        await NodeFSP.symlink("2147483647:exited-installer", installLock);
        await NodeFSP.mkdir(NodePath.join(root, "hosts/one"), { recursive: true });
        await NodeFSP.writeFile(NodePath.join(root, "hosts/one/fail-start-once"), "");
        // Unavailable advisory bookkeeping must not prevent either helper from starting.
        await NodeFSP.writeFile(NodePath.join(root, "tools/.maintenance-lock"), "blocked");
        await NodeFSP.writeFile(NodePath.join(root, "tools/.users"), "unwritable lease directory");
        try {
          const [manual, concurrent] = await Promise.all([
            invoke("one", "start"),
            invoke("one", "start"),
          ]);
          expect(concurrent.hubPort).toBe(manual.hubPort);
          // The hub's own token comes back to the server, works, and is kept out of hub.log.
          expect(manual.hubToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
          expect(concurrent.hubToken).toBe(manual.hubToken);
          const hubApi = (port: number, token?: string) =>
            fetch(`http://127.0.0.1:${port}/api/devices`, {
              headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
            }).then((response) => response.status);
          expect(await hubApi(manual.hubPort)).toBe(401);
          expect(await hubApi(manual.hubPort, `${manual.hubToken}x`)).toBe(401);
          expect(await hubApi(manual.hubPort, manual.hubToken)).toBe(200);
          const hubLog = await NodeFSP.readFile(NodePath.join(root, "hosts/one/hub.log"), "utf8");
          expect(hubLog).toContain("/?token=");
          expect(hubLog).not.toContain(manual.hubToken);
          const hubFile = NodePath.join(root, "hosts/one/hub.json");
          expect((await NodeFSP.stat(hubFile)).mode & 0o777).toBe(0o600);
          // A running hub recorded without a token (started before --require-token) is replaced once.
          const { token: _token, ...legacyHub } = JSON.parse(
            await NodeFSP.readFile(hubFile, "utf8"),
          );
          await NodeFSP.writeFile(hubFile, JSON.stringify(legacyHub), { mode: 0o600 });
          const replaced = await invoke("one", "start");
          expect(replaced.hubPort).not.toBe(manual.hubPort);
          expect(replaced.hubToken).not.toBe(manual.hubToken);
          expect(
            (await NodeFSP.readFile(NodePath.join(home, "stops"), "utf8")).trim().split("\n"),
          ).toContain(String(legacyHub.pid));
          expect(await hubApi(replaced.hubPort, replaced.hubToken)).toBe(200);
          expect((await invoke("one", "start")).hubPort).toBe(replaced.hubPort);
          expect(manual.daemonPort).toBeUndefined();
          await expect(
            NodeFSP.stat(NodePath.join(root, "hosts/one/daemon.json")),
          ).rejects.toThrow();
          const [first, concurrentAgent] = await Promise.all([
            invoke("one", "agent-start"),
            invoke("one", "agent-start"),
          ]);
          expect(concurrentAgent.hubPort).toBe(first.hubPort);
          expect(concurrentAgent.daemonPort).toBe(first.daemonPort);
          const running = await invoke("one", "probe");
          expect(running.tools.hub.runningVersion).toBe(DEVICE_HUB_VERSION);
          expect(running.tools.agent.runningVersion).toBe(AGENT_DEVICE_VERSION);
          const second = await invoke("two", "agent-start");
          const reused = await invoke("one", "agent-start");
          expect(reused.hubPort).toBe(first.hubPort);
          expect(reused.daemonPort).toBe(first.daemonPort);
          expect(second.hubPort).not.toBe(first.hubPort);
          expect(second.daemonPort).not.toBe(first.daemonPort);
          const firstHub = JSON.parse(
            await NodeFSP.readFile(NodePath.join(root, "hosts/one/hub.json"), "utf8"),
          );
          const secondHub = JSON.parse(
            await NodeFSP.readFile(NodePath.join(root, "hosts/two/hub.json"), "utf8"),
          );
          await NodeFSP.writeFile(NodePath.join(root, `hosts/one/unhealthy-${firstHub.pid}`), "");
          let repaired = await invoke("one", "agent-start");
          expect(repaired.hubPort).not.toBe(first.hubPort);
          const stopped = (await NodeFSP.readFile(NodePath.join(home, "stops"), "utf8"))
            .trim()
            .split("\n");
          expect(stopped).toContain(String(firstHub.pid));
          expect(stopped).not.toContain(String(secondHub.pid));
          const previousDaemon = JSON.parse(
            await NodeFSP.readFile(NodePath.join(root, "hosts/one/daemon.json"), "utf8"),
          );
          for (const [source, name, version] of [
            [hubDir, "expo-device-hub", nextHubVersion],
            [agentDir, "agent-device", nextAgentVersion],
          ]) {
            const destination = NodePath.join(root, `tools/${name}@${version}`);
            await NodeFSP.cp(source!, destination, { recursive: true });
            await NodeFSP.writeFile(NodePath.join(destination, ".install-complete"), version!);
          }
          const upgraded = await invoke("one", "agent-start", true);
          expect(upgraded.entryPath).toContain(nextAgentVersion);
          const upgradedHub = JSON.parse(
            await NodeFSP.readFile(NodePath.join(root, "hosts/one/hub.json"), "utf8"),
          );
          expect(upgradedHub.entryPath).toContain(nextHubVersion);
          const upgradedDaemon = JSON.parse(
            await NodeFSP.readFile(NodePath.join(root, "hosts/one/daemon.json"), "utf8"),
          );
          expect(upgradedDaemon.pid).not.toBe(previousDaemon.pid);
          expect(await invoke("one", "agent-start", true)).toEqual(upgraded);
          await NodeFSP.writeFile(
            NodePath.join(root, `hosts/one/unhealthy-agent-${upgradedDaemon.pid}`),
            "",
          );
          repaired = await invoke("one", "agent-start", true);
          expect(
            await NodeFSP.readFile(NodePath.join(root, "hosts/one/stopped-agent"), "utf8"),
          ).toBe(String(upgradedDaemon.pid));
          expect(repaired.daemonPort).not.toBe(upgraded.daemonPort);
          // Stop still uses the recorded entry when a future pinned package is not installed yet.
          const originalScript = remoteDeviceScript("one", "stop-agent");
          const upgradedStop = NodePath.join(home, "upgraded-stop.cjs");
          await NodeFSP.writeFile(
            upgradedStop,
            originalScript.replace(AGENT_DEVICE_VERSION, "999.0.0"),
          );
          await exec(process.execPath, [upgradedStop], {
            env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` },
          });
          const daemon = JSON.parse(
            await NodeFSP.readFile(NodePath.join(root, "hosts/one/daemon.json"), "utf8"),
          );
          expect(
            await NodeFSP.readFile(NodePath.join(root, "hosts/one/stopped-agent"), "utf8"),
          ).toBe(String(daemon.pid));
          expect((await fetch(`http://127.0.0.1:${repaired.hubPort}/readyz`)).ok).toBe(true);
          await invoke("one", "stop");
          expect((await fetch(`http://127.0.0.1:${second.hubPort}/readyz`)).ok).toBe(true);
          expect(
            JSON.parse(await NodeFSP.readFile(NodePath.join(root, "hosts/two/hub.json"), "utf8"))
              .owner,
          ).toBe("two");
        } finally {
          await invoke("one", "stop").catch(() => {});
          await invoke("two", "stop").catch(() => {});
          await NodeFSP.rm(home, { recursive: true, force: true });
        }
      });
    }),
  );

  it.effect(
    "protects hub.log (0600), tightens existing state dir (0700), and scrubs token on crash",
    () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        yield* Effect.promise(async () => {
          const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-remote-perms-"));
          const bin = NodePath.join(home, "bin");
          await NodeFSP.mkdir(bin);
          await NodeFSP.writeFile(NodePath.join(bin, "adb"), "#!/bin/sh\nexit 0\n", {
            mode: 0o755,
          });
          const root = NodePath.join(home, ".t3/device");
          const hubDir = NodePath.join(root, `tools/expo-device-hub@${DEVICE_HUB_VERSION}`);
          const hub = NodePath.join(hubDir, "node_modules/expo-device-hub/dist/server/cli.mjs");
          await NodeFSP.mkdir(NodePath.join(hubDir, "node_modules/expo-device-hub/dist/server"), {
            recursive: true,
          });
          await NodeFSP.writeFile(NodePath.join(hubDir, ".install-complete"), DEVICE_HUB_VERSION);
          const leakedToken = "A".repeat(43);
          await NodeFSP.writeFile(
            hub,
            `import http from 'node:http'; import fs from 'node:fs';
const args=process.argv.slice(2); const port=Number(args[args.indexOf('--port')+1]);
if(fs.existsSync('crash-after-print')) {
  console.log('Device hub: http://localhost:'+port+'/?token=${leakedToken}');
  process.exit(1);
}
http.createServer((req,res)=>{ res.statusCode=200; res.end('ok'); }).listen(port,'127.0.0.1',()=>{
  console.log('Device hub: http://localhost:'+port+'/?token=${"B".repeat(43)}');
});`,
          );
          // Simulate an existing host directory created with looser permissions.
          const stateDir = NodePath.join(root, "hosts/legacy");
          await NodeFSP.mkdir(stateDir, { recursive: true });
          await NodeFSP.chmod(stateDir, 0o755);
          const runMode = async (mode: "start" | "stop") => {
            const scriptPath = NodePath.join(home, `${mode}.cjs`);
            await NodeFSP.writeFile(scriptPath, remoteDeviceScript("legacy", mode));
            return exec(process.execPath, [scriptPath], {
              env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` },
            });
          };
          try {
            await runMode("start");
            const stateDirMode = (await NodeFSP.stat(stateDir)).mode & 0o777;
            const hubLogMode =
              (await NodeFSP.stat(NodePath.join(stateDir, "hub.log"))).mode & 0o777;
            await runMode("stop");
            await NodeFSP.writeFile(NodePath.join(stateDir, "crash-after-print"), "");
            await expect(runMode("start")).rejects.toThrow();
            const logAfterCrash = await NodeFSP.readFile(
              NodePath.join(stateDir, "hub.log"),
              "utf8",
            );
            expect({
              stateDirMode,
              hubLogMode,
              crashLogContainsToken: logAfterCrash.includes(leakedToken),
            }).toEqual({
              stateDirMode: 0o700,
              hubLogMode: 0o600,
              crashLogContainsToken: false,
            });
          } finally {
            await runMode("stop").catch(() => {});
            await NodeFSP.rm(home, { recursive: true, force: true });
          }
        });
      }),
  );

  it.effect("escalates to SIGKILL when a hub ignores SIGTERM so stop never leaks it", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      yield* Effect.promise(async () => {
        const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-remote-sigkill-"));
        const bin = NodePath.join(home, "bin");
        await NodeFSP.mkdir(bin);
        await NodeFSP.writeFile(NodePath.join(bin, "adb"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        const root = NodePath.join(home, ".t3/device");
        const hubDir = NodePath.join(root, `tools/expo-device-hub@${DEVICE_HUB_VERSION}`);
        const hub = NodePath.join(hubDir, "node_modules/expo-device-hub/dist/server/cli.mjs");
        await NodeFSP.mkdir(NodePath.join(hubDir, "node_modules/expo-device-hub/dist/server"), {
          recursive: true,
        });
        await NodeFSP.writeFile(NodePath.join(hubDir, ".install-complete"), DEVICE_HUB_VERSION);
        await NodeFSP.writeFile(
          hub,
          `import http from 'node:http';
process.on('SIGTERM', () => {});
const args=process.argv.slice(2); const port=Number(args[args.indexOf('--port')+1]);
http.createServer((req,res)=>{ res.statusCode=200; res.end('ok'); }).listen(port,'127.0.0.1',()=>{
  console.log('Device hub: http://localhost:'+port+'/?token=${"C".repeat(43)}');
});`,
        );
        const runMode = async (mode: "start" | "stop") => {
          const scriptPath = NodePath.join(home, `${mode}.cjs`);
          await NodeFSP.writeFile(scriptPath, remoteDeviceScript("stubborn", mode));
          return exec(process.execPath, [scriptPath], {
            env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` },
          });
        };
        let startedPid: number | null = null;
        try {
          await runMode("start");
          const record = JSON.parse(
            await NodeFSP.readFile(NodePath.join(root, "hosts/stubborn/hub.json"), "utf8"),
          ) as { pid: number };
          startedPid = record.pid;
          await runMode("stop");
          // After stop returns, the stubborn hub must no longer be alive.
          let alive = true;
          try {
            process.kill(startedPid, 0);
          } catch (error) {
            alive = (error as NodeJS.ErrnoException).code !== "ESRCH";
          }
          expect(alive).toBe(false);
        } finally {
          if (startedPid !== null) {
            try {
              process.kill(-startedPid, "SIGKILL");
            } catch {}
            try {
              process.kill(startedPid, "SIGKILL");
            } catch {}
          }
          await NodeFSP.rm(home, { recursive: true, force: true });
        }
      });
    }),
  );
});
