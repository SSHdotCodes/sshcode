// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalConsole:off globalConsoleInEffect:off preferSchemaOverJson:off -- a script for people, outside the app.
/**
 * Scores chat search with made-up questions over made-up chats, through the real search service and
 * the order every client shows. Run it before and after a change to the ranking:
 *
 *   node scripts/search-quality/run.ts [--words] [--model http://127.0.0.1:11434/v1] [--show]
 *
 * `--words` leaves the model out. Its answers are kept in `.search-quality/` (ignored by Git), so a
 * second run needs no model. `--show` prints what came first for every question not in first place.
 */
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "../../packages/contracts/src/index.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as BackgroundPolicy from "../../apps/server/src/background/BackgroundPolicy.ts";
import * as Config from "../../apps/server/src/config.ts";
import * as ThreadSearch from "../../apps/server/src/orchestration-v2/ThreadSearch.ts";
import * as SqlitePersistence from "../../apps/server/src/persistence/Sqlite.ts";
import { mergeThreadSearchResults } from "../../packages/client-runtime/src/state/threadSearch.ts";
import { megathread, sampleChats } from "./chats.ts";
import { sampleQuestions } from "./questions.ts";

const { values: options } = NodeUtil.parseArgs({
  options: {
    words: { type: "boolean", default: false },
    show: { type: "boolean", default: false },
    model: { type: "string", default: "http://127.0.0.1:11434/v1" },
    name: { type: "string", default: "embeddinggemma-2:270m-nvfp4-text" },
    cache: { type: "string", default: ".search-quality/answers.json" },
  },
});

/** Answers each text once, so that two runs see the same model. */
const startModel = async () => {
  const known: Record<string, ReadonlyArray<number>> = NodeFS.existsSync(options.cache)
    ? JSON.parse(NodeFS.readFileSync(options.cache, "utf8"))
    : {};
  const server = NodeHttp.createServer(async (request, response) => {
    let body = "";
    for await (const part of request) body += part;
    const { input } = JSON.parse(body) as { input: ReadonlyArray<string> };
    const missing = input.filter((text) => known[text] === undefined);
    if (missing.length > 0 && !options.words) {
      const answer = await fetch(`${options.model}/embeddings`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: options.name, input: missing }),
      }).then((reply) => reply.json() as Promise<{ data: Array<{ embedding: number[] }> }>);
      for (const [index, text] of missing.entries())
        known[text] = answer.data[index]!.embedding.map((value) => Number(value.toFixed(5)));
    }
    response.statusCode = options.words ? 503 : 200;
    response.end(
      JSON.stringify({
        data: input.map((text, index) => ({ index, embedding: known[text] ?? [] })),
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}/v1`,
    close: () => {
      server.closeAllConnections();
      server.close();
      NodeFS.mkdirSync(NodePath.dirname(options.cache), { recursive: true });
      NodeFS.writeFileSync(options.cache, JSON.stringify(known));
    },
  };
};

const environmentId = EnvironmentId.make("sample");
const projectId = ProjectId.make("sample");
const now = Date.UTC(2026, 11, 24, 12);
const chats = [megathread, ...sampleChats];
const activityAt = (days: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(now - days * 86_400_000));

const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const at = activityAt(200);
  yield* sql`INSERT INTO projection_projects ${sql.insert({
    project_id: projectId,
    title: "No project",
    workspace_root: "/work/sample",
    scripts_json: "[]",
    created_at: at,
    updated_at: at,
  })}`;
  for (const { id, title, days, archived, messages } of chats) {
    const last = activityAt(days);
    yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
      thread_id: id,
      project_id: projectId,
      title,
      default_provider: "codex",
      provider_instance_id: "codex",
      runtime_mode: "full-access",
      interaction_mode: "default",
      created_at: last,
      updated_at: last,
      archived_at: archived ? last : null,
      payload_json: JSON.stringify({
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
        modelSelection: { instanceId: "codex", model: "gpt-5" },
        pullRequests: [],
        branch: null,
        worktreePath: null,
      }),
    })}`;
    for (const [index, message] of messages.entries()) {
      const role = message.startsWith("u:") ? "user" : "assistant";
      const sent = activityAt(days + (messages.length - index) / 1440);
      const messageId = MessageId.make(`${id}:${index}`);
      yield* sql`INSERT INTO orchestration_v2_projection_messages ${sql.insert({
        message_id: messageId,
        thread_id: id,
        role,
        streaming: 0,
        created_at: sent,
        updated_at: sent,
        payload_json: JSON.stringify({ id: messageId, createdBy: role, text: message.slice(2) }),
      })}`;
    }
  }
});

const rankOf = (search: ThreadSearch.ThreadSearch["Service"], ask: string) =>
  Effect.gen(function* () {
    const last = (yield* search.searchStream({ query: ask }).pipe(Stream.runCollect)).at(-1);
    return mergeThreadSearchResults({
      query: ask,
      threads: chats.filter(({ archived }) => !archived),
      matches: (last?.matches ?? []).map((match) => ({ ...match, environmentId })),
      keyOf: ({ id }) => JSON.stringify([environmentId, id]),
      titleOf: ({ title }) => title,
      activityAt: ({ days }) => activityAt(days),
      contextTerms: ({ title }) => [title],
      fromMatch: ({ threadId }) => chats.find(({ id }) => id === threadId)!,
    }).map(({ id }) => ThreadId.make(id));
  });

const model = await startModel();
const layer = ThreadSearch.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(
    Layer.mock(BackgroundPolicy.BackgroundPolicy)({
      shouldRunOpportunisticWork: Effect.succeed(true),
    }),
  ),
  Layer.provide(
    Layer.effect(
      Config.ServerConfig,
      Effect.gen(function* () {
        const config = yield* Config.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(config.stateDir, { recursive: true });
        yield* fs.writeFileString(
          `${config.stateDir}/search-index-config.json`,
          JSON.stringify({ model: options.name, url: model.url }),
        );
        return config;
      }),
    ).pipe(Layer.provide(Config.layerTest(process.cwd(), { prefix: "search-quality-" }))),
  ),
  Layer.provideMerge(NodeServices.layer),
);

const program = Effect.gen(function* () {
  yield* Effect.orDie(seed);
  const search = yield* ThreadSearch.ThreadSearch;
  while (yield* search.backfillBatch);
  while (yield* search.embedBatch);
  const total = { questions: 0, first: 0, three: 0, reciprocal: 0 };
  const row = (name: string, part: typeof total) =>
    `${name.padEnd(9)} ${String(part.questions).padStart(3)} questions   first ${String(part.first).padStart(3)}   in top 3 ${String(part.three).padStart(3)}   score ${((100 * part.reciprocal) / part.questions).toFixed(0).padStart(3)}`;
  for (const [name, questions] of Object.entries(sampleQuestions)) {
    const part = { questions: 0, first: 0, three: 0, reciprocal: 0 };
    for (const { ask, chat } of questions) {
      const found = yield* rankOf(search, ask);
      const rank = found.indexOf(ThreadId.make(chat)) + 1;
      for (const sum of [part, total]) {
        sum.questions++;
        sum.first += Number(rank === 1);
        sum.three += Number(rank > 0 && rank <= 3);
        // One for first place, a half for second; nothing past the tenth.
        sum.reciprocal += rank > 0 && rank <= 10 ? 1 / rank : 0;
      }
      if (options.show && rank !== 1)
        console.log(
          `  ${ask} → ${chat} is ${rank === 0 ? "missing" : `no. ${rank}`} of ${found.length}; first: ${found.slice(0, 4).join(", ")}`,
        );
    }
    console.log(row(name, part));
  }
  console.log(row("all", total));
});

await Effect.runPromise(program.pipe(Effect.provide(layer), Effect.scoped));
model.close();
