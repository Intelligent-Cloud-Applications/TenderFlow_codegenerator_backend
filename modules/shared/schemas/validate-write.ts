import { z } from 'zod';
import { coalesceToSnakeCase, prepareUpdatePayload } from '../field-schema';
import {
  WRITE_SCHEMAS,
  type SchemaEntity,
} from './entities';

export type { SchemaEntity } from './entities';

export type ValidationResult<T> =
  | { success: true; data: T }
  | { success: false; error: z.ZodError; message: string; details: unknown };

function formatZodError(error: z.ZodError): string {
  return error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
}

/** Validate a normalized record against the entity write schema (.strict — no camelCase dupes). */
export function validateWrite<T extends Record<string, unknown>>(
  entity: SchemaEntity,
  record: Record<string, unknown>,
): ValidationResult<T> {
  const schema = WRITE_SCHEMAS[entity];
  const parsed = schema.safeParse(record);
  if (parsed.success) {
    return { success: true, data: parsed.data as T };
  }
  return {
    success: false,
    error: parsed.error,
    message: formatZodError(parsed.error),
    details: parsed.error.flatten(),
  };
}

/** Coalesce aliases → snake_case, then validate against entity schema. */
export function prepareCreateRecord(
  entity: SchemaEntity,
  body: Record<string, unknown>,
  options?: { deep?: boolean },
):
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; statusCode: number; body: string } {
  const normalized = coalesceToSnakeCase(body, { deep: options?.deep ?? true });
  const result = validateWrite(entity, normalized);
  if (!result.success) {
    return {
      ok: false,
      statusCode: 400,
      body: JSON.stringify({
        error: 'Schema validation failed',
        entity,
        message: result.message,
        details: result.details,
      }),
    };
  }
  return { ok: true, data: result.data };
}

/** For updates: coalesce, then validate against partial schema (all fields optional except blocked keys). */
export function prepareUpdateRecord(
  entity: SchemaEntity,
  body: Record<string, unknown>,
  extraSkipKeys: readonly string[] = [],
):
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; statusCode: number; body: string } {
  const normalized = prepareUpdatePayload(body, extraSkipKeys);
  const base = WRITE_SCHEMAS[entity];
  const partial = base instanceof z.ZodObject ? base.partial().strict() : base;
  const parsed = partial.safeParse(normalized);
  if (!parsed.success) {
    return {
      ok: false,
      statusCode: 400,
      body: JSON.stringify({
        error: 'Schema validation failed',
        entity,
        message: formatZodError(parsed.error),
        details: parsed.error.flatten(),
      }),
    };
  }
  return { ok: true, data: parsed.data as Record<string, unknown> };
}

export function validationErrorResponse(
  result: Extract<ReturnType<typeof prepareCreateRecord>, { ok: false }>,
): { statusCode: number; headers: Record<string, string>; body: string } {
  return {
    statusCode: result.statusCode,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
    },
    body: result.body,
  };
}
