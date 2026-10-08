import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../../dynamo-client';
import { applyClusterLink } from '../../cluster-link';
import { handleApiError } from '../../../shared/api-errors';
import {
  buildUpdateExpressionParts,
  prepareUpdatePayload,
} from '../../../shared/field-schema';
import { resolveIssueKeys } from './params';

const docClient = inventoryDocClient;

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.STOCK_ISSUE_TABLE
  : process.env.BETA_STOCK_ISSUE_TABLE;

const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const { institutionId, issueId } = resolveIssueKeys(event);

    if (!institutionId || !issueId || !event.body) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'institutionId, issueId and body are required' }),
      };
    }

    const updateData = prepareUpdatePayload(JSON.parse(event.body) as Record<string, unknown>);
    const link = await applyClusterLink(institutionId, updateData);
    if (!link.ok) {
      return { statusCode: 400, headers: HEADERS, body: JSON.stringify({ error: link.error }) };
    }

    const { updateExpressions, expressionAttributeNames, expressionAttributeValues } =
      buildUpdateExpressionParts(updateData);

    if (updateExpressions.length === 0) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'No valid fields to update' }),
      };
    }

    updateExpressions.push('#updated_at = :updated_at');
    expressionAttributeNames['#updated_at'] = 'updated_at';
    expressionAttributeValues[':updated_at'] = new Date().toISOString();

    const result = await docClient.send(
      new UpdateCommand({
        TableName: TABLE_NAME!,
        Key: {
          institutionId,
          issue_id: issueId,
        },
        UpdateExpression: `SET ${updateExpressions.join(', ')}`,
        ExpressionAttributeNames: expressionAttributeNames,
        ExpressionAttributeValues: expressionAttributeValues,
        ReturnValues: 'ALL_NEW',
      }),
    );

    return {
      statusCode: 200,
      headers: HEADERS,
      body: JSON.stringify(result.Attributes),
    };
  } catch (error) {
    return handleApiError(error, event, 'issues/update');
  }
};
