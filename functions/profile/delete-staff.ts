import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import {
  CognitoIdentityProviderClient,
  AdminDeleteUserCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { DeleteCommand, GetCommand } from '@aws-sdk/lib-dynamodb';
import { profileDocClient } from './dynamo-client';
import { handleApiError } from '../../modules/shared/api-errors';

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

function resolveEmail(profile: Record<string, unknown>): string | undefined {
  const candidates = [profile.emailId, profile.email_id, profile.username, profile.email];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return undefined;
}

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.pathParameters?.institutionId;
    const cognitoId = event.pathParameters?.cognitoId;
    if (!institutionId || !cognitoId) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'institutionId and cognitoId are required' }),
      };
    }

    const existing = await docClient.send(
      new GetCommand({
        TableName: tableName(),
        Key: { institution: institutionId, cognitoId },
      }),
    );

    const profile = (existing.Item ?? {}) as Record<string, unknown>;
    const email = resolveEmail(profile);

    if (email) {
      try {
        await cognito.send(
          new AdminDeleteUserCommand({
            UserPoolId: poolId(),
            Username: email,
          }),
        );
      } catch (error) {
        const err = error as { name?: string; message?: string };
        if (err.name !== 'UserNotFoundException') {
          throw error;
        }
        console.warn('delete-staff: Cognito user not found, continuing with profile delete', {
          email,
          cognitoId,
        });
      }
    } else {
      console.warn('delete-staff: no email on profile, skipping Cognito delete', { cognitoId });
    }

    await docClient.send(
      new DeleteCommand({
        TableName: tableName(),
        Key: { institution: institutionId, cognitoId },
      }),
    );

    return {
      statusCode: 200,
      headers: HEADERS,
      body: JSON.stringify({
        message: 'Staff deleted successfully',
        cognitoDeleted: Boolean(email),
      }),
    };
  } catch (error) {
    return handleApiError(error, event, 'profile/delete-staff');
  }
};
