import { actionButton, createElement } from "./dom.js";
import type { ReadonlyScope } from "@timelinekit/core";
import type { RichInline } from "@timelinekit/core/v2/rich";
import { validateAttachmentProjection, type AttachmentView } from "@timelinekit/core/v2/attachments";
import type { AttachmentComposerTransport } from "./m3.js";
import { sameScope, authError } from "./access.js";

/** Download only after the host reauthorizes the attachment in its parent entry. */
export async function downloadAttachment(
  transport: AttachmentComposerTransport,
  entryId: string,
  attachment: AttachmentView,
  signal?: AbortSignal,
): Promise<void> {
  const blob = await transport.download(
    entryId,
    attachment.attachmentId,
    signal,
  );
  if (signal?.aborted) return;
  const url = URL.createObjectURL(blob);
  try {
    const link = createElement("a");
    link.href = url;
    link.download = attachment.name;
    link.click();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}

/** Render authorized attachment metadata and provide revocable user-initiated downloads. */
export function mountAttachmentDownloads(
  container: HTMLElement,
  options: {
    projection: unknown;
    scope: ReadonlyScope;
    accessVersion: string;
    transport: AttachmentComposerTransport;
    onAccessLost?(): void;
    downloadLabel?: string;
  },
) {
  const checked = validateAttachmentProjection(options.projection);
  if (
    !checked.ok ||
    !sameScope(checked.value.scope, options.scope) ||
    checked.value.accessVersion !== options.accessVersion
  )
    throw Error("Invalid attachment projection");
  let alive = true;
  const pending = new Set<AbortController>();
  const list = createElement("ul");
  container.append(list);
  const destroy = (notify: boolean) => {
    if (!alive) return;
    alive = false;
    for (const c of pending) c.abort();
    pending.clear();
    list.remove();
    if (notify) options.onAccessLost?.();
  };
  for (const attachment of checked.value.attachments) {
    const li = createElement("li");
    const name = createElement("span");
    name.textContent = attachment.name;
    const button = actionButton(options.downloadLabel ?? "Download");
    button.addEventListener("click", () => {
      if (!alive) return;
      const c = new AbortController();
      pending.add(c);
      button.disabled = true;
      void (async () => {
        try {
          const blob = await options.transport.download(
            checked.value.entryId,
            attachment.attachmentId,
            c.signal,
          );
          if (!alive || c.signal.aborted) return;
          const url = URL.createObjectURL(blob);
          try {
            const a = createElement("a");
            a.href = url;
            a.download = attachment.name;
            a.click();
          } finally {
            setTimeout(() => URL.revokeObjectURL(url), 0);
          }
        } catch (e) {
          if (alive && authError(e)) destroy(true);
        } finally {
          pending.delete(c);
          if (alive) button.disabled = false;
        }
      })();
    });
    li.append(name, button);
    list.append(li);
  }
  return Object.freeze({
    destroy: () => destroy(false),
    updateAccessVersion: (version: string) => {
      if (version !== options.accessVersion) destroy(true);
    },
  });
}

/** Render validated projection text and distinguish confirmed mentions without exposing IDs. */
export function renderAttachmentProjection(
  container: HTMLElement,
  input: unknown,
): boolean {
  const checked = validateAttachmentProjection(input);
  container.replaceChildren();
  if (!checked.ok) return false;
  const projection = checked.value;
  let offset = 0;
  const appendText = (
    parent: HTMLElement,
    text: string,
    marks: readonly { type: string; href?: string }[] = [],
  ) => {
    const points = [...text];
    let i = 0;
    while (i < points.length) {
      const mention = projection.mentions.find(
        (m) => m.start <= offset && offset < m.end,
      );
      let end = i + 1;
      while (end < points.length) {
        const nextOffset = offset + (end - i);
        const next = projection.mentions.find(
          (m) => m.start <= nextOffset && nextOffset < m.end,
        );
        if (next !== mention) break;
        end++;
      }
      let node: Node = document.createTextNode(points.slice(i, end).join(""));
      if (mention) {
        const span = createElement("span", "timeline-mention");
        span.style.fontWeight = "600";
        span.style.textDecoration = "underline";
        span.append(node);
        node = span;
      }
      for (const mark of marks) {
        const element = createElement(
          mark.type === "bold" ? "strong" : mark.type === "italic" ? "em" : "a",
        );
        if (mark.type === "link" && mark.href) {
          (element as HTMLAnchorElement).href = mark.href;
          (element as HTMLAnchorElement).rel = "noopener noreferrer";
        }
        element.append(node);
        node = element;
      }
      parent.append(node);
      offset += end - i;
      i = end;
    }
  };
  const appendInline = (parent: HTMLElement, inline: readonly RichInline[]) => {
    for (const node of inline) {
      if (node.type === "break") {
        parent.append(createElement("br"));
        offset++;
      } else appendText(parent, node.text, node.marks);
    }
  };
  if (projection.body.format === "plain") {
    projection.body.text.split("\n").forEach((line, i) => {
      if (i) {
        container.append(createElement("br"));
        offset++;
      }
      appendText(container, line);
    });
  } else {
    projection.body.data.blocks.forEach((block, blockIndex) => {
      if (blockIndex) offset++;
      if (block.type === "paragraph") {
        const p = createElement("p");
        appendInline(p, block.children);
        container.append(p);
      } else {
        const ul = createElement("ul");
        block.items.forEach((item, index) => {
          if (index) offset++;
          const li = createElement("li");
          appendInline(li, item.children);
          ul.append(li);
        });
        container.append(ul);
      }
    });
  }
  return true;
}

/** Mount a revocable projection view for one authorized access generation. */
export function mountAttachmentProjection(
  container: HTMLElement,
  options: {
    projection: unknown;
    scope: ReadonlyScope;
    accessVersion: string;
    transport: AttachmentComposerTransport;
    onAccessLost?(): void;
    downloadLabel?: string;
  },
) {
  const wrapper = createElement("div");
  const body = createElement("div");
  const files = createElement("div");
  if (!renderAttachmentProjection(body, options.projection))
    throw Error("Invalid attachment projection");
  wrapper.append(body, files);
  let alive = true;
  let downloads: ReturnType<typeof mountAttachmentDownloads>;
  const revoke = (notify: boolean) => {
    if (!alive) return;
    alive = false;
    downloads.destroy();
    body.replaceChildren();
    wrapper.remove();
    if (notify) options.onAccessLost?.();
  };
  downloads = mountAttachmentDownloads(files, {
    ...options,
    onAccessLost: () => revoke(true),
  });
  container.append(wrapper);
  return Object.freeze({
    destroy: () => revoke(false),
    updateAccessVersion: (version: string) => {
      if (version !== options.accessVersion) revoke(true);
    },
  });
}
