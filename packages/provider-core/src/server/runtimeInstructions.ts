/** Identify the host and app features available in this harness. */
export function buildRuntimeInstructions(runtime: {
  readonly harness: string;
  readonly machineInstructions?: string | undefined;
  readonly model?: string | undefined;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
}): string {
  const media =
    runtime.harness === "Antigravity"
      ? " On Gemini, use read_file for video and audio (refused M4A: .mp4 copy; AAC/FLAC: remux to MP4)."
      : "";
  const machine = runtime.machineInstructions ? `\n\n${runtime.machineInstructions}` : "";
  return `<runtime_info>App shows images/videos you link in Markdown by absolute file path.${media}${machine}</runtime_info>`;
}
