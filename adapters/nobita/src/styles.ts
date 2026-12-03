/**
 * Shared layout for the optional conversation, sync and search views.
 *
 * Colours and font inherit from the host and read the public `--timeline-*`
 * variables first, so the embedding page's theme stays in effect. The sheet is
 * adopted as a constructed stylesheet: no `<style>` element, inline style
 * attribute or Trusted Types sink is involved.
 */
const CSS =
  ".tkc{--a:var(--timeline-accent,LinkText);--b:var(--timeline-border,#8886);color:var(--timeline-text);font-family:var(--timeline-font-family);line-height:1.5;overflow-wrap:anywhere}" +
  ".tkc *{min-width:0;box-sizing:border-box}.tkc :disabled{opacity:.6}" +
  ".tkc button,.tkc input{font:inherit;font-size:.875em;color:inherit;background:none;border:1px solid var(--b);border-radius:6px}.tkc input{flex:1 1 8em;max-width:100%}" +
  ".tkc-bar,.tkc-c>div,.tkc form,.tkc-list>li,.tkc-h,.tkc-rx{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px}" +
  ".tkc-list,.tkc-r{list-style:none;padding:0;display:grid;gap:8px}" +
  ".tkc-list>li{padding:8px;border:1px solid var(--b);border-radius:8px}" +
  ".tkc-list>li>:not(button,.tkc-rx),.tkc-c>div>:first-child,.tkc label{flex:1 0 100%}" +
  ".tkc-n,.tkc summary,.tkc-g,.tkc-list>[data-edge]:before{color:var(--a);font-weight:700}" +
  ".tkc-st,.tkc-t,.tkc-act,.tkc-aud,.tkc .tkc-k{font-size:.8125em;opacity:.8}" +
  ".tkc-list>[data-audience=internal]{background:var(--timeline-internal-background,#88f2)}" +
  ".tkc-list>:not([data-content-state=visible]){border-style:dashed}.tkc-list>[data-unread]{border-left:3px solid var(--a)}" +
  ".tkc-list>[data-edge]:before{content:attr(data-edge-label);flex:1 0 100%;font-size:.8125em;border-bottom:2px solid}" +
  ".tkc-list>[data-edge=after]:before{order:9;border-width:2px 0 0}" +
  ".tkc-who{font-weight:700}.tkc-aud{border:1px solid;border-radius:9em;padding:0 6px}.tkc-aud[data-a=internal]{color:var(--a);opacity:1}" +
  ".tkc-b[data-plain]{white-space:pre-wrap}.tkc [aria-pressed=true]{border-color:var(--a)}.tkc .tkc-k{flex:auto;text-align:end;border:0}" +
  ".tkc details>div{padding-left:8px;border-left:2px solid var(--b)}" +
  ".tkc-c>div>:first-child{--nb-min-height:6em;--nb-page-padding-y:8px;--nb-page-padding-x:8px;border:1px solid var(--b)}" +
  ".tkc .tkc-r button{width:100%;text-align:start;padding:8px}";

const sheets = new WeakMap<Document, CSSStyleSheet>();

/** Adopt the shared sheet once per document; failures leave the views unstyled but usable. */
export function adoptStyles(node: HTMLElement): void {
  try {
    const doc = node.ownerDocument;
    let sheet = sheets.get(doc);
    if (!sheet) {
      sheet = new (doc.defaultView ?? globalThis).CSSStyleSheet();
      sheet.replaceSync(CSS);
      sheets.set(doc, sheet);
    }
    if (!doc.adoptedStyleSheets.includes(sheet))
      doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, sheet];
  } catch {}
}

/** Create a formatter for exact recorded times; the zone name keeps the value unambiguous. */
export const timeFormat = (locale?: string, timeZone?: string) =>
  new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "long",
    timeZone,
  });
