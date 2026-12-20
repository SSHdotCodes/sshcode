/**
 * Titles of `peerIds` among one environment's listed chats. Returns `previous` while those
 * titles hold, so a menu that labels linked chats ignores the streaming ticks that rewrite
 * every other chat's shell.
 */
export function linkedPeerTitles<Id extends string>(
  shells: ReadonlyArray<{
    readonly environmentId: string;
    readonly id: Id;
    readonly title: string;
  }>,
  environmentId: string,
  peerIds: ReadonlyArray<Id>,
  previous: ReadonlyMap<Id, string>,
): ReadonlyMap<Id, string> {
  const next = new Map<Id, string>();
  for (const shell of shells) {
    if (shell.environmentId === environmentId && peerIds.includes(shell.id)) {
      next.set(shell.id, shell.title);
    }
  }
  if (next.size === previous.size && [...next].every(([id, title]) => previous.get(id) === title)) {
    return previous;
  }
  return next;
}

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
