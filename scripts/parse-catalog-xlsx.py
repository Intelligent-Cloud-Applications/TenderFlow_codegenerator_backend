#!/usr/bin/env python3
"""Parse STOCK sheet into category/sub_category/item_code/item_name JSON."""
from __future__ import annotations

import argparse
import json
import re
from pathlib import Path

import openpyxl

SKIP = ("sign.", "pabitra", "bhawanipatna", "workshop", "stock statement", "m/s ")


def normalize_code(raw) -> str | None:
    if raw is None:
        return None
    text = str(raw).strip()
    if not text:
        return None
    if text.endswith(".0") and text[:-2].isdigit():
        text = text[:-2]
    return text if re.fullmatch(r"\d+", text) else None


def is_header_row(cells) -> bool:
    c0 = str(cells[0] or "").strip().upper()
    c2 = str(cells[2] or "").strip().upper()
    return "CODE" in c0 and ("NAME" in c2 or "MATERIAL" in c2)


def is_noise_section(name: str) -> bool:
    lower = name.lower().strip()
    return any(tok in lower for tok in SKIP)


def empty_unit(raw) -> bool:
    return raw is None or str(raw).strip() == ""


def normalize_count_unit(raw) -> str:
    return re.sub(r"[^A-Z]", "", str(raw or "").strip().upper())


def is_inline_section_row(name: str, unit, qty) -> bool:
    """Some workbooks encode sub-category banners as zero-qty coded rows."""
    label = name.strip()
    if not label:
        return False
    if not re.search(r"\b(ITEMS|MATERIAL)\s*$", label, re.IGNORECASE):
        return False
    if normalize_count_unit(unit) not in ("NO", "NOS", ""):
        return False
    try:
        return float(qty or 0) == 0
    except (TypeError, ValueError):
        return False


def parse_stock_sheet(path: Path, category: str) -> list[dict]:
    wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
    if "STOCK" not in wb.sheetnames:
        wb.close()
        raise RuntimeError(f"No STOCK sheet in {path.name}")

    ws = wb["STOCK"]
    items: list[dict] = []
    seen: set[str] = set()
    current_section = ""
    header_seen = False

    for row in ws.iter_rows(values_only=True):
        cells = list(row[:8]) + [None] * max(0, 8 - len(row[:8]))
        if not any(c is not None and str(c).strip() for c in cells):
            continue

        if not header_seen:
            if is_header_row(cells):
                header_seen = True
            continue

        code = normalize_code(cells[0])
        name = "" if cells[2] is None else str(cells[2]).strip()
        qty = cells[4]

        if code is None:
            if name and empty_unit(cells[3]) and not is_noise_section(name):
                current_section = name
            continue

        if is_inline_section_row(name, cells[3], qty):
            current_section = name
            continue

        if not name or code in seen:
            continue

        seen.add(code)
        items.append(
            {
                "category": category,
                "sub_category": current_section or category,
                "item_code": code,
                "item_name": name,
            }
        )

    wb.close()
    return items


def write_catalog(path: Path, category: str, out_path: Path) -> dict:
    items = parse_stock_sheet(path, category)
    sub_categories = sorted({item["sub_category"] for item in items})
    payload = {
        "source_file": path.name,
        "category": category,
        "count": len(items),
        "sub_categories": sub_categories,
        "items": items,
    }
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")
    return payload


def main() -> None:
    root = Path(__file__).resolve().parents[1]
    default_out = root / "data" / "items_update"

    parser = argparse.ArgumentParser()
    parser.add_argument("file", type=Path)
    parser.add_argument("--category", required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()

    payload = write_catalog(args.file, args.category, args.out)
    print(f"Wrote {args.out}")
    print(f"Items: {payload['count']}")
    for sub in payload["sub_categories"]:
        count = sum(1 for item in payload["items"] if item["sub_category"] == sub)
        print(f"  - {sub!r}: {count}")


if __name__ == "__main__":
    main()
