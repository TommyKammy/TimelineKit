import type { ReadonlyScope } from "@timelinekit/core";
import type { SyncEntry } from "@timelinekit/core/v2/sync";
import type { EditProjection } from "@timelinekit/core/v2/edits";
import { renderRichBody } from "./index.js";
import {
  mountAttachmentProjection,
  renderAttachmentProjection,
  type AttachmentComposerTransport,
} from "./m3.js";
/** Display settings shared by the views that render projected entries. */
export type EntryView = {
  format?: Intl.DateTimeFormat;
  labels?: { participants?: string; internal?: string } | undefined;
};
export function renderTimelineEntry(
  element: HTMLElement,
  item: SyncEntry,
  companion: EditProjection | undefined,
  scope: ReadonlyScope,
  attachments: AttachmentComposerTransport | undefined,
  onAccessLost: () => void,
  view?: EntryView,
): { destroy(): void } | null {
  let disposable: { destroy(): void } | null = null;
  const e = item.entry,
    visible = e.contentState === "visible",
    head = document.createElement("div"),
    actor = document.createElement("span"),
    time = document.createElement("time");
  element.dataset.contentState = e.contentState;
  head.className = "tkc-h";
  actor.className = e.family === "comment" ? "tkc-who" : "tkc-act";
  actor.textContent = e.actor.label;
  time.className = "tkc-t";
  time.dateTime = e.recordedAt;
  time.textContent = view?.format
    ? view.format.format(new Date(e.recordedAt))
    : e.recordedAt;
  head.append(actor, time);
  if (visible) {
    const audience = document.createElement("span");
    audience.className = "tkc-aud";
    audience.dataset.a = e.audience;
    audience.textContent =
      e.audience === "internal"
        ? (view?.labels?.internal ?? "Internal note")
        : (view?.labels?.participants ?? "Participants");
    head.append(audience);
  }
  // A visible comment's summary repeats the row type; activity and restricted rows keep it.
  if (!visible || e.family !== "comment") {
    const summary = document.createElement("p");
    summary.className = "tkc-sum";
    summary.textContent = e.summary;
    element.append(summary);
  }
  element.append(head);
  if (!visible) return null;
  const body = document.createElement("div");
  body.className = "tkc-b";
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
      if (content.format === "plain") {
        body.dataset.plain = "";
        body.textContent = content.text;
      }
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
