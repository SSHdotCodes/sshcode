import { build, normalizePath } from "vite-plus";
import { expect, it } from "vite-plus/test";

import { windowChunks } from "../vite/windowChunks";

it("loads shared window code together, keeping it out of the splash and autocorrect host", async () => {
  const root = normalizePath(import.meta.dirname).slice(0, -"/src".length);
  const workspace = root.slice(0, -"/apps/web".length);
  const resolve = (name: string) =>
    name.startsWith("packages/") ? `${workspace}/${name}` : `${root}/${name}`;
  const files: Record<string, string> = {
    "index.html": '<script type="module" src="/boot.js"></script>',
    "autocorrect-host.html": '<script type="module" src="/phone.js"></script>',
    "boot.js":
      'import "role"; import("src/main.tsx"); import("src/chatWindow/main.tsx"); import("settings");',
    "phone.js": 'import "idle";',
    "src/main.tsx": 'import "ui"; import "sidebar";',
    "src/chatWindow/main.tsx": 'import "ui"; import "popup";',
    ui: 'import "role"; import "idle"; import "editor"; import "theme"; import "packages/client-runtime/state";',
    "packages/client-runtime/state": 'import "packages/shared/data"; console.log("state");',
    "packages/shared/data": 'console.log("data");',
    settings: 'import "theme"; console.log("settings");',
  };
  for (const name of ["role", "idle", "editor", "theme", "sidebar", "popup"])
    files[name] = `console.log("${name}");`;

  const sources = new Map(Object.entries(files).map(([name, code]) => [resolve(name), code]));
  const result = await build({
    configFile: false,
    logLevel: "silent",
    plugins: [
      {
        name: "window-fixture",
        resolveId(source) {
          const name = source.replace(/^\//, "");
          if (Object.hasOwn(files, name)) return resolve(name);
        },
        load(id) {
          return sources.get(id);
        },
      },
    ],
    build: {
      write: false,
      rollupOptions: {
        input: ["index.html", "autocorrect-host.html"],
        output: { codeSplitting: { groups: windowChunks() } },
      },
    },
  });
  const chunks = [result]
    .flat()
    .flatMap((built) => ("output" in built ? built.output : []))
    .flatMap((file) => (file.type === "chunk" ? [file] : []));
  const containing = (name: string) =>
    chunks.find((chunk) => chunk.moduleIds.includes(resolve(name)));
  const shared = containing("editor");
  expect(shared).toBeDefined();
  expect(containing("theme")?.fileName).toBe(shared?.fileName);
  const runtime = containing("packages/client-runtime/state");
  const data = containing("packages/shared/data");
  expect(runtime).toBeDefined();
  expect(data).toBeDefined();
  expect(new Set([shared, runtime, data]).size).toBe(3);
  for (const name of ["role", "idle", "sidebar", "popup", "settings"])
    expect(containing(name)).not.toBe(shared);
});
