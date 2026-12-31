import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it, vi } from "vite-plus/test";
import { EnvironmentId, SecretRequestError, ThreadId, TurnItemId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type { ConnectionOwnerAccess } from "@t3tools/client-runtime/connection";
import type { SecretRequestItem } from "@t3tools/client-runtime/secret-request";
import * as Cause from "effect/Cause";

const test = vi.hoisted(() => ({
  answer: vi.fn(),
  allowed: true,
  access: "unknown" as ConnectionOwnerAccess,
  keys: [] as Array<Record<string, unknown>>,
  hideNames: false,
}));
vi.mock("../../hooks/useSettings", async (original) => ({
  ...(await original<typeof import("../../hooks/useSettings")>()),
  useClientSettings: (select: (settings: typeof DEFAULT_CLIENT_SETTINGS) => unknown) =>
    select({ ...DEFAULT_CLIENT_SETTINGS, screenRecordingPrivacy: test.hideNames }),
  useClientSettingsHydrated: () => true,
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) => (atom === "owner-access" ? test.access : test.allowed),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    answerSecretRequest: { permissionAtom: () => null },
    apiKeys: () => "saved-keys",
  },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (atom: unknown) => ({ data: atom === "saved-keys" ? test.keys : null }),
}));
vi.mock("../../state/session", () => ({
  environmentSession: { ownerAccessAtom: () => "owner-access" },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => test.answer }));
vi.mock("../ui/button", () => ({
  Button: (props: React.ComponentProps<"button">) => <button {...props} />,
}));
vi.mock("../ui/input", () => ({
  Input: (props: React.ComponentProps<"input">) => <input {...props} />,
}));
vi.mock("./WorkLog", () => ({ WorkLogRow: () => null }));
import { SecretRequestCard } from "./SecretRequestCard";

const item = {
  id: TurnItemId.make("fake-request"),
  threadId: ThreadId.make("fake-thread"),
  type: "secret_request",
  secretStatus: "pending",
  label: "Fake service",
  reason: "Call the platform",
  apiKey: { name: "FAKE_API_KEY" },
} as SecretRequestItem;

it("starts each approval in this chat, names the repo on explicit opt-in, and never asks for a saved value", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  test.answer.mockClear().mockResolvedValue({ _tag: "Success" });
  test.allowed = true;
  let view: ReactTestRenderer | undefined;
  const render = (id: string, insideRepo: boolean) => {
    const row: SecretRequestItem = {
      ...item,
      id: TurnItemId.make(id),
      apiKey: {
        name: "OPENAI_API_KEY",
        access: {
          chat: { device: "Mac", id: item.threadId, title: "Tests" },
          ...(insideRepo
            ? { repo: { root: "/code/project", otherRoot: "/work/project", name: "project" } }
            : {}),
          keys: [
            {
              id: "fixture",
              name: "OPENAI_API_KEY",
              variable: "OPENAI_API_KEY",
              savedAs: "MY_KEY",
              title: "OpenAI",
              endpoint: "https://api.openai.com",
              once: false,
            },
          ],
        },
      },
    };
    return (
      <SecretRequestCard
        item={row}
        visibility="local"
        environmentId={EnvironmentId.make("device")}
      />
    );
  };
  const radios = () => view!.root.findAllByType("input");
  const confirm = (label: string) =>
    view!.root.findAllByType("button").find((b) => b.children.includes(label))!;
  try {
    await act(async () => {
      view = create(render("one", true));
    });
    expect(radios().map((r) => [r.props.type, r.props.checked])).toEqual([
      ["radio", true],
      ["radio", false],
    ]);
    await act(async () => radios()[1]!.props.onChange());
    expect(JSON.stringify(view!.toJSON())).toContain("/work/project");
    // With names hidden the choice stays, without the repo's name and folders.
    test.hideNames = true;
    await act(async () => view!.update(render("one", true)));
    expect(radios()[1]!.props.checked).toBe(true);
    expect(JSON.stringify(view!.toJSON())).not.toMatch(/project"|\/project/);
    test.hideNames = false;
    await act(async () => view!.update(render("one", true)));
    await act(async () => confirm("Allow for this repo").props.onClick());
    expect(test.answer).toHaveBeenCalledWith({
      environmentId: "device",
      input: {
        threadId: item.threadId,
        turnItemId: "one",
        answer: { type: "approve-project", scope: "repo" },
      },
    });
    await act(async () => view!.update(render("two", true)));
    expect(radios().map((r) => r.props.checked)).toEqual([true, false]);
    await act(async () => view!.update(render("scratch", false)));
    expect(radios()).toHaveLength(0);
    await act(async () => confirm("Allow for this chat").props.onClick());
    expect(test.answer).toHaveBeenLastCalledWith({
      environmentId: "device",
      input: {
        threadId: item.threadId,
        turnItemId: "scratch",
        answer: { type: "approve-project", scope: "chat" },
      },
    });
  } finally {
    await act(async () => view?.unmount());
    vi.unstubAllGlobals();
  }
});

it("keeps entry private, reveals on demand, sends selected scope/expiry only through the private RPC, then clears", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  test.answer.mockResolvedValue({ _tag: "Success" });
  test.allowed = true;
  let renderer: ReactTestRenderer | undefined;
  try {
    await act(async () => {
      renderer = create(
        <SecretRequestCard
          environmentId={EnvironmentId.make("fake-env")}
          item={item}
          visibility="local"
        />,
      );
    });
    const root = () => renderer!.root;
    const button = (text: string) =>
      root()
        .findAllByType("button")
        .find((element) => element.children.includes(text))!;
    const input = () =>
      root()
        .findAllByType("input")
        .find((element) => element.props.type !== "date")!;
    expect(input().props.type).toBe("password");
    await act(async () =>
      input().props.onChange({ currentTarget: { value: "obviously-fake-ui-key" } }),
    );
    await act(async () => button("Show").props.onClick());
    expect(input().props.type).toBe("text");
    await act(async () => button("This chat only").props.onClick({ nativeEvent: {} }));
    await act(async () => button("Never").props.onClick({ nativeEvent: {} }));
    await act(async () =>
      root()
        .findByType("form")
        .props.onSubmit({ preventDefault() {} }),
    );
    expect(test.answer).toHaveBeenLastCalledWith({
      environmentId: "fake-env",
      input: {
        threadId: "fake-thread",
        turnItemId: "fake-request",
        answer: { type: "save", secret: "obviously-fake-ui-key", scope: "chat", expiresAt: null },
      },
    });
    expect(input().props.value).toBe("");
    expect(input().props.type).toBe("password");
  } finally {
    await act(async () => renderer?.unmount());
    vi.unstubAllGlobals();
  }
});

it("uses all chats and no expiry by default and refuses to answer after permission is revoked", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  test.answer.mockClear();
  test.allowed = true;
  let renderer: ReactTestRenderer | undefined;
  try {
    await act(async () => {
      renderer = create(
        <SecretRequestCard
          environmentId={EnvironmentId.make("fake-env")}
          item={item}
          visibility="local"
        />,
      );
    });
    const input = renderer!.root.findAllByType("input")[0]!;
    await act(async () =>
      input.props.onChange({ currentTarget: { value: "obviously-fake-ui-key" } }),
    );
    await act(async () =>
      renderer!.root.findByType("form").props.onSubmit({ preventDefault() {} }),
    );
    expect(test.answer.mock.lastCall?.[0].input.answer).toMatchObject({
      scope: "all",
      expiresAt: null,
    });
    test.allowed = false;
    await act(async () =>
      renderer!.update(
        <SecretRequestCard
          environmentId={EnvironmentId.make("fake-env")}
          item={item}
          visibility="local"
        />,
      ),
    );
    await act(async () =>
      renderer!.root.findByType("form").props.onSubmit({ preventDefault() {} }),
    );
    expect(test.answer).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => renderer?.unmount());
    vi.unstubAllGlobals();
    test.allowed = true;
  }
});

it("asks for a credential in parts on one card and saves only once every part is filled", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  test.answer.mockClear();
  test.answer.mockResolvedValue({ _tag: "Success" });
  test.allowed = true;
  const inParts = {
    id: TurnItemId.make("fake-modal-request"),
    threadId: ThreadId.make("fake-thread"),
    type: "secret_request",
    secretStatus: "pending",
    label: "Modal token",
    reason: "Runs the GPU job",
    fields: [
      { label: "Token ID", placeholder: "ak-…" },
      { label: "Token secret", placeholder: "as-…" },
    ],
  } as unknown as SecretRequestItem;
  let renderer: ReactTestRenderer | undefined;
  try {
    await act(async () => {
      renderer = create(
        <SecretRequestCard
          environmentId={EnvironmentId.make("fake-env")}
          item={inParts}
          visibility="local"
        />,
      );
    });
    const inputs = () => renderer!.root.findAllByType("input");
    const save = () =>
      renderer!.root.findAllByType("button").find((element) => element.props.type === "submit")!;
    expect(inputs().map((input) => [input.props.placeholder, input.props.type])).toEqual([
      ["ak-…", "password"],
      ["as-…", "password"],
    ]);
    expect(renderer!.root.findAllByType("label").map((label) => label.children.join(""))).toEqual([
      "Token ID",
      "Token secret",
    ]);
    await act(async () => inputs()[0]!.props.onChange({ currentTarget: { value: "ak-fake-id" } }));
    expect(save().props.disabled).toBe(true);
    // Enter in the first part moves on instead of saving.
    const focus = vi.fn();
    const getElementById = vi.fn(() => ({ focus }));
    vi.stubGlobal("document", { getElementById });
    inputs()[0]!.props.onKeyDown({ key: "Enter", preventDefault: vi.fn() });
    expect(getElementById).toHaveBeenCalledWith(inputs()[1]!.props.id);
    expect(focus).toHaveBeenCalled();
    await act(async () =>
      inputs()[1]!.props.onChange({ currentTarget: { value: " as-fake-secret " } }),
    );
    expect(save().props.disabled).toBe(false);
    await act(async () =>
      renderer!.root.findByType("form").props.onSubmit({ preventDefault() {} }),
    );
    expect(test.answer).toHaveBeenLastCalledWith({
      environmentId: "fake-env",
      input: {
        threadId: "fake-thread",
        turnItemId: "fake-modal-request",
        answer: { type: "save", secrets: ["ak-fake-id", "as-fake-secret"] },
      },
    });
    expect(inputs().map((input) => input.props.value)).toEqual(["", ""]);
  } finally {
    await act(async () => renderer?.unmount());
    vi.unstubAllGlobals();
  }
});

it("over T3 Connect says where to approve instead of offering buttons the Mac refuses", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  test.answer.mockClear();
  test.allowed = true;
  test.access = "t3-connect";
  let view: ReactTestRenderer | undefined;
  try {
    await act(async () => {
      view = create(
        <SecretRequestCard
          item={{
            ...item,
            apiKey: {
              name: "OPENAI_API_KEY",
              access: {
                chat: { device: "Mac", id: item.threadId, title: "Tests" },
                keys: [
                  {
                    id: "fixture",
                    name: "OPENAI_API_KEY",
                    variable: "OPENAI_API_KEY",
                    savedAs: "OPENAI_API_KEY",
                    title: "OpenAI",
                    endpoint: "https://api.openai.com",
                    once: false,
                  },
                ],
              },
            },
          }}
          visibility="local"
          environmentId={EnvironmentId.make("device")}
        />,
      );
    });
    const buttons = view!.root.findAllByType("button").map((b) => b.children.join(""));
    expect(buttons).not.toContain("Allow for this chat");
    expect(buttons).not.toContain("Decline");
    expect(JSON.stringify(view!.toJSON())).toContain(
      "Approve this on the computer running SSHCode",
    );
    expect(test.answer).not.toHaveBeenCalled();
  } finally {
    test.access = "unknown";
    act(() => view?.unmount());
  }
});

it.each(["t3-connect", "not-owner"] as const)(
  "a new key over a connection without owner rights (%s) says where to save instead of a dead form",
  async (access) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    test.answer.mockClear();
    test.allowed = true;
    test.access = access;
    let view: ReactTestRenderer | undefined;
    try {
      await act(async () => {
        view = create(
          <SecretRequestCard
            item={item}
            visibility="local"
            environmentId={EnvironmentId.make("device")}
          />,
        );
      });
      expect(view!.root.findAllByType("input")).toEqual([]);
      expect(view!.root.findAllByType("button")).toEqual([]);
      const words = JSON.stringify(view!.toJSON());
      expect(words).toContain("Save this on the computer running SSHCode");
      // A direct window that isn't the owner's must not be told its connection is the trouble.
      expect(words.includes("direct connection")).toBe(access === "t3-connect");
      expect(words.includes("isn’t signed in as its owner")).toBe(access === "not-owner");
      expect(test.answer).not.toHaveBeenCalled();
    } finally {
      test.access = "unknown";
      act(() => view?.unmount());
    }
  },
);

const savedClaude = {
  id: "saved-key-id",
  name: "MY_CLAUDE",
  label: "My Claude",
  provider: "ANTHROPIC_API_KEY",
  scope: "all",
  threadId: null,
  createdAt: 0,
  expiresAt: null,
};

it("offers a fitting saved key above the paste box, and one tap answers with its id alone", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  test.answer.mockClear().mockResolvedValue({ _tag: "Success" });
  test.allowed = true;
  test.keys = [savedClaude, { ...savedClaude, id: "other", provider: "OPENAI_API_KEY" }];
  const { apiKey: _, ...secret } = item;
  const card = (label: string) => (
    <SecretRequestCard
      environmentId={EnvironmentId.make("fake-env")}
      item={{ ...secret, label, delivery: "file" }}
      visibility="local"
    />
  );
  let view: ReactTestRenderer | undefined;
  const use = () =>
    view!.root.findAllByType("button").filter((button) => button.children.includes("Copy"));
  try {
    await act(async () => {
      view = create(card("PI_ANTHROPIC_API_KEY"));
    });
    const text = JSON.stringify(view!.toJSON());
    expect(text.indexOf("Use a saved key")).toBeGreaterThan(0);
    expect(text.indexOf("or paste one")).toBeGreaterThan(text.indexOf("Use a saved key"));
    expect(text).toContain("MY_CLAUDE · Anthropic · Never expires");
    expect(text).toContain("in a private file this agent's commands can read for 24 hours");
    expect(view!.root.findAllByType("input")).toHaveLength(1);
    // The agent gets the value itself here, so the card says so before the tap.
    expect(text).toContain("Copies it to a private file for 24 hours");
    expect(use().map((button) => button.props["aria-label"])).toEqual(["Copy My Claude"]);
    await act(async () => use()[0]!.props.onClick());
    expect(test.answer).toHaveBeenCalledWith({
      environmentId: "fake-env",
      input: {
        threadId: item.threadId,
        turnItemId: item.id,
        answer: { type: "use-saved", keyId: "saved-key-id" },
      },
    });
    // A key card approves the key instead, and copies nothing.
    await act(async () =>
      view!.update(
        <SecretRequestCard
          environmentId={EnvironmentId.make("fake-env")}
          item={{ ...item, apiKey: { name: "PI_KEY", provider: "ANTHROPIC_API_KEY" } }}
          visibility="local"
        />,
      ),
    );
    expect(use()).toHaveLength(0);
    expect(
      view!.root.findAllByProps({ "aria-label": "Use My Claude" }, { deep: false }),
    ).toHaveLength(1);
    expect(JSON.stringify(view!.toJSON())).not.toContain("Copies it");
    // Nothing fits: the card is the one it always was.
    await act(async () => view!.update(card("Mac administrator password")));
    expect(use()).toHaveLength(0);
    expect(JSON.stringify(view!.toJSON())).not.toContain("paste one");
    // Without permission the keys are not even asked for.
    test.allowed = false;
    await act(async () => view!.update(card("PI_ANTHROPIC_API_KEY")));
    expect(use()).toHaveLength(0);
  } finally {
    test.allowed = true;
    test.keys = [];
    await act(async () => view?.unmount());
    vi.unstubAllGlobals();
  }
});

it("asks to confirm the provider of a saved key instead of pasting it again", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  test.answer.mockClear().mockResolvedValue({ _tag: "Success" });
  test.allowed = true;
  let view: ReactTestRenderer | undefined;
  try {
    await act(async () => {
      view = create(
        <SecretRequestCard
          environmentId={EnvironmentId.make("fake-env")}
          item={{
            ...item,
            apiKey: { name: "SIDE_KEY", provider: "OPENROUTER_API_KEY", savedId: "saved-side" },
          }}
          visibility="local"
        />,
      );
    });
    expect(view!.root.findAllByType("input")).toHaveLength(0);
    expect(JSON.stringify(view!.toJSON())).toContain("Use SIDE_KEY with OpenRouter?");
    const confirm = view!.root
      .findAllByType("button")
      .find((button) => button.children.includes("Use this key"))!;
    await act(async () => confirm.props.onClick());
    expect(test.answer.mock.lastCall?.[0].input.answer).toEqual({
      type: "use-saved",
      keyId: "saved-side",
    });
  } finally {
    await act(async () => view?.unmount());
    vi.unstubAllGlobals();
  }
});

it("asks to allow one program, and keeps the question while this window has no direct line", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  test.answer.mockClear();
  test.allowed = true;
  const row: SecretRequestItem = {
    ...item,
    label: "Let run_probe.py use your Parallel key?",
    reason: "python run_probe.py, on Remote",
    apiKey: {
      name: "PARALLEL_API_KEY",
      connect: {
        keyId: "parallel",
        connection: {
          device: "Remote",
          kind: "command",
          tool: "run_probe.py",
          variable: "PARALLEL_API_KEY",
          target: "/work/.venv/bin/python",
          argsDigest: "0".repeat(64),
          delivery: "env",
        },
        args: ["/work/run_probe.py"],
        until: 1,
      },
    },
  };
  const card = () => (
    <SecretRequestCard item={row} visibility="local" environmentId={EnvironmentId.make("tower")} />
  );
  let view: ReactTestRenderer | undefined;
  const text = () => JSON.stringify(view!.toJSON());
  const buttons = () => view!.root.findAllByType("button");
  const press = (label: string) =>
    act(async () =>
      buttons()
        .find((b) => b.children.includes(label))!
        .props.onClick(),
    );
  try {
    test.access = "t3-connect";
    await act(async () => {
      view = create(card());
    });
    expect(text()).toContain("Let run_probe.py use your Parallel key?");
    expect(text()).toContain("The card stays open.");
    expect(buttons()).toEqual([]);

    // The line is back, but the server has not noticed yet: the refusal shows and nothing is lost.
    test.access = "unknown";
    await act(async () => view!.update(card()));
    expect(text()).not.toContain("The card stays open.");
    expect(text()).toContain("/work/.venv/bin/python /work/run_probe.py");
    expect(view!.root.findAllByType("input")).toEqual([]);
    test.answer.mockResolvedValue({
      _tag: "Failure",
      cause: Cause.fail(new SecretRequestError({ reason: "settings_write_required" })),
    });
    await press("Allow");
    expect(view!.root.findByProps({ role: "alert" }).children.join("")).toContain(
      "The card stays open.",
    );
    expect(buttons().map((b) => b.props.disabled)).toEqual([false, false]);

    // Nobody can allow what they cannot read: the card says the same while names are hidden.
    const asked = text();
    test.hideNames = true;
    await act(async () => view!.update(card()));
    expect(text()).toBe(asked);
    test.hideNames = false;

    test.answer.mockResolvedValue({ _tag: "Success" });
    await press("Allow");
    await press("Not now");
    expect(test.answer.mock.calls.map(([call]) => call.input.answer)).toEqual([
      { type: "connect" },
      { type: "connect" },
      { type: "decline" },
    ]);
  } finally {
    test.access = "unknown";
    await act(async () => view?.unmount());
    vi.unstubAllGlobals();
  }
});
