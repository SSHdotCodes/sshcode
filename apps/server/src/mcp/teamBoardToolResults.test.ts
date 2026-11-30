import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, NodeId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { HttpBody, HttpClient, HttpServer, HttpServerResponse } from "effect/http";
import * as ServerConfig from "../config.ts";
import * as TeamBoard from "../teamBoard/TeamBoard.ts";
import { attachBoardToolResults } from "./teamBoardToolResults.ts";

const threadId = ThreadId.make("caller");
const runId = RunId.make("board-run");
const noticeText = "Board note for transport test";
const scope = {
  environmentId: EnvironmentId.make("board-test"),
  capabilities: new Set<never>(),
  issuedAt: 0,
  requestNamespace: "board-test",
  thread: {
    threadId,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerSessionId: "test",
  },
  client: undefined,
};

it.effect.each(["buffered", "stream"] as const)(
  "only acknowledges a %s notice after a successful HTTP write",
  (mode) =>
    Effect.gen(function* () {
      const board = yield* TeamBoard.TeamBoard;
      const client = yield* HttpClient.HttpClient;
      const leadId = ThreadId.make("lead");
      yield* board.updateTeam({
        leadId,
        repo: "board-test",
        members: [
          {
            name: "Caller",
            taskId: NodeId.make("caller-task"),
            threadId,
            runId,
            cwd: "/caller",
            worktree: true,
          },
          {
            name: "Sibling",
            taskId: NodeId.make("sibling-task"),
            threadId: ThreadId.make("sibling"),
            runId: RunId.make("sibling-run"),
            cwd: "/sibling",
            worktree: true,
          },
        ],
      });
      yield* board.postUser({ threadId: leadId, text: noticeText });
      const prepared = yield* Deferred.make<void>();
      const aborted = yield* Deferred.make<boolean>();
      const succeeded = yield* Deferred.make<boolean>();
      const readAborted = yield* Deferred.make<boolean>();
      const readSucceeded = yield* Deferred.make<boolean>();
      let requests = 0;
      yield* HttpServer.serveEffect(
        Effect.gen(function* () {
          const first = requests++ === 0;
          const reads: TeamBoard.BoardReadSettlement[] = [];
          const read = yield* board.access(threadId, {}, (settle) =>
            reads.push((accepted) =>
              settle(accepted).pipe(
                Effect.andThen(Deferred.succeed(first ? readAborted : readSucceeded, accepted)),
                Effect.asVoid,
              ),
            ),
          );
          const result = {
            jsonrpc: "2.0",
            id: 1,
            result: { content: [{ type: "text", text: JSON.stringify(read) }] },
          };
          const observedBoard = {
            ...board,
            reserveNotices: (...args: Parameters<typeof board.reserveNotices>) => {
              const delivery = board.reserveNotices(...args);
              return (
                delivery && {
                  ...delivery,
                  finish: (accepted: boolean) =>
                    delivery
                      .finish(accepted)
                      .pipe(
                        Effect.andThen(Deferred.succeed(first ? aborted : succeeded, accepted)),
                        Effect.asVoid,
                      ),
                }
              );
            },
          };
          const response =
            mode === "buffered"
              ? HttpServerResponse.jsonUnsafe(result)
              : HttpServerResponse.stream(
                  Stream.succeed(Buffer.from(`data: ${JSON.stringify(result)}\n\n`)).pipe(
                    Stream.concat(
                      first
                        ? Stream.fromEffect(
                            Deferred.succeed(prepared, undefined).pipe(
                              Effect.andThen(Effect.never),
                            ),
                          )
                        : Stream.empty,
                    ),
                  ),
                  { contentType: "text/event-stream" },
                );
          const outgoing = yield* attachBoardToolResults(response, scope, observedBoard, reads);
          if (first && mode === "buffered") {
            yield* Deferred.succeed(prepared, undefined);
            return yield* Effect.interruptible(Effect.never);
          }
          return outgoing;
        }),
      );
      const request = client
        .post("/mcp", {
          body: HttpBody.jsonUnsafe({ jsonrpc: "2.0", id: 1, method: "tools/call" }),
        })
        .pipe(Effect.flatMap((response) => response.text));
      const dropped = yield* Effect.forkScoped(request);
      yield* Deferred.await(prepared);
      yield* Fiber.interrupt(dropped);
      expect(yield* Deferred.await(aborted)).toBe(false);
      expect(yield* Deferred.await(readAborted)).toBe(false);

      expect(yield* request).toContain(noticeText);
      expect(yield* Deferred.await(succeeded)).toBe(true);
      expect(yield* Deferred.await(readSucceeded)).toBe(true);
      expect((yield* board.access(threadId, {})).posts).toEqual([]);
      expect(board.reserveNotices(threadId, runId)).toBeUndefined();
    }).pipe(
      Effect.provide(
        TeamBoard.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "board-written-" })),
          Layer.provideMerge(NodeHttpServer.layerTest),
          Layer.provide(NodeServices.layer),
        ),
      ),
    ),
);
