// The invented work every fake agent streams: which text, thought or command output comes next.
// `streaming-claude-cli.mjs` and `streaming-codex-app-server.mjs` put these steps into their own
// protocol's frames. The same directive always gives the same steps, so two builds of the server
// can be compared event by event.

const WORDS =
  "the parser keeps each line until its newline arrives and then hands one frame to the reader while a second pass checks that every open block was closed before the next section starts".split(
    " ",
  );

const OUTPUT_LINE = "src/example/module.ts:412: streaming check ok (0 warnings)\n";

/** Reads `name=number` directives from the prompt text. */
export const parseFeedDirective = (text) => {
  const num = (name, fallback) => {
    const match = new RegExp(`${name}=(\\d+)`).exec(text);
    return match ? Number(match[1]) : fallback;
  };
  return {
    // Ends after this many steps, or after durationMs when steps is 0.
    steps: num("steps", 0),
    durationMs: num("durationMs", 35_000),
    intervalMs: num("intervalMs", 120),
    // Steps written in one go per tick, for feeds faster than a timer allows.
    burst: Math.max(1, num("burst", 1)),
    agent: num("agent", 0),
    toolEvery: num("toolEvery", 12),
    thoughtEvery: num("thoughtEvery", 6),
    toolOutputBytes: num("toolOutputBytes", 1500),
    // Splits a command's output into chunks of this size; 0 sends it only with the result.
    toolChunkBytes: num("toolChunkBytes", 0),
    wordsPerChunk: Math.max(1, num("wordsPerChunk", 2)),
    // A paragraph ends after this many words; 0 keeps one unbroken paragraph.
    paragraphWords: num("paragraphWords", 60),
    // Adds `ts=<ms>` so a client can measure how long an update took to arrive.
    stamps: num("stamps", 0) === 1,
  };
};

export const toolOutput = (bytes) =>
  OUTPUT_LINE.repeat(Math.max(1, Math.ceil(bytes / OUTPUT_LINE.length))).slice(0, bytes);

/** Yields `text`, `thought`, `tool-start`, `tool-output` and `tool-end` steps. */
export function* feedSteps(cfg) {
  let word = 0;
  const words = () => {
    let text = "";
    for (let index = 0; index < cfg.wordsPerChunk; index += 1) {
      word += 1;
      text += WORDS[(word * 7 + cfg.agent) % WORDS.length];
      text += cfg.paragraphWords > 0 && word % cfg.paragraphWords === 0 ? ".\n\n" : " ";
    }
    return text;
  };
  let tool = 0;
  for (let step = 1; ; step += 1) {
    if (cfg.toolEvery > 0 && step % cfg.toolEvery === 0) {
      tool += 1;
      const id = `tool-${cfg.agent}-${tool}`;
      const command = `rg -n "streaming" src/ && echo step=${step}`;
      const output = toolOutput(cfg.toolOutputBytes);
      yield { kind: "tool-start", id, command };
      if (cfg.toolChunkBytes > 0) {
        for (let offset = 0; offset < output.length; offset += cfg.toolChunkBytes) {
          yield {
            kind: "tool-output",
            id,
            delta: output.slice(offset, offset + cfg.toolChunkBytes),
          };
        }
      }
      yield { kind: "tool-end", id, command, output };
    } else if (cfg.thoughtEvery > 0 && step % cfg.thoughtEvery === 1) {
      yield { kind: "thought", delta: words() };
    } else {
      yield { kind: "text", delta: cfg.stamps ? `${words()}ts=${Date.now()} ` : words() };
    }
  }
}

/**
 * Sends the steps at the asked pace and calls `end` once. Returns a function that stops early.
 * Ticks aim at the time they were due, so a late timer does not slow the feed.
 */
export const runFeed = (cfg, send, end) => {
  const steps = feedSteps(cfg);
  const startedAt = Date.now() + ((cfg.agent * 7) % Math.max(1, cfg.intervalMs));
  let sent = 0;
  let ticks = 0;
  let timer;
  let stopped = false;
  const finish = (reason) => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    end(reason);
  };
  const tick = () => {
    if (stopped) return;
    for (let index = 0; index < cfg.burst; index += 1) {
      const done = cfg.steps > 0 ? sent >= cfg.steps : Date.now() - startedAt >= cfg.durationMs;
      if (done) return finish("done");
      send(steps.next().value);
      sent += 1;
    }
    ticks += 1;
    timer = setTimeout(tick, Math.max(0, startedAt + ticks * cfg.intervalMs - Date.now()));
  };
  timer = setTimeout(tick, Math.max(0, startedAt - Date.now()));
  return () => finish("stopped");
};
