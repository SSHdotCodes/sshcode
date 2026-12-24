import { RegistryContext } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom, AtomRegistry } from "effect/reactivity";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { beforeEach, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  isKnownNotToHaveRun,
  rememberSubagentLead,
  type SubagentStart,
  useHeldSubagentStart,
  useSubagentStart,
} from "./subagentStart";

interface ChatState {
  readonly status: string;
  readonly data: Option.Option<unknown>;
  readonly error: Option.Option<string>;
}
const LOADING: ChatState = { status: "empty", data: Option.none(), error: Option.none() };
const chat = vi.hoisted(() => ({
  state: undefined as unknown as Atom.Writable<ChatState>,
  lead: undefined as unknown as Atom.Atom<unknown>,
  shells: undefined as unknown as Atom.Atom<ReadonlyArray<never>>,
}));

vi.mock("./threads", () => ({
  environmentThreadShells: {
    get threadShellsAtom() {
      return chat.shells;
    },
  },
  environmentThreadDetails: { stateAtom: () => chat.state, threadAtom: () => chat.lead },
}));

const environmentId = EnvironmentId.make("remote");
const child = scopeThreadRef(environmentId, ThreadId.make("child"));
const start = {
  lead: scopeThreadRef(environmentId, ThreadId.make("lead")),
  agent: { title: "Search that finds old chats" },
} as SubagentStart;

function Page(props: { readonly start: SubagentStart | null; readonly chatExists: boolean }) {
  const held = useHeldSubagentStart(child, props.start, props.chatExists);
  return held === null ? "chat" : "start page";
}

let registry: AtomRegistry.AtomRegistry;
let renderer: ReactTestRenderer;
const show = (props: { readonly start: SubagentStart | null; readonly chatExists: boolean }) =>
  act(async () => {
    const page = (
      <RegistryContext.Provider value={registry}>
        <Page {...props} />
      </RegistryContext.Provider>
    );
    if (renderer === undefined) renderer = create(page);
    else renderer.update(page);
  });
const setChat = (state: ChatState) => act(async () => registry.set(chat.state, state));

beforeEach(() => {
  chat.state = Atom.make(LOADING).pipe(Atom.keepAlive);
  registry = AtomRegistry.make();
  renderer = undefined as never;
});

it("keeps the start page until the chat has its messages, then lets go for good", async () => {
  await show({ start, chatExists: false });
  expect(renderer.toJSON()).toBe("start page");
  await show({ start: null, chatExists: true });
  expect(renderer.toJSON()).toBe("start page");
  await setChat({ ...LOADING, status: "live", data: Option.some({}) });
  expect(renderer.toJSON()).toBe("chat");
  await setChat(LOADING);
  expect(renderer.toJSON()).toBe("chat");
});

it("gives way to a chat that cannot load, so its error shows", async () => {
  await show({ start, chatExists: false });
  await show({ start: null, chatExists: true });
  await setChat({ ...LOADING, error: Option.some("The connection was lost") });
  expect(renderer.toJSON()).toBe("chat");
});

it("does not hold back a chat that was opened without a start page", async () => {
  await show({ start: null, chatExists: true });
  expect(renderer.toJSON()).toBe("chat");
});

it.each([
  ["a remote subagent still being set up", { status: "pending", remote: { environmentId } }, true],
  ["a remote subagent that could not start", { status: "failed", remote: { environmentId } }, true],
  ["a remote subagent that finished", { status: "completed", remote: { environmentId } }, false],
  ["a subagent here that failed", { status: "failed" }, false],
  ["a subagent here that finished", { status: "completed" }, false],
])("knows whether a missing chat can be %s", async (_name, record, stands) => {
  chat.shells = Atom.make([]);
  chat.lead = Atom.make({
    projection: { subagents: [{ childThreadId: child.threadId, ...record }] },
  });
  rememberSubagentLead(child, start.lead);
  const Record = () => (useSubagentStart(child) === null ? "chat is gone" : "start page");
  await act(async () => {
    renderer = create(
      <RegistryContext.Provider value={appAtomRegistry}>
        <Record />
      </RegistryContext.Provider>,
    );
  });
  expect(renderer.toJSON()).toBe(stands ? "start page" : "chat is gone");
  await act(async () => renderer.unmount());
});

it.each([
  ["is still being set up", { status: "pending", remote: { environmentId } }, true],
  ["may have run before it failed", { status: "failed", remote: { environmentId } }, false],
  ["was stopped", { status: "cancelled", remote: { environmentId } }, false],
  ["is running", { status: "running", remote: { environmentId } }, false],
])("waits for the chat unless the subagent surely never ran: %s", (_name, record, known) => {
  expect(isKnownNotToHaveRun(record as SubagentStart["agent"])).toBe(known);
});
