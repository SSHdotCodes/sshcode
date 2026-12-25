import { defineRule, type ESTree } from "@oxlint/plugins";

const ENDLESS_ANIMATION = /^(?:[^\s]+:)?animate-(?:spin|pulse|bounce|ping)$/u;
const GUARD = /(?:^|:)motion-(?:safe:|reduce:animate-none$)/u;

/**
 * Reports movement that goes on for someone who asked their computer for less of it: an endless
 * Tailwind animation without a motion-safe or motion-reduce variant, and a scroll that is always
 * smooth.
 */
export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Require endless animations and smooth scrolling to stop under reduced motion.",
    },
  },
  create(context) {
    const checkClasses = (node: ESTree.Node, text: string) => {
      if (!text.includes("animate-")) return;
      const classNames = text.split(/\s+/u);
      if (classNames.some((className) => GUARD.test(className))) return;
      if (!classNames.some((className) => ENDLESS_ANIMATION.test(className))) return;
      context.report({
        node,
        message:
          "This animation ignores reduced motion. Use Spinner from ~/components/ui/spinner, or put motion-safe: in front of it.",
      });
    };
    return {
      Literal(node) {
        if (typeof node.value === "string") checkClasses(node, node.value);
      },
      TemplateElement(node) {
        checkClasses(node, node.value.cooked ?? "");
      },
      Property(node) {
        if (node.key.type !== "Identifier" || node.key.name !== "behavior") return;
        if (node.value.type !== "Literal" || node.value.value !== "smooth") return;
        context.report({
          node: node.value,
          message:
            'This scroll ignores reduced motion. Use "auto" when window.matchMedia("(prefers-reduced-motion: reduce)") matches.',
        });
      },
    };
  },
});
