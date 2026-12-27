import type { BotOperation } from "@t3tools/contracts";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act } from "react";
import { create } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";

const server = vi.hoisted(() => ({
  requests: [] as Array<{ readonly input: { readonly clientRequestId?: string } }>,
  answers: [] as Array<unknown>,
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => async (request: (typeof server.requests)[number]) => {
    server.requests.push(request);
    return server.answers.shift();
  },
}));

import { useNewProject } from "../../hooks/useNewProject";
import { useBotCommand } from "./useBots";

vi.mock("../../hooks/useHandleNewThread", () => ({ useNewThreadHandler: () => async () => {} }));
vi.mock("../../state/entities", async (load) => ({
  ...(await load<object>()),
  waitForProject: async () => ({}),
}));

const environmentId = EnvironmentId.make("mac");
const lost = () => AsyncResult.failure(Cause.interrupt());
const ids = () => server.requests.map(({ input }) => input.clientRequestId);

/** What `use` gives inside a component. */
async function hook<T>(use: () => T): Promise<T> {
  let value: T;
  const Reader = () => {
    value = use();
    return null;
  };
  await act(async () => void create(<Reader />));
  return value!;
}

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
afterEach(() => {
  server.requests = [];
});

it("sends a chat to a bot under one id until an answer comes", async () => {
  const run = await hook(useBotCommand);
  const send = {
    type: "send",
    botId: "milo",
    threadId: ThreadId.make("chat"),
  } satisfies BotOperation;
  server.answers = [lost(), AsyncResult.success({}), AsyncResult.success({})];
  for (let press = 0; press < 3; press++) await run(environmentId, send, "Couldn't send to Milo");
  const [first, again, anew] = ids();
  expect(first).toBeTruthy();
  expect(again).toBe(first);
  expect(anew).not.toBe(first);
});

it("makes a new bot under one id until an answer comes", async () => {
  const run = await hook(useBotCommand);
  const target = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
  const make = { type: "create", name: "Milo", color: "blue", target } satisfies BotOperation;
  server.answers = [lost(), AsyncResult.success({}), AsyncResult.success({})];
  for (let press = 0; press < 3; press++) await run(environmentId, make, "Couldn't create the bot");
  const [first, again, anew] = ids();
  expect(first).toBeTruthy();
  expect(again).toBe(first);
  expect(anew).not.toBe(first);
});

it("asks for a new project under one id until an answer comes", async () => {
  const createProject = await hook(useNewProject);
  const made = AsyncResult.success({ projectId: "made", workspaceRoot: "/projects/pinball" });
  server.answers = [lost(), made, made];
  const input = { environmentId, name: "Pinball", publishTo: null };
  expect(await createProject(input)).toBe(false);
  expect(await createProject(input)).toBe(true);
  expect(await createProject(input)).toBe(true);
  const [first, again, anew] = ids();
  expect(first).toBeTruthy();
  expect(again).toBe(first);
  expect(anew).not.toBe(first);
});
