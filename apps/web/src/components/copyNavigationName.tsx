import { writeTextToClipboard } from "../hooks/useCopyToClipboard";
import { usePrivacyLabel } from "../hooks/usePrivacyMode";
import { stackedThreadToast, toastManager } from "./ui/toast";

type Name = "Branch" | "Folder";

// What is copied is always the real name: only what shows is a stand-in, and the toast can
// outlive a change of the setting.
function CopiedName({ kind, value }: { kind: Name; value: string }) {
  return usePrivacyLabel()(kind, value, value);
}

export async function copyNavigationName(label: "Path" | "Branch" | "Branch name", value: string) {
  const kind = label === "Path" ? "Folder" : "Branch";
  const target = kind === "Folder" ? "workspace path" : "branch name";
  try {
    if (await writeTextToClipboard(value, target)) {
      toastManager.add({
        type: "success",
        title: `${label} copied`,
        description: <CopiedName kind={kind} value={value} />,
      });
    }
  } catch (error) {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: `Could not copy ${label.toLowerCase()}`,
        description: error instanceof Error ? error.message : "An error occurred.",
      }),
    );
  }
}
