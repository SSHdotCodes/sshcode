import { it, assert } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import {
  jobUsageFilename,
  makeProjectKeyUsage,
  observeCost,
  tagProject,
} from "./ProjectKeyUsage.ts";

it("only parses finite provider totals, including a real zero, across chunk boundaries", () => {
  const url = new URL("https://openrouter.ai/api/v1/chat/completions");
  const decode = (s: string, type = "application/json") => {
    const meter = observeCost(url, type)!;
    const data = new TextEncoder().encode(s);
    for (let i = 0; i < data.length; i += 11) meter.push(data.slice(i, i + 11));
    return meter.end();
  };
  assert.equal(decode('{"choices":[],"usage":{"cost":0.012}}'), 0.012);
  assert.equal(decode('{"usage":{"cost":0}}'), 0);
  for (const s of [
    '{"choices":[{"usage":{"cost":9}}]}',
    '{"usage":{"cost":-5}}',
    '{"usage":{"cost":"1"}}',
    '{"usage":{"cost":2}',
    "{}",
    " ".repeat(524289) + '{"usage":{"cost":2}}',
  ])
    assert.isUndefined(decode(s));
  assert.equal(
    decode('data: {"usage":{"cost":0.06}}\r\n\r\ndata: [DONE]\n\n', "text/event-stream"),
    0.06,
  );
  assert.isUndefined(
    observeCost(new URL("https://example.invalid/api/v1/chat/completions"), "application/json"),
  );
  assert.isUndefined(
    observeCost(new URL("https://openrouter.ai/api/v1/credits"), "application/json"),
  );
  const headers = new Headers();
  tagProject(url, { "http-referer": "https://user@example.org/private" }, headers, "/private/path");
  assert.deepEqual([...headers], []);
  tagProject(url, { "http-referer": "https://test.invalid/?key=ignored" }, headers, "Example");
  assert.isFalse(headers.has("HTTP-Referer"));
  tagProject(
    new URL("https://api.openai.com/v1/responses"),
    { "openai-project": "not an id" },
    headers,
    "Example",
  );
  assert.isFalse(headers.has("OpenAI-Project"));
});

it.effect(
  "keeps local totals across restarts and withholds corrupt data without disrupting key use",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const file = dir + "/count.json";
      const use = makeProjectKeyUsage(file);
      const item = {
        id: "fixture",
        name: "X_KEY",
        label: "Test",
        scope: "all" as const,
        threadId: null,
        expiresAt: null,
        createdAt: 2,
      };
      const writer = use.forRequest(item.id, { id: "project", name: "Demo" });
      yield* Effect.promise(() =>
        Promise.all([
          writer.record({ failed: false, cost: 0 }),
          writer.record({ failed: false, cost: 0.5 }),
          writer.record({ failed: true }),
          use.forRequest(item.id, { id: "another", name: "Other" }).record({ failed: false }),
        ]),
      );
      const fresh = makeProjectKeyUsage(file);
      const [a, b] = yield* Effect.promise(() => fresh.withUsage([item, { ...item, id: "other" }]));
      assert.lengthOf(a!.projectUsage!, 2);
      assert.isUndefined(b!.projectUsage);
      assert.deepInclude(
        a!.projectUsage!.find((p) => p.projectId === "project")!,
        { requests: 3, charged: 2, costUsd: 0.5, failed: 1 },
      );
      assert.equal((yield* fs.stat(file)).mode & 0o077, 0);
      const connection = {
        kind: "job",
        device: "Mac",
        tool: "gather",
        target: "/usr/bin/python3",
        variable: "API_KEY_HELPER",
        delivery: "helper",
      } as const;
      const jobFile = dir + "/" + jobUsageFilename(item.id, connection);
      const job = { ...item, connections: [connection] };
      const account = makeProjectKeyUsage(file, "Mac");
      const totals = {
        name: "Sample",
        requests: 4,
        charged: 2,
        failed: 1,
        costUsd: 0.08,
        lastAt: 73,
      };
      yield* fs.writeFileString(jobFile, JSON.stringify([totals]), { mode: 0o600 });
      const local = yield* Effect.promise(() =>
        account.withUsage([job, { ...job, id: "rotated" }]),
      );
      assert.deepInclude(local[0]?.projectUsage?.at(-1), {
        name: "Sample (job)",
        costUsd: 0.08,
        requests: 4,
      });
      assert.isUndefined(local[1]?.projectUsage);
      assert.lengthOf(
        (yield* Effect.promise(() => makeProjectKeyUsage(file, "Remote").withUsage([job])))[0]!
          .projectUsage!,
        2,
      );
      for (const invalid of [
        [{ ...totals, charged: 5 }],
        [totals, totals],
        [{ ...totals, name: "hidden\nline" }],
        [{ ...totals, costUsd: -2 }],
      ]) {
        yield* fs.writeFileString(jobFile, JSON.stringify(invalid));
        const [res] = yield* Effect.promise(() => account.withUsage([job]));
        assert.isTrue(res?.projectUsageUnavailable);
        assert.lengthOf(res!.projectUsage!, 2);
      }
      yield* fs.writeFileString(file, "broken");
      const [warn] = yield* Effect.promise(() => fresh.withUsage([item]));
      assert.isTrue(warn!.projectUsageUnavailable);
      assert.isUndefined(warn!.projectUsage);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
