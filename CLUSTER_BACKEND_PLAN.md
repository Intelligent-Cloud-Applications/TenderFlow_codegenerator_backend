# Cluster Management — Backend

Status: **implemented** (`modules/clusters/`, `serverless-clusters.yml`). Inventory accepts `cluster_id` / `cluster_name`.
Frontend still uses localStorage/IndexedDB (`FE/lib/clusterStore.ts`); switching it to these APIs is the next step.

## Deploy

```bash
npm run deploy:clusters:dev     # beta_tenderflow_* tables, us-east-2
npm run deploy:clusters:prod    # tenderflow_* tables, us-east-1
```

- The deployment bucket `tenderflow-clusters-<stage>` must exist first (same pattern as the other services).
- Tables are created by the stack with `DeletionPolicy: Retain` + PITR.
- `deploy:all:*` deploys clusters before inventory.

### Env (all have defaults except the existing shared ones)

| Var (prod / `BETA_` for other stages) | Default |
|---|---|
| `CLUSTERS_TABLE` | `tenderflow_clusters` |
| `CLUSTER_BOQ_ALLOCATIONS_TABLE` | `tenderflow_cluster_boq_allocations` |
| `CLUSTER_DOCUMENTS_TABLE` | `tenderflow_cluster_documents` |
| `CLUSTER_BENEFICIARIES_TABLE` | `tenderflow_cluster_beneficiaries` |
| `CLUSTER_WO_SUMMARY_TABLE` | `tenderflow_cluster_wo_summary` |
| `DOCUMENTS_BUCKET` | `tenderflow-documents-prod` (objects under `clusters/`) |
| `COGNITO_USER_POOL_ID`, `COGNITO_IDENTITY_POOL_ID` | needed for Bearer-token callers |

Non-prefixed: `CLUSTER_UPLOAD_MAX_BYTES` (25 MB), `CLUSTER_URL_TTL_SECONDS` (900), `CLUSTERS_DYNAMODB_REGION`.
Inventory service: `CLUSTERS_TABLE` / `BETA_CLUSTERS_TABLE`, `CLUSTER_LINK_STRICT` (default `false`).

## Tables

### `tenderflow_clusters` — PK `institutionId`, SK `cluster_id`
Row kinds in one partition:

| SK | Purpose |
|---|---|
| `CL_<id>` | cluster record |
| `NAME#<wo>#<name_lower>` | uniqueness marker (written in the same transaction as the cluster) |
| `META#DOC_TYPES` | string set `doc_types` — custom document types used by the institution |

Cluster attributes: `work_order_number, department_name, division, project_type, gst_included, name, block, subdivision, section, gram_panchayat, village, feeder, surveyed_by, survey_date, status (planned|in_progress|completed), remarks, scope_items[{id,label,unit,qty}], beneficiary_count, document_count, allocated_value, executed_pct, material_cost, billing{billed_amount,bill_number,bill_date,remarks,updated_at,updated_by}, billed_amount, created_*, updated_*, version`
Internal keys: `inst_wo`, `inst_dept`, `inst_div`, `sort_date` (`survey_date || created_at` + id), `name_lower`.

GSIs (all `INCLUDE` list attributes only — no scope/billing detail):

| Index | PK | SK | Used by |
|---|---|---|---|
| `inst_wo-sort_date-index` | `inst_wo` | `sort_date` | clusters of a work order |
| `inst_dept-sort_date-index` | `inst_dept` | `sort_date` | search by department |
| `inst_div-sort_date-index` | `inst_div` | `sort_date` | search by department + division |
| `institutionId-sort_date-index` | `institutionId` | `sort_date` | all clusters, date-wise |

### `tenderflow_cluster_boq_allocations` — PK `inst_wo`, SK `line_key`
- `<boqId>#<clusterId>` line row: `boq_id, cluster_id, sl_no, item_code, description, unit, rate, allocated_qty, executed_qty`.
- `<boqId>#TOTAL` row: `wo_qty_milli, allocated_milli, executed_milli` (integers). Conditional `allocated_milli <= wo_qty_milli` stops over-allocation across concurrent users.
- GSI `cluster_id-boq_id-index` (ALL) — lines of one cluster (total rows have no `cluster_id`, so they stay out).

### `tenderflow_cluster_documents` — PK `cluster_id`, SK `document_id`
`institutionId, work_order_number, doc_type, file_name, mime_type, size, s3_key, status (pending|uploaded), uploaded_by, created_at, uploaded_at`. No GSI.

### `tenderflow_cluster_beneficiaries` — PK `cluster_id`, SK `beneficiary_key` (`B#00001`)
`name, reg_no`. Kept out of the cluster item so it stays small (GSIs + 400 KB limit).

### `tenderflow_cluster_wo_summary` — PK `institutionId`, SK `work_order_number`
Updated in the same transaction as every cluster change.
SET `department_name, division, project_type, wo_value, gst_included`; ADD `cluster_count, status_planned, status_in_progress, status_completed, material_cost_paise, billed_paise`.
Roll-up reads one row per work order instead of every cluster.

## APIs

All responses: `{ success: true, data }` or `{ success: false, message, errors? }`.
Caller = IAM `cognitoIdentityId` or `Authorization: Bearer <idToken>` → profile row (`role`, `access`).
**Manage** = Super Admin or access `*` / `cluster_management` / `work_order_list` / `work_order`.

| Method | Path | Who | Notes |
|---|---|---|---|
| POST | `/clusters` | manage | body `CreateClusterSchema` (+ `boq_lines[{boq_id, allocated_qty}]`); WO must not be completed |
| GET | `/clusters?institutionId&work_order_number&limit&cursor` | any | newest first, max 500 |
| GET | `/clusters/search?institutionId&department&division&status&limit&cursor` | any | infinite scroll, max 100 |
| GET | `/clusters/{clusterId}?institutionId` | any | cluster + `boq_lines`, `documents`, `beneficiaries` |
| PUT | `/clusters/{clusterId}` | Super Admin | partial details, `version` check, name uniqueness, beneficiaries replace |
| DELETE | `/clusters/{clusterId}?institutionId[&confirm_name]` | Super Admin | releases BOQ; `confirm_name` required once execution started |
| PUT | `/clusters/{clusterId}/allocation` | Super Admin | full desired `lines`; can't go below executed or above WO balance |
| PUT | `/clusters/{clusterId}/executed` | manage | `lines[{boq_id, executed_qty}]` ≤ allocated; recomputes `material_cost` |
| GET | `/clusters/allocation/{workOrderNumber}?institutionId` | any | per BOQ: wo / allocated / executed / balance qty, cluster count |
| PUT | `/clusters/{clusterId}/billing` | manage (first), Super Admin (change) | manual `billed_amount`, `bill_number`, `bill_date`, `remarks` |
| GET | `/clusters/rollup?institutionId[&department&division]` | any | department → division → work order tree + totals |
| POST | `/clusters/{clusterId}/documents/upload-url` | manage | `{doc_type, file_name, mime_type, size}` → presigned PUT + `document_id` |
| POST | `/clusters/{clusterId}/documents` | manage | `{document_id}` confirm after upload |
| GET | `/clusters/{clusterId}/documents?institutionId` | any | uploaded docs, newest first |
| GET | `/clusters/{clusterId}/documents/{documentId}/url?institutionId[&download=1]` | any | presigned GET (inline / attachment) |
| DELETE | `/clusters/{clusterId}/documents/{documentId}?institutionId` | Super Admin | row + S3 object |
| GET | `/clusters/document-types?institutionId` | any | `{defaults, custom}` |

Upload flow: `upload-url` → browser `PUT upload_url` with the returned `Content-Type` → `POST documents`.

## Calculations
- Material cost = Σ executed × rate; if WO `gst_included`, + CGST 9% + SGST 9% (each rounded to 2 dp). Same as FE `getClusterMaterialCost`.
- Billed amount is entered manually and never derived from material cost.
- Roll-up `balance = wo_value − billed`.

## Consistency
- Multi-row writes use `TransactWriteItems` (≤ 100 items). Larger allocation changes are split; if a later chunk fails, earlier chunks are reversed (`lib/tx.ts`).
- Cluster `version` (optimistic lock) on every cluster write; failed conditions return **409** with a readable reason.
- Audit rows go to the existing ACTIONS table (`create_Cluster`, `update_Cluster`, `delete_Cluster`, `update_ClusterAllocation`, `update_ClusterExecuted`, `update_ClusterBilling`, `upload_ClusterDocument`, `delete_ClusterDocument`).

## Inventory link (Borewell)
- Requisition / issue / return schemas accept `cluster_id`, `cluster_name`.
- `modules/inventory/cluster-link.ts` (create + update of all three):
  - non-Borewell `project_task_scope` → cluster fields dropped;
  - cluster found → name taken from the cluster, work order must match (else 400);
  - not found / table missing → kept as sent; with `CLUSTER_LINK_STRICT=true` → 400.
- Turn strict on once the frontend creates clusters through the API.

## Code layout
```
modules/clusters/
  lib/        config, http, auth, keys, money, schemas, work-order, tx, repo, allocations, cluster-record, documents
  functions/  clusters/{create,list-by-work-order,search,get,update,delete}
              allocations/{update,update-executed,work-order-summary}
              billing/{update,rollup}
              documents/{upload-url,confirm,list,download-url,delete,list-types}
__tests__/clusters.test.ts
```

## Next
1. Frontend `services/clusterApi.ts` + swap `clusterStore` from localStorage to the API (keep the same hook signatures).
2. One-off import of existing localStorage clusters (call `POST /clusters` per cluster).
3. Set `CLUSTER_LINK_STRICT=true` in inventory.
