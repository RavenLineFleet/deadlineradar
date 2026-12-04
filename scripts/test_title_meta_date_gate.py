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
    assert len(gate.check_no_past_date_in_title_meta(files, tmp_path, today=date(2027, 1, 1))) == 2


def test_same_day_and_future_and_body_dates_pass(tmp_path):
    files = _page(tmp_path, "<title>Due December 31, 2026</title>")
    assert gate.check_no_past_date_in_title_meta(files, tmp_path, today=date(2026, 12, 31)) == []


def test_field_that_says_its_date_is_past_passes(tmp_path):
    files = _page(tmp_path, '<title>December 31, 2026 CPA Deadlines (Past)</title>'
                            '<meta name="description" content="Deadlines on December 31, 2026. That date has passed.">')
    assert gate.check_no_past_date_in_title_meta(files, tmp_path, today=date(2027, 1, 1)) == []


def test_marker_covers_only_its_own_field(tmp_path):
    files = _page(tmp_path, '<title>December 31, 2026 CPA Deadlines (Past)</title>'
                            '<meta name="description" content="Due December 31, 2026.">')
    assert len(gate.check_no_past_date_in_title_meta(files, tmp_path, today=date(2027, 1, 1))) == 1


def test_abbreviated_month_is_checked(tmp_path):
    files = _page(tmp_path, "<title>Dec 31, 2026 CPA Deadlines</title>"
                            '<meta name="description" content="Open through Oct. 31, 2026.">')
    assert len(gate.check_no_past_date_in_title_meta(files, tmp_path, today=date(2027, 1, 1))) == 2


def test_blog_post_warns_without_blocking(tmp_path, capsys):
    (tmp_path / "blog").mkdir()
    files = _page(tmp_path / "blog", '<meta name="description" content="Report by January 31, 2027.">')
    assert gate.check_no_past_date_in_title_meta(files, tmp_path, today=date(2027, 2, 1)) == []
    assert "January 31, 2027" in capsys.readouterr().out


def test_blog_directory_above_docs_does_not_exempt(tmp_path):
    docs = tmp_path / "blog" / "docs"
    docs.mkdir(parents=True)
    files = _page(docs, "<title>Due June 30, 2026</title>")
    assert len(gate.check_no_past_date_in_title_meta(files, docs, today=date(2027, 1, 1))) == 1
