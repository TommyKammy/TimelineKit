import { createElement } from "./dom.js";
import { normalizeRichData, type RichInline, type RichMark } from "@timelinekit/core/v2/rich";
import type { AnnotatedBody, Mention } from "@timelinekit/core/v2/attachments";
import { mentionRuns } from "./mention-runs.js";

/** Only callers that validated the AST and mention ranges can enter this renderer. */
export function appendBody(container: HTMLElement, body: AnnotatedBody, mentions: readonly Mention[] = []) {
  const runs = mentionRuns(mentions);
  const appendText = (parent: HTMLElement, text: string, marks: readonly RichMark[] = []) => {
    runs.text(text, (part, mention) => {
      let node: Node = document.createTextNode(part);
      if (mention) {
        const span = createElement("span", "timeline-mention");
        span.style.fontWeight = "600";
        span.style.textDecoration = "underline";
        span.append(node);
        node = span;
      }
      for (const mark of marks) {
        const el = createElement(mark.type === "bold" ? "strong" : mark.type === "italic" ? "em" : "a");
        if (mark.type === "link") {
          (el as HTMLAnchorElement).href = mark.href;
          (el as HTMLAnchorElement).rel = "noopener noreferrer";
        }
        el.append(node);
        node = el;
      }
      parent.append(node);
    });
  };
  function newline(parent: HTMLElement) {
    runs.newline();
    parent.append(createElement("br"));
  }
  function paragraph(parent: HTMLElement, children: readonly RichInline[]) {
    for (const node of children) {
      if (node.type === "break") newline(parent);
      else appendText(parent, node.text, node.marks);
    }
  }
  if (body.format === "plain") {
    body.text.split("\n").forEach((line, i) => {
      if (i) newline(container);
      appendText(container, line);
    });
    return;
  }
  body.data.blocks.forEach((block, index) => {
    if (index) runs.newline();
    if (block.type === "paragraph") {
      const p = createElement("p");
      paragraph(p, block.children);
      container.append(p);
    } else {
      const ul = createElement("ul");
      block.items.forEach((item, i) => {
        if (i) runs.newline();
        const li = createElement("li");
        paragraph(li, item.children);
        ul.append(li);
      });
      container.append(ul);
    }
  });
}

/** Build DOM only from a validated canonical AST; unknown versions use plain text. */
export function renderRichBody(container: HTMLElement, body: {codec:string;formatVersion:number;data:unknown;plainText:string}): void {
  const validated = body.codec === "timelinekit.richtext" && body.formatVersion === 1 ? normalizeRichData(body.data) : null;
  container.replaceChildren();
  if (!validated?.ok || validated.value.plainText !== body.plainText) {
    container.textContent = body.plainText;
    return;
  }
  appendBody(container, validated.value);
}
