// US QWERTY physical key coordinates with realistic row stagger.
const KEY_COORDS: Readonly<Record<string, readonly [number, number]>> = {
  q: [0, 0],
  w: [1, 0],
  e: [2, 0],
  r: [3, 0],
  t: [4, 0],
  y: [5, 0],
  u: [6, 0],
  i: [7, 0],
  o: [8, 0],
  p: [9, 0],
  a: [0.25, 1],
  s: [1.25, 1],
  d: [2.25, 1],
  f: [3.25, 1],
  g: [4.25, 1],
  h: [5.25, 1],
  j: [6.25, 1],
  k: [7.25, 1],
  l: [8.25, 1],
  z: [0.75, 2],
  x: [1.75, 2],
  c: [2.75, 2],
  v: [3.75, 2],
  b: [4.75, 2],
  n: [5.75, 2],
  m: [6.75, 2],
};

// Common vowel / phonetic confusions that are plausible even when keys are not neighbours.
const PHONETIC_PAIR_SET = new Set([
  "ae",
  "ea",
  "ai",
  "ia",
  "ei",
  "ie",
  "iy",
  "yi",
  "ey",
  "ye",
  "ou",
  "uo",
  "au",
  "ua",
  "ck",
  "kc",
  "cs",
  "sc",
  "sz",
  "zs",
  "gj",
  "jg",
]);

const TIGHT_ADJACENT_KEY_DIST = 1.15;
const ADJACENT_KEY_DIST = 1.36;
const NEAR_KEY_DIST = 2.16;

// Precompute 26x26 Euclidean distance table and adjacent neighbor lists for O(1) lookup.
const KEY_DIST_TABLE = new Float32Array(26 * 26);
const ADJACENT_NEIGHBORS: ReadonlyArray<readonly string[]> = (() => {
  const neighbors: string[][] = Array.from({ length: 26 }, () => []);
  const letters = "abcdefghijklmnopqrstuvwxyz";
  for (let i = 0; i < 26; i++) {
    const ca = letters[i]!;
    const pa = KEY_COORDS[ca]!;
    for (let j = 0; j < 26; j++) {
      const cb = letters[j]!;
      const pb = KEY_COORDS[cb]!;
      const dx = pa[0] - pb[0];
      const dy = pa[1] - pb[1];
      const dist = Math.hypot(dx, dy);
      KEY_DIST_TABLE[i * 26 + j] = dist;
      if (i !== j && dist <= ADJACENT_KEY_DIST) {
        neighbors[i]!.push(cb);
      }
    }
  }
  return neighbors;
})();

function charIndex(ch: string): number {
  const code = ch.charCodeAt(0) - 97;
  return code >= 0 && code < 26 ? code : -1;
}

export function keyDistance(a: string, b: string): number {
  if (a === b) return 0;
  const ia = charIndex(a);
  const ib = charIndex(b);
  if (ia < 0 || ib < 0) return 4;
  return KEY_DIST_TABLE[ia * 26 + ib]!;
}

export function getAdjacentKeys(ch: string): readonly string[] {
  const idx = charIndex(ch);
  return idx >= 0 ? ADJACENT_NEIGHBORS[idx]! : [];
}

function substitutionCost(typedChar: string, candChar: string): number {
  if (typedChar === candChar) return 0;
  const dist = keyDistance(typedChar, candChar);
  if (dist <= TIGHT_ADJACENT_KEY_DIST) {
    return 0.6;
  }
  if (dist <= ADJACENT_KEY_DIST) {
    return 0.7;
  }
  if (dist <= NEAR_KEY_DIST) {
    return 1.15;
  }
  if (PHONETIC_PAIR_SET.has(typedChar + candChar)) {
    return 1.2;
  }
  return 1.75;
}

/**
 * Unweighted Optimal String Alignment (restricted Damerau-Levenshtein) distance.
 * Returns a value > maxDist if the words exceed maxDist.
 */
export function damerauLevenshtein(a: string, b: string, maxDist: number): number {
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > maxDist) return maxDist + 1;
  if (a === b) return 0;
  if (m === 0) return n;
  if (n === 0) return m;

  const stride = n + 1;
  const dp = new Uint8Array((m + 1) * stride);
  for (let i = 0; i <= m; i++) dp[i * stride] = i;
  for (let j = 0; j <= n; j++) dp[j] = j;

  for (let i = 1; i <= m; i++) {
    let rowMin = maxDist + 1;
    const ai = a.charCodeAt(i - 1);
    const prevRow = (i - 1) * stride;
    const curRow = i * stride;
    for (let j = 1; j <= n; j++) {
      const bj = b.charCodeAt(j - 1);
      const cost = ai === bj ? 0 : 1;
      let val = dp[prevRow + j]! + 1; // delete from a
      const ins = dp[curRow + j - 1]! + 1; // insert into a
      if (ins < val) val = ins;
      const sub = dp[prevRow + j - 1]! + cost;
      if (sub < val) val = sub;
      if (i > 1 && j > 1 && ai === b.charCodeAt(j - 2) && a.charCodeAt(i - 2) === bj) {
        const trans = dp[(i - 2) * stride + j - 2]! + 1;
        if (trans < val) val = trans;
      }
      dp[curRow + j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
  }

  return dp[m * stride + n]!;
}

/**
 * Keyboard-aware noisy-channel edit cost from typed word -> candidate dictionary word.
 * Lower cost = more physically plausible typing mistake on US QWERTY.
 *
 * Models:
 * - QWERTY same-row/vertical adjacent sub (0.60), diagonal adjacent sub (0.70),
 *   near sub (1.15), phonetic (1.20), distant (1.75)
 * - Adjacent transposition (0.52)
 * - Extra doubled letter or omitted double letter (0.55)
 * - Fat-finger extra neighbor letter typed (0.72)
 * - Omitted letter (0.88)
 * - Extra non-adjacent letter typed (1.35)
 */
export function keyboardEditCost(typed: string, candidate: string): number {
  if (typed === candidate) return 0;
  const m = typed.length;
  const n = candidate.length;
  if (m === 0) return n * 0.88;
  if (n === 0) return m * 1.35;

  const stride = n + 1;
  const dp = new Float32Array((m + 1) * stride);
  dp[0] = 0;

  // Deleting all typed chars (extra letters typed by user).
  for (let i = 1; i <= m; i++) {
    const ch = typed[i - 1]!;
    const prev = i > 1 ? typed[i - 2]! : "";
    const extraCost =
      prev === ch ? 0.55 : prev && keyDistance(ch, prev) <= ADJACENT_KEY_DIST ? 0.72 : 1.35;
    dp[i * stride] = dp[(i - 1) * stride]! + extraCost;
  }

  // Inserting all candidate chars (omitted by user).
  for (let j = 1; j <= n; j++) {
    const ch = candidate[j - 1]!;
    const prev = j > 1 ? candidate[j - 2]! : "";
    const omitCost = prev === ch ? 0.55 : 0.88;
    dp[j] = dp[j - 1]! + omitCost;
  }

  for (let i = 1; i <= m; i++) {
    const tc = typed[i - 1]!;
    const tPrev = i > 1 ? typed[i - 2]! : "";
    const tNext = i < m ? typed[i]! : "";
    const prevRow = (i - 1) * stride;
    const curRow = i * stride;

    // Cost of user typing an extra character tc that isn't in candidate.
    let extraTypedCost = 1.35;
    if (tc === tPrev || tc === tNext) {
      extraTypedCost = 0.55; // accidental doubled key
    } else if (
      (tPrev !== "" && keyDistance(tc, tPrev) <= ADJACENT_KEY_DIST) ||
      (tNext !== "" && keyDistance(tc, tNext) <= ADJACENT_KEY_DIST)
    ) {
      extraTypedCost = 0.72; // fat-finger hit neighbor key along with intended key
    }

    for (let j = 1; j <= n; j++) {
      const cc = candidate[j - 1]!;
      const cPrev = j > 1 ? candidate[j - 2]! : "";
      const cNext = j < n ? candidate[j]! : "";

      // Substitution / match
      let best = dp[prevRow + j - 1]! + substitutionCost(tc, cc);

      // Extra letter typed by user (delete from typed)
      const delTyped = dp[prevRow + j]! + extraTypedCost;
      if (delTyped < best) best = delTyped;

      // Letter omitted by user (insert candidate letter)
      const omitCost = cc === cPrev || cc === cNext ? 0.55 : 0.88;
      const insCand = dp[curRow + j - 1]! + omitCost;
      if (insCand < best) best = insCand;

      // Adjacent transposition
      if (i > 1 && j > 1 && tc === cPrev && tPrev === cc && tc !== cc) {
        const trans = dp[(i - 2) * stride + j - 2]! + 0.52;
        if (trans < best) best = trans;
      }

      dp[curRow + j] = best;
    }
  }

  return dp[m * stride + n]!;
}
