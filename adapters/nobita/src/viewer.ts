/** No editor imports or custom element registration on the display path. */
export { renderRichBody } from "./rich-renderer.js";
export * from "./attachment-renderer.js";
export type { EditorLoader } from "./editor-loader.js";
export type { AttachmentComposerTransport } from "./m3.js";
export { createRetentionBudget, type RetentionBudget } from "./retention.js";
export type { ConversationTransport } from "./conversation-view.js";
export type { EditTransport } from "./edits-view.js";
import { mountConversationView as conversation } from "./conversation-view.js";
import { mountEditView as edit } from "./edits-view.js";

export function mountConversationView(
  container: HTMLElement,
  options: Parameters<typeof conversation>[1],
) {
  return conversation(container, options);
}

export function mountEditView(
  container: HTMLElement,
  options: Parameters<typeof edit>[1],
) {
  return edit(container, options);
}
