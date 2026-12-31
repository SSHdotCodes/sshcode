// @effect-diagnostics nodeBuiltinImport:off - Real controls and files in the temporary window-day projects.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { Page } from "playwright-core";
import { button, editor, menu, open, row } from "./controls.ts";
import type { Computer } from "./sandbox.ts";
import {
  latestReplyVisit,
  onMac,
  readDelivered,
  savedSchedules,
  screen,
  settled,
  textEnd,
} from "./observe.ts";
import { front } from "./paired.ts";

const text = (page: Page, value: string) =>
  page.getByText(value, { exact: true }).filter({ visible: true }).last();

async function setting(page: Page, query: string, name: string) {
  await button(page, "Settings").click();
  await page.getByLabel("Search settings").fill(query);
  await page
    .locator('[data-slot="sidebar-menu-button"]:visible', { has: text(page, name) })
    .first()
    .click();
}

export async function preferences(page: Page, note: string) {
  const task = page.getByRole("dialog").locator("textarea");
  await setting(page, "Scheduled tasks", "Scheduled tasks");
  await button(page, "New task").click();
  await task.fill(note);
  await task.press("Escape");
  await task.waitFor({ state: "hidden" });
  await page.keyboard.press("Escape");
  await setting(page, "timestamp", "Time format");
  const clock = page.getByLabel("Timestamp format");
  await clock.click();
  await page.getByRole("option", { name: "24-hour", exact: true }).click();
  await clock.filter({ hasText: "24-hour" }).waitFor();
  await page.keyboard.press("Escape");
  await setting(page, "Scheduled tasks", "Scheduled tasks");
  await button(page, "New task").click();
  await settled(
    page,
    "unsaved task after leaving settings",
    () => task.inputValue(),
    (v) => v === note,
    note,
  );
  await button(page, "Cancel").click();
  await task.waitFor({ state: "hidden" });
  await page.keyboard.press("Escape");
  await setting(page, "timestamp", "Time format");
  await clock.filter({ hasText: "24-hour" }).click();
  await page.getByRole("option", { name: "System default", exact: true }).click();
  await page.keyboard.press("Escape");
}

export async function repeatMessage(page: Page, home: string, id: string, note: string) {
  await button(page, "Add menu").click();
  await page.getByRole("menuitem", { name: /Schedule message/ }).click();
  const time = (await page.getByLabel("Send on").inputValue()).slice(11, 16);
  await button(page, "Repeat this message…").click();
  const dialog = page.getByRole("dialog", { name: "New task" });
  await dialog.waitFor();
  const prompt = await dialog.locator("textarea").inputValue();
  const at = await dialog.locator('input[type="time"]').inputValue();
  if (prompt !== note || at !== time) throw new Error("Repeat changed the prompt or time");
  await button(page, "Create task").click();
  await dialog.waitFor({ state: "hidden" });
  const rows = savedSchedules(home, id);
  if (rows.length !== 1 || rows[0]?.prompt !== note || !rows[0].next_run_at)
    throw new Error("Expected one repeated message in the original chat");
  await page.keyboard.press("Escape");
}

// Keep the pointer on a card while the last working chat finishes. Check the
// hit target as well as the rectangle. A different card can occupy the old spot.
export async function board(
  page: Page,
  home: string,
  id: string,
  send: (suffix: string) => Promise<void>,
) {
  const boxes = page.getByLabel("Show chats as boxes");
  await setting(page, "timestamp", "Time format");
  await boxes.click();
  await page.keyboard.press("Escape");
  await open(page, id);
  const gate = NodePath.join(home, "finish");
  await send(" qa:hold " + gate);
  await button(page, "Stop generation").waitFor();
  await page.locator('[href="/board"]').click();
  await page.getByText(/^1 working/).waitFor();
  const card = page.locator("section:has(h2:text('Recent')) li button:visible").first();
  await card.hover();
  const target = () =>
    card.evaluate((el) => {
      const { x, y, width, height } = el.getBoundingClientRect();
      const hit = document.elementFromPoint(x + width / 2, y + height / 2);
      return { title: el.ariaLabel, x, y, hover: el.matches(":hover") && el.contains(hit) };
    });
  const before = await target();
  if (!before.hover) throw new Error("missed Board card");
  NodeFS.writeFileSync(gate, "");
  await page.getByText(/^0 working/).waitFor();
  const after = await target();
  if (
    !after.hover ||
    before.title !== after.title ||
    Math.abs(before.x - after.x) > 1 ||
    Math.abs(before.y - after.y) > 1
  )
    throw new Error("Board moved under the pointer " + JSON.stringify({ before, after }));
  await page.mouse.move(100, 100);
  await page.locator("section:has(h2:text('Working'))").waitFor({ state: "hidden" });
  await setting(page, "timestamp", "Time format");
  await boxes.click();
  await page.keyboard.press("Escape");
  await open(page, id);
}

export async function review(page: Page, note: string) {
  await page.locator('[aria-label="Pull requests"]:visible').first().click();
  await page
    .getByText(/^Adjust the window layout /)
    .first()
    .click();
  await text(page, "Code").click();
  await button(page, "Collapse diff").click();
  await button(page, "Expand diff").click();
  const comment = page.getByLabel("Comment on this pull request", { exact: true });
  await button(page, "Comment on pull request").click();
  await comment.fill(note);
  await button(page, "Close composer").click();
  await text(page, "Summary").click();
  await text(page, "Code").click();
  await button(page, "Comment on pull request").click();
  await settled(
    page,
    "pull request comment after changing tabs",
    () => comment.inputValue(),
    (v) => v === note,
    note,
  );
  await button(page, "Close composer").click();
}

export async function saveFile(page: Page, home: string, chat: number, note: string) {
  const file = NodePath.join(home, "projects", "project-" + (chat % 2), "src/chat.ts");
  const start = NodeFS.readFileSync(file, "utf8");
  await button(page, "Toggle right panel").click();
  await page.locator("[data-right-panel-surface-content]:visible").first().waitFor();
  await text(page, "Files").click();
  await page.locator('input[name="project-files-search"]:visible').fill("chat.ts");
  await page.locator('[data-item-path="src/chat.ts"]:visible').first().click();
  const code = page.locator('[contenteditable=true][aria-label="src/chat.ts"]:visible');
  const save = async (line: string, other: string, expected: string) => {
    await code.focus();
    await page.keyboard.press((await onMac(page)) ? "Meta+ArrowUp" : "Control+Home");
    await page.keyboard.insertText(line);
    // The agent appends at the other end while our first line is still dirty.
    if (other) NodeFS.appendFileSync(file, other);
    await page.keyboard.press("ControlOrMeta+s");
    await settled(
      page,
      "file on disk",
      async () => NodeFS.readFileSync(file, "utf8"),
      (v) => v === expected,
      expected,
    );
    await settled(
      page,
      "file in editor",
      () => code.innerText(),
      (v) => v.trim() === expected.trim(),
      expected,
    );
  };
  const own = "// " + note + "\n";
  await save(own, "", own + start);
  await save("// revised\n", "// agent\n", "// revised\n" + own + start + "// agent\n");
  await button(page, "Toggle right panel").click();
}

export async function broadcast(page: Page, home: string, id: string, note: string) {
  for (const target of [id, "chat-0"])
    await row(page, target).click({ modifiers: ["ControlOrMeta"] });
  await menu(page, id, "Message (2)");
  await page.getByRole("dialog").locator("textarea").fill(note);
  await button(page, "Send to 2").click();
  await text(page, "Sent to 2").waitFor();
  await page.keyboard.press("Escape");
  await open(page, "chat-0");
  await settled(
    page,
    "reply to selected chat",
    () => page.evaluate(screen),
    (v) =>
      v.messages.some((m) => m.text === note) &&
      !v.working &&
      v.messages.at(-1)?.role === "assistant",
    note,
  );
  // Leaving as soon as the answer paints can cancel the visit before it is
  // recorded, correctly leaving an unread reply in both windows.
  await settled(
    page,
    "selected chat read receipt",
    async () => latestReplyVisit(home, "chat-0"),
    (v) =>
      typeof v?.completed_at === "string" &&
      typeof v.visited_at === "string" &&
      v.visited_at >= v.completed_at,
    "visit through the completed reply",
  );
  await open(page, id);
}

export async function popOut(page: Page, id: string, note: string, extra: string) {
  const [popup] = await Promise.all([
    page.waitForEvent("popup"),
    menu(page, id, "Open in new window"),
  ]);
  try {
    // Chrome may report the popup while its initial blank document is still
    // being replaced. Set focus in the document that owns the editor.
    await editor(popup).waitFor();
    await front(popup, page);
    await editor(popup).focus();
    await popup.keyboard.insertText(note);
    await settled(
      page,
      "pop-out draft",
      () => editor(page).innerText(),
      (v) => v.trim() === note,
      note,
    );
    await front(page, popup);
    await editor(page).focus();
    await page.keyboard.press(await textEnd(page));
    await page.keyboard.insertText(extra);
    await settled(
      popup,
      "parent edit",
      () => editor(popup).innerText(),
      (v) => v.trim() === note + extra,
      note + extra,
    );
  } finally {
    await popup.close();
  }
}

export async function resize(page: Page, zoom: boolean, note: string) {
  const original = page.viewportSize()!;
  const session = await page.context().newCDPSession(page);
  try {
    // At 200% the same pixels cover half the CSS viewport in each direction.
    if (zoom)
      await session.send("Emulation.setDeviceMetricsOverride", {
        width: Math.floor(original.width / 2),
        height: Math.floor(original.height / 2),
        deviceScaleFactor: 2,
        mobile: false,
      });
    else await page.setViewportSize({ width: 460, height: 750 });
    const box = editor(page);
    await box.focus();
    await page.keyboard.type(note);
    await settled(
      page,
      "composer fits",
      () =>
        box.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return {
            visible: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight,
            focused: el === document.activeElement,
            text: el.textContent.trim(),
            overflow: document.documentElement.scrollWidth > innerWidth,
          };
        }),
      (v) => v.visible && v.focused && v.text === note && !v.overflow,
      note,
    );
  } finally {
    if (zoom) await session.send("Emulation.clearDeviceMetricsOverride");
    await session.detach();
    await page.setViewportSize(original);
  }
}

// Both computers have a chat with this id. A message meant for one must
// never land on the other, including when the selected computer reconnects.
export async function otherComputer(page: Page, remote: Computer, id: string, note: string) {
  const primaryId = new URL(page.url()).pathname.split("/").at(-2)!;
  const connected = () =>
    page.waitForEvent("websocket", (ws) => new URL(ws.url()).host === new URL(remote.origin).host);
  await setting(page, "Connections", "Connections");
  await button(page, "Add computer").click();
  const dialog = page.getByRole("dialog", { name: "Add computer" });
  await dialog.getByPlaceholder("PAIRCODE").fill(remote.signIn);
  const [socket] = await Promise.all([
    connected(),
    dialog.getByRole("button", { name: "Add computer" }).click(),
  ]);
  await dialog.waitFor({ state: "hidden" });
  await page.keyboard.press("Escape");
  const secondary = page
    .locator(
      `[data-thread-item$=":${id}"]:not([data-thread-item^="${primaryId}:"]) [data-sidebar-thread-row]:visible`,
    )
    .first();
  await secondary.click();
  await page.waitForURL(
    (url) => url.pathname.endsWith("/" + id) && !url.pathname.includes(primaryId),
  );
  // The URL changes before React reveals the new pane. The title and thread
  // id alone cannot distinguish these two seeded chats.
  await secondary.and(page.locator("[aria-current]")).waitFor();
  await open(page, id);
  await button(page, "QA Balanced, Effort: Medium").waitFor();
  await editor(page).focus();
  await page.keyboard.insertText(note);
  await settled(
    page,
    "draft before disconnect",
    () => editor(page).innerText(),
    (v) => v.trim() === note,
    note,
  );
  await Promise.all([socket.waitForEvent("close"), remote.stop()]);
  await settled(
    page,
    "offline computer draft",
    () => editor(page).innerText(),
    (s) => s.trim() === note,
    note,
  );
  await Promise.all([connected(), remote.restart()]);
  await button(page, "Submit message").click();
  await settled(
    page,
    "delivery on the other computer",
    async () => {
      const { delivered, busy } = readDelivered(remote.home);
      const view = await page.evaluate(screen);
      return {
        delivered,
        busy,
        shown: view.messages.some((m) => m.text === note),
        draft: view.draft,
      };
    },
    (v) =>
      v.shown &&
      !v.draft &&
      !v.busy.length &&
      v.delivered[id]?.length === 1 &&
      v.delivered[id]?.[0] === note,
    note,
  );
  await page
    .locator(`[data-thread-item="${primaryId}:${id}"] [data-sidebar-thread-row]:visible`)
    .first()
    .click();
  await page.waitForURL((url) => url.pathname.includes(primaryId));
  await setting(page, "Connections", "Connections");
  await page
    .locator(
      'button[aria-label^="More actions for "]:not([aria-label="More actions for this computer"]):visible',
    )
    .click();
  await page.getByRole("menuitem", { name: /^Remove from this device/ }).click();
  const confirm = page.getByRole("alertdialog");
  await confirm.getByRole("button", { name: "Remove", exact: true }).click();
  await confirm.waitFor({ state: "hidden" });
  await page.keyboard.press("Escape");
  await open(page, id);
}

// Reloading can interrupt the write *or* just the acknowledgement. Check the UI
// against the server before retrying a restored draft. If there is newer text,
// leave both pieces unsent instead of submitting them as one message.
export async function checkReloadedSend(
  page: Page,
  home: string,
  id: string,
  note: string,
  expected?: "sent" | "draft",
  follow = "",
) {
  const restored = follow ? note + "\n\n" + follow : note;
  const state = await settled(
    page,
    "one copy after reload",
    async () => {
      const view = await page.evaluate(screen);
      const { delivered, busy } = readDelivered(home);
      return {
        idle: !view.working && !view.busy && !busy.length,
        draft: view.draft,
        shown: view.messages.filter((m) => m.role === "user" && m.text === note).length,
        received: delivered[id] ?? [],
      };
    },
    ({ idle, draft, shown, received }) =>
      idle &&
      ((expected !== "sent" &&
        // innerText adds extra newlines around an empty paragraph.
        draft?.replace(/\n{2,}/g, "\n\n") === restored &&
        shown === 0 &&
        received.length === 0) ||
        (expected !== "draft" &&
          draft === follow &&
          shown === 1 &&
          received.length === 1 &&
          received[0] === note)),
    expected ?? "one sent message or one unsent draft",
  );
  if (state.received.length === 0) {
    if (follow) return state.draft;
    await editor(page).press("Enter");
  }
  return null;
}

export async function notification(
  page: Page,
  home: string,
  id: string,
  send: (suffix: string) => Promise<void>,
) {
  const toggle = async () => {
    await setting(page, "In-app notifications", "In-app notifications");
    await page.getByLabel("In-app notifications", { exact: true }).click();
    await page.keyboard.press("Escape");
    await open(page, id);
  };
  await toggle();
  const gate = NodePath.join(home, "notice");
  await send(" qa:approval qa:hold " + gate);
  await button(page, "Stop generation").waitFor();
  await open(page, "chat-0");
  NodeFS.writeFileSync(gate, "");
  await button(page, "Open chat").click();
  await page.waitForURL((url) => url.pathname.endsWith("/" + id));
  await button(page, "Approve").click();
  await button(page, "Approve").waitFor({ state: "hidden" });
  await toggle();
}

export async function sidebarReply(
  page: Page,
  home: string,
  id: string,
  send: (suffix: string) => Promise<void>,
) {
  const gate = NodePath.join(home, "reply");
  await send(" qa:hold " + gate);
  await button(page, "Stop generation").waitFor();
  await open(page, "chat-0");
  const target = row(page, "chat-6");
  await target.hover();
  const position = async () => ({
    row: await target.evaluate((el) =>
      el.matches(":hover") ? el.getBoundingClientRect().top : null,
    ),
    box: await editor(page).evaluate((el) => el.getBoundingClientRect().bottom),
  });
  const before = await position();
  if (before.row === null) throw new Error("missed sidebar chat");
  NodeFS.writeFileSync(gate, "");
  await settled(
    page,
    "background reply",
    () => page.evaluate(screen),
    (v) => v.rows.some((r) => r.id === id && r.unread),
    id,
  );
  const after = await position();
  if (
    after.row === null ||
    Math.abs(before.row - after.row) > 1 ||
    Math.abs(before.box - after.box) > 1
  )
    throw new Error(
      "background reply moved the sidebar or composer " + JSON.stringify({ before, after }),
    );
  await open(page, id);
}
