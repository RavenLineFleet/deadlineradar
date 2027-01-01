#!/usr/bin/env python3
"""CLK-1: generate.py rolls on the BOARD-local day (must agree with worker deadline.ts)."""
import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import generate as g  # noqa: E402

COMP = {"type": "fixed_calendar_recurring_no_anchor", "period_years": 1}
MIDNIGHTS = [
    ("maryland", "2027-01-01T05:00:00+00:00"),
    ("minnesota", "2027-01-01T06:00:00+00:00"),
    ("utah", "2027-01-01T07:00:00+00:00"),
    ("nevada", "2027-01-01T08:00:00+00:00"),
    ("hawaii", "2027-01-01T10:00:00+00:00"),
    ("guam", "2026-12-31T14:00:00+00:00"),
]


def _roll(slug, now):
    return g._roll_forward_recurring_deadline("2026-12-31", COMP, g.board_local_today(slug, now))


def test_minute_before_and_after_board_midnight():
    for slug, mid in MIDNIGHTS:
        m = datetime.fromisoformat(mid)
        assert _roll(slug, m - timedelta(minutes=1)) == "2026-12-31", slug
        assert _roll(slug, m + timedelta(minutes=1)) == "2027-12-31", slug


def test_repro_evening_mst_does_not_roll():
    assert _roll("utah", datetime(2027, 1, 1, 0, 30, tzinfo=timezone.utc)) == "2026-12-31"


def test_every_state_has_a_zone():
    root = Path(__file__).resolve().parent.parent
    zones = json.loads((root / "worker/src/board_timezones.json").read_text(encoding="utf-8"))["zones"]
    slugs = {r["state_slug"] for r in json.loads((root / "data/cpa_deadlines.json").read_text(encoding="utf-8"))["records"]}
    assert slugs <= set(zones)


def test_gate_and_generator_share_one_clock(monkeypatch):
    """Orch 01-01: gate + generator take "today" from ONE function. At 17:30 MST on 12-31
    (= 2027-01-01T00:30Z) every US board is still on 12-31; the gate must ask the same function."""
    import preship_gate as gate
    seen = []
    real = g.board_local_today
    monkeypatch.setattr(g, "board_local_today", lambda slug, now=None: (seen.append(slug), real(slug, datetime(2027, 1, 1, 0, 30, tzinfo=timezone.utc)))[1])
    data = Path(__file__).resolve().parent.parent / "data" / "cpa_deadlines.json"
    gate.check_deadline_currency(data)
    assert seen, "gate did not call generate.board_local_today"
    for slug in ("maryland", "minnesota", "utah", "nevada"):
        assert real(slug, datetime(2027, 1, 1, 0, 30, tzinfo=timezone.utc)).isoformat() == "2026-12-31"
