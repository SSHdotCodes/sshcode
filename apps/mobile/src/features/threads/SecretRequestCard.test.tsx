// @vitest-environment jsdom
import type { ConnectionOwnerAccess } from "@t3tools/client-runtime/connection";
import {
  EnvironmentId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
} from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const test = vi.hoisted(() => ({
  access: "unknown" as ConnectionOwnerAccess,
  answer: vi.fn(),
  keys: [] as Array<Record<string, unknown>>,
}));
vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Pressable: (props: { children?: ReactNode; disabled?: boolean; onPress?: () => void }) => (
    <button disabled={props.disabled} onClick={props.onPress}>
      {props.children}
    </button>
  ),
}));
vi.mock("../../components/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AppTextInput: (props: { editable?: boolean; accessibilityLabel?: string }) => (
    <input aria-label={props.accessibilityLabel} disabled={props.editable === false} />
  ),
}));
vi.mock("../../components/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) => (atom === "owner-access" ? test.access : true),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    answerSecretRequest: { permissionAtom: () => "permitted" },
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
vi.mock("./RequestActionButton", () => ({
  RequestActionButton: (props: { label: string; disabled?: boolean }) => (
    <button disabled={props.disabled}>{props.label}</button>
  ),
}));
vi.mock("./ApiKeyExpiryPicker", () => ({ ApiKeyExpiryPicker: () => null }));
vi.mock("../cloud/AddThisPhone", () => ({ AddThisPhone: () => <p>Add this phone</p> }));

import { SecretRequestCard } from "./SecretRequestCard";

const newKey = {
  item: {
    id: TurnItemId.make("fake-request"),
    threadId: ThreadId.make("fake-thread"),
    type: "secret_request",
    secretStatus: "pending",
    label: "Fake service",
    reason: "Call the platform",
    apiKey: { name: "FAKE_API_KEY" },
  },
  visibility: "local",
} as unknown as OrchestrationV2ProjectedTurnItem;

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  test.access = "unknown";
  test.keys = [];
});

const render = (access: ConnectionOwnerAccess, projectedItem = newKey) => {
  test.access = access;
  act(() =>
    root.render(
      <SecretRequestCard
        environmentId={EnvironmentId.make("mac")}
        projectedItem={projectedItem}
        iconColor="black"
      />,
    ),
  );
  return {
    addPhone: host.textContent?.includes("Add this phone") === true,
    inputs: host.querySelectorAll("input").length,
    buttons: [...host.querySelectorAll("button")].map((button) => button.textContent),
  };
};

// 12-19: a phone signed in with T3 Connect got a new-key form the Mac refuses, and no way in.
it("offers adding this phone, not a dead form, for a new key over T3 Connect", () => {
  expect(render("t3-connect")).toEqual({ addPhone: true, inputs: 0, buttons: [] });
});

it("keeps the form for an owner connection", () => {
  const card = render("owner");
  expect(card.addPhone).toBe(false);
  expect(card.inputs).toBe(1);
  expect(card.buttons).toContain("Save");
});

it("offers a fitting saved key, and one tap answers with its id alone", async () => {
  test.answer.mockClear().mockResolvedValue({ _tag: "Success" });
  test.keys = [
    {
      id: "saved-key-id",
      name: "MY_CLAUDE",
      label: "My Claude",
      provider: "ANTHROPIC_API_KEY",
      scope: "all",
      threadId: null,
      createdAt: 0,
      expiresAt: null,
    },
  ];
  const secret = {
    ...newKey,
    item: { ...newKey.item, label: "PI_ANTHROPIC_API_KEY", apiKey: undefined, delivery: "file" },
  } as OrchestrationV2ProjectedTurnItem;
  render("owner", secret);
  const use = [...host.querySelectorAll("button")].find((button) =>
    button.textContent?.startsWith("My Claude"),
  )!;
  expect(use.textContent).toContain("MY_CLAUDE · Anthropic · Never expires");
  // The same words as on the web: this copies the key, it does not approve it.
  expect(use.textContent).toMatch(/Copy$/);
  expect(host.textContent).toContain("Copies it to a private file for 24 hours");
  await act(async () => use.click());
  expect(test.answer.mock.lastCall?.[0].input.answer).toEqual({
    type: "use-saved",
    keyId: "saved-key-id",
  });
  // Over T3 Connect the keys are neither asked for nor shown.
  expect(render("t3-connect", secret).buttons).toEqual([]);
});
