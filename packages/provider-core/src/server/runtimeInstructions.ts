/** Identify app display features and media tools the agent can use in this harness. */
export function buildRuntimeInstructions(runtime: {
  readonly harness: string;
  readonly model?: string | undefined;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
}): string {
  const media =
    runtime.harness === "Antigravity"
      ? " On Gemini, use read_file for video and audio (refused M4A: .mp4 copy; AAC/FLAC: remux to MP4)."
      : "";
  return `<runtime_info>App shows images/videos you link in Markdown by absolute file path.${media}</runtime_info>`;
}
