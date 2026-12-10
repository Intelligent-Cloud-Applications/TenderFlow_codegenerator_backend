import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';

export function isProdStage(): boolean {
  return process.env.STAGE?.toLowerCase() === 'prod';
}

function pick(prod: string | undefined, beta: string | undefined): string {
  return isProdStage() ? String(prod || '') : String(beta || prod || '');
}

/** Same region mapping as the other services: prod → us-east-1, else us-east-2. */
export function clustersRegion(): string {
  const override = process.env.CLUSTERS_DYNAMODB_REGION?.trim();
  if (override) return override;
  return isProdStage() ? 'us-east-1' : 'us-east-2';
}

export const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({ region: clustersRegion() }), {
  marshallOptions: { removeUndefinedValues: true },
});

export const s3Client = new S3Client({ region: clustersRegion() });

export const TABLES = {
  get clusters() {
    return pick(process.env.CLUSTERS_TABLE, process.env.BETA_CLUSTERS_TABLE);
  },
  get allocations() {
    return pick(process.env.CLUSTER_BOQ_ALLOCATIONS_TABLE, process.env.BETA_CLUSTER_BOQ_ALLOCATIONS_TABLE);
  },
  get documents() {
    return pick(process.env.CLUSTER_DOCUMENTS_TABLE, process.env.BETA_CLUSTER_DOCUMENTS_TABLE);
  },
  get beneficiaries() {
    return pick(process.env.CLUSTER_BENEFICIARIES_TABLE, process.env.BETA_CLUSTER_BENEFICIARIES_TABLE);
  },
  get summaries() {
    return pick(process.env.CLUSTER_WO_SUMMARY_TABLE, process.env.BETA_CLUSTER_WO_SUMMARY_TABLE);
  },
  get bills() {
    return pick(process.env.WO_BILLS_TABLE, process.env.BETA_WO_BILLS_TABLE);
  },
  get workOrders() {
    return pick(process.env.WORK_ORDERS_TABLE, process.env.BETA_WORK_ORDERS_TABLE);
  },
  get boqItems() {
    return pick(process.env.BOQ_ITEMS_TABLE, process.env.BETA_BOQ_ITEMS_TABLE);
  },
  get actions() {
    return pick(process.env.ACTIONS_TABLE, process.env.BETA_ACTIONS_TABLE);
  },
  get profile() {
    return pick(process.env.PROFILE_TABLE, process.env.BETA_PROFILE_TABLE);
  },
};

export function documentsBucket(): string {
  return pick(process.env.DOCUMENTS_BUCKET, process.env.BETA_DOCUMENTS_BUCKET);
}

export function uploadMaxBytes(): number {
  return Number(process.env.CLUSTER_UPLOAD_MAX_BYTES) || 25 * 1024 * 1024;
}

export function urlTtlSeconds(): number {
  return Number(process.env.CLUSTER_URL_TTL_SECONDS) || 900;
}

export const DEFAULT_DOCUMENT_TYPES = [
  'Recording',
  'Survey diagram',
  'Estimate',
  'Site photo',
  'Beneficiary list',
  'Completion certificate',
  'Joint measurement',
  'Bill copy',
  'Other',
] as const;

// requested | issued | partially_issued are current; the rest are legacy values on older clusters.
export const CLUSTER_STATUSES = ['requested', 'issued', 'partially_issued', 'planned', 'in_progress', 'completed'] as const;
export type ClusterStatus = (typeof CLUSTER_STATUSES)[number];

export const UNASSIGNED_DEPARTMENT = 'Unassigned department';
export const UNASSIGNED_DIVISION = 'Unassigned division';
