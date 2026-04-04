import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import {
  CognitoIdentityProviderClient,
  AdminCreateUserCommand,
  AdminSetUserPasswordCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';

const cognito = new CognitoIdentityProviderClient({});
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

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

    const body = JSON.parse(event.body);
    const username = body.username ?? body.email;
    const email = body.email;
    const tempPassword = body.temporaryPassword ?? `Tmp#${Date.now()}aA1!`;

    if (!username || !email) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'username and email are required' }),
      };
    }

    const create = await cognito.send(
      new AdminCreateUserCommand({
        UserPoolId: poolId(),
        Username: username,
        UserAttributes: [
          { Name: 'email', Value: email },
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
    const profile = {
      institutionId,
      cognitoId: sub,
      email,
      username,
      role: body.role ?? 'staff',
      created_at: now,
      updated_at: now,
    };

    await ddb.send(new PutCommand({ TableName: tableName(), Item: profile }));

    return {
      statusCode: 201,
      headers: HEADERS,
      body: JSON.stringify({ ...profile, temporaryPassword: tempPassword }),
    };
  } catch (error) {
    console.error('create-staff', error);
    return {
      statusCode: 500,
      headers: HEADERS,
      body: JSON.stringify({ error: 'Internal server error' }),
    };
  }
};
