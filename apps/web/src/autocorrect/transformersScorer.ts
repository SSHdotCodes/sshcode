import {
  AutoModelForCausalLM,
  AutoTokenizer,
  Tensor,
  type DataArray,
  type PreTrainedModel,
  type PreTrainedTokenizer,
} from "@huggingface/transformers";
import type { AutocorrectScorer } from "@t3tools/shared/autocorrect";

export type TransformersScorerDtype =
  | "fp32"
  | "fp16"
  | "q8"
  | "int8"
  | "uint8"
  | "q4"
  | "bnb4"
  | "q4f16";

export type TransformersScorerDevice = "auto" | "webgpu" | "wasm" | "cpu";

export interface CreateTransformersScorerOptions {
  readonly modelId: string;
  readonly dtype: TransformersScorerDtype;
  /** Preferred execution device. In browsers, "auto" tries "webgpu" then falls back to "wasm". */
  readonly device?: TransformersScorerDevice;
  /** Optional revision/commit on Hugging Face Hub. */
  readonly revision?: string;
}

export interface LoadedTransformersScorer {
  readonly scorer: AutocorrectScorer;
  readonly device: string;
  readonly dispose: () => Promise<void>;
}

type TensorLike = {
  readonly type: string;
  readonly dims: readonly number[];
  readonly data: ArrayLike<number> | ArrayLike<bigint>;
  readonly location?: string;
  readonly ort_tensor?: {
    readonly getData?: () => Promise<ArrayLike<number> | ArrayLike<bigint>>;
  };
  readonly dispose?: () => void | Promise<void>;
};

type ModelOutput = Record<string, TensorLike>;

function float16ToFloat32(bits: number): number {
  const sign = (bits & 0x8000) !== 0 ? -1 : 1;
  const exp = (bits >>> 10) & 0x1f;
  const frac = bits & 0x03ff;
  if (exp === 0) {
    return frac === 0 ? 0 : sign * Math.pow(2, -14) * (frac / 1024);
  }
  if (exp === 31) {
    return frac === 0 ? sign * Infinity : Number.NaN;
  }
  return sign * Math.pow(2, exp - 15) * (1 + frac / 1024);
}

function readLogit(data: ArrayLike<number>, isFp16: boolean, index: number): number {
  const raw = data[index]!;
  return isFp16 ? float16ToFloat32(raw) : raw;
}

// Contributions with (logit - maxLogit) <= -16 are < 1.2e-7 of the partition function,
// matching float32 precision while skipping ~99% of Math.exp() evaluations on peaked LM logits.
const LOG_SOFTMAX_EXP_CUTOFF = -16;

/**
 * Computes log-softmax log-probabilities for one or more target token IDs at a single
 * `(batch, position)` slice of a logits tensor, evaluating logSumExp only once.
 */
function logSoftmaxAtPosition(
  logitsData: ArrayLike<number>,
  isFp16: boolean,
  offset: number,
  vocabSize: number,
  targetIds: readonly number[],
): number[] {
  const end = offset + vocabSize;
  let maxVal = -Infinity;
  let sumExp = 0;

  if (!isFp16 && logitsData instanceof Float32Array) {
    for (let i = offset; i < end; i++) {
      const val = logitsData[i]!;
      if (val > maxVal) maxVal = val;
    }
    for (let i = offset; i < end; i++) {
      const d = logitsData[i]! - maxVal;
      if (d > LOG_SOFTMAX_EXP_CUTOFF) sumExp += Math.exp(d);
    }
    const logNorm = maxVal + Math.log(sumExp);
    const out: number[] = [];
    for (let i = 0; i < targetIds.length; i++) {
      out.push(logitsData[offset + targetIds[i]!]! - logNorm);
    }
    return out;
  }

  for (let v = 0; v < vocabSize; v++) {
    const val = readLogit(logitsData, isFp16, offset + v);
    if (val > maxVal) maxVal = val;
  }
  for (let v = 0; v < vocabSize; v++) {
    const d = readLogit(logitsData, isFp16, offset + v) - maxVal;
    if (d > LOG_SOFTMAX_EXP_CUTOFF) sumExp += Math.exp(d);
  }
  const logNorm = maxVal + Math.log(sumExp);

  const out: number[] = [];
  for (let i = 0; i < targetIds.length; i++) {
    const id = targetIds[i]!;
    out.push(readLogit(logitsData, isFp16, offset + id) - logNorm);
  }
  return out;
}

function logSoftmaxSingle(
  logitsData: ArrayLike<number>,
  isFp16: boolean,
  offset: number,
  vocabSize: number,
  targetId: number,
): number {
  const end = offset + vocabSize;
  let maxVal = -Infinity;
  let sumExp = 0;

  if (!isFp16 && logitsData instanceof Float32Array) {
    for (let i = offset; i < end; i++) {
      const val = logitsData[i]!;
      if (val > maxVal) maxVal = val;
    }
    for (let i = offset; i < end; i++) {
      const d = logitsData[i]! - maxVal;
      if (d > LOG_SOFTMAX_EXP_CUTOFF) sumExp += Math.exp(d);
    }
    return logitsData[offset + targetId]! - (maxVal + Math.log(sumExp));
  }

  for (let v = 0; v < vocabSize; v++) {
    const val = readLogit(logitsData, isFp16, offset + v);
    if (val > maxVal) maxVal = val;
  }
  for (let v = 0; v < vocabSize; v++) {
    const d = readLogit(logitsData, isFp16, offset + v) - maxVal;
    if (d > LOG_SOFTMAX_EXP_CUTOFF) sumExp += Math.exp(d);
  }
  return readLogit(logitsData, isFp16, offset + targetId) - (maxVal + Math.log(sumExp));
}

async function disposeGpuOutputs(outputs: ModelOutput | null): Promise<void> {
  if (!outputs) return;
  const tasks: Array<void | Promise<void>> = [];
  for (const tensor of Object.values(outputs)) {
    if (tensor && tensor.location === "gpu-buffer" && typeof tensor.dispose === "function") {
      tasks.push(tensor.dispose());
    }
  }
  if (tasks.length > 0) {
    await Promise.all(tasks);
  }
}

async function readLogitsData(tensor: TensorLike): Promise<ArrayLike<number>> {
  if (tensor.location === "gpu-buffer" && typeof tensor.ort_tensor?.getData === "function") {
    return (await tensor.ort_tensor.getData()) as unknown as ArrayLike<number>;
  }
  return tensor.data as unknown as ArrayLike<number>;
}

type TypedArrayCtor = new (length: number) => ArrayBufferView & {
  set(array: ArrayLike<number> | ArrayLike<bigint>, offset?: number): void;
  readonly length: number;
};

/**
 * Extracts `present.*` tensors from a batch=1 prefix pass into `past_key_values.*`
 * with zero copy (keeps GPU buffers resident on WebGPU).
 */
function extractPastKeyValues(prefixOutputs: ModelOutput): Record<string, Tensor> | null {
  const past: Record<string, Tensor> = Object.create(null);
  let count = 0;
  for (const [key, tensor] of Object.entries(prefixOutputs)) {
    if (!key.startsWith("present.")) continue;
    past["past_key_values." + key.slice("present.".length)] = tensor as unknown as Tensor;
    count++;
  }
  return count > 0 ? past : null;
}

/**
 * Tiles CPU-resident `present.*` tensors from `[1, ...]` to `[batchSize, ...]` for
 * batched seq_len === 1 Stage 2 suffix passes (supported by GroupQueryAttention).
 * Returns null if tensors are GPU-resident so WebGPU keeps zero-copy batch=1 passes.
 */
function tileCpuPastKeyValues(
  prefixOutputs: ModelOutput,
  batchSize: number,
): Record<string, Tensor> | null {
  const past: Record<string, Tensor> = Object.create(null);
  let count = 0;
  for (const [key, tensor] of Object.entries(prefixOutputs)) {
    if (!key.startsWith("present.")) continue;
    if (tensor.location === "gpu-buffer") return null;
    const src = tensor.data as unknown as ArrayLike<number> & {
      readonly constructor: TypedArrayCtor;
      readonly length: number;
    };
    const singleLen = src.length;
    const tiled = new src.constructor(singleLen * batchSize);
    for (let b = 0; b < batchSize; b++) {
      tiled.set(src, b * singleLen);
    }
    past["past_key_values." + key.slice("present.".length)] = new Tensor(
      tensor.type as Tensor["type"],
      tiled as unknown as DataArray,
      [batchSize, ...tensor.dims.slice(1)],
    );
    count++;
  }
  return count > 0 ? past : null;
}

function getBosTokenId(tokenizer: PreTrainedTokenizer, model: PreTrainedModel): number | null {
  const tokBos = (tokenizer as unknown as { bos_token_id?: number | null }).bos_token_id;
  if (typeof tokBos === "number" && Number.isInteger(tokBos)) return tokBos;
  const cfgBos = (model.config as unknown as { bos_token_id?: number | null }).bos_token_id;
  if (typeof cfgBos === "number" && Number.isInteger(cfgBos)) return cfgBos;
  const tokEos = (tokenizer as unknown as { eos_token_id?: number | null }).eos_token_id;
  if (typeof tokEos === "number" && Number.isInteger(tokEos)) return tokEos;
  return null;
}

async function hasWebGpuAdapter(): Promise<boolean> {
  if (typeof navigator === "undefined" || !("gpu" in navigator)) {
    return false;
  }
  const gpu = (navigator as unknown as { gpu?: { requestAdapter?: () => Promise<unknown> } }).gpu;
  if (!gpu || typeof gpu.requestAdapter !== "function") {
    return false;
  }
  try {
    const adapter = await gpu.requestAdapter();
    return adapter != null;
  } catch {
    return false;
  }
}

function isBrowserLikeEnv(): boolean {
  return typeof self !== "undefined" && typeof process === "undefined";
}

function createScorerFromLoaded(
  tokenizer: PreTrainedTokenizer,
  model: PreTrainedModel,
): { readonly scorer: AutocorrectScorer; readonly clearCache: () => Promise<void> } {
  const bosId = getBosTokenId(tokenizer, model);
  const runModel = model as unknown as (inputs: Record<string, unknown>) => Promise<ModelOutput>;

  // Serialize inference calls so ONNX sessions never overlap concurrently.
  let queue: Promise<unknown> = Promise.resolve();

  // Cache the most recent prefix KV state so consecutive words typed in the same
  // sentence only prefill the newly typed tokens instead of the entire left context.
  let cachedPrefixTokens: readonly number[] | null = null;
  let cachedPrefixOut: ModelOutput | null = null;

  const clearPrefixCache = async (): Promise<void> => {
    const prev = cachedPrefixOut;
    cachedPrefixTokens = null;
    cachedPrefixOut = null;
    await disposeGpuOutputs(prev);
  };

  const countSharedPrefix = (a: readonly number[], b: readonly number[]): number => {
    const limit = Math.min(a.length, b.length);
    let i = 0;
    while (i < limit && a[i] === b[i]) i++;
    return i;
  };

  const scoreSingleSequence = async (seq: readonly number[]): Promise<number> => {
    if (seq.length < 2) return 0;
    const len = seq.length - 1;
    const inputArr = new BigInt64Array(len);
    const maskArr = new BigInt64Array(len);
    for (let t = 0; t < len; t++) {
      inputArr[t] = BigInt(seq[t]!);
      maskArr[t] = 1n;
    }

    const outputs = await runModel({
      input_ids: new Tensor("int64", inputArr, [1, len]),
      attention_mask: new Tensor("int64", maskArr, [1, len]),
    });

    try {
      const logits = outputs.logits!;
      const vocabSize = logits.dims[2]!;
      const isFp16 = logits.type === "float16";
      const logitsData = await readLogitsData(logits);
      let sum = 0;
      for (let t = 0; t < len; t++) {
        sum += logSoftmaxSingle(logitsData, isFp16, t * vocabSize, vocabSize, seq[t + 1]!);
      }
      return sum;
    } finally {
      await disposeGpuOutputs(outputs);
    }
  };

  const scoreBatch = async (
    texts: readonly string[],
    signal?: AbortSignal,
  ): Promise<readonly number[]> => {
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    if (texts.length === 0) return [];

    const encoded: number[][] = texts.map((text) => {
      const ids = tokenizer.encode(text, { add_special_tokens: false });
      return bosId !== null ? [bosId, ...ids] : ids;
    });

    if (encoded.length === 1) {
      return [await scoreSingleSequence(encoded[0]!)];
    }

    // Find the longest shared token prefix strictly shorter than every sequence so that
    // at least one diverging token remains to score after the prefix.
    let minLen = Infinity;
    for (let i = 0; i < encoded.length; i++) {
      if (encoded[i]!.length < minLen) minLen = encoded[i]!.length;
    }

    let commonLen = 0;
    const maxCommon = Math.max(0, minLen - 1);
    const first = encoded[0]!;
    while (commonLen < maxCommon) {
      const tok = first[commonLen]!;
      let allMatch = true;
      for (let i = 1; i < encoded.length; i++) {
        if (encoded[i]![commonLen] !== tok) {
          allMatch = false;
          break;
        }
      }
      if (!allMatch) break;
      commonLen++;
    }

    if (commonLen === 0) {
      const totals: number[] = [];
      for (let i = 0; i < encoded.length; i++) {
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
        totals.push(await scoreSingleSequence(encoded[i]!));
      }
      return totals;
    }

    // Stage 1: Score the shared prefix ONCE (batch = 1), reusing or extending the
    // cached prefix KV state when the new prefix extends the previous one.
    const prefixTokens = first.slice(0, commonLen);
    let prefixOut: ModelOutput | null = null;
    let ownsPrefixOut = false;

    const cachedLen =
      cachedPrefixTokens !== null && cachedPrefixOut !== null
        ? countSharedPrefix(cachedPrefixTokens, prefixTokens)
        : 0;

    if (
      cachedPrefixTokens !== null &&
      cachedPrefixOut !== null &&
      cachedLen === cachedPrefixTokens.length
    ) {
      if (cachedLen === commonLen) {
        // Exact prefix cache hit: zero prefill work needed.
        prefixOut = cachedPrefixOut;
      } else {
        // Incremental prefix extension: only prefill the newly appended tokens.
        const cachedPast = extractPastKeyValues(cachedPrefixOut);
        if (cachedPast !== null) {
          const deltaLen = commonLen - cachedLen;
          const deltaInputArr = new BigInt64Array(deltaLen);
          for (let t = 0; t < deltaLen; t++) {
            deltaInputArr[t] = BigInt(prefixTokens[cachedLen + t]!);
          }
          const fullMaskArr = new BigInt64Array(commonLen);
          fullMaskArr.fill(1n);
          prefixOut = await runModel({
            input_ids: new Tensor("int64", deltaInputArr, [1, deltaLen]),
            attention_mask: new Tensor("int64", fullMaskArr, [1, commonLen]),
            past_key_values: cachedPast,
          });
          ownsPrefixOut = true;
        }
      }
    }

    if (prefixOut === null) {
      const prefixInputArr = new BigInt64Array(commonLen);
      const prefixMaskArr = new BigInt64Array(commonLen);
      for (let t = 0; t < commonLen; t++) {
        prefixInputArr[t] = BigInt(prefixTokens[t]!);
        prefixMaskArr[t] = 1n;
      }
      prefixOut = await runModel({
        input_ids: new Tensor("int64", prefixInputArr, [1, commonLen]),
        attention_mask: new Tensor("int64", prefixMaskArr, [1, commonLen]),
      });
      ownsPrefixOut = true;
    }

    let keptInCache = false;
    try {
      if (ownsPrefixOut && extractPastKeyValues(prefixOut) !== null) {
        const prevCached = cachedPrefixOut;
        cachedPrefixTokens = prefixTokens;
        cachedPrefixOut = prefixOut;
        keptInCache = true;
        if (prevCached && prevCached !== prefixOut) {
          await disposeGpuOutputs(prevCached);
        }
      }

      if (signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }

      const prefixLogits = prefixOut.logits!;
      const seqLogitLen = prefixLogits.dims[1]!;
      const vocabSize = prefixLogits.dims[2]!;
      const isFp16 = prefixLogits.type === "float16";
      const prefixData = await readLogitsData(prefixLogits);

      // The shared prefix log-prob is identical for every sequence in the batch and cancels
      // out in deltaLm = candLm - origLm, so skip evaluating logSoftmax over prefix tokens.
      // Score the first diverging token for ALL candidates from the last prefix position.
      // Single-token candidates with no right context need ZERO additional forward passes!
      const firstDivergingTokens: number[] = [];
      for (let i = 0; i < encoded.length; i++) {
        firstDivergingTokens.push(encoded[i]![commonLen]!);
      }
      const firstDivergingLogProbs = logSoftmaxAtPosition(
        prefixData,
        isFp16,
        (seqLogitLen - 1) * vocabSize,
        vocabSize,
        firstDivergingTokens,
      );

      const totals: number[] = [];
      const multiIndices: number[] = [];
      for (let i = 0; i < encoded.length; i++) {
        totals.push(firstDivergingLogProbs[i]!);
        if (encoded[i]!.length > commonLen + 1) {
          multiIndices.push(i);
        }
      }

      if (multiIndices.length === 0) {
        return totals;
      }

      // Stage 2: Deduplicate candidates sharing identical suffix input tokens (prefix trie
      // sharing, e.g. [" spec","ulative"] and [" spec","ulate"] share one pass on [" spec"]).
      const pastKeyValues = extractPastKeyValues(prefixOut);
      if (pastKeyValues === null) {
        for (let k = 0; k < multiIndices.length; k++) {
          if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
          const idx = multiIndices[k]!;
          totals[idx] = await scoreSingleSequence(encoded[idx]!);
        }
        return totals;
      }

      interface SuffixGroup {
        readonly inputTokens: readonly number[];
        readonly members: number[];
      }
      const groupMap = new Map<string, SuffixGroup>();
      const singleStepGroups: SuffixGroup[] = [];
      const multiStepGroups: SuffixGroup[] = [];

      for (let k = 0; k < multiIndices.length; k++) {
        const idx = multiIndices[k]!;
        const seq = encoded[idx]!;
        const suffixInLen = seq.length - commonLen - 1;
        const inputTokens = seq.slice(commonLen, commonLen + suffixInLen);
        const key = inputTokens.join(",");
        let group = groupMap.get(key);
        if (!group) {
          group = { inputTokens, members: [] };
          groupMap.set(key, group);
          if (suffixInLen === 1) {
            singleStepGroups.push(group);
          } else {
            multiStepGroups.push(group);
          }
        }
        group.members.push(idx);
      }

      // Batch all distinct seq_len === 1 groups into ONE `[B, 1]` pass when CPU KV is available
      // (GroupQueryAttention supports batch_size > 1 for seq_len === 1).
      let remainingGroups: SuffixGroup[] = multiStepGroups;
      if (singleStepGroups.length >= 2) {
        const tiledPast = tileCpuPastKeyValues(prefixOut, singleStepGroups.length);
        if (tiledPast !== null) {
          if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
          const B = singleStepGroups.length;
          const batchIn = new BigInt64Array(B);
          for (let b = 0; b < B; b++) {
            batchIn[b] = BigInt(singleStepGroups[b]!.inputTokens[0]!);
          }
          const totalMaskLen = commonLen + 1;
          const batchMask = new BigInt64Array(B * totalMaskLen);
          batchMask.fill(1n);

          let batchOut: ModelOutput | null = null;
          try {
            batchOut = await runModel({
              input_ids: new Tensor("int64", batchIn, [B, 1]),
              attention_mask: new Tensor("int64", batchMask, [B, totalMaskLen]),
              past_key_values: tiledPast,
            });
            const bLogits = batchOut.logits!;
            const bVocab = bLogits.dims[2]!;
            const bIsFp16 = bLogits.type === "float16";
            const bData = await readLogitsData(bLogits);

            for (let b = 0; b < B; b++) {
              const members = singleStepGroups[b]!.members;
              const targetIds = members.map((m) => encoded[m]![commonLen + 1]!);
              const lps = logSoftmaxAtPosition(bData, bIsFp16, b * bVocab, bVocab, targetIds);
              for (let m = 0; m < members.length; m++) {
                const idx = members[m]!;
                totals[idx] = totals[idx]! + lps[m]!;
              }
            }
          } finally {
            await disposeGpuOutputs(batchOut);
          }
        } else {
          remainingGroups = [...singleStepGroups, ...multiStepGroups];
        }
      } else if (singleStepGroups.length === 1) {
        remainingGroups = [singleStepGroups[0]!, ...multiStepGroups];
      }

      // Run remaining suffix groups at batch_size = 1 reusing prefix KV cache directly.
      for (let g = 0; g < remainingGroups.length; g++) {
        if (signal?.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        const group = remainingGroups[g]!;
        const suffixInLen = group.inputTokens.length;
        const suffixInputArr = new BigInt64Array(suffixInLen);
        for (let j = 0; j < suffixInLen; j++) {
          suffixInputArr[j] = BigInt(group.inputTokens[j]!);
        }
        const totalMaskLen = commonLen + suffixInLen;
        const suffixMaskArr = new BigInt64Array(totalMaskLen);
        suffixMaskArr.fill(1n);

        let suffixOut: ModelOutput | null = null;
        try {
          suffixOut = await runModel({
            input_ids: new Tensor("int64", suffixInputArr, [1, suffixInLen]),
            attention_mask: new Tensor("int64", suffixMaskArr, [1, totalMaskLen]),
            past_key_values: pastKeyValues,
          });

          const suffixLogits = suffixOut.logits!;
          const suffixVocab = suffixLogits.dims[2]!;
          const suffixIsFp16 = suffixLogits.type === "float16";
          const suffixData = await readLogitsData(suffixLogits);

          // Shared prefix of suffix positions (0 .. suffixInLen - 2) is identical for all group members.
          let sharedExtra = 0;
          for (let j = 0; j < suffixInLen - 1; j++) {
            sharedExtra += logSoftmaxSingle(
              suffixData,
              suffixIsFp16,
              j * suffixVocab,
              suffixVocab,
              group.inputTokens[j + 1]!,
            );
          }

          // Final token position (suffixInLen - 1) may differ across members in the same group.
          const targetIds = group.members.map((m) => encoded[m]![commonLen + suffixInLen]!);
          const finalLps = logSoftmaxAtPosition(
            suffixData,
            suffixIsFp16,
            (suffixInLen - 1) * suffixVocab,
            suffixVocab,
            targetIds,
          );

          for (let m = 0; m < group.members.length; m++) {
            const idx = group.members[m]!;
            totals[idx] = totals[idx]! + sharedExtra + finalLps[m]!;
          }
        } finally {
          await disposeGpuOutputs(suffixOut);
        }
      }

      return totals;
    } finally {
      if (ownsPrefixOut && !keptInCache) {
        await disposeGpuOutputs(prefixOut);
      }
    }
  };

  return {
    scorer: {
      logProbs(texts, signal) {
        if (signal?.aborted) {
          return Promise.reject(new DOMException("Aborted", "AbortError"));
        }
        const next = queue.then(
          () => scoreBatch(texts, signal),
          () => scoreBatch(texts, signal),
        );
        queue = next.catch(() => undefined);
        return next;
      },
    },
    clearCache: clearPrefixCache,
  };
}

/**
 * Loads a causal LM via `@huggingface/transformers` and wraps it as an `AutocorrectScorer`.
 * Shared by both the browser Web Worker (WebGPU with WASM fallback) and Node eval scripts.
 */
export async function loadTransformersAutocorrectScorer(
  options: CreateTransformersScorerOptions,
): Promise<LoadedTransformersScorer> {
  const tokenizer = await AutoTokenizer.from_pretrained(
    options.modelId,
    options.revision ? { revision: options.revision } : undefined,
  );

  const requestedDevice = options.device ?? "auto";
  let candidateDevices: string[];

  if (requestedDevice === "auto") {
    if (isBrowserLikeEnv()) {
      const gpuOk = await hasWebGpuAdapter();
      candidateDevices = gpuOk ? ["webgpu", "wasm"] : ["wasm"];
    } else {
      candidateDevices = ["cpu"];
    }
  } else {
    candidateDevices = [requestedDevice];
  }

  let lastError: unknown = null;
  for (const device of candidateDevices) {
    let model: PreTrainedModel | null = null;
    let clearCache: (() => Promise<void>) | null = null;
    try {
      model = await AutoModelForCausalLM.from_pretrained(options.modelId, {
        dtype: options.dtype,
        device: device as Parameters<typeof AutoModelForCausalLM.from_pretrained>[1] extends {
          device?: infer D;
        }
          ? D
          : never,
        ...(options.revision ? { revision: options.revision } : {}),
      });

      const created = createScorerFromLoaded(tokenizer, model);
      clearCache = created.clearCache;

      // Verify inference succeeds and warm up shaders/kernels before accepting this device;
      // if WebGPU fails at first run (e.g. WKWebView shader issue), fall back to WASM cleanly.
      const probe = await created.scorer.logProbs(["the a", "the b"]);
      if (probe.length !== 2 || !Number.isFinite(probe[0]) || !Number.isFinite(probe[1])) {
        throw new Error(`Autocorrect scorer probe returned non-finite scores on ${device}`);
      }

      const loadedModel = model;
      const disposeCache = clearCache;
      return {
        scorer: created.scorer,
        device,
        dispose: async () => {
          await disposeCache();
          if (
            typeof (loadedModel as unknown as { dispose?: () => Promise<void> }).dispose ===
            "function"
          ) {
            await (loadedModel as unknown as { dispose: () => Promise<void> }).dispose();
          }
        },
      };
    } catch (error) {
      lastError = error;
      if (clearCache) {
        await clearCache().catch(() => undefined);
      }
      if (
        model &&
        typeof (model as unknown as { dispose?: () => Promise<void> }).dispose === "function"
      ) {
        await (model as unknown as { dispose: () => Promise<void> })
          .dispose()
          .catch(() => undefined);
      }
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error(`Failed to load autocorrect model ${options.modelId}`);
}
