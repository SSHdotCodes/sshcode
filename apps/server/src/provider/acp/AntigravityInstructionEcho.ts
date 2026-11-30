const MATCH_LENGTH = 320;
const PROBE_LENGTH = 16;

type MatchSource = { readonly block: string; readonly offset: number };
type InstructionIndex = ReadonlyMap<string, readonly MatchSource[]>;
const indexes = new Map<string, InstructionIndex>();

function instructionIndex(blocks: readonly string[]) {
  const key = blocks.join("\0");
  const cached = indexes.get(key);
  if (cached !== undefined) return cached;
  const probes = new Map<string, MatchSource[]>();
  for (const block of blocks) {
    let newline = block.indexOf("\n");
    for (let offset = 0; offset + MATCH_LENGTH <= block.length; offset += 1) {
      if (newline <= offset) newline = block.indexOf("\n", offset + 1);
      // A matching run must cross a line boundary, even when one rule takes
      // more than 320 characters. Single-line quotations stay visible.
      if (newline < 0) break;
      if (newline >= offset + MATCH_LENGTH - 1) continue;
      const probe = block.slice(offset, offset + PROBE_LENGTH);
      const sources = probes.get(probe);
      if (sources === undefined) probes.set(probe, [{ block, offset }]);
      else sources.push({ block, offset });
    }
  }
  // Instruction text changes rarely; keep the latest few indexes.
  if (indexes.size >= 8) indexes.delete(indexes.keys().next().value!);
  indexes.set(key, probes);
  return probes;
}

/**
 * Finds a verbatim run starting at any character, including mid-rule. Text is
 * held back only once 16 characters in a row match the instructions.
 */
export class AntigravityInstructionEcho {
  private pending = "";
  private offset = 0;
  // `pending` starts with 16 or more matching characters, not only a short tail.
  private held = false;
  private readonly index: ReturnType<typeof instructionIndex>;

  constructor(blocks: readonly string[]) {
    this.index = instructionIndex(blocks);
  }

  get safeLength() {
    return this.held ? this.offset : Infinity;
  }

  /** A short tail stays for matching; a match starting in it may begin before `safeLength`. */
  append(chunk: string, eligible: (offset: number) => boolean) {
    if (this.index.size === 0) return undefined;
    const buffer = this.pending + chunk;
    let start = 0;
    this.held = false;
    for (; start < buffer.length; start += 1) {
      const probePrefix = buffer.slice(start, start + PROBE_LENGTH);
      if (probePrefix.length < PROBE_LENGTH) break;
      const sources = this.index.get(probePrefix);
      if (sources === undefined) continue;
      const probe = buffer.slice(start, start + MATCH_LENGTH);
      if (!sources.some(({ block, offset }) => block.startsWith(probe, offset))) continue;
      if (probe.length < MATCH_LENGTH) {
        this.held = true;
        break;
      }
      const offset = this.offset + start;
      if (eligible(offset)) return { offset };
    }
    this.offset += start;
    this.pending = buffer.slice(start);
    return undefined;
  }

  /** Stops holding a partial match, as if it had not matched. */
  finish() {
    this.offset += this.pending.length;
    this.pending = "";
    this.held = false;
  }
}
