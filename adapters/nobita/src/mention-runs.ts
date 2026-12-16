import type { Mention } from "@timelinekit/core/v2/attachments";

/** Validated mentions are ordered, disjoint and indexed by Unicode code point.
 * Keep the offset across inline marks, line breaks and paragraph boundaries. */
export function mentionRuns(mentions: readonly Mention[]) {
  let offset = 0, index = 0;
  return {
    newline() { offset++; },
    text(text: string, emit: (part: string, mention?: Mention) => void) {
      if (!text) return;
      if (index === mentions.length) return emit(text);
      const points = [...text];
      for (let i = 0; i < points.length;) {
        while (index < mentions.length && mentions[index]!.end <= offset) index++;
        const item = mentions[index];
        if (!item) return emit(points.slice(i).join(""));
        const inside = item.start <= offset;
        const length = Math.min(points.length - i, (inside ? item.end : item.start) - offset);
        if (!(length > 0)) throw Error("Invalid mention range");
        emit(points.slice(i, i + length).join(""), inside ? item : undefined);
        i += length;
        offset += length;
      }
    },
  };
}
