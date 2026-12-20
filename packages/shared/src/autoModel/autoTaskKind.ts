import type { AutoTaskKind } from "@t3tools/contracts";

// Broad task labels only. This stays local, is never sent to a decision
// provider, and never changes the quick-versus-power confidence thresholds.
const patterns: ReadonlyArray<readonly [AutoTaskKind, RegExp]> = [
  [
    "video",
    /\b(video|animation|animate|footage|film|storyboard|cinematic|motion graphics|screen recording|ffmpeg|timelapse|after effects|premiere pro)\b/i,
  ],
  [
    "design",
    /\b(logo|poster|typeface|palette|illustration|thumbnail|mockup|landing page|color scheme|dashboard layout|icon|typography|redesign|wireframe|figma|visuals?|ui|ux|design system|app design|user interface|branding|web design)\b/i,
  ],
  [
    "engineering",
    /\b(debug|debugging|refactor|implement|repository|codebase|regression|migrate|migration|app|database|harness|integration tests?|train(?:ing)?|deploy(?:ment)?|backend|frontend|latency|optimi[sz]e|api|app crash|performance|sshcode|fine[- ]?tune|compiler|code review|pull request|sdk|worker|server|websocket|error|fix (?:the )?(?:bug|tests?)|build (?:me )?(?:a|an|the))\b/i,
  ],
  [
    "research",
    /\b(research|investigate|literature|survey|look up|find sources|verify|benchmark|compare|evaluate|analysis|analy[sz]e|evidence|leak hunt|deep dive)\b/i,
  ],
  [
    "writing",
    /\b(draft|rewrite|edit (?:my|the) (?:text|post|essay)|proofread|newsletter|announcement|write (?:a|an|the)?\s*(?:message|post|article|essay|email)|copywriting|tweet|translate|polish (?:my|this))\b/i,
  ],
  [
    "chores",
    /\b(rename|typo|move (?:the|this|that)|copy (?:the|this|that)|summari[sz]e|shorten|reformat|format (?:this|the)|how many|what time|quick check|convert)\b/i,
  ],
];
export const autoTaskKind = (text: string): AutoTaskKind => {
  const lead = text.slice(0, 700).replace(/https?:\/\/[^\s]+/gu, " ");
  return patterns.find(([, test]) => test.test(lead))?.[0] ?? "general";
};

export const taskReason: Record<AutoTaskKind, string> = {
  video: "Your video pick",
  design: "Your design pick",
  engineering: "Your coding pick",
  research: "Your research pick",
  writing: "Your writing pick",
  chores: "Your quick pick",
  general: "Your usual pick",
};
