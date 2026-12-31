/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off preferSchemaOverJson:off - Headless production walk.
//
// From the repo root with a production build (cd apps/web && ../../node_modules/.bin/vp build):
//   node scripts/performance/seed-ui-home.ts <empty-folder> --hide-names
//   node scripts/performance/ui-bench-server.ts <folder> <unused-port> --mac
// In a second shell, then stop the bench server and remove the throwaway folder:
//   node scripts/performance/hide-names.ts <folder> <port> [apps/web/dist]
//
// Give new fixture names the same Zuq prefix. A new Settings route is walked automatically.
// The real names must appear with the switch off: missing seeds cannot turn this test green.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { OrchestrationV2ShellSnapshotJson } from "../../packages/contracts/src/index.ts";
import type { Page, CDPSession } from "playwright-core";
import { launchBrowser, serveBuild } from "./ui-build.ts";
import { namedHome } from "./hide-names-fixture.ts";

const [folder, port, build = "apps/web/dist"] = process.argv.slice(2);
if (
  !folder ||
  !port ||
  !NodeFS.existsSync(NodePath.join(folder, "projects/project-0/zuqfolder-project-0/zuqfile.ts")) ||
  !NodeFS.existsSync(NodePath.join(build, "index.html"))
)
  throw new Error("Need a --hide-names home, bench server port and web build.");
const home = NodePath.resolve(folder);
const state = NodePath.join(home, "walk.json");
const { origin, server } = await serveBuild(NodePath.resolve(build), Number(port));
const browser = await launchBrowser(home);
const hits = new Set<string>();
const seen = new Set<string>();
let steps = 0;

// Observe transient paints as well as settled screens. A link target, data attribute or
// persisted draft isn't a display string. Native titles, form values and ARIA labels are.
type WatchedWindow = Window & {
  readNames: () => string[];
  alerts: { body: string | undefined; closed: boolean }[];
  copied: string[];
};
function watch() {
  const observed = window as unknown as WatchedWindow;
  observed.alerts = [];
  observed.copied = [];
  const findings = new Set<string>();
  const record = (where: string, text: string | null | undefined) => {
    for (const word of text?.toLowerCase().match(/zuq[a-z]+/g) ?? [])
      findings.add(word + " " + where);
  };
  const read = (root: Document | ShadowRoot) => {
    for (const node of root.querySelectorAll<HTMLElement>(
      "input,textarea,[title],[aria-label],[aria-description],[alt],file-tree-container,diffs-container",
    )) {
      if (!node.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      // Base UI also keeps a form value in an aria-hidden, fully clipped input.
      if (node.ariaHidden === "true" && getComputedStyle(node).clipPath === "inset(50%)") continue;
      for (const key of ["title", "aria-label", "aria-description", "alt", "placeholder"])
        record(key, node.getAttribute(key));
      if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement)
        record("field", node.value);
      if (node.shadowRoot) {
        read(node.shadowRoot);
        for (const child of node.shadowRoot.children)
          if (child instanceof HTMLElement && child.checkVisibility())
            record("shadow", child.innerText);
      }
    }
  };
  const scan = () => {
    record("window", document.title);
    record("text", document.body?.innerText);
    read(document);
  };
  const frame = () => {
    scan();
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
  Object.defineProperty(window, "readNames", {
    value: () => {
      scan();
      const results = [...findings];
      findings.clear();
      return results;
    },
  });
  Object.defineProperty(navigator, "clipboard", {
    value: {
      // A copy is the real path or link on purpose: it is used, not shown.
      writeText: async (text: string) => void observed.copied.push(text),
      write: async (items: ClipboardItem[]) => {
        for (const item of items)
          if (item.types.includes("text/plain"))
            observed.copied.push(await (await item.getType("text/plain")).text());
      },
    },
  });
  Object.defineProperty(window, "Notification", {
    value: class extends EventTarget {
      static permission = "granted";
      readonly tag: string;
      readonly alert;
      constructor(title: string, options?: NotificationOptions) {
        super();
        this.tag = options?.tag ?? "";
        this.alert = { body: options?.body, closed: false };
        observed.alerts.push(this.alert);
        record("notification", title);
        record("notification", options?.body);
      }
      close() {
        this.alert.closed = true;
      }
    },
  });
  const dragImage = DataTransfer.prototype.setDragImage;
  DataTransfer.prototype.setDragImage = function (element, x, y) {
    record("drag", element.textContent);
    dragImage.call(this, element, x, y);
  };
  const key = "t3code:client-settings:v1";
  if (!localStorage.getItem(key)) {
    localStorage.setItem(
      key,
      JSON.stringify({
        browserProfiles: [{ id: "profile-qa", name: "Zuqprofile", kind: "persistent" }],
        notificationMode: "notifications",
        onboardingCompletedAt: "2026-10-26T00:00:00Z",
      }),
    );
    localStorage.setItem(
      "t3code:themes:v1",
      JSON.stringify([{ id: "custom-test", label: "Zuqpreset", appearance: "dark", colors: {} }]),
    );
  }
}

try {
  const signedIn = NodeFS.existsSync(state);
  const context = await browser.newContext({
    viewport: { width: 1600, height: 1024 },
    ...(signedIn && { storageState: state }),
  });
  await context.addInitScript(watch);
  const page = await context.newPage();
  page.setDefaultTimeout(7500);
  const { reload, reconnect } = await namedHome(page);
  // The second window may start from the first one's cache.
  let initialShell: OrchestrationV2ShellSnapshotJson | undefined;
  page.on("response", async (response) => {
    if (new URL(response.url()).pathname === "/api/orchestration/shell" && response.ok())
      initialShell = await response.json();
  });
  const cdp = await context.newCDPSession(page);
  let hidden = false;
  let surface = "startup";
  const note = (finding: string) => {
    if (hidden) hits.add(surface + " " + finding);
    else seen.add(finding.split(" ")[0]!);
  };
  page.on("pageerror", (error) => hits.add(surface + " error " + error.message));
  page.on("dialog", async (dialog) => {
    for (const word of dialog
      .message()
      .toLowerCase()
      .match(/zuq[a-z]+/g) ?? [])
      note(word + " dialog");
    await dialog.dismiss();
  });
  const drain = (tab: Page) => tab.evaluate(() => (window as unknown as WatchedWindow).readNames());
  const check = async (name: string, tab: Page = page, session: CDPSession = cdp) => {
    surface = name;
    // Two paints after the action, including portals and lazy route content.
    await tab.waitForFunction(() => document.readyState !== "loading");
    await tab.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    for (const finding of await drain(tab)) note(finding);
    const { nodes } = await session.send("Accessibility.getFullAXTree");
    for (const node of nodes)
      if (!node.ignored)
        for (const field of [node.name, node.description, node.value]) {
          for (const word of String(field?.value ?? "")
            .toLowerCase()
            .match(/zuq[a-z]+/g) ?? [])
            note(word + " AX " + node.role?.value);
        }
    steps++;
    if (process.env.TRACE) console.log(surface, hits.size);
  };
  const go = async (route: string) => {
    await page.evaluate((pathname) => {
      history.pushState({}, "", pathname);
      window.dispatchEvent(new PopStateEvent("popstate"));
    }, route);
    await page.waitForURL(origin + route + "*");
    await page.waitForTimeout(370);
    await check(route);
  };
  const button = (name: string | RegExp) =>
    page.getByRole("button", { name, exact: typeof name === "string" }).first();
  const menu = (name: string | RegExp) =>
    page.getByRole("menuitem", { name, exact: typeof name === "string" }).first();
  const escape = async () => {
    await page.keyboard.press("Escape");
    await page.waitForTimeout(220);
  };
  const row = page.locator("[data-sidebar-thread-row]").first();
  const ready = () => row.waitFor({ timeout: 30000 });
  if (!signedIn) {
    const { credential } = JSON.parse(
      NodeFS.readFileSync(NodePath.join(home, "pairing.json"), "utf8"),
    );
    await page.goto(origin + "/pair#token=" + encodeURIComponent(credential));
    await ready();
    NodeFS.writeFileSync(state, JSON.stringify(await context.storageState()), { mode: 0o600 });
  } else {
    await page.goto(origin);
    await ready();
  }
  const settings = NodeFS.readdirSync(
    NodePath.resolve(import.meta.dirname, "../../apps/web/src/routes"),
  )
    .filter((file) => /^settings\.[a-z-]+\.tsx$/.test(file))
    .map((file) => file.split(".")[1]!);
  const fileTab = (tab: Page) =>
    tab
      .locator("[data-right-panel-activate-tab]")
      .filter({ hasText: /zuqfile|File /i })
      .first();
  const closeEditor = async (tab: Page) => {
    await fileTab(tab).click({ button: "middle" });
    const panel = tab.getByRole("button", { name: "Toggle right panel" }).first();
    if ((await panel.getAttribute("aria-pressed")) === "true") await panel.click();
    await fileTab(tab).waitFor({ state: "hidden" });
  };
  const openOtherWindow = async (chat: string) => {
    const other = await context.newPage();
    const second = await namedHome(other);
    const otherSession = await context.newCDPSession(other);
    if (!initialShell) throw new Error("No initial QA shell");
    const snapshot = initialShell;
    await other.goto(origin + chat);
    other.setDefaultTimeout(12000);
    await other
      .locator("[data-sidebar-thread-row]")
      .filter({ hasText: /Zuqchat/ })
      .first()
      .waitFor();
    await other.evaluate(() => {
      document.hasFocus = () => false;
      // Only count paints after this window receives the switch from the first.
      const channel = new BroadcastChannel("sshcode:windows");
      channel.addEventListener("message", ({ data }) => {
        if (data.type === "settings" && data.patch.screenRecordingPrivacy) {
          (window as unknown as WatchedWindow).readNames();
          channel.close();
        }
      });
    });
    const announce = async (count: number) => {
      await second.finish(snapshot);
      await other.waitForFunction(
        (n) => (window as unknown as WatchedWindow).alerts.length === n,
        count,
        { timeout: 15000 },
      );
      const alert = await other.evaluate(() => (window as unknown as WatchedWindow).alerts.at(-1));
      if (hidden ? alert?.body !== "Chat" : !alert?.body?.includes("Zuqchat"))
        hits.add("Wrong notification body");
      await check("notification", other, otherSession);
    };
    await announce(1);
    const panel = other.getByRole("button", { name: "Toggle right panel" }).first();
    if ((await panel.getAttribute("aria-pressed")) === "false") await panel.click();
    if (!(await other.locator("file-tree-container:visible").count()))
      await other
        .getByRole("button", { name: /^Files/ })
        .first()
        .click();
    await other.locator('[data-item-path="zuqfile.ts"]:visible').first().click();
    await other.locator('diffs-container [role="textbox"]:visible').first().waitFor();
    await check("second window editor", other, otherSession);
    await page.bringToFront();
    return async () => {
      await other.waitForFunction(() => (window as unknown as WatchedWindow).alerts[0]?.closed);
      await check("second window after switch", other, otherSession);
      await announce(2);
      await closeEditor(other);
      await other.close();
    };
  };
  const toggle = async (chat: string) => {
    await go("/settings/appearance");
    const privacy = page.getByRole("switch", { name: "Screen recording privacy" });
    if ((await privacy.getAttribute("aria-checked")) !== String(hidden))
      throw new Error("Unexpected starting setting");
    const checkOther = hidden ? null : await openOtherWindow(chat);
    await check("before switch");
    if (!hidden)
      await page.evaluate(() => {
        document.querySelector('[aria-label="Screen recording privacy"]')!.addEventListener(
          "click",
          () => {
            (window as unknown as WatchedWindow).readNames();
          },
          { capture: true, once: true },
        );
      });
    await privacy.click();
    hidden = !hidden;
    await page
      .locator(`[aria-label="Screen recording privacy"][aria-checked="${hidden}"]`)
      .waitFor();
    await check("switch");
    await checkOther?.();
  };
  const showDetails = async () => {
    if ((await button("Toggle right panel").getAttribute("aria-pressed")) === "true")
      await button("Toggle right panel").click();
    if (!(await page.getByRole("complementary", { name: "Chat details" }).isVisible()))
      await button("Toggle chat details panel").click();
    await page.getByRole("combobox", { name: "Branch" }).first().waitFor();
  };
  for (const mode of ["visible", "hidden"]) {
    console.log("Checking", mode);
    await check("startup");
    await row.click();
    await page.locator('[data-timeline-row-kind="message"]').first().waitFor();
    await showDetails();
    const chat = new URL(page.url()).pathname;
    await check("chat");
    if (hidden) {
      await reload();
      await ready();
      await page.locator('[data-timeline-row-kind="message"]').first().waitFor();
      await check("reload");
      await reconnect();
      await check("reconnect");
      await showDetails();
    }
    await page
      .getByText("The sync change is in, and the search tests pass.", { exact: true })
      .first()
      .waitFor();
    await button(/^QA Balanced/).click();
    await page
      .getByRole("option", { name: /QA Balanced/ })
      .first()
      .waitFor();
    await check("model picker");
    await escape();
    await row.hover();
    await page.waitForTimeout(650);
    await check("row tooltip");
    const bounds = await row.boundingBox();
    if (!bounds) throw new Error("No chat to drag");
    await page.mouse.move(bounds.x + 50, bounds.y + bounds.height / 2);
    await page.mouse.down();
    await page.mouse.move(600, 390, { steps: 8 });
    await page
      .locator('body > [aria-hidden="true"]')
      .filter({ hasText: /Zuqchat-|Chat [a-z0-9]{7}/ })
      .first()
      .waitFor();
    await check("chat drag");
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await row.click({ button: "right" });
    await menu("Copy").hover();
    await menu("Branch").waitFor();
    await check("chat menu");
    await menu("Branch").click();
    await page.getByText("Branch copied", { exact: true }).first().waitFor();
    await check("branch clipboard and toast");
    await page.keyboard.press("ControlOrMeta+Shift+f");
    await page
      .getByPlaceholder(/^Search in /)
      .first()
      .fill("export const answer");
    await page.locator("[data-content-search-result]").first().waitFor();
    await check("search file contents");
    await escape();
    await escape();
    await page.keyboard.press("ControlOrMeta+k");
    await page.getByRole("dialog", { name: "Command palette" }).waitFor();
    await check("command palette");
    await page
      .getByRole("option", { name: /Send to / })
      .first()
      .click();
    await page.getByRole("dialog", { name: /Send to / }).waitFor();
    await check("send to bot");
    await escape();
    await page.getByRole("combobox", { name: "Branch" }).first().click();
    await page.waitForTimeout(260);
    await check("branches");
    await escape();
    await button(/^Changes/).click();
    await page.locator("diffs-container:visible").first().waitFor();
    await check("changes");
    await button("Close Diff").click();
    await page.waitForTimeout(300);
    if ((await button("Toggle right panel").getAttribute("aria-pressed")) === "false")
      await page.keyboard.press("ControlOrMeta+Alt+b");
    if (!(await page.locator("file-tree-container:visible").count()))
      await button(/^Files/).click();
    const file = page.locator('[data-item-path="zuqfile.ts"]:visible').first();
    await file.waitFor();
    await check("files");
    await file.click({ button: "right" });
    await menu("Copy mention").waitFor();
    await check("file menu");
    await menu("Copy mention").click();
    await check("file mention");
    // Read-only paired browsers do not offer Rename. EntryNameDialog.test also checks it.
    await file.click({ button: "right" });
    await menu("Copy mention").waitFor();
    if (await menu(/^Rename or move/).count()) {
      await menu(/^Rename or move/).click();
      await page.getByRole("dialog", { name: /Rename or move/ }).waitFor();
      await check("rename file");
    }
    await escape();
    await file.click();
    await page.waitForTimeout(520);
    await check("file tab");
    await fileTab(page).click({ button: "right" });
    await menu("Copy path").click();
    await check("file path");
    await closeEditor(page);
    await page.waitForTimeout(300);
    await page.getByRole("group", { name: "Bots" }).getByRole("link").first().click();
    await button(/^About /).waitFor();
    await check("bot chat");
    await button(/^About /).click();
    await check("bot details");
    await go("/team" + chat);
    for (const route of [
      "board",
      "overview",
      "notes",
      "workflows",
      "terminal",
      "usage",
      "wrapped",
      "new",
      "pull-requests",
    ])
      await go("/" + route);
    await button("Filters").click();
    await menu(/^Author/).hover();
    await page.waitForTimeout(350);
    await check("people filter");
    await escape();
    await escape();
    await page.getByRole("button", { name: /#1 / }).first().click();
    await page.getByText("Check the new sidebar width", { exact: false }).first().waitFor();
    await check("pull request");
    await button("More pull request actions").click();
    await check("pull request menu");
    await menu(/^Copy link/).click();
    await check("pull request clipboard");
    await page.locator('button[aria-label="Change labels"]').click();
    const candidate = page.getByRole("option").first();
    await candidate.waitFor();
    await check("repository labels");
    await escape();
    await button(/^Timeline/).click();
    await button(/\d+ comments? \d+ authors?/i).click();
    await page.getByText("Please rename this").filter({ visible: true }).first().waitFor();
    await check("timeline verdict and comment");
    await button(/^Code\b/).click();
    const line = page.locator("diffs-container:visible [data-column-number]").first();
    const header = page.locator("diffs-container:visible [data-title]").first();
    await line.waitFor();
    await header.click();
    await line.waitFor({ state: "hidden" });
    await check("collapsed review diff");
    await header.click();
    await line.click();
    await page.locator('[aria-label^="Comment on lines "]').first().waitFor();
    await check("line comment draft");
    await button("Cancel").click();
    await button(/^Summary/).click();
    await page.locator('button[aria-label="Request a review"]').click();
    await candidate.waitFor();
    await check("reviewers");
    await candidate.click();
    await page
      .getByText(/^(Review requested from |Could not ask )/)
      .first()
      .waitFor();
    await check("review notification");
    await escape();
    for (const name of settings) {
      await go("/settings/" + name);
      if (name === "appearance") {
        await button(/^Edit (Zuqpreset|Theme )/).click();
        await page.getByRole("textbox", { name: "Theme name" }).first().waitFor();
        await check("theme editor");
        await button("Close the theme editor").click();
      }
      if (name === "tools") {
        await page.getByRole("combobox", { name: "Tool settings provider" }).click();
        await page
          .getByRole("option", { name: /Zuqaccount|Account / })
          .first()
          .waitFor();
        await check("provider list");
        await escape();
      }
      if (name === "integrations") {
        await button(/^(Zuqprofile|Account \w+) options$/).scrollIntoViewIfNeeded();
        await check("browser profiles");
        await button(/^(Zuqdevice|Computer \w+) options$/).click();
        await menu("Edit").click();
        await page.getByPlaceholder("SSH config default").waitFor();
        await check("device host editor");
        await escape();
      }
      if (name === "providers") {
        await button(/^Select (Zuqaccount|Account )/).click();
        await page.getByRole("textbox", { name: "Argument 3" }).first().waitFor();
        await check("provider editor");
        await button("Manage sign-ins").click();
        await page
          .getByLabel(/^Value of shared key /)
          .first()
          .waitFor();
        await check("shared provider credentials");
        await page.getByText("Other keys", { exact: false }).first().click();
        await check("saved keys");
        await button("Review").click();
        await button("Allow").waitFor();
        await check("proposed connection");
        await button("Manage").click();
        await button(/^Disconnect /).waitFor();
        await check("tool and program path");
        await button("Replace key").click();
        await page.getByRole("dialog", { name: "Replace API key" }).waitFor();
        await check("replace key");
        await escape();
        await button(/^Change (Zuqcustomprovider|Account )/).click();
        await button("Paste new key").waitFor();
        await check("custom provider and proxy");
        await button("Paste new key").click();
        await page.getByLabel("Saved key name").waitFor();
        await check("default key name");
        await escape();
      }
      if (name === "bots") {
        await button(/^Edit /).click();
        await page.getByRole("textbox", { name: "Name", exact: true }).waitFor();
        await check("bot editor");
        await escape();
      }
      if (name === "scheduled-tasks") {
        for (const action of ["Edit", "Duplicate"]) {
          await button(/^Actions for /).click();
          await menu(action).click();
          const checkout = page.locator("#scheduled-task-checkout");
          await checkout.waitFor();
          if ((await checkout.isEditable()) === hidden) hits.add("Checkout editability in " + mode);
          await check(action + " checkout");
          await escape();
        }
        const actions = page.getByRole("button", { name: /Actions for/ });
        await actions.nth(1).click();
        await menu("Edit").click();
        await page
          .getByText(/Sends to .+Keeps that chat/)
          .first()
          .waitFor();
        await check("chat-bound task");
        await escape();
        await actions.last().click();
        await menu("Edit").click();
        await page.locator("#scheduled-task-title").waitFor();
        await check("webhook editor");
        await escape();
      }
    }
    const copies = await page.evaluate(() => (window as unknown as WatchedWindow).copied);
    if (
      copies.length < 4 ||
      !["zuqbranch", "zuqfile", "zuqsite"].every((word) =>
        copies.some((copy) => copy.includes(word)),
      )
    )
      hits.add("Missing clipboard control in " + mode);
    await toggle(chat);
    await go(chat);
    await ready();
  }
  await page
    .locator("[data-sidebar-thread-row]")
    .filter({ hasText: /Zuqchat/ })
    .first()
    .waitFor();
  await page
    .getByRole("group", { name: "Bots" })
    .getByText("Zuqbot", { exact: true })
    .first()
    .waitFor();
  await check("restored");
  console.log(steps, "screens and actions. Visible with privacy off:", [...seen].sort().join(" "));
  for (const word of "chat project branch folder file account computer bot schedule hook hooksite token key label preset site repo owner pull person tag base head tab pickertag reviewer commenter review comment codefile candidate tool bin resolved cli propsite customprovider customsite proxysite custom checkout bound failure credential endpoint profile device ssh identity".split(
    " ",
  ))
    if (!seen.has("zuq" + word)) hits.add("Missing control: zuq" + word);
  console.log(hits.size, "findings");
  for (const hit of [...hits].sort()) console.log(hit);
  if (hits.size) process.exitCode = 1;
} finally {
  await browser.close();
  server.close();
  server.closeAllConnections();
}
