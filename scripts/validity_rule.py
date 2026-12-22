"""Validity rule for records backed by written confirmation from the official body that names a fixed period
(Devin 2026-12-21, Orchestrator 195556). Such a record is valid until that period ends unless a newer official
statement appears; it does NOT go stale at the 30-day verified_date bar. No verification date is faked:
verified_date stays the date of the last real hand read. What replaces the 30-day clock is a lighter one:
`last_light_check` (a re-check that the official site has published nothing newer), at most
LIGHT_CHECK_DAYS old, and `basis_valid_through` not yet passed.

Covered only when ALL hold: fee_basis == board_confirmed_correspondence, basis_correspondence_date and
basis_valid_through are valid ISO dates, today <= basis_valid_through, last_light_check is a valid ISO date on
or after the correspondence date, not in the future, and at most `light_max` days old. Anything else falls back
to the ordinary 30-day verified_date clock. Mirrored in worker/src/scheduler.ts (isValidityRuleCovered).
"""
from datetime import date

LIGHT_CHECK_DAYS = 90


def _d(v):
    try:
        return date.fromisoformat(v) if isinstance(v, str) else None
    except ValueError:
        return None


def is_covered(rec: dict, today: date, light_max: int = LIGHT_CHECK_DAYS) -> bool:
    if rec.get("fee_basis") != "board_confirmed_correspondence":
        return False
    corr, thru, light = _d(rec.get("basis_correspondence_date")), _d(rec.get("basis_valid_through")), _d(rec.get("last_light_check"))
    if not (corr and thru and light):
        return False
    return today <= thru and corr <= light <= today and (today - light).days <= light_max
