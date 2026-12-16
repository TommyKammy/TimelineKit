import { mountAttachmentComposer } from "./m3.js";
import { mountConversationView as mount } from "./conversation-view.js";
export type { ConversationTransport } from "./conversation-view.js";
export { createRetentionBudget, type RetentionBudget } from "./retention.js";

/** Original synchronous editor entry point. */
export function mountConversationView(
  container: HTMLElement,
  options: Omit<Parameters<typeof mount>[1], "loadEditor">,
) {
  return mount(container, options, mountAttachmentComposer);
}
