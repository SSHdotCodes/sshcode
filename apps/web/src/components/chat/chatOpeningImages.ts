import { openingImageResources, openingImageRows } from "@t3tools/client-runtime/thread-media";
import {
  AuthFilesystemReadScope,
  type OrchestrationV2ThreadProjection,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { assetEnvironment } from "../../state/assets";
import { readProject } from "../../state/entities";
import { readEnvironmentScope } from "../../state/session";
import { waitForAtomValue } from "../../state/waitForAtomValue";

/** A few image headers for the last screen. Never walk the whole history or download an image. */
export async function prepareChatImages(
  ref: ScopedThreadRef,
  projection: OrchestrationV2ThreadProjection,
  signal?: AbortSignal,
) {
  if (signal?.aborted) return;
  const visibleTurnItems = openingImageRows(projection);
  if (!visibleTurnItems.length || !readEnvironmentScope(ref.environmentId, AuthFilesystemReadScope))
    return;
  const { environmentId, threadId } = ref;
  const workspaceRoot =
    projection.thread.worktreePath ??
    readProject({ environmentId, projectId: projection.thread.projectId })?.workspaceRoot;
  const resources = openingImageResources(
    { visibleTurnItems, messages: projection.messages },
    threadId,
    workspaceRoot,
  );
  // Use the same scoped query as ChatMarkdownAssetImage. Its result includes the pixel
  // dimensions, so the slot already has the right aspect ratio before the first layout.
  await Promise.all(
    resources.map((resource) => {
      const atom = assetEnvironment.createUrl({ environmentId, input: { resource } });
      // Signed link views expire as soon as the last reader leaves. A hidden
      // Activity or an incoming route has no subscribers until the view appears.
      signal?.addEventListener("abort", appAtomRegistry.mount(atom), { once: true });
      // Start fetching the URL, but a size in the history already settles the layout.
      if (
        projection.openingImages?.some(
          (image) => image.messageId === resource.scope && image.path === resource.path,
        )
      )
        return;
      return waitForAtomValue({
        atom,
        registry: appAtomRegistry,
        predicate: (result) => !AsyncResult.isInitial(result),
        timeoutMs: 50,
      });
    }),
  );
}
