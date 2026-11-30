import { defineRule, type ESTree } from "@oxlint/plugins";

/**
 * Client network I/O that bypasses the encrypted session (design-v3 §8.6, A-E10a). Environment
 * requests go through `environmentFetch`; a file listed in the lint config's reviewed list is
 * external-only or waits for its own conversion piece.
 */

const GLOBAL_OBJECTS = new Set(["globalThis", "window", "self", "global"]);

function memberName(node: ESTree.MemberExpression): string | null {
  const { property } = node;
  if (!node.computed && property.type === "Identifier") return property.name;
  if (property.type === "Literal" && typeof property.value === "string") return property.value;
  return null;
}

/** `fetch`, `globalThis.fetch`, `window.fetch`: the global's name, else null. */
function globalName(node: ESTree.Node): string | null {
  if (node.type === "Identifier") return node.name;
  if (node.type === "MemberExpression" && node.object.type === "Identifier") {
    return GLOBAL_OBJECTS.has(node.object.name) ? memberName(node) : null;
  }
  return null;
}

function objectName(node: ESTree.Node): string | null {
  return node.type === "MemberExpression" && node.object.type === "Identifier"
    ? node.object.name
    : null;
}

/** A value that is visibly a `blob:` URL: a literal, `URL.createObjectURL(…)`, or a blob-named binding. */
function looksLikeBlobUrl(node: ESTree.Node | null | undefined): boolean {
  if (!node) return false;
  if (node.type === "Literal")
    return typeof node.value === "string" && node.value.startsWith("blob:");
  if (node.type === "TemplateLiteral")
    return node.quasis[0]?.value.cooked?.startsWith("blob:") ?? false;
  if (node.type === "CallExpression" && node.callee.type === "MemberExpression") {
    return memberName(node.callee) === "createObjectURL";
  }
  if (node.type === "Identifier") return /blob|objecturl/i.test(node.name);
  if (node.type === "MemberExpression") {
    const name = memberName(node);
    return name !== null && /blob|objecturl/i.test(name);
  }
  return false;
}

/** The literal text of a `+` concatenation, with `\0` for each non-literal part. */
function concatenatedText(node: ESTree.Node): string | null {
  if (node.type === "Literal") return typeof node.value === "string" ? node.value : "\0";
  if (node.type === "TemplateLiteral") {
    return node.quasis.map((quasi) => quasi.value.cooked ?? quasi.value.raw).join("\0");
  }
  if (node.type === "BinaryExpression" && node.operator === "+") {
    const left = concatenatedText(node.left as ESTree.Node);
    const right = concatenatedText(node.right as ESTree.Node);
    return left === null || right === null ? null : left + right;
  }
  return "\0";
}

/** Whether a sandbox value could carry `allow-same-origin`, or turns the sandbox off. */
function unsafeSandbox(node: ESTree.Node | null): boolean {
  if (node === null) return false;
  if (node.type === "Literal") {
    return node.value === null || (typeof node.value === "string" && sameOrigin(node.value));
  }
  if (node.type === "Identifier") return node.name === "undefined";
  if (node.type === "TemplateLiteral") {
    return sameOrigin(node.quasis.map((quasi) => quasi.value.cooked ?? quasi.value.raw).join(" "));
  }
  if (node.type === "ConditionalExpression") {
    return (
      unsafeSandbox(node.consequent as ESTree.Node) || unsafeSandbox(node.alternate as ESTree.Node)
    );
  }
  return false;
}

function sameOrigin(tokens: string): boolean {
  return tokens.split(/\s+/).includes("allow-same-origin");
}

function plaintextPseudoOrigin(text: string): boolean {
  const lower = text.toLowerCase();
  return lower.includes("http://") && lower.includes(".e2e.invalid");
}

function jsxAttribute(node: ESTree.JSXOpeningElement, name: string) {
  for (const attribute of node.attributes) {
    if (
      attribute.type === "JSXAttribute" &&
      attribute.name.type === "JSXIdentifier" &&
      attribute.name.name === name
    ) {
      return attribute;
    }
  }
  return undefined;
}

function jsxValueExpression(attribute: ESTree.JSXAttribute | undefined): ESTree.Node | null {
  const value = attribute?.value;
  if (!value) return null;
  if (value.type === "JSXExpressionContainer") {
    return value.expression.type === "JSXEmptyExpression" ? null : value.expression;
  }
  return value;
}

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow client network I/O that bypasses the environment's encrypted session; use environmentFetch.",
    },
    schema: [
      {
        type: "object",
        properties: { bufferedAmount: { type: "boolean" } },
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    const options = (context.options[0] ?? {}) as { readonly bufferedAmount?: boolean };
    const report = (node: ESTree.Node, message: string) => context.report({ node, message });

    return {
      CallExpression(node) {
        const name = globalName(node.callee);
        if (name === "fetch") {
          report(node.callee, "Use environmentFetch for environment requests, not fetch().");
          return;
        }
        if (name === "open" && node.callee.type === "Identifier") {
          if (looksLikeBlobUrl(node.arguments[0] as ESTree.Node | undefined)) {
            report(
              node.callee,
              "Do not open a blob: URL of environment bytes in a new window (it inherits this origin).",
            );
          }
          return;
        }
        if (node.callee.type !== "MemberExpression") return;
        const method = memberName(node.callee);
        const owner = objectName(node.callee);
        if (method === "sendBeacon") {
          report(node.callee, "sendBeacon bypasses the encrypted session; use environmentFetch.");
          return;
        }
        if (
          method === "downloadFileAsync" ||
          (owner === "FileSystem" &&
            (method === "downloadAsync" || method === "createDownloadResumable"))
        ) {
          report(
            node.callee,
            "Native downloads bypass the encrypted session; download through environmentFetch into the file cache.",
          );
        } else if (
          (method === "upload" && node.arguments.length <= 2) ||
          (method === "uploadAsync" && owner === "FileSystem")
        ) {
          // `file.upload(url, options)`; a JS callback such as `options.upload(request, signal,
          // onProgress)` is not native I/O.
          report(
            node.callee,
            "Native uploads bypass the encrypted session; upload through environmentFetch.",
          );
        } else if (method === "open" && owner !== null && GLOBAL_OBJECTS.has(owner)) {
          if (looksLikeBlobUrl(node.arguments[0] as ESTree.Node | undefined)) {
            report(
              node.callee,
              "Do not open a blob: URL of environment bytes in a new window (it inherits this origin).",
            );
          }
        }
      },
      NewExpression(node) {
        const name = globalName(node.callee);
        if (name === "WebSocket" || name === "EventSource" || name === "XMLHttpRequest") {
          report(
            node.callee,
            `new ${name}() bypasses the encrypted session; use environmentFetch or a channel.`,
          );
        }
      },
      MemberExpression(node) {
        if (options.bufferedAmount && memberName(node) === "bufferedAmount") {
          report(node, "E2E flow control is the session window; never read bufferedAmount.");
        }
      },
      ObjectPattern(node) {
        if (!options.bufferedAmount) return;
        for (const property of node.properties) {
          if (
            property.type === "Property" &&
            !property.computed &&
            property.key.type === "Identifier" &&
            property.key.name === "bufferedAmount"
          ) {
            report(property, "E2E flow control is the session window; never read bufferedAmount.");
          }
        }
      },
      BinaryExpression(node) {
        if (node.operator !== "+") return;
        // Checked once, at the outermost `+` of a chain.
        const parent = (node as { readonly parent?: ESTree.Node }).parent;
        if (parent?.type === "BinaryExpression" && parent.operator === "+") return;
        const text = concatenatedText(node);
        if (text !== null && plaintextPseudoOrigin(text)) {
          report(node, "The pseudo-origin is https only; an http:// form would leave the session.");
        }
      },
      Literal(node) {
        if (typeof node.value === "string" && plaintextPseudoOrigin(node.value)) {
          report(node, "The pseudo-origin is https only; an http:// form would leave the session.");
        }
      },
      TemplateLiteral(node) {
        const text = node.quasis.map((quasi) => quasi.value.cooked ?? quasi.value.raw).join("");
        if (plaintextPseudoOrigin(text)) {
          report(node, "The pseudo-origin is https only; an http:// form would leave the session.");
        }
      },
      JSXOpeningElement(node) {
        if (node.name.type !== "JSXIdentifier") return;
        if (node.name.name === "iframe") {
          const sandbox = jsxAttribute(node, "sandbox");
          const value = jsxValueExpression(sandbox);
          if (!sandbox) {
            report(
              node,
              "An iframe of environment content needs a sandbox without allow-same-origin.",
            );
          } else if (unsafeSandbox(value)) {
            report(
              sandbox,
              "Never sandbox environment content with allow-same-origin or an empty sandbox value.",
            );
          }
          return;
        }
        if (node.name.name !== "a") return;
        const target = jsxValueExpression(jsxAttribute(node, "target"));
        if (target?.type !== "Literal" || target.value !== "_blank") return;
        if (looksLikeBlobUrl(jsxValueExpression(jsxAttribute(node, "href")))) {
          report(node, 'Do not open a blob: URL of environment bytes with target="_blank".');
        }
      },
    };
  },
});
