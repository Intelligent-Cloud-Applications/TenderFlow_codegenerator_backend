import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import {
  CognitoIdentityProviderClient,
  AdminSetUserPasswordCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { profileDocClient } from './dynamo-client';
import { handleApiError } from '../../modules/shared/api-errors';
import {
  buildUpdateExpressionParts,
  prepareUpdatePayload,
} from '../../modules/shared/field-schema';

const docClient = profileDocClient;

function isProdStage(): boolean {
  return process.env.STAGE?.toLowerCase() === 'prod';
}

function cognitoRegion(): string {
  return isProdStage() ? 'us-east-1' : 'us-east-2';
}

const cognito = new CognitoIdentityProviderClient({ region: cognitoRegion() });

const poolId = () =>
  isProdStage() ? process.env.COGNITO_USER_POOL_ID! : process.env.BETA_COGNITO_USER_POOL_ID!;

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

    const parsed = JSON.parse(event.body) as Record<string, unknown>;
    const nextPassword = String(parsed.password ?? parsed.temporaryPassword ?? '').trim();
    delete parsed.password;
    delete parsed.temporaryPassword;

    if (nextPassword) {
      if (nextPassword.length < 8) {
        return {
          statusCode: 400,
          headers: HEADERS,
          body: JSON.stringify({ error: 'Password must be at least 8 characters' }),
        };
      }

      const existing = await docClient.send(
        new GetCommand({
          TableName: tableName(),
          Key: { institution: institutionId, cognitoId },
        }),
      );
      const row = (existing.Item || {}) as Record<string, unknown>;
      const username = String(row.emailId ?? row.email_id ?? row.email ?? row.username ?? '').trim();
      if (!username) {
        return {
          statusCode: 400,
          headers: HEADERS,
          body: JSON.stringify({ error: 'Staff email is required to update the password' }),
        };
      }

      await cognito.send(
        new AdminSetUserPasswordCommand({
          UserPoolId: poolId(),
          Username: username,
          Password: nextPassword,
          Permanent: true,
        }),
      );
    }

    const updateData = prepareUpdatePayload(parsed, [
      'institution',
      'cognitoId',
      'cognito_id',
      'password',
      'temporaryPassword',
      'temporary_password',
    ]);

    // Profile display name must stay `name`, not inventory `item_name`.
    if (updateData.item_name !== undefined) {
      updateData.name = updateData.item_name;
      delete updateData.item_name;
    }

    // Profiles hold the number under both names and clients read `phoneNumber` first.
    if (updateData.phone_number !== undefined) {
      updateData.phoneNumber = updateData.phone_number;
    }

    if (updateData.allowed_locations !== undefined) {
      updateData.allowedLocations = updateData.allowed_locations;
    }

    const { updateExpressions, expressionAttributeNames, expressionAttributeValues } =
      buildUpdateExpressionParts(updateData);

    if (updateExpressions.length === 0) {
      if (nextPassword) {
        return {
          statusCode: 200,
          headers: HEADERS,
          body: JSON.stringify({
            message: 'Staff password updated successfully',
          }),
        };
      }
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
