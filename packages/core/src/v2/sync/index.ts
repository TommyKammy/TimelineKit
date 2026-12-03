/** Transport-neutral M5 snapshot/delta reducer; no timers, I/O, or credentials. */
import type { ReadonlyScope, ValidationResult } from '../../model.js';
import { LIMITS } from '../../model.js';
import {
  canonicalJson,
  deepFreeze,
  hasControlCharacters,
  hasOnlyValidUnicode,
  jsonUtf8ByteLength,
  utf8ByteLength,
} from '../../internal/json.js';
import { validateV2Page, type V2Page } from '../index.js';
import { validateEditProjection, type EditProjection } from '../edits/index.js';
import { sha256 } from './sha256.js';

export type SyncEntry = V2Page['entries'][number];
export type SyncSnapshot = Readonly<{
  schemaVersion: 2;
  kind: 'snapshot';
  checkpoint: string;
  page: V2Page;
  companions: readonly EditProjection[];
}>;
export type SyncPage = Readonly<{
  schemaVersion: 2;
  kind: 'page';
  page: V2Page;
  companions: readonly EditProjection[];
}>;
export type SyncChange = Readonly<
  | {
      type: 'upsert';
      placement: 'existing' | 'new';
      entry: SyncEntry;
      companion?: EditProjection;
    }
  | { type: 'remove'; entryId: string }
>;
export type SyncDelta = Readonly<{
  schemaVersion: 2;
  kind: 'delta';
  scope: ReadonlyScope;
  viewId: string;
  accessVersion: string;
  base: string;
  next: string;
  changes: readonly SyncChange[];
}>;
export type SyncReset = Readonly<{
  schemaVersion: 2;
  kind: 'reset';
  reason: 'gap' | 'expired' | 'overflow' | 'access_changed';
}>;
export type SyncFrame = SyncDelta | SyncReset;
type Overlay = Readonly<
  | { entryId: string; type: 'remove' }
  | {
      entryId: string;
      type: 'upsert';
      placement: 'existing' | 'new';
      entry: SyncEntry;
    }
>;
type Seen = Readonly<{ base: string; next: string; fingerprint: string }>;
type Fence = Readonly<{ entryId: string; version: number }>;
export type SyncState = Readonly<
  | {
      phase: 'live';
      generation: number;
      scope: ReadonlyScope;
      viewId: string;
      accessVersion: string;
      checkpoint: string;
      baseline: readonly SyncEntry[];
      nextCursor: string | null;
      overlay: readonly Overlay[];
      companions: readonly EditProjection[];
      fences: readonly Fence[];
      seen: readonly Seen[];
    }
  | {
      phase: 'reset_required';
      generation: number;
      reason: 'gap' | 'expired' | 'overflow' | 'invalid';
    }
  | { phase: 'revoked'; generation: number }
>;
export type SyncView = Readonly<{
  entries: readonly SyncEntry[];
  newEntries: readonly SyncEntry[];
  companions: readonly EditProjection[];
  nextCursor: string | null;
}>;
const MAX_OVERLAY = 100,
  MAX_OVERLAY_BYTES = 1024 * 1024,
  MAX_HISTORY = 32;
const invalid = Symbol('invalid sync contract');
const failure = (): ValidationResult<never> => ({
  ok: false,
  issues: Object.freeze([Object.freeze({ path: '', code: 'TYPE' as const })]),
});
type Obj = Record<string, unknown>;
/** Read closed data descriptors only; nested DTOs are copied by v2 validators. */
function record(input: unknown, keys: readonly string[]): Obj {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw invalid;
  const proto = Object.getPrototypeOf(input);
  if (proto !== Object.prototype && proto !== null) throw invalid;
  const descriptors = Object.getOwnPropertyDescriptors(input);
  if (Reflect.ownKeys(descriptors).length !== keys.length) throw invalid;
  const result: Obj = Object.create(null);
  for (const key of keys) {
    const d = descriptors[key];
    if (!d || !('value' in d) || !d.enumerable) throw invalid;
    result[key] = d.value;
  }
  return result;
}
function array(input: unknown, max: number): unknown[] {
  if (!Array.isArray(input) || Object.getPrototypeOf(input) !== Array.prototype)
    throw invalid;
  const ds: Record<string, PropertyDescriptor> =
    Object.getOwnPropertyDescriptors(input);
  const n: unknown = ds.length?.value;
  if (
    typeof n !== 'number' ||
    !Number.isSafeInteger(n) ||
    n < 0 ||
    n > max ||
    Reflect.ownKeys(ds).length !== n + 1
  )
    throw invalid;
  return Array.from({ length: n }, (_, i) => {
    const d = ds[String(i)];
    if (!d || !('value' in d) || !d.enumerable) throw invalid;
    return d.value;
  });
}
const token = (v: unknown): v is string =>
  typeof v === 'string' &&
  v.length > 0 &&
  hasOnlyValidUnicode(v) &&
  !hasControlCharacters(v) &&
  utf8ByteLength(v) <= LIMITS.cursorBytesMax;
const identifier = (v: unknown): v is string =>
  typeof v === 'string' &&
  v.length > 0 &&
  hasOnlyValidUnicode(v) &&
  [...v].length <= LIMITS.identifierCharsMax &&
  !hasControlCharacters(v);
const sameScope = (a: ReadonlyScope, b: ReadonlyScope) =>
  a.tenantId === b.tenantId &&
  a.subject.type === b.subject.type &&
  a.subject.id === b.subject.id;
/** Projection versions order one entry only; capabilities remain independent. */
function monotonic(current: SyncEntry, incoming: SyncEntry): boolean {
  const oldEntry = current.entry,
    newEntry = incoming.entry;
  if (newEntry.projectionVersion < oldEntry.projectionVersion) return false;
  if (
    oldEntry.contentState !== 'visible' &&
    newEntry.contentState === 'visible'
  )
    return false;
  return (
    newEntry.projectionVersion !== oldEntry.projectionVersion ||
    canonicalJson(newEntry) === canonicalJson(oldEntry)
  );
}
function validGeneration(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}
function validated<T>(parse: () => T): ValidationResult<T> {
  try {
    return { ok: true, value: deepFreeze(parse()) };
  } catch {
    return failure();
  }
}
function ensureSize(value: unknown, max: number): void {
  if (jsonUtf8ByteLength(value) > max) throw invalid;
}
function companionFor(
  input: unknown,
  entry: SyncEntry,
  scope: ReadonlyScope,
  accessVersion: string,
): EditProjection {
  const parsed = validateEditProjection(input);
  if (!parsed.ok) throw invalid;
  const item = parsed.value;
  const row = entry.entry;
  if (
    item.contentState !== 'visible' ||
    row.contentState !== 'visible' ||
    row.content.kind !== 'comment' ||
    item.entryId !== row.id ||
    !sameScope(item.scope, scope) ||
    item.accessVersion !== accessVersion ||
    item.writeRevision !== entry.writeRevision ||
    (item.projectionVersion !== undefined && item.projectionVersion !== row.projectionVersion) ||
    item.audience !== row.audience
  )
    throw invalid;
  const body = row.content.body;
  if (item.body.format === 'unsupported') {
    if (
      body.format !== 'structured' ||
      item.body.codec !== body.codec ||
      item.body.formatVersion !== body.formatVersion ||
      item.body.plainText !== body.plainText
    )
      throw invalid;
  } else if (canonicalJson(item.body) !== canonicalJson(body)) throw invalid;
  return item;
}
function pageCompanions(
  input: unknown,
  page: V2Page,
): readonly EditProjection[] {
  const items = array(input, LIMITS.pageSizeMax);
  const seen = new Set<string>();
  const output: EditProjection[] = [];
  for (const item of items) {
    const parsed = validateEditProjection(item);
    if (!parsed.ok || seen.has(parsed.value.entryId)) throw invalid;
    const entry = page.entries.find(
      (row) => row.entry.id === parsed.value.entryId,
    );
    if (!entry) throw invalid;
    const companion = companionFor(
      parsed.value,
      entry,
      page.scope,
      page.accessVersion,
    );
    seen.add(companion.entryId);
    output.push(companion);
  }
  return output;
}
export function validateSyncSnapshot(
  input: unknown,
): ValidationResult<SyncSnapshot> {
  return validated(() => {
    const raw = record(input, [
      'schemaVersion',
      'kind',
      'checkpoint',
      'page',
      'companions',
    ]);
    if (
      raw.schemaVersion !== 2 ||
      raw.kind !== 'snapshot' ||
      !token(raw.checkpoint)
    )
      throw invalid;
    const page = validateV2Page(raw.page);
    if (!page.ok) throw invalid;
    const value = {
      schemaVersion: 2 as const,
      kind: 'snapshot' as const,
      checkpoint: raw.checkpoint,
      page: page.value,
      companions: pageCompanions(raw.companions, page.value),
    };
    ensureSize(value, LIMITS.pageResponseBytesMax);
    return value;
  });
}
export function validateSyncPage(input: unknown): ValidationResult<SyncPage> {
  return validated(() => {
    const raw = record(input, ['schemaVersion', 'kind', 'page', 'companions']);
    if (raw.schemaVersion !== 2 || raw.kind !== 'page') throw invalid;
    const page = validateV2Page(raw.page);
    if (!page.ok) throw invalid;
    const value: SyncPage = {
      schemaVersion: 2,
      kind: 'page',
      page: page.value,
      companions: pageCompanions(raw.companions, page.value),
    };
    ensureSize(value, LIMITS.pageResponseBytesMax);
    return value;
  });
}
export function validateSyncFrame(input: unknown): ValidationResult<SyncFrame> {
  return validated(() => {
    if (!input || typeof input !== 'object' || Array.isArray(input))
      throw invalid;
    const kind = Object.getOwnPropertyDescriptor(input, 'kind');
    if (!kind || !('value' in kind)) throw invalid;
    if (kind.value === 'reset') {
      const raw = record(input, ['schemaVersion', 'kind', 'reason']);
      if (
        raw.schemaVersion !== 2 ||
        !['gap', 'expired', 'overflow', 'access_changed'].includes(
          raw.reason as string,
        )
      )
        throw invalid;
      return {
        schemaVersion: 2 as const,
        kind: 'reset' as const,
        reason: raw.reason as SyncReset['reason'],
      };
    }
    const raw = record(input, [
      'schemaVersion',
      'kind',
      'scope',
      'viewId',
      'accessVersion',
      'base',
      'next',
      'changes',
    ]);
    if (
      raw.schemaVersion !== 2 ||
      raw.kind !== 'delta' ||
      !token(raw.base) ||
      !token(raw.next) ||
      raw.base === raw.next
    )
      throw invalid;
    const changes = array(raw.changes, 100);
    if (changes.length === 0) throw invalid;
    const requested: unknown[] = [];
    const kinds: Array<
      | { type: 'remove'; entryId: string }
      | { type: 'upsert'; placement: 'existing' | 'new'; companion?: unknown }
    > = [];
    for (const item of changes) {
      if (!item || typeof item !== 'object') throw invalid;
      const type = Object.getOwnPropertyDescriptor(item, 'type');
      if (!type || !('value' in type)) throw invalid;
      if (type.value === 'remove') {
        const r = record(item, ['type', 'entryId']);
        if (!identifier(r.entryId)) throw invalid;
        kinds.push({ type: 'remove', entryId: r.entryId });
      } else if (type.value === 'upsert') {
        const hasCompanion =
          Object.getOwnPropertyDescriptor(item, 'companion') !== undefined;
        const r = record(
          item,
          hasCompanion
            ? ['type', 'placement', 'entry', 'companion']
            : ['type', 'placement', 'entry'],
        );
        if (r.placement !== 'existing' && r.placement !== 'new') throw invalid;
        kinds.push(
          hasCompanion
            ? { type: 'upsert', placement: r.placement, companion: r.companion }
            : { type: 'upsert', placement: r.placement },
        );
        requested.push(r.entry);
      } else throw invalid;
    }
    const page = validateV2Page({
      schemaVersion: 2,
      scope: raw.scope,
      viewId: raw.viewId,
      accessVersion: raw.accessVersion,
      entries: requested,
      nextCursor: null,
      capabilities: { edit: false, delete: false },
    });
    if (!page.ok) throw invalid;
    let index = 0;
    const ids = new Set<string>();
    const output: SyncChange[] = [];
    for (const item of kinds) {
      if (item.type === 'remove') {
        if (ids.has(item.entryId)) throw invalid;
        ids.add(item.entryId);
        output.push(item);
      } else {
        const entry = page.value.entries[index++];
        if (!entry || ids.has(entry.entry.id)) throw invalid;
        ids.add(entry.entry.id);
        output.push(
          Object.hasOwn(item, 'companion')
            ? {
                type: 'upsert',
                placement: item.placement,
                entry,
                companion: companionFor(
                  item.companion,
                  entry,
                  page.value.scope,
                  page.value.accessVersion,
                ),
              }
            : { type: 'upsert', placement: item.placement, entry },
        );
      }
    }
    const result: SyncDelta = {
      schemaVersion: 2,
      kind: 'delta',
      scope: page.value.scope,
      viewId: page.value.viewId,
      accessVersion: page.value.accessVersion,
      base: raw.base,
      next: raw.next,
      changes: output,
    };
    ensureSize(result, MAX_OVERLAY_BYTES);
    return result;
  });
}
function reset(
  generation: number,
  reason: 'gap' | 'expired' | 'overflow' | 'invalid',
): SyncState {
  return deepFreeze({ phase: 'reset_required', generation, reason });
}
function revoked(generation: number): SyncState {
  return deepFreeze({ phase: 'revoked', generation });
}
/** Called only for a newly authorized snapshot; generation belongs to the caller. */
export function initializeSync(
  input: unknown,
  generation: number,
): ValidationResult<SyncState> {
  const parsed = validateSyncSnapshot(input);
  if (!parsed.ok || !validGeneration(generation)) return failure();
  const page = parsed.value.page;
  return {
    ok: true,
    value: deepFreeze({
      phase: 'live',
      generation,
      scope: page.scope,
      viewId: page.viewId,
      accessVersion: page.accessVersion,
      checkpoint: parsed.value.checkpoint,
      baseline: [...page.entries],
      nextCursor: page.nextCursor,
      overlay: [],
      companions: [...parsed.value.companions],
      fences: [],
      seen: [],
    }),
  };
}
/** Old stream generations are ignored. Invalid/current-context frames force reset. */
export function applySyncFrame(
  state: SyncState,
  input: unknown,
  generation: number,
): SyncState {
  if (state.phase !== 'live' || generation !== state.generation) return state;
  const parsed = validateSyncFrame(input);
  if (!parsed.ok) return reset(generation, 'invalid');
  const frame = parsed.value;
  if (frame.kind === 'reset')
    return frame.reason === 'access_changed'
      ? revoked(generation)
      : reset(generation, frame.reason);
  if (!sameScope(frame.scope, state.scope) || frame.viewId !== state.viewId)
    return reset(generation, 'gap');
  if (frame.accessVersion !== state.accessVersion) return revoked(generation);
  const fingerprint = sha256(canonicalJson(frame));
  const replay = state.seen.find(
    (x) => x.base === frame.base && x.next === frame.next,
  );
  if (replay)
    return replay.fingerprint === fingerprint
      ? state
      : reset(generation, 'gap');
  if (
    frame.base !== state.checkpoint ||
    state.seen.some((x) => x.next === frame.next || x.base === frame.base)
  )
    return reset(generation, 'gap');
  const overlays = new Map(state.overlay.map((item) => [item.entryId, item]));
  const companions = new Map(
    state.companions.map((item) => [item.entryId, item]),
  );
  const fences = new Map(
    state.fences.map((item) => [item.entryId, item.version]),
  );
  let baseline = [...state.baseline];
  const baselineIds = new Set(baseline.map((item) => item.entry.id));
  for (const change of frame.changes) {
    const entryId =
      change.type === 'remove' ? change.entryId : change.entry.entry.id;
    const prior = overlays.get(entryId);
    if (change.type === 'remove') {
      if (fences.has(entryId)) return reset(generation, 'gap');
      overlays.set(entryId, { type: 'remove', entryId });
      companions.delete(entryId);
      baseline = baseline.filter((item) => item.entry.id !== entryId);
      baselineIds.delete(entryId);
    } else {
      if (
        prior?.type === 'remove' ||
        (prior?.type === 'upsert' && prior.placement !== change.placement) ||
        (change.placement === 'new' && baselineIds.has(entryId))
      )
        return reset(generation, 'gap');
      const current =
        prior?.type === 'upsert'
          ? prior.entry
          : baseline.find((item) => item.entry.id === entryId);
      const fence = fences.get(entryId);
      if (fence !== undefined && change.entry.entry.projectionVersion < fence) {
        if (
          change.entry.entry.contentState !== 'visible' &&
          current?.entry.contentState === 'visible'
        )
          return reset(generation, 'gap');
        continue;
      }
      if (current && !monotonic(current, change.entry))
        return reset(generation, 'gap');
      if (fence !== undefined) fences.delete(entryId);
      const oldCompanion = companions.get(entryId);
      if (
        current &&
        current.entry.projectionVersion ===
          change.entry.entry.projectionVersion &&
        oldCompanion?.contentState === 'visible' &&
        change.companion?.contentState === 'visible' &&
        canonicalJson({
          attachments: oldCompanion.attachments,
          mentions: oldCompanion.mentions,
          editedAt: oldCompanion.editedAt,
        }) !==
          canonicalJson({
            attachments: change.companion.attachments,
            mentions: change.companion.mentions,
            editedAt: change.companion.editedAt,
          })
      )
        return reset(generation, 'gap');
      overlays.set(entryId, {
        type: 'upsert',
        entryId,
        placement: change.placement,
        entry: change.entry,
      });
      if (change.companion) companions.set(entryId, change.companion);
      else companions.delete(entryId);
      if (change.placement === 'existing')
        baseline = baseline.map((item) =>
          item.entry.id === entryId ? change.entry : item,
        );
    }
  }
  const overlay = [...overlays.values()];
  const fenceValues = [...fences].map(([entryId, version]) => ({
    entryId,
    version,
  }));
  const companionValues = [...companions.values()];
  const overlayCompanions = companionValues.filter((item) =>
    overlays.has(item.entryId),
  );
  if (
    overlay.length > MAX_OVERLAY ||
    jsonUtf8ByteLength({
      overlay,
      companions: overlayCompanions,
      fences: fenceValues,
    }) > MAX_OVERLAY_BYTES
  )
    return reset(generation, 'overflow');
  const retainedIds = new Set([
    ...baseline.map((item) => item.entry.id),
    ...overlay.map((item) => item.entryId),
  ]);
  if (
    retainedIds.size > LIMITS.retainedEntriesMax ||
    jsonUtf8ByteLength({
      baseline,
      overlay,
      companions: companionValues,
      fences: fenceValues,
    }) > LIMITS.retainedDtoBytesMax
  )
    return reset(generation, 'overflow');
  const seen = [
    ...state.seen,
    { base: frame.base, next: frame.next, fingerprint },
  ].slice(-MAX_HISTORY);
  return deepFreeze({
    ...state,
    checkpoint: frame.next,
    baseline,
    overlay,
    companions: companionValues,
    fences: fenceValues,
    seen,
  });
}
/** A newer same-access page is adopted with a fence until the stream catches up. */
export function applySyncPage(
  state: SyncState,
  input: unknown,
  generation: number,
  requestedCursor: string,
): SyncState {
  if (state.phase !== 'live' || generation !== state.generation) return state;
  if (!token(requestedCursor) || requestedCursor !== state.nextCursor)
    return state;
  const parsed = validateSyncPage(input);
  if (!parsed.ok) return reset(generation, 'invalid');
  const { page } = parsed.value;
  if (!sameScope(page.scope, state.scope) || page.viewId !== state.viewId)
    return reset(generation, 'gap');
  if (page.accessVersion !== state.accessVersion) return revoked(generation);
  if (page.nextCursor === requestedCursor) return reset(generation, 'gap');
  const byId = new Map(state.baseline.map((item) => [item.entry.id, item]));
  const overlays = new Map(state.overlay.map((item) => [item.entryId, item]));
  const fences = new Map(
    state.fences.map((item) => [item.entryId, item.version]),
  );
  const companions = new Map(
    state.companions.map((item) => [item.entryId, item]),
  );
  const incomingCompanions = new Map(
    parsed.value.companions.map((item) => [item.entryId, item]),
  );
  for (const entry of page.entries) {
    let update = overlays.get(entry.entry.id);
    if (update?.type === 'remove') continue;
    if (update?.type === 'upsert' && update.placement === 'new')
      return reset(generation, 'gap');
    let adopted = false;
    if (update?.type === 'upsert' && !monotonic(entry, update.entry)) {
      if (
        entry.entry.projectionVersion <= update.entry.entry.projectionVersion ||
        !monotonic(update.entry, entry)
      )
        return reset(generation, 'gap');
      update = { ...update, entry };
      overlays.set(entry.entry.id, update);
      fences.set(entry.entry.id, entry.entry.projectionVersion);
      adopted = true;
    }
    const prior = byId.get(entry.entry.id);
    if (prior && !update && canonicalJson(prior) !== canonicalJson(entry))
      return reset(generation, 'gap');
    if (!prior)
      byId.set(
        entry.entry.id,
        update?.type === 'upsert' ? update.entry : entry,
      );
    else if (adopted) byId.set(entry.entry.id, entry);
    if (!update || adopted) {
      const companion = incomingCompanions.get(entry.entry.id);
      const current = companions.get(entry.entry.id);
      if (
        !adopted &&
        companion &&
        current &&
        canonicalJson(companion) !== canonicalJson(current)
      )
        return reset(generation, 'gap');
      if (companion) companions.set(entry.entry.id, companion);
      else companions.delete(entry.entry.id);
    }
  }
  const baseline = [...byId.values()];
  const overlay = [...overlays.values()];
  const fenceValues = [...fences].map(([entryId, version]) => ({
    entryId,
    version,
  }));
  const retainedIds = new Set([
    ...baseline.map((item) => item.entry.id),
    ...overlay.map((item) => item.entryId),
  ]);
  const companionValues = [...companions.values()];
  const overlayCompanions = companionValues.filter((item) =>
    overlays.has(item.entryId),
  );
  if (
    overlay.length > MAX_OVERLAY ||
    jsonUtf8ByteLength({
      overlay,
      companions: overlayCompanions,
      fences: fenceValues,
    }) > MAX_OVERLAY_BYTES
  )
    return reset(generation, 'overflow');
  if (
    retainedIds.size > LIMITS.retainedEntriesMax ||
    jsonUtf8ByteLength({
      baseline,
      overlay,
      companions: companionValues,
      fences: fenceValues,
    }) > LIMITS.retainedDtoBytesMax
  )
    return reset(generation, 'overflow');
  return deepFreeze({
    ...state,
    baseline,
    overlay,
    companions: companionValues,
    fences: fenceValues,
    nextCursor: page.nextCursor,
  });
}
/** Existing rows retain baseline order; newly committed rows are separate. */
export function visibleSyncRows(state: SyncState): SyncView | null {
  if (state.phase !== 'live') return null;
  const overlays = new Map(state.overlay.map((item) => [item.entryId, item]));
  const entries: SyncEntry[] = [];
  for (const original of state.baseline) {
    const update = overlays.get(original.entry.id);
    if (update?.type === 'remove') continue;
    entries.push(update?.type === 'upsert' ? update.entry : original);
  }
  const newEntries = state.overlay
    .filter(
      (item): item is Extract<Overlay, { type: 'upsert' }> =>
        item.type === 'upsert' && item.placement === 'new',
    )
    .map((item) => item.entry);
  return deepFreeze({
    entries,
    newEntries,
    companions: state.companions,
    nextCursor: state.nextCursor,
  });
}
