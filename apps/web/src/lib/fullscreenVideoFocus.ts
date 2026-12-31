/** Chromium leaves focus on the clicked player control, so Space would exit full screen again. */
export function installFullscreenVideoFocus() {
  let controls: AbortController | undefined;
  const onChange = () => {
    controls?.abort();
    const video = document.fullscreenElement;
    if (!(video instanceof HTMLVideoElement) || !video.controls) return;
    const focus = () => video.focus({ preventScroll: true });
    focus();
    // Native controls hide their clicks. Restore playback keys after using one, until
    // the person deliberately tabs to a control.
    controls = new AbortController();
    const { signal } = controls;
    for (const event of ["play", "pause", "seeked", "volumechange"]) {
      video.addEventListener(event, focus, { signal });
    }
    video.addEventListener(
      "keydown",
      (event) => {
        if (event.key === "Tab") controls?.abort();
      },
      { signal },
    );
  };
  document.addEventListener("fullscreenchange", onChange);
  return () => {
    controls?.abort();
    document.removeEventListener("fullscreenchange", onChange);
  };
}
