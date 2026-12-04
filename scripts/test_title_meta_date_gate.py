"""SRC-333: no past calendar date in <title>/meta description.

    python -m pytest scripts/test_title_meta_date_gate.py -q
"""
import os
import sys
from datetime import date

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import preship_gate as gate  # noqa: E402


def _page(tmp_path, head):
    p = tmp_path / "index.html"
    p.write_text(f"<html><head>{head}</head><body>January 1, 2000</body></html>", encoding="utf-8")
    return [p]


def test_past_date_in_title_and_meta_errors(tmp_path):
    files = _page(tmp_path, '<title>Due December 31, 2026</title>'
                            '<meta name="description" content="Expire December 31, 2026.">')
    assert len(gate.check_no_past_date_in_title_meta(files, today=date(2027, 1, 1))) == 2


def test_same_day_and_future_and_body_dates_pass(tmp_path):
    files = _page(tmp_path, "<title>Due December 31, 2026</title>")
    assert gate.check_no_past_date_in_title_meta(files, today=date(2026, 12, 31)) == []
