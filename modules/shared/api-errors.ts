import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { HEADERS_JSON } from './list-params';

type AwsLikeError = Error & {
  name?: string;
  __type?: string;
  $metadata?: { httpStatusCode?: number };
};

/**
 * Maps thrown errors to HTTP responses with structured JSON bodies for API clients.
 * Logs name, message, and optional AWS __type for operations.
 */
export function handleApiError(
  error: unknown,
  event: APIGatewayProxyEvent,
  logLabel: string,
): APIGatewayProxyResult {
  const reqId = event.requestContext?.requestId;
  const err = error as AwsLikeError;
  const name = err?.name ?? 'Error';
  const message = err instanceof Error ? err.message : String(error);
  const typeStr = String(err?.__type ?? '');

  console.error(`[${logLabel}]`, {
    requestId: reqId,
    name,
    message,
    __type: err.__type,
  });
  if (err?.stack) {
    console.error(`[${logLabel}] stack`, err.stack);
  }

  const payload: Record<string, unknown> = {
    error: 'Internal server error',
    detail: message,
    code: name,
  };
  if (reqId) payload.requestId = reqId;

  let statusCode = 500;

  if (name === 'SyntaxError') {
    statusCode = 400;
    payload.error = 'Invalid JSON';
    payload.code = 'SyntaxError';
  } else if (name === 'ResourceNotFoundException' || typeStr.includes('ResourceNotFoundException')) {
    statusCode = 502;
    payload.error = 'DynamoDB resource not found';
    payload.detail = `${message}. Verify table name and region (e.g. INVENTORY_DYNAMODB_REGION, PROFILE_DYNAMODB_REGION).`;
    payload.code = 'ResourceNotFoundException';
  } else if (name === 'ValidationException' || typeStr.includes('ValidationException')) {
    statusCode = 400;
    payload.error = 'Validation failed';
    payload.code = 'ValidationException';
  } else if (
    name === 'ConditionalCheckFailedException' ||
    typeStr.includes('ConditionalCheckFailedException')
  ) {
    statusCode = 409;
    payload.error = 'Condition check failed';
    payload.code = 'ConditionalCheckFailedException';
  } else if (name === 'TransactionCanceledException') {
    statusCode = 409;
    payload.error = 'Transaction canceled';
    payload.code = 'TransactionCanceledException';
  } else if (
    name === 'ProvisionedThroughputExceededException' ||
    name === 'ThrottlingException' ||
    name === 'RequestLimitExceeded'
  ) {
    statusCode = 503;
    payload.error = 'Service temporarily unavailable';
    payload.code = name;
  }

  if (process.env.NODE_ENV === 'development' && err?.stack) {
    payload.stack = err.stack;
  }

  return {
    statusCode,
    headers: HEADERS_JSON,
    body: JSON.stringify(payload),
  };
}
