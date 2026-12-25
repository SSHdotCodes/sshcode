import * as NodeServices from "@effect/platform-node/NodeServices";
import { PullRequestReviewGuide, ThreadPullRequestKey } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as PullRequestReviewGuides from "./PullRequestReviewGuides.ts";
import * as SqlitePersistence from "./Sqlite.ts";

const layerGuides = PullRequestReviewGuides.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(NodeServices.layer),
);

const key = Schema.decodeUnknownSync(ThreadPullRequestKey)({
  host: "github.example",
  repository: "team/app",
  number: 7,
});
const guide = Schema.decodeUnknownSync(PullRequestReviewGuide)({
  headSha: "abc",
  generatedAt: "2026-12-24T00:00:00.000Z",
  modelSelection: { instanceId: "codex", model: "gpt" },
  stops: [],
});

it.effect("counts a guide it cannot read as none, so a new one can replace it", () =>
  Effect.gen(function* () {
    const guides = yield* PullRequestReviewGuides.PullRequestReviewGuideRepository;
    const sql = yield* SqlClient.SqlClient;
    yield* guides.put(key, guide);
    expect(yield* guides.get(key)).toEqual(Option.some(guide));

    // As another version of SSHCode might have written it.
    yield* sql`UPDATE pull_request_review_guides SET guide_json = '{"headSha":"abc"}'`;
    expect(yield* guides.get(key)).toEqual(Option.none());
    yield* guides.put(key, guide);
    expect(yield* guides.get(key)).toEqual(Option.some(guide));
  }).pipe(Effect.provide(layerGuides)),
);
