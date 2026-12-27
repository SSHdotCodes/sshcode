// @effect-diagnostics nodeBuiltinImport:off - Build configuration uses Vite's module paths.
import * as NodeURL from "node:url";
import { normalizePath } from "vite-plus";

import { iconChunk } from "./iconChunk";

type ModuleGraph = {
  getModuleInfo(id: string): { readonly importedIds: readonly string[] } | null;
};

function staticImports(graph: ModuleGraph, source: string) {
  const seen = new Set<string>();
  function visit(id: string) {
    if (seen.has(id)) return;
    seen.add(id);
    for (const child of graph.getModuleInfo(id)?.importedIds ?? []) visit(child);
  }
  visit(normalizePath(NodeURL.fileURLToPath(new URL(source, import.meta.url))));
  return seen;
}

// Shared modules used by different lazy routes otherwise become dozens of small files.
// Group only code both windows already load. The splash must still handle a failed
// import, and the phone's autocorrect page must not import the rest of the app.
function sharedWindowImports(graph: ModuleGraph) {
  const main = staticImports(graph, "../src/main.tsx");
  const chat = staticImports(graph, "../src/chatWindow/main.tsx");
  const boot = staticImports(graph, "../index.html");
  const phone = staticImports(graph, "../autocorrect-host.html");
  return new Set([...main].filter((id) => chat.has(id) && !boot.has(id) && !phone.has(id)));
}

export function windowChunks() {
  const packages = normalizePath(
    NodeURL.fileURLToPath(new URL("../../../packages/", import.meta.url)),
  );
  let shared: Set<string> | undefined;
  return [
    iconChunk,
    {
      debugName: "shared window imports",
      name(id: string, graph: ModuleGraph) {
        shared ??= sharedWindowImports(graph);
        if (!shared.has(id)) return null;
        // One large script delays even a cached reload. Let the browser parse
        // the UI, client runtime and libraries in parallel. Keep the remaining
        // packages in their natural chunks, including the session box models.
        if (id.includes("/node_modules/")) return "window-libs";
        if (id.startsWith(`${packages}client-runtime/`)) return "window-runtime";
        return id.startsWith(packages) ? null : "window";
      },
      includeDependenciesRecursively: false,
    },
  ];
}
