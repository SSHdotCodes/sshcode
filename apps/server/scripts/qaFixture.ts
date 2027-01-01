import type * as AcpSchema from "effect-acp/schema";

const DEFAULT_QA_MODELS = [
  { value: "qa-balanced", name: "QA Balanced" },
  { value: "qa-fast", name: "QA Fast" },
  { value: "qa-large", name: "QA Large" },
];

/**
 * A sandbox instance may list other models (`T3_QA_MODELS`, a JSON array of
 * `{ value, name }`), so several instances can serve one model, as real harnesses do.
 */
function configuredQaModels(raw: string | undefined) {
  if (!raw) return DEFAULT_QA_MODELS;
  try {
    const parsed: unknown = JSON.parse(raw);
    const models = Array.isArray(parsed)
      ? parsed.filter(
          (model): model is { value: string; name: string } =>
            typeof model?.value === "string" && typeof model?.name === "string",
        )
      : [];
    return models.length > 0 ? models : DEFAULT_QA_MODELS;
  } catch {
    return DEFAULT_QA_MODELS;
  }
}

export const QA_MODELS = configuredQaModels(process.env.T3_QA_MODELS);

// Stop can arrive before the agent starts. Its first prompt then includes the
// stopped turn as history. Only the new message should run fixture commands.
// After a restart the cut request can come once more, with the words to go on. Real agents go on
// with it; here a command of that request has run its course, or "qa:hold" would hold for good.
export function qaActionPrompt(prompt: AcpSchema.PromptRequest["prompt"]) {
  const marker = "\n\nUser message:\n";
  return prompt.map((part) => {
    if (part.type !== "text" || typeof part.text !== "string") return part;
    const repeated = part.text.search(
      /^(?:This request may not have reached you|The saved chat lacks this request)\./mu,
    );
    const goOn = part.text.lastIndexOf("SSHCode restarted and cut your last turn short.");
    if (repeated >= 0 && goOn > repeated)
      return { ...part, text: part.text.slice(0, repeated) + part.text.slice(goOn) };
    const context = part.text.indexOf("Context handoff (");
    if (context < 0) return part;
    const message = part.text.lastIndexOf(marker);
    if (message < context) return part;
    return {
      ...part,
      text: part.text.slice(0, context) + part.text.slice(message + marker.length),
    };
  });
}

/** Ordinary ACP descriptors, available only to the sandbox's local mock command. */
export function qaConfigOptions(state: {
  model: string;
  reasoning: string;
  context: string;
  fast: boolean;
  speed: string;
  mode: string;
}): Array<AcpSchema.SessionConfigOption> {
  return [
    {
      configId: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: state.model,
      options: QA_MODELS,
    },
    {
      configId: "reasoning",
      name: "Reasoning",
      category: "thought_level",
      type: "select",
      currentValue: state.reasoning,
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    },
    {
      configId: "mode",
      name: "Session Mode",
      category: "mode",
      type: "select",
      currentValue: state.mode,
      options: [
        { value: "code", name: "Code", description: "Write and edit code" },
        {
          value: "smart",
          name: "Smart",
          description: "Auto-approve actions the model judges safe",
        },
        { value: "ask", name: "Ask", description: "Answer questions without code changes" },
        { value: "plan", name: "Plan", description: "Plan changes before implementing" },
        {
          value: "bypassPermissions",
          name: "Bypass Permissions",
          description: "Auto-approve all tool calls unless organization policy requires approval",
        },
      ],
    },
    {
      configId: "speed",
      name: "Speed",
      category: "model_config",
      type: "select",
      currentValue: state.speed,
      options: [
        { value: "standard", name: "Standard" },
        { value: "fast", name: "Ultrafast" },
      ],
    },
    {
      configId: "fast",
      name: "Fast",
      category: "model_config",
      type: "boolean",
      currentValue: state.fast,
    },
    {
      configId: "context",
      name: "Context",
      category: "model_config",
      type: "select",
      currentValue: state.context,
      options: [
        { value: "272k", name: "272K" },
        { value: "1m", name: "1M" },
      ],
    },
  ];
}
