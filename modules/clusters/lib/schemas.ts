import { z } from 'zod';
import { CLUSTER_STATUSES } from './config';

const required = (max: number) => z.string().trim().min(1).max(max);
const optional = (max: number) => z.string().trim().max(max).optional();
const isoDate = z
  .string()
  .trim()
  .regex(/^(\d{4}-\d{2}-\d{2})?$/, 'Use YYYY-MM-DD')
  .optional();
const quantity = z.number().finite().min(0).max(1e9);

export const BeneficiarySchema = z.object({
  name: required(120),
  reg_no: optional(60),
});

export const ScopeItemSchema = z.object({
  id: optional(60),
  label: required(80),
  unit: optional(20),
  qty: quantity,
});

const detailFields = {
  name: required(120),
  subdivision: optional(120),
  division: optional(120),
  section: optional(120),
  block: required(120),
  gram_panchayat: optional(120),
  village: optional(120),
  feeder: optional(60),
  surveyed_by: optional(120),
  survey_date: isoDate,
  status: z.enum(CLUSTER_STATUSES).optional(),
  remarks: optional(2000),
  recording_link: optional(2000),
  beneficiaries: z.array(BeneficiarySchema).max(2000).optional(),
  scope_items: z.array(ScopeItemSchema).max(100).optional(),
};

export const CreateClusterSchema = z.object({
  institutionId: required(120),
  work_order_number: required(200),
  ...detailFields,
  boq_lines: z
    .array(z.object({ boq_id: required(300), allocated_qty: quantity.positive() }))
    .min(1, 'Allocate at least one BOQ item')
    .max(1000),
});

export const UpdateClusterSchema = z.object({
  institutionId: required(120),
  version: z.number().int().min(0).optional(),
  name: required(120).optional(),
  subdivision: optional(120),
  division: optional(120),
  section: optional(120),
  block: required(120).optional(),
  gram_panchayat: optional(120),
  village: optional(120),
  feeder: optional(60),
  surveyed_by: optional(120),
  survey_date: isoDate,
  status: z.enum(CLUSTER_STATUSES).optional(),
  remarks: optional(2000),
  recording_link: optional(2000),
  beneficiaries: z.array(BeneficiarySchema).max(2000).optional(),
  scope_items: z.array(ScopeItemSchema).max(100).optional(),
});

export const AllocationSchema = z.object({
  institutionId: required(120),
  version: z.number().int().min(0).optional(),
  /** Full desired set; existing lines that are omitted are released (allowed only if nothing executed). */
  lines: z.array(z.object({ boq_id: required(300), allocated_qty: quantity })).max(1000),
});

export const ExecutedSchema = z.object({
  institutionId: required(120),
  lines: z.array(z.object({ boq_id: required(300), executed_qty: quantity })).min(1).max(1000),
});

export const BillingSchema = z.object({
  institutionId: required(120),
  billed_amount: z.number().finite().min(0).max(1e12),
  bill_number: optional(60),
  bill_date: isoDate,
  remarks: optional(500),
});

export const UploadUrlSchema = z.object({
  institutionId: required(120),
  doc_type: required(60),
  file_name: required(200),
  mime_type: optional(120),
  size: z.number().int().positive(),
});

export const ConfirmDocumentSchema = z.object({
  institutionId: required(120),
  document_id: required(80),
});

export type CreateClusterInput = z.output<typeof CreateClusterSchema>;
export type UpdateClusterInput = z.output<typeof UpdateClusterSchema>;
export type BeneficiaryInput = z.output<typeof BeneficiarySchema>;
export type ScopeItemInput = z.output<typeof ScopeItemSchema>;
