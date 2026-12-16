import type { mountAttachmentComposer } from "./m3.js";

export type MountEditor = typeof mountAttachmentComposer;
export type EditorLoader = () => Promise<{ mountAttachmentComposer: MountEditor }>;

// Loader identity is controlled by the host. Never cache a draft, transport or DOM node.
const editors = new WeakMap<EditorLoader, Promise<MountEditor>>();
export function resolveEditor(load: EditorLoader): Promise<MountEditor> {
  const existing = editors.get(load);
  if (existing) return existing;
  const pending = Promise.resolve().then(() => load()).then(module => {
    if (typeof module.mountAttachmentComposer !== "function")
      throw Error("Missing attachment composer");
    return module.mountAttachmentComposer;
  });
  editors.set(load, pending);
  void pending.catch(() => editors.delete(load));
  return pending;
}
