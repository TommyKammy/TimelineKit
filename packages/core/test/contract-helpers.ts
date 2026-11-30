import { readFileSync } from 'node:fs';
import Ajv2020 from 'ajv/dist/2020.js';
import type { ValidateFunction } from 'ajv';
import addFormats from 'ajv-formats';

/** Minimal JSON object shape used by schema assertions in tests. */
export type JsonObject = Record<string, any>;

export type SchemaName = 'entry' | 'page' | 'submission-status';

export const SCHEMA_IDS = {
  entry: 'urn:timelinekit:schema:entry:v1',
  page: 'urn:timelinekit:schema:page:v1',
  'submission-status': 'urn:timelinekit:schema:submission-status:v1',
} as const;

/** Read a JSON file relative to this helper (same directory as the tests). */
export function readJson(relativePath: string): JsonObject {
  return JSON.parse(
    readFileSync(new URL(relativePath, import.meta.url), 'utf8'),
  ) as JsonObject;
}

export function readFixture(relativePath: string): JsonObject {
  return readJson(`../fixtures/${relativePath}`);
}

export function createSchemaHarness(): {
  ajv: Ajv2020;
  schemas: Record<SchemaName, JsonObject>;
  validators: Record<SchemaName, ValidateFunction>;
} {
  const schemas: Record<SchemaName, JsonObject> = {
    entry: readJson('../schema/entry.schema.json'),
    page: readJson('../schema/page.schema.json'),
    'submission-status': readJson('../schema/submission-status.schema.json'),
  };

  const ajv = new Ajv2020({
    strict: true,
    allErrors: true,
    allowUnionTypes: true,
  });
  addFormats(ajv);
  for (const schema of Object.values(schemas)) {
    ajv.addSchema(schema);
  }

  const validators = {
    entry: ajv.getSchema(SCHEMA_IDS.entry)!,
    page: ajv.getSchema(SCHEMA_IDS.page)!,
    'submission-status': ajv.getSchema(SCHEMA_IDS['submission-status'])!,
  };

  return { ajv, schemas, validators };
}
