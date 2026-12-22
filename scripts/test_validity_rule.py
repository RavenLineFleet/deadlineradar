"""Validity rule: official written confirmation of a fixed period is not on the 30-day clock.
    python -m pytest scripts/test_validity_rule.py -q
"""
import os, sys, json
from datetime import date
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "reverify"))
from validity_rule import is_covered  # noqa: E402
import renewal_fee_staleness_check as rf  # noqa: E402
import runner  # noqa: E402
import watchdog_check as wd  # noqa: E402

T = date(2026, 12, 28)


def rec(**kw):
    r = {"id": "x", "state": "X", "fee_basis": "board_confirmed_correspondence", "basis_correspondence_date": "2026-09-09",
         "basis_valid_through": "2027-11-30", "last_light_check": "2026-12-21", "verified_date": "2026-11-27"}
    r.update(kw)
    return r


def test_covered_past_30_days():
    assert is_covered(rec(), T)
    assert is_covered(rec(verified_date="2026-11-01"), T)   # 57 days since verified_date, still covered


def test_not_covered_cases():
    assert not is_covered(rec(fee_basis="codified"), T)
    assert not is_covered(rec(last_light_check=None), T)
    assert not is_covered(rec(basis_valid_through=None), T)
    assert not is_covered(rec(basis_valid_through="2026-12-27"), T)          # period ended
    assert not is_covered(rec(last_light_check="2026-09-01"), T)             # 118 days old
    assert not is_covered(rec(last_light_check="2026-09-08"), T)             # before correspondence
    assert not is_covered(rec(last_light_check="2026-12-29"), T)             # future
    assert not is_covered(rec(last_light_check="garbage"), T)


def test_light_check_boundary():
    assert is_covered(rec(last_light_check="2026-09-29"), date(2026, 12, 28))      # 90d
    assert not is_covered(rec(last_light_check="2026-09-28"), date(2026, 12, 28))  # 91d
    assert not is_covered(rec(last_light_check="2026-10-08"), date(2026, 12, 28), 80)  # 81d vs warn 80


def test_runner_age_zero_then_real():
    assert runner._age_days(rec(), "renewal_fees", T) == 0
    assert runner._age_days(rec(last_light_check="2026-10-08"), "renewal_fees", T) == 31   # real verified age
    assert runner._age_days(rec(), "cpe_hours", T) == 31                                   # other datasets unaffected


def test_collect_stale_far_future_today(monkeypatch):
    class D(date):
        @classmethod
        def today(cls):
            return cls(2026, 12, 28)
    monkeypatch.setattr(rf, "date", D)
    fresh, stale, _, _ = rf.collect_stale([rec(), rec(id="y", fee_basis="codified")])
    assert [r["id"] for r, _ in fresh] == ["x"] and [r["id"] for r, _ in stale] == ["y"]


def test_live_colorado_record_is_covered_on_wall_day():
    d = json.load(open(os.path.join(HERE, "..", "data", "renewal_fees.json"), encoding="utf-8"))
    co = [r for r in d["records"] if r["id"] == "colorado-renewal-fee"][0]
    assert is_covered(co, date(2026, 12, 28)) and is_covered(co, date(2027, 3, 20))
    assert not is_covered(co, date(2027, 3, 22))   # 91 days after 12-21: light check lapsed


def test_stale114_strict_format_and_roundtrip():
    # py3.11+ fromisoformat accepts compact/week forms; ts regex does not. Both sides must reject them.
    assert not is_covered(rec(basis_valid_through="20271130"), T)
    assert not is_covered(rec(basis_valid_through="2027-W48-1"), T)
    assert not is_covered(rec(last_light_check="20261221"), T)
    # rolled date: ts Date.parse rolls 2026-11-31 forward; py rejects. Both sides now reject via round-trip.
    assert not is_covered(rec(basis_valid_through="2027-11-31"), T)
    assert is_covered(rec(basis_valid_through="2027-11-30"), T)


def test_stale114_period_ceiling_fails_closed():
    assert is_covered(rec(basis_valid_through="2029-09-08"), T)       # 1095 days after 2026-09-09
    assert not is_covered(rec(basis_valid_through="2029-09-11"), T)   # 1097 days
    assert not is_covered(rec(basis_valid_through="9999-12-31"), T)
