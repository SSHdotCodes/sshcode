// @effect-diagnostics nodeBuiltinImport:off globalConsole:off preferSchemaOverJson:off - A replayable day in headless Chrome.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { Locator, Page } from "playwright-core";
import { installFaults, setHidden } from "./faults.ts";
import {
  checkResources,
  compare,
  emptyChat,
  readDelivered,
  savedSchedules,
  same,
  screen,
  settled,
  textEnd,
  watch,
  type Chat,
} from "./observe.ts";
import { front, filter, results, checkWindows, changeSettings, splitTerminal } from "./paired.ts";
import { openFromTerminal } from "./open.ts";
import { inSandbox, type Sandbox } from "./sandbox.ts";

const actions = [
  "type",
  "send",
  "twice",
  "follow",
  "attach",
  "stop",
  "queue",
  "steer",
  "ask",
  "approve",
  "edit",
  "new",
  "model",
  "pin",
  "rename",
  "settle",
  "delete",
  "find",
  "files",
  "changes",
  "terminal",
  "side",
  "browser",
  "undo",
  "scroll",
  "full",
  "clear",
  "old",
  "sleep",
  "offline",
  "restart",
  "lost",
  "slow",
  "plan",
  "fork",
  "queue picture",
  "change model",
] as const;
const pairedActions = ["share", "unread", "snooze", "settings", "split", "needs"] as const;
const races = [
  "jump",
  "draft picture",
  "send during edit",
  "filter files",
  "filter changes",
  "schedule",
] as const;
type Action =
  | (typeof races)[number]
  | "reading"
  | "together"
  | "sshcode open"
  | (typeof actions)[number]
  | (typeof pairedActions)[number];
type Detour = "switch" | "reload" | "background" | "stay";
export interface Step {
  action: Action;
  chat: number;
  detour: Detour;
  window?: 1 | 2;
}
export interface Day {
  paired: boolean;
  steps: Step[];
}

export function makeDay(seed: number, size = 5): Day {
  // Draw without replacement. Record the detours too, so dropping earlier actions never
  // changes a later choice when shrinking or replaying a day.
  let state = Math.imul(seed, 0x9e3779b9);
  function pick(n: number) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((n * state) / 4294967296);
  }
  const pool = Array.from(actions);
  const paired = Array.from(pairedActions);
  const firstPair = seed % 2 === 0 ? pick(2) : -1;
  const chats = [1, 2, 3, 4, 5];
  const detours = ["switch", "reload", "background", "stay"] as const;
  const steps: Step[] = [];
  for (let index = 0; index < size; index++) {
    if (!chats.length) chats.push(1, 2, 3, 4, 5);
    if (!pool.length) pool.push(...actions);
    steps.push({
      action:
        firstPair >= 0 && (index === firstPair || index === firstPair + 3)
          ? paired.splice(pick(paired.length), 1)[0]!
          : pool.splice(pick(pool.length), 1)[0]!,
      chat: chats.splice(pick(chats.length), 1)[0]!,
      detour: detours[pick(detours.length)]!,
      window: seed % 2 === 0 && index % 2 ? 2 : 1,
    });
  }
  return { paired: seed % 2 === 0, steps };
}

export function makeTogetherDay(seed: number): Day {
  const day = makeDay(seed, 2);
  day.paired = true;
  day.steps[0]!.action = "together";
  day.steps[0]!.window = seed % 2 ? 2 : 1;
  day.steps.push({ action: "reading", chat: 0, window: seed % 2 ? 1 : 2, detour: "stay" });
  return day;
}

/** Rotate the less common races through both windows and the usual interruptions. */
export function makeRaceDay(seed: number): Day {
  const { steps } = makeDay(seed, 2);
  const step = steps[0]!;
  step.action = races[Math.abs(seed) % races.length]!;
  step.window = Math.floor(seed / races.length) % 2 ? 2 : 1;
  return { paired: true, steps };
}

const row = (page: Page, id: string) =>
  page.locator(`[data-thread-item$=":${id}"] [data-sidebar-thread-row]:visible`).first();
const editor = (page: Page) =>
  page.locator('.composer-tiptap[contenteditable="true"]:visible').first();
const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true }).filter({ visible: true }).first();
const queueList = '[role=region][aria-label*="queued message"] ol li';
const chatId = (page: Page) =>
  decodeURIComponent(new URL(page.url()).pathname.split("/").at(-1) ?? "");

// History changes before React replaces the previous chat. Don't focus the previous
// editor by accident. The early typing action deliberately uses the keyboard alone.
export async function open(page: Page, id: string, early?: string) {
  const target = row(page, id);
  if (chatId(page) !== id) {
    await target.click();
    if (early) await page.keyboard.type(early, { delay: 12 });
  } else if (early) await page.keyboard.type(early);
  await page.waitForFunction((id) => {
    const row = document.querySelector<HTMLElement>(
      `[data-thread-item$=":${id}"] [aria-current][data-sidebar-thread-row]`,
    );
    const title = [...document.querySelectorAll("nav h1")].find((n) => n.checkVisibility());
    return row && title && row.ariaLabel?.startsWith(title.textContent.trim());
  }, id);
  if (id !== "chat-7") await editor(page).waitFor();
}
async function enter(page: Page, text: string, key = "Enter") {
  await editor(page).focus();
  await page.keyboard.insertText(text);
  await page.keyboard.press(key);
}
async function menu(page: Page, id: string, name: string) {
  await row(page, id).click({ button: "right" });
  await page.getByRole("menuitem", { name, exact: true }).click();
}

// A broken thumbnail still has an img element. Check the decoded picture, including
// after the optimistic queue row is replaced by the server's edit.
async function picture(row: Locator) {
  await settled(
    "attached picture",
    () =>
      row
        .locator("img")
        .evaluateAll((images) =>
          images.map((image) => image instanceof HTMLImageElement && image.naturalWidth > 0),
        ),
    (widths) => widths.length === 1 && widths[0] === true,
    [true],
  );
}
async function play(sandbox: Sandbox, day: Day) {
  const { context, signIn, home } = sandbox;
  const errors: string[] = [];
  let current: Action | undefined;
  context.on("page", (p) => watch(p, errors, () => current));
  if (day.steps.some(({ action }) => action === "browser")) {
    // The blank tab supplied by installFaults has no real browser on the server.
    // Give just that tab a frame so its stream doesn't repeatedly fail to connect.
    const frame = NodeFS.readFileSync(NodePath.join(home, "projects/project-0/screen.png"));
    await context.routeWebSocket(
      (url) =>
        url.pathname === "/api/preview-stream/ws" &&
        url.searchParams.get("tabId") === "window-day-tab",
      (socket) => socket.send(frame),
    );
  }
  await context.addInitScript(installFaults);
  if (day.steps.some(({ action }) => action === "snooze" || action === "sleep"))
    await context.clock.install();
  const first = await context.newPage();
  await first.goto(signIn);
  // Let pairing and the first list load finish before timing the first sidebar click.
  await first.waitForURL((url) => url.pathname !== "/pair");
  await row(first, "chat-0").waitFor();
  await open(first, "chat-0");
  await first
    .getByRole("button", { name: /QA Balanced,/ })
    .first()
    .waitFor();
  const other = day.paired ? await context.newPage() : null;
  if (other) {
    await other.goto(first.url());
    await open(other, "chat-0");
  }
  const pages = other ? [first, other] : [first];
  const ids = new Set((await first.evaluate(screen)).rows.map((row) => row.id));
  ids.add("big-chat");
  for (let i = 0; i < 10; i++) ids.add("chat-" + i);
  const expected = new Map<string, Chat>();
  const check = async (page: Page, id: string, want: Chat, working = false) => {
    // The sidebar holds rows still while the pointer is over them.
    await page.mouse.move(900, 300);
    const fresh = await context.newPage();
    try {
      await fresh.goto(page.url());
      await open(fresh, id);
      await compare(page, fresh, id, want, errors, working);
    } finally {
      await fresh.close();
    }
  };
  let index = 0;
  const word = () => `wd${++index}x`;
  let stage = "";
  for (const [stepIndex, step] of day.steps.entries()) {
    const { action, chat, detour } = step;
    const page = other && (step.window ? step.window === 2 : stepIndex % 2 === 1) ? other : first;
    const peer = page === first ? other : first;
    const key = (key: string) => page.keyboard.press(key);
    const click = (name: string) => button(page, name).click();
    let id =
      action === "reading" || action === "jump"
        ? "big-chat"
        : action === "edit"
          ? "chat-8"
          : "chat-" + chat;
    const want = expected.get(id) ?? emptyChat();
    const note = word();
    const send = async (suffix = "", submit = "Enter") => {
      await enter(page, note + suffix, submit);
      want.sent.push(want.draft.splice(0).join("") + note + suffix);
    };
    const undoAndRedo = async (text: string) => {
      await editor(page).focus();
      await page.keyboard.type(text);
      await key("ControlOrMeta+z");
      await settled(
        "undo",
        () => editor(page).innerText(),
        (value) => !value.trim(),
        "",
      );
      await key("ControlOrMeta+Shift+z");
      want.draft.push(text);
    };
    const attach = async (target = page) => {
      // Kept chats also have hidden file inputs. Let the visible menu pick its input.
      await button(target, "Add menu").click();
      const [picker] = await Promise.all([
        target.waitForEvent("filechooser"),
        target.getByRole("menuitem", { name: "Attach files", exact: true }).click(),
      ]);
      await picker.setFiles(NodePath.join(home, "projects/project-0/screen.png"));
      await target.locator('[aria-label*="screen.png"]:visible').first().waitFor();
    };
    const interrupt = async () => {
      switch (detour) {
        case "reload":
          await page.reload();
          await open(page, id);
          break;
        case "switch":
          await open(page, "chat-0");
          await open(page, id);
          break;
        case "background": {
          const background = peer ?? (await context.newPage());
          await background.bringToFront();
          await page.evaluate(setHidden, true);
          if (!peer) await background.close();
          await page.bringToFront();
          await page.evaluate(setHidden, false);
          break;
        }
      }
    };
    try {
      current = action;
      stage = action;
      if (process.env.WINDOW_LOG) console.log(JSON.stringify(step));
      await front(page, peer);
      if (action === "browser") {
        // A paired web client has no native tab host. Supply one only for this
        // panel. installFaults answers its blank-tab request inside the page.
        await page.evaluate(() => {
          Object.defineProperty(window, "desktopBridge", {
            value: { preview: {}, onMenuAction: () => () => {} },
            configurable: true,
          });
        });
      }
      await open(page, id, action === "type" ? note : undefined);
      switch (action) {
        case "sshcode open":
          await editor(page).focus();
          await page.keyboard.insertText(note);
          want.draft.push(note);
          await openFromTerminal(page, home, id, day.paired);
          await interrupt();
          break;
        case "schedule": {
          await editor(page).focus();
          await page.keyboard.insertText(note);
          const submit = button(page, "Schedule message");
          const dialog = async () => {
            await click("Add menu");
            await page.getByRole("menuitem", { name: /Schedule message/ }).click();
            await submit.waitFor();
          };
          await dialog();
          await page.evaluate(() => {
            window.day.reply = "lost";
          });
          await submit.click();
          await page.waitForFunction(() => window.day.dropped);
          const firstSave = savedSchedules(home, id);
          if (firstSave.length !== 1 || firstSave[0]?.prompt !== note)
            throw new Error("missing schedule before retry");
          if (detour !== "reload")
            await page
              .getByRole("dialog")
              .getByRole("button", { name: "Cancel", exact: true })
              .click();
          await interrupt();
          await settled(
            "unconfirmed draft",
            () => editor(page).innerText(),
            (text) => text.trim() === note,
            note,
          );
          await dialog();
          await submit.click();
          await submit.waitFor({ state: "hidden" });
          const after = savedSchedules(home, id);
          if (!same(after, firstSave))
            throw new Error("schedule changed on retry: " + JSON.stringify(after));
          break;
        }
        case "jump": {
          if (!peer) throw new Error("Missing second window");
          await open(peer, id);
          await send(" qa:stream");
          await page
            .getByText(/word0 with/)
            .first()
            .waitFor();
          await key("ControlOrMeta+f");
          const find = page.locator('input[aria-label="Find in chat"]:visible');
          // The number before "please" is the ordinal, also part of the seeded message id.
          await find.fill(" 1, please");
          const target = page.locator('[data-message-id="user:big-chat:1"]:visible');
          await target.waitFor({ timeout: 15000 });
          await settled(
            "first message in view during stream",
            () =>
              target.evaluate((node) => {
                const box = node.getBoundingClientRect();
                const view = node.closest(".messages-timeline-scroll")!.getBoundingClientRect();
                return box.bottom > view.top && box.top < view.bottom;
              }),
            Boolean,
            true,
          );
          await find.press("Escape");
          await page.getByRole("button", { name: /^Jump to latest/ }).click();
          await page.locator('[data-message-role="user"]:visible', { hasText: note }).waitFor();
          await interrupt();
          await click("Stop generation");
          for (const p of [page, peer]) {
            await settled(
              "single stopped answer",
              () => p.evaluate(screen),
              ({ working, messages }) =>
                !working &&
                messages.length === 2 &&
                messages[1]?.text.startsWith("word0 with") === true,
              "one answer",
            );
          }
          break;
        }
        case "draft picture": {
          // Only the chat's own window and its opener share attachment drafts.
          const [popup] = await Promise.all([
            page.waitForEvent("popup"),
            menu(page, id, "Open in new window"),
          ]);
          try {
            await editor(popup).waitFor();
            await front(popup, page);
            await attach(popup);
            const thumbnail = page.locator('[aria-label*="screen.png"]:visible').first();
            await thumbnail.waitFor();
            await front(page, popup);
            await interrupt();
            await thumbnail.waitFor();
            await send();
            for (const p of [page, popup]) {
              await picture(p.locator('[data-message-role="user"]:visible', { hasText: note }));
            }
            await popup.reload();
            await picture(popup.locator('[data-message-role="user"]:visible', { hasText: note }));
            await settled(
              "sent draft cleared",
              () => editor(popup).innerText(),
              (text) => !text.trim(),
              "",
            );
          } finally {
            await popup.close();
          }
          break;
        }
        case "send during edit": {
          if (!peer) throw new Error("Missing second window");
          await open(peer, id);
          await send(" qa:hold wait-for-stop");
          await button(page, "Stop generation").waitFor();
          const firstWord = word();
          const secondWord = word();
          for (const item of [firstWord, secondWord]) {
            await enter(page, item, "ControlOrMeta+Enter");
            await peer.locator(queueList + ":visible", { hasText: item }).waitFor();
          }
          const handles = page.locator('[aria-label^="Reorder queued message"]:visible');
          await handles.nth(1).press("ArrowUp");
          const firstQueued = peer
            .locator(queueList + ":visible")
            .first()
            .filter({ hasText: secondWord });
          await firstQueued.waitFor();
          await click("Edit queued message");
          await page.locator('.composer-tiptap[contenteditable="true"]:focus').waitFor();
          await key(await textEnd(page));
          const extra = word();
          await page.keyboard.insertText(extra);
          await front(peer, page);
          await firstQueued.getByRole("button", { name: "Steer" }).click();
          want.sent.push(secondWord, firstWord);
          await front(page, peer);
          await button(page, "Restore").waitFor();
          await interrupt();
          await click("Restore");
          want.draft.push(secondWord + extra);
          await settled(
            "saved edit",
            () => editor(page).innerText(),
            (t) => t.trim() === want.draft[0],
            want.draft,
          );
          await click("Stop generation");
          await click("Send queued messages");
          break;
        }
        case "filter files":
        case "filter changes": {
          const changes = action === "filter changes";
          if (changes) {
            await page.getByText("Changes", { exact: true }).last().click();
            await click("Show file tree");
          } else {
            await click("Toggle right panel");
            await page.locator("[data-right-panel-surface-content]:visible").first().waitFor();
            await page.getByText("Files", { exact: true }).last().click();
          }
          const name = changes ? "changes-files-search" : "project-files-search";
          const field = page.locator(`input[name="${name}"]:visible`);
          await field.fill("chat.ts");
          const item = (path: string) => page.locator(`[data-item-path="${path}"]:visible`).first();
          const sibling = item("src/model.ts");
          await item("src/chat.ts").waitFor();
          await sibling.waitFor({ state: "hidden" });
          await item("src/chat.ts").click();
          if (!changes) {
            await page
              .locator("[data-right-panel-activate-tab]:visible", { hasText: "chat.ts" })
              .waitFor();
          }
          await settled(
            "kept filter",
            () => field.inputValue(),
            (text) => text === "chat.ts",
            "chat.ts",
          );
          await field.press("Escape");
          await settled(
            "cleared filter",
            () => field.inputValue(),
            (text) => !text,
            "",
          );
          await sibling.waitFor();
          await click("Toggle right panel");
          await interrupt();
          break;
        }
        case "reading": {
          if (!peer) throw new Error("Missing second window");
          await open(peer, id);
          const scroller = page.locator(".messages-timeline-scroll:visible").first();
          await scroller.hover();
          await page.mouse.wheel(0, -500);
          await settled(
            "reading above",
            () => scroller.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight),
            (gap) => gap > 300,
            "over 300px up",
          );
          await key("ControlOrMeta+f");
          const find = page.locator('input[aria-label="Find in chat"]:visible');
          await find.fill("absent phrase");
          // Anchor to the text on screen. A virtualized list may legitimately
          // change scrollTop when it measures earlier messages.
          const position = () =>
            scroller.evaluate((el) => {
              const top = (node: Element) => node.getBoundingClientRect().top;
              // The list reuses its rows, so their order in the page is not the order on screen.
              const row = [...el.querySelectorAll<HTMLElement>("[data-message-id]")]
                .filter(
                  (node) => top(node) >= top(el) && top(node) < el.getBoundingClientRect().bottom,
                )
                .toSorted((a, b) => top(a) - top(b))[0];
              return {
                id: row?.dataset.messageId,
                y: row?.getBoundingClientRect().top,
                height: el.scrollHeight,
                focus: document.activeElement?.ariaLabel,
              };
            });
          const before = await position();
          if (!before.id || before.y === undefined || before.focus !== "Find in chat")
            throw new Error("no visible message with Find focused");
          await enter(peer, note);
          want.sent.push(note);
          await settled(
            "new reply",
            () => peer.evaluate(screen),
            (v) =>
              v.messages.some((m) => m.text === note) &&
              v.messages.at(-1)?.role === "assistant" &&
              !v.working,
            note,
          );
          await settled(
            "focus and reading position after a reply",
            position,
            (p) =>
              p.height > before.height &&
              p.id === before.id &&
              Math.abs(p.y! - before.y!) < 4 &&
              p.focus === before.focus,
            before,
          );
          await key("Escape");
          await page.getByRole("button", { name: /^Jump to latest/ }).click();
          break;
        }
        case "together": {
          if (!peer) throw new Error("Missing second window");
          await open(peer, id);
          await editor(page).focus();
          await page.keyboard.insertText(note);
          await settled(
            "shared words",
            () => editor(peer).innerText(),
            (v) => v.trim() === note,
            note,
          );
          // The second window starts the next draft while the first still
          // shows the old one. Both saves can be waiting when Send leaves.
          await front(peer, page);
          await editor(peer).focus();
          await peer.keyboard.press("ControlOrMeta+a");
          const more = word();
          await page.evaluate(() => {
            window.day.delayDispatch = true;
          });
          await peer.keyboard.insertText(more);
          await key("Enter");
          want.sent.push(note);
          want.draft.push(more);
          await settled(
            "first message delivered",
            () => page.evaluate(screen),
            (v) =>
              v.messages.some((m) => m.text === note) &&
              v.messages.at(-1)?.role === "assistant" &&
              !v.working,
            note,
          );
          if (!(await editor(peer).evaluate((el) => el === document.activeElement)))
            throw new Error("the reply took focus from the other composer");
          await peer.reload();
          await open(peer, id);
          await settled(
            "words after reload",
            () => editor(peer).innerText(),
            (v) => v.trim() === more,
            more,
          );
          await front(page, peer);
          await interrupt();
          break;
        }
        case "share": {
          if (!peer) throw new Error("Missing second window");
          await open(peer, id);
          await editor(page).focus();
          await page.keyboard.insertText(note);
          const draft = async (p: Page, text: string) =>
            settled(
              "other window's draft",
              () => editor(p).innerText(),
              (v) => v.trim() === text,
              text,
              2000,
            );
          await draft(peer, note);
          await front(peer, page);
          await editor(peer).focus();
          await peer.keyboard.press(await textEnd(peer));
          const more = word();
          await peer.keyboard.insertText(more);
          await draft(page, note + more);
          await front(page, peer);
          await interrupt();
          await editor(page).focus();
          await key("Enter");
          want.sent.push(note + more);
          await draft(peer, "");
          break;
        }
        case "settings": {
          if (!peer) throw new Error("Missing second window");
          await changeSettings(page, peer, detour === "reload");
          await open(page, id);
          if (detour !== "reload") await interrupt();
          break;
        }
        case "unread":
        case "snooze": {
          if (!peer) throw new Error("Missing second window");
          await open(peer, "chat-0");
          await open(page, "chat-0");
          await filter(peer, "Unread");
          await menu(page, id, "Mark unread");
          await results(peer, "Unread", [id]);
          if (action === "snooze") {
            await row(page, id).click({ button: "right" });
            await page.getByRole("menuitem", { name: "Snooze", exact: true }).hover();
            await page.getByRole("menuitem", { name: /^In 1 hour/ }).click();
            await page
              .getByTestId("sidebar-snoozed-shelf-toggle")
              .filter({ hasText: "1" })
              .waitFor();
            await results(peer, "Unread", []);
            if (detour === "reload") {
              await page.reload();
              await page.getByTestId("sidebar-snoozed-shelf-toggle").waitFor();
            }
            if (detour === "background" || detour === "reload") {
              // Sleep advances wall time while browser timers stand still.
              await Promise.all(pages.map((p) => p.evaluate(setHidden, true)));
              // @effect-diagnostics-next-line globalDate:off - Read the simulated clock inside Chrome.
              await context.clock.setSystemTime(await page.evaluate(() => Date.now() + 3_601_000));
              await Promise.all(pages.map((p) => p.evaluate(setHidden, false)));
            } else await context.clock.fastForward("01:00:01");
            await results(peer, "Unread", [id]);
            await row(page, id)
              .locator('[aria-label="Dismiss Woke notification"]')
              .waitFor({ timeout: 2000 });
          } else if (detour === "reload") {
            await page.reload();
            await open(page, "chat-0");
            await results(peer, "Unread", [id]);
          }
          await front(peer, page);
          await open(peer, id);
          await results(peer, "Unread", [], id);
          await filter(peer, "All");
          await front(page, peer);
          await open(page, id);
          if (action === "unread") {
            // A reply in the visible window behind this one stays unread until focus returns.
            await open(peer, "chat-0");
            await filter(peer, "Unread");
            await send();
            await front(peer, page);
            // Start timing the Unread filter only once the model's reply exists.
            await settled(
              "reply in the background chat",
              () => page.evaluate(screen),
              ({ messages, working }) =>
                !working &&
                messages.some((m) => m.role === "user" && m.text.includes(note)) &&
                messages.at(-1)?.role === "assistant",
              note,
            );
            await results(peer, "Unread", [id]);
            await front(page, peer);
            await results(peer, "Unread", []);
            await filter(peer, "All");
          }
          if (detour !== "reload") await interrupt();
          break;
        }
        case "split": {
          if (!peer) throw new Error("Missing second window");
          await open(peer, id);
          await splitTerminal(page, peer, detour === "reload");
          if (detour !== "reload") await interrupt();
          break;
        }
        case "type": {
          want.draft.push(note);
          const pasted = word();
          await editor(page).evaluate((el, text) => {
            const data = new DataTransfer();
            data.setData("text/plain", text);
            // The row takes letters and pastes until the composer gets focus.
            // Its editor can already be visible with the caret still being placed.
            const target = document.activeElement;
            if (!target || !(el.contains(target) || target.closest("[data-sidebar-thread-row]"))) {
              throw new Error("Expected focus on the opening chat or its editor");
            }
            target.dispatchEvent(
              new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
            );
          }, pasted);
          want.draft.push(pasted);
          await interrupt();
          break;
        }
        case "attach": {
          await attach();
          // Enter can be held while the picture compresses or uploads. Reload after
          // dispatch while its reply is still in flight.
          if (detour === "reload")
            await page.evaluate(() => {
              window.day.reply = "slow";
            });
          await send();
          if (detour === "reload") await page.waitForFunction(() => window.day.reply === "normal");
          await interrupt();
          await picture(page.locator('[data-message-role="user"]:visible', { hasText: note }));
          break;
        }
        case "slow":
        case "lost":
        case "send":
        case "twice":
        case "follow": {
          if (action === "lost" || action === "slow")
            await page.evaluate((action) => {
              window.day.reply = action;
              window.day.dropped = false;
            }, action);
          await send();
          if (action === "twice") await key("Enter");
          if (action === "follow") {
            const follow = word();
            await page.keyboard.insertText(follow);
            want.draft.push(follow);
          }
          if (action === "lost") await page.waitForFunction(() => window.day.dropped);
          if (action === "slow") await page.waitForFunction(() => window.day.reply === "normal");
          await interrupt();
          if (action === "lost") {
            // The retry must not put a sent message back into the undo history.
            await check(page, id, want);
            await undoAndRedo(word());
          }
          break;
        }
        case "ask":
        case "needs":
        case "approve": {
          const ask = action === "ask";
          await send(ask ? " qa:ask" : " qa:approval");
          const answer = ask ? "Send answer" : "Approve";
          await button(page, answer).waitFor();
          if (peer && action === "needs") {
            await filter(peer, "Needs you");
            await results(peer, "Needs you", [id]);
          }
          await interrupt();
          await check(page, id, want, !ask);
          const responder = peer ?? page;
          if (peer) {
            if (action === "needs") await results(peer, "Needs you", [id]);
            await front(peer, page);
            await open(peer, id);
          }
          if (ask) {
            // A single-choice card submits itself when its last answer is picked.
            await responder
              .locator("button[data-question-option]:visible", { hasText: "Second" })
              .click();
            want.answers.push("Answered question\nSecond");
          } else await button(responder, answer).click();
          await button(page, answer).waitFor({ state: "hidden" });
          if (peer) {
            if (action === "needs") {
              await results(peer, "Needs you", [], id);
              await filter(peer, "All");
            }
            await front(page, peer);
          }
          break;
        }
        case "queue picture":
        case "queue":
        case "steer":
        case "stop": {
          await send(" qa:hold wait-for-stop");
          await button(page, "Stop generation").waitFor();
          if (action !== "stop") {
            for (let i = 0; i < 2; i++) {
              const item = word();
              if (i === 1 && action === "queue picture") await attach();
              if (i === 1 && detour === "switch") {
                await page.evaluate(() => {
                  window.day.delayDispatch = true;
                });
              }
              await enter(page, item, "ControlOrMeta+Enter");
              await page.locator(queueList + ":visible", { hasText: item }).waitFor();
              want.queue.push(item);
            }
            // Optimistic rows have text before the server gives them a place in the queue.
            const handles = page.locator('[aria-label^="Reorder queued message"]:visible');
            await handles.nth(1).waitFor();
            await handles.first().press("ArrowDown");
            want.queue.reverse();
            await page
              .locator(queueList + ":visible")
              .first()
              .filter({ hasText: want.queue[0]! })
              .waitFor();
            await click("Edit queued message");
            await button(page, "Update queued message").waitFor();
            // Editing focuses the composer on the next frame. Earlier, End goes to the page.
            await page.locator('.composer-tiptap[contenteditable="true"]:focus').waitFor();
            await key(await textEnd(page));
            const extra = word();
            await enter(page, extra);
            want.queue[0] += extra;
            await page.locator(queueList + ":visible", { hasText: extra }).waitFor();
            await interrupt();
            if (action === "queue picture")
              await picture(page.locator(queueList + ":visible", { hasText: extra }));
            await check(page, id, want, true);
            if (action === "steer") {
              await click("Steer");
              want.sent.push(want.queue.shift()!);
              await page.locator("[data-message-role=user]:visible", { hasText: extra }).waitFor();
            }
          } else await interrupt();
          await click("Stop generation");
          if (want.queue.length) {
            await button(page, "Send queued messages").waitFor();
            await check(page, id, want);
            await click("Send queued messages");
            if (action === "queue picture")
              await picture(
                page.locator('[data-message-role="user"]:visible', { hasText: want.queue[0]! }),
              );
            want.sent.push(...want.queue.splice(0));
          }
          break;
        }
        case "fork": {
          const original = id;
          const reply = page.locator('[data-message-role="assistant"]:visible').last();
          await reply.hover();
          await page
            .getByRole("button", { name: "Fork from this response", exact: true })
            .filter({ visible: true })
            .last()
            .click();
          await page.waitForURL((url) => !url.pathname.endsWith("/" + original));
          id = chatId(page);
          ids.add(id);
          await open(page, id);
          await send();
          await interrupt();
          break;
        }
        case "new": {
          await key("ControlOrMeta+n");
          await page.waitForURL("**/draft/**");
          await editor(page).waitFor();
          await enter(page, note);
          await page.waitForURL((url) => !url.pathname.startsWith("/draft/"));
          id = chatId(page);
          ids.add(id);
          want.sent.push(note);
          await interrupt();
          break;
        }
        case "edit": {
          await send();
          const sent = page.locator('[data-message-role="user"]:visible', { hasText: note });
          await sent.getByRole("button", { name: "Edit from here" }).click();
          await page
            .getByRole("alertdialog")
            .getByRole("button", { name: "Edit from here" })
            .click();
          want.draft.push(want.sent.pop()!);
          break;
        }
        case "undo": {
          await undoAndRedo(note);
          break;
        }
        case "plan": {
          await editor(page).focus();
          await key("Shift+Tab");
          await page
            .getByRole("button", { name: /^Plan( mode| ·)/ })
            .first()
            .waitFor();
          await interrupt();
          await page
            .getByRole("button", { name: /^Plan( mode| ·)/ })
            .first()
            .waitFor();
          break;
        }
        case "change model":
        case "model": {
          if (action === "change model") {
            await send(" qa:hold wait-for-stop");
            await button(page, "Stop generation").waitFor();
            // Stopped before the agent has read it, this message goes along as history with
            // the next one, and the made-up agent would hold that one as well.
            await page
              .getByText(/^Working for [1-9]/)
              .first()
              .waitFor();
          }
          await key("ControlOrMeta+Shift+m");
          await page
            .getByRole("option", { name: /QA Fast/ })
            .first()
            .click();
          await key("Escape");
          await button(page, "QA Fast, Effort: Medium").waitFor();
          await interrupt();
          await button(page, "QA Fast, Effort: Medium").waitFor();
          if (action === "change model") {
            await click("Stop generation");
            await button(page, "Stop generation").waitFor({ state: "hidden" });
            const again = word();
            await enter(page, again);
            want.sent.push(again);
            await button(page, "QA Fast, Effort: Medium").waitFor();
          }
          break;
        }
        case "find": {
          await key("ControlOrMeta+f");
          await page.locator('input[aria-label="Find in chat"]:visible').fill("change");
          await key("Escape");
          break;
        }
        case "pin":
        case "rename": {
          await menu(page, id, action === "pin" ? "Pin" : "Rename");
          if (action === "rename") {
            const field = page.getByLabel("Chat title", { exact: true });
            await field.fill("Renamed " + chat);
            await field.press("Enter");
            await row(page, id)
              .filter({ hasText: "Renamed " + chat })
              .waitFor();
          } else {
            await page.mouse.move(900, 300);
            await page.waitForFunction(
              (id) =>
                document
                  .querySelector("[data-sidebar-thread-row]")
                  ?.closest("[data-thread-item]")
                  ?.getAttribute("data-thread-item")
                  ?.endsWith(":" + id),
              id,
            );
          }
          await interrupt();
          break;
        }
        case "settle":
        case "delete": {
          const spare = action === "delete" ? "chat-9" : "chat-6";
          if (peer && action === "settle") {
            await filter(peer, "Unread");
            await menu(page, spare, "Mark unread");
            await results(peer, "Unread", [spare]);
            await interrupt();
            await results(peer, "Unread", [spare]);
          }
          await menu(page, spare, action === "delete" ? "Delete" : "Settle");
          if (action === "delete")
            await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
          await row(page, spare).waitFor({ state: "hidden" });
          ids.delete(spare);
          if (peer && action === "settle") {
            await results(peer, "Unread", []);
            await filter(peer, "All");
          }
          break;
        }
        case "side": {
          await open(page, "chat-7");
          await click("Side chat");
          await page.locator('[data-slot="popover-popup"]:visible input').first().waitFor();
          await key("Escape");
          await open(page, id);
          break;
        }
        case "terminal":
        case "browser":
        case "files":
        case "changes":
        case "scroll": {
          await panel(page, action);
          break;
        }
        case "restart":
        case "offline":
        case "full":
        case "clear":
        case "old":
        case "sleep": {
          if (action === "offline") {
            await context.setOffline(true);
            await page.evaluate(() => window.day.disconnect());
          }
          if (action === "full")
            await page.evaluate(() => {
              window.day.full = true;
              window.day.refused = false;
            });
          if (action === "old") {
            await page.evaluate(() => sessionStorage.setItem("window-day:legacy", "1"));
            await page.reload();
            await open(page, id);
            await page.waitForFunction(() => window.day.legacyHit);
          }
          await editor(page).focus();
          await page.keyboard.insertText(note);
          want.draft.push(note);
          if (action === "clear" || action === "full") {
            await settled(
              "draft before storage change",
              () => page.evaluate(screen),
              (v) => v.draft?.includes(note) === true,
              note,
            );
            if (action === "full") await page.waitForFunction(() => window.day.refused);
            else
              await page.waitForFunction(
                (note) =>
                  Object.keys(localStorage).some(
                    (key) =>
                      key.startsWith("t3code:composer-drafts:") &&
                      localStorage.getItem(key)?.includes(note),
                  ),
                note,
              );
            await page.evaluate((clear) => {
              window.day.full = false;
              if (clear)
                for (const key of Object.keys(localStorage))
                  if (key.startsWith("t3code:composer-drafts:")) localStorage.removeItem(key);
            }, action === "clear");
            const add = word();
            await page.keyboard.insertText(add);
            want.draft.push(add);
          }
          if (action === "offline") await context.setOffline(false);
          if (action === "restart") await sandbox.restart();
          if (action === "sleep") {
            const midnight = await page.evaluate(
              // @effect-diagnostics-next-line globalDate:off - Midnight in the simulated browser time zone.
              () => new Date().setHours(24, 0, 2, 0) - Date.now(),
            );
            await context.clock.fastForward(Math.max(3_600_000, midnight));
          }
          await interrupt();
          break;
        }
      }
      expected.set(id, want);
      stage = action + " settled";
      await checkWindows(home, pages, expected, ids);
      await check(page, id, want);
    } catch (error) {
      const seen = await page.evaluate(screen).catch(() => null);
      throw new Error(
        stage +
          " " +
          JSON.stringify(step) +
          "\n" +
          String(error) +
          "\nwindow " +
          JSON.stringify(seen) +
          "\n" +
          errors.join("\n"),
        { cause: error },
      );
    }
  }
  current = undefined;
  if (day.steps.length > 1) {
    // A second window can have a stale kept chat even when a fresh window is right.
    // Revisit earlier drafts after all later steps, including storage and network faults.
    const fresh = await context.newPage();
    try {
      await fresh.goto(first.url());
      await row(fresh, "chat-0").waitFor();
      for (const [id, want] of expected) {
        // Put both windows on the same earlier chat before checking either copy.
        await Promise.all(
          [...pages, fresh].map(async (page) => {
            await open(page, id);
            await page.mouse.move(900, 300);
          }),
        );
        await Promise.all(pages.map((page) => compare(page, fresh, id, want, errors)));
      }
    } finally {
      await fresh.close();
    }
    await front(first, other);
    await open(first, "chat-0");
    await checkResources(first);
  }
  const sent = Object.fromEntries(
    [...expected]
      .filter(([, chat]) => chat.sent.length)
      .map(([id, chat]) => [id, chat.sent])
      .sort(),
  );
  const actual = readDelivered(home);
  if (!same(sent, actual.delivered) || actual.busy.length)
    throw new Error(
      "server deliveries and unfinished runs\nexpected " +
        JSON.stringify({ delivered: sent, busy: [] }) +
        "\nobserved " +
        JSON.stringify(actual),
    );
  if (errors.length) throw new Error(errors.join("\n"));
}

export const playDay = (day: Day) =>
  inSandbox(
    (sandbox) => play(sandbox, day),
    day.steps.some((s) => s.action === "jump"),
  );

async function panel(page: Page, action: "scroll" | "files" | "changes" | "browser" | "terminal") {
  const click = (name: string) => button(page, name).click();
  if (action === "terminal") {
    await click("Toggle terminal drawer");
    await page.locator("[data-terminal-owner=drawer]:visible").first().waitFor();
    await click("Toggle terminal drawer");
    return;
  }
  if (action === "scroll") {
    const back = chatId(page);
    await open(page, "big-chat");
    const scroller = page.locator(".messages-timeline-scroll:visible").first();
    await page.waitForFunction(() =>
      [...document.querySelectorAll(".messages-timeline-scroll")].some(
        (el) => el.checkVisibility() && el.scrollHeight - el.clientHeight > 500,
      ),
    );
    await scroller.hover();
    await page.mouse.wheel(0, -420);
    const distance = () =>
      scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
    const top = await settled("could not scroll back", distance, (n) => n > 300, "over 300px up");
    await open(page, back);
    await open(page, "big-chat");
    await settled("lost scroll position", distance, (n) => Math.abs(n - top) < 4, top);
    await open(page, back);
    return;
  }
  if (action === "changes") await page.getByText("Changes", { exact: true }).last().click();
  else {
    await click("Toggle right panel");
    await page.locator("[data-right-panel-surface-content]:visible").first().waitFor();
    await page
      .getByText(action === "files" ? "Files" : "Browser", { exact: true })
      .last()
      .click();
  }
  await page.locator("[data-right-panel-activate-tab]:visible").first().waitFor();
  if (action === "browser") {
    await page.locator('input[aria-label="Address"]:visible').first().waitFor();
    await page
      .locator('[data-server-browser-surface="window-day-tab"] canvas[width]')
      .waitFor({ state: "attached" });
  }
  await click("Toggle right panel");
  if (action === "browser")
    await page.evaluate(() => Reflect.deleteProperty(window, "desktopBridge"));
}
