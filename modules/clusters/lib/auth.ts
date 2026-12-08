import type { APIGatewayProxyEvent } from 'aws-lambda';
import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { profileDocClient } from '../../../functions/profile/dynamo-client';
import { extractBearerToken, resolveIdentityIdFromIdToken } from '../../../functions/profile/cognito-identity';
import { TABLES } from './config';
import { HttpError } from './http';

export interface Actor {
  id: string;
  label: string;
  isSuperAdmin: boolean;
  /** Create clusters, upload documents, enter executed qty, enter the first billed amount. */
  canManage: boolean;
}

/** Mirrors the frontend `hasAccess("cluster_management")` aliases. */
const CLUSTER_ACCESS_KEYS = new Set(['*', 'cluster_management', 'billing', 'work_order_list', 'work_order']);

async function resolveCognitoId(event: APIGatewayProxyEvent): Promise<string | undefined> {
  const rc = event.requestContext as unknown as { identity?: { cognitoIdentityId?: string | null } };
  const fromIam = rc.identity?.cognitoIdentityId ? String(rc.identity.cognitoIdentityId).trim() : '';
  if (fromIam) return fromIam;
  const idToken = extractBearerToken(event);
  return idToken ? resolveIdentityIdFromIdToken(idToken) : undefined;
}

export async function resolveActor(event: APIGatewayProxyEvent, institutionId: string): Promise<Actor> {
  const cognitoId = await resolveCognitoId(event);
  if (!cognitoId) throw new HttpError(401, 'Sign in required');

  const result = await profileDocClient.send(
    new GetCommand({ TableName: TABLES.profile, Key: { institution: institutionId, cognitoId } }),
  );
  const profile = result.Item as Record<string, unknown> | undefined;
  if (!profile) throw new HttpError(403, 'You do not have access to this institution');

  const role = String(profile.role ?? '').toLowerCase().replace(/[\s_-]+/g, '');
  const access = Array.isArray(profile.access) ? profile.access.map((a) => String(a)) : [];
  const isSuperAdmin = role === 'superadmin';
  return {
    id: cognitoId,
    label: String(profile.name || profile.username || profile.email_id || profile.emailId || cognitoId),
    isSuperAdmin,
    canManage: isSuperAdmin || access.some((key) => CLUSTER_ACCESS_KEYS.has(key)),
  };
}

export function requireManage(actor: Actor): void {
  if (!actor.canManage) throw new HttpError(403, 'Cluster management access is required');
}

export function requireSuperAdmin(actor: Actor, action: string): void {
  if (!actor.isSuperAdmin) throw new HttpError(403, `Only Super Admin can ${action}`);
}
