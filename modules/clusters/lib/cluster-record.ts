import type { ClusterStatus } from './config';
import { newId } from './keys';
import { roundQty } from './money';
import type { ScopeItemInput } from './schemas';

const upper = (value: string | undefined): string => (value ?? '').trim().toUpperCase();
const plain = (value: string | undefined): string => (value ?? '').trim();

export interface DetailInput {
  name?: string;
  subdivision?: string;
  division?: string;
  section?: string;
  block?: string;
  gram_panchayat?: string;
  village?: string;
  feeder?: string;
  surveyed_by?: string;
  survey_date?: string;
  status?: ClusterStatus;
  remarks?: string;
  scope_items?: ScopeItemInput[];
}

/** Normalizes only the fields that are present (so it serves both create and partial update). */
export function normalizeDetails(input: DetailInput): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (input.name !== undefined) out.name = upper(input.name);
  if (input.subdivision !== undefined) out.subdivision = upper(input.subdivision);
  if (input.division !== undefined) out.division = upper(input.division);
  if (input.section !== undefined) out.section = upper(input.section);
  if (input.block !== undefined) out.block = upper(input.block);
  if (input.gram_panchayat !== undefined) out.gram_panchayat = upper(input.gram_panchayat);
  if (input.village !== undefined) out.village = upper(input.village);
  if (!out.village && out.name) out.village = out.name;
  if (!out.name && out.village) out.name = out.village;
  if (input.feeder !== undefined) out.feeder = upper(input.feeder);
  if (input.surveyed_by !== undefined) out.surveyed_by = upper(input.surveyed_by);
  if (input.survey_date !== undefined) out.survey_date = plain(input.survey_date);
  if (input.status !== undefined) out.status = input.status;
  if (input.remarks !== undefined) out.remarks = plain(input.remarks);
  if (input.scope_items !== undefined) {
    out.scope_items = input.scope_items.map((s) => ({
      id: s.id?.trim() || newId('SC'),
      label: s.label.trim(),
      unit: (s.unit ?? '').trim(),
      qty: roundQty(s.qty),
    }));
  }
  return out;
}
