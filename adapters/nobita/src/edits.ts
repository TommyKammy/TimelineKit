import { mountAttachmentComposer } from "./m3.js";
import { mountEditView as mount } from "./edits-view.js";
export type { EditTransport } from "./edits-view.js";

/** Original synchronous editor entry point. */
export function mountEditView(
  container: HTMLElement,
  options: Omit<Parameters<typeof mount>[1], "loadEditor">,
) {
  return mount(container, options, mountAttachmentComposer);
}
