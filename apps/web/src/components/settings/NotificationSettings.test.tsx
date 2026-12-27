// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { NotificationSettings } from "./NotificationSettings";

const h = vi.hoisted(() => ({ desktop: true, saved: vi.fn(), shown: [] as string[] }));
vi.mock("../../env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../env")>()),
  get isElectron() {
    return h.desktop;
  },
}));
vi.mock("./useScopedSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./useScopedSettings")>()),
  useScopedSettings: (pick: (settings: object) => unknown) =>
    pick({ notificationMode: "off", notificationSoundEvents: "needs-you" }),
  useUpdateScopedSettings: () => h.saved,
}));

class FakeNotification {
  static permission = "granted";
  static requestPermission = async () => "granted";
  constructor(title: string) {
    h.shown.push(title);
  }
}

let root: Root;
beforeEach(() => {
  h.desktop = true;
  h.saved.mockReset();
  h.shown.length = 0;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("Notification", FakeNotification);
  vi.stubGlobal("isSecureContext", true);
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const choose = async (name: string) => {
  await act(async () => root.render(<NotificationSettings />));
  const trigger = document.querySelector<HTMLElement>('[aria-label="Chat notifications"]')!;
  await act(async () => trigger.click());
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (node) => node.textContent === name,
  )!;
  await act(async () => option.click());
};

it("shows a first alert at once in the desktop app, so macOS asks while you are there", async () => {
  await choose("Notifications only");
  expect(h.saved).toHaveBeenCalledWith({ notificationMode: "notifications" });
  expect(h.shown).toEqual(["Notifications are on"]);
});

it("shows none in a browser, which asked already", async () => {
  h.desktop = false;
  await choose("Notifications only");
  expect(h.saved).toHaveBeenCalledWith({ notificationMode: "notifications" });
  expect(h.shown).toEqual([]);
});
