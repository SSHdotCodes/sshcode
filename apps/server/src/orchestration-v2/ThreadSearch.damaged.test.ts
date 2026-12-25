import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { openSearchIndex } from "./ThreadSearchIndex.ts";

const thread = { threadId: "a", projectId: "p", title: "Alpha", archived: false };
const document = {
  messageId: "m",
  threadId: "a",
  text: "needle",
  source: "user" as const,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

it.effect("a damaged index file is made anew when it is opened", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "search-damaged-" });
    const filename = path.join(directory, "index.sqlite");
    yield* fs.writeFileString(filename, "not a database ".repeat(1_000));
    const index = yield* openSearchIndex(filename);
    yield* index.configure("model");
    yield* index.syncThreads([thread]);
    yield* index.upsert([document]);
    assert.equal((yield* index.keyword("needle")).matches[0]?.messageId, "m");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("an index file found damaged later is made anew too", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "search-damaged-" });
    const filename = path.join(directory, "index.sqlite");
    yield* Effect.scoped(
      Effect.gen(function* () {
        const index = yield* openSearchIndex(filename);
        yield* index.configure("model");
        yield* index.syncThreads([thread]);
        yield* index.upsert(
          Array.from({ length: 400 }, (_, i) => ({
            ...document,
            messageId: `m${i}`,
            text: `needle ${i} `.repeat(200),
          })),
        );
      }),
    );
    // The first pages, which opening reads, stay whole. A power cut damages any.
    const bytes = yield* fs.readFile(filename);
    bytes.fill(0xa5, 4096 * 20);
    yield* fs.writeFile(filename, bytes);
    const index = yield* openSearchIndex(filename);
    const before = yield* index.generation;
    assert.isTrue(Exit.isFailure(yield* Effect.exit(index.keyword("needle"))));
    assert.isAbove(yield* index.generation, before, "whoever fills it learns that it is empty");
    yield* index.syncThreads([thread]);
    yield* index.upsert([document]);
    assert.equal((yield* index.keyword("needle")).matches[0]?.messageId, "m");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
