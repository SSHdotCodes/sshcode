// @vitest-environment jsdom
import { Position, ReactFlow } from "@xyflow/react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { FLOW_CLASS_HOOKS } from "./WorkflowCanvasParts";

it("dragging a connection starts an arrow instead of moving the box", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  document.elementFromPoint ??= () => null;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const connect = vi.fn();
  const drag = vi.fn();
  try {
    await act(async () =>
      root.render(
        <ReactFlow
          {...FLOW_CLASS_HOOKS}
          defaultNodes={[
            {
              id: "lead",
              type: "input",
              position: { x: 0, y: 0 },
              data: { label: "Lead" },
              width: 120,
              height: 80,
              handles: [
                { type: "source", position: Position.Bottom, x: 60, y: 80, width: 9, height: 9 },
              ],
            },
          ]}
          autoPanOnConnect={false}
          autoPanOnNodeDrag={false}
          onConnectStart={connect}
          onNodeDragStart={drag}
        />,
      ),
    );
    const pull = (element: Element) =>
      act(() => {
        const mouse = (type: string, y: number) =>
          Object.defineProperty(
            new MouseEvent(type, {
              bubbles: true,
              cancelable: true,
              clientX: 60,
              clientY: y,
            }),
            "view",
            { value: window },
          );
        element.dispatchEvent(mouse("mousedown", 80));
        document.dispatchEvent(mouse("mousemove", 120));
        document.dispatchEvent(mouse("mouseup", 120));
      });
    pull(host.querySelector(".react-flow__handle")!);
    expect(drag).not.toHaveBeenCalled();
    expect(connect).toHaveBeenCalledOnce();
    pull(host.querySelector(".react-flow__node")!);
    expect(drag).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
