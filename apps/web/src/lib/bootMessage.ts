/**
 * Puts a few lines and one button on the boot splash, for what goes wrong before React replaces
 * it. Returns what brings the plain splash back; null when the splash is gone.
 */
export function showBootMessage(
  lines: ReadonlyArray<string>,
  button: { readonly label: string; readonly onClick: () => void },
): (() => void) | null {
  const bootShell = document.getElementById("boot-shell");
  if (!bootShell) return null;

  const content = document.createElement("div");
  content.id = "boot-error";
  content.setAttribute("role", "alert");
  for (const line of lines) {
    const paragraph = document.createElement("p");
    paragraph.textContent = line;
    content.append(paragraph);
  }
  const action = document.createElement("button");
  action.type = "button";
  action.textContent = button.label;
  action.addEventListener("click", button.onClick);
  content.append(action);

  const splash = [...bootShell.children];
  bootShell.replaceChildren(content);
  return () => {
    // Another message may have taken its place.
    if (content.parentElement === bootShell) bootShell.replaceChildren(...splash);
  };
}
