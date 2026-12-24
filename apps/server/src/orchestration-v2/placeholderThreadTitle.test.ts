import { describe, expect, it } from "vite-plus/test";

import { isPlaceholderThreadTitle, placeholderThreadTitle } from "./placeholderThreadTitle.ts";

describe("placeholderThreadTitle", () => {
  it("generates a placeholder title with index 0", () => {
    expect(placeholderThreadTitle("My Project", 0)).toBe("My Project thread 1");
  });

  it("generates a placeholder title with index 1", () => {
    expect(placeholderThreadTitle("My Project", 1)).toBe("My Project thread 2");
  });

  it("handles large index numbers", () => {
    expect(placeholderThreadTitle("Project", 99)).toBe("Project thread 100");
    expect(placeholderThreadTitle("Project", 999)).toBe("Project thread 1000");
  });

  it("handles empty parent title", () => {
    expect(placeholderThreadTitle("", 0)).toBe(" thread 1");
  });

  it("handles unicode parent title", () => {
    expect(placeholderThreadTitle("プロジェクト", 0)).toBe("プロジェクト thread 1");
    expect(placeholderThreadTitle("مرحباً", 2)).toBe("مرحباً thread 3");
  });

  it("handles parent title with special characters", () => {
    expect(placeholderThreadTitle("My (Project) [v2]", 0)).toBe("My (Project) [v2] thread 1");
  });
});

describe("isPlaceholderThreadTitle", () => {
  it("detects placeholder titles", () => {
    expect(isPlaceholderThreadTitle("My Project thread 1")).toBe(true);
    expect(isPlaceholderThreadTitle("My Project thread 2")).toBe(true);
    expect(isPlaceholderThreadTitle("Project thread 100")).toBe(true);
  });

  it("rejects non-placeholder titles", () => {
    expect(isPlaceholderThreadTitle("My Project")).toBe(false);
    expect(isPlaceholderThreadTitle("My Project thread")).toBe(false);
    expect(isPlaceholderThreadTitle("thread 1")).toBe(false);
    expect(isPlaceholderThreadTitle("My thread 1 Project")).toBe(false);
    expect(isPlaceholderThreadTitle("")).toBe(false);
  });

  it("detects titles ending with ' thread <number>'", () => {
    expect(isPlaceholderThreadTitle("Some Title thread 42")).toBe(true);
    expect(isPlaceholderThreadTitle("A thread 999")).toBe(true);
  });

  it("rejects titles with 'thread' but no number at end", () => {
    expect(isPlaceholderThreadTitle("My thread project")).toBe(false);
    expect(isPlaceholderThreadTitle("thread project")).toBe(false);
    expect(isPlaceholderThreadTitle("My Project thread one")).toBe(false);
  });

  it("rejects titles with trailing text after number", () => {
    expect(isPlaceholderThreadTitle("Project thread 1 extra")).toBe(false);
    expect(isPlaceholderThreadTitle("Project thread 1!")).toBe(false);
  });

  it("handles unicode in parent title", () => {
    expect(isPlaceholderThreadTitle("プロジェクト thread 1")).toBe(true);
    expect(isPlaceholderThreadTitle("مرحباً thread 5")).toBe(true);
  });

  it("handles zero and negative-like numbers", () => {
    expect(isPlaceholderThreadTitle("Project thread 0")).toBe(true);
    expect(isPlaceholderThreadTitle("Project thread 007")).toBe(true);
  });
});
