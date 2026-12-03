import type { Doc, InlineRun } from "@nobita/core";
import type { RichData, RichInline } from "@timelinekit/core/v2/rich";
function inlines(runs: InlineRun[], allowMention: boolean): RichInline[] {
  const result: RichInline[] = [];
  for (const run of runs) {
    const marks = run.marks ?? {};
    if (
      Object.keys(marks).some(
        (key) =>
          ![
            "bold",
            "italic",
            "link",
            ...(allowMention ? ["mention"] : []),
          ].includes(key),
      )
    )
      throw Error("Unsupported mark");
    const canonical: (
      | { type: "bold" }
      | { type: "italic" }
      | { type: "link"; href: string }
    )[] = [];
    if (marks.bold) canonical.push({ type: "bold" });
    if (marks.italic) canonical.push({ type: "italic" });
    if (marks.link) canonical.push({ type: "link", href: marks.link });
    const parts = run.text.replace(/\r\n?/g, "\n").split("\n");
    parts.forEach((part, i) => {
      if (i) result.push({ type: "break" });
      if (part) result.push({ type: "text", text: part, marks: canonical });
    });
  }
  return result;
}
export function richDataFromDoc(doc: Doc, allowMention = false): RichData {
  if (doc.title || doc.icon) throw Error("Unsupported document metadata");
  const blocks: RichData["blocks"][number][] = [];
  for (const block of doc.blocks) {
    if (
      block.children.length ||
      Object.keys(block.props).length ||
      !["paragraph", "bulleted"].includes(block.type)
    )
      throw Error("Unsupported block");
    const paragraph = {
      type: "paragraph" as const,
      children: inlines(block.text, allowMention),
    };
    const last = blocks[blocks.length - 1];
    if (block.type === "bulleted") {
      if (last?.type === "bulletList") {
        blocks[blocks.length - 1] = {
          type: "bulletList",
          items: [...last.items, paragraph],
        };
      } else blocks.push({ type: "bulletList", items: [paragraph] });
    } else blocks.push(paragraph);
  }
  return { blocks };
}
