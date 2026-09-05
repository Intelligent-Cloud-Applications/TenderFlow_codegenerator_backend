"""
Parse August 31.08.2026 stock statements into dual-store verification JSON.

- Main Excel (ELE / OLIC / RWED) → Pabitra Store (BWP6YVH)
- TPWODL Excel → TPWODL Store (BWPZ3JV)

Each item includes current/updated qty for both stores.
"""
from __future__ import annotations

import json
import re
from pathlib import Path

import openpyxl

DOWNLOADS = Path(r"c:\Users\avish\Downloads")
OUT = Path(
    r"f:\Internship\Tenderflow\TenderFlow_codegenerator_backend\data\items_update"
    r"\2026-08-31-stock-update-verification.json"
)
REVIEW_OUT = Path(
    r"f:\Internship\Tenderflow\TenderFlow_codegenerator_backend\data\items_update"
    r"\2026-08-31-stock-update-review.json"
)

PABITRA_STORE = {
    "store_id": "BWP6YVH",
    "store_name": "Pabitra Store",
    "operation_location": "bwp1",
}
TPWODL_STORE = {
    "store_id": "BWPZ3JV",
    "store_name": "TPWODL Store",
    "operation_location": "bwp1",
}

SOURCES = [
    {
        "file": DOWNLOADS
        / "2026-27 AUGUST MONTH STORE STOCK STATMENT ON DATE -31.08.2026 xlsx.xlsx",
        "target_store": "pabitra",
        "sheets": {
            "ELE. STOCK": "ELECTRICAL",
            "OLIC R.L": "OLIC R.L",
            "OLIC B.W": "OLIC B.W",
            "STREET LIGHT & RWED STOCK": "RWED & STREET LIGHT",
        },
    },
    {
        "file": DOWNLOADS
        / "2026-27 AUGUST MONTH STORE STOCK STATMENT ON DATE -31.08.2026 xlsx  - Copy.xlsx",
        "target_store": "tpwodl",
        "sheets": {
            "TPWODL STOCKS 2026-27": "TPWODL",
        },
    },
]

SKIP_NAME_TOKENS = (
    "sign.",
    "pabitra",
    "bhawanipatna",
    "workshop",
    "stock statement",
    "total",
    "grand total",
)


def normalize_code(raw) -> str | None:
    if raw is None:
        return None
    text = str(raw).strip()
    if not text:
        return None
    if text.endswith(".0") and text[:-2].isdigit():
        text = text[:-2]
    if re.fullmatch(r"\d+", text):
        return text
    if re.fullmatch(r"[A-Za-z0-9_-]+", text) and any(ch.isdigit() for ch in text):
        return text.upper()
    return None


def to_number(raw, default=0.0) -> float:
    if raw is None or raw == "":
        return default
    if isinstance(raw, (int, float)):
        return float(raw)
    text = str(raw).strip().replace(",", "")
    try:
        return float(text)
    except ValueError:
        return default


def clean_qty(qty: float):
    if abs(qty - round(qty)) < 1e-9:
        return int(round(qty))
    return round(qty, 4)


def looks_like_header(cells) -> bool:
    joined = " ".join(str(c or "").strip().upper() for c in cells[:5])
    return "CODE" in joined and (
        "NAME" in joined or "MATERIAL" in joined or "DESCRIPTION" in joined
    )


def is_section_name(name: str) -> bool:
    lower = name.lower().strip()
    if not lower:
        return True
    if any(tok in lower for tok in SKIP_NAME_TOKENS):
        return True
    if lower.endswith(" items") or lower.endswith(" material") or lower.endswith(" materials"):
        return True
    return False


def empty_store_qty(store: dict) -> dict:
    return {
        "store_id": store["store_id"],
        "store_name": store["store_name"],
        "current_quantity": None,
        "updated_quantity": None,
        "delta": None,
        "in_excel": False,
    }


def parse_sheet(ws, category: str, source_file: str, sheet_name: str):
    items = []
    skipped = []
    header_seen = False
    current_section = category

    for row_idx, row in enumerate(ws.iter_rows(values_only=True), start=1):
        cells = list(row[:8]) + [None] * max(0, 8 - len(row[:8]))
        if not any(c is not None and str(c).strip() for c in cells):
            continue

        if not header_seen:
            if looks_like_header(cells):
                header_seen = True
            continue

        code = normalize_code(cells[0])
        sl = cells[1]
        name = "" if cells[2] is None else str(cells[2]).strip()
        unit = "" if cells[3] is None else str(cells[3]).strip()
        qty = to_number(cells[4])
        rate = to_number(cells[5])

        if code is None:
            section_name = name or ("" if sl is None else str(sl).strip())
            if section_name and not is_section_name(section_name):
                current_section = section_name
            else:
                skipped.append(
                    {
                        "source_file": source_file,
                        "sheet": sheet_name,
                        "row": row_idx,
                        "reason": "section_or_no_code",
                        "value": section_name or str(cells[:5]),
                    }
                )
            continue

        if not name or is_section_name(name):
            if name:
                current_section = name
            skipped.append(
                {
                    "source_file": source_file,
                    "sheet": sheet_name,
                    "row": row_idx,
                    "reason": "section_as_item",
                    "item_id": code,
                    "value": name,
                }
            )
            continue

        items.append(
            {
                "item_id": code,
                "item_code": code,
                "item_name": name,
                "unit": unit,
                "category": category,
                "sub_category": current_section or category,
                "sheet": sheet_name,
                "source_file": source_file,
                "source_row": row_idx,
                "unit_rate": rate,
                "updated_quantity": clean_qty(qty),
            }
        )

    return items, skipped


def main() -> None:
    by_id: dict[str, dict] = {}
    all_skipped: list[dict] = []
    source_files: list[str] = []
    raw_rows = 0

    for source in SOURCES:
        path: Path = source["file"]
        if not path.exists():
            raise FileNotFoundError(path)
        source_files.append(path.name)
        target = source["target_store"]
        wb = openpyxl.load_workbook(path, data_only=True, read_only=True)

        for sheet_name, category in source["sheets"].items():
            if sheet_name not in wb.sheetnames:
                raise RuntimeError(f"Missing sheet {sheet_name} in {path.name}")
            items, skipped = parse_sheet(wb[sheet_name], category, path.name, sheet_name)
            print(f"{path.name} / {sheet_name} -> {target}: items={len(items)} skipped={len(skipped)}")
            raw_rows += len(items)
            all_skipped.extend(skipped)

            for row in items:
                item_id = row["item_id"]
                existing = by_id.get(item_id)
                if not existing:
                    existing = {
                        "item_id": item_id,
                        "item_code": item_id,
                        "item_name": row["item_name"],
                        "unit": row["unit"],
                        "category": row["category"],
                        "sub_category": row["sub_category"],
                        "unit_rate": row["unit_rate"],
                        "db_match": None,
                        "sources": [],
                        "pabitra_store": empty_store_qty(PABITRA_STORE),
                        "tpwodl_store": empty_store_qty(TPWODL_STORE),
                    }
                    by_id[item_id] = existing

                store_key = "pabitra_store" if target == "pabitra" else "tpwodl_store"
                store_block = existing[store_key]
                store_block["updated_quantity"] = row["updated_quantity"]
                store_block["in_excel"] = True
                existing["sources"].append(
                    {
                        "store": target,
                        "sheet": row["sheet"],
                        "source_file": row["source_file"],
                        "source_row": row["source_row"],
                        "updated_quantity": row["updated_quantity"],
                    }
                )
                # Prefer category/name from first source; keep TPWODL category if only there
                if target == "tpwodl" and existing["category"] != "TPWODL" and not any(
                    s["store"] == "pabitra" for s in existing["sources"][:-1]
                ):
                    existing["category"] = row["category"]
                    existing["sub_category"] = row["sub_category"]

        wb.close()

    items = list(by_id.values())
    by_category: dict[str, int] = {}
    pabitra_count = 0
    tpwodl_count = 0
    for item in items:
        by_category[item["category"]] = by_category.get(item["category"], 0) + 1
        if item["pabitra_store"]["in_excel"]:
            pabitra_count += 1
        if item["tpwodl_store"]["in_excel"]:
            tpwodl_count += 1

    payload = {
        "statement_date": "2026-08-31",
        "purpose": "Dual-store stock update verification (Pabitra + TPWODL) — review before applying",
        "note": (
            "updated_quantity comes from Excel. current_quantity is filled from DynamoDB. "
            "Pabitra Store = BWP6YVH (main stock statement). TPWODL Store = BWPZ3JV (TPWODL sheet)."
        ),
        "stores": {
            "pabitra_store": PABITRA_STORE,
            "tpwodl_store": TPWODL_STORE,
        },
        "source_files": source_files,
        "counts": {
            "raw_rows": raw_rows,
            "unique_items": len(items),
            "pabitra_excel_rows": pabitra_count,
            "tpwodl_excel_rows": tpwodl_count,
            "skipped_rows": len(all_skipped),
            "by_category": by_category,
        },
        "items": items,
        "skipped": all_skipped,
    }

    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    print(f"\nWrote {OUT}")
    print(json.dumps(payload["counts"], indent=2))

    # Slim review without skipped/noise
    review_items = []
    for item in items:
        review_items.append(
            {
                "item_id": item["item_id"],
                "item_name": item["item_name"],
                "category": item["category"],
                "pabitra_store": {
                    "store_id": item["pabitra_store"]["store_id"],
                    "current_quantity": item["pabitra_store"]["current_quantity"],
                    "updated_quantity": item["pabitra_store"]["updated_quantity"],
                    "in_excel": item["pabitra_store"]["in_excel"],
                },
                "tpwodl_store": {
                    "store_id": item["tpwodl_store"]["store_id"],
                    "current_quantity": item["tpwodl_store"]["current_quantity"],
                    "updated_quantity": item["tpwodl_store"]["updated_quantity"],
                    "in_excel": item["tpwodl_store"]["in_excel"],
                },
            }
        )
    REVIEW_OUT.write_text(
        json.dumps(
            {
                "statement_date": "2026-08-31",
                "stores": payload["stores"],
                "summary": payload["counts"],
                "items": review_items,
            },
            indent=2,
        ),
        encoding="utf-8",
    )
    print(f"Wrote {REVIEW_OUT}")


if __name__ == "__main__":
    main()
