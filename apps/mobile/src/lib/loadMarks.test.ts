import { markLoad, setLoadMarkSink } from "@t3tools/client-runtime/load-marks";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { interactionTimings } from "./interaction-timings";
import { installLoadMarks, readLoadMarks } from "./loadMarks";

const write = vi.hoisted(() => vi.fn(async (_text: string) => {}));
vi.mock("expo-file-system", () => ({
  Paths: { document: "" },
  Directory: class {
    exists = true;
  },
  File: class {
    exists = false;
    write = write;
  },
}));
vi.mock("react-native", () => ({ AppState: { addEventListener: vi.fn() } }));

afterEach(() => {
  setLoadMarkSink(null);
  vi.useRealTimers();
});

it("exports unsaved interaction times without scheduling a write or duplicating the next batch", async () => {
  vi.useFakeTimers();
  installLoadMarks();
  await vi.advanceTimersByTimeAsync(2000);
  expect(write).toHaveBeenCalledTimes(1);
  interactionTimings.edit(10, 17);
  interactionTimings.scroll(11, 27);
  expect(await readLoadMarks()).toContain('"editCommitMs":"7","scrollGapMs":"16"');
  expect(vi.getTimerCount()).toBe(0);
  markLoad("send.tapped");
  markLoad("chat.opened");
  await vi.advanceTimersByTimeAsync(2000);
  expect(write).toHaveBeenCalledTimes(2);
  expect(write.mock.calls[1]?.[0].match(/ui\.interactions/g)).toHaveLength(1);
  expect(await readLoadMarks()).toEqual(write.mock.calls[1]?.[0]);
});
