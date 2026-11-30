import { describe, expect, it } from 'vitest';
import {
  ACTOR_KINDS,
  AUDIENCES,
  BODY_FORMATS,
  CONTENT_KINDS,
  CONTENT_STATES,
  DISPLAY_VALUE_STATES,
  ENTRY_FAMILIES,
  LIMITS,
  SUBMISSION_PROJECTIONS,
  SUBMISSION_STATUSES,
  VALIDATION_ISSUE_CODES,
} from '@timelinekit/core';
import {
  CONTROLLER_CONTRACT_VIOLATIONS,
  CONTROLLER_UNSUPPORTED_CODES,
  PROVIDER_ERROR_CODES,
  SUBMISSION_PHASES,
  TERMINAL_SUBMISSION_PHASES,
  TIMELINE_LOAD_PHASES,
} from '@timelinekit/core/controller';
import {
  TIMELINE_CSS_VARIABLES,
  TIMELINE_DOM_EVENTS,
  TIMELINE_PARTS,
  TIMELINE_SLOTS,
  TIMELINE_THEMES,
} from '@timelinekit/element';

const publicArrays: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['AUDIENCES', AUDIENCES],
  ['ACTOR_KINDS', ACTOR_KINDS],
  ['BODY_FORMATS', BODY_FORMATS],
  ['CONTENT_KINDS', CONTENT_KINDS],
  ['CONTENT_STATES', CONTENT_STATES],
  ['DISPLAY_VALUE_STATES', DISPLAY_VALUE_STATES],
  ['ENTRY_FAMILIES', ENTRY_FAMILIES],
  ['SUBMISSION_PROJECTIONS', SUBMISSION_PROJECTIONS],
  ['SUBMISSION_STATUSES', SUBMISSION_STATUSES],
  ['VALIDATION_ISSUE_CODES', VALIDATION_ISSUE_CODES],
  ['PROVIDER_ERROR_CODES', PROVIDER_ERROR_CODES],
  ['TIMELINE_LOAD_PHASES', TIMELINE_LOAD_PHASES],
  ['SUBMISSION_PHASES', SUBMISSION_PHASES],
  ['TERMINAL_SUBMISSION_PHASES', TERMINAL_SUBMISSION_PHASES],
  ['CONTROLLER_CONTRACT_VIOLATIONS', CONTROLLER_CONTRACT_VIOLATIONS],
  ['CONTROLLER_UNSUPPORTED_CODES', CONTROLLER_UNSUPPORTED_CODES],
  ['TIMELINE_THEMES', TIMELINE_THEMES],
  ['TIMELINE_SLOTS', TIMELINE_SLOTS],
  ['TIMELINE_CSS_VARIABLES', TIMELINE_CSS_VARIABLES],
  ['TIMELINE_PARTS', TIMELINE_PARTS],
  ['TIMELINE_DOM_EVENTS', TIMELINE_DOM_EVENTS],
];

describe('public runtime constants are frozen', () => {
  it('freezes every enum-like array', () => {
    for (const [name, value] of publicArrays) {
      expect(Object.isFrozen(value), name).toBe(true);
    }
  });

  it('freezes LIMITS', () => {
    expect(Object.isFrozen(LIMITS)).toBe(true);
  });

  it('rejects mutation of a frozen array', () => {
    const mutable = AUDIENCES as unknown as string[];
    expect(() => {
      mutable.push('tampered');
    }).toThrow(TypeError);
  });

  it('rejects mutation and deletion of LIMITS fields', () => {
    const mutable = LIMITS as unknown as Record<string, number>;
    expect(() => {
      mutable.pageSizeMax = 999;
    }).toThrow(TypeError);
    expect(() => {
      delete mutable.pageSizeMax;
    }).toThrow(TypeError);
    expect(LIMITS.pageSizeMax).toBe(100);
  });
});
