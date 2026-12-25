import { describe, expect, it } from "@effect/vitest";
import { DeviceActionUnavailableError, DeviceOperationError } from "./device.ts";
import { ExternalLauncherCommandNotFoundError } from "./editor.ts";
import { NotesError } from "./notes.ts";
import { PreviewInvalidUrlError } from "./preview.ts";
import { ProviderDriverKind } from "./providerInstance.ts";
import { ServerProviderUpdateError } from "./server.ts";

const cause = new Error("EACCES: permission denied, open '/home/me/notes.json'");

// These sentences are what a person reads: no operation names, ids or codes without a next step.
describe("words of errors a person sees", () => {
  it("names an editor the way its menu does", () => {
    expect(
      new ExternalLauncherCommandNotFoundError({ editor: "vscode", command: "code" }).message,
    ).toBe('VS Code was not found (its command is "code"). Install it, or choose another editor.');
  });

  it("says whether notes could not be read or saved", () => {
    const words = (["read", "decode", "write"] as const).map(
      (operation) => new NotesError({ operation, cause }).message,
    );
    expect(words).toEqual([
      "The notes could not be read. Try again.",
      "The notes could not be read. Try again.",
      "The notes could not be saved. Try again.",
    ]);
  });

  it("explains a web address the browser cannot open", () => {
    const refused = (reason: PreviewInvalidUrlError["reason"], protocol?: string) =>
      new PreviewInvalidUrlError({
        reason,
        inputLength: 12,
        protocol,
        cause,
      }).message;
    expect(refused("unsupported-protocol", "ftp:")).toBe(
      "The browser cannot open ftp: addresses. Use one like https://example.com or localhost:3000.",
    );
    expect(refused("empty")).toBe(
      "This is not a web address. Use one like https://example.com or localhost:3000.",
    );
  });

  it("keeps device operations and reasons out of the sentence", () => {
    expect(
      new DeviceActionUnavailableError({
        operation: "tap",
        platform: "ios",
        reason: "unsupported",
      }).message,
    ).toBe("iOS devices cannot do this.");
    expect(
      new DeviceOperationError({
        operation: "tap",
        reason: "command_failed",
        exitCode: 3,
        cause,
      }).message,
    ).toBe("The device did not do this (error 3). Try again.");
  });

  it("shows only the reason of a failed update, without the provider's id", () => {
    expect(
      new ServerProviderUpdateError({
        provider: ProviderDriverKind.make("claudeAgent"),
        reason: "The update took too long and was stopped. Try again.",
      }).message,
    ).toBe("The update took too long and was stopped. Try again.");
  });
});
