import { projectFileReadFailureMessage, type ProjectReadFileError } from "@t3tools/contracts";

/** Computers with an older SSHCode send the reason only as a code, beside a message for the log. */
export function filePreviewReadErrorMessage(error: ProjectReadFileError): string {
  return error.failure === undefined
    ? error.message
    : projectFileReadFailureMessage(error.failure, error.operation);
}
