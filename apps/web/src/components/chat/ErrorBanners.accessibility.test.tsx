// @vitest-environment jsdom
import { __setClientSettingsForTests, persistClientSettingsPatch } from "../../hooks/useSettings";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { ThreadErrorBanner } from "./ThreadErrorBanner";
import { ProviderStatusBanner } from "./ProviderStatusBanner";

let root: Root;
let container: HTMLDivElement;
const error = "The provider disconnected.\n" + "Details for troubleshooting. ".repeat(20);
const status: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: null,
  status: "error",
  auth: { status: "authenticated" },
  checkedAt: "2026-11-08T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  message: error,
};
beforeEach(() => {
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
it.each(["thread", "provider"])(
  "lets keyboard users expand and select the full %s error",
  (kind) => {
    act(() =>
      root.render(
        kind === "thread" ? (
          <ThreadErrorBanner error={error} />
        ) : (
          <ProviderStatusBanner status={status} onDismiss={() => {}} />
        ),
      ),
    );
    const toggle = [...container.querySelectorAll("button")].find(
      (node) => node.textContent === "Show full error",
    )!;
    expect(toggle).toBeDefined();
    toggle.focus();
    expect(document.activeElement).toBe(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    act(() => toggle.click());
    const text = document.getElementById(toggle.getAttribute("aria-controls")!)!;
    expect(text.textContent).toBe(error);
    expect(text.classList.contains("line-clamp-3")).toBe(false);
    const range = document.createRange();
    range.selectNodeContents(text);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    expect(window.getSelection()!.toString()).toBe(error);
    act(() => toggle.click());
    expect(text.classList.contains("line-clamp-3")).toBe(true);
  },
);

it.each(["thread", "provider"])(
  "protects expanded %s details when toggled, keeping the original for Copy",
  async (kind) => {
    const message = "Marble account could not read /marble/plan.\n" + error;
    const account = { ...status, displayName: "Marble account", message };
    act(() =>
      root.render(
        kind === "thread" ? (
          <ThreadErrorBanner error={message} />
        ) : (
          <ProviderStatusBanner status={account} onDismiss={() => {}} />
        ),
      ),
    );
    act(() =>
      Array.from(container.querySelectorAll("button"))
        .find((button) => button.textContent === "Show full error")!
        .click(),
    );
    expect(container.textContent).toContain(message);
    await act(async () =>
      persistClientSettingsPatch({ screenRecordingPrivacy: true }, async () => {}),
    );
    expect(container.innerHTML).not.toMatch(/marble/i);
    const text = Array.from(container.querySelectorAll("div")).find(
      (node) => node.textContent === "Details hidden." && !node.children.length,
    )!;
    const setData = vi.fn();
    const copy = new Event("copy", { bubbles: true, cancelable: true });
    Object.defineProperty(copy, "clipboardData", { value: { setData } });
    text.dispatchEvent(copy);
    expect(copy.defaultPrevented).toBe(true);
    expect(setData).toHaveBeenCalledWith("text/plain", message);
    await act(async () =>
      persistClientSettingsPatch({ screenRecordingPrivacy: false }, async () => {}),
    );
    expect(container.textContent).toContain(message);
  },
);

it.each([
  ["Your subscription has expired.", "This plan has ended", "Out of credit"],
  ["Insufficient credits.", "Out of credit", "This plan has ended"],
])(
  "keeps the billing reason separate from the account's own words: %s",
  async (reason, title, wrong) => {
    const message = `Sample account: ${reason}`;
    const provider: ServerProvider = {
      ...status,
      status: "ready",
      recentFailure: {
        kind: "billing_error",
        message,
        outOfCredit: true,
        occurredAt: status.checkedAt,
      },
    };
    await act(async () =>
      root.render(<ProviderStatusBanner status={provider} onDismiss={vi.fn()} />),
    );
    expect(container.textContent).toContain(title);
    expect(container.textContent).not.toContain(wrong);
    expect(container.textContent).toContain(message);
    await act(async () =>
      persistClientSettingsPatch({ screenRecordingPrivacy: true }, async () => {}),
    );
    expect(container.textContent).toContain(title);
    expect(container.innerHTML).not.toContain("Sample account");
    await act(async () =>
      persistClientSettingsPatch({ screenRecordingPrivacy: false }, async () => {}),
    );
    expect(container.textContent).toContain(message);
  },
);
