import type { ReadonlyScope } from "@timelinekit/core";

export const sameScope = (a: ReadonlyScope, b: ReadonlyScope) =>
  a.tenantId === b.tenantId &&
  a.subject.type === b.subject.type &&
  a.subject.id === b.subject.id;

export function authError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    [
      "FORBIDDEN",
      "UNAUTHENTICATED",
      "SESSION_EXPIRED",
      "ACCESS_DENIED",
      "VIEW_CHANGED",
    ].includes(String(error.code))
  );
}
