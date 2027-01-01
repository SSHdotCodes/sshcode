import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";
import { build } from "vite-plus/pack";
import { assert, it } from "vite-plus/test";

import desktopConfig from "../vite.config.ts";

it("keeps lazy Linux imports and worker bundles from executing desktop startup twice", async () => {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-desktop-bundle-"));
  try {
    const workerEntries = [
      "src/electron/WindowsForegroundFocusWorker.ts",
      "src/snapShot/GlobalShiftShortcutWorker.ts",
      "src/snapShot/RegionSnapShotWorker.ts",
      "src/snapShot/SnapShotAccessibilityWorker.ts",
    ];
    await Promise.all([
      NodeFSP.mkdir(NodePath.join(directory, "src/electron"), { recursive: true }),
      NodeFSP.mkdir(NodePath.join(directory, "src/snapShot"), { recursive: true }),
    ]);
    await Promise.all([
      NodeFSP.writeFile(
        NodePath.join(directory, "src/main.ts"),
        `import { shared } from "./shared.ts";
process.emit("startup", shared.value);
void import("./linux.ts").then(({ result }) => process.emit("ready", result));`,
      ),
      NodeFSP.writeFile(
        NodePath.join(directory, "src/shared.ts"),
        "export const shared = { value: 42 };",
      ),
      NodeFSP.writeFile(
        NodePath.join(directory, "src/linux.ts"),
        'import { shared } from "./shared.ts"; export const result = shared.value + 1;',
      ),
      ...workerEntries.map((entry) =>
        NodeFSP.writeFile(
          NodePath.join(directory, entry),
          'import { shared } from "../shared.ts"; process.emit("worker", shared.value);',
        ),
      ),
    ]);
    assert.ok(Array.isArray(desktopConfig.pack));
    const fixtureEntries = new Set(["src/main.ts", ...workerEntries]);
    for (const packConfig of desktopConfig.pack) {
      if (!Array.isArray(packConfig.entry)) continue;
      if (!packConfig.entry.some((entry) => fixtureEntries.has(entry))) continue;
      await build({
        ...packConfig,
        config: false,
        cwd: directory,
        tsconfig: false,
        sourcemap: false,
        onSuccess: undefined,
        logLevel: "silent",
      });
    }

    const outputDirectory = NodePath.join(directory, "dist-electron");
    const filenames = (await NodeFSP.readdir(outputDirectory, { recursive: true })).filter(
      (filename) => filename.endsWith(".cjs"),
    );
    const sources = new Map(
      await Promise.all(
        filenames.map(async (filename) => {
          const path = NodePath.join(outputDirectory, filename);
          return [path, await NodeFSP.readFile(path, "utf8")];
        }),
      ),
    );
    const modules = new Map();
    const startups = [];
    const workers = [];
    const ready = Promise.withResolvers();
    const load = (filename, cacheModule = true) => {
      const cached = modules.get(filename);
      if (cached) return cached.exports;
      const module = { exports: {} };
      if (cacheModule) modules.set(filename, module);
      const source = sources.get(filename);
      assert.ok(source, `Missing bundle: ${filename}`);
      NodeVM.runInNewContext(source, {
        exports: module.exports,
        module,
        require: (specifier) => load(NodePath.resolve(NodePath.dirname(filename), specifier)),
        process: {
          emit: (event, value) => {
            if (event === "startup") startups.push(value);
            if (event === "worker") workers.push(value);
            if (event === "ready") ready.resolve(value);
          },
        },
      });
      return module.exports;
    };

    load(NodePath.join(outputDirectory, "main.cjs"), false);
    assert.equal(await ready.promise, 43);
    assert.deepEqual(startups, [42]);
    for (const entry of workerEntries) {
      load(NodePath.join(outputDirectory, entry.replace(/^src\//, "").replace(/\.ts$/, ".cjs")));
    }
    assert.deepEqual(workers, [42, 42, 42, 42]);
    assert.deepEqual(startups, [42]);
  } finally {
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
});

/** Builds boot.cjs and compileCache.cjs as the packaged app has them; returns their folder. */
async function buildBoot(directory) {
  const entries = ["src/boot.ts", "src/compileCache.ts"];
  await NodeFSP.mkdir(NodePath.join(directory, "src"));
  await Promise.all(
    [...entries, "src/wholeFolderDeletes.ts"].map((file) =>
      NodeFSP.copyFile(new URL(`../${file}`, import.meta.url), NodePath.join(directory, file)),
    ),
  );
  assert.ok(Array.isArray(desktopConfig.pack));
  for (const packConfig of desktopConfig.pack) {
    if (!Array.isArray(packConfig.entry)) continue;
    if (!packConfig.entry.some((entry) => entries.includes(entry))) continue;
    await build({
      ...packConfig,
      config: false,
      cwd: directory,
      tsconfig: false,
      sourcemap: false,
      onSuccess: undefined,
      logLevel: "silent",
    });
  }
  return NodePath.join(directory, "dist-electron");
}

it("loads the emitted packaged boot entry and backend cache preload", async () => {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-desktop-boot-"));
  try {
    const outputDirectory = await buildBoot(directory);
    const fixture = `console.log(require('node:module').getCompileCacheDir() ? 'cached' : 'uncached');`;
    await NodeFSP.writeFile(NodePath.join(outputDirectory, "main.cjs"), fixture);
    await NodeFSP.writeFile(
      NodePath.join(outputDirectory, "backend.mjs"),
      `import { getCompileCacheDir } from 'node:module'; console.log(getCompileCacheDir() ? 'cached' : 'uncached');`,
    );
    for (const disabled of [false, true]) {
      for (const args of [
        [NodePath.join(outputDirectory, "boot.cjs")],
        [
          "--require",
          NodePath.join(outputDirectory, "compileCache.cjs"),
          NodePath.join(outputDirectory, "backend.mjs"),
        ],
      ]) {
        const child = NodeChildProcess.spawnSync(process.execPath, args, {
          encoding: "utf8",
          env: {
            ...process.env,
            APPIMAGE: "",
            NODE_COMPILE_CACHE: undefined,
            NODE_DISABLE_COMPILE_CACHE: disabled ? "1" : undefined,
            XDG_CACHE_HOME: directory,
            TMPDIR: directory,
            TEMP: directory,
            TMP: directory,
          },
        });
        assert.equal(child.status, 0, child.stderr);
        assert.equal(child.stdout.trim(), disabled ? "uncached" : "cached");
      }
    }
  } finally {
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
});

/** The smallest archive Electron accepts: a header naming one file, then that file. */
function asarArchive() {
  const header = Buffer.from(JSON.stringify({ files: { "a.txt": { size: 1, offset: "0" } } }));
  const padded = Buffer.concat([header, Buffer.alloc((4 - (header.length % 4)) % 4)]);
  const sizes = Buffer.alloc(16);
  [4, padded.length + 8, padded.length + 4, header.length].forEach((size, index) =>
    sizes.writeUInt32LE(size, index * 4),
  );
  return Buffer.concat([sizes, padded, Buffer.from("x")]);
}

it("deletes a folder that holds an Electron app, in the app and in its server", async () => {
  const electron = NodeModule.createRequire(import.meta.url)("electron");
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-desktop-rm-"));
  try {
    const outputDirectory = await buildBoot(directory);
    const archive = NodePath.join(directory, "app.asar");
    await NodeFSP.writeFile(archive, asarArchive());
    const deletes = {
      callback: `await new Promise((done) => fs.rm(folder, options, (error) => done(error)))`,
      promise: `await fsp.rm(folder, options)`,
    };
    const script = (kind, imports) => `${imports}
(async () => {
  const folder = process.argv.at(-1);
  const options = { recursive: true, force: true };
  console.log("archive", fs.readFileSync(process.env.ARCHIVE + "/a.txt", "utf8"));
  const error = await (async () => { return ${deletes[kind]}; })().catch((cause) => cause);
  console.log(error ? error.code : "deleted", fs.existsSync(folder));
})();
`;
    for (const kind of Object.keys(deletes)) {
      await NodeFSP.writeFile(
        NodePath.join(outputDirectory, "main.cjs"),
        script(kind, `const fs = require("node:fs"); const fsp = require("node:fs/promises");`),
      );
      await NodeFSP.writeFile(
        NodePath.join(outputDirectory, "backend.mjs"),
        script(kind, `import * as fs from "node:fs"; import * as fsp from "node:fs/promises";`),
      );
      for (const args of [
        [NodePath.join(outputDirectory, "boot.cjs")],
        [
          "--require",
          NodePath.join(outputDirectory, "compileCache.cjs"),
          NodePath.join(outputDirectory, "backend.mjs"),
        ],
      ]) {
        const resources = NodePath.join(directory, "project", "Some.app", "Resources");
        await NodeFSP.mkdir(resources, { recursive: true });
        await NodeFSP.copyFile(archive, NodePath.join(resources, "app.asar"));
        const child = NodeChildProcess.spawnSync(
          electron,
          [...args, NodePath.join(directory, "project")],
          {
            encoding: "utf8",
            env: { ...process.env, ARCHIVE: archive, ELECTRON_RUN_AS_NODE: "1", TMPDIR: directory },
          },
        );
        assert.equal(child.status, 0, child.stderr);
        assert.equal(child.stdout.trim(), "archive x\ndeleted false", `${kind} ${args[0]}`);
      }
    }
  } finally {
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
});

it("deletes a scratch folder that holds Electron archives, also a broken one", async () => {
  const electron = NodeModule.createRequire(import.meta.url)("electron");
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-desktop-scratch-"));
  try {
    const project = NodePath.join(directory, "project");
    await NodeFSP.mkdir(project);
    await NodeFSP.writeFile(NodePath.join(project, "app.asar"), asarArchive());
    await NodeFSP.writeFile(NodePath.join(project, "broken.asar"), "");
    await NodeFSP.symlink(NodePath.join(directory, "gone.asar"), NodePath.join(project, "l.asar"));
    const script = NodePath.join(directory, "remove.mjs");
    const folderRemoval = new URL("../../server/src/workspace/folderRemoval.ts", import.meta.url)
      .href;
    await NodeFSP.writeFile(
      script,
      `import { removeFolder } from ${JSON.stringify(folderRemoval)};
await removeFolder(process.argv.at(-1));`,
    );
    const child = NodeChildProcess.spawnSync(electron, [script, project], {
      encoding: "utf8",
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    });
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual((await NodeFSP.readdir(directory)).toSorted(), ["remove.mjs"]);
  } finally {
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
});
