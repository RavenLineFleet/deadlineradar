"""2FA-8, SRC-349, SRC-350 regressions.

    python -m pytest scripts/test_2fa8_src349_src350.py -q
"""
import inspect
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import generate  # noqa: E402

CPE = generate.load_cpe_hours_by_slug()


def _card(slug):
    return generate._cpe_hours_reverse_link_html(slug, CPE)


def test_signin_keeps_the_2fa_redirect_url():
    src = inspect.getsource(generate)
    assert "onSuccess(true, null, resp.url)" in src
    assert 'url.indexOf("/firm-login/2fa/") !== -1 ? url' in src


def test_ethics_on_its_own_clock_is_stated():
    assert "(2 ethics hours every year)" in _card("virginia")
    assert "(4 ethics hours every 2 years)" in _card("texas")
    assert "(4 ethics hours every 3 years)" in _card("new-york")


def test_annual_floor_on_card_only_where_binding():
    for slug, rec in CPE.items():
        floor = generate._cpe_binding_annual_floor(rec)
        assert (f"{floor}-hour minimum in each 1-year" in _card(slug)) == bool(floor), slug
    assert "Board&#x27;s published minimum" in _card("new-hampshire") or "published minimum" in _card("new-hampshire")
