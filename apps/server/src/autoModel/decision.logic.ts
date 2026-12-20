import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

// Keep the choice, its credential and its destination together. Only this
// specific backup may use the owner's direct Google AI Studio route.
export const AUTO_MODEL_DECISION_URL = "https://openrouter.ai/api/alpha/decisions";
export const GEMINI_DECISION_URL = "https://generativelanguage.googleapis.com/v1beta/decisions";
export const GEMINI_DECISION_KEY = "GEMINI_API_KEY_ULTRA";
export const AUTO_MODEL_DECISION_MODELS = [
  "perplexity/pplx-decider-v1.3:free",
  "gemini-decision-2",
] as const;
type DecisionModel = (typeof AUTO_MODEL_DECISION_MODELS)[number];
export const isGoogleDecision = (model: DecisionModel) => model === "gemini-decision-2";
export const AUTO_MODEL_DECISION_TEXT_LIMIT = 2500;

const INSTRUCTIONS =
  "A developer sends this first message to an AI coding agent that works in his code repositories and on his machines. " +
  "Decide how much model capability the request needs. Judge the work the request implies, not its length: a short request " +
  'can be hard ("make the app faster") and a long one can be simple. If the message asks for several things, judge by the ' +
  "hardest one. Attached images or files usually mean a UI bug or a review.";
const QUICK =
  "A small, fast model does this well: a status, yes/no or factual question, a web lookup, run or show something, a rename, " +
  "a typo, a one-line or config change, commit or push, a small fully specified change in one place, a short explanation. " +
  "No design choice and no debugging.";
const POWER =
  "Needs a top model: building an app, game, simulation or feature, several steps or files, debugging, a refactor, a review, " +
  "design or product decisions, performance work, research across sources, ML training, long autonomous work.";

export function autoModelDecisionRequest(
  model: DecisionModel,
  text: string,
  attachmentCount: number,
) {
  const state = `Attachments: ${attachmentCount}\nMessage:\n${text.slice(0, AUTO_MODEL_DECISION_TEXT_LIMIT)}`;
  const questions = {
    need: {
      type: "choice",
      instructions: INSTRUCTIONS,
      criteria: { quick: QUICK, power: POWER },
    },
  } as const;
  return isGoogleDecision(model)
    ? ({ model, input: state, questions } as const)
    : ({ model, state, questions, provider: { zdr: true, data_collection: "deny" } } as const);
}

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
/** Only construct headers at the fetch boundary. Credentials never go in the URL or body. */
export function postAutoModelDecision(
  fetch: typeof globalThis.fetch,
  model: DecisionModel,
  token: string,
  text: string,
  attachmentCount: number,
  signal: AbortSignal,
) {
  const google = isGoogleDecision(model);
  const headers = new Headers({ "content-type": "application/json" });
  if (google) headers.set("x-goog-api-key", token);
  else headers.set("authorization", `Bearer ${token}`);
  return fetch(google ? GEMINI_DECISION_URL : AUTO_MODEL_DECISION_URL, {
    method: "POST",
    signal,
    redirect: "error",
    credentials: "omit",
    referrerPolicy: "no-referrer",
    headers,
    body: encodeJson(autoModelDecisionRequest(model, text, attachmentCount)),
  });
}

const Reply = Schema.Struct({
  answers: Schema.Struct({
    need: Schema.Struct({
      choice: Schema.optional(Schema.String),
      probabilities: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
    }),
  }),
});
const decodeReply = Schema.decodeUnknownOption(Schema.fromJsonString(Reply));

/** The reply's probability, 0 to 1, that a quick model is enough. */
export function autoModelDecisionQuick(body: string): number | undefined {
  const need = Option.getOrUndefined(decodeReply(body))?.answers.need;
  if (need === undefined) return undefined;
  const quick = need.probabilities?.["quick"];
  if (quick !== undefined) {
    return Number.isFinite(quick) ? Math.min(Math.max(quick, 0), 1) : undefined;
  }
  // A model that only names its choice counts as fairly sure of it.
  return need.choice === "quick" ? 0.9 : need.choice === "power" ? 0.1 : undefined;
}
