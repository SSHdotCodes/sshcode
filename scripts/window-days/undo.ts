/// <reference lib="dom" />
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { Page } from "playwright-core";
import {
  CommandId,
  ORCHESTRATION_V2_WS_METHODS as V2,
  ThreadId,
} from "../../packages/contracts/src/index.ts";
import { menu, row } from "./controls.ts";
import type { Phone } from "./phone.ts";

export function makeUndoDay(seed: number) {
  const index = Math.abs(seed) % 6;
  return {
    seed,
    action: index % 2 === 0 ? "undo archive" : "undo settle",
    older: index >= 2,
    earlyRestore: index >= 4,
  } as const;
}

/** An Undo belongs to the first action, even when the row looks the same again. */
export async function playUndo(day: ReturnType<typeof makeUndoDay>, page: Page, phone: Phone) {
  const { seed, older, earlyRestore } = day;
  const archive = day.action === "undo archive";
  const threadId = ThreadId.make("chat-6");
  const command = (step: string) => ({ threadId, commandId: CommandId.make(step + seed) });
  const restore = (step: string) =>
    Effect.runPromise(
      phone.dispatch(
        archive
          ? { type: "thread.unarchive", ...command(step) }
          : { type: "thread.unsettle", reason: "user", ...command(step) },
      ),
    );
  const refused = page
    .getByText(archive ? "Could not undo archive" : "Could not undo settle", { exact: true })
    .first();
  await refused.waitFor({ state: "hidden" });
  await page.evaluate((hold) => {
    window.day.oldReceipt = false;
    if (hold) window.day.holdNext = "undo-time";
  }, earlyRestore);
  const undo = page.getByRole("button", { name: /^(?:.+ to )?undo$/i }).first();
  await menu(page, threadId, archive ? "Archive" : "Settle");
  // The old server can return a perfectly good row with no timestamp if
  // a phone already restored the chat before the window read it.
  if (earlyRestore) await page.waitForFunction(() => !!window.day.releaseWrite);
  else await undo.waitFor();
  await restore("restore");
  if (earlyRestore) {
    await page.evaluate(() => window.day.releaseWrite!());
    await undo.waitFor();
  }
  if ((await page.evaluate(() => window.day.oldReceipt)) !== older)
    throw new Error("Wrong server version in the Undo test");
  const current = await Effect.runPromise(
    phone.dispatch({
      type: archive ? "thread.archive" : "thread.settle",
      ...command("again"),
    }),
  );
  await undo.click();
  await refused.waitFor();
  const shell = await Effect.runPromise(phone.client[V2.getThreadShell]({ threadId }));
  const field = archive ? "archivedAt" : "settledAt";
  const kept = shell?.[field];
  if (!kept || DateTime.formatIso(kept) !== current[field])
    throw new Error("Undo replaced the phone's change");
  await restore("cleanup");
  await row(page, threadId).waitFor();
}
