import { EnvironmentAuthorizationError, type AuthEnvironmentScope } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const CONNECTION_DROPPED_MESSAGE = "The connection dropped before an answer came.";
export const UNCONFIRMED_CHANGE = {
  title: "That may not have gone through",
  description: `${CONNECTION_DROPPED_MESSAGE} Check before trying again.`,
} as const;
const UNREADABLE_ANSWER_MESSAGE =
  "The answer could not be read. Reload SSHCode, or update it on both computers.";

const NO_ANSWER_MESSAGE = "No answer came. Check the connection, then try again.";
const OWN_FAULT_MESSAGE = "Something in SSHCode went wrong. Try again, or reload the window.";
/** How browsers, Node and the phone word a request that never got an answer. */
const REQUEST_FAILED =
  /^(?:TypeError: )?(?:Failed to fetch|Load failed|fetch failed|Network request failed|NetworkError when attempting to fetch resource\.?)(?: \([^)]*\))?$/;
/** Errors the JavaScript engine throws. A server's keep only their name on the way here. */
const ENGINE_ERRORS = new Set(["TypeError", "ReferenceError", "RangeError", "SyntaxError"]);
/** The file system's own words, such as "NotFound: FileSystem.open (/path)". */
const FILE_SYSTEM_ERROR = /^[A-Z][A-Za-z]+: (?:FileSystem|Path|ChildProcess\w*)\.\w+/;
const INTERRUPTED = "All fibers interrupted without error";
/** What Effect's `make` and `assert` throw for data of the wrong shape. */
const WRONG_SHAPE = "Schema validation failed";

/** An error nobody worded for a person: the engine's, the browser's or a library's. */
function unwordedFailure(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  if (REQUEST_FAILED.test(error.message)) return NO_ANSWER_MESSAGE;
  if (error.message === INTERRUPTED) return "This was cut off before an answer came.";
  if (error.message === WRONG_SHAPE)
    return "This could not be read. Reload SSHCode, or update it on both computers.";
  if (FILE_SYSTEM_ERROR.test(error.message))
    return "This computer could not read or write a file. Try again.";
  return ENGINE_ERRORS.has(error.name) ? OWN_FAULT_MESSAGE : null;
}

const DENIED_ACTIONS: Readonly<Record<AuthEnvironmentScope, string>> = {
  "orchestration:read": "read chats",
  "orchestration:operate": "change chats",
  "settings:write": "change settings",
  "providers:manage": "change providers",
  "environment:maintain": "update or clean up this computer",
  "preview:operate": "use the browser",
  "diagnostics:read": "read diagnostics",
  "terminal:read": "read terminals",
  "terminal:operate": "use terminals",
  "filesystem:read": "read files",
  "filesystem:write": "change files",
  "review:write": "write reviews",
  "source-control:write": "change source control",
  "access:read": "see who has access",
  "access:write": "change who has access",
  "relay:read": "see T3 Connect settings",
  "relay:write": "change T3 Connect settings",
  "sharing:write": "share chats",
};
const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);
/** A refusal that names the permission in its code form, as computers of every version send it. */
const NAMES_A_SCOPE = /\b[a-z][a-z-]*:[a-z]+\b/;
const isScope = (value: string): value is AuthEnvironmentScope =>
  Object.hasOwn(DENIED_ACTIONS, value);

const reworded = (error: object, message: string): Error =>
  // Callers tell a lost answer from a refusal by the tag, so it stays.
  Object.assign(new Error(message, { cause: error }), { _tag: (error as { _tag: string })._tag });

/**
 * The same failure in words a person can read. The transport's own errors are written for logs
 * ("SocketCloseError: 1006"), and a permission refusal names a scope. All others pass unchanged.
 */
export function plainFailure(error: unknown): unknown {
  // A server `Effect.die("text")` decodes over RPC as a bare string; callers read `Error`s.
  if (typeof error === "string") return new Error(error);
  if (typeof error !== "object" || error === null) return error;
  if (!("_tag" in error)) {
    const message = unwordedFailure(error);
    return message === null ? error : new Error(message, { cause: error });
  }
  switch (error._tag) {
    case "TimeoutError":
      return reworded(error, "This took too long. Try again.");
    case "PlatformError":
      return reworded(error, "This computer could not read or write a file. Try again.");
    case "RpcClientError": {
      const reason = (error as { readonly reason?: { readonly message?: string } }).reason;
      return reworded(
        error,
        reason?.message?.startsWith("Error decoding") === true
          ? UNREADABLE_ANSWER_MESSAGE
          : CONNECTION_DROPPED_MESSAGE,
      );
    }
    case "SchemaError":
      return reworded(error, UNREADABLE_ANSWER_MESSAGE);
    case "EnvironmentAuthorizationError": {
      if (!isAuthorizationError(error) || !NAMES_A_SCOPE.test(error.message)) return error;
      const permission = error.requiredPermission ?? error.requiredScope;
      const action = DENIED_ACTIONS[isScope(permission) ? permission : error.requiredScope];
      return new EnvironmentAuthorizationError({
        ...error,
        message: `This connection cannot ${action}.`,
      });
    }
    // What a computer answers over HTTP names the reason in its code form ("missing_credential").
    case "EnvironmentAuthInvalidError":
      return reworded(error, "The sign-in to this computer is no longer valid.");
    case "EnvironmentScopeRequiredError": {
      const { requiredPermission, requiredScope } = error as unknown as {
        readonly requiredPermission?: string;
        readonly requiredScope: AuthEnvironmentScope;
      };
      const denied = requiredPermission ?? requiredScope;
      return reworded(
        error,
        `This connection cannot ${DENIED_ACTIONS[isScope(denied) ? denied : requiredScope]}.`,
      );
    }
    case "EnvironmentOperationForbiddenError":
      return reworded(error, "This computer does not allow that.");
    case "EnvironmentResourceNotFoundError":
      return reworded(error, "This chat is no longer there.");
    case "EnvironmentRequestInvalidError":
      // The message box has its own words for a chat that is too long to attach.
      if ((error as { readonly reason?: string }).reason === "thread_transcript_too_large")
        return error;
      return reworded(
        error,
        "This computer did not understand the request. Update SSHCode on both computers.",
      );
    case "EnvironmentInternalError":
      return reworded(error, "This computer could not answer. Try again in a moment.");
    default:
      return error;
  }
}

/** What a failure says to a person, or `fallback` when it says nothing. */
export function failureMessage(error: unknown, fallback: string): string {
  const plain = plainFailure(error);
  return plain instanceof Error && plain.message.trim().length > 0 ? plain.message : fallback;
}
