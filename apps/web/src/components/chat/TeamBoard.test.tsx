// @vitest-environment jsdom

import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { teamBoardOpens } from "@t3tools/client-runtime/state/team-board";
import { EnvironmentId, type ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/reactivity";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const board = vi.hoisted(() => ({
  navigate: vi.fn(),
  posted: [] as string[],
  postIds: [] as string[],
  problem: undefined as string | undefined,
  delaySummary: false,
  deliverSummary: () => {},
  finishPost: (_result: AsyncResult.AsyncResult<void, unknown>) => {},
}));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => board.navigate }));
vi.mock("../../state/entities", () => ({ useServerConfig: () => null }));
vi.mock("../../state/environmentLabels", async () => {
  const { Atom } = await import("effect/reactivity");
  return { displayLabelsAtom: Atom.make(new Map([["environment-1", "Orchard"]])) };
});
vi.mock("../../hooks/usePrivacyMode", () => ({
  usePrivacyLabel: () => (_kind: string, _id: string, label: string) => label,
}));
vi.mock("../../state/use-atom-command", async () => {
  const { appAtomRegistry } = await import("../../rpc/atomRegistry");
  return {
    useAtomCommand:
      (command: { run: (registry: unknown, target: unknown) => unknown }) => (target: unknown) =>
        command.run(appAtomRegistry, target),
  };
});
vi.mock("../../state/teamBoard", async () => {
  const { createTeamBoardViewAtoms } = await import("@t3tools/client-runtime/state/team-board");
  const { createTeamBoardFixtureSource, teamBoardFixtureMembers } =
    await import("@t3tools/client-runtime/state/team-board-fixture");
  const { ThreadId } = await import("@t3tools/contracts");
  const { Atom } = await import("effect/reactivity");
  const source = createTeamBoardFixtureSource("repos");
  const [sol, neon, opus] = teamBoardFixtureMembers([]).map((member) => ({
    ...member,
    childThreadId: ThreadId.make(`chat-${member.id}`),
  }));
  const repos = [
    { id: "fx-push-live", name: "sshcode", members: [sol!.id, neon!.id, opus!.id] },
    { id: "fx-push-site", name: "site", members: [neon!.id, opus!.id] },
  ];
  return {
    teamBoardOpenAtom: Atom.family((_key: string) => Atom.make<unknown>(null)),
    teamBoardEnvironment: createTeamBoardViewAtoms({
      board: {
        subscribe: () => {
          throw new Error("The made-up board asks no server.");
        },
        post: { permissionAtom: () => Atom.make(true) },
      } as never,
      subagentsAtom: () => Atom.make([]),
      fixture: {
        ...source,
        members: () => [sol!, neon!, opus!],
        // The server names each repository's members with its posts.
        snapshot: (get, ref, subagents, request) => {
          const snapshot = source.snapshot(get, ref, subagents, request);
          if (request.kind === "summary" && board.delaySummary) {
            board.deliverSummary = () => get.setSelf(snapshot);
            return null;
          }
          if (
            board.problem !== undefined &&
            (request.kind === "details" || request.kind === "push")
          )
            return {
              active: false,
              postCount: 0,
              overlapCount: 0,
              presence: [],
              problem: board.problem,
            };
          return snapshot && request.kind === "details" ? { ...snapshot, repos } : snapshot;
        },
        post: {
          label: "message the team",
          run: (_registry, target) => {
            board.posted.push(target.input.text);
            board.postIds.push(target.input.clientRequestId!);
            return new Promise((resolve) => {
              board.finishPost = resolve as typeof board.finishPost;
            });
          },
        },
      },
    }),
  };
});

import { appAtomRegistry, AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { teamBoardEnvironment, teamBoardOpenAtom, type TeamBoardView } from "../../state/teamBoard";
import { TeamBoardDialog } from "./TeamBoard";

let leads = 0;
let lead: ScopedThreadRef;
let root: Root;

beforeEach(() => {
  lead = scopeThreadRef(EnvironmentId.make("environment-1"), ThreadId.make(`lead-${++leads}`));
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
      unobserve() {}
    },
  );
  Object.defineProperty(Element.prototype, "getAnimations", {
    configurable: true,
    value: () => [],
  });
  board.navigate.mockClear();
  board.delaySummary = false;
  board.deliverSummary = () => {};
  board.posted.length = 0;
  board.postIds.length = 0;
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const settle = async () => {
  await act(() => vi.advanceTimersByTimeAsync(0));
  await act(() => vi.advanceTimersToNextFrame());
};

async function open(view: TeamBoardView | null) {
  appAtomRegistry.set(teamBoardOpenAtom(threadKey(lead)), view);
  await act(() =>
    root.render(
      <AppAtomRegistryProvider>
        <TeamBoardDialog threadRef={lead} />
      </AppAtomRegistryProvider>,
    ),
  );
  await settle();
}

const find = <T extends Element = HTMLElement>(selector: string) =>
  document.querySelector<T>(selector);
const member = (name: string) =>
  [...document.querySelectorAll<HTMLElement>("[data-team-board-member]")].find((chip) =>
    chip.getAttribute("aria-label")?.startsWith(name),
  );
const posts = () => document.querySelectorAll("[data-team-board-post]").length;

async function click(element: Element | null | undefined) {
  await act(() => element!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
  await settle();
}

it("has a live board for the chat menu before anyone opens the dialog", async () => {
  board.delaySummary = true;
  await open(null);
  await act(() => board.deliverSummary());
  // The menu reads once, synchronously, when the user opens it.
  expect(teamBoardOpens(appAtomRegistry.get(teamBoardEnvironment.summaryAtom(lead)))).toBe("board");
  expect(posts()).toBe(0);
});

it("shows a repository's posts after picking one the chosen subagent does not work in", async () => {
  await open({ kind: "live", taskId: null });
  await click(member("Settings migration"));
  expect(member("Settings migration")!.getAttribute("aria-pressed")).toBe("true");
  await click(find("[data-team-board-repo-picker]"));
  await click(
    [...document.querySelectorAll('[role="menuitemradio"]')].find(
      (item) => item.textContent === "site",
    ),
  );
  expect(member("Settings migration")).toBeUndefined();
  expect(posts()).toBe(2);
});

it("says why a board has nothing to show instead of loading for good", async () => {
  board.problem = "This team board is no longer saved here.";
  await open({ kind: "live", taskId: null });
  board.problem = undefined;
  expect(document.body.textContent).toContain("This team board is no longer saved here.");
  expect(document.body.textContent).not.toMatch(/Loading the board|Nothing here yet|Ended/);
  expect(find('[aria-label="Message the team"]')).toBeNull();
});

it("counts no files as held now on a push that ended", async () => {
  await open({ kind: "live", taskId: null });
  expect(member("Theme default")!.textContent).toContain("3 files");
  await click(member("Theme default"));
  await act(() => root.render(null));
  const push = {
    id: "fx-push-earlier",
    startedAt: DateTime.makeUnsafe("2026-12-24T18:00:00Z"),
    endedAt: DateTime.makeUnsafe("2026-12-24T19:00:00Z"),
    members: [],
  };
  await open({ kind: "push", push, taskId: null });
  expect(member("Theme default")!.textContent).not.toContain("file");
});

it("lets somebody mark a post's words without leaving for its author's chat", async () => {
  await open({ kind: "live", taskId: null });
  const post = find('[data-team-board-post="fx-5"] > [data-team-board-kind]')!;
  window.getSelection()!.selectAllChildren(post.querySelector("p")!);
  await click(post);
  expect(board.navigate).not.toHaveBeenCalled();
  window.getSelection()!.removeAllRanges();
  await click(post);
  expect(board.navigate).toHaveBeenCalledOnce();
});

it("keeps the board drawn while its dialog fades out", async () => {
  let finishFade = () => {};
  const fade = new Promise<void>((resolve) => (finishFade = resolve));
  await open({ kind: "history" });
  Object.defineProperty(Element.prototype, "getAnimations", {
    configurable: true,
    value: () => [{ finished: fade }],
  });
  await click(find('[aria-label="Close"]'));
  expect(find("[data-team-board-history]")).not.toBeNull();
  finishFade();
  await settle();
});

it("keeps the keyboard in the message box while a message goes out", async () => {
  await open({ kind: "live", taskId: null });
  const box = find<HTMLTextAreaElement>('[aria-label="Message the team"]')!;
  const type = (text: string) =>
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, text);
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const enter = () =>
    act(() => box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  box.focus();
  await type("First");
  await enter();
  await enter();
  expect(board.posted).toEqual(["First"]);
  // A disabled box drops the focus.
  expect(box.disabled).toBe(false);
  expect(box.readOnly).toBe(true);
  await act(async () => board.finishPost(AsyncResult.success(undefined)));
  expect(box.value).toBe("");
  expect(box.readOnly).toBe(false);

  // A long paste stays whole, with how much is too much.
  expect(box.maxLength).toBe(-1);
  await type("x".repeat(500));
  await enter();
  expect(document.body.textContent).toContain("220 over 280");
  expect(board.posted).toEqual(["First"]);
});

it.each([
  { failure: "interrupted", cause: Cause.interrupt(), reopen: false },
  { failure: "interrupted and reopened", cause: Cause.interrupt(), reopen: true },
  {
    failure: "offline",
    reopen: false,
    cause: Cause.fail(
      new EnvironmentRpcUnavailableError({
        environmentId: EnvironmentId.make("environment-1"),
        message: "Garden is not connected.",
      }),
    ),
  },
])(
  "keeps an $failure post for retry under the same id and names its computer",
  async ({ cause, reopen }) => {
    await open({ kind: "live", taskId: null });
    let box = find<HTMLTextAreaElement>('[aria-label="Message the team"]')!;
    const type = (text: string) =>
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
          box,
          text,
        );
        box.dispatchEvent(new Event("input", { bubbles: true }));
      });
    const send = async (answer: AsyncResult.AsyncResult<void, unknown>) => {
      await act(() =>
        box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
      );
      await act(async () => board.finishPost(answer));
    };
    await type("Ship it");
    await send(AsyncResult.failure(cause));
    expect(box.value).toBe("Ship it");
    expect(document.body.textContent).toContain("Orchard didn’t confirm this post. Try again.");
    expect(document.body.textContent).not.toContain("is not connected");
    if (reopen) {
      await act(() => root.render(null));
      await open({ kind: "live", taskId: null });
      box = find<HTMLTextAreaElement>('[aria-label="Message the team"]')!;
      expect(box.value).toBe("Ship it");
    }
    await send(AsyncResult.success(undefined));
    expect(box.value).toBe("");
    expect(document.body.textContent).not.toContain("Try again");
    await type("Ship it");
    await send(AsyncResult.success(undefined));
    const [first, again, later] = board.postIds;
    expect(again).toBe(first);
    expect(later).not.toBe(first);
  },
);
