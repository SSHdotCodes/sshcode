// @effect-diagnostics nodeBuiltinImport:off -- Check the complete parsed document after a minimal edit.
import * as NodeUtil from "node:util";
import { applyEdits, modify } from "jsonc-parser";
import { parse } from "smol-toml";

export type NativeDriver = "claudeAgent" | "codex" | "grok";
export type NativePreferences = {
  model?: string;
  effort?: string;
  compact?: number;
  context?: number;
  automatic?: boolean;
  plugins?: Record<string, boolean>;
  skills?: Record<string, boolean>;
};
export function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
const validOption = (s: unknown): s is string =>
  typeof s === "string" &&
  /^[\w][\w.:/+@-]{0,125}$/.test(s) &&
  !["prototype", "constructor", "__proto__"].includes(s);
export const validModel = (v: unknown): v is string =>
  typeof v === "string" && /^(?:[a-z0-9][-a-z0-9_.]{0,95})(?:\[1m\])?$/i.test(v);
const validEffort = (s: unknown): s is string =>
  typeof s === "string" &&
  /^(none|minimal|low|medium|high|xhigh|max|auto|default|extra_high|very_high)$/.test(s);
const limit = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= 100_000_000;
// Each machine installs its own native runtime. Carry only enable switches
// for portable components, never a desktop tool, native path or cached files.
const portablePrimary =
  /^(documents|spreadsheets|presentations|pdf|template-creator)@openai-primary-runtime$/;
export function pairedPlugin(name: string) {
  const primary = portablePrimary.exec(name);
  if (primary) return primary[1] + "@sshcode-portable";
  if (name === "visualize@openai-bundled") return "visualize@sshcode-portable";
  if (
    /@openai-(?:bundled|primary-runtime)$/.test(name) ||
    /^build-(?:ios|macos)-apps@openai-curated$/.test(name)
  )
    return;
  return name;
}
function switches(value: unknown, plugins = false) {
  const result: Record<string, boolean> = {};
  for (const [key, flag] of Object.entries(object(value))) {
    const mapped = plugins ? pairedPlugin(key) : key;
    if (mapped && validOption(mapped) && typeof flag === "boolean") result[mapped] = flag;
  }
  return result;
}
/** Both directions go through a fresh projection. No config fragments, plugin
 * options, paths, env, credentials, history or launcher commands go on the wire. */
export function allowedPreferences(input: unknown): NativePreferences {
  const p = object(input);
  return {
    ...(validModel(p.model) ? { model: p.model } : {}),
    ...(validEffort(p.effort) ? { effort: p.effort } : {}),
    ...(limit(p.compact) ? { compact: p.compact } : {}),
    ...(limit(p.context) ? { context: p.context } : {}),
    ...(typeof p.automatic === "boolean" ? { automatic: p.automatic } : {}),
    ...(p.plugins ? { plugins: switches(p.plugins, true) } : {}),
    ...(p.skills ? { skills: switches(p.skills) } : {}),
  };
}
function read(driver: NativeDriver, raw: string) {
  const doc: unknown = driver === "claudeAgent" ? JSON.parse(raw || "{}") : parse(raw);
  if (doc === null || Array.isArray(doc) || typeof doc !== "object")
    throw new Error("Invalid harness settings");
  return object(doc);
}
function skillRows(doc: Record<string, unknown>) {
  const rows = object(doc.skills).config;
  return Array.isArray(rows) ? rows.map(object) : [];
}
export function nativePreferences(driver: NativeDriver, raw: string): NativePreferences {
  const doc = read(driver, raw);
  if (driver === "claudeAgent")
    return allowedPreferences({
      model: doc.model,
      effort: doc.effortLevel,
      compact: doc.autoCompactWindow,
      automatic: doc.autoCompactEnabled,
      plugins: doc.enabledPlugins ?? {},
    });
  const plugins = Object.fromEntries(
    Object.entries(object(doc.plugins)).map(([id, v]) => [id, object(v).enabled]),
  );
  if (driver === "grok") {
    const m = object(doc.models);
    return allowedPreferences({
      model: m.default,
      effort: m.default_reasoning_effort,
      compact: m.auto_compact_token_limit,
      plugins,
    });
  }
  const skills = Object.fromEntries(
    skillRows(doc).flatMap((r) => (validOption(r.name) ? [[r.name, r.enabled]] : [])),
  );
  return allowedPreferences({
    model: doc.model,
    effort: doc.model_reasoning_effort,
    compact: doc.model_auto_compact_token_limit,
    context: doc.model_context_window,
    plugins,
    skills,
  });
}

type Scalar = string | boolean | number;
// Only a scalar line is editable. Never reserialize an entire TOML file (it
// may have comments, credentials, project trust or a multiline string).
function tomlEdit(
  raw: string,
  section: readonly string[],
  key: string,
  value: Scalar | undefined,
  skillIndex?: number,
) {
  const nl = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.split(nl);
  const header = (line: string) => /^\s*\[/.test(line);
  let start = 0;
  const pair = key + " = " + JSON.stringify(value);
  if (section.length) {
    let idx = -1;
    if (skillIndex !== undefined) {
      let index = -1;
      idx = lines.findIndex(
        (s) =>
          /^\s*\[\[\s*skills\s*\.\s*config\s*\]\]\s*(?:#.*)?$/.test(s) && ++index === skillIndex,
      );
    } else {
      idx = lines.findIndex((s) => {
        const h =
          /^\s*\[\s*([a-z_]+)(?:\s*\.\s*(?:"([\w@.+:/-]+)"|'([\w@.+:/-]+)'|([\w-]+)))?\s*\]\s*(?:#.*)?$/i.exec(
            s,
          );
        return !!h && h[1] === section[0] && (h[2] ?? h[3] ?? h[4]) === section[1];
      });
    }
    if (idx < 0) {
      if (value === undefined || skillIndex !== undefined)
        throw new Error("Unsupported table layout");
      return (
        raw +
        nl +
        "[" +
        section[0] +
        (section[1] ? "." + JSON.stringify(section[1]) : "") +
        "]" +
        nl +
        pair +
        nl
      );
    }
    start = idx + 1;
  }
  for (let i = start; i < lines.length && !header(lines[i]!); i++) {
    const m =
      /^(\s*["']?(\w+)["']?\s*=\s*)(?:"[^"\\]*"|'[^']*'|[A-Za-z0-9._+-]+)(\s*(?:#.*)?)$/.exec(
        lines[i]!,
      );
    if (m?.[2] !== key) continue;
    if (value === undefined) {
      if (m[3]?.trim()) lines[i] = m[3].trimStart();
      else lines.splice(i, 1);
    } else lines[i] = m[1] + JSON.stringify(value) + m[3];
    return lines.join(nl);
  }
  if (value === undefined) throw new Error("Unsupported setting layout");
  lines.splice(start, 0, pair);
  return lines.join(nl);
}

/** `model` is a standalone model change and never edits the remaining fields.
 * `paired` applies the other computer's profile. Its effort is never written:
 * a native level records no chooser (a CLI picker, an agent, a hand edit), so
 * each computer keeps its own. A cleared compact setting inherits the harness
 * default. `restore` puts back this machine's own snapshot after an update. */
export function mergeNativePreferences(
  driver: NativeDriver,
  raw: string,
  patch: NativePreferences,
  scope: "model" | "paired" | "restore" = "restore",
) {
  const prefs = allowedPreferences(patch);
  const expected = read(driver, raw);
  const json = driver === "claudeAgent";
  let out = raw;
  const set = (section: string[], key: string, next: Scalar | undefined) => {
    let target = expected;
    for (const name of section) {
      if (!Object.hasOwn(target, name)) {
        if (next === undefined) return;
        target[name] = {};
      }
      target = object(target[name]);
    }
    if (target[key] === next) return;
    if (next === undefined) delete target[key];
    else target[key] = next;
    if (json) {
      const doc = out || "{}";
      out = applyEdits(
        doc,
        modify(doc, [...section, key], next, {
          formattingOptions: {
            tabSize: 2,
            insertSpaces: true,
            eol: raw.includes("\r\n") ? "\r\n" : "\n",
          },
        }),
      );
    } else out = tomlEdit(out, section, key, next);
  };
  const section = driver === "grok" ? ["models"] : [];
  if (prefs.model) set(section, driver === "grok" ? "default" : "model", prefs.model);
  if (scope !== "model") {
    if (scope === "restore")
      set(
        section,
        json
          ? "effortLevel"
          : driver === "codex"
            ? "model_reasoning_effort"
            : "default_reasoning_effort",
        prefs.effort,
      );
    set(
      section,
      json
        ? "autoCompactWindow"
        : driver === "codex"
          ? "model_auto_compact_token_limit"
          : "auto_compact_token_limit",
      prefs.compact,
    );
    if (json) set([], "autoCompactEnabled", prefs.automatic);
    if (driver === "codex") set([], "model_context_window", prefs.context);
    for (const [name, enabled] of Object.entries(prefs.plugins ?? {})) {
      if (json) set(["enabledPlugins"], name, enabled);
      else set(["plugins", name], "enabled", enabled);
    }
    if (driver === "codex") {
      for (const [name, enabled] of Object.entries(prefs.skills ?? {})) {
        const rows = skillRows(expected);
        const index = rows.findIndex((r) => r.name === name);
        if (index >= 0) {
          if (rows[index]!.enabled === enabled) continue;
          rows[index]!.enabled = enabled;
          out = tomlEdit(out, ["skills", "config"], "enabled", enabled, index);
        } else {
          const nl = raw.includes("\r\n") ? "\r\n" : "\n";
          expected.skills ??= {};
          const skills = object(expected.skills);
          skills.config ??= [];
          if (!Array.isArray(skills.config)) throw new Error("Unsupported skill layout");
          skills.config.push({ name, enabled });
          out += [
            "",
            "[[skills.config]]",
            "name = " + JSON.stringify(name),
            "enabled = " + String(enabled),
            "",
          ].join(nl);
        }
      }
    }
  }
  if (out !== raw && !NodeUtil.isDeepStrictEqual(read(driver, out), expected))
    throw new Error("Harness settings changed outside selected fields");
  return out;
}

export function splitInstructions(raw: string) {
  return { shared: raw.trimEnd(), machine: "" };
}
export function mergeInstructions(raw: string, source: string) {
  const shared = splitInstructions(source).shared;
  const local = splitInstructions(raw);
  if (shared === local.shared) return raw;
  return shared + (shared ? "\n" : "");
}
