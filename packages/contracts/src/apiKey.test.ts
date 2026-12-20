import { describe, expect, it } from "vite-plus/test";

import { keyDestination, requestedKeyProvider, suggestedKeyProvider } from "./apiKey.ts";

describe("a key's provider", () => {
  it("defaults only from a name ending in a known variable", () => {
    expect(suggestedKeyProvider("ASIDE_OPENROUTER_API_KEY")).toBe("OPENROUTER_API_KEY");
    expect(suggestedKeyProvider("GROQ_API_KEY")).toBe("GROQ_API_KEY");
    expect(suggestedKeyProvider("SIDE_ROUTER_KEY")).toBeUndefined();
    expect(suggestedKeyProvider("OPENROUTERX_API_KEY")).toBeUndefined();
    expect(suggestedKeyProvider("AZURE_OPENAI_API_KEY")).toBeUndefined();
    // Modal needs both halves and is set up in Settings.
    expect(suggestedKeyProvider("MY_MODAL_TOKEN_SECRET")).toBeUndefined();
  });

  it("must be a known provider that agrees with the name", () => {
    expect(requestedKeyProvider("SIDE_KEY", "OPENROUTER_API_KEY")?.origin).toBe(
      "https://openrouter.ai",
    );
    expect(requestedKeyProvider("SIDE_KEY", "EXAMPLE_API_KEY")).toBeUndefined();
    expect(requestedKeyProvider("SIDE_KEY", "MODAL_TOKEN_SECRET")).toBeUndefined();
    expect(requestedKeyProvider("OPENAI_API_KEY", "OPENROUTER_API_KEY")).toBeUndefined();
    expect(requestedKeyProvider("ASIDE_OPENROUTER_API_KEY", "ANTHROPIC_API_KEY")).toBeUndefined();
    expect(requestedKeyProvider("GEMINI_API_KEY_ULTRA", "GEMINI_API_KEY")).toBeUndefined();
  });

  it("sets the destination, and a contradicting record has none", () => {
    expect(keyDestination({ name: "OPENAI_API_KEY" })).toBe("https://api.openai.com");
    expect(keyDestination({ name: "SIDE_KEY" })).toBeUndefined();
    expect(keyDestination({ name: "SIDE_KEY", provider: "OPENROUTER_API_KEY" })).toBe(
      "https://openrouter.ai",
    );
    expect(
      keyDestination({ name: "OPENAI_API_KEY", provider: "OPENROUTER_API_KEY" }),
    ).toBeUndefined();
  });
});
