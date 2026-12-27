import { normalizeSearchQuery, scoreQueryMatch } from "@t3tools/shared/searchRanking";

export type ModelPickerSearchableModel = {
  /** Driver kind — indexed so "codex" still matches a Codex Personal instance. */
  driverKind: string;
  /**
   * Instance display name (e.g. "Codex Personal"). Indexed as a search
   * field so typing the custom instance's user-authored name matches its
   * models directly instead of just the driver kind.
   */
  providerDisplayName: string;
  name: string;
  shortName?: string;
  aliases?: ReadonlyArray<string> | undefined;
  subProvider?: string;
  /** Full IDs always match. Only fragments with a slash ("tencent/hy4") search inside IDs. */
  slug?: string;
  isFavorite?: boolean;
};

const MODEL_PICKER_FAVORITE_SCORE_BOOST = 24;
// Far below any token-scored match, favorites included.
const MODEL_PICKER_EXACT_NAME_SCORE = -1000;

function getModelPickerSearchFields(
  model: ModelPickerSearchableModel,
  name: string,
  shortName: string,
): string[] {
  return [
    name,
    ...(shortName ? [shortName] : []),
    ...(model.subProvider ? [normalizeSearchQuery(model.subProvider)] : []),
    normalizeSearchQuery(model.driverKind),
    normalizeSearchQuery(model.providerDisplayName),
    buildModelPickerSearchText(model),
  ];
}

function scoreNonFuzzyQueryMatch(field: string, token: string, fieldBase: number): number | null {
  return scoreQueryMatch({
    value: field,
    query: token,
    exactBase: fieldBase,
    prefixBase: fieldBase + 2,
    boundaryBase: fieldBase + 4,
    includesBase: fieldBase + 6,
    ignorePosition: true,
  });
}

function scoreFuzzyFieldMatch(field: string, token: string, fieldBase: number): number | null {
  // A typo stays inside one word ("coplt" → Copilot): letters spread across words
  // ("glimmer" in "Gemini Helium") aren't a match.
  let best: number | null = null;
  for (const word of field.split(/\s+/u)) {
    const fuzzy = scoreQueryMatch({
      value: word,
      query: token,
      exactBase: fieldBase + 100,
      fuzzyBase: fieldBase + 100,
      ignorePosition: true,
    });
    if (fuzzy !== null && (best === null || fuzzy < best)) best = fuzzy;
  }
  return best;
}

// The whole name can be typed without separators. Keep decimal points in versions.
const joinedName = (value: string) => value.replace(/[\s_-]+/gu, "");

export function buildModelPickerSearchText(model: ModelPickerSearchableModel): string {
  return normalizeSearchQuery(
    [
      model.name,
      model.shortName,
      ...(model.aliases ?? []),
      model.subProvider,
      model.driverKind,
      model.providerDisplayName,
    ]
      .filter((value): value is string => typeof value === "string" && value.length > 0)
      .join(" "),
  );
}

function parseModelPickerQuery(query: string) {
  const tokens = normalizeSearchQuery(query)
    .split(/\s+/u)
    .filter((token) => token.length > 0);
  if (tokens.length === 0) return null;
  const normalizedQuery = tokens.join(" ");
  return { tokens, normalizedQuery, wholeName: joinedName(normalizedQuery) };
}

function scoreParsedModelPickerSearch(
  model: ModelPickerSearchableModel,
  parsed: NonNullable<ReturnType<typeof parseModelPickerQuery>>,
): number | null {
  const name = normalizeSearchQuery(model.name);
  const shortName = model.shortName ? normalizeSearchQuery(model.shortName) : "";
  if (
    parsed.normalizedQuery === name.replace(/\s+/gu, " ") ||
    parsed.normalizedQuery === shortName.replace(/\s+/gu, " ")
  ) {
    return MODEL_PICKER_EXACT_NAME_SCORE;
  }
  if (
    parsed.wholeName &&
    (parsed.wholeName === joinedName(name) || parsed.wholeName === joinedName(shortName))
  ) {
    return MODEL_PICKER_EXACT_NAME_SCORE + 1;
  }
  if (
    parsed.wholeName &&
    model.aliases?.some((alias) => parsed.wholeName === joinedName(normalizeSearchQuery(alias)))
  ) {
    return MODEL_PICKER_EXACT_NAME_SCORE + 2;
  }

  if (model.slug && parsed.normalizedQuery === normalizeSearchQuery(model.slug)) {
    return MODEL_PICKER_EXACT_NAME_SCORE + 3;
  }

  const fields = getModelPickerSearchFields(model, name, shortName);
  let score = 0;

  for (const token of parsed.tokens) {
    let best = Number.POSITIVE_INFINITY;
    // Direct hits score at most index * 10 + 6 and fuzzy hits at least 100, so the first direct hit wins.
    for (let index = 0; index < fields.length; index += 1) {
      const hit = scoreNonFuzzyQueryMatch(fields[index]!, token, index * 10);
      if (hit !== null) {
        best = hit;
        break;
      }
    }
    if (best === Number.POSITIVE_INFINITY && token.length >= 3) {
      for (let index = 0; index < fields.length && index * 10 + 100 < best; index += 1) {
        const fuzzy = scoreFuzzyFieldMatch(fields[index]!, token, index * 10);
        if (fuzzy !== null) best = Math.min(best, fuzzy);
      }
    }

    if (token.includes("/") && model.slug) {
      const slugScore = scoreQueryMatch({
        value: normalizeSearchQuery(model.slug),
        query: token,
        exactBase: fields.length * 10,
        prefixBase: fields.length * 10 + 2,
        boundaryBase: fields.length * 10 + 4,
        includesBase: fields.length * 10 + 6,
        ignorePosition: true,
      });
      if (slugScore !== null) best = Math.min(best, slugScore);
    }

    if (best === Number.POSITIVE_INFINITY) {
      return null;
    }

    score += best;
  }

  return model.isFavorite ? score - MODEL_PICKER_FAVORITE_SCORE_BOOST : score;
}

export function scoreModelPickerSearch(
  model: ModelPickerSearchableModel,
  query: string,
): number | null {
  const parsed = parseModelPickerQuery(query);
  return parsed === null ? 0 : scoreParsedModelPickerSearch(model, parsed);
}

/**
 * Filters `items` to those matching `query`, best match first. Equal matches
 * keep their order in `items`, which is the provider's own newest-first order.
 */
export function rankModelPickerSearch<T>(
  items: ReadonlyArray<T>,
  query: string,
  toSearchable: (item: T) => ModelPickerSearchableModel,
): T[] {
  const parsed = parseModelPickerQuery(query);
  const ranked: Array<{
    item: T;
    score: number;
    isFavorite: boolean;
    order: number;
  }> = [];
  items.forEach((item, order) => {
    const searchable = toSearchable(item);
    const score = parsed === null ? 0 : scoreParsedModelPickerSearch(searchable, parsed);
    if (score !== null) {
      ranked.push({
        item,
        score,
        isFavorite: searchable.isFavorite === true,
        order,
      });
    }
  });
  return ranked
    .sort(
      (a, b) =>
        a.score - b.score || Number(b.isFavorite) - Number(a.isFavorite) || a.order - b.order,
    )
    .map((entry) => entry.item);
}

const pickerNameKey = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, "");

export function modelPickerExactName(name: string, query: string): boolean {
  const wanted = pickerNameKey(query);
  return wanted.length >= 2 && pickerNameKey(name) === wanted;
}

/**
 * The maker a query names outright ("meta", "Z.ai", or the company behind it: "alibaba"),
 * whatever its case or punctuation.
 */
export function makerNamedByQuery<
  G extends {
    readonly maker: { readonly label: string; readonly aliases?: ReadonlyArray<string> };
  },
>(groups: ReadonlyArray<G>, query: string): G | null {
  const wanted = pickerNameKey(query);
  if (wanted.length < 2) return null;
  return (
    groups.find((group) =>
      [group.maker.label, ...(group.maker.aliases ?? [])].some(
        (name) => pickerNameKey(name) === wanted,
      ),
    ) ?? null
  );
}

/**
 * A maker's routes in the order its own list reads: every model's best route, which is the
 * row that list shows, then the other ways to run each model. Model by model instead, one
 * model's four gateway routes would push the next model's plan route off the first screen.
 */
export function makerRoutesBestFirst<R>(
  models: ReadonlyArray<{ readonly routes: ReadonlyArray<R> }>,
): R[] {
  const best: R[] = [];
  const others: R[] = [];
  for (const model of models) {
    model.routes.forEach((route, index) => (index === 0 ? best : others).push(route));
  }
  return [...best, ...others];
}

/**
 * Search results for a maker's name: that maker's routes in the given order (see
 * `makerRoutesBestFirst`), then the rest as ranked. A gateway that happens to share the
 * name ("OpenCode · Meta") no longer outranks the maker's own harness.
 */
export function listMakerRoutesFirst<T>(
  ranked: ReadonlyArray<T>,
  makerRouteKeys: ReadonlyArray<string>,
  keyOf: (item: T) => string,
): T[] {
  const byKey = new Map(ranked.map((item) => [keyOf(item), item] as const));
  const own: T[] = [];
  for (const key of makerRouteKeys) {
    const item = byKey.get(key);
    if (item === undefined) continue;
    own.push(item);
    byKey.delete(key);
  }
  return [...own, ...byKey.values()];
}
