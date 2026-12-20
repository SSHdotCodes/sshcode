// @effect-diagnostics nodeBuiltinImport:off - Live Node test reads the local dictionary asset directly.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { createAutocorrectEngine, parseAutocorrectDictionary } from "@t3tools/shared/autocorrect";
import { describe, expect, it } from "vite-plus/test";

import { AUTOCORRECT_MODEL_CONFIG } from "./modelConfig.ts";
import { loadTransformersAutocorrectScorer } from "./transformersScorer.ts";

const DICT_PATH = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../../public/autocorrect/frequency_dictionary_en_82_765.txt",
);

// Downloads and runs the real on-device ONNX model:
//   T3_AUTOCORRECT_LIVE=1 node_modules/.bin/vp test run apps/web/src/autocorrect/transformersScorer.live.test.ts
describe.runIf(process.env.T3_AUTOCORRECT_LIVE === "1")("autocorrect real model (live)", () => {
  it("corrects the full lowercase sample with the chosen ONNX model", async () => {
    const dictionary = parseAutocorrectDictionary(NodeFS.readFileSync(DICT_PATH, "utf8"));
    const loaded = await loadTransformersAutocorrectScorer({
      modelId: AUTOCORRECT_MODEL_CONFIG.modelId,
      revision: AUTOCORRECT_MODEL_CONFIG.revision,
      dtype: AUTOCORRECT_MODEL_CONFIG.dtype,
      device: "cpu",
    });

    try {
      const engine = createAutocorrectEngine({
        dictionary,
        scorer: loaded.scorer,
      });

      let cur = "i checked the other account. of course, nothing, i swiycjed ot nacl";
      let offset = 0;

      while (offset < cur.length) {
        const match = /[a-zA-Z]+/.exec(cur.slice(offset));
        if (!match) break;
        const ws = offset + match.index;
        const we = ws + match[0].length;
        const fix = await engine.correct({ text: cur, wordStart: ws, wordEnd: we });
        if (fix) {
          cur = cur.slice(0, fix.start) + fix.replacement + cur.slice(fix.end);
          offset = fix.start + fix.replacement.length;
        } else {
          offset = we;
        }
      }

      expect(cur).toBe("i checked the other account. of course, nothing, i switched it back");

      const modle = await engine.correct({
        text: "the modle is slow",
        wordStart: 4,
        wordEnd: 9,
      });
      expect(modle?.replacement).toBe("model");

      expect(
        await engine.correct({
          text: "the vite config broke",
          wordStart: 4,
          wordEnd: 8,
        }),
      ).toBeNull();

      engine.setPersonalWords(
        new Map([
          ["the", 500],
          ["teh", 2],
          ["any", 227],
          ["agy", 32],
        ]),
      );
      expect(
        (await engine.correct({ text: "teh build failed", wordStart: 0, wordEnd: 3 }))?.replacement,
      ).toBe("the");
      expect(
        await engine.correct({ text: "have agy look at it", wordStart: 5, wordEnd: 8 }),
      ).toBeNull();
    } finally {
      await loaded.dispose();
    }
  }, 120_000);
});
