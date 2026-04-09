import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import {
  CognitoIdentityProviderClient,
  AdminCreateUserCommand,
  AdminSetUserPasswordCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { handleApiError } from '../../modules/shared/api-errors';
import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { profileDocClient } from './dynamo-client';

const cognito = new CognitoIdentityProviderClient({});
const ddb = profileDocClient;

const poolId = () =>
  process.env.STAGE === 'prod' ? process.env.COGNITO_USER_POOL_ID! : process.env.BETA_COGNITO_USER_POOL_ID!;

const tableName = () =>
  process.env.STAGE === 'prod' ? process.env.PROFILE_TABLE! : process.env.BETA_PROFILE_TABLE!;

const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.pathParameters?.institutionId;
    if (!institutionId || !event.body) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'institutionId and body are required' }),
      };
    }

    const body = JSON.parse(event.body) as Record<string, unknown>;
    const emailId =
      typeof body.emailId === 'string' ? body.emailId.trim() : undefined;
    const usernameRaw =
      typeof body.username === 'string' ? body.username.trim() : undefined;
    const username = usernameRaw && usernameRaw.length > 0 ? usernameRaw : emailId;
    const tempPassword =
      (typeof body.temporaryPassword === 'string' && body.temporaryPassword
        ? body.temporaryPassword
        : undefined) ?? `Tmp#${Date.now()}aA1!`;

    if (!emailId) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'emailId is required' }),
      };
    }

    const create = await cognito.send(
      new AdminCreateUserCommand({
        UserPoolId: poolId(),
        Username: username,
        // Cognito standard attribute name is `email`; value is our app’s emailId.
        UserAttributes: [
          { Name: 'email', Value: emailId },
          { Name: 'email_verified', Value: 'true' },
        ],
        MessageAction: 'SUPPRESS',
      }),
    );

    const sub = create.User?.Attributes?.find((a) => a.Name === 'sub')?.Value ?? username;

    await cognito.send(
      new AdminSetUserPasswordCommand({
        UserPoolId: poolId(),
        Username: username,
        Password: tempPassword,
        Permanent: true,
      }),
    );

    const now = new Date().toISOString();
    const rest = { ...body } as Record<string, unknown>;
    delete rest.institutionId;
    delete rest.institution;
    delete rest.temporaryPassword;

    const profile: Record<string, unknown> = {
      ...rest,
      institution: institutionId,
      cognitoId: sub,
      emailId,
      username,
      role:
        rest.role != null && String(rest.role).length > 0 ? rest.role : 'staff',
      created_at: typeof rest.created_at === 'string' ? rest.created_at : now,
      updated_at: now,
    };

    await ddb.send(new PutCommand({ TableName: tableName(), Item: profile }));

    return {
      statusCode: 201,
      headers: HEADERS,
      body: JSON.stringify({ ...profile, temporaryPassword: tempPassword }),
    };
  } catch (error) {
    return handleApiError(error, event, 'profile/create-staff');
  }
};
