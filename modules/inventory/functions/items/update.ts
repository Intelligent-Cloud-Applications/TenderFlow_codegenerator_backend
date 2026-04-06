import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient, inventoryDynamoRegionLabel } from '../../dynamo-client';
import { handleApiError } from '../../../shared/api-errors';
import { HEADERS_JSON } from '../../../shared/list-params';

const docClient = inventoryDocClient;

const tableName = () =>
  process.env.STAGE === 'prod' ? process.env.ITEMS_TABLE : process.env.BETA_ITEMS_TABLE;

function errorBody(
  error: string,
  detail?: string,
  extra?: Record<string, unknown>,
): string {
  return JSON.stringify({ error, ...(detail && { detail }), ...extra });
}

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  const reqId = event.requestContext?.requestId ?? 'local';
  const stage = process.env.STAGE ?? 'unset';
  const resolvedTable = tableName();

  console.info('[items/update] start', {
    requestId: reqId,
    path: event.path,
    stageEnv: stage,
    dynamoRegion: inventoryDynamoRegionLabel,
    table: resolvedTable,
    tableEnvSet: !!resolvedTable,
  });

  try {
    const institutionId = event.pathParameters?.institutionId
      ? decodeURIComponent(event.pathParameters.institutionId)
      : undefined;
    const itemId = event.pathParameters?.itemId
      ? decodeURIComponent(event.pathParameters.itemId)
      : undefined;

    if (!institutionId || !itemId || !event.body) {
      console.warn('[items/update] missing params', { requestId: reqId, hasBody: !!event.body });
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: errorBody('Bad request', 'institutionId, itemId and request body are required'),
      };
    }

    let updateData: Record<string, unknown>;
    try {
      updateData = JSON.parse(event.body) as Record<string, unknown>;
    } catch (e) {
      console.error('[items/update] invalid JSON', { requestId: reqId, message: (e as Error).message });
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: errorBody('Invalid JSON', (e as Error).message),
      };
    }

    const skippedKeys = new Set(['institutionId', 'item_id', 'itemId']);

    const updateExpressions: string[] = [];
    const expressionAttributeNames: Record<string, string> = {};
    const expressionAttributeValues: Record<string, unknown> = {};

    Object.keys(updateData).forEach((key) => {
      if (!skippedKeys.has(key)) {
        updateExpressions.push(`#${key} = :${key}`);
        expressionAttributeNames[`#${key}`] = key;
        expressionAttributeValues[`:${key}`] = updateData[key];
      }
    });

    const receivedKeys = Object.keys(updateData);

    if (updateExpressions.length === 0) {
      console.warn('[items/update] no fields to update', {
        requestId: reqId,
        institutionId,
        itemId,
        receivedKeys,
        bodyLength: event.body.length,
        skippedBecauseKeyOnly: receivedKeys.every((k) => skippedKeys.has(k)),
      });
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: errorBody(
          'No updatable fields',
          'The path already identifies the item — the JSON body must include at least one attribute to change (e.g. rate, unit, category, name, group_allocations). Keys institutionId, item_id, and itemId in the body are ignored.',
          {
            receivedKeys,
            hint: 'Send fields like { "rate": 10, "unit": "nos" } — not only institutionId/item_id.',
          },
        ),
      };
    }

    console.info('[items/update] applying', {
      requestId: reqId,
      institutionId,
      itemIdPrefix: `${itemId.slice(0, 24)}${itemId.length > 24 ? '…' : ''}`,
      fieldCount: updateExpressions.length,
      fields: receivedKeys.filter((k) => !skippedKeys.has(k)),
    });

    const result = await docClient.send(
      new UpdateCommand({
        TableName: resolvedTable!,
        Key: {
          institutionId,
          item_id: itemId,
        },
        UpdateExpression: `SET ${updateExpressions.join(', ')}`,
        ExpressionAttributeNames: expressionAttributeNames,
        ExpressionAttributeValues: expressionAttributeValues,
        ReturnValues: 'ALL_NEW',
      }),
    );

    console.info('[items/update] ok', { requestId: reqId, hasAttributes: !!result.Attributes });

    return {
      statusCode: 200,
      headers: HEADERS_JSON,
      body: JSON.stringify(result.Attributes),
    };
  } catch (error) {
    const err = error as Error & { name?: string; __type?: string; $metadata?: { httpStatusCode?: number } };
    console.error('[items/update] failed', {
      requestId: reqId,
      name: err.name,
      message: err.message,
      type: err.__type,
      httpStatusCode: err.$metadata?.httpStatusCode,
      table: resolvedTable,
      dynamoRegion: inventoryDynamoRegionLabel,
      stageEnv: stage,
    });
    console.error('[items/update] stack', err.stack ?? error);
    return handleApiError(error, event, 'items/update');
  }
};
