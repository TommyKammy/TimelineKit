import { findBlock, setBlockText, sliceRuns } from "@nobita/core";
import type { createEditor } from "@nobita/element";
import { allowEditorTab } from "./editor-keyboard.js";
type Editor = ReturnType<typeof createEditor>;
/** Bind the same input policy to both composers for this editor's lifetime. */
export function installComposerInput(
  root: ShadowRoot,
  signal: AbortSignal,
  getEditor: () => Editor | null,
  isLocked: () => boolean,
  setComposing: (active: boolean) => void,
  onInsert?: (info: {
    blockId: string;
    start: number;
    end: number;
    text: string;
    next: string;
  }) => void,
): void {
  const capture = { capture: true, signal };
  allowEditorTab(root, signal, () => {
    const editor = getEditor();
    if (editor && !editor.store.selection) editor.focus();
  });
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
  root.addEventListener("compositionstart", () => setComposing(true), capture);
  root.addEventListener("compositionend", () => setComposing(false), capture);
  // Some shadow hosts retarget document selection outside the editor. In that
  // case the native beforeinput range is the reliable caret source.
  root.addEventListener(
    "beforeinput",
    (event) => {
      const input = event as InputEvent;
      const editor = getEditor();
      if (
        !editor ||
        isLocked() ||
        input.isComposing ||
        input.inputType !== "insertText" ||
        !input.data
      )
        return;
      const shadowSelection = (
        root as ShadowRoot & { getSelection?: () => Selection | null }
      ).getSelection?.();
      const selection = shadowSelection ?? document.getSelection();
      if (selection?.anchorNode && root.contains(selection.anchorNode)) return;
      const range = input.getTargetRanges()[0];
      if (
        !range ||
        !root.contains(range.startContainer) ||
        !root.contains(range.endContainer)
      )
        return;
      const element = (node: Node) =>
        node instanceof Element ? node : node.parentElement;
      const startBlock = element(range.startContainer)?.closest<HTMLElement>(
        "[data-block-id]",
      );
      const endBlock = element(range.endContainer)?.closest<HTMLElement>(
        "[data-block-id]",
      );
      if (!startBlock || startBlock !== endBlock) return;
      const textElement = startBlock.querySelector<HTMLElement>(".nb-text");
      const blockId = startBlock.dataset.blockId;
      const block = blockId
        ? findBlock(editor.getDoc().blocks, blockId)
        : undefined;
      if (
        !textElement ||
        !block ||
        !textElement.contains(range.startContainer) ||
        !textElement.contains(range.endContainer)
      )
        return;
      const offset = (node: Node, position: number) => {
        const r = document.createRange();
        r.selectNodeContents(textElement);
        r.setEnd(node, position);
        return r.toString().length;
      };
      const start = offset(range.startContainer, range.startOffset),
        end = offset(range.endContainer, range.endOffset);
      const text = block.text.map((run) => run.text).join("");
      if (start > end || end > text.length) return;
      input.preventDefault();
      input.stopImmediatePropagation();
      const next = input.data.replace(/\r\n?/g, "\n");
      const runs = [
        ...sliceRuns(block.text, 0, start),
        { text: next },
        ...sliceRuns(block.text, end, text.length),
      ];
      editor.setDoc(setBlockText(editor.getDoc(), block.id, runs), {
        history: true,
      });
      editor.focus(block.id, start + next.length);
      onInsert?.({ blockId: block.id, start, end, text, next });
    },
    capture,
  );
}
