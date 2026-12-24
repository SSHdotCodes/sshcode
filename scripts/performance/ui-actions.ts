/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off globalTimers:off preferSchemaOverJson:off - Standalone benchmark that drives headless Chromium.
//
// Times everyday actions in the window, from the key or click to the frame that shows the result,
// on production builds. Give two builds to compare them: they take turns, action by action, on
// the same server, so a busy machine slows both alike.
//
//   node scripts/performance/seed-ui-home.ts /tmp/ui-home
//   node scripts/performance/ui-bench-server.ts /tmp/ui-home 38211
//   node scripts/performance/ui-actions.ts /tmp/ui-home 38211 --build before=/tmp/a --build after=apps/web/dist
//     [--runs 7] [--only "new chat|send"] [--streams 5] [--out result.json] [--profile folder]
//     [--delay 100]   as on a server that far away (ms there and back): an action that slows by
//                     more than one delay waits for answers in a row
//     (--list names the actions; "memory" runs only when --only asks for it)
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";
import * as NodeUtil from "node:util";
import { type Browser, type CDPSession, chromium, type Page } from "playwright-core";

const { positionals, values: options } = NodeUtil.parseArgs({
  allowPositionals: true,
  options: {
    build: { type: "string", multiple: true },
    runs: { type: "string", default: "7" },
    only: { type: "string" },
    streams: { type: "string", default: "0" },
    out: { type: "string" },
    profile: { type: "string" },
    shots: { type: "string" },
    delay: { type: "string", default: "0" },
    list: { type: "boolean", default: false },
  },
});
const [home, serverPort] = positionals;
if (!home || !serverPort) throw new Error("Usage: ui-actions.ts <seeded-folder> <port> --build …");
const runs = Number(options.runs);

const CHROME = [
  "/usr/bin/google-chrome",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].find((path) => NodeFS.existsSync(path));
const TYPES: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
  ".json": "application/json",
};

/** Half the trip to a server further away; equal waits keep everything in order. */
const oneWay = Number(options.delay) / 2;
const travel = (arrive: () => void) => {
  if (oneWay > 0) setTimeout(arrive, oneWay);
  else arrive();
};
function carry(from: NodeStream.Duplex, to: NodeStream.Duplex) {
  if (oneWay === 0) {
    from.pipe(to);
    return;
  }
  from.on("data", (chunk) => travel(() => to.write(chunk)));
  from.on("end", () => travel(() => to.end()));
}

/** Serves one build's files and passes everything else to the shared server. */
async function serveBuild(directory: string): Promise<string> {
  const upstream = { host: "127.0.0.1", port: Number(serverPort) };
  const server = NodeHttp.createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://x").pathname;
    if (/^\/(api|oauth|ws|mcp|\.well-known)(\/|$)/.test(path)) {
      const proxied = NodeHttp.request(
        { ...upstream, method: request.method, path: request.url, headers: request.headers },
        (reply) => {
          travel(() => {
            response.writeHead(reply.statusCode ?? 502, reply.headers);
            reply.pipe(response);
          });
        },
      );
      proxied.on("error", () => response.destroy());
      travel(() => request.pipe(proxied));
      return;
    }
    const file = NodePath.join(directory, path);
    const found =
      file.startsWith(directory) && NodeFS.existsSync(file) && NodeFS.statSync(file).isFile();
    const served = found ? file : NodePath.join(directory, "index.html");
    response.writeHead(200, {
      "content-type": TYPES[NodePath.extname(served)] ?? "application/octet-stream",
      "cache-control": found && path.startsWith("/assets/") ? "max-age=31536000" : "no-cache",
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
      carry(upstreamSocket, socket);
      carry(socket, upstreamSocket);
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

interface Measured {
  /** From the input event to the frame that shows the first sign of a result, and all of it. */
  readonly first: number;
  readonly done: number;
  readonly longTasks: ReadonlyArray<number>;
}

/** Runs in the page: waits for one input event, then watches each frame for the result. */
function installWatcher() {
  const longTasks: Array<{ start: number; duration: number }> = [];
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      longTasks.push({ start: entry.startTime, duration: entry.duration });
    }
  }).observe({ type: "longtask" });
  // Resolves once the frame that is being drawn has been painted.
  const painted = () =>
    new Promise<number>((resolve) => {
      const channel = new MessageChannel();
      channel.port1.addEventListener("message", () => resolve(performance.now()));
      channel.port1.start();
      channel.port2.postMessage(0);
    });
  let armed: Promise<Measured> | null = null;
  let recording: { startedAt: number; last: number; worstFrame: number } | null = null;
  const seen = (selector: string) =>
    [...document.querySelectorAll<HTMLElement>(selector)].some((element) =>
      element.checkVisibility({ visibilityProperty: true }),
    );
  Object.assign(window, {
    __bench: {
      seen,
      arm(firstSource: string, doneSource: string, release: boolean) {
        const test = (source: string) =>
          new Function("seen", `return () => (${source})`)(seen) as () => boolean;
        const isFirst = test(firstSource);
        const isDone = test(doneSource);
        armed = new Promise((resolve, reject) => {
          const events = ["keydown", release ? "click" : "pointerdown", "wheel", "resize"] as const;
          const started = (event: Event) => {
            for (const name of events) window.removeEventListener(name, started, true);
            const startedAt = event.timeStamp;
            let first = 0;
            const look = () => {
              if (performance.now() - startedAt > 20_000) {
                reject(new Error(`No result: ${first ? doneSource : firstSource}`));
                return;
              }
              if (!first && isFirst()) {
                first = -1;
                void painted().then((now) => (first = now));
              }
              if (first && isDone()) {
                void painted().then((done) =>
                  // Work that was put off still counts, so watch a little longer.
                  setTimeout(
                    () =>
                      resolve({
                        first: (first > 0 ? first : done) - startedAt,
                        done: done - startedAt,
                        longTasks: longTasks
                          .filter((task) => task.start + task.duration > startedAt)
                          .map((task) => task.duration),
                      }),
                    400,
                  ),
                );
                return;
              }
              requestAnimationFrame(look);
            };
            requestAnimationFrame(look);
          };
          for (const name of events) window.addEventListener(name, started, true);
        });
        armed.catch(() => {});
      },
      result: () => armed,
      /** Watches every frame until `stopRecording`, for actions that take a while. */
      record() {
        const now = performance.now();
        const current = { startedAt: now, last: now, worstFrame: 0 };
        recording = current;
        const frame = (at: number) => {
          current.worstFrame = Math.max(current.worstFrame, at - current.last);
          current.last = at;
          if (recording === current) requestAnimationFrame(frame);
        };
        requestAnimationFrame(frame);
      },
      stopRecording() {
        const current = recording!;
        recording = null;
        return {
          worstFrame: current.worstFrame,
          longTasks: longTasks
            .filter((task) => task.start + task.duration > current.startedAt)
            .map((task) => task.duration),
        };
      },
    },
  });
}

async function openBuild(name: string, directory: string) {
  const origin = await serveBuild(NodePath.resolve(directory));
  const browser: Browser = await chromium.launch({
    ...(CHROME === undefined ? {} : { executablePath: CHROME }),
    headless: true,
    // Only this benchmark's own server may be reached.
    args: [
      "--disable-extensions",
      "--disable-background-networking",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    ],
  });
  const statePath = NodePath.join(home!, "browser-state.json");
  const signedIn = NodeFS.existsSync(statePath);
  const context = await browser.newContext({
    viewport: { width: 1512, height: 945 },
    colorScheme: "dark",
    ...(signedIn ? { storageState: statePath } : {}),
  });
  await context.addInitScript(() => {
    localStorage.setItem(
      "t3code:client-settings:v1",
      JSON.stringify({ onboardingCompletedAt: "2026-10-26T00:00:00.000Z" }),
    );
  });
  await context.addInitScript(installWatcher);
  context.setDefaultTimeout(8_000);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const pairing: { credential: string } = JSON.parse(
    NodeFS.readFileSync(NodePath.join(home!, "pairing.json"), "utf8"),
  );
  const startedAt = Date.now();
  await page.goto(
    signedIn ? origin : `${origin}/pair#token=${encodeURIComponent(pairing.credential)}`,
  );
  await page.waitForSelector("[data-sidebar-thread-row]", { timeout: 60_000 });
  console.log(`${name}: list shown after ${Date.now() - startedAt} ms`);
  if (!signedIn) await context.storageState({ path: statePath });
  const cdp = await context.newCDPSession(page);
  // Thread time leaves out moments when a busy machine paused the page.
  await cdp.send("Performance.setTimeDomain", { timeDomain: "threadTicks" }).catch(() => {});
  await cdp.send("Performance.enable", { timeDomain: "threadTicks" });
  return { name, origin, browser, context, page, cdp, errors };
}
type Build = Awaited<ReturnType<typeof openBuild>>;

interface Action {
  readonly name: string;
  /** Puts the window where the action starts. Not timed. */
  readonly before?: (page: Page, run: number) => Promise<void>;
  /** Sends the one input event the clock starts on. */
  readonly input: (page: Page, run: number) => Promise<unknown>;
  /** For what happens on letting go of the button: the clock starts then, not at the press. */
  readonly release?: boolean;
  /** Page expressions: the first sign of a result, and the whole of it. */
  readonly first: string | ((run: number) => string);
  readonly done?: string | ((run: number) => string);
  /** Puts things back. Not timed. */
  readonly after?: (page: Page, run: number) => Promise<void>;
}

const MOD = "Control";
const ROW = "[data-sidebar-thread-row]";
const EDITOR = '.composer-tiptap[contenteditable="true"]';
const BIG = "The big chat";
const has = (selector: string, text: string) =>
  `[...document.querySelectorAll(${JSON.stringify(selector)})].some((element) => element.textContent.includes(${JSON.stringify(text)}) && element.checkVisibility())`;
const titleShown = (title: string) => has('nav[aria-label="Chat breadcrumb"] h2', title);
const chatShown = (title: string) =>
  `${titleShown(title)} && seen("[data-timeline-row-kind]") && seen(${JSON.stringify(EDITOR)})`;
const heading = (text: string) => has("h1, h2", text);

const wait = (page: Page, ms: number) => page.waitForTimeout(ms);
const until = (page: Page, source: string) =>
  page.waitForFunction(
    (text) =>
      new Function("seen", `return (${text})`)(
        (window as unknown as { __bench: { seen: unknown } }).__bench.seen,
      ),
    source,
    { timeout: 15_000 },
  );
const row = (page: Page, title: string) => page.locator(ROW, { hasText: title }).first();
const editor = (page: Page) => page.locator(`${EDITOR}:visible`).first();
/** Titles of the ordinary chats, in list order, from the seeded database's own naming. */
let sent = "";
/** Every send takes the next chat: in one still answering, a message waits in the queue. */
let sends = 0;
const titles: string[] = [];
const chat = (index: number) => titles[index]!;

async function leaveSettings(page: Page) {
  if (!page.url().includes("/settings")) return;
  await settingsButton(page, "Back").click();
  await until(page, `!location.pathname.startsWith("/settings")`);
}
async function openChat(page: Page, title: string) {
  await leaveSettings(page);
  if (await page.evaluate(titleShown(title))) return;
  await row(page, title).click();
  await until(page, chatShown(title));
  await wait(page, 300);
}
const panelTab = (page: Page, title: string) =>
  page.locator("[data-right-panel-activate-tab]:visible", { hasText: title });
async function clearEditor(page: Page) {
  await editor(page).focus();
  await page.keyboard.press(`${MOD}+a`);
  await page.keyboard.press("Backspace");
}
const escape = async (page: Page) => {
  await page.keyboard.press("Escape");
  await wait(page, 250);
};
const popup = '[data-slot="popover-popup"]';
const palette = '[data-testid="command-palette"]';
const settingsPages = [
  "General",
  "Chats",
  "Appearance",
  "Keybindings",
  "Archived chats",
  "Agents",
  "Providers",
  "Skills & tools",
  "Scheduled tasks",
  "Connections",
  "Storage",
  "Source control",
];

/** How long a person holds the button: the window already loads a chat meanwhile. */
const PRESS = { delay: 70 };

const actions: ReadonlyArray<Action> = [
  {
    name: "new chat",
    before: (page, run) => openChat(page, run % 2 ? BIG : chat(1)),
    input: (page) => page.keyboard.press(`${MOD}+n`),
    first: `location.pathname.startsWith("/draft/")`,
    done: `location.pathname.startsWith("/draft/") && seen(${JSON.stringify(EDITOR)}) && !seen("[data-timeline-row-kind]")`,
  },
  {
    name: "new chat, after sending one",
    before: async (page, run) => {
      await openChat(page, chat(1));
      await page.keyboard.press(`${MOD}+n`);
      await until(page, `location.pathname.startsWith("/draft/")`);
      await clearEditor(page);
      await page.keyboard.type(`Short question ${run}`);
      await page.keyboard.press("Enter");
      await until(
        page,
        `!location.pathname.startsWith("/draft/") && seen("[data-timeline-row-kind]")`,
      );
      await wait(page, 4_000);
    },
    input: (page) => page.keyboard.press(`${MOD}+n`),
    first: `location.pathname.startsWith("/draft/")`,
    done: `location.pathname.startsWith("/draft/") && seen(${JSON.stringify(EDITOR)}) && !seen("[data-timeline-row-kind]")`,
  },
  {
    name: "first letter, new chat",
    before: async (page) => {
      await openChat(page, chat(1));
      await page.keyboard.press(`${MOD}+n`);
      await until(page, `location.pathname.startsWith("/draft/")`);
      await clearEditor(page);
      await wait(page, 400);
    },
    input: (page) => page.keyboard.press("w"),
    first: has(EDITOR, "w"),
    after: clearEditor,
  },
  {
    name: "first letter, big chat",
    before: async (page) => {
      await openChat(page, BIG);
      await clearEditor(page);
      await wait(page, 300);
    },
    input: (page) => page.keyboard.press("w"),
    first: has(EDITOR, "w"),
    after: clearEditor,
  },
  {
    name: "send",
    before: async (page, run) => {
      await openChat(page, chat(sends++ % 9));
      await clearEditor(page);
      await page.keyboard.type(`qa:stream message ${run}-${Date.now() % 100_000}`);
      await wait(page, 300);
      sent = (await editor(page).textContent()) ?? "";
    },
    input: (page) => page.keyboard.press("Enter"),
    first: () => has('[data-timeline-row-kind="message"]', sent),
    done: () =>
      `${has('[data-timeline-row-kind="message"]', sent)} && seen('[data-composer-primary-mode="stop"]')`,
    after: async (page) => {
      await page.locator('[data-composer-primary-mode="stop"]:visible').click();
      await until(page, `!seen('[data-composer-primary-mode="stop"]')`);
    },
  },
  {
    name: "send, new chat",
    before: async (page, run) => {
      await openChat(page, chat(1));
      await page.keyboard.press(`${MOD}+n`);
      await until(page, `location.pathname.startsWith("/draft/")`);
      await clearEditor(page);
      await page.keyboard.type(`First question ${run}-${Date.now() % 100_000}`);
      await wait(page, 500);
      sent = (await editor(page).textContent()) ?? "";
    },
    input: (page) => page.keyboard.press("Enter"),
    first: () => has('[data-timeline-row-kind="message"]', sent),
  },
  {
    name: "stop",
    before: async (page) => {
      await openChat(page, chat(sends++ % 9));
      await clearEditor(page);
      await page.keyboard.type("qa:stream then stop");
      await page.keyboard.press("Enter");
      await until(page, `seen('[data-composer-primary-mode="stop"]')`);
      await wait(page, 700);
    },
    input: (page) => page.locator('[data-composer-primary-mode="stop"]:visible').click(),
    first: `!seen('[data-composer-primary-mode="stop"]:not([disabled])')`,
    done: `!seen('[data-composer-primary-mode="stop"]')`,
  },
  {
    name: "open model picker",
    before: (page) => openChat(page, chat(1)),
    input: (page) => page.keyboard.press(`${MOD}+Shift+m`),
    first: `seen(${JSON.stringify(popup)})`,
    done: `seen(${JSON.stringify(`${popup} [role="option"]`)})`,
    after: escape,
  },
  {
    name: "open effort menu",
    before: (page) => openChat(page, chat(1)),
    input: (page) => page.keyboard.press(`${MOD}+Shift+e`),
    first: `seen(${JSON.stringify(popup)})`,
    after: escape,
  },
  {
    name: "open command palette",
    before: (page) => openChat(page, chat(1)),
    input: (page) => page.keyboard.press(`${MOD}+k`),
    first: `seen(${JSON.stringify(palette)})`,
    done: `document.querySelectorAll(${JSON.stringify(`${palette} [role="option"]`)}).length > 3`,
    after: escape,
  },
  {
    name: "search chats, one letter",
    before: async (page) => {
      await openChat(page, chat(1));
      await page.keyboard.press(`${MOD}+k`);
      await until(page, `seen(${JSON.stringify(palette)})`);
      await page.keyboard.type("expor", { delay: 40 });
      await wait(page, 700);
    },
    input: (page) => page.keyboard.press("t"),
    first: `document.querySelector(${JSON.stringify(`${palette} input`)}).value === "export"`,
    done: `document.querySelector(${JSON.stringify(`${palette} input`)}).value === "export" && ${has(`${palette} [role="option"]`, "export")}`,
    after: async (page) => {
      await escape(page);
      await escape(page);
    },
  },
  {
    name: "open settings",
    before: (page) => openChat(page, chat(1)),
    input: (page) => page.locator('[aria-label="Settings"]:visible').first().click(),
    first: `location.pathname.startsWith("/settings")`,
    done: heading("New chats"),
  },
  ...settingsPages.map((name, index): Action => ({
    name: `settings: ${name}`,
    before: async (page) => {
      if (!page.url().includes("/settings")) {
        await page.locator('[aria-label="Settings"]:visible').first().click();
      }
      const other = settingsPages[(index + 1) % settingsPages.length]!;
      await settingsButton(page, other).click();
      await wait(page, 500);
      await page.evaluate(() => {
        (window as unknown as { __path: string }).__path = location.pathname;
      });
    },
    input: (page) => settingsButton(page, name).click(),
    first: `location.pathname !== window.__path`,
    done: `location.pathname !== window.__path && seen("main h2, [data-slot=settings-page] h2, h2")`,
  })),
  {
    name: "back from settings",
    before: async (page) => {
      if (!page.url().includes("/settings")) {
        await page.locator('[aria-label="Settings"]:visible').first().click();
        await until(page, heading("New chats"));
      }
      await wait(page, 300);
    },
    input: (page) => settingsButton(page, "Back").click(),
    first: `!location.pathname.startsWith("/settings")`,
    done: `!location.pathname.startsWith("/settings") && seen(${JSON.stringify(EDITOR)})`,
  },
  ...(
    [
      ["open Overview", "Overview"],
      ["open Notes", "Notes"],
    ] as const
  ).map(([name, label]): Action => ({
    name,
    before: (page) => openChat(page, chat(1)),
    input: (page) => page.locator(`:text-is("${label}"):visible`).first().click(),
    first: heading(label),
  })),
  {
    name: "open Usage",
    before: (page) => openChat(page, chat(1)),
    input: (page) => page.keyboard.press(`${MOD}+u`),
    first: heading("Usage"),
  },
  {
    name: "open right panel",
    before: (page) => openChat(page, chat(1)),
    input: (page) => page.keyboard.press(`${MOD}+Alt+b`),
    first: `document.querySelector('[aria-label="Toggle right panel"]:not([aria-pressed="false"])') !== null`,
    after: async (page) => {
      await page.keyboard.press(`${MOD}+Alt+b`);
      await wait(page, 400);
    },
  },
  {
    name: "switch right panel tab",
    before: async (page, run) => {
      await openChat(page, chat(1));
      if ((await panelTab(page, "").count()) === 0) await page.keyboard.press(`${MOD}+Alt+b`);
      await wait(page, 500);
      for (const surface of ["Files", "Diff"]) {
        if ((await panelTab(page, surface).count()) > 0) continue;
        // The first one comes from the empty panel's list, the next from the tab bar's menu.
        if ((await panelTab(page, "").count()) > 0) {
          await page.locator('[aria-label="Open another tab"]:visible').click();
          await page.locator('[role="menuitem"]:visible', { hasText: surface }).click();
        } else await page.locator(`text="${surface}" >> visible=true`).last().click();
        await panelTab(page, surface).waitFor();
      }
      await panelTab(page, run % 2 ? "Diff" : "Files").click();
      await wait(page, 700);
    },
    input: (page, run) => panelTab(page, run % 2 ? "Files" : "Diff").click(),
    first: (run) => has("[data-active-tab=true]", run % 2 ? "Files" : "Diff"),
    after: async (page) => {
      await page.keyboard.press(`${MOD}+Alt+b`);
      await wait(page, 400);
    },
  },
  {
    name: "open 1,769 subagents",
    before: async (page) => {
      await openChat(page, chat(1));
      await openChat(page, BIG);
    },
    input: (page) => page.locator(':text-matches("^All .* finished$"):visible').first().click(),
    first: `seen('input[aria-label="Find a finished subagent"]')`,
    done: `document.querySelectorAll('[aria-label="Finished subagents"] li, [aria-label="Finished subagents"] [role="listitem"]').length > 3`,
    // A kept chat comes back with its list still open.
    after: async (page) => {
      await page.locator(':text-is("Show less"):visible').first().click();
      await openChat(page, chat(1));
    },
  },
  {
    name: "expand a turn's work",
    before: async (page) => {
      await openChat(page, BIG);
      await page.evaluate(() => {
        Object.assign(window, {
          __rows: document.querySelectorAll("[data-timeline-row-kind]").length,
        });
      });
    },
    input: (page) => page.locator(":text-matches('^Worked for'):visible").last().click(),
    first: `document.querySelectorAll("[data-timeline-row-kind]").length !== window.__rows`,
    after: async (page) => {
      await page.locator(":text-matches('^Worked for'):visible").last().click();
      await wait(page, 300);
    },
  },
  {
    name: "open an image",
    before: async (page) => {
      await openChat(page, BIG);
      await wait(page, 200);
    },
    input: (page) => page.locator('img[alt="The new screen"]:visible').last().click(),
    first: `seen('[data-slot="dialog-popup"] img')`,
    after: escape,
  },
  {
    name: "switch to a kept chat",
    before: async (page, run) => {
      await openChat(page, chat(run % 2 ? 1 : 2));
      await openChat(page, chat(run % 2 ? 2 : 1));
    },
    input: (page, run) => row(page, chat(run % 2 ? 1 : 2)).click(PRESS),
    release: true,
    first: (run) => chatShown(chat(run % 2 ? 1 : 2)),
  },
  {
    name: "switch to the big chat",
    before: (page) => openChat(page, chat(1)),
    input: (page) => row(page, BIG).click(PRESS),
    release: true,
    first: chatShown(BIG),
  },
  {
    name: "switch, first visit",
    before: (page) => openChat(page, chat(1)),
    input: (page, run) => row(page, chat(12 + run)).click(PRESS),
    release: true,
    first: (run) => titleShown(chat(12 + run)),
    done: (run) => chatShown(chat(12 + run)),
  },
];

/** Something that goes on for a while: how smooth the window stays, not when a result shows. */
interface Stretch {
  readonly name: string;
  readonly before: (page: Page, run: number) => Promise<void>;
  readonly during: (page: Page, run: number) => Promise<unknown>;
  readonly after?: (page: Page, run: number) => Promise<void>;
}
const TYPED = "the quick brown fox jumps over the lazy dog and runs home again";
async function typeFast(page: Page) {
  await page.keyboard.type(TYPED, { delay: 20 });
  await wait(page, 150);
  const text = await editor(page).textContent();
  if (text !== TYPED) throw new Error(`Lost keys: ${text}`);
}
async function wheel(page: Page) {
  await page.mouse.move(800, 400);
  for (let step = 0; step < 60; step += 1) {
    await page.mouse.wheel(0, step < 30 ? -400 : 400);
    await wait(page, 16);
  }
}
const stretches: ReadonlyArray<Stretch> = [
  {
    name: "type fast, new chat",
    before: async (page) => {
      await openChat(page, chat(1));
      await page.keyboard.press(`${MOD}+n`);
      await until(page, `location.pathname.startsWith("/draft/")`);
      await wait(page, 600);
      await clearEditor(page);
    },
    during: typeFast,
    after: clearEditor,
  },
  {
    name: "type fast, big chat",
    before: async (page) => {
      await openChat(page, BIG);
      await clearEditor(page);
    },
    during: typeFast,
    after: clearEditor,
  },
  {
    name: "scroll the big chat",
    before: (page) => openChat(page, BIG),
    during: wheel,
  },
  {
    name: "resize the window",
    before: (page) => openChat(page, BIG),
    during: async (page) => {
      for (let step = 1; step <= 12; step += 1) {
        await page.setViewportSize({ width: 1512 - step * 30, height: 945 });
        await wait(page, 30);
      }
    },
    after: async (page) => {
      await page.setViewportSize({ width: 1512, height: 945 });
      await wait(page, 300);
    },
  },
  {
    name: "sit idle for 5 s",
    before: (page) => openChat(page, chat(1)),
    during: (page) => wait(page, 5_000),
  },
];

const settingsButton = (page: Page, name: string) =>
  page.locator('[data-slot="sidebar-menu-button"]:visible', {
    has: page.locator(`:text-is("${name}")`),
  });

const quantile = (values: ReadonlyArray<number>, fraction: number) => {
  const sorted = [...values].sort((left, right) => left - right);
  const index = (sorted.length - 1) * fraction;
  const low = Math.floor(index);
  return sorted[low]! + (sorted[Math.ceil(index)]! - sorted[low]!) * (index - low);
};
async function metrics(cdp: CDPSession) {
  const reply = await cdp.send("Performance.getMetrics");
  const read = (name: string) =>
    (reply.metrics.find((metric) => metric.name === name)?.value ?? 0) * 1_000;
  return {
    task: read("TaskDuration"),
    script: read("ScriptDuration"),
    style: read("RecalcStyleDuration"),
    layout: read("LayoutDuration"),
  };
}

const wanted = ({ name }: { readonly name: string }) =>
  options.only === undefined || new RegExp(options.only).test(name);
if (options.list) {
  console.log(
    [...actions, ...stretches, { name: "start-up" }, { name: "memory" }]
      .map((action) => action.name)
      .join("\n"),
  );
  process.exit(0);
}
const builds: Build[] = [];
for (const entry of options.build ?? []) {
  const split = entry.indexOf("=");
  builds.push(await openBuild(entry.slice(0, split), entry.slice(split + 1)));
}
if (builds.length === 0) throw new Error("Give at least one --build name=folder");
titles.push(
  ...(await builds[0]!.page.evaluate((selector) => {
    const names = [...document.querySelectorAll(selector)].map((element) =>
      (element.getAttribute("aria-label") ?? "").split(",")[0]!.trim(),
    );
    return names.filter((name) => /\d+$/.test(name));
  }, ROW)),
);

// Other chats keep streaming for the whole benchmark, as they do on a working day.
const streams = Number(options.streams);
async function keepStreaming(page: Page) {
  for (let index = 0; index < streams; index += 1) {
    const title = chat(5 + index);
    const busy = await row(page, title).textContent();
    if (busy?.includes("Working")) continue;
    await openChat(page, title);
    await clearEditor(page);
    await page.keyboard.type("qa:stream in the background");
    await page.keyboard.press("Enter");
    await wait(page, 200);
  }
}

const source = (value: string | ((run: number) => string), run: number) =>
  typeof value === "string" ? value : value(run);
type Sample = Measured & { readonly work: Awaited<ReturnType<typeof metrics>> };
const results = new Map<string, Sample[]>();
for (const action of actions.filter(wanted)) {
  // The first round only warms code and caches.
  for (let run = 0; run <= runs; run += 1) {
    await keepStreaming(builds[0]!.page);
    for (const build of run % 2 ? builds : builds.toReversed()) {
      const { page, cdp } = build;
      try {
        await action.before?.(page, run);
        await wait(page, 150);
        const first = source(action.first, run);
        await page.evaluate(
          ([start, end, release]) => (window as any).__bench.arm(start, end, release),
          [
            first,
            action.done === undefined ? first : source(action.done, run),
            action.release === true,
          ] as const,
        );
        const profiling = options.profile !== undefined && run > 0;
        if (profiling) {
          await cdp.send("Profiler.enable");
          await cdp.send("Profiler.setSamplingInterval", { interval: 200 });
          await cdp.send("Profiler.start");
        }
        const started = await metrics(cdp);
        await action.input(page, run);
        const measured: Measured = await page.evaluate(() => (window as any).__bench.result());
        const ended = await metrics(cdp);
        if (profiling) {
          const { profile } = await cdp.send("Profiler.stop");
          NodeFS.mkdirSync(options.profile!, { recursive: true });
          const file = `${action.name.replaceAll(/\W+/g, "-")}.${build.name}.${run}.cpuprofile`;
          NodeFS.writeFileSync(NodePath.join(options.profile!, file), JSON.stringify(profile));
        }
        if (options.shots !== undefined && run === runs) {
          NodeFS.mkdirSync(options.shots, { recursive: true });
          await page.screenshot({
            path: NodePath.join(
              options.shots,
              `${action.name.replaceAll(/\W+/g, "-")}.${build.name}.png`,
            ),
          });
        }
        await action.after?.(page, run);
        if (run === 0) continue;
        const key = `${action.name}\t${build.name}`;
        const work = {
          task: ended.task - started.task,
          script: ended.script - started.script,
          style: ended.style - started.style,
          layout: ended.layout - started.layout,
        };
        results.set(key, [...(results.get(key) ?? []), { ...measured, work }]);
      } catch (error) {
        await cdp.send("Profiler.disable").catch(() => {});
        console.log(
          `${action.name} (${build.name}, run ${run}) failed: ${String(error).split("\n")[0]}`,
        );
        await page.keyboard.press("Escape").catch(() => {});
      }
    }
  }
  for (const build of builds) {
    const samples = results.get(`${action.name}\t${build.name}`) ?? [];
    if (samples.length === 0) continue;
    const cell = (pick: (sample: Sample) => number, fraction = 0.5) =>
      quantile(samples.map(pick), fraction).toFixed(0).padStart(5);
    console.log(
      `${action.name.padEnd(28)} ${build.name.padEnd(8)} first ${cell((s) => s.first)}  done ${cell((s) => s.done)}  p90 ${cell((s) => s.done, 0.9)}  longest ${cell((s) => Math.max(0, ...s.longTasks))}  cpu ${cell((s) => s.work.task)} (js ${cell((s) => s.work.script)} style ${cell((s) => s.work.style)} layout ${cell((s) => s.work.layout)})`,
    );
  }
}

const table = (name: string, build: Build, columns: Record<string, ReadonlyArray<number>>) =>
  console.log(
    `${name.padEnd(28)} ${build.name.padEnd(8)} ${Object.entries(columns)
      .map(
        ([label, values]) =>
          `${label} ${quantile(values, 0.5).toFixed(0).padStart(5)} (p90 ${quantile(values, 0.9).toFixed(0)})`,
      )
      .join("  ")}`,
  );
/** Runs one thing on every build in turn, after an untimed round, and keeps its numbers. */
async function takeTurns(
  name: string,
  rounds: number,
  one: (build: Build, run: number) => Promise<Record<string, number>>,
) {
  const all = new Map(builds.map((build) => [build, new Map<string, number[]>()]));
  for (let run = 0; run <= rounds; run += 1) {
    await keepStreaming(builds[0]!.page);
    for (const build of run % 2 ? builds : builds.toReversed()) {
      try {
        const numbers = await one(build, run);
        if (run === 0) continue;
        for (const [label, value] of Object.entries(numbers)) {
          const columns = all.get(build)!;
          columns.set(label, [...(columns.get(label) ?? []), value]);
        }
      } catch (error) {
        console.log(`${name} (${build.name}, run ${run}) failed: ${String(error).split("\n")[0]}`);
      }
    }
  }
  for (const [build, columns] of all) {
    if (columns.size > 0) table(name, build, Object.fromEntries(columns));
  }
}
for (const stretch of stretches.filter(wanted)) {
  await takeTurns(stretch.name, runs, async ({ page, cdp, name }, run) => {
    await stretch.before(page, run);
    await wait(page, 300);
    const profiling = options.profile !== undefined && run > 0;
    if (profiling) {
      await cdp.send("Profiler.enable");
      await cdp.send("Profiler.setSamplingInterval", { interval: 200 });
      await cdp.send("Profiler.start");
    }
    const started = await metrics(cdp);
    await page.evaluate(() => (window as any).__bench.record());
    await stretch.during(page, run);
    const seen: { worstFrame: number; longTasks: number[] } = await page.evaluate(() =>
      (window as any).__bench.stopRecording(),
    );
    const ended = await metrics(cdp);
    if (profiling) {
      const { profile } = await cdp.send("Profiler.stop");
      NodeFS.mkdirSync(options.profile!, { recursive: true });
      const file = `${stretch.name.replaceAll(/\W+/g, "-")}.${name}.${run}.cpuprofile`;
      NodeFS.writeFileSync(NodePath.join(options.profile!, file), JSON.stringify(profile));
    }
    await stretch.after?.(page, run);
    return {
      cpu: ended.task - started.task,
      "worst frame": seen.worstFrame,
      "longest task": Math.max(0, ...seen.longTasks),
      "long tasks": seen.longTasks.length,
    };
  });
}
if (wanted({ name: "start-up" })) {
  await takeTurns("start-up", runs, async ({ page, cdp }) => {
    await openChat(page, chat(1));
    const startedAt = Date.now();
    await page.reload({ waitUntil: "commit" });
    await page.waitForSelector(ROW);
    const list = Date.now() - startedAt;
    await until(page, chatShown(chat(1)));
    const usable = Date.now() - startedAt;
    const work = await metrics(cdp);
    await wait(page, 1_500);
    return { list, usable, cpu: work.task };
  });
}
if (options.only !== undefined && wanted({ name: "memory" })) {
  // Too slow for every run: a hundred switches, once per build.
  for (const { name, page, cdp } of builds) {
    const heap = async () => {
      await cdp.send("HeapProfiler.collectGarbage");
      const reply = await cdp.send("Performance.getMetrics");
      const read = (metric: string) =>
        reply.metrics.find((entry) => entry.name === metric)?.value ?? 0;
      return `${(read("JSHeapUsedSize") / 1024 ** 2).toFixed(0)} MB, ${read("Nodes")} nodes, ${read("JSEventListeners")} listeners`;
    };
    for (const index of [1, 2, 3, 4]) await openChat(page, chat(index));
    await wait(page, 1_000);
    console.log(`memory ${name}: ${await heap()}`);
    for (let index = 0; index < 100; index += 1) {
      await row(page, chat(1 + (index % 24))).click();
      await wait(page, 120);
    }
    for (const index of [1, 2, 3, 4]) await openChat(page, chat(index));
    await wait(page, 1_000);
    console.log(`memory ${name}: ${await heap()} after 100 switches`);
  }
}

for (const build of builds) {
  if (build.errors.length > 0) console.log(`${build.name} page errors:`, build.errors.slice(0, 5));
  await build.browser.close();
}
if (options.out !== undefined) {
  NodeFS.writeFileSync(options.out, JSON.stringify(Object.fromEntries(results), null, 2));
}
process.exit(0);
