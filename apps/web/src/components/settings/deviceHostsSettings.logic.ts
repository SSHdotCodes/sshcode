import {
  type AtomCommandResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { SshDeviceHostConfig } from "@t3tools/contracts";

/** Apply one host change without replacing another environment's host list. */
export function updateDeviceHosts(
  hosts: ReadonlyArray<SshDeviceHostConfig>,
  host: SshDeviceHostConfig,
  remove: boolean,
  original?: SshDeviceHostConfig,
): ReadonlyArray<SshDeviceHostConfig> {
  const sameDestination = (candidate: SshDeviceHostConfig, other: SshDeviceHostConfig) =>
    candidate.target === other.target &&
    candidate.port === other.port &&
    candidate.identityFile === other.identityFile;
  const findDestination = (destination: SshDeviceHostConfig) => {
    const matches = hosts.filter((candidate) => sameDestination(candidate, destination));
    if (matches.length > 1) {
      throw new Error(
        "Multiple hosts match this SSH destination. Select the computer to edit its hosts.",
      );
    }
    return matches[0];
  };
  // A retry can encounter the updated destination on an environment that
  // already saved, including one with a different environment-local host ID.
  const shown = original ?? host;
  const existing =
    hosts.find((candidate) => candidate.id === shown.id) ??
    findDestination(shown) ??
    (original && !remove ? findDestination(host) : undefined);
  // Only Add creates a missing host. Editing its name on one computer must not
  // copy the connection details to another computer.
  if (!existing) return remove || original ? hosts : [...hosts, host];
  if (remove) return hosts.filter((candidate) => candidate !== existing);
  const port = original && original.port === host.port ? existing.port : host.port;
  const identityFile =
    original && original.identityFile === host.identityFile
      ? existing.identityFile
      : host.identityFile;
  const updated = {
    id: existing.id,
    label: original?.label === host.label ? existing.label : host.label,
    target: original?.target === host.target ? existing.target : host.target,
    ...(port === undefined ? {} : { port }),
    ...(identityFile === undefined ? {} : { identityFile }),
  };
  return hosts.map((candidate) => (candidate === existing ? updated : candidate));
}

/** One line for each computer that did not take a change, with the reason it gave. */
export function failedComputers(
  computers: ReadonlyArray<{ readonly label: string }>,
  results: ReadonlyArray<PromiseSettledResult<AtomCommandResult<unknown, unknown>>>,
): ReadonlyArray<string> {
  return computers.flatMap((computer, index) => {
    const result = results[index]!;
    if (result.status === "fulfilled" && result.value._tag !== "Failure") return [];
    const error =
      result.status === "rejected"
        ? result.reason
        : result.value._tag === "Failure"
          ? squashAtomCommandFailure(result.value)
          : null;
    return `${computer.label}: ${error instanceof Error ? error.message : "The save failed."}`;
  });
}
