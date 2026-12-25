/**
 * What to add to an environment so Git says its messages in English, the language they are matched
 * in. File names and what hooks print keep the user's character set. `LC_ALL` outranks the
 * messages' own setting, so its value moves to the ones it stands for.
 */
export function englishGitMessages(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const all = env.LC_ALL;
  return all ? { LC_ALL: "", LANG: all, LC_CTYPE: all, LC_MESSAGES: "C" } : { LC_MESSAGES: "C" };
}
