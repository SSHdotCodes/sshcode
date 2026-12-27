// @vitest-environment jsdom
import { Component, type ComponentType, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { lazyWithPreload } from "./lazyWithPreload";

let container: HTMLDivElement;
let root: Root;

// No act here: it makes React skip the 300 ms it holds a placeholder for.
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(() => {
  flushSync(() => root.unmount());
  vi.unstubAllGlobals();
});

function chunk() {
  let resolve!: (component: ComponentType<{ name: string }>) => void;
  let reject!: (error: Error) => void;
  const loading = new Promise<ComponentType<{ name: string }>>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { load: () => loading, reject, arrive: () => resolve(({ name }) => <p>{name}</p>) };
}
const render = (node: ReactNode) => flushSync(() => root.render(node));
/** Lets React do all it has to do now, without giving it time. */
async function settled() {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

it("shows a part without a placeholder in the moment its code arrives", async () => {
  const code = chunk();
  const Part = lazyWithPreload(code.load);
  render(<Part name="Browser" />);
  await settled();
  expect(container.textContent).toBe("");
  code.arrive();
  await settled();
  expect(container.textContent).toBe("Browser");
  render(<Part name="Device" />);
  expect(container.textContent).toBe("Device");
});

it("hands a load that failed to the boundary around it", async () => {
  class Boundary extends Component<{ children: ReactNode }> {
    override state = { failed: "" };
    static getDerivedStateFromError(error: Error) {
      return { failed: error.message };
    }
    override render() {
      return this.state.failed || this.props.children;
    }
  }
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const code = chunk();
  const Part = lazyWithPreload(code.load);
  render(
    <Boundary>
      <Part name="Browser" />
    </Boundary>,
  );
  code.reject(new Error("The code is gone"));
  await settled();
  expect(container.textContent).toBe("The code is gone");
  log.mockRestore();
});

it.each(["Escape", "outside press"])("a late dialog stays dismissed after %s", async (action) => {
  const code = chunk();
  const Dialog = lazyWithPreload(code.load, { dismiss: () => render(null) });
  const dismiss = () =>
    document.body.dispatchEvent(
      action === "Escape"
        ? new KeyboardEvent("keydown", { key: "Escape", bubbles: true })
        : new Event("pointerdown", { bubbles: true }),
    );
  render(<Dialog name="Snooze" />);
  dismiss();
  code.arrive();
  await settled();
  expect(container.textContent).toBe("");

  render(<Dialog name="Second try" />);
  expect(container.textContent).toBe("Second try");
  // Once loaded, the dialog itself handles a key or click.
  dismiss();
  expect(container.textContent).toBe("Second try");
});
