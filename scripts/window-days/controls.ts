/// <reference lib="dom" />
import type { Page } from "playwright-core";

export const row = (page: Page, id: string) =>
  page.locator(`[data-thread-item$=":${id}"] [data-sidebar-thread-row]:visible`).first();
export const editor = (page: Page) =>
  page.locator('.composer-tiptap[contenteditable="true"]:visible').first();
export const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true }).filter({ visible: true }).first();
export const chatId = (page: Page) =>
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
export async function enter(page: Page, text: string, key = "Enter") {
  await editor(page).focus();
  await page.keyboard.insertText(text);
  await page.keyboard.press(key);
}
export async function menu(page: Page, id: string, name: string) {
  await row(page, id).click({ button: "right" });
  await page.getByRole("menuitem", { name, exact: true }).click();
}
