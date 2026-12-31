import { OPENCODE2_NESTED_BACKGROUND_PROMPT, type OrchestratorFixtureInput } from "../shared.ts";

/**
 * The thread's turn ends while a foreground subagent's own background
 * subagent still runs. The root checkpoint can finish while the middle
 * subagent is still answering the grandchild's report.
 */
export function openCode2NestedBackgroundInput(): OrchestratorFixtureInput {
  return {
    steps: [
      { type: "message", text: OPENCODE2_NESTED_BACKGROUND_PROMPT },
      { type: "await_run_status", targetRunIndex: 1, status: "completed" },
      // Deliver the end of the middle subagent's reply after the root checkpoint.
      { type: "release_replay_gate", label: "session.text.ended.4" },
      { type: "await_subagent_turn", subagentIndex: 0, ordinal: 2 },
    ],
  };
}
