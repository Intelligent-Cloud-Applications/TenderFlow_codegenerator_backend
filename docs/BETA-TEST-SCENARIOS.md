# Beta environment — end-to-end test scenarios

Institution: **PABITRA001** (default)  
Warehouse locations: **bwp1** (Bhawanipatna), **bhu1** (Bhubaneswar)

After `npm run beta:seed:confirm`, data exists for **two departments**:

| Department | Warehouse | Divisions | Primary division (all 7 statuses) |
|------------|-----------|-----------|-----------------------------------|
| **Rural Electrification** | `bwp1` | `RE-DIV-1`, `RE-DIV-2`, `RE-DIV-3` | `RE-DIV-1` → `SEED/RE/D1/WO-VERIFIED` |
| **Urban Infrastructure** | `bhu1` | `UI-DIV-1`, `UI-DIV-2`, `UI-DIV-3` | `UI-DIV-1` → `SEED/UI/D1/WO-VERIFIED` |

### Per division layout

| Division | Work orders | Inventory chain |
|----------|-------------|-----------------|
| **DIV-1** | All 7 statuses (draft → completed) | Full: PO, req, challan, return, adjustment |
| **DIV-2** | verified, inProgress, completed | Partial: 1 PO, 1 req, 1 challan |
| **DIV-3** | draft, pending, boqPending, notStarted | BOQ on boqPending WO only |

Work order number pattern: `SEED/{RE|UI}/{D1|D2|D3}/WO-{STATUS}`  
Entity ID pattern: `SEED-{RE|UI}-{D1|D2|D3}-PO-PENDING`, etc.

### Work orders in RE-DIV-1 (example — all status cards should show counts)

| Status | ID |
|--------|-----|
| draft | `SEED/RE/D1/WO-DRAFT` |
| pending | `SEED/RE/D1/WO-PENDING` |
| boqPending | `SEED/RE/D1/WO-BOQ-PENDING` |
| verified | `SEED/RE/D1/WO-VERIFIED` |
| inProgress | `SEED/RE/D1/WO-IN-PROGRESS` |
| notStarted | `SEED/RE/D1/WO-NOT-STARTED` |
| completed | `SEED/RE/D1/WO-COMPLETED` |

### Full chain IDs (RE-DIV-1 / UI-DIV-1 only)

| Entity | Rural (`SEED-RE-D1-*`) | Urban (`SEED-UI-D1-*`) |
|--------|------------------------|------------------------|
| PO pending | `SEED-RE-D1-PO-PENDING` | `SEED-UI-D1-PO-PENDING` |
| Requisition verified | `SEED-RE-D1-REQ-VERIFIED` | `SEED-UI-D1-REQ-VERIFIED` |
| Challan issued | `SEED-RE-D1-CHL-ISSUED` | `SEED-UI-D1-CHL-ISSUED` |
| Return done | `SEED-RE-D1-RET-DONE` | `SEED-UI-D1-RET-DONE` |

---

## 0. Data reset (run once before testing)

```bash
cd TenderFlow_codegenerator_backend
npm run beta:collect              # backup + duplicate-field report
npm run beta:purge:confirm          # clear transactional data (keeps items)
npm run beta:seed:confirm           # insert multi-scenario seed data
# or all-in-one:
npm run beta:reset:confirm
```

Verify no duplicate fields in new rows:

```bash
npm run beta:collect
# Check summary-latest.json — duplicateFields should be empty for seeded entities
```

---

## 1. Work planning

### TC-WO-01 — List work orders (Rural Electrification)
- **Route:** Work Planning → select **Rural Electrification** → division **RE-DIV-1**
- **Warehouse:** **bwp1**
- **Expected:** 7 WOs (`SEED/RE/WO-*`), all status filter cards populated

### TC-WO-01b — List work orders (Urban Infrastructure)
- **Route:** Work Planning → select **Urban Infrastructure** → division **UI-DIV-1**
- **Warehouse:** **bhu1**
- **Expected:** 7 WOs (`SEED/UI/WO-*`), separate from Rural data

### TC-WO-02 — View work order detail
- **Steps:** Open `SEED/RE/WO-VERIFIED` or `SEED/UI/WO-VERIFIED`
- **Expected:** Contractor, block, tender values display; BOQ tab shows 3 supply lines linked to real inventory items

### TC-WO-03 — Create draft work order (write path)
- **Steps:** Create new WO with unique number `SEED/WO-NEW-001`
- **Expected:** Saves successfully; DynamoDB row has **snake_case only** (no `woNumber` + `work_order_number` pair)
- **Verify:** `npm run beta:collect` → work_orders duplicateFields empty for new row

### TC-WO-04 — Verify work order
- **Steps:** Create draft WO → submit for verification → approve as verifier role
- **Expected:** Status moves draft → pending → verified; action log entry created

### TC-WO-05 — Division sheet link
- **Steps:** Set division sheet URL for department/division from seed WO
- **Expected:** Link persists as `sheet_link` only

---

## 2. BOQ

### TC-BOQ-01 — View BOQ on verified WO
- **Steps:** Open `SEED/WO-001` → BOQ section
- **Expected:** 3 lines with `item_id`, quantity 100, rates from master items

### TC-BOQ-02 — Add BOQ line via UI
- **Steps:** Add item from inventory combobox, save
- **Expected:** New `boq_id` row; payload sends snake_case (`item_id`, `boq_type`, `quantity`)

### TC-BOQ-03 — Edit BOQ quantity
- **Steps:** Change qty on line 1, save
- **Expected:** `quantity` updated; no duplicate `qty` field in DB

### TC-BOQ-04 — Group BOQ row
- **Steps:** Add group-type BOQ row using `SEED-GRP-001`
- **Expected:** `group_id` + `group_item_details` populated; no `groupId` duplicate

---

## 3. Purchase orders

### TC-PO-01 — List POs
- **Expected:** `SEED-PO-001` status **pending**, linked to `SEED/WO-001`

### TC-PO-02 — PO stats cards
- **Steps:** Open PO list, click filter cards (Draft, Pending, etc.)
- **Expected:** Stats cards stay fixed; table filters correctly

### TC-PO-03 — Create PO from BOQ need
- **Steps:** Create PO from work order BOQ shortage
- **Expected:** `po_number`, `work_order_number`, `vendor_name` snake_case in DB

### TC-PO-04 — Approve PO
- **Steps:** Approve `SEED-PO-001` as authorized user
- **Expected:** Status → approved; `approved_by` / `approved_at` set

---

## 4. Vendors

### TC-VEN-01 — List vendors
- **Expected:** `Seed Electricals Pvt Ltd` (`SEED-VENDOR-001`)

### TC-VEN-02 — Create vendor
- **Expected:** Single `vendor_id`, `vendor_name`; no camelCase duplicates

### TC-VEN-03 — Update / delete vendor
- **Steps:** Edit GST number; delete test vendor
- **Expected:** CRUD works; delete removes row

---

## 5. Inventory — master data (items preserved)

### TC-INV-01 — Item list
- **Expected:** All existing master items still present (500+ rows not purged)

### TC-INV-02 — Item detail / stock by store
- **Steps:** Open item used in seed (from seed console output)
- **Expected:** `item_qty`, `location` map, store-wise qty visible

### TC-INV-03 — Add stock (inward)
- **Steps:** Add stock via Add Stock page
- **Expected:** Action log uses `action_by`, `adj_flow`, `item_id` in payload

### TC-INV-04 — Item groups
- **Expected:** `SEED Street Light Kit` group visible

---

## 6. Stores

### TC-STR-01 — Store list
- **Expected:** BWP20LU, BWPOTHH, BHU1ZR4 for bwp1/bhu1

### TC-STR-02 — Create store
- **Expected:** `store_id`, `store_name` only

---

## 7. Stock requisition

### TC-REQ-01 — List requisitions
- **Expected:** `SEED-REQ-001` status **verified**

### TC-REQ-02 — Create requisition from WO
- **Steps:** New requisition linked to `SEED/WO-001`, pick BOQ items
- **Expected:** `requisition_id`, `linked_work_order`, materials with `item_id`

### TC-REQ-03 — Requisition verification
- **Steps:** Submit draft req → verify as supervisor
- **Expected:** Status verified; no `requisitionId` duplicate in DB

### TC-REQ-04 — Draft requisition
- **Steps:** Save as draft, reload page
- **Expected:** Draft restores; `is_draft` / status Draft

---

## 8. Issue challan

### TC-ISS-01 — List challans
- **Expected:** `SEED-CHL-001` status **Issued**, linked req `SEED-REQ-001`

### TC-ISS-02 — Create issue from requisition
- **Steps:** Issue against verified requisition
- **Expected:** `issue_id`, `challan_id`, `store_id`, `qty_issued` in materials

### TC-ISS-03 — Draft challan
- **Steps:** Save draft, edit, finalize issue
- **Expected:** `is_draft: true` on draft; stock not deducted until issued

### TC-ISS-04 — Stock deduction
- **Steps:** After issue, check item passbook / qty
- **Expected:** Issued qty reflected in item movement

---

## 9. Stock return / reconciliation

### TC-RET-01 — List returns
- **Expected:** `SEED-RET-001` status **Returned**

### TC-RET-02 — Create return from issued challan
- **Steps:** Return 2 qty from `SEED-CHL-001`
- **Expected:** `return_id`, `returned_from`, materials `qty_returned`

### TC-REC-01 — Reconciliation flow
- **Steps:** Stock Reconciliation → create return
- **Expected:** Return API + action log; snake_case payload

---

## 10. Stock adjustment

### TC-ADJ-01 — Draft adjustment list
- **Expected:** `SEED-ADJ-DRAFT-001` visible in drafts

### TC-ADJ-02 — Complete adjustment out/in
- **Steps:** Adjustment out 5 qty with reason
- **Expected:** `adjusted_qty`, `store_id`; no `storeId` duplicate

### TC-ADJ-03 — Purchase entry
- **Expected:** `SEED-ADJ-001` entry_type **purchase**, invoice fields populated

### TC-ADJ-04 — Draft save/resume
- **Steps:** Start adjustment draft, leave, resume from list
- **Expected:** Items restored from `items` array

---

## 11. Actions / audit

### TC-ACT-01 — Action list filter
- **Steps:** Filter by month / type
- **Expected:** Seed actions visible; `action_by`, `action_type` display

### TC-ACT-02 — Item passbook
- **Steps:** Open passbook for seeded item
- **Expected:** Issue, return, adjustment entries with correct qty direction

### TC-ACT-03 — Closing stock
- **Steps:** Run closing stock report for warehouse
- **Expected:** Totals match item qty for store

---

## 12. Profile / auth (profile table not purged by default)

### TC-AUTH-01 — Login
- **Expected:** Existing Cognito users still work (profile preserved)

### TC-AUTH-02 — Role-based access
- **Steps:** Login as admin vs supervisor
- **Expected:** Verify buttons enabled/disabled per role

---

## 13. Schema / regression

### TC-SCH-01 — Backend schema tests
```bash
npm run test:schema
```

### TC-SCH-02 — No duplicate fields after UI writes
- **Steps:** Run TC-WO-03, TC-BOQ-02, TC-ISS-02, TC-ADJ-02
- **Then:** `npm run beta:collect`
- **Expected:** `duplicateFields: []` for newly written rows

### TC-SCH-03 — Frontend write normalization
- **Steps:** Monitor network tab on create WO
- **Expected:** Request body snake_case only (`department_name`, not `deptName`)

---

## 14. Cross-module happy path (full flow)

**Single end-to-end scenario:**

1. Create draft WO `E2E/WO-001`
2. Add 2 BOQ lines from inventory
3. Verify WO
4. Create & verify requisition for 10 qty
5. Issue challan for 10 qty → confirm stock down
6. Return 2 qty → confirm stock up
7. Adjustment out 1 qty (damage)
8. Create PO for remaining BOQ need
9. Approve PO
10. Check item passbook shows all 5 event types

**Pass criteria:** All steps succeed; no API 400 validation errors; no duplicate camelCase+snake_case in DynamoDB for new records.

---

## Troubleshooting

| Issue | Check |
|-------|--------|
| Empty WO list | Warehouse filter — select **bwp1** |
| Items not in BOQ combobox | Items table preserved; confirm institution PABITRA001 |
| 403 on API | Cognito token / institution mismatch |
| Duplicate fields reappear | Frontend not deployed; old bundle still dual-sending |
| Login broken after purge | Profile was purged — restore from `schema-samples/beta-data-dump/profile.json` |
