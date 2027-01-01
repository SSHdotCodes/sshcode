// @effect-diagnostics nodeBuiltinImport:off - Playwright fixtures run outside the Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";

import { useTempDirs } from "@t3tools/shared/testing/tempDirs";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type CDPSession,
  type Page,
} from "playwright-core";
import { afterAll, beforeAll, describe, expect, it as test, vi } from "vite-plus/test";

import {
  persistentProfilePort,
  presentAsChrome,
  ServerBrowserContexts,
} from "./ServerBrowserContexts.ts";
import * as ServerBrowserPage from "./ServerBrowserPage.ts";
import {
  MISSING_TEST_CHROMIUM_REASON,
  resolveTestChromiumExecutable,
} from "./testing/chromiumExecutable.ts";

const tempDir = useTempDirs();
const chromiumExecutable = resolveTestChromiumExecutable();
const chromiumSkipReason = chromiumExecutable ? "" : MISSING_TEST_CHROMIUM_REASON;

// Chromium can return the context before publishing its debugging endpoint.
// Look again until the newline that ends the port number is there. A busy machine can
// lose the notice of a changed file.
async function desktopEndpoint(folder: string) {
  const file = NodePath.join(folder, "DevToolsActivePort");
  const signal = AbortSignal.timeout(10_000);
  for (;;) {
    if (NodeFS.existsSync(file)) {
      const port = /^(\d+)\r?\n/.exec(NodeFS.readFileSync(file, "utf8"))?.[1];
      if (port) return `http://127.0.0.1:${port}`;
    }
    await NodeTimersPromises.setTimeout(25, undefined, { signal });
  }
}

test("connects to the desktop after Chromium finishes writing the port", async () => {
  const folder = tempDir("t3-desktop-port-");
  const file = NodePath.join(folder, "DevToolsActivePort");
  NodeFS.writeFileSync(file, "42");
  const endpoint = desktopEndpoint(folder);
  NodeFS.writeFileSync(file, "42100\n/devtools/browser/example");
  expect(await endpoint).toBe("http://127.0.0.1:42100");
});

describe.skipIf(!chromiumExecutable)(`server browser element refs${chromiumSkipReason}`, () => {
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  let cdp: CDPSession;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true, executablePath: chromiumExecutable! });
  });
  afterAll(async () => {
    await browser?.close();
  });

  // Only the sequential tests use the current page. A viewport test can replace it.
  const it = test.extend("currentPage", { auto: true }, async ({ onTestFinished }) => {
    context = await browser.newContext();
    onTestFinished(() => context.close());
    page = await context.newPage();
    cdp = await context.newCDPSession(page);
    return page;
  });

  it("keeps the exact scope of paired sign-ins in Chromium and clears only the requested path", async () => {
    const port = persistentProfilePort(context);
    const login = {
      name: "fixture",
      value: "sample",
      domain: "login.example.com",
      path: "/session",
      secure: true,
      httpOnly: true,
      sameSite: "Strict",
      expires: 2_000_000_000,
    } as const;
    const other = { ...login, path: "/" };
    await port.apply([], [login, other]);
    // Playwright's URL filter treats every name as a domain wildcard.
    // Ask the isolated page's network stack what would actually be sent.
    const sent = async (url: string) =>
      (await cdp.send("Network.getCookies", { urls: [url] })).cookies;
    expect(await sent("https://sub.login.example.com/session")).toHaveLength(0);
    expect(await sent("https://login.example.com/session")).toHaveLength(2);
    expect(await sent("https://login.example.com/other")).toHaveLength(1);
    await port.apply([login], []);
    expect(await port.read()).toEqual([
      expect.objectContaining({
        path: "/",
        domain: "login.example.com",
        httpOnly: true,
        sameSite: "Strict",
      }),
    ]);
  });

  const takeSnapshot = () =>
    ServerBrowserPage.snapshot({
      page,
      cdp,
      consoleEntries: [],
      networkEntries: [],
      actionTimeline: [],
    });
  const locators = (tree: unknown) => {
    expect(typeof tree).toBe("string");
    return Array.from(
      String(tree).matchAll(/\[ref=([^\]]+)\]/g),
      (match) => `aria-ref=${match[1]}`,
    );
  };
  const buttonLocator = (tree: unknown, name: string) => {
    const line = String(tree)
      .split("\n")
      .find((line) => line.includes(`button "${name}"`));
    const locator = locators(line)[0];
    expect(locator).toBeDefined();
    return locator!;
  };
  const repeatedRows = `<ul>${Array.from({ length: 5 }, (_, i) => `<li>row ${i + 1}<button data-testid="delete-row" onclick="this.parentElement.remove()">delete</button></li>`).join("")}</ul>`;

  it("retries a navigation-interrupted snapshot once and returns usable fresh refs", async () => {
    await page.setContent("<button>before navigation</button>");
    const original = page.ariaSnapshot.bind(page);
    const snapshots = vi.spyOn(page, "ariaSnapshot").mockImplementationOnce(async (options) => {
      await page.goto(
        "data:text/html,<button onclick=\"this.textContent='clicked'\">after navigation</button>",
      );
      return original(options);
    });
    const result = await takeSnapshot();
    expect(snapshots).toHaveBeenCalledTimes(2);
    expect(result.url).toContain("data:text/html");
    await ServerBrowserPage.click(page, {
      locator: buttonLocator(result.accessibilityTree, "after navigation"),
    });
    expect(await page.locator("button").textContent()).toBe("clicked");
  });

  it("bounds navigation snapshot retries and leaves other failures unchanged", async () => {
    const interrupted = new Error(
      "Execution context was destroyed, most likely because of a navigation.",
    );
    const evaluations = vi.spyOn(page, "evaluate").mockRejectedValue(interrupted);
    await expect(takeSnapshot()).rejects.toBe(interrupted);
    expect(evaluations).toHaveBeenCalledTimes(2);
    evaluations.mockClear().mockRejectedValue(new Error("unrelated failure"));
    await expect(takeSnapshot()).rejects.toThrow("unrelated failure");
    expect(evaluations).toHaveBeenCalledTimes(1);
  });

  it("does not retry a snapshot after control changes", async () => {
    const original = page.ariaSnapshot.bind(page);
    const snapshots = vi.spyOn(page, "ariaSnapshot").mockImplementationOnce(async (options) => {
      ServerBrowserPage.invalidateRefs(page);
      return original(options);
    });
    await expect(takeSnapshot()).rejects.toThrow("Browser control changed");
    expect(snapshots).toHaveBeenCalledTimes(1);
  });

  it("clicks the fifth repeated delete control without touching row one", async () => {
    await page.setContent(repeatedRows);
    const result = await takeSnapshot();
    const buttons = String(result.accessibilityTree)
      .split("\n")
      .filter((line) => line.includes('button "delete"'));
    expect(buttons).toHaveLength(5);
    await ServerBrowserPage.click(page, { locator: locators(buttons[4])[0]!, timeoutMs: 1_000 });
    expect(await page.locator("li").allTextContents()).toEqual([
      "row 1delete",
      "row 2delete",
      "row 3delete",
      "row 4delete",
    ]);
  });

  it("clicks in a page that draws itself anew at that moment", async () => {
    await page.setContent(`<button onclick="document.title = 'saved'">Save</button>
      <script>
        let left = 30;
        const draw = () => {
          document.body.innerHTML = document.querySelector("button").outerHTML;
          if (left-- > 0) requestAnimationFrame(draw);
        };
      </script>`);
    await page.evaluate("draw()");
    await ServerBrowserPage.click(page, { selector: "button", timeoutMs: 10_000 });
    expect(await page.title()).toBe("saved");
  });

  it("finds the next and previous matches in Chromium without calling the page's own find function", async () => {
    await page.setContent(
      `<p id="first">Lift "A"</p><p id="second" style="margin-top:1500px">lift "A"</p>`,
    );
    await page.evaluate("window.find = () => { throw Error('unexpected page call') }");
    const selected = () => page.evaluate("getSelection()?.anchorNode?.parentElement?.id");
    const find = (backwards = false) => ServerBrowserPage.findInPage(cdp, 'lift "A"', backwards);
    expect(await find()).toBe(true);
    expect(await selected()).toBe("first");
    expect(await find()).toBe(true);
    expect(await selected()).toBe("second");
    expect(await page.evaluate("scrollY > 0")).toBe(true);
    expect(await find()).toBe(true);
    expect(await selected()).toBe("first");
    expect(await find(true)).toBe(true);
    expect(await selected()).toBe("second");
    expect(await ServerBrowserPage.findInPage(cdp, "no match", false)).toBe(false);
  });

  it("Escape leaves fullscreen before the page handles another Escape", async ({ skip }) => {
    await page.setContent(`<button onclick="this.requestFullscreen().catch(e => window.refused = e.message)">Enter</button>
      <script>onkeydown = e => { if (e.key === 'Escape') document.title = "dismissed" }</script>`);
    await page.click("button");
    await page.waitForFunction("document.fullscreenElement || window.refused");
    // Installed Chrome without a window grants no page fullscreen on macOS.
    skip(await page.evaluate<boolean>("!!window.refused"), "This browser has no fullscreen.");
    await ServerBrowserPage.press(page, { key: "esc" });
    expect(await page.evaluate("document.fullscreenElement === null")).toBe(true);
    expect(await page.title()).toBe("");
    await ServerBrowserPage.press(page, { key: "Escape" });
    expect(await page.title()).toBe("dismissed");
  });

  it("presses a letter that a US keyboard does not have", async () => {
    await page.setContent("<input autofocus>");
    await page.focus("input");
    for (const key of ["a", "ö", "€", "🎉"]) await ServerBrowserPage.press(page, { key });
    expect(await page.locator("input").inputValue()).toBe("aö€🎉");
    await expect(ServerBrowserPage.press(page, { key: "Nonsense" })).rejects.toThrow("Unknown key");
  });

  it("reports the result painted after a click and a short transition inside a frame", async () => {
    await page.setContent(`<iframe srcdoc='<button style="transition: opacity 150ms"
      onclick="requestAnimationFrame(() => this.style.opacity = 0.5)"
      data-result="Saved" ontransitionend="this.textContent = this.dataset.result">Save</button>'></iframe>`);
    const locator = buttonLocator((await takeSnapshot()).accessibilityTree, "Save");
    await ServerBrowserPage.click(page, { locator });
    await ServerBrowserPage.waitForActionPaint(page);
    expect((await takeSnapshot()).accessibilityTree).toContain('"Saved"');
  });

  it("does not deliver a click after its deadline while the cursor is moving", async () => {
    await page.setContent(`<button onclick="this.textContent='paid'">Pay</button>`);
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      await expect(
        ServerBrowserPage.click(page, { locator: "button", timeoutMs: 1_000 }, async () => {
          clock.mockReturnValue(1_100);
        }),
      ).rejects.toMatchObject({ tag: "PreviewAutomationTimeoutError", detail: { notRun: true } });
    } finally {
      clock.mockRestore();
    }
    expect(await page.locator("button").textContent()).toBe("Pay");
  });

  it("returns from a click once it opens a dialog", async () => {
    await page.setContent(
      `<button onclick="document.body.dataset.answer = String(confirm('sure?'))">Confirm</button>`,
    );
    const dialog = new Promise<import("playwright-core").Dialog>((resolve) =>
      page.once("dialog", resolve),
    );
    await ServerBrowserPage.click(page, {
      locator: buttonLocator((await takeSnapshot()).accessibilityTree, "Confirm"),
      timeoutMs: 1_000,
    });
    await (await dialog).accept();
    await expect.poll(() => page.locator("body").getAttribute("data-answer")).toBe("true");
  });

  it("acts on the one visible copy of controls shared by wide and narrow layouts", async () => {
    const form = `<input><select><option>Red</option><option>Blue</option></select>
      <button onclick="this.textContent+='!'">Save</button>`;
    await page.setContent(`<aside hidden>${form}</aside><main>${form}</main>`);
    await ServerBrowserPage.type(page, { selector: "input", text: "draft", clear: true });
    await ServerBrowserPage.select(page, { locator: "select", values: ["Blue"] });
    await ServerBrowserPage.click(page, { locator: "button" });
    expect(await page.locator("main input").inputValue()).toBe("draft");
    expect(await page.locator("aside input").inputValue()).toBe("");
    expect(await page.locator("main select").inputValue()).toBe("Blue");
    expect(await page.locator("aside select").inputValue()).toBe("Red");
    expect(await page.locator("button").allTextContents()).toEqual(["Save", "Save!"]);
  });

  it("clicks a late-appearing visible copy even when a hidden responsive copy also exists", async () => {
    await page.setContent(`
      <div id="host"></div>
      <script>
        setTimeout(() => {
          document.getElementById("host").innerHTML =
            '<aside hidden><button onclick="window.hit=\\'hidden\\'">Go</button></aside>' +
            '<main><button onclick="window.hit=\\'visible\\'">Go</button></main>';
        }, 60);
      </script>
    `);
    await ServerBrowserPage.click(page, { locator: "button", timeoutMs: 800 });
    expect(await page.evaluate("window.hit")).toBe("visible");

    await page.setContent(`
      <aside hidden><button onclick="window.hit='hidden2'">Go</button></aside>
      <main id="m"></main>
      <script>
        setTimeout(() => {
          document.getElementById("m").innerHTML =
            '<button onclick="window.hit=\\'visible2\\'">Go</button>';
        }, 60);
      </script>
    `);
    await ServerBrowserPage.click(page, { locator: "button", timeoutMs: 800 });
    expect(await page.evaluate("window.hit")).toBe("visible2");
  });

  it("reports hidden rather than absent when every copy matching a selector is hidden", async () => {
    await page.setContent(
      '<button id="buy">Buy</button><button class="dup" hidden>A</button><button class="dup" hidden>B</button>',
    );
    const hiddenFailure = await ServerBrowserPage.click(page, {
      locator: ".dup",
      timeoutMs: 300,
    }).catch(ServerBrowserPage.toOperationError);
    expect(hiddenFailure).toMatchObject({
      tag: "PreviewAutomationTimeoutError",
      detail: { reason: "hidden", notRun: true },
    });

    const missingTarget = await ServerBrowserPage.drag(page, {
      source: "#buy",
      target: "#missing",
      timeoutMs: 300,
    }).catch(ServerBrowserPage.toOperationError);
    expect(missingTarget).toMatchObject({
      tag: "PreviewAutomationTimeoutError",
      detail: { reason: "absent" },
    });
  });

  it("shares one deadline across type and select steps so late input never runs", async () => {
    await page.setContent(
      '<input value=""><select><option>One</option><option>Two</option></select>',
    );
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => {
      now += 600;
      return now;
    });
    try {
      await expect(
        ServerBrowserPage.type(page, {
          locator: "input",
          text: "late",
          clear: false,
          timeoutMs: 1_000,
        }),
      ).rejects.toMatchObject({
        tag: "PreviewAutomationTimeoutError",
        detail: { notRun: true },
      });
      now = 0;
      await expect(
        ServerBrowserPage.select(page, { locator: "select", values: ["Two"], timeoutMs: 1_000 }),
      ).rejects.toMatchObject({
        tag: "PreviewAutomationTimeoutError",
        detail: { notRun: true },
      });
    } finally {
      clock.mockRestore();
    }
    expect(await page.locator("input").inputValue()).toBe("");
    expect(await page.locator("select").inputValue()).toBe("One");
  });

  it("still finds a hidden input when waiting for an element to exist", async () => {
    await page.setContent("<input hidden>");
    await ServerBrowserPage.waitFor(page, { locator: "input", timeoutMs: 300 });
  });

  it("rejects a detached snapshot ref before waiting for a replacement", async () => {
    await page.setContent("<button>Original</button>");
    const locator = buttonLocator((await takeSnapshot()).accessibilityTree, "Original");
    await page.setContent("<button>Replacement</button>");
    await expect(ServerBrowserPage.click(page, { locator, timeoutMs: 400 })).rejects.toMatchObject({
      tag: "PreviewAutomationInvalidSelectorError",
      detail: { staleRef: true },
    });
    await expect(
      ServerBrowserPage.waitFor(page, { locator, timeoutMs: 400 }),
    ).rejects.toMatchObject({
      tag: "PreviewAutomationInvalidSelectorError",
      detail: { staleRef: true },
    });
  });

  it("stops waiting for a ref that disappeared while waiting for text", async () => {
    await page.setContent("<button>Original</button>");
    const locator = buttonLocator((await takeSnapshot()).accessibilityTree, "Original");
    await expect(
      ServerBrowserPage.waitFor(page, { locator, text: "Saved", timeoutMs: 500 }, async () => {
        await page.setContent("<button>Saved</button>");
        return true;
      }),
    ).rejects.toMatchObject({ detail: { staleRef: true } });
  });

  it("rejects ambiguous CSS controls without clicking any row", async () => {
    await page.setContent(repeatedRows);
    await expect(
      ServerBrowserPage.click(page, {
        selector: 'button[data-testid="delete-row"]',
        timeoutMs: 1_000,
      }),
    ).rejects.toThrow(/strict mode violation/);
    expect(await page.locator("li").count()).toBe(5);
  });

  it("does not retarget a removed ref to a replacement node", async () => {
    await page.setContent("<button onclick=\"this.textContent='clicked'\">original</button>");
    const locator = buttonLocator((await takeSnapshot()).accessibilityTree, "original");
    await page.setContent("<button onclick=\"this.textContent='clicked'\">replacement</button>");
    await expect(ServerBrowserPage.click(page, { locator, timeoutMs: 100 })).rejects.toThrow();
    expect(await page.locator("button").textContent()).toBe("replacement");
  });

  it("targets iframe input refs and preserves the parent form", async () => {
    await page.setContent(
      '<input aria-label="parent"><iframe srcdoc="<input aria-label=child>"></iframe>',
    );
    await page.frameLocator("iframe").getByRole("textbox").waitFor();
    const result = await takeSnapshot();
    const line = String(result.accessibilityTree)
      .split("\n")
      .find((line) => line.includes('textbox "child"'));
    const locator = locators(line)[0]!;
    await ServerBrowserPage.type(page, { locator, text: "inside iframe", clear: true });
    expect(await page.frameLocator("iframe").getByRole("textbox").inputValue()).toBe(
      "inside iframe",
    );
    expect(await page.getByRole("textbox", { name: "parent" }).inputValue()).toBe("");
  });

  it("waits for text that a visible iframe shows, not for text in a hidden one", async () => {
    await page.setContent('<iframe srcdoc="<p>Paid</p>"></iframe>');
    await ServerBrowserPage.waitFor(page, { text: "Paid", timeoutMs: 2_000 });
    await page.setContent('<iframe srcdoc="<p>Paid</p>" style="display:none"></iframe>');
    await page.frameLocator("iframe").getByText("Paid").waitFor({ state: "attached" });
    await expect(
      ServerBrowserPage.waitFor(page, { text: "Paid", timeoutMs: 300 }),
    ).rejects.toMatchObject({ detail: { unmet: "text not on the page" } });
  });

  it("gives elements in nested iframes the boxes that a click by coordinates reaches", async () => {
    const inner = "<body style='margin:0'><button onclick='top.hit=this.textContent'>Save</button>";
    await page.setContent(
      `<body style="margin:0"><header style="height:148px">[box=1,2,3,4]</header>
      <iframe style="border:3px solid;padding:20px;width:600px;height:400px;transform:scale(.8);transform-origin:0 0"></iframe>`,
    );
    const outer = page.frames()[1]!;
    await outer.setContent(
      `<p style="height:90px">above</p><iframe style="border:0;margin-left:70px"></iframe>`,
    );
    await outer.childFrames()[0]!.setContent(inner);
    const { accessibilityTree } = await takeSnapshot();
    const box = /button "Save".*\[box=([^\]]+)\]/.exec(String(accessibilityTree))![1]!;
    const [x, y, width, height] = box.split(",").map(Number) as [number, number, number, number];
    await ServerBrowserPage.click(page, { x: x + width / 2, y: y + height / 2 });
    expect(await page.evaluate("window.hit")).toBe("Save");
    expect(String(accessibilityTree)).toContain("[box=1,2,3,4]");
  });

  it("rejects refs from another tab", async () => {
    await page.setContent("<button>same label</button>");
    const locator = buttonLocator((await takeSnapshot()).accessibilityTree, "same label");
    const other = await context.newPage();
    await other.setContent("<button>same label</button>");
    await expect(ServerBrowserPage.click(other, { locator })).rejects.toThrow(/another tab/);
  });

  it("revokes refs on takeover and issues usable refs in the next snapshot", async () => {
    await page.setContent("<button onclick=\"this.textContent='clicked'\">continue</button>");
    const locator = buttonLocator((await takeSnapshot()).accessibilityTree, "continue");
    ServerBrowserPage.invalidateRefs(page);
    await expect(ServerBrowserPage.click(page, { locator })).rejects.toThrow(/stale/);
    const fresh = buttonLocator((await takeSnapshot()).accessibilityTree, "continue");
    await ServerBrowserPage.click(page, { locator: fresh });
    expect(await page.locator("button").textContent()).toBe("clicked");
  });

  it("revokes refs after navigation even when labels are identical", async () => {
    await page.goto("data:text/html,<button>continue</button>");
    const locator = buttonLocator((await takeSnapshot()).accessibilityTree, "continue");
    await page.goto("data:text/html,<button>continue</button><p>new document</p>");
    await expect(ServerBrowserPage.click(page, { locator })).rejects.toThrow(/stale/);
  });

  it("keeps the page's refs when only a frame in it navigates, and revokes the frame's", async () => {
    const frame = (label: string) => `<button>${label}</button>`;
    await page.setContent(
      `<button onclick="this.textContent='clicked'">continue</button><iframe srcdoc="${frame("ad")}"></iframe>`,
    );
    await page.frameLocator("iframe").getByRole("button").waitFor();
    const first = (await takeSnapshot()).accessibilityTree;
    const advert = buttonLocator(first, "ad");
    await page.locator("iframe").evaluate((element, srcdoc) => {
      (element as unknown as { srcdoc: string }).srcdoc = srcdoc;
    }, frame("next ad"));
    await page.frameLocator("iframe").getByRole("button", { name: "next ad" }).waitFor();
    const second = (await takeSnapshot()).accessibilityTree;
    expect(buttonLocator(second, "continue")).toBe(buttonLocator(first, "continue"));
    // The frame counts its elements from one again, so the old ref would name the next advert.
    expect(buttonLocator(second, "next ad")).not.toBe(advert);
    await expect(ServerBrowserPage.click(page, { locator: advert })).rejects.toThrow(/stale/);
    await ServerBrowserPage.click(page, { locator: buttonLocator(first, "continue") });
    expect(await page.locator("button").textContent()).toBe("clicked");
  });

  it("keeps unchanged DOM refs stable across observations", async () => {
    await page.setContent("<button onclick=\"this.textContent='clicked'\">continue</button>");
    const first = await takeSnapshot();
    const second = await takeSnapshot();
    expect(second.accessibilityTree).toBe(first.accessibilityTree);
    await ServerBrowserPage.click(page, {
      locator: buttonLocator(first.accessibilityTree, "continue"),
    });
    expect(await page.locator("button").textContent()).toBe("clicked");
  });

  it("does not recycle a removed ref across subsequent observations", async () => {
    await page.setContent("<button>original</button>");
    const old = buttonLocator((await takeSnapshot()).accessibilityTree, "original");
    await page
      .locator("button")
      .evaluate((element) => (element.outerHTML = "<button>replacement</button>"));
    const current = buttonLocator((await takeSnapshot()).accessibilityTree, "replacement");
    expect(current).not.toBe(old);
    await expect(ServerBrowserPage.click(page, { locator: old, timeoutMs: 100 })).rejects.toThrow(
      /stale/,
    );
  });

  /** Shows a page with two lists, and presses in it as a person does. */
  const showLists = async () => {
    await cdp.send("Page.enable");
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: ServerBrowserPage.LIST_SCRIPT,
      worldName: "lists",
    });
    await page.goto(
      `data:text/html,${encodeURIComponent(`<style>#styled{appearance:none;color:white;background:navy}</style>
      <select id="plain" style="position:absolute;left:20px;top:20px"><option>one<option>two<option>three</select>
      <select id="styled" style="position:absolute;left:120px;top:20px"><option>one<option>two<option>two b</select>
      <button style="position:absolute;left:0;top:60px;width:300px;height:200px" onclick="window.beneath=true">Pay</button>`)}`,
    );
    const { frameTree } = await cdp.send("Page.getFrameTree");
    const { executionContextId } = await cdp.send("Page.createIsolatedWorld", {
      frameId: frameTree.frame.id,
      worldName: "lists",
    });
    const press = async (x: number, y: number) => {
      await cdp.send("Runtime.evaluate", {
        contextId: executionContextId,
        expression: "personPresses()",
      });
      await page.mouse.click(x, y);
    };
    return press;
  };

  it("a person picks from a page's list with the mouse, and the page stays as it was", async () => {
    const press = await showLists();
    const look = (id: string) =>
      page.evaluate(
        `JSON.stringify([${id}.getBoundingClientRect(), getComputedStyle(${id}).appearance, ${id}.matches(":open")])`,
      );
    for (const id of ["plain", "styled"]) {
      const closed = await look(id);
      const list = page.locator(`#${id}`);
      const { x, y, height } = (await list.boundingBox())!;
      await press(x + 10, y + height / 2);
      const two = (await list.locator("option").nth(1).boundingBox())!;
      expect(two.y).toBeGreaterThan(y);
      await press(two.x + 5, two.y + two.height / 2);
      expect(await list.inputValue()).toBe("two");
      await expect.poll(() => look(id)).toBe(closed);
    }
    // From one open list straight to another: that one opens and stays.
    for (const [x, id] of [
      [30, "plain"],
      [130, "styled"],
    ] as const) {
      await press(x, 28);
      const open = await page.evaluate(`(async () => {
        for (let frame = 0; frame < 10; frame++) await new Promise(requestAnimationFrame);
        return [...document.querySelectorAll("select:open")].map(({ id }) => id);
      })()`);
      expect(open).toEqual([id]);
    }
    expect(await page.evaluate("window.beneath")).toBeUndefined();
  });

  it("a person types a name with a space into an open list", async () => {
    const press = await showLists();
    await press(130, 28);
    for (const key of ["T", "w", "o", "Space", "b", "Enter"]) await page.keyboard.press(key);
    expect(await page.locator("#styled").inputValue()).toBe("two b");
    // A space by itself picks what is marked.
    await press(130, 28);
    for (const key of ["ArrowUp", "Space"]) await page.keyboard.press(key);
    expect(await page.locator("#styled").inputValue()).toBe("two");
    // Opened with the keyboard it is Chromium's own list, which takes the name by itself.
    await expect.poll(() => page.evaluate("document.adoptedStyleSheets.length")).toBe(0);
    for (const key of ["Space", "T", "w", "o", "Space", "b", "Enter"])
      await page.keyboard.press(key);
    expect(await page.locator("#styled").inputValue()).toBe("two b");
  });

  describe("a tab of another size than the panel", () => {
    // Zoomed out, zoomed in, and a tab the desktop app draws, whose size Playwright does not know.
    const views = [
      { name: "zoomed out", width: 1_600, height: 1_000, deviceScaleFactor: 1.6 },
      { name: "zoomed in", width: 640, height: 400, deviceScaleFactor: 4 },
      { name: "drawn by the desktop app", width: 700, height: 900, desktop: true },
    ];
    const show = async (view: (typeof views)[number]) => {
      if (view.desktop) {
        await context.close();
        context = await browser.newContext({ viewport: null });
        page = await context.newPage();
        cdp = await context.newCDPSession(page);
        const { windowId } = await cdp.send("Browser.getWindowForTarget");
        const { width, height } = view;
        await cdp.send("Browser.setWindowBounds", { windowId, bounds: { width, height } });
        await page.waitForFunction("innerWidth === 700");
      } else {
        const { width, height, deviceScaleFactor = 1 } = view;
        await cdp.send("Emulation.setDeviceMetricsOverride", {
          width,
          height,
          deviceScaleFactor,
          mobile: false,
        });
      }
      await page.setContent(
        `<body style="background:white"><div style="position:fixed;inset:0;border:8px solid rgb(255,0,0)"></div>
        <button style="position:fixed;right:8px;bottom:8px;width:60px;height:40px" onclick="window.clicked=true">Go</button>`,
      );
      return (await page.evaluate("[innerWidth, innerHeight]")) as [number, number];
    };

    it.each(views)("$name: a screenshot shows all of it and nothing else", async (view) => {
      const [width, height] = await show(view);
      const { screenshot } = await takeSnapshot();
      const picture = await browser.newPage();
      const corners = (await picture.evaluate(`(async () => {
        const image = new Image();
        image.src = "data:image/png;base64,${screenshot.data}";
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = image.width;
        canvas.height = image.height;
        const context = canvas.getContext("2d");
        context.drawImage(image, 0, 0);
        const at = (x, y) => [...context.getImageData(x, y, 1, 1).data].join();
        return { width: image.width, height: image.height, first: at(1, 1), last: at(image.width - 2, image.height - 2) };
      })()`)) as { width: number; height: number; first: string; last: string };
      await picture.close();
      expect(corners).toMatchObject({ first: "255,0,0,255", last: "255,0,0,255" });
      expect(corners.width / corners.height).toBeCloseTo(width / height, 1);
      expect(screenshot).toMatchObject({ width: corners.width, height: corners.height });
    });

    it.each(views)(
      "$name: a point near its edge can be clicked, one past it cannot",
      async (view) => {
        const [width, height] = await show(view);
        await ServerBrowserPage.click(page, { x: width - 20, y: height - 20 });
        expect(await page.evaluate("window.clicked")).toBe(true);
        await expect(ServerBrowserPage.click(page, { x: width + 1, y: 10 })).rejects.toThrow(
          `outside the ${width}x${height} view`,
        );
      },
    );
  });

  it("tells a wide page's own width beside its smaller picture", async () => {
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.setContent("<button>Save</button>");
    const { screenshot } = await takeSnapshot();
    expect(screenshot.pageWidth).toBe(1600);
    expect(screenshot.width).toBe(1280);
    expect(Buffer.from(screenshot.data, "base64").readUInt32BE(16)).toBe(1280);
  });

  it("can observe a page without capturing an image", async () => {
    await page.setContent('<h1>Account</h1><input aria-label="Name"><button>Save</button>');
    const result = await ServerBrowserPage.snapshot({
      page,
      cdp,
      consoleEntries: [],
      networkEntries: [],
      actionTimeline: [],
      captureScreenshot: false,
      compact: true,
    });
    expect(result.screenshot.data).toBe("");
    expect(result.accessibilityTree).toContain('textbox "Name"');
    expect(result.accessibilityTree).toContain('heading "Account"');
  });

  // Uppercase markers cannot occur in the random lowercase base-36 element refs.
  it("shows typed passwords as bullets and other field values as typed", async () => {
    await page.setContent(`
      <input type="password" aria-label='Key "a": b [ref=e1]' id="inline">
      <input type="password" aria-label="Token" placeholder="Paste the secret" id="placeholder">
      <input aria-label="Account" id="plain">
      <div id="host"></div>
      <iframe srcdoc="<input type=password aria-label=Inner>"></iframe>
      <script>
        host.attachShadow({ mode: "open" }).innerHTML = '<input type="password" aria-label="Shadow">';
      </script>`);
    await page.fill("#inline", "QX-inline: one");
    await page.fill("#placeholder", "QX-placeholder");
    await page.fill("#plain", "visible-account");
    await page.locator("#host input").fill("QX-shadow");
    await page.frameLocator("iframe").getByRole("textbox").fill('"QX-frame"');
    for (const compact of [true, false]) {
      const result = await ServerBrowserPage.snapshot({
        page,
        cdp,
        consoleEntries: [],
        networkEntries: [],
        actionTimeline: [],
        captureScreenshot: false,
        compact,
      });
      const accessibilityTree = String(result.accessibilityTree);
      expect(accessibilityTree).not.toMatch(/QX/);
      expect(accessibilityTree.match(/••••••••/g)).toHaveLength(4);
      expect(accessibilityTree).toContain("visible-account");
      expect(accessibilityTree).toContain("/placeholder: Paste the secret");
    }
  });

  const observeTree = async (
    options: {
      readonly compact?: boolean;
      readonly target?: Page;
      readonly session?: CDPSession;
    } = {},
  ) =>
    String(
      (
        await ServerBrowserPage.snapshot({
          page: options.target ?? page,
          cdp: options.session ?? cdp,
          consoleEntries: [],
          networkEntries: [],
          actionTimeline: [],
          captureScreenshot: false,
          ...(options.compact === undefined ? {} : { compact: options.compact }),
        })
      ).accessibilityTree,
    );
  const refCount = (tree: string) => tree.match(/\[ref=/g)?.length ?? 0;

  // Use uppercase markers so random lowercase base-36 element refs cannot match them.
  // Mark every word of a hidden value, so even a printed fragment fails the check.
  it("masks hidden field values wherever the tree prints them, in any role or frame", async () => {
    const server = NodeHttp.createServer((request, response) => {
      const port = (server.address() as { port: number }).port;
      response.setHeader("content-type", "text/html");
      response.end(
        request.url === "/frame"
          ? '<input type="password" aria-label="Card PIN">'
          : `<label>PIN <input type="password" id="pin"></label>
             <input type="password" role="combobox" aria-label="Combo" id="combo">
             <input type="password" aria-label="Unclickable" style="pointer-events:none" id="unclickable">
             <textarea aria-label="Recovery" style="-webkit-text-security:disc" id="recovery"></textarea>
             <input type="password" autocomplete="current-password" aria-label="Revealed" id="revealed">
             <span id="hint">Hint</span><button aria-labelledby="hint pin">Go</button>
             <input aria-label="Account" id="account">
             <iframe sandbox srcdoc="<input type=password aria-label=Sandboxed>"></iframe>
             <iframe src="http://localhost:${port}/frame"></iframe>`,
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as { port: number };
      await page.goto(`http://127.0.0.1:${port}/`);
      await page.fill("#pin", `QXa it's: "QXb" \\ QXc #QXd -QXe`);
      await page.fill("#combo", "QXcombo");
      await page.fill("#unclickable", "QXunclickable", { force: true });
      await page.fill("#recovery", "QXf\n\tQXg  🔑QXh é\u200bQXi\nQXj");
      await page.fill("#revealed", "QXrevealed");
      // A "show password" toggle turns the field into plain text.
      await page.locator("#revealed").evaluate((field) => field.setAttribute("type", "text"));
      await page.fill("#account", "visible-account");
      await page.frameLocator("iframe[sandbox]").getByRole("textbox").fill("QXsandboxed");
      // A different site, so Chromium renders it in its own process.
      await page.frameLocator("iframe[src]").getByRole("textbox").fill("QXcross");
      for (const compact of [true, false]) {
        const tree = await observeTree({ compact });
        const printed = await page.ariaSnapshot({ mode: "ai", boxes: !compact });
        expect(printed).toMatch(/QX/);
        expect(tree).not.toMatch(/QX/);
        expect(tree).toContain('button "Hint ••••••••"');
        expect(tree).toMatch(/combobox "Combo" .*\[ref=[^\]]+\].*: ••••••••$/m);
        expect(tree).toContain("visible-account");
        expect(tree.split("\n")).toHaveLength(printed.split("\n").length);
        expect(refCount(tree)).toBe(refCount(printed));
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("masks fields that stop hiding, disappear, or appear while the tree is captured", async () => {
    await page.setContent(`
      <input type="password" aria-label="Revealed later" id="revealed">
      <input type="password" aria-label="Removed later" id="removed">`);
    await page.fill("#revealed", "QXrevealed");
    await page.fill("#removed", "QXremoved");
    const original = page.ariaSnapshot.bind(page);
    const captures = vi.spyOn(page, "ariaSnapshot").mockImplementationOnce(async (options) => {
      const tree = await original(options);
      await page.evaluate(`(() => {
        document.querySelector("#revealed").type = "text";
        document.querySelector("#removed").remove();
      })()`);
      return tree;
    });
    let tree = await observeTree();
    expect(tree).not.toMatch(/QX/);
    expect(tree.match(/••••••••/g)).toHaveLength(2);

    await page.setContent("<button>Sign in</button>");
    captures.mockImplementationOnce(async (options) => {
      await page.evaluate(`(() => {
        const added = document.createElement("input");
        added.type = "password";
        added.setAttribute("aria-label", "Added");
        added.value = "QXadded";
        document.body.append(added);
      })()`);
      return original(options);
    });
    tree = await observeTree();
    expect(tree).not.toMatch(/QX/);
    expect(tree.match(/••••••••/g)).toHaveLength(1);
    // Either read saw every value the tree printed, so neither capture repeats.
    expect(captures).toHaveBeenCalledTimes(2);
  });

  it("captures again when a hidden value is edited mid-capture, then withholds the tree", async () => {
    await page.setContent('<input type="password" aria-label="Typing" id="typing">');
    await page.fill("#typing", "QXtyp");
    const original = page.ariaSnapshot.bind(page);
    // A person types during the capture: the tree prints a value neither read saw.
    const typing = async (options: Parameters<Page["ariaSnapshot"]>[0]) => {
      await page.evaluate('document.querySelector("#typing").value += "e"');
      const tree = await original(options);
      await page.evaluate('document.querySelector("#typing").value += "x"');
      return tree;
    };
    const captures = vi.spyOn(page, "ariaSnapshot").mockImplementationOnce(typing);
    let tree = await observeTree();
    expect(tree).not.toMatch(/QX/);
    expect(tree).toMatch(/textbox "Typing" .*: ••••••••$/m);
    expect(captures).toHaveBeenCalledTimes(2);

    captures.mockImplementation(typing);
    tree = await observeTree();
    expect(captures).toHaveBeenCalledTimes(4);
    expect(tree).not.toMatch(/QX/);
    expect(tree).toContain("changed while it was captured");
    expect(refCount(tree)).toBe(0);
  });

  it("captures again when a hidden value goes A→C→A mid-capture, then withholds the tree", async () => {
    await page.setContent(`
      <input aria-label="Search" id="search">
      <input type="password" aria-label="Main" id="main">
      <div id="host"></div>
      <iframe srcdoc="<input type=password aria-label=Inner>"></iframe>
      <script>
        host.attachShadow({ mode: "open" }).innerHTML = '<input type="password" aria-label="Shadow">';
      </script>`);
    const inner = page.frameLocator("iframe").getByRole("textbox");
    const fields = [page.locator("#main"), page.locator("#host input"), inner];
    for (const field of fields) await field.fill("QXsame");
    const original = page.ariaSnapshot.bind(page);
    const captures = vi.spyOn(page, "ariaSnapshot");

    // Typing in a field that shows its text is no reason to capture again.
    captures.mockImplementationOnce(async (options) => {
      await page.fill("#search", "visible-typing");
      return original(options);
    });
    expect(await observeTree()).toContain("visible-typing");
    expect(captures).toHaveBeenCalledTimes(1);

    // Each field in turn: both reads see A while the tree prints C.
    let calls = 1;
    for (const field of fields) {
      const transient = async (options: Parameters<Page["ariaSnapshot"]>[0]) => {
        await field.fill("QXtransient");
        const tree = await original(options);
        await field.fill("QXsame");
        return tree;
      };
      captures.mockImplementationOnce(transient);
      let tree = await observeTree();
      calls += 2;
      expect(tree).not.toMatch(/QX/);
      expect(tree.match(/••••••••/g)).toHaveLength(3);
      expect(captures).toHaveBeenCalledTimes(calls);

      // Edited during every capture: withheld rather than shown partly checked.
      captures.mockImplementationOnce(transient).mockImplementationOnce(transient);
      tree = await observeTree();
      calls += 2;
      expect(tree).not.toMatch(/QX/);
      expect(tree).toContain("changed while it was captured");
      expect(refCount(tree)).toBe(0);
      expect(captures).toHaveBeenCalledTimes(calls);
    }
  });

  it("does not trust a frame that appeared after the edit count started", async () => {
    await page.setContent("<button>Pay</button>");
    const original = page.ariaSnapshot.bind(page);
    // A widget writes its form into a blank frame, which does not navigate, and
    // a person types into it during the capture.
    const captures = vi.spyOn(page, "ariaSnapshot").mockImplementationOnce(async (options) => {
      await page.evaluate(`(() => {
        const frame = document.createElement("iframe");
        document.body.append(frame);
        frame.contentDocument.body.innerHTML = '<input type="password" aria-label="Late">';
      })()`);
      const field = page.frameLocator("iframe").getByRole("textbox");
      await field.fill("QXtransient");
      const tree = await original(options);
      await field.fill("QXlate");
      return tree;
    });
    const tree = await observeTree();
    expect(tree).not.toMatch(/QX/);
    expect(tree.match(/••••••••/g)).toHaveLength(1);
    expect(captures).toHaveBeenCalledTimes(2);
  });

  it("withholds the tree when a frame's edit count is lost", async () => {
    // The frame's own script broke listener removal, so its count cannot be read
    // back. The reads agree, but nothing vouches for the value in between.
    await page.setContent(
      `<iframe srcdoc="<input type=password aria-label=Inner><script>window.removeEventListener = () => { throw new Error('unavailable'); };</script>"></iframe>`,
    );
    const field = page.frameLocator("iframe").getByRole("textbox");
    await field.fill("QXsame");
    const original = page.ariaSnapshot.bind(page);
    const captures = vi.spyOn(page, "ariaSnapshot").mockImplementation(async (options) => {
      await field.fill("QXtransient");
      const tree = await original(options);
      await field.fill("QXsame");
      return tree;
    });
    const tree = await observeTree();
    expect(tree).not.toMatch(/QX/);
    expect(tree).toContain("password fields could not be checked");
    expect(refCount(tree)).toBe(0);
    expect(captures).toHaveBeenCalledTimes(2);
  });

  it("does not trust a capture one of its hidden-field reads missed", async () => {
    await page.setContent('<input type="password" aria-label="Flaky" id="flaky">');
    await page.fill("#flaky", "QXold");
    // The value changes during the first capture, and the read after it fails once.
    await page.evaluate(`(() => {
      const field = document.querySelector("#flaky");
      const native = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
      const initial = native.get.call(field);
      let failed = false;
      Object.defineProperty(field, "value", {
        get() {
          const value = native.get.call(this);
          if (value !== initial && !failed) {
            failed = true;
            throw new Error("unavailable");
          }
          return value;
        },
        set(value) {
          native.set.call(this, value);
        },
      });
    })()`);
    const original = page.ariaSnapshot.bind(page);
    const captures = vi.spyOn(page, "ariaSnapshot").mockImplementationOnce(async (options) => {
      await page.locator("#flaky").fill("QXnew");
      return original(options);
    });
    const tree = await observeTree();
    expect(tree).not.toMatch(/QX/);
    expect(tree).toMatch(/textbox "Flaky" .*: ••••••••$/m);
    expect(captures).toHaveBeenCalledTimes(2);
  });

  it("bounds the hidden field text a snapshot checks", async () => {
    // Values full of pattern syntax, near the per-value limit, beside many plain fields.
    const fields = (hidden: number, plain: number, hiddenValue: string) => `(() => {
      const form = document.createElement("form");
      for (let i = 0; i < ${hidden}; i++) {
        const field = document.createElement("input");
        field.type = "password";
        field.setAttribute("aria-label", "Hidden " + i);
        field.value = ${hiddenValue};
        form.append(field);
      }
      for (let i = 0; i < ${plain}; i++) {
        const field = document.createElement("input");
        field.setAttribute("aria-label", "Plain " + i);
        field.value = "visible" + i;
        form.append(field);
      }
      document.body.replaceChildren(form);
    })()`;
    await page.setContent("<body></body>");
    await page.evaluate(fields(150, 1000, '"QX(" + i + ")[*+?{" + "\\\\".repeat(i % 3) + "}$"'));
    const masked = await observeTree();
    expect(masked).not.toMatch(/QX/);
    expect(masked.match(/••••••••/g)).toHaveLength(150);
    expect(masked.match(/visible\d+/g)).toHaveLength(1000);

    await page.setContent(
      '<textarea aria-label="Key" style="-webkit-text-security:disc" id="key"></textarea>',
    );
    await page.fill("#key", "QX " + "K".repeat(8_189));
    expect(await observeTree()).toMatch(/textbox "Key" .*: ••••••••$/m);
    await page.fill("#key", "QX " + "K".repeat(8_190));
    const oversized = await observeTree();
    expect(oversized).not.toMatch(/QX|KKKK/);
    expect(oversized).toContain("more hidden field text than a snapshot checks");

    await page.evaluate(fields(201, 0, '"QX" + i'));
    const crowded = await observeTree();
    expect(crowded).not.toMatch(/QX/);
    expect(crowded).toContain("more hidden field text than a snapshot checks");
  });

  it("withholds the tree when a frame's hidden fields cannot be read", async () => {
    await page.setContent(
      '<input aria-label="Plain" value="visible"><iframe srcdoc="<input type=password aria-label=Inner>"></iframe>',
    );
    const inner = page.frameLocator("iframe").getByRole("textbox");
    await inner.fill("QXinner");
    // Playwright prints the tree from an isolated world, so the page's own
    // getter cannot hide the value there, only from the masking read.
    await inner.evaluate((field) =>
      Object.defineProperty(field, "value", {
        get: () => {
          throw new Error("unreadable");
        },
      }),
    );
    const tree = await observeTree();
    expect(tree).not.toMatch(/QX/);
    expect(tree).toContain("withheld");
    expect(refCount(tree)).toBe(0);
  });

  it("masks hidden fields in screenshots (including revealed passwords and iframes) and withholds unchecked screenshots", async () => {
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 400,
      height: 300,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await page.setContent(`
      <style>
        body { margin: 0; background: #ffffff; }
        #revealed { position: fixed; left: 20px; top: 20px; width: 160px; height: 40px; border: 0; padding: 0; background: #ff0000; color: #ff0000; }
        #plain { position: fixed; left: 20px; top: 80px; width: 160px; height: 40px; border: 0; padding: 0; background: #00ff00; color: #00ff00; }
        iframe { position: fixed; left: 20px; top: 140px; width: 160px; height: 60px; border: 0; }
      </style>
      <input id="revealed" type="password" autocomplete="current-password">
      <input id="plain" type="text">
      <iframe srcdoc='<style>body{margin:0;background:#ffffff}input{position:fixed;left:0;top:0;width:160px;height:40px;border:0;padding:0;background:#0000ff;color:#0000ff}</style><input type="password" autocomplete="current-password">'></iframe>
    `);
    await page.fill("#revealed", "QX-revealed-secret");
    await page.locator("#revealed").evaluate((el) => el.setAttribute("type", "text"));
    await page.fill("#plain", "visible-user");
    const inner = page.frameLocator("iframe").locator("input");
    await inner.fill("QX-iframe-secret");
    await inner.evaluate((el) => el.setAttribute("type", "text"));

    const result = await takeSnapshot();
    expect(result.screenshot.data.length).toBeGreaterThan(0);

    const probe = await browser.newPage();
    try {
      const sample = (await probe.evaluate(`(async () => {
        const image = new Image();
        image.src = "data:image/png;base64,${result.screenshot.data}";
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = image.width;
        canvas.height = image.height;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(image, 0, 0);
        const at = (x, y) => [...ctx.getImageData(x, y, 1, 1).data].join(",");
        return {
          revealed: at(100, 40),
          plain: at(100, 100),
          iframeRevealed: at(100, 160),
        };
      })()`)) as { revealed: string; plain: string; iframeRevealed: string };
      // Both revealed password fields (main frame and iframe) must be masked, not raw red/blue.
      expect(sample.revealed).not.toBe("255,0,0,255");
      expect(sample.iframeRevealed).not.toBe("0,0,255,255");
      // The ordinary visible input stays untouched (green).
      expect(sample.plain).toBe("0,255,0,255");
    } finally {
      await probe.close();
    }

    // When a frame's hidden fields cannot be verified, the screenshot is withheld too.
    await inner.evaluate((field) =>
      Object.defineProperty(field, "value", {
        get: () => {
          throw new Error("unreadable");
        },
      }),
    );
    const unchecked = await takeSnapshot();
    expect(unchecked.accessibilityTree).toContain("withheld");
    expect(unchecked.screenshot.data).toBe("");
  });

  it("keeps empty and dotted password fields in the picture", async () => {
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 400,
      height: 300,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await page.setContent(`
      <style>
        body { margin: 0; background: #ffffff; }
        input { position: fixed; left: 20px; width: 160px; height: 40px; border: 0; padding: 0; color: #00ff00; background: #00ff00; }
      </style>
      <input id="dotted" style="top: 20px" type="password">
      <input id="empty" style="top: 80px" type="password" autocomplete="new-password">
      <input id="emptyText" style="top: 140px" type="text" autocomplete="new-password">
      <input id="revealed" style="top: 200px" type="text" autocomplete="new-password">
    `);
    await page.fill("#dotted", "QX-dotted-secret");
    await page.fill("#revealed", "QX-revealed-secret");
    const { screenshot } = await takeSnapshot();
    const probe = await browser.newPage();
    try {
      const colors = await probe.evaluate(`(async () => {
        const image = new Image();
        image.src = "data:image/png;base64,${screenshot.data}";
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = image.width;
        canvas.height = image.height;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(image, 0, 0);
        return [40, 100, 160, 220].map((y) => [...ctx.getImageData(100, y, 1, 1).data].join(",") === "0,255,0,255");
      })()`);
      expect(colors).toEqual([true, true, true, false]);
    } finally {
      await probe.close();
    }
  });

  it("masks one-time codes, card fields and revealed password inputs in trees, frames and screenshots", async () => {
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 400,
      height: 360,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await page.setContent(`
      <style>
        body { margin: 0; background: #ffffff; }
        input { position: fixed; left: 20px; width: 160px; height: 32px; border: 0; padding: 0; color: #00ff00; background: #00ff00; }
        iframe { position: fixed; left: 20px; top: 220px; width: 200px; height: 100px; border: 0; }
      </style>
      <input id="otp" style="top: 10px" autocomplete="one-time-code" aria-label="Code">
      <input id="card" style="top: 60px" autocomplete="section-pay cc-number" aria-label="Card">
      <input id="csc" style="top: 110px" autocomplete="cc-csc" aria-label="CVC">
      <input id="pw" style="top: 160px" type="password" aria-label="Password">
      <iframe srcdoc='<style>body{margin:0;background:#fff}input{position:fixed;left:0;width:160px;height:32px;border:0;padding:0;color:#0000ff;background:#0000ff}</style><input id="fotp" style="top:0" autocomplete="one-time-code" aria-label="Frame code"><input id="fpw" style="top:48px" type="password" aria-label="Frame password">'></iframe>
    `);
    await page.frameLocator("iframe").locator("#fpw").waitFor();
    // Initial snapshot observes the password inputs before their type changes, even while empty.
    await takeSnapshot();
    await page.fill("#otp", "739204");
    await page.fill("#card", "4111222233334444");
    await page.fill("#csc", "842");
    await page.fill("#pw", "QXplainToggle");
    await page.frameLocator("iframe").locator("#fotp").fill("551920");
    await page.frameLocator("iframe").locator("#fpw").fill("QXframeToggle");
    // Simulate a "show password" toggle with no autocomplete attribute, even after a takeover.
    ServerBrowserPage.invalidateRefs(page);
    await page.locator("#pw").evaluate((el) => {
      (el as unknown as { type: string }).type = "text";
    });
    await page
      .frameLocator("iframe")
      .locator("#fpw")
      .evaluate((el) => {
        (el as unknown as { type: string }).type = "text";
      });

    const { accessibilityTree, screenshot } = await takeSnapshot();
    const tree = String(accessibilityTree);
    for (const secret of [
      "739204",
      "4111222233334444",
      "842",
      "QXplainToggle",
      "551920",
      "QXframeToggle",
    ]) {
      expect(tree).not.toContain(secret);
    }
    expect(tree.match(/••••••••/g)?.length).toBeGreaterThanOrEqual(6);

    const probe = await browser.newPage();
    try {
      const unmasked = await probe.evaluate(`(async () => {
        const image = new Image();
        image.src = "data:image/png;base64,${screenshot.data}";
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = image.width;
        canvas.height = image.height;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(image, 0, 0);
        const green = (y) => [...ctx.getImageData(100, y, 1, 1).data].join(",") === "0,255,0,255";
        const blue = (y) => [...ctx.getImageData(100, y, 1, 1).data].join(",") === "0,0,255,255";
        return [green(26), green(76), green(126), green(176), blue(236), blue(284)];
      })()`);
      expect(unmasked).toEqual([false, false, false, false, false, false]);
    } finally {
      await probe.close();
    }
  });

  it("shows a drawing that is opened by itself, which has no body", async () => {
    await page.goto(
      `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg"><title>Logo</title><a href="/shop"><text y="20">To the shop</text></a></svg>')}`,
    );
    const { accessibilityTree, screenshot } = await takeSnapshot();
    expect(accessibilityTree).toContain("To the shop");
    expect(screenshot.width).toBeGreaterThan(0);
  });

  // Let the real Playwright deadlines elapse side by side. Each test has its
  // own browser context and uses only its own page, frames and CDP session.
  const waiting = test.extend("tab", async ({ onTestFinished }) => {
    const context = await browser.newContext();
    onTestFinished(() => context.close());
    const page = await context.newPage();
    return { page, cdp: await context.newCDPSession(page) };
  }).concurrent;

  waiting("says that a field is read-only instead of missing", async ({ tab: { page } }) => {
    await page.setContent('<input readonly value="fixed">');
    const failure = await ServerBrowserPage.type(page, {
      selector: "input",
      text: "x",
      clear: true,
      timeoutMs: 1_000,
    }).catch(ServerBrowserPage.toOperationError);
    expect(failure).toMatchObject({ tag: "PreviewAutomationTargetNotEditableError" });
  });

  waiting(
    "says that an action did not run only when the page got no input",
    async ({ tab: { page } }) => {
      await page.setContent(
        '<button id="buy">Buy</button><button id="gone" hidden>Gone</button><select><option>S</option></select>',
      );
      const failure = (action: Promise<unknown>) =>
        action.then(
          () => expect.unreachable(),
          (cause: unknown) => ServerBrowserPage.toOperationError(cause).detail,
        );
      const timeoutMs = 300;
      const { click, drag, select, type } = ServerBrowserPage;
      expect(await failure(click(page, { locator: "#none", timeoutMs }))).toEqual({
        reason: "absent",
        notRun: true,
      });
      expect(
        await failure(type(page, { locator: "#gone", text: "x", clear: true, timeoutMs })),
      ).toEqual({ reason: "hidden", notRun: true });
      expect(await failure(select(page, { locator: "select", values: ["XL"], timeoutMs }))).toEqual(
        {
          unmet: 'no option "XL"',
          notRun: true,
        },
      );
      // Here the mouse already went down on the source. The target is looked at last, so a slow
      // computer needs a longer budget to see it at all.
      expect(
        await failure(drag(page, { source: "#buy", target: "#gone", timeoutMs: 2_000 })),
      ).toEqual({ reason: "hidden" });
    },
  );

  waiting(
    "shows the page around a frame whose server never answers",
    async ({ tab: { page, cdp } }) => {
      const server = NodeHttp.createServer(() => {});
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        const { port } = server.address() as { port: number };
        await page.setContent(
          '<button onclick="this.textContent=\'saved\'">Save</button><iframe srcdoc="<button>Near</button>"></iframe>',
        );
        await page.frameLocator("iframe").getByRole("button").waitFor();
        await page.evaluate(`(() => {
        const frame = document.createElement("iframe");
        frame.src = "http://127.0.0.1:${port}/";
        document.body.append(frame);
      })()`);
        // This is also the observation after an action, which has a two-second deadline.
        const tree = await ServerBrowserPage.withDeadline(
          observeTree({ target: page, session: cdp }),
          2_000,
          () => new Error("An uncommitted frame held up the action result."),
        );
        expect(tree).toContain('button "Near"');
        await ServerBrowserPage.click(page, { locator: buttonLocator(tree, "Save") });
        expect(await page.locator("button").textContent()).toBe("saved");
      } finally {
        server.closeAllConnections();
        server.close();
      }
    },
  );

  it("reports a painted change in a ready frame while another still has no document", async () => {
    const pending = Promise.withResolvers<void>();
    await page.route("https://store.test/unanswered", () => pending.resolve());
    await page.route("https://store.test/home", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<iframe sandbox="allow-scripts" srcdoc='<button onclick="requestAnimationFrame(() => this.textContent = 123)">Save</button>'></iframe>
          <iframe src="https://store.test/unanswered"></iframe>`,
      }),
    );
    await page.goto("https://store.test/home", { waitUntil: "domcontentloaded" });
    await pending.promise;
    await page.frameLocator("iframe").first().getByRole("button").click();
    await ServerBrowserPage.withDeadline(
      ServerBrowserPage.waitForActionPaint(page),
      300,
      () => new Error("The uncommitted frame held up painting."),
    );
    await ServerBrowserPage.withDeadline(
      ServerBrowserPage.waitFor(page, { text: "123", timeoutMs: 300 }),
      300,
      () => new Error("The uncommitted frame held up a match."),
    );
  });

  it("rechecks a pending iframe that first loads a masked field during capture", async () => {
    const pending = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    await page.route("https://store.test/form", async (route) => {
      pending.resolve();
      await resume.promise;
      await route.fulfill({
        contentType: "text/html",
        body: '<input type="password" value="QXentered"><button>QXentered</button>',
      });
    });
    await page.setContent('<iframe src="https://store.test/form"></iframe>', {
      waitUntil: "domcontentloaded",
    });
    await pending.promise;
    const original = page.ariaSnapshot.bind(page);
    const snapshots = vi.spyOn(page, "ariaSnapshot").mockImplementationOnce(async (options) => {
      resume.resolve();
      await page.frameLocator("iframe").getByRole("button").waitFor();
      return original(options);
    });
    const tree = await observeTree({ compact: true });
    expect(snapshots).toHaveBeenCalledTimes(2);
    expect(tree).toContain("button");
    expect(tree).toContain("••••••••");
    expect(tree).not.toContain("QXentered");
  });

  waiting(
    "withholds the tree when it shows a frame that did not answer before",
    async ({ tab: { page, cdp } }) => {
      await page.setContent('<iframe srcdoc="<input type=password aria-label=Inner>"></iframe>');
      await page.frameLocator("iframe").getByRole("textbox").fill("QXinner");
      vi.spyOn(page.frames()[1]!, "evaluateHandle").mockImplementation(
        () => new Promise<never>(() => {}),
      );
      const tree = await observeTree({ target: page, session: cdp });
      expect(tree).not.toMatch(/QX/);
      expect(tree).toContain("password fields could not be checked");
      expect(refCount(tree)).toBe(0);
    },
  );

  it("masks a short value only where it stands alone and keeps the tree's structure", async () => {
    await page.setContent(`
      <p>about ab tab</p>
      <input type="password" aria-label="Short" id="short">
      <input type="password" aria-label="Bracketed" id="bracketed">
      <button onclick="this.textContent='saved'">Save</button>`);
    await page.fill("#short", "ab");
    await page.fill("#bracketed", "[ref=e1] [box=0,0,1,1]");
    const tree = await observeTree();
    expect(tree).toContain("about •••••••• tab");
    expect(tree).toMatch(/textbox "Short" .*\[ref=[^\]]+\].*: ••••••••$/m);
    expect(tree).toMatch(/textbox "Bracketed" .*\[ref=[^\]]+\].*: "?••••••••"?$/m);
    expect(tree).not.toContain("box=0,0,1,1");
    await ServerBrowserPage.click(page, { locator: buttonLocator(tree, "Save") });
    expect(await page.locator("button").textContent()).toBe("saved");
  });

  it("masks hidden field values in a desktop tab driven over CDP", async () => {
    // The desktop app hands the server a CDP endpoint for a page it owns.
    const userDataDir = tempDir("t3-desktop-tab-");
    const desktop = await chromium.launchPersistentContext(userDataDir, {
      headless: true,
      executablePath: chromiumExecutable!,
      args: ["--remote-debugging-port=0"],
    });
    try {
      const endpoint = await desktopEndpoint(userDataDir);
      const connection = await chromium.connectOverCDP(endpoint);
      try {
        const tab = connection.contexts().flatMap((context) => context.pages())[0]!;
        await tab.setContent(`
          <input type="password" aria-label="Password" id="password">
          <input aria-label="Email" id="email">
          <iframe srcdoc="<input type=password aria-label=Inner>"></iframe>`);
        await tab.fill("#password", "QXdesktop");
        await tab.fill("#email", "visible-email");
        await tab.frameLocator("iframe").getByRole("textbox").fill("QXdesktopframe");
        const tree = await observeTree({
          target: tab,
          session: await tab.context().newCDPSession(tab),
        });
        expect(tree).not.toMatch(/QX/);
        expect(tree.match(/••••••••/g)).toHaveLength(2);
        expect(tree).toContain("visible-email");
      } finally {
        await connection.close();
      }
    } finally {
      await desktop.close();
    }
  });

  it("gives a page of the desktop app a file of 50 MB", async () => {
    const directory = tempDir("t3-desktop-upload-");
    const film = NodePath.join(directory, "film.mp4");
    NodeFS.writeFileSync(film, Buffer.alloc(50 * 1024 * 1024));
    const desktop = await chromium.launchPersistentContext(NodePath.join(directory, "profile"), {
      headless: true,
      executablePath: chromiumExecutable!,
      args: ["--remote-debugging-port=0"],
    });
    const contexts = new ServerBrowserContexts({
      executable: async () => chromiumExecutable!,
      profilesDir: NodePath.join(directory, "profiles"),
    });
    try {
      const endpoint = await desktopEndpoint(NodePath.join(directory, "profile"));
      const tab = await contexts.connectDesktopPage(endpoint);
      try {
        await tab.page.setContent('<input type="file">');
        await ServerBrowserPage.setInputFiles(tab.page, { locator: "input", paths: [film] });
        const read = await tab.page.locator("input").evaluate(async (element) => {
          const file = (element as unknown as { files: ReadonlyArray<File> }).files[0]!;
          return [file.name, (await file.arrayBuffer()).byteLength];
        });
        expect(read).toEqual(["film.mp4", 50 * 1024 * 1024]);
      } finally {
        await tab.browser.close();
      }
    } finally {
      await contexts.close();
      await desktop.close();
    }
  });

  it("types into the focused field of a frame, as a card form has one", async () => {
    const card = "<input aria-label=card>".replaceAll('"', "&quot;");
    await page.setContent(
      `<input aria-label="parent"><iframe srcdoc="<iframe srcdoc='${card}'></iframe>"></iframe>`,
    );
    const field = page.frameLocator("iframe").frameLocator("iframe").getByRole("textbox");
    await field.click();
    await ServerBrowserPage.type(page, { text: "4242" });
    await ServerBrowserPage.type(page, { text: " 4242" });
    expect(await field.inputValue()).toBe("4242 4242");
    await ServerBrowserPage.type(page, { text: "1", clear: true });
    expect(await field.inputValue()).toBe("1");
    expect(await page.getByRole("textbox", { name: "parent" }).inputValue()).toBe("");
  });

  it("recognizes text consumed once by the terminal even though it clears its input", async () => {
    await page.setContent(`
      <textarea class="t3-ghostty-input" aria-label="Terminal input"
        oninput="document.querySelector('output').textContent += this.value; this.value = ''"></textarea>
      <output></output>
    `);
    const field = page.getByRole("textbox");
    await field.focus();
    await ServerBrowserPage.type(page, { text: "first" });
    await ServerBrowserPage.type(page, { locator: "textarea", text: " second" });
    expect(await field.inputValue()).toBe("");
    expect(await page.locator("output").textContent()).toBe("first second");
  });

  it("reports terminal input blocked before delivery", async () => {
    await page.setContent(
      '<textarea class="t3-ghostty-input" onbeforeinput="event.preventDefault()"></textarea>',
    );
    await expect(
      ServerBrowserPage.type(page, { locator: "textarea", text: "blocked" }),
    ).rejects.toThrow(/did not retain/);
  });

  it("does not append a replacement to text already sent to a terminal", async () => {
    await page.setContent(`
      <textarea class="t3-ghostty-input" oninput="document.querySelector('output').textContent += this.value; this.value = ''"></textarea>
      <output>prior</output>
    `);
    await page.locator("textarea").focus();
    for (const locator of [undefined, "textarea"]) {
      await expect(
        ServerBrowserPage.type(page, { ...(locator && { locator }), text: "new", clear: true }),
      ).rejects.toThrow(/cannot clear/i);
    }
    expect(await page.locator("output").textContent()).toBe("prior");
  });

  it("reports rejected typing without echoing field values", async () => {
    await page.setContent('<input aria-label="Secret" type="password" oninput="this.value=\'\'">');
    await expect(
      ServerBrowserPage.type(page, { locator: "input", text: "sensitive-value", clear: true }),
    ).rejects.toThrow(/did not retain/);
    await expect(
      ServerBrowserPage.type(page, { locator: "input", text: "sensitive-value", clear: true }),
    ).rejects.not.toThrow(/sensitive-value/);
  });

  it("reports page normalization honestly and leaves the formatted value for inspection", async () => {
    await page.setContent('<input oninput="this.value=this.value.toUpperCase()">');
    await expect(
      ServerBrowserPage.type(page, { locator: "input", text: "ab", clear: true }),
    ).rejects.toThrow(/formatted, changed or rejected/);
    expect(await page.locator("input").inputValue()).toBe("AB");
  });

  it("recognizes text kept by a rich editor despite its display formatting", async () => {
    await page.setContent(`<div contenteditable style="text-transform: uppercase"
      oninput="this.textContent=this.textContent.replaceAll('\u00a0',' ')"></div>`);
    const editor = page.locator("[contenteditable]");
    await ServerBrowserPage.type(page, {
      locator: "[contenteditable]",
      text: "New  post",
      clear: true,
    });
    expect(await editor.innerText()).toBe("NEW POST");
    expect(await editor.textContent()).toBe("New  post");
  });

  it("recognizes appended text in a rich editor despite display formatting, and rejects blocked edits", async () => {
    await page.setContent(`<div contenteditable style="text-transform: uppercase">Hello </div>`);
    const editor = page.locator("[contenteditable]");
    await editor.click();
    await page.keyboard.press("End");
    await ServerBrowserPage.type(page, {
      locator: "[contenteditable]",
      text: "world",
      clear: false,
    });
    expect(await editor.innerText()).toBe("HELLOWORLD");
    expect(await editor.textContent()).toContain("world");

    await page.setContent(
      `<div contenteditable style="text-transform: uppercase" oninput="this.textContent='blocked'">Hello </div>`,
    );
    await expect(
      ServerBrowserPage.type(page, { locator: "[contenteditable]", text: "world", clear: false }),
    ).rejects.toThrow(/did not retain/);
  });

  it("does not accept text a rich editor split in two or replaced", async () => {
    await page.setContent(`<div contenteditable oninput="this.innerHTML='One<br>Two'"></div>`);
    await expect(
      ServerBrowserPage.type(page, { locator: "[contenteditable]", text: "OneTwo", clear: true }),
    ).rejects.toThrow(/did not retain/);
  });

  it("detects contenteditable handlers replacing inserted text without clear", async () => {
    await page.setContent(
      '<div contenteditable="true" oninput="this.textContent=\'blocked\'">old</div>',
    );
    await expect(
      ServerBrowserPage.type(page, { locator: "[contenteditable]", text: "sensitive-value" }),
    ).rejects.toThrow(/did not retain/);
  });

  it("verifies selection replacement in nested contenteditable text", async () => {
    await page.setContent(
      '<div contenteditable="true"><b>before </b><span>replace</span> after</div>',
    );
    await page.locator("[contenteditable]").evaluate((element) => {
      const range = element.ownerDocument.createRange();
      range.selectNodeContents(element.querySelector("span")!);
      const selection = element.ownerDocument.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
    });
    await ServerBrowserPage.type(page, { locator: "[contenteditable]", text: "new text" });
    expect((await page.locator("[contenteditable]").textContent())?.replace(/\u00a0/g, " ")).toBe(
      "before new text after",
    );
  });

  it("verifies the original focused field when input automatically advances focus", async () => {
    await page.setContent(
      '<input id="first" oninput="document.querySelector(\'#next\').focus()"><input id="next">',
    );
    await page.locator("#first").focus();
    await ServerBrowserPage.type(page, { text: "1" });
    expect(await page.locator("#first").inputValue()).toBe("1");
    expect(await page.locator("#next").inputValue()).toBe("");
  });

  it.each(["locator", "focus"])(
    "clears a rich editor with a placeholder break by %s",
    async (mode) => {
      await page.setContent(
        `<div contenteditable="true" oninput="if (!this.textContent) this.innerHTML='<p><br></p>'">draft</div>`,
      );
      const editor = page.locator("[contenteditable]");
      await editor.focus();
      await ServerBrowserPage.type(page, {
        ...(mode === "locator" ? { locator: "[contenteditable]" } : {}),
        clear: true,
        text: "",
      });
      expect(await editor.textContent()).toBe("");
      await ServerBrowserPage.type(page, { text: "new draft" });
      expect(await editor.textContent()).toBe("new draft");
    },
  );

  it("reports a literal newline left in a textarea after clearing", async () => {
    await page.setContent(`<textarea oninput="this.value='\\n'">draft</textarea>`);
    await expect(
      ServerBrowserPage.type(page, { locator: "textarea", clear: true, text: "" }),
    ).rejects.toThrow(/did not retain/);
  });

  it("retains multiline contenteditable text while replacing and inserting", async () => {
    await page.setContent('<div contenteditable="true">old</div>');
    await ServerBrowserPage.type(page, {
      locator: "[contenteditable]",
      clear: true,
      text: "hello\nworld",
    });
    expect(await page.locator("[contenteditable]").innerText()).toBe("hello\nworld");
    await ServerBrowserPage.type(page, { locator: "[contenteditable]", text: "\nnext" });
    expect(await page.locator("[contenteditable]").innerText()).toBe("hello\nworld\nnext");
  });

  it("accepts lines that an editor keeps as paragraphs, and Windows line breaks", async () => {
    await page.setContent('<div contenteditable="true"><p>old</p></div><textarea></textarea>');
    await ServerBrowserPage.type(page, {
      locator: "[contenteditable]",
      clear: true,
      text: "hello\nworld",
    });
    expect(await page.locator("[contenteditable]").innerHTML()).toBe("<p>hello</p><p>world</p>");
    await ServerBrowserPage.type(page, { locator: "textarea", clear: true, text: "a\r\nb" });
    expect(await page.locator("textarea").inputValue()).toBe("a\nb");
    await ServerBrowserPage.type(page, { locator: "textarea", text: "\r\nc" });
    expect(await page.locator("textarea").inputValue()).toBe("a\nb\nc");
  });

  it("does not type into another field when clearing moves focus", async () => {
    await page.setContent(
      '<input id="first" value="old" oninput="document.querySelector(\'#next\').focus()"><input id="next">',
    );
    await page.locator("#first").focus();
    await expect(ServerBrowserPage.type(page, { clear: true, text: "new" })).rejects.toThrow(
      /moved focus/,
    );
    expect(await page.locator("#next").inputValue()).toBe("");
  });

  it.each(["aria-ref=e1", " aria-ref=e1", "css=body >> aria-ref=e1"])(
    "does not allow native refs to bypass generation validation (%s)",
    async (locator) => {
      await page.setContent("<button>continue</button>");
      await takeSnapshot();
      await expect(ServerBrowserPage.click(page, { locator })).rejects.toThrow(/stale/);
    },
  );

  it("preserves CSS selectors containing an aria-ref attribute", async () => {
    await page.setContent(
      '<button aria-ref="save" onclick="this.textContent=\'saved\'">save</button>',
    );
    await ServerBrowserPage.click(page, { selector: 'button[aria-ref="save"]' });
    expect(await page.locator("button").textContent()).toBe("saved");
  });

  it("preserves quoted attribute values containing ref engine text", async () => {
    await page.setContent(
      '<button data-example=" >> aria-ref=e1" onclick="this.textContent=\'saved\'">save</button>',
    );
    await ServerBrowserPage.click(page, { selector: 'button[data-example=" >> aria-ref=e1"]' });
    expect(await page.locator("button").textContent()).toBe("saved");
  });

  it("reads a snapshot ref however it was copied", async () => {
    await page.setContent("<button onclick=\"this.textContent += '!'\">Buy</button>");
    const ref = locators((await takeSnapshot()).accessibilityTree)[0]!.replace("aria-ref=", "");
    for (const locator of [ref, `[ref=${ref}]`, `ref=${ref}`, `aria-ref="${ref}"`])
      await ServerBrowserPage.click(page, { locator });
    expect(await page.textContent("button")).toBe("Buy!!!!");
    // One from another snapshot, or from before refs were numbers, is stale, not a broken selector.
    for (const locator of ["zz99-e3", "zz99-f1e3", "e3", ref.replace(/\d$/, "")])
      await expect(ServerBrowserPage.click(page, { locator })).rejects.toMatchObject({
        detail: { staleRef: true },
      });
  });

  it("numbers refs, one per element and none twice", async () => {
    await page.setContent(
      '<button id="a">Buy</button><button id="b">Sell</button><iframe srcdoc="<button>Ad</button>"></iframe>',
    );
    await page.frameLocator("iframe").getByRole("button").waitFor();
    const first = String((await takeSnapshot()).accessibilityTree);
    const all = locators(first);
    // Short for a model to read and write, and never Playwright's own `e3`.
    for (const locator of all) expect(locator).toMatch(/^aria-ref=e\d{6}$/);
    expect(new Set(all).size).toBe(all.length);
    // An element out of sight for a while comes back under its number.
    const setHidden = (hidden: boolean) =>
      page.locator("#a").evaluate((button, value) => {
        (button as unknown as { hidden: boolean }).hidden = value;
      }, hidden);
    await setHidden(true);
    const without = String((await takeSnapshot()).accessibilityTree);
    expect(without).not.toContain('"Buy"');
    await setHidden(false);
    const again = String((await takeSnapshot()).accessibilityTree);
    expect(buttonLocator(again, "Buy")).toBe(buttonLocator(first, "Buy"));
    // Another document counts on, also where Playwright starts from one again.
    await page.goto("data:text/html,<button>Buy</button>");
    const next = locators((await takeSnapshot()).accessibilityTree);
    expect(next.length).toBeGreaterThan(0);
    for (const locator of next) expect(all).not.toContain(locator);
  });

  it("presses keys by the names agents use and holds none down after a failure", async () => {
    await page.setContent(
      "<script>window.keys = []; onkeydown = (event) => keys.push((event.ctrlKey ? 'ctrl ' : '') + event.key)</script>",
    );
    await expect(
      ServerBrowserPage.press(page, { key: "nokey", modifiers: ["Control"] }),
    ).rejects.toThrow("Unknown key");
    for (const key of ["a", " ", "esc", "enter", "+", "Ctrl+b", "Ctrl++"])
      await ServerBrowserPage.press(page, { key });
    expect(((await page.evaluate("window.keys")) as string[]).join(",")).toBe(
      "ctrl Control,a, ,Escape,Enter,+,ctrl Control,ctrl b,ctrl Control,ctrl +",
    );
  });

  it("refuses a point outside the view, where a click does nothing", async () => {
    await expect(ServerBrowserPage.click(page, { x: 10, y: 99_999 })).rejects.toThrow(
      /outside the \d+x\d+ view/,
    );
  });

  it("right-clicks, double-clicks, hovers, selects, and drags like a pointer user", async () => {
    await page.setContent(`
      <style>#menu { position: absolute; display: none } #hover:hover + #menu { display: block }</style>
      <button id="target">target</button>
      <div id="hover">hover me</div><div id="menu">menu item</div>
      <select id="size"><option value="s">Small</option><option value="l">Large</option></select>
      <div id="card" draggable="true">card</div><div id="lane" style="height:40px">lane</div>
      <p id="log"></p>
      <script>
        const log = (text) => (document.getElementById("log").textContent += text + ";");
        const target = document.getElementById("target");
        target.addEventListener("contextmenu", (event) => { event.preventDefault(); log("context"); });
        target.addEventListener("dblclick", () => log("dblclick"));
        document.getElementById("card").addEventListener("dragstart", (event) =>
          event.dataTransfer.setData("text/plain", "card"),
        );
        for (const type of ["dragenter", "dragover"])
          document.getElementById("lane").addEventListener(type, (event) => event.preventDefault());
        document.getElementById("lane").addEventListener("drop", () => log("drop"));
      </script>`);
    await ServerBrowserPage.click(page, { locator: "#target", button: "right" });
    await ServerBrowserPage.click(page, { locator: "#target", clickCount: 2 });
    await ServerBrowserPage.hover(page, { locator: "#hover" });
    expect(await page.isVisible("#menu")).toBe(true);
    // A visible label selects the same option as its value.
    expect(await ServerBrowserPage.select(page, { locator: "#size", values: ["Large"] })).toEqual({
      selected: ["l"],
    });
    await ServerBrowserPage.drag(page, { source: "#card", target: "#lane" });
    expect(await page.textContent("#log")).toBe("context;dblclick;drop;");
    await expect(
      ServerBrowserPage.select(page, { locator: "#target", values: ["s"] }),
    ).rejects.toMatchObject({ tag: "PreviewAutomationTargetNotEditableError" });
  });

  it("moves a card after the pointer has travelled far enough to start dragging", async () => {
    await page.setContent(`
      <button id="card">Card</button>
      <button id="lane" style="margin-left:200px">Empty</button>
      <script>
        card.onpointerdown = (down) => {
          card.setPointerCapture(down.pointerId);
          let dragging = false;
          let overLane = false;
          card.onpointermove = (event) => {
            if (!dragging) {
              dragging = Math.abs(event.clientX - down.clientX) > 6;
              return;
            }
            overLane = document.elementFromPoint(event.clientX, event.clientY) === lane;
          };
          card.onpointerup = () => { if (overLane) lane.textContent = 'Card'; };
        };
      </script>`);
    await ServerBrowserPage.drag(page, { source: "#card", target: "#lane" });
    expect(await page.textContent("#lane")).toBe("Card");
  });

  it("shows the agent's pointer at each target before the action reaches the page", async () => {
    await page.setContent(`
      <button id="go" style="position:absolute;left:100px;top:40px;width:80px;height:20px">go</button>
      <div id="tip" style="position:absolute;left:300px;top:40px;width:60px;height:20px">tip</div>
      <div id="card" draggable="true" style="position:absolute;left:20px;top:120px;width:40px;height:40px">card</div>
      <div id="lane" style="position:absolute;left:220px;top:120px;width:100px;height:40px">lane</div>
      <script>
        window.seen = [];
        go.onclick = () => seen.push("click");
        tip.onmouseenter = () => seen.push("hover");
        card.ondragstart = (event) => event.dataTransfer.setData("text/plain", "card");
        lane.ondragover = (event) => event.preventDefault();
        lane.ondrop = () => seen.push("drop");
      </script>`);
    const shown: Array<string> = [];
    const pointer: ServerBrowserPage.PointerReporter = async ({ x, y }, phase) => {
      const seen = await page.evaluate("window.seen.length");
      shown.push(`${phase}@${Math.round(x)},${Math.round(y)} after ${seen}`);
    };
    await ServerBrowserPage.click(page, { locator: "#go" }, pointer);
    await ServerBrowserPage.hover(page, { locator: "#tip" }, pointer);
    await ServerBrowserPage.drag(page, { source: "#card", target: "#lane" }, pointer);
    expect(shown).toEqual([
      "click@140,50 after 0",
      "move@330,50 after 1",
      "move@40,140 after 2",
      "move@270,140 after 2",
    ]);
    expect(await page.evaluate("window.seen")).toEqual(["click", "hover", "drop"]);
  });

  it("presents a headless page as Chrome, with client hints that agree", async () => {
    await presentAsChrome(cdp, { platform: "linux", arch: "x64" });
    // userAgentData exists only in secure contexts; https comes from a route.
    let secChUa: string | undefined;
    await page.route("https://example.test/", (route) => {
      secChUa = route.request().headers()["sec-ch-ua"];
      return route.fulfill({ contentType: "text/html", body: "<p>hi</p>" });
    });
    await page.goto("https://example.test/");
    const identity = (await page.evaluate(`(async () => ({
      userAgent: navigator.userAgent,
      brands: navigator.userAgentData.brands.map((brand) => brand.brand),
      full: (await navigator.userAgentData.getHighEntropyValues(["fullVersionList"]))
        .fullVersionList.map((brand) => brand.brand),
    }))()`)) as { userAgent: string; brands: string[]; full: string[] };
    expect(identity.userAgent).not.toContain("Headless");
    expect(identity.userAgent).toMatch(/ Chrome\/\d+\.0\.0\.0 /);
    expect(identity.brands).toContain("Google Chrome");
    expect([...identity.brands, ...identity.full].join()).not.toContain("Headless");
    expect(secChUa).toContain('"Google Chrome"');
    expect(secChUa).not.toContain("Headless");
  });

  it("stops an evaluation at its deadline so the page answers the next one", async () => {
    await expect(
      ServerBrowserPage.evaluate(cdp, { expression: "for (;;) {}" }, 200),
    ).rejects.toMatchObject({ tag: "PreviewAutomationTimeoutError" });
    expect(await ServerBrowserPage.evaluate(cdp, { expression: "1 + 1" }, 2_000)).toBe(2);
  });

  it("runs an object once even when building it fails", async () => {
    const run = (expression: string) => ServerBrowserPage.evaluate(cdp, { expression }, 2_000);
    await expect(
      run("{ runs: (window.runs = (window.runs ?? 0) + 1), parsed: JSON.parse('no') }"),
    ).rejects.toThrow("SyntaxError");
    expect(await run("window.runs")).toBe(1);
  });

  it("runs scripts the way agents write them", async () => {
    await page.setContent('<title>Shop</title><button id="buy">Buy</button>');
    const run = (expression: string) => ServerBrowserPage.evaluate(cdp, { expression }, 2_000);
    // From the top level of a console: await, and the same name again in a later script.
    expect(await run("const found = await Promise.resolve([1]); found")).toEqual([1]);
    expect(await run("const found = [2]; found")).toEqual([2]);
    expect(await run("found")).toEqual([2]);
    // An object, unless the braces hold statements.
    expect(await run("{ title: document.title, one: 1 }")).toEqual({ title: "Shop", one: 1 });
    expect(await run("{ title: document.title }")).toEqual({ title: "Shop" });
    expect(await run("{ const two = 1 + 1; two }")).toBe(2);
    expect(await run("{ window.count = (window.count ?? 0) + 1; }")).toBe(1);
    // As a function body, or as a function other browser tools would call.
    expect(await run("const { title } = document;\nreturn title")).toBe("Shop");
    expect(await run("() => document.title")).toBe("Shop");
    expect(await run("(async () => { return { title: document.title } });")).toEqual({
      title: "Shop",
    });
    // A function or element the script only names is described, not called or shown as {}.
    await run("window.pay = () => { window.paid = true }");
    expect(await run("window.pay")).toBe("() => { window.paid = true }");
    expect(await run("typeof window.paid")).toBe("undefined");
    expect(await run("document.querySelector('button')")).toBe("button#buy");
    expect(await run("NaN")).toBe("NaN");
    expect(await run("undefined")).toBeNull();
  });

  it("runs a script once when the parser reaches a late control and skips a cancelled script", async () => {
    const resume = Promise.withResolvers<void>();
    await page.route("https://store.test/**", async (route) => {
      if (route.request().url().endsWith("/hold.js")) {
        await resume.promise;
        await route.fulfill({ contentType: "application/javascript", body: "window.orders = 0" });
      } else {
        await route.fulfill({
          contentType: "text/html",
          body: '<script src="/hold.js"></script><button onclick="orders++">Buy</button>',
        });
      }
    });
    await page.goto("https://store.test/order", { waitUntil: "commit" });
    const simulate = (signal: AbortSignal) =>
      ServerBrowserPage.evaluate(
        cdp,
        { expression: "document.querySelector('button').click(); orders" },
        4_000,
        { page, signal },
      );
    const stopped = new AbortController();
    const cancelled = expect(simulate(stopped.signal)).rejects.toThrow("cancelled");
    const order = simulate(new AbortController().signal);
    stopped.abort(new Error("cancelled"));
    resume.resolve();
    await cancelled;
    expect(await order).toBe(1);
    expect(await page.evaluate("orders")).toBe(1);
  });

  it("gives a single next step when an evaluation misses a control or navigates", async () => {
    await page.route("https://store.test/**", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: "<button>Save</button>",
      }),
    );
    await page.goto("https://store.test/order");
    const run = (expression: string) => ServerBrowserPage.evaluate(cdp, { expression }, 2_000);
    await expect(run("document.querySelector('#missing').click()")).rejects.toThrow(
      /^.*null.*click.*preview_wait_for.*$/,
    );
    // CDP can lose the execution context before Playwright receives the new URL.
    await Promise.all([
      page.waitForURL("https://store.test/done", { waitUntil: "commit" }),
      expect(run("location.href='/done'; new Promise(() => {})")).rejects.toThrow(
        /^.*navigated.*preview_snapshot.*$/i,
      ),
    ]);
    expect(page.url()).toBe("https://store.test/done");
  });

  it("never runs a script twice, and says what is wrong with it", async () => {
    const run = (expression: string) => ServerBrowserPage.evaluate(cdp, { expression }, 2_000);
    await expect(run("window.runs = (window.runs ?? 0) + 1; eval('return 1')")).rejects.toThrow(
      /Illegal return/,
    );
    expect(await run("window.runs")).toBe(1);
    await expect(run("foo bar")).rejects.toThrow("SyntaxError: Unexpected identifier 'bar'");
    await expect(run("Promise.reject(new Error('no'))")).rejects.toThrow("Error: no");
    await expect(run("window")).rejects.toThrow("return only the fields you need");
    // A page's own code often throws plain text or an object instead of an Error.
    await expect(run("throw 'sold out'")).rejects.toThrow("Uncaught: sold out");
    await expect(run("Promise.reject({ code: 7, message: 'sold out' })")).rejects.toThrow(
      'Uncaught (in promise): {"code":7,"message":"sold out"}',
    );
    await expect(run("() => { throw 'late' }")).rejects.toThrow("Uncaught: late");
  });
});

describe("browser error recovery diagnostics", () => {
  test.each([
    ["element is not visible", "hidden"],
    ["element is not enabled", "disabled"],
    ["overlay intercepts pointer events", "covered"],
    ["element was detached", "detached"],
    ["waiting for locator('missing')", "absent"],
  ])("keeps the call-log reason %s", (log, reason) => {
    const cause = new Error(`locator.click: Timeout 1000ms exceeded.\nCall log:\n - ${log}`);
    cause.name = "TimeoutError";
    expect(ServerBrowserPage.toOperationError(cause)).toMatchObject({
      tag: "PreviewAutomationTimeoutError",
      detail: { reason },
    });
  });

  test("classifies a removed native ref and bounds unclassified errors", () => {
    expect(
      ServerBrowserPage.toOperationError(new Error("No element found for aria-ref=e12")),
    ).toMatchObject({ tag: "PreviewAutomationInvalidSelectorError", detail: { staleRef: true } });
    expect(
      ServerBrowserPage.toOperationError(new Error("x".repeat(10_000))).message.length,
    ).toBeLessThanOrEqual(500);
    expect(
      ServerBrowserPage.toOperationError(new Error("Unexpected token while parsing selector")),
    ).toMatchObject({ tag: "PreviewAutomationInvalidSelectorError" });
  });
});

describe("server browser drag", () => {
  test("fails the drag, not the server, when it times out while the cursor is still moving", async () => {
    const timedOut = new Error("locator.dragTo: Timeout 30000ms exceeded.");
    const box = { x: 0, y: 0, width: 20, height: 20 };
    const targetBox = Promise.withResolvers<typeof box>();
    // Only the calls `drag` makes. The drag fails at once; the target's position arrives only
    // when the test hands it over, after the rejection has had a turn to go unobserved.
    const page = {
      locator: (selector: string) =>
        selector === "#card"
          ? {
              count: async () => 1,
              scrollIntoViewIfNeeded: async () => {},
              boundingBox: async () => box,
              dragTo: () => Promise.reject(timedOut),
            }
          : { count: async () => 1, boundingBox: () => targetBox.promise },
    } as unknown as Page;
    const unobserved: Array<unknown> = [];
    const onUnhandled = (reason: unknown) => unobserved.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      let finished = false;
      const settled = ServerBrowserPage.drag(page, { source: "#card", target: "#lane" }).then(
        () => null,
        (error: unknown) => error,
      );
      void settled.then(() => (finished = true));
      // Two macrotask turns: Node reports a rejection nobody observed after the first.
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      // The failed drag waits for the cursor to reach the target before it reports.
      expect(finished).toBe(false);
      targetBox.resolve(box);

      expect(await settled).toBe(timedOut);
      expect(unobserved).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

test("a recording that reaches its size limit ends there and keeps what it has", async () => {
  const recorders: FakeRecorder[] = [];
  class FakeRecorder {
    static isTypeSupported = () => true;
    readonly mimeType = "video/mp4";
    readonly stream = { getTracks: () => [] };
    state = "recording";
    onstart = () => {};
    onstop = () => {};
    ondataavailable = (_event: { data: Blob }) => {};
    constructor() {
      recorders.push(this);
    }
    start() {
      queueMicrotask(() => this.onstart());
    }
    record(bytes: number) {
      this.ondataavailable({ data: new Blob([new Uint8Array(bytes)]) });
    }
    stop() {
      this.state = "inactive";
      this.record(100_000);
      this.onstop();
    }
  }
  const context = new Proxy({}, { get: () => () => {}, set: () => true });
  const window: {
    __t3Recorder?: {
      frame(data: string, width: number): Promise<boolean>;
      stop(): Promise<{ count: number; bytes: number; fullAfterMs: number | null }>;
    };
  } = {};
  // The script runs in a page of its own, so its browser parts are stood in for.
  new Function(
    "window",
    "document",
    "MediaRecorder",
    "createImageBitmap",
    "Path2D",
    ServerBrowserPage.recordingEncoderScript(2_000_000),
  )(
    window,
    { createElement: () => ({ getContext: () => context, captureStream: () => ({}) }) },
    FakeRecorder,
    async () => ({ width: 640, height: 400, close: () => {} }),
    function Path2D() {},
  );
  const recorder = window.__t3Recorder!;
  expect(await recorder.frame("", 640)).toBe(true);
  recorders[0]!.record(400_000);
  recorders[0]!.record(400_000);
  expect(await recorder.frame("", 640)).toBe(true);
  recorders[0]!.record(500_000);
  // The page is told to send no more frames.
  expect(await recorder.frame("", 640)).toBe(false);
  const { count, bytes, fullAfterMs } = await recorder.stop();
  expect({ count, bytes }).toEqual({ count: 4, bytes: 1_400_000 });
  expect(fullAfterMs).toBeTypeOf("number");
});
