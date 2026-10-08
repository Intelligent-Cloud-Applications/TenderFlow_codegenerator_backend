import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { z } from 'zod';
import { handleApiError } from '../../shared/api-errors';
import { HEADERS_JSON } from '../../shared/list-params';

export class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
    public readonly errors?: unknown,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export function ok(data: unknown, statusCode = 200): APIGatewayProxyResult {
  return { statusCode, headers: HEADERS_JSON, body: JSON.stringify({ success: true, data }) };
}

type Handler = (event: APIGatewayProxyEvent) => Promise<APIGatewayProxyResult>;

/** Wraps a handler: HttpError → its status, anything else → shared AWS error mapping. */
export function handler(label: string, fn: Handler): Handler {
  return async (event) => {
    try {
      return await fn(event);
    } catch (error) {
      if (error instanceof HttpError) {
        if (error.statusCode >= 500) console.error(`[${label}]`, error.message, error.errors);
        return {
          statusCode: error.statusCode,
          headers: HEADERS_JSON,
          body: JSON.stringify({ success: false, message: error.message, errors: error.errors }),
        };
      }
      return handleApiError(error, event, label);
    }
  };
}

export function parseBody(event: APIGatewayProxyEvent): Record<string, unknown> {
  if (!event.body) throw new HttpError(400, 'Request body is required');
  const raw = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    return parsed as Record<string, unknown>;
  } catch {
    throw new HttpError(400, 'Request body must be a JSON object');
  }
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value).trim();
  } catch {
    return value.trim();
  }
}

export function pathParam(event: APIGatewayProxyEvent, name: string): string {
  const value = event.pathParameters?.[name];
  if (!value) throw new HttpError(400, `${name} is required`);
  return decode(value);
}

export function queryParam(event: APIGatewayProxyEvent, name: string): string | undefined {
  const value = event.queryStringParameters?.[name];
  return value ? decode(value) || undefined : undefined;
}

export function requireQuery(event: APIGatewayProxyEvent, name: string): string {
  const value = queryParam(event, name);
  if (!value) throw new HttpError(400, `${name} is required`);
  return value;
}

export function parse<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new HttpError(
      400,
      'Validation failed',
      result.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
    );
  }
  return result.data;
}

export function parseLimit(event: APIGatewayProxyEvent, fallback: number, max: number): number {
  const raw = Number(queryParam(event, 'limit'));
  if (!Number.isFinite(raw) || raw <= 0) return fallback;
  return Math.min(Math.floor(raw), max);
}

export function encodeCursor(key: Record<string, unknown> | undefined): string | null {
  return key ? Buffer.from(JSON.stringify(key), 'utf8').toString('base64url') : null;
}

export function decodeCursor(event: APIGatewayProxyEvent): Record<string, unknown> | undefined {
  const raw = queryParam(event, 'cursor');
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as unknown;
    if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw new HttpError(400, 'Invalid cursor');
}
