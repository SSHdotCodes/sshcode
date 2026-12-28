// @vitest-environment jsdom
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { ReadOnlySourcePreview } from "./AttachmentFilePreview";

const viewer = vi.hoisted(() => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
});
vi.mock("./ReadOnlySourcePreview", async () => {
  await viewer.promise;
  return { default: ({ text }: { text: string }) => <pre>{text}</pre> };
});
vi.mock("./fileSurfaceChrome", () => ({
  FileSurfaceLoading: () => <div>Loading</div>,
}));

// act skips React's placeholder delay. Flush pending work without advancing time.
async function settled() {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
}

it("shows the current attachment as soon as its source viewer arrives", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    const show = (text: string) =>
      flushSync(() => root.render(<ReadOnlySourcePreview name="note.txt" text={text} />));
    show("original");
    await settled();
    expect(container.textContent).toBe("Loading");
    show("current");
    viewer.resolve();
    await settled();
    expect(container.textContent).toBe("current");
  } finally {
    flushSync(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
