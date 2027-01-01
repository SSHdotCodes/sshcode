const fieldPath = (line: string | undefined) =>
  line?.trim().startsWith("at [")
    ? line
        .trim()
        .slice(3)
        .replaceAll(/\["(\w+)"\]/gu, ".$1")
        .replace(/^\./u, "")
        .slice(0, 80)
    : undefined;

const types: Readonly<Record<string, string>> = {
  boolean: "true or false",
  string: "text",
  number: "a number",
  object: "an object",
  array: "an array",
  "a non-blank string": "nonblank text",
};

const alternatives = new Intl.ListFormat("en", { type: "disjunction" });

/** MCP gives us only the decoder's text. Keep the first correction and its field path,
 * grouping missing fields so a caller can supply them in one retry. */
export function toolInputAdvice(name: string, message: string) {
  const lines = message.replace(/^Invalid parameters for tool '[^']+': /u, "").split("\n");
  const issue = lines[0]!;
  const field = fieldPath(lines[1]) ?? "input";
  if (issue === "Missing key") {
    const missing = lines.flatMap((line, index) => {
      const path = line === "Missing key" ? fieldPath(lines[index + 1]) : undefined;
      return path === undefined ? [] : [path];
    });
    return `Send ${missing.length > 0 && missing.length <= 6 ? new Intl.ListFormat("en").format(missing) : field}.`;
  }
  if (!issue.startsWith("Expected ")) return issue;
  const expected = issue.slice("Expected ".length).replaceAll(" | undefined", "");
  if (expected === "never") return `Call ${name} with an empty object ({}).`;
  if (expected.startsWith("a string matching the RegExp")) {
    if (field === "providerInstanceId")
      return "Use a providerInstanceId from orchestrator_capabilities.";
    if (name === "team_board")
      return "Send post.commit as a Git commit hash of 7 to 64 hex digits.";
    if (name === "t3_mcp_server_update") return "Use a lowercase server name such as my-tools.";
    if (name === "request_api_key" || name === "prepare_api_key")
      return `Send ${field} as an uppercase variable name such as SERVICE_API_KEY.`;
    return `Check the format of ${field} in ${name}.`;
  }
  const tags = [...expected.matchAll(/readonly "(\w+)": ("[^"]+")/gu)];
  if (tags.length)
    return `Set ${field}.${tags[0]![1]} to ${alternatives.format(tags.map((tag) => tag[2]!))}.`;
  if (expected.startsWith('"')) {
    const choices = expected.split(" | ");
    if (choices.length > 6) return `Choose a listed ${field} for ${name}, such as ${choices[0]}.`;
    return `Set ${field} to ${alternatives.format(choices)}.`;
  }
  if (expected.length > 120 || expected.includes("readonly"))
    return `Check ${field} against the arguments for ${name}.`;
  const what = expected
    .split(" | ")
    .map((type) => types[type] ?? type)
    .join(" or ");
  return `Send ${field} as ${what}.`;
}
