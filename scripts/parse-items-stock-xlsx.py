#!/usr/bin/env python3
"""
Parse Excel STOCK sheets into items JSON for beta migration.

Usage:
  python scripts/parse-items-stock-xlsx.py
  python scripts/parse-items-stock-xlsx.py --out data/items_update/parsed-items.json
"""
from __future__ import annotations

import argparse
import json
import re
from pathlib import Path

import openpyxl

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_DIR = ROOT / "data" / "items_update"

# Copied from Downloads STOCK workbooks; category = exact sheet family name.
SOURCES = [
    {"file": "ELE.xlsx", "category": "ELECTRICAL"},
    {"file": "OLIC_RL.xlsx", "category": "OLIC R.L"},
    {"file": "RWED.xlsx", "category": "RWED & STREET LIGHT"},
]

SKIP_SECTION_TOKENS = (
    "sign.",
    "pabitra",
    "bhawanipatna",
    "workshop",
    "stock statement",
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


def is_header_row(cells) -> bool:
    c0 = str(cells[0] or "").strip().upper()
    c2 = str(cells[2] or "").strip().upper()
    return "CODE" in c0 and ("NAME" in c2 or "MATERIAL" in c2)


def is_noise_section(name: str) -> bool:
    lower = name.lower()
    return any(tok in lower for tok in SKIP_SECTION_TOKENS)


def parse_stock_sheet(path: Path, category: str) -> tuple[list[dict], list[dict]]:
    wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
    if "STOCK" not in wb.sheetnames:
        wb.close()
        raise RuntimeError(f"No STOCK sheet in {path.name}")

    ws = wb["STOCK"]
    items: list[dict] = []
    skipped: list[dict] = []
    header_seen = False
    current_section = ""

    for row_idx, row in enumerate(ws.iter_rows(values_only=True), start=1):
        cells = list(row[:8]) + [None] * max(0, 8 - len(row[:8]))
        if not any(c is not None and str(c).strip() for c in cells):
            continue

        if not header_seen:
            if is_header_row(cells):
                header_seen = True
            continue

        code = normalize_code(cells[0])
        sl = cells[1]
        # Exact sheet text (trim only outer whitespace from Excel cells)
        name = "" if cells[2] is None else str(cells[2]).strip()
        unit = "" if cells[3] is None else str(cells[3]).strip()
        qty = to_number(cells[4])
        rate = to_number(cells[5])

        if code is None:
            # Section / category banner row — keep exact section title for sub_category
            section_name = name or ("" if sl is None else str(sl).strip())
            if section_name and not str(sl or "").replace(".", "").isdigit():
                if not is_noise_section(section_name):
                    current_section = section_name
                else:
                    skipped.append(
                        {
                            "file": path.name,
                            "row": row_idx,
                            "reason": "noise_section",
                            "value": section_name,
                        }
                    )
            else:
                skipped.append(
                    {
                        "file": path.name,
                        "row": row_idx,
                        "reason": "no_code",
                        "value": name or str(cells),
                    }
                )
            continue

        if not name:
            skipped.append(
                {
                    "file": path.name,
                    "row": row_idx,
                    "reason": "missing_name",
                    "code": code,
                }
            )
            continue

        items.append(
            {
                "source_file": path.name,
                "source_row": row_idx,
                "item_code": code,
                "item_name": name,
                "unit": unit,
                "qty": qty,
                "rate": rate,
                "category": category,
                "sub_category": current_section or category,
            }
        )

    wb.close()
    return items, skipped


def dedupe(items: list[dict]) -> tuple[list[dict], list[dict]]:
    seen: set[str] = set()
    unique: list[dict] = []
    dups: list[dict] = []
    for item in items:
        code = item["item_code"]
        if code in seen:
            dups.append(item)
            continue
        seen.add(code)
        unique.append(item)
    return unique, dups


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--dir",
        default=str(DEFAULT_DIR),
        help="Directory containing ELE.xlsx, OLIC_RL.xlsx, RWED.xlsx",
    )
    parser.add_argument(
        "--out",
        default=str(DEFAULT_DIR / "parsed-items.json"),
        help="Output JSON path",
    )
    args = parser.parse_args()

    data_dir = Path(args.dir)
    all_items: list[dict] = []
    all_skipped: list[dict] = []

    for source in SOURCES:
        path = data_dir / source["file"]
        if not path.exists():
            raise FileNotFoundError(f"Missing Excel file: {path}")
        items, skipped = parse_stock_sheet(path, source["category"])
        print(f"{source['file']}: parsed={len(items)} skipped={len(skipped)}")
        all_items.extend(items)
        all_skipped.extend(skipped)

    unique, dups = dedupe(all_items)
    payload = {
        "generated_from": [s["file"] for s in SOURCES],
        "counts": {
            "raw_rows": len(all_items),
            "unique_codes": len(unique),
            "duplicate_codes": len(dups),
            "skipped_rows": len(all_skipped),
        },
        "items": unique,
        "duplicates": dups,
        "skipped": all_skipped,
    }

    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    print(f"Wrote {out_path}")
    print(json.dumps(payload["counts"], indent=2))


if __name__ == "__main__":
    main()
