import { createElement } from "./dom.js";
import type { ReadonlyScope } from "@timelinekit/core";
import type { SyncEntry } from "@timelinekit/core/v2/sync";
import type { EditProjection } from "@timelinekit/core/v2/edits";
import { renderRichBody } from "./rich-renderer.js";
import {
  mountAttachmentProjection,
  renderAttachmentProjection,
} from "./attachment-renderer.js";
import type { AttachmentComposerTransport } from "./m3.js";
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
    head = createElement("div", "tkc-h"),
    actor = createElement("span", e.family === "comment" ? "tkc-who" : "tkc-act"),
    time = createElement("time", "tkc-t");
  element.dataset.contentState = e.contentState;
  actor.textContent = e.actor.label;
  time.dateTime = e.recordedAt;
  time.textContent = view?.format
    ? view.format.format(new Date(e.recordedAt))
    : e.recordedAt;
  head.append(actor, time);
  if (visible) {
    const audience = createElement("span", "tkc-aud");
    audience.dataset.a = e.audience;
    audience.textContent =
      e.audience === "internal"
        ? (view?.labels?.internal ?? "Internal note")
        : (view?.labels?.participants ?? "Participants");
    head.append(audience);
  }
  // A visible comment's summary repeats the row type; activity and restricted rows keep it.
  if (!visible || e.family !== "comment") {
    const summary = createElement("p", "tkc-sum");
    summary.textContent = e.summary;
    element.append(summary);
  }
  element.append(head);
  if (!visible) return null;
  const body = createElement("div", "tkc-b");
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
      const content = createElement("div");
      body.append(content);
      renderAttachmentProjection(content, projection);
      const files = createElement("ul");
      for (const file of companion.attachments) {
        const li = createElement("li");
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
      const p = createElement("p");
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
