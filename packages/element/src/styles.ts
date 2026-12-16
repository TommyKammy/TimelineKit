/**
 * Default styles for the standard timeline.
 *
 * The palette is deliberately host-like: neutral surfaces, one restrained
 * indigo accent (seed `oklch(0.445 0.206 279.1)`), a pale indigo surface for
 * internal notes, and system fonts. Every public color is consumed through
 * `var(--timeline-*, fallback)` so a host variable set on an ancestor wins and
 * is never overwritten by the component.
 *
 * No external font, image, URL, or shadow is used. Light and dark are both
 * explicit; `auto` follows `prefers-color-scheme`. Forced colors fall back to
 * system colors, and reduced motion removes transitions.
 */

export const TIMELINE_CSS: string = `
.entry.navigation-target { outline: 2px solid var(--timeline-accent, var(--tk-accent)); outline-offset: -2px; }

:host {
  --tk-bg: oklch(0.995 0 0);
  --tk-surface: oklch(1 0 0);
  --tk-text: oklch(0.24 0.012 279);
  --tk-muted: oklch(0.46 0.014 279);
  --tk-border: oklch(0.88 0.01 279);
  --tk-control-border: oklch(0.62 0.02 279);
  --tk-accent: oklch(0.445 0.206 279.1);
  --tk-internal-bg: oklch(0.965 0.012 279);
  --tk-internal-border: oklch(0.85 0.035 279);
  --tk-on-accent: oklch(0.99 0 0);
  --tk-radius: 8px;
  color-scheme: light;
  display: block;
  container-type: inline-size;
  background: var(--timeline-background, var(--tk-bg));
  color: var(--timeline-text, var(--tk-text));
  font-family: var(
    --timeline-font-family,
    system-ui,
    -apple-system,
    "Segoe UI",
    "Hiragino Kaku Gothic ProN",
    "Noto Sans JP",
    sans-serif
  );
  font-size: 1rem;
  line-height: 1.55;
  -webkit-text-size-adjust: 100%;
  text-align: start;
}

:host([theme="dark"]) {
  --tk-bg: oklch(0.18 0.01 279);
  --tk-surface: oklch(0.22 0.012 279);
  --tk-text: oklch(0.94 0.006 279);
  --tk-muted: oklch(0.78 0.012 279);
  --tk-border: oklch(0.36 0.015 279);
  --tk-control-border: oklch(0.58 0.02 279);
  --tk-accent: oklch(0.76 0.15 279);
  --tk-internal-bg: oklch(0.26 0.022 279);
  --tk-internal-border: oklch(0.44 0.045 279);
  --tk-on-accent: oklch(0.18 0.01 279);
  color-scheme: dark;
}

@media (prefers-color-scheme: dark) {
  :host(:not([theme="light"]):not([theme="dark"])) {
    --tk-bg: oklch(0.18 0.01 279);
    --tk-surface: oklch(0.22 0.012 279);
    --tk-text: oklch(0.94 0.006 279);
    --tk-muted: oklch(0.78 0.012 279);
    --tk-border: oklch(0.36 0.015 279);
    --tk-control-border: oklch(0.58 0.02 279);
    --tk-accent: oklch(0.76 0.15 279);
    --tk-internal-bg: oklch(0.26 0.022 279);
    --tk-internal-border: oklch(0.44 0.045 279);
    --tk-on-accent: oklch(0.18 0.01 279);
    color-scheme: dark;
  }
}

[hidden] {
  display: none !important;
}

*,
*::before,
*::after {
  box-sizing: border-box;
}

.root {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.header {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  padding-block: 0.125rem 0.75rem;
  border-bottom: 1px solid var(--timeline-border, var(--tk-border));
}

.header-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem 0.75rem;
}

.heading {
  margin: 0;
  font-size: 1.0625rem;
  font-weight: 650;
  letter-spacing: -0.01em;
  color: var(--timeline-text, var(--tk-text));
}

.controls {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 0.5rem;
  min-width: 0;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  min-width: 0;
}

.field-label {
  font-size: 0.8125rem;
  font-weight: 500;
  color: var(--timeline-muted, var(--tk-muted));
}

.field-hint {
  margin: 0;
  font-size: 0.75rem;
  color: var(--timeline-muted, var(--tk-muted));
}

select,
button {
  font: inherit;
  font-size: 0.875rem;
  color: var(--timeline-text, var(--tk-text));
  background: var(--timeline-surface, var(--tk-surface));
  border: 1px solid var(--timeline-control-border, var(--tk-control-border));
  border-radius: 6px;
  min-height: 2.25rem;
  padding: 0.375rem 0.625rem;
}

select {
  max-width: 15rem;
  min-width: 0;
}

button {
  cursor: pointer;
  padding-inline: 0.75rem;
}

button:hover:not(:disabled) {
  border-color: var(--timeline-accent, var(--tk-accent));
}

button:disabled {
  cursor: default;
  color: var(--timeline-muted, var(--tk-muted));
  border-color: var(--timeline-border, var(--tk-border));
}

button:focus-visible,
select:focus-visible {
  outline: 2px solid var(--timeline-accent, var(--tk-accent));
  outline-offset: 2px;
}

.status {
  margin: 0.5rem 0 0;
  font-size: 0.8125rem;
  color: var(--timeline-muted, var(--tk-muted));
  overflow-wrap: anywhere;
}

.list {
  display: flex;
  flex-direction: column;
  gap: 1.25rem;
  padding-block: 0.75rem 0.25rem;
}

.group {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  min-width: 0;
}

.group-heading {
  margin: 0;
  font-size: 0.875rem;
  font-weight: 600;
  color: var(--timeline-muted, var(--tk-muted));
}

.group-list {
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
  margin: 0;
  padding: 0;
  list-style: none;
  min-width: 0;
}

.entry {
  min-width: 0;
}

.entry.family-comment {
  padding: 0.75rem 0.875rem;
  border: 1px solid var(--timeline-border, var(--tk-border));
  border-radius: var(--timeline-radius, var(--tk-radius));
  background: var(--timeline-surface, var(--tk-surface));
}

.entry.family-comment.internal {
  background: var(--timeline-internal-background, var(--tk-internal-bg));
  border-color: var(--tk-internal-border);
}

.entry.family-activity,
.entry.family-change {
  padding-block: 0.75rem 0;
  border-top: 1px solid var(--timeline-border, var(--tk-border));
}

.group-list > .entry.family-activity:first-child,
.group-list > .entry.family-change:first-child {
  border-top: 0;
}

.meta {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0.125rem 0.625rem;
  margin: 0 0 0.375rem;
  font-size: var(--timeline-meta-font-size, 0.8125rem);
  color: var(--timeline-muted, var(--tk-muted));
}

.actor {
  font-weight: 600;
  color: var(--timeline-text, var(--tk-text));
}

.audience {
  padding: 0 0.4375rem;
  border: 1px solid var(--tk-internal-border);
  border-radius: 999px;
  font-size: 0.75rem;
  font-weight: 500;
  color: var(--timeline-text, var(--tk-text));
  white-space: nowrap;
}

.entry.family-comment.internal .audience {
  background: var(--timeline-internal-background, var(--tk-internal-bg));
  border-color: var(--tk-internal-border);
}

.time {
  font-variant-numeric: tabular-nums;
}

.details {
  margin-inline-start: auto;
  min-height: 1.5rem;
  padding: 0.125rem 0.25rem;
  border: 0;
  background: none;
  color: var(--timeline-accent, var(--tk-accent));
  font-size: 0.8125rem;
  font-weight: 500;
  text-decoration: underline;
  text-underline-offset: 2px;
}

.details:hover:not(:disabled) {
  border: 0;
  text-decoration-thickness: 2px;
}

.summary {
  margin: 0;
  font-size: 0.9375rem;
  color: var(--timeline-text, var(--tk-text));
  overflow-wrap: anywhere;
}

.entry.family-activity .summary,
.entry.family-change .summary {
  font-weight: 500;
}

.body {
  margin: 0.25rem 0 0;
  max-width: 68ch;
  font-size: 0.9375rem;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.body-toggle {
  min-height: 1.5rem;
  margin: 0.25rem 0 0;
  padding: 0.125rem 0.25rem;
  border: 0;
  background: none;
  color: var(--timeline-accent, var(--tk-accent));
  font-size: 0.8125rem;
  font-weight: 500;
  text-decoration: underline;
  text-underline-offset: 2px;
}

.body-toggle:hover:not(:disabled) {
  border: 0;
  text-decoration-thickness: 2px;
}

.occurred {
  margin: 0.375rem 0 0;
  font-size: 0.8125rem;
  color: var(--timeline-muted, var(--tk-muted));
  overflow-wrap: anywhere;
}

.entry-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.375rem 0.5rem;
  margin: 0.5rem 0 0;
}

.entry-action {
  min-height: 2rem;
  padding: 0.25rem 0.75rem;
  font-size: 0.8125rem;
  font-weight: 500;
}

@media (pointer: coarse) {
  .entry-action {
    min-height: 2.75rem;
  }
}

.restricted {
  margin: 0;
  font-size: 0.9375rem;
  font-weight: 500;
  color: var(--timeline-text, var(--tk-text));
}

.changes {
  display: flex;
  flex-direction: column;
  gap: 0.375rem;
  margin: 0.375rem 0 0;
}

.change {
  display: grid;
  grid-template-columns: minmax(5.5rem, max-content) 1fr;
  gap: 0.125rem 0.75rem;
  min-width: 0;
}

.change dt {
  margin: 0;
  font-size: 0.8125rem;
  font-weight: 500;
  color: var(--timeline-muted, var(--tk-muted));
}

.change dd {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0.25rem 0.5rem;
  margin: 0;
  min-width: 0;
}

.value {
  max-width: 100%;
  padding: 0.0625rem 0.375rem;
  border: 1px solid var(--timeline-border, var(--tk-border));
  border-radius: 4px;
  background: var(--timeline-surface, var(--tk-surface));
  font-size: 0.875rem;
  overflow-wrap: anywhere;
}

.value.state-value {
  color: var(--timeline-text, var(--tk-text));
  font-variant-numeric: tabular-nums;
}

.value.state-empty {
  color: var(--timeline-muted, var(--tk-muted));
  font-style: italic;
}

.value.state-absent,
.value.state-redacted {
  color: var(--timeline-muted, var(--tk-muted));
  font-style: italic;
}

.arrow {
  color: var(--timeline-muted, var(--tk-muted));
}

.empty {
  padding: 1rem 0.25rem;
  color: var(--timeline-muted, var(--tk-muted));
}

.empty-title {
  margin: 0;
  font-size: 0.9375rem;
  font-weight: 600;
  color: var(--timeline-text, var(--tk-text));
}

.pagination {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
  padding-block: 0.875rem;
  border-top: 1px solid var(--timeline-border, var(--tk-border));
}

.pagination .latest {
  margin-inline-start: auto;
}

.composer {
  padding-block: 0.875rem;
  border-top: 1px solid var(--timeline-border, var(--tk-border));
}

.header-extra {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
}

.compact :is(.heading, .field-label, .field-hint, .composer-label, .composer-hint),
.visually-hidden:where(:not(:focus-within, :active)) {
  position: absolute !important;
  width: 1px !important;
  height: 1px !important;
  margin: -1px !important;
  padding: 0 !important;
  border: 0 !important;
  overflow: hidden !important;
  clip-path: inset(50%) !important;
  white-space: nowrap !important;
}

button,
select {
  transition:
    background-color 120ms ease-out,
    border-color 120ms ease-out,
    color 120ms ease-out;
}

.composer-standard {
  min-width: 0;
}

.composer-form {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  min-width: 0;
  padding: 0.75rem 0.875rem;
  border: 1px solid var(--timeline-border, var(--tk-border));
  border-radius: var(--timeline-radius, var(--tk-radius));
  background: var(--timeline-surface, var(--tk-surface));
}

.composer-form.is-internal {
  background: var(--timeline-internal-background, var(--tk-internal-bg));
  border-color: var(--tk-internal-border);
}

.audience-field {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  min-width: 0;
  margin: 0;
  padding: 0;
  border: 0;
}

.audience-legend {
  padding: 0;
  font-size: 0.8125rem;
  font-weight: 600;
  color: var(--timeline-text, var(--tk-text));
}

.audience-options {
  display: flex;
  flex-wrap: wrap;
  gap: 0.375rem 1rem;
}

.audience-option {
  display: inline-flex;
  align-items: center;
  gap: 0.375rem;
  font-size: 0.875rem;
  color: var(--timeline-text, var(--tk-text));
}

.audience-option input {
  width: 1rem;
  height: 1rem;
  margin: 0;
  accent-color: var(--timeline-accent, var(--tk-accent));
}

.audience-static {
  margin: 0;
  font-size: 0.875rem;
  font-weight: 600;
  color: var(--timeline-text, var(--tk-text));
}

.audience-hint {
  margin: 0;
  font-size: 0.75rem;
  color: var(--timeline-muted, var(--tk-muted));
}

.composer-label {
  font-size: 0.875rem;
  font-weight: 600;
  color: var(--timeline-text, var(--tk-text));
}

.composer-text {
  width: 100%;
  min-height: var(--timeline-composer-min-height, 6.5rem);
  padding: 0.5rem 0.625rem;
  border: 1px solid var(--timeline-control-border, var(--tk-control-border));
  border-radius: 6px;
  background: var(--timeline-surface, var(--tk-surface));
  color: var(--timeline-text, var(--tk-text));
  font: inherit;
  font-size: 1rem;
  line-height: 1.5;
  resize: vertical;
}

.composer-form.is-internal .composer-text {
  background: var(--timeline-internal-background, var(--tk-internal-bg));
  border-color: var(--tk-internal-border);
}

.composer-text[readonly] {
  background: var(--timeline-background, var(--tk-bg));
}

.composer-form.is-internal .composer-text[readonly] {
  background: var(--timeline-internal-background, var(--tk-internal-bg));
}

.composer-text:focus-visible {
  outline: 2px solid var(--timeline-accent, var(--tk-accent));
  outline-offset: 2px;
}

.composer-text[aria-invalid="true"] {
  border-color: var(--timeline-control-border, var(--tk-control-border));
}

.composer-hint,
.composer-count {
  margin: 0;
  font-size: 0.75rem;
  color: var(--timeline-muted, var(--tk-muted));
}

.composer-count {
  font-variant-numeric: tabular-nums;
}

.composer-limit-error {
  margin: 0;
  font-size: 0.8125rem;
  font-weight: 600;
  color: var(--timeline-text, var(--tk-text));
}

.composer-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
}

.composer-buttons {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  margin-inline-start: auto;
}

.composer-buttons button {
  min-height: 2.75rem;
}

@media (pointer: coarse) {
  .composer-buttons button {
    min-height: 3rem;
  }
}

.composer-submit {
  background: var(--timeline-accent, var(--tk-accent));
  border-color: transparent;
  color: var(--timeline-on-accent, var(--tk-on-accent));
  font-weight: 650;
}

.composer-submit:hover:not(:disabled) {
  background: color-mix(
    in oklch,
    var(--timeline-accent, var(--tk-accent)) 86%,
    var(--timeline-text, var(--tk-text))
  );
  border-color: transparent;
}

.composer-submit:disabled {
  background: var(--timeline-surface, var(--tk-surface));
  border-color: var(--timeline-border, var(--tk-border));
  color: var(--timeline-muted, var(--tk-muted));
}

.composer-result-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  margin-block-start: 0.5rem;
}

.composer-result-actions button {
  min-height: 2.75rem;
}

@media (pointer: coarse) {
  .composer-result-actions button {
    min-height: 3rem;
  }
}

.submission-notice {
  margin: 0.5rem 0 0;
  padding: 0.5rem 0.625rem;
  border: 1px solid var(--timeline-border, var(--tk-border));
  border-radius: 6px;
  background: var(--timeline-surface, var(--tk-surface));
  color: var(--timeline-text, var(--tk-text));
  font-size: 0.8125rem;
  overflow-wrap: anywhere;
}

.submission-notice.is-error {
  border-color: var(--timeline-control-border, var(--tk-control-border));
  font-weight: 600;
}

@container (max-width: 26rem) {
  .header-top {
    align-items: flex-start;
  }

  .controls {
    width: 100%;
  }

  .field {
    flex: 1 1 100%;
  }

  select {
    width: 100%;
    max-width: none;
  }

  .change {
    grid-template-columns: 1fr;
  }

  .details {
    margin-inline-start: 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  *,
  *::before,
  *::after {
    transition: none !important;
    animation: none !important;
    scroll-behavior: auto !important;
  }
}

.no-details .details { display: none; }
.content { font-size: var(--timeline-content-font-size, inherit); }
.compact {
  font-size: .875rem;
}
.compact .header { padding: 0; gap: 0; border: 0; }
.compact .list { padding-block: .4rem; }
.compact .entry { padding-block: .4rem; }
.compact .family-comment:not(.internal) { padding-inline: 0; border: 0; }
.compact .meta { gap: .4rem; font-size: var(--timeline-meta-font-size, .75rem); }
.compact .composer-form { padding: .5rem .7rem; gap: .25rem; }
.compact .composer-text {
  field-sizing: content;
  min-height: var(--timeline-composer-min-height, 2rem);
  max-height: min(8rem, 20dvh);
  padding: .2rem;
  font-size: inherit;
}
.compact :is(button, select) { min-height: 2rem; padding: .25rem .5rem; font-size: .82rem; }

@media (forced-colors: active) {
  :host {
    background: Canvas;
    color: CanvasText;
  }

  .entry.family-comment,
  .entry.family-comment.internal,
  .value,
  .status,
  .group-heading,
  .empty,
  .composer-form,
  .composer-form.is-internal,
  .composer-text,
  .submission-notice {
    background: Canvas;
    color: CanvasText;
    border-color: CanvasText;
  }

  .audience,
  select,
  button {
    border-color: ButtonText;
  }

  .details {
    color: LinkText;
  }

  button:focus-visible,
  select:focus-visible {
    outline-color: Highlight;
  }
}
`;
