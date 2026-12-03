import { describe, expect, it } from "vitest";
import { createSchemaHarness, readFixture } from "./contract-helpers.js";
import {
  validateV2Error,
  validateV2OperationCommand,
  validateV2OperationLookup,
  validateV2OperationResult,
  validateV2Page,
} from "../src/v2/index.js";

const valid = {
  edit: readFixture("v2/valid-edit.json"),
  delete: readFixture("v2/valid-delete.json"),
  lookup: readFixture("v2/valid-lookup.json"),
  committed: readFixture("v2/valid-committed.json"),
  pending: readFixture("v2/valid-pending.json"),
  rejected: readFixture("v2/valid-rejected.json"),
  unknown: readFixture("v2/valid-unknown.json"),
  expired: readFixture("v2/valid-expired.json"),
  error: readFixture("v2/valid-error.json"),
  page: readFixture("v2/valid-page.json"),
};
const invalid = Object.fromEntries(
  [
    "principal",
    "structured",
    "missing_revision",
    "unknown_error",
    "unscoped_commit",
    "wrong_version",
  ].map((key) => [key, readFixture(`v2/invalid-${key}.json`)]),
);
const { validators: schemas } = createSchemaHarness();
const schema = schemas.v2;
const validators = {
  edit: validateV2OperationCommand,
  delete: validateV2OperationCommand,
  lookup: validateV2OperationLookup,
  committed: validateV2OperationResult,
  pending: validateV2OperationResult,
  rejected: validateV2OperationResult,
  unknown: validateV2OperationResult,
  expired: validateV2OperationResult,
  error: validateV2Error,
  page: validateV2Page,
};

describe("v2 M1 contracts", () => {
  it("accepts the cursor-expired request error in both validators", () => {
    const error = readFixture("v2/valid-cursor-expired.json");
    expect(schema(error)).toBe(true);
    expect(validateV2Error(error).ok).toBe(true);
  });
  it.each(Object.keys(validators) as (keyof typeof validators)[])(
    "accepts %s in schema and runtime",
    (key) => {
      expect(schema(valid[key]), JSON.stringify(schema.errors)).toBe(true);
      const result = validators[key](valid[key]);
      expect(result.ok).toBe(true);
      if (result.ok) expect(Object.isFrozen(result.value)).toBe(true);
    },
  );
  it.each([
    "principal",
    "structured",
    "missing_revision",
    "unknown_error",
    "unscoped_commit",
    "wrong_version",
  ])("rejects %s in schema and runtime", (key) => {
    expect(schema(invalid[key])).toBe(false);
    const fn =
      key === "unknown_error"
        ? validateV2Error
        : key === "unscoped_commit"
          ? validateV2OperationResult
          : key === "wrong_version"
            ? validateV2OperationLookup
            : validateV2OperationCommand;
    expect(fn(invalid[key]).ok).toBe(false);
  });
  it("rejects unsafe accessors without executing them", () => {
    let called = false;
    const bad = {
      ...valid.edit,
      get operationId() {
        called = true;
        return "x";
      },
    };
    expect(validateV2OperationCommand(bad).ok).toBe(false);
    expect(called).toBe(false);
  });
  it("enforces byte limits, scope and capability invariants", () => {
    expect(
      validateV2OperationCommand({
        ...valid.edit,
        body: { format: "plain", text: "あ".repeat(6000) },
      }).ok,
    ).toBe(false);
    expect(
      validateV2Page({
        ...valid.page,
        scope: { ...valid.page.scope, tenantId: "other" },
      }).ok,
    ).toBe(false);
    const restricted = readFixture("entries/restricted-deleted.json");
    const row = {
      entry: restricted,
      writeRevision: "w",
      capabilities: { edit: true, delete: true },
    };
    expect(validateV2Page({ ...valid.page, entries: [row] }).ok).toBe(false);
    expect(schema({ ...valid.page, entries: [row] })).toBe(false);
    const nonComment = readFixture("entries/activity-approval.json");
    expect(
      validateV2Page({
        ...valid.page,
        entries: [{ ...row, entry: nonComment }],
      }).ok,
    ).toBe(false);
    expect(
      schema({ ...valid.page, entries: [{ ...row, entry: nonComment }] }),
    ).toBe(false);
  });
  it("returns an isolated snapshot", () => {
    const input = structuredClone(valid.edit);
    const result = validateV2OperationCommand(input);
    expect(result.ok).toBe(true);
    input.body.text = "changed";
    if (result.ok && result.value.kind === "edit")
      expect(result.value.body.text).toBe("更新");
  });
  it("bounds reasons by Unicode characters and UTF-8 bytes", () => {
    for (const reason of ["x".repeat(1001), "😀".repeat(1001)]) {
      const command = { ...valid.delete, reason };
      expect(validateV2OperationCommand(command).ok).toBe(false);
      expect(schema(command)).toBe(false);
    }
    expect(
      validateV2OperationCommand({ ...valid.delete, reason: "😀".repeat(1000) })
        .ok,
    ).toBe(true);
  });
  it("rejects duplicate rows, an oversized envelope and capabilities without revision", () => {
    const row = valid.page.entries[0];
    expect(validateV2Page({ ...valid.page, entries: [row, row] }).ok).toBe(
      false,
    );
    const entries = Array.from({ length: 90 }, (_, index) => ({
      ...row,
      entry: {
        ...row.entry,
        id: `item-${index}`,
        content: {
          kind: "comment",
          body: { format: "plain", text: "x".repeat(12000) },
        },
      },
    }));
    expect(validateV2Page({ ...valid.page, entries }).ok).toBe(false);
    const invalidRow = { ...row, writeRevision: null };
    expect(validateV2Page({ ...valid.page, entries: [invalidRow] }).ok).toBe(
      false,
    );
    expect(schema({ ...valid.page, entries: [invalidRow] })).toBe(false);
  });
  it("does not read an array proxy length property", () => {
    let lengthRead = false;
    const entries = new Proxy(valid.page.entries, {
      get(target, key, receiver) {
        if (key === "length") lengthRead = true;
        return Reflect.get(target, key, receiver);
      },
    });
    expect(validateV2Page({ ...valid.page, entries }).ok).toBe(true);
    expect(lengthRead).toBe(false);
  });
});
