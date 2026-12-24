// @vitest-environment jsdom
import { EnvironmentId } from "@t3tools/contracts";
import * as Redacted from "effect/Redacted";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  allowed: true,
  ownerAccess: "owner" as "owner" | "t3-connect" | "not-owner",
  save: vi.fn(),
  commandOptions: null as null | Record<string, unknown>,
}));

vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) => atom,
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    saveApiKey: {
      permissionAtom: () => state.allowed,
    },
  },
}));
vi.mock("../../state/session", () => ({
  environmentSession: {
    ownerAccessAtom: () => state.ownerAccess,
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (_cmd: unknown, options: Record<string, unknown>) => {
    state.commandOptions = options;
    return state.save;
  },
}));

import { AddSecretDialog } from "./AddSecretDialog";

const SECRET_VALUE = "sk_live_SUPER_SECRET_TEST_VALUE_987654";
const envId = EnvironmentId.make("env-local");

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("AddSecretDialog", () => {
  let container: HTMLDivElement;
  let root: Root;
  const originalConsole = {
    log: console.log,
    warn: console.warn,
    error: console.error,
    info: console.info,
  };
  let consoleCalls: unknown[];

  beforeEach(() => {
    state.allowed = true;
    state.ownerAccess = "owner";
    state.save.mockReset();
    state.commandOptions = null;
    localStorage.clear();
    sessionStorage.clear();
    consoleCalls = [];
    for (const level of ["log", "warn", "error", "info"] as const) {
      console[level] = (...args: unknown[]) => {
        consoleCalls.push(args);
      };
    }
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    Object.assign(console, originalConsole);
    localStorage.clear();
    sessionStorage.clear();
  });

  it("saves via Settings API key storage, wipes the value, and never leaks it anywhere", async () => {
    let observedWhileSaving: string | null = null;
    let savedRedacted: Redacted.Redacted<string> | null = null;
    state.save.mockImplementation(
      async (payload: {
        environmentId: EnvironmentId;
        input: { action: string; name: string; replaceId: null; secret: Redacted.Redacted<string> };
      }) => {
        savedRedacted = payload.input.secret;
        observedWhileSaving = Redacted.value(payload.input.secret);
        expect(JSON.stringify(payload)).not.toContain(SECRET_VALUE);
        return { _tag: "Success", value: [] };
      },
    );
    const onSaved = vi.fn();
    const onClose = vi.fn();

    await act(async () => {
      root.render(<AddSecretDialog environmentId={envId} onSaved={onSaved} onClose={onClose} />);
    });

    // Telemetry and console failure reporting must be disabled on the command hook.
    expect(state.commandOptions).toMatchObject({ reportFailure: false, reportDefect: false });

    const nameInput = document.querySelector<HTMLInputElement>(
      'input[placeholder="SERVICE_API_KEY"]',
    )!;
    const valueInput = document.querySelector<HTMLInputElement>(
      'input[placeholder="Paste the secret"]',
    )!;
    expect(valueInput.type).toBe("password");
    expect(valueInput.getAttribute("autocomplete")).toBe("off");

    await act(async () => {
      setInputValue(nameInput, "STRIPE_SECRET_KEY");
      setInputValue(valueInput, SECRET_VALUE);
    });

    const form = nameInput.closest("form")!;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(state.save).toHaveBeenCalledTimes(1);
    expect(observedWhileSaving).toBe(SECRET_VALUE);
    expect(onSaved).toHaveBeenCalledWith("STRIPE_SECRET_KEY");
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(valueInput.value).toBe("");
    // After submit finishes, the Redacted wrapper itself is wiped and unreadable.
    expect(savedRedacted).not.toBeNull();
    expect(() => Redacted.value(savedRedacted!)).toThrow();

    // Value never enters DOM, storage, logs, or callback arguments.
    expect(document.body.textContent ?? "").not.toContain(SECRET_VALUE);
    expect(JSON.stringify(onSaved.mock.calls)).not.toContain(SECRET_VALUE);
    expect(JSON.stringify({ ...localStorage })).not.toContain(SECRET_VALUE);
    expect(JSON.stringify({ ...sessionStorage })).not.toContain(SECRET_VALUE);
    expect(JSON.stringify(consoleCalls)).not.toContain(SECRET_VALUE);
  });

  it("never shows a failed RPC error message that echoes the secret value", async () => {
    state.save.mockResolvedValue({
      _tag: "Failure",
      cause: { _tag: "Fail", error: new Error(`server rejected ${SECRET_VALUE}`) },
    });
    const onSaved = vi.fn();

    await act(async () => {
      root.render(<AddSecretDialog environmentId={envId} onSaved={onSaved} onClose={vi.fn()} />);
    });

    const nameInput = document.querySelector<HTMLInputElement>(
      'input[placeholder="SERVICE_API_KEY"]',
    )!;
    const valueInput = document.querySelector<HTMLInputElement>(
      'input[placeholder="Paste the secret"]',
    )!;
    await act(async () => {
      setInputValue(nameInput, "STRIPE_SECRET_KEY");
      setInputValue(valueInput, SECRET_VALUE);
    });
    await act(async () => {
      nameInput
        .closest("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(onSaved).not.toHaveBeenCalled();
    const alert = document.querySelector('[role="alert"]');
    expect(alert?.textContent).toBeTruthy();
    expect(alert?.textContent ?? "").not.toContain(SECRET_VALUE);
    expect(document.body.textContent ?? "").not.toContain(SECRET_VALUE);
    expect(valueInput.value).toBe("");
    expect(JSON.stringify(consoleCalls)).not.toContain(SECRET_VALUE);
  });

  it("rejects remote non-owner connections", async () => {
    state.ownerAccess = "t3-connect";
    await act(async () => {
      root.render(<AddSecretDialog environmentId={envId} onSaved={vi.fn()} onClose={vi.fn()} />);
    });

    const valueInput = document.querySelector<HTMLInputElement>(
      'input[placeholder="Paste the secret"]',
    )!;
    expect(valueInput.disabled).toBe(true);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("direct connection");
  });
});
