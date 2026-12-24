import * as Schema from "effect/Schema";
import type { ApiKeyMetadata } from "./apiKey.ts";

const oneLine = Schema.String.check(
  // eslint-disable-next-line no-control-regex -- Reject controls and bidirectional overrides in account and provider labels.
  Schema.isPattern(/^[^\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]+$/),
);
export const ProjectKey = Schema.Struct({
  provider: Schema.Union([
    Schema.String.check(Schema.isPattern(/^[A-Z][A-Z0-9_]{0,114}_(?:API_KEY|TOKEN)$/)),
    Schema.Literals(["FAL_KEY", "MODAL_TOKEN_ID", "MODAL_TOKEN_SECRET"]),
  ]),
  // A Modal selection must resolve to both records from the same owner edit.
  pairId: Schema.optional(Schema.String.check(Schema.isPattern(/^[a-f0-9-]{36}$/))),
  // Omitted for the default. An extra is addressed by its stored name.
  account: Schema.optional(oneLine.check(Schema.isMaxLength(48))),
  note: Schema.optional(oneLine.check(Schema.isMaxLength(200))),
  custom: Schema.optional(
    Schema.Struct({
      title: oneLine.check(Schema.isMaxLength(40)),
      origin: Schema.String.check(Schema.isMaxLength(512)),
    }),
  ),
});
export type ProjectKey = typeof ProjectKey.Type;

export const ProjectKeyUsage = Schema.Struct({
  projectId: Schema.String,
  name: Schema.String,
  requests: Schema.Number,
  /** Native clients authenticate outside the HTTP gate. Count launches separately. */
  launches: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  charged: Schema.Number,
  costUsd: Schema.Number,
  lastAt: Schema.Number,
  failed: Schema.Number,
});
export type ProjectKeyUsage = typeof ProjectKeyUsage.Type;

export interface ProjectProvider {
  readonly title: string;
  readonly provider: string;
  readonly origin: string;
}

export const MODAL_ID = "MODAL_TOKEN_ID";
export const MODAL_SECRET = "MODAL_TOKEN_SECRET";
export const isModalPart = (name: string) => name === MODAL_ID || name === MODAL_SECRET;
const modal = { title: "Modal", provider: MODAL_SECRET, origin: "https://api.modal.com" };
export const projectProviders: readonly ProjectProvider[] = [
  { title: "Anthropic", provider: "ANTHROPIC_API_KEY", origin: "https://api.anthropic.com" },
  { title: "OpenAI", provider: "OPENAI_API_KEY", origin: "https://api.openai.com" },
  {
    title: "Google Gemini",
    provider: "GEMINI_API_KEY",
    origin: "https://generativelanguage.googleapis.com",
  },
  {
    title: "OpenRouter",
    provider: "OPENROUTER_API_KEY",
    origin: "https://openrouter.ai",
  },
  { title: "OpenCode Zen", provider: "OPENCODE_ZEN_API_KEY", origin: "https://opencode.ai/zen/v1" },
  {
    title: "MiniMax",
    provider: "MINIMAX_API_KEY",
    origin: "https://api.minimax.io",
  },
  { title: "Mistral", provider: "MISTRAL_API_KEY", origin: "https://api.mistral.ai" },
  { title: "xAI", provider: "XAI_API_KEY", origin: "https://api.x.ai" },
  { title: "DeepSeek", provider: "DEEPSEEK_API_KEY", origin: "https://api.deepseek.com" },
  { title: "Hugging Face", provider: "HF_TOKEN", origin: "https://huggingface.co" },
  { title: "GitHub", provider: "GITHUB_TOKEN", origin: "https://api.github.com" },
  { title: "Vast.ai", provider: "VAST_API_KEY", origin: "https://console.vast.ai" },
  modal,
  { title: "RunPod", provider: "RUNPOD_API_KEY", origin: "https://rest.runpod.io" },
  { title: "Together", provider: "TOGETHER_API_KEY", origin: "https://api.together.ai" },
  { title: "Fireworks", provider: "FIREWORKS_API_KEY", origin: "https://api.fireworks.ai" },
  { title: "Groq", provider: "GROQ_API_KEY", origin: "https://api.groq.com" },
  { title: "Cerebras", provider: "CEREBRAS_API_KEY", origin: "https://api.cerebras.ai" },
  { title: "Replicate", provider: "REPLICATE_API_TOKEN", origin: "https://api.replicate.com" },
  { title: "fal", provider: "FAL_KEY", origin: "https://queue.fal.run" },
  { title: "ElevenLabs", provider: "ELEVENLABS_API_KEY", origin: "https://api.elevenlabs.io" },
  { title: "Exa", provider: "EXA_API_KEY", origin: "https://api.exa.ai" },
  { title: "Perplexity", provider: "PERPLEXITY_API_KEY", origin: "https://api.perplexity.ai" },
  { title: "Cloudflare", provider: "CLOUDFLARE_API_TOKEN", origin: "https://api.cloudflare.com" },
  { title: "Vercel", provider: "VERCEL_TOKEN", origin: "https://api.vercel.com" },
  { title: "Moonshot (Kimi)", provider: "MOONSHOT_API_KEY", origin: "https://api.moonshot.ai" },
  {
    title: "Alibaba DashScope (Qwen)",
    provider: "DASHSCOPE_API_KEY",
    origin: "https://dashscope-intl.aliyuncs.com",
  },
  { title: "Z.ai (GLM)", provider: "ZAI_API_KEY", origin: "https://api.z.ai" },
  { title: "StepFun", provider: "STEPFUN_API_KEY", origin: "https://api.stepfun.ai" },
  { title: "Cohere", provider: "COHERE_API_KEY", origin: "https://api.cohere.com" },
  { title: "Weights & Biases", provider: "WANDB_API_KEY", origin: "https://api.wandb.ai" },
];

export const projectProvider = (key: ProjectKey): ProjectProvider | undefined => {
  if (key.provider === MODAL_ID) return key.custom ? undefined : { ...modal, provider: MODAL_ID };
  const known = projectProviders.find((p) => p.provider === key.provider);
  if (known) return key.custom ? undefined : known;
  if (!key.custom || !key.custom.title.trim()) return;
  let origin: URL;
  try {
    origin = new URL(key.custom.origin);
  } catch {
    return;
  }
  if (
    origin.protocol !== "https:" ||
    origin.origin !== key.custom.origin ||
    origin.username ||
    origin.password
  )
    return;
  return {
    provider: key.provider,
    ...key.custom,
  };
};

// Brand hints restrict choices. They never grant a destination on their own.
const issuerNames = new Map(
  projectProviders.map((p) => [
    p.provider.replace(/_(?:API_KEY|API_TOKEN|TOKEN|KEY)$/, ""),
    p.provider,
  ]),
);
issuerNames.set("REFLECTION", "REFLECTION_API_KEY");
issuerNames.set("HUGGINGFACE", "HF_TOKEN");
issuerNames.set("GOOGLE_AI_STUDIO", "GEMINI_API_KEY");
issuerNames.set("OPENCODE_GO", "OPENCODE_GO_API_KEY");
issuerNames.set("MODELSCOPE", "MODELSCOPE_API_KEY");
issuerNames.set("KIMI", "MOONSHOT_API_KEY");
issuerNames.set("STEP", "STEPFUN_API_KEY");
export function conflictsWithProjectProvider(name: string, provider: ProjectProvider) {
  if (/(?:^|_)VERCEL_AI_GATEWAY(?:_|$)/.test(name)) return provider.provider !== "VERCEL_API_KEY";
  if (/(?:^|_)MODAL(?:_|$)/.test(name)) {
    if (!isModalPart(provider.provider)) return true;
    if (/(?:^|_)ID(?:_|$)/.test(name)) return provider.provider !== MODAL_ID;
    if (/(?:^|_)SECRET(?:_|$)/.test(name)) return provider.provider !== MODAL_SECRET;
    return false;
  }
  for (const [brand, expected] of issuerNames) {
    if (("_" + name + "_").includes("_" + brand + "_") && provider.provider !== expected)
      return true;
  }
  return false;
}
const words = (text: string) =>
  text
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
const brandsOf = (p: ProjectProvider) => [
  p.provider.replace(/_(?:API_KEY|API_TOKEN|TOKEN|KEY)$/, ""),
  ...p.title.split(/[()]/).flatMap((part) => {
    const name = words(part);
    return name ? [name, name.replaceAll("_", "")] : [];
  }),
];
/** The one provider a label or key name mentions, e.g. "OpenRouter key for Pi". Several, or a
 * reseller such as Azure, count as none. A hint for the owner, never a destination. */
export function mentionedProvider(text: string): ProjectProvider | undefined {
  const name = words(text);
  if (/(?:^|_)AZURE(?:_|$)/.test(name)) return;
  const found = projectProviders.filter(
    (p) =>
      brandsOf(p).some((brand) => ("_" + name + "_").includes("_" + brand + "_")) &&
      !conflictsWithProjectProvider(name, p),
  );
  return found.length === 1 ? found[0] : undefined;
}
export const sameProjectSlot = (a: ProjectKey, b: ProjectKey) =>
  a.provider === b.provider && a.account?.toLowerCase() === b.account?.toLowerCase();

export type ProjectKeyRow = Pick<
  ApiKeyMetadata,
  "name" | "scope" | "projectKey" | "originalMacCopy" | "connections" | "macManaged"
>;
export function assignedProjectKey(item: ProjectKeyRow): ProjectKey | undefined {
  if (
    item.scope !== "all" ||
    (item.originalMacCopy && !item.macManaged) ||
    item.connections?.some((c) => c.kind === "harness")
  )
    return;
  // Only a saved owner choice creates a default, even for a familiar key name.
  return item.projectKey ?? undefined;
}
