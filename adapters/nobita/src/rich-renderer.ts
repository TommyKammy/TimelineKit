import { createElement } from "./dom.js";
import { normalizeRichData, type RichInline } from "@timelinekit/core/v2/rich";

/** Build DOM only from a validated canonical AST; unknown versions use plain text. */
export function renderRichBody(container: HTMLElement, body: {codec:string;formatVersion:number;data:unknown;plainText:string}): void {
  const validated = body.codec === "timelinekit.richtext" && body.formatVersion === 1 ? normalizeRichData(body.data) : null;
  container.replaceChildren();
  if (!validated?.ok || validated.value.plainText !== body.plainText) { container.textContent = body.plainText; return; }
  const appendInline = (parent: HTMLElement, children: readonly RichInline[]) => {
    for (const inline of children) {
      if (inline.type === "break") { parent.append(createElement("br")); continue; }
      let node: Node = document.createTextNode(inline.text);
      for (const mark of inline.marks) {
        const element = createElement(mark.type === "bold" ? "strong" : mark.type === "italic" ? "em" : "a");
        if (mark.type === "link") { (element as HTMLAnchorElement).href = mark.href; (element as HTMLAnchorElement).rel = "noopener noreferrer"; }
        element.append(node); node = element;
      }
      parent.append(node);
    }
  };
  for (const block of validated.value.data.blocks) {
    if (block.type === "paragraph") { const p = createElement("p"); appendInline(p,block.children); container.append(p); }
    else { const ul = createElement("ul"); for (const item of block.items) { const li = createElement("li"); appendInline(li,item.children); ul.append(li); } container.append(ul); }
  }
}
