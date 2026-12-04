"""COPY-151: a citation link to a host that does not answer carries the archived copy beside it."""
from pathlib import Path

import generate as g

ROOT = Path(__file__).resolve().parent.parent


def test_every_unreachable_url_gets_its_archive_link():
    for url, (archive_url, _label) in g._UNREACHABLE_CITATION_ARCHIVES.items():
        html = g._add_archive_links(f'<p><a class="cite" href="{url}" title="t">x</a></p>')
        assert f'href="{archive_url}"' in html


def test_other_links_untouched():
    html = '<a href="https://example.com/">x</a>'
    assert g._add_archive_links(html) == html


def test_built_puerto_rico_page_has_archive_beside_each_official_link():
    page = (ROOT / "docs" / "puerto-rico" / "index.html").read_text(encoding="utf-8")
    for url, (archive_url, _label) in g._UNREACHABLE_CITATION_ARCHIVES.items():
        assert page.count(f'href="{url}"') == page.count(f'href="{archive_url}"') > 0
