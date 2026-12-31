import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import type { ComposerPersonalWords } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

/**
 * Words the owner uses, so the composer's autocorrect never "fixes" them
 * (agy, sshcode, worktree). Counted from messages the owner typed in the app
 * (never agent-written prompts) plus recent agent replies, which carry the
 * tools and names the owner types about. Code, links and paths are skipped.
 */

const MAX_MESSAGES = 6000;
const MAX_AGENT_REPLIES = 3000;
const AGENT_REPLY_CHARS = 6000;
const MAX_WORDS = 20_000;
const MIN_COUNT = 2;
const CACHE_MS = 30 * 60_000;

const FENCED_CODE = /```[\s\S]*?(?:```|$)/g;
const INLINE_CODE = /`[^`\n]*`/g;
// An email consumes a whole token. Trying again at every character of a
// long identifier makes counting a single pasted line quadratic.
const LINK_OR_PATH = /\b(?:https?:\/\/|www\.)\S+|(?:~|\.{0,2})\/\S+|(?<!\S)\S[^\s@]*@\S+\.\S+/g;
const WORD = /[A-Za-z][A-Za-z']*/g;

/** Counting this much text takes a few milliseconds. */
const SLICE_CHARS = 64 * 1024;

/** Lets other work in between slices: thousands of messages in one go froze every chat. */
export const countPersonalWords = Effect.fnUntraced(function* (texts: Iterable<string>) {
  const counts = new Map<string, number>();
  let sinceYield = 0;
  for (const text of texts) {
    sinceYield += text.length;
    if (sinceYield > SLICE_CHARS) {
      sinceYield = text.length;
      yield* Effect.yieldNow;
    }
    const prose = text
      .replace(FENCED_CODE, " ")
      .replace(INLINE_CODE, " ")
      .replace(LINK_OR_PATH, " ");
    for (const match of prose.matchAll(WORD)) {
      const word = match[0].replace(/'+$/, "").toLowerCase();
      if (word.length < 2) continue;
      counts.set(word, (counts.get(word) ?? 0) + 1);
    }
  }
  yield* Effect.yieldNow;
  return [...counts]
    .filter(([, count]) => count >= MIN_COUNT)
    .toSorted((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, MAX_WORDS)
    .map(([word, count]) => ({ word, count })) satisfies ComposerPersonalWords["words"];
});

type PersonalWordsReader = Effect.Effect<ComposerPersonalWords, SqlError>;

/** One reader for the whole server: every window that connects asks for the same words. */
const readers = new WeakMap<
  SqlClient.SqlClient,
  { full: PersonalWordsReader; preview: PersonalWordsReader }
>();

export const makePersonalWordsReader = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const shared = readers.get(sql);
  if (shared !== undefined) return shared;
  let cached: { readonly at: number; readonly value: ComposerPersonalWords } | null = null;
  const read = (quick: boolean) =>
    Effect.gen(function* () {
      // Bound the first look by rows visited even when almost no messages are
      // from the owner. Both passes use exactly the same filters.
      const recent = quick
        ? sql`AND rowid > (SELECT MAX(rowid) - 64 FROM orchestration_v2_projection_messages)`
        : sql``;
      // Newest first by row id: rows are appended as messages arrive, and this
      // walks the table backwards instead of sorting it.
      const typed = yield* sql<{ readonly text: string | null }>`
      SELECT json_extract(payload_json, '$.text') AS text
      FROM orchestration_v2_projection_messages
      WHERE role = 'user' ${recent}
        AND json_extract(payload_json, '$.createdBy') = 'user'
        AND json_extract(payload_json, '$.creationSource') IN ('web', 'mobile')
      ORDER BY rowid DESC
      LIMIT ${MAX_MESSAGES}
    `.pipe(NodeSqliteClient.backgroundRead);
      const replies = yield* sql<{ readonly text: string | null }>`
      SELECT substr(json_extract(payload_json, '$.text'), 1, ${AGENT_REPLY_CHARS}) AS text
      FROM orchestration_v2_projection_messages
      WHERE role = 'assistant' ${recent}
      ORDER BY rowid DESC
      LIMIT ${MAX_AGENT_REPLIES}
    `.pipe(NodeSqliteClient.backgroundRead);
      const texts = (rows: ReadonlyArray<{ readonly text: string | null }>) =>
        rows.flatMap((row) => (typeof row.text === "string" ? [row.text] : []));
      return {
        words: yield* countPersonalWords([...texts(typed), ...texts(replies)]),
      } satisfies ComposerPersonalWords;
    });
  // Windows that connect together, as after a restart, wait for one count.
  const oneAtATime = yield* Semaphore.make(1);
  const full: PersonalWordsReader = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (cached && now >= cached.at && now - cached.at < CACHE_MS) return cached.value;
    const value = yield* read(false);
    cached = { at: now, value };
    return value;
  }).pipe(oneAtATime.withPermit);
  // Keep a preview independent of the full count already running for another window.
  const recent = yield* Effect.cachedWithTTL(read(true), "30 seconds");
  const preview: PersonalWordsReader = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (cached && now >= cached.at && now - cached.at < CACHE_MS) return cached.value;
    return { ...(cached?.value ?? (yield* recent)), refreshing: true };
  });
  const reader = { full, preview };
  readers.set(sql, reader);
  return reader;
});
