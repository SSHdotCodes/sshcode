// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off globalTimers:off - Headless window test launcher.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeEvents from "node:events";
import { launchBrowser, serveBuild } from "../performance/ui-build.ts";
import type { BrowserContext } from "playwright-core";

const performanceScript = (name: string) =>
  NodePath.resolve(import.meta.dirname, "../performance", name);
export const build = NodePath.resolve(
  process.env.WINDOW_BUILD ?? NodePath.join(import.meta.dirname, "../../apps/web/dist"),
);

async function freePort() {
  const socket = NodeNet.createServer().listen(0, "127.0.0.1");
  await NodeEvents.EventEmitter.once(socket, "listening");
  const address = socket.address();
  socket.close();
  await NodeEvents.EventEmitter.once(socket, "close");
  if (!address || typeof address === "string") throw new Error("No port");
  return address.port;
}

// ui-bench-server strips inherited credentials, blocks outgoing connections and forwards TERM
// to its own child. Wait for both to exit before reusing the port or removing the database.
function start(home: string, port: number) {
  const launcher = process.env.WINDOW_SERVER
    ? NodePath.resolve(process.env.WINDOW_SERVER, "scripts/performance/ui-bench-server.ts")
    : performanceScript("ui-bench-server.ts");
  const child = NodeChildProcess.spawn(process.execPath, [launcher, home, String(port)], {
    stdio: ["ignore", "pipe", "pipe"],
  });

  const exited = NodeEvents.EventEmitter.once(child, "exit");
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  };
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + String(chunk)).slice(-1500);
  });
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Sandbox startup timed out")), 120000);
    child.stdout.on("data", (chunk) => {
      if (String(chunk).includes("bench server ready")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("exit", () => {
      clearTimeout(timer);
      reject(new Error("Sandbox stopped during startup " + stderr));
    });
  });
  return { ready, stop };
}

export interface Computer {
  origin: string;
  stop: () => Promise<void>;
  home: string;
  signIn: string;
  restart: () => Promise<void>;
}

export interface Sandbox extends Computer {
  context: BrowserContext;
  second?: Computer;
}

async function computer(cleanup: AsyncDisposableStack, longChat: boolean): Promise<Computer> {
  const port = await freePort();
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "window-day-"));
  cleanup.defer(() => NodeFS.rmSync(home, { recursive: true, force: true }));
  NodeChildProcess.execFileSync(
    process.execPath,
    [
      performanceScript("seed-ui-home.ts"),
      // The CLI sees the physical working directory even when TMPDIR is a symlink.
      NodeFS.realpathSync(home),
      "--window-days",
      ...(longChat ? ["--long-chat"] : []),
    ],
    {
      env: { PATH: process.env.PATH, HOME: home, TMPDIR: home },
      timeout: 60000,
    },
  );
  let server = start(home, port);
  cleanup.defer(() => server.stop());
  await server.ready;
  const { origin, server: proxy } = await serveBuild(build, port);
  cleanup.defer(() => {
    proxy.close();
  });
  const pairing: { credential: string } = JSON.parse(
    NodeFS.readFileSync(NodePath.join(home, "pairing.json"), "utf8"),
  );
  return {
    home,
    origin,
    stop: () => server.stop(),
    signIn: origin + "/pair#token=" + encodeURIComponent(pairing.credential),
    async restart() {
      await server.stop();
      server = start(home, port);
      await server.ready;
    },
  };
}

export async function inSandbox<T>(
  play: (sandbox: Sandbox) => Promise<T>,
  longChat = false,
  pairedComputers = false,
) {
  NodeFS.accessSync(NodePath.join(build, "index.html"));
  await using cleanup = new AsyncDisposableStack();
  const primary = await computer(cleanup, longChat);
  const second = pairedComputers ? await computer(cleanup, false) : undefined;
  const browser = await launchBrowser(primary.home);
  cleanup.defer(() => browser.close());
  const context = await browser.newContext({
    viewport: { width: 1512, height: 945 },
    serviceWorkers: "block",
  });
  context.setDefaultTimeout(30000);
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== primary.origin && url.origin !== second?.origin) return route.abort();
    return route.continue();
  });
  await context.addInitScript((origin) => {
    if (location.origin !== origin) return;
    if (!localStorage.getItem("t3code:client-settings:v1"))
      localStorage.setItem(
        "t3code:client-settings:v1",
        JSON.stringify({
          planModeEnabled: true,
          onboardingCompletedAt: "2026-10-26T00:00:00.000Z",
        }),
      );
  }, primary.origin);
  return await play({ ...primary, context, ...(second && { second }) });
}
