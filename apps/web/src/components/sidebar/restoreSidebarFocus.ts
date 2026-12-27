/** Let the menu or dialog restore focus first. A vanished row needs a new target. */
export function restoreSidebarFocus(row: Element, list = row.closest('[data-sidebar="content"]')) {
  queueMicrotask(() => {
    if (!list?.isConnected || document.activeElement !== document.body || row.isConnected) return;
    const current = list.querySelector<HTMLElement>("[data-sidebar-thread-row][aria-current]");
    (current ?? list.querySelector<HTMLElement>("[data-sidebar-thread-row]"))?.focus({
      preventScroll: true,
    });
  });
}
