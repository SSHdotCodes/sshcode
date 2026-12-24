/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off globalTimers:off globalFetch:off preferSchemaOverJson:off - Standalone benchmark that drives headless Chromium.
//
// What the window costs while nobody touches it: CPU of the renderer and GPU processes, frames
// drawn per second and how much of the window each frame repaints, for a still chat, a working
// chat, and a still chat with agents working behind it. Give two builds to compare them; they
// take turns on one server. The window stays hidden.
//
//   node scripts/performance/seed-ui-home.ts /tmp/ui-home 0.25
//   node scripts/performance/ui-bench-server.ts /tmp/ui-home 38211
//   node scripts/performance/window-cost.ts /tmp/ui-home 38211 --build before=/tmp/a --build after=/tmp/b
//     [--rounds 3] [--seconds 6] [--agents 20] [--only "still|working"] [--animations]
//     [--style "no glow=[data-row-glow]{animation:none}"]   also measures with that CSS added
//     [--unfocused]   as when the window is in view but another app is in front
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { type CDPSession, chromium, type Page } from "playwright-core";

const { positionals, values: options } = NodeUtil.parseArgs({
  allowPositionals: true,
  options: {
    build: { type: "string", multiple: true },
    rounds: { type: "string", default: "3" },
    seconds: { type: "string", default: "6" },
    agents: { type: "string", default: "20" },
    only: { type: "string" },
    animations: { type: "boolean", default: false },
    trace: { type: "string" },
    style: { type: "string", multiple: true },
    unfocused: { type: "boolean", default: false },
  },
});
const [home, serverPort] = positionals;
if (!home || !serverPort || !options.build?.length) {
  throw new Error("Usage: window-cost.ts <seeded-folder> <port> --build name=folder …");
}
const seconds = Number(options.seconds);
const CHROME = [
  "/usr/bin/google-chrome",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].find((path) => NodeFS.existsSync(path));
const TYPES: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm",
  ".json": "application/json",
};

/** Serves one build's files and passes everything else to the shared server. */
async function serveBuild(directory: string): Promise<string> {
  const upstream = { host: "127.0.0.1", port: Number(serverPort) };
  const server = NodeHttp.createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://x").pathname;
    if (/^\/(api|oauth|ws|mcp|\.well-known)(\/|$)/.test(path)) {
      const proxied = NodeHttp.request(
        { ...upstream, method: request.method, path: request.url, headers: request.headers },
        (reply) => {
          response.writeHead(reply.statusCode ?? 502, reply.headers);
          reply.pipe(response);
        },
      );
      proxied.on("error", () => response.destroy());
      request.pipe(proxied);
      return;
    }
    const file = NodePath.join(directory, path);
    const found =
      file.startsWith(directory) && NodeFS.existsSync(file) && NodeFS.statSync(file).isFile();
    const served = found ? file : NodePath.join(directory, "index.html");
    response.writeHead(200, {
      "content-type": TYPES[NodePath.extname(served)] ?? "application/octet-stream",
    });
    NodeFS.createReadStream(served).pipe(response);
  });
  server.on("upgrade", (request, socket, head) => {
    const proxied = NodeHttp.request({ ...upstream, path: request.url, headers: request.headers });
    proxied.on("upgrade", (reply, upstreamSocket, upstreamHead) => {
      const lines = Object.entries(reply.headers).map(([name, value]) => `${name}: ${value}`);
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n${lines.join("\r\n")}\r\n\r\n`);
      upstreamSocket.write(head);
      socket.write(upstreamHead);
      upstreamSocket.pipe(socket).pipe(upstreamSocket);
      upstreamSocket.on("error", () => socket.destroy());
      socket.on("error", () => upstreamSocket.destroy());
    });
    proxied.on("error", () => socket.destroy());
    proxied.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("No port");
  return `http://127.0.0.1:${address.port}`;
}

async function openBuild(name: string, directory: string) {
  const origin = await serveBuild(NodePath.resolve(directory));
  const browser = await chromium.launch({
    ...(CHROME === undefined ? {} : { executablePath: CHROME }),
    headless: true,
    args: [
      "--disable-extensions",
      "--disable-background-networking",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    ],
  });
  const context = await browser.newContext({
    viewport: { width: 1512, height: 945 },
    deviceScaleFactor: 2,
    colorScheme: "dark",
  });
  await context.addInitScript(() => {
    localStorage.setItem(
      "t3code:client-settings:v1",
      JSON.stringify({ onboardingCompletedAt: "2026-10-26T00:00:00.000Z" }),
    );
  });
  context.setDefaultTimeout(8_000);
  const page = await context.newPage();
  const statePath = NodePath.join(home!, "browser-state.json");
  if (NodeFS.existsSync(statePath)) {
    await context.addCookies(JSON.parse(NodeFS.readFileSync(statePath, "utf8")).cookies);
    await page.goto(origin);
  } else {
    const pairing = JSON.parse(NodeFS.readFileSync(NodePath.join(home!, "pairing.json"), "utf8"));
    await page.goto(`${origin}/pair#token=${encodeURIComponent(pairing.credential)}`);
  }
  await page.waitForSelector("[data-sidebar-thread-row]", { timeout: 60_000 });
  await context.storageState({ path: statePath });
  const cdp = await browser.newBrowserCDPSession();
  const pageCdp = await context.newCDPSession(page);
  return { name, browser, page, cdp, pageCdp };
}
type Build = Awaited<ReturnType<typeof openBuild>>;

/** CPU seconds of the busiest renderer and of the GPU process so far. */
async function cpu(cdp: CDPSession) {
  const { processInfo } = await cdp.send("SystemInfo.getProcessInfo");
  const of = (type: string) =>
    Math.max(
      0,
      ...processInfo.filter((entry) => entry.type === type).map((entry) => entry.cpuTime),
    );
  return { renderer: of("renderer"), gpu: of("GPU") };
}

/** Frames drawn during a short trace, and the share of the window each one repainted. */
async function frames(build: Build, ms: number) {
  const events: Array<{ name: string; ph: string; pid: number; args: Record<string, any> }> = [];
  const collect = (chunk: { value: unknown[] }) => events.push(...(chunk.value as typeof events));
  build.cdp.on("Tracing.dataCollected", collect);
  await build.cdp.send("Tracing.start", {
    traceConfig: { includedCategories: ["viz", "cc", "blink.animations", "devtools.timeline"] },
    transferMode: "ReportEvents",
  });
  await new Promise((resolve) => setTimeout(resolve, ms));
  const done = new Promise<void>((resolve) =>
    build.cdp.once("Tracing.tracingComplete", () => resolve()),
  );
  await build.cdp.send("Tracing.end");
  await done;
  build.cdp.off("Tracing.dataCollected", collect);
  if (options.trace) NodeFS.writeFileSync(options.trace, JSON.stringify(events));
  const count = (name: string) =>
    events.filter((event) => event.name === name && event.ph !== "E").length / (ms / 1000);
  const damage = events.flatMap((event) => {
    const [, width, height] = / (\d+)x(\d+)$/.exec(event.args?.root_damage_rect ?? "") ?? [];
    return width ? [(Number(width) * Number(height)) / (1512 * 945)] : [];
  });
  return {
    drawn: count("DirectRenderer::DrawFrame") || count("Display::DrawAndSwap"),
    "window %": (100 * damage.reduce((sum, share) => sum + share, 0)) / Math.max(1, damage.length),
    passes:
      count("DirectRenderer::DrawRenderPass") / Math.max(1, count("DirectRenderer::DrawFrame")),
    paints: count("Paint"),
    styles: count("UpdateLayoutTree"),
    animationFrames: count("FireAnimationFrame"),
  };
}

const ROW = "[data-sidebar-thread-row]";
const EDITOR = '.composer-tiptap[contenteditable="true"]';
async function send(page: Page, text: string) {
  const editor = page.locator(`${EDITOR}:visible`).first();
  await editor.click();
  await page.keyboard.insertText(text);
  await page.keyboard.press("Enter");
}
async function openRow(page: Page, index: number) {
  await page.locator(ROW).nth(index).click();
  await page.waitForSelector(`${EDITOR}:visible`);
  await page.waitForTimeout(700);
}
async function startAgents(page: Page, prompt: string, count: number) {
  for (let index = 0; index < count; index += 1) {
    await page.keyboard.press("Escape");
    await openRow(page, 3 + index);
    await send(page, prompt);
    await page.waitForTimeout(150);
  }
}

const builds: Build[] = [];
for (const spec of options.build) {
  const [name, directory] = spec.split("=") as [string, string];
  builds.push(await openBuild(name, directory));
}
const median = (values: number[]) =>
  values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)]!;

const wanted = (name: string) => !options.only || new RegExp(options.only).test(name);
async function measure(scenario: string) {
  if (options.unfocused) {
    for (const build of builds) {
      await build.pageCdp.send("Emulation.setFocusEmulationEnabled", { enabled: false });
      const focused = await build.page.evaluate(() => {
        // A headless window never loses focus by itself, so say what a real one would.
        Object.defineProperty(document, "hasFocus", { configurable: true, value: () => false });
        window.dispatchEvent(new Event("blur"));
        return document.hasFocus();
      });
      if (focused) throw new Error("The window still has focus.");
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const variants = builds.flatMap((build) => [
    { build, label: build.name, css: "" },
    ...(options.style ?? []).map((style) => ({
      build,
      label: style.slice(0, style.indexOf("=")),
      css: style.slice(style.indexOf("=") + 1),
    })),
  ]);
  const results = new Map(variants.map((variant) => [variant, [] as Record<string, number>[]]));
  for (let round = 0; round < Number(options.rounds); round += 1) {
    for (const variant of round % 2 ? variants.toReversed() : variants) {
      const { build, css } = variant;
      await build.page.evaluate((text) => {
        const sheet = document.querySelector("#window-cost") ?? document.createElement("style");
        sheet.id = "window-cost";
        sheet.textContent = text;
        document.head.append(sheet);
      }, css);
      if (options.style) await build.page.waitForTimeout(400);
      const before = await cpu(build.cdp);
      const startedAt = Date.now();
      await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
      const after = await cpu(build.cdp);
      const elapsed = (Date.now() - startedAt) / 1000;
      results.get(variant)!.push({
        renderer: (100 * (after.renderer - before.renderer)) / elapsed,
        gpu: (100 * (after.gpu - before.gpu)) / elapsed,
        ...(await frames(build, 1500)),
      });
    }
  }
  for (const [{ build, label }, rows] of results) {
    const line = Object.keys(rows[0]!)
      .map(
        (key) =>
          `${key} ${median(rows.map((row) => row[key]!))
            .toFixed(1)
            .padStart(6)}`,
      )
      .join("  ");
    console.log(`${scenario.padEnd(30)} ${label.padEnd(16)} ${line}`);
    if (options.animations) {
      console.log(
        JSON.stringify(
          await build.page.evaluate(() => {
            const seen: Record<string, number> = {};
            for (const animation of document.getAnimations()) {
              if (animation.playState !== "running") continue;
              const name = (animation as CSSAnimation).animationName ?? "script";
              seen[name] = (seen[name] ?? 0) + 1;
            }
            return seen;
          }),
        ),
      );
    }
  }
}

/** The chat that stays finished: found again by its title, as working chats move up the list. */
const stillTitle = (await builds[0]!.page.locator(ROW).nth(1).innerText())
  .split("\n")
  .find((line) => line.trim().length > 3)!;
async function openStill(page: Page) {
  const row = page.locator(ROW, { hasText: stillTitle }).first();
  // Working chats push it down a list that only mounts what is near the view.
  for (let step = 0; step < 12 && (await row.count()) === 0; step += 1) {
    await page.locator(ROW).last().hover();
    await page.mouse.wheel(0, 500);
    await page.waitForTimeout(120);
  }
  await row.click();
  await page.waitForSelector(`${EDITOR}:visible`);
  await page.waitForTimeout(700);
}
for (const build of builds) await openStill(build.page);
await new Promise((resolve) => setTimeout(resolve, 3000));
console.log(`still chat is "${stillTitle}"`);
if (wanted("still chat")) await measure("still chat");
if (wanted("working chat")) {
  for (const build of builds) await openRow(build.page, 2);
  await send(builds[0]!.page, "qa:wait");
  await new Promise((resolve) => setTimeout(resolve, 2500));
  await measure("working chat, silent");
}
if (wanted("agents behind")) {
  await startAgents(builds[0]!.page, "qa:stream", Number(options.agents));
  for (const build of builds) await openStill(build.page);
  await measure(`still chat, ${options.agents} agents behind`);
}
for (const build of builds) await build.browser.close();
process.exit(0);
