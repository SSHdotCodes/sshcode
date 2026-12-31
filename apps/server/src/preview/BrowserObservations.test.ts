import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { PreviewTabId, type PreviewAutomationSnapshot } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as BrowserObservations from "./BrowserObservations.ts";
import { chromium } from "playwright-core";
import * as ServerBrowserPage from "./ServerBrowserPage.ts";
import {
  MISSING_TEST_CHROMIUM_REASON,
  resolveTestChromiumExecutable,
} from "./testing/chromiumExecutable.ts";

const chromiumExecutable = resolveTestChromiumExecutable();
const chromiumSkipReason = chromiumExecutable ? "" : MISSING_TEST_CHROMIUM_REASON;

const snapshot = (tree: string, tabId = "tab-a"): PreviewAutomationSnapshot => ({
  tabId: PreviewTabId.make(tabId),
  url: "https://example.test/account",
  title: "Account",
  loading: false,
  visibleText: "Account",
  interactiveElements: [],
  accessibilityTree: tree,
  consoleEntries: [],
  networkEntries: [],
  actionTimeline: [],
  screenshot: { mimeType: "image/png", data: "", width: 1280, height: 800 },
});
/** The page an agent has after reading `changes` against the tree it read before. */
const applied = (before: string, changes: string) => {
  const lines = before.split("\n");
  const hunks: Array<{ from: number; removed: number; lines: string[] }> = [];
  for (const line of changes.split("\n")) {
    const hunk = /^@(\d+) -(\d+)$/.exec(line);
    if (hunk) hunks.push({ from: Number(hunk[1]), removed: Number(hunk[2]), lines: [] });
    else hunks.at(-1)!.lines.push(line);
  }
  for (const hunk of hunks.toReversed()) lines.splice(hunk.from, hunk.removed, ...hunk.lines);
  return lines.join("\n");
};
const hunks = (changes: string | undefined) => changes?.match(/^@/gm)?.length ?? 0;

const tree = Array.from(
  { length: 60 },
  (_, i) => `- button "Account ${i}" [ref=t3-page-e${i}]`,
).join("\n");

it.effect.skipIf(!chromiumExecutable)(
  `keeps real quoted control refs usable and preserves unique ARIA row labels${chromiumSkipReason}`,
  () =>
    Effect.gen(function* () {
      const browser = yield* Effect.acquireRelease(
        Effect.promise(() =>
          chromium.launch({ headless: true, executablePath: chromiumExecutable! }),
        ),
        (browser) => Effect.promise(() => browser.close()),
      );
      const page = yield* Effect.promise(() => browser.newPage());
      const cdp = yield* Effect.promise(() => page.context().newCDPSession(page));
      yield* Effect.promise(() =>
        page.setContent(
          '<button onclick="this.dataset.clicked=1">Save: now</button><input aria-label="Email: work"><input type="checkbox" aria-label="I agree: terms"><div role="grid"><div role="row" aria-label="Overdue invoice 1042"><button>Pay</button></div><div role="row" aria-label="Overdue invoice 2048"><button>Pay</button></div></div>',
        ),
      );
      const snapshot = yield* Effect.promise(() =>
        ServerBrowserPage.snapshot({
          page,
          cdp,
          consoleEntries: [],
          networkEntries: [],
          actionTimeline: [],
          captureScreenshot: false,
          compact: true,
        }),
      );
      const observations = yield* BrowserObservations.BrowserObservations;
      const compact = yield* observations.observe("real-browser-test", snapshot, {});
      const refFor = (role: string, name: string) => {
        const line = compact.tree!.split("\n").find((line) => line.includes(`${role} "${name}"`));
        const ref = line?.match(/\[ref=([^\]]+)\]/)?.[1];
        expect(ref).toBeDefined();
        return `aria-ref=${ref}`;
      };
      yield* Effect.promise(() =>
        ServerBrowserPage.click(page, { locator: refFor("button", "Save: now") }),
      );
      yield* Effect.promise(() =>
        ServerBrowserPage.type(page, {
          locator: refFor("textbox", "Email: work"),
          text: "test@example.test",
          clear: true,
        }),
      );
      yield* Effect.promise(() =>
        ServerBrowserPage.click(page, { locator: refFor("checkbox", "I agree: terms") }),
      );
      expect(
        yield* Effect.promise(() =>
          page.getByRole("button", { name: "Save: now" }).getAttribute("data-clicked"),
        ),
      ).toBe("1");
      expect(yield* Effect.promise(() => page.getByRole("textbox").inputValue())).toBe(
        "test@example.test",
      );
      expect(yield* Effect.promise(() => page.getByRole("checkbox").isChecked())).toBe(true);
      expect(compact.tree).toContain("Overdue invoice 1042");
      expect(compact.tree).toContain("Overdue invoice 2048");
    }).pipe(
      Effect.scoped,
      Effect.provide(BrowserObservations.layer.pipe(Layer.provide(NodeCrypto.layer))),
    ),
);

it.effect.skipIf(!chromiumExecutable)(
  `compacts long pages before applying the character budget${chromiumSkipReason}`,
  () =>
    Effect.gen(function* () {
      const browser = yield* Effect.acquireRelease(
        Effect.promise(() =>
          chromium.launch({ headless: true, executablePath: chromiumExecutable! }),
        ),
        (browser) => Effect.promise(() => browser.close()),
      );
      const page = yield* Effect.promise(() => browser.newPage());
      const cdp = yield* Effect.promise(() => page.context().newCDPSession(page));
      const items = Array.from(
        { length: 60 },
        (_, i) =>
          `<tr><td>${i + 1}.</td><td><span><a href="/item/${i}">Story ${i + 1} title</a> <span>(<a href="/from/${i}">example.com</a>)</span></span></td></tr>`,
      ).join("");
      yield* Effect.promise(() => page.setContent(`<table>${items}</table>`));
      const snapshot = yield* Effect.promise(() =>
        ServerBrowserPage.snapshot({
          page,
          cdp,
          consoleEntries: [],
          networkEntries: [],
          actionTimeline: [],
          captureScreenshot: false,
          compact: true,
        }),
      );
      // The raw tree alone is over the budget; compacted, the whole list fits.
      expect(String(snapshot.accessibilityTree).length).toBeGreaterThan(20_000);
      const observations = yield* BrowserObservations.BrowserObservations;
      const compact = yield* observations.observe("long-page-test", snapshot, {
        maxChars: 20_000,
      });
      expect(compact.tree).toContain('link "Story 60 title"');
      expect(compact.omitted).toBeUndefined();
    }).pipe(
      Effect.scoped,
      Effect.provide(BrowserObservations.layer.pipe(Layer.provide(NodeCrypto.layer))),
    ),
);

it.effect("drops repeated names and layout wrappers without moving content", () =>
  Effect.gen(function* () {
    // Shaped like Hacker News: computed row and cell names repeat their content,
    // and the domain link sits in a wrapper beside the title link, not inside it.
    const raw = [
      "- generic [active] [ref=t3-page-e1]:",
      "  - table [ref=t3-page-e2]:",
      '    - row "1. upvote Story title (example.com)" [ref=t3-page-e3]:',
      '      - cell "1." [ref=t3-page-e4]',
      '      - cell "upvote" [ref=t3-page-e5]:',
      '        - link "upvote" [ref=t3-page-e6] [cursor=pointer]:',
      "          - /url: vote?id=1",
      '          - generic "upvote" [ref=t3-page-e7]',
      '      - cell "Story title (example.com)" [ref=t3-page-e8]:',
      "        - generic [ref=t3-page-e9]:",
      '          - link "Story title" [ref=t3-page-e10] [cursor=pointer]:',
      "            - /url: https://example.com/story",
      "          - generic [ref=t3-page-e11]:",
      "            - text: (",
      '            - link "example.com" [ref=t3-page-e12] [cursor=pointer]:',
      "              - /url: from?site=example.com",
      "            - text: )",
      "    - row [ref=t3-page-e13]",
      `    - 'row "Invoice: 1042" [ref=t3-page-e14]':`,
      '      - cell "Pay" [ref=t3-page-e15]:',
      '        - button "Pay" [ref=t3-page-e16]',
      '  - generic "Opens menu" [ref=t3-page-e17] [cursor=pointer]',
    ].join("\n");
    const observations = yield* BrowserObservations.BrowserObservations;
    const compact = yield* observations.observe("agent-a", snapshot(raw), {});
    expect(compact.tree).toBe(
      [
        "- table:",
        "  - row:",
        '    - cell "1."',
        '    - link "upvote" [ref=t3-page-e6]',
        "    - cell:",
        '      - link "Story title" [ref=t3-page-e10]:',
        "        - /url: https://example.com/story",
        '      - link "example.com" [ref=t3-page-e12]',
        `  - 'row "Invoice: 1042"':`,
        '    - button "Pay" [ref=t3-page-e16]',
        '- generic "Opens menu" [ref=t3-page-e17]',
      ].join("\n"),
    );
    const full = yield* observations.observe("agent-a", snapshot(raw), { mode: "full" });
    expect(full.tree).toBe(raw);
  }).pipe(Effect.provide(BrowserObservations.layer.pipe(Layer.provide(NodeCrypto.layer)))),
);

it.effect("keeps a control's own label only once and a heading's text always", () =>
  Effect.gen(function* () {
    const raw = [
      '- heading "Pricing" [level=2] [ref=t3-page-e1]:',
      "  - text: Pricing",
      '- link "Wikipedia The Free Encyclopedia" [ref=t3-page-e2] [cursor=pointer]:',
      "  - /url: /wiki/Main_Page",
      '  - img "Wikipedia"',
      '  - img "The Free Encyclopedia"',
      '- button "Hide contents" [ref=t3-page-e3]:',
      "  - generic: Hide contents",
    ].join("\n");
    const observations = yield* BrowserObservations.BrowserObservations;
    const compact = yield* observations.observe("agent-a", snapshot(raw), {});
    expect(compact.tree).toBe(
      [
        "- heading [level=2]: Pricing",
        '- link "Wikipedia The Free Encyclopedia" [ref=t3-page-e2]',
        '- button "Hide contents" [ref=t3-page-e3]',
      ].join("\n"),
    );
  }).pipe(Effect.provide(BrowserObservations.layer.pipe(Layer.provide(NodeCrypto.layer)))),
);

it.effect("keeps off-site links and drops same-site paths and repeated link fragments", () =>
  Effect.gen(function* () {
    // Shaped like a GitHub file row: a commit link split around its PR link.
    const raw = [
      "- cell [ref=t3-page-e1]:",
      '  - link "fix thing (" [ref=t3-page-e2] [cursor=pointer]:',
      "    - /url: /org/repo/commit/abc",
      '  - link "#12" [ref=t3-page-e3] [cursor=pointer]:',
      "    - /url: https://github.com/org/repo/pull/12",
      '  - link ")" [ref=t3-page-e4] [cursor=pointer]:',
      "    - /url: /org/repo/commit/abc",
      '  - link "Docs" [ref=t3-page-e5] [cursor=pointer]:',
      "    - /url: https://docs.example.com/start",
      '  - link "Mail us" [ref=t3-page-e6]:',
      "    - /url: mailto:hi@example.com",
    ].join("\n");
    const observations = yield* BrowserObservations.BrowserObservations;
    const compact = yield* observations.observe(
      "agent-a",
      { ...snapshot(raw), url: "https://www.github.com/org/repo" },
      {},
    );
    expect(compact.tree).toBe(
      [
        "- cell:",
        '  - link "fix thing (" [ref=t3-page-e2]',
        '  - link "#12" [ref=t3-page-e3]',
        '  - link "Docs" [ref=t3-page-e5]:',
        "    - /url: https://docs.example.com/start",
        '  - link "Mail us" [ref=t3-page-e6]:',
        "    - /url: mailto:hi@example.com",
      ].join("\n"),
    );
    const full = yield* observations.observe(
      "agent-a",
      { ...snapshot(raw), url: "https://www.github.com/org/repo" },
      { mode: "full" },
    );
    expect(full.tree).toContain("/url: /org/repo/commit/abc");
  }).pipe(Effect.provide(BrowserObservations.layer.pipe(Layer.provide(NodeCrypto.layer)))),
);

it.effect("keeps controls and their context in interactive mode", () =>
  Effect.gen(function* () {
    const raw = [
      "- banner [ref=t3-page-e1]:",
      '  - link "Home" [ref=t3-page-e2] [cursor=pointer]:',
      "    - /url: /",
      '- heading "Invoices" [level=1] [ref=t3-page-e3]',
      "- paragraph [ref=t3-page-e4]: Three invoices are overdue this month.",
      '- row "Overdue invoice 1042" [ref=t3-page-e5]:',
      '  - cell "Overdue invoice 1042" [ref=t3-page-e6]',
      '  - button "Pay" [ref=t3-page-e7]',
      "- list [ref=t3-page-e8]:",
      "  - listitem [ref=t3-page-e9]: Paid invoices are archived after a year.",
      '- status "Saved" [ref=t3-page-e10]',
    ].join("\n");
    const observations = yield* BrowserObservations.BrowserObservations;
    const interactive = yield* observations.observe("agent-a", snapshot(raw), {
      mode: "interactive",
    });
    expect(interactive.tree).toBe(
      [
        "- banner:",
        '  - link "Home" [ref=t3-page-e2]',
        '- heading "Invoices" [level=1]',
        "- row:",
        '  - cell "Overdue invoice 1042"',
        '  - button "Pay" [ref=t3-page-e7]',
        '- status "Saved"',
      ].join("\n"),
    );
  }).pipe(Effect.provide(BrowserObservations.layer.pipe(Layer.provide(NodeCrypto.layer)))),
);

it.effect("returns compact trees and exact, smaller patches against explicit baselines", () =>
  Effect.gen(function* () {
    const observations = yield* BrowserObservations.BrowserObservations;
    const first = yield* observations.observe("agent-a", snapshot(tree), {});
    expect(first.tree).toBe(tree);
    const nextTree = tree.replace("Account 20", "Saved account 20");
    const next = yield* observations.observe("agent-a", snapshot(nextTree), {
      since: first.snapshotId!,
    });
    expect(applied(first.tree!, next.changes!)).toBe(nextTree);
    expect(Buffer.byteLength(JSON.stringify(next))).toBeLessThan(
      Buffer.byteLength(JSON.stringify(first)) / 4,
    );
    const unchanged = yield* observations.observe("agent-a", snapshot(nextTree), {
      since: next.snapshotId!,
    });
    // Nothing new, so nothing repeated: the id the agent sent goes on standing for this page.
    expect(unchanged).toEqual({ unchanged: true });
    yield* TestClock.adjust("10 minutes");
    yield* observations.observe("agent-a", snapshot(nextTree), { since: next.snapshotId! });
    yield* TestClock.adjust("10 minutes");
    expect(
      yield* observations.observe("agent-a", snapshot(nextTree), { since: next.snapshotId! }),
    ).toMatchObject({ unchanged: true });
    const retry = yield* observations.observe("agent-a", snapshot(nextTree), {
      since: first.snapshotId!,
    });
    expect(retry.tree ?? applied(first.tree!, retry.changes!)).toBe(nextTree);
  }).pipe(Effect.provide(BrowserObservations.layer.pipe(Layer.provide(NodeCrypto.layer)))),
);

it.effect("keeps sparse edits small when early text changes shift the bounded tail", () =>
  Effect.gen(function* () {
    const observations = yield* BrowserObservations.BrowserObservations;
    const first = yield* observations.observe("agent-a", snapshot(tree), { maxChars: 2000 });
    const raw = tree.replace('Account 1"', `Account ${"expanded name ".repeat(12)}"`);
    const next = yield* observations.observe("agent-a", snapshot(raw), {
      maxChars: 2000,
      since: first.snapshotId!,
    });
    const full = yield* observations.observe("agent-a", snapshot(raw), { maxChars: 2000 });
    expect(hunks(next.changes)).toBeGreaterThan(1);
    expect(applied(first.tree!, next.changes!)).toBe(full.tree);
    expect(JSON.stringify(next).length).toBeLessThan(JSON.stringify(full).length / 2);
  }).pipe(Effect.provide(BrowserObservations.layer.pipe(Layer.provide(NodeCrypto.layer)))),
);

it.effect("reconstructs inserts, deletions, repeated lines, rewrites and empty pages exactly", () =>
  Effect.gen(function* () {
    const observations = yield* BrowserObservations.BrowserObservations;
    const original = tree.split("\n");
    const variants = [
      [...original.slice(0, 15), '- button "New" [ref=t3-page-new]', ...original.slice(15)].join(
        "\n",
      ),
      [...original.slice(0, 10), ...original.slice(20)].join("\n"),
      tree.replace('Account 1"', 'Changed one"').replace('Account 58"', 'Changed fifty-eight"'),
      [...original.slice(0, 15), ...original.slice(0, 10), ...original.slice(15)].join("\n"),
      '- heading "Completely new page"',
      "",
    ];
    for (const variant of variants) {
      const first = yield* observations.observe("agent-a", snapshot(tree), {});
      const next = yield* observations.observe("agent-a", snapshot(variant), {
        since: first.snapshotId!,
      });
      const full = yield* observations.observe("agent-a", snapshot(variant), {});
      expect(next.tree ?? applied(first.tree!, next.changes!)).toBe(full.tree);
    }
    const first = yield* observations.observe("agent-a", snapshot(tree), {});
    const renamed = yield* observations.observe(
      "agent-a",
      { ...snapshot(tree), title: "Updated title", loading: true },
      { since: first.snapshotId! },
    );
    // The same tree under a new title: only the title and that it loads are news.
    expect(renamed).toEqual({ title: "Updated title", loading: true, unchanged: true });
  }).pipe(Effect.provide(BrowserObservations.layer.pipe(Layer.provide(NodeCrypto.layer)))),
);

it.effect(
  "never shares diff baselines between authenticated sessions, tabs, or observation options",
  () =>
    Effect.gen(function* () {
      const observations = yield* BrowserObservations.BrowserObservations;
      const first = yield* observations.observe("agent-a", snapshot(tree), {});
      for (const [namespace, page, options] of [
        ["agent-b", snapshot(tree), {}],
        ["agent-a", snapshot(tree, "tab-b"), {}],
        ["agent-a", snapshot(tree), { mode: "full" as const }],
        ["agent-a", snapshot(tree), { maxChars: 2000 }],
      ] as const) {
        const next = yield* observations.observe(namespace, page, {
          ...options,
          since: first.snapshotId!,
        });
        expect(next.tree).toBeDefined();
        expect(next.unchanged).toBeUndefined();
        expect(next.changes).toBeUndefined();
      }
    }).pipe(Effect.provide(BrowserObservations.layer.pipe(Layer.provide(NodeCrypto.layer)))),
);

it.effect("expires baselines and safely falls back after eviction or an unknown ID", () =>
  Effect.gen(function* () {
    const observations = yield* BrowserObservations.BrowserObservations;
    const first = yield* observations.observe("agent-a", snapshot(tree), {});
    yield* TestClock.adjust("16 minutes");
    expect(yield* observations.observeActionChange("agent-a", snapshot(tree))).toBeUndefined();
    expect(
      (yield* observations.observe("agent-a", snapshot(tree), { since: first.snapshotId! })).tree,
    ).toBe(tree);
    for (let i = 0; i < 130; i++)
      yield* observations.observe("agent-a", snapshot(`${tree}\n- text: ${i}`), {});
    expect(
      (yield* observations.observe("agent-a", snapshot(tree), { since: first.snapshotId! })).tree,
    ).toBe(tree);
    expect(
      (yield* observations.observe("agent-a", snapshot(tree), { since: "unknown" })).tree,
    ).toBe(tree);
  }).pipe(Effect.provide(BrowserObservations.layer.pipe(Layer.provide(NodeCrypto.layer)))),
);

it.effect(
  "preserves semantic context, states, controls and frames while removing layout noise",
  () =>
    Effect.gen(function* () {
      const observations = yield* BrowserObservations.BrowserObservations;
      const raw =
        '- generic [ref=t3-p-e1]:\n  - heading "Invoice" [level=1]\n  - paragraph: Amount due $123\n  - status: Payment failed\n  - button "Pay" [disabled] [ref=t3-p-e2] [box=1,2,3,4]\n  - iframe:\n    - textbox "Card" [ref=t3-p-f1e1]';
      const compact = yield* observations.observe("agent-a", snapshot(raw), {});
      expect(compact.tree).not.toContain("generic");
      expect(compact.tree).not.toContain("[box=");
      for (const meaning of [
        "Invoice",
        "$123",
        "Payment failed",
        "[disabled]",
        "t3-p-e2",
        "t3-p-f1e1",
      ])
        expect(compact.tree).toContain(meaning);
      expect((yield* observations.observe("agent-a", snapshot(raw), { mode: "full" })).tree).toBe(
        raw,
      );
    }).pipe(Effect.provide(BrowserObservations.layer.pipe(Layer.provide(NodeCrypto.layer)))),
);

it.effect(
  "keeps table values and column order once, with refs for controls and full-mode fallback",
  () =>
    Effect.gen(function* () {
      const observations = yield* BrowserObservations.BrowserObservations;
      const raw =
        '- table [ref=t3-p-e1]:\n  - row "Plan Price Choose" [ref=t3-p-e2]:\n    - columnheader "Plan" [ref=t3-p-e3]\n    - columnheader "Price" [ref=t3-p-e4]\n    - columnheader "Choose" [ref=t3-p-e5]\n  - row "Pro $123 Buy" [ref=t3-p-e6]:\n    - cell "Pro" [ref=t3-p-e7]\n    - cell "$123" [ref=t3-p-e8]\n    - button "Buy" [ref=t3-p-e9]';
      const compact = yield* observations.observe("agent-a", snapshot(raw), {});
      expect(compact.tree?.match(/\$123/g)).toHaveLength(1);
      expect(compact.tree).toBe(
        [
          "- table:",
          "  - columnheaders: Plan | Price | Choose",
          "  - row:",
          '    - cell "Pro"',
          '    - cell "$123"',
          '    - button "Buy" [ref=t3-p-e9]',
        ].join("\n"),
      );
      expect(compact.tree).toContain('button "Buy" [ref=t3-p-e9]');
      expect(compact.tree).not.toContain("t3-p-e8");
      const full = yield* observations.observe("agent-a", snapshot(raw), { mode: "full" });
      expect(full.tree).toBe(raw);
    }).pipe(Effect.provide(BrowserObservations.layer.pipe(Layer.provide(NodeCrypto.layer)))),
);

it.effect(
  "bounds unicode and hostile metadata, reports omissions, and excludes logs unless requested",
  () =>
    Effect.gen(function* () {
      const observations = yield* BrowserObservations.BrowserObservations;
      const page = {
        ...snapshot(`${tree}\n${"界".repeat(30_000)}`),
        title: "\u0000".repeat(100_000),
        url: "\u0000".repeat(100_000),
        consoleEntries: Array.from({ length: 100 }, () => ({
          level: "界".repeat(100_000),
          text: "界".repeat(100_000),
          timestamp: "t",
        })),
      };
      const normal = yield* observations.observe("agent-a", page, {});
      expect(normal.diagnostics).toBeUndefined();
      const detailed = yield* observations.observe("agent-a", page, {
        includeDiagnostics: true,
        maxChars: 20_000,
      });
      for (const result of [normal, detailed]) {
        expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeLessThanOrEqual(20_000);
        expect(result.tree).toContain("t3-page-e0");
        expect(result.omitted?.length).toBeGreaterThan(0);
        expect(result).not.toHaveProperty("screenshot");
        expect(result).not.toHaveProperty("visibleText");
      }
      expect(detailed.diagnostics?.console.length).toBeLessThanOrEqual(8);
    }).pipe(Effect.provide(BrowserObservations.layer.pipe(Layer.provide(NodeCrypto.layer)))),
);

it.effect("reports an action's page change against the caller's latest snapshot", () =>
  Effect.gen(function* () {
    const observations = yield* BrowserObservations.BrowserObservations;
    // Nothing to diff against until the caller has looked at the tab.
    expect(yield* observations.observeActionChange("agent-a", snapshot(tree))).toBeUndefined();

    const first = yield* observations.observe("agent-a", snapshot(tree), { mode: "interactive" });
    const clicked = tree.replace('"Account 3"', '"Account 3 (saved)"');
    const change = yield* observations.observeActionChange("agent-a", snapshot(clicked));
    expect(change).toEqual({
      snapshotId: expect.any(String),
      changes: '@3 -1\n- button "Account 3 (saved)" [ref=t3-page-e3]',
    });
    expect(applied(first.tree!, change!.changes!)).toBe(clicked);
    // Another caller or tab has its own baseline.
    expect(yield* observations.observeActionChange("agent-b", snapshot(clicked))).toBeUndefined();
    expect(
      yield* observations.observeActionChange("agent-a", snapshot(clicked, "tab-b")),
    ).toBeUndefined();

    // The next action diffs against the change the caller just saw.
    const again = yield* observations.observeActionChange("agent-a", snapshot(clicked));
    expect(again).toEqual({ unchanged: true });
    expect(
      yield* observations.observe("agent-a", snapshot(clicked), {
        mode: "interactive",
        since: change!.snapshotId!,
      }),
    ).toEqual({ unchanged: true });

    // A rewritten page is left for a snapshot, and the baseline stays the one the caller saw.
    const rewritten = Array.from(
      { length: 200 },
      (_, i) => `- link "Result number ${i} with a long title" [ref=t3-page-r${i}]`,
    ).join("\n");
    const large = yield* observations.observeActionChange("agent-a", snapshot(rewritten));
    expect(large).toEqual({ note: "The page changed a lot; take a snapshot to see it." });
    // An action that leads to another page always says where to.
    const moved = yield* observations.observeActionChange("agent-a", {
      ...snapshot(rewritten),
      url: "https://example.test/results",
      title: "Results",
    });
    expect(moved).toMatchObject({ url: "https://example.test/results", title: "Results" });
    const after = yield* observations.observeActionChange("agent-a", snapshot(clicked));
    expect(after).toEqual({
      url: "https://example.test/account",
      title: "Account",
      unchanged: true,
    });
  }).pipe(Effect.provide(BrowserObservations.layer.pipe(Layer.provide(NodeCrypto.layer)))),
);

it.effect("shows a short changed page even when a patch would be longer", () =>
  Effect.gen(function* () {
    const observations = yield* BrowserObservations.BrowserObservations;
    yield* observations.observe("agent-a", snapshot('- button "Save" [ref=e1]'), {});
    const saved = snapshot("- status: Saved");
    const change = yield* observations.observeActionChange("agent-a", saved);
    expect(change).toMatchObject({ tree: "- status: Saved" });
    expect(change?.snapshotId).toBeDefined();
    expect(yield* observations.observeActionChange("agent-a", saved)).toEqual({ unchanged: true });
  }).pipe(Effect.provide(BrowserObservations.layer.pipe(Layer.provide(NodeCrypto.layer)))),
);

it.effect("clamps maxChars into 500-20000 and reports the clamp only when applied", () =>
  Effect.gen(function* () {
    const observations = yield* BrowserObservations.BrowserObservations;
    const low = yield* observations.observe("agent-a", snapshot(tree), { maxChars: 300 });
    expect(low.tree!.length).toBeLessThanOrEqual(500);
    expect(low.tree!.length).toBeGreaterThan(300);
    expect(low.omitted).toContain("maxChars clamped to 500");

    // Subsequent action diff reuses the clamped budget without repeating the clamp note.
    const same = yield* observations.observe("agent-a", snapshot(tree), {
      since: low.snapshotId!,
      maxChars: 500,
    });
    expect(same.unchanged).toBe(true);
    expect(same.omitted ?? []).not.toContain("maxChars clamped to 500");

    const high = yield* observations.observe("agent-a", snapshot('- button "Ok" [ref=e1]'), {
      maxChars: 80_000,
    });
    expect(high.omitted).toEqual(["maxChars clamped to 20000"]);

    const exact = yield* observations.observe("agent-a", snapshot('- button "Ok" [ref=e1]'), {
      maxChars: 500,
    });
    expect(exact.omitted).toBeUndefined();
  }).pipe(Effect.provide(BrowserObservations.layer.pipe(Layer.provide(NodeCrypto.layer)))),
);

it.effect("folds what a table row or a wrapper only says into one line", () =>
  Effect.gen(function* () {
    const observations = yield* BrowserObservations.BrowserObservations;
    const raw = [
      "- table [ref=e1]:",
      '  - row "Machine Chats Status" [ref=e2]:',
      '    - columnheader "Machine" [ref=e3]',
      '    - columnheader "Chats" [ref=e4]',
      '    - columnheader "Status" [ref=e5]',
      '  - row "Mac Online" [ref=e6]:',
      '    - cell "Mac" [ref=e7]',
      "    - cell [ref=e8]",
      '    - cell "Online" [ref=e9]:',
      "      - generic [ref=e10]: Online",
      '  - row "a | b 2" [ref=e11]:',
      '    - cell "a | b" [ref=e12]',
      '    - cell "2" [ref=e13]',
      '- switch "Keep awake" [checked] [ref=e14] [cursor=pointer]',
      "- checkbox [checked] [ref=e15]",
      '- switch "Beta" [ref=e16] [cursor=pointer]',
      "- checkbox [checked] [ref=e17]",
      '- combobox "Workspace" [ref=e18]:',
      "  - generic [ref=e19]: Current checkout",
      "- generic [ref=e20]: ·",
      "- generic [ref=e21]: '*'",
      "- status [ref=e22]",
      "- dialog [ref=e23]",
    ].join("\n");
    const compact = yield* observations.observe("agent-a", snapshot(raw), {});
    expect(compact.tree).toBe(
      [
        "- table:",
        "  - columnheaders: Machine | Chats | Status",
        // The empty cell keeps its place, so each value stays under its heading.
        "  - row: Mac |  | Online",
        // A cell with the divider in it is not folded.
        "  - row:",
        '    - cell "a | b"',
        '    - cell "2"',
        // The hidden field of the switch says the same again; one in another state does not.
        '- switch "Keep awake" [checked] [ref=e14]',
        '- switch "Beta" [ref=e16]',
        "- checkbox [checked] [ref=e17]",
        '- combobox "Workspace" [ref=e18]: Current checkout',
        "- generic: '*'",
        "- dialog",
      ].join("\n"),
    );
    const interactive = yield* observations.observe("agent-a", snapshot(raw), {
      mode: "interactive",
    });
    expect(interactive.tree).not.toContain("Machine");
    expect(interactive.tree).toContain('switch "Beta" [ref=e16]');
  }).pipe(Effect.provide(BrowserObservations.layer.pipe(Layer.provide(NodeCrypto.layer)))),
);

it.effect("names a page once per caller and tab, and again after a while", () =>
  Effect.gen(function* () {
    const observations = yield* BrowserObservations.BrowserObservations;
    const url = "https://example.test/account";
    expect(yield* observations.newUrl("agent-a", "tab-a", url)).toBe(url);
    expect(yield* observations.newUrl("agent-a", "tab-a", url)).toBeUndefined();
    expect(yield* observations.newUrl("agent-a", "tab-a", undefined)).toBeUndefined();
    expect(yield* observations.newUrl("agent-b", "tab-a", url)).toBe(url);
    expect(yield* observations.newUrl("agent-a", "tab-b", url)).toBe(url);
    // A person or the page itself went elsewhere, and back.
    expect(yield* observations.newUrl("agent-a", "tab-a", `${url}/2`)).toBe(`${url}/2`);
    expect(yield* observations.newUrl("agent-a", "tab-a", url)).toBe(url);
    // A snapshot names the page too.
    yield* observations.observe("agent-c", snapshot(tree), {});
    expect(yield* observations.newUrl("agent-c", "tab-a", url)).toBeUndefined();
    yield* TestClock.adjust("10 minutes");
    expect(yield* observations.newUrl("agent-a", "tab-a", url)).toBeUndefined();
    yield* TestClock.adjust("6 minutes");
    expect(yield* observations.newUrl("agent-a", "tab-a", url)).toBe(url);
  }).pipe(Effect.provide(BrowserObservations.layer.pipe(Layer.provide(NodeCrypto.layer)))),
);

it.effect("sends the whole tree when a line of the page reads like the start of a change", () =>
  Effect.gen(function* () {
    const observations = yield* BrowserObservations.BrowserObservations;
    const text = (last: string) => ({
      ...snapshot(""),
      accessibilityTree: undefined,
      visibleText: `${tree}\n${last}`,
    });
    const first = yield* observations.observe("agent-a", text("before"), {});
    const next = yield* observations.observe("agent-a", text("@1 -1"), {
      since: first.snapshotId!,
    });
    expect(next.changes).toBeUndefined();
    expect(next.tree).toContain("@1 -1");
  }).pipe(Effect.provide(BrowserObservations.layer.pipe(Layer.provide(NodeCrypto.layer)))),
);

it.effect(
  "reports loading finishing, re-tells expired page identity on actions, and clears title on navigation",
  () =>
    Effect.gen(function* () {
      const observations = yield* BrowserObservations.BrowserObservations;
      const page = snapshot(tree);
      // A loading page that finishes with the same tree must say loading is false, not only unchanged.
      const loading = yield* observations.observe("agent-load", { ...page, loading: true }, {});
      expect(loading.loading).toBe(true);
      const settled = yield* observations.observe(
        "agent-load",
        { ...page, loading: false },
        {
          since: loading.snapshotId!,
        },
      );
      expect(settled).toEqual({ loading: false, unchanged: true });
      // Once told it stopped loading, a later unchanged check omits loading again.
      expect(
        yield* observations.observe(
          "agent-load",
          { ...page, loading: false },
          {
            since: loading.snapshotId!,
          },
        ),
      ).toEqual({ unchanged: true });

      // An action after the 15-minute place TTL still re-tells url and title while the baseline lives.
      yield* observations.newUrl("agent-ttl", "tab-a", page.url, page.title);
      yield* TestClock.adjust("2 minutes");
      yield* observations.observe("agent-ttl", page, {});
      yield* TestClock.adjust("14 minutes");
      expect(yield* observations.observeActionChange("agent-ttl", page)).toEqual({
        url: page.url,
        title: page.title,
        unchanged: true,
      });

      // Navigating to a new URL clears the earlier page's title, even if the new page later reuses it.
      const first = yield* observations.observe("agent-nav", page, {});
      yield* observations.newUrl("agent-nav", "tab-a", "https://example.test/other", "Other");
      expect(
        yield* observations.observe(
          "agent-nav",
          { ...page, url: "https://example.test/other", title: page.title },
          { since: first.snapshotId! },
        ),
      ).toEqual({ title: page.title, unchanged: true });
    }).pipe(Effect.provide(BrowserObservations.layer.pipe(Layer.provide(NodeCrypto.layer)))),
);

it.effect(
  "keeps focused switches deduped and leaves cells with leading or trailing pipes unfolded",
  () =>
    Effect.gen(function* () {
      const observations = yield* BrowserObservations.BrowserObservations;
      const raw = [
        "- table [ref=e1]:",
        '  - row "Host Note Status" [ref=e2]:',
        '    - columnheader "Host" [ref=e3]',
        '    - columnheader "Note" [ref=e4]',
        '    - columnheader "Status" [ref=e5]',
        '  - row "Pi | lead Idle" [ref=e6]:',
        '    - cell "Pi" [ref=e7]',
        '    - cell "| lead" [ref=e8]',
        '    - cell "Idle" [ref=e9]',
        '  - row "Box trail | Idle" [ref=e10]:',
        '    - cell "Box" [ref=e11]',
        '    - cell "trail |" [ref=e12]',
        '    - cell "Idle" [ref=e13]',
        '- switch "Keep awake" [checked] [active] [ref=e14]',
        "- checkbox [checked] [ref=e15]",
      ].join("\n");
      const compact = yield* observations.observe("agent-a", snapshot(raw), {});
      expect(compact.tree).toBe(
        [
          "- table:",
          "  - columnheaders: Host | Note | Status",
          "  - row:",
          '    - cell "Pi"',
          '    - cell "| lead"',
          '    - cell "Idle"',
          "  - row:",
          '    - cell "Box"',
          '    - cell "trail |"',
          '    - cell "Idle"',
          '- switch "Keep awake" [checked] [active] [ref=e14]',
        ].join("\n"),
      );
    }).pipe(Effect.provide(BrowserObservations.layer.pipe(Layer.provide(NodeCrypto.layer)))),
);
