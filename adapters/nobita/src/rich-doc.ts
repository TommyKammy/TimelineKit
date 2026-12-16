import { mentionRuns } from "./mention-runs.js";
import type { AnnotatedBody, Mention } from "@timelinekit/core/v2/attachments";
import type { Block, Doc, InlineRun } from "@nobita/core";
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

export function draftDoc(body: AnnotatedBody, mentions?: readonly Mention[]): Doc {
  const editing = mentions !== undefined;
  const prefix = editing ? "draft-" : "timeline-";
  const runs = mentionRuns(mentions ?? []);
  let count = 0;
  const split = (text: string, marks: InlineRun["marks"]) => {
    const result: InlineRun[] = [];
    runs.text(text, (part, mention) => {
      const next = { ...marks };
      if (mention) next.mention = { id: mention.userId, label: mention.label };
      result.push({ text: part, marks: next });
    });
    return result;
  };
  const make = (
    type: "paragraph" | "bulleted",
    children: readonly RichInline[],
  ): Block => ({
    id: prefix + ++count,
    type,
    props: {},
    children: [],
    text: children.flatMap((node) => {
      if (node.type === "break") {
        runs.newline();
        return [{ text: "\n" }];
      }
      const marks: NonNullable<InlineRun["marks"]> = {};
      for (const mark of node.marks) {
        if (mark.type === "bold") marks.bold = true;
        else if (mark.type === "italic") marks.italic = true;
        else if (mark.type === "link") marks.link = mark.href;
      }
      return split(node.text, marks);
    }),
  });
  let blocks: Block[];
  if (body.format === "plain")
    blocks = [
      {
        id: "draft-1",
        type: "paragraph",
        props: {},
        children: [],
        text: split(body.text, {}),
      },
    ];
  else {
    blocks = [];
    body.data.blocks.forEach((block, index) => {
      if (index) runs.newline();
      if (block.type === "paragraph")
        blocks.push(make("paragraph", block.children));
      else
        block.items.forEach((item, i) => {
          if (i) runs.newline();
          blocks.push(make("bulleted", item.children));
        });
    });
  }
  return { version: 1, id: editing ? "timeline-edit-draft" : "timeline-draft", title: "", blocks };
}
