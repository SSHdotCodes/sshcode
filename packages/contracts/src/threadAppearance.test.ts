import { expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import {
  OrchestrationV2ThreadShell,
  OrchestrationV2AppThread,
  OrchestrationV2Command,
} from "./orchestrationV2.ts";
import {
  v2ThreadShell,
  v2Projection,
} from "../../client-runtime/src/state/orchestrationV2TestFixtures.ts";

import { SESSION_AURA_EFFECTS } from "../../shared/src/sessionBoxes/aura.ts";
import { ThreadBackground } from "./threadAppearance.ts";

const isThreadBackground = Schema.is(ThreadBackground);
const decodeThreadShell = Schema.decodeUnknownSync(OrchestrationV2ThreadShell);
const encodeThreadShell = Schema.encodeSync(OrchestrationV2ThreadShell);
const decodeAppThread = Schema.decodeUnknownSync(OrchestrationV2AppThread);
const encodeAppThread = Schema.encodeSync(OrchestrationV2AppThread);
const decodeCommand = Schema.decodeUnknownSync(OrchestrationV2Command);

it("accepts every effect in the session aura catalog", () => {
  for (const effect of SESSION_AURA_EFFECTS)
    expect(isThreadBackground({ effect, color: "auto" })).toBe(true);
});

const appearance = {
  picture: { kind: "image", assetId: "chosen", mimeType: "image/webp" },
  background: { effect: "glyphs", color: "#ff1040" },
} as const;
const detectedPicture = { assetId: "detected", mimeType: "image/svg+xml", color: null } as const;

it("round trips owner appearance on persisted threads and wire shells, including old rows", () => {
  const shell = { ...v2ThreadShell, appearance, detectedPicture };
  expect(decodeThreadShell(encodeThreadShell(shell))).toMatchObject({
    appearance,
    detectedPicture,
  });
  const thread = { ...v2Projection.thread, appearance };
  expect(decodeAppThread(encodeAppThread(thread))).toMatchObject({ appearance });
  expect(encodeThreadShell(v2ThreadShell)).not.toHaveProperty("appearance");
  for (const background of [
    { effect: "sparkles", color: "auto" },
    { effect: "rain", color: "red" },
  ]) {
    expect(() =>
      decodeThreadShell({
        ...encodeThreadShell(shell),
        appearance: { background },
      }),
    ).toThrow();
  }
});

it("strips owner-only prepared image fields from ordinary metadata commands", () => {
  const decoded = decodeCommand({
    type: "thread.metadata.update",
    commandId: "spoof",
    threadId: "chat",
    appearance,
    appearancePatch: appearance,
    detectedPicture,
  });
  expect(decoded).toEqual({ type: "thread.metadata.update", commandId: "spoof", threadId: "chat" });
});
