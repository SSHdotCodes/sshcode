// @effect-diagnostics nodeBuiltinImport:off - Only a built renderer can run the Chrome smoke test.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";
import { button, editor } from "./controls.ts";
import { makeDay, open as openChat, playDay } from "./day.ts";
import { installFaults } from "./faults.ts";
import { watch } from "./observe.ts";
import { build, inSandbox } from "./sandbox.ts";

// Like the benchmark, this uses an existing production build. Do not start a dev server
// or turn a source-only unit run into a multi-minute production build.
const windowTest = it.runIf(
  process.env.WINDOW_BUILD || NodeFS.existsSync(NodePath.join(build, "index.html")),
);
windowTest(
  "keeps the first words typed on a sidebar switch through a reload (window seed 71)",
  async () => {
    await playDay(makeDay(71, 1));
  },
  30000,
);

windowTest(
  "keeps the other window's next draft when Send races its save (window seed 9790100)",
  async () => {
    await playDay({
      paired: true,
      steps: [{ action: "together", chat: 2, window: 1, detour: "switch" }],
    });
  },
  60000,
);

windowTest(
  "scrolls the diff when a trackpad gesture drifts sideways over code",
  async () => {
    await inSandbox(async ({ context, signIn }) => {
      const page = await context.newPage();
      await page.setViewportSize({ width: 1200, height: 760 });
      await page.goto(signIn);
      await openChat(page, "chat-0");
      await page
        .getByRole("button", { name: /QA Balanced,/ })
        .first()
        .waitFor();
      await page.locator('button[aria-label="Toggle right panel"]:visible').first().click();
      await page.getByText("Diff", { exact: true }).filter({ visible: true }).first().click();
      const diff = page.locator(".diff-render-surface:visible");
      await diff.locator("[data-code] [data-line]").nth(8).hover();
      const before = await diff.evaluate((node) => node.scrollTop);
      await page.mouse.wheel(1, 100);
      await page.waitForFunction((top) => {
        const node = document.querySelector(".diff-render-surface");
        return node && node.scrollTop > top && window.scrollX === 0;
      }, before);
    });
  },
  30000,
);

windowTest(
  "opens the palette over a picture and returns to the picture on Escape",
  async () => {
    await inSandbox(async ({ context, signIn }) => {
      const page = await context.newPage();
      await page.goto(signIn);
      await openChat(page, "big-chat");
      await page.getByAltText("The new screen").last().click();
      const picture = page.getByRole("dialog", { name: "Expanded image preview" });
      await picture.waitFor();
      await page.keyboard.press("ControlOrMeta+k");
      const field = page.locator("[data-command-palette] input[role=combobox]");
      await field.waitFor();
      // A focused input can still be behind the picture, taking keys out of sight.
      await field.click({ trial: true });
      await page.keyboard.press("Escape");
      await field.waitFor({ state: "detached" });
      await picture.waitFor();
    });
  },
  30000,
);

windowTest(
  "reorders two queued messages when the second is still saving (window seed 6122622)",
  async () => {
    await playDay({
      paired: true,
      steps: [{ action: "steer", chat: 3, detour: "switch", window: 2 }],
    });
  },
  60000,
);

windowTest(
  "receives a frame from the fixture's browser tab without reconnecting (window seed 6124801)",
  async () => {
    await playDay({
      paired: false,
      steps: [{ action: "browser", chat: 2, detour: "reload" }],
    });
  },
  60000,
);

windowTest(
  "keeps yesterday's timestamp out of the answer to a question (window seed 6124825)",
  async () => {
    await playDay({
      paired: false,
      steps: [
        { action: "sleep", chat: 2, detour: "background" },
        { action: "ask", chat: 1, detour: "background" },
      ],
    });
  },
  60000,
);

windowTest(
  "wakes a snoozed chat in both windows and keeps a split on reload after a third shell exits",
  async () => {
    await playDay({
      paired: true,
      steps: [
        { action: "snooze", chat: 1, detour: "background", window: 1 },
        { action: "split", chat: 2, detour: "reload", window: 2 },
      ],
    });
  },
  60000,
);

windowTest(
  "delivers the picture once when reload cuts the write or its reply (window seed 9904108)",
  async () => {
    await playDay({
      paired: true,
      steps: [
        { action: "attach", chat: 2, detour: "reload", window: 2 },
        { action: "attach", chat: 3, detour: "reload", window: 1 },
      ],
    });
  },
  60000,
);

windowTest(
  "keeps the picture with the edited message after a reorder and a reload",
  async () => {
    await playDay({
      paired: true,
      steps: [{ action: "queue picture", chat: 3, detour: "reload", window: 2 }],
    });
  },
  60000,
);

windowTest(
  "a late RPC write during a simulated disconnect behaves like Chrome with preview routing (window seed 714003)",
  async () => {
    await inSandbox(async ({ context, signIn }) => {
      await context.routeWebSocket("**/test-socket", () => {});
      await context.addInitScript(installFaults);
      const page = await context.newPage();
      const errors: string[] = [];
      const ordinarySendErrors: string[] = [];
      watch(page, errors, () => "sshcode open");
      watch(page, ordinarySendErrors, () => "send");
      await page.route("**/test-page", (route) =>
        route.fulfill({ contentType: "text/html", body: "<title>Offline test</title>" }),
      );
      await page.goto(new URL("/test-page", signIn).href);
      const closingWrite = page.waitForEvent("console", (message) =>
        message.text().includes("CLOSING or CLOSED"),
      );
      await page.evaluate(async () => {
        const socket = new WebSocket("ws://" + location.host + "/test-socket");
        await new Promise<void>((resolve, reject) => {
          socket.addEventListener("open", () => resolve());
          socket.addEventListener("error", () => reject(new Error("Did not connect")));
        });
        window.day.disconnect();
        // Native WebSocket logs the closing write but does not throw into its caller.
        socket.send("late request");
      });
      await closingWrite;
      expect(errors).toEqual([]);
      expect(ordinarySendErrors).toEqual(["WebSocket is already in CLOSING or CLOSED state."]);
    });
  },
  30000,
);

windowTest(
  "sshcode open shows the newest chat in the folder and returns to the draft by chat and computer ID",
  async () => {
    await playDay({
      paired: true,
      steps: [{ action: "sshcode open", chat: 2, detour: "reload", window: 1 }],
    });
  },
  60000,
);

windowTest(
  "a reply in the other window stays unread until focus returns (window seed 714032)",
  async () => {
    await playDay({
      paired: true,
      steps: [{ action: "unread", chat: 3, detour: "stay", window: 1 }],
    });
  },
  60000,
);

windowTest(
  "answers a numbered choice in the other window (window seed 1300000)",
  async () => {
    await playDay({
      paired: true,
      steps: [{ action: "ask", chat: 3, detour: "background", window: 1 }],
    });
  },
  60000,
);

windowTest(
  "retries a scheduled message after losing the reply and reloading (window seed 1320023)",
  async () => {
    await playDay({
      paired: true,
      steps: [{ action: "schedule", chat: 1, detour: "reload", window: 2 }],
    });
  },
  60000,
);

windowTest(
  "keeps the same message in place as a picture below it gets its real size (window seed 9902101)",
  async () => {
    await playDay({
      paired: false,
      steps: [{ action: "late picture", chat: 3, detour: "stay", window: 1 }],
    });
  },
  60000,
);

windowTest(
  "restores the unsent words when reload interrupts the write and delivers once on retry",
  async () => {
    await playDay({
      paired: true,
      steps: [{ action: "interrupted send", chat: 2, detour: "reload", window: 1 }],
    });
  },
  60000,
);

windowTest(
  "keeps the message out of the box when reload loses only the acknowledgement",
  async () => {
    await playDay({
      paired: true,
      steps: [{ action: "interrupted send", chat: 2, detour: "stay", window: 2 }],
    });
  },
  60000,
);

windowTest(
  "keeps both halves of a word in the message box as the terminal loads (window seed 9950123)",
  async () => {
    await inSandbox(async ({ context, signIn }) => {
      const page = await context.newPage();
      const chunk = Promise.withResolvers<void>();
      await page.route("**/assets/ThreadTerminalDrawer-*.js", async (route) => {
        await chunk.promise;
        return route.fallback();
      });
      try {
        await page.goto(signIn);
        await page.waitForURL((url) => url.pathname !== "/pair");
        await openChat(page, "chat-3");
        await button(page, "Toggle terminal drawer").click();
        await page.getByLabel("Loading terminal").waitFor();
        await editor(page).click();
        await page.keyboard.type("w");
        chunk.resolve();
        await page
          .locator('[data-terminal-owner=drawer]:visible [aria-label="Terminal input"]')
          .first()
          .waitFor({ state: "attached" });
        await page.keyboard.type("d1x");
        expect(await editor(page).innerText()).toBe("wd1x");
      } finally {
        chunk.resolve();
      }
    });
  },
  60000,
);

for (const detour of ["switch", "background"] as const) {
  const outcome = detour === "switch" ? "the write" : "the acknowledgement";
  windowTest(
    `keeps the follow-up in two windows when a reload interrupts ${outcome} (window seed 9950303)`,
    async () => {
      await playDay({
        paired: true,
        steps: [{ action: "interrupted send", chat: 4, detour, window: 1 }],
      });
    },
    60000,
  );
}
