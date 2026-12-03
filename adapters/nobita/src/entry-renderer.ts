import type { ReadonlyScope } from "@timelinekit/core";
import type { SyncEntry } from "@timelinekit/core/v2/sync";
import type { EditProjection } from "@timelinekit/core/v2/edits";
import { renderRichBody } from "./index.js";
import {
  mountAttachmentProjection,
  renderAttachmentProjection,
  type AttachmentComposerTransport,
} from "./m3.js";
export function renderTimelineEntry(
  element: HTMLElement,
  item: SyncEntry,
  companion: EditProjection | undefined,
  scope: ReadonlyScope,
  attachments: AttachmentComposerTransport | undefined,
  onAccessLost: () => void,
): { destroy(): void } | null {
  let disposable: { destroy(): void } | null = null;
  const e = item.entry;
  element.dataset.contentState = e.contentState;
  const summary = document.createElement("div");
  summary.textContent = e.summary;
  const time = document.createElement("time");
  time.dateTime = e.recordedAt;
  time.textContent = e.recordedAt;
  const actor = document.createElement("span");
  actor.textContent = e.actor.label;
  element.append(summary, actor, time);
  if (e.contentState !== "visible") return null;
  const body = document.createElement("div");
  element.append(body);
  if (
    companion?.contentState === "visible" &&
    companion.body.format !== "unsupported"
  ) {
    const projection = {
      schemaVersion: 2,
      scope: companion.scope,
      accessVersion: companion.accessVersion,
      entryId: companion.entryId,
      body: companion.body,
      attachments: companion.attachments,
      mentions: companion.mentions,
    };
    if (attachments)
      disposable = mountAttachmentProjection(body, {
        scope: scope,
        accessVersion: companion.accessVersion,
        projection,
        transport: attachments,
        onAccessLost,
      });
    else {
      const content = document.createElement("div");
      body.append(content);
      renderAttachmentProjection(content, projection);
      const files = document.createElement("ul");
      for (const file of companion.attachments) {
        const li = document.createElement("li");
        li.textContent = file.name;
        files.append(li);
      }
      body.append(files);
    }
  } else if (e.content.kind === "comment" || e.content.kind === "activity") {
    const content = e.content.body;
    if (content) {
      if (content.format === "plain") body.textContent = content.text;
      else renderRichBody(body, content);
    }
  } else
    for (const change of e.content.changes) {
      const p = document.createElement("p");
      const value = (v: typeof change.before) =>
        v.state === "value"
          ? v.value === null
            ? "null"
            : v.value === ""
              ? '""'
              : String(v.value)
          : v.state;
      p.textContent = `${change.label}: ${value(change.before)} → ${value(change.after)}`;
      body.append(p);
    }
  return disposable;
}
