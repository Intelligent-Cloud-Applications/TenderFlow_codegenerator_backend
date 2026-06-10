import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import {
  CognitoIdentityProviderClient,
  AdminEnableUserCommand,
  AdminConfirmSignUpCommand,
  InitiateAuthCommand,
  SignUpCommand,
  AdminSetUserPasswordCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { CognitoIdentityClient, GetIdCommand } from '@aws-sdk/client-cognito-identity';
import { handleApiError } from '../../modules/shared/api-errors';
import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { profileDocClient, profileDynamoRegionLabel } from './dynamo-client';

function isProdStage(): boolean {
  return process.env.STAGE?.toLowerCase() === 'prod';
}

/** Cognito user pool + identity pool region (prod → us-east-1, dev/beta → us-east-2). */
function cognitoRegion(): string {
  return isProdStage() ? 'us-east-1' : 'us-east-2';
}

const region = cognitoRegion();
const cognito = new CognitoIdentityProviderClient({ region });
const cognitoIdentity = new CognitoIdentityClient({ region });
const ddb = profileDocClient;

const poolId = () =>
  isProdStage() ? process.env.COGNITO_USER_POOL_ID! : process.env.BETA_COGNITO_USER_POOL_ID!;

const clientId = () =>
  isProdStage() ? process.env.COGNITO_CLIENT_ID! : process.env.BETA_COGNITO_CLIENT_ID!;

const identityPoolId = () =>
  isProdStage()
    ? process.env.COGNITO_IDENTITY_POOL_ID!
    : process.env.BETA_COGNITO_IDENTITY_POOL_ID!;

const tableName = () =>
  isProdStage() ? process.env.PROFILE_TABLE! : process.env.BETA_PROFILE_TABLE!;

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
    // Reference flow uses `password`; keep backward compat with `temporaryPassword`.
    const providedPassword =
      (typeof body.password === 'string' ? body.password.trim() : undefined) ??
      (typeof body.temporaryPassword === 'string' ? body.temporaryPassword.trim() : undefined);
    const password =
      (providedPassword && providedPassword.length > 0 ? providedPassword : undefined) ??
      'Password@123';

    if (!emailId) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'emailId is required' }),
      };
    }

    console.info('create-staff: env', {
      stage: process.env.STAGE,
      cognitoRegion: region,
      profileRegion: profileDynamoRegionLabel,
      poolId: poolId(),
      profileTable: tableName(),
    });

    // === Cognito flow (match reference) ===
    // signUp (skip if already exists)
    try {
      await cognito.send(
        new SignUpCommand({
          ClientId: clientId(),
          Username: emailId,
          Password: password,
        }),
      );
      await cognito.send(
        new AdminConfirmSignUpCommand({
          UserPoolId: poolId(),
          Username: emailId,
        }),
      );
      console.info(`User ${emailId} confirmed successfully without OTP.`);
    } catch (e) {
      const err = e as { name?: string; message?: string };
      if (err.name === 'UsernameExistsException') {
        console.info(`User ${emailId} already exists. Skipping sign-up.`);
      } else {
        throw e;
      }
    }

    // Ensure password is what admin provided (or default).
    await cognito.send(
      new AdminSetUserPasswordCommand({
        UserPoolId: poolId(),
        Username: emailId,
        Password: password,
        Permanent: true,
      }),
    );

    // Some pools/users may end up disabled; ensure user can sign in.
    try {
      await cognito.send(
        new AdminEnableUserCommand({
          UserPoolId: poolId(),
          Username: emailId,
        }),
      );
    } catch (e) {
      const err = e as { name?: string; message?: string };
      if (err.name === 'AccessDeniedException') {
        // Role may not have cognito-idp:AdminEnableUser; user is typically enabled by default.
        console.warn('create-staff: skip AdminEnableUser (AccessDenied)', {
          name: err.name,
          message: err.message,
        });
      } else {
        throw e;
      }
    }

    // initiateAuth -> IdToken -> Cognito Identity Pool id
    const auth = await cognito.send(
      new InitiateAuthCommand({
        AuthFlow: 'USER_PASSWORD_AUTH',
        ClientId: clientId(),
        AuthParameters: {
          USERNAME: emailId,
          PASSWORD: password,
        },
      }),
    );

    const idToken = auth.AuthenticationResult?.IdToken;
    if (!idToken) {
      return {
        statusCode: 500,
        headers: HEADERS,
        body: JSON.stringify({ error: 'Failed to authenticate created user (missing IdToken)' }),
      };
    }

    const loginKey = `cognito-idp.${region}.amazonaws.com/${poolId()}`;
    const identityRes = await cognitoIdentity.send(
      new GetIdCommand({
        IdentityPoolId: identityPoolId(),
        Logins: {
          [loginKey]: idToken,
        },
      }),
    );
    const cognitoId = identityRes.IdentityId;
    if (!cognitoId) {
      return {
        statusCode: 500,
        headers: HEADERS,
        body: JSON.stringify({ error: 'Failed to resolve Cognito IdentityId' }),
      };
    }

    const now = new Date().toISOString();
    const rest = { ...body } as Record<string, unknown>;
    delete rest.institutionId;
    delete rest.institution;
    // Never store plaintext passwords in DynamoDB.
    delete rest.password;
    delete rest.temporaryPassword;

    const profile: Record<string, unknown> = {
      ...rest,
      institution: institutionId,
      cognitoId,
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
      body: JSON.stringify({
        message: 'Staff created successfully',
        staff: profile,
      }),
    };
  } catch (error) {
    return handleApiError(error, event, 'profile/create-staff');
  }
};
