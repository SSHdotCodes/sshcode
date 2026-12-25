const NAMED_BY_CONTENT = new Set([
  "button",
  "checkbox",
  "link",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "radio",
  "switch",
  "tab",
  "treeitem",
]);
const NAMED_BY_LABEL = new Set([
  "alertdialog",
  "combobox",
  "dialog",
  "grid",
  "searchbox",
  "slider",
  "spinbutton",
  "textbox",
  "tree",
]);
/**
 * A screen reader reads these as one thing, so what stands inside can never be reached. An option
 * is left out: a model in the picker still holds its star and its grip.
 */
const HOLDS_NO_CONTROLS =
  "button, [role=button], [role=checkbox], [role=menuitem], [role=menuitemcheckbox], [role=menuitemradio], [role=radio], [role=switch], [role=tab]";
const CONTROL =
  "a[href], button, input:not([type=hidden]), select, textarea, [contenteditable=true], [tabindex]";
const NOT_SHOWN = "[aria-hidden=true], [hidden], [inert], .hidden";

const INPUT_ROLES: Readonly<Record<string, string>> = {
  button: "button",
  checkbox: "checkbox",
  image: "button",
  number: "spinbutton",
  radio: "radio",
  range: "slider",
  reset: "button",
  search: "searchbox",
  submit: "button",
};

function roleOf(element: Element): string | null {
  const role = element.getAttribute("role");
  if (role) return role;
  if (element instanceof HTMLButtonElement) return "button";
  if (element instanceof HTMLAnchorElement) return element.hasAttribute("href") ? "link" : null;
  if (element instanceof HTMLTextAreaElement) return "textbox";
  if (element instanceof HTMLSelectElement) return "combobox";
  if (element instanceof HTMLInputElement) return INPUT_ROLES[element.type] ?? "textbox";
  return null;
}

/** What a screen reader takes from inside an element: words, picture texts and labels. */
function contentName(element: Element): string {
  let name = "";
  for (const node of element.childNodes) {
    if (node instanceof Text) name += node.data;
    if (!(node instanceof Element) || node.matches(NOT_SHOWN)) continue;
    name += ` ${node.getAttribute("aria-label") ?? node.getAttribute("alt") ?? contentName(node)} `;
  }
  return name.trim();
}

function nameOf(element: Element, role: string): string {
  const labelledBy = (element.getAttribute("aria-labelledby") ?? "")
    .split(/\s+/u)
    .map((id) => {
      const label = id && element.ownerDocument.getElementById(id);
      return label ? (label.getAttribute("aria-label") ?? contentName(label)) : "";
    })
    .join(" ")
    .trim();
  if (labelledBy) return labelledBy;
  const label = element.getAttribute("aria-label")?.trim();
  if (label) return label;
  if ("labels" in element) {
    for (const each of (element.labels as NodeListOf<HTMLLabelElement> | null) ?? []) {
      const text = contentName(each);
      if (text) return text;
    }
  }
  const spare = ["title", "placeholder", "alt", ...(role === "button" ? ["value"] : [])];
  for (const attribute of spare) {
    const text = element.getAttribute(attribute)?.trim();
    if (text) return text;
  }
  return NAMED_BY_CONTENT.has(role) ? contentName(element) : "";
}

function show(element: Element): string {
  const tag = element.cloneNode(false) as Element;
  tag.removeAttribute("class");
  tag.removeAttribute("style");
  return tag.outerHTML.replace(/<\/[^>]+>$/u, "").slice(0, 200);
}

/**
 * What keeps a person with a screen reader from using the drawn page, one line per fault:
 * a control or dialog without a name, a control inside another one, a name that no screen
 * reader says, and a search box that does not tell whether its list is open.
 */
export function accessibilityFaults(root: ParentNode): string[] {
  const faults: string[] = [];
  for (const element of root.querySelectorAll("a, button, input, select, textarea, [role]")) {
    const role = roleOf(element);
    // An element without a class is a test's own stand-in, not something the app drew.
    if (role === null || !element.classList.length || element.closest(NOT_SHOWN)) continue;
    if (element instanceof HTMLInputElement && element.type === "hidden") continue;
    if ((NAMED_BY_CONTENT.has(role) || NAMED_BY_LABEL.has(role)) && !nameOf(element, role)) {
      faults.push(`This ${role} has no name, give it an aria-label: ${show(element)}`);
    }
    if (role === "combobox" && !(element instanceof HTMLSelectElement)) {
      if (!element.hasAttribute("aria-expanded")) {
        faults.push(`This combobox needs aria-expanded: ${show(element)}`);
      }
    }
    if (element.matches(HOLDS_NO_CONTROLS)) {
      const inner = [...element.querySelectorAll(CONTROL)].find(
        (control) => !control.closest(NOT_SHOWN),
      );
      if (inner) {
        faults.push(
          `A control inside a control cannot be reached, put it beside ${show(element)}: ${show(inner)}`,
        );
      }
    }
  }
  for (const element of root.querySelectorAll(
    "div[aria-label]:not([contenteditable]), span[aria-label]",
  )) {
    if (element.hasAttribute("role") || element.closest(NOT_SHOWN)) continue;
    if (!element.classList.length) continue;
    faults.push(
      `Without a role nothing says this name, add one such as img or group: ${show(element)}`,
    );
  }
  return [...new Set(faults)];
}
