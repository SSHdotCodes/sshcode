import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it, vi } from "vite-plus/test";
import { deferred } from "../../test/deferred";
import { NewSubagentControl } from "./NewSubagentControl";

const { start } = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => start }));
vi.mock("../../state/threads", () => ({ threadEnvironment: { startSubagent: "start" } }));
vi.mock("../../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../../state/entities", () => ({ readThreadShells: () => [] }));
vi.mock("../../hooks/useSettings", () => ({ useEnvironmentSettings: () => ({}) }));
vi.mock("../../hooks/useNowMinute", () => ({ useNowMinute: () => "2026-11-17T12:00" }));
vi.mock("./newSubagentModels", () => ({
  newSubagentCandidates: () => [{ instanceId: "codex", model: "model" }],
}));
vi.mock("../../modelSelection", () => ({ getCustomModelOptionsByInstance: () => ({}) }));
vi.mock("../../providerInstances", () => ({
  deriveProviderInstanceEntries: () => [],
  applyProviderInstanceSettings: () => [],
  sortProviderInstanceEntries: () => [],
}));
vi.mock("./ProviderModelPicker", () => ({ ProviderModelPicker: () => null }));
vi.mock("./TraitsPicker", () => ({ TraitsPicker: () => null }));
vi.mock("../ui/popover", () => ({
  Popover: ({
    open,
    onOpenChange,
    children,
  }: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    children: ReactNode;
  }) => (
    <>
      <button onClick={() => onOpenChange(!open)}>Toggle</button>
      {open && children}
    </>
  ),
  PopoverTitle: "h2",
  PopoverTrigger: () => null,
  PopoverPopup: ({ children }: { children: ReactNode }) => children,
}));

function control() {
  return (
    <NewSubagentControl
      environmentId={EnvironmentId.make("env")}
      threadId={ThreadId.make("thread")}
      projectId={null}
      providers={[]}
      subagents={[]}
    />
  );
}

it("submits once when the popover is dismissed and reopened before the reply", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  let acknowledge!: () => void;
  start.mockReset().mockReturnValue(
    new Promise((resolve) => {
      acknowledge = () => resolve({ _tag: "Success" });
    }),
  );
  let view!: ReactTestRenderer;
  act(() => {
    view = create(control());
  });
  const toggle = () => act(() => view.root.findAllByType("button")[0]!.props.onClick());
  const submit = () =>
    act(() => view.root.findByType("form").props.onSubmit({ preventDefault() {} }));
  try {
    toggle();
    act(() =>
      view.root
        .findByType("textarea")
        .props.onChange({ currentTarget: { value: "Check the tests" } }),
    );
    submit();
    toggle();
    toggle();
    expect(view.root.findByType("textarea").props.value).toBe("Check the tests");
    submit();
    expect(start).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => acknowledge());
    act(() => view.unmount());
  }
});

it("keeps a new task typed after leaving the chat while the previous one starts", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const reply = deferred<{ _tag: "Success" }>();
  start.mockReset().mockReturnValue(reply.promise);
  let view!: ReactTestRenderer;
  act(() => {
    view = create(control());
  });
  const field = () => view.root.findByType("textarea").props;
  const openAndWrite = (value: string) => {
    act(() => view.root.findAllByType("button")[0]!.props.onClick());
    act(() => field().onChange({ currentTarget: { value } }));
  };
  try {
    openAndWrite("Check the tests");
    act(() =>
      field().onKeyDown({
        key: "Enter",
        metaKey: true,
        nativeEvent: { isComposing: true },
        preventDefault() {},
        currentTarget: { tagName: "TEXTAREA" },
        target: { tagName: "TEXTAREA" },
      }),
    );
    expect(start).not.toHaveBeenCalled();
    act(() => view.root.findByType("form").props.onSubmit({ preventDefault() {} }));
    expect(start).toHaveBeenCalledOnce();
    act(() => view.update(<p>Elsewhere</p>));
    act(() => view.update(control()));
    openAndWrite("Check the docs");
    await act(async () => reply.resolve({ _tag: "Success" }));
    expect(field().value).toBe("Check the docs");
    await act(async () => view.root.findByType("form").props.onSubmit({ preventDefault() {} }));
    act(() => view.root.findAllByType("button")[0]!.props.onClick());
    expect(field().value).toBe("");
  } finally {
    act(() => view.unmount());
    vi.unstubAllGlobals();
  }
});

it("keeps the brief and warns when the subagent may already be working", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  start.mockReset().mockResolvedValue(AsyncResult.failure(Cause.interrupt()));
  let view!: ReactTestRenderer;
  act(() => {
    view = create(control());
  });
  try {
    act(() => view.root.findAllByType("button")[0]!.props.onClick());
    act(() =>
      view.root
        .findByType("textarea")
        .props.onChange({ currentTarget: { value: "Check the report" } }),
    );
    await act(async () => view.root.findByType("form").props.onSubmit({ preventDefault() {} }));
    expect(view.root.findByType("textarea").props.value).toBe("Check the report");
    expect(view.root.findByProps({ role: "alert" }).children.join("")).toContain(
      "Check the subagent list",
    );
  } finally {
    act(() => view.unmount());
    vi.unstubAllGlobals();
  }
});
