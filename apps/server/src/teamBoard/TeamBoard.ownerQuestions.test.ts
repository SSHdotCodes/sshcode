import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { NodeId, RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as TeamBoard from "./TeamBoard.ts";
import type { BoardMember, BoardTeam } from "./model.ts";

const fixture = ServerConfig.layerTest(process.cwd(), { prefix: "team-board-owner-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);
const layer = TeamBoard.layer.pipe(Layer.provideMerge(fixture));
const leadId = ThreadId.make("lead");
const member = (name: string): BoardMember & { readonly runId: RunId } => ({
  name,
  threadId: ThreadId.make(name),
  taskId: NodeId.make(`task-${name}`),
  runId: RunId.make(`run-${name}`),
  cwd: `/worktrees/${name}`,
  worktree: true,
});
const sol = member("Sol");
const neon = member("Neon");
const opus = member("Opus");
const team: BoardTeam = { leadId, repo: "waymark", members: [sol, neon, opus] };

it.effect("lists questions to the person until the person or the lead replies", () =>
  Effect.gen(function* () {
    const board = yield* TeamBoard.TeamBoard;
    yield* board.updateTeam(team);
    const ask = (who: BoardMember, text: string, to: string) =>
      board.access(who.threadId, { post: { kind: "question", text, to } });
    yield* ask(sol, "Ship on Friday?", "you");
    yield* ask(neon, "Which schema?", "User");
    yield* ask(opus, "Can you check this?", neon.name);
    yield* board.access(opus.threadId, { post: { kind: "finding", text: "Not a question" } });
    const texts = () => board.ownerQuestions().map(({ post }) => post.text);
    expect(texts().toSorted()).toEqual(["Ship on Friday?", "Which schema?"]);
    expect(board.ownerQuestions().every((entry) => entry.leadId === leadId)).toBe(true);

    // A sibling's reply does not answer the person's question.
    const friday = board.ownerQuestions().find(({ post }) => post.text === "Ship on Friday?")!;
    yield* board.access(neon.threadId, {
      post: { kind: "finding", text: "I think so" },
      replyTo: friday.post.id,
    });
    expect(texts()).toContain("Ship on Friday?");

    // Kept after the asker leaves, while the board is still live.
    yield* board.endRun(sol);
    expect(texts()).toContain("Ship on Friday?");

    yield* board.postUser({ threadId: leadId, text: "Yes", replyTo: friday.post.id });
    expect(texts()).toEqual(["Which schema?"]);

    const schema = board.ownerQuestions()[0]!;
    yield* board.access(leadId, {
      post: { kind: "decision", text: "Use v2" },
      replyTo: schema.post.id,
    });
    expect(texts()).toEqual([]);
  }).pipe(Effect.provide(layer)),
);
