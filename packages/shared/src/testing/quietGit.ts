// After a commit, merge or fetch Git starts `git maintenance run --auto --detach`, which outlives
// the command. In tests that doubles the cost of a commit, and its files appear in a temporary
// repository while the test removes it. Syncing those files to disk protects nothing either.
// Set as environment, so every Git a test starts sees it, whoever starts it.
const settings: ReadonlyArray<readonly [key: string, value: string]> = [
  ["maintenance.auto", "false"],
  ["gc.auto", "0"],
  ["core.fsync", "none"],
];

const existing = Number(process.env.GIT_CONFIG_COUNT ?? "0");
process.env.GIT_CONFIG_COUNT = String(existing + settings.length);
settings.forEach(([key, value], index) => {
  process.env[`GIT_CONFIG_KEY_${existing + index}`] = key;
  process.env[`GIT_CONFIG_VALUE_${existing + index}`] = value;
});
