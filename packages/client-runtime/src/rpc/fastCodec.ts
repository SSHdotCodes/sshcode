import {
  OrchestrationV2ArchivedShellSnapshot,
  OrchestrationV2ArchivedShellStreamItem,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ShellStreamItem,
  OrchestrationV2ThreadBoundedSnapshot,
  OrchestrationV2ThreadFamily,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadLaunchResult,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadStreamItem,
  ServerConfig,
  ServerSettings,
  TrimmedNonEmptyString,
  TrimmedString,
  UsageSummary,
  type OrchestrationV2ShellSnapshot as ShellSnapshotType,
} from "@t3tools/contracts";
import { ServerConfigStreamWireEvent } from "@t3tools/contracts/serverConfigWire";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { identity } from "effect/Function";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import type * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaParser from "effect/SchemaParser";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { readPastUnknownWords } from "./unknownWords.ts";

/** Returned by a compiled fast decoder when input is rejected and must fall back to Schema. */
export const FAST_DECODE_FAILED = Symbol("fastCodec.failed");
const FAIL = FAST_DECODE_FAILED;
const MISSING = Symbol("fastCodec.missing");

type Dec = (input: unknown) => unknown;
type Check = (value: unknown) => boolean;
type Compile = (ast: SchemaAST.AST) => Dec | null;
type AnyCodec<S extends Schema.Top> = Schema.Codec<
  S["Type"],
  unknown,
  S["DecodingServices"],
  S["EncodingServices"]
>;

const OPTS: SchemaAST.ParseOptions = {};
const SAME_EXIT = SchemaAST.isDeclaration(Schema.Json.ast)
  ? Schema.Json.ast.run([])(null, Schema.Json.ast, OPTS)
  : undefined;
const UTC_TX = Schema.toCodecJson(Schema.DateTimeUtc).ast.encoding?.[0]?.transformation;
const TRIM_TX = TrimmedString.ast.encoding?.[0]?.transformation;
const TRIM_NON_BLANK = TrimmedNonEmptyString.ast.checks?.[0];
const utcCache = new Map<string, DateTime.Utc>();

const PRIMS: Partial<Record<SchemaAST.AST["_tag"], Dec>> = {
  String: (v) => (v === MISSING ? MISSING : typeof v === "string" ? v : FAIL),
  Number: (v) => (v === MISSING ? MISSING : typeof v === "number" ? v : FAIL),
  Boolean: (v) => (v === MISSING ? MISSING : typeof v === "boolean" ? v : FAIL),
  Null: (v) => (v === MISSING ? MISSING : v === null ? null : FAIL),
  Undefined: (v) => (v === MISSING ? MISSING : v === undefined ? undefined : FAIL),
  Unknown: (v) => v,
};

function runSync(e: unknown): unknown {
  const ex = Exit.isExit(e)
    ? e
    : Effect.runSyncExit(e as Effect.Effect<unknown, SchemaIssue.Issue>);
  return Exit.isSuccess(ex) ? ex.value : FAIL;
}
const toOpt = (v: unknown) => (v === MISSING ? Option.none() : Option.some(v));
const fromOpt = (o: Option.Option<unknown>) => (Option.isSome(o) ? o.value : MISSING);
const isObj = (v: unknown): v is Record<PropertyKey, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isPlain = (t: SchemaAST.AST, tag: SchemaAST.AST["_tag"]) =>
  t._tag === tag && !t.encoding && !t.checks;
const withCheck = (dec: Dec, check: Check | undefined): Dec =>
  !check
    ? dec
    : (v) => {
        const o = dec(v);
        return o === FAIL || o === MISSING || check(o) ? o : FAIL;
      };

const decodeUtc: Dec = (v) => {
  if (v === MISSING) return MISSING;
  if (typeof v !== "string") return FAIL;
  const hit = utcCache.get(v);
  if (hit !== undefined) return hit;
  let utc: DateTime.Utc;
  if (v.length >= 10 && v.charCodeAt(v.length - 1) === 90) {
    const ms = Date.parse(v);
    if (Number.isNaN(ms)) return FAIL;
    utc = DateTime.makeUnsafe(ms);
  } else {
    const parsed = DateTime.make(v);
    if (Option.isNone(parsed)) return FAIL;
    utc = DateTime.toUtc(parsed.value);
  }
  if (utcCache.size >= 512) utcCache.clear();
  utcCache.set(v, utc);
  return utc;
};

const makeTrim =
  (nonEmpty: boolean): Dec =>
  (v) => {
    if (v === MISSING) return MISSING;
    if (typeof v !== "string") return FAIL;
    const n = v.length;
    if (n === 0) return nonEmpty ? FAIL : v;
    const a = v.charCodeAt(0);
    const b = v.charCodeAt(n - 1);
    if (a > 0x20 && a < 0x7f && b > 0x20 && b < 0x7f) return v;
    const t = v.trim();
    return nonEmpty && t.length === 0 ? FAIL : t.length === n ? v : t;
  };
const decodeTrim = makeTrim(false);
const decodeTrimNonEmpty = makeTrim(true);

/** Effect's own number checks, by the name they carry. Run by Effect, each one makes an outcome for every number. */
function numberCheck(check: SchemaAST.Filter<unknown>): Check | undefined {
  const { id, payload } = (check.annotations?.representation ?? {}) as {
    readonly id?: string;
    readonly payload?: { readonly minimum?: unknown } | null;
  };
  if (id === "effect/schema/isFinite") return Number.isFinite;
  if (id === "effect/schema/isInt") return Number.isSafeInteger;
  const minimum = payload?.minimum;
  return id === "effect/schema/isGreaterThanOrEqualTo" && typeof minimum === "number"
    ? (v) => (v as number) >= minimum
    : undefined;
}

function compileCheck(checks: SchemaAST.Checks | undefined, ast: SchemaAST.AST): Check | undefined {
  if (!checks) return undefined;
  const fns: Check[] = [];
  const add = (c: SchemaAST.Check<unknown>): void => {
    if (c._tag === "FilterGroup") return void c.checks.forEach(add);
    if (c === TRIM_NON_BLANK) {
      fns.push(
        (v) =>
          typeof v === "string" &&
          v.length > 0 &&
          ((v.charCodeAt(0) > 0x20 && v.charCodeAt(0) < 0x7f) || v.trim().length > 0),
      );
    } else fns.push(numberCheck(c) ?? ((v) => c.run(v, ast, OPTS) === undefined));
  };
  for (const c of checks) add(c);
  if (fns.length < 2) return fns[0];
  return (v) => {
    for (let i = 0; i < fns.length; i++) if (!fns[i]!(v)) return false;
    return true;
  };
}

function unwrapEnc(ast: SchemaAST.AST, seen = new Set<SchemaAST.AST>()): SchemaAST.AST | null {
  for (let cur = ast; !seen.has(cur);) {
    seen.add(cur);
    if (cur.encoding) {
      if (
        cur.encoding.some(
          (l) =>
            l.transformation._tag === "Middleware" &&
            l.transformation.decode !== (identity as unknown),
        )
      )
        return null;
      cur = cur.encoding[cur.encoding.length - 1]!.to;
    } else if (cur._tag === "Suspend") cur = cur.thunk();
    else return cur;
  }
  return null;
}

function cannotAccept(ast: SchemaAST.AST, val: null | undefined): boolean {
  const enc = unwrapEnc(ast);
  if (!enc || enc._tag === "Unknown" || enc._tag === "Declaration") return false;
  if (enc._tag === "Null") return val !== null;
  if (enc._tag === "Undefined") return val !== undefined;
  return enc._tag === "Union" ? enc.types.every((t) => cannotAccept(t, val)) : true;
}

function mayAcceptMissing(ast: SchemaAST.AST, seen = new Set<SchemaAST.AST>()): boolean {
  if (seen.has(ast)) return false;
  seen.add(ast);
  if (ast.encoding) {
    return ast.encoding.some((l) => {
      const t = l.transformation;
      return (
        t._tag === "Middleware" ||
        t.decode._tag === "TransformOptional" ||
        t.decode._tag === "TransformOptionalEffect" ||
        mayAcceptMissing(l.to, seen)
      );
    });
  }
  return ast._tag === "Suspend"
    ? mayAcceptMissing(ast.thunk(), seen)
    : ast._tag === "Union" && ast.types.some((t) => mayAcceptMissing(t, seen));
}

function compileStep(link: SchemaAST.Link): (val: unknown, raw: unknown) => unknown {
  const t = link.transformation;
  if (t._tag === "Middleware") {
    if (t.decode === (identity as unknown)) return (v) => v;
    let fb:
      | ((
          input: unknown,
          options?: SchemaAST.ParseOptions,
        ) => Effect.Effect<unknown, SchemaIssue.Issue>)
      | undefined;
    const decodeMiddleware = t.decode as (
      input: Effect.Effect<Option.Option<unknown>, SchemaIssue.Issue>,
      options: SchemaAST.ParseOptions,
    ) => unknown;
    return (v, raw) => {
      const eff: Effect.Effect<Option.Option<unknown>, SchemaIssue.Issue> = v === FAIL
        ? Effect.map(
            (fb ??= SchemaParser.decodeUnknownEffect(
              Schema.make(link.to) as Schema.Codec<unknown>,
            ))(raw, OPTS),
            Option.some,
          )
        : Exit.succeed(toOpt(v));
      const res = runSync(decodeMiddleware(eff, OPTS));
      return res === FAIL ? FAIL : fromOpt(res as Option.Option<unknown>);
    };
  }
  const g = t.decode;
  if (g._tag === "Passthrough") return (v) => v;
  if (g._tag === "Transform") return (v) => (v === FAIL || v === MISSING ? v : g.transform(v));
  if (g._tag === "TransformOptional") {
    return (v) => (v === FAIL ? FAIL : fromOpt(g.transform(toOpt(v))));
  }
  if (g._tag === "TransformEffect") {
    const transform = g.transform as (v: unknown, o: SchemaAST.ParseOptions) => unknown;
    return (v) => (v === FAIL || v === MISSING ? v : runSync(transform(v, OPTS)));
  }
  const transformOpt = g.transform as (
    v: Option.Option<unknown>,
    o: SchemaAST.ParseOptions,
  ) => unknown;
  return (v) => {
    if (v === FAIL) return FAIL;
    const res = runSync(transformOpt(toOpt(v), OPTS));
    return res === FAIL ? FAIL : fromOpt(res as Option.Option<unknown>);
  };
}

function compileArrays(ast: SchemaAST.Arrays, compile: Compile): Dec | null {
  if (ast.rest.length > 1) return null;
  const els = ast.elements.map((e) => ({ d: compile(e), opt: SchemaAST.isOptional(e) }));
  const rest = ast.rest[0]
    ? { d: compile(ast.rest[0]), opt: SchemaAST.isOptional(ast.rest[0]) }
    : null;
  if (els.some((e) => !e.d) || (rest && !rest.d)) return null;
  const elLen = els.length;
  return (v) => {
    if (v === MISSING) return MISSING;
    if (!Array.isArray(v) || (!rest && v.length > elLen)) return FAIL;
    const end = rest ? Math.max(v.length, elLen) : elLen;
    const out: unknown[] = [];
    out.length = v.length;
    for (let i = 0; i < end; i++) {
      const slot = i < elLen ? els[i]! : rest!;
      const r = slot.d!(i < v.length ? v[i] : MISSING);
      if (r === FAIL) return FAIL;
      if (r !== MISSING) out[i] = r;
      else if (!slot.opt) return FAIL;
    }
    return out;
  };
}

function compileObjects(ast: SchemaAST.Objects, compile: Compile): Dec | null {
  if (ast.propertySignatures.length === 0 && ast.indexSignatures.length === 0) {
    return (v) => (v === MISSING ? MISSING : v != null ? v : FAIL);
  }
  const props = ast.propertySignatures.map((ps) => ({
    k: ps.name,
    opt: SchemaAST.isOptional(ps.type),
    miss: mayAcceptMissing(ps.type),
    d: ps.name === "__proto__" ? null : compile(ps.type),
  }));
  if (props.some((p) => !p.d)) return null;
  const indexes: Array<{ dk: Dec | undefined; dv: Dec; opt: boolean }> = [];
  for (const is of ast.indexSignatures) {
    const enc = is.parameter._tag === "String" ? SchemaAST.toEncoded(is.parameter) : undefined;
    if (enc?._tag !== "String" || enc.checks) return null;
    const dk = is.parameter.checks || is.parameter.encoding ? compile(is.parameter) : undefined;
    const dv = compile(is.type);
    if (dk === null || dv === null) return null;
    indexes.push({ dk, dv, opt: SchemaAST.isOptional(is.type) });
  }
  const expected =
    indexes.length > 0 && props.length > 0
      ? new Set<PropertyKey>(props.map((p) => (typeof p.k === "number" ? String(p.k) : p.k)))
      : undefined;
  return (v) => {
    if (v === MISSING) return MISSING;
    if (!isObj(v)) return FAIL;
    const out: Record<PropertyKey, unknown> = {};
    for (let i = 0; i < props.length; i++) {
      const p = props[i]!;
      const has = p.k in v;
      if (!has && !p.miss) {
        if (p.opt) continue;
        return FAIL;
      }
      const r = p.d!(has ? v[p.k] : MISSING);
      if (r === FAIL) return FAIL;
      if (r !== MISSING) out[p.k] = r;
      else if (!p.opt) return FAIL;
    }
    for (const idx of indexes) {
      for (const rk of Object.keys(v)) {
        const dk = idx.dk ? idx.dk(rk) : rk;
        if (dk === FAIL || dk === "__proto__") return FAIL;
        const dv = idx.dv(v[rk]);
        if (dv === FAIL) return FAIL;
        if (dk === MISSING || dv === MISSING) {
          if (dv === MISSING && !idx.opt) return FAIL;
          continue;
        }
        if (!expected?.has(rk) && !expected?.has(dk as PropertyKey)) out[dk as PropertyKey] = dv;
      }
    }
    return out;
  };
}

function tryList(list: ReadonlyArray<Dec>, v: unknown): unknown {
  for (let i = 0; i < list.length; i++) {
    const r = list[i]!(v);
    if (r !== FAIL) return r;
  }
  return FAIL;
}

function compileUnion(ast: SchemaAST.Union, compile: Compile): Dec | null {
  if ((ast as { readonly options?: { readonly mode?: string } }).options?.mode === "oneOf") {
    return null;
  }
  const members = ast.types.map(compile);
  if (members.some((m) => !m)) return null;
  const miss = mayAcceptMissing(ast);
  let fastNull = false;
  let fastUndef = false;
  const remT: SchemaAST.AST[] = [];
  const remF: Dec[] = [];
  for (let i = 0; i < ast.types.length; i++) {
    const t = ast.types[i]!;
    if (!fastNull && isPlain(t, "Null") && remT.every((p) => cannotAccept(p, null)))
      fastNull = true;
    else if (!fastUndef && isPlain(t, "Undefined") && remT.every((p) => cannotAccept(p, undefined)))
      fastUndef = true;
    else {
      remT.push(t);
      remF.push(members[i]!);
    }
  }
  let body: Dec;
  if (remF.length === 1) body = remF[0]!;
  else if (remT.length >= 2 && remT.every((t) => isPlain(t, "Literal"))) {
    const set = new Set<unknown>(remT.map((t) => (t as SchemaAST.Literal).literal));
    body = (v) => (set.has(v) ? v : FAIL);
  } else {
    const counts = new Map<PropertyKey, number>();
    const sMaps = remT.map((t) => {
      const m = new Map<PropertyKey, unknown>();
      const enc = unwrapEnc(t);
      if (enc?._tag === "Objects") {
        for (const ps of enc.propertySignatures) {
          const val = SchemaAST.isOptional(ps.type) ? null : unwrapEnc(ps.type);
          if (val?._tag === "Literal") {
            m.set(ps.name, val.literal);
            counts.set(ps.name, (counts.get(ps.name) ?? 0) + 1);
          }
        }
      }
      return m;
    });
    let tagKey: PropertyKey | undefined;
    let best = 1;
    for (const [k, c] of counts)
      if (c > best) {
        best = c;
        tagKey = k;
      }
    if (tagKey !== undefined) {
      const k = tagKey;
      const byTag = new Map<unknown, Dec[]>();
      for (const m of sMaps)
        if (m.has(k) && !byTag.has(m.get(k))) {
          const val = m.get(k);
          byTag.set(
            val,
            remF.filter((_, i) => !sMaps[i]!.has(k) || sMaps[i]!.get(k) === val),
          );
        }
      const unmatched = remF.filter((_, i) => !sMaps[i]!.has(k));
      body = (v) =>
        tryList(isObj(v) ? ((k in v ? byTag.get(v[k]) : undefined) ?? unmatched) : remF, v);
    } else body = (v) => tryList(remF, v);
  }
  return (v) => {
    if (v === MISSING) return miss ? body(v) : MISSING;
    if (fastNull && v === null) return null;
    if (fastUndef && v === undefined) return undefined;
    return body(v);
  };
}

const decoderCache = new WeakMap<SchemaAST.AST, Dec | null>();

function compileAstRoot(root: SchemaAST.AST, encoding = false): Dec | null {
  // A flipped schema may share nodes with its decoder. Don't publish the
  // encoder's extra fallbacks to other callers.
  const astCache = encoding ? new WeakMap<SchemaAST.AST, Dec | null>() : decoderCache;
  const cached = astCache.get(root);
  if (cached !== undefined) return cached;
  const local = new Map<SchemaAST.AST, Dec>();
  const boxes: Array<{ fn: Dec | undefined }> = [];

  const compileNode: Compile = (ast) => {
    const prev = astCache.get(ast) ?? local.get(ast);
    if (prev !== undefined) return prev;
    const encodingChecks = (ast as { readonly encodingChecks?: SchemaAST.Checks }).encodingChecks;
    if (encodingChecks || (encoding && ast._tag === "Objects" && ast.indexSignatures.length)) {
      // Encoding checks run before conversion. Dynamic keys can have their own
      // checks too. Use the schema itself for these fields of a flipped codec.
      if (!encoding || mayAcceptMissing(ast)) return null;
      const parse = SchemaParser.decodeUnknownEffect(Schema.make(ast) as Schema.Codec<unknown>);
      return (v) => (v === MISSING ? MISSING : runSync(parse(v, OPTS)));
    }
    const links = ast.encoding;
    if (links?.length === 1 && isPlain(links[0]!.to, "String")) {
      const tx = links[0]!.transformation;
      const check = compileCheck(ast.checks, ast);
      let flat: Dec | undefined;
      if (tx === UTC_TX && ast._tag === "Declaration") flat = withCheck(decodeUtc, check);
      else if (tx === TRIM_TX && ast._tag === "String") {
        flat =
          ast.checks?.length === 1 && ast.checks[0] === TRIM_NON_BLANK
            ? decodeTrimNonEmpty
            : withCheck(decodeTrim, check);
      }
      if (flat) {
        local.set(ast, flat);
        return flat;
      }
    }

    let base: Dec | null = PRIMS[ast._tag] ?? null;
    if (!base) {
      if (ast._tag === "Literal") {
        const lit = ast.literal;
        base = (v) => (v === MISSING ? MISSING : v === lit ? v : FAIL);
      } else if (ast._tag === "Declaration" && ast.typeParameters.length === 0) {
        const run = ast.run([]);
        base = (v) => {
          if (v === MISSING) return MISSING;
          const res = run(v, ast, OPTS);
          return Exit.isExit(res) && Exit.isSuccess(res)
            ? res === SAME_EXIT
              ? v
              : res.value
            : FAIL;
        };
      } else if (ast._tag === "Suspend") {
        const box: { fn: Dec | undefined } = { fn: undefined };
        base = (v) => box.fn!(v);
        local.set(ast, base);
        boxes.push(box);
        const target = compileNode(ast.thunk());
        if (!target) return null;
        box.fn = target;
      } else if (ast._tag === "Arrays") base = compileArrays(ast, compileNode);
      else if (ast._tag === "Objects") base = compileObjects(ast, compileNode);
      else if (ast._tag === "Union") base = compileUnion(ast, compileNode);
    }
    if (!base) return null;

    const localDec = withCheck(base, compileCheck(ast.checks, ast));
    if (!links) {
      local.set(ast, localDec);
      return localDec;
    }
    const linkDecs = links.map((l) => compileNode(l.to));
    if (linkDecs.some((d) => !d)) return null;
    const steps = links.map(compileStep);
    const hasMiddleware = links.some((l) => l.transformation._tag === "Middleware");
    const last = links.length - 1;
    const wrapped: Dec = (input) => {
      let cur = input;
      let val = linkDecs[last]!(input);
      for (let i = last; i >= 0; i--) {
        val = steps[i]!(val, cur);
        if (val === FAIL && !hasMiddleware) return FAIL;
        if (i > 0 && val !== FAIL) {
          cur = val;
          val = linkDecs[i - 1]!(val);
        }
      }
      return val === FAIL ? FAIL : localDec(val);
    };
    local.set(ast, wrapped);
    return wrapped;
  };

  const compiled = compileNode(root);
  if (!compiled || boxes.some((b) => !b.fn)) {
    astCache.set(root, null);
    return null;
  }
  for (const [ast, fn] of local) astCache.set(ast, fn);
  astCache.set(root, compiled);
  return compiled;
}

/** Lazily compiles a JSON-encoded Effect Schema into a synchronous decoder (`undefined` if unsupported). */
export function compileFastJsonDecoder<S extends Schema.Top>(
  schema: S,
): ((input: unknown) => S["Type"] | typeof FAST_DECODE_FAILED) | undefined {
  const compiled = compileAstRoot(Schema.toCodecJson(schema).ast);
  return compiled
    ? (compiled as (input: unknown) => S["Type"] | typeof FAST_DECODE_FAILED)
    : undefined;
}

/** Try a batch with the RPC codec in reverse. The caller encodes the whole
 * response normally on failure, keeping the original issue and row number. */
export function makeFastBatchEncoder(codec: Schema.Top) {
  let compiled: Dec | null | undefined;
  return (batch: unknown): unknown => {
    if (compiled === undefined) compiled = compileAstRoot(SchemaAST.flip(codec.ast), true);
    if (!compiled) return undefined;
    const result = compiled(batch);
    return result === FAIL || result === MISSING ? undefined : result;
  };
}

/** Reads JSON with the compiled decoder, and whatever that refuses with the schema itself. */
export function makeFastEffectDecoder<S extends Schema.Top>(schema: S) {
  const canonical = Schema.toCodecJson(schema);
  const fallback = Schema.decodeUnknownEffect(canonical);
  let compiled: Dec | null | undefined;
  return (
    raw: unknown,
    options?: SchemaAST.ParseOptions,
  ): Effect.Effect<S["Type"], Schema.SchemaError, S["DecodingServices"]> => {
    if (compiled === undefined) compiled = compileAstRoot(canonical.ast);
    const custom =
      options !== undefined &&
      options !== OPTS &&
      (options.errors === "all" ||
        options.onExcessProperty !== undefined ||
        options.disableChecks === true);
    if (compiled && !custom) {
      const out = compiled(raw);
      if (out !== FAIL && out !== MISSING) return Effect.succeed(out as S["Type"]);
    }
    return fallback(raw, options);
  };
}

export function makeFastJsonCodec<S extends Schema.Top>(
  schema: S,
  decode = makeFastEffectDecoder(schema),
): AnyCodec<S> {
  return Schema.Unknown.pipe(
    Schema.decodeTo(
      Schema.Unknown,
      SchemaTransformation.transformEffect({
        decode: (raw, opts) =>
          decode(raw, opts).pipe(
            Effect.map((v): unknown => v),
            Effect.mapError((e) => e.issue),
          ),
        encode: (value) => Effect.succeed(value),
      }),
    ),
  ) as unknown as AnyCodec<S>;
}

/** For chats and settings, which a newer server may send with words this build does not know. */
const makeTolerantDecoder = <S extends Schema.Top>(schema: S) =>
  readPastUnknownWords(schema, makeFastEffectDecoder(schema));

export const decodeShellSnapshotFastEffect: (
  raw: unknown,
  options?: SchemaAST.ParseOptions,
) => Effect.Effect<ShellSnapshotType, Schema.SchemaError> = makeTolerantDecoder(
  OrchestrationV2ShellSnapshot,
);

export const decodeThreadBoundedSnapshotFastEffect = makeTolerantDecoder(
  OrchestrationV2ThreadBoundedSnapshot,
);

export const decodeThreadHistoryPageFastEffect = makeTolerantDecoder(
  OrchestrationV2ThreadHistoryPage,
);

const ShellChunk = Schema.NonEmptyArray(OrchestrationV2ShellStreamItem);
const ThreadChunk = Schema.NonEmptyArray(OrchestrationV2ThreadStreamItem);
const fastShellChunkCodec = makeFastJsonCodec(ShellChunk, makeTolerantDecoder(ShellChunk));
const fastThreadChunkCodec = makeFastJsonCodec(ThreadChunk, makeTolerantDecoder(ThreadChunk));

const isNonEmptyArrayOf = (s: Schema.Top, target: Schema.Top): boolean =>
  s.ast._tag === "Arrays" &&
  s.ast.elements.length === 1 &&
  s.ast.rest.length === 1 &&
  s.ast.elements[0] === target.ast &&
  s.ast.rest[0] === target.ast;

/** Answers that can hold thousands of entries: a lead's finished subagents, months of usage. */
const LARGE_ANSWERS = new Set<Schema.Top>([OrchestrationV2ThreadFamily, UsageSummary]);

/** Streams and answers with chats or settings that Effect's own decoder reads. */
const TOLERANT_ITEMS = [ServerConfigStreamWireEvent, OrchestrationV2ArchivedShellStreamItem];
const TOLERANT_ANSWERS = new Set<Schema.Top>([
  ServerConfig,
  ServerSettings,
  OrchestrationV2ThreadFamily,
  OrchestrationV2ArchivedShellSnapshot,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadLaunchResult,
]);

const isAnswer = <S extends Schema.Top>(schema: S): schema is S & { readonly value: Schema.Top } =>
  "value" in schema && "error" in schema && "defect" in schema;

/**
 * The answer to a request, with the `value` of one that worked read by its own schema. As part of
 * an Exit, Effect first checks the raw value strictly, and one entry from a newer server that a
 * `ForwardCompatibleArray` would leave out failed the whole answer.
 */
function answerCodec<S extends Schema.Top>(
  answer: AnyCodec<S>,
  schema: { readonly value: Schema.Top },
): AnyCodec<S> {
  const decode = Schema.decodeUnknownEffect(answer);
  let read:
    | ((
        raw: unknown,
        options?: SchemaAST.ParseOptions,
      ) => Effect.Effect<unknown, Schema.SchemaError>)
    | undefined;
  const value = schema.value as Schema.Codec<unknown>;
  return Schema.Unknown.pipe(
    Schema.decodeTo(
      Schema.Unknown,
      SchemaTransformation.transformEffect({
        decode: (raw, options) => {
          const whole = Effect.suspend(() => decode(raw, options)).pipe(
            Effect.map((value): unknown => value),
            Effect.mapError((error) => error.issue),
          );
          if (!isObj(raw) || raw._tag !== "Success" || !("value" in raw)) return whole;
          if (read === undefined) {
            read = LARGE_ANSWERS.has(value)
              ? makeFastEffectDecoder(value)
              : Schema.decodeUnknownEffect(Schema.toCodecJson(value));
            if (TOLERANT_ANSWERS.has(value)) read = readPastUnknownWords(value, read);
          }
          return read(raw.value, options).pipe(
            Effect.map((read): unknown => Exit.succeed(read)),
            Effect.catch(() => whole),
          );
        },
        encode: (value) => Effect.succeed(value),
      }),
    ),
  ) as unknown as AnyCodec<S>;
}

/** Reads hot shell and thread stream chunks with compiled decoders, and answers by their value. */
export function withFastStreamCodecs(
  baseCodecFor: <S extends Schema.Top>(schema: S) => AnyCodec<S>,
): typeof baseCodecFor {
  return (<S extends Schema.Top>(schema: S) => {
    if (isNonEmptyArrayOf(schema, OrchestrationV2ShellStreamItem)) return fastShellChunkCodec;
    if (isNonEmptyArrayOf(schema, OrchestrationV2ThreadStreamItem)) return fastThreadChunkCodec;
    const codec = baseCodecFor(schema);
    if (TOLERANT_ITEMS.some((item) => isNonEmptyArrayOf(schema, item)))
      return makeFastJsonCodec(
        schema,
        readPastUnknownWords(schema, Schema.decodeUnknownEffect(codec)),
      );
    return isAnswer(schema) ? answerCodec(codec, schema) : codec;
  }) as typeof baseCodecFor;
}
