// @effect-diagnostics nodeBuiltinImport:off globalConsole:off preferSchemaOverJson:off - A replayable day in headless Chrome.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { Locator, Page } from "playwright-core";
import { button, chatId, editor, enter, menu, open, row } from "./controls.ts";
export { open } from "./controls.ts";
import { servePullRequests } from "../performance/window-pull-requests.ts";
import {
  otherComputer,
  sidebarReply,
  notification,
  checkReloadedSend,
  preferences,
  repeatMessage,
  board,
  review,
  saveFile,
  broadcast,
  popOut,
  resize,
} from "./work.ts";
import { installFaults, setHidden } from "./faults.ts";
import {
  checkResources,
  compare,
  emptyChat,
  checkDeliveries,
  logWait,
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
const work = [
  "board",
  "overview",
  "change answer",
  "review",
  "save file",
  "repeat",
  "preferences",
  "message selected",
  "terminal draft",
  "pop out",
  "links",
  "undo model",
  "narrow",
  "zoom",
  "late picture",
  "interrupted send",
  "side draft",
  "wake",
  "browser",
  "schedule",
  "other computer",
  "notice",
  "sidebar reply",
] as const;
type Action =
  | (typeof work)[number]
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

/** Vary the order and detours, while covering every new move in each block. */
export function makeWorkDay(seed: number): Day {
  const day = makeDay(seed, 3);
  const index = Math.abs(seed - 9_950_000) % work.length;
  const offset = 1 + (Math.floor(Math.abs(seed) / work.length) % (work.length - 1));
  day.steps[0]!.action = work[index]!;
  day.steps[1]!.action = work[(index + offset) % work.length]!;
  if (day.steps.some((s) => s.action === "wake")) day.paired = true;
  // The regular scroll exercise expects a first visit to this history too.
  if (day.steps.some((s) => s.action === "late picture") && day.steps[2]!.action === "scroll")
    day.steps[2]!.action = "find";
  return day;
}

const queueList = '[role=region][aria-label*="queued message"] ol li';

// A broken thumbnail still has an img element. Check the decoded picture, including
// after the optimistic queue row is replaced by the server's edit.
async function picture(row: Locator) {
  await settled(
    row.page(),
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
  const startup = performance.now();
  context.on("page", (p) => watch(p, errors, () => current));
  if (day.steps.some(({ action }) => action === "browser")) {
    // The blank tab supplied by installFaults has no real browser on the server.
    // Give just that tab a frame so its stream doesn't repeatedly fail to connect.
    const frame = NodeFS.readFileSync(NodePath.join(home, "projects/project-0/screen.png"));
    await context.routeWebSocket(
      (url) =>
        url.pathname === "/api/preview-stream/ws" &&
        url.searchParams.get("tabId") === "window-day-tab",
      (socket) => {
        socket.send(
          JSON.stringify({
            type: "control",
            generation: 1,
            canOperate: true,
            controller: "you",
            dialog: null,
          }),
        );
        socket.send(frame);
      },
    );
  }
  await context.addInitScript(
    installFaults,
    sandbox.second ? new URL(sandbox.second.origin).host : undefined,
  );
  if (
    day.steps.some(({ action }) => action === "snooze" || action === "sleep" || action === "wake")
  )
    await context.clock.install();
  const newPage = async () => {
    const p = await context.newPage();
    if (day.steps.some((s) => s.action === "review")) await servePullRequests(p, true);
    return p;
  };
  const first = await newPage();
  await first.goto(signIn);
  // Let pairing and the first list load finish before timing the first sidebar click.
  await first.waitForURL((url) => url.pathname !== "/pair");
  await row(first, "chat-0").waitFor();
  await open(first, "chat-0");
  await first
    .getByRole("button", { name: /QA Balanced,/ })
    .first()
    .waitFor();
  const other = day.paired ? await newPage() : null;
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
  logWait("initial windows", startup);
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
    const addFollowUp = async () => {
      const follow = word();
      await page.keyboard.insertText(follow);
      want.draft.push(follow);
    };
    const verifyReload = async (outcome?: "draft" | "sent") => {
      const restored = await checkReloadedSend(page, home, id, note, outcome, want.draft.join(""));
      if (restored) {
        want.sent.pop();
        want.draft = [restored];
      }
    };
    const undoAndRedo = async (text: string) => {
      await editor(page).focus();
      await page.keyboard.type(text);
      await key("ControlOrMeta+z");
      await settled(
        page,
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
    const start = performance.now();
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
        case "sidebar reply":
          await sidebarReply(page, home, id, send);
          break;
        case "notice":
          await notification(page, home, id, send);
          break;
        case "other computer":
          if (!sandbox.second) throw new Error("Missing other computer");
          await otherComputer(page, sandbox.second, id, note);
          break;
        case "board":
          await board(page, home, id, send);
          break;
        case "preferences":
          await preferences(page, note);
          await open(page, id);
          await interrupt();
          break;
        case "repeat":
          await editor(page).focus();
          await page.keyboard.insertText(note);
          want.draft.push(note);
          await repeatMessage(page, home, id, note);
          await open(page, id);
          await interrupt();
          break;
        case "review":
          await review(page, note);
          await open(page, id);
          await interrupt();
          break;
        case "save file":
          await saveFile(page, home, chat, note);
          await interrupt();
          break;
        case "pop out": {
          const more = word();
          await popOut(page, id, note, more);
          want.draft.push(note, more);
          await interrupt();
          break;
        }
        case "interrupted send": {
          // Drop the write by navigating, or the acknowledgement after the write.
          const before = detour === "reload" || detour === "switch";
          await page.evaluate((before) => {
            window.day.dropped = false;
            if (before) window.day.dropDispatch = true;
            else window.day.reply = "lost";
          }, before);
          await send();
          if (detour === "switch" || detour === "background") await addFollowUp();
          await page.waitForFunction(() => window.day.dropped);
          await page.reload();
          await open(page, id);
          await verifyReload(before ? "draft" : "sent");
          break;
        }
        case "message selected": {
          await broadcast(page, home, id, note);
          const second = expected.get("chat-0") ?? emptyChat();
          second.sent.push(note);
          expected.set("chat-0", second);
          want.sent.push(note);
          await interrupt();
          break;
        }
        case "links": {
          const url = "https://example.invalid/" + note;
          await enter(page, url);
          want.sent.push(url);
          await click("Links");
          await page.getByText("example.invalid/" + note, { exact: true }).waitFor();
          await key("Escape");
          await interrupt();
          await click("Links");
          await page.getByText("example.invalid/" + note, { exact: true }).waitFor();
          await key("Escape");
          break;
        }
        case "side draft": {
          await open(page, "chat-7");
          await click("Side chat");
          const box = page.getByLabel("Message Side chat");
          await box.fill(note);
          await box.press("Escape");
          await open(page, id);
          await interrupt();
          await open(page, "chat-7");
          await click("Side chat");
          await settled(
            page,
            "side chat draft",
            () => box.inputValue(),
            (v) => v === note,
            note,
          );
          await key("Escape");
          await open(page, id);
          break;
        }
        case "terminal draft": {
          await click("Toggle terminal drawer");
          // Click back as soon as the drawer appears, even if it is still loading.
          await page.locator("[data-terminal-owner=drawer]:visible").first().waitFor();
          await editor(page).click();
          await page.keyboard.type(note);
          want.draft.push(note);
          await page
            .locator('[data-terminal-owner=drawer]:visible [aria-label="Terminal input"]')
            .first()
            .waitFor({ state: "attached" });
          if (!(await editor(page).evaluate((el) => el === document.activeElement)))
            throw new Error("the terminal took focus back while typing");
          await click("Toggle terminal drawer");
          await interrupt();
          break;
        }
        case "narrow":
        case "zoom":
          await resize(page, action === "zoom", note);
          want.draft.push(note);
          await interrupt();
          break;
        case "overview":
        case "change answer": {
          await send(" qa:ask");
          await button(page, "Send answer").waitFor();
          if (action === "overview") {
            await page.locator('[href="/overview"]').click();
            await click("Second");
            await button(page, "Second").waitFor({ state: "hidden" });
            await open(page, id);
          } else {
            await page
              .locator("button[data-question-option]:visible", { hasText: "Second" })
              .click();
            await button(page, "Change answer").click();
            await page.getByText("Something else", { exact: true }).click();
            const more = word();
            await page.getByLabel("Your own answer").fill(more);
            await click("Send new answer");
            await page.getByRole("dialog").waitFor({ state: "hidden" });
            want.sent.push("Changed answer\n" + more);
          }
          want.answers.push("Answered question\nSecond");
          await interrupt();
          break;
        }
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
            page,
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
            page,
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
              p,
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
              popup,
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
            page,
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
            page,
            "kept filter",
            () => field.inputValue(),
            (text) => text === "chat.ts",
            "chat.ts",
          );
          await field.press("Escape");
          await settled(
            page,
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
          // The previous move may have left the same chat partway up.
          const latest = page.getByRole("button", { name: /^Jump to latest/ });
          if (await latest.isVisible()) await latest.click();
          await scrollReady(page, scroller);
          await page.mouse.wheel(0, -500);
          await settled(
            page,
            "reading above",
            () => scroller.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight),
            (gap) => gap > 300,
            "over 300px up",
          );
          await key("ControlOrMeta+f");
          const find = page.locator('input[aria-label="Find in chat"]:visible');
          await find.fill("absent phrase");
          const position = () => readingPosition(scroller);
          const before = await position();
          if (!before.id || before.y === undefined || before.focus !== "Find in chat")
            throw new Error("no visible message with Find focused");
          await enter(peer, note);
          want.sent.push(note);
          await settled(
            peer,
            "new reply",
            () => peer.evaluate(screen),
            (v) =>
              v.messages.some((m) => m.text === note) &&
              v.messages.at(-1)?.role === "assistant" &&
              !v.working,
            note,
          );
          await settled(
            page,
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
            page,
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
            page,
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
            peer,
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
              p,
              "other window's draft",
              () => editor(p).innerText(),
              (v) => v.trim() === text,
              text,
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
        case "wake":
        case "snooze": {
          if (!peer) throw new Error("Missing second window");
          await open(peer, "chat-0");
          await open(page, "chat-0");
          await filter(peer, "Unread");
          await menu(page, id, "Mark unread");
          await results(peer, "Unread", [id]);
          if (action === "snooze" || action === "wake") {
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
            if (action === "wake") {
              await page.getByTestId("sidebar-snoozed-shelf-toggle").click();
              await menu(page, id, "Wake chat");
              await results(peer, "Unread", [id]);
            } else {
              if (detour === "background" || detour === "reload") {
                // Sleep advances wall time while browser timers stand still.
                await Promise.all(pages.map((p) => p.evaluate(setHidden, true)));
                await context.clock.setSystemTime(
                  // @effect-diagnostics-next-line globalDate:off - Read the simulated clock inside Chrome.
                  await page.evaluate(() => Date.now() + 3_601_000),
                );
                await Promise.all(pages.map((p) => p.evaluate(setHidden, false)));
              } else await context.clock.fastForward("01:00:01");
              await results(peer, "Unread", [id]);
              await row(page, id).locator('[aria-label="Dismiss Woke notification"]').waitFor();
            }
          } else if (detour === "reload") {
            await page.reload();
            await open(page, "chat-0");
            await results(peer, "Unread", [id]);
          }
          await front(peer, page);
          await open(peer, id);
          await results(peer, "Unread", [], id);
          await filter(peer, "All");
          // A newly read chat keeps its place while it is open or under the pointer.
          // Leave it before comparing this list with a freshly opened one.
          await open(peer, "chat-0");
          await peer.mouse.move(900, 300);
          await front(page, peer);
          await open(page, id);
          if (action === "unread") {
            // A reply in the visible window behind this one stays unread until focus returns.
            await filter(peer, "Unread");
            await send();
            await front(peer, page);
            // Start timing the Unread filter only once the model's reply exists.
            await settled(
              page,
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
          // Enter can be held while the picture compresses or uploads. On a
          // reload, delay the reply in one window and lose the write in the other.
          const drop = page === other;
          if (detour === "reload")
            await page.evaluate((drop) => {
              window.day.dropped = false;
              if (drop) window.day.dropDispatch = true;
              else window.day.reply = "slow";
            }, drop);
          await send();
          if (detour === "reload")
            await page.waitForFunction(
              (drop) => (drop ? window.day.dropped : window.day.reply === "normal"),
              drop,
            );
          await interrupt();
          // Reload can close the socket before even a dispatched write reaches
          // the server. Retry only a restored, unsent draft, including its file.
          if (detour === "reload") await verifyReload(drop ? "draft" : undefined);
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
          if (action === "follow") await addFollowUp();
          if (action === "lost") await page.waitForFunction(() => window.day.dropped);
          if (action === "slow") await page.waitForFunction(() => window.day.reply === "normal");
          await interrupt();
          if (detour === "reload" && action !== "lost" && action !== "slow") await verifyReload();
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
          if (detour === "reload") await verifyReload();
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
        case "undo model":
        case "model": {
          if (action === "change model") {
            const gate = "wait-for-stop-" + note;
            await send(" qa:hold " + gate);
            await button(page, "Stop generation").waitFor();
            // Stop before the agent has read this message and it can go along as
            // history with the next one. A running clock doesn't prove receipt.
            const holds = NodePath.join(home, "steers.holds");
            await settled(
              page,
              "fixture read prompt",
              async () =>
                NodeFS.existsSync(holds) &&
                NodeFS.readFileSync(holds, "utf8").split("\n").includes(gate),
              Boolean,
              true,
            );
          }
          await key("ControlOrMeta+Shift+m");
          await page
            .getByRole("option", { name: /QA Fast/ })
            .first()
            .click();
          await key("Escape");
          await button(page, "QA Fast, Effort: Medium").waitFor();
          if (action === "undo model") {
            await click("Undo");
            await button(page, "QA Balanced, Effort: Medium").waitFor();
            await interrupt();
            await button(page, "QA Balanced, Effort: Medium").waitFor();
            break;
          }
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
        case "late picture":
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
              page,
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
      logWait(action, start, step);
      const checks = performance.now();
      expected.set(id, want);
      stage = action + " settled";
      await checkWindows(home, pages, expected, ids);
      // A page restored during a send may leave the body active. The app
      // routes typing from there. Check the very first letter without clicking.
      if ((await page.evaluate(screen)).body && !want.draft.length) {
        await page.keyboard.type("q");
        await settled(
          page,
          "first letter after reload",
          () =>
            editor(page).evaluate(
              (el) => el === document.activeElement && el.textContent.trim() === "q",
            ),
          Boolean,
          true,
        );
        await key("Backspace");
      }
      await check(page, id, want);
      checkDeliveries(home, expected);
      logWait(action + " checks", checks, step);
    } catch (error) {
      logWait(stage + " failed", start, step);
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
    const revisit = performance.now();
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
    logWait("revisit earlier chats", revisit);
    const cycles = performance.now();
    await checkResources(first);
    logWait("panel and palette cycles", cycles);
  }
  checkDeliveries(home, expected);
  if (errors.length) throw new Error(errors.join("\n"));
}

export const playDay = (day: Day) =>
  inSandbox(
    (sandbox) => play(sandbox, day),
    day.steps.some((s) => s.action === "jump"),
    day.steps.some((s) => s.action === "other computer"),
  );

// A late image below the reader changes the distance from the bottom. Use the
// same message on screen, even if the list reused its rows in another order.
function readingPosition(scroller: Locator) {
  return scroller.evaluate((el) => {
    const view = el.getBoundingClientRect();
    const top = (node: Element) => node.getBoundingClientRect().top;
    const row = [...el.querySelectorAll<HTMLElement>("[data-message-id]")]
      .filter((node) => top(node) < view.bottom && node.getBoundingClientRect().bottom > view.top)
      .sort((a, b) => top(a) - top(b))[0];
    return {
      id: row?.dataset.messageId,
      y: row?.getBoundingClientRect().top,
      height: el.scrollHeight,
      gap: el.scrollHeight - el.clientHeight - el.scrollTop,
      held: window.day.pictureWaiting,
      loaded:
        !el.querySelector('[aria-label="Loading image"]') &&
        !!el.querySelector<HTMLImageElement>('img[alt="The new screen"]')?.naturalWidth,
      focus: document.activeElement?.ariaLabel,
    };
  });
}

// A virtual list can have a full scrollHeight while its first measurement is still
// positioning the last row. A wheel event then races the initial jump to the bottom.
async function scrollReady(page: Page, scroller: Locator) {
  await scroller.hover();
  await settled(
    page,
    "history ready for wheel",
    () => readingPosition(scroller),
    (p) => p.loaded && p.id !== undefined && Math.abs(p.gap) < 2,
    "last message and decoded picture at bottom",
  );
}

async function panel(
  page: Page,
  action: "late picture" | "scroll" | "files" | "changes" | "browser" | "terminal",
) {
  const click = (name: string) => button(page, name).click();
  if (action === "terminal") {
    await click("Toggle terminal drawer");
    await page.locator("[data-terminal-owner=drawer]:visible").first().waitFor();
    await click("Toggle terminal drawer");
    return;
  }
  if (action === "scroll" || action === "late picture") {
    const back = chatId(page);
    if (action === "late picture")
      await page.evaluate(() => {
        window.day.holdPicture = true;
      });
    await open(page, "big-chat");
    const scroller = page.locator(".messages-timeline-scroll:visible").first();
    if (action === "late picture") {
      await scroller.hover();
      await settled(
        page,
        "picture still waiting for dimensions",
        () => readingPosition(scroller),
        (p) => p.held && p.id !== undefined && Math.abs(p.gap) < 2,
        "placeholder at bottom",
      );
    } else await scrollReady(page, scroller);
    await page.mouse.wheel(0, -420);
    const position = () => readingPosition(scroller);
    const before = await settled(
      page,
      "could not scroll back",
      position,
      (p) => !!p.id && p.gap > 300,
      "message over 300px up",
    );
    await open(page, back);
    if (action === "late picture") await page.evaluate(() => window.day.releasePicture());
    await open(page, "big-chat");
    await settled(
      page,
      "lost scroll position",
      position,
      (p) => p.id === before.id && Math.abs(p.y! - before.y!) < 4 && p.loaded,
      before,
    );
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
    const address = page.locator('input[aria-label="Address"]:visible').first();
    const current = await address.inputValue();
    await address.fill("https://example.invalid/draft");
    await address.press("Escape");
    await settled(
      page,
      "cancel address edit",
      () => address.inputValue(),
      (v) => v === current,
      current,
    );
    await page
      .locator('[data-server-browser-surface="window-day-tab"] canvas[width]')
      .waitFor({ state: "attached" });
  }
  await click("Toggle right panel");
  if (action === "browser")
    await page.evaluate(() => Reflect.deleteProperty(window, "desktopBridge"));
}
