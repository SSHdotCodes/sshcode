import { defineRule, type ESTree } from "@oxlint/plugins";

/** `process.kill`, also as `globalThis.process.kill`. */
function isProcessKill(node: ESTree.Node): boolean {
  if (node.type !== "MemberExpression" || node.computed) return false;
  if (node.property.type !== "Identifier" || node.property.name !== "kill") return false;
  const { object } = node;
  if (object.type === "Identifier") return object.name === "process";
  return (
    object.type === "MemberExpression" &&
    object.property.type === "Identifier" &&
    object.property.name === "process"
  );
}

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow signalling a process group by its negative pid; use signalProcessGroup.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const pid = node.arguments[0];
        if (pid?.type !== "UnaryExpression" || pid.operator !== "-") return;
        if (!isProcessKill(node.callee)) return;
        context.report({
          node,
          message:
            "Use signalProcessGroup from @t3tools/provider-core/server/processGroup. With a pid of 1 this signals every process of the user, and with 0 this server's own group.",
        });
      },
    };
  },
});
