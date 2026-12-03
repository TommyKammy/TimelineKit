/** Shared local budget for authorized retained DTOs. One lease belongs to one surface. */
export interface RetentionLease {
  replace(entryIds: readonly string[], bytes: number): boolean;
  release(): void;
}
export interface RetentionBudget {
  lease(): RetentionLease;
  usage(): { entries: number; bytes: number };
}
export function createRetentionBudget(
  limits: { entries?: number; bytes?: number } = {},
): RetentionBudget {
  const maxEntries = limits.entries ?? 500,
    maxBytes = limits.bytes ?? 8 * 1024 * 1024;
  if (
    !Number.isSafeInteger(maxEntries) ||
    maxEntries < 1 ||
    maxEntries > 500 ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 ||
    maxBytes > 8 * 1024 * 1024
  )
    throw Error("Invalid retention limits");
  const leases = new Map<symbol, { ids: readonly string[]; bytes: number }>();
  const usage = () => {
    let entries = 0,
      bytes = 0;
    for (const value of leases.values()) {
      entries += value.ids.length;
      bytes += value.bytes;
    }
    return { entries, bytes };
  };
  return Object.freeze({
    lease: () => {
      const key = Symbol();
      let active = true;
      return Object.freeze({
        replace: (entryIds: readonly string[], bytes: number) => {
          if (
            !active ||
            !Number.isSafeInteger(bytes) ||
            bytes < 0 ||
            !Array.isArray(entryIds) ||
            entryIds.length > 500 ||
            entryIds.some((id) => typeof id !== "string" || !id)
          )
            return false;
          const prior = leases.get(key);
          leases.set(key, { ids: [...new Set(entryIds)], bytes });
          const next = usage();
          if (next.entries > maxEntries || next.bytes > maxBytes) {
            if (prior) leases.set(key, prior);
            else leases.delete(key);
            return false;
          }
          return true;
        },
        release: () => {
          if (active) {
            active = false;
            leases.delete(key);
          }
        },
      });
    },
    usage,
  });
}
