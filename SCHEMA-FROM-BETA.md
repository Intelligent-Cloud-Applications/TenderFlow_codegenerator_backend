# Schema system (from beta DynamoDB inventory)

This backend validates **write** payloads against Zod schemas derived from live **beta** table scans.

## 1. Collect field inventory from beta tables

Scans all `BETA_*` tables in `.env` (region `us-east-2`) and writes:

```
schema-samples/beta-table-inventory.json
```

Run:

```bash
npm run schema:collect
```

Each entity entry includes:
- `itemCount` — rows scanned (up to 500)
- `fields` — field name, type, presence %, sample value
- `sampleItem` — one real row for tests

## 2. Schema modules (APIs validate here)

| File | Purpose |
|------|---------|
| `modules/shared/field-schema.ts` | Alias map + `coalesceToSnakeCase()` (camelCase → snake_case) |
| `modules/shared/schemas/entities.ts` | **Zod write schemas** per table (`.strict()` — no duplicate camelCase keys) |
| `modules/shared/schemas/validate-write.ts` | `prepareCreateRecord()`, `prepareUpdateRecord()`, `validateWrite()` |

### Entity → schema mapping

| SchemaEntity | Beta table | PK | SK |
|--------------|------------|----|----|
| `work_orders` | `BETA_WORK_ORDERS_TABLE` | institutionId | work_order_number |
| `boq_items` | `BETA_BOQ_ITEMS_TABLE` | institutionId | boq_id |
| `purchase_orders` | `BETA_PURCHASE_ORDERS_TABLE` | institutionId | po_number |
| `vendors` | `BETA_VENDORS_TABLE` | institutionId | vendor_id |
| `items` | `BETA_ITEMS_TABLE` | institutionId | item_id |
| `items_group` | `BETA_ITEMS_GROUP_TABLE` | institutionId | group_id |
| `stocks` | `BETA_STOCKS_TABLE` | institutionId | stock_id |
| `actions` | `BETA_ACTIONS_TABLE` | institutionId | action_id |
| `stock_requisition` | `BETA_STOCK_REQUISITION_TABLE` | institutionId | requisition_id |
| `stock_issue` | `BETA_STOCK_ISSUE_TABLE` | institutionId | issue_id |
| `stock_return` | `BETA_STOCK_RETURN_TABLE` | institutionId | return_id |
| `stock_adjustment` | `BETA_STOCK_ADJUSTMENT_TABLE` | institutionId | adjustment_id |
| `reconciliation` | `BETA_RECONCILIATION_TABLE` | institutionId | reconciliation_id |
| `store_management` | `BETA_STORE_MANAGEMENT_TABLE` | institutionId | store_id |
| `profile` | `BETA_PROFILE_TABLE` | institution | cognitoId (legacy SK) |

## 3. How each API should validate

**Create handlers:**

```typescript
import { prepareCreateRecord, validationErrorResponse } from '../../../shared/schemas';

const prep = prepareCreateRecord('work_orders', { ...body, institutionId, work_order_number });
if (!prep.ok) return { ...validationErrorResponse(prep), headers: HEADERS };
await docClient.send(new PutCommand({ Item: prep.data }));
```

**Update handlers:**

```typescript
import { prepareUpdateRecord, validationErrorResponse, buildUpdateExpressionParts } from '../../../shared/schemas';
import { buildUpdateExpressionParts } from '../../../shared/field-schema';

const prep = prepareUpdateRecord('work_orders', JSON.parse(event.body));
if (!prep.ok) return { ...validationErrorResponse(prep), headers: HEADERS };
const { updateExpressions, expressionAttributeNames, expressionAttributeValues } =
  buildUpdateExpressionParts(prep.data);
```

Flow: **input → coalesce (snake_case) → Zod strict validate → DynamoDB write**

## 4. Jest tests

```bash
npm test
# or
npm run test:schema
```

Tests in `__tests__/schema-validation.test.ts`:
- Coalesce removes camelCase duplicates
- Strict schema rejects `deptName` on write
- Beta `sampleItem` rows validate after coalesce

## 5. Wired APIs (validation enabled)

| API | Entity |
|-----|--------|
| work-orders/create | work_orders |
| boqs/create | boq_items |
| purchase-orders/create | purchase_orders |
| items/create | items |
| requisitions/create | stock_requisition |

Other create/update handlers use `coalesceToSnakeCase` but should add `prepareCreateRecord` / `prepareUpdateRecord` the same way.

## 6. Rules

- **`institutionId`** stays camelCase (partition key convention).
- All other fields: **snake_case only** on write.
- Legacy clients may send camelCase; `coalesceToSnakeCase` maps before validation.
- `.strict()` schemas **reject** unknown / camelCase duplicate keys.

## 7. Refresh schemas after DB changes

1. `npm run schema:collect`
2. Update `modules/shared/schemas/entities.ts` if new fields appear in inventory
3. `npm run test:schema`
