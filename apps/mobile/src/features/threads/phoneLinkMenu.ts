/** Menu ids that start a new link (open the Link sheet). */
const LINK_START_IDS = new Set(["link-chat"]);

/**
 * The phone offers starting a link only when the server advertises `threadLinksRemote`: linking
 * two chats on the same computer adds nothing, since they can already message each other. Items
 * that show or end existing links stay, so a linked chat is never stranded.
 */
export function phoneLinkMenuEntries<
  T extends { readonly id: string; readonly children?: ReadonlyArray<T> },
>(items: ReadonlyArray<T>, remoteSupported: boolean): ReadonlyArray<T> {
  if (remoteSupported) return items;
  return items
    .filter((item) => !LINK_START_IDS.has(item.id))
    .map((item) =>
      item.children === undefined
        ? item
        : { ...item, children: phoneLinkMenuEntries(item.children, false) },
    );
}
