import { expect, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient } from "effect/http";
import { vi } from "vite-plus/test";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ApiKeyStore from "../secrets/ApiKeyStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import type { Post } from "./schema.ts";
import * as XPostReader from "./XPostReader.ts";
import * as XSearch from "./XSearch.ts";
import { layerXSearch } from "./XSearch.testkit.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const reply = encodeJson({
  data: [
    {
      id: "2120186956642468232",
      author_id: "3980735590",
      created_at: "2026-11-10T16:08:56.000Z",
      text: "Carbon &amp; Argon are out",
      public_metrics: {
        like_count: 157,
        retweet_count: 11,
        reply_count: 19,
        impression_count: 6012,
      },
    },
    {
      id: "2120186517435900071",
      author_id: "3980735590",
      text: "cut short",
      note_tweet: { text: "The whole long post" },
    },
  ],
  includes: { users: [{ id: "3980735590", name: "TestingCatalog", username: "testingcatalog" }] },
  meta: { result_count: 2 },
});

const grok = (answer: Effect.Effect<string, ProviderDriverError>) =>
  Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
    listInstances: Effect.succeed([
      { enabled: true, xSearch: () => answer } as unknown as ProviderInstance,
    ]),
  });
const key = (value: string | undefined) =>
  Layer.mock(ApiKeyStore.ApiKeyStore)({
    shared: () => Effect.succeed(value === undefined ? undefined : Redacted.make(value)),
  });
const noGrok = Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
  listInstances: Effect.succeed([]),
});
const unreadable = Layer.mock(XPostReader.XPostReader)({
  read: () => Effect.fail(new XPostReader.XPostReadError({ reason: "unavailable" })),
});
const search = (
  query: string,
  saved: ReturnType<typeof key>,
  searcher: ReturnType<typeof grok>,
  fetch: typeof globalThis.fetch = async () => new Response("unused", { status: 500 }),
  deep?: boolean,
  reader: Layer.Layer<XPostReader.XPostReader> = unreadable,
  balanceAccounts = false,
) =>
  Effect.gen(function* () {
    return yield* (yield* XSearch.XSearch).search(query, deep);
  }).pipe(
    Effect.provide(
      layerXSearch.pipe(
        Layer.provide(
          Layer.mergeAll(saved, searcher, reader, ServerSettings.layerTest({ balanceAccounts })),
        ),
      ),
    ),
    Effect.provideService(FetchHttpClient.Fetch, fetch),
  );

it("turns an X search into an API request", () => {
  const url = new URL(
    XSearch.xApiSearchUrl(
      'from:xai  "grok 5" since:2026-11-08 until:2026-11-10',
      DateTime.makeUnsafe("2026-11-12T15:00:00Z"),
    ),
  );
  expect(url.origin + url.pathname).toBe("https://api.x.com/2/tweets/search/recent");
  expect(url.searchParams.get("query")).toBe('from:xai "grok 5" -is:retweet');
  expect(url.searchParams.get("start_time")).toBe("2026-11-08T00:00:00Z");
  expect(url.searchParams.get("end_time")).toBe("2026-11-10T00:00:00Z");
  expect(url.searchParams.get("max_results")).toBe("10");
  expect(new URL(XSearch.xApiSearchUrl("grok is:retweet", NOW)).searchParams.get("query")).toBe(
    "grok is:retweet",
  );
});

it("leaves a bound X would refuse to its default: exactly a week ago, or a day still to come", () => {
  const bounds = (query: string, archive = false) => {
    const { searchParams } = new URL(
      XSearch.xApiSearchUrl(query, DateTime.makeUnsafe("2026-11-12T15:00:00Z"), archive),
    );
    return [searchParams.get("start_time"), searchParams.get("end_time")];
  };
  // Midnight of 11-05 is more than seven days before 3 PM on 11-12.
  expect(bounds("grok since:2026-11-05 until:2026-11-13")).toEqual([null, null]);
  expect(bounds("grok since:2026-11-06 until:2026-11-12")).toEqual([
    "2026-11-06T00:00:00Z",
    "2026-11-12T00:00:00Z",
  ]);
  expect(bounds("grok since:2026-11-05 until:2026-11-13", true)).toEqual([
    "2026-11-05T00:00:00Z",
    null,
  ]);
});

it("renders API posts with author, time, counts, full text and link", () => {
  expect(XSearch.renderXApiPosts(reply)).toBe(
    [
      "@testingcatalog (TestingCatalog) · 2026-11-10 16:08 UTC · 157 likes, 11 reposts, 19 replies, 6012 views",
      "Carbon & Argon are out",
      "https://x.com/testingcatalog/status/2120186956642468232",
      "",
      "@testingcatalog (TestingCatalog)",
      "The whole long post",
      "https://x.com/testingcatalog/status/2120186517435900071",
    ].join("\n"),
  );
  expect(XSearch.renderXApiPosts("not json")).toBeUndefined();
});

it.effect("uses the paid recent endpoint when no Grok searcher is enabled", () =>
  Effect.gen(function* () {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(reply));
    const posts = yield* search("from:testingcatalog", key(" fake-bearer "), noGrok, fetch);
    expect(posts).toContain("https://x.com/testingcatalog/status/2120186956642468232");
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toContain("query=from%3Atestingcatalog+-is%3Aretweet");
    expect(init?.headers).toMatchObject({ authorization: "Bearer fake-bearer" });
  }),
);

it.effect("answers ordinary and empty searches without reading a key or calling the X API", () =>
  Effect.gen(function* () {
    const shared = vi.fn(() => Effect.succeed(Redacted.make("fixture")));
    const saved = Layer.mock(ApiKeyStore.ApiKeyStore)({ shared });
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(reply));
    for (const answer of ["@xai · Grok result", "No matching posts on X."]) {
      const fromGrok = grok(Effect.succeed(answer));
      expect(yield* search("grok", saved, fromGrok, fetch)).toContain(answer);
      expect(yield* search("grok", saved, fromGrok, fetch, true)).toContain(answer);
    }
    expect(shared).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  }),
);

it.effect("keeps an empty recent API response when Grok is disabled", () =>
  Effect.gen(function* () {
    const disabled = vi.fn(() => Effect.succeed("disabled"));
    const registry = Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
      listInstances: Effect.succeed([
        { enabled: false, xSearch: disabled },
        { enabled: true },
      ] as unknown as ProviderInstance[]),
    });
    const nothing = vi.fn<typeof globalThis.fetch>(
      async () => new Response(encodeJson({ meta: { result_count: 0 } })),
    );
    const posts = yield* search("zzqx", key("k"), registry, nothing);
    expect(disabled).not.toHaveBeenCalled();
    expect(nothing).toHaveBeenCalledTimes(1);
    expect(posts).toContain("No posts in the last 7 days.");
  }),
);

const failedSearch = (account: string) =>
  Effect.fail(
    new ProviderDriverError({
      driver: ProviderDriverKind.make("grok"),
      instanceId: ProviderInstanceId.make(account),
      detail: "Unavailable",
    }),
  );

it.effect(
  "charges at most once and only after all Grok accounts fail, including both history windows",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-26T19:00:00Z"));
      const attempts: string[] = [];
      const accounts = Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
        listInstances: Effect.succeed(
          ["first", "second"].map(
            (name) =>
              ({
                enabled: true,
                xSearch: (q: string) =>
                  Effect.suspend(() => {
                    attempts.push(name + (q.includes("until:") ? "-older" : "-recent"));
                    return failedSearch(name);
                  }),
              }) as unknown as ProviderInstance,
          ),
        ),
      });
      const fetch = vi.fn<typeof globalThis.fetch>(async () => {
        attempts.push("api");
        return new Response(reply);
      });
      for (const deep of [false, true]) {
        attempts.length = 0;
        fetch.mockClear();
        const posts = yield* search("from:a", key("k"), accounts, fetch, deep, unreadable, true);
        expect(posts).toContain("Carbon & Argon");
        expect(attempts.at(-1)).toBe("api");
        expect(attempts.slice(0, -1).sort()).toEqual(
          deep
            ? ["first-older", "first-recent", "second-older", "second-recent"]
            : ["first-recent", "second-recent"],
        );
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(new URL(String(fetch.mock.calls[0]?.[0])).pathname).toBe(
          deep ? "/2/tweets/search/all" : "/2/tweets/search/recent",
        );
      }
    }),
);

it.effect("keeps partial history results, including empty ones, without a paid search", () =>
  Effect.gen(function* () {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(reply));
    for (const olderWorks of [false, true]) {
      const registry = Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
        listInstances: Effect.succeed([
          {
            enabled: true,
            xSearch: (q: string) =>
              q.includes("until:") === olderWorks
                ? Effect.succeed("No matching posts on X.")
                : failedSearch("first"),
          } as unknown as ProviderInstance,
        ]),
      });
      const posts = yield* search("from:a", key("k"), registry, fetch, true);
      expect(posts).toContain("No matching posts on X.");
      expect(posts).toContain("Unavailable");
    }
    expect(fetch).not.toHaveBeenCalled();
  }),
);

it.effect("reports an invalid or offline backup without repeating the paid call", () =>
  Effect.gen(function* () {
    const errorReply = encodeJson({ meta: { result_count: 0 }, errors: [{ title: "refused" }] });
    for (const body of ["invalid json", "{}", errorReply, undefined]) {
      const fetch = vi.fn<typeof globalThis.fetch>(async () => {
        if (body === undefined) throw new TypeError("offline");
        return new Response(body);
      });
      const failure = yield* search("from:a", key("k"), grok(failedSearch("first")), fetch).pipe(
        Effect.flip,
      );
      expect(failure._tag).toBe("XSearchError");
      if (failure._tag === "XSearchError") {
        expect(failure.detail).toContain("Unavailable");
        expect(failure.detail).toContain("X API");
      }
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  }),
);

it.effect("reports the cause when no provider can answer", () =>
  Effect.gen(function* () {
    const failing = grok(
      Effect.fail(
        new ProviderDriverError({
          driver: ProviderDriverKind.make("grok"),
          instanceId: ProviderInstanceId.make("grok"),
          detail: "The X search timed out.",
        }),
      ),
    );
    expect(yield* search("grok", key(undefined), failing).pipe(Effect.flip)).toMatchObject({
      reason: "failed",
      message: "The X search timed out.",
    });
    expect(
      yield* search("grok", key("k"), noGrok, async () => new Response("{}", { status: 401 })).pipe(
        Effect.flip,
      ),
    ).toMatchObject({ reason: "failed", message: "The X API refused the search (HTTP 401)." });
    expect(yield* search("grok", key(undefined), noGrok).pipe(Effect.flip)).toMatchObject({
      reason: "unavailable",
      message: XSearch.X_SEARCH_UNAVAILABLE,
    });
    expect(
      yield* search("grok", key(undefined), noGrok, undefined, true).pipe(Effect.flip),
    ).toMatchObject({
      reason: "unavailable",
      message: XSearch.X_SEARCH_UNAVAILABLE,
    });
    const noCredits = async () => new Response("{}", { status: 402 });
    expect(
      yield* search("grok", key("k"), noGrok, noCredits, true).pipe(Effect.flip),
    ).toMatchObject({
      reason: "failed",
      message: "The X API account is out of credits (HTTP 402).",
    });
  }),
);

const NOW = DateTime.makeUnsafe("2026-11-26T19:00:00Z");

it("sends history searches to the archive from X's first post unless since: says otherwise", () => {
  const all = new URL(XSearch.xApiSearchUrl("from:examplenews nemotron", NOW, true));
  expect(all.origin + all.pathname).toBe("https://api.x.com/2/tweets/search/all");
  expect(all.searchParams.get("start_time")).toBe("2006-03-21T00:00:00Z");
  const bounded = new URL(XSearch.xApiSearchUrl("nemotron since:2026-11-01", NOW, true));
  expect(bounded.searchParams.get("start_time")).toBe("2026-11-01T00:00:00Z");
  expect(XSearch.isXHistorySearch("nemotron", NOW, true)).toBe(true);
  expect(XSearch.isXHistorySearch("nemotron since:2026-11-01", NOW)).toBe(true);
  expect(XSearch.isXHistorySearch("nemotron since:2026-11-22", NOW)).toBe(false);
  expect(XSearch.isXHistorySearch("nemotron", NOW)).toBe(false);
  expect(XSearch.isXHistorySearch("nemotron until:2026-11-01", NOW)).toBe(true);
  expect(XSearch.isXHistorySearch("nemotron until:2026-11-25", NOW)).toBe(false);
});

it("adds a Grok search ending six days back unless the bounds already settle the index", () => {
  expect(XSearch.grokXSearchQueries("from:a nemotron", NOW)).toEqual([
    "from:a nemotron since:2026-11-19",
    "from:a nemotron until:2026-11-20",
  ]);
  expect(XSearch.grokXSearchQueries("x since:2026-11-01 until:2026-11-25", NOW)).toEqual([
    "x since:2026-11-01 until:2026-11-25",
    "x since:2026-11-01 until:2026-11-20",
  ]);
  expect(XSearch.grokXSearchQueries("x until:2026-11-10", NOW)).toEqual(["x until:2026-11-10"]);
  expect(XSearch.grokXSearchQueries("x since:2026-11-22", NOW)).toEqual(["x since:2026-11-22"]);
});

it.effect("uses the paid archive only as backup for a history query", () =>
  Effect.gen(function* () {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(reply));
    const posts = yield* search("from:testingcatalog", key("k"), noGrok, fetch, true);
    expect(posts).not.toContain("Last 7 days");
    expect(String(fetch.mock.calls[0]![0])).toContain("/2/tweets/search/all?");
  }),
);

it.effect("covers a deep Grok search with a last-week search and an archive search", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(DateTime.toEpochMillis(NOW));
    const queries: Array<string> = [];
    const searcher = Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
      listInstances: Effect.succeed([
        {
          enabled: true,
          xSearch: (query: string) =>
            Effect.sync(() => {
              queries.push(query);
              return query.includes("until:") ? "@a · Nov 18 post" : "@a · Nov 25 post";
            }),
        } as unknown as ProviderInstance,
      ]),
    });
    const empty = async () => new Response(encodeJson({ meta: { result_count: 0 } }));
    const posts = yield* search("from:a nemotron", key("k"), searcher, empty, true);
    expect(queries.toSorted()).toEqual([
      "from:a nemotron since:2026-11-19",
      "from:a nemotron until:2026-11-20",
    ]);
    expect(posts).toBe(
      ["Last 7 days:", "@a · Nov 25 post", "", "Before 2026-11-20:", "@a · Nov 18 post"].join("\n"),
    );
    const failing = grok(
      Effect.fail(
        new ProviderDriverError({
          driver: ProviderDriverKind.make("grok"),
          instanceId: ProviderInstanceId.make("grok"),
          detail: "The X search timed out.",
        }),
      ),
    );
    expect(
      yield* search("from:a nemotron", key(undefined), failing, undefined, true).pipe(Effect.flip),
    ).toMatchObject({ message: "The X search timed out." });
  }),
);

it("finds each distinct post link in a Grok answer and bounds fan-out", () => {
  expect(
    XSearch.xPostLinks(
      [
        "https://x.com/examplenews/status/2123181195538128898",
        "https://twitter.com/i/web/status/2122876371604996462 and again",
        "https://x.com/examplenews/status/2123181195538128898",
      ].join("\n"),
    ),
  ).toEqual([
    { id: "2123181195538128898", url: "https://x.com/examplenews/status/2123181195538128898" },
    { id: "2122876371604996462", url: "https://twitter.com/i/web/status/2122876371604996462" },
  ]);
  const many = Array.from(
    { length: 60 },
    (_, i) => `https://x.com/a/status/${2000000000 + i}`,
  ).join("\n");
  expect(XSearch.xPostLinks(many).length).toBeLessThanOrEqual(25);
});

it.effect("reads ten linked posts in the time of the slowest", () =>
  Effect.gen(function* () {
    const reader = Layer.mock(XPostReader.XPostReader)({
      read: () =>
        Effect.sleep("3 seconds").pipe(
          Effect.andThen(Effect.fail(new XPostReader.XPostReadError({ reason: "timeout" }))),
        ),
    });
    const links = Array.from({ length: 10 }, (_, i) => `https://x.com/a/status/${1111111111 + i}`);
    const running = yield* search(
      "from:a",
      key(undefined),
      grok(Effect.succeed(links.join("\n"))),
      undefined,
      false,
      reader,
    ).pipe(Effect.forkChild);
    yield* TestClock.adjust("3 seconds");
    expect(running.pollUnsafe()).toBeDefined();
    expect(yield* Fiber.join(running)).toContain(links[9]);
  }),
);

it.effect("reads the posts Grok links to, keeping the link of one it can't read", () =>
  Effect.gen(function* () {
    const read = vi.fn((input: { readonly url: string }) =>
      input.url.endsWith("/1111111111")
        ? Effect.fail(new XPostReader.XPostReadError({ reason: "unavailable" }))
        : Effect.succeed({
            author: { name: "Example News", handle: "examplenews" },
            createdAt: "2026-11-18T22:26:58.000Z",
            counts: { likes: 19, views: 1417 },
            text: "Nemotron 3.5 Decision 8B",
            url: input.url,
            source: "syndication",
            limits: "",
          } as unknown as Post & { limits: string }),
    );
    const reader = Layer.mock(XPostReader.XPostReader)({ read } as never);
    const links = grok(
      Effect.succeed(
        "https://x.com/examplenews/status/2123181195538128898\nhttps://x.com/a/status/1111111111",
      ),
    );
    const posts = yield* search(
      "from:examplenews nemotron",
      key(undefined),
      links,
      undefined,
      false,
      reader,
    );
    expect(posts).toBe(
      [
        "@examplenews (Example News) · 2026-11-18 22:26 UTC · 19 likes, 1417 views\nNemotron 3.5 Decision 8B\nhttps://x.com/examplenews/status/2123181195538128898",
        "https://x.com/a/status/1111111111",
        "Last 7 days only; deep: true searches all dates.",
      ].join("\n\n"),
    );
    expect(read).toHaveBeenCalledWith({
      url: "https://x.com/examplenews/status/2123181195538128898",
      thread: false,
      includeImages: false,
    });
  }),
);

const twoGrokAccounts = (balanceAccounts: boolean) =>
  Effect.gen(function* () {
    const read = vi.fn((input: { readonly url: string }) =>
      Effect.succeed({
        author: { name: "a", handle: "a" },
        text: "post",
        url: input.url,
        source: "syndication",
        limits: "",
      } as unknown as Post & { limits: string }),
    );
    const reader = Layer.mock(XPostReader.XPostReader)({ read } as never);
    const calls: Array<string> = [];
    const accounts = Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
      listInstances: Effect.succeed(
        ["first", "second"].map(
          (name) =>
            ({
              enabled: true,
              xSearch: () =>
                Effect.suspend(() => {
                  calls.push(name);
                  return name === "first"
                    ? Effect.fail(
                        new ProviderDriverError({
                          driver: ProviderDriverKind.make("grok"),
                          instanceId: ProviderInstanceId.make(name),
                          detail: "limit reached",
                        }),
                      )
                    : Effect.succeed("https://x.com/a/status/2222222222");
                }),
            }) as unknown as ProviderInstance,
        ),
      ),
    });
    const program = Effect.gen(function* () {
      const xSearch = yield* XSearch.XSearch;
      const first = yield* xSearch.search("from:a");
      const second = yield* xSearch.search("from:a");
      return [first, second];
    }).pipe(
      Effect.provide(
        layerXSearch.pipe(
          Layer.provide(
            Layer.mergeAll(
              key(undefined),
              accounts,
              reader,
              ServerSettings.layerTest({ balanceAccounts }),
            ),
          ),
        ),
      ),
      Effect.provideService(
        FetchHttpClient.Fetch,
        async () => new Response("unused", { status: 500 }),
      ),
    );
    return { result: yield* Effect.result(program), calls, read };
  });

it.effect(
  "with account balancing, reuses read posts and moves a failed search to the next account",
  () =>
    Effect.gen(function* () {
      const { result, calls, read } = yield* twoGrokAccounts(true);
      if (Result.isFailure(result)) throw new Error("the search failed");
      const [first, second] = result.success;
      expect(first).toContain("@a · post".replace(" · post", "\npost"));
      expect(second).toBe(first);
      expect(calls).toEqual(["first", "second", "second"]);
      expect(read).toHaveBeenCalledTimes(1);
    }),
);

it.effect("without account balancing, only the first Grok account searches", () =>
  Effect.gen(function* () {
    const { result, calls } = yield* twoGrokAccounts(false);
    expect(Result.isFailure(result)).toBe(true);
    expect(calls).toEqual(["first"]);
  }),
);

it.effect("tries every account and preserves each reason when none can serve a search", () =>
  Effect.gen(function* () {
    const accounts = Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
      listInstances: Effect.succeed(
        ["First", "Second", "Third"].map(
          (name) =>
            ({
              enabled: true,
              displayName: name,
              xSearch: (query: string) =>
                query.startsWith("served") && name === "Third"
                  ? Effect.succeed("third account result")
                  : Effect.fail(
                      new ProviderDriverError({
                        driver: ProviderDriverKind.make("grok"),
                        instanceId: ProviderInstanceId.make(name),
                        detail:
                          name === "Second"
                            ? "Account is at its weekly limit until Fri 6:51 PM EST."
                            : "Grok could not retrieve posts.",
                      }),
                    ),
            }) as unknown as ProviderInstance,
        ),
      ),
    });
    expect(
      yield* search("served", key(undefined), accounts, undefined, undefined, unreadable, true),
    ).toContain("third account result");
    const failure = yield* search(
      "failed",
      key(undefined),
      accounts,
      undefined,
      undefined,
      unreadable,
      true,
    ).pipe(Effect.flip);
    expect(failure).toMatchObject({
      detail:
        "First: Grok could not retrieve posts. Second: Account is at its weekly limit until Fri 6:51 PM EST. Third: Grok could not retrieve posts.",
    });
  }),
);

it.effect("asks the next account when one is stuck, and starts with the one that answered", () =>
  Effect.gen(function* () {
    const calls: Array<string> = [];
    const stopped: Array<string> = [];
    const accounts = Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
      listInstances: Effect.succeed(
        ["first", "second"].map(
          (name) =>
            ({
              enabled: true,
              instanceId: name,
              xSearch: () =>
                Effect.suspend(() => {
                  calls.push(name);
                  return name === "first"
                    ? Effect.never.pipe(
                        Effect.onInterrupt(() => Effect.sync(() => stopped.push(name))),
                      )
                    : Effect.succeed("@a · post");
                }),
            }) as unknown as ProviderInstance,
        ),
      ),
    });
    const posts = yield* Effect.gen(function* () {
      const xSearch = yield* XSearch.XSearch;
      const stuck = yield* Effect.forkChild(xSearch.search("from:a"));
      yield* TestClock.adjust("17 seconds");
      expect(calls).toEqual(["first"]);
      yield* TestClock.adjust("2 seconds");
      const answer = yield* Fiber.join(stuck);
      yield* xSearch.search("from:a");
      yield* xSearch.search("from:a");
      return answer;
    }).pipe(
      Effect.provide(
        layerXSearch.pipe(
          Layer.provide(
            Layer.mergeAll(
              key(undefined),
              accounts,
              unreadable,
              ServerSettings.layerTest({ balanceAccounts: true }),
            ),
          ),
        ),
      ),
      Effect.provideService(FetchHttpClient.Fetch, async () => new Response("", { status: 500 })),
    );
    expect(posts).toContain("@a · post");
    expect(stopped).toEqual(["first"]);
    expect(calls).toEqual(["first", "second", "second", "second"]);
  }),
);

const codex = (
  id: string,
  findLinks: (input: { readonly prompt: string }) => Effect.Effect<unknown, unknown>,
  auth = "authenticated",
) =>
  ({
    instanceId: ProviderInstanceId.make(id),
    enabled: true,
    snapshot: { getSnapshot: Effect.succeed({ auth: { status: auth } }) },
    textGeneration: { findLinks },
  }) as unknown as ProviderInstance;
const down = {
  instanceId: ProviderInstanceId.make("grok"),
  enabled: true,
  xSearch: () =>
    Effect.fail(
      new ProviderDriverError({
        driver: ProviderDriverKind.make("grok"),
        instanceId: ProviderInstanceId.make("grok"),
        detail: "Grok is down.",
      }),
    ),
} as unknown as ProviderInstance;
const accounts = (...instances: ReadonlyArray<ProviderInstance>) =>
  Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
    listInstances: Effect.succeed(instances),
  });

it.effect("finds posts on the web when neither Grok nor the X API answers", () =>
  Effect.gen(function* () {
    const older = "https://x.com/xai/status/2120186956642468232";
    const newer = "https://x.com/i/web/status/2135097185549070631";
    const prompts: Array<string> = [];
    const limited = vi.fn(() => Effect.fail("out of its limit"));
    const luna = codex("codex_work", ({ prompt }) => {
      prompts.push(prompt);
      return Effect.succeed({ links: [older, "https://example.com/other", newer] });
    });
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response("", { status: 402 }));
    const found = yield* search(
      'from:xai "grok 5" since:2026-11-01 -is:retweet',
      key("k"),
      accounts(
        down,
        codex("signed-out", () => Effect.die("It has no account."), "unauthenticated"),
        codex("codex", limited),
        luna,
      ),
      fetch,
      false,
      unreadable,
      true,
    );
    expect(found).toBe(
      `${newer}\n\n${older}\n\nFound by a web search, since X's own search is down: posts are missing, and some are older than asked.`,
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(limited).toHaveBeenCalledTimes(1);
    expect(prompts).toHaveLength(1);
    // As a plain question: X's own operators find nothing on the web.
    expect(prompts[0]).toContain(
      'has @xai posted on X (formerly Twitter) since 2026-11-01 about this: "grok 5"?',
    );
    expect(prompts[0]).toContain('starting with: site:x.com/xai/status "grok 5".');
    expect(prompts[0]).not.toMatch(/from:|since:|is:retweet/u);

    yield* search("grok 5", key(undefined), accounts(down, luna), undefined, true);
    expect(prompts[1]).toContain("What have people posted on X (formerly Twitter) lately about");
    expect(prompts[1]).toContain("starting with: site:x.com status grok 5.");
  }),
);

it.effect("looks on the web while another Grok still tries, and stops waiting for a late one", () =>
  Effect.gen(function* () {
    const at: Array<string> = [];
    const seconds = Effect.map(Clock.currentTimeMillis, (now) => now / 1000);
    const note = (what: string) => Effect.map(seconds, (now) => void at.push(`${what} ${now}`));
    const second = (answer: Effect.Effect<string, ProviderDriverError>) =>
      ({
        instanceId: ProviderInstanceId.make("grok_second"),
        enabled: true,
        xSearch: () => Effect.andThen(note("second"), answer),
      }) as unknown as ProviderInstance;
    const luna = codex("codex", () =>
      note("web").pipe(
        Effect.andThen(Effect.sleep("10 seconds")),
        Effect.as({ links: ["https://x.com/i/web/status/2135097185549070631"] }),
      ),
    );
    const timed = (answer: Effect.Effect<string, ProviderDriverError>) =>
      Effect.gen(function* () {
        at.length = 0;
        const from = yield* seconds;
        const running = yield* Effect.forkChild(
          search(
            "grok",
            key(undefined),
            accounts(down, second(answer), luna),
            undefined,
            false,
            unreadable,
            true,
          ),
        );
        yield* TestClock.adjust("60 seconds");
        const posts = yield* Fiber.join(running);
        return { posts, started: at.map((line) => line.replace(/ .*/u, "")), from };
      });
    // The web's search is under way while the second account tries, and is not waited for in turn.
    const failed = yield* timed(
      Effect.andThen(Effect.sleep("9 seconds"), failedSearch("grok_second")),
    );
    expect(failed.started.toSorted()).toEqual(["second", "web"]);
    expect(failed.posts).toContain("Found by a web search");
    // A good answer from Grok still wins when it is not late.
    expect(
      (yield* timed(Effect.sleep("20 seconds").pipe(Effect.as("@a · from Grok")))).posts,
    ).toContain("@a · from Grok");
    expect((yield* timed(Effect.never)).posts).toContain("Found by a web search");
  }),
);

it.effect("says why X's search failed when the web has nothing either", () =>
  Effect.gen(function* () {
    for (const findLinks of [
      () => Effect.succeed({ links: [] }),
      () => Effect.succeed({ links: ["https://example.com/a"] }),
      () => Effect.fail("offline"),
    ])
      expect(
        yield* Effect.flip(
          search("grok", key(undefined), accounts(down, codex("codex", findLinks))),
        ),
      ).toMatchObject({ detail: "grok: Grok is down." });
  }),
);

it.effect("does not try another Codex account for web search with balancing off", () =>
  Effect.gen(function* () {
    const first = vi.fn(() => Effect.fail("offline"));
    const second = vi.fn(() => Effect.succeed({ links: [] }));
    const searchers = accounts(down, codex("codex", first), codex("codex_work", second));
    yield* Effect.flip(search("news", key(undefined), searchers));
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
  }),
);

it.effect(
  "checks Grok dates on every recent search, including a cached post at the seven-day boundary",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(NOW));
      const url = "https://x.com/example/status/2111111111111111111";
      const missing = "https://x.com/example/status/2120186956642468232";
      const read = vi.fn(({ url: link }: { url: string }) =>
        link === missing
          ? Effect.fail(new XPostReader.XPostReadError({ reason: "unavailable" }))
          : Effect.succeed({
              url: link,
              author: { name: "Example", handle: "example" },
              createdAt: "2026-11-19T19:00:00.000Z",
              text: "At the boundary",
              source: "syndication" as const,
              limits: "",
            }),
      );
      const reader = Layer.mock(XPostReader.XPostReader)({ read });
      const paid = vi.fn<typeof globalThis.fetch>();
      yield* Effect.gen(function* () {
        const service = yield* XSearch.XSearch;
        const first = yield* service.search("from:example");
        expect(first).toContain("At the boundary");
        expect(first).not.toContain(missing);
        yield* TestClock.adjust(1);
        const later = yield* service.search("from:example");
        expect(later).not.toContain(url);
        expect(later).toContain("No posts in the last 7 days.");
        const archive = yield* service.search("from:example", true);
        expect(archive).toContain(url);
        expect(archive).toContain(missing);
        expect(archive.slice(0, archive.indexOf("Before "))).not.toContain(url);
        expect(read.mock.calls.filter(([input]) => input.url === url)).toHaveLength(1);
        expect(paid).not.toHaveBeenCalled();
      }).pipe(
        Effect.provide(
          layerXSearch.pipe(
            Layer.provide(
              Layer.mergeAll(
                key("k"),
                grok(Effect.succeed(url + "\n" + missing)),
                reader,
                ServerSettings.layerTest({}),
              ),
            ),
          ),
        ),
        Effect.provideService(FetchHttpClient.Fetch, paid),
      );
    }),
);

it.effect("drops Grok hits outside since and until even inside the last week", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(DateTime.toEpochMillis(NOW));
    const reader = Layer.mock(XPostReader.XPostReader)({
      read: ({ url }) =>
        Effect.succeed({
          url,
          author: { name: "Example", handle: "example" },
          createdAt: `2026-11-${url.slice(-2)}T00:00:00Z`,
          text: "post",
          source: "syndication" as const,
          limits: "",
        }),
    });
    const links = [21, 22, 23].map((day) => "https://x.com/example/status/12345" + day);
    const result = yield* search(
      "topic since:2026-11-22 until:2026-11-23",
      key(undefined),
      grok(Effect.succeed(links.join("\n"))),
      undefined,
      false,
      reader,
    );
    expect(result).toContain(links[1]);
    expect(result).not.toContain(links[0]);
    expect(result).not.toContain(links[2]);
  }),
);

it("cuts an essay among the results at a word and says where the rest is", () => {
  const post = (text: string): Post => ({
    url: "https://x.com/a/status/1",
    author: { name: "a", handle: "a" },
    source: "syndication",
    text,
  });
  const essay = "word ".repeat(1_000).trim();
  const [heading, text, quoted] = XSearch.renderSearchPost({
    ...post(essay),
    quoted: post(essay),
  }).split("\n");
  expect(heading).toBe("@a");
  expect(text).toMatch(/word… \(3\d{3} more characters in read_x_post\)$/u);
  expect(text!.length).toBeLessThan(1_300);
  expect(quoted!.length).toBeLessThan(1_320);
  const whole = "word ".repeat(300).trim();
  expect(XSearch.renderSearchPost(post(whole))).toContain(whole);
});

it.effect("interrupts the web look when a second Grok account answers in time", () =>
  Effect.gen(function* () {
    let webInterrupted = false;
    const second = {
      instanceId: ProviderInstanceId.make("grok_second"),
      enabled: true,
      xSearch: () => Effect.sleep("5 seconds").pipe(Effect.as("@a · second Grok")),
    } as unknown as ProviderInstance;
    const slowWeb = codex("codex", () =>
      Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => (webInterrupted = true)))),
    );
    const running = yield* Effect.forkChild(
      search(
        "grok",
        key(undefined),
        accounts(down, second, slowWeb),
        undefined,
        false,
        unreadable,
        true,
      ),
    );
    yield* TestClock.adjust("5 seconds");
    expect(yield* Fiber.join(running)).toContain("@a · second Grok");
    expect(webInterrupted).toBe(true);
  }),
);

it("keeps dates in quoted text out of the search bounds", () => {
  const now = DateTime.makeUnsafe("2026-11-26T00:00:00Z");
  const words = '"posts since:2020-01-01 here"';
  expect(XSearch.isXHistorySearch(words, now)).toBe(false);
  expect(XSearch.grokXSearchQueries(words + " UNTIL:2026-11-25", now)[1]).toBe(
    words + " until:2026-11-20",
  );
  const url = new URL(XSearch.xApiSearchUrl(words, now));
  expect(url.searchParams.has("start_time")).toBe(false);
  expect(url.searchParams.get("query")).toBe(words + " -is:retweet");
});
