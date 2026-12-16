/**
 * Host error vocabulary.
 *
 * The wire contract intentionally uses the same nine provider codes as the SDK.
 * There is no separate `NOT_FOUND` wire code: an unknown submission key is
 * reported as `SubmissionStatus.unknown`, and an unknown/expired cursor as
 * `CURSOR_EXPIRED`. Request errors are never converted into a logical
 * `rejected` submission result.
 */

export const HOST_ERROR_CODES = Object.freeze([
  'ACCESS_DENIED',
  'SESSION_EXPIRED',
  'VIEW_CHANGED',
  'CURSOR_EXPIRED',
  'RATE_LIMITED',
  'UNAVAILABLE',
  'CONTRACT_INVALID',
  'IDEMPOTENCY_CONFLICT',
  'RECONCILIATION_REQUIRED',
] as const);

export type HostErrorCode = (typeof HOST_ERROR_CODES)[number];

/** Fixed, disclosure-safe messages. They never include a body or a stack. */
const MESSAGES: Readonly<Record<HostErrorCode, string>> = Object.freeze({
  ACCESS_DENIED: 'Access is denied for this request.',
  SESSION_EXPIRED: 'The session is missing or has expired.',
  VIEW_CHANGED: 'The access context has changed; reload the latest page.',
  CURSOR_EXPIRED: 'The cursor is no longer valid; reload the latest page.',
  RATE_LIMITED: 'The request was rate limited; retry later.',
  UNAVAILABLE: 'The timeline host is temporarily unavailable.',
  CONTRACT_INVALID: 'The request or response violates the timeline contract.',
  IDEMPOTENCY_CONFLICT:
    'The submission ID was already used with different content.',
  RECONCILIATION_REQUIRED:
    'The submission result must be reconciled by the host.',
});

/** Fixed message for a code. The same text is safe to display as text. */
export function messageForCode(code: HostErrorCode): string {
  return MESSAGES[code];
}

export class HostError extends Error {
  readonly code: HostErrorCode;

  constructor(code: HostErrorCode, detail?: string) {
    // The detail argument exists for host-side diagnostics only. The message on
    // the wire is always the fixed message; SQL, payloads, and stacks are not
    // attached to it.
    super(detail === undefined ? MESSAGES[code] : MESSAGES[code]);
    this.name = 'HostError';
    this.code = code;
    if (detail !== undefined) {
      Object.defineProperty(this, 'hostDetail', {
        value: String(detail),
        enumerable: false,
        writable: false,
        configurable: false,
      });
    }
  }
}

export type ProviderErrorLike = {
  name: 'TimelineProviderError';
  code: HostErrorCode;
  message: string;
};

/** Normalize any thrown value to the SDK's fixed provider-error shape. */
export function toProviderError(error: unknown): ProviderErrorLike {
  if (error instanceof HostError) {
    return Object.freeze({
      name: 'TimelineProviderError',
      code: error.code,
      message: MESSAGES[error.code],
    });
  }
  return Object.freeze({
    name: 'TimelineProviderError',
    code: 'UNAVAILABLE',
    message: MESSAGES.UNAVAILABLE,
  });
}

export function isProviderErrorLike(
  value: unknown,
): value is ProviderErrorLike {
  return (
    value !== null &&
    typeof value === 'object' &&
    (value as { name?: unknown }).name === 'TimelineProviderError' &&
    typeof (value as { code?: unknown }).code === 'string' &&
    typeof (value as { message?: unknown }).message === 'string'
  );
}

export function httpStatusFor(code: HostErrorCode): number {
  switch (code) {
    case 'SESSION_EXPIRED':
      return 401;
    case 'ACCESS_DENIED':
      return 403;
    case 'CURSOR_EXPIRED':
      return 410;
    case 'RATE_LIMITED':
      return 429;
    case 'UNAVAILABLE':
      return 503;
    case 'CONTRACT_INVALID':
      return 422;
    case 'VIEW_CHANGED':
    case 'IDEMPOTENCY_CONFLICT':
    case 'RECONCILIATION_REQUIRED':
      return 409;
    default:
      return 500;
  }
}

/** Scoped snapshot miss. Never distinguish absent, deleted and undisclosed targets. */
export class TargetUnavailableError extends HostError {
  readonly targetUnavailable = true;
  constructor() { super('UNAVAILABLE'); }
}

/** True for SQLite lock contention, which is a transient host condition. */
export function isBusyError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') {
    return false;
  }
  const record = error as {
    code?: unknown;
    errcode?: unknown;
    message?: unknown;
  };
  if (record.errcode === 5 || record.errcode === 6) {
    return true;
  }
  if (
    typeof record.code === 'string' &&
    (record.code === 'SQLITE_BUSY' || record.code === 'SQLITE_LOCKED')
  ) {
    return true;
  }
  return (
    typeof record.message === 'string' &&
    (record.message.includes('database is locked') ||
      record.message.includes('database table is locked') ||
      record.message.includes('SQLITE_BUSY'))
  );
}
