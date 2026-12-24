import { it } from "@effect/vitest";
import {
  AuthAccessWriteScope,
  AuthSessionId,
  AuthSettingsWriteScope,
  CommandId,
  MessageId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Command,
  type OrchestrationV2ServerCommand,
  type ThreadAutoModel,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { describe, expect } from "vite-plus/test";

import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import type { AutoModel } from "./AutoModel.ts";
import { outgrownCheck, withOutgrownCheck } from "./outgrown.ts";

const threadId = ThreadId.make("thread:auto");
const claude = ProviderInstanceId.make("claudeAgent");
const light = { instanceId: claude, model: "claude-sonnet-5-6" };
const opus = { instanceId: claude, model: "claude-opus-5-6" };

const owner: AuthenticatedSession = {
  sessionId: AuthSessionId.make("owner"),
  subject: "one-time-token",
  method: "browser-session-cookie",
  scopes: [AuthSettingsWriteScope, AuthAccessWriteScope],
};
const guest: AuthenticatedSession = {
  ...owner,
  subject: "guest:friend",
  scopes: [AuthSettingsWriteScope],
};

const onLight: ThreadAutoModel = { picked: true, modelSelection: light, light: true };
const chat = (patch: Partial<OrchestrationV2AppThread> = {}): OrchestrationV2AppThread => ({
  ...idleThreadProjection(liveThreadShell(threadId)).thread,
  modelSelection: light,
  autoModel: onLight,
  ...patch,
});

const message = {
  type: "message.dispatch",
  commandId: CommandId.make("command:message"),
  threadId,
  messageId: MessageId.make("message:next"),
  text: "Build a landing page for my bakery",
  attachments: [],
  dispatchMode: { type: "start_immediately" },
  createdBy: "user",
  creationSource: "web",
} as unknown as OrchestrationV2Command;

const inputFor = (input: {
  readonly session?: AuthenticatedSession;
  readonly command?: OrchestrationV2Command;
  readonly thread?: OrchestrationV2AppThread;
  readonly stronger?: AutoModel["Service"]["strongerForFollowUp"];
}) => {
  const recorded: OrchestrationV2ServerCommand[] = [];
  const asked: string[] = [];
  const auto = {
    strongerForFollowUp:
      input.stronger ??
      ((followUp) =>
        Effect.sync(() => {
          asked.push(followUp.text);
          return opus;
        })),
  } as AutoModel["Service"];
  return {
    recorded,
    asked,
    check: {
      session: input.session ?? owner,
      command: input.command ?? message,
      auto,
      getThread: () => Effect.succeed(input.thread ?? chat()),
      dispatch: (command: OrchestrationV2ServerCommand) =>
        Effect.sync(() => void recorded.push(command)),
    },
  };
};

/** What the check beside one sent command does. */
const send = (input: Parameters<typeof inputFor>[0]) =>
  Effect.gen(function* () {
    const { asked, check, recorded } = inputFor(input);
    const looking = outgrownCheck(check);
    if (looking !== null) yield* looking;
    return { asked, recorded, checked: looking !== null };
  });

describe("a chat that outgrows Auto's light model", () => {
  it.effect("keeps the stronger model once, under an id a second message can't repeat", () =>
    Effect.gen(function* () {
      const { asked, recorded } = yield* send({});
      expect(asked).toEqual(["Build a landing page for my bakery"]);
      expect(recorded).toEqual([
        {
          type: "thread.metadata.update",
          commandId: `auto-outgrown:${threadId}`,
          threadId,
          autoModelOutgrown: opus,
        },
      ]);
    }),
  );

  it.effect.each([
    ["was told already", { autoModel: { ...onLight, outgrown: opus } }],
    ["runs a model picked by hand since", { modelSelection: opus }],
    ["started on a strong pick", { autoModel: { ...onLight, light: false } }],
    ["fell back to the usual model", { autoModel: { ...onLight, picked: false } }],
    ["never was on Auto", { autoModel: undefined }],
    [
      "is a subagent's",
      {
        lineage: {
          rootThreadId: threadId,
          parentThreadId: threadId,
          relationshipToParent: "subagent",
        },
      },
    ],
  ] as const)("leaves a chat alone that %s", ([, patch]) =>
    Effect.gen(function* () {
      const { asked, recorded } = yield* send({ thread: chat(patch) });
      expect(asked).toEqual([]);
      expect(recorded).toEqual([]);
    }),
  );

  it.effect("only looks at messages the owner sends", () =>
    Effect.gen(function* () {
      expect((yield* send({ session: guest })).checked).toBe(false);
      const unread = { type: "thread.mark-unread", commandId: message.commandId, threadId };
      expect((yield* send({ command: unread as OrchestrationV2Command })).checked).toBe(false);
    }),
  );

  it.effect("records nothing while the light model will do", () =>
    Effect.gen(function* () {
      expect((yield* send({ stronger: () => Effect.succeed(null) })).recorded).toEqual([]);
      expect((yield* send({ stronger: () => Effect.die("broken") })).recorded).toEqual([]);
    }),
  );

  it.effect("answers the message without waiting for the check", () =>
    Effect.gen(function* () {
      const recorded = yield* Deferred.make<OrchestrationV2ServerCommand>();
      const router = yield* Deferred.make<typeof opus>();
      const { check } = inputFor({ stronger: () => Deferred.await(router) });
      const answer = yield* withOutgrownCheck(Effect.succeed("sent"), {
        ...check,
        dispatch: (command) => Deferred.succeed(recorded, command),
      });
      expect(answer).toBe("sent");
      yield* Deferred.succeed(router, opus);
      expect(yield* Deferred.await(recorded)).toMatchObject({ autoModelOutgrown: opus });
    }),
  );
});
