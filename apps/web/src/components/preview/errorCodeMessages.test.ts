import { describe, expect, it } from "vite-plus/test";
import { describePreviewError } from "./errorCodeMessages";
import { PREVIEW_ERROR_CODE_MESSAGES } from "./previewConstants";

describe("describePreviewError", () => {
  it("returns friendly message for known error codes", () => {
    expect(describePreviewError("ERR_NAME_NOT_RESOLVED")).toBe("DNS address could not be found");
    expect(describePreviewError("ERR_NAME_RESOLUTION_FAILED")).toBe(
      "DNS address could not be found",
    );
    expect(describePreviewError("ERR_CONNECTION_REFUSED")).toBe("Connection refused");
    expect(describePreviewError("ERR_CONNECTION_RESET")).toBe("Connection was reset");
    expect(describePreviewError("ERR_CONNECTION_CLOSED")).toBe("Connection was closed");
    expect(describePreviewError("ERR_CONNECTION_TIMED_OUT")).toBe("Connection timed out");
    expect(describePreviewError("ERR_INTERNET_DISCONNECTED")).toBe("No internet connection");
    expect(describePreviewError("ERR_TIMED_OUT")).toBe("Connection timed out");
    expect(describePreviewError("ERR_CERT_AUTHORITY_INVALID")).toBe(
      "Certificate authority is not trusted",
    );
    expect(describePreviewError("ERR_CERT_COMMON_NAME_INVALID")).toBe(
      "Certificate hostname mismatch",
    );
    expect(describePreviewError("ERR_CERT_DATE_INVALID")).toBe(
      "Certificate is expired or not yet valid",
    );
    expect(describePreviewError("ERR_TOO_MANY_REDIRECTS")).toBe("Too many redirects");
  });

  it("returns the original description for unknown error codes", () => {
    expect(describePreviewError("ERR_SOME_UNKNOWN_ERROR")).toBe("ERR_SOME_UNKNOWN_ERROR");
    expect(describePreviewError("custom error message")).toBe("custom error message");
  });

  it("explains an empty reply and a rejected sign-in instead of repeating the code", () => {
    expect(describePreviewError("ERR_EMPTY_RESPONSE")).toBe(
      "The site closed the connection without replying",
    );
    expect(describePreviewError("ERR_INVALID_AUTH_CREDENTIALS")).toBe(
      "The site requires valid sign-in details",
    );
  });

  it("returns 'Network error' for empty string", () => {
    expect(describePreviewError("")).toBe("Network error");
  });

  it("handles all keys in PREVIEW_ERROR_CODE_MESSAGES", () => {
    for (const [code, message] of Object.entries(PREVIEW_ERROR_CODE_MESSAGES)) {
      expect(describePreviewError(code)).toBe(message);
    }
  });
});
