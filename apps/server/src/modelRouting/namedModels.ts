/**
 * The models someone listed by name ("opus 5.6", "Gemini 4 Neon", "Qwen4-Max"), found in the
 * catalog. A version counts exactly: "opus 5" is not Opus 5.6. Without a version, the whole line.
 */
import type { ServerProvider } from "@t3tools/contracts";
import { normalizeModelId } from "@t3tools/shared/modelPicks";

/** Words a harness adds to a model's name, which never make it another model. */
const PLAIN_WORDS: ReadonlySet<string> = new Set([
  "anthropic",
  "claude",
  "google",
  "gpt",
  "high",
  "latest",
  "low",
  "medium",
  "openai",
  "preview",
  "thinking",
  "xhigh",
]);

const partsOf = (name: string) => {
  // A size ("27b") is a word of the name; a date ("20261101") is no version.
  const parts = normalizeModelId(name).match(/\d+b(?![a-z\d])|[a-z]+|\d+/g) ?? [];
  const version = parts.filter((part) => /^\d{1,5}$/.test(part)).map(Number);
  while (version.length > 1 && version.at(-1) === 0) version.pop();
  return {
    words: new Set(parts.filter((part) => !/^\d+$/.test(part))),
    version: version.join("."),
  };
};

type Parts = ReturnType<typeof partsOf>;

/** How many further words a model's name has than `asked`; undefined when it is another model. */
const wordsBeyond = (asked: Parts, model: Parts): number | undefined => {
  for (const word of asked.words)
    if (!model.words.has(word) && !PLAIN_WORDS.has(word)) return undefined;
  return [...model.words].filter((word) => !asked.words.has(word) && !PLAIN_WORDS.has(word)).length;
};

type Model = ServerProvider["models"][number];

interface Known {
  readonly model: Model;
  readonly names: ReadonlyArray<Parts>;
}

/**
 * The models closest to `asked`: "GLM 5.3" is that model rather than its Flash, while "Gemini 4"
 * is all of its kinds.
 */
const closestTo = (asked: Parts, known: ReadonlyArray<Known>, version: string | undefined) => {
  let closest = Number.POSITIVE_INFINITY;
  let found: Known[] = [];
  for (const model of known)
    for (const name of model.names) {
      if (version !== undefined && version !== name.version) continue;
      const beyond = wordsBeyond(asked, name);
      if (beyond === undefined || beyond > closest) continue;
      if (beyond < closest) found = [];
      closest = beyond;
      if (found.at(-1) !== model) found.push(model);
    }
  return found;
};

export interface NamedModels {
  /** Matches entries in this snapshot. The same slug can name different models on two accounts. */
  readonly includes: (model: Model) => boolean;
  /** Names no model here goes by. */
  readonly unknown: ReadonlyArray<string>;
}

export const namedModels = (
  names: ReadonlyArray<string>,
  providers: ReadonlyArray<ServerProvider>,
): NamedModels => {
  const known = providers.flatMap(({ models }) =>
    models.map((model): Known => ({
      model,
      names: [
        model.slug,
        model.name,
        ...(model.aliases ?? []),
        ...(model.aliasFor ? [model.aliasFor] : []),
      ].map(partsOf),
    })),
  );
  const matches = new Set<Model>();
  const unknown: string[] = [];
  for (const name of names) {
    const asked = partsOf(name);
    let found = known.filter(({ model }) => model.slug === name);
    if (found.length === 0 && [...asked.words].some((word) => !PLAIN_WORDS.has(word))) {
      found = closestTo(asked, known, asked.version === "" ? undefined : asked.version);
      // Gemini 4 Helium and Carbon also ship without the 4. A name without a number
      // is otherwise no evidence of a specific release.
      if (
        found.length === 0 &&
        asked.version === "4" &&
        asked.words.has("gemini") &&
        (asked.words.has("helium") || asked.words.has("carbon"))
      ) {
        const line = closestTo(asked, known, undefined);
        if (line.every((model) => model.names.every(({ version }) => version === ""))) found = line;
      }
    }
    if (found.length === 0) unknown.push(name);
    for (const { model } of found) matches.add(model);
  }
  return { includes: (model) => matches.has(model), unknown };
};
