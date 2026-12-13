import { setLoadMarkSink, type LoadMarkDetail } from "@t3tools/client-runtime/load-marks";
import { Directory, File, Paths } from "expo-file-system";
import { AppState } from "react-native";
import { interactionTimings } from "./interaction-timings";
import { createLoadMarkJournal } from "./load-mark-journal";
import { javascriptStartedAt } from "./startup-clock";

/**
 * Writes client-runtime load marks to Documents/diagnostics/load-marks.jsonl,
 * so how long loading takes on the phone can be read off it with
 * `xcrun devicectl device copy from --domain-type appDataContainer`.
 * Each line holds the mark, milliseconds since the JS runtime started, and
 * wall-clock time to line it up with the server's traces.
 */
function logFile(): File {
  const directory = new Directory(Paths.document, "diagnostics");
  if (!directory.exists) directory.create({ intermediates: true });
  return new File(directory, "load-marks.jsonl");
}

const journal = createLoadMarkJournal({
  read: async () => {
    const file = logFile();
    return file.exists ? file.text() : "";
  },
  write: (text) => logFile().write(text),
});

export async function readLoadMarks() {
  const text = await journal.read();
  const pending = interactionTimings.snapshot();
  // Include the current chat in an export without starting another disk write.
  return pending ? text + formatMark("ui.interactions", performance.now(), pending) + "\n" : text;
}

function flushInteractions(atMs: number) {
  const samples = interactionTimings.take(atMs);
  if (samples) record("ui.interactions", atMs, samples);
}

function formatMark(name: string, atMs: number, detail?: LoadMarkDetail) {
  return JSON.stringify({
    name,
    atMs: Math.round(atMs),
    // The entry timestamp was captured before application modules evaluated.
    wallMs: Math.round(Date.now() - (performance.now() - atMs)),
    ...detail,
  });
}

function record(name: string, atMs: number, detail?: LoadMarkDetail): void {
  journal.record(formatMark(name, atMs, detail));
}

export function installLoadMarks(): void {
  setLoadMarkSink((name, atMs, detail) => {
    if (name === "chat.opened" || name === "send.tapped") flushInteractions(atMs);
    record(name, atMs, detail);
  });
  record("app.entry", javascriptStartedAt);
  record("app.launch", performance.now());
  AppState.addEventListener("change", (state) => {
    const now = performance.now();
    flushInteractions(now);
    record(`app.${state}`, now);
  });
}
