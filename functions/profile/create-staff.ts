import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import {
  CognitoIdentityProviderClient,
  AdminEnableUserCommand,
  AdminConfirmSignUpCommand,
  AdminInitiateAuthCommand,
  SignUpCommand,
  AdminSetUserPasswordCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { CognitoIdentityClient, GetIdCommand } from '@aws-sdk/client-cognito-identity';
import {
  AuthenticationDetails,
  CognitoUser,
  CognitoUserPool,
} from 'amazon-cognito-identity-js';
import { handleApiError } from '../../modules/shared/api-errors';
import { coalesceToSnakeCase, pickCoalesced } from '../../modules/shared/field-schema';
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

function isAuthFlowNotEnabled(error: unknown): boolean {
  const err = error as { name?: string; message?: string };
  return (
    err?.name === 'InvalidParameterException' &&
    /auth flow not enabled/i.test(String(err.message || ''))
  );
}

/** SRP sign-in for app clients that only allow the default USER_SRP_AUTH flow. */
function getIdTokenViaSrp(username: string, password: string): Promise<string> {
  const pool = new CognitoUserPool({ UserPoolId: poolId(), ClientId: clientId() });
  const user = new CognitoUser({ Username: username, Pool: pool });
  const details = new AuthenticationDetails({ Username: username, Password: password });
  return new Promise((resolve, reject) => {
    user.authenticateUser(details, {
      onSuccess: (session) => resolve(session.getIdToken().getJwtToken()),
      onFailure: (err) => reject(err),
      newPasswordRequired: () =>
        reject(new Error('Created user requires a new password; cannot resolve identity')),
    });
  });
}

async function getIdTokenForCreatedUser(username: string, password: string): Promise<string | undefined> {
  try {
    const auth = await cognito.send(
      new AdminInitiateAuthCommand({
        UserPoolId: poolId(),
        ClientId: clientId(),
        AuthFlow: 'ADMIN_USER_PASSWORD_AUTH',
        AuthParameters: {
          USERNAME: username,
          PASSWORD: password,
        },
      }),
    );
    return auth.AuthenticationResult?.IdToken;
  } catch (error) {
    if (!isAuthFlowNotEnabled(error)) throw error;
    console.warn('create-staff: ADMIN_USER_PASSWORD_AUTH disabled on client; falling back to SRP');
    return getIdTokenViaSrp(username, password);
  }
}

function normalizeRole(role: unknown): string {
  if (role == null || String(role).trim().length === 0) return 'staff';
  return String(role).trim().toLowerCase().replace(/\s+/g, '');
}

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

    const parsed = JSON.parse(event.body) as Record<string, unknown>;
    const body = coalesceToSnakeCase(parsed, { deep: true });
    const emailId =
      typeof body.email_id === 'string'
        ? body.email_id.trim()
        : typeof parsed.emailId === 'string'
          ? parsed.emailId.trim()
          : undefined;
    const name =
      (typeof parsed.name === 'string' ? parsed.name.trim() : '') ||
      (typeof body.item_name === 'string' ? body.item_name.trim() : '') ||
      (typeof body.name === 'string' ? body.name.trim() : '');
    const usernameRaw =
      typeof body.username === 'string' ? body.username.trim() : undefined;
    const username = usernameRaw && usernameRaw.length > 0 ? usernameRaw : emailId;
    const phoneNumber =
      typeof body.phone_number === 'string' ? body.phone_number.trim() : undefined;
    const profilePicture =
      typeof body.profile_picture === 'string' ? body.profile_picture.trim() : undefined;
    const access = Array.isArray(body.access) ? body.access : [];
    const allowedLocationsRaw = Array.isArray(parsed.allowedLocations)
      ? parsed.allowedLocations
      : Array.isArray(body.allowed_locations)
        ? body.allowed_locations
        : [];
    const allowedLocations = allowedLocationsRaw
      .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
      .map((entry) => entry.trim());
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

    // === Cognito flow ===
    try {
      await cognito.send(
        new SignUpCommand({
          ClientId: clientId(),
          Username: emailId,
          Password: password,
          UserAttributes: [
            { Name: 'email', Value: emailId },
            ...(name ? [{ Name: 'name', Value: name }] : []),
          ],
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
        console.info(`User ${emailId} already exists. Ensuring account is confirmed.`);
        try {
          await cognito.send(
            new AdminConfirmSignUpCommand({
              UserPoolId: poolId(),
              Username: emailId,
            }),
          );
        } catch (confirmErr) {
          const ce = confirmErr as { name?: string };
          if (ce.name !== 'NotAuthorizedException' && ce.name !== 'InvalidParameterException') {
            throw confirmErr;
          }
        }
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
        console.warn('create-staff: skip AdminEnableUser (AccessDenied)', {
          name: err.name,
          message: err.message,
        });
      } else {
        throw e;
      }
    }

    const idToken = await getIdTokenForCreatedUser(emailId, password);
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
    delete body.institutionId;
    delete body.institution;
    delete body.password;
    delete body.temporaryPassword;
    delete body.item_name;

    const role = normalizeRole(pickCoalesced(parsed, 'role') ?? body.role);

    const profile: Record<string, unknown> = {
      ...body,
      institution: institutionId,
      cognitoId,
      email_id: emailId,
      emailId,
      username,
      name,
      phone_number: phoneNumber,
      phoneNumber,
      profile_picture: profilePicture,
      profilePicture,
      access,
      allowedLocations,
      allowed_locations: allowedLocations,
      role,
      created_at: typeof body.created_at === 'string' ? body.created_at : now,
      updated_at: now,
    };

    await ddb.send(new PutCommand({ TableName: tableName(), Item: profile }));

    return {
      statusCode: 201,
      headers: HEADERS,
      body: JSON.stringify({
        message: 'Staff created successfully',
        staff: profile,
        profile,
      }),
    };
  } catch (error) {
    return handleApiError(error, event, 'profile/create-staff');
  }
};
