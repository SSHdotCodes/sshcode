// @effect-diagnostics nodeBuiltinImport:off - Delivery depends on the Node transport's finish and close events.
import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { HttpBody, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as NodeHttp from "node:http";
import type { BoardReadSettlement, TeamBoard } from "../teamBoard/TeamBoard.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import { mcpRequestIds, rewriteMcpResponseBody } from "./AgentToolCatalog.ts";

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export const appendBoardToolResult = (
  body: string,
  calls: ReadonlySet<string>,
  reserve: () => string | undefined,
) =>
  rewriteMcpResponseBody(body, (payload) => {
    let decoded: unknown;
    try {
      decoded = JSON.parse(payload);
    } catch {
      return undefined;
    }
    const decorate = (message: unknown) => {
      if (
        !record(message) ||
        message.jsonrpc !== "2.0" ||
        (typeof message.id !== "string" && typeof message.id !== "number") ||
        !calls.has(String(message.id)) ||
        !record(message.result) ||
        !Array.isArray(message.result.content)
      )
        return message;
      const text = reserve();
      if (text === undefined) return message;
      const { result } = message;
      return {
        ...message,
        result: {
          ...result,
          content: [...(result.content as unknown[]), { type: "text", text }],
          // Claude Code prefers structuredContent when the tool returns both forms.
          ...(record(result.structuredContent)
            ? {
                structuredContent: { ...result.structuredContent, _sshcodeTeamBoard: text },
              }
            : {}),
        },
      };
    };
    if (!Array.isArray(decoded)) {
      const next = decorate(decoded);
      return next === decoded ? payload : JSON.stringify(next);
    }
    const next = decoded.map(decorate);
    return next.every((item, index) => item === decoded[index]) ? payload : JSON.stringify(next);
  });

export const settleBoardReads = (reads: ReadonlyArray<BoardReadSettlement>, accepted: boolean) =>
  Effect.forEach(reads, (settle) => settle(accepted), { discard: true });

export const attachBoardToolResults = (
  response: HttpServerResponse.HttpServerResponse,
  scope: McpInvocationScope,
  board: TeamBoard["Service"] | undefined,
  boardReads: ReadonlyArray<BoardReadSettlement> = [],
) =>
  Effect.gen(function* () {
    const id = scope.thread?.threadId;
    if (id === undefined || response.status < 200 || response.status >= 300) {
      yield* settleBoardReads(boardReads, false);
      return response;
    }
    if (!board?.hasNotices(id) && boardReads.length === 0) return response;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const transport = NodeHttpServerRequest.toServerResponse(request);
    if (!(transport instanceof NodeHttp.ServerResponse) || transport.destroyed) {
      yield* settleBoardReads(boardReads, false);
      return response;
    }
    const calls = mcpRequestIds(
      yield* request.text.pipe(Effect.orElseSucceed(() => "")),
      "tools/call",
    );
    if (calls === undefined || transport.destroyed) {
      yield* settleBoardReads(boardReads, false);
      return response;
    }
    const body = response.body;
    let complete = false;
    const completeBody = Stream.onEnd(
      Effect.sync(() => {
        complete = true;
      }),
    );
    const deliveries: Array<NonNullable<ReturnType<TeamBoard["Service"]["reserveNotices"]>>> = [];
    let listening = false;
    // The HTTP adapter can finish an error response instead. Require both the
    // decorated body to complete and Node's successful flush to the transport.
    const settle = () => {
      transport.off("finish", settle);
      transport.off("close", settle);
      const accepted = complete && transport.writableFinished;
      Effect.runFork(
        Effect.forEach(deliveries, (delivery) => delivery.finish(accepted), { discard: true }).pipe(
          Effect.ensuring(settleBoardReads(boardReads, accepted)),
        ),
      );
    };
    const listen = () => {
      if (listening) return;
      listening = true;
      transport.once("finish", settle);
      transport.once("close", settle);
    };
    const attach = (text: string) => {
      if (board === undefined || transport.destroyed) return text;
      let attached = false;
      return appendBoardToolResult(text, calls, () => {
        if (attached) return undefined;
        const delivery = board.reserveNotices(id);
        if (delivery === undefined) return undefined;
        listen();
        deliveries.push(delivery);
        attached = true;
        return delivery.text;
      });
    };
    const decoder = new TextDecoder();
    if (body._tag === "Uint8Array") {
      const text = body.text ?? decoder.decode(body.body);
      const next = attach(text);
      if (next === text && boardReads.length === 0) return response;
      if (boardReads.length > 0) listen();
      const bytes = next === text ? body.body : Buffer.from(next);
      return HttpServerResponse.setBody(
        response,
        HttpBody.stream(completeBody(Stream.succeed(bytes)), body.contentType, bytes.byteLength),
      );
    }
    if (body._tag !== "Stream") {
      yield* settleBoardReads(boardReads, false);
      return response;
    }
    if (boardReads.length > 0) listen();
    return HttpServerResponse.setBody(
      response,
      HttpBody.stream(
        body.stream.pipe(
          Stream.map((chunk) => {
            const text = decoder.decode(chunk);
            const next = attach(text);
            return next === text ? chunk : Buffer.from(next);
          }),
          completeBody,
        ),
        body.contentType,
      ),
    );
  });
