import type {
  BackgroundActivityProfile,
  BranchNamingMode,
  ResponseStreamingMode,
} from "@t3tools/contracts";

/** The words a setting's menu shows for each stored value; other views of the value reuse them. */
export const RESPONSE_STREAMING_MODE_LABELS: Record<ResponseStreamingMode, string> = {
  turn: "Wait for the full response",
  paragraph: "Show finished paragraphs",
};

export const BRANCH_NAMING_MODE_LABELS: Record<BranchNamingMode, string> = {
  static: "Static prefix",
  semantic: "Semantic prefix",
  custom: "Custom instructions",
};

export const BACKGROUND_ACTIVITY_PROFILE_LABELS: Record<BackgroundActivityProfile, string> = {
  balanced: "Balanced",
  performance: "Performance",
  "battery-saver": "Battery saver",
};
