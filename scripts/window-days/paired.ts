/// <reference lib="dom" />
import type { Page } from "playwright-core";
import {
  contents,
  emptyChat,
  onMac,
  readSidebar,
  same,
  screen,
  settled,
  type Chat,
} from "./observe.ts";

export async function front(page: Page, peer: Page | null) {
  if (peer) await peer.evaluate(() => window.day.focus(false));
  await page.bringToFront();
  await page.evaluate(() => window.day.focus(true));
}

type Filter = "All" | "Unread" | "Needs you";
export async function filter(page: Page, label: Filter) {
  await page
    .getByRole("group", { name: "Filter chats" })
    .getByRole("button", { name: new RegExp("^" + label) })
    .click();
}

export async function results(page: Page, label: Filter, matches: string[], retained?: string) {
  const expected = {
    filter: label,
    count: label + (matches.length || ""),
    rows: retained ? [...matches, retained].sort() : matches.slice().sort(),
  };
  await settled(
    page,
    "filtered chats",
    async () => {
      const { filter, counts, rows } = await page.evaluate(screen);
      return {
        filter,
        count: counts.find((text) => text.startsWith(label)),
        rows: rows.map((row) => row.id).sort(),
      };
    },
    (seen) => same(seen, expected),
    expected,
  );
}

// Compare before bringing either window forward or opening a fresh one. Opening a
// chat can itself fix a stale read receipt, title or draft. Order can legitimately
// differ when the pointer or the open chat holds a row in place.
export async function checkWindows(
  home: string,
  pages: Page[],
  chats: Map<string, Chat>,
  ids: Set<string>,
) {
  const rows = [...ids].sort();
  // Every action leaves its cards answered and replies read. One settled chat
  // comes from the seed, and settling chat-6 puts a second one beside it.
  const counts = ["All", "Unread", "Needs you", ids.has("chat-6") ? "Settled1" : "Settled2"];
  await settled(
    pages[0]!,
    "open windows after the action",
    async () => {
      const views = await Promise.all(pages.map((p) => p.evaluate(screen)));
      const faults = [];
      // The first window can hide a deleted row before the server commits.
      // Both windows and the server must settle on the day's list together.
      const server = readSidebar(home);
      const saved = [...server.keys()].sort();
      if (!same(saved, rows)) faults.push({ server: saved });
      for (const v of views) {
        const messageIds = v.messages.flatMap((m) => (m.id ? [m.id] : []));
        if (new Set(messageIds).size !== messageIds.length)
          faults.push({ chat: v.chat, repeatedMessage: messageIds });
        const present = v.rows.map((row) => row.id).sort();
        if (!same(present, rows) || v.filter !== "All" || !same(v.counts, counts))
          faults.push({ present, filter: v.filter, counts: v.counts });
        for (const row of v.rows) {
          const title = server.get(row.id);
          if (title === undefined || !row.name?.startsWith(title))
            faults.push({ id: row.id, shown: row.name, title });
        }
        const expected = chats.get(v.chat) ?? emptyChat();
        const seen = contents(v);
        if (!same(seen, { ...expected, draft: expected.draft.join("") }))
          faults.push({ chat: v.chat, seen, expected });
        if (v.error) faults.push(v.error);
        if (v.working || v.busy) faults.push({ chat: v.chat, working: v.working, busy: v.busy });
      }
      // An open row omits its draft dot because the draft itself is on screen.
      const sides = views.map((v) =>
        v.rows
          .map((row) => (row.id === v.chat ? { ...row, draft: !!v.draft } : row))
          .sort((a, b) => a.id.localeCompare(b.id)),
      );
      const [first, second] = sides;
      if (first && second)
        for (const [index, row] of first.entries()) {
          if (!same(row, second[index])) faults.push({ row, other: second[index] });
        }
      return faults;
    },
    (faults) => faults.length === 0,
    { rows, counts },
  );
}

export async function changeSettings(page: Page, peer: Page, reload: boolean) {
  const control = (p: Page) => p.getByLabel("Timestamp format");
  await Promise.all(
    [page, peer].map(async (p) => {
      await p.getByRole("button", { name: "Settings", exact: true }).first().click();
      await p
        .locator('[data-slot="sidebar-menu-button"]:visible', {
          has: p.getByText("Chats", { exact: true }),
        })
        .first()
        .click();
      await control(p).waitFor();
    }),
  );
  await control(page).click();
  await page.getByRole("option", { name: "24-hour", exact: true }).click();
  await control(peer).filter({ hasText: "24-hour" }).waitFor();
  if (reload) {
    await page.reload();
    await control(page).filter({ hasText: "24-hour" }).waitFor();
  }
  await front(peer, page);
  await control(peer).click();
  await peer.getByRole("option", { name: "System default", exact: true }).click();
  await control(page).filter({ hasText: "System default" }).waitFor();
  await Promise.all([page, peer].map((p) => p.keyboard.press("Escape")));
  await front(page, peer);
}

export async function splitTerminal(page: Page, peer: Page, reload: boolean) {
  const toggle = (p: Page) =>
    p
      .getByRole("button", { name: "Toggle terminal drawer", exact: true })
      .filter({ visible: true })
      .first();
  const input = (p: Page) =>
    p.locator('[data-terminal-owner=drawer]:visible [aria-label="Terminal input"]');
  // Read the actual canvas selection using the terminal's Copy handler. The command
  // itself never contains the complete marker, so an input echo cannot pass.
  const read = async (p: Page, index = 0) => {
    const box = input(p).nth(index);
    await box.focus();
    await p.keyboard.press((await onMac(p)) ? "Meta+a" : "Control+Shift+a");
    return box.evaluate((el) => {
      const clipboardData = new DataTransfer();
      el.dispatchEvent(
        new ClipboardEvent("copy", { clipboardData, bubbles: true, cancelable: true }),
      );
      return clipboardData.getData("text/plain");
    });
  };
  for (const p of [page, peer]) {
    await toggle(p).click();
    await input(p).first().waitFor({ state: "attached" });
  }
  await input(page).first().focus();
  await page.keyboard.type("printf 'wind%s\\n' ow23");
  await page.keyboard.press("Enter");
  await settled(
    peer,
    "shared shell",
    () => read(peer),
    (s) => s.split("window23").length === 2,
    "one window23",
  );
  const split = page.getByRole("button", { name: /^Split Terminal Horizontally/ }).first();
  await split.click();
  await input(page).nth(1).waitFor({ state: "attached" });
  await input(page).nth(1).focus();
  await page.keyboard.type("printf 'pane%s\\n' two");
  await page.keyboard.press("Enter");
  await settled(
    page,
    "second pane",
    () => read(page, 1),
    (s) => s.split("panetwo").length === 2,
    "one panetwo",
  );
  if (reload) {
    // Closing a third shell also sends a session list to the window behind us.
    // Neither update should turn the two surviving panes into separate tabs.
    await split.click();
    const third = peer.getByRole("button", { name: "Terminal 3", exact: true });
    await third.waitFor();
    await input(page).nth(2).focus();
    await page.keyboard.type("exit");
    await page.keyboard.press("Enter");
    await input(page).nth(2).waitFor({ state: "detached" });
    await third.waitFor({ state: "hidden" });
    await page.reload();
    await input(page).nth(1).waitFor({ state: "attached" });
  }
  await settled(
    page,
    "split shell",
    async () => [await read(page), await read(page, 1)],
    ([left, right]) =>
      left?.split("window23").length === 2 &&
      right?.split("panetwo").length === 2 &&
      !left.includes("panetwo") &&
      !right.includes("window23"),
    "one marker in each pane",
  );
  for (const p of [peer, page]) await toggle(p).click();
}
