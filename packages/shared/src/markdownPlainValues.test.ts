import { describe, expect, it } from "vite-plus/test";

import { isMarkdownPlainValue } from "./markdownPlainValues.ts";

describe("isMarkdownPlainValue", () => {
  it.each([
    "920 / 920",
    "54.5%",
    "3,117t",
    "~20 min, ~$20",
    "~7:45 PM ET",
    " -1,234.56 ",
    "242 GB",
    "8×B200",
    "Nov 25",
    "2.5–3.5 GB",
    "≈ 12 kHz",
    "±3 pp",
    "-$20.50",
    "2026-11-25",
    "2,134, 54.5%, 8×B200, Nov 25",
  ])("recognizes %s as prose", (value) => {
    expect(isMarkdownPlainValue(value)).toBe(true);
  });

  it.each([
    "opd_r1",
    "opd_beta=0.25",
    "/rl/nib9b/s1_v2/final",
    "build_opd_round.py",
    "v1.2.3",
    "0x1F",
    "2.0e-6",
    "--max 3",
    "a/b",
    "16 GB free",
    "12 GB/s",
    "8xB200",
    "2 + 3",
    "~$PATH",
    "Nov 30.log",
    "9".repeat(121),
    "",
  ])("keeps %s as code", (value) => {
    expect(isMarkdownPlainValue(value)).toBe(false);
  });
});
