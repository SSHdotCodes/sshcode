import type { TransformersScorerDtype } from "./transformersScorer.ts";

export const AUTOCORRECT_DICTIONARY_PATH = "/autocorrect/frequency_dictionary_en_82_765.txt";
export const AUTOCORRECT_ORT_WASM_DIR = "/autocorrect/ort/";

/**
 * The model, fixed to one commit of its Hugging Face repo: a branch such as `main` can be
 * rewritten there. `files` is the SHA-256 of every file the loader reads at that commit; a
 * download that does not match is refused, and no other file of the repo is fetched (see
 * modelIntegrity.ts). To move to a newer model, change the commit and the digests together.
 */
export const AUTOCORRECT_MODEL_CONFIG = {
  modelId: "onnx-community/ettin-decoder-150m-ONNX",
  revision: "caa363364910fa5a77b5cbcf17f0a35e1435cd12",
  dtype: "q4" as TransformersScorerDtype,
  files: {
    "config.json": "545356fd770bf354cd84a4b3cd1f9648e8ee68bee5decdb4e7b60907799a1c17",
    "tokenizer.json": "ec34d8b4114b83929bae539f210e73d9bbf6f4fc843d0c6b7544b52574b64950",
    "tokenizer_config.json": "92fd3a9d797e6ee7db299d14edd7869047e78077fc190846d78ffa2f9da74df5",
    "onnx/model_q4.onnx": "ed91bd3aeec3be48d66063e01499043fc7019cdcfd5cd97dab48e452a04adb14",
    "onnx/model_q4.onnx_data": "b61c2b82bc0d56071e9f67ec3562104fbe25727d993aa832828dca5da02b4aea",
  },
} as const;

export type AutocorrectWorkerRequest =
  | {
      readonly type: "init";
      readonly origin: string;
      readonly modelId: string;
      readonly revision: string;
      readonly dtype: TransformersScorerDtype;
      readonly files: Readonly<Record<string, string>>;
    }
  | {
      readonly type: "score";
      readonly id: number;
      readonly texts: readonly string[];
    }
  | {
      readonly type: "cancel";
      readonly id: number;
    };

export type AutocorrectWorkerResponse =
  | {
      readonly type: "ready";
      readonly device: string;
      readonly secureContext?: boolean;
      readonly hasWebGpu?: boolean;
    }
  | {
      readonly type: "init-error";
      readonly message: string;
      readonly secureContext?: boolean;
      readonly hasWebGpu?: boolean;
    }
  | {
      readonly type: "result";
      readonly id: number;
      readonly scores: readonly number[];
    }
  | {
      readonly type: "score-error";
      readonly id: number;
      readonly message: string;
    };
