// @effect-diagnostics nodeBuiltinImport:off - vitest loads this sequencer from the config,
// outside any Effect runtime, and only needs path.relative and a hash.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

import { BaseSequencer, type TestSpecification } from "vite-plus/test/node";

import { shareAllSeed } from "./sharedProcess.ts";
import shardWeights from "./shardWeights.json" with { type: "json" };

// What a file costs beyond its recorded time, and what a file without one counts as.
const FILE_SECONDS = 0.25;

const recordedSeconds: Readonly<Record<string, number>> = shardWeights;

const sharesProcess = (spec: TestSpecification) => spec.project.config.isolate === false;

/**
 * Splits server test files across `--shard` runs by recorded duration, imports included. Vitest's
 * default split hashes file paths into equal-count shards, which can put the slowest files on one
 * runner. Here the longest file goes to the lightest shard first. Every shard derives the same
 * split from the same file list, so each file still runs in exactly one shard. Record fresh times
 * with `node scripts/update-test-shard-weights.ts`.
 */
export class WeightedShardSequencer extends BaseSequencer {
  #key(spec: TestSpecification) {
    return NodePath.relative(this.ctx.config.root, spec.moduleId).replaceAll("\\", "/");
  }

  override async shard(files: TestSpecification[]) {
    const { index, count } = this.ctx.config.shard ?? { index: 1, count: 1 };
    const weighted = files
      .map((spec) => {
        const key = this.#key(spec);
        const seconds = (recordedSeconds[key] ?? 0) + FILE_SECONDS;
        return { spec, key, seconds };
      })
      .toSorted((a, b) => b.seconds - a.seconds || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

    const loads = Array.from({ length: count }, () => 0);
    const picked: TestSpecification[] = [];
    for (const file of weighted) {
      const least = Math.min(...loads);
      const lightest = loads.indexOf(least);
      loads[lightest] = least + file.seconds;
      if (lightest === index - 1) picked.push(file.spec);
    }
    return picked;
  }

  /**
   * Files that share a process run in the same order every time, so a failure that depends on the
   * order happens again when the run is repeated.
   */
  override async sort(files: TestSpecification[]) {
    const seed = shareAllSeed();
    const place = (spec: TestSpecification) =>
      seed === undefined
        ? this.#key(spec)
        : NodeCrypto.createHash("sha1")
            .update(`${seed}:${this.#key(spec)}`)
            .digest("hex");
    const shared = files
      .filter(sharesProcess)
      .map((spec) => ({ spec, place: place(spec) }))
      .toSorted((a, b) => (a.place < b.place ? -1 : a.place > b.place ? 1 : 0));
    const own = await super.sort(files.filter((spec) => !sharesProcess(spec)));
    return [...shared.map(({ spec }) => spec), ...own];
  }
}
