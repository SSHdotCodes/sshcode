/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
// @effect-diagnostics globalDate:off - Standalone benchmark in ui-actions.ts.
//
// node scripts/performance/seed-ui-home.ts <folder> --window-actions
// node scripts/performance/ui-bench-server.ts <folder> <port> --mac
// In another shell, for each short group (--list shows the names):
// node scripts/performance/ui-bench-load.ts <folder> <port> --chats 10 --seconds 60 --interval-ms 155
// node scripts/performance/ui-actions.ts <folder> <port> --window --only '^settings: (General|Chats)$' --build old=<dist> --build new=<dist> --runs 7 --out <file>
import type { Page } from "playwright-core";
import type { Action } from "./ui-actions.ts";

const settings = [
  ["General", "general", "Session configuration"],
  ["Chats", "chats", "Composer"],
  ["Appearance", "appearance", "Colors & themes"],
  ["Keybindings", "keybindings", "Command Palette: Toggle"],
  ["Archived chats", "archived", "No archived chats"],
  ["Agents", "agents", "How agents work"],
  ["Bots", "bots", "Personal agents"],
  ["Providers", "providers", "QA Fixture"],
  ["Model family rankings", "model-rankings", "Subagent grading"],
  ["Skills & tools", "tools", "Shared library"],
  ["Computer use", "computer-use", "Status"],
  ["Scheduled tasks", "scheduled-tasks", "No scheduled tasks"],
  ["Connections", "connections", "Network access"],
  ["Storage", "storage", "Indexed"],
  ["Source control", "source-control", "Version control"],
  ["Browser & devices", "integrations", "Agent browser access"],
  ["SnapShots", "snap-shot", "Capture a window"],
  ["Diagnostics", "diagnostics", "Resource monitor"],
  ["Open source licenses", "open-source-licenses", "notices"],
  ["Project", "projects", "Name"],
] as const;
const big = "The big chat";
// Chats 1–10 in the seed are busy. Keep the measured actions out of them.
const ordinary = "Fix the voice token 16";
const composer = '.composer-tiptap[contenteditable="true"]';
const editor = (page: Page) => page.locator(composer + ":visible").first();
const primary = '[data-composer-primary-mode="stop"]';
const panel = "[data-right-panel-surface-content]";
const handle = '[aria-label="Resize side panel"]';
const panelMotion =
  "main :has([data-right-panel-surface-content]), main [data-right-panel-surface-content]";
const toggle = (page: Page) => page.keyboard.press("Control+Alt+b");
const click = (page: Page, label: string) =>
  page.getByRole("button", { name: label, exact: true }).first().click();
const work = '[data-timeline-row-kind="work-toggle"] button:visible';
const text = (selector: string, words: string) =>
  `[...document.querySelectorAll(${JSON.stringify(selector)})].some(n => n.checkVisibility() && n.textContent.includes(${JSON.stringify(words)}))`;
const code = (attr: string, phrase: string) =>
  `[...document.querySelectorAll("diffs-container")].some(n=>n.checkVisibility() && n.shadowRoot?.querySelector("pre[${attr}]")?.textContent.includes("${phrase}") && getComputedStyle(n.shadowRoot.querySelector("pre[${attr}]")).opacity==="1")`;
const includesRow = (words: string) => text('[data-timeline-row-kind="message"]', words);
const timeline = `[...document.querySelectorAll(".messages-timeline-scroll")].find(n=>n.checkVisibility())`;
// Check that the new viewport is populated and images in view have decoded.
const drawn = `((view)=>{
 if(!view)return false;
 const rect=view.getBoundingClientRect();
 const overlap=n=>{const r=n.getBoundingClientRect();return r.bottom>rect.top && r.top<rect.bottom};
 return [...view.querySelectorAll("[data-timeline-row-kind]")].some(overlap) &&
 [...view.querySelectorAll("img")].filter(overlap).every(n=>n.complete && n.naturalWidth);
})(${timeline})`;
const find = 'input[aria-label="Find in chat"]';
const stop = (page: Page) => page.locator(primary + ":visible").click();
let sent = "";
const message = (run: number) => `qa:stream sample ${run} ${Date.now()} durationMs=9000`;
const openList = (page: Page) => click(page, "Pull requests");
const label = (page: Page, name: string) =>
  page.locator('[data-slot="sidebar-menu-button"]:visible', {
    has: page.getByText(name, { exact: true }),
  });
const at = (page: Page, path: string) => new URL(page.url()).pathname === "/settings/" + path;
const draft = "Please check this line and keep the original wording. ".repeat(500);
export function windowActions(
  openChat: (page: Page, title: string) => Promise<void>,
  clearEditor: (page: Page) => Promise<void>,
): ReadonlyArray<Action> {
  const normal = (page: Page) => openChat(page, ordinary);
  const long = (page: Page) => openChat(page, big);
  const settingsStart = async (page: Page) => {
    if (!new URL(page.url()).pathname.startsWith("/settings")) await click(page, "Settings");
    if (!at(page, "general")) await label(page, "General").click();
    await page.getByText("Session configuration", { exact: true }).first().waitFor();
  };
  const setPanel = async (page: Page, show: boolean) => {
    await normal(page);
    if ((await page.locator(handle).isVisible()) !== show) {
      await toggle(page);
      await page.locator(handle).waitFor({ state: show ? "visible" : "hidden" });
      await page.waitForTimeout(300);
    }
  };
  const closePanel = async (page: Page) => setPanel(page, false);
  const child = "Clean up the upload settings 1779";
  const openChild = (page: Page) =>
    page
      .getByRole("button", { name: new RegExp("^" + child) })
      .last()
      .click();
  const back = (page: Page) => click(page, "Open parent chat: " + big);
  let nextFile = "";
  let x = 0;
  return [
    {
      name: "new chat",
      motion: "[data-thread-details-panel],[data-draft-hero-top]",
      before: normal,
      input: (page) => page.keyboard.press("Control+n"),
      first: `location.pathname.startsWith('/draft/') && seen('${composer}') && !seen('[data-timeline-row-kind]')`,
    },
    {
      name: "send",
      motion: '[data-message-role="user"]',
      before: async (page, run) => {
        await openChat(page, "Check the release model 13");
        await clearEditor(page);
        sent = message(run);
        await page.keyboard.insertText(sent);
      },
      input: (page) => page.keyboard.press("Enter"),
      first: () => includesRow(sent),
      after: async (page) => {
        await stop(page);
        await page.locator(primary + ":visible").waitFor({ state: "hidden" });
      },
    },
    {
      name: "stop",
      before: async (page, run) => {
        await openChat(page, "Check the release model 13");
        await clearEditor(page);
        await page.keyboard.insertText(message(run));
        await page.keyboard.press("Enter");
        await page.locator(primary + ":visible").waitFor();
        await page.waitForTimeout(450);
      },
      input: stop,
      first: `seen('[aria-label="Stopped"]') && !seen('${primary}')`,
    },
    {
      name: "open Settings",
      before: normal,
      input: (p) => click(p, "Settings"),
      first: text("main", "Session configuration"),
    },
    ...settings.map(([name, path, words]): Action => ({
      name: "settings: " + name,
      before: async (page) => {
        await settingsStart(page);
        if (path === "general") await label(page, "Chats").click();
        if (path === "projects" && !(await label(page, "Project").count())) {
          await click(page, "Project scope: All projects");
          await page.getByText("Project billing", { exact: true }).last().click();
          await label(page, "Project").waitFor();
        }
      },
      input: (page) =>
        path === "diagnostics" || path === "open-source-licenses"
          ? page
              .getByText(path === "diagnostics" ? "View diagnostics" : "View licenses", {
                exact: true,
              })
              .click()
          : label(page, name).click(),
      first: `location.pathname==='/settings/${path}' && ${text("main", words)}`,
    })),
    {
      name: "open side panel",
      motion: panelMotion,
      before: closePanel,
      input: toggle,
      first: `seen('${panel} [aria-label="Open in this panel"]')`,
      after: closePanel,
    },
    {
      name: "close side panel",
      motion: panelMotion,
      before: (page) => setPanel(page, true),
      input: toggle,
      first: `!seen('${handle}') && !seen('${panel}')`,
    },
    {
      name: "Changes",
      motion: panelMotion,
      before: closePanel,
      input: (page) => page.getByText("Changes", { exact: true }).last().click(),
      first: code("data-diff", "line39"),
      after: async (page) => {
        await click(page, "Close Diff");
        await page.waitForTimeout(240);
        await closePanel(page);
      },
    },
    {
      name: "open file",
      before: async (page, run) => {
        await setPanel(page, true);
        if (!(await page.locator("file-tree-container:visible").count())) {
          await page.getByText("Files", { exact: true }).last().click();
        }
        const src = page.locator('[data-item-path="src/"]:visible');
        if ((await src.getAttribute("aria-expanded")) === "false") await src.click();
        nextFile = run % 2 ? "chat" : "account";
      },
      input: (page) => page.locator(`[data-item-path="src/${nextFile}.ts"]:visible`).click(),
      first: () => code("data-file", "export const " + nextFile),
      after: closePanel,
    },
    {
      name: "terminal",
      motion: "main :has([data-terminal-owner=drawer])",
      before: closePanel,
      input: (page) => click(page, "Toggle terminal drawer"),
      first: `[...document.querySelectorAll('[data-terminal-owner=drawer] canvas')].some(n=>n.checkVisibility() && n.width>300 && n.height>100)`,
      after: async (page) => {
        await click(page, "Toggle terminal drawer");
        await page.waitForTimeout(260);
      },
    },
    {
      name: "pull request list",
      before: normal,
      input: openList,
      first: text("main", "Adjust the window layout"),
    },
    {
      name: "one pull request",
      before: async (page) => {
        await normal(page);
        await openList(page);
        await page
          .getByText(/^Adjust the window layout /)
          .first()
          .waitFor();
      },
      input: (page) =>
        page
          .getByText(/^Adjust the window layout /)
          .first()
          .click(),
      first: text("main", "Check the new sidebar width"),
    },
    {
      name: "search in chat",
      before: async (page) => {
        await normal(page);
        await page.keyboard.press("Control+f");
        await page.locator(find).fill("pleas");
        await page.waitForTimeout(320);
      },
      input: (page) => page.keyboard.press("e"),
      first: `document.querySelector('${find}').value==="please" && seen('[role=search][aria-busy="false"]') && CSS.highlights.get('t3-thread-find-active')?.values().next().value?.toString().toLowerCase()==="please"`,
      after: async (page) => {
        await page.keyboard.press("Escape");
      },
    },
    {
      name: "fast scroll",
      before: async (page) => {
        await long(page);
        await page.mouse.move(750, 430);
        await page.evaluate(`const list=(${timeline});list.scrollTop=list.scrollHeight`);
        await page.waitForTimeout(200);
      },
      input: (page) => page.mouse.wheel(0, -1550),
      first: `((n)=>n.scrollHeight-n.scrollTop-n.clientHeight>1150)(${timeline}) && ${drawn}`,
      after: async (page) => {
        await page.mouse.wheel(0, 1550);
        await page.waitForTimeout(200);
      },
    },
    {
      name: "letter in long draft",
      before: async (page) => {
        await normal(page);
        await clearEditor(page);
        await page.keyboard.insertText(draft);
      },
      input: (page) => page.keyboard.press("z"),
      first: text(composer, "wording. z"),
      after: async (page) => {
        if ((await editor(page).textContent()) !== draft + "z") throw new Error("Lost draft text");
        await clearEditor(page);
      },
    },
    {
      name: "model picker",
      motion: '[data-slot="popover-popup"]',
      before: normal,
      input: (page) => page.keyboard.press("Control+Shift+m"),
      first: `seen('[data-slot="popover-popup"] [role="option"]')`,
      after: async (page) => {
        await page.keyboard.press("Escape");
        await page.waitForTimeout(240);
      },
    },
    {
      name: "resize window",
      before: long,
      input: (page, run) => page.setViewportSize({ width: run % 2 ? 1512 : 1290, height: 945 }),
      first: (run) => `innerWidth===${run % 2 ? 1512 : 1290} && ${drawn}`,
      after: async (page) => {
        await page.waitForTimeout(120);
      },
    },
    {
      name: "resize side panel",
      before: async (page) => {
        await page.setViewportSize({ width: 1512, height: 945 });
        await setPanel(page, true);
        const box = (await page.locator(handle).boundingBox())!;
        x = box.x + 2;
        await page.mouse.move(x, 420);
        await page.mouse.down();
      },
      move: true,
      input: (page, run) => page.mouse.move(x + (run % 2 ? 110 : -110), 420),
      first: () =>
        `Math.abs(document.querySelector('${handle}').getBoundingClientRect().x-${x})>=100 && ${drawn}`,
      after: async (page) => {
        await page.mouse.up();
        await closePanel(page);
      },
    },
    {
      name: "expand 80 tools",
      motion: ".work-log-reveal",
      before: async (page) => {
        await long(page);
        if (!(await page.locator(work).count()))
          await page.locator(':text-matches("^Worked for"):visible').last().click();
      },
      input: (page) => page.locator(work).last().click(),
      first: text('[data-timeline-row-kind="work"]', "rg -n"),
      after: async (page) => {
        await page.locator(work).last().click();
        await page.waitForTimeout(200);
      },
    },
    {
      name: "open subagent",
      motion: "[data-thread-details-panel]",
      before: long,
      input: openChild,
      first: `location.pathname.endsWith('/sub-1768') && ${includesRow("Test the limit model 1")}`,
      after: async (page) => {
        await back(page);
        await page.waitForTimeout(300);
      },
    },
    {
      name: "back to lead",
      motion: "[data-thread-details-panel]",
      before: async (page) => {
        await long(page);
        await openChild(page);
        await page.locator('[aria-label="Open parent chat: The big chat"]:visible').waitFor();
      },
      input: back,
      first: `location.pathname.endsWith('/big-chat') && ${includesRow("sidebarLimit")} && ${drawn}`,
    },
  ];
}
