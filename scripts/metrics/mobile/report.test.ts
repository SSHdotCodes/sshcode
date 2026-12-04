import { describe, expect, it } from "vite-plus/test";

import { formatComparisonMarkdown, reopenOf } from "./report.ts";

describe("mobile reopen report", () => {
  it("computes cold reopen metrics from bundleStart/js-start", () => {
    const result = reopenOf(
      {
        bootId: "b1",
        nativeStart: 100,
        bundleStart: 250,
        marks: [
          { at: 260, mark: "js-start" },
          { at: 500, mark: "home-rows-committed" },
          { at: 540, mark: "home-rows-loaded" },
          { at: 545, mark: "splash-hidden" },
          { at: 610, mark: "connection:env-1:connected" },
          { at: 630, mark: "shell:env-1:live" },
        ],
      },
      { case: "reopen-cold", round: 1 },
    );
    expect(result).toEqual({
      case: "reopen-cold",
      round: 1,
      nativePreJsMs: 150,
      splashMs: 295,
      homeRowsCommittedMs: 250,
      homeRowsMs: 290,
      contentMs: null,
      connectedMs: 360,
      shellMs: 380,
      freshMs: null,
    });
  });

  it("computes warm resume metrics from app:active after backgroundAt", () => {
    const result = reopenOf(
      {
        bootId: "b1",
        marks: [
          { at: 100, mark: "js-start" },
          { at: 300, mark: "connection:env-1:connected" },
          { at: 320, mark: "shell:env-1:live" },
          { at: 1000, mark: "app:background" },
          { at: 2000, mark: "app:active" },
          { at: 2650, mark: "connection:env-1:connected" },
          { at: 2700, mark: "shell:env-1:live" },
        ],
      },
      { case: "reopen-warm", round: 1 },
      { origin: "app:active", afterAt: 1000 },
    );
    expect(result.connectedMs).toBe(650);
    expect(result.shellMs).toBe(700);
    expect(result.splashMs).toBeNull();
    expect(result.homeRowsMs).toBeNull();
  });

  it("formats markdown comparison table", () => {
    const table = formatComparisonMarkdown(
      [
        {
          case: "reopen-warm",
          round: 1,
          nativePreJsMs: null,
          splashMs: null,
          homeRowsCommittedMs: null,
          homeRowsMs: null,
          contentMs: null,
          connectedMs: 4000,
          shellMs: 4200,
          freshMs: null,
        },
      ],
      [
        {
          case: "reopen-warm",
          round: 1,
          nativePreJsMs: null,
          splashMs: null,
          homeRowsCommittedMs: null,
          homeRowsMs: null,
          contentMs: null,
          connectedMs: 700,
          shellMs: 750,
          freshMs: null,
        },
      ],
    );
    expect(table).toContain("reopen-warm.connectedMs");
    expect(table).toContain("-82%");
  });
});
