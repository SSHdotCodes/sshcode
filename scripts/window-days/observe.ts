/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off - Test probes, including code evaluated in Chromium.
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeTimersPromises from "node:timers/promises";
import type { Page } from "playwright-core";

// Every word the player enters has its own number. No clocks, ordinals or ids in the oracle
// come from the browser. Two windows showing the same mistake must still fail.
export function words(text: string) {
  return text.match(/wd\d+x/g) ?? [];
}

/** T3 Connect's sign-in script comes from another address, and the sandbox blocks all of those. */
const signInBlocked = (text: string) => text.includes("Failed to load Clerk JS");

export function watch(page: Page, errors: string[], action: () => string | undefined) {
  page.on("pageerror", (error) => {
    if (!signInBlocked(error.message)) errors.push(error.message);
  });
  page.on("console", (message) => {
    const text = message.text();
    const from = message.location().url;
    if (
      signInBlocked(text) ||
      (text === "Failed to load resource: net::ERR_FAILED" &&
        URL.canParse(from) &&
        new URL(from).origin !== new URL(page.url()).origin)
    )
      return;
    // Chrome reports the connection we deliberately broke. The storage adapter
    // similarly reports the quota error thrown by installFaults.
    if (
      action() === "full" &&
      /^\[(composer-draft|storage)\] could not save .*QuotaExceededError: Storage full/.test(text)
    )
      return;
    if (
      ["offline", "restart", "lost", "schedule"].includes(action() ?? "") &&
      /^(WebSocket (?:connection to .* failed|is already in CLOSING or CLOSED state)|Failed to load resource: net::ERR_(?:EMPTY_RESPONSE|INTERNET_DISCONNECTED|CONNECTION_(?:CLOSED|RESET|REFUSED)))/.test(
        text,
      )
    )
      return;
    if (
      message.type() === "error" ||
      (message.type() === "warning" &&
        /React|state update|component|hydration|unique .*key/i.test(text))
    )
      errors.push(text.slice(0, 400));
  });
}

export const onMac = (page: Page) => page.evaluate(() => navigator.platform.startsWith("Mac"));

/** The End key only scrolls on a Mac. */
export const textEnd = async (page: Page) =>
  (await onMac(page)) ? "Meta+ArrowDown" : "Control+End";

export async function settled<T>(
  label: string,
  read: () => Promise<T>,
  matches: (value: T) => boolean,
  expected: unknown,
  timeout = 5500,
) {
  const end = performance.now() + timeout;
  let goodSince = 0;
  let value: T;
  do {
    value = await read();
    if (matches(value)) {
      if (!goodSince) goodSince = performance.now();
      if (performance.now() - goodSince >= 150) return value;
    } else goodSince = 0;
    await NodeTimersPromises.setTimeout(80);
  } while (performance.now() < end);
  throw new Error(
    label + "\nexpected " + JSON.stringify(expected) + "\nobserved " + JSON.stringify(value),
  );
}

// Runs inside each renderer. Kept chats are still in the DOM. A collapsed queue, in
// contrast, still owns all its rows. Ignore changing clocks and animation classes.
export function screen() {
  const visible = (selector: string) =>
    [...document.querySelectorAll<HTMLElement>(selector)].filter((node) => node.checkVisibility());
  const queue = visible('[role=region][aria-label*="queued message"]');
  // The timeline virtualizes the old seed history above the day's first turn.
  const messages = visible("[data-message-role]")
    .filter((row) => !/^(user|assistant):(chat-|big-chat:)/.test(row.dataset.messageId ?? ""))
    // Rows are placed by position. Their order in the page follows only once the list is still.
    .sort((left, right) => left.getBoundingClientRect().top - right.getBoundingClientRect().top)
    .map((row) => ({
      id: row.dataset.messageId,
      role: row.dataset.messageRole,
      text: (
        row.querySelector<HTMLElement>(
          "[data-user-message-body],[data-assistant-citation-source],[data-question-answer-row] p",
        ) ?? row
      ).innerText
        .replace(/\b\d+:\d+\s*[AP]M\b/g, "")
        .trim(),
    }));
  const rows = visible("[data-sidebar-thread-row]").map((el) => ({
    id: el.closest<HTMLElement>("[data-thread-item]")?.dataset.threadItem?.split(":").at(-1) ?? "",
    name: el.ariaLabel,
    woke: !!el.querySelector('[aria-label="Dismiss Woke notification"]'),
    unread: el.dataset.unread === "true" || !!el.querySelector('[aria-label="Unread"]'),
    pinned: !!el.querySelector('[aria-label="Pinned"],[aria-label="Unpin chat"]'),
    draft: !!el.querySelector('[aria-label="Unsent draft"]'),
  }));
  const box = visible(".composer-tiptap")[0];
  return {
    chat: decodeURIComponent(location.pathname.split("/").at(-1) ?? ""),
    messages,
    rows,
    filter: visible('[aria-label="Filter chats"] button[aria-pressed=true]')[0]?.firstChild
      ?.textContent,
    counts: visible('[aria-label="Filter chats"] button,[data-testid$="-shelf-toggle"]').map(
      (node) => node.textContent,
    ),
    queue: queue.flatMap((el) => [...el.querySelectorAll("li")].map((item) => item.textContent)),
    held: queue.some((el) => el.textContent.includes("Send queued messages")),
    cards: visible("[data-pending-user-input-toggle],[data-approval-decision]").map(
      (el) => el.textContent,
    ),
    working:
      visible('[aria-label="Stop generation"],[aria-label="Stopping"]').length > 0 ||
      visible('[data-timeline-row-kind="working"]').some((node) =>
        node.innerText.includes("Working"),
      ),
    busy:
      visible(
        '[aria-label="Submitting message"],[aria-label="Saving queued message"],[data-sidebar-pending=true],[aria-label="Connecting"]',
      ).length > 0,
    draft: box?.innerText.trim() ?? null,
    body: document.activeElement === document.body,
    error: document.body.innerText.match(
      /Something went wrong|Application error|Reload (?:the )?(?:app|page) to try again/i,
    )?.[0],
  };
}

export type View = ReturnType<typeof screen>;
export type Chat = { sent: string[]; answers: string[]; draft: string[]; queue: string[] };
export const emptyChat = (): Chat => ({ sent: [], answers: [], draft: [], queue: [] });
export const same = (left: unknown, right: unknown) =>
  JSON.stringify(left) === JSON.stringify(right);
export function contents(seen: View) {
  return {
    // Answering an ask_user card creates its own user row without dispatching a prompt.
    sent: seen.messages
      .filter((m) => m.role === "user" && !m.id?.startsWith("async-answer:"))
      .map((m) => m.text),
    answers: seen.messages.filter((m) => m.id?.startsWith("async-answer:")).map((m) => m.text),
    draft: seen.draft,
    queue: seen.queue.map((v) => words(v).join("")),
  };
}

export async function compare(
  page: Page,
  fresh: Page,
  chat: string,
  want: Chat,
  errors: string[],
  working = false,
) {
  const expected = { chat, ...want, draft: want.draft.join(""), working };
  await settled(
    "window disagrees with the day or a fresh window",
    async () => {
      const [seen, other] = await Promise.all([page.evaluate(screen), fresh.evaluate(screen)]);
      const { body, ...live } = seen;
      const { body: _freshFocus, ...reopened } = other;
      const diff = Object.keys(live).filter(
        (k) => !same(live[k as keyof typeof live], reopened[k as keyof typeof live]),
      );
      return {
        chat: seen.chat,
        ...contents(seen),
        working: seen.working,
        ...(seen.busy && { busy: true }),
        ...(body && { focus: "body" }),
        ...(seen.error && { error: seen.error }),
        ...(diff.length && {
          differences: diff.map((k) => ({
            field: k,
            live: live[k as keyof typeof live],
            fresh: reopened[k as keyof typeof live],
          })),
        }),
      };
    },
    (value) => same(value, expected),
    expected,
  );
  if (errors.length) throw new Error("page error: " + errors.join("\n"));
}

/** Both windows can agree on a stale list. Read titles and membership from the
 * server too. The fixture's one settled chat and its subagents have their own shelves. */
export function readSidebar(home: string) {
  const db = new NodeSqlite.DatabaseSync(NodePath.join(home, "base/userdata/statev2.sqlite"), {
    readOnly: true,
  });
  try {
    const rows = db
      .prepare(`SELECT thread_id, title FROM orchestration_v2_projection_threads
      WHERE archived_at IS NULL AND deleted_at IS NULL
      AND json_extract(payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
      AND json_extract(payload_json, '$.settledOverride') IS NOT 'settled'`)
      .all();
    return new Map(
      rows.map(({ thread_id, title }) => [
        String(thread_id).split(":").at(-1)!,
        title === "New thread" ? "New chat" : String(title),
      ]),
    );
  } finally {
    db.close();
  }
}

export function savedSchedules(home: string, threadId: string) {
  const db = new NodeSqlite.DatabaseSync(NodePath.join(home, "base/userdata/statev2.sqlite"), {
    readOnly: true,
  });
  try {
    return db
      .prepare(
        "SELECT task_id, prompt, next_run_at FROM scheduled_tasks WHERE thread_id = ? AND enabled = 1",
      )
      .all(threadId);
  } finally {
    db.close();
  }
}

/** Independently check where every prompt actually arrived in this disposable server. */
export function readDelivered(home: string) {
  const db = new NodeSqlite.DatabaseSync(NodePath.join(home, "base/userdata/statev2.sqlite"), {
    readOnly: true,
  });
  try {
    const rows = db
      .prepare(`SELECT item.thread_id, json_extract(item.payload_json,'$.text') as text
      FROM orchestration_v2_projection_turn_items item
      LEFT JOIN orchestration_v2_projection_runs run ON item.run_id=run.run_id
      WHERE item.type='user_message' AND run.status IS NOT 'rolled_back'
      ORDER BY item.thread_id, item.ordinal`)
      .all();
    const delivered: Record<string, string[]> = {};
    for (const row of rows) {
      const text = String(row.text);
      if (words(text).length) (delivered[String(row.thread_id)] ??= []).push(text);
    }
    const busy = db
      .prepare(`SELECT thread_id,status FROM orchestration_v2_projection_runs
        WHERE status IN ('preparing','starting','running','queued','waiting')`)
      .all();
    return { delivered, busy };
  } finally {
    db.close();
  }
}

/** Compare the same UI with the same chunks and recent chats already warm. Collect garbage
 * between cycles. Compare listener counts on the two long-lived targets separately from the
 * (much noisier) whole-page heap. Never compare a closed panel to a cold application. */
export async function checkResources(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  const sample = async () => {
    await cdp.send("HeapProfiler.collectGarbage");
    const { usedSize } = await cdp.send("Runtime.getHeapUsage");
    const { jsEventListeners, nodes } = await cdp.send("Memory.getDOMCounters");
    const events: Record<string, number> = {};
    for (const expression of ["window", "document"]) {
      const { result } = await cdp.send("Runtime.evaluate", { expression });
      const objectId = result.objectId!;
      const { listeners } = await cdp.send("DOMDebugger.getEventListeners", { objectId, depth: 0 });
      for (const { type } of listeners) {
        const key = expression + "." + type;
        events[key] = (events[key] ?? 0) + 1;
      }
      await cdp.send("Runtime.releaseObject", { objectId });
    }
    return { usedSize, jsEventListeners, nodes, events };
  };
  const cycle = async () => {
    const toggle = page.getByRole("button", { name: "Toggle right panel", exact: true }).first();
    const panel = page.locator("[data-right-panel-surface-content]:visible").first();
    await toggle.click();
    await panel.waitFor();
    await toggle.click();
    await panel.waitFor({ state: "hidden" });
    await page.keyboard.press("ControlOrMeta+k");
    const palette = page.locator('[data-testid="command-palette"]');
    await palette.waitFor();
    await page.keyboard.press("Escape");
    await palette.waitFor({ state: "hidden" });
    await page.waitForFunction(
      () =>
        !document
          .getAnimations()
          .some(
            (a) =>
              a.playState === "running" && Number.isFinite(a.effect?.getComputedTiming().endTime),
          ),
    );
    return sample();
  };
  try {
    const before = await cycle();
    const again = await cycle();
    const after = await cycle();
    const leaks = Object.entries(after.events).filter(
      ([name, n]) =>
        n > (again.events[name] ?? 0) && (again.events[name] ?? 0) > (before.events[name] ?? 0),
    );
    if (
      leaks.length ||
      (["usedSize", "jsEventListeners", "nodes"] as const).some(
        (key) => after[key] > again[key] * 1.1 && again[key] > before[key] * 1.1,
      )
    )
      throw new Error(
        "growth after closing the panel and palette " + JSON.stringify({ before, again, after }),
      );
  } finally {
    await cdp.detach();
  }
}
