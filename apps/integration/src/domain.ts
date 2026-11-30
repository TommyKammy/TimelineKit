/**
 * Shared demo domain for the T4 integration example.
 *
 * This module is intentionally pure data: it is imported both by the browser
 * page (Vite) and by the Node test/dev server (Node type stripping). It has no
 * `node:*`, DOM, fetch, or clock dependency.
 *
 * Everything here is demo fixture data. The demo users and passwords are
 * explicit opt-in loopback-only material and are not production authentication.
 */

import type { Audience, Scope } from '@timelinekit/core';

export const TENANT_ID = 'tenant_itsm_demo';

export type RecordId = 'incident' | 'purchase';

export type RecordDescriptor = {
  readonly id: RecordId;
  /** Business label shown in the record context, not used by the SDK. */
  readonly label: string;
  readonly subjectType: string;
  readonly subjectId: string;
  readonly title: string;
};

export const RECORDS: Readonly<Record<RecordId, RecordDescriptor>> =
  Object.freeze({
    incident: Object.freeze({
      id: 'incident',
      label: 'ITSM インシデント',
      subjectType: 'incident',
      subjectId: 'INC-1001',
      title: '社内ポータルの画面が固まる',
    }),
    purchase: Object.freeze({
      id: 'purchase',
      label: '購買申請',
      subjectType: 'purchase',
      subjectId: 'PR-2001',
      title: '開発用ワークステーションの追加購入',
    }),
  });

export const RECORD_IDS = Object.freeze(['incident', 'purchase'] as const);

export function scopeFor(record: RecordDescriptor): Scope {
  return Object.freeze({
    tenantId: TENANT_ID,
    subject: Object.freeze({ type: record.subjectType, id: record.subjectId }),
  });
}

export type RoleId = 'agent' | 'requester';

export type ScopeGrant = {
  readonly record: RecordId;
  readonly read: readonly Audience[];
  readonly comment: readonly Audience[];
  readonly viewResults: boolean;
};

export type RoleDescriptor = {
  readonly id: RoleId;
  /** Demo login name. Not production authentication. */
  readonly user: string;
  /** Demo-only password; visible in the page on purpose. */
  readonly password: string;
  readonly label: string;
  readonly viewerKey: string;
  readonly actor: {
    readonly kind: 'user';
    readonly id: string;
    readonly label: string;
  };
  readonly grants: readonly ScopeGrant[];
};

export const ROLES: Readonly<Record<RoleId, RoleDescriptor>> = Object.freeze({
  agent: Object.freeze({
    id: 'agent',
    user: 'agent-a',
    password: 'demo-agent-a',
    label: '担当者A',
    viewerKey: 'viewer_agent_a',
    actor: Object.freeze({
      kind: 'user' as const,
      id: 'user_agent_a',
      label: '担当者A',
    }),
    grants: Object.freeze([
      Object.freeze({
        record: 'incident' as const,
        read: Object.freeze(['participants', 'internal'] as const),
        comment: Object.freeze(['participants', 'internal'] as const),
        viewResults: true,
      }),
      Object.freeze({
        record: 'purchase' as const,
        read: Object.freeze(['participants', 'internal'] as const),
        comment: Object.freeze(['participants', 'internal'] as const),
        viewResults: true,
      }),
    ]),
  }),
  requester: Object.freeze({
    id: 'requester',
    user: 'requester-b',
    password: 'demo-requester-b',
    label: '利用者B',
    viewerKey: 'viewer_requester_b',
    actor: Object.freeze({
      kind: 'user' as const,
      id: 'user_requester_b',
      label: '利用者B',
    }),
    grants: Object.freeze([
      Object.freeze({
        record: 'incident' as const,
        read: Object.freeze(['participants'] as const),
        comment: Object.freeze(['participants'] as const),
        viewResults: true,
      }),
      Object.freeze({
        record: 'purchase' as const,
        read: Object.freeze(['participants'] as const),
        comment: Object.freeze(['participants'] as const),
        viewResults: true,
      }),
    ]),
  }),
});

export const ROLE_IDS = Object.freeze(['agent', 'requester'] as const);

export function roleFor(value: string): RoleDescriptor {
  if (value === 'agent' || value === 'requester') {
    return ROLES[value];
  }
  throw new TypeError('unknown demo role');
}

export function recordFor(value: string): RecordDescriptor {
  if (value === 'incident' || value === 'purchase') {
    return RECORDS[value];
  }
  throw new TypeError('unknown demo record');
}

/**
 * Fixed marker strings that the browser suite uses to prove the internal
 * audience is not disclosed. They are demo data, not secrets.
 */
export const MARKERS = Object.freeze({
  internalIncident: 'IT-INTERNAL-SECRET-1001',
  internalPurchase: 'BUDGET-SECRET-2001',
  participantsIncident: 'INC-PARTICIPANT-VISIBLE-1001',
  participantsPurchase: 'PR-PARTICIPANT-VISIBLE-2001',
});

/** Deterministic seed submission IDs (not exposed through the UI). */
export const SEED_SUBMISSION_IDS = Object.freeze({
  incidentRequesterComment: 'seed-sub-incident-requester-1',
  incidentAgentInternal: 'seed-sub-incident-agent-internal-1',
  incidentAgentComment: 'seed-sub-incident-agent-1',
  purchaseRequesterComment: 'seed-sub-purchase-requester-1',
  purchaseAgentInternal: 'seed-sub-purchase-agent-internal-1',
});

export const SOURCE_NAME_SEED = 'timelinekit-integration-seed';
export const SOURCE_NAME_BUSINESS = 'timelinekit-integration-business';

export const SEED_EVENT_IDS = Object.freeze({
  incidentCreated: 'seed-incident-created',
  incidentFieldsChanged: 'seed-incident-fields-changed',
  purchaseCreated: 'seed-purchase-created',
  purchaseFieldsChanged: 'seed-purchase-fields-changed',
});

/** Three distinct business events that share one correlation ID (I02). */
export const CORRELATION_ID = 'CORR-PR-2001';
export const BUSINESS_EVENTS = Object.freeze([
  Object.freeze({
    sourceEventId: 'business-approval-1',
    eventType: 'approval.decided',
    summary: '承認者Dが申請を承認しました。',
    body: '承認: 条件付き承認（追加見積を確認）',
    actor: Object.freeze({
      kind: 'user' as const,
      id: 'user_approver_d',
      label: '承認者D',
    }),
    occurredAt: '2026-11-30T02:10:00.000Z',
  }),
  Object.freeze({
    sourceEventId: 'business-commit-1',
    eventType: 'operation.committed',
    summary: '業務システムで申請の確定処理が完了しました。',
    body: '申請ステータスを承認済みへ確定しました。',
    actor: Object.freeze({
      kind: 'service' as const,
      id: 'service-business-core',
      label: '業務基盤',
    }),
    occurredAt: '2026-11-30T02:12:30.000Z',
  }),
  Object.freeze({
    sourceEventId: 'business-fulfillment-1',
    eventType: 'fulfillment.completed',
    summary: '外部購買処理の完了を確認しました。',
    body: '発注番号 PO-2026-0042 の完了を確認しました。',
    actor: Object.freeze({
      kind: 'service' as const,
      id: 'service-procurement',
      label: '外部購買基盤',
    }),
    occurredAt: '2026-11-30T02:20:00.000Z',
  }),
]);
