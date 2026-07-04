"""Parse default BOQ Excel exports into scripts/data/default-boq-{slug}.json"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path

import openpyxl

ROOT = Path(__file__).resolve().parent
DATA_DIR = ROOT / "data"


def _cell_text(value: object) -> str:
    return str(value or "").strip().lower().replace(".", "")


def _safe_float(value: object) -> float | None:
    if value is None:
        return None
    if isinstance(value, (int, float)):
        return float(value)
    text = str(value).strip().replace(",", "")
    if not text:
        return None
    try:
        return float(text)
    except ValueError:
        return None


def _safe_int(value: object) -> int | None:
    num = _safe_float(value)
    if num is None:
        return None
    if abs(num - round(num)) < 1e-9:
        return int(round(num))
    return None


def normalize_work_order_type(raw: str) -> str:
    return re.sub(r"\s+", "", raw.strip().upper())


def file_slug(work_order_type: str) -> str:
    slug = normalize_work_order_type(work_order_type)
    slug = re.sub(r"[^\w\-+()]+", "-", slug)
    slug = re.sub(r"-{2,}", "-", slug).strip("-")
    return slug[:180] or "UNKNOWN"


def infer_type_from_filename(path: Path) -> str | None:
    stem = path.stem
    if stem.upper().endswith("_BOQ"):
        return normalize_work_order_type(stem[:-4])
    return None


def find_header_row(ws) -> int:
    for row_idx in range(1, 12):
        cells = [_cell_text(ws.cell(row=row_idx, column=c).value) for c in range(1, 8)]
        joined = " ".join(cells)
        if ("sl" in joined and "no" in joined and "description" in joined) or (
            cells[0] in {"no", "no."} and "description" in joined
        ):
            return row_idx
    return 3


def detect_layout(header_cells: list[str]) -> str:
    joined = " ".join(header_cells)
    if "mat" in joined and "code" in joined:
        return "tpwodl"
    if "description" in joined and "qty" in header_cells[2] and "unit" in header_cells[3]:
        return "rwss"
    return "standard"


def parse_title_work_order_type(ws) -> str | None:
    for row_idx in range(1, 4):
        title = ws.cell(row=row_idx, column=1).value
        if not isinstance(title, str):
            continue
        match = re.search(r"Work Order Type\s*-\s*(.+)", title, re.I)
        if match:
            return normalize_work_order_type(match.group(1))
    return None


def parse_workbook(xlsx_path: Path) -> dict:
    wb = openpyxl.load_workbook(xlsx_path, read_only=True, data_only=True)
    ws = wb.active

    work_order_type = parse_title_work_order_type(ws) or infer_type_from_filename(xlsx_path) or "RL"
    header_row = find_header_row(ws)
    header_cells = [_cell_text(ws.cell(row=header_row, column=c).value) for c in range(1, 8)]
    layout = detect_layout(header_cells)
    data_start_row = header_row + 1

    items: list[dict] = []
    for row in ws.iter_rows(min_row=data_start_row, values_only=True):
        sl_no = _safe_int(row[0])
        if sl_no is None or sl_no <= 0:
            continue

        if layout == "tpwodl":
            description = str(row[2] or "").strip()
            qty = _safe_float(row[3])
            unit = str(row[4] or "").strip()
            rate = _safe_float(row[5])
            raw_amount = row[6] if len(row) > 6 else None
        elif layout == "rwss":
            description = str(row[1] or "").strip()
            qty = _safe_float(row[2])
            unit = str(row[3] or "").strip()
            rate = _safe_float(row[4])
            raw_amount = row[5] if len(row) > 5 else None
        else:
            description = str(row[1] or "").strip()
            unit = str(row[2] or "").strip()
            qty = _safe_float(row[3])
            rate = _safe_float(row[4])
            raw_amount = row[5] if len(row) > 5 else None

        if not description:
            continue
        if qty is None or qty <= 0:
            continue
        if rate is None:
            rate = 0.0

        if isinstance(raw_amount, (int, float)):
            amount = round(float(raw_amount), 2)
        else:
            amount = round(qty * rate, 2)

        items.append(
            {
                "sl_no": sl_no,
                "description_of_items": description,
                "unit": unit,
                "qty": qty,
                "rate": rate,
                "amount": amount,
                "boq_type": "service",
            }
        )

    return {
        "work_order_type": work_order_type,
        "file_slug": file_slug(work_order_type),
        "institutionId": "PABITRA001",
        "items": items,
    }


def main() -> None:
    if len(sys.argv) > 1 and sys.argv[1] == "--all":
        downloads = Path.home() / "Downloads"
        patterns = [
            "RL.xlsx",
            "Borewell_BOQ.xlsx",
            "Kerandimal_BOQ.xlsx",
            "RWES.xlsx",
            "RWSS.xlsx",
            "TPWODL*.xlsx",
        ]
        paths: list[Path] = []
        for pattern in patterns:
            paths.extend(sorted(downloads.glob(pattern)))
        if not paths:
            raise SystemExit("No default BOQ Excel files found in Downloads")
        for xlsx_path in paths:
            payload = parse_workbook(xlsx_path)
            slug = payload["file_slug"]
            out_path = DATA_DIR / f"default-boq-{slug}.json"
            DATA_DIR.mkdir(parents=True, exist_ok=True)
            out_path.write_text(json.dumps(payload, indent=2), encoding="utf-8")
            print(f"Wrote {len(payload['items'])} items ({payload['work_order_type']}) -> {out_path.name}")
        return

    default_xlsx = Path.home() / "Downloads" / "RL.xlsx"
    xlsx_path = Path(sys.argv[1]) if len(sys.argv) > 1 else default_xlsx
    if not xlsx_path.exists():
        raise SystemExit(f"Excel file not found: {xlsx_path}")

    payload = parse_workbook(xlsx_path)
    slug = payload["file_slug"]
    out_path = DATA_DIR / f"default-boq-{slug}.json"
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    print(f"Wrote {len(payload['items'])} items ({payload['work_order_type']}) -> {out_path}")


if __name__ == "__main__":
    main()
