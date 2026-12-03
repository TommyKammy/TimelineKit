/** Let the browser move focus out of the embedded editor on ordinary Tab. */
export function allowEditorTab(
  root: ShadowRoot,
  signal: AbortSignal,
  ensureCaret: () => void,
): void {
  const body = root.querySelector<HTMLElement>(
    '[role="textbox"][aria-multiline="true"]',
  );
  if (body) {
    const previousTabIndex = body.tabIndex;
    body.tabIndex = 0;
    body.addEventListener("focus", ensureCaret, { signal });
    signal.addEventListener(
      "abort",
      () => {
        body.tabIndex = previousTabIndex;
      },
      { once: true },
    );
  }
  let composing = false;
  root.addEventListener(
    "compositionstart",
    () => {
      composing = true;
    },
    { capture: true, signal },
  );
  root.addEventListener(
    "compositionend",
    () => {
      composing = false;
    },
    { capture: true, signal },
  );
  root.addEventListener(
    "keydown",
    (event) => {
      if (!(event instanceof KeyboardEvent)) return;
      if (
        event.key !== "Tab" ||
        event.ctrlKey ||
        event.metaKey ||
        composing ||
        event.isComposing ||
        event.keyCode === 229
      )
        return;
      const target = event.composedPath()[0];
      if (target instanceof Node && root.contains(target))
        event.stopPropagation();
    },
    { capture: true, signal },
  );
}
