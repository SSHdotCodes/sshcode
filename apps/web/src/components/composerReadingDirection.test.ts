import { getSchema } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { expect, it } from "vite-plus/test";

import { readsFromRight } from "./composerReadingDirection";

const schema = getSchema([StarterKit]);
const line = (...parts: Array<string | { bold: string }>) =>
  schema.node(
    "paragraph",
    null,
    parts.map((part) =>
      typeof part === "string"
        ? schema.text(part)
        : schema.text(part.bold, [schema.marks.bold!.create()]),
    ),
  );

it.each([
  ["Hebrew", [line("שלום עולם")], true],
  ["Arabic behind digits", [line("1. مرحبا")], true],
  ["Hebrew with an English word", [line("שלום world")], true],
  ["Hebrew lines, one of them blank, one a number", [line("שלום"), line(), line("42")], true],
  ["nothing", [line()], false],
  ["digits", [line("42")], false],
  ["English first", [line("see שלום")], false],
  ["lines of both kinds", [line("שלום"), line("hello")], false],
  ["a styled word", [line("שלום ", { bold: "עולם" })], false],
  ["code", [line("שלום"), schema.node("codeBlock", null, [schema.text("x")])], false],
  [
    "a Hebrew list",
    [schema.node("bulletList", null, [schema.node("listItem", null, [line("שלום")])])],
    true,
  ],
])("reads %s from the right: %#", (_name, content, expected) => {
  expect(readsFromRight(schema.node("doc", null, content))).toBe(expected);
});
