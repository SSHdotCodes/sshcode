// @vitest-environment jsdom
import type { EnvironmentConnectionPresentation } from "@t3tools/client-runtime/connection";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Pressable: ({ children, onPress }: { children: ReactNode; onPress: () => void }) => (
    <button onClick={onPress}>{children}</button>
  ),
}));
vi.mock("../../components/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/AppActivityIndicator", () => ({
  AppActivityIndicator: () => <i data-testid="working" />,
}));
vi.mock("../../components/AppSymbol", () => ({
  SymbolView: (props: { name: string; tintColorClassName: string }) => (
    <i data-symbol={props.name} data-tint={props.tintColorClassName} />
  ),
}));
vi.mock("./ConnectionTraceId", () => ({
  ConnectionTraceId: (props: { traceId: string }) => <span>{` Trace ID: ${props.traceId}`}</span>,
}));

import { EnvironmentConnectionNotice } from "./EnvironmentConnectionNotice";

let host: HTMLDivElement;
let root: Root;
const onRetry = vi.fn();

function render(connection: Partial<EnvironmentConnectionPresentation>) {
  act(() =>
    root.render(
      <EnvironmentConnectionNotice
        environmentLabel="Mac mini"
        connection={{ phase: "available", error: null, traceId: null, ...connection }}
        resourceName="terminal"
        onRetry={onRetry}
      />,
    ),
  );
  return {
    text: host.textContent ?? "",
    button: host.querySelector("button"),
    working: host.querySelector("[data-testid=working]") !== null,
    tint: host.querySelector("[data-symbol]")?.getAttribute("data-tint") ?? null,
  };
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  onRetry.mockReset();
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));

it("shows a quiet reconnect as working with nothing to press", () => {
  const view = render({ phase: "reconnecting" });
  expect(view.working).toBe(true);
  expect(view.text).toContain("Reconnecting to Mac mini…");
  expect(view.text).toContain("The terminal opens once Mac mini is back.");
  expect(view.button).toBeNull();
});

it("offers a retry on an offline phone, which the network signal can get wrong", () => {
  const view = render({ phase: "offline" });
  expect(view.text).toContain("You're offline");
  expect(view.text).toContain("The terminal opens when your network returns.");
  expect(view.tint).toBe("accent-icon-muted");
  expect(view.button?.textContent).toBe("Retry now");
  act(() => view.button?.click());
  expect(onRetry).toHaveBeenCalledOnce();
});

it("keeps the raw failure and trace below the cause, in amber only once stopped", () => {
  const view = render({ phase: "error", error: "Pairing expired", traceId: "trace-1" });
  expect(view.text.indexOf("Can't connect to Mac mini")).toBeLessThan(
    view.text.indexOf("Pairing expired"),
  );
  expect(view.text).toContain("Trace ID: trace-1");
  expect(view.tint).toBe("accent-warning-foreground");
  expect(view.button?.textContent).toBe("Reconnect");
});

it("gives update guidance in place of a retry that cannot help", () => {
  const view = render({ phase: "unsupported", error: "Update SSHCode on Mac mini to connect." });
  expect(view.text).toContain("Update needed to connect to Mac mini");
  expect(view.text).toContain("Update SSHCode on Mac mini to connect.");
  expect(view.button).toBeNull();
});
