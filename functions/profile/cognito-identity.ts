import { APIGatewayProxyEvent } from 'aws-lambda';
import { CognitoIdentityClient, GetIdCommand } from '@aws-sdk/client-cognito-identity';

function isProdStage(): boolean {
  return process.env.STAGE?.toLowerCase() === 'prod';
}

export function cognitoRegion(): string {
  return isProdStage() ? 'us-east-1' : 'us-east-2';
}

export function userPoolId(): string {
  return isProdStage() ? process.env.COGNITO_USER_POOL_ID! : process.env.BETA_COGNITO_USER_POOL_ID!;
}

export function identityPoolId(): string {
  return isProdStage()
    ? process.env.COGNITO_IDENTITY_POOL_ID!
    : process.env.BETA_COGNITO_IDENTITY_POOL_ID!;
}

export function extractBearerToken(event: APIGatewayProxyEvent): string | undefined {
  const raw = event.headers?.Authorization ?? event.headers?.authorization ?? '';
  const match = String(raw).match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || undefined;
}

export async function resolveIdentityIdFromIdToken(idToken: string): Promise<string | undefined> {
  const region = cognitoRegion();
  const poolId = userPoolId();
  const pool = identityPoolId();
  if (!poolId || !pool) return undefined;

  const loginKey = `cognito-idp.${region}.amazonaws.com/${poolId}`;
  const client = new CognitoIdentityClient({ region });
  const res = await client.send(
    new GetIdCommand({
      IdentityPoolId: pool,
      Logins: { [loginKey]: idToken },
    }),
  );

  return res.IdentityId ? String(res.IdentityId).trim() : undefined;
}
