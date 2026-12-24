// @vitest-environment jsdom
import { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const environmentId = EnvironmentId.make("env-tower");
const testState = vi.hoisted(() => ({ ownerPhoneSync: false, encryption: "end-to-end" as string }));

vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/AppText", () => ({
  AppText: ({
    children,
    accessibilityRole,
  }: {
    children?: ReactNode;
    accessibilityRole?: string;
  }) => <span role={accessibilityRole}>{children}</span>,
  AppTextInput: (props: {
    editable?: boolean;
    accessibilityLabel?: string;
    value?: string;
    onChangeText?: (value: string) => void;
  }) => (
    <input
      aria-label={props.accessibilityLabel}
      disabled={props.editable === false}
      value={props.value ?? ""}
      onChange={(event) => props.onChangeText?.(event.target.value)}
    />
  ),
}));
vi.mock("../threads/RequestActionButton", () => ({
  RequestActionButton: (props: { label: string; disabled?: boolean; onPress?: () => void }) => (
    <button type="button" disabled={props.disabled} onClick={props.onPress}>
      {props.label}
    </button>
  ),
}));
vi.mock("./ownerPhonePairing", () => ({
  normalizePairingCode: (code: string) => code.toUpperCase().replace(/[\s-]/gu, ""),
  thisPhoneLabel: () => Promise.resolve("Phone AAAA-BBBB-CCCC-DDDD"),
  thisPhonePairingProof: () => Promise.resolve("proof"),
}));

vi.mock("@effect/atom-react", () => ({ useAtomValue: (read: () => unknown) => read() }));
vi.mock("../../connection/catalog", () => ({
  environmentCatalog: {
    stateAtom: () => () =>
      AsyncResult.success({
        phase: "connected",
        encryption: testState.encryption,
        routeFailures: new Map(),
      }),
  },
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    claimOwnerPhone: {},
    configValueAtom: () => () => ({
      environment: { capabilities: { ownerPhoneSync: testState.ownerPhoneSync } },
    }),
  },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));

import { AddThisPhone } from "./AddThisPhone";

let root: Root;
let host: HTMLDivElement;

const render = () =>
  act(async () => {
    root.render(<AddThisPhone environmentId={environmentId} />);
  });

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  testState.ownerPhoneSync = false;
  testState.encryption = "end-to-end";
  host = document.createElement("div");
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
});

describe("AddThisPhone", () => {
  it("asks for the Mac's code only over an encrypted connection", async () => {
    await render();
    expect(host.querySelector('input[aria-label="Code from your Mac"]')).not.toBeNull();

    testState.encryption = "none-chosen";
    await render();
    expect(host.textContent).toContain("encrypted connection");
    expect(host.querySelector("input")).toBeNull();
  });

  it("asks for nothing on a computer that gets the phone from the Mac", async () => {
    testState.ownerPhoneSync = true;
    await render();
    expect(host.textContent).toContain("gets your phone from your Mac");
    expect(host.querySelector("input")).toBeNull();
    expect(host.querySelector("button")).toBeNull();
  });
});
