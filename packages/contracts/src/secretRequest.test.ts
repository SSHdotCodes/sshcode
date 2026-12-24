import { describe, expect, it } from "vite-plus/test";

import type { ApiKeyMetadata } from "./apiKey.ts";
import { ThreadId } from "./baseSchemas.ts";
import { mentionedProvider } from "./projectKeys.ts";
import { fitsSecretRequest, secretNames } from "./secretRequest.ts";

it("reads the variable names a label spells out, leaving out ones that name nothing", () => {
  expect(secretNames("AUTOPILOT_ANTHROPIC_API_KEY (file delivery for Pi)")).toEqual([
    "AUTOPILOT_ANTHROPIC_API_KEY",
  ]);
  expect(secretNames("HF_TOKEN and HF_TOKEN")).toEqual(["HF_TOKEN"]);
  expect(secretNames("Stripe WEBHOOK_SECRET, API_KEY or token")).toEqual([]);
});

it("names a provider only when a label mentions exactly one", () => {
  const provider = (text: string) => mentionedProvider(text)?.title;
  expect(provider("Anthropic API key for Pi")).toBe("Anthropic");
  expect(provider("AUTOPILOT_ANTHROPIC_API_KEY")).toBe("Anthropic");
  expect(provider("Hugging Face token")).toBe("Hugging Face");
  expect(provider("Kimi key")).toBe("Moonshot (Kimi)");
  expect(provider("Modal token secret")).toBe("Modal");
  expect(provider("Azure OpenAI key")).toBeUndefined();
  expect(provider("OpenAI or Anthropic key")).toBeUndefined();
  expect(provider("Vercel AI gateway key")).toBeUndefined();
  expect(provider("Step 2 password")).toBeUndefined();
});

describe("fitsSecretRequest", () => {
  const key = (name: string, more: Partial<ApiKeyMetadata> = {}): ApiKeyMetadata => ({
    id: name,
    name,
    label: name,
    scope: "all",
    threadId: null,
    createdAt: 0,
    expiresAt: null,
    ...more,
  });
  const claude = key("MY_CLAUDE", { provider: "ANTHROPIC_API_KEY" });
  const secret = { label: "PI_ANTHROPIC_API_KEY" };
  const apiKey = { name: "PI_ANTHROPIC_API_KEY", provider: "ANTHROPIC_API_KEY" };
  const proxy = {
    device: "Mac",
    kind: "api",
    tool: "api",
    variable: "API_KEY",
    target: "https://proxy.example",
    providerProxy: true,
    delivery: "env",
  } as const;

  it("takes the same name or provider for a secret card, and nothing unsure", () => {
    expect(fitsSecretRequest(secret, claude)).toBe(true);
    expect(fitsSecretRequest(secret, key("PI_ANTHROPIC_API_KEY"))).toBe(true);
    expect(fitsSecretRequest(secret, key("ANTHROPIC_API_KEY"))).toBe(true);
    expect(
      fitsSecretRequest(
        { label: "OPENAI_API_KEY" },
        key("GPT", { projectKey: { provider: "OPENAI_API_KEY" } }),
      ),
    ).toBe(true);
    expect(fitsSecretRequest(secret, key("MY_GPT", { provider: "OPENAI_API_KEY" }))).toBe(false);
    for (const label of [
      "Mac administrator password",
      "Anthropic webhook secret",
      "Anthropic webhook signing key",
      "Anthropic SSH key",
      "Anthropic account",
      "Anthropic admin API key",
      "Anthropic private key",
      // Naming a key is not asking for it.
      "Anthropic webhook signing secret (ANTHROPIC_API_KEY)",
      "Anthropic organization (ANTHROPIC_API_KEY)",
      "Anthropic organization [ANTHROPIC_API_KEY]",
      "Password for the ANTHROPIC_API_KEY account",
      // Hidden joiners cannot disguise a non-key secret or a second provider.
      "Anthropic pass\u200dword key",
      "Anthropic web\u200chook token",
      "Anthropic or Open\u200dAI key",
    ]) {
      expect(fitsSecretRequest({ label }, claude), label).toBe(false);
      expect(fitsSecretRequest({ label }, key("ANTHROPIC_API_KEY")), label).toBe(false);
    }
    for (const label of ["Anthropic API key", "Token for Claude (Anthropic)"])
      expect(fitsSecretRequest({ label }, claude), label).toBe(true);
    const github = key("GH", { provider: "GITHUB_TOKEN" });
    expect(fitsSecretRequest({ label: "GitHub token for private repos" }, github)).toBe(true);
    expect(fitsSecretRequest({ ...secret, fields: [{}, {}] }, claude)).toBe(false);
  });

  it("never takes a chat's own key", () => {
    const own = key("PI_ANTHROPIC_API_KEY", { scope: "chat", threadId: ThreadId.make("a") });
    expect(fitsSecretRequest(secret, own)).toBe(false);
    expect(fitsSecretRequest({ label: "Pi", apiKey }, own)).toBe(false);
  });

  it("never takes a key with a purpose of its own, on either kind of card", () => {
    const pairId = "00000000-0000-4000-8000-000000000000";
    const claudeDefault = { projectKey: { provider: "ANTHROPIC_API_KEY" } };
    const never: Array<readonly [label: string, provider: string, saved: ApiKeyMetadata]> = [
      [
        "GEMINI_API_KEY_AUTO",
        "GEMINI_API_KEY",
        key("GEMINI_API_KEY_AUTO", { projectKey: { provider: "GEMINI_API_KEY" } }),
      ],
      ["GEMINI_API_KEY_AUTO", "GEMINI_API_KEY", key("GEMINI_API_KEY_AUTO")],
      [
        "MODAL_TOKEN_SECRET",
        "MODAL_TOKEN_SECRET",
        key("MODAL_TOKEN_SECRET", { projectKey: { provider: "MODAL_TOKEN_SECRET", pairId } }),
      ],
      ["ANTHROPIC_API_KEY", "ANTHROPIC_API_KEY", { ...claude, connections: [proxy] }],
      ["ANTHROPIC_API_KEY", "ANTHROPIC_API_KEY", { ...claude, originalMacCopy: true }],
      [
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_API_KEY",
        key("MAIN", { ...claudeDefault, originalMacCopy: true, macManaged: true }),
      ],
    ];
    for (const [label, provider, saved] of never) {
      expect(fitsSecretRequest({ label }, saved), saved.name).toBe(false);
      const asked = { name: "PI_KEY", provider };
      expect(fitsSecretRequest({ label: "Pi", apiKey: asked }, saved), saved.name).toBe(false);
    }
    expect(fitsSecretRequest({ label: "ANTHROPIC_API_KEY" }, key("MAIN", claudeDefault))).toBe(
      true,
    );
  });

  it("offers nothing on a card about one saved key", () => {
    expect(fitsSecretRequest({ label: "Pi", apiKey: { ...apiKey, savedId: "x" } }, claude)).toBe(
      false,
    );
  });

  it("takes only a key that goes to the very provider a key card names", () => {
    const fits = (saved: ApiKeyMetadata) => fitsSecretRequest({ label: "Pi", apiKey }, saved);
    expect(fits(claude)).toBe(true);
    expect(fits(key("MY_GPT", { provider: "OPENAI_API_KEY" }))).toBe(false);
    // No provider of its own: approving it would send it nowhere.
    expect(fits(key("OLD_ANTHROPIC"))).toBe(false);
    expect(fits({ ...claude, connections: [proxy] })).toBe(false);
    expect(fits({ ...claude, originalMacCopy: true })).toBe(false);
    expect(fits({ ...claude, originalMacCopy: true, macManaged: true })).toBe(true);
  });
});
