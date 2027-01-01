// @vitest-environment jsdom
import { EnvironmentId, type ClaudeRcSession } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  run: vi.fn(
    async (_input: {
      input: { requestId?: string };
    }): Promise<{ _tag: string; cause?: unknown }> => ({ _tag: "Success" }),
  ),
  state: null as unknown,
}));

vi.mock("@effect/atom-react", async (original) => ({
  ...(await original<typeof import("@effect/atom-react")>()),
  useAtomValue: () => true,
}));
vi.mock("../../state/claudeRc", () => ({
  claudeRcEnvironment: { watch: () => null, command: { permissionAtom: () => null } },
}));
vi.mock("../../state/query", async (original) => ({
  ...(await original<typeof import("../../state/query")>()),
  useEnvironmentQuery: () => ({ data: mocks.state, error: null, refresh: vi.fn() }),
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => mocks.run }));
vi.mock("../WorkspacePageHeader", () => ({ WorkspacePageHeader: () => null }));
vi.mock("../ChatMarkdown", () => ({ default: () => null }));
vi.mock("../chat/MessagesTimeline", () => ({}));

import { TerminalSessionChat } from "./TerminalSessionChat";

const permission = (requestId: string) => ({
  requestId,
  toolName: "Bash",
  description: `Run ${requestId}`,
});
let container: HTMLDivElement;
let root: Root;
const show = (id = "one") =>
  act(async () =>
    root.render(
      <TerminalSessionChat
        environmentId={EnvironmentId.make("mac")}
        session={{ id, title: id } as ClaudeRcSession}
        machineLabel="Mac"
        onBack={vi.fn()}
      />,
    ),
  );
const field = () => container.querySelector("textarea")!;
const type = (text: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      field(),
      text,
    );
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.run.mockClear();
  mocks.state = {
    phase: "connected",
    working: false,
    items: [],
    permissions: [permission("first"), permission("second")],
  };
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("allows one request for a double click, though the next one moves under the pointer", async () => {
  await show();
  const allow = (detail: number) =>
    act(async () =>
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent === "Allow")!
        .dispatchEvent(new MouseEvent("click", { bubbles: true, detail })),
    );
  await allow(1);
  mocks.state = { ...(mocks.state as object), permissions: [permission("second")] };
  await show();
  await allow(2);
  expect(mocks.run.mock.calls.map(([call]) => call.input.requestId)).toEqual(["first"]);
  await allow(1);
  expect(mocks.run.mock.calls.map(([call]) => call.input.requestId)).toEqual(["first", "second"]);
});

it("keeps the typed message for each session while another page is open", async () => {
  await show();
  await type("Half a thought");
  await show("two");
  expect(field().value).toBe("");
  await act(async () => root.render(null));
  await show();
  expect(field().value).toBe("Half a thought");
});

it("sends a reply again under the same id while its answer is missing", async () => {
  await show("three");
  const send = () =>
    act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Send"]')!.click());
  mocks.run.mockImplementationOnce(async () => ({
    _tag: "Failure",
    cause: Cause.fail(new Error("The connection was lost.")),
  }));
  await type("Yes");
  await send();
  expect(field().value).toBe("Yes");
  await send();
  expect(field().value).toBe("");
  await type("Yes");
  await send();
  const ids = mocks.run.mock.calls.map(([call]) => call.input.requestId);
  expect(ids[0]).toBeTypeOf("string");
  expect(ids[1]).toBe(ids[0]);
  expect(ids[2]).not.toBe(ids[0]);
});

it("a late terminal reply leaves the next draft and its retry id alone", async () => {
  await show("late-reply");
  const send = () =>
    act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Send"]')!.click());
  let confirm!: () => void;
  mocks.run.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        confirm = () => resolve({ _tag: "Success" });
      }),
  );
  await type("Yes");
  await send();
  await act(async () => root.render(null));
  await show("late-reply");
  await type("");
  await type("Yes");
  mocks.run.mockImplementationOnce(async () => ({
    _tag: "Failure",
    cause: Cause.fail(new Error("connection lost")),
  }));
  await send();
  await act(async () => confirm());
  expect(field().value).toBe("Yes");
  await send();
  const ids = mocks.run.mock.calls.map(([call]) => call.input.requestId);
  expect(ids[1]).not.toBe(ids[0]);
  expect(ids[2]).toBe(ids[1]);
  expect(field().value).toBe("");
});

it("keeps an interrupted message and warns before another send", async () => {
  await show("unconfirmed");
  mocks.run.mockResolvedValueOnce({ _tag: "Failure", cause: Cause.interrupt() });
  await type("Run the checks");
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Send"]')!.click());
  expect(field().value).toBe("Run the checks");
  expect(container.textContent).toContain("Check the session before sending again.");
});
