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
  department: optional(120),
  department_id: optional(120),
  division_id: optional(120),
  subdivision_id: optional(120),
  district: optional(120),
  site_type: optional(60),
  site_address: optional(500),
  latitude: optional(40),
  longitude: optional(40),
  contact_person: optional(120),
  contact_number: optional(30),
  start_date: isoDate,
  target_date: isoDate,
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
  department: optional(120),
  department_id: optional(120),
  division_id: optional(120),
  subdivision_id: optional(120),
  district: optional(120),
  site_type: optional(60),
  site_address: optional(500),
  latitude: optional(40),
  longitude: optional(40),
  contact_person: optional(120),
  contact_number: optional(30),
  start_date: isoDate,
  target_date: isoDate,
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

const money = z.number().finite().min(0).max(1e12);

export const BillLineSchema = z.object({
  /** Cluster the qty belongs to; empty for a work order without clusters. */
  cluster_id: optional(120),
  boq_id: required(120),
  qty_upto_date: quantity,
  remarks: optional(300),
  /** Extra items outside the BOQ (boq_id starts with "EXTRA-") carry their own details. */
  description: optional(500),
  unit: optional(40),
  rate: z.number().finite().min(0).max(1e12).optional(),
  group: optional(120),
});

export const BillChargeSchema = z.object({
  label: required(120),
  amount: money,
});

export const BillHeaderSchema = z.object({
  is_final: z.boolean().optional(),
  /** A draft is saved but not yet counted as billed. */
  status: z.enum(['draft', 'submitted']).optional(),
  bill_date: isoDate,
  division: optional(160),
  sub_division: optional(160),
  contractor_name: optional(200),
  name_of_work: optional(1000),
  agreement_no: optional(120),
  cash_book_voucher_no: optional(120),
  commence_date: isoDate,
  completion_date: isoDate,
  actual_completion_date: isoDate,
  handover_date: isoDate,
  measurement_date: isoDate,
  measurement_book_no: optional(120),
  rebate_mode: z.enum(['less', 'add']).optional(),
  rebate_percent: z.number().finite().min(0).max(100).optional(),
  charges: z.array(BillChargeSchema).max(20).optional(),
  remarks: optional(2000),
  lines: z.array(BillLineSchema).min(1).max(5000),
});

export const CreateBillSchema = BillHeaderSchema.extend({
  institutionId: required(120),
  work_order_number: required(120),
  /** One or more clusters this bill covers. Required when the work order has clusters. */
  cluster_ids: z.array(required(120)).max(500).optional(),
});

export const UpdateBillSchema = BillHeaderSchema.extend({
  institutionId: required(120),
  version: z.number().int().min(0),
});

export type BillHeaderInput = z.output<typeof BillHeaderSchema>;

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
