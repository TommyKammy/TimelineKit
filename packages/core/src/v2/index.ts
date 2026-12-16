/** M1 wire contracts. Principal identity is always supplied by the host session. */
import { copyInput, fields, id, scope } from "./entry-input.js";
import type {
  ReadonlyScope,
  ReadonlyTimelineEntry,
  ValidationResult,
} from "../model.js";
import { LIMITS } from "../model.js";
import { validateTimelineEntry } from "../validate.js";
import {
  codePointLength,
  deepFreeze,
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
const obj = (v: unknown): v is Obj =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown, max: number): v is string =>
  typeof v === "string" && utf8ByteLength(v) <= max;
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
    const cloned = copyInput(input, true);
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
