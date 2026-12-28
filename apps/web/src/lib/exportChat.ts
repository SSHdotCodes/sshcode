import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { turnItemIsWithdrawnReply } from "@t3tools/client-runtime/state/turn-item-presentation";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentRequestInvalidError,
  type OrchestrationV2ThreadTranscript,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { mayHaveOpenTopLevelFence } from "@t3tools/shared/streamingMarkdown";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import remarkParse from "remark-parse";
import { unified } from "unified";

import { toastManager } from "../components/ui/toast";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { orchestrationEnvironment } from "../state/orchestration";
import { serverEnvironment } from "../state/server";
import { readEnvironmentScope, readPreparedConnection } from "../state/session";
import { downloadBlob } from "./environmentDownload";

const isInvalidRequest = Schema.is(EnvironmentRequestInvalidError);
const plainLabel = (text: string) => text.replace(/\s+/g, " ").replace(/[\\`*_[\]<>#|]/g, "\\$&");

const parser = unified().use(remarkParse);

/** A stopped reply can leave the rest of the transcript inside its code block.
 * Probe with the next heading so quotes, lists and already closed blocks stay intact. */
function closingFence(text: string) {
  // Skip parsing complete messages, even in a long chat full of code.
  if (!mayHaveOpenTopLevelFence(text)) return "";
  const last = parser.parse(text + "\n\n##").children.at(-1);
  const start = last?.position?.start.offset;
  if (last?.type !== "code" || start === undefined) return "";
  const mark = /^ {0,3}(`{3,}|~{3,})/.exec(text.slice(start))?.[1];
  return mark ? "\n" + mark : "";
}

function markdown(transcript: OrchestrationV2ThreadTranscript) {
  const parts = [`# ${plainLabel(transcript.title)}\n\n`];
  for (const { item } of transcript.items) {
    if (turnItemIsWithdrawnReply(item)) continue;
    if (item.type === "user_message" || item.type === "assistant_message") {
      const speaker =
        item.type === "user_message" ? "User" : item.streaming ? "Agent (in progress)" : "Agent";
      parts.push(`## ${speaker}\n\n`, item.text, closingFence(item.text), "\n\n");
      for (const file of item.attachments ?? [])
        parts.push(`- Attachment — ${plainLabel(file.name)}\n\n`);
    } else {
      // Keep tool output and less common events in order without rendering them as Markdown.
      parts.push(
        `<details><summary>${item.type.replaceAll("_", " ")}</summary>\n\n`,
        "```json\n",
        JSON.stringify(item, null, 2),
        "\n```\n\n</details>\n\n",
      );
    }
  }
  return new Blob(parts, { type: "text/markdown;charset=utf-8" });
}

export async function exportChat(
  { environmentId, threadId }: ScopedThreadRef,
  action: "export-markdown" | "export-json",
) {
  const connection = readPreparedConnection(environmentId);
  const allowed = () =>
    connection !== null &&
    connection === readPreparedConnection(environmentId) &&
    appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId))?.saveFiles === true &&
    readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) &&
    readEnvironmentScope(environmentId, AuthOrchestrationReadScope);

  const loading = toastManager.add({
    type: "loading",
    title: "Preparing chat export…",
    timeout: 0,
  });
  try {
    if (!allowed()) throw new Error("Export unavailable");
    // The open timeline may hold just the latest turns and shortened tool output.
    const result = await orchestrationEnvironment.threadTranscript.run(appAtomRegistry, {
      environmentId,
      input: { threadId, forExport: true },
    });
    if (result._tag !== "Success") throw squashAtomCommandFailure(result);
    const transcript = result.value;
    if (transcript.threadId !== threadId || !allowed()) throw new Error("Export unavailable");
    const name = `Chat ${DateTime.formatIso(transcript.updatedAt).slice(0, 10)}`;
    if (action === "export-json") {
      downloadBlob(
        new Blob([JSON.stringify(transcript)], { type: "application/json" }),
        `${name}.json`,
      );
    } else {
      downloadBlob(markdown(transcript), `${name}.md`);
    }
  } catch (error) {
    toastManager.add({
      type: "error",
      title: "Could not export chat",
      description:
        isInvalidRequest(error) && error.reason === "thread_transcript_too_large"
          ? "This computer limits exports to 50 MiB. Update SSHCode there and try again."
          : "Reconnect as the owner of this computer and try again.",
    });
  } finally {
    toastManager.close(loading);
  }
}
