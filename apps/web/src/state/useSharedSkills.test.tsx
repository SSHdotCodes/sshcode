// @vitest-environment jsdom
import { publishSharedSkillsCatalog } from "@t3tools/client-runtime/providerSkills";
import { EnvironmentId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const listSkills = vi.fn();
vi.mock("./use-atom-command", () => ({ useAtomCommand: () => listSkills }));
vi.mock("./server", () => ({ serverEnvironment: { sharedSkillsList: {} } }));
vi.mock("../lib/idleWork", () => ({ whenIdle: (work: () => void) => idle.push(work) }));

import { useSharedSkillsCatalog } from "./useSharedSkills";

const idle: Array<() => void> = [];
const runIdle = () => act(async () => idle.splice(0).forEach((work) => work()));
let root: Root;

function Probe(props: { environmentId: EnvironmentId; listed?: boolean }) {
  const list = useSharedSkillsCatalog(props.environmentId, {
    listed: props.listed ?? false,
  });
  return list?.skills.map(({ name }) => name).join();
}
const show = async (environmentId: EnvironmentId) => {
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe environmentId={environmentId} />));
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  idle.length = 0;
  listSkills.mockReset();
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("reads the list once the page is idle, and not again for a chat reopened moments later", async () => {
  const environmentId = EnvironmentId.make("fresh");
  listSkills.mockImplementation(async () => {
    publishSharedSkillsCatalog(environmentId, { skills: [] } as never);
    return { _tag: "Success" };
  });
  await show(environmentId);
  expect(listSkills).not.toHaveBeenCalled();
  await runIdle();
  expect(listSkills).toHaveBeenCalledTimes(1);

  await act(async () => root.unmount());
  await show(environmentId);
  await runIdle();
  expect(listSkills).toHaveBeenCalledTimes(1);

  await act(async () => root.unmount());
  vi.advanceTimersByTime(10_001);
  await show(environmentId);
  await runIdle();
  expect(listSkills).toHaveBeenCalledTimes(2);
});

it("keeps trying while the list has never been read", async () => {
  listSkills.mockResolvedValue({ _tag: "Failure" });
  await show(EnvironmentId.make("down"));
  await runIdle();
  await act(async () => vi.advanceTimersByTimeAsync(2_000));
  expect(listSkills).toHaveBeenCalledTimes(2);
  await act(async () => vi.advanceTimersByTimeAsync(4_000));
  expect(listSkills).toHaveBeenCalledTimes(3);
});

it("shares an in-flight read on one computer and retries it for a pane that stays open", async () => {
  const first = EnvironmentId.make("first");
  const second = EnvironmentId.make("second");
  let fail!: () => void;
  const pending = new Promise<{ _tag: "Failure" }>((resolve) => {
    fail = () => resolve({ _tag: "Failure" });
  });
  listSkills.mockImplementation(({ environmentId }) =>
    environmentId === first ? pending : Promise.resolve({ _tag: "Success" }),
  );
  await show(first);
  await runIdle();
  await act(async () =>
    root.render(
      <>
        <Probe environmentId={first} />
        <Probe key="staying" environmentId={first} />
        <Probe environmentId={second} />
      </>,
    ),
  );
  await runIdle();
  const computers = () => listSkills.mock.calls.map(([request]) => request.environmentId);
  expect(computers()).toEqual([first, second]);

  await act(async () => root.render(<Probe key="staying" environmentId={first} />));
  await act(async () => fail());
  await act(async () => vi.advanceTimersByTimeAsync(2_000));
  expect(computers()).toEqual([first, second, first]);
});

it("reads at once for the settings page, and again when its window comes to the front", async () => {
  const environmentId = EnvironmentId.make("two-windows");
  const skills = [{ name: "before" }];
  listSkills.mockImplementation(async () => {
    publishSharedSkillsCatalog(environmentId, { skills: [...skills] } as never);
    return { _tag: "Success" };
  });
  const host = document.createElement("div");
  root = createRoot(host);
  await act(async () => root.render(<Probe environmentId={environmentId} listed />));
  expect(host.textContent).toBe("before");
  // Another window changed it meanwhile.
  skills[0] = { name: "changed elsewhere" };
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(host.textContent).toBe("changed elsewhere");

  // Every open chat uses the list too; coming back to the app must not make each of them ask.
  await act(async () => root.render(<Probe environmentId={environmentId} />));
  listSkills.mockClear();
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(listSkills).not.toHaveBeenCalled();
});

it("shows a change made while another window's old skill list was on the way", async () => {
  const environmentId = EnvironmentId.make("list-in-flight");
  let finish!: () => void;
  const first = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let name = "first";
  listSkills.mockImplementation(async () => {
    const snapshot = name;
    if (snapshot === "first") await first;
    publishSharedSkillsCatalog(environmentId, { skills: [{ name: snapshot }] } as never);
    return { _tag: "Success" };
  });
  const host = document.createElement("div");
  root = createRoot(host);
  await act(async () => root.render(<Probe environmentId={environmentId} listed />));
  name = "changed";
  await act(async () => window.dispatchEvent(new Event("focus")));
  await act(async () => finish());
  expect(host.textContent).toBe("changed");
});

it("retries a failed refresh while the previous skill list is still fresh", async () => {
  const environmentId = EnvironmentId.make("reconnect");
  const host = document.createElement("div");
  root = createRoot(host);
  listSkills.mockImplementation(async () => {
    publishSharedSkillsCatalog(environmentId, { skills: [{ name: "first" }] } as never);
    return { _tag: "Success" };
  });
  await act(async () => root.render(<Probe environmentId={environmentId} listed />));
  listSkills.mockResolvedValueOnce({ _tag: "Failure" }).mockImplementation(async () => {
    publishSharedSkillsCatalog(environmentId, { skills: [{ name: "updated" }] } as never);
    return { _tag: "Success" };
  });
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(host.textContent).toBe("first");
  await act(async () => vi.advanceTimersByTimeAsync(2_000));
  expect(host.textContent).toBe("updated");
});
