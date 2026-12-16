import { accessErrorCode } from "@timelinekit/core/controller";
import type { ReadonlyScope } from "@timelinekit/core";

export const sameScope = (a: ReadonlyScope, b: ReadonlyScope) =>
  a.tenantId === b.tenantId &&
  a.subject.type === b.subject.type &&
  a.subject.id === b.subject.id;

export const codeOf = (error: unknown) =>
  typeof error === "object" && error !== null && "code" in error ? error.code : undefined;

export function authError(error: unknown): boolean {
  return !!accessErrorCode(codeOf(error));
}
