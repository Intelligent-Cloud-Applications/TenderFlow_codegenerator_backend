import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';

const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

/**
 * Public echo: returns JSON with the request payload and light metadata.
 * POST: `payload` is the parsed JSON body (or raw string if not valid JSON).
 * GET: `payload` is `null`; use `queryStringParameters` for input.
 */
export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  const reqId = event.requestContext?.requestId ?? 'local';
  console.info('[public/echo] request', {
    requestId: reqId,
    method: event.httpMethod,
    path: event.path,
    queryStringParameters: event.queryStringParameters ?? null,
    pathParameters: event.pathParameters ?? null,
    hasBody: Boolean(event.body),
    bodyLength: event.body?.length ?? 0,
  });

  let payload: unknown = null;
  const raw = event.body;
  if (raw) {
    try {
      payload = JSON.parse(raw) as unknown;
      console.info('[public/echo] body parsed as JSON', { requestId: reqId });
    } catch {
      payload = raw;
      console.info('[public/echo] body kept as raw string (invalid JSON)', { requestId: reqId });
    }
  }

  let payloadPreview: string | null = null;
  if (payload !== null) {
    try {
      const s = typeof payload === 'string' ? payload : JSON.stringify(payload);
      payloadPreview = s.length > 500 ? `${s.slice(0, 500)}…` : s;
    } catch {
      payloadPreview = '[unserializable]';
    }
  }
  console.info('[public/echo] response', { requestId: reqId, payloadPreview });

  return {
    statusCode: 200,
    headers: HEADERS,
    body: JSON.stringify({
      ok: true,
      receivedAt: new Date().toISOString(),
      method: event.httpMethod,
      path: event.path,
      queryStringParameters: event.queryStringParameters ?? null,
      pathParameters: event.pathParameters ?? null,
      payload,
    }),
  };
};
