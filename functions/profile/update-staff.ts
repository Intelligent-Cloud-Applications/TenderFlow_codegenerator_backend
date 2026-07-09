import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { profileDocClient } from './dynamo-client';
import { handleApiError } from '../../modules/shared/api-errors';
import {
  buildUpdateExpressionParts,
  prepareUpdatePayload,
} from '../../modules/shared/field-schema';

const docClient = profileDocClient;

const tableName = () =>
  process.env.STAGE === 'prod' ? process.env.PROFILE_TABLE! : process.env.BETA_PROFILE_TABLE!;

const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.pathParameters?.institutionId;
    const cognitoId = event.pathParameters?.cognitoId;
    if (!institutionId || !cognitoId || !event.body) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'institutionId, cognitoId and body are required' }),
      };
    }

    const updateData = prepareUpdatePayload(JSON.parse(event.body) as Record<string, unknown>, [
      'institution',
      'cognitoId',
      'cognito_id',
    ]);

    // Profile display name must stay `name`, not inventory `item_name`.
    if (updateData.item_name !== undefined) {
      updateData.name = updateData.item_name;
      delete updateData.item_name;
    }

    if (updateData.allowed_locations !== undefined) {
      updateData.allowedLocations = updateData.allowed_locations;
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
        TableName: tableName(),
        Key: { institution: institutionId, cognitoId },
        UpdateExpression: `SET ${updateExpressions.join(', ')}`,
        ExpressionAttributeNames: expressionAttributeNames,
        ExpressionAttributeValues: expressionAttributeValues,
        ReturnValues: 'ALL_NEW',
      }),
    );

    return {
      statusCode: 200,
      headers: HEADERS,
      body: JSON.stringify({
        message: 'Staff updated successfully',
        profile: result.Attributes,
        staff: result.Attributes,
      }),
    };
  } catch (error) {
    return handleApiError(error, event, 'profile/update-staff');
  }
};
