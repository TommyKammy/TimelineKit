/** Normalize transport-specific denials before handling ordinary request errors. */
export function accessErrorCode(code: unknown) {
  if (code === 'UNAUTHENTICATED' || code === 'SESSION_EXPIRED') return 'SESSION_EXPIRED';
  if (code === 'FORBIDDEN' || code === 'ACCESS_DENIED') return 'ACCESS_DENIED';
  if (code === 'VIEW_CHANGED') return code;
  return undefined;
}
