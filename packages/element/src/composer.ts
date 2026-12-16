/**
 * Standard plain-text composer and audience-scoped drafts.
 *
 * Design constraints implemented here:
 * - plain text only; the editor is a native `<textarea>` and Enter inserts a
 *   newline. There is no keyboard shortcut, so IME composition can never submit.
 * - drafts are separated by scope/viewer instance and audience. Switching
 *   audience never copies text across; drafts live in memory only (no
 *   localStorage / sessionStorage / IndexedDB).
 * - the submitted snapshot is frozen by the controller; while sending / pending
 *   / unknown the editor and audience controls are locked, and only the standard
 *   result actions remain.
 * - a committed submission clears exactly the sent draft; a rejected submission
 *   unlocks the editor with the sent text so the person can revise it and post a
 *   new logical submission deliberately.
 * - `timeline-draft-state` carries identity, dirty, phase, and frozen only.
 *   The body is never placed in an event, attribute, or host callback.
 * - list refresh, filter changes, locale/theme changes, and focus moves never
 *   rewrite the textarea value while the draft is unchanged.
 */

import { AUDIENCES, LIMITS, type Audience, type Scope } from '@timelinekit/core';
import type {
  SubmissionPhase,
  TimelineController,
  TimelineControllerState,
} from '@timelinekit/core/controller';
import type {
  TimelineDomEventDetail,
  TimelineDomEventName,
  TimelineEmbedOptions,
} from './contract.js';
import type { Translate } from './i18n.js';
import {
  browserTimerHost,
  scheduleLongTimer,
  type ScheduledLongTimer,
} from './timers.js';

export type TimelineComposerSettings = {
  /** Posting is possible: not readonly, and the provider implements both methods. */
  readonly canComment: boolean;
  /** Result lookup is possible: the provider implements both methods (even when readonly). */
  readonly canResolve: boolean;
};

type ComposerDispatch = <K extends TimelineDomEventName>(
  name: K,
  detail: TimelineDomEventDetail<K>,
) => void;

let composerSerial = 0;

function copyScope(scope: Scope): Scope {
  return Object.freeze({
    tenantId: scope.tenantId,
    subject: Object.freeze({ type: scope.subject.type, id: scope.subject.id }),
  });
}

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

function isUnresolved(phase: SubmissionPhase): boolean {
  return phase === 'sending' || phase === 'pending' || phase === 'unknown';
}

function editorLocked(phase: SubmissionPhase): boolean {
  return isUnresolved(phase) || phase === 'expired';
}

function isAudience(value: unknown): value is Audience {
  return typeof value === 'string' && (AUDIENCES as readonly string[]).includes(value);
}

/**
 * Owns the standard composer DOM. The view supplies the host element; the
 * composer never queries outside its own children.
 */
export class TimelineComposer {
  readonly #parent: HTMLElement;
  readonly #dispatch: ComposerDispatch;
  #settings: TimelineComposerSettings;
  #translate: Translate;

  readonly #form: HTMLFormElement;
  readonly #fieldset: HTMLFieldSetElement;
  readonly #legend: HTMLLegendElement;
  readonly #audienceOptions: HTMLDivElement;
  readonly #audienceStatic: HTMLParagraphElement;
  readonly #audienceHint: HTMLParagraphElement;
  readonly #label: HTMLLabelElement;
  readonly #textarea: HTMLTextAreaElement;
  readonly #hint: HTMLParagraphElement;
  readonly #counter: HTMLParagraphElement;
  readonly #limitError: HTMLParagraphElement;
  readonly #submitButton: HTMLButtonElement;
  readonly #resolveButton: HTMLButtonElement;
  readonly #retryButton: HTMLButtonElement;
  readonly #notice: HTMLParagraphElement;
  readonly #resultActions: HTMLDivElement;

  #controller: TimelineController | null = null;
  #state: TimelineControllerState | null = null;
  readonly #drafts = new Map<Audience, string>();
  #activeAudience: Audience = 'internal';
  #lastContextKey = '';
  #lastAccessGeneration = Number.NaN;
  #lastCanComment = false;
  #lastDraftSignature = '';
  #announcedUnsaved = false;
  #lastCommittedSubmissionId: string | null = null;
  #lastAnnounceKey = '';
  #announcement: string | null = null;
  #hostReplaced = false;
  #composing = false;
  #destroyed = false;
  #mount: { hook: NonNullable<TimelineEmbedOptions['onComposerMount']>; abort: AbortController } | undefined;

  getDraftState() {
    const submission = this.#state?.submission;
    return {
      hasDraft: this.#drafts.size > 0 || (this.#composing && !!this.#textarea.value),
      frozen: !this.#destroyed && !!submission &&
        (editorLocked(submission.phase) || submission.checking || submission.reconciliationRequired),
    };
  }

  #unmount(): void {
    const previous = this.#mount;
    this.#mount = undefined;
    previous?.abort.abort();
  }

  syncMount(hook: TimelineEmbedOptions['onComposerMount'], container: HTMLElement): void {
    if (this.#form.hidden || !this.#settings.canComment || this.#destroyed || this.#hostReplaced) hook = undefined;
    if (this.#mount?.hook === hook) return;
    this.#unmount();
    if (!hook || this.#destroyed || this.#mount) return;
    const abort = new AbortController();
    this.#mount = { hook, abort };
    try {
      hook({ textarea: this.#textarea, container, signal: abort.signal });
    } catch {
      // A broken extension must not disable the standard composer.
      abort.abort();
    }
  }
  #hideUntilCapabilities = true;
  #audienceKey = '';
  readonly #audienceInputs = new Map<Audience, HTMLInputElement>();
  readonly #audienceTexts = new Map<Audience, HTMLSpanElement>();
  readonly #idPrefix: string;
  readonly #radioName: string;
  #resolveCooldownStartedAt = 0;
  #resolveCooldownDelayMs = 0;
  #resolveCooldownTimer: ScheduledLongTimer | null = null;
  #resolveCooldownGeneration = 0;
  #lastCooldownPhase: SubmissionPhase | null = null;
  #lastCooldownChecking = false;
  #lastCooldownRetryAfter: number | null = null;

  constructor(
    parent: HTMLElement,
    settings: TimelineComposerSettings,
    translate: Translate,
    dispatch: ComposerDispatch,
  ) {
    this.#parent = parent;
    this.#settings = settings;
    this.#translate = translate;
    this.#dispatch = dispatch;
    composerSerial += 1;
    this.#idPrefix = `timeline-composer-${composerSerial}`;
    this.#radioName = `timeline-audience-${composerSerial}`;

    this.#form = document.createElement('form');
    this.#form.className = 'composer-form';
    this.#form.noValidate = true;
    this.#form.hidden = true;

    this.#fieldset = document.createElement('fieldset');
    this.#fieldset.className = 'audience-field';
    this.#legend = document.createElement('legend');
    this.#legend.className = 'audience-legend';
    this.#audienceOptions = document.createElement('div');
    this.#audienceOptions.className = 'audience-options';
    this.#audienceStatic = document.createElement('p');
    this.#audienceStatic.className = 'audience-static';
    this.#audienceHint = document.createElement('p');
    this.#audienceHint.className = 'audience-hint';
    this.#audienceHint.id = `${this.#idPrefix}-audience-hint`;
    this.#fieldset.append(this.#legend, this.#audienceOptions);

    this.#label = document.createElement('label');
    this.#label.className = 'composer-label';
    this.#label.id = `${this.#idPrefix}-label`;
    this.#label.htmlFor = `${this.#idPrefix}-text`;
    this.#form.setAttribute('aria-labelledby', this.#label.id);

    this.#textarea = document.createElement('textarea');
    this.#textarea.id = `${this.#idPrefix}-text`;
    this.#textarea.className = 'composer-text';
    this.#textarea.setAttribute('part', 'composer-text');
    this.#textarea.rows = 4;
    this.#textarea.name = 'comment-text';
    this.#textarea.spellcheck = true;
    this.#textarea.setAttribute(
      'aria-describedby',
      [
        `${this.#idPrefix}-hint`,
        `${this.#idPrefix}-count`,
        `${this.#idPrefix}-limit`,
        `${this.#idPrefix}-audience-hint`,
      ].join(' '),
    );

    this.#hint = document.createElement('p');
    this.#hint.className = 'composer-hint';
    this.#hint.id = `${this.#idPrefix}-hint`;

    this.#counter = document.createElement('p');
    this.#counter.className = 'composer-count';
    this.#counter.id = `${this.#idPrefix}-count`;

    this.#limitError = document.createElement('p');
    this.#limitError.className = 'composer-limit-error';
    this.#limitError.id = `${this.#idPrefix}-limit`;
    this.#limitError.hidden = true;

    this.#resolveButton = document.createElement('button');
    this.#resolveButton.type = 'button';
    this.#resolveButton.className = 'composer-resolve';
    this.#resolveButton.hidden = true;

    this.#retryButton = document.createElement('button');
    this.#retryButton.type = 'button';
    this.#retryButton.className = 'composer-retry';
    this.#retryButton.hidden = true;

    this.#submitButton = document.createElement('button');
    this.#submitButton.type = 'submit';
    this.#submitButton.className = 'composer-submit';
    this.#submitButton.setAttribute('part', 'submit-button');

    const actions = document.createElement('div');
    actions.className = 'composer-actions';
    const buttons = document.createElement('div');
    buttons.className = 'composer-buttons';
    buttons.append(this.#submitButton);
    actions.append(this.#counter, buttons);

    this.#notice = document.createElement('p');
    this.#notice.className = 'submission-notice';
    this.#notice.hidden = true;

    this.#resultActions = document.createElement('div');
    this.#resultActions.className = 'composer-result-actions';
    this.#resultActions.hidden = true;
    this.#resultActions.append(this.#resolveButton, this.#retryButton);

    this.#form.append(
      this.#fieldset,
      this.#audienceStatic,
      this.#audienceHint,
      this.#label,
      this.#textarea,
      this.#hint,
      this.#limitError,
      actions,
    );
    this.#parent.append(this.#form, this.#notice, this.#resultActions);

    this.#textarea.addEventListener('input', () => {
      this.#handleInput();
    });
    this.#textarea.addEventListener('compositionstart', () => {
      this.#composing = true;
    });
    this.#textarea.addEventListener('compositionend', () => {
      this.#composing = false;
      // A composition that committed text already produced an `input` event.
      // Re-sync only if the draft and the field differ, never while composing.
      this.#handleInput();
    });
    this.#form.addEventListener('submit', (event) => {
      event.preventDefault();
      this.#runSubmit();
    });
    this.#resolveButton.addEventListener('click', () => {
      this.#run(() => this.#controller?.resolveSubmission());
    });
    this.#retryButton.addEventListener('click', () => {
      this.#run(() => this.#controller?.retrySubmission());
    });

    this.#applyStaticCopy();
    this.#updateFormVisibility();
  }

  attach(controller: TimelineController): void {
    this.#controller = controller;
  }

  setSettings(
    settings: TimelineComposerSettings,
    translate: Translate,
  ): void {
    if (this.#destroyed) {
      return;
    }
    const wasCommenting = this.#settings.canComment;
    this.#settings = settings;
    this.#translate = translate;
    if (wasCommenting && !settings.canComment) {
      this.#resetDrafts();
    }
    this.#applyStaticCopy();
    this.#updateFormVisibility();
    const state = this.#controller?.getState();
    if (state) {
      this.render(state);
    }
  }

  /** True when the host provides its own `composer` slot content. */
  setHostReplaced(replaced: boolean): void {
    if (this.#destroyed || this.#hostReplaced === replaced) {
      return;
    }
    this.#hostReplaced = replaced;
    if (replaced) {
      // The host owns the input; the standard draft must not linger in memory.
      this.#resetDrafts();
    }
    this.#updateFormVisibility();
    if (this.#state) {
      this.#updateDraftEvent(this.#state);
    }
  }

  isVisible(): boolean {
    return (
      !this.#destroyed &&
      (!this.#form.hidden || !this.#notice.hidden || !this.#resultActions.hidden)
    );
  }

  takeAnnouncement(): string | null {
    const value = this.#announcement;
    this.#announcement = null;
    return value;
  }

  /** Drops drafts and locks the editor without a controller (unconfigured shell). */
  clear(): void {
    if (this.#destroyed) {
      return;
    }
    this.#controller = null;
    this.#state = null;
    this.#resetDrafts();
    this.#lastDraftSignature = '';
    this.#lastAnnounceKey = '';
    this.#notice.hidden = true;
    this.#notice.textContent = '';
    this.#announcement = null;
    this.#form.hidden = true;
    this.#resultActions.hidden = true;
    this.#clearResolveCooldown();
    this.#updateFormVisibility();
  }

  destroy(): void {
    if (this.#destroyed) {
      return;
    }
    this.#destroyed = true;
    this.#resetDrafts();
    this.#clearResolveCooldown();
    this.#form.remove();
    this.#notice.remove();
    this.#resultActions.remove();
  }

  render(state: TimelineControllerState): void {
    if (this.#destroyed) {
      return;
    }
    this.#state = state;
    const contextKey = [
      state.context.viewerKey,
      state.context.scope.tenantId,
      state.context.scope.subject.type,
      state.context.scope.subject.id,
    ].join('\u0000');
    if (
      contextKey !== this.#lastContextKey ||
      state.generations.access !== this.#lastAccessGeneration
    ) {
      this.#lastContextKey = contextKey;
      this.#lastAccessGeneration = state.generations.access;
      this.#hideUntilCapabilities = true;
      this.#resetDrafts();
    }
    if (this.#settings.canComment !== this.#lastCanComment) {
      if (!this.#settings.canComment) {
        this.#resetDrafts();
      }
      this.#lastCanComment = this.#settings.canComment;
    }
    const capabilities = state.capabilities;
    const allowed =
      capabilities === null
        ? []
        : capabilities.commentAudiences.filter(isAudience);
    const maxBytes =
      capabilities === null
        ? LIMITS.plainTextBytesMax
        : Math.min(LIMITS.plainTextBytesMax, capabilities.maxCommentBytes);
    if (capabilities !== null) {
      this.#hideUntilCapabilities = false;
    }
    const formAvailable =
      this.#settings.canComment &&
      (capabilities === null
        ? !this.#hideUntilCapabilities
        : allowed.length > 0 && maxBytes > 0);
    if (
      capabilities !== null &&
      (allowed.length === 0 || maxBytes <= 0)
    ) {
      // A loaded but non-posting capability surface discards drafts so a later
      // permission grant cannot resurrect text typed under a different state.
      // A transient `capabilities: null` during refresh/filter keeps drafts.
      this.#resetDrafts();
    }
    if (allowed.length > 0 && !allowed.includes(this.#activeAudience)) {
      // A capability change can remove the active audience. Switch to the
      // default and show *that* audience's own draft; never carry the current
      // textacross (that would silently change the posting target).
      this.#activeAudience = allowed.includes('internal') ? 'internal' : allowed[0]!;
      this.#textarea.value = this.#drafts.get(this.#activeAudience) ?? '';
      this.#updateSubmitLabel();
    }
    this.#fieldset.hidden = !formAvailable || allowed.length <= 1;
    this.#audienceStatic.hidden = !formAvailable || allowed.length !== 1;
    this.#audienceHint.hidden = !formAvailable || allowed.length === 0;
    this.#renderAudience(allowed);
    this.#renderSubmission(state, formAvailable);
    this.#updateFormVisibility();
    this.#updateDraftEvent(state);
  }

  #applyStaticCopy(): void {
    const t = this.#translate;
    this.#legend.textContent = t('timeline.composer.audienceLabel');
    this.#label.textContent = t('timeline.composer.label');
    this.#textarea.placeholder = t('timeline.composer.placeholder');
    this.#hint.textContent = t('timeline.composer.hint');
    this.#resolveButton.textContent = t('timeline.composer.check');
    this.#retryButton.textContent = t('timeline.composer.retry');
    this.#updateAudienceCopy();
    this.#updateSubmitLabel();
    this.#updateCount(this.#maxBytesForState());
  }

  #audienceLabel(audience: Audience): string {
    return this.#translate(
      audience === 'internal'
        ? 'timeline.composer.audience.internal'
        : 'timeline.composer.audience.participants',
    );
  }

  #updateAudienceCopy(): void {
    const t = this.#translate;
    const internal = this.#activeAudience === 'internal';
    this.#audienceHint.textContent = t(
      internal
        ? 'timeline.composer.audienceHint.internal'
        : 'timeline.composer.audienceHint.participants',
    );
    this.#audienceStatic.textContent = t('timeline.composer.audienceStatic', {
      audience: this.#audienceLabel(this.#activeAudience),
    });
  }

  #updateSubmitLabel(): void {
    this.#submitButton.textContent = this.#translate(
      this.#activeAudience === 'internal'
        ? 'timeline.composer.submit.internal'
        : 'timeline.composer.submit.participants',
    );
  }

  #maxBytesForState(): number {
    const capabilities = this.#state?.capabilities ?? null;
    if (capabilities === null) {
      return LIMITS.plainTextBytesMax;
    }
    return Math.min(LIMITS.plainTextBytesMax, capabilities.maxCommentBytes);
  }

  #renderAudience(allowed: readonly Audience[]): void {
    const key = allowed.join('|');
    if (key !== this.#audienceKey) {
      this.#audienceKey = key;
      this.#audienceInputs.clear();
      this.#audienceTexts.clear();
      const buttons: HTMLElement[] = [];
      const showRadios = allowed.length > 1;
      for (const audience of showRadios ? allowed : []) {
        const label = document.createElement('label');
        label.className = 'audience-option';
        const input = document.createElement('input');
        input.type = 'radio';
        input.name = this.#radioName;
        input.value = audience;
        input.addEventListener('change', () => {
          if (input.checked) {
            this.#setAudience(audience);
          }
        });
        const text = document.createElement('span');
        text.textContent = this.#audienceLabel(audience);
        label.append(input, text);
        this.#audienceInputs.set(audience, input);
        this.#audienceTexts.set(audience, text);
        buttons.push(label);
      }
      this.#audienceOptions.replaceChildren(...buttons);
    }
    const locked = this.#inputLocked();
    for (const [audience, input] of this.#audienceInputs) {
      input.checked = audience === this.#activeAudience;
      input.disabled = locked;
      // The option structure only changes when the capability list changes, but
      // a dictionary change must retranslate the existing radio labels without
      // replacing the inputs (checked, focus, and drafts stay intact).
      const text = this.#audienceTexts.get(audience);
      if (text) {
        const label = this.#audienceLabel(audience);
        if (text.textContent !== label) {
          text.textContent = label;
        }
      }
    }
    this.#form.classList.toggle('is-internal', this.#activeAudience === 'internal');
    this.#updateAudienceCopy();
  }

  #setAudience(audience: Audience): void {
    if (this.#destroyed || audience === this.#activeAudience) {
      return;
    }
    this.#activeAudience = audience;
    this.#updateAudienceCopy();
    this.#updateSubmitLabel();
    this.#form.classList.toggle('is-internal', audience === 'internal');
    this.#textarea.value = this.#drafts.get(audience) ?? '';
    this.#updateValidity();
    const state = this.#state;
    if (state) {
      this.#updateDraftEvent(state);
    }
  }

  #inputLocked(): boolean {
    const submission = this.#state?.submission;
    if (!submission) {
      return false;
    }
    return (
      editorLocked(submission.phase) ||
      submission.checking ||
      submission.reconciliationRequired ||
      !this.#settings.canComment
    );
  }

  #handleInput(): void {
    if (this.#destroyed) {
      return;
    }
    if (this.#composing) {
      return;
    }
    const text = this.#textarea.value;
    if (text.length === 0) {
      this.#drafts.delete(this.#activeAudience);
    } else {
      this.#drafts.set(this.#activeAudience, text);
    }
    this.#limitError.hidden = true;
    this.#updateValidity();
    if (this.#state) {
      this.#updateDraftEvent(this.#state);
    }
  }

  #updateValidity(): void {
    if (this.#destroyed) {
      return;
    }
    const submission = this.#state?.submission;
    const capabilityReady = (this.#state?.capabilities ?? null) !== null;
    const maxBytes = this.#maxBytesForState();
    const normalized = normalizeLineEndings(this.#textarea.value);
    const bytes = utf8Bytes(normalized);
    const over = bytes > maxBytes;
    const empty = normalized.trim().length === 0;
    this.#updateCount(maxBytes, bytes);
    // aria-describedby includes referenced text even when its node is hidden.
    this.#limitError.textContent = over ? this.#translate('timeline.composer.tooLong') : '';
    this.#limitError.hidden = !over;
    this.#textarea.setAttribute(
      'aria-invalid',
      over ? 'true' : 'false',
    );
    const frozen =
      submission !== undefined &&
      (editorLocked(submission.phase) ||
        submission.checking ||
        submission.reconciliationRequired);
    this.#textarea.readOnly = frozen || !this.#settings.canComment;
    this.#submitButton.disabled =
      frozen ||
      !this.#settings.canComment ||
      !capabilityReady ||
      empty ||
      over ||
      this.#hostReplaced;
    const cooling =
      this.#resolveCooldownDelayMs > 0 &&
      Date.now() - this.#resolveCooldownStartedAt < this.#resolveCooldownDelayMs;
    this.#resolveButton.disabled =
      submission?.checking === true ||
      !this.#settings.canResolve ||
      cooling;
    this.#retryButton.disabled =
      submission?.checking === true ||
      !this.#settings.canComment ||
      cooling;
    for (const input of this.#audienceOptions.querySelectorAll('input')) {
      (input as HTMLInputElement).disabled = frozen;
    }
    this.#syncResultActions();
  }

  #updateCount(maxBytes: number, bytes = utf8Bytes(normalizeLineEndings(this.#textarea.value))): void {
    this.#counter.textContent = this.#translate('timeline.composer.byteCount', {
      used: bytes,
      max: maxBytes,
    });
  }

  #renderSubmission(
    state: TimelineControllerState,
    formAvailable: boolean,
  ): void {
    const submission = state.submission;
    const phase = submission.phase;
    if (
      phase === 'committed' &&
      submission.submissionId !== null &&
      submission.submissionId !== this.#lastCommittedSubmissionId
    ) {
      this.#lastCommittedSubmissionId = submission.submissionId;
      // Clear exactly the sent audience draft. The editor was locked while the
      // submission was unresolved, so this is the sent snapshot.
      this.#drafts.delete(submission.audience);
      if (this.#activeAudience === submission.audience) {
        this.#textarea.value = '';
      }
    }
    if (phase === 'rejected') {
      // Restore the sent text for correction if this composer still holds it.
      const draft = this.#drafts.get(submission.audience);
      if (draft !== undefined && this.#activeAudience === submission.audience) {
        if (this.#textarea.value !== draft) {
          this.#textarea.value = draft;
        }
      }
    }
    const locked =
      editorLocked(phase) || submission.checking || submission.reconciliationRequired;
    this.#textarea.readOnly = locked || !this.#settings.canComment;
    for (const input of this.#audienceOptions.querySelectorAll('input')) {
      (input as HTMLInputElement).disabled = locked;
    }
    this.#resolveButton.hidden = !(
      this.#settings.canResolve &&
      (phase === 'pending' ||
        phase === 'unknown' ||
        submission.checking)
    );
    this.#retryButton.hidden = !(
      this.#settings.canComment &&
      phase === 'unknown' &&
      !submission.reconciliationRequired &&
      !submission.checking
    );
    this.#form.hidden = !formAvailable || this.#hostReplaced;
    this.#form.classList.toggle('is-internal', this.#activeAudience === 'internal');
    this.#translateSubmitForPhase(phase);
    this.#updateResolveCooldown(submission);
    this.#updateValidity();
    this.#updateNotice(state);

    const noticeText = this.#notice.hidden ? '' : (this.#notice.textContent ?? '');
    const signature = noticeText === ''
      ? ''
      : [
          phase,
          submission.submissionId ?? '',
          submission.checking ? '1' : '0',
          submission.autoFollowStopped ? '1' : '0',
          submission.retryAfterMs ?? '',
          submission.rejection?.code ?? '',
          noticeText,
        ].join('|');
    if (signature !== this.#lastAnnounceKey) {
      this.#lastAnnounceKey = signature;
      if (noticeText !== '') {
        this.#announcement = noticeText;
      }
    }
  }

  #translateSubmitForPhase(phase: SubmissionPhase): void {
    if (phase === 'sending') {
      this.#submitButton.textContent = this.#translate('timeline.composer.posting');
    } else {
      this.#updateSubmitLabel();
    }
  }

  #updateNotice(state: TimelineControllerState): void {
    const t = this.#translate;
    const submission = state.submission;
    const parts: string[] = [];
    if (submission.checking) {
      parts.push(t('timeline.submission.checking'));
    }
    switch (submission.phase) {
      case 'sending':
        parts.push(t('timeline.submission.sending'));
        break;
      case 'pending': {
        parts.push(t('timeline.submission.pending'));
        if (submission.retryAfterMs !== null && submission.retryAfterMs > 0) {
          parts.push(
            t('timeline.submission.retryAfter', {
              seconds: Math.ceil(submission.retryAfterMs / 1000),
            }),
          );
        }
        if (submission.autoFollowStopped) {
          parts.push(t('timeline.submission.pendingManual'));
        }
        break;
      }
      case 'unknown': {
        parts.push(t('timeline.submission.unknown'));
        if (submission.retryAfterMs !== null && submission.retryAfterMs > 0) {
          parts.push(
            t('timeline.submission.retryAfter', {
              seconds: Math.ceil(submission.retryAfterMs / 1000),
            }),
          );
        }
        if (submission.reconciliationRequired) {
          parts.push(t('timeline.submission.reconciliation'));
        } else if (submission.autoFollowStopped) {
          parts.push(t('timeline.submission.unknownManual'));
        }
        break;
      }
      case 'committed': {
        const receipt = submission.receipt;
        if (receipt?.projection === 'pending') {
          parts.push(t('timeline.submission.committedProjectionPending'));
        } else if (
          (state.filter.eventTypes?.length ?? 0) > 0 &&
          !(state.filter.eventTypes ?? []).includes('comment.created')
        ) {
          parts.push(t('timeline.submission.committedFiltered'));
        } else if (state.phase === 'loading') {
          parts.push(t('timeline.submission.committedRefreshing'));
        } else if (state.error !== null) {
          parts.push(t('timeline.submission.committedRefreshFailed'));
        } else {
          parts.push(t('timeline.submission.committed'));
        }
        break;
      }
      case 'rejected': {
        const rejection = submission.rejection;
        parts.push(
          rejection
            ? t('timeline.submission.rejected', {
                code: rejection.code,
                message: rejection.message,
              })
            : t('timeline.submission.rejectedUnknown'),
        );
        parts.push(t('timeline.submission.rejectedEdit'));
        break;
      }
      case 'expired':
        parts.push(t('timeline.submission.expired'));
        break;
      case 'editing':
      default:
        break;
    }
    if (
      submission.error !== null &&
      (submission.phase === 'unknown' || submission.phase === 'pending')
    ) {
      parts.push(
        t('timeline.submission.requestFailed', {
          message: submission.error.message,
        }),
      );
    }
    if (state.contractViolation === 'SUBMISSION_TERMINAL_CONFLICT') {
      parts.push(t('timeline.submission.conflict'));
    }
    const text = parts.join(' ').trim();
    this.#notice.textContent = text;
    this.#notice.hidden = text.length === 0;
    this.#notice.classList.toggle('is-error', submission.phase === 'rejected');
  }

  #updateDraftEvent(state: TimelineControllerState): void {
    if (this.#destroyed) {
      return;
    }
    // A readonly host normally gets no draft events. Balance an earlier dirty
    // notification once after resetDrafts(), including synchronous re-entry.
    if (!this.#settings.canComment && state.submission.phase === 'editing' && !this.#announcedUnsaved) {
      return;
    }
    const submission = state.submission;
    const hasDraft = (this.#drafts.get(this.#activeAudience) ?? '').length > 0;
    const frozen =
      editorLocked(submission.phase) || submission.reconciliationRequired;
    const detail = Object.freeze({
      scope: copyScope(state.context.scope),
      audience: this.#activeAudience,
      hasDraft,
      frozen,
      phase: submission.phase,
    });
    const signature = JSON.stringify(detail);
    if (signature === this.#lastDraftSignature) {
      return;
    }
    this.#lastDraftSignature = signature;
    this.#announcedUnsaved = hasDraft || frozen;
    this.#dispatch('timeline-draft-state', detail);
  }

  #updateFormVisibility(): void {
    if (this.#destroyed) {
      return;
    }
    const capabilities = this.#state?.capabilities ?? null;
    const formAvailable =
      this.#settings.canComment &&
      this.#state !== null &&
      (capabilities === null
        ? !this.#hideUntilCapabilities
        : capabilities.commentAudiences.length > 0 &&
          capabilities.maxCommentBytes > 0);
    const visibleForm = formAvailable && !this.#hostReplaced;
    this.#form.hidden = !visibleForm;
    if (!visibleForm) {
      // A read-only or non-posting surface must not keep input controls in the
      // DOM at all (the T2 demo and a11y contract check this). Result actions
      // live outside the form so an unresolved lookup stays available.
      this.#form.remove();
    } else if (!this.#form.isConnected) {
      this.#parent.insertBefore(this.#form, this.#notice);
    }
    this.#syncResultActions();
  }

  #syncResultActions(): void {
    this.#resultActions.hidden =
      this.#resolveButton.hidden && this.#retryButton.hidden;
  }

  /**
   * The element-side cooldown honors `retryAfterMs` for manual status actions
   * as well. The headless controller keeps manual resolve user-driven and only
   * suppresses concurrency; this UI guard prevents rapid repeat clicks without
   * adding an implicit timer to the controller.
   */
  #updateResolveCooldown(submission: TimelineControllerState['submission']): void {
    if (this.#destroyed) {
      return;
    }
    const wait = submission.retryAfterMs ?? 0;
    const applies =
      (submission.phase === 'pending' || submission.phase === 'unknown') &&
      wait > 0;
    const checkingFinished =
      this.#lastCooldownChecking && !submission.checking;
    const resultArrived =
      this.#lastCooldownPhase !== submission.phase ||
      this.#lastCooldownRetryAfter !== (submission.retryAfterMs ?? null) ||
      checkingFinished;
    this.#lastCooldownPhase = submission.phase;
    this.#lastCooldownChecking = submission.checking;
    this.#lastCooldownRetryAfter = submission.retryAfterMs ?? null;
    if (!applies) {
      this.#clearResolveCooldown();
      return;
    }
    if (!resultArrived) {
      return;
    }
    // Invalidate the old generation before the host-facing cancel. A cancel
    // may synchronously re-enter destroy or context handling; only this call
    // may claim the slot afterwards if no re-entry changed the generation.
    const clearedGeneration = this.#clearResolveCooldown();
    if (this.#destroyed || clearedGeneration !== this.#resolveCooldownGeneration) {
      return;
    }
    // Compare elapsed time instead of building `now + wait`: for a very large
    // safe-integer wait that epoch sum can exceed MAX_SAFE_INTEGER and round
    // down, which would shorten the logical cooldown.
    const startedAt = Date.now();
    const generation = this.#resolveCooldownGeneration + 1;
    this.#resolveCooldownGeneration = generation;
    this.#resolveCooldownStartedAt = startedAt;
    this.#resolveCooldownDelayMs = wait;
    let timer: ScheduledLongTimer;
    try {
      timer = scheduleLongTimer(browserTimerHost, wait, () => {
        // A stale generation or detached slot must not release a newer
        // cooldown.
        if (
          this.#destroyed ||
          generation !== this.#resolveCooldownGeneration ||
          this.#resolveCooldownStartedAt !== startedAt ||
          this.#resolveCooldownDelayMs !== wait
        ) {
          return;
        }
        this.#resolveCooldownTimer = null;
        this.#resolveCooldownStartedAt = 0;
        this.#resolveCooldownDelayMs = 0;
        this.#updateValidity();
      });
    } catch (error) {
      if (generation === this.#resolveCooldownGeneration) {
        this.#resolveCooldownStartedAt = 0;
        this.#resolveCooldownDelayMs = 0;
      }
      throw error;
    }
    // Host arm is a boundary too. A re-entry may have destroyed or replaced
    // this generation while the timer was armed; never install a timer this
    // call no longer owns, and release the returned one instead.
    if (
      this.#destroyed ||
      generation !== this.#resolveCooldownGeneration ||
      this.#resolveCooldownStartedAt !== startedAt ||
      this.#resolveCooldownDelayMs !== wait
    ) {
      timer.cancel();
      return;
    }
    this.#resolveCooldownTimer = timer;
  }

  #clearResolveCooldown(): number {
    // Invalidate in-flight callbacks and detach this generation before the
    // host-facing cancel, which may synchronously re-enter.
    this.#resolveCooldownGeneration += 1;
    const generation = this.#resolveCooldownGeneration;
    const timer = this.#resolveCooldownTimer;
    this.#resolveCooldownTimer = null;
    this.#resolveCooldownStartedAt = 0;
    this.#resolveCooldownDelayMs = 0;
    if (timer !== null) {
      timer.cancel();
    }
    return generation;
  }

  #resetDrafts(): void {
    this.#composing = false;
    this.#drafts.clear();
    this.#textarea.value = '';
    this.#unmount();
    this.#lastDraftSignature = '';
    this.#lastCommittedSubmissionId = null;
    this.#lastAnnounceKey = '';
    // A pending announcement belongs to the discarded scope/audience. Left in
    // place it would be taken by the next view render and announced as if it
    // described the new generation.
    this.#announcement = null;
  }

  #runSubmit(): void {
    if (this.#destroyed || this.#controller === null) {
      return;
    }
    if (this.#composing || !this.#settings.canComment || this.#submitButton.disabled) {
      return;
    }
    const normalized = normalizeLineEndings(this.#textarea.value);
    if (normalized.trim().length === 0) {
      return;
    }
    const maxBytes = this.#maxBytesForState();
    if (utf8Bytes(normalized) > maxBytes) {
      this.#updateValidity();
      return;
    }
    if (this.#textarea.value !== normalized) {
      this.#textarea.value = normalized;
    }
    this.#drafts.set(this.#activeAudience, normalized);
    try {
      const result = this.#controller.submit({
        audience: this.#activeAudience,
        body: { format: 'plain', text: normalized },
      });
      void result.catch(() => {
        if (this.#destroyed) {
          return;
        }
        this.#limitError.textContent = this.#translate('timeline.composer.invalid');
        this.#limitError.hidden = false;
      });
    } catch {
      this.#limitError.textContent = this.#translate('timeline.composer.invalid');
      this.#limitError.hidden = false;
    }
  }

  #run(operation: () => Promise<unknown> | undefined): void {
    if (this.#destroyed) {
      return;
    }
    try {
      const result = operation();
      if (result && typeof result.catch === 'function') {
        void result.catch(() => {
          // Controller failures surface through state.
        });
      }
    } catch {
      // Invalid host state is reported through the controller; keep the UI.
    }
  }
}
