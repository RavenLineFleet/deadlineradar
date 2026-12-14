"""PROSE-11: "By birth month" only where a birth month is enough to compute a date."""
import generate


def _rec(comp_type):
    return {"license_type": "individual", "renewal_pattern": "birth_month",
            "computation": {"type": comp_type}}


def test_birth_month_needing_registration_date_is_not_labelled_birth_month():
    r = _rec("unresolvable_needs_registration_date")
    assert generate.state_hint([r]).startswith("Varies")
    assert generate.state_hint([r, r]).startswith("Varies")


def test_computable_birth_month_keeps_label():
    assert generate.state_hint([_rec("birth_month_year_parity")]) == "By birth month"
