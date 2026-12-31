// @effect-diagnostics nodeBuiltinImport:off - Real Vite transform fixtures in a disposable compiler cache.
import * as NodePath from "node:path";
import { useTempDirs } from "@t3tools/shared/testing/tempDirs";
import { expect, it } from "vite-plus/test";
import { keepCompilerOutput } from "../vite/qaSandbox";

const tempDir = useTempDirs();

it("compiles simultaneous sandbox edits off the dev server, with each source map attached to its own edit", async () => {
  const directory = tempDir("qa-compile-");
  const id = NodePath.join(directory, "View.tsx");
  const plugin = await keepCompilerOutput(
    Promise.resolve({
      transform: {
        handler: async (_code: string, _id: string): Promise<unknown> => {
          throw new Error("Compilation fell back to the Vite thread");
        },
      },
    }),
    directory,
  );
  const render = (name: string) => `export function ${name}() { return <span>${name}</span> }`;
  const compile = (name: string) => plugin.transform.handler(render(name), id);
  const edits = ["Before", "After", "Before", "Last"];
  const results = await Promise.all(edits.map(compile));
  for (const [i, name] of edits.entries()) {
    expect(results[i]).toMatchObject({
      code: expect.stringContaining("react/compiler-runtime"),
      map: { sourcesContent: [render(name)] },
    });
  }
  expect(await compile("Before")).toEqual(results[0]);
  await expect(
    plugin.transform.handler("export function Broken() { return <a>", id),
  ).rejects.toThrow("fell back");
});
