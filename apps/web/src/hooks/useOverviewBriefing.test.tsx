// @vitest-environment jsdom
import { EnvironmentId, type OverviewSummary, type OverviewSummaryInput } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { useOverviewBriefing } from "./useOverviewBriefing";

/** One computer's summary, as every window that asks for it sees it. */
const server = vi.hoisted(() => ({
  summary: null as unknown,
  asked: [] as unknown[],
  finish: null as null | (() => void),
}));
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: () => ask,
}));
const ask = vi.hoisted(() => async (request: { input: unknown }) => {
  const input = request.input as OverviewSummaryInput;
  server.asked.push(input);
  if (input.force) {
    server.summary = { ...(server.summary as OverviewSummary), generating: true, failed: false };
    return success(server.summary);
  }
  if ((server.summary as OverviewSummary).generating)
    await new Promise<void>((resolve) => {
      const before = server.finish;
      server.finish = () => {
        before?.();
        resolve();
      };
    });
  return success(server.summary);
});
const success = (value: unknown) => AsyncResult.success(value);

const none: OverviewSummary = { text: null, generatedAt: null, generating: false, failed: false };
const written = (text: string, at = Date.now()): OverviewSummary => ({
  ...none,
  text,
  generatedAt: at,
});
let environment = 0;
let environmentId = EnvironmentId.make("computer-0");
let shown: ReturnType<typeof useOverviewBriefing>;

/** Opens Overview; returns what leaving it does. */
async function openOverview() {
  const Probe = () => {
    const briefing = useOverviewBriefing(environmentId, true);
    useEffect(() => {
      shown = briefing;
    });
    return null;
  };
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));
  return () => act(async () => root.unmount());
}
const finishWriting = (summary: OverviewSummary) =>
  act(async () => {
    server.summary = summary;
    server.finish?.();
  });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  environmentId = EnvironmentId.make(`computer-${++environment}`);
  Object.assign(server, { summary: none, asked: [], finish: null });
});
afterEach(() => vi.unstubAllGlobals());

it("keeps the briefing for a look at a chat and back, and has none written by itself", async () => {
  let leave = await openOverview();
  expect(shown.text).toBeNull();
  await act(async () => void shown.refresh());
  expect(shown.reading).toBe(true);
  await finishWriting(written("Two chats wait."));
  expect(shown).toMatchObject({ reading: false, text: "Two chats wait." });
  await leave();

  server.asked = [];
  leave = await openOverview();
  expect(shown).toMatchObject({ reading: false, text: "Two chats wait." });
  expect(server.asked).toEqual([{ wait: true }]);
  await leave();
});

it("shows a briefing another window had written, but none from half a day ago or one that failed", async () => {
  server.summary = written("From the other window.");
  await (
    await openOverview()
  )();
  expect(shown.text).toBe("From the other window.");

  for (const summary of [
    written("Yesterday.", Date.now() - 13 * 60 * 60_000),
    { ...written("Before the failure."), failed: true },
  ]) {
    environmentId = EnvironmentId.make(`computer-${++environment}`);
    server.summary = summary;
    await (
      await openOverview()
    )();
    expect(shown).toMatchObject({ text: null, failed: false });
  }
});

it("still waits for a briefing after leaving while it was written, and says when it failed", async () => {
  let leave = await openOverview();
  await act(async () => void shown.refresh());
  await leave();
  leave = await openOverview();
  expect(shown.reading).toBe(true);
  await finishWriting({ ...none, failed: true });
  expect(shown).toMatchObject({ reading: false, failed: true });
  await leave();
});
