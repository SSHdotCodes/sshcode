import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SchemaAST from "effect/SchemaAST";
import type * as SchemaIssue from "effect/SchemaIssue";

type Container = Record<PropertyKey, unknown>;
type Path = ReadonlyArray<PropertyKey>;
interface Refusal {
  readonly path: Path;
  /** What would be read there. Absent when the key itself is missing. */
  readonly ast?: SchemaAST.AST;
}

/**
 * Read in place of a word this build does not know, where leaving it out would cost the whole
 * chat or script. A mode that cannot be read is the strictest one: the new one may allow less
 * than the others.
 */
const STAND_INS: Readonly<Record<string, string>> = {
  runtimeMode: "approval-required",
  defaultRuntimeMode: "approval-required",
  interactionMode: "plan",
  status: "idle",
  createdBy: "system",
  creationSource: "server",
  // A script. Left out, it would be gone for good once its list is edited here.
  icon: "play",
};

/** A chat whose sharing cannot be read is left out: without these it would look unshared. */
const SHARING_KEYS: ReadonlySet<PropertyKey> = new Set(["threadLink", "threadLinks"]);

/** Stream items about one thing. Without a snapshot the caller would wait forever, so it fails. */
const ITEMS_TO_LEAVE_OUT: ReadonlySet<unknown> = new Set([
  "event",
  "thread.updated",
  "thread.removed",
  "project.updated",
]);

/** Each round reads the whole value again and gets one level further out at most every second. */
const MAX_ROUNDS = 24;

const isContainer = (value: unknown): value is Container =>
  typeof value === "object" && value !== null;

const knownWords = (ast: SchemaAST.AST): ReadonlyArray<unknown> =>
  ast._tag === "Literal"
    ? [ast.literal]
    : ast._tag === "Union"
      ? ast.types.flatMap(knownWords)
      : [];

/** A word where this build knows others, or a tagged object of a kind it does not know. */
function isUnknownWord(ast: SchemaAST.AST, value: unknown): boolean {
  if (!isContainer(value)) {
    const known = knownWords(ast);
    return !known.includes(value) && known.some((word) => typeof word === typeof value);
  }
  if (ast._tag !== "Union" || Array.isArray(value)) return false;
  return ast.types.some(
    (type) =>
      type._tag === "Objects" &&
      type.propertySignatures.some(
        ({ name, type: tag }) => tag._tag === "Literal" && isUnknownWord(tag, value[name]),
      ),
  );
}

/** Every place an issue is about, or undefined when more is wrong than a word or a missing key. */
function refusals(issue: SchemaIssue.Issue, path: Path = []): ReadonlyArray<Refusal> | undefined {
  switch (issue._tag) {
    case "Pointer":
      return refusals(issue.issue, [...path, ...issue.path]);
    case "Encoding":
      return refusals(issue.issue, path);
    case "Composite": {
      const found: Array<Refusal> = [];
      for (const part of issue.issues) {
        const inside = refusals(part, path);
        if (inside === undefined) return undefined;
        found.push(...inside);
      }
      return found;
    }
    case "AnyOf": {
      const inside = issue.issues.map((part) => refusals(part, path));
      // Lists of words can stand inside each other: the value is in none of them.
      if (inside.every((part) => part?.every((at) => at.path === path)))
        return [{ path, ast: issue.ast }];
      // Of several shapes without a tag, the one that comes closest was meant.
      return inside.reduce((best, part) =>
        best === undefined || (part !== undefined && part.length < best.length) ? part : best,
      );
    }
    case "InvalidType":
      return [{ path, ast: issue.ast }];
    case "MissingKey":
      return [{ path }];
    default:
      return undefined;
  }
}

/**
 * Reads what a newer server sent although it holds words this build does not know, such as a new
 * choice of a setting or a new state of a run. Only the smallest part that can go without the
 * word is left out. Anything else that is wrong still fails, with the first error.
 */
export function readPastUnknownWords<S extends Schema.Top>(
  schema: S,
  read: (
    raw: unknown,
    options?: SchemaAST.ParseOptions,
  ) => Effect.Effect<S["Type"], Schema.SchemaError, S["DecodingServices"]>,
): typeof read {
  let readAll:
    | ((raw: unknown) => Effect.Effect<S["Type"], Schema.SchemaError, S["DecodingServices"]>)
    | undefined;
  const again = Effect.fnUntraced(function* (raw: unknown, first: Schema.SchemaError) {
    readAll ??= Schema.decodeUnknownEffect(Schema.toCodecJson(schema), { errors: "all" });
    const root: Container = { value: raw };
    const copied = new Set<unknown>();
    /** What stands where a word was: nothing at first, then null for a key that must be there. */
    const emptied = new Map<Container, Map<PropertyKey, "missing" | "null">>();
    const leftOut = new Set<string>();

    /** What holds the end of the path, copied once so the caller's value stays as it came. */
    const holderOf = (path: Path): Container | undefined => {
      let holder = root;
      for (const key of ["value", ...path].slice(0, -1)) {
        const child = holder[key];
        if (!isContainer(child) || key === "__proto__") return undefined;
        const own = copied.has(child)
          ? child
          : ((Array.isArray(child) ? [...child] : { ...child }) as Container);
        copied.add(own);
        holder[key] = own;
        holder = own;
      }
      return holder;
    };

    for (let round = 0; round < MAX_ROUNDS; round += 1) {
      const result = yield* Effect.result(readAll(root.value));
      if (result._tag === "Success") {
        yield* Effect.logDebug("Left out what this version cannot read from a newer server.", {
          places: [...leftOut].slice(0, 10),
        });
        return result.success;
      }
      const found = refusals(result.failure.issue);
      if (found === undefined) return yield* first;
      // Entries go at the end of the round, so the other paths still point at the right ones.
      const entries = new Map<Array<unknown>, Set<number>>();
      const leaveOut = (path: Path): boolean => {
        const holder = holderOf(path);
        const key = path.at(-1);
        if (holder === undefined || key === undefined) return false;
        if (Array.isArray(holder)) {
          const entry: unknown = holder[key as number];
          if (path.length === 1 && !(isContainer(entry) && ITEMS_TO_LEAVE_OUT.has(entry.kind)))
            return false;
          entries.set(holder, (entries.get(holder) ?? new Set()).add(Number(key)));
          return true;
        }
        const states = emptied.get(holder) ?? new Map<PropertyKey, "missing" | "null">();
        emptied.set(holder, states);
        const state = states.get(key);
        if (state === "null") return leaveOut(path.slice(0, -1));
        if (state === "missing") holder[key] = null;
        else delete holder[key];
        states.set(key, state === "missing" ? "null" : "missing");
        return true;
      };
      let changed = false;
      for (const { path, ast } of found) {
        const holder = holderOf(path);
        const key = path.at(-1);
        if (key === undefined) return yield* first;
        // What held it went with another word of this round.
        if (holder === undefined) continue;
        changed = true;
        if (emptied.get(holder)?.has(key) !== true) {
          if (ast === undefined || !isUnknownWord(ast, holder[key])) return yield* first;
          leftOut.add(path.map(String).join("."));
          const standIn = STAND_INS[String(key)];
          if (standIn !== undefined && knownWords(ast).includes(standIn)) {
            holder[key] = standIn;
            continue;
          }
          const shared = path.findIndex((part) => SHARING_KEYS.has(part));
          if (!leaveOut(shared === -1 ? path : path.slice(0, shared))) return yield* first;
        } else if (!leaveOut(path)) return yield* first;
      }
      if (!changed) return yield* first;
      for (const [list, gone] of entries) {
        const kept = list.filter((_, index) => !gone.has(index));
        list.splice(0, list.length, ...kept);
        // A chunk of a stream may be left with nothing to tell.
        if (list === root.value && kept.length === 0) return [] as S["Type"];
      }
    }
    return yield* first;
  });
  return (raw, options) =>
    read(raw, options).pipe(Effect.catch((error: Schema.SchemaError) => again(raw, error)));
}
