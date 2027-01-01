// @effect-diagnostics globalDate:off - Replay a sequence on the same three clients.
import * as Effect from "effect/Effect";
import type { Page } from "playwright-core";
import {
  CHAT_TITLE_CHANGED,
  CommandId,
  ORCHESTRATION_V2_WS_METHODS,
  ThreadId,
  WS_METHODS,
} from "../../packages/contracts/src/index.ts";
import { chooseFollowUp } from "../../packages/client-runtime/src/state/sharedChoices.ts";
import { button, editor, enter, menu, open, row } from "./controls.ts";
import { installFaults, setHidden } from "./faults.ts";
import { makeDay } from "./day.ts";
import { answerCount, readDelivered, readSidebar, screen, settled, watch } from "./observe.ts";
import { makeUndoDay, playUndo } from "./undo.ts";
import { front } from "./paired.ts";
import { inSandbox, type Sandbox } from "./sandbox.ts";
import { connectPhone, phoneStorage, type Phone } from "./phone.ts";

const moves = [
  "conflict",
  "wake",
  "archive",
  "preferences",
  "pins",
  "queue",
  "answer",
  "rename",
  "reload",
] as const;
export function makeDeviceDay(seed: number) {
  const { steps } = makeDay(seed, 2);
  return {
    seed,
    chat: "chat-" + steps[0]!.chat,
    window: steps[1]!.chat % 2,
    action: moves[Math.abs(seed) % moves.length]!,
    detour: steps[0]!.detour,
  };
}
type Day = ReturnType<typeof makeDeviceDay>;

async function replace(page: Page, value: string) {
  await editor(page).focus();
  await page.keyboard.press("ControlOrMeta+a");
  if (value) await page.keyboard.insertText(value);
  else await page.keyboard.press("Backspace");
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
}

async function play(day: Day, sandbox: Sandbox, pages: Page[], phone: Phone, second: Phone) {
  const { seed, action, chat, detour } = day;
  const page = pages[day.window]!;
  const peer = pages[1 - day.window]!;
  const word = (i: number) => "wd" + (10 * seed + i) + "x";
  const command = (step: string) => ({
    threadId: ThreadId.make(chat),
    commandId: CommandId.make(step + seed),
  });
  const run = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.runPromise(effect.pipe(Effect.timeout("15 seconds")));
  const both = (f: (p: Page) => Promise<unknown>) => Promise.all(pages.map(f));
  const agree = (expected: string) =>
    settled(
      page,
      "draft on two windows, phone and computer",
      async () => [
        ...(await Promise.all(pages.map(async (p) => (await editor(p).innerText()).trim()))),
        phone.text(chat),
        phone.saved(chat),
      ],
      (seen) => seen.every((value) => value === expected),
      expected,
    );
  await front(page, peer);
  await both((p) => open(p, chat));
  // The second computer has all the same chat ids. Never put its text on this computer.
  second.edit(chat, word(9));
  await settled(
    page,
    "other computer draft",
    async () => second.saved(chat),
    (s) => s === word(9),
    word(9),
  );
  await agree("");
  switch (action) {
    case "reload": {
      await replace(page, word(1));
      await agree(word(1));
      await peer.evaluate(() => {
        window.day.holdNext = "draft";
      });
      await replace(peer, word(2));
      await peer.waitForFunction(() => !!window.day.releaseWrite);
      await peer.waitForFunction(
        (word) =>
          Object.keys(localStorage).some(
            (key) =>
              key.startsWith("t3code:composer-drafts:") &&
              localStorage.getItem(key)?.includes(word),
          ),
        word(2),
      );
      phone.edit(chat, word(3));
      await settled(
        page,
        "competing edit from phone",
        async () => phone.saved(chat),
        (s) => s === word(3),
        word(3),
      );
      await peer.evaluate(() => window.day.releaseWrite!());
      await button(peer, "Keep mine").waitFor();
      await peer.reload();
      await open(peer, chat);
      if (!(await editor(peer).innerText()).includes(word(2)))
        throw new Error("lost the other window's draft on reload");
      const usePhone = detour === "switch" || detour === "background";
      await button(peer, usePhone ? "Use other" : "Keep mine").click();
      await agree(word(usePhone ? 3 : 2));
      await replace(page, "");
      await agree("");
      break;
    }
    case "wake":
    case "conflict": {
      await replace(page, word(1));
      await agree(word(1));
      phone.sleep();
      if (action === "wake") await page.evaluate(setHidden, true);
      if (action === "conflict") phone.edit(chat, word(2));
      await replace(peer, word(3));
      await settled(
        page,
        "second window edit",
        async () => phone.saved(chat),
        (s) => s === word(3),
        word(3),
      );
      if (action === "wake") {
        await sandbox.context.clock.fastForward(3_600_000);
        await page.evaluate(setHidden, false);
      }
      if (detour === "reload") {
        await page.reload();
        await open(page, chat);
      }
      phone.wake();
      if (action === "conflict") {
        const choice = phone.conflict(chat);
        if (phone.text(chat) !== word(2) || choice?.other !== word(3))
          throw new Error("lost a competing draft");
        choice.choose("mine");
        await agree(word(2));
      } else await agree(word(3));
      await replace(page, "");
      await agree("");
      break;
    }
    case "rename": {
      await menu(page, chat, "Rename");
      const field = page.getByLabel("Chat title", { exact: true });
      await field.fill(word(1));
      await run(
        phone.dispatch({ type: "thread.metadata.update", ...command("rename"), title: word(2) }),
      );
      await row(peer, chat)
        .filter({ hasText: word(2) })
        .waitFor();
      if ((await field.inputValue()) !== word(1)) throw new Error("rename replaced while typing");
      await field.press("Enter");
      // The phone won. A fresh rename may replace it, but the stale one must
      // leave the phone's title in place and the typed words available to copy.
      await page.getByText(CHAT_TITLE_CHANGED, { exact: true }).first().waitFor();
      await page.getByText(word(1), { exact: true }).first().waitFor();
      if (readSidebar(sandbox.home).get(chat) !== word(2)) throw new Error("stale title saved");
      await menu(page, chat, "Rename");
      if ((await field.inputValue()) !== word(2)) throw new Error("stale title in editor");
      await field.fill(word(1));
      await field.press("Enter");
      await both((p) =>
        row(p, chat)
          .filter({ hasText: word(1) })
          .waitFor(),
      );
      if (readSidebar(sandbox.home).get(chat) !== word(1)) throw new Error("fresh rename lost");
      break;
    }
    case "preferences": {
      const settings = async () =>
        (await run(phone.client[WS_METHODS.serverGetConfig]({}))).settings.sharedChoices;
      const send = (sharedChoices: Awaited<ReturnType<typeof settings>>) =>
        run(phone.client[WS_METHODS.serverUpdateSettings]({ patch: { sharedChoices } }));
      const saved = await settings();
      const queue = chooseFollowUp(saved, "queue", Date.now());
      await send(queue);
      const shown = (choice: string) =>
        both((p) =>
          p.waitForFunction(
            (choice) =>
              JSON.parse(localStorage.getItem("t3code:client-settings:v1") ?? "{}")
                .followUpBehavior === choice,
            choice,
          ),
        );
      await shown("queue");
      await button(peer, "Settings").click();
      await peer
        .locator('[data-slot="sidebar-menu-button"]:visible', {
          has: peer.getByText("Chats", { exact: true }),
        })
        .first()
        .click();
      await peer.getByLabel("Follow-up messages").filter({ hasText: "Queue" }).click();
      await peer.getByRole("option", { name: "Steer", exact: true }).click();
      await peer.keyboard.press("Escape");
      await open(peer, chat);
      await shown("steer");
      await settled(
        page,
        "window preference on server",
        settings,
        (s) => s.followUp?.value === "steer",
        "steer",
      );
      await send(queue);
      if ((await settings()).followUp?.value !== "steer") throw new Error("stale preference won");
      break;
    }
    case "pins": {
      // Move a pinned chat across its neighbour, then move it back.
      const anchor = ThreadId.make("chat-6");
      await run(
        phone.dispatch({
          type: "thread.pin",
          ...command("anchor"),
          threadId: anchor,
          orderKey: "V",
        }),
      );
      await run(phone.dispatch({ type: "thread.pin", ...command("pin"), orderKey: "a" }));
      await both((p) => p.mouse.move(950, 300));
      const order = (first: string) =>
        both((p) =>
          p.waitForFunction(
            (first) =>
              document
                .querySelector("[data-sidebar-thread-row]")
                ?.closest("[data-thread-item]")
                ?.getAttribute("data-thread-item")
                ?.endsWith(":" + first),
            first,
          ),
        );
      await order(anchor);
      await run(phone.dispatch({ type: "thread.pin.reorder", ...command("first"), orderKey: "C" }));
      await order(chat);
      await run(phone.dispatch({ type: "thread.pin.reorder", ...command("last"), orderKey: "t" }));
      await order(anchor);
      await run(phone.dispatch({ type: "thread.unpin", ...command("unpin") }));
      await run(phone.dispatch({ type: "thread.unpin", ...command("release"), threadId: anchor }));
      break;
    }
    case "queue": {
      const prompt = word(1) + " qa:hold wait-for-stop";
      await enter(page, prompt);
      await button(page, "Stop generation").waitFor();
      const handles = peer.locator('[aria-label^="Reorder queued message"]:visible');
      for (const i of [2, 3]) {
        await enter(page, word(i), "ControlOrMeta+Enter");
        await handles.nth(i - 2).waitFor();
      }
      await handles.first().press("ArrowDown");
      await both((p) =>
        p
          .locator('[role=region][aria-label*="queued message"] ol li:visible')
          .first()
          .filter({ hasText: word(3) })
          .waitFor(),
      );
      await button(page, "Stop generation").click();
      await button(peer, "Send queued messages").click();
      const expected = [prompt, word(3), word(2)];
      await settled(
        page,
        "queued deliveries in edited order",
        async () => {
          const { delivered, busy } = readDelivered(sandbox.home);
          return busy.length
            ? []
            : delivered[chat]?.filter((text) => expected.some((value) => text.includes(value)));
        },
        (seen) => JSON.stringify(seen) === JSON.stringify(expected),
        expected,
      );
      await agree("");
      break;
    }
    case "archive":
    case "answer": {
      let expected = word(2);
      const before = answerCount(sandbox.home, chat);
      await enter(page, word(1) + " qa:ask");
      await both((p) => button(p, "Send answer").waitFor());
      const hold = async (p: Page, submit: () => Promise<void>) => {
        await p.evaluate(() => {
          window.day.holdNext = "answer";
        });
        await submit();
        await p.waitForFunction(() => !!window.day.releaseWrite);
      };
      const release = async (p: Page) => {
        await p.evaluate(() => window.day.releaseWrite!());
        await p.waitForFunction(() => !window.day.pending());
      };
      const choose = (p: Page, hasText: string) =>
        p.locator("button[data-question-option]:visible", { hasText }).click();
      await hold(peer, () => (action === "archive" ? enter(peer, word(2)) : choose(peer, "First")));
      if (action === "archive") {
        await run(phone.dispatch({ type: "thread.archive", ...command("archive") }));
        await both((p) => row(p, chat).waitFor({ state: "hidden" }));
        await release(peer);
        if (readSidebar(sandbox.home).has(chat))
          throw new Error("late answer reopened archived chat");
        await run(phone.dispatch({ type: "thread.unarchive", ...command("restore") }));
        await both((p) => open(p, chat));
        await button(peer, "Send answer").waitFor();
        if (!(await editor(peer).innerText()).includes(word(2)))
          throw new Error("lost archived answer");
        await button(peer, "Send answer").click();
      } else {
        // All three clients have the same open question. Alternate which
        // connection gets to the server first, keeping the other window last.
        const projection = () =>
          run(
            phone.client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
              threadId: ThreadId.make(chat),
            }),
          );
        const { runtimeRequests, turnItems } = await projection();
        const pending = runtimeRequests.find(
          (r) => r.kind === "user_input" && r.status === "pending",
        );
        const card = turnItems.find(
          (item) => item.type === "user_input_request" && item.requestId === pending?.id,
        );
        if (card?.type !== "user_input_request" || !card.questions[0])
          throw new Error("missing question on phone");
        const questionId = card.questions[0].id;
        const answer = phone.dispatch({
          type: "runtime-request.respond",
          ...command("answer"),
          requestId: card.requestId,
          answers: { [questionId]: word(3) },
        });
        const phoneFirst = seed % 2 === 0;
        expected = phoneFirst ? word(3) : "Second";
        await hold(page, () => choose(page, "Second"));
        if (phoneFirst) await run(answer);
        await release(page);
        if (!phoneFirst) {
          const refusal = await run(Effect.flip(answer));
          if (!refusal.message.includes("already answered")) throw refusal;
        }
        await release(peer);
        const saved = (await projection()).runtimeRequests.find((r) => r.id === card.requestId);
        if (saved?.status !== "resolved" || saved.answers?.[questionId] !== expected)
          throw new Error("phone sees the wrong answer");
      }
      await both((p) =>
        settled(
          p,
          "one accepted answer",
          async () => {
            const v = await p.evaluate(screen);
            const answers = v.messages.filter((m) => m.id?.startsWith("async-answer:"));
            return {
              count: answerCount(sandbox.home, chat) - before,
              last: answers.at(-1)?.text,
              busy: v.busy || v.working,
              cards: v.cards,
            };
          },
          (v) => !v.busy && !v.cards.length && v.count === 1 && !!v.last?.includes(expected),
          expected,
        ),
      );
      break;
    }
  }
  if (second.text(chat) !== word(9) || second.saved(chat) !== word(9))
    throw new Error("draft crossed computers");
}

export async function playDeviceDays(seeds: readonly number[], undo = false) {
  await inSandbox(
    async (sandbox) => {
      const { context, signIn, second } = sandbox;
      if (!second) throw new Error("missing second computer");
      await context.addInitScript(installFaults);
      await context.clock.install();
      const errors: string[] = [];
      let action = "";
      context.on("page", (page) => watch(page, errors, () => action));
      const main = await context.newPage();
      await main.goto(signIn);
      await main.waitForURL((url) => url.pathname !== "/pair");
      await open(main, "chat-0");
      const peer = await context.newPage();
      if (undo) await peer.addInitScript(() => sessionStorage.setItem("window-day:old-edits", "1"));
      await peer.goto(main.url());
      await open(peer, "chat-0");
      const storage = phoneStorage();
      await Effect.runPromise(
        Effect.gen(function* () {
          const phone = yield* connectPhone(sandbox, storage);
          const other = yield* connectPhone(second, storage, true);
          if (other.environmentId === phone.environmentId) throw new Error("duplicate computer id");
          for (const seed of seeds) {
            const day = undo ? makeUndoDay(seed) : makeDeviceDay(seed);
            action = day.action;
            yield* Effect.log(day);
            yield* Effect.promise(async () => {
              if ("older" in day) await playUndo(day, day.older ? peer : main, phone);
              else await play(day, sandbox, [main, peer], phone, other);
              if (errors.length) throw new Error(errors.join("\n"));
            });
            yield* Effect.log("seed " + seed + " fine");
          }
        }).pipe(Effect.scoped),
      );
    },
    false,
    true,
  );
}
