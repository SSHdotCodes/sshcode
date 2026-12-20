// @effect-diagnostics nodeBuiltinImport:off - compiles real source files from disk.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeURL from "node:url";

import { expect, it } from "vite-plus/test";

/**
 * Hot phone components the React Compiler must keep compiling. It skips a whole function without
 * a word on syntax it cannot lower (`try/finally`, `throw` inside `try`) or a rule break (a ref
 * read during render), so a skip goes unseen otherwise.
 */
const MUST_COMPILE: ReadonlyArray<readonly [file: string, functions: ReadonlyArray<string>]> = [
  ["features/threads/AgentCard.tsx", ["AgentCard"]],
  [
    "features/threads/ThreadFeed.tsx",
    ["ThreadFeedContent", "ThreadFeedRowContent", "MessageAttachmentFile"],
  ],
  ["native/T3ComposerEditor.ios.tsx", ["ComposerEditor"]],
];

// The files babel.config.js has the phone compile, relative to the app.
const { reactCompilerFiles } = NodeModule.createRequire(import.meta.url)("../babel.config.js") as {
  reactCompilerFiles: ReadonlyArray<string>;
};

type CompilerEvent = {
  readonly kind: string;
  readonly fnName?: string | null;
  readonly fnLoc?: { readonly start: { readonly line: number } } | null;
  readonly detail?: {
    readonly reason?: string;
    readonly options?: { readonly reason?: string };
  };
};

// Metro runs the compiler through babel-preset-expo, which also brings `@babel/core`.
const presetRequire = NodeModule.createRequire(
  NodeModule.createRequire(import.meta.url).resolve("babel-preset-expo/package.json"),
);
// The phone package has no `@babel/core` types; this is the one call the test makes.
const babel = presetRequire("@babel/core") as {
  transformSync(code: string, options: Record<string, unknown>): unknown;
};

function compileFile(path: string) {
  const compiled = new Set<string>();
  const skipped: string[] = [];
  babel.transformSync(NodeFS.readFileSync(path, "utf8"), {
    filename: path,
    babelrc: false,
    configFile: false,
    code: false,
    parserOpts: { plugins: ["typescript", "jsx"] },
    plugins: [
      [
        presetRequire.resolve("babel-plugin-react-compiler"),
        {
          logger: {
            logEvent(_filename: string | null, event: CompilerEvent) {
              if (event.kind === "CompileSuccess" && event.fnName) compiled.add(event.fnName);
              if (event.kind === "CompileError") {
                const reason = event.detail?.options?.reason ?? event.detail?.reason;
                skipped.push(`function at line ${event.fnLoc?.start.line}: ${reason}`);
              }
            },
          },
        },
      ],
    ],
  });
  return { compiled, skipped };
}

it.each(MUST_COMPILE)(
  "%s compiles under the React Compiler",
  (file, functions) => {
    const { compiled, skipped } = compileFile(
      NodeURL.fileURLToPath(new URL(file, import.meta.url)),
    );
    const missing = functions.filter((name) => !compiled.has(name));
    // On failure, show why the compiler skipped what it skipped in this file.
    expect({ missing, skipped: missing.length > 0 ? skipped : [] }).toEqual({
      missing: [],
      skipped: [],
    });
  },
  120_000,
);

// A renamed file would drop out of the list without a word.
it.each(reactCompilerFiles)(
  "%s, which the phone compiles, exists and compiles",
  (file) => {
    const path = NodeURL.fileURLToPath(new URL(`../${file}`, import.meta.url));
    expect(NodeFS.existsSync(path)).toBe(true);
    expect(compileFile(path).compiled.size).toBeGreaterThan(0);
  },
  120_000,
);
