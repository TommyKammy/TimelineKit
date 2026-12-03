/** M1 wire contracts. Principal identity is always supplied by the host session. */
import type {
  ReadonlyScope,
  ReadonlyTimelineEntry,
  ValidationResult,
} from "../model.js";
import { LIMITS } from "../model.js";
import { validateTimelineEntry } from "../validate.js";
import {
  UNSAFE_KEYS,
  codePointLength,
  deepFreeze,
  hasControlCharacters,
  hasOnlyValidUnicode,
  jsonUtf8ByteLength,
  utf8ByteLength,
} from "../internal/json.js";

export type V2OperationCommand = Readonly<
  {
    schemaVersion: 2;
    scope: ReadonlyScope;
    operationId: string;
    targetId: string;
    expectedWriteRevision: string;
  } & (
    | { kind: "edit"; body: Readonly<{ format: "plain"; text: string }> }
    | { kind: "delete"; reason?: string }
  )
>;
export type V2OperationLookup = Readonly<{
  schemaVersion: 2;
  scope: ReadonlyScope;
  operationId: string;
}>;
export type V2OperationResult = Readonly<
  | {
      schemaVersion: 2;
      status: "committed";
      scope: ReadonlyScope;
      operationId: string;
      targetId: string;
      writeRevision: string;
      projectionVersion: number;
    }
  | {
      schemaVersion: 2;
      status: "pending";
      operationId: string;
      retryAfterMs?: number;
    }
  | {
      schemaVersion: 2;
      status: "rejected";
      operationId: string;
      code: "NOT_ALLOWED" | "REVISION_CONFLICT" | "INVALID_OPERATION";
    }
  | { schemaVersion: 2; status: "unknown" | "expired"; operationId: string }
>;
export type V2Error = Readonly<{
  schemaVersion: 2;
  code:
    | "UNAUTHENTICATED"
    | "FORBIDDEN"
    | "NOT_FOUND"
    | "IDEMPOTENCY_CONFLICT"
    | "CURSOR_EXPIRED"
    | "INVALID_REQUEST"
    | "UNAVAILABLE";
}>;
export type V2Capabilities = Readonly<{ edit: boolean; delete: boolean }>;
export type V2Page = Readonly<{
  schemaVersion: 2;
  scope: ReadonlyScope;
  viewId: string;
  accessVersion: string;
  entries: readonly Readonly<{
    entry: ReadonlyTimelineEntry;
    writeRevision: string | null;
    capabilities: V2Capabilities;
  }>[];
  nextCursor: string | null;
  capabilities: V2Capabilities;
}>;

const failure = (): ValidationResult<never> => ({
  ok: false,
  issues: Object.freeze([Object.freeze({ path: "", code: "TYPE" as const })]),
});
type Obj = Record<string, unknown>;
const invalidInput = Symbol("invalid input");
// Snapshot only plain JSON data descriptors; never invoke getters or retain caller references.
function copy(
  value: unknown,
  depth = 0,
  budget = { left: 100000, bytes: LIMITS.pageResponseBytesMax },
): unknown {
  if (--budget.left < 0 || --budget.bytes < 0 || depth > 20) throw invalidInput;
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw invalidInput;
    return value;
  }
  if (typeof value === "string") {
    if (!hasOnlyValidUnicode(value)) throw invalidInput;
    budget.bytes -= utf8ByteLength(value);
    if (budget.bytes < 0) throw invalidInput;
    return value;
  }
  if (typeof value !== "object") throw invalidInput;
  const proto = Object.getPrototypeOf(value);
  if (Array.isArray(value)) {
    const descriptors: Record<string, PropertyDescriptor> =
      Object.getOwnPropertyDescriptors(value);
    const length = descriptors.length;
    const size: unknown = length?.value;
    if (
      proto !== Array.prototype ||
      typeof size !== "number" ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      size > 10000
    )
      throw invalidInput;
    if (Reflect.ownKeys(descriptors).length !== size + 1) throw invalidInput;
    return Array.from({ length: size }, (_, i) => {
      const d = descriptors[String(i)];
      if (!d || !("value" in d) || !d.enumerable) throw invalidInput;
      return copy(d.value, depth + 1, budget);
    });
  }
  if (proto !== Object.prototype && proto !== null) throw invalidInput;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const out: Obj = Object.create(null);
  for (const key of Reflect.ownKeys(descriptors)) {
    if (
      typeof key !== "string" ||
      UNSAFE_KEYS.has(key) ||
      !hasOnlyValidUnicode(key)
    )
      throw invalidInput;
    budget.bytes -= utf8ByteLength(key);
    if (budget.bytes < 0) throw invalidInput;
    const d = descriptors[key]!;
    if (!("value" in d) || !d.enumerable) throw invalidInput;
    out[key] = copy(d.value, depth + 1, budget);
  }
  return out;
}
const obj = (v: unknown): v is Obj =>
  typeof v === "object" && v !== null && !Array.isArray(v);
function fields(
  v: unknown,
  required: string[],
  optional: string[] = [],
): v is Obj {
  return (
    obj(v) &&
    required.every((k) => Object.hasOwn(v, k)) &&
    Object.keys(v).every((k) => required.includes(k) || optional.includes(k))
  );
}
const id = (v: unknown): v is string =>
  typeof v === "string" &&
  v.length > 0 &&
  [...v].length <= LIMITS.identifierCharsMax &&
  !hasControlCharacters(v);
const text = (v: unknown, max: number): v is string =>
  typeof v === "string" && utf8ByteLength(v) <= max;
const scope = (v: unknown): v is ReadonlyScope =>
  fields(v, ["tenantId", "subject"]) &&
  id(v.tenantId) &&
  fields(v.subject, ["type", "id"]) &&
  id(v.subject.type) &&
  id(v.subject.id);
const caps = (v: unknown): v is V2Capabilities =>
  fields(v, ["edit", "delete"]) &&
  typeof v.edit === "boolean" &&
  typeof v.delete === "boolean";
const base = (v: unknown, keys: string[], optional: string[] = []) =>
  fields(v, ["schemaVersion", ...keys], optional) && v.schemaVersion === 2;
function validate<T>(
  input: unknown,
  predicate: (v: unknown) => boolean,
): ValidationResult<T> {
  try {
    const cloned = copy(input);
    return predicate(cloned)
      ? { ok: true, value: deepFreeze(cloned as T) }
      : failure();
  } catch {
    return failure();
  }
}
export function validateV2OperationCommand(
  input: unknown,
): ValidationResult<V2OperationCommand> {
  return validate(input, (v) => {
    if (!obj(v)) return false;
    const common = [
      "scope",
      "operationId",
      "targetId",
      "expectedWriteRevision",
      "kind",
    ];
    if (
      !base(
        v,
        v.kind === "edit" ? [...common, "body"] : common,
        v.kind === "delete" ? ["reason"] : [],
      )
    )
      return false;
    if (
      !scope(v.scope) ||
      !id(v.operationId) ||
      !id(v.targetId) ||
      !id(v.expectedWriteRevision)
    )
      return false;
    if (v.kind === "edit")
      return (
        fields(v.body, ["format", "text"]) &&
        v.body.format === "plain" &&
        text(v.body.text, LIMITS.plainTextBytesMax) &&
        v.body.text.trim().length > 0
      );
    return (
      v.kind === "delete" &&
      (!Object.hasOwn(v, "reason") ||
        (text(v.reason, LIMITS.errorMessageBytesMax) &&
          codePointLength(v.reason) <= 1000 &&
          v.reason.trim().length > 0))
    );
  });
}
export function validateV2OperationLookup(
  input: unknown,
): ValidationResult<V2OperationLookup> {
  return validate(
    input,
    (v) =>
      base(v, ["scope", "operationId"]) &&
      scope((v as Obj).scope) &&
      id((v as Obj).operationId),
  );
}
export function validateV2OperationResult(
  input: unknown,
): ValidationResult<V2OperationResult> {
  return validate(input, (v) => {
    if (!obj(v) || !id(v.operationId)) return false;
    if (v.status === "committed")
      return (
        base(v, [
          "status",
          "scope",
          "operationId",
          "targetId",
          "writeRevision",
          "projectionVersion",
        ]) &&
        scope(v.scope) &&
        id(v.targetId) &&
        id(v.writeRevision) &&
        Number.isSafeInteger(v.projectionVersion) &&
        (v.projectionVersion as number) >= 1
      );
    if (v.status === "pending")
      return (
        base(v, ["status", "operationId"], ["retryAfterMs"]) &&
        (!Object.hasOwn(v, "retryAfterMs") ||
          (Number.isSafeInteger(v.retryAfterMs) &&
            (v.retryAfterMs as number) >= 0 &&
            (v.retryAfterMs as number) <= 86400000))
      );
    if (v.status === "rejected")
      return (
        base(v, ["status", "operationId", "code"]) &&
        ["NOT_ALLOWED", "REVISION_CONFLICT", "INVALID_OPERATION"].includes(
          v.code as string,
        )
      );
    return (
      (v.status === "unknown" || v.status === "expired") &&
      base(v, ["status", "operationId"])
    );
  });
}
export function validateV2Error(input: unknown): ValidationResult<V2Error> {
  return validate(
    input,
    (v) =>
      base(v, ["code"]) &&
      [
        "UNAUTHENTICATED",
        "FORBIDDEN",
        "NOT_FOUND",
        "IDEMPOTENCY_CONFLICT",
        "CURSOR_EXPIRED",
        "INVALID_REQUEST",
        "UNAVAILABLE",
      ].includes((v as Obj).code as string),
  );
}
export function validateV2Page(input: unknown): ValidationResult<V2Page> {
  return validate(input, (v) => {
    if (
      !base(v, [
        "scope",
        "viewId",
        "accessVersion",
        "entries",
        "nextCursor",
        "capabilities",
      ]) ||
      !obj(v) ||
      !scope(v.scope) ||
      !id(v.viewId) ||
      !id(v.accessVersion) ||
      !caps(v.capabilities) ||
      !(
        v.nextCursor === null ||
        (typeof v.nextCursor === "string" &&
          v.nextCursor.length > 0 &&
          utf8ByteLength(v.nextCursor) <= LIMITS.cursorBytesMax)
      ) ||
      !Array.isArray(v.entries)
    )
      return false;
    if (
      v.entries.length > LIMITS.pageSizeMax ||
      jsonUtf8ByteLength(v) > LIMITS.pageResponseBytesMax
    )
      return false;
    const ids = new Set<string>();
    return v.entries.every((item) => {
      if (
        !fields(item, ["entry", "writeRevision", "capabilities"]) ||
        !caps(item.capabilities) ||
        !(item.writeRevision === null || id(item.writeRevision))
      )
        return false;
      if (
        (item.capabilities.edit || item.capabilities.delete) &&
        item.writeRevision === null
      )
        return false;
      const result = validateTimelineEntry(item.entry, {
        expectedScope: v.scope as ReadonlyScope,
      });
      if (!result.ok) return false;
      const entry = result.value;
      item.entry = entry;
      if (ids.has(entry.id)) return false;
      ids.add(entry.id);
      return (
        (entry.contentState === "visible" && entry.family === "comment") ||
        (item.writeRevision === null &&
          !item.capabilities.edit &&
          !item.capabilities.delete)
      );
    });
  });
}
