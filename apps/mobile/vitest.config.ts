import "vite-plus/test/config";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Loads the phone's Babel toolchain at config time.
import * as NodeModule from "node:module";
import { defineConfig, mergeConfig } from "vite-plus";

import baseConfig from "../../vite.config.ts";

const require = NodeModule.createRequire(import.meta.url);
const { reactCompiler } = require("./babel.config.js") as {
  reactCompiler: { sources: (filename: string) => boolean } & Record<string, unknown>;
};
// The compiler and Babel the phone build gets through babel-preset-expo.
const presetRequire = NodeModule.createRequire(require.resolve("babel-preset-expo/package.json"));
const babel = presetRequire("@babel/core") as {
  transformAsync(
    code: string,
    options: Record<string, unknown>,
  ): Promise<{ code?: string | null; map?: unknown } | null>;
};
const reactCompilerPlugin = presetRequire.resolve("babel-plugin-react-compiler");

export default mergeConfig(
  baseConfig,
  defineConfig({
    plugins: [
      {
        // Tests run the files babel.config.js compiles for the phone through the same compiler.
        name: "t3code:mobile-react-compiler",
        enforce: "pre",
        async transform(code, id) {
          const filename = id.split("?", 1)[0]!;
          if (!reactCompiler.sources(filename)) return null;
          const result = await babel.transformAsync(code, {
            filename,
            babelrc: false,
            configFile: false,
            sourceMaps: true,
            parserOpts: { plugins: ["typescript", "jsx"] },
            plugins: [[reactCompilerPlugin, { target: "19", ...reactCompiler }]],
          });
          return result?.code ? { code: result.code, map: result.map as never } : null;
        },
      },
    ],
  }),
);
