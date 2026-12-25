// @vitest-environment jsdom

import type { DesktopSshPasswordPromptRequest } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { SshPasswordPromptDialog } from "./SshPasswordPromptDialog";

afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, "desktopBridge");
});

it("names the password field and speaks up when the password is refused", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Element.prototype.getAnimations ??= () => [];
  let ask: (request: DesktopSshPasswordPromptRequest) => void = () => {};
  Object.assign(window, {
    desktopBridge: {
      onSshPasswordPrompt: (listener: typeof ask) => {
        ask = listener;
        return () => {};
      },
      resolveSshPasswordPrompt: async () => {
        throw new Error("Permission denied");
      },
    },
  });
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    await act(async () => root.render(<SshPasswordPromptDialog />));
    await act(async () =>
      ask({
        requestId: "prompt",
        destination: "build-box",
        username: "sam",
        prompt: "sam@build-box's password:",
        expiresAt: "2999-01-01T00:00:00.000Z",
      } as DesktopSshPasswordPromptRequest),
    );
    const field = document.querySelector<HTMLInputElement>('input[name="ssh-password"]')!;
    expect(field.getAttribute("aria-label")).toBe("sam@build-box's password:");
    expect(document.querySelector('[role="alert"]')).toBeNull();
    await act(async () => field.form!.requestSubmit());
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Permission denied");
  } finally {
    await act(async () => root.unmount());
  }
});
