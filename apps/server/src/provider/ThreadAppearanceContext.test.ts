import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { ProviderInstanceId } from "@t3tools/contracts";
import {
  makeClaudeQueryOptions,
  makeClaudeUserMessage,
} from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { buildCodexTurnStartParams } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import { v2ThreadShell } from "../../../../packages/client-runtime/src/state/orchestrationV2TestFixtures.ts";

it.effect(
  "owner pictures and background settings do not change Claude or Codex provider context",
  () =>
    Effect.gen(function* () {
      const unchanged = {
        ...v2ThreadShell,
        nativeThreadId: "appearance-test",
        cwd: null,
        resume: false,
        subagentsEnabled: () => true,
      };
      const decorated = {
        ...unchanged,
        appearance: {
          picture: { kind: "image", assetId: "private-picked-picture", mimeType: "image/webp" },
          background: { effect: "glyphs", color: "#ea09cb" },
        },
        detectedPicture: {
          assetId: "private-project-logo",
          mimeType: "image/svg+xml",
          color: "#ec50cc",
        },
      } as const;
      const claude = (thread: typeof unchanged) =>
        JSON.stringify(
          makeClaudeQueryOptions({
            ...thread,
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: "claude-opus-5-5",
            },
          }),
        );
      const codex = (thread: typeof unchanged) =>
        buildCodexTurnStartParams({
          ...thread,
          hasT3Mcp: true,
          runtimePolicy: {
            runtimeMode: thread.runtimeMode,
            interactionMode: thread.interactionMode,
            cwd: null,
          },
          codexInput: [{ type: "text", text: "Continue.", text_elements: [] }],
        });
      expect(claude(decorated)).toEqual(claude(unchanged));
      expect(makeClaudeUserMessage({ ...decorated, text: "Continue." })).toEqual(
        makeClaudeUserMessage({ ...unchanged, text: "Continue." }),
      );
      expect(yield* codex(decorated)).toEqual(yield* codex(unchanged));
    }),
);
