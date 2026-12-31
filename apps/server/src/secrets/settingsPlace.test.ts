// @effect-diagnostics nodeBuiltinImport:off -- reads the repository's own sources.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { assert, it } from "@effect/vitest";

const repo = NodePath.resolve(import.meta.dirname, "../../../..");
const sources = ["apps", "packages"].flatMap((group) =>
  NodeFS.readdirSync(NodePath.join(repo, group)).flatMap((name) => {
    const folder = NodePath.join(repo, group, name, "src");
    return NodeFS.existsSync(folder)
      ? NodeFS.readdirSync(folder, { recursive: true, encoding: "utf8" })
          .filter((file) => /\.(?:[cm]?[jt]sx?|py)$/.test(file))
          .map((file) => NodePath.join(folder, file))
      : [];
  }),
);

it("no text sends anyone to a page of Settings that does not exist: keys are in Providers", () => {
  assert.isAbove(sources.length, 1_000);
  const wrong = sources.filter(
    (file) =>
      file !== import.meta.filename &&
      /Settings\s*[›>→]\s*API keys/i.test(NodeFS.readFileSync(file, "utf8")),
  );
  assert.deepEqual(
    wrong.map((file) => NodePath.relative(repo, file)),
    [],
  );
});
