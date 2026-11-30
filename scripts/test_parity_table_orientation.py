"""Nebraska shipped a parity table labelled by the reader's birth year but filled by
renewal-year parity, so even-year-born readers saw 2028 instead of 2027."""
import json
import re
import sys
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import generate  # noqa: E402

AS_OF = date(2026, 12, 1)


def _record(record_id):
    data = json.loads((ROOT / "data" / "cpa_deadlines.json").read_text(encoding="utf-8"))
    rows = data if isinstance(data, list) else next(v for v in data.values() if isinstance(v, list))
    return next(r for r in rows if r["id"] == record_id)


def _table_years():
    html = generate.render_parity_lookup_state("nebraska", _record("ne-individual"), AS_OF)
    rows = re.findall(r'<tr data-parity="(odd|even)"><td>\w+</td><td>[^<]*?(\d{4})</td>', html)
    return {parity: int(year) for parity, year in rows}


def test_nebraska_rows_are_keyed_by_birth_year_parity():
    assert _table_years() == {"even": 2027, "odd": 2028}


def test_nebraska_cohort_groups_agree_with_the_table():
    groups = {g["group"].split("-")[0].lower(): int(g["next_deadline"][:4])
              for g in _record("ne-individual")["cohort_groups"]}
    assert groups == _table_years()
