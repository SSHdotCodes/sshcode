/**
 * Reads tool input the way its author meant it, before the schema decodes it.
 *
 * Models of every vendor call these tools, and some send numbers and booleans
 * as text, a whole object as JSON text, `thread_id` for `threadId`, `prompt` for
 * `task`, or null for an argument they leave out. A value changes only when its
 * schema would reject or drop it as sent and exactly one reading fits; anything
 * else goes to the decoder unchanged, so its error still names what is wrong. An
 * argument no tool knows is reported: dropped in silence, a filter that was never
 * applied reads like one that was.
 */
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import { Tool } from "effect/ai";

type Schema = { readonly [key: string]: unknown };

const nameKey = (value: unknown): string | undefined =>
  typeof value === "string" || typeof value === "number" || typeof value === "boolean"
    ? String(value)
        .toLowerCase()
        .replace(/[\s_-]+/gu, "")
    : undefined;

type Words<A> = Readonly<Record<string, Readonly<Record<string, A>>>>;

const WEEKDAYS = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
const WEEKDAY_NAMES = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
];

/** Words models use for a choice, by argument; the meaning is certain, the spelling is not ours. */
const SYNONYMS: Words<string | number> = {
  "delegate_task.isolation": {
    none: "shared",
    same: "shared",
    inherit: "shared",
    isolated: "worktree",
    gitworktree: "worktree",
  },
  "delegate_task.mode": {
    background: "async",
    parallel: "async",
    sync: "wait",
    blocking: "wait",
  },
  "delegate_task.role": {
    implement: "implementation",
    implementer: "implementation",
    coding: "implementation",
    coder: "implementation",
    fix: "implementation",
    debug: "implementation",
    reviewer: "review",
    audit: "review",
    researcher: "research",
    explore: "research",
    investigate: "research",
    investigation: "research",
    analysis: "research",
    designer: "design",
    testing: "test",
    tester: "test",
    qa: "test",
  },
  "schedule_task.schedule.type": { daily: "fixed_time", weekly: "fixed_time", every: "interval" },
  "schedule_task.schedule.weekdays": {
    ...WEEKDAYS,
    ...Object.fromEntries(WEEKDAY_NAMES.map((name, day) => [name, day])),
  },
};

const A_THREAD = { taskid: "threadId", thread: "threadId", chatid: "threadId", id: "threadId" };
const A_TASK = { threadid: "taskId", task: "taskId", id: "taskId", clientrequestid: "taskId" };
const A_SCHEDULE = { taskid: "scheduledTaskId", id: "scheduledTaskId" };
const A_REQUEST = { taskid: "threadId", id: "requestId" };
const A_PROMPT = { message: "prompt", task: "prompt", text: "prompt" };
const A_PROVIDER = { provider: "providerInstanceId", instanceid: "providerInstanceId" };
const A_DEVICE = { id: "deviceId", udid: "deviceId", serial: "deviceId" };

/**
 * What an argument is called elsewhere: in another tool of ours, in an answer that names it, or in
 * other agents' tools. Keyed by tool, or by tool and the argument that holds the object. The first
 * that fits wins, and ours by its own name always does.
 */
const ARGUMENT_NAMES: Words<string> = {
  delegate_task: {
    prompt: "task",
    instructions: "task",
    message: "task",
    brief: "task",
    name: "title",
    description: "title",
    cwd: "repositoryPath",
    workingdirectory: "repositoryPath",
    attachments: "attachmentPaths",
  },
  "delegate_task.target": A_PROVIDER,
  "create_threads.threads": { ...A_PROMPT, name: "title" },
  "create_threads.threads.target": A_PROVIDER,
  "t3_thread_update.target": A_PROVIDER,
  council: { prompt: "question", task: "question", models: "members" },
  task_status: {
    ...A_TASK,
    waitms: "waitForChangeMs",
    timeoutms: "waitForChangeMs",
    offset: "summaryOffset",
    nextsummaryoffset: "summaryOffset",
    cursor: "team",
    nextcursor: "team",
  },
  // Its own clientRequestId names the cancellation, not the task.
  task_cancel: { threadid: "taskId", task: "taskId", id: "taskId" },
  merge_task: A_TASK,
  t3_thread_read: {
    ...A_THREAD,
    prevposition: "beforePosition",
    before: "beforePosition",
    nextposition: "afterPosition",
    after: "afterPosition",
    nexttextoffset: "textOffset",
    maxchars: "maxCharsPerItem",
    search: "query",
  },
  t3_thread_search: { search: "query", text: "query", q: "query" },
  t3_project_list: { nextcursor: "cursor" },
  t3_thread_list: {
    status: "statuses",
    state: "statuses",
    title: "titleContains",
    nextcursor: "cursor",
  },
  t3_thread_send: {
    ...A_THREAD,
    to: "threadId",
    prompt: "message",
    text: "message",
    content: "message",
    attachments: "attachmentPaths",
  },
  t3_thread_wait: A_THREAD,
  t3_thread_interrupt: A_THREAD,
  t3_thread_update: { ...A_THREAD, queuedrunid: "runId", name: "title", nextcursor: "cursor" },
  t3_pending_request_list: A_THREAD,
  t3_pending_request_read: A_REQUEST,
  t3_pending_request_respond: { ...A_REQUEST, answer: "answers" },
  "ask_user.questions": { text: "question", title: "header", choices: "options" },
  "ask_user.questions.options": { title: "label", text: "label", value: "label" },
  schedule_task: { ...A_SCHEDULE, message: "prompt", task: "prompt" },
  "schedule_task.schedule": { time: "timeOfDay", at: "runAt", days: "weekdays" },
  list_scheduled_tasks: A_SCHEDULE,
  delete_scheduled_task: A_SCHEDULE,
  scheduled_task_runs: { scheduledtaskid: "id", taskid: "id", nextcursor: "before" },
  webhook_preview: { scheduledtaskid: "id", taskid: "id", body: "bodyText" },
  monitor_start: {
    cmd: "command",
    name: "description",
    title: "description",
    pattern: "wakeOn",
    regex: "wakeOn",
  },
  monitor_stop: { id: "monitorId" },
  orchestrator_capabilities: {
    ...A_PROVIDER,
    query: "modelSearch",
    search: "modelSearch",
    model: "modelSearch",
    nextcursor: "cursor",
  },
  usage_limits: A_PROVIDER,
  workflow: { runid: "id", workflowid: "id", prompt: "task" },
  model_preferences: { query: "task" },
  request_secret: { name: "label", title: "label" },
  request_api_key: { key: "name" },
  prepare_api_key: { key: "name", keys: "names" },
  search_x: { q: "query", search: "query" },
  read_x_post: { link: "url", post: "url" },
  debug_log: { session: "sessionId", id: "sessionId", nextcursor: "cursor" },
  device_open: A_DEVICE,
  device_screenshot: A_DEVICE,
  device_close: A_DEVICE,
  qa_sandbox: { cwd: "repositoryPath", sandboxid: "id" },
  preview_act: { ref: "locator" },
  preview_wait_for: { ref: "locator", url: "urlIncludes" },
  preview_set_appearance: { appearance: "colorScheme", theme: "colorScheme", mode: "colorScheme" },
  preview_snapshot: {
    screenshot: "includeImage",
    includescreenshot: "includeImage",
    image: "includeImage",
  },
  preview_evaluate: {
    code: "expression",
    function: "expression",
    javascript: "expression",
    js: "expression",
    script: "expression",
  },
};

/** What a bare word in a list names, where no single field of its entries is required. */
const WORD_MEANS: Readonly<Record<string, string>> = { "council.members": "model" };

/** `{team: true, cursor: 12}` asks for the page at 12: the yes is not the argument, the number is. */
const NUMBER_OVER_YES = new Set(["task_status.team"]);

/** An argument that says, with this value, what others of ours say. `*` is any value, and stays. */
const IMPLIED: Words<Readonly<Record<string, unknown>>> = {
  "delegate_task.worktree": { true: { isolation: "worktree" }, false: { isolation: "shared" } },
  "delegate_task.wait": { true: { mode: "wait" }, false: { mode: "async" } },
  "delegate_task.background": { true: { mode: "async" }, false: { mode: "wait" } },
  "delegate_task.runinbackground": { true: { mode: "async" }, false: { mode: "wait" } },
  "preview_act.action": {
    fill: { action: "type", clear: true },
    doubleclick: { action: "click", clickCount: 2 },
    dblclick: { action: "click", clickCount: 2 },
    rightclick: { action: "click", button: "right" },
  },
  "preview_dialog.action": { accept: { accept: true }, dismiss: { accept: false } },
  "preview_resize.preset": { "*": { mode: "preset" } },
  "preview_resize.width": { "*": { mode: "freeform" } },
};

/** Moments these tools take in UTC. Any other zone, once written out, names the same one. */
const UTC_ARGUMENTS = new Set([
  "schedule_task.schedule.runAt",
  "request_api_key.suggestedExpiresAt",
]);

/** What some agent programs add to every call for their own use. */
const PROGRAM_ARGUMENTS = new Set([
  "toolaction",
  "toolsummary",
  "waitforprevious",
  "waitforprevioustools",
  "waitmsbeforeasync",
  "explanation",
]);

/** Some models fill in every field a tool has, those they don't use with nothing. */
export const isBlank = (value: unknown) =>
  value == null || value === "" || (typeof value === "object" && Object.keys(value).length === 0);

export const isProgramArgument = (name: string) => PROGRAM_ARGUMENTS.has(nameKey(name) ?? "");

const own = <A>(
  table: Readonly<Record<string, A>> | undefined,
  key: string | undefined,
): A | undefined =>
  table !== undefined && key !== undefined && Object.hasOwn(table, key) ? table[key] : undefined;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Predicate.isObject(value) && !Array.isArray(value);

const isJsonText = (schema: Schema) =>
  schema.type === "string" && schema.contentMediaType === "application/json";

/** The ways a value may be written. JSON text is left out: its object form sits beside it. */
const branches = (schema: unknown): ReadonlyArray<Schema> => {
  if (!Predicate.isObject(schema)) return [];
  const node = schema as Schema;
  if (Array.isArray(node.anyOf)) return node.anyOf.flatMap(branches);
  return isJsonText(node) ? [] : [node];
};

const propertiesOf = (schema: Schema): Schema =>
  isRecord(schema.properties) ? schema.properties : {};
const requiredOf = (schema: Schema): ReadonlyArray<string> =>
  Array.isArray(schema.required) ? schema.required : [];
const objectForms = (schema: unknown) =>
  branches(schema).filter((form) => form.type === "object" && isRecord(form.properties));

/** The argument `sent` means in this object, by its own name, spelled another way, or renamed. */
const argumentFor = (form: Schema, path: string, sent: string): string | undefined => {
  const properties = propertiesOf(form);
  if (Object.hasOwn(properties, sent)) return sent;
  const key = nameKey(sent);
  const renamed = own(own(ARGUMENT_NAMES, path), key);
  return (
    Object.keys(properties).find((name) => nameKey(name) === key) ??
    (renamed !== undefined && Object.hasOwn(properties, renamed) ? renamed : undefined)
  );
};

const hasType = (schema: Schema, value: unknown): boolean => {
  if (Array.isArray(schema.enum)) return schema.enum.includes(value);
  switch (schema.type) {
    case "string":
    case "boolean":
      return typeof value === schema.type;
    case "number":
      return typeof value === "number";
    case "integer":
      return Number.isInteger(value);
    case "null":
      return value === null;
    case "array":
      return Array.isArray(value);
    case "object":
      return isRecord(value);
    default:
      return true;
  }
};

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** How much to return or how long to wait: asking for more than the most means the most. */
const CAPPED_FIELDS = new Set([
  "limit",
  "runLimit",
  "maxChars",
  "maxCharsPerItem",
  "timeoutMs",
  "waitForChangeMs",
]);

interface Options {
  problem?: string;
  /** Off where `timeoutMs` ends the work instead of the wait. */
  readonly cap: boolean;
  /** Collects, by the object they were sent in, the arguments that mean nothing there. */
  readonly unknown: Map<string, { readonly sent: Set<string>; readonly takes: string }>;
}

/** Reads one entry of a list, where `"Red"` may stand for `{label: "Red"}`: all it has to say. */
const repairEntry = (schema: unknown, value: unknown, path: string, options: Options): unknown => {
  const [form] = branches(schema);
  const means = own(WORD_MEANS, path);
  const [name, ...more] =
    form?.type !== "object" ? [] : means === undefined ? requiredOf(form) : [means];
  const worded =
    typeof value === "string" &&
    !/^\s*(?:[[{]|$)/u.test(value) &&
    form !== undefined &&
    name !== undefined &&
    more.length === 0 &&
    branches(propertiesOf(form)[name]).some((field) => hasType(field, value));
  return repair(schema, worded ? { [name]: value } : value, path, options);
};

/** The one value of this type that `value` can mean, or undefined. */
const coerce = (schema: Schema, value: unknown, path: string, options: Options): unknown => {
  if (Array.isArray(schema.enum)) {
    const target = nameKey(value);
    if (target === undefined) return undefined;
    const matches = schema.enum.filter((choice) => nameKey(choice) === target);
    return matches.length === 1 ? matches[0] : undefined;
  }
  const text = typeof value === "string" ? value.trim() : undefined;
  switch (schema.type) {
    case "string":
      return typeof value === "number" ? String(value) : undefined;
    case "boolean":
      return text !== undefined && /^(?:true|false)$/iu.test(text)
        ? text.toLowerCase() === "true"
        : undefined;
    case "integer":
    case "number": {
      const number =
        text !== undefined && /^-?\d+(?:\.\d+)?$/u.test(text) ? Number(text) : undefined;
      return number !== undefined && hasType(schema, number) ? number : undefined;
    }
    case "array": {
      if (value === null) return undefined;
      // One entry sent without its list. Text with a separator could be several, so it stays.
      if (text !== undefined && (text === "" || /^\[|[,\n]/u.test(text))) return undefined;
      const entry = repairEntry(schema.items, value, path, options);
      return branches(schema.items).some((item) => hasType(item, entry)) ? [entry] : undefined;
    }
    default:
      return undefined;
  }
};

/** Gives every sent field the name it has here; what has none stays in `left`. */
const nameFields = (
  schema: Schema,
  input: Record<string, unknown>,
  path: string,
  options: Options,
) => {
  const properties = propertiesOf(schema);
  const fields = new Map<string, unknown>();
  const left = new Map<string, unknown>();
  for (const [sent, value] of Object.entries(input))
    if (Object.hasOwn(properties, sent)) fields.set(sent, value);
    else if (!isProgramArgument(sent)) left.set(sent, value);
  const take = (sent: string, name: string) => {
    fields.set(name, left.get(sent));
    left.delete(sent);
  };
  for (const sent of left.keys()) {
    const key = nameKey(sent);
    // Keep a pending card's own requestId. On start/send tools this names the retry key.
    const name =
      Object.keys(properties).find((candidate) => nameKey(candidate) === key) ??
      (key === "requestid" && Object.hasOwn(properties, "clientRequestId")
        ? "clientRequestId"
        : undefined);
    if (name !== undefined && !fields.has(name)) take(sent, name);
  }
  for (const [alias, name] of Object.entries(own(ARGUMENT_NAMES, path) ?? {})) {
    const sent = [...left.keys()].find((candidate) => nameKey(candidate) === alias);
    if (sent === undefined || !Object.hasOwn(properties, name)) continue;
    const replacesYes =
      NUMBER_OVER_YES.has(`${path}.${name}`) &&
      repair(properties[name], fields.get(name), `${path}.${name}`, options) === true &&
      typeof repair(properties[name], left.get(sent), `${path}.${name}`, options) === "number";
    if (!fields.has(name) || replacesYes) take(sent, name);
  }
  for (const [name, value] of [...left, ...fields]) {
    const meanings = own(IMPLIED, `${path}.${nameKey(name)}`);
    const said = own(meanings, nameKey(value));
    const implied = said ?? own(meanings, "*");
    if (implied === undefined) continue;
    if (said !== undefined) (left.has(name) ? left : fields).delete(name);
    for (const [other, meant] of Object.entries(implied)) {
      const existing = fields.get(other);
      if (existing == null || existing === "") fields.set(other, meant);
      else if (
        said !== undefined &&
        repair(properties[other], existing, `${path}.${other}`, options) !== meant
      )
        options.problem =
          other === "mode"
            ? "Conflicting wait options, send only mode (async or wait)."
            : `${name} conflicts with ${other}, so change ${name} or set ${other} to ${JSON.stringify(meant)}.`;
    }
  }
  // `model` beside `target` instead of in it.
  for (const [sent, value] of left) {
    const holders = Object.entries(properties).flatMap(([name, property]) => {
      const held = fields.get(name) ?? {};
      if (!isRecord(held)) return [];
      const inside = objectForms(property)
        .map((form) => argumentFor(form, `${path}.${name}`, sent))
        .find((argument) => argument !== undefined);
      return inside === undefined || Object.hasOwn(held, inside) ? [] : [{ name, held }];
    });
    const [holder, another] = holders;
    if (holder === undefined || another !== undefined) continue;
    fields.set(holder.name, { ...holder.held, [sent]: value });
    left.delete(sent);
  }
  // The fields of one entry, without the list it belongs in.
  for (const name of requiredOf(schema)) {
    if (fields.has(name)) continue;
    const entry = branches(properties[name])
      .flatMap((form) => (form.type === "array" ? objectForms(form.items) : []))
      .find((form) =>
        [...left.keys()].some((sent) => argumentFor(form, `${path}.${name}`, sent) !== undefined),
      );
    if (entry === undefined) continue;
    fields.set(name, [Object.fromEntries(left)]);
    left.clear();
  }
  return { fields, left };
};

const repairFields = (
  schema: Schema,
  input: Record<string, unknown>,
  path: string,
  options: Options,
): unknown => {
  // Free keys, such as answers by question id: every one of them is meant.
  if (!isRecord(schema.properties)) return input;
  const properties = schema.properties;
  const required = requiredOf(schema);
  const { fields, left } = nameFields(schema, input, path, options);
  // The advertised schema combines all triggers. One-shot tasks always catch up.
  if (
    path === "schedule_task.schedule" &&
    fields.get("type") === "once" &&
    left.get("runMissed") === true
  ) {
    left.delete("runMissed");
  }
  for (const [sent, value] of left) if (isBlank(value)) left.delete(sent);
  const nameless = [...left.keys()].filter((sent) => !sent.startsWith("_"));
  if (nameless.length > 0) {
    // Entries of one list share a path, so each name is told once.
    const seen = options.unknown.get(path) ?? {
      sent: new Set(),
      takes: Object.keys(properties).join(", ") || "no arguments",
    };
    for (const sent of nameless) seen.sent.add(sent);
    options.unknown.set(path, seen);
  }
  const known = [...fields].flatMap(([name, value]): Array<[string, unknown]> => {
    const property = properties[name];
    const forms = branches(property);
    // An optional argument sent as null, or as "" where no text belongs, was left out.
    if (
      !required.includes(name) &&
      forms.length > 0 &&
      (value === null || value === "") &&
      !forms.some((form) => hasType(form, value))
    )
      return [];
    const read = repair(property, value, `${path}.${name}`, options);
    const most = forms.find((form) => typeof form.maximum === "number")?.maximum;
    return [
      [
        name,
        options.cap && CAPPED_FIELDS.has(name) && typeof read === "number"
          ? Math.min(read, (most as number | undefined) ?? read)
          : read,
      ],
    ];
  });
  const repaired = Object.fromEntries([...known, ...left]);
  // Fixed time without weekdays means every day. A weekly request needs an explicit day.
  if (
    path === "schedule_task.schedule" &&
    nameKey(fields.get("type")) === "weekly" &&
    (!Array.isArray(repaired.weekdays) || repaired.weekdays.length === 0)
  )
    options.problem = "For a weekly schedule, send weekdays such as [1] for Monday.";
  return repaired;
};

/**
 * Of several kinds of object, the one this is: the kind its tag names (`type`, `kind`) or, with no
 * tag, the only one that has all its fields, tagged.
 */
const taggedForm = (forms: ReadonlyArray<Schema>, value: Record<string, unknown>, path: string) => {
  const kindIn = (form: Schema, tag: string) => {
    const property = propertiesOf(form)[tag];
    return isRecord(property) && Array.isArray(property.enum) && property.enum.length === 1
      ? property.enum[0]
      : undefined;
  };
  const tag = Object.keys(propertiesOf(forms[0] ?? {})).find((name) =>
    forms.every((form) => kindIn(form, name) !== undefined),
  );
  if (tag === undefined) return undefined;
  if (Object.hasOwn(value, tag)) {
    const kind = own(own(SYNONYMS, `${path}.${tag}`), nameKey(value[tag])) ?? value[tag];
    const form = forms.find((candidate) => nameKey(kindIn(candidate, tag)) === nameKey(kind));
    return form === undefined ? undefined : { form, value };
  }
  const fits = forms.filter((form) => {
    const names = Object.keys(value).map((sent) => argumentFor(form, path, sent));
    return (
      names.length > 0 &&
      names.every((name) => name !== undefined) &&
      requiredOf(form).every((name) => name === tag || names.includes(name))
    );
  });
  const [form, another] = fits;
  return form === undefined || another !== undefined
    ? undefined
    : { form, value: { [tag]: kindIn(form, tag), ...value } };
};

/** The same moment in UTC, for a time written with another zone or without its seconds. */
const inUtc = (path: string, value: string): string | undefined => {
  if (!UTC_ARGUMENTS.has(path)) return undefined;
  const text = value.trim();
  const [, minute, seconds, zone] =
    /^(\d{4}-\d\d-\d\dT\d\d:\d\d)(:\d\d(?:\.\d+)?)?(Z|[+-]\d\d:?\d\d)$/u.exec(text) ?? [];
  if (minute === undefined || (seconds !== undefined && zone === "Z")) return undefined;
  const iso = (time: string) =>
    Option.getOrUndefined(Option.map(DateTime.make(time), DateTime.formatIso));
  // Reading February 31 gives a day in March: a date that does not exist stays wrong.
  return iso(`${minute}Z`)?.startsWith(minute) === true ? iso(text) : undefined;
};

const repair = (schema: unknown, sent: unknown, path: string, options: Options): unknown => {
  const forms = branches(schema);
  const value =
    typeof sent === "string"
      ? (own(own(SYNONYMS, path), nameKey(sent)) ?? inUtc(path, sent) ?? sent)
      : sent;
  const fitting = forms.filter((form) => hasType(form, value));
  if (fitting.length === 0) {
    const parsed =
      typeof value === "string" && /^\s*[[{]/u.test(value) ? parseJson(value) : undefined;
    if (parsed !== undefined && forms.some((form) => hasType(form, parsed)))
      return repair(schema, parsed, path, options);
    const readings = new Map(
      forms.flatMap((form) => {
        const reading = coerce(form, value, path, options);
        return reading === undefined ? [] : [[JSON.stringify(reading), reading] as const];
      }),
    );
    return readings.size === 1 ? [...readings.values()][0] : value;
  }
  const [form] = fitting;
  if (form === undefined) return value;
  if (fitting.length > 1) {
    const tagged = isRecord(value) ? taggedForm(fitting, value, path) : undefined;
    return tagged === undefined ? value : repairFields(tagged.form, tagged.value, path, options);
  }
  // Space around text that may have none, such as a script on its own lines.
  if (typeof value === "string" && typeof form.pattern === "string") {
    const trimmed = value.trim();
    const pattern = new RegExp(form.pattern, "u");
    return trimmed !== "" && !pattern.test(value) && pattern.test(trimmed) ? trimmed : value;
  }
  if (Array.isArray(value))
    return value.map((item) => repairEntry(form.items, item, path, options));
  return isRecord(value) ? repairFields(form, value, path, options) : value;
};

export interface ToolInput {
  readonly input: unknown;
  /** A short correction for a call that would otherwise run only in part. */
  readonly problem?: string;
  /** Names what the call sent that this tool has no argument for, and what it does take. */
  readonly note?: string;
}

/** Reads a tool's schema once; the result reads each call's input. */
export const toolInputReader = (tool: Tool.Any): ((sent: unknown) => ToolInput) => {
  const schema = Tool.getJsonSchema(tool);
  return (sent) => {
    const options: Options = { cap: tool.name !== "monitor_start", unknown: new Map() };
    const repaired = repair(schema, sent, tool.name, options);
    // The app draws a card from the call as the model wrote it: one that is only right once
    // repaired would be reported as shown and never appear.
    const input = tool.name === "show_card" ? sent : repaired;
    if (options.problem !== undefined) return { input, problem: options.problem };
    if (options.unknown.size === 0) return { input };
    const entries = [...options.unknown];
    const [path, { sent: names, takes }] = entries[0]!;
    const field = JSON.stringify([...names][0]!.slice(0, 60));
    const problem =
      takes.length <= 48
        ? `Replace ${field} in ${path} with one of its arguments (${takes}).`
        : `Remove or correct ${field} in ${path} before retrying.`;
    const notes = entries.map(
      ([path, { sent: names, takes }]) =>
        `Not an argument: ${[...names].join(", ")}. ${path} takes ${takes}.`,
    );
    return { input, problem, note: notes.join(" ") };
  };
};
