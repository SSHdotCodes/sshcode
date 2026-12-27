// @effect-diagnostics nodeBuiltinImport:off -- Compare retained terminal history after a full collection.
import * as NodeV8 from "node:v8";
import * as NodeVM from "node:vm";

import { expect, it } from "vite-plus/test";

import { BoundedTerminalHistory } from "./Manager.ts";

it("keeps one copy of an exited terminal's scrollback through saves and replays", () => {
  NodeV8.setFlagsFromString("--expose-gc");
  const collect = NodeVM.runInNewContext("gc") as () => void;
  const heap = () => {
    collect();
    return NodeV8.getHeapStatistics().used_heap_size;
  };
  const bytes = 4 * 1024 * 1024;
  const before = heap();
  const histories = Array.from({ length: 6 }, (_, index) => {
    const history = new BoundedTerminalHistory(5_000, "");
    for (let offset = 0; offset < bytes; offset += 4_096) {
      history.append(Buffer.alloc(4_096, 65 + index).toString());
    }
    history.takeUnsaved();
    history.finish();
    return history;
  });
  const retained = heap() - before;
  for (const [index, history] of histories.entries()) {
    expect(history.replay()).toHaveLength(bytes);
    expect(history.replay().charCodeAt(bytes - 1)).toBe(65 + index);
  }
  // Allow room for bookkeeping, but not another 24 MiB of output.
  expect(retained).toBeLessThan(bytes * histories.length * 1.5);
});

it("keeps pending writes and replay modes through exit and clears both for a restart", () => {
  const history = new BoundedTerminalHistory(2, "\u001b[?2004hfirst\n" + "x".repeat(80_000) + "\n");
  history.takeUnsaved();
  history.append("last\n");
  history.finish();
  const text = "x".repeat(80_000) + "\nlast\n";
  expect(history.replay()).toBe("\u001b[?2004h" + text);
  expect(history.takeUnsaved()).toEqual({ text: "last\n", whole: false });
  history.saveWholeNext();
  expect(history.takeUnsaved()).toEqual({ text, whole: true });
  history.clear();
  history.append("again");
  expect(history.replay()).toBe("again");
  expect(history.takeUnsaved()).toEqual({ text: "again", whole: true });
});
