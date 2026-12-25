import { build } from "vite-plus";
import { expect, it } from "vite-plus/test";

import { iconChunk } from "../vite/iconChunk";

const files: Record<string, string> = {
  entry: `import("chat"); import("settings"); import("projectIcon");`,
  chat: `import { Copy, Star } from "lucide-react"; console.log(Copy, Star);`,
  settings: `import { Archive, Copy } from "lucide-react"; console.log(Archive, Copy);`,
  projectIcon: `import { lucideIconByName } from "./lib/lucideIconByName"; console.log(lucideIconByName);`,
};

/** The files the app's build makes of these four, by name. */
async function buildFiles() {
  const result = await build({
    configFile: false,
    logLevel: "silent",
    plugins: [
      {
        name: "made-up-files",
        resolveId: (source) =>
          source in files ? `${import.meta.dirname}/${source}.made-up.js` : undefined,
        load: (id) => files[/(\w+)\.made-up\.js$/.exec(id)?.[1] ?? ""],
      },
    ],
    build: {
      write: false,
      rollupOptions: { input: "entry", output: { codeSplitting: { groups: [iconChunk] } } },
    },
  });
  return [result]
    .flat()
    .flatMap((built) => ("output" in built ? built.output : []))
    .flatMap((file) => (file.type === "chunk" ? [file] : []));
}

it("makes no file of its own for a single icon", async () => {
  const chunks = await buildFiles();
  const filesWith = (icon: string) =>
    chunks
      .filter((chunk) => chunk.moduleIds.some((id) => id.endsWith(`/icons/${icon}.js`)))
      .map((chunk) => chunk.name);
  expect(filesWith("copy")).toEqual(["icons"]);
  expect(filesWith("star")).toEqual(["chat.made-up"]);
  expect(filesWith("archive")).toEqual(["settings.made-up"]);
  // The set a saved project icon is looked up in is not part of what every page loads.
  const icons = chunks.find((chunk) => chunk.name === "icons");
  expect(icons?.code.length).toBeLessThan(100_000);
  // The icons run before everything that draws them, so they may not wait for a page's file.
  const names = new Map(chunks.map((chunk) => [chunk.fileName, chunk.name]));
  expect(icons?.imports.map((file) => names.get(file))).toEqual(["rolldown-runtime"]);
});
