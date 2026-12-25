import type {
  OrchestrationV2UserInputQuestion,
  ProviderUserInputAnswers,
} from "@t3tools/contracts";
import { parseElicitationForm } from "@t3tools/provider-acp/server/elicitationForm";
import * as Effect from "effect/Effect";

type Question = OrchestrationV2UserInputQuestion;

export interface McpElicitation {
  readonly serverName: string;
  readonly message: string;
  /** Set when the server wants a web page opened instead of a form filled in. */
  readonly url?: string | undefined;
  readonly requestedSchema?: unknown;
}

export interface McpElicitationAnswer {
  readonly action: "accept" | "decline" | "cancel";
  readonly content?: Record<string, string | number | boolean | string[]>;
}

const option = (label: string, description: string) => ({ label, description });
const DECLINE = option("Decline", "Say no to this request");
const CHECK_ANSWERS = "An answer does not fit, such as a word for a number. Please check.\n\n";
const NO_ANSWER = option("Don't answer", "Say no to this request");

/** The cards to show one after the other. The first question of each can refuse the request. */
function elicitationCards(
  { serverName, message, url }: McpElicitation,
  fields: ReadonlyArray<Question>,
): ReadonlyArray<ReadonlyArray<Question>> {
  const confirm = (question: string, yes: Question["options"][number], no = DECLINE) => [
    { id: "request", header: serverName, question, options: [yes, no], allowCustomAnswer: false },
  ];
  const [first] = fields;
  if (url !== undefined)
    return [
      confirm(`${message}\n\n${url}`, option("Done", "I opened the page and finished there")),
    ];
  if (first === undefined) return [confirm(message, option("Accept", "Say yes to this request"))];
  if (fields.length > 1)
    return [confirm(message, option("Answer", "Fill in the details"), NO_ANSWER), fields];
  return [
    [
      {
        ...first,
        header: serverName,
        question: first.question === message ? message : `${message}\n\n${first.question}`,
        options: [...first.options, NO_ANSWER],
      },
    ],
  ];
}

/**
 * Asks the user what an MCP server wants to know, on the chat's question card. `ask` returns null
 * when the question was withdrawn. A server also asks here before it deletes or pays something,
 * so no question is ever answered on the user's behalf.
 */
export const answerMcpElicitation = <E, R>(
  request: McpElicitation,
  ask: (questions: ReadonlyArray<Question>) => Effect.Effect<ProviderUserInputAnswers | null, E, R>,
): Effect.Effect<McpElicitationAnswer, E, R> =>
  Effect.gen(function* () {
    const form =
      request.url === undefined
        ? parseElicitationForm(request.requestedSchema, request.message, {
            useFieldTitleAsQuestion: true,
          })
        : undefined;
    // A form no card can show, or a link that is no web page: the user has refused nothing.
    if (request.url === undefined ? form === undefined : !/^https?:\/\//iu.test(request.url))
      return { action: "cancel" };
    const answers: Record<string, unknown> = {};
    const cards = elicitationCards(request, form?.questions ?? []);
    let note = "";
    for (let index = 0; index < cards.length;) {
      const [first, ...rest] = cards[index]!;
      const answered = yield* ask(
        [{ ...first!, question: `${note}${first!.question}` }, ...rest].map((question) => ({
          ...question,
          waitsForUser: true,
        })),
      );
      if (answered === null || Object.keys(answered).length === 0) return { action: "cancel" };
      const chosen = new Set([answered[first!.id]].flat());
      const refused = first!.options.some(
        (entry) => (entry === DECLINE || entry === NO_ANSWER) && chosen.has(entry.label),
      );
      if (refused) return { action: "decline" };
      Object.assign(answers, answered);
      // The form is on the last card, which is shown again until the server can use its answers.
      const unusable =
        index === cards.length - 1 && form !== undefined && form.content(answers) === undefined;
      note = unusable ? CHECK_ANSWERS : "";
      if (!unusable) index++;
    }
    if (form === undefined) return { action: "accept" };
    const content = form.content(answers) ?? {};
    return {
      action: "accept",
      content: Object.fromEntries(
        Object.entries(content).map(([key, value]) => [
          key,
          typeof value === "object" ? [...value] : value,
        ]),
      ),
    };
  });
