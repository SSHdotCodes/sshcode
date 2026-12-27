import { describe, expect, it } from "vite-plus/test";
import { carryDraftEdit, carryDraftPosition } from "./composerDraftCarry";

describe("carryDraftEdit", () => {
  it.each([
    [
      "text added behind the word",
      "local にほん",
      "local 日本",
      "local にほん + new",
      "local 日本 + new",
    ],
    ["text added before the word", "にほん", "日本", "new にほん", "new 日本"],
    ["text added on both sides", "にほん", "日本", "a にほん b", "a 日本 b"],
    ["text on both sides, one more letter", "字", "字典", "y字x", "y字典x"],
    ["the same change on both sides", "a", "ab", "ab", "abb"],
    ["nothing changed here", "local", "local", "other", "other"],
  ])("keeps both: %s", (_name, before, after, onto, expected) => {
    const composed = after.replace(/^local /, "");
    expect(carryDraftEdit(before, after, onto, composed)).toBe(expected);
  });

  it("keeps only the word being composed when the message was sent elsewhere", () => {
    const typed = carryDraftEdit("local にほ", "local にほん", "", "にほん");
    expect(typed).toBe("にほん");
    const converted = carryDraftEdit("local にほん", "local 日本", typed, "日本");
    expect(converted).toBe("日本");
    expect(carryDraftEdit("local 日本", "local 日本語", converted, "語")).toBe("日本語");
  });

  it("puts the composed word behind words another window wrote in its place", () => {
    expect(carryDraftEdit("Local 字", "Local 字典", "other window", "字典")).toBe(
      "other window字典",
    );
  });

  it("never cuts an emoji in half", () => {
    expect(carryDraftEdit("a 😀", "a 😁", "b 😀", "😁")).toBe("b 😁");
    expect(carryDraftEdit("😀", "😁", "", "")).toBe("😁");
  });

  it("loses no letter of either side, whatever changes", () => {
    let seed = 7;
    const random = (limit: number) => {
      seed = (seed * 16807) % 2147483647;
      return seed % limit;
    };
    for (let round = 0; round < 5000; round += 1) {
      const before = Array.from({ length: random(8) }, () => "ab "[random(3)]).join("");
      const at = random(before.length + 1);
      const after = `${before.slice(0, at)}X${before.slice(at)}`;
      const otherAt = random(before.length + 1);
      const onto = `${before.slice(0, otherAt)}Y${before.slice(otherAt)}`;
      const carried = carryDraftEdit(before, after, onto, "X");
      expect(carried.replace("X", "")).toBe(onto);
      expect(carried.replace("Y", "")).toBe(after);
    }
  });
});

it("keeps a place where it was in the text around it", () => {
  expect(carryDraftPosition("local 字", "new local 字", 7)).toBe(11);
  expect(carryDraftPosition("local 字", "local 字 new", 7)).toBe(7);
  expect(carryDraftPosition("local 字", "", 7)).toBe(0);
  expect(carryDraftPosition("local 字", "other", 3)).toBe(5);
});

it("stays behind the composed word when text came on both sides of it", () => {
  expect(carryDraftPosition("local 日本", "b local 日本 + a", 8, "日本")).toBe(10);
});
