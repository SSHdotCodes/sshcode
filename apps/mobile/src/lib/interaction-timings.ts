// Collect the first samples between journal boundaries. Keep only elapsed
// milliseconds here, never draft contents, scroll offsets or identifiers.
export function createInteractionTimings() {
  const edits: number[] = [];
  const scrollGaps: number[] = [];
  let since = 0;
  function snapshot() {
    if (!edits.length && !scrollGaps.length) return;
    return { editCommitMs: edits.join(","), scrollGapMs: scrollGaps.join(",") };
  }

  return {
    snapshot,
    edit(start: number, end: number) {
      if (edits.length < 96 && start >= since && end >= start) {
        edits.push(Math.round(end - start));
      }
    },
    scroll(previous: number | undefined, now: number) {
      if (
        scrollGaps.length < 180 &&
        previous !== undefined &&
        previous >= since &&
        now >= previous
      ) {
        scrollGaps.push(Math.round(now - previous));
      }
    },
    take(at: number) {
      // Do not pair an event with a commit or scroll across a suspension.
      since = at;
      const sample = snapshot();
      edits.length = 0;
      scrollGaps.length = 0;
      return sample;
    },
  };
}

export const interactionTimings = createInteractionTimings();
