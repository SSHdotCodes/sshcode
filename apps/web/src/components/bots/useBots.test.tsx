import type { Bot, BotOperation } from "@t3tools/contracts";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act } from "react";
import { create } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";

const server = vi.hoisted(() => ({
  requests: [] as Array<{ readonly input: { readonly clientRequestId?: string } }>,
  answers: [] as Array<unknown>,
  confirm: vi.fn(),
  router: {
    state: { location: { pathname: "/bot" } },
    buildLocation: () => ({ pathname: "/bot" }),
    navigate: vi.fn(),
  },
}));
vi.mock("@tanstack/react-router", async (load) => ({
  ...(await load<object>()),
  useRouter: () => server.router,
}));
vi.mock("../../localApi", async (load) => ({
  ...(await load<object>()),
  readLocalApi: () => ({ dialogs: { confirm: server.confirm } }),
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => async (request: (typeof server.requests)[number]) => {
    server.requests.push(request);
    return server.answers.shift();
  },
}));

import { useNewProject } from "../../hooks/useNewProject";
import { deferred } from "../../test/deferred";
import { toastManager } from "../ui/toast";
import { useBotActions, useBotCommand } from "./useBots";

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

it.each(["/bot", "/another"])(
  "a late bot deletion leaves the person at %s unless it was deleted",
  async (path) => {
    const { remove } = await hook(useBotActions);
    const bot = { id: "bot-a", threadId: ThreadId.make("bot-thread"), name: "Birch" } as Bot;
    server.router.state.location.pathname = "/bot";
    server.router.navigate.mockReset();
    server.confirm.mockResolvedValue(true);
    const answer = deferred<unknown>();
    server.answers = [answer.promise];
    const pending = remove(environmentId, bot);
    await Promise.resolve();
    expect(server.requests).toHaveLength(1);
    server.router.state.location.pathname = path;
    answer.resolve(AsyncResult.success({}));
    await pending;
    expect(server.router.navigate).toHaveBeenCalledTimes(path === "/bot" ? 1 : 0);
    expect(server.requests[0]!.input).toMatchObject({
      type: "delete",
      botId: bot.id,
      expectedName: bot.name,
      expectedThreadId: bot.threadId,
    });
  },
);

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

it.each([
  { type: "send", botId: "bot", threadId: ThreadId.make("chat") },
  { type: "memory", botId: "bot", replace: { id: "note", text: "New" } },
  { type: "memory", botId: "bot", remove: "note" },
] satisfies BotOperation[])("reports an unanswered bot change ($type)", async (operation) => {
  const add = vi.spyOn(toastManager, "add").mockReturnValue("warning");
  try {
    const run = await hook(useBotCommand);
    server.answers = [lost()];
    expect(await run(environmentId, operation, "Could not save")).toEqual({ ok: false });
    expect(add).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        type: "warning",
        description: expect.stringContaining("before trying again"),
      }),
    );
  } finally {
    add.mockRestore();
  }
});

it("keeps the bot's name out of a recording when a pause is refused", async () => {
  const add = vi.spyOn(toastManager, "add").mockReturnValue("notice");
  try {
    const { setPaused } = await hook(useBotActions);
    server.answers = [AsyncResult.failure(Cause.fail(new Error("Birch is busy.")))];
    await setPaused(environmentId, { id: "bot-a", name: "Birch" } as Bot, true);
    const notice = add.mock.calls[0]![0] as { title: string; data: { whenNamesHidden: object } };
    expect(notice.title).toBe("Couldn't pause Birch");
    expect({ ...notice, ...notice.data.whenNamesHidden }).toMatchObject({
      title: expect.stringMatching(/^Couldn't pause Bot/),
      description: "Error details hidden.",
    });
  } finally {
    add.mockRestore();
  }
});
