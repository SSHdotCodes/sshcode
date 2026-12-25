import { describe, expect, it } from "vite-plus/test";

import { isRefusedKey } from "./refusedKey.ts";

describe("isRefusedKey", () => {
  it.each([
    ["Incorrect API key provided: [REDACTED] You can find your API key at …", "invalid_api_key"],
    ["invalid x-api-key", "authentication_error"],
    ["Invalid API key · Fix external API key", null],
    ["API key not valid. Please pass a valid API key.", null],
    ["Authentication Fails, Your api key: [REDACTED] is invalid", null],
    ["Your API key was reported as leaked. Please use another API key.", "403"],
    ["Request failed with status code 401", "invalid_api_key"],
    ["This API key has been disabled.", null],
    ["Claude could not authenticate. Its API key was refused, so replace it in Settings.", null],
  ])("knows a refused key: %s", (message, code) => {
    expect(isRefusedKey(message, code)).toBe(true);
  });

  it.each([
    // A sign-in, although it speaks of a key.
    "Invalid API key · Please run /login",
    "Invalid API key. Please check your Cursor API key and try again.",
    "OAuth token has expired. Please obtain a new token.",
    "Claude could not authenticate. For subscription login, run `claude auth login`. For API-key authentication, check this instance's configured credentials.",
    "Unauthorized",
    "No API key found",
    "Insufficient credits. Add more at the page of your API key.",
  ])("leaves %s alone", (message) => {
    expect(isRefusedKey(message)).toBe(false);
  });
});
