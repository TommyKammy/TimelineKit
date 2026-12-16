import type { createEditor } from "@nobita/element/lite";
type Editor = ReturnType<typeof createEditor>;
/** Bind the same input policy to both composers for this editor's lifetime. */
export function installComposerInput(
  root: ShadowRoot,
  signal: AbortSignal,
  getEditor: () => Editor | null,
  isLocked: () => boolean,
  setComposing: (active: boolean) => void,
): void {
  let composing = false;
  const capture = { capture: true, signal };
  // Nobita handles native input and shadow selections, including composed ranges.
  const body = root.querySelector<HTMLElement>('[role="textbox"][aria-multiline="true"]');
  if (body) {
    const previous = body.tabIndex;
    body.tabIndex = 0;
    body.addEventListener("focus", () => {
      const editor = getEditor();
      if (editor && !editor.store.selection) editor.focus();
    }, { signal });
    signal.addEventListener("abort", () => { body.tabIndex = previous; }, { once: true });
  }
  const block = (event: Event) => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  root.addEventListener("drop", block, capture);
  root.addEventListener("paste", (event) => {
    block(event);
    const editor = getEditor();
    const id = editor?.store.selection?.focus.blockId;
    if (!editor || !id || isLocked()) return;
    const data = (event as ClipboardEvent).clipboardData?.getData("text/plain") ?? "";
    editor.beforeInput(id, new InputEvent("beforeinput", {
      inputType: "insertText", data: data.replace(/\r\n?/g, "\n"), cancelable: true,
    }));
  }, capture);
  const composition = (event: Event) => {
    composing = event.type === "compositionstart";
    setComposing(composing);
  };
  root.addEventListener("compositionstart", composition, capture);
  root.addEventListener("compositionend", composition, capture);
  root.addEventListener("keydown", (event) => {
    if (!(event instanceof KeyboardEvent) || event.key !== "Tab" ||
        event.ctrlKey || event.metaKey || composing || event.isComposing || event.keyCode === 229) return;
    const target = event.composedPath()[0];
    if (target instanceof Node && root.contains(target)) event.stopPropagation();
  }, capture);
}
