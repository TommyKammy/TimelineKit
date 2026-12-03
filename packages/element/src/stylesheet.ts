/**
 * Strict-CSP style attachment for the standard timeline.
 *
 * Real browsers get `TIMELINE_CSS` as one constructed `CSSStyleSheet` per
 * document, adopted by every timeline shadow root in that document. No
 * `<style>` element, `style` attribute, or Trusted Types sink is created, so
 * a page served with `default-src 'self'` (no `'unsafe-inline'`) renders the
 * timeline fully styled without a `securitypolicyviolation`.
 *
 * Adoption is reference-counted per shadow root, and only this module's own
 * sheet is added or removed: sheets a host adopted on the same root are kept
 * and stay after the standard sheet in the cascade.
 * A runtime that is torn down while a newer runtime already adopted the same
 * root (for example a host re-appending `<timeline-kit>` from a synchronous
 * teardown callback) therefore never strips the newer connection's styles.
 *
 * The `<style>` fallback exists only for DOM implementations without
 * constructable stylesheets (unit-test DOMs). It is not used by Chromium,
 * Firefox, or WebKit.
 */

import { TIMELINE_CSS } from './styles.js';

export type TimelineStyleHandle = {
  /** Idempotent. Detaches this owner's reference to the shared sheet. */
  release(): void;
};

const sheets = new WeakMap<Document, CSSStyleSheet>();
const owners = new WeakMap<ShadowRoot, number>();

function sharedSheet(doc: Document): CSSStyleSheet | null {
  const cached = sheets.get(doc);
  if (cached) {
    return cached;
  }
  const Sheet = doc.defaultView?.CSSStyleSheet;
  if (
    typeof Sheet !== 'function' ||
    typeof Sheet.prototype.replaceSync !== 'function'
  ) {
    return null;
  }
  const sheet = new Sheet();
  sheet.replaceSync(TIMELINE_CSS);
  sheets.set(doc, sheet);
  return sheet;
}

function adoptSheet(shadow: ShadowRoot): TimelineStyleHandle | null {
  if (!('adoptedStyleSheets' in shadow)) {
    return null;
  }
  const sheet = sharedSheet(shadow.ownerDocument);
  if (!sheet) {
    return null;
  }
  if (!shadow.adoptedStyleSheets.includes(sheet)) {
    // Always first: sheets a host adopted on the same root keep cascade
    // precedence over the defaults, also after a disconnect/reconnect.
    shadow.adoptedStyleSheets = [sheet, ...shadow.adoptedStyleSheets];
  }
  owners.set(shadow, (owners.get(shadow) ?? 0) + 1);
  let released = false;
  return {
    release() {
      if (released) {
        return;
      }
      released = true;
      const remaining = (owners.get(shadow) ?? 1) - 1;
      if (remaining > 0) {
        owners.set(shadow, remaining);
        return;
      }
      owners.delete(shadow);
      try {
        shadow.adoptedStyleSheets = shadow.adoptedStyleSheets.filter(
          (candidate) => candidate !== sheet,
        );
      } catch {
        // A detached or foreign root keeps its sheets; nothing else to undo.
      }
    },
  };
}

/** Attaches the standard timeline styles to `shadow` and returns their owner handle. */
export function adoptTimelineStyles(shadow: ShadowRoot): TimelineStyleHandle {
  try {
    const adopted = adoptSheet(shadow);
    if (adopted) {
      return adopted;
    }
  } catch {
    // Fall through to the unit-test DOM fallback below.
  }
  const style = shadow.ownerDocument.createElement('style');
  style.textContent = TIMELINE_CSS;
  shadow.prepend(style);
  return {
    release() {
      style.remove();
    },
  };
}
