"""Validity rule for records backed by written confirmation from the official body that names a fixed period
(Devin 2026-12-21, Orchestrator 195556). Such a record is valid until that period ends unless a newer official
statement appears; it does NOT go stale at the 30-day verified_date bar. No verification date is faked:
verified_date stays the date of the last real hand read. What replaces the 30-day clock is a lighter one:
`last_light_check` (a re-check that the official site has published nothing newer), at most
LIGHT_CHECK_DAYS old, and `basis_valid_through` not yet passed.

Covered only when ALL hold: fee_basis == board_confirmed_correspondence, basis_correspondence_date and
basis_valid_through are valid ISO dates, today <= basis_valid_through, last_light_check is a valid ISO date on
or after the correspondence date, not in the future, and at most `light_max` days old. Anything else (including a basis_valid_through more than MAX_PERIOD_DAYS after the correspondence date) falls back
to the ordinary 30-day verified_date clock. Mirrored in worker/src/scheduler.ts (isValidityRuleCovered).
"""
import re
from datetime import date, timedelta

LIGHT_CHECK_DAYS = 90
# STALE-114 limb 2: a period longer than ~36 months past the correspondence date fails closed (a typo like
# 9999-12-31 must not exempt a record forever). Mirrored in worker/src/scheduler.ts (VALIDITY_RULE_MAX_PERIOD_DAYS).
MAX_PERIOD_DAYS = 1096
_ISO = re.compile(r"\d{4}-\d{2}-\d{2}")


def _d(v):
    # STALE-114 limb 1: strict YYYY-MM-DD only (py3.11+ fromisoformat also takes compact/week forms) and a
    # round-trip, so py and ts accept exactly the same strings.
    if not isinstance(v, str) or not _ISO.fullmatch(v):
        return None
    try:
        d = date.fromisoformat(v)
    except ValueError:
        return None
    return d if d.isoformat() == v else None


def is_covered(rec: dict, today: date, light_max: int = LIGHT_CHECK_DAYS) -> bool:
    if rec.get("fee_basis") != "board_confirmed_correspondence":
        return False
    corr, thru, light = _d(rec.get("basis_correspondence_date")), _d(rec.get("basis_valid_through")), _d(rec.get("last_light_check"))
    if not (corr and thru and light):
        return False
    if thru > corr + timedelta(days=MAX_PERIOD_DAYS):
        return False
    return today <= thru and corr <= light <= today and (today - light).days <= light_max
