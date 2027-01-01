#!/usr/bin/env python3
"""Pre-ship gate for DeadlineRadar.

Run before every commit that touches docs/ or the data files. Exits non-zero
(and prints every violation) if anything on the checklist fails. This is a
structural backstop, not a substitute for judgment -- it catches the
mechanical classes of defect (leaked research language, broken rendering,
data/manifest drift, missing legal copy), not wording quality.

Usage: python scripts/preship_gate.py [repo_root]
"""
import hashlib
import html
import json
import os
import re
import shutil
import subprocess
import sys
import urllib.error
import urllib.request
import urllib.parse
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import NamedTuple

MONTH_NAMES = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December",
]


def fmt_date(iso: str) -> str:
    y, m, d = (int(x) for x in iso.split("-"))
    return f"{MONTH_NAMES[m - 1]} {d}, {y}"


# --- Section A: copy hygiene -------------------------------------------------
# Deliberately excludes plain honest-uncertainty phrasing ("could not confirm
# this date against two independent authoritative sources") -- the orchestrator
# affirmed that specific construction as acceptable user copy (2026-07-05).
# This list only matches mechanics/process/self-instruction language that has
# no legitimate reason to appear in rendered site copy.
LEAK_PATTERNS = [
    r"\bHTTP\s*\d{3}\b",
    r"\b(?:403|404|429|500|502|503)\s+(?:Forbidden|Not Found|Bad Gateway|Service Unavailable|Too Many Requests)\b",
    r"\bbot[- ]block(?:ed)?\b",
    r"\bverifier\b",
    r"\badversarial\b",
    r"\bin this (?:pass|run)\b",
    r"\bour verification\b",
    r"\bre-?verified\b",
    r"\bdo not (?:compute|display|publish)\b",
    r"\borchestrator-recommended\b",
    r"\ban earlier draft\b",
    # Case-sensitive on purpose (ES-1, 2026-10-02): the group's own IGNORECASE
    # flag would otherwise match the common Spanish word "todo" ("all/every")
    # on every page with real Spanish prose -- found when the first reviewed
    # ES batch landed and lit up 6 false positives across 5 pages.
    r"(?-i:\bTODO\b)",
    r"\{\{.*?\}\}",
    r"\bundefined\b",
    r"\bNaN\b",
    r"\[object Object\]",
    r"\blorem ipsum\b",
    r"\bWAF\b",
    r"\bcuration mirror\b",
    r"\bWebFetch\b",
    r"\bcurl\b",
    r"\bmust say\b",
    r"\bgenerated page\b",
    r"\bthis dataset\b",
    r"\border(?:s)? the record\b",
    r"\bby the orchestrator\b",
    r"\borchestrator review\b",
    # Tooling/research-process jargon leaking into public copy (e.g. "403'd
    # this tool's direct fetch", "gap/BYOD record in the ... dataset") --
    # caught on live CPE-hours pages 2026-07-16, same spirit as the
    # internal-tool-name check above but broader.
    r"\bthis tool\b",
    r"\bBYOD\b",
    r"\bautomated fetch\b",
    r"\bsame known tooling\b",
    r"\bbot-detection\b",
    r"\bpdftotext\b",
    r"\bsummarizer\b",
    r"\bbrowser identification string\b",
    # Real owner name -- found leaked into a shipped CSS comment on every live
    # page (2026-07-25, caught by a manual sanitization sweep this check
    # didn't cover; fixed in generate.py, added here so this exact class of
    # leak can't ship unnoticed again).
    r"\bDevin\b",
    # AuditLab COPY-1 (LOW, 2026-08-13): "A real correctness catch during
    # research... fetched that section directly" shipped in a live CPE
    # record's public notes field -- a researcher narrating their OWN
    # workflow to a colleague, not the site addressing a reader. None of
    # the existing patterns matched (not "curl", "WebFetch", or
    # "re-verified"), which is the actual gap: this is a denylist, so it
    # stops phrasings someone already thought of and lets the next
    # paraphrase through. These few additions close the one instance
    # found; a denylist can't be made complete this way, only less
    # incomplete -- see COPY-1's own note that a real fix for the class
    # would need a different check shape (allowlist for free-prose
    # fields), which is a bigger, separate judgment call.
    r"\bcorrectness catch\b",
    r"\bduring research\b",
    r"\bfetched\b.{0,30}?\bdirectly\b",
    # Orchestrator (2026-09-03, live copy caught by Devin on the Colorado
    # renewal-fee page): "403/interactive-only" -- a bare HTTP-status-code
    # digraph slammed against a tooling-access word, the shape a
    # data_gap_note leaks when a fetch failed but a human/browser check
    # didn't. The line above already catches a status code followed by its
    # named HTTP reason phrase ("403 Forbidden"); this catches the other
    # shape research notes actually use. Scoped to number+slash+word (not a
    # bare \b[45]\d{2}\b) so it can't false-positive on a dollar figure like
    # a $500 reinstatement fee.
    r"\b\d{3}/(?:interactive|js|script|spa|api|fetch)[a-z-]*\b",
]
LEAK_RE = re.compile("|".join(LEAK_PATTERNS), re.IGNORECASE)

EMPTY_TAG_RE = re.compile(r"<(em|p|li|strong|span|h[1-6])>\s*</\1>", re.IGNORECASE)

# PROC-4 (AuditLab, 2026-10-22): b58ab9aac committed 259 docs/ pages with raw
# unresolved merge-conflict markers (caught by a human/agent minutes later,
# not by any gate). Anchored at line-start so a page's own prose discussing
# git conflicts in passing can't false-positive.
MERGE_CONFLICT_MARKER_RE = re.compile(r"^(<{7,}|={7,}|>{7,})", re.MULTILINE)

DISCLAIMER_PHRASE = "affiliated with"
# ES-1 (2026-10-02): once footer.disclaimer_bold/_rest are reviewed=True, an
# /es/ page renders the Spanish disclaimer instead of falling back to
# English, so the English-only phrase above stops matching real, compliant
# pages. Checked case-insensitively since the accented capital varies.
DISCLAIMER_PHRASE_ES = "no está afiliado"
REQUIRED_ADDRESS = "18121 E Hampden Ave, Unit C #1324, Aurora, CO 80013"

# AuditLab GATE-2 (2026-08-05, LOW): check_stylesheet_integrity's three
# assertions (leaked '#', balanced braces, balanced comments) all pass
# VACUOUSLY on a truncated or completely emptied stylesheet -- with nothing
# there, nothing is unbalanced and nothing leaks. Same "passes BECAUSE the
# thing under test is missing" failure mode that function's own docstring
# names as the worst kind of check. This floor is a cheap belt for that
# specific blind spot; it is a raw '{' count (same signal the brace-balance
# assertion above it already computes), not a claim about the exact rule
# count -- current shipped baseline is ~580. If PAGE_CSS ever legitimately
# shrinks a lot, lower this deliberately; do not raise it to silence a
# real drop.
MIN_SHIPPED_CSS_RULE_BLOCKS = 400
FORBIDDEN_ADDRESS_HINTS = []  # populated by caller if a real home/work address is known


# FOUNDER-1 (2026-10-21): the \bDevin\b pattern above was added to catch an ACCIDENTAL
# leak of the real owner's name (a stray CSS comment, 2026-07-25). The founder /about/
# page (generate.py:9721 build_about_page, shipped cd9ebdff0/422bbbfea, AuditLab-approved)
# is the one INTENTIONAL, business-decided disclosure of "Devin Hall, founder of
# Deadline-Radar" -- that's the page's whole content, not a leak, and without this
# exemption every push (and the nightly reverify job) hard-fails on an approved,
# already-live page. Scoped to exactly this one path and exactly the devin/Devin match
# so an accidental leak anywhere else on the site -- or any OTHER leak pattern on this
# same page -- still hard-fails same as before.
#
# AuditLab (2026-10-22, FOUNDER-1 residual LOW): f.parts[-2:] matched ANY "about/
# index.html" under docs/, not just docs/about/index.html -- so docs/es/about/
# index.html (LOW-9's planned page) or docs/blog/about/index.html would have
# silently inherited this exemption too. Bound to the docs-relative path instead.
_FOUNDER_PAGE_PATH = ("docs", "about", "index.html")

# SOCIAL-1 (2026-11-23, Orch directive, Devin: "All four, plain links."): the
# footer's Follow column links Devin's personal LinkedIn profile on every page --
# a second intentional, owner-decided disclosure. Exempt ONLY the 'devin' match
# that falls inside this exact href attribute value; a stray "Devin" anywhere
# else on any page, or a different LinkedIn slug, still hard-fails. If the href
# changes (company page), update generate.py _FOOTER_SOCIAL_LINKS and drop this.
_FOOTER_LINKEDIN_HREF = 'href="https://www.linkedin.com/in/devin-hall-64252a423/"'

# About r2 (2026-12-07, AuditLab PASS 20261208T044658Z): the founder page's "No
# guessing" bullet says "we do not publish it as confirmed" -- customer-facing policy,
# not a leaked internal instruction. Exempt ONLY this exact phrase on ONLY that page;
# any other "do not publish" anywhere still hard-fails.
_FOUNDER_PAGE_ALLOWED_PHRASE = "we do not publish it as confirmed"


def check_copy_hygiene(html_files: list[Path]) -> list[str]:
    errors = []
    for f in html_files:
        text = f.read_text(encoding="utf-8")
        is_founder_page = f.parts[-3:] == _FOUNDER_PAGE_PATH
        linkedin_spans = [
            (i, i + len(_FOOTER_LINKEDIN_HREF))
            for i in (mm.start() for mm in re.finditer(re.escape(_FOOTER_LINKEDIN_HREF), text))
        ]
        for m in LEAK_RE.finditer(text):
            if is_founder_page and m.group(0).lower() == "devin":
                continue
            if is_founder_page and m.group(0).lower() == "do not publish" and                     text[m.start() - 3: m.start() - 3 + len(_FOUNDER_PAGE_ALLOWED_PHRASE)] == _FOUNDER_PAGE_ALLOWED_PHRASE:
                continue
            if m.group(0).lower() == "devin" and any(a <= m.start() and m.end() <= b for a, b in linkedin_spans):
                continue
            line_no = text.count("\n", 0, m.start()) + 1
            snippet = text[max(0, m.start() - 40): m.end() + 40].replace("\n", " ")
            errors.append(f"[A][{f}:{line_no}] leaked pattern '{m.group(0)}' -- ...{snippet}...")
    return errors


def check_rendering_integrity(html_files: list[Path]) -> list[str]:
    errors = []
    for f in html_files:
        text = f.read_text(encoding="utf-8")
        for m in EMPTY_TAG_RE.finditer(text):
            line_no = text.count("\n", 0, m.start()) + 1
            errors.append(f"[B][{f}:{line_no}] empty tag: {m.group(0)}")
        for m in MERGE_CONFLICT_MARKER_RE.finditer(text):
            line_no = text.count("\n", 0, m.start()) + 1
            errors.append(f"[B][{f}:{line_no}] unresolved merge-conflict marker: {m.group(0)}")
    return errors


# ---------------------------------------------------------------------------
# Shape-based leak detection (orchestrator Fable-window directive,
# 2026-08-14): COPY-1 through COPY-4 each sailed past LEAK_PATTERNS above,
# and each fix appended a few more literal phrases -- four consecutive
# demonstrations that a denylist stops only the phrasings someone already
# thought of. These two detectors match the SHAPE of the leak class instead
# of its vocabulary, using the exact signatures every COPY-x instance
# shared:
#   1. a raw snake_case identifier in rendered prose (COPY-2's `confidence:
#      single_source`, COPY-3's `penalty_cpe_hours`, `reinstatement_fee_usd`,
#      ...) -- no legitimate reader-facing sentence on this site contains a
#      snake_case token;
#   2. a "(YYYY-MM-DD: ..." dated maintenance parenthetical (COPY-4's two
#      Nevada instances) -- record-keeping changelog syntax, not prose.
#
# Extraction recipe (AuditLab's validated order, from their COPY-3 residual
# report): strip HTML comments FIRST (so a commented-out block can't hide a
# token from the tag-stripper), then scripts/styles wholesale (they are
# legitimately full of snake_case), then tags (attribute values go with
# them), then entity-unescape, then URLs (path segments legitimately contain
# underscores). What remains is what a human actually reads.
#
# GATE-5 hardening (AuditLab, 2026-08-20, orchestrator-approved 19:12 MDT):
# "attribute values go with them" was wrong for the handful of attributes a
# browser actually RENDERS to the user -- title (hover tooltip), alt (image
# fallback/screen reader), aria-label (screen reader), placeholder (empty
# input text). A `data_gap_note` written for a future maintainer landed
# verbatim in a `title=` tooltip on 4 live pages (citation_url, source_url,
# cpa_deadlines, fee_notes -- schema field names, customer-visible) and no
# detector saw it, because the old recipe discarded ALL attribute values
# before scanning. `class`/`id`/`data-*` correctly stay discarded -- they are
# legitimately snake_case and a browser never shows them to a user. So this
# extracts only the 4 user-visible attributes' values and folds them into the
# scanned prose before the wholesale tag-strip removes them from the tag.
# ---------------------------------------------------------------------------

_PROSE_VISIBLE_ATTR_RE = re.compile(
    r'\b(?:title|alt|aria-label|placeholder)\s*=\s*(?:"([^"]*)"|\'([^\']*)\')',
    re.IGNORECASE,
)

_PROSE_SNAKE_CASE_RE = re.compile(r"\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b")
# GATE-1 (AuditLab, 2026-08-14): the original `\(20\d\d-\d\d-\d\d:` required a
# literal "(" and missed docs/michigan's live parenthesis-free changelog
# ("...2026-07-30: Michigan's official sources could not be reached..."). The
# actual tell is an ISO date immediately followed by a colon introducing a
# note -- with or without a wrapping paren. `(?<!\d)` keeps it from firing
# mid-longer-number. Legit reader copy uses spelled-out dates ("August 10,
# 2026"), never `YYYY-MM-DD:`, so this shape is unambiguous.
_PROSE_DATED_PAREN_RE = re.compile(r"(?<!\d)20\d\d-\d\d-\d\d:")
_PROSE_URL_RE = re.compile(r"(?:https?://|www\.)[^\s<>\"')]+|\b[a-z0-9.-]+\.(?:gov|com|org|net|edu|us|io)(?:/[^\s<>\"')]*)?", re.IGNORECASE)
# GATE-2 (2026-08-14): found live on /firm-mobility/, where the "Check whole
# roster" panel shipped its own ticket description as the customer-facing
# subhead ("Roadmap #320: run every roster member's own home state..."). The
# two shapes above could not catch it -- it is neither snake_case nor a dated
# changelog note, just ordinary English with an internal tracker reference
# welded to the front. Two distinct tells, both unambiguous in reader copy:
# a tracker id ("Roadmap #320", "ticket 412"), and the fleet's own internal
# agent/tool names, which a customer has no concept of and which also reveal
# how the site is built. Neither has any legitimate reason to appear in
# public prose, so both are flat denials with no allowlist.
_PROSE_TRACKER_REF_RE = re.compile(r"\b(?:roadmap|ticket|backlog|issue|epic|story)\s*#?\s*\d+", re.IGNORECASE)
# "Raven" and "Contender" are deliberately NOT in this list: the operating
# entity is literally named Moose & Raven LLC, so the token appears in the
# footer of all 235 pages and in every legal page by design -- a detector on
# it is pure noise and would train the next reader to ignore this gate.
# "Contender" is likewise an ordinary English word. Both are unmatchable
# against their internal use here, so they get no rule rather than a bad one.
# LB-1 (SecurityLab, 2026-10-05): the original list above was written when
# only AuditLab/ValueLab/DiffLab/AssetLab/BotLab/StockLab/PortfolioMeta/
# BettingBot existed -- HomeLab/SecurityLab/ScoutLab/LedgerLab/ShopLab/
# Orchestrator were added to the fleet later and never backfilled here,
# which is exactly how south-dakota-reinstatement's data_gap_note shipped
# "HomeLab P0 30-day-wall sweep" to a live page: every other check in this
# file ran clean because none of them look for a bare codename, only for
# the OTHER leak shapes (snake_case, finding-IDs, tracker refs, dated
# changelog syntax). Listed alphabetically so a future addition is a
# one-line diff, not a hunt for where the list "really" lives.
# LB-7 (SecurityLab + AuditLab, 2026-10-06): two matcher gaps closed here.
# (1) Roster: the live fleet had 6 agent names in neither this list nor
# drbot's (ActorLab, DRLocalBot, GameLab, KelliSites, RavenTrading, DeskCrew
# added; "Halloween" is deliberately NOT added -- an ordinary English word,
# same rationale as Raven/Contender above). (2) Boundary: `\b` treats `_` as
# a word character, so `_HomeLab` / `HomeLab_x` (the snake_case register fleet
# tooling generates) passed this gate while drbot's filter caught them; the
# lookarounds below match drbot's `[A-Za-z0-9]` boundary rule. DRLocalBot is
# listed whole because no boundary sits between "DR" and "LocalBot".
_PROSE_INTERNAL_NAME_RE = re.compile(
    r"(?<![A-Za-z0-9])(?:ActorLab|AssetLab|AuditLab|BettingBot|BotLab|DeskCrew|"
    r"DiffLab|DRLocalBot|FleetDeck|GameLab|HANDOFF|HomeLab|KelliSites|LedgerLab|"
    r"Orchestrator|PortfolioMeta|RavenTrading|ScoutLab|SecurityLab|ShopLab|"
    r"StockLab|ValueLab|firmchat|GrowthLab|LocalBot|FleetChat|StockWatch)(?![A-Za-z0-9])",
    # AuditLab GATE-104 (MEDIUM, 2026-11-02): case-sensitive let a lowercase
    # "difflab_reg_change_engine" ship 4x in /firm-dashboard/ raw bytes with a
    # clean pass. AuditLab measured 0 false positives over all 262 built pages.
    re.IGNORECASE,
)

# GATE-1 hardening (AuditLab, COPY-3 2026-08-14 residual report, implemented
# 2026-08-20): COPY-3's own writeup named the second half of the shape it was
# fixing -- "snake_case identifiers and [A-Z]+-\d+ finding IDs are
# mechanically detectable" -- but only the snake_case half was ever built.
# The finding-ID half (every AuditLab/AssetLab finding across this whole
# session -- COPY-3, GATE-1, BADGE-2, SILENT-1, DATA-12, CITE-26, ...) never
# got a detector, so a note like "see COPY-3" pasted into reader copy would
# sail past every existing check the same way COPY-3 itself did. Same
# rationale as the snake_case rule: no legitimate reader-facing sentence on
# this site refers to itself by an internal tracker's finding ID.
_PROSE_FINDING_ID_RE = re.compile(r"\b[A-Z]{2,10}-\d{1,4}\b")

# COPY-23 (AuditLab, 2026-10-02, Phase 2 live-verify FAIL): a double-hyphen
# used as an em dash ("-- ") survived 2 separate manual sweeps of the Phase 2
# PR before shipping -- 23 instances remained live across home/for-firms/
# llms.txt, one even mixing "&mdash;" and "--" in the same sentence. Manual
# sweeps don't scale across 235+ pages; this is the mechanical equivalent of
# the snake_case/finding-ID shapes above. `(?<!-)--(?!-)` avoids flagging a
# real em/en dash rendered as a literal "--" triple+ (none expected, but a
# future typo like "---" would be its own separate problem) and a markdown
# table rule row ("|---|---|") would read as a single long run, not matched
# by this 2-dash-exact pattern -- there are none in HTML prose anyway.
_PROSE_DOUBLE_HYPHEN_RE = re.compile(r"(?<!-)--(?!-)")

# LEAK-2 (AuditLab, 2026-08-27) + the Florida deadline-calculator bug it
# shares a root cause with (orchestrator, same night): a maintainer note
# written to document a CORRECTION to the data itself -- self-critique,
# "was previously X, now Y", cross-references to other states' records --
# reaching a reader as if it were an explanation of THEIR renewal rule.
# Distinct from GATE-1's shapes above: this isn't a mechanical token
# (snake_case, a tracker ID, a bare ISO date) but a recognizable NARRATIVE
# register no legitimate reader-facing sentence on this site ever uses --
# a visitor is never told the site's own research history, only the rule
# itself and where to confirm it (see Michigan/New York/Tennessee's
# data_gap_note for what correct looks like). Every phrase below is a
# literal substring pulled from a real leaked instance, not a guess.
_PROSE_EDITORIAL_HISTORY_RE = re.compile(
    r"\bpreviously (?:stated|treated|listed|described|assumed)\b"
    r"|\ban? earlier (?:version|draft|entry) of this\b"
    r"|\b(?:was|is now|got) corrected\b"
    r"|\bcorrected \d{4}-\d{2}-\d{2}\b"
    r"|\brecovery review\b"
    r"|\bUPGRADED \d{4}-\d{2}-\d{2}\b"
    r"|\bincorrectly (?:asserted|stated|claimed)\b"
    r"|\bthat framing was (?:too|not)\b"
    r"|\bthis record'?s own (?:prior|earlier)\b",
    re.IGNORECASE,
)

# Tokens that are legitimately part of reader-facing prose. Keep this SHORT
# and justified per entry -- an unexplained entry defeats the whole point.
_PROSE_SNAKE_CASE_ALLOWLIST: dict[str, str] = {
    # (none currently -- the 2026-08-14 baseline sweep of all 235 rendered
    # pages found zero legitimate snake_case tokens in extracted prose. If a
    # future hit is genuinely reader-appropriate, add it here WITH a reason.)
}

# GATE-1's finding-ID shape also matches real legal/technical citation
# formats that happen to look like a tracker ID. Confirmed by a full sweep of
# docs/ on 2026-08-20 -- these are the only 3 tokens live on the site today
# that match the shape, and all 3 are genuine reader-facing citations, not a
# leaked finding ID.
_PROSE_FINDING_ID_ALLOWLIST: dict[str, str] = {
    "PRE-2024": "Georgia CPE page's plain-English 'PRE-2024' cohort label, not a finding ID",
    "RICR-00": "Rhode Island's own regulatory citation prefix (Rhode Island Code of Regulations)",
    "SHA-256": "the security page's cryptographic hash-algorithm name",
}


def _extract_rendered_prose(page_html: str) -> str:
    """Reduce a rendered page to the text a human actually reads -- see the
    recipe comment above for why the order matters."""
    text = re.sub(r"<!--.*?-->", " ", page_html, flags=re.DOTALL)
    text = re.sub(r"<script\b.*?</script\s*>", " ", text, flags=re.DOTALL | re.IGNORECASE)
    text = re.sub(r"<style\b.*?</style\s*>", " ", text, flags=re.DOTALL | re.IGNORECASE)
    # <code> spans are the site's explicit "this is a deliberate technical
    # token" marker (e.g. the firm dashboard's CSV import help, which must
    # state the exact column headers a user's file needs). Content inside
    # them is intentional notation, not leaked prose -- stripped wholesale.
    # A raw identifier OUTSIDE <code> stays caught, which is the leak class.
    text = re.sub(r"<code\b.*?</code\s*>", " ", text, flags=re.DOTALL | re.IGNORECASE)
    visible_attr_text = " ".join(
        g1 or g2 for g1, g2 in _PROSE_VISIBLE_ATTR_RE.findall(text)
    )
    text = re.sub(r"<[^>]+>", " ", text)
    text = text + " " + visible_attr_text
    text = html.unescape(text)
    text = _PROSE_URL_RE.sub(" ", text)
    return text


def check_prose_leak_shapes(html_files: list[Path]) -> list[str]:
    errors = []
    for f in html_files:
        prose = _extract_rendered_prose(f.read_text(encoding="utf-8"))
        for m in _PROSE_SNAKE_CASE_RE.finditer(prose):
            token = m.group(0)
            if token in _PROSE_SNAKE_CASE_ALLOWLIST:
                continue
            snippet = prose[max(0, m.start() - 60): m.end() + 60].replace("\n", " ").strip()
            errors.append(
                f"[SHAPE][{f}] snake_case identifier '{token}' in rendered prose -- ...{snippet}... "
                f"(internal field/enum names never belong in reader copy; reword in plain English or, "
                f"if genuinely reader-appropriate, allowlist WITH a reason)"
            )
        for m in _PROSE_DATED_PAREN_RE.finditer(prose):
            snippet = prose[max(0, m.start() - 60): m.end() + 80].replace("\n", " ").strip()
            errors.append(
                f"[SHAPE][{f}] dated changelog note '{m.group(0)}...' in rendered prose -- "
                f"...{snippet}... (changelog syntax belongs in verification_history, not public copy)"
            )
        for m in _PROSE_TRACKER_REF_RE.finditer(prose):
            snippet = prose[max(0, m.start() - 60): m.end() + 90].replace("\n", " ").strip()
            errors.append(
                f"[SHAPE][{f}] internal tracker reference '{m.group(0)}' in rendered prose -- "
                f"...{snippet}... (a ticket id means the ticket text was pasted in as copy; "
                f"rewrite it as a sentence written for the reader)"
            )
        for m in _PROSE_INTERNAL_NAME_RE.finditer(prose):
            snippet = prose[max(0, m.start() - 60): m.end() + 90].replace("\n", " ").strip()
            errors.append(
                f"[SHAPE][{f}] internal fleet name '{m.group(0)}' in rendered prose -- "
                f"...{snippet}... (internal agent/tool names are meaningless to a customer and "
                f"disclose how the site is built)"
            )
        for m in _PROSE_FINDING_ID_RE.finditer(prose):
            token = m.group(0)
            if token in _PROSE_FINDING_ID_ALLOWLIST:
                continue
            snippet = prose[max(0, m.start() - 60): m.end() + 90].replace("\n", " ").strip()
            errors.append(
                f"[SHAPE][{f}] internal finding-ID shape '{token}' in rendered prose -- "
                f"...{snippet}... (looks like an AuditLab/AssetLab tracker ID pasted into copy; "
                f"reword in plain English or, if it's a genuine citation, allowlist WITH a reason)"
            )
        for m in _PROSE_EDITORIAL_HISTORY_RE.finditer(prose):
            snippet = prose[max(0, m.start() - 60): m.end() + 90].replace("\n", " ").strip()
            errors.append(
                f"[SHAPE][{f}] internal editorial-history phrasing '{m.group(0)}' in rendered "
                f"prose -- ...{snippet}... (a maintainer note about a CORRECTION to this data "
                f"reached the reader instead of the rule itself -- see LEAK-2, 2026-08-27; rewrite "
                f"as a plain explanation of the rule + where to confirm it, move the correction "
                f"history to verification_history)"
            )
        for m in _PROSE_VERIFICATION_MARKER_RE.finditer(prose):
            snippet = prose[max(0, m.start() - 60): m.end() + 90].replace("\n", " ").strip()
            errors.append(
                f"[SHAPE][{f}] ALLCAPS-word+date verification marker '{m.group(0)}' in rendered "
                f"prose -- ...{snippet}... (see LEAK-5, 2026-09-19 -- a verification-narrative "
                f"marker like RESOLVED/CONFIRMED/VERIFIED/FILLED reached the reader; same fix as "
                f"the editorial-history case above)"
            )
    return errors


# COPY-23 (AuditLab, 2026-10-02, Phase 2 live-verify FAIL): a double-hyphen
# used as an em dash survived 2 manual sweeps of the Phase 2 PR before
# shipping -- 23 instances remained live on home/for-firms/llms.txt.
# Orchestrator asked for a build-time check. A full site-wide hard gate was
# tried first and found 295 PRE-EXISTING instances the Phase 2 PR never
# touched: hand-written prose embedded in data_gap_note/cycle_description/
# verification notes across the cpa_deadlines/cpe_hours/reinstatement/
# renewal_fees datasets (scattered across ~150 individual records) plus
# several blog posts -- a backlog nobody had audited before, not something
# one PR should bulk-rewrite under time pressure (this is FACTUAL legal
# prose; a rushed find-replace risks changing meaning, not just style).
# Same resolution as check_firm_fee_disclosure's own precedent (FEE-1/
# FEE-5, 2026-09-09): hard-gate only the pages this PR actually owns and
# just cleaned (home, for-firms, pricing, methodology, llms.txt,
# practice-privilege-check -- the hand-written "trust" pages, never
# data-driven), advisory everywhere else until that backlog is worked down
# deliberately, then promote to a full hard gate.
#
# Extended same day (Orchestrator, 2026-10-02, Nevada round-2 approval): a
# published blog post (Alaska) had 18 live double hyphens the gate never
# caught, because every post is hand-written prose, same class as the 6
# pages above -- there is no reason blog posts should sit in the advisory
# bucket with the data-driven backlog. `docs/blog/*/index.html` is globbed
# dynamically rather than listed by slug, so next Friday's post is covered
# without anyone remembering to add it here.
# COPY-66 (AuditLab, 2026-11-22): coverage extended to six more hand-copy
# pages (privacy, changelog, about, security, rule-changes, firm-dashboard),
# each added in the same commit that cleans its copy.
_DOUBLE_HYPHEN_HARD_GATE_PAGES = {
    "index.html", "for-firms/index.html", "pricing/index.html",
    "methodology/index.html", "llms.txt", "practice-privilege-check/index.html",
    "changelog/index.html",
    "privacy/index.html",
    "about/index.html",
    "security/index.html",
    "firm-dashboard/index.html",
    "rule-changes/index.html",
}


def _double_hyphen_hard_gate_paths(docs_dir: Path) -> set[Path]:
    paths = {docs_dir / rel for rel in _DOUBLE_HYPHEN_HARD_GATE_PAGES}
    paths.update((docs_dir / "blog").glob("*/index.html"))
    return paths


# COPY-67 (AuditLab, 2026-11-23): _extract_rendered_prose drops every <meta>
# tag, so a page could pass this gate while its search-snippet and share-card
# copy still carried "--". Read the description/title metas here only (not in
# the shared extractor, which other checks consume).
_META_COPY_RE = re.compile(
    r'<meta\s+(?:name|property)\s*=\s*"(?:description|og:description|twitter:description|og:title|twitter:title)"\s+content\s*=\s*"([^"]*)"',
    re.IGNORECASE,
)


def check_double_hyphen_hand_copy_pages(docs_dir: Path) -> list[str]:
    errors = []
    for f in sorted(_double_hyphen_hard_gate_paths(docs_dir)):
        if not f.exists():
            continue
        raw = f.read_text(encoding="utf-8")
        prose = _extract_rendered_prose(raw) if f.suffix == ".html" else raw
        if f.suffix == ".html":
            prose += " " + " ".join(html.unescape(c) for c in _META_COPY_RE.findall(raw))
        for m in _PROSE_DOUBLE_HYPHEN_RE.finditer(prose):
            snippet = prose[max(0, m.start() - 60): m.end() + 60].replace("\n", " ").strip()
            errors.append(
                f"[COPY-23][{f}] double hyphen used as a dash in rendered prose -- "
                f"...{snippet}... (use an em dash (&mdash;) or rewrite the sentence)"
            )
    return errors


# --- BLOG-1 (AuditLab spec, 2026-10-02T14:41 MDT): the two-party approval
# gate. A real, genuine approval for one draft got applied to shipped
# content that had grown a new section after that approval -- the review
# and the shipped bytes silently diverged. Every rule below is an ERROR,
# never a skip: a gate has two failure modes, a wrong verdict and never
# running, and an early return on a missing directory only ever hides the
# second (the RC-29 shape AuditLab named explicitly -- do not reproduce it).
BLOG_APPROVALS_DIRNAME = "blog_approvals"
BLOG_GRANDFATHERED_FILENAME = "GRANDFATHERED.txt"
# The 30 posts shipped before this gate existed (nevada-cpa-license-renewal-
# guide, the 31st, was deliberately NOT grandfathered -- it is the post that
# caused BLOG-1, a real approval record was constructible, and AuditLab ruled
# against exempting the one post the gate exists because of). Editing
# GRANDFATHERED.txt (adding OR removing a slug) must fail the build until
# both constants below are updated to match -- that is the point: the edit
# becomes a visible, reviewable act in a diff, not a silent way to skip
# review for a new post.
# GUARD-24 (AuditLab, 2026-10-30): the exemption was keyed to the slug alone,
# so it also waived review for every later rewrite of a grandfathered post (30
# of 35 posts; exercised on colorado 10-30). Each line is now
# "<slug> <payload_sha256>" and the exemption holds only while the shipping
# payload still hashes to that pin. The first edit fails until the slug moves
# out of this file and into a two-party approval record. Pins were taken at
# origin/main bbf8d14b7, not at the gate's own commit 00ef0114b -- 24 of the
# 30 slugs had already changed by then, and that history is disclosed in the
# GUARD-24 reply rather than reverted. florida left the list for its SRC-90
# approval record (29 remain); texas-to-oklahoma-cpa-mobility left
# for its SRC-156 r2 approval record (28 remain); seven mobility posts left
# for their PROSE-6/SRC-159 approval records (21 remain); tennessee
# and california left for their SRC-177 and SRC-208 records (19 remain);
# how-a-superseded-rule-hid-on-an-official-site left for its 11-22 LA-bullet
# approval record (18 remain).
BLOG_GRANDFATHERED_COUNT = 18
BLOG_GRANDFATHERED_SHA256 = "759cc712817c675d29f3e98d66c0fbe2bb71d54a1420d3b3ac77346cea793f1c"
_BLOG_APPROVAL_PARTIES = {"auditlab", "orchestrator"}
_SHA256_HEX_RE = re.compile(r"^[0-9a-f]{64}$")


def _load_blog_grandfathered(approvals_dir: Path) -> tuple[dict[str, str | None], list[str]]:
    """slug -> pinned payload_sha256. A line whose pin is missing or not 64
    lowercase hex maps to None, which never matches, so that slug needs an
    approval file instead of silently staying exempt."""
    path = approvals_dir / BLOG_GRANDFATHERED_FILENAME
    if not path.exists():
        return {}, [f"[BLOG-GATE] {path} is missing"]
    raw = path.read_text(encoding="utf-8").replace("\r\n", "\n")
    lines = [ln.strip() for ln in raw.split("\n") if ln.strip()]
    normalized = ("\n".join(lines) + "\n").encode("utf-8")
    digest = hashlib.sha256(normalized).hexdigest()
    errors = []
    if len(lines) != BLOG_GRANDFATHERED_COUNT:
        errors.append(
            f"[BLOG-GATE] {path} has {len(lines)} slug(s), expected {BLOG_GRANDFATHERED_COUNT} -- "
            f"editing this file requires deliberately updating BLOG_GRANDFATHERED_COUNT and "
            f"BLOG_GRANDFATHERED_SHA256 in this file too, not just GRANDFATHERED.txt"
        )
    if digest != BLOG_GRANDFATHERED_SHA256:
        errors.append(
            f"[BLOG-GATE] {path} content hash {digest} != expected {BLOG_GRANDFATHERED_SHA256} -- "
            f"an undeclared edit to the grandfathered list, or the constant is stale"
        )
    pins: dict[str, str | None] = {}
    for ln in lines:
        parts = ln.split()
        slug = parts[0]
        pin = parts[1] if len(parts) == 2 and _SHA256_HEX_RE.match(parts[1]) else None
        if pin is None:
            errors.append(
                f"[BLOG-GATE] {path} line {ln!r} is not '<slug> <64-hex payload_sha256>' -- "
                f"a grandfathered slug with no pin is exempt from nothing"
            )
        pins[slug] = pin
    return pins, errors


# --- CRAWL-12 gate (AuditLab, 2026-10-23): the Alabama Oct-1 correction
# changed a published post's body_html while data/guide_reviews.json kept
# last_reviewed 2026-10-16, so the page's dateModified and its sitemap lastmod
# both kept saying nothing changed since 10-16 -- on the one post whose whole
# purpose was to replace a wrong date in the search index. Each guide's row now
# pins body_sha256 (sha256 of body_html) and body_modified (the dateModified the
# page declares, same formula as build_blog_article_page()). A body edit fails
# until the pin is updated, and against origin/main a changed pin must carry a
# later body_modified -- so the date has to advance with the body, via
# content_modified for an edit or last_reviewed after a real re-review.
def _blog_declared_modified(article: dict, review_row: dict) -> str:
    return max(article.get("content_modified", review_row["last_reviewed"]), article["published"])


def _load_base_guide_reviews(repo_root: Path) -> tuple[dict | None, str | None]:
    r = subprocess.run(
        ["git", "show", "origin/main:data/guide_reviews.json"],
        cwd=repo_root, capture_output=True, text=True, encoding="utf-8",
    )
    if r.returncode != 0:
        return None, r.stderr.strip()[:200]
    try:
        return json.loads(r.stdout)["guides"], None
    except (json.JSONDecodeError, KeyError) as e:
        return None, f"origin/main:data/guide_reviews.json unparseable: {e}"


def check_blog_body_change_advances_modified(
    repo_root: Path, blog_articles: list[dict] | None = None,
    reviews: dict | None = None, base_reviews: dict | None = None,
) -> list[str]:
    """`blog_articles`, `reviews` and `base_reviews` are injectable for tests;
    production reads generate.BLOG_ARTICLES, data/guide_reviews.json and
    origin/main's copy of it. An unreadable base is an ERROR, not a skip."""
    if blog_articles is None:
        sys.path.insert(0, str(repo_root))
        try:
            import generate as generate_module
        except Exception as e:
            # GATE-66: Exception, not ImportError -- same widening as the
            # [GATE-20] arms, so a SyntaxError in generate.py reports here
            # instead of aborting main() and forfeiting every later check.
            return [f"[BLOG-BODY] generate.py could not be imported ({type(e).__name__}: {e}) -- this check is measuring nothing"]
        blog_articles = generate_module.BLOG_ARTICLES
    if reviews is None:
        reviews = json.loads((repo_root / "data" / "guide_reviews.json").read_text(encoding="utf-8"))["guides"]
    if base_reviews is None:
        base_reviews, err = _load_base_guide_reviews(repo_root)
        if base_reviews is None:
            return [f"[BLOG-BODY] could not read origin/main's guide_reviews.json ({err}) -- the "
                    f"date-advance arm cannot run"]

    errors: list[str] = []
    for article in blog_articles:
        slug = article["slug"]
        row = reviews.get(slug)
        if row is None:
            errors.append(f"[BLOG-BODY][{slug}] no row in data/guide_reviews.json")
            continue
        cur_sha = hashlib.sha256(article["body_html"].encode("utf-8")).hexdigest()
        declared = _blog_declared_modified(article, row)
        fix = (f"advance content_modified (an edit) or last_reviewed (only after a real re-review), "
               f"then set body_sha256 to {cur_sha} and body_modified to the new dateModified")
        if row.get("body_sha256") != cur_sha:
            errors.append(f"[BLOG-BODY][{slug}] body_html changed but guide_reviews.json pins "
                          f"body_sha256={row.get('body_sha256')!r} -- {fix}")
            continue
        if row.get("body_modified") != declared:
            errors.append(f"[BLOG-BODY][{slug}] body_modified {row.get('body_modified')!r} != the "
                          f"page's declared dateModified {declared!r}")
            continue
        base = base_reviews.get(slug) or {}
        if base.get("body_sha256") and base["body_sha256"] != cur_sha and not declared > (base.get("body_modified") or ""):
            errors.append(f"[BLOG-BODY][{slug}] body_html changed since origin/main but dateModified did not "
                          f"advance ({base.get('body_modified')!r} -> {declared!r}) -- {fix}")
    return errors


REPLACEMENT_CHAR = chr(0xFFFD)
NEWLINE = chr(10)


def check_no_replacement_char_in_shipped_data(repo_root: Path) -> list[str]:
    """SRC-216 (AuditLab, amended 2026-11-11): a mis-decoded source page (windows-1252 read as
    UTF-8) wrote U+FFFD into verification_history and into three reverify anchors, where it was
    the live match key. Nothing caught it for weeks. U+FFFD is never a legitimate character in
    our data, so any occurrence in a shipped dataset (data/*.json, the Worker's bundled
    worker/src/*.json, scripts/reverify/hand_spec.json) or in the recipe file is a decode bug upstream -- fail the build."""
    errors = []
    paths = sorted((repo_root / "data").glob("*.json")) + sorted((repo_root / "worker" / "src").glob("*.json"))
    # SRC-237 (AuditLab, 2026-11-11): hand_spec.json holds the reverify anchors' hand-authored
    # source (141 anchors), outside both globs above. A U+FFFD there fails the same way: NO_ANCHOR.
    hand_spec = repo_root / "scripts" / "reverify" / "hand_spec.json"
    if hand_spec.exists():
        paths.append(hand_spec)
    for path in paths:
        try:
            text = path.read_text(encoding="utf-8")
        except UnicodeDecodeError as e:
            errors.append(f"SRC-216: {path.relative_to(repo_root).as_posix()} is not valid UTF-8 ({e})")
            continue
        n = text.count(REPLACEMENT_CHAR)
        if n:
            line = text.count(NEWLINE, 0, text.index(REPLACEMENT_CHAR)) + 1
            errors.append(f"SRC-216: {path.relative_to(repo_root).as_posix()} carries {n} U+FFFD replacement "
                          f"character(s), first at line {line} -- a source page was decoded with the wrong "
                          f"charset (see source_check._decode_html_body)")
    return errors


def check_blog_approval_gate(repo_root: Path, blog_articles: list[dict] | None = None) -> list[str]:
    """Every slug in BLOG_ARTICLES must be either grandfathered (shipped
    before this gate existed) or carry a committed two-party approval record
    (content/blog_approvals/<slug>.json) whose recorded digest matches the
    canonical payload hash of what would actually ship today
    (scripts/blog_payload_hash.py). `blog_articles` is injectable for tests;
    production leaves it None and imports the real generate.py."""
    if blog_articles is None:
        sys.path.insert(0, str(repo_root))
        try:
            import generate as generate_module
        except ImportError:
            return [
                "[BLOG-GATE] generate.py could not be imported -- this check is measuring nothing "
                "and must be repaired, not silently skipped"
            ]
        blog_articles = generate_module.BLOG_ARTICLES

    approvals_dir = repo_root / "content" / BLOG_APPROVALS_DIRNAME
    if blog_articles and not approvals_dir.exists():
        return [
            f"[BLOG-GATE] {approvals_dir} is missing entirely but BLOG_ARTICLES has "
            f"{len(blog_articles)} entries -- the approval gate cannot run (rule 2, enablement)"
        ]

    sys.path.insert(0, str(repo_root / "scripts"))
    import blog_payload_hash as _bph  # noqa: E402

    errors: list[str] = []
    grandfathered, gf_errors = _load_blog_grandfathered(approvals_dir)
    errors.extend(gf_errors)

    for article in blog_articles:
        slug = article["slug"]
        approval_path = approvals_dir / f"{slug}.json"
        is_grandfathered = slug in grandfathered
        has_approval_file = approval_path.exists()

        if is_grandfathered and has_approval_file:
            errors.append(
                f"[BLOG-GATE][{slug}] present in BOTH {BLOG_GRANDFATHERED_FILENAME} and "
                f"{BLOG_APPROVALS_DIRNAME}/ -- ambiguous, remove one"
            )
            continue
        if not is_grandfathered and not has_approval_file:
            errors.append(f"[BLOG-GATE][{slug}] not grandfathered and no approval file at {approval_path}")
            continue

        try:
            fields = {
                "slug": article["slug"],
                "published": article["published"],
                "title": article["title"],
                "seo_title": article.get("seo_title", ""),
                "meta_description": article["meta_description"],
                "body_html": article["body_html"],
            }
        except KeyError as e:
            errors.append(f"[BLOG-GATE][{slug}] BLOG_ARTICLES entry is missing required field {e} -- cannot compute its payload digest")
            continue
        computed = _bph.payload_sha256_from_fields(fields)

        if is_grandfathered:
            pin = grandfathered[slug]
            if pin is not None and computed == pin:
                continue
            errors.append(
                f"[BLOG-GATE][{slug}] grandfathered at payload {pin} but the content that would ship "
                f"today hashes to {computed} -- the exemption covers only the pre-gate post, not an "
                f"edit (GUARD-24). Get two-party approval, then remove the slug from "
                f"{BLOG_GRANDFATHERED_FILENAME} (updating both constants) and add {approval_path}"
            )
            continue

        try:
            data = json.loads(approval_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as e:
            errors.append(f"[BLOG-GATE][{slug}] {approval_path} is not valid JSON: {e}")
            continue
        if not isinstance(data, dict) or data.get("slug") != slug:
            errors.append(f"[BLOG-GATE][{slug}] approval file's own 'slug' field does not match {slug!r}")
            continue
        approvals = data.get("approvals")
        if not isinstance(approvals, list):
            errors.append(f"[BLOG-GATE][{slug}] missing or malformed 'approvals' list")
            continue

        parties_seen: set[str] = set()
        malformed = False
        for entry in approvals:
            if not isinstance(entry, dict):
                errors.append(f"[BLOG-GATE][{slug}] an approval entry is not an object")
                malformed = True
                continue
            party = entry.get("party")
            sha = entry.get("payload_sha256")
            if party not in _BLOG_APPROVAL_PARTIES:
                errors.append(f"[BLOG-GATE][{slug}] approval party {party!r} not in {sorted(_BLOG_APPROVAL_PARTIES)}")
                malformed = True
            else:
                parties_seen.add(party)
            if not isinstance(sha, str) or not _SHA256_HEX_RE.match(sha):
                errors.append(f"[BLOG-GATE][{slug}] approval payload_sha256 {sha!r} is not 64 lowercase hex chars")
                malformed = True
            if not entry.get("verdict_file"):
                errors.append(f"[BLOG-GATE][{slug}] approval entry missing 'verdict_file'")
                malformed = True

        if len(parties_seen) < 2:
            errors.append(f"[BLOG-GATE][{slug}] fewer than 2 distinct-party approvals (have: {sorted(parties_seen)})")

        if malformed:
            continue

        for entry in approvals:
            recorded = entry.get("payload_sha256")
            if recorded != computed:
                errors.append(
                    f"[BLOG-GATE][{slug}] approval from {entry.get('party')} recorded digest {recorded} "
                    f"but the content that would ship today hashes to {computed} -- content changed "
                    f"after approval (this is the BLOG-1 shape)"
                )

    return errors


def print_double_hyphen_backlog_advisory(html_files: list[Path], docs_dir: Path) -> None:
    print("\n--- double-hyphen-in-prose advisory (does not affect gate exit code -- see COPY-23's own "
          "comment for why only the hand-copy pages are a hard gate) ---")
    hard_gate_paths = _double_hyphen_hard_gate_paths(docs_dir)
    count = 0
    for f in html_files:
        if f in hard_gate_paths:
            continue
        prose = _extract_rendered_prose(f.read_text(encoding="utf-8"))
        count += len(_PROSE_DOUBLE_HYPHEN_RE.findall(prose))
    print(f"  {count} instance(s) remaining outside the hard-gated pages (data_gap_note/verification "
          f"prose) -- tracked as a backlog, not blocking this ship.")


# The Florida deadline-calculator bug (orchestrator, 2026-08-27): `computation.note`
# leaked as customer-facing text through the /deadline-calculator/ widget's
# 'gap' fallback -- invisible to check_prose_leak_shapes() above because
# `_extract_rendered_prose()` deliberately strips <script> blocks wholesale
# (correctly, for ordinary JS -- but DR_CALC_DATA is a JSON blob of reader
# text embedded IN a <script> tag, not code). Any future record whose gap
# note is internal-editorial (LEAK-2's shape) would sail through the prose
# scanner the same way for this exact reason. Parses the actual JSON blob
# and runs the same editorial-history/finding-ID fingerprints against every
# entry's `note` field specifically -- narrow on purpose: DR_CALC_DATA is
# the one proven JSON-in-script customer-text vector today, and a whole-
# script scan would false-positive on ordinary JS identifiers/comments.
# DATE-14 (2026-10-26): anchor moved from DR_CALC_AS_OF (removed; the
# calculator now rolls forward from the visitor's clock) to the next var.
_CALC_DATA_RE = re.compile(r"DR_CALC_DATA=(\{.*?\});var DR_CALC_BASE", re.DOTALL)
# The shipped blob is JS-minified (unquoted identifier-safe object keys,
# e.g. `florida:{label:...`), NOT valid JSON, so json.loads() can't parse
# it -- confirmed empirically against the real built file, not assumed.
# Rather than reverse-minify, extract each `note:"..."` STRING VALUE
# directly (a JS double-quoted string, backslash-escaped) and fingerprint
# its content the same way -- simpler and robust to however the minifier
# happens to format everything else.
_CALC_DATA_NOTE_VALUE_RE = re.compile(r'note:"((?:[^"\\]|\\.)*)"')

# GATE-15 (AuditLab, 2026-08-27, LOW): _PROSE_EDITORIAL_HISTORY_RE is a
# tripwire seeded from the five real leaks it was written to catch -- tested
# against six plausible future phrasings a maintainer might actually write
# ("Revised 2026-09-14 after...", "Superseded by the 2026 amendment...",
# "Note to self: re-check after..."), five of six escaped it. Broadening the
# phrase list trades misses for false positives on ordinary English
# ("previously" is a normal word) -- not worth it per AuditLab's own call.
# The cheap, content-agnostic complement: internal history is long BECAUSE
# it's a research narrative; a legitimate visitor note is short because it's
# one explanation + one call to action. Measured against the live blob the
# night LEAK-2 was found: longest legitimate note was 445 chars (Michigan);
# the three leaks were 745/1047/1546. 600 sits with 155 chars of headroom
# below the longest real note and 145 below the shortest leak -- catches all
# three regardless of exact wording, and (deliberately) fails loudly the day
# a genuinely long visitor note is needed, which is a conversation worth
# having explicitly rather than silently allowing arbitrary length creep.
_CALC_DATA_NOTE_MAX_CHARS = 600


# Oct-1 readiness sweep (2026-09-02): generate.py's page_shell() now strips
# every `<!-- -->` from the markup it emits (_strip_html_comments) -- these
# were internal provenance notes (audit ids, roadmap numbers, agent names, a
# closed-vuln write-up) shipping to view-source. Hard gate: NO HTML comment
# may reach docs/. Anything routed around page_shell(), or a future edit
# that drops the stripper, fails here instead of shipping quietly. Script
# and style bodies are excluded the same way the stripper excludes them.
_SHIPPED_HTML_COMMENT_RE = re.compile(r"<!--.*?-->", re.DOTALL)
_SHIPPED_PROTECTED_BLOCK_RE = re.compile(r"<script\b.*?</script>|<style\b.*?</style>", re.DOTALL)


def _html_comments_outside_scripts(html_text: str) -> list[str]:
    found: list[str] = []
    pos = 0
    for m in _SHIPPED_PROTECTED_BLOCK_RE.finditer(html_text):
        found += _SHIPPED_HTML_COMMENT_RE.findall(html_text[pos:m.start()])
        pos = m.end()
    found += _SHIPPED_HTML_COMMENT_RE.findall(html_text[pos:])
    return found


_DESCRIPTION_TAG_RE = re.compile(
    r'<meta (?:name|property)="(?:description|og:description|twitter:description)" content="([^"]*)"')
_RULE_SOURCING_CLAIM_RE = re.compile(r"sourced to (?:the|each) state|from the state(?:'|&#x27;|&#39;)s own rule")


def check_description_claim_matches_sourcing_note(html_files: list[Path]) -> list[str]:
    """A page that prints a "Sourcing note" may not claim rule sourcing in its
    description tags, which a searcher reads before the note."""
    if not html_files:
        return ["[DESC-CLAIM] no HTML files handed in -- a zero here would be a silent pass"]
    errors: list[str] = []
    for f in html_files:
        text = f.read_text(encoding="utf-8")
        # SRC-361: same rule for pages labelled as resting on official records.
        if "not codified rule text)" in text and any(
                "sourced to the codified rule" in c for c in _DESCRIPTION_TAG_RE.findall(text)):
            errors.append(f"[DESC-CLAIM][{f}] description tag claims codified sourcing on a page that says not codified rule text")
        if "Sourcing note:" not in text:
            continue
        if any(_RULE_SOURCING_CLAIM_RE.search(c) for c in _DESCRIPTION_TAG_RE.findall(text)):
            errors.append(f"[DESC-CLAIM][{f}] description tag claims rule sourcing on a page that prints a Sourcing note")
    return errors


def check_no_shipped_html_comments(html_files: list[Path]) -> list[str]:
    if not html_files:
        return ["[COMMENT] no HTML files handed to check_no_shipped_html_comments() -- a zero here would be a silent pass"]
    errors: list[str] = []
    for f in html_files:
        for c in _html_comments_outside_scripts(f.read_text(encoding="utf-8")):
            snippet = " ".join(c.split())[:140]
            errors.append(f"[COMMENT][{f}] HTML comment shipped to the public tree: {snippet} (page_shell() strips these; this page bypassed it or the stripper regressed)")
    return errors


# LB-3 follow-up (AuditLab, 2026-10-05): the wide finding-ID shape, applied ONLY
# to the maintainer-text regions of a raw page (<script>/<style> bodies and
# <!-- --> comments) -- _PROSE_FINDING_ID_RE needs 2-10 consecutive letters so it
# could never see "A11Y-18" or "PR6-B", and it never runs on raw markup at all.
# Scoped to those regions on purpose: statute/rule cites in rendered prose
# (R4-1, NAC-628, ...) are legitimate and would be pure noise; a code comment
# has no legitimate reason to carry a tracker ID.
_RAW_COMMENT_ID_RE = re.compile(r"\b[A-Z][A-Z0-9]{1,9}-\d{1,4}\b|\bPR\d{1,3}(?:-[A-Z0-9]+)?\b")
_RAW_COMMENT_REGION_RE = re.compile(
    r"<!--.*?-->|<script\b[^>]*>.*?</script\s*>|<style\b[^>]*>.*?</style\s*>",
    re.DOTALL | re.IGNORECASE,
)
_RAW_COMMENT_ID_ALLOWLIST: dict[str, str] = {
    "UTF-8": "character-encoding name",
    "SHA-256": "hash-algorithm name",
    "PRE-2024": "Georgia CPE cohort label",
    "RICR-00": "Rhode Island regulatory citation prefix",
}


def check_no_internal_ids_in_shipped_comments(html_files: list[Path]) -> list[str]:
    """Raw-markup half of LB-3: internal finding/tracker IDs (A11Y-18, COPY-3)
    inside <script>/<style> bodies or HTML comments. See _RAW_COMMENT_ID_RE."""
    if not html_files:
        return ["[CODENAME] no HTML files handed to check_no_internal_ids_in_shipped_comments() -- a zero here would be a silent pass"]
    errors: list[str] = []
    for f in html_files:
        text = f.read_text(encoding="utf-8")
        for region in _RAW_COMMENT_REGION_RE.finditer(text):
            body = region.group(0)
            if body[:20].lower().startswith("<script") and "json" in body[: body.find(">") + 1].lower():
                continue  # JSON-LD etc. is rendered data (statute cites live there), not maintainer comments
            for m in _RAW_COMMENT_ID_RE.finditer(body):
                if m.group(0) in _RAW_COMMENT_ID_ALLOWLIST:
                    continue
                snippet = " ".join(body[max(0, m.start() - 60): m.end() + 90].split())
                errors.append(
                    f"[CODENAME][{f}] internal ID shape '{m.group(0)}' shipped in a script/style/comment "
                    f"region -- ...{snippet}... (visible in \"view source\"; drop the label from the "
                    f"comment, or allowlist WITH a reason if it is a real citation)"
                )
    return errors


def check_no_fleet_codenames_in_shipped_html(html_files: list[Path]) -> list[str]:
    """LB-1 (SecurityLab, 2026-10-05): south-dakota-reinstatement's
    data_gap_note leaked "HomeLab P0 30-day-wall sweep" to a live page, and
    separately, generate.py's own f-string template literals had shipped
    several "// ShopLab cold-read ..." / "// AuditLab A11Y-18 ..." JS
    comments straight into /pricing/ and /roadmap/'s <script> blocks --
    viewable in "view source" by anyone, not just a reader of rendered
    prose. check_prose_leak_shapes()'s _PROSE_INTERNAL_NAME_RE match covers
    the data-field half (rendered prose, scripts/comments stripped before
    scanning) and check_assistant_api_fields_no_internal_notes() now covers
    the /api/assistant/* half -- this is the THIRD leak path, source code
    comments inside a shipped <script>/<!-- --> block, which both of those
    deliberately exclude by design (they scan what a reader SEES, not the
    raw markup). Scans the full, unstripped page text on purpose -- a
    maintainer's code comment has no legitimate reason to ever contain a
    fleet codename, so there is no "stripped normally, this is different"
    case to protect, unlike real reader-facing prose."""
    if not html_files:
        return ["[CODENAME] no HTML files handed to check_no_fleet_codenames_in_shipped_html() -- a zero here would be a silent pass"]
    errors: list[str] = []
    for f in html_files:
        text = f.read_text(encoding="utf-8")
        for m in _PROSE_INTERNAL_NAME_RE.finditer(text):
            snippet = " ".join(text[max(0, m.start() - 60): m.end() + 90].split())
            errors.append(
                f"[CODENAME][{f}] internal fleet name '{m.group(0)}' shipped in the raw page "
                f"(markup, script, or comment) -- ...{snippet}... (visible in \"view source\" even "
                f"when stripped from rendered prose -- see LB-1, 2026-10-05)"
            )
    return errors


def check_calculator_widget_data_no_internal_notes(html_files: list[Path]) -> list[str]:
    calc_files = [f for f in html_files if f.name == "index.html" and f.parent.name == "deadline-calculator"]
    if not calc_files:
        return ["[SHAPE] no docs/deadline-calculator/index.html found to check -- has the page moved or been renamed?"]
    errors: list[str] = []
    for f in calc_files:
        html_text = f.read_text(encoding="utf-8")
        m = _CALC_DATA_RE.search(html_text)
        if not m:
            errors.append(f"[SHAPE][{f}] could not locate the DR_CALC_DATA blob -- widget markup changed, update this check's regex")
            continue
        blob = m.group(1)
        note_values = _CALC_DATA_NOTE_VALUE_RE.findall(blob)
        if not note_values:
            errors.append(f"[SHAPE][{f}] found the DR_CALC_DATA blob but zero note:\"...\" values in it -- widget data shape changed, update this check's regex (a silent zero here would hide every future leak)")
            continue
        for note_js in note_values:
            note = note_js.encode().decode("unicode_escape")  # undo the JS-string \" / \\ escaping
            if len(note) > _CALC_DATA_NOTE_MAX_CHARS:
                errors.append(
                    f"[SHAPE][{f}] a DR_CALC_DATA note field is {len(note)} chars, over the "
                    f"{_CALC_DATA_NOTE_MAX_CHARS}-char ceiling (GATE-15) -- ...{note[:150].strip()}... "
                    f"(internal editorial history reads long regardless of exact phrasing; if this "
                    f"is genuinely a long VISITOR-facing note, raise the ceiling deliberately rather "
                    f"than letting length creep silently)"
                )
            for pat, label in (
                (_PROSE_EDITORIAL_HISTORY_RE, "internal editorial-history phrasing"),
                (_PROSE_VERIFICATION_MARKER_RE, "ALLCAPS-word+date verification marker (LEAK-5 shape)"),
                (_PROSE_FINDING_ID_RE, "internal finding-ID shape"),
                (_PROSE_TRACKER_REF_RE, "internal tracker reference"),
                (_PROSE_SNAKE_CASE_RE, "snake_case identifier"),
            ):
                pm = pat.search(note)
                if pm and pm.group(0) not in _PROSE_FINDING_ID_ALLOWLIST and pm.group(0) not in _PROSE_SNAKE_CASE_ALLOWLIST:
                    snippet = note[max(0, pm.start() - 60): pm.end() + 90].strip()
                    errors.append(
                        f"[SHAPE][{f}] {label} '{pm.group(0)}' in a DR_CALC_DATA note field -- "
                        f"...{snippet}... (this JSON blob is invisible to check_prose_leak_shapes()'s "
                        f"<script>-stripping prose scan -- see this function's own docstring)"
                    )
    return errors


# GATE-16 (AuditLab, 2026-08-27, LOW): worker/src/assistant.ts's /api/assistant/*
# endpoints serve data_gap_note/fee_notes/notes/etc. straight out of these
# four datasets' JSON -- never through generate.py's rendering at all, so
# BOTH leak detectors above (which only ever look at rendered HTML) are
# structurally blind to this surface. LEAK-2 (same day) already showed two
# of its five instances (ma-firm, montana-renewal-fee) were only caught by
# actually running a detector against the built output, not by inspection --
# a future internal note in a record that renders nowhere would now publish
# via the API with nothing watching it. AuditLab explicitly tested and
# rejected extending GATE-15's length ceiling to this surface (33 of 154
# legitimate dataset notes exceed 600 chars, up to 1,224 -- factual CPE-hour
# prose is long by nature, unlike the calculator's short visitor notes) --
# the editorial-history/finding-ID/tracker-ref/snake_case fingerprints are
# the right instrument here, confirmed against a live probe: zero hits today.
#
# Field list is a literal, hand-kept duplicate of assistant.ts's own
# allowlist (same "cheap to keep in sync by eye" call as
# check_stripe_price_reconciliation.py's EXPECTED_TIERS) -- if assistant.ts
# ever exposes a new field, add it here too, or this check silently stops
# covering it.
_ASSISTANT_API_FIELDS_BY_DATASET: dict[str, list[str]] = {
    # SEC-64: "citation_links[].label" is a path, not a field name -- citation_links is a list of
    # dicts, and naming it plainly would be skipped as non-str. Walked by _served_strings(). Only the
    # label: the url beside it is a URL by design and would trip the snake_case pattern.
    "cpa_deadlines.json": ["cycle_description", "grace_period_note", "data_gap_note", "citation", "citation_links[].label"],
    "cpe_hours.json": ["notes", "ethics_hours_note", "hours_basis_note", "data_gap_note", "citation", "applicability_note",
                       "citation_links[].label"],
    "reinstatement.json": ["reinstatement_fee_notes", "penalty_cpe_notes", "penalty_ethics_label", "lapse_trigger", "data_gap_note", "citation", "source_note",
                           "citation_links[].label"],
    # fee_basis/confidence are deliberately excluded -- both are short,
    # fixed-vocabulary enum tags (fee_basis: "board_schedule"/"codified"/
    # "unverifiable"; confidence similarly bounded), not free-text prose a
    # maintainer could write editorial history into. Running these regexes
    # against them is the wrong tool for the field type and produces
    # nothing but guaranteed false positives (fee_basis's own values ARE
    # snake_case, by design, every time) -- confirmed by an actual run
    # before excluding them, not assumed.
    "renewal_fees.json": ["fee_notes", "data_gap_note", "citation", "citation_links[].label"],
    # reg_change_events.json (2026-09-23, orchestrator_20260919_promote_
    # shape_rule_and_gate_reg_change_events.md item 2): summary_public is
    # rendered to /api/assistant/rule-changes and was the source field for
    # the 09-19 REG-1 leak -- it had never been in this list at all, only
    # incidental coverage from the HTML prose-leak check, which 10 of 20
    # current events (6 source_conflict-kind) never reach because they
    # render to no page. topic/citation are the other two fields that
    # endpoint serves verbatim. Loaded via {"events": [...]}, handled above.
    "reg_change_events.json": ["summary_public", "topic", "citation", "citation_links[].label"],
}


def _served_strings(record: dict, spec: str) -> list[str]:
    """Every non-empty string a field spec reaches. `a` is a plain field, `a[]` a list, `a[].b` a key
    on each list item. A `a[]` that holds a plain string still counts, so a later change of shape
    can't drop the field out of the screen. SEC-64 / SEC-66: both holes were list-shaped fields that
    an isinstance(val, str) check skipped without saying so."""
    nodes: list = [record]
    for part in spec.split("."):
        is_list = part.endswith("[]")
        key = part[:-2] if is_list else part
        found: list = []
        for node in nodes:
            if not isinstance(node, dict):
                continue
            val = node.get(key)
            if is_list and isinstance(val, list):
                found.extend(val)
            elif val is not None:
                found.append(val)
        nodes = found
    return [n for n in nodes if isinstance(n, str) and n]


# SRC-200 (AuditLab, 2026-11-08): the leak guard above stops an internal field reaching the API. Nothing
# stopped the opposite: a customer-facing field never added to assistant.ts's allowlist, so the API
# served "4 ethics hours" for New Mexico without the "confirm with the Board" caveat the page shows.
# Every populated dataset field must be either read by its lookup or named here with the reason it is
# withheld, so a new field fails this check until someone decides which it is.
# "Withheld" means the lookup doesn't read the field raw; next_deadline_computed still reaches the API.
_ASSISTANT_WITHHELD_FIELDS: dict[str, dict[str, str]] = {
    "cpa_deadlines.json": {
        "id": "internal key", "next_deadline_computed": "served through resolvedNextDeadlineComputed, not a raw read",
        "citation_is_substitute_source": "render control", "cohort_groups": "input to next_deadline_computed",
        "computation": "input to next_deadline_computed", "last_manual_verified_date": "provenance",
        "renewal_pattern": "input to next_deadline_computed", "secondary_source_url": "provenance",
        "source_url": "provenance", "terminal_disclosure": "render control", "verification_history": "internal",
        "verification_note": "internal", "verified_method": "provenance", "wave": "internal",
    },
    "cpe_hours.json": {
        "id": "internal key", "annual_minimum_basis": "render control", "last_manual_verified_date": "provenance",
        "manual_verified_anchor": "provenance", "manual_verified_raw_byte_length": "provenance",
        "manual_verified_raw_hash": "provenance", "secondary_source_url": "provenance", "source_url": "provenance",
        "terminal_disclosure": "render control", "verification_history": "internal", "verified_method": "provenance",
    },
    "reinstatement.json": {
        "citation_gap_limbs": "gate input (CITE29), the sentence itself is served in penalty_cpe_notes",
        "id": "internal key",
        "last_manual_verified_date": "provenance", "secondary_source_url": "provenance", "source_url": "provenance",
        "terminal_disclosure": "render control", "verification_history": "internal", "verified_method": "provenance",
    },
    "renewal_fees.json": {
        "id": "internal key", "last_manual_verified_date": "provenance", "manual_verified_anchor": "provenance",
        "manual_verified_raw_byte_length": "provenance", "manual_verified_raw_hash": "provenance",
        "secondary_source_url": "provenance", "source_url": "provenance", "terminal_disclosure": "render control",
        "verification_history": "internal", "verified_method": "provenance",
        # BCC-1: gate inputs for check_fee_basis_supported(); no page renders them.
        "basis_correspondence_date": "provenance", "basis_valid_through": "provenance",
        "last_light_check": "provenance",  # validity rule (scripts/validity_rule.py)
    },
    "reg_change_events.json": {
        "event_id": "internal key", "confidence": "internal", "status_evidence": "internal",
        "status_source_url": "provenance", "source": "provenance", "secondary_url": "provenance",
        "conflict_summary": "internal",
        # SRC-231: the conflict card's second-link label and further sources, same class as secondary_url.
        "secondary_citation": "provenance", "additional_sources": "provenance",
    },
}


def check_reverify_expect_text_not_inside_anchor(repo_root: Path) -> list[str]:
    """GATE-137 (AuditLab LOW, 2026-11-20): a reverify text check whose expect_text occurs inside its own
    anchor returns MATCH whenever the anchor is found -- it verifies nothing, and author.py's own selftest
    (which IS judge_check) cannot see it. Checked over the shipped recipe file (author.py's output and the
    hand-edited rows alike) and over hand_spec.json (author.py's input). The predicate is runner's own, so
    the gate and the matcher normalise identically."""
    reverify_dir = repo_root / "scripts" / "reverify"
    if str(reverify_dir) not in sys.path:
        sys.path.insert(0, str(reverify_dir))
    import runner as reverify_runner
    errors = []
    sources = [(repo_root / "data" / "reverify_recipes.json", "data/reverify_recipes.json"),
               (reverify_dir / "hand_spec.json", "scripts/reverify/hand_spec.json")]
    for path, label in sources:
        if not path.exists():
            continue
        doc = json.loads(path.read_text(encoding="utf-8"))
        for rid, rec in sorted(doc.items()):
            if not isinstance(rec, dict):
                continue
            for n, chk in enumerate(rec.get("checks") or []):
                if isinstance(chk, dict) and reverify_runner.expect_text_inside_anchor(chk):
                    errors.append(f"GATE-137: {label} {rid} check {n}: expect_text {chk['expect_text']!r} occurs "
                                  f"inside its own anchor -- judge_check returns MATCH whenever the anchor is "
                                  f"found, so the check verifies nothing. Re-anchor before the expected text.")
    return errors


def check_assistant_projection_classifies_every_field(repo_root: Path) -> list[str]:
    """SRC-200. Reads the field accesses in each lookupAssistant* body, so it fails closed if a lookup
    is renamed or a dataset import moves. Empty values don't count: a field no record populates has
    nothing to withhold."""
    src_path = repo_root / "worker" / "src" / "assistant.ts"
    if not src_path.exists():
        return [f"[SRC-200] {src_path} not found -- can't compare the assistant projection with its datasets"]
    src = src_path.read_text(encoding="utf-8")
    imports = dict(re.findall(r'^import (\w+) from "\./([\w.]+\.json)";', src, re.M))
    projected: dict[str, set[str]] = {}
    for m in re.finditer(r"^export function lookupAssistant\w+\(.*?^\}$", src, re.M | re.S):
        body = m.group(0)
        var = re.search(r"\b(\w+Data)\.(?:records|events)\b", body)
        if var and var.group(1) in imports:
            projected.setdefault(imports[var.group(1)], set()).update(re.findall(r"\b(?:r|e)\.(\w+)", body))
    # The in-force helper reads the event for the served status, outside the lookup's own body.
    helper = re.search(r"^function ruleChangeInForceStatus\(.*?^\}$", src, re.M | re.S)
    if helper and "reg_change_events.json" in projected:
        projected["reg_change_events.json"].update(re.findall(r"\be\.(\w+)", helper.group(0)))
    errors: list[str] = []
    for filename, withheld in _ASSISTANT_WITHHELD_FIELDS.items():
        fields = projected.get(filename)
        if not fields:
            errors.append(f"[SRC-200] no lookupAssistant* reads {filename}: this check parses assistant.ts and found nothing to compare")
            continue
        path = repo_root / "data" / filename
        if not path.exists():
            errors.append(f"[SRC-200] {path} not found -- assistant.ts imports this dataset, this check can't verify it")
            continue
        data = json.loads(path.read_text(encoding="utf-8"))
        records = data["events"] if "events" in data else data.get("records", [])
        populated = {k for r in records if isinstance(r, dict) for k, v in r.items() if v not in (None, "", [], {})}
        for field in sorted(populated - fields - set(withheld)):
            errors.append(
                f"[SRC-200] {filename}: {field!r} is populated but neither served by assistant.ts nor listed in "
                f"_ASSISTANT_WITHHELD_FIELDS. If customers see it on a page, add it to the projection; if not, list it with a reason."
            )
        for field in sorted(fields & set(withheld)):
            errors.append(f"[SRC-200] {filename}: {field!r} is listed as withheld but assistant.ts reads it. Remove one.")
    return errors


def check_assistant_api_fields_no_internal_notes(data_dir: Path) -> list[str]:
    errors: list[str] = []
    # REG-4 (AuditLab, 2026-10-10): a str value here iterates CHARACTERS below,
    # r.get('p') is always None, and the check reports success while checking
    # nothing. Fail loud on a malformed table instead.
    for _fn, _fields in _ASSISTANT_API_FIELDS_BY_DATASET.items():
        if not (isinstance(_fields, list) and _fields and all(isinstance(f, str) for f in _fields)):
            return [f"[REG-4] _ASSISTANT_API_FIELDS_BY_DATASET[{_fn!r}] must be a non-empty list[str], got {type(_fields).__name__} -- the leak guard would be silently vacuous"]
    for filename, fields in _ASSISTANT_API_FIELDS_BY_DATASET.items():
        path = data_dir / filename
        if not path.exists():
            errors.append(f"[SHAPE] {path} not found -- assistant.ts imports this dataset, this check can't verify it")
            continue
        data = json.loads(path.read_text(encoding="utf-8"))
        # reg_change_events.json is {"events": [...]}, not {"records": [...]}
        # like the other four -- confirmed by reading its actual shape (the
        # 09-19 ruling flagged this as worth confirming before wiring it in,
        # not blocking) rather than assuming .get("records", ...) covers it.
        if "events" in data:
            records = data.get("events", [])
        else:
            records = data.get("records", data if isinstance(data, list) else [])
        for r in records:
            if not isinstance(r, dict):
                continue
            record_id = r.get("id") or r.get("state_slug") or r.get("event_id") or "?"
            for field in fields:
                for val in _served_strings(r, field):
                    for pat, label in (
                        (_PROSE_EDITORIAL_HISTORY_RE, "internal editorial-history phrasing"),
                        (_PROSE_VERIFICATION_MARKER_RE, "ALLCAPS-word+date verification marker (LEAK-5 shape)"),
                        (_PROSE_FINDING_ID_RE, "internal finding-ID shape"),
                        (_PROSE_TRACKER_REF_RE, "internal tracker reference"),
                        (_PROSE_SNAKE_CASE_RE, "snake_case identifier"),
                        (_PROSE_INTERNAL_NAME_RE, "internal fleet name (LB-1 shape)"),
                    ):
                        pm = pat.search(val)
                        if pm and pm.group(0) not in _PROSE_FINDING_ID_ALLOWLIST and pm.group(0) not in _PROSE_SNAKE_CASE_ALLOWLIST:
                            snippet = val[max(0, pm.start() - 60): pm.end() + 90].strip()
                            errors.append(
                                f"[SHAPE][{filename}:{record_id}.{field}] {label} '{pm.group(0)}' -- "
                                f"...{snippet}... (this field is served directly by /api/assistant/* -- "
                                f"see GATE-16, 2026-08-27 -- never passes through generate.py's rendering, "
                                f"so no other gate checks it)"
                            )
    return errors


# GATE-16 (SecurityLab, 2026-09-19, confirmed by AuditLab): the detector
# above already exists for exactly this leak class -- it just never had
# firm_mobility_rules.json added, because that file has a different shape
# (a top-level dict keyed by state_slug, with `notes` nested three levels
# down inside per-condition objects, not a flat `records` list) and lives
# only in worker/src/ (no data/ copy, unlike the four datasets above).
# Reuses the SAME four regex patterns, no new detector needed -- both fired
# on LEAK-3's actual leaked text when tested against it before that fix
# shipped. Deliberately a SEPARATE function rather than folded into
# check_assistant_api_fields_no_internal_notes() above: forcing that
# function's flat-records assumption to also handle this nested shape would
# make both harder to read, for a dataset this is the only member of.
#
# ADVISORY ONLY, not wired into all_errors -- same posture as the STALE-18/
# STALE-19 dated-change checks, for the same reason: AuditLab ran these
# exact patterns against every notes field in this file and got 16
# candidate hits, of which only ONE (Nebraska's "CORRECTED 2026-08-17") was
# an unambiguous leak -- 10 were a dated-parenthetical shape needing a
# per-record read (some are legitimate as-of dates, not leaks) and 6 were a
# URL-pattern hit where at least one sample checked was legitimate sourcing
# transparency ("Dual-sourced: statute + portal.ct.gov firm-permit page"),
# not internal voice. A hard gate on free text with that false-positive
# rate would block shipping on prose that was never wrong. Triage each
# candidate individually before editing anything beyond an unambiguous hit
# like Nebraska's.
# LEAK-5 (SecurityLab + AuditLab, 2026-09-19, same day GATE-16 shipped):
# 2 of the 14 records the fix above DIDN'T catch (us-virgin-islands and
# west-virginia's own peer_review_conditions_permit) used "CONFIRMED
# 2026-08-17" -- a verb the enumerated _PROSE_EDITORIAL_HISTORY_RE list
# never had a case for, because RESOLVED/CONFIRMED/VERIFIED/REVISED were
# never added to it (only "corrected"/"UPGRADED" were). SecurityLab's
# point, which holds: enumerating more verbs just moves the goalpost to
# the next word a future record's author picks. The durable signal isn't
# the VERB, it's the SHAPE -- an ALLCAPS word directly adjacent to an ISO
# date, a construction that essentially never occurs in legitimate
# reader-facing prose (this file's own legitimate ALLCAPS emphasis --
# "NOT limited to", "MUST hold a permit", "SEPARATE firm" -- is never
# followed by a literal date). Scoped to THIS advisory only, not promoted
# into the shared _PROSE_EDITORIAL_HISTORY_RE the hard-gated
# check_assistant_api_fields_no_internal_notes() above also uses -- that
# would risk a hard-gate failure on the 4 main datasets from a pattern
# never tested against them. Promote it there too once someone runs this
# shape against those datasets and triages whatever it finds.
_PROSE_VERIFICATION_MARKER_RE = re.compile(r"\b[A-Z]{4,}(?:-[A-Z]+)?\s+20\d\d-\d\d-\d\d\b")

_FIRM_MOBILITY_CONDITION_KEYS = ("attest_exemption", "physical_office_trigger", "peer_review_conditions_permit")


def collect_firm_mobility_internal_note_candidates(repo_root: Path) -> list[str]:
    path = repo_root / "worker" / "src" / "firm_mobility_rules.json"
    if not path.exists():
        return [f"[GATE-16] {path} not found -- firm_mobility.ts imports this dataset, this check can't verify it"]
    data = json.loads(path.read_text(encoding="utf-8"))
    findings: list[str] = []
    for state_slug, state_obj in data.items():
        if not isinstance(state_obj, dict):
            continue
        for condition_key in _FIRM_MOBILITY_CONDITION_KEYS:
            condition = state_obj.get(condition_key)
            if not isinstance(condition, dict):
                continue
            val = condition.get("notes")
            if not isinstance(val, str) or not val:
                continue
            # One finding per FIELD, not per pattern -- a field tripping two
            # patterns (e.g. a dated-parenthetical AND a URL, both common on
            # the same "RESOLVED 2026-08-17: ...read at example.gov" prose
            # shape) is one thing for a human to read and judge, not two.
            hits: list[str] = []
            first_match_pos: int | None = None
            for pat, label in (
                (_PROSE_EDITORIAL_HISTORY_RE, "internal editorial-history phrasing"),
                (_PROSE_VERIFICATION_MARKER_RE, "ALLCAPS-word+date verification marker (LEAK-5 shape)"),
                (_PROSE_FINDING_ID_RE, "internal finding-ID shape"),
                (_PROSE_TRACKER_REF_RE, "internal tracker reference"),
                (_PROSE_SNAKE_CASE_RE, "snake_case identifier"),
                (_PROSE_INTERNAL_NAME_RE, "internal fleet name (LB-1 shape)"),
                (_PROSE_DATED_PAREN_RE, "dated-parenthetical shape (may be a legitimate as-of date, read it)"),
                (_PROSE_URL_RE, "embedded URL (verify it's sourcing transparency, not a repointing note)"),
            ):
                pm = pat.search(val)
                if pm and pm.group(0) not in _PROSE_FINDING_ID_ALLOWLIST and pm.group(0) not in _PROSE_SNAKE_CASE_ALLOWLIST:
                    hits.append(f"{label} '{pm.group(0)}'")
                    if first_match_pos is None:
                        first_match_pos = pm.start()
            if hits:
                snippet = val[max(0, (first_match_pos or 0) - 60): (first_match_pos or 0) + 90].strip()
                findings.append(
                    f"[{state_slug}.{condition_key}.notes] {'; '.join(hits)} -- ...{snippet}... "
                    f"(this field is served directly by /firm/mobility/* -- see GATE-16, 2026-09-19)"
                )
    return findings


# SEC-66: the 5 prose fields mobility.ts sends to /api/assistant/mobility and /firm/mobility/check.
# flux_note, notes, data_gap_note and verification_history sit beside them on the same rows and are
# internal. confidence and equivalence_test are enums, so they are left out on purpose. Keep in step
# with mobility.ts by hand, same as _ASSISTANT_API_FIELDS_BY_DATASET.
_MOBILITY_SERVED_PROSE_FIELDS = (
    "flux_summary",
    "individual_criteria_ambiguity_note",
    "individual_criteria_grandfather_note",
    "individual_criteria_pathways[]",
    "citation",
)


def collect_mobility_internal_note_candidates(repo_root: Path) -> list[str]:
    """SEC-66. mobility_rules.json has no data/ copy, so a _ASSISTANT_API_FIELDS_BY_DATASET key would
    hard-error on a missing path. This is the sibling collector, rooted at worker/src/ like the firm
    one above and using the same 8 patterns. A structural problem comes back tagged [SEC-66][STRUCTURE]
    so the hard gate can fail on it: a renamed field would otherwise screen nothing and still pass."""
    path = repo_root / "worker" / "src" / "mobility_rules.json"
    if not path.exists():
        return [f"[SEC-66][STRUCTURE] {path} not found -- mobility.ts imports this dataset, this check can't verify it"]
    records = json.loads(path.read_text(encoding="utf-8")).get("records")
    if not isinstance(records, list) or not records:
        return [f"[SEC-66][STRUCTURE] {path} has no records list -- this check can't verify it"]
    findings: list[str] = []
    for field in _MOBILITY_SERVED_PROSE_FIELDS:
        if not any(_served_strings(r, field) for r in records if isinstance(r, dict)):
            findings.append(f"[SEC-66][STRUCTURE] no record has a value for {field} -- renamed? this screen would cover nothing")
    for r in records:
        if not isinstance(r, dict):
            continue
        record_id = r.get("state_slug") or r.get("id") or "?"
        for field in _MOBILITY_SERVED_PROSE_FIELDS:
            for val in _served_strings(r, field):
                for pat, label in (
                    (_PROSE_EDITORIAL_HISTORY_RE, "internal editorial-history phrasing"),
                    (_PROSE_VERIFICATION_MARKER_RE, "ALLCAPS-word+date verification marker (LEAK-5 shape)"),
                    (_PROSE_FINDING_ID_RE, "internal finding-ID shape"),
                    (_PROSE_TRACKER_REF_RE, "internal tracker reference"),
                    (_PROSE_SNAKE_CASE_RE, "snake_case identifier"),
                    (_PROSE_INTERNAL_NAME_RE, "internal fleet name (LB-1 shape)"),
                    (_PROSE_DATED_PAREN_RE, "dated-parenthetical shape (may be a legitimate as-of date, read it)"),
                    (_PROSE_URL_RE, "embedded URL (verify it's sourcing transparency, not a repointing note)"),
                ):
                    pm = pat.search(val)
                    if pm and pm.group(0) not in _PROSE_FINDING_ID_ALLOWLIST and pm.group(0) not in _PROSE_SNAKE_CASE_ALLOWLIST:
                        snippet = val[max(0, pm.start() - 60): pm.end() + 90].strip()
                        findings.append(f"[{record_id}.{field}] {label} '{pm.group(0)}' -- ...{snippet}... "
                                        f"(served directly by /api/assistant/mobility -- see SEC-66)")
    return findings


def check_mobility_verification_marker_leak(repo_root: Path) -> list[str]:
    """Hard half of SEC-66: the same split as the firm twin below. The verification marker and any
    structural problem fail the gate; the other 7 patterns stay advisory until each is triaged."""
    return [f for f in collect_mobility_internal_note_candidates(repo_root)
            if "ALLCAPS-word+date verification marker" in f or f.startswith("[SEC-66][STRUCTURE]")]


def print_mobility_internal_notes_advisory(repo_root: Path) -> None:
    print("\n--- mobility-internal-notes advisory (verification marker + structure are a HARD gate -- see "
          "check_mobility_verification_marker_leak(); the rest don't affect gate exit code) ---")
    findings = collect_mobility_internal_note_candidates(repo_root)
    if not findings:
        print("PASS -- no internal-marker candidates in worker/src/mobility_rules.json's served prose fields.")
        return
    print(f"{len(findings)} candidate(s) -- READ EACH ONE:")
    for f in findings:
        print(f"  {f}")


def check_firm_mobility_verification_marker_leak(repo_root: Path) -> list[str]:
    """LEAK-5's marker promoted from advisory to hard gate (2026-09-23,
    orchestrator_20260919_promote_shape_rule_and_gate_reg_change_events.md
    item 1). AuditLab measured this before asking: 0 hits across the 4
    already-hard-gated datasets (both data/ and worker/src/ copies), 0
    hits across all 246 rendered docs/**/index.html files, 0 hits on
    firm_mobility_rules.json post-fix -- promoting breaks nothing today.
    Scoped to JUST this one pattern out of the 7
    collect_firm_mobility_internal_note_candidates() checks -- the other
    6 (editorial-history phrasing, finding-ID shapes, tracker refs,
    snake_case, dated-parentheticals, embedded URLs) keep their own
    measured ~1/16 false-positive rate and stay advisory-only until each
    is individually triaged the way this one was."""
    return [f for f in collect_firm_mobility_internal_note_candidates(repo_root) if "ALLCAPS-word+date verification marker" in f]


def print_firm_mobility_internal_notes_advisory(repo_root: Path) -> None:
    print("\n--- firm-mobility-internal-notes advisory (the verification-marker pattern is now a HARD "
          "gate above -- see check_firm_mobility_verification_marker_leak(); the other 6 patterns "
          "below still don't affect gate exit code) ---")
    findings = collect_firm_mobility_internal_note_candidates(repo_root)
    if not findings:
        print("PASS -- no internal-marker candidates found in worker/src/firm_mobility_rules.json's notes fields.")
        return
    print(f"{len(findings)} candidate(s) -- READ EACH ONE, this pattern has real false positives (LOW confirmed-leak rate: ~1/16 in GATE-16's own baseline sweep):")
    for f in findings:
        print(f"  {f}")


# AuditLab's own proactive sweep (2026-08-27, following LEAK-4's "a render
# fix is half a fix" lesson): enumerated all 26 DR_* globals embedded across
# every built page and found one more of the same shape -- DR_CPE_REQUIREMENTS
# (embedded on /firm-dashboard/ and /my/) emits `carryover_note`, a value
# COMPUTED by generate.py (cpe_requirements_json's own construction: the raw
# cpe_hours.json record's `notes` field, copied verbatim whenever it mentions
# "carry") rather than read from any dataset file directly. That derivation
# detail is exactly why AuditLab's own suggested fix location (adding
# "carryover_note" to _ASSISTANT_API_FIELDS_BY_DATASET["cpe_hours.json"])
# would not actually have worked -- that check reads data/cpe_hours.json's
# raw records, and carryover_note is never a key there, only in the BUILT
# blob -- confirmed by checking generate.py's derivation code, not assumed.
# Zero of 51 records currently populate it with anything unsafe (it can only
# ever equal `notes`, which the check above DOES cover), but that's an
# implementation detail of TODAY's derivation, not a structural guarantee --
# the durable fix is scanning the actual shipped blob directly, same
# technique as check_calculator_widget_data_no_internal_notes() above,
# rather than trusting a field-name mapping that could silently stop holding.
_CPE_REQUIREMENTS_BLOB_RE = re.compile(r"DR_CPE_REQUIREMENTS=(\{.*?\});", re.DOTALL)
_CPE_REQUIREMENTS_NOTE_VALUE_RE = re.compile(r'(?:data_gap_note|carryover_note):"((?:[^"\\]|\\.)*)"')


def check_cpe_requirements_blob_no_internal_notes(html_files: list[Path]) -> list[str]:
    target_pages = [f for f in html_files if f.parent.name in ("firm-dashboard", "my") and f.name == "index.html"]
    if not target_pages:
        return ["[SHAPE] neither docs/firm-dashboard/index.html nor docs/my/index.html found -- have these pages moved or been renamed?"]
    errors: list[str] = []
    for f in target_pages:
        html_text = f.read_text(encoding="utf-8")
        m = _CPE_REQUIREMENTS_BLOB_RE.search(html_text)
        if not m:
            errors.append(f"[SHAPE][{f}] could not locate the DR_CPE_REQUIREMENTS blob -- widget markup changed, update this check's regex")
            continue
        blob = m.group(1)
        note_values = _CPE_REQUIREMENTS_NOTE_VALUE_RE.findall(blob)
        if not note_values:
            errors.append(f"[SHAPE][{f}] found the DR_CPE_REQUIREMENTS blob but zero data_gap_note/carryover_note values in it -- widget data shape changed, update this check's regex (a silent zero here would hide every future leak)")
            continue
        for note_js in note_values:
            note = note_js.encode().decode("unicode_escape")
            for pat, label in (
                (_PROSE_EDITORIAL_HISTORY_RE, "internal editorial-history phrasing"),
                (_PROSE_VERIFICATION_MARKER_RE, "ALLCAPS-word+date verification marker (LEAK-5 shape)"),
                (_PROSE_FINDING_ID_RE, "internal finding-ID shape"),
                (_PROSE_TRACKER_REF_RE, "internal tracker reference"),
                (_PROSE_SNAKE_CASE_RE, "snake_case identifier"),
            ):
                pm = pat.search(note)
                if pm and pm.group(0) not in _PROSE_FINDING_ID_ALLOWLIST and pm.group(0) not in _PROSE_SNAKE_CASE_ALLOWLIST:
                    snippet = note[max(0, pm.start() - 60): pm.end() + 90].strip()
                    errors.append(
                        f"[SHAPE][{f}] {label} '{pm.group(0)}' in a DR_CPE_REQUIREMENTS note field -- "
                        f"...{snippet}... (this JSON-in-<script> blob is invisible to "
                        f"check_prose_leak_shapes()'s <script>-stripping prose scan)"
                    )
    return errors


# ERR-1 (AuditLab, 2026-08-20, orchestrator-approved 19:25 MDT): the "Mark
# renewed" 400 error told a CPA to "Re-add them (POST /firm/licenses)" --
# same leak family as GATE-5 (internal vocabulary reaching a customer), but a
# different surface: Worker error strings, not generated HTML, so the
# title/alt/aria-label fix above doesn't reach it and no prior gate scanned
# it. This is a lightweight sibling check over `error: "..."` literals in
# index.ts for a raw HTTP verb or an internal API path -- the same shape that
# instance had.
_WORKER_ERROR_STRING_RE = re.compile(r'error:\s*"((?:[^"\\]|\\.)*)"')
_WORKER_ERROR_API_LEAK_RE = re.compile(r"\b(?:GET|POST|PUT|PATCH|DELETE)\s+/\S*|/[a-zA-Z][a-zA-Z0-9_-]*/[a-zA-Z][a-zA-Z0-9_/-]*")


def check_worker_error_strings_no_api_internals(repo_root: Path) -> list[str]:
    path = repo_root / "worker" / "src" / "index.ts"
    if not path.exists():
        # GATE-19 (AuditLab, 2026-08-29): was a truly silent skip, unlike
        # every sibling worker/-tree check -- announced now, matching them.
        print("  (skipping worker-error-strings check -- worker/ tree not present in this checkout)")
        return []
    source = path.read_text(encoding="utf-8")
    errors = []
    for m in _WORKER_ERROR_STRING_RE.finditer(source):
        message = m.group(1)
        if "http://" in message or "https://" in message:
            continue  # a linked/quoted URL is a legitimate citation, not a route leak
        leak = _WORKER_ERROR_API_LEAK_RE.search(message)
        if leak:
            line_no = source.count("\n", 0, m.start()) + 1
            errors.append(
                f"[ERR][{path}:{line_no}] user-facing error string contains an API path/verb "
                f"{leak.group(0)!r} -- {message!r}. A customer has no concept of our routes; "
                f"reword to describe the remedy in plain English (match the register of the "
                f"neighbouring error strings in the same handler)."
            )
    return errors


# GATE-21 (AuditLab, 2026-09-09): REPO-1 -> SEC-4 (2026-08-20) -> SEC-5
# (2026-09-09) are the same class of defect three times over: a secret-file
# path constant joined straight off REPO_ROOT with no escaping `.parent`,
# landing inside this PUBLIC repo where the next `git add -A` ships it. Each
# occurrence was caught by a human reader, never by a check.
#
# 2026-09-09 (SEC-6, same day): the first version of this check (name-gated
# on KEY/SECRET/TOKEN/CRED, counting literal ".parent" tokens on the secret
# line only) had 3 fixture-proven bypasses: (1) it trusted REPO_ROOT to
# always equal the true repo root and only counted .parent hops on the
# SECRET line itself, so a file nested one directory deeper than
# scripts/*.py or reminders/*.py could define its own REPO_ROOT one hop
# short and still resolve inside the repo undetected; (2) it only walked
# scripts/ and reminders/, missing generate.py/i18n.py/social/*.py entirely;
# (3) the KEY|SECRET|TOKEN|CRED name gate meant a variable named
# SENDGRID_PATH -- SEC-5's own real shape, renamed -- would never match.
# Rewritten to close all three: match on the RHS shape regardless of
# variable name, filter to dotfile/secret-extension literals instead (drops
# the name allowlist without reintroducing the I18N_PATH false positive,
# since an ordinary tracked source file is never a dotfile or a
# .key/.token/.env/.pem/.p12/.cred), actually RESOLVE the path against the
# file's own real filesystem location (not a token count) and test true
# containment, and walk `git ls-files '*.py'` instead of two hardcoded
# directories so a new script can't quietly sit outside the swept set.
_SECRET_PATH_ASSIGN_RE = re.compile(
    r"^[ \t]*(\w+)\s*=\s*"
    r"REPO_ROOT((?:\s*\.\s*parent)*)\s*/\s*(.+?)\s*(?:#.*)?$",
    re.MULTILINE,
)
_REPO_ROOT_DEF_RE = re.compile(
    r"\bREPO_ROOT\s*=\s*(?:pathlib\s*\.\s*)?Path\(\s*__file__\s*\)"
    r"(?:\s*\.\s*resolve\(\s*\))?((?:\s*\.\s*parent)*)"
)
_QUOTED_PATH_SEGMENT_RE = re.compile(r"""["']([^"']+)["']""")
_SECRET_EXTENSIONS = {".key", ".token", ".env", ".pem", ".p12", ".cred"}


def _looks_secret(segments: list[str]) -> bool:
    return any(
        seg.startswith(".") or Path(seg).suffix.lower() in _SECRET_EXTENSIONS
        for seg in segments
    )


def check_no_secret_paths_resolve_inside_repo(repo_root: Path) -> list[str]:
    errors = []
    git = shutil.which("git")
    if not git:
        return [f"[ERR] git not found on PATH -- cannot enumerate tracked .py files for the secret-path check."]
    result = subprocess.run(
        [git, "ls-files", "*.py"], cwd=repo_root, capture_output=True, text=True,
    )
    tracked = [repo_root / line for line in result.stdout.splitlines() if line.strip()]
    for path in sorted(tracked):
        if not path.exists():
            continue
        source = path.read_text(encoding="utf-8")
        root_def = _REPO_ROOT_DEF_RE.search(source)
        for m in _SECRET_PATH_ASSIGN_RE.finditer(source):
            var_name, parent_hops, rest = m.groups()
            segments = _QUOTED_PATH_SEGMENT_RE.findall(rest)
            if not _looks_secret(segments):
                continue  # not a dotfile / secret-extension literal -- not this class
            line_no = source.count("\n", 0, m.start()) + 1
            rel_path = "/".join(segments) if segments else None
            if root_def is None:
                # REPO_ROOT is used but never defined via the standard
                # Path(__file__)...parent chain in this file (imported from
                # elsewhere, or a different construction) -- can't resolve
                # it against the real filesystem, so flag for a human
                # rather than silently pass.
                errors.append(
                    f"[ERR][{path}:{line_no}] {var_name} is built from REPO_ROOT / "
                    f"{rel_path!r} (looks like a secret path), but this file never "
                    f"defines REPO_ROOT via the standard "
                    f"'Path(__file__).resolve().parent.parent' shape -- cannot verify "
                    f"where it resolves. Verify manually, or define REPO_ROOT locally "
                    f"so this check can."
                )
                continue
            total_hops = root_def.group(1).count("parent") + parent_hops.count("parent")
            file_abs = path.resolve()
            parents = file_abs.parents
            if total_hops >= len(parents):
                # SEC-7 (SecurityLab, 2026-09-09): more .parent hops than the
                # real path has ancestors used to raise an unhandled
                # IndexError, crashing the whole gate instead of failing
                # clean -- reachable on any checkout shallower than this
                # one's, with fewer hops needed to trigger it. That many
                # hops walks above the filesystem root, which is certainly
                # outside the repo -- treat it as such rather than crash.
                continue
            resolved_root = parents[total_hops - 1] if total_hops >= 1 else file_abs
            resolved = (resolved_root / "/".join(segments)) if segments else resolved_root
            resolved = resolved.resolve() if resolved.exists() else Path(str(resolved))
            repo_root_resolved = repo_root.resolve()
            inside_repo = repo_root_resolved == resolved or repo_root_resolved in resolved.parents
            if not inside_repo:
                continue  # genuinely escapes the repo -- fine
            ignored = False
            if rel_path and git:
                check = subprocess.run([git, "check-ignore", "-q", rel_path], cwd=repo_root)
                ignored = check.returncode == 0
            if ignored:
                continue
            errors.append(
                f"[ERR][{path}:{line_no}] {var_name} resolves to {resolved} -- INSIDE "
                f"this public repo (repo root {repo_root_resolved}), and no .gitignore "
                f"rule covers {rel_path!r}. Escape it with enough .parent hops to clear "
                f"the repo root (see reminders/run_live_selftest.py's own KEY_PATH) or "
                f"add a .gitignore rule for it. Same class as REPO-1/SEC-4/SEC-5."
            )
    return errors


# GATE-22 (AuditLab, 2026-09-09): check_no_secret_paths_resolve_inside_repo()
# (GATE-21/SEC-6) matches Python SOURCE SHAPE -- and each fix so far has
# closed one shape while a new one appeared (GATE-21 -> SEC-6 -> this, three
# times in one evening: .joinpath()/Path(REPO_ROOT, ...) construction, an
# indirect variable holding the filename, and an ordinary-looking stem like
# "sendgrid_credentials.json" all evade a source-shape match). The invariant
# that actually matters isn't how a path is spelled in Python -- it's
# whether an unignored, untracked, credential-shaped file sits in the
# working tree at all, since that is exactly and only what `git add -A` can
# ship to this public repo. Checking the filesystem directly is invariant to
# how the path was constructed, or whether it was constructed in Python at
# all (a manually-copied file needs no code to become a real exposure).
_SECRET_FILENAME_STEM_RE = re.compile(r"(key|secret|credential|token)", re.IGNORECASE)

# GATE-23 (AuditLab, 2026-09-09): the filename check above still allowlisted
# by NAME -- key/secret/credential/token, a leading dot, or a fixed
# extension set -- the same defect shape as MISS 4 and MISS A one layer
# down: `id_rsa` (no dot, no matching extension, no matching stem, the most
# standard secret filename there is) sailed through untouched. AuditLab's
# own fix (SEC-7's parallel proposal): invert it. The dangerous-name space
# is unbounded and grows a new evasion every time someone names a secret
# file differently; the ordinary-content-file extension space used by this
# repo is small, known, and closed. So: keep the existing name/stem/dotfile
# triggers (they still catch e.g. credentials.json, whose .json extension
# is otherwise perfectly ordinary), but ALSO flag any file whose extension
# isn't on the known-benign list at all -- which is what actually catches
# `id_rsa` and the next unnamed-yet secret filename, without guessing what
# it will be called.
_BENIGN_EXTENSIONS = {
    ".py", ".md", ".html", ".css", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".mts",
    ".json", ".csv", ".sql", ".txt", ".xml", ".yml", ".yaml", ".toml", ".lock",
    ".png", ".jpg", ".jpeg", ".gif", ".svg", ".ico", ".woff", ".woff2", ".ttf",
    ".pdf", ".mp4",
}
# Legitimate tracked files with no extension at all -- an allowlist here has
# to be an exact-name match, since "no extension" is otherwise indistinguishable
# from `id_rsa`/`credentials`/a bare API token dropped in a file.
_BENIGN_EXACT_NAMES = {
    ".gitignore", ".nojekyll", ".editorconfig", "CNAME", "LICENSE",
    ".last_deploy_commit",
}

# GATE-23 follow-up, same day: `service_account.json` (a real, common GCP
# credential-file convention -- this fleet has one, `.gsc_service_account.json`,
# a directory above this repo) has no dot prefix, an ordinary .json
# extension, and a stem containing none of key/secret/credential/token, so
# it passes every name-based check above untouched -- proven by the same
# fixture pass that verified the rest of this check. Adding "service_account"
# to the stem regex would still be one more name guess. Content is the
# actual invariant for this shape: a GCP/Firebase service-account key JSON
# always carries a small, fixed set of field names. Sniff for those instead
# of the filename, for every untracked .json file regardless of name.
_JSON_CREDENTIAL_MARKERS = ('"private_key"', '"client_email"', '"private_key_id"')


def _json_looks_like_credential(path: Path) -> bool:
    try:
        head = path.read_text(encoding="utf-8", errors="ignore")[:4096]
    except OSError:
        return False
    return any(marker in head for marker in _JSON_CREDENTIAL_MARKERS)


def _secret_filename_reason(name: str, full_path: Path | None = None) -> str | None:
    """None if `name` doesn't look secret; otherwise a short tag for why.

    AuditLab (GATE-21v3 + SEC-7/GATE-23 re-verify, 2026-09-09) measured this
    gate against the repo's own real conventions: every extension the repo
    actually uses is already in _BENIGN_EXTENSIONS, so the deny-by-default
    extension rule produces zero friction here -- but the STEM regex alone
    flags real, ordinary tracked-style names in normal dev iteration (a
    migration like `0014_refresh_token_ttl.sql`, a script like
    `set_and_verify_new_secret.py`) with the same generic "credential-shaped"
    wording used for an actual `id_rsa`. Both reviewers independently
    recommended distinguishing the two rather than filing it as a new gap:
    the tag lets the caller word a stem-only, benign-extension hit as a
    lighter "rename or commit it" nudge instead of the full secret warning.
    """
    if name in _BENIGN_EXACT_NAMES:
        return None
    if name.startswith("."):
        return "dotfile"
    suffix = Path(name).suffix.lower()
    if suffix in _SECRET_EXTENSIONS:
        return "secret-extension"
    stem_match = _SECRET_FILENAME_STEM_RE.search(Path(name).stem)
    if suffix not in _BENIGN_EXTENSIONS:
        return "unrecognized-extension"  # deny by default, not by name guess
    if stem_match:
        return "stem-match-only"  # benign extension; only the name looks credential-ish
    if suffix == ".json" and full_path is not None and _json_looks_like_credential(full_path):
        return "json-content"  # content says credential even though the name doesn't
    return None


def _looks_like_secret_filename(name: str, full_path: Path | None = None) -> bool:
    return _secret_filename_reason(name, full_path) is not None


_CLAUDE_ATTRIBUTION_RE = re.compile(
    r"Co-Authored-By:\s*Claude"
    r"|Generated with \[?Claude Code\]?"
    r"|Assisted-By:\s*Claude"
    r"|Claude-Session:"
    r"|noreply@anthropic\.com"
    r"|claude\.ai/code",
    re.IGNORECASE,
)


def check_no_claude_attribution_in_commit_history(repo_root: Path) -> list[str]:
    """ATTR-5 (AuditLab, 2026-10-05): this repo IS the live public site
    (RavenLineFleet/deadlineradar) -- a Claude Code attribution footer in a
    commit message is visible to anyone browsing the public history, the
    same exposure class as a leaked fleet codename (see LB-1 immediately
    above). A force-push rewriting published commits is its own hazard
    (orphans anything keyed off the old SHAs -- deploy markers, downstream
    clones, reflog/backup residue -- and is hard to fully undo if mishandled)
    and is NOT a routine fix for this: the 2026-10-05 rewrite that cleared
    87 pre-existing commits was a one-off Devin-approved exception, not a
    standing policy to repeat. The standing fix is prevention -- this gate
    plus the commit-msg hook below -- not erasure. This is a forward-looking
    gate on NEW commits only -- checks commits not yet on origin/main
    (falling back to the last 20 on HEAD if there's no local origin/main to
    diff against, e.g. a fresh clone or a detached checkout) -- paired with a
    commit-msg hook that catches the same patterns before the commit is even
    made."""
    git = shutil.which("git")
    if not git:
        return ["[ERR] git not found on PATH -- cannot scan commit messages for Claude attribution."]
    range_spec = "origin/main..HEAD"
    probe = subprocess.run(
        [git, "rev-parse", "--verify", "origin/main"], cwd=repo_root, capture_output=True, text=True,
    )
    if probe.returncode != 0:
        range_spec = "-20"  # no local origin/main ref -- fall back to a bounded recent window
    result = subprocess.run(
        [git, "log", range_spec, "--format=%H%x00%B%x03"], cwd=repo_root, capture_output=True, text=True,
    )
    if result.returncode != 0:
        return [f"[ERR] `git log {range_spec}` failed -- cannot scan commit messages for Claude attribution: {result.stderr.strip()[:200]}"]
    errors: list[str] = []
    for entry in result.stdout.split("\x03"):
        entry = entry.strip("\n")
        if not entry or "\x00" not in entry:
            continue
        sha, msg = entry.split("\x00", 1)
        m = _CLAUDE_ATTRIBUTION_RE.search(msg)
        if m:
            errors.append(
                f"[ATTR-5][{sha[:9]}] commit message carries a Claude Code attribution marker "
                f"'{m.group(0)}' -- this repo is the live public site, visible to anyone browsing "
                f"its history. Fix going forward with a new commit -- a history rewrite needs "
                f"Devin's explicit go (force-push hazard); prevention, not erasure, is the standing fix."
            )
    return errors


_SKIPPED_CHECKS: list[str] = []


def check_installed_git_hooks_match_head(repo_root: Path) -> list[str]:
    """PROC-19 (AuditLab, 2026-11-03): core.hooksPath points every worktree at ONE checkout's
    scripts/git-hooks/, and that checkout sits far behind origin/main, so the PROC-18 pre-push
    (pytest before preship) exists there only as a dirty working-tree file. A checkout -- ./
    reset --hard/stash in that tree silently restores the PROC-4-only hook (a pull fails safe:
    origin/main modifies the same path, so it aborts on the dirty file); pushes still pass (preship
    still runs) and the 476-test suite never reads the installed copy. This check runs on that
    surviving PROC-4 limb, so a reverted or stale installed hook fails the very next push.
    Compares every tracked file under HEAD:scripts/git-hooks/ against the installed copy by blob
    id (`hash-object --path` applies the same autocrlf/attr filters as `git add`, so a CRLF
    checkout of identical text still matches). Skipped inside the nightly reverify job
    (DR_REVERIFY_JOB=1): that job runs pytest itself, so a stale hook opens no gap there, and
    failing it would burn a data-staleness day over a hook only human pushes depend on.

    PROC-29 / SEC-102 (SecurityLab+AuditLab, 2026-11-15): a HEAD-only comparison is blind when
    HEAD itself is behind -- installed == HEAD:{rel} reads clean while both are older than
    origin/main (48 of 97 worktrees), and a hook HEAD doesn't track is never examined (10 more).
    So the name set is HEAD union origin/main, and installed == HEAD is accepted only if it also
    equals origin/main:{rel} or HEAD contains origin/main (a branch legitimately ahead with a new
    hook). The skip is disclosed in the gate's output, never printed as a PASS (limb 2)."""
    if os.environ.get("DR_REVERIFY_JOB") == "1":
        _SKIPPED_CHECKS.append("installed-git-hook check (PROC-19/20/29) -- DR_REVERIFY_JOB=1")
        return []
    git = shutil.which("git")
    if not git:
        return ["[ERR] git not found on PATH -- cannot verify the installed git hooks (PROC-19)."]

    def run(*args: str) -> subprocess.CompletedProcess:
        return subprocess.run([git, *args], cwd=repo_root, capture_output=True, text=True)

    hooks_cfg = run("config", "--get", "core.hooksPath")
    if hooks_cfg.returncode != 0 or not hooks_cfg.stdout.strip():
        return ["[PROC-19] core.hooksPath is not set -- the repo's pre-push gate (pytest + this "
                "script) never runs on push. Install: git config core.hooksPath <checkout>/scripts/git-hooks"]
    hooks_dir = Path(hooks_cfg.stdout.strip())
    if not hooks_dir.is_absolute():
        hooks_dir = repo_root / hooks_dir
    tracked = run("ls-tree", "--name-only", "HEAD", "scripts/git-hooks/")
    head_names = {Path(n).name for n in tracked.stdout.split() if n}
    if tracked.returncode != 0 or not head_names:
        return [f"[ERR] `git ls-tree HEAD scripts/git-hooks/` returned nothing -- cannot verify "
                f"the installed git hooks (PROC-19): {tracked.stderr.strip()[:200]}"]
    has_upstream = run("rev-parse", "--verify", "-q", "origin/main^{commit}").returncode == 0
    up_names: set[str] = set()
    if has_upstream:
        up_names = {Path(n).name for n in
                    run("ls-tree", "--name-only", "origin/main", "scripts/git-hooks/").stdout.split() if n}
    # HEAD contains origin/main => this tree is current or ahead, so its own hook is authoritative.
    head_current = (not has_upstream or
                    run("merge-base", "--is-ancestor", "origin/main", "HEAD").returncode == 0)
    errors: list[str] = []
    for name in sorted(head_names | up_names):
        rel = f"scripts/git-hooks/{name}"
        installed = hooks_dir / name
        if not installed.is_file():
            who = "HEAD" if name in head_names else "origin/main"
            errors.append(f"[PROC-19] installed hook missing: core.hooksPath has no '{name}', but {who} "
                          f"tracks {rel} -- that gate does not run.")
            continue
        want = run("rev-parse", "--verify", "-q", f"HEAD:{rel}").stdout.strip() if name in head_names else ""
        got = run("hash-object", "--path", rel, str(installed)).stdout.strip()
        upstream_blob = (run("rev-parse", "--verify", "-q", f"origin/main:{rel}").stdout.strip()
                         if name in up_names else "")
        if want and got == want and upstream_blob and got != upstream_blob and not head_current:
            errors.append(
                f"[PROC-29] installed hook '{name}' (blob {got[:9]}) matches this checkout's HEAD, but "
                f"HEAD is behind origin/main and origin/main:{rel} is blob {upstream_blob[:9]} -- the hook "
                f"git runs on push is stale. Refresh core.hooksPath from origin/main:{rel} and rebase "
                f"this branch onto origin/main."
            )
            continue
        if not want and upstream_blob and got != upstream_blob:
            errors.append(
                f"[PROC-29] installed hook '{name}' (blob {got[:9] or '?'}) != origin/main:{rel} (blob "
                f"{upstream_blob[:9]}), and this HEAD does not track {rel} at all -- the hook git runs on "
                f"push is not origin/main's. Refresh core.hooksPath from origin/main:{rel}."
            )
            continue
        if not want or not got or want != got:
            # PROC-20: hooksPath is ONE dir shared by every worktree. If the installed copy already
            # equals origin/main's, this branch is the stale side -- copying its older hook in would
            # reopen the PROC-18/19 gap for every other worktree. Say rebase, not copy.
            upstream = upstream_blob
            if got and upstream and got == upstream:
                errors.append(
                    f"[PROC-20] this branch's {rel} (blob {want[:9] or '?'}) predates the installed "
                    f"hook (blob {got[:9]} == origin/main). Rebase this branch onto origin/main. Do "
                    f"NOT copy this tree's older hook into core.hooksPath -- it is shared by every worktree."
                )
                continue
            errors.append(
                f"[PROC-19] installed hook '{name}' (blob {got[:9] or '?'}) != HEAD:{rel} (blob "
                f"{want[:9] or '?'}) -- the hook git actually runs on push is not the one this tree "
                f"ships (reverted by a checkout/reset/stash in the core.hooksPath checkout, or "
                f"edited without copying). Fix: "
                + (f"copy {rel} from this tree into the core.hooksPath dir." if head_current else
                   f"this HEAD is behind origin/main, so copy origin/main:{rel} (not this tree's) into "
                   f"the core.hooksPath dir and rebase this branch.")
            )
    # SEC-103 (SecurityLab+AuditLab, 2026-11-15): git executes EVERY file in core.hooksPath, not just
    # the tracked names above, so an added hook neither tree tracks was invisible from all 100
    # worktrees (the untracked-secret check saw it only from the hooksPath checkout, and one
    # uncommitted .gitignore line hid it there too). Enumerate the dir itself, independent of repo_root.
    if hooks_dir.is_dir():
        for p in sorted(hooks_dir.iterdir()):
            if p.is_file() and p.name not in (head_names | up_names):
                errors.append(f"[PROC-29] core.hooksPath contains '{p.name}', which neither HEAD nor "
                              f"origin/main tracks under scripts/git-hooks/ -- git executes every file "
                              f"in that dir. Remove it, or commit it to origin/main.")
    return errors


def check_no_untracked_secret_looking_files(repo_root: Path) -> list[str]:
    git = shutil.which("git")
    if not git:
        return ["[ERR] git not found on PATH -- cannot check for untracked secret-looking files."]
    result = subprocess.run(
        # --untracked-files=all: without it, an entirely-untracked directory
        # collapses to one "??" line for the directory itself, so a secret
        # file sitting inside one (e.g. a scratch dir nobody `git add`ed
        # yet) would never be individually examined below.
        [git, "status", "--porcelain", "--untracked-files=all"],
        cwd=repo_root, capture_output=True, text=True,
    )
    errors = []
    for line in result.stdout.splitlines():
        # Plain `git status --porcelain` never lists an ignored path, so
        # every "??" (untracked) entry here is also NOT covered by
        # .gitignore -- exactly the set a future `git add -A` would pick up.
        status, _, rel = line.partition(" ")
        if status != "??":
            continue
        rel = rel.strip().strip('"')
        name = Path(rel.rstrip("/")).name
        reason = _secret_filename_reason(name, repo_root / rel)
        if reason == "stem-match-only":
            # Ordinary extension (already known-benign); the name alone
            # contains key/secret/credential/token -- plausibly a real
            # migration or script following this repo's own naming (see
            # 0013_login_token_purpose.sql, set_and_verify_assistant_secret.py),
            # not a leaked file. Lighter wording, still blocks -- fail
            # closed either way -- but doesn't cry wolf.
            errors.append(
                f"[ERR][{repo_root / rel}] untracked file's name contains "
                f"key/secret/credential/token, but its extension is an ordinary, "
                f"already-recognized one -- likely a real file (a migration, a script) "
                f"rather than a leaked secret. `git add` it if so, or rename it if this "
                f"is genuinely a credential file that needs to stay out of the repo."
            )
        elif reason is not None:
            errors.append(
                f"[ERR][{repo_root / rel}] untracked, un-gitignored path with a "
                f"credential-shaped (or unrecognized-extension) name sits inside this "
                f"PUBLIC repo's working tree -- a future `git add -A` would ship it. If "
                f"it's a real secret, move it outside the repo (see "
                f"reminders/run_live_selftest.py's own KEY_PATH convention -- two "
                f"directories up) or add a .gitignore rule; if it's a false positive "
                f"(an ordinary file whose extension just isn't on the known-benign "
                f"list yet), add the extension to _BENIGN_EXTENSIONS in this file."
            )
    return errors


def check_stylesheet_integrity(html_files: list[Path], docs_dir: Path) -> list[str]:
    """Catch a TRUNCATED stylesheet -- the worst silent failure this site has.

    On 2026-07-31 a block of Python `#` comments was inserted INTO generate.py's
    PAGE_CSS string. `#` is not a CSS comment, so every browser stopped parsing
    at that point and dropped ~400 of ~413 rules on EVERY page. The site
    rendered as unstyled HTML.

    What makes it worth a permanent check rather than a lesson: it defeated the
    verification too. A 55-page geometry audit passed clean immediately
    afterwards, because with no CSS there were no grid columns to be crushed
    and nothing to overflow. The audit was measuring a page with no layout at
    all and reporting success. A check that can pass BECAUSE the thing under
    test is missing is worse than no check.

    So: assert the shipped CSS contains nothing that a CSS parser will choke
    on, and that the stylesheet still ends where a complete one should.

    Page-weight audit (2026-08-27): PAGE_CSS moved from an inline <style>
    block on every page to a single external docs/styles.css, linked via
    <link rel="stylesheet">. The truncation risk this check exists for is
    IDENTICAL either way (still the same Python string, still one `#`
    away from the same failure) -- only WHERE the shipped CSS lives
    changed, so the check now reads that one file instead of scanning
    inline blocks. Kept GATE-11's "measuring nothing" guard, re-pointed at
    the new failure mode: every page must actually link to the stylesheet,
    not just that the file itself is intact.
    """
    errors = []
    css_path = docs_dir / "styles.css"
    if not css_path.is_file():
        return ["[STYLE] docs/styles.css does not exist -- the stylesheet extraction (2026-08-27) "
                "either never ran or the file was deleted. Every page links to it; none has a "
                "fallback."]
    css = css_path.read_text(encoding="utf-8")
    for i, line in enumerate(css.split("\n")):
        s = line.strip()
        if s.startswith("#") and not s.startswith("#-"):
            errors.append(
                f"[B][docs/styles.css:{i + 1}] python comment leaked into shipped CSS "
                f"-- a CSS parser stops here and drops every rule after it: {s[:60]}"
            )
            break
    if css.count("{") != css.count("}"):
        errors.append(
            f"[B][docs/styles.css] unbalanced braces in shipped CSS "
            f"({css.count('{')} open vs {css.count('}')} close)"
        )
    if css.count("/*") != css.count("*/"):
        errors.append(
            "[B][docs/styles.css] unterminated CSS comment -- everything after it is swallowed"
        )
    if css.count("{") < MIN_SHIPPED_CSS_RULE_BLOCKS:
        errors.append(
            f"[B][docs/styles.css] shipped CSS has only {css.count('{')} rule blocks "
            f"(floor: {MIN_SHIPPED_CSS_RULE_BLOCKS}) -- a truncated or emptied "
            f"stylesheet passes every other assertion in this check vacuously"
        )
    # GATE-11 (AuditLab, 2026-08-22), re-pointed: if the <link> tag shape
    # changes (a different embedding mechanism, no href, an attribute
    # added), every assertion above passes on a file nothing actually
    # loads -- the exact "measuring nothing" failure mode CSRF-2 already
    # guards against, just on the new architecture.
    linked_count = sum(1 for f in html_files if '<link rel="stylesheet" href="/styles.css' in f.read_text(encoding="utf-8"))
    if html_files and linked_count == 0:
        errors.append(
            "[STYLE] found NO pages linking to /styles.css. Either the embedding shape changed "
            "or nothing loads the stylesheet -- this check is measuring nothing and must be "
            "repaired."
        )
    elif html_files and linked_count < len(html_files):
        errors.append(
            f"[STYLE] only {linked_count}/{len(html_files)} pages link to /styles.css -- every "
            f"page should load the shared stylesheet."
        )
    return errors


# AuditLab GATE-26 (LOW, 2026-09-10): 26 accessibility/mobile findings (A11Y-1..17,
# MOB-1..11) to date, found entirely by manual sweeps, and zero automated
# assertions guard any of them from regressing. Concrete evidence the gap has
# teeth: A11Y-17 fixed a sub-3:1 focus indicator on `.state-search-field:focus-
# within`, but the identical defective declaration survived on a dead-CSS twin,
# `.lookup-field:focus-within` -- removed as part of closing this gate (0 usages
# of the class anywhere in rendered output, confirmed by grep for the class
# attribute specifically). Noise-measured against the real stylesheet before
# writing this: a naive `outline: none` check is 7 false positives / 0 true
# positives (every current suppression is legitimately compensated), so the
# assertion has to be "suppresses outline AND has no compensation in the same
# rule AND no paired :focus-within/:focus-visible rule with one" to seed clean.
_OUTLINE_SUPPRESSED_RE = re.compile(r"\boutline\s*:\s*(?:none|0)\b")
# Any of these, with a real (non-none/non-zero) value, counts as a visible
# focus indicator. Covers every compensation technique seen in the current
# stylesheet: box-shadow rings, a real outline on a paired wrapper, a border
# recolor, and the SVG stroke+drop-shadow pair the interactive-map states use.
_FOCUS_COMPENSATION_RE = re.compile(
    r"\bbox-shadow\s*:\s*(?!none\b)|"
    r"\bborder-color\s*:\s*(?!none\b)|"
    r"\bborder(?:-width)?\s*:\s*(?!none\b|0\b)|"
    r"\bstroke\s*:\s*(?!none\b)|"
    r"\bfilter\s*:\s*(?!none\b)|"
    r"\boutline\s*:\s*(?!none\b|0\b)"
)
# Selectors allowed to suppress the outline with NO compensation anywhere,
# because they are provably not an interactive control a sighted user tabs
# through expecting a ring. Each needs the same "why" every other allowlist
# in this file demands.
FOCUS_SUPPRESSION_EXEMPT_SELECTORS = {
    "main:focus": (
        "skip-link landmark target -- receives focus only via the page's own "
        "skip-link jump, and the resulting scroll position IS the visible "
        "feedback; it is never in the normal tab order a sighted user cycles "
        "through expecting a ring on every stop."
    ),
}


def check_focus_indicator_compensation(docs_dir: Path) -> list[str]:
    """AuditLab GATE-26 advisory (LOW, 2026-09-10): every CSS rule in
    docs/styles.css that suppresses the focus outline (`outline: none` or
    `outline: 0`) must provide a real visible alternative -- either in the
    same rule, or in a same-base-selector `:focus-within`/`:focus-visible`
    rule elsewhere in the sheet (the wrapper-compensates-for-the-child
    pattern A11Y-17 and the interactive-map states both use) -- or be named
    in FOCUS_SUPPRESSION_EXEMPT_SELECTORS with a reason. "Same base selector"
    is the selector's leading `.class`/`#id` token: `.map-link` (suppressing)
    pairs with any rule whose selector contains `.map-link:focus-visible`
    (even followed by a descendant combinator, e.g. `.map-link:focus-visible
    .map-state`) -- matching how this stylesheet actually pairs a state
    change on a child element with a wrapper's own pseudo-class. Audited
    both directions like every other allowlist in this file: an
    uncompensated suppression fails, and an exempt entry that no longer
    suppresses anything fails too."""
    css_path = docs_dir / "styles.css"
    if not css_path.is_file():
        return ["[A11Y-GATE-1] docs/styles.css not found -- focus-indicator "
                "compensation can't be verified and must be repaired."]
    css = re.sub(r"/\*.*?\*/", " ", css_path.read_text(encoding="utf-8"), flags=re.S)
    rules = re.findall(r"([^{}]+)\{([^{}]*)\}", css)
    if not rules:
        return ["[A11Y-GATE-1] found NO CSS rule blocks in docs/styles.css -- either the file is "
                "empty/truncated (see check_stylesheet_integrity) or the parsing shape changed; "
                "this check is measuring nothing and must be repaired."]

    errors = []
    stale_exempt = set(FOCUS_SUPPRESSION_EXEMPT_SELECTORS)
    for selector, decl in rules:
        if not _OUTLINE_SUPPRESSED_RE.search(decl):
            continue
        for part in (p.strip() for p in selector.split(",")):
            if part in FOCUS_SUPPRESSION_EXEMPT_SELECTORS:
                stale_exempt.discard(part)
                continue
            decl_sans_outline = _OUTLINE_SUPPRESSED_RE.sub("", decl)
            if _FOCUS_COMPENSATION_RE.search(decl_sans_outline):
                continue  # compensated in the same rule
            base_m = re.match(r"^([.#][\w-]+)", part)
            compensated = False
            if base_m:
                base = base_m.group(1)
                compensated = any(
                    (f"{base}:focus-within" in sel2 or f"{base}:focus-visible" in sel2)
                    and _FOCUS_COMPENSATION_RE.search(decl2)
                    for sel2, decl2 in rules
                )
            if not compensated:
                errors.append(
                    f"[A11Y-GATE-1] `{part}` suppresses the focus outline with no compensating "
                    f"indicator in the same rule and no paired :focus-within/:focus-visible rule "
                    f"providing one -- either add a visible focus indicator, or name this selector "
                    f"in FOCUS_SUPPRESSION_EXEMPT_SELECTORS with why it's provably not an "
                    f"interactive control a sighted user tabs through."
                )

    if stale_exempt:
        errors.append(
            "[A11Y-GATE-1] FOCUS_SUPPRESSION_EXEMPT_SELECTORS names selector(s) that no longer "
            f"suppress the outline in docs/styles.css: {', '.join(sorted(stale_exempt))} -- "
            f"remove the stale entry."
        )
    return errors


_IMG_TAG_RE = re.compile(r"<img\b[^>]*>", re.IGNORECASE)
# GATE-27 (AuditLab, 2026-09-10): was `\balt\s*=` -- a hyphen is a non-word
# character, so `\b` holds between `-` and `alt`, and the pattern matches
# INSIDE `data-alt=`/`aria-alt=` (the conventional attribute name a
# lazy-loading library swaps the real `alt` in from at runtime), a false
# negative for exactly the case this check exists to catch. Negative
# lookbehind requires alt's own attribute boundary.
_ALT_ATTR_RE = re.compile(r"(?<![-\w])alt\s*=", re.IGNORECASE)


def check_img_alt_attributes(html_files: list[Path]) -> list[str]:
    """AuditLab GATE-26 advisory (LOW, 2026-09-10): every rendered <img> tag
    must carry an alt attribute (even alt="" for a genuinely decorative
    image is fine -- this checks presence, not content, same "assert the
    machinery exists" scope as every other structural check in this file).
    Measured at write time: 2 <img> tags across 244 built pages, both
    already correct -- seeds clean."""
    errors = []
    total_imgs = 0
    for f in html_files:
        text = f.read_text(encoding="utf-8")
        for m in _IMG_TAG_RE.finditer(text):
            total_imgs += 1
            if not _ALT_ATTR_RE.search(m.group(0)):
                errors.append(
                    f"[A11Y-GATE-2][{f}] <img> tag has no alt attribute -- every image needs one "
                    f"(alt=\"\" is fine for a genuinely decorative image, but it must be explicit): "
                    f"{m.group(0)[:120]}"
                )
    if total_imgs == 0:
        errors.append(
            "[A11Y-GATE-2] found NO <img> tags anywhere in the built site. Either the site has "
            "gone genuinely image-free (fine -- remove this check's registration if so) or the "
            "<img> pattern stopped matching (a real regression) -- this needs a human look either "
            "way before being trusted as a silent pass."
        )
    return errors


def check_legal_safety(html_files: list[Path], state_page_files: list[Path]) -> list[str]:
    errors = []
    for f in html_files:
        text = f.read_text(encoding="utf-8")
        if DISCLAIMER_PHRASE not in text and DISCLAIMER_PHRASE_ES not in text.lower():
            errors.append(f"[F][{f}] missing non-affiliation disclaimer")
    for f in state_page_files:
        text = f.read_text(encoding="utf-8")
        if REQUIRED_ADDRESS.split(",")[0] in text and REQUIRED_ADDRESS not in text:
            errors.append(f"[F][{f}] contains a partial/incorrect mailing address (address text present but doesn't match the exact required string)")
    return errors


# AuditLab CR-1 (2026-08-04): the Nevada CPE page's own notes field named
# three CPE-vendor competitors (Surgent, NinjaCPE, Encoursa) and asserted
# their published info was wrong -- factually defensible, but an evidence-
# free, unexpiring, named-party disparagement claim is the single most
# expensive sentence a site like this can ship (cease-and-desist bait
# regardless of whether the underlying fact holds up). Fixed by dropping the
# names while keeping the correction; this check exists so the NEXT record
# authored with a "vendor X gets this wrong" aside gets caught before it
# ships, not after an audit finds it.
#
# Proximity-based (name + a disparagement term within a short window), not a
# bare name scan -- generate.py's own sanctioned affiliate copy legitimately
# names several of these same vendors positively ("Becker offers CPE courses
# and exam-prep for CPAs"), and a bare name match would flag every one of
# those as a false positive.
DISPARAGEMENT_VENDOR_NAMES = [
    "Surgent", "NinjaCPE", "Encoursa", "Becker", "Gleim", "Wiley",
    "CE Broker", "MyCPE", "MYCPE ONE", "Canopy", "TaxDome", "Karbon",
    "Illumeo", "WebCE",
]
DISPARAGEMENT_TERMS_RE = re.compile(
    r"\b(wrongly|incorrectly|mistaken|misleads?|misleading|inaccurate(?:ly)?|"
    r"gets? (?:it|this) wrong|is wrong|not accurate)\b",
    re.IGNORECASE,
)
_DISPARAGEMENT_WINDOW_CHARS = 200


def check_named_vendor_disparagement(html_files: list[Path]) -> list[str]:
    errors = []
    vendor_re = re.compile("|".join(re.escape(n) for n in DISPARAGEMENT_VENDOR_NAMES))
    for f in html_files:
        text = f.read_text(encoding="utf-8")
        for m in vendor_re.finditer(text):
            window_start = max(0, m.start() - _DISPARAGEMENT_WINDOW_CHARS)
            window_end = min(len(text), m.end() + _DISPARAGEMENT_WINDOW_CHARS)
            window = text[window_start:window_end]
            term = DISPARAGEMENT_TERMS_RE.search(window)
            if term:
                line_no = text.count("\n", 0, m.start()) + 1
                errors.append(
                    f"[H][{f}:{line_no}] named vendor '{m.group(0)}' appears within "
                    f"{_DISPARAGEMENT_WINDOW_CHARS} chars of disparagement term '{term.group(0)}' -- "
                    f"drop the name, keep the correction (see AuditLab CR-1)"
                )
    return errors


CPE_AFFILIATE_BLOCK_RE = re.compile(r'<div class="cpe-affiliate">.*?</div>', re.IGNORECASE | re.DOTALL)
AFFILIATE_DISCLOSURE_PHRASE = "paid affiliate link"


def check_affiliate_disclosure(html_files: list[Path]) -> list[str]:
    """[G] Defense-in-depth for the FTC Endorsement Guides (16 CFR Part 255)
    requirement: every rendered `cpe-affiliate` block must carry its own disclosure,
    immediately next to the link, every time it appears -- not a one-time site-wide
    mention. generate.py's _cpe_provider_html() already guarantees this by
    construction (every gated provider block calls the shared
    _affiliate_disclosure_html() helper), but this check exists as a second,
    independent line of defense: if a future edit ever adds a new CPE-affiliate
    block by hand instead of through that shared renderer, this still catches a
    live affiliate link shipping with no disclosure, rather than relying solely on
    the Python source being correct."""
    errors = []
    for f in html_files:
        text = f.read_text(encoding="utf-8")
        for m in CPE_AFFILIATE_BLOCK_RE.finditer(text):
            if AFFILIATE_DISCLOSURE_PHRASE not in m.group(0).lower():
                line_no = text.count("\n", 0, m.start()) + 1
                errors.append(f"[G][{f}:{line_no}] cpe-affiliate block rendered with no FTC disclosure ('{AFFILIATE_DISCLOSURE_PHRASE}' not found)")
    return errors


def check_data_manifest_consistency(data_path: Path, docs_dir: Path) -> list[str]:
    errors = []
    data = json.loads(data_path.read_text(encoding="utf-8"))
    by_state = {}
    for r in data["records"]:
        by_state.setdefault(r["state_slug"], []).append(r)

    for state_slug, records in by_state.items():
        page = docs_dir / state_slug / "index.html"
        if not page.exists():
            errors.append(f"[C][{state_slug}] no rendered page found at {page}")
            continue
        text = page.read_text(encoding="utf-8")
        for r in records:
            ndc = r.get("next_deadline_computed")
            # 2026-09-01: same self-rolling exclusion check_deadline_currency()
            # (DATE-2) and check_self_rolling_dates_rendered_correctly()
            # (DATE-5) already carry, applied here too. A
            # fixed_calendar_recurring_no_anchor record is deliberately
            # rolled forward past this raw JSON value AT BUILD TIME
            # in-memory (generate.py's _roll_forward_recurring_deadline()),
            # never written back here -- so once it elapses, the raw
            # manifest value and the correctly-rendered page legitimately
            # disagree BY DESIGN. Without this exclusion this check would
            # flag every self-rolling record the moment its stored value
            # elapses, even on a same-day-fresh rebuild that rendered the
            # rolled-forward date correctly (caught live: Colorado's
            # co-firm registration, 2026-09-01, the day after its own
            # elapse). check_self_rolling_dates_rendered_correctly() is the
            # check that actually verifies the ROLLED-FORWARD date renders
            # correctly for these records -- this one just needs to stay
            # out of its way.
            self_rolling = (r.get("computation") or {}).get("type") == "fixed_calendar_recurring_no_anchor"
            if ndc and not self_rolling:
                expected = fmt_date(ndc)
                if expected not in text:
                    errors.append(
                        f"[C][{state_slug}/{r['id']}] manifest asserts {ndc} ({expected}) "
                        f"but that string does not appear on the rendered page -- possible stale render or silent date drift"
                    )
            # Regression guard: a record explicitly marked null/gap must never show
            # a fabricated-looking specific date attributed to IT. We can't
            # perfectly attribute per-record text on a combined page, but we can
            # catch the worst case: a null record with no cohort_groups and no
            # data_gap_note existing at all (a record that used to be null+noted
            # silently regaining a bare, uncited date).
            if ndc is None and not r.get("cohort_groups") and not r.get("data_gap_note") and not r.get("computation"):
                errors.append(
                    f"[C][{state_slug}/{r['id']}] null next_deadline_computed with no "
                    f"cohort_groups, data_gap_note, or computation field -- a null record must explain itself to the reader"
                )
    return errors


def check_cpe_hours_manifest_consistency(repo_root: Path) -> list[str]:
    """AuditLab GATE-14 (MEDIUM, 2026-08-22, proven by control): editing a
    value in data/cpe_hours.json without regenerating docs/ produced ZERO
    preship-gate violations while the rendered pages kept serving the old
    figure -- cpa_deadlines.json has check_data_manifest_consistency() for
    exactly this, renewal_fees.json/reinstatement.json get incidental
    protection from check_derived_fee_consistency()'s cross-field math,
    cpe_hours.json had neither. The drift reaches FAQPage structured data
    (generate.py's CPE-requirement sentence, confirmed live on
    deadline-radar.com), not just visible prose. Proven-uncoupled fields,
    both single-record and a 10-record mass edit: total_hours,
    ethics_hours, annual_minimum_hours.

    Same shape as check_data_manifest_consistency() above: per record,
    load its dedicated CPE-requirements page (build_cpe_hours_page()'s own
    slug convention, `{state_slug}-cpa-cpe-requirements`) and assert each
    non-null numeric field's exact string appears somewhere on it. Simple
    substring presence, not a full render-trace -- same rigor level as
    that sibling check, on the page generate.py itself builds specifically
    to answer "how many CPE hours does this state require.\""""
    data_path = repo_root / "data" / "cpe_hours.json"
    docs_dir = repo_root / "docs"
    # GATE-19 (AuditLab, 2026-08-29): was a truly silent skip. Unlike
    # worker/ (legitimately absent in a docs-only checkout), this data
    # file and the built docs/ tree should ALWAYS exist by the time
    # preship_gate.py runs -- a missing one is a repo problem, not a
    # checkout shape, so it fails loud rather than silently measuring
    # nothing.
    if not data_path.exists():
        return [f"[GATE-19] {data_path} not found -- this data file should always exist; check_cpe_hours_manifest_consistency() is measuring nothing without it"]
    if not docs_dir.exists():
        return [f"[GATE-19] {docs_dir} not found -- did generate.py run before this gate?"]
    data = json.loads(data_path.read_text(encoding="utf-8"))
    records = data["records"] if isinstance(data, dict) else data

    errors = []
    checked_any_field = False
    for r in records:
        state_slug = r.get("state_slug")
        page = docs_dir / f"{state_slug}-cpa-cpe-requirements" / "index.html"
        if not page.exists():
            errors.append(f"[CPE-RENDER][{state_slug}/{r.get('id')}] no rendered CPE-requirements page found at {page}")
            continue
        text = page.read_text(encoding="utf-8")
        # A bare digit like "50" or "40" is a common CSS value (border-
        # radius: 50%, z-index: 50, ...) -- found live during verification,
        # every one of Alabama/Connecticut/Maine's real "40"-hour pages
        # also coincidentally contains a word-boundary-matched "50" inside
        # the shared stylesheet, which would silently pass a real 40->50
        # drift. Strip <style> blocks before searching; deliberately does
        # NOT strip <script> -- the FAQPage JSON-LD this check exists to
        # protect lives in one of those and must stay visible to the search.
        content_only = re.sub(r"<style>.*?</style>", "", text, flags=re.S)
        for field in ("total_hours", "ethics_hours", "annual_minimum_hours"):
            value = r.get(field)
            if value is None:
                continue
            checked_any_field = True
            expected = str(value)
            # A bare word-boundary digit match still false-positives on
            # unrelated real prose containing the same number for a
            # different fact -- found live during verification, e.g. North
            # Carolina's own "50 minutes of regulatory ethics" (a real,
            # different figure) coincidentally matched a mutated 40->50
            # total_hours check. generate.py renders all three of these
            # fields ONLY ever immediately adjacent to the word
            # "hour"/"hours" (`{n} hours`, `{n}-hour minimum`, `{n} ethics
            # hours`) -- require that adjacency instead of a bare number.
            if not re.search(rf"\b{re.escape(expected)}\b(?:</strong>)?[\s-]+(?:ethics\s+)?hours?\b", content_only):
                errors.append(
                    f"[CPE-RENDER][{state_slug}/{r.get('id')}] {field}={value} but '{expected}' does not "
                    f"appear anywhere on {page.relative_to(repo_root)} -- possible stale render or silent "
                    f"data drift (this reaches FAQPage structured data, not just visible prose)"
                )
    # GATE-11-style empty-set guard: if build_cpe_hours_page()'s slug
    # convention or these field names ever change, every record above
    # would either hit the missing-page branch (still real errors) or
    # silently check nothing at all if records themselves also vanished --
    # this catches the second case specifically.
    if records and not checked_any_field:
        errors.append(
            "[CPE-RENDER] every cpe_hours.json record has total_hours/ethics_hours/annual_minimum_hours "
            "all null -- either the field names changed or the dataset is empty of real figures, and this "
            "check is measuring nothing and must be repaired."
        )
    return errors


def _generate_module(data_path: Path):
    """generate.py from the repo that owns data_path (DATE-21 uses its real roll-forward)."""
    root = str(Path(data_path).resolve().parent.parent)
    if root not in sys.path:
        sys.path.insert(0, root)
    import generate
    return generate


# CITE-79 (AuditLab, 2026-11-24): hosts whose citations stay http:// because the host has no TLS at
# all, each with the evidence that made it an exception. A new cleartext host fails the build: swap
# it to https if the host serves it, or add it here with its own evidence.
CLEARTEXT_CITATION_HOSTS: dict[str, str] = {}


def check_cleartext_citation_hosts(repo_root: Path) -> list[str]:
    """CITE-79 / GATE-148: every http:// URL in any string of the datasets, their worker mirrors and
    the reverify spec -- whole values AND URLs embedded in prose -- must be on an allowlisted
    TLS-less host. Strings under a `verification_history` key are exempt: that is an append-only
    log of what a past check actually fetched (rewriting its scheme would falsify the record), and
    it is not a citation a reader follows."""
    import json as _json
    import re as _re
    from urllib.parse import urlparse as _urlparse
    errors: list[str] = []
    files = sorted((repo_root / "data").glob("*.json")) + sorted((repo_root / "worker" / "src").glob("*.json"))
    files.append(repo_root / "scripts" / "reverify" / "hand_spec.json")
    url_re = _re.compile(r'http://[^\s"<>()\[\]]+')

    def _walk(node, rel: str, in_history: bool) -> None:
        if isinstance(node, dict):
            for k, v in node.items():
                _walk(k, rel, in_history)
                _walk(v, rel, in_history or k == "verification_history")
        elif isinstance(node, list):
            for v in node:
                _walk(v, rel, in_history)
        elif isinstance(node, str) and not in_history:
            for m in url_re.finditer(node):
                url = m.group(0).rstrip(".,;:")
                host = (_urlparse(url).hostname or "").lower()
                if host not in CLEARTEXT_CITATION_HOSTS:
                    errors.append(
                        f"[C][CITE-79][{rel}] cleartext URL {url} -- use https if {host} serves it, "
                        f"else add {host} to CLEARTEXT_CITATION_HOSTS with evidence"
                    )

    for f in files:
        if not f.exists():
            continue
        _walk(_json.loads(f.read_text(encoding="utf-8")), f.relative_to(repo_root).as_posix(), False)
    return errors


def check_deadline_currency(data_path: Path) -> list[str]:
    """AuditLab DATE-1 (MEDIUM, 2026-08-04): deadlines come from two paths --
    computed at build time (next_birth_month_parity_date()/next_annual_month_end(),
    self-rolling by construction, immune to this) and hand-maintained JSON
    (next_deadline_computed for fixed-calendar states, cohort_groups[].next_deadline
    for cohort states) that nothing ever re-derives. A hand-maintained date is only
    ever as current as the last edit -- Kentucky's even-numbered cohort shipped
    "next deadline: July 31, 2026" live on the site for 4 days after that date had
    already passed, surviving two unrelated data-file edits in between, because
    nothing checked CURRENCY (only render-consistency -- see
    check_data_manifest_consistency() above, which confirms the page repeats
    whatever the manifest says without ever asking whether the manifest is still
    true). Fails the build the moment any hand-maintained deadline elapses, so this
    is caught in review instead of shipping live and unnoticed."""
    errors = []
    data = json.loads(data_path.read_text(encoding="utf-8"))
    for r in data["records"]:
        # CLK-1: "today" is the BOARD-local day (generate.board_local_today), same as the build.
        today = _generate_module(data_path).board_local_today(r["state_slug"]).isoformat()
        ndc = r.get("next_deadline_computed")
        # DATE-2 (2026-08-20): generate.py's _roll_forward_recurring_deadline()
        # now advances any computation.type == fixed_calendar_recurring_no_anchor
        # record past an elapsed raw JSON value at BUILD time, in memory --
        # it deliberately never writes the rolled-forward date back to this
        # file, so the raw value here can legitimately look "elapsed" while
        # the generated site is correct. Skip those; every other record is
        # still genuinely hand-maintained and this check still protects it.
        # DATE-21 (AuditLab, 2026-11-24): the skip used to key on the TAG alone, but the roll
        # early-returns unchanged without a usable period_years, so tag + no period_years was
        # skipped here AND never rolled. Skip only when the real roll actually lands on/after today.
        self_rolling = False
        if ndc and ndc < today and (r.get("computation") or {}).get("type") == "fixed_calendar_recurring_no_anchor":
            rolled = _generate_module(data_path)._roll_forward_recurring_deadline(
                ndc, r.get("computation"), date.fromisoformat(today))
            self_rolling = rolled >= today
        if ndc and ndc < today and not self_rolling:
            errors.append(
                f"[C][{r['state_slug']}/{r['id']}] next_deadline_computed={ndc} has already elapsed "
                f"(today={today}) -- this is a hand-maintained value nothing re-derives; update it or "
                f"move this state onto a self-rolling computed path"
            )
        for g in r.get("cohort_groups") or []:
            gd = g.get("next_deadline")
            if gd and gd < today:
                errors.append(
                    f"[C][{r['state_slug']}/{r['id']}] cohort_groups['{g.get('group')}'].next_deadline={gd} "
                    f"has already elapsed (today={today}) -- same hand-maintained-date risk as "
                    f"next_deadline_computed above, just inside a cohort_groups entry"
                )
    return errors


def check_gap_reason_date_consistency(repo_root: Path) -> list[str]:
    """STALE-21 (LOW-MED, auditlab_20260923_batch2_revert_VERIFIED_32of32_
    plus_STALE21.md): scripts/citation_auto_extend_check.py's DATE-8 fix
    protects `last_manual_verified_date` (AUTO-1's ceiling field) from
    moving on an unconfirmed STALE-20 pass, but `build_manual_
    verification_update()` never returns `verified_date` at all in any
    case -- whoever runs the batch sets that field by hand, with only
    `manual_verify_gap_reason` as a signal. That is exactly what the
    original batch-2 ship got wrong: every gap reason was present and
    correctly worded, and `verified_date` moved anyway. A record whose
    `manual_verify_gap_reason` is non-None (this pass did NOT confirm the
    cited claim) must never carry a `verified_date`/`last_verified` newer
    than its own `last_manual_verified_date` -- mechanically checkable
    from the data alone, no network needed, and would have caught batch 2
    before it shipped."""
    errors: list[str] = []
    for filename in ("cpa_deadlines.json", "cpe_hours.json", "reinstatement.json", "renewal_fees.json"):
        path = repo_root / "data" / filename
        if not path.exists():
            continue
        data = json.loads(path.read_text(encoding="utf-8"))
        for r in data.get("records", []):
            gap_reason = r.get("manual_verify_gap_reason")
            if gap_reason is None:
                continue
            verified_date = r.get("verified_date") or r.get("last_verified")
            last_manual = r.get("last_manual_verified_date")
            if not verified_date or not last_manual:
                continue  # nothing to compare -- can't meaningfully flag from data alone
            if verified_date > last_manual:
                rid = r.get("id") or r.get("state_slug") or "?"
                errors.append(
                    f"[STALE-21][{filename}:{rid}] verified_date={verified_date!r} is newer than "
                    f"last_manual_verified_date={last_manual!r}, but manual_verify_gap_reason is set "
                    f"({str(gap_reason)[:120]!r}) -- this pass did NOT confirm the claim, so the public "
                    f"freshness date must never move past the last genuinely CONFIRMED pass"
                )
    return errors


def check_clock_kind_consistency(repo_root: Path) -> list[str]:
    """GATE-18 (AuditLab, 2026-08-29): the general version of
    check_sitewide_freshness_stat_uses_wall_clock() below. That check only
    watches _sitewide_freshness_stat()'s own call sites -- but the FRESH-2
    FIX itself created a new, ungated reintroduction path: the four
    builders now take BOTH as_of and real_today, so the bug is
    reintroducible one level up (misrouting the argument in main()) while
    the inner call stays correct and the narrow gate stays green. AuditLab
    proved this with a mutation their own AST sweep caught and the narrow
    gate didn't.

    See scripts/clock_kind_consistency_check.py's own docstring for the
    full algorithm (parse the AST, classify every real_today/today/now vs
    as_of/as_of_date-named parameter, assert every call site's argument
    matches by name). Kept as a separate importable script (same pattern as
    cpa_deadlines_staleness_check.py and friends) so it can also be run
    standalone; wired here as a hard gate because AuditLab's own bar
    applies (MON-3's precedent: fixable from inside this repo in minutes,
    not dependent on another team's infrastructure). The narrow
    _sitewide_freshness_stat gate stays too -- it asserts a distinct
    "found zero calls" empty-set failure this general version doesn't."""
    sys.path.insert(0, str(repo_root / "scripts"))
    try:
        import clock_kind_consistency_check as ckc
    except Exception as e:
        # GATE-20 (AuditLab, 2026-08-29): was a truly silent skip -- a
        # renamed/broken helper module made this gate measure nothing with
        # no signal at all. Widened from `except ImportError` to `except
        # Exception` too, so a SyntaxError or a broken top-level import in
        # the helper reports here rather than propagating as an unrelated
        # crash.
        return [f"[GATE-20] scripts/clock_kind_consistency_check.py could not be imported ({type(e).__name__}: {e}); check_clock_kind_consistency() is measuring nothing and must be repaired."]
    return ckc.check_clock_kind_consistency(repo_root)


def check_self_rolling_dates_rendered_correctly(repo_root: Path, data_path: Path) -> list[str]:
    """AuditLab DATE-5 (LOW, filed tick 331, re-verified 2026-08-28): the
    self_rolling records check_deadline_currency() above deliberately skips
    (computation.type == fixed_calendar_recurring_no_anchor, e.g. Colorado's
    triennial co-firm registration) are rolled forward past an elapsed raw
    JSON date IN MEMORY at build time by generate.py's own
    _roll_forward_recurring_deadline() -- correctly, and deliberately never
    written back to data/cpa_deadlines.json (see that record's own
    computation.note). But that also means the rendered docs/ HTML is only
    ever as current as the LAST BUILD: if no generate.py commit lands
    between a roll-forward trigger date and whoever next notices, the
    shipped page keeps showing the date from before the trigger, unnoticed,
    because check_deadline_currency() is checking the wrong thing for this
    record on purpose (the raw JSON, which legitimately still says the old
    date) and nothing else ever reads what actually got RENDERED. AuditLab's
    own worked example: Colorado's triennial firm cycle (2023 -> 2026 ->
    2029) is correct on the live site right up through 2026-08-31 (renewal
    isn't wrong on its own due date), but from 2026-09-01 onward a stale
    build would show "August 31, 2026" -- a date three years in the past,
    not just one day -- since the parent record's own AuditLab-confirmed
    fix already made 2029-08-31 the correct value from that date forward.

    Recomputes the CORRECT date fresh (importing generate.py's own real
    _roll_forward_recurring_deadline(), not a re-typed copy of the date
    math -- the same discipline AuditLab used verifying it) and compares
    against what docs/{state_slug}/index.html actually shows today, located
    via the record's own cycle_description text (rendered verbatim in the
    page's <small> note next to the date, and specific enough per-record to
    distinguish e.g. Colorado's individual-license renewal row from its
    firm-registration row on the same page)."""
    errors = []
    data = json.loads(data_path.read_text(encoding="utf-8"))
    self_rolling = [
        r for r in data["records"]
        if (r.get("computation") or {}).get("type") == "fixed_calendar_recurring_no_anchor"
    ]
    if not self_rolling:
        return errors

    sys.path.insert(0, str(repo_root))
    try:
        import generate as generate_module
    except ImportError:
        return [
            "[C][DATE-5] self-rolling records exist but generate.py could not be imported to "
            "recompute their correct date -- this check is measuring nothing and must be repaired, "
            "not silently skipped"
        ]

    for r in self_rolling:
        today = generate_module.board_local_today(r.get("state_slug"))  # CLK-1
        computed = r.get("next_deadline_computed")
        computation = r.get("computation")
        cycle_desc = r.get("cycle_description")
        state_slug = r.get("state_slug")
        record_id = r.get("id")
        if not (computed and computation and cycle_desc and state_slug):
            errors.append(
                f"[C][DATE-5][{state_slug}/{record_id}] self-rolling record is missing a field this "
                f"check needs (next_deadline_computed/computation/cycle_description/state_slug) -- "
                f"cannot verify its rendered date"
            )
            continue
        try:
            correct_iso = generate_module._roll_forward_recurring_deadline(computed, computation, today)
        except Exception as e:
            errors.append(
                f"[C][DATE-5][{state_slug}/{record_id}] _roll_forward_recurring_deadline() raised "
                f"{type(e).__name__} recomputing today's correct date -- cannot verify"
            )
            continue
        # Reuses generate.py's own fmt_date() rather than reproducing the
        # format with strftime (whose no-leading-zero-day directive is
        # spelled differently per platform, "%-d" vs "%#d" -- one more
        # thing to drift from the real renderer for no reason).
        correct_rendered = generate_module.fmt_date(date.fromisoformat(correct_iso))

        page_path = repo_root / "docs" / state_slug / "index.html"
        if not page_path.is_file():
            errors.append(f"[C][DATE-5][{state_slug}/{record_id}] docs/{state_slug}/index.html does not exist -- cannot verify")
            continue
        page_html = page_path.read_text(encoding="utf-8")
        # The record's own cycle_description is rendered verbatim inside the
        # <small> note immediately after the date value -- using a distinctive
        # prefix of it (not the whole thing) anchors this to the SPECIFIC
        # record's row, not just any "Next renewal date" row on a page that
        # may show several (Colorado's page has both an individual-license
        # and a firm-registration renewal date).
        #
        # Self-caught bug (2026-08-29): apostrophes/quotes inside the prefix
        # ARE HTML-entity-escaped on render (generate.py's esc() ==
        # html.escape(quote=True), e.g. "'" -> "&#x27;") -- the comment above
        # already knew this, but the code still escaped the RAW text for
        # regex only, never applying esc()'s own entity substitution first.
        # Worked by coincidence for co-firm (no apostrophe/quote in its first
        # 40 chars) and broke the moment me-all's "The Board's own page..."
        # became a second self-rolling record. Apply the same html.escape()
        # the real renderer uses before regex-escaping, so the anchor
        # matches what's actually on the page.
        # DATA-14/POST-8 (2026-10-08): a cohort-dependent record (co-firm) deliberately renders NO year
        # (a single year asserted for every firm was false for part of the population) - its row shows the
        # year-free _DATE_SEMANTICS "value" instead. The staleness this check guards (a past year left on the
        # page) cannot occur for a row with no year, so verify the year-free value is what is rendered.
        override_value = generate_module._DATE_SEMANTICS.get(record_id, {}).get("value")
        if override_value:
            if '<div class="v">' + html.escape(override_value, quote=True) + "<small>" not in page_html:
                errors.append(
                    f"[C][DATE-5][{state_slug}/{record_id}] expected the year-free value {override_value!r} in "
                    f"docs/{state_slug}/index.html but did not find it -- rebuild, or the markup shape changed"
                )
            continue
        # DATE-10: the rendered <small> is _date_note_prefix(r) + cycle_description, so a record with a
        # _DATE_SEMANTICS note (al-all) starts with that note, not with its cycle_description.
        anchor = re.escape(html.escape((generate_module._date_note_prefix(r) + cycle_desc)[:40], quote=True))
        m = re.search(r'<div class="v">([A-Za-z]+ \d{1,2}, \d{4})<small>' + anchor, page_html)
        if not m:
            errors.append(
                f"[C][DATE-5][{state_slug}/{record_id}] could not find this record's rendered date "
                f"in docs/{state_slug}/index.html via its own cycle_description text -- either the "
                f"markup shape changed (this check needs updating, not silent skipping) or the "
                f"cycle_description text was edited without a rebuild"
            )
            continue
        rendered = m.group(1)
        if rendered != correct_rendered:
            errors.append(
                f"[C][DATE-5][{state_slug}/{record_id}] docs/{state_slug}/index.html renders "
                f"{rendered!r} but the correct date as of today ({today.isoformat()}) is "
                f"{correct_rendered!r} -- this page was built before a roll-forward trigger date "
                f"passed and needs a rebuild (any generate.py commit; this value is never hand-edited)"
            )
    return errors


_TABLE_ROW_RE = re.compile(r'<tr data-(?:month|parity)="([^"]+)">(.*?)</tr>')  # TABLE-3: parity-lookup rows too
_TABLE_CELL_RE = re.compile(r"<td>(.*?)</td>")
_MONTH_NAME_TO_NUM = {name: i + 1 for i, name in enumerate(MONTH_NAMES)}
_TABLE_DATE_RE = re.compile(r"^(" + "|".join(MONTH_NAMES) + r") (\d{1,2}), (\d{4})$")


def check_birth_month_table_currency(html_files: list[Path]) -> list[str]:
    """AuditLab TABLE-1 (LOW, 2026-08-08): the CA/TX-shaped birth-month tables
    (render_california/render_texas, plus the generic
    render_birth_month_year_parity_state/render_birth_month_annual_state pair
    added for Arizona/Oklahoma/New Mexico) are computed fresh at build time
    from `as_of` -- so unlike next_deadline_computed in cpa_deadlines.json
    (covered by check_deadline_currency above), nothing in the JSON goes
    stale here; the HTML itself does, purely as a function of build age. A
    build that ships a week after `as_of`, across a month boundary, can
    serve a table row with a date that has already elapsed -- same shape as
    DATE-1's Kentucky incident, just on generated HTML instead of hand-
    maintained JSON, and 729bbe69 raised the stakes by promoting the same
    per-row value into the page's headline answer. Parses every
    `data-month` table row directly out of the generated HTML and fails the
    build the moment any cell's date has already passed."""
    errors = []
    today = date.today().isoformat()
    for f in html_files:
        html_text = f.read_text(encoding="utf-8")
        for row_match in _TABLE_ROW_RE.finditer(html_text):
            month_num = row_match.group(1)
            row_html = row_match.group(2)
            for cell in _TABLE_CELL_RE.findall(row_html):
                cell_text = html.unescape(cell).strip()
                m = _TABLE_DATE_RE.match(cell_text)
                if not m:
                    continue  # month-name cell, or some other non-date cell shape
                month_name, day, year = m.group(1), int(m.group(2)), int(m.group(3))
                iso = f"{year:04d}-{_MONTH_NAME_TO_NUM[month_name]:02d}-{day:02d}"
                if iso < today:
                    errors.append(
                        f"[TABLE-1][{f}] data-month/parity={month_num} row shows an elapsed date "
                        f"'{cell_text}' (today={today}) -- this is a build-time-computed "
                        f"birth-month table cell, not hand-maintained JSON; the build is "
                        f"simply too old. Regenerate docs/ (re-run generate.py) before shipping."
                    )
    return errors


_HIDDEN_TAG_RE = re.compile(r"<[a-zA-Z][a-zA-Z0-9]*\b[^>]*>")
_HIDDEN_ATTR_RE = re.compile(r"(?<![\w-])hidden(?![\w-])")
_HIDDEN_CLASS_ATTR_RE = re.compile(r'\bclass="([^"]*)"')
_CSS_RULE_RE = re.compile(r"([^{}]+)\{([^{}]*)\}")
_CSS_DISPLAY_RE = re.compile(r"display\s*:\s*([a-zA-Z-]+)")

# HIDDEN-1's allowlist (per AuditLab's own caution: every entry must name why
# the class is safe, not just "already reviewed") -- a class here carries a
# bare `hidden` attribute AND an unconditional non-`none` display rule AND no
# `.cls[hidden]` override, but is confirmed safe for a stated reason (e.g. the
# display rule only ever applies inside a state that's mutually exclusive
# with `hidden` being set, verified by reading the JS that toggles it).
_HIDDEN_DISPLAY_OVERRIDE_ALLOWLIST: set[str] = set()


def check_hidden_display_override(html_files: list[Path], docs_dir: Path) -> list[str]:
    """AuditLab HIDDEN-1 (LOW/preventive, 2026-08-07, recommended for
    wiring in): a class-based `display` rule with equal CSS specificity to
    the browser's built-in `[hidden] { display: none }` UA rule wins the
    cascade tie by source order (author styles load after the UA
    stylesheet) -- so an element that ships with a bare `hidden` attribute
    can still render visible if its class has an unconditional `display`
    rule and nothing re-asserts `display: none` at `.cls[hidden]` (higher
    specificity, wins regardless of order). This exact bug reached
    production 3 for 3 times (cookie notice, roadmap notify form, dashboard
    view switcher), caught only by Devin using the product on his phone --
    invisible by construction, since the DOM state (`hidden` really is set)
    is correct and only the pixels are wrong; no error, no console warning.

    AuditLab's own design note: scan the built HTML/CSS, not the JS --
    `errEl`/`okEl`/`panel`-style local variable names are reused across
    scopes and defeat a source-level scan, but the shipped DOM already
    names the real classes on the real elements and the shipped CSS
    already has every rule, so no variable-name inference or scope
    analysis is needed. Validated 2/2 against the pre-fix versions of two
    of the three historical bugs before being recommended for wiring in.

    Known, stated incompleteness (AuditLab's own words, not silently
    dropped): this only catches elements that SHIP hidden. An element that
    starts visible and is only ever hidden at runtime (`el.hidden = true`
    from JS) is the same underlying bug but outside this check's reach --
    flagged as a follow-on if it ever bites, not treated as covered here.

    Page-weight audit (2026-08-27): PAGE_CSS moved from an inline <style>
    block per page to a single external docs/styles.css. Reading it from
    an inline block here would silently find nothing on every page and
    report a vacuous pass -- exactly the "check that can pass BECAUSE the
    thing under test is missing" failure check_stylesheet_integrity's own
    docstring warns about, on THIS check instead. Reads the shared
    stylesheet once (same rules apply to every page now, so this is also
    strictly less work than the old per-page re-parse)."""
    css_path = docs_dir / "styles.css"
    style_text = css_path.read_text(encoding="utf-8") if css_path.is_file() else ""
    css_rules = [(sel, decl) for sel, decl in _CSS_RULE_RE.findall(style_text)] if style_text.strip() else []
    if not css_rules:
        return ["[HIDDEN-1] docs/styles.css is missing or empty -- this check has no CSS rules to "
                "test hidden-element overrides against and would otherwise report a vacuous pass."]
    errors = []
    for f in html_files:
        html_text = f.read_text(encoding="utf-8")

        def _class_has_unconditional_visible_display(cls: str) -> bool:
            escaped = re.escape(cls)
            simple_selector_re = re.compile(r"^\." + escaped + r"$")
            for sel, decl in css_rules:
                branches = [b.strip() for b in sel.split(",")]
                if not any(simple_selector_re.match(b) for b in branches):
                    continue
                m = _CSS_DISPLAY_RE.search(decl)
                if m and m.group(1).strip().lower() != "none":
                    return True
            return False

        def _class_has_hidden_override(cls: str) -> bool:
            escaped = re.escape(cls)
            override_marker = f".{cls}[hidden]"
            for sel, decl in css_rules:
                if override_marker in sel:
                    m = _CSS_DISPLAY_RE.search(decl)
                    if m and m.group(1).strip().lower() == "none":
                        return True
            return False

        for tag_match in _HIDDEN_TAG_RE.finditer(html_text):
            tag_text = tag_match.group(0)
            if not _HIDDEN_ATTR_RE.search(tag_text):
                continue
            class_match = _HIDDEN_CLASS_ATTR_RE.search(tag_text)
            if not class_match:
                continue
            for cls in class_match.group(1).split():
                if cls in _HIDDEN_DISPLAY_OVERRIDE_ALLOWLIST:
                    continue
                if _class_has_unconditional_visible_display(cls) and not _class_has_hidden_override(cls):
                    errors.append(
                        f"[HIDDEN-1][{f}] element ships with `hidden` and class '.{cls}' has an "
                        f"unconditional non-none `display` rule with no `.{cls}[hidden]` override -- "
                        f"the class rule and the browser's built-in [hidden] rule tie on specificity "
                        f"and author styles win by source order, so this element can render visible "
                        f"despite `hidden` being set. Add `.{cls}[hidden] {{ display: none; }}`, or if "
                        f"this is confirmed safe, allowlist '{cls}' in "
                        f"_HIDDEN_DISPLAY_OVERRIDE_ALLOWLIST with a stated reason."
                    )
    return errors


_RT_SCRIPT_RE = re.compile(r"<script\b[^>]*>(.*?)</script>", re.S)
_RT_HIDDEN_ASSIGN_RE = re.compile(r"(?<![\w$.])([A-Za-z_$][\w$]*)\.hidden\s*=(?!=)")
_RT_GET_BY_ID_RE = re.compile(r"""document\.getElementById\(\s*["']([^"']+)["']\s*\)""")
_RT_QUERY_RE = re.compile(r"""document\.querySelector\(\s*["']([^"']+)["']\s*\)""")


def _runtime_hidden_targets(html_text: str) -> tuple[list[tuple[str, str, list[str], str | None]], int]:
    """HIDDEN-2 helper: bind every `X.hidden =` site in the page's inline scripts to
    the NEAREST PRECEDING `var|let|const X = document.getElementById(..)|querySelector(..)`
    (the binding rule that defeats reused `errEl`/`el`/`panel` names across scopes), then
    to the classes/id of the element it names. Returns (resolved, unresolved_count) where
    each resolved item is (var, how-it-was-found, classes, id-or-None)."""
    resolved: list[tuple[str, str, list[str], str | None]] = []
    unresolved = 0
    for script in _RT_SCRIPT_RE.findall(html_text):
        for site in _RT_HIDDEN_ASSIGN_RE.finditer(script):
            var = site.group(1)
            decl = None
            for decl in re.finditer(r"\b(?:var|let|const)\s+" + re.escape(var) + r"\s*=\s*([^;\n]*)", script[:site.start()]):
                pass  # keep the last (nearest preceding) declaration
            if decl is None:
                unresolved += 1
                continue
            rhs = decl.group(1)
            m_id = _RT_GET_BY_ID_RE.search(rhs)
            m_q = _RT_QUERY_RE.search(rhs)
            if m_id:
                el_id = m_id.group(1)
                tag = re.search(r'<[a-zA-Z][^>]*\bid="' + re.escape(el_id) + r'"[^>]*>', html_text)
                if not tag:
                    unresolved += 1  # element created at runtime, not in the shipped DOM
                    continue
                cm = _HIDDEN_CLASS_ATTR_RE.search(tag.group(0))
                resolved.append((var, f"#{el_id}", cm.group(1).split() if cm else [], el_id))
            elif m_q:
                last = re.split(r"[\s>+~]+", m_q.group(1).strip())[-1]
                classes = re.findall(r"\.([\w-]+)", last)
                idm = re.search(r"#([\w-]+)", last)
                if not classes and not idm:
                    unresolved += 1
                    continue
                resolved.append((var, m_q.group(1), classes, idm.group(1) if idm else None))
            else:
                unresolved += 1  # parameter, loop variable, .closest(), ... -- not statically bindable
    return resolved, unresolved


def check_runtime_hidden_display_override(html_files: list[Path], docs_dir: Path) -> list[str]:
    """AuditLab HIDDEN-2 (MEDIUM, 2026-10-08): check_hidden_display_override
    (HIDDEN-1) only sees elements that SHIP with `hidden`. The billing interval
    toggle ships visible and is hidden at runtime (`toggleEl.hidden = true`), so a
    `display:flex` class rule silently beat the UA [hidden] rule in production -- the
    4th time that bug class reached prod and the first the gate could not see.
    This is the follow-on HIDDEN-1's docstring promised: for every `X.hidden =` site
    in the shipped inline scripts, bind X to its element (nearest preceding
    declaration) and require that no class/id of that element carries an
    unconditional non-none `display` rule without a `[hidden]{display:none}` override.
    Sites that cannot be statically bound (function parameters, loop variables,
    runtime-created elements) are not checked; the count is printed by
    print_runtime_hidden_unbound_advisory, never hidden.
    Known, stated narrowings (AuditLab HIDDEN-3 review, 0 sites each in the tree today): (1) only
    bare `.cls` / `#id` display rules are seen -- a descendant/compound rule such as
    `.wrap .box { display: flex }` is not flagged; (2) dotted-chain targets (`o.el.hidden = ...`,
    `this.panel.hidden = ...`) match nothing and are not counted as unbound. Overrides must be the
    exact `.cls[hidden]` / `#id[hidden]` form: scoped ones (`.wrap .box[hidden]`, `.box[hidden]:hover`)
    do not count.
    Vacuity guard: if no site binds at all, the scan is broken and the check fails."""
    css_path = docs_dir / "styles.css"
    style_text = css_path.read_text(encoding="utf-8") if css_path.is_file() else ""
    css_rules = _CSS_RULE_RE.findall(style_text) if style_text.strip() else []
    if not css_rules:
        return ["[HIDDEN-2] docs/styles.css is missing or empty -- no CSS rules to test runtime-hidden "
                "overrides against; this would otherwise report a vacuous pass."]

    def _display_of(simple: str) -> tuple[bool, bool]:
        """(has unconditional non-none display rule, has [hidden]{display:none} override)."""
        visible = override = False
        for sel, decl in css_rules:
            m = _CSS_DISPLAY_RE.search(decl)
            if not m:
                continue
            val = m.group(1).strip().lower()
            for branch in (b.strip() for b in sel.split(",")):
                if branch == simple and val != "none":
                    visible = True
                if branch == f"{simple}[hidden]" and val == "none":  # HIDDEN-3: exact, like the visible side
                    override = True
        return visible, override

    errors: list[str] = []
    total_resolved = 0
    for f in html_files:
        resolved, _unresolved = _runtime_hidden_targets(f.read_text(encoding="utf-8"))
        total_resolved += len(resolved)
        for var, how, classes, el_id in resolved:
            names = [f".{c}" for c in classes] + ([f"#{el_id}"] if el_id else [])
            for simple in names:
                visible, override = _display_of(simple)
                if visible and not override:
                    errors.append(
                        f"[HIDDEN-2][{f}] `{var}.hidden = ...` targets {how} whose {simple} rule "
                        f"sets a non-none `display` with no `{simple}[hidden] {{ display: none; }}` "
                        f"override -- the rule ties the UA [hidden] rule on specificity and wins by "
                        f"source order, so the element stays visible after JS hides it. Add the override."
                    )
    if total_resolved == 0:
        errors.append("[HIDDEN-2] no `X.hidden =` site bound to an element on any page -- the scan is "
                      "measuring nothing (script extraction or binding regex broke).")
    return sorted(set(errors))


def print_runtime_hidden_unbound_advisory(html_files: list[Path]) -> None:
    """HIDDEN-2: say how many `X.hidden =` sites the static binder could NOT resolve, so the
    check's coverage is stated rather than implied."""
    bound = unbound = 0
    for f in html_files:
        r, u = _runtime_hidden_targets(f.read_text(encoding="utf-8"))
        bound += len(r)
        unbound += u
    print(f"\n--- runtime-hidden display-override coverage (HIDDEN-2) ---\n  {bound} `.hidden =` site(s) bound and checked; "
          f"{unbound} not statically bindable (parameters/loop vars/runtime-created) and unchecked.")


# FRESH-5 (AuditLab, 2026-10-10): generate.py's _SITEWIDE_FRESHNESS_DATASETS is a
# hand-kept list backing the claim "N of N dated records across this site's
# datasets re-checked in the last 30 days". It drifted twice (FRESH-1 held 1
# dataset while 3 siblings published dated badges; FRESH-4 left
# reg_change_events.json out) with nothing failing. Every data/*.json whose
# records carry last_verified/verified_date must be EITHER in that list OR in
# this named exclusion map with the reason it is outside the claim. A new
# dated dataset therefore fails the build until someone decides which.
_FRESHNESS_DENOMINATOR_EXCLUSIONS: dict[str, str] = {
    "reg_change_events.json": "published at /rule-changes/ but outside the sitewide tile's 4-dataset denominator; every claim surface (/, /deadline-calculator/, /es/deadline-calculator/, /compliance-reports/, /for-firms/, /pricing/, /methodology/, /es/methodology/) names the 4 datasets in a parenthetical so the excluded ones (this file, and worker/src/mobility_rules.json which this data/ scan cannot see) sit outside the claim's stated scope -- COPY-53, enforced by check_freshness_claim_names_its_datasets; /rule-changes/ appends its own runtime 'overdue' flag at 30 days -- widening the denominator is an open product call (FRESH-4/5)",
    "ptin_federal.json": "read by NOTHING (0 consumers in generate.py or worker/src imports, SRC-191); the /my/ PTIN date is code-derived (index.ts nextAnnualMonthEnd + generate.py static copy), not from this record -- if any code starts reading it, move it into the denominator",
    "renewal_rules.json": "COUNCIL #2 (2026-11-13): rendered on the /<state>-cpa-cpe-carryover/ and /<state>-cpa-license-late-renewal/ pages, staleness enforced at build time by check_renewal_rules_currency() (30 days, missing/unparseable = stale; SRC-257 -- the 2 gap-note pages carry only a static 'Last checked' date, limb 4 then put data-verified on that date so the runtime caveat covers a live build past 30 days). Outside the sitewide tile for the same reason as reg_change_events.json: every claim surface names the 4 datasets in a parenthetical (COPY-53), and widening it re-words pinned es translations -- fold it in when that copy is next revised",
    "competitor_prices.json": "not rendered anywhere (no consumer; /compare/ is gone) but it IS a re-verified dataset: verified_date + 90-day threshold, enforced by check_competitor_price_currency() only while docs/compare/ exists -- if its facts are rendered on any page, move it into the denominator or re-arm that check",
}


def check_freshness_denominator_covers_datasets(repo_root: Path) -> list[str]:
    gen = repo_root / "generate.py"
    if not gen.exists():
        return [f"[FRESH-5] {gen} not found -- check_freshness_denominator_covers_datasets() is measuring nothing"]
    src = gen.read_text(encoding="utf-8")
    block = re.search(r"_SITEWIDE_FRESHNESS_DATASETS[^=\n]*=\s*\[(.*?)\n\]", src, re.S)
    if not block:
        return ["[FRESH-5] _SITEWIDE_FRESHNESS_DATASETS list not found in generate.py -- the gate is measuring nothing and must be repaired"]
    covered: set[str] = set()
    for const in re.findall(r"\(\s*([A-Z_]+)\s*,", block.group(1)):
        m = re.search(rf'^{const}\s*=.*?"data"\s*/\s*"([^"]+\.json)"', src, re.M)
        if not m:
            return [f"[FRESH-5] could not resolve {const} to a data/*.json file -- the gate is measuring nothing and must be repaired"]
        covered.add(m.group(1))
    if not covered:
        return ["[FRESH-5] parsed 0 datasets from _SITEWIDE_FRESHNESS_DATASETS -- the gate is measuring nothing"]

    def has_date_field(o) -> bool:
        if isinstance(o, dict):
            return any(k in ("last_verified", "verified_date") for k in o) or any(has_date_field(v) for v in o.values())
        if isinstance(o, list):
            return any(has_date_field(v) for v in o)
        return False

    errors = []
    for f in sorted((repo_root / "data").glob("*.json")):
        try:
            dated = has_date_field(json.loads(f.read_text(encoding="utf-8")))
        except Exception as e:
            errors.append(f"[FRESH-5] data/{f.name} unreadable ({type(e).__name__}) -- cannot tell whether it carries dated records")
            continue
        if dated and f.name not in covered and f.name not in _FRESHNESS_DENOMINATOR_EXCLUSIONS:
            errors.append(
                f"[FRESH-5] data/{f.name} carries last_verified/verified_date records but is in neither _SITEWIDE_FRESHNESS_DATASETS "
                f"(generate.py) nor _FRESHNESS_DENOMINATOR_EXCLUSIONS (preship_gate.py) -- the sitewide 'N of N across this site's datasets' "
                f"claim would silently omit it. Add it to one of them with a reason."
            )
    for name in _FRESHNESS_DENOMINATOR_EXCLUSIONS:
        if name in covered:
            errors.append(f"[FRESH-5] {name} is both in _SITEWIDE_FRESHNESS_DATASETS and the exclusion map -- remove the stale exclusion")
    return errors


# COPY-53 (AuditLab, 2026-10-29): the homepage tile said "N of N dated records
# across this site's datasets" with no scope, while the denominator is 4 of the
# 6 dated datasets (reg_change_events + mobility_rules are excluded). The claim
# is only true with the parenthetical that names the four, so every rendered
# instance must carry it.
_FRESHNESS_CLAIM_RE = re.compile(r"(across this site(?:&#x27;|&#39;|'|’)s datasets|conjuntos de datos de este sitio)(\s*)(.{0,20})", re.S)


def check_freshness_claim_names_its_datasets(html_files) -> list[str]:
    errors = []
    for f in html_files:
        text = Path(f).read_text(encoding="utf-8", errors="replace")
        for m in _FRESHNESS_CLAIM_RE.finditer(text):
            if not m.group(3).startswith(("(renewal deadlines", "(fechas l")):
                errors.append(f"[COPY-53] {f}: '{m.group(1)}' is not followed by the 4-dataset parenthetical -- the N-of-N freshness claim overstates its scope")
    return errors


# AuditLab COPY-54 (MEDIUM, 2026-10-30): the homepage footnote promised "you
# enter the date on your license" to the 18 "varies" jurisdictions while the
# signup form asks for a date in only the 6 where isStateComputable() is false.
# Any sentence on / or /llms.txt that promises manual date entry must name the
# number of state pages that actually render the license_expiration_date input,
# and no other count (the jurisdiction total is allowed). A missing promise,
# or one that names no count at all, is fine; a wrong count is an ERROR.
# GUARD-26: the population is every built index.html plus llms.txt, not just
# / and /llms.txt -- the renewal-reminders blog post carries the same promise.
_MANUAL_DATE_PROMISE_RE = re.compile(r"\benters? (?:the|their own|your)\b[^.]{0,40}?\bdate\b", re.I)
_DATE_INPUT_MARKER = 'id="license_expiration_date" name="license_expiration_date"'


def check_manual_date_promise_count(repo_root: Path, docs_dir: Path | None = None) -> list[str]:
    docs_dir = docs_dir or (repo_root / "docs")
    slugs = {r["state_slug"] for r in json.loads(
        (repo_root / "data" / "cpa_deadlines.json").read_text(encoding="utf-8"))["records"]}
    pages = [docs_dir / slug / "index.html" for slug in sorted(slugs)]
    missing = [p for p in pages if not p.exists()]
    if missing or not pages:
        return [f"[COPY-54] {len(missing)} of {len(pages)} state pages missing under {docs_dir} -- the date-input census is measuring nothing"]
    census = sum(1 for p in pages if _DATE_INPUT_MARKER in p.read_text(encoding="utf-8", errors="replace"))
    if census == 0:
        return [f"[COPY-54] 0 of {len(pages)} state pages carry {_DATE_INPUT_MARKER!r} -- the marker drifted, so the census is measuring nothing"]
    allowed = {census, len(slugs)}
    errors = [f"[COPY-54] {docs_dir / rel} missing" for rel in ("index.html", "llms.txt")
              if not (docs_dir / rel).exists()]
    surfaces = sorted(docs_dir.rglob("index.html"))
    if (docs_dir / "llms.txt").exists():
        surfaces.append(docs_dir / "llms.txt")
    for f in surfaces:
        rel = f.relative_to(docs_dir).as_posix()
        raw = f.read_text(encoding="utf-8", errors="replace")
        if rel.endswith(".html"):
            # Block-level closers end a sentence, so the stat tiles above the
            # footnote can't merge into it.
            raw = re.sub(r"</(?:p|div|li|h[1-6]|span|label|td|th)>", ". ", raw, flags=re.I)
            text = _extract_rendered_prose(raw)
        else:
            text = raw
        text = re.sub(r"\s+", " ", text)
        for sentence in re.split(r"(?<=[.;])\s+", text):
            if not _MANUAL_DATE_PROMISE_RE.search(sentence):
                continue
            nums = {int(n) for n in re.findall(r"\b\d+\b", sentence)}
            # A count-less promise (a form label, "bring your own date") names
            # no population, so it can't name the wrong one.
            if nums and (census not in nums or nums - allowed):
                errors.append(
                    f"[COPY-54] /{rel}: manual date-entry promise names {sorted(nums)} but {census} state "
                    f"pages render the date input -- {sentence.strip()[:160]!r}"
                )
    return errors


def check_cpe_hours_currency(repo_root: Path) -> list[str]:
    """AuditLab BADGE-1 (MEDIUM, 2026-08-09): roadmap #47 upgraded the public
    CPE badge from a bare "Verified" to a dated "Verified 2026-07-15" on 50
    live pages -- a specific, publicly checkable claim. cpe_hours_staleness_check.py
    already computes exactly which records are past the 30-day bar, but was
    wired into preship_gate.py as an advisory only (print_cpe_hours_staleness_advisory()
    below), same as cpa_deadlines.json's per-citation staleness was before
    DATE-1 promoted THAT dataset's check_deadline_currency() into a hard
    gate. Without this, 22 badges were on track to cross 30 days on
    2026-08-14 with the build still passing -- a dated, predictable failure,
    not a hypothetical. Same fix shape as DATE-1: promote, don't just print."""
    sys.path.insert(0, str(repo_root / "scripts"))
    try:
        import cpe_hours_staleness_check as chsc
    except Exception as e:
        # GATE-20 (AuditLab, 2026-08-29): was a truly silent skip.
        return [f"[GATE-20] scripts/cpe_hours_staleness_check.py could not be imported ({type(e).__name__}: {e}); check_cpe_hours_currency() is measuring nothing and must be repaired."]
    data_path = repo_root / "data" / "cpe_hours.json"
    if not data_path.exists():
        # GATE-19 (AuditLab, 2026-08-29): was a truly silent skip -- this
        # data file should always exist, unlike worker/ in a docs-only
        # checkout.
        return [f"[GATE-19] {data_path} not found -- this data file should always exist; check_cpe_hours_currency() is measuring nothing without it"]
    data = json.loads(data_path.read_text(encoding="utf-8"))
    _fresh, stale, unparseable, missing = chsc.collect_stale(data["records"])
    errors = []
    for r, age_days in stale:
        errors.append(
            f"[BADGE][cpe/{r['id']}] {r.get('state')} -- verified_date={r['verified_date']} is {age_days}d old, "
            f"past the {chsc.STALENESS_THRESHOLD_DAYS}-day bar the public 'Verified {r['verified_date']}' badge "
            f"asserts -- re-verify and bump verified_date before shipping"
        )
    for r in unparseable:
        errors.append(f"[BADGE][cpe/{r['id']}] {r.get('state')} -- verified_date={r.get('verified_date')!r} is unparseable -- treat as stale")
    for r in missing:
        errors.append(f"[BADGE][cpe/{r['id']}] {r.get('state')} -- verified_date is missing entirely -- treat as stale")
    return errors


def check_annual_minimum_not_alternative_track(repo_root: Path) -> list[str]:
    """CITE-52 (AuditLab, 2026-08-20, orchestrator-approved): Arkansas's
    cpe_hours.json record had annual_minimum_hours=40 rendered as a per-year
    FLOOR under its 120-hour/3-year total, but 17 CAR 236-1203(a) actually
    grants a CHOICE between two equivalent tracks (120hrs/36mo OR 40hrs/12mo)
    -- not a floor layered on top of either. The rendered page told a CPA
    who correctly used the 40-hour track they'd failed a requirement that
    doesn't exist.

    AuditLab's tell, generalised into a permanent check: a genuine per-year
    floor is always strictly LESS than the period total spread evenly over
    the period (every real floor clears this -- 20x2=40 of 80, Oregon
    24x2=48 of 80). Arkansas was the only record where annual_minimum x
    period_years == total_hours exactly (40x3=120) -- the arithmetic
    signature of "this is actually an alternative total, not a floor."
    A record legitimately shaped this way must say so explicitly via
    annual_minimum_basis='alternative_track' (which also switches the
    template's rendering, see build_cpe_hours_page()); anything else that
    matches this arithmetic without the flag is the exact silent-regression
    shape CITE-52 fixed once already."""
    data_path = repo_root / "data" / "cpe_hours.json"
    if not data_path.exists():
        # GATE-19 (AuditLab, 2026-08-29): was a truly silent skip.
        return [f"[GATE-19] {data_path} not found -- this data file should always exist; check_annual_minimum_not_alternative_track() is measuring nothing without it"]
    data = json.loads(data_path.read_text(encoding="utf-8"))
    errors = []
    for r in data["records"]:
        annual_minimum = r.get("annual_minimum_hours")
        period_years = r.get("period_years")
        total_hours = r.get("total_hours")
        if not annual_minimum or not period_years or not total_hours:
            continue
        # AuditLab's tell is specifically about MULTI-year records -- a
        # 1-year-period record where annual_minimum == total_hours is the
        # separate, already-handled "same fact stated twice" case
        # build_cpe_hours_page() already suppresses the bullet for (see its
        # own comment above), not this defect class. Confirmed by running
        # this check unscoped first: it produced 9 false positives, every
        # one a period_years==1 record (Alabama, Maine, Michigan,
        # Mississippi, Missouri, Nevada, New York, North Carolina, South
        # Carolina) -- caught before shipping, not after.
        if period_years == 1:
            continue
        basis = r.get("annual_minimum_basis") or "floor"
        if basis == "alternative_track":
            continue
        if annual_minimum * period_years == total_hours:
            errors.append(
                f"[FLOOR][cpe/{r['id']}] {r.get('state')} -- annual_minimum_hours ({annual_minimum}) x "
                f"period_years ({period_years}) == total_hours ({total_hours}) exactly. A genuine per-year "
                f"floor is always strictly LESS than the period total (CITE-52's tell) -- this is very "
                f"likely a disjunctive alternative track mislabeled as a floor, not a real annual minimum. "
                f"Read the primary source before shipping: if it's genuinely a floor, this is a coincidence "
                f"worth a comment explaining why; if it's a choice-of-tracks shape like Arkansas, set "
                f"annual_minimum_basis='alternative_track'."
            )
    return errors


_PENALTY_CPE_RATE_RE = re.compile(
    r"(\d+)\s*(?:CPE\s*)?hours?\s+(?:for each|per|each)\s+(?:\d+[-\s]?(?:month|year)|year)",
    re.IGNORECASE,
)

# GATE-115: "160 hours total", "(240 total)", "120 total CPE hours".
_PENALTY_CPE_TOTAL_RE = re.compile(r"(\d+)\s*(?:CPE\s*)?(?:hours?\s*)?total\b", re.IGNORECASE)
# GATE-115: an accrual stated in words, e.g. "for each full quarter".
_PENALTY_CPE_ACCRUAL_RE = re.compile(r"\bfor each full\s+[\w-]+", re.IGNORECASE)
# GATE-116: a floor stated in words. Matched per record against the headline
# numeral, so a SUBSET minimum ("at least 24 credits" of a 120 total, Ohio)
# doesn't match: only a floor phrase governing the headline figure itself.
_PENALTY_CPE_FLOOR_PHRASE = r"\b(?:at least|no less than|not less than|a minimum of)"
_PENALTY_CPE_GREATER_RE = re.compile(
    r"\b(?:the greater of|whichever is greater|whichever is more)\b", re.IGNORECASE)


def check_penalty_cpe_basis_matches_notes(repo_root: Path) -> list[str]:
    """GATE-17 (AuditLab, 2026-08-29, self-directed): penalty_cpe_basis is
    annual_minimum_basis's direct sibling -- same "one optional flag changes
    what the headline number MEANS" design (see
    check_annual_minimum_not_alternative_track above and
    _reinstatement_cpe_line_html() in generate.py) -- but had no gate at
    all. Mississippi's penalty_cpe_hours held 120 (the 3-year CAP) with no
    penalty_cpe_basis, so the page rendered "120 CPE hours" as a flat total
    while the record's own notes, one sentence later, stated the real rate
    is 40 hours per 12-month period -- a 3x overstatement of what a 1-year
    lapse actually owes, sitting live for 8 days after the sibling bug
    (Georgia, CITE-50) was fixed by hand.

    This mirrors CITE-50's fix (set penalty_cpe_basis='per_year' so the
    headline states the rate, not the cap) rather than a blanket structural
    change. The check reads any record with penalty_cpe_hours and no
    penalty_cpe_basis, extracts a per-period rate from penalty_cpe_notes
    if the prose states one, and fails if that rate disagrees with the
    headline number -- comparing the NUMBERS, not just matching keywords,
    since a keyword-only version false-positives on records that use the
    same "hours ... year" vocabulary to explicitly deny a per-period rate
    (Louisiana: "not additive on top of the normal 80"; Maine: "the same
    standard 40-hr/year rate as ordinary renewal, not extra") -- both
    verified clear under this check's actual regex, not just asserted."""
    data_path = repo_root / "data" / "reinstatement.json"
    if not data_path.exists():
        # GATE-19 (AuditLab, 2026-08-29): was a truly silent skip.
        return [f"[GATE-19] {data_path} not found -- this data file should always exist; check_penalty_cpe_basis_matches_notes() is measuring nothing without it"]
    data = json.loads(data_path.read_text(encoding="utf-8"))
    errors = []
    for r in data["records"]:
        hours = r.get("penalty_cpe_hours")
        basis = r.get("penalty_cpe_basis")
        notes = r.get("penalty_cpe_notes") or ""
        if hours is None or basis:
            continue
        # GATE-115 (AuditLab, 2026-11-08): the numeral-only rate regex saw
        # 0 of SRC-196's 3 records, whose larger obligation is spelled as a
        # bigger "N total" (Colorado 160, Rhode Island 240) or as a
        # worded accrual ("for each full quarter" / "six-month period").
        # Either shape under an implicit-total headline means the headline
        # is a partial: set penalty_cpe_basis ('minimum' if it is a floor).
        bigger_totals = [int(t) for t in _PENALTY_CPE_TOTAL_RE.findall(notes) if int(t) > hours]
        accrual = _PENALTY_CPE_ACCRUAL_RE.search(notes)
        # GATE-116 (AuditLab, 2026-11-08): SRC-198's two records state the
        # floor in words with no larger numeral -- South Dakota "at least 24
        # hours", West Virginia "the greater of (a) ... or (b) 40 hours
        # total". Flag a floor phrase directly before the headline numeral,
        # or a greater-of in the same sentence as it.
        floor = re.search(_PENALTY_CPE_FLOOR_PHRASE + rf"\s+{hours}\b(?!\s*%)", notes, re.IGNORECASE)
        if not floor:
            for sentence in re.split(r"(?<=[.;])\s+", notes):
                greater = _PENALTY_CPE_GREATER_RE.search(sentence)
                if greater and re.search(rf"\b{hours}\b(?!\s*%)", sentence):
                    floor = greater
                    break
        if bigger_totals or accrual or floor:
            what = (f"a total of {max(bigger_totals)} hours" if bigger_totals
                    else f"a worded accrual ('{accrual.group(0)}')" if accrual
                    else f"a floor in words ('{floor.group(0)}')")
            errors.append(
                f"[PENALTY-BASIS][reinstatement/{r['id']}] {r.get('state')} -- penalty_cpe_hours "
                f"({hours}) renders as the whole catch-up obligation (no penalty_cpe_basis), but "
                f"penalty_cpe_notes states {what}. Set penalty_cpe_basis='minimum' if {hours} is a "
                f"floor, or 'per_year'/'increment' if it is a rate (GATE-115/116, SRC-196/198)."
            )
            continue
        m = _PENALTY_CPE_RATE_RE.search(notes)
        if not m:
            continue
        rate = int(m.group(1))
        if rate != hours:
            errors.append(
                f"[PENALTY-BASIS][reinstatement/{r['id']}] {r.get('state')} -- penalty_cpe_hours "
                f"({hours}) has no penalty_cpe_basis, but penalty_cpe_notes states a per-period rate "
                f"of {rate} hours that disagrees with it. The headline is likely showing a cap while "
                f"the notes describe the real per-year/per-period rate (GATE-17's tell, e.g. "
                f"Mississippi's CITE-67). If {hours} genuinely is the per-period rate, reword the "
                f"notes so this pattern doesn't misparse; if it's a cap, set "
                f"penalty_cpe_basis='per_year' (or 'increment') and move the headline number to the "
                f"real rate, same fix as CITE-50/Georgia."
            )
    return errors


# GATE-117 (AuditLab, 2026-11-08): the ethics line's referent is basis-aware
# in generate.py, but no gate read it -- SRC-198's fix changed West Virginia's
# headline to "At least 40" and left "4 ethics hours, within that total."
# dangling. Render the real line and check the referent against the basis.
_KNOWN_PENALTY_CPE_BASES = {None, "total", "minimum", "per_year", "increment"}


def check_penalty_ethics_referent_matches_basis(repo_root: Path) -> list[str]:
    data_path = repo_root / "data" / "reinstatement.json"
    if not data_path.exists():
        return [f"[GATE-117] {data_path} not found -- check_penalty_ethics_referent_matches_basis() is measuring nothing without it"]
    sys.path.insert(0, str(repo_root))
    try:
        import generate as generate_module
    except ImportError:
        return ["[GATE-117] generate.py could not be imported to render the ethics line -- this check is measuring nothing and must be repaired, not skipped"]
    data = json.loads(data_path.read_text(encoding="utf-8"))
    errors = []
    for r in data["records"]:
        basis = r.get("penalty_cpe_basis")
        if basis not in _KNOWN_PENALTY_CPE_BASES:
            errors.append(f"[GATE-117][reinstatement/{r['id']}] unknown penalty_cpe_basis {basis!r} -- generate.py renders it as a flat total")
            continue
        if r.get("penalty_ethics_hours") is None or r.get("penalty_ethics_label"):
            continue
        html = generate_module._reinstatement_cpe_line_html(r)
        # GATE-118 (AuditLab, 2026-11-08): per_year was excluded and that
        # exclusion protected 0 records -- New Mexico is skipped by its label
        # anyway -- while it hid Mississippi's dangling "within that total"
        # under a per-year RATE headline. A rate is not a total either.
        if basis in ("minimum", "increment", "per_year") and "within that total" in html:
            errors.append(
                f"[GATE-117][reinstatement/{r['id']}] {r.get('state')} -- penalty_cpe_basis={basis!r} "
                f"(headline is not a total) but the ethics line renders 'within that total', which has no "
                f"antecedent. Give generate.py a basis-aware referent or set penalty_ethics_label (SRC-198)."
            )
    return errors


# SRC-261: words that characterize a change instead of stating it. On a
# /rule-changes/ card each one must sit inside a double-quoted span that is
# also quoted verbatim in the same record's status_evidence, i.e. it is the
# source's own word, attributed. Deliberately NOT in the list: now / remain /
# still / no longer -- 6 of the 13 cards AuditLab passed use them correctly
# ("effective now", "page now states", "remains the in-force law"), so a
# lexical check on them would need a per-card allowlist. Those, and the
# "Amends X to require Y" construction, stay a review item, not a gate.
_RULE_CHANGE_CHARACTERIZATION_RE = re.compile(
    r"\b(overhaul\w*|simplif\w*|streamlin\w*|moderniz\w*|minor|outdated|obsolete|sweeping)\b",
    re.IGNORECASE,
)


def check_rule_change_characterization_sourced(repo_root: Path) -> list[str]:
    """SRC-261 (AuditLab MEDIUM, 2026-11-15): three published cards called a
    change an "overhaul", "minor", "outdated" or a simplification in our own
    voice. Two of those words turned out to be the agency's own (Idaho's
    descriptive summary, Oklahoma's Rule Impact Statement) but nothing on the
    record showed it. Fails any rule_change card whose summary_public uses a
    characterization word outside a quoted span that status_evidence carries."""
    errors: list[str] = []
    path = repo_root / "data" / "reg_change_events.json"
    try:
        events = json.loads(path.read_text(encoding="utf-8")).get("events") or []
    except (OSError, ValueError) as e:
        return [f"[SRC-261] {path.name} unreadable ({type(e).__name__}: {e}); characterization check measured nothing"]

    def _norm(t: str) -> str:
        return re.sub(r"\s+", " ", t).strip().rstrip(".,;").lower()

    for e in events:
        # source_conflict cards render on the same page in the same voice (AuditLab LOW, 11-15).
        if e.get("kind") not in ("rule_change", "source_conflict"):
            continue
        summary = e.get("summary_public") or ""
        evidence = _norm(e.get("status_evidence") or "")
        quoted = [(m.start(), m.end(), _norm(m.group(1))) for m in re.finditer(r'"([^"]+)"', summary)]
        for m in _RULE_CHANGE_CHARACTERIZATION_RE.finditer(summary):
            span = next((q for q in quoted if q[0] < m.start() and m.end() < q[1]), None)
            if span is not None and span[2] in evidence:
                continue
            why = "outside any quoted span" if span is None else "inside a quote that status_evidence does not carry"
            errors.append(
                f"[SRC-261][reg_change_events/{e.get('event_id')}] summary_public says {m.group(0)!r} {why} -- "
                f"quote the source's own words and copy that quote into status_evidence, or state the change without the adjective"
            )
    return errors


def check_rule_change_monitoring_currency(repo_root: Path) -> list[str]:
    """MON-3 (AuditLab, 2026-08-20, orchestrator's refined ruling): 17 days
    of real staleness on /rule-changes/'s "watching ... daily" claim turned
    out to be a missing sync step, not a dead monitor -- DiffLab's own
    capture cadence never stopped (20/20 cycles). The original ruling
    against hard-gating this ("depends on another team's cron, would block
    unrelated fixes hostage to their uptime") no longer applies to the
    ACTUAL failure mode: the sync step (scripts/sync_rule_change_coverage_stats.py)
    silently not running is fixable from inside this repo in minutes -- the
    bar BADGE-1's promotion used (its promotion of
    cpe_hours_staleness_check.py is the direct precedent; GATE-157: not a
    bar every hard gate here meets -- SECHDR-2 blocks on a live fetch).
    DiffLab's real uptime still isn't checkable from here and stays outside
    this gate's scope entirely -- this only ever asks "is the LOCAL file
    stale," the same question the advisory always asked; only the severity
    changed."""
    sys.path.insert(0, str(repo_root / "scripts"))
    try:
        import rule_change_monitoring_staleness_check as rcmsc
    except Exception as e:
        # GATE-20 (AuditLab, 2026-08-29): was a truly silent skip.
        return [f"[GATE-20] scripts/rule_change_monitoring_staleness_check.py could not be imported ({type(e).__name__}: {e}); check_rule_change_monitoring_currency() is measuring nothing and must be repaired."]
    result = rcmsc.collect_staleness(repo_root)
    status = result["status"]
    if status == "ok":
        return []
    if status == "no_data_file":
        return []  # dataset genuinely absent in this checkout -- not this gate's concern
    if status == "missing":
        return ["[MON3] data/rule_change_coverage_stats.json has no last_checked_at at all -- "
                "run scripts/sync_rule_change_coverage_stats.py"]
    if status == "unparseable":
        return [f"[MON3] data/rule_change_coverage_stats.json's last_checked_at ({result['raw']!r}) "
                f"is unparseable -- re-run scripts/sync_rule_change_coverage_stats.py"]
    # status == "stale"
    return [
        f"[MON3] rule_change_coverage_stats.json is {result['age_hours']:.1f}h old, past the "
        f"{rcmsc.STALENESS_THRESHOLD_HOURS}h bar -- a build now hides the homepage hero-strip monitoring "
        f"stats and adds the dated stale-copy caveat to /rule-changes/ and the homepage conflict line "
        f"(MON-35: usually sync lag, not a monitor pause). Run "
        f"scripts/sync_rule_change_coverage_stats.py to pull DiffLab's current output before shipping."
    ]


def check_fee_basis_supported(repo_root: Path, today: date | None = None) -> list[str]:
    """fee_basis='codified' must carry a citation_url; 'board_schedule' must
    carry a citation_url or source_url. 'unverifiable' is unrestricted -- that
    label IS the honest state of having nothing to point to.

    Found live 2026-08-15: indiana-renewal-fee and montana-renewal-fee both
    asserted fee_basis='codified' with NO citation_url at all -- not merely an
    unfinished record, an unsupported claim sitting in shipped data. Nothing
    was checking the label against the evidence backing it. 'codified' is the
    strongest claim this dataset makes about a fee (there is a specific rule
    section a reader can go read); it must not be assertable for free.
    """
    errors = []
    path = repo_root / "data" / "renewal_fees.json"
    if not path.exists():
        # GATE-19 (AuditLab, 2026-08-29): was a truly silent skip.
        return [f"[GATE-19] {path} not found -- this data file should always exist; check_fee_basis_supported() is measuring nothing without it"]
    data = json.loads(path.read_text(encoding="utf-8"))
    for r in data["records"]:
        basis = r.get("fee_basis")
        if basis == "codified" and not r.get("citation_url"):
            errors.append(
                f"[FEEBASIS][{r.get('id')}] fee_basis='codified' but citation_url is empty -- "
                f"a codified claim with no rule section to point to is unsupported. Either add "
                f"the citation or downgrade to 'board_schedule'/'unverifiable' to match what "
                f"is actually known."
            )
        elif basis == "board_schedule" and not r.get("citation_url") and not r.get("source_url"):
            errors.append(
                f"[FEEBASIS][{r.get('id')}] fee_basis='board_schedule' but neither citation_url "
                f"nor source_url is set -- nothing backs the claim that a regulator publishes "
                f"this figure."
            )
        # BCC-1 (AssetLab proposal 2026-11-20, AuditLab AGREE 20:33:43Z with 2 amendments).
        # Amendment 2: 'board_confirmed_correspondence' had NO branch here, so the label was
        # assertable for free -- less evidence than 'board_schedule' for a basis no reader can
        # check publicly. It must name the correspondence that backs it.
        # basis_valid_through is the end of the period the Board itself named (CO: 2027-11-30).
        # Amendment 1: it is OPTIONAL -- northern-mariana-islands carries this basis too, and its
        # Board named no period (its figure rides NASBA's public page under the 30-day clock), so a
        # missing value must not wall it. When present it hard-fails once today is past it.
        # The 30-day verified_date clock (check_renewal_fee_currency) is unchanged by this.
        has_bcc_fields = "basis_correspondence_date" in r or "basis_valid_through" in r
        if basis != "board_confirmed_correspondence":
            if has_bcc_fields:
                errors.append(
                    f"[FEEBASIS][BCC-1][{r.get('id')}] basis_correspondence_date/basis_valid_through "
                    f"are only meaningful on fee_basis='board_confirmed_correspondence' rows, not "
                    f"{basis!r} -- remove them or correct the basis."
                )
            continue
        today_d = today or date.today()
        cd_raw = r.get("basis_correspondence_date")
        try:
            cd = date.fromisoformat(cd_raw) if isinstance(cd_raw, str) else None
        except ValueError:
            cd = None
        if cd is None:
            errors.append(
                f"[FEEBASIS][BCC-1][{r.get('id')}] fee_basis='board_confirmed_correspondence' but "
                f"basis_correspondence_date is missing or not YYYY-MM-DD ({cd_raw!r}) -- the label "
                f"must name the date of the Board correspondence that backs the figure."
            )
        elif cd > today_d:
            errors.append(
                f"[FEEBASIS][BCC-1][{r.get('id')}] basis_correspondence_date {cd_raw} is in the future."
            )
        if "basis_valid_through" in r:
            vt_raw = r.get("basis_valid_through")
            try:
                vt = date.fromisoformat(vt_raw) if isinstance(vt_raw, str) else None
            except ValueError:
                vt = None
            if vt is None:
                errors.append(
                    f"[FEEBASIS][BCC-1][{r.get('id')}] basis_valid_through is not YYYY-MM-DD ({vt_raw!r})."
                )
            elif today_d > vt:
                errors.append(
                    f"[FEEBASIS][BCC-1][{r.get('id')}] the Board-named period behind this figure ended "
                    f"{vt_raw}: the correspondence no longer supports fee_usd. Get the new period's "
                    f"figure from the Board (raven@ only) or revert fee_usd to null with the disclosure."
                )
    return errors


# SRC-166 latent watch (AuditLab 2026-11-02T17:15Z): render_renewal_fee
# branches on citation presence, not fee_basis, so a record whose fee_basis
# is NOT 'codified' but which carries a citation gets "read the rule" and
# never the board-schedule caveat. Its fee_notes must carry that caveat
# itself. Whether prose carries a caveat is a hand judgment (the 19 below
# use 19 different phrasings), so this pins the hand-reviewed set: a NEW
# record entering the class fails until someone reads its fee_notes,
# confirms the caveat, and adds the id here. The value pins the reviewed
# prose (AuditLab 18:21Z reachability note): an edit to a pinned record's
# fee_notes/data_gap_note that drops the caveat must fail too, so any
# change re-opens the hand review. Hash = sha256(fee_notes + "" +
# data_gap_note)[:16]; see _fee_caveat_prose_hash.
FEE_CAVEAT_REVIEWED = {
    "colorado-renewal-fee": "0b62b2187bd2ffe5",
    "dc-renewal-fee": "b2b1b574bd29ab56",
    "delaware-renewal-fee": "15fa05d94e6c307b",
    "kentucky-renewal-fee": "f771d7c410038811",
    "louisiana-renewal-fee": "bc041a88c9c94436",
    "maine-renewal-fee": "d51e8bb03d98fe36",
    "massachusetts-renewal-fee": "9a81e4250902e941",
    "nebraska-renewal-fee": "61ef4e622561bce1",
    "nevada-renewal-fee": "41ec0898dedc84a4",
    "north-dakota-renewal-fee": "3c5997c5b1d544a9",
    "northern-mariana-islands-renewal-fee": "b505b3df1d4daa45",
    "ohio-renewal-fee": "0f4dbc936c2f6471",
    "oklahoma-renewal-fee": "2b5e2d17ad1823eb",
    "puerto-rico-renewal-fee": "372677b9cf741bcc",
    "south-carolina-renewal-fee": "3ac40c7931870e49",
    "texas-renewal-fee": "c5a64344f7ed73ad",
    "us-virgin-islands-renewal-fee": "62f25175c5456e62",
    "utah-renewal-fee": "c49c116db7b90303",
    "wisconsin-renewal-fee": "d7c3c68c6387d41d",
}


def _fee_caveat_prose_hash(r: dict) -> str:
    text = (r.get("fee_notes") or "") + "" + (r.get("data_gap_note") or "")
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]


def check_uncodified_cited_fee_caveat_reviewed(repo_root: Path) -> list[str]:
    path = repo_root / "data" / "renewal_fees.json"
    if not path.exists():
        return [f"[FEECAVEAT] {path} not found -- check is measuring nothing"]
    data = json.loads(path.read_text(encoding="utf-8"))
    errors = []
    for r in data["records"]:
        if r.get("fee_basis") == "codified":
            continue
        if not (r.get("citation_url") and r.get("citation")):
            continue
        if r.get("id") not in FEE_CAVEAT_REVIEWED:
            errors.append(
                f"[FEECAVEAT][{r.get('id')}] fee_basis={r.get('fee_basis')!r} but a citation is set, "
                f"so the page shows 'read the rule' and NOT the board-schedule caveat. Confirm "
                f"fee_notes (or data_gap_note if fee_usd is null) says in visible text that the "
                f"amount isn't in the cited law, then add the id to FEE_CAVEAT_REVIEWED."
            )
        elif FEE_CAVEAT_REVIEWED[r.get("id")] != _fee_caveat_prose_hash(r):
            errors.append(
                f"[FEECAVEAT][{r.get('id')}] fee_notes/data_gap_note changed since its caveat was "
                f"hand-reviewed (pinned {FEE_CAVEAT_REVIEWED[r.get('id')]}, now "
                f"{_fee_caveat_prose_hash(r)}). Re-read it, confirm it still says the amount "
                f"isn't in the cited law, then update the pin."
            )
    return errors

def check_firm_fee_disclosure(repo_root: Path) -> list[str]:
    """FEE-1/FEE-5 (AuditLab, 2026-09-09): Tennessee and then Colorado both
    shipped a renewal_fees.json record that named a dollar figure with no
    individual/firm qualifier, in a state that tracks a distinct firm
    license (license_type='firm' in cpa_deadlines.json) on its own cycle --
    a firm reader silently gets the individual number. FEE-1's own
    write-up proposed exactly this check; FEE-5 caught the SECOND instance
    of the same shape a few hours later, on a record that had just been
    freshly edited, and asked for it to be built rather than caught by
    hand a third time.

    Shipped as an advisory first (2026-09-09) while a 22-state research
    sweep closed the then-existing backlog (a hard fail would have blocked
    every unrelated ship until all 22 were individually researched).
    Promoted to a hard gate the same day once that sweep shipped clean --
    same enforcement level as check_fee_basis_supported() above, so a
    future record can't reintroduce this shape unnoticed.

    FEE-6/GATE-24 (AuditLab, 2026-09-09): the original substring test
    (`"firm" not in notes`) is satisfied by the substring "firm" inside
    "con**firm**ed" -- this dataset's dominant sourcing verb, appearing in
    11 of 55 renewal-fee records at the time this was found and growing
    with every board-confirmation closure (ga-cpe, tn-all, colorado). Two
    real disclosure gaps (nebraska-renewal-fee, nevada-renewal-fee) shipped
    through the hard gate with zero errors because both records happen to
    say "confirmed" without ever disclosing a firm figure. Fixed to a
    word-boundary match so "confirmed"/"affirm"/"firms" can't satisfy it
    the way a real "firm" mention should.
    """
    errors = []
    cpa_path = repo_root / "data" / "cpa_deadlines.json"
    fees_path = repo_root / "data" / "renewal_fees.json"
    if not cpa_path.exists() or not fees_path.exists():
        return [f"[GATE] {cpa_path} or {fees_path} not found -- check_firm_fee_disclosure() is measuring nothing without both."]
    cpa_data = json.loads(cpa_path.read_text(encoding="utf-8"))
    fees_data = json.loads(fees_path.read_text(encoding="utf-8"))
    firm_states = sorted({r["state_slug"] for r in cpa_data["records"] if r.get("license_type") == "firm"})
    fee_by_state = {r["state_slug"]: r for r in fees_data["records"]}
    firm_word_re = re.compile(r"\bfirms?\b", re.IGNORECASE)
    for slug in firm_states:
        r = fee_by_state.get(slug)
        if r is None:
            continue  # no renewal-fee record for this state at all -- a different gap, not this one
        notes = r.get("fee_notes") or ""
        gap = r.get("data_gap_note") or ""
        if not firm_word_re.search(notes) and not firm_word_re.search(gap):
            errors.append(
                f"[FEEDISCLOSURE][{r.get('id')}] state has a distinct firm license "
                f"(cpa_deadlines.json license_type='firm') but neither fee_notes nor "
                f"data_gap_note mentions 'firm' -- a firm reader silently gets the "
                f"individual figure. Either disclose the firm fee (same convention as "
                f"alabama-renewal-fee/tennessee-renewal-fee) or add a data_gap_note "
                f"saying it isn't established yet."
            )
    return errors


# STALE-27 (AuditLab, MEDIUM, 2026-10-02): a batch re-verification put 234
# of 246 dated records on the SAME day (2026-10-02), so all of them go
# stale together on 2026-11-02 -- 81 of those are cpa_deadlines, the one
# dataset the runtime guard (deadline.ts) reads, so that day would pause
# signups and all outbound sends for everyone at once, while also tripping
# every build gate simultaneously (the remediation itself can't be shipped
# until it's done). This is the exact trap AuditLab filed about twice
# before (2026-09-19, 09-25): clearing a cohort in one batch rebuilds the
# same wall ~31 days later. A preship check is the only version of "remember
# to stagger" that survives a busy remediation night.
#
# Orchestrator STOP (23:03 MDT, 2026-10-02), the morning of the first
# version of this gate: a flat "fail if any date has >10" is itself an
# outage -- 81 records ALREADY share 2026-10-02 from an earlier commit, so
# a flat cap blocks every ship (PR6, this gate's own deploy, any security
# fix) for the ~11 days HomeLab's tranche remediation needs, which is worse
# than the problem it prevents. Ratcheted instead: a hard failure only
# when (a) THIS change made some date's cohort grow past the cap (never
# regress further), or (b) a cohort already over cap is close enough to
# its own staleness cliff (verified + 30d12h UTC) that there's no longer enough lead time to safely
# stagger it before it actually pauses signups/sends. An over-cap cohort
# that is neither growing nor imminent is a loud advisory, not a block --
# the lead time IS the remediation plan, and the gate must not consume it.
CPA_DEADLINES_MAX_SHARED_VERIFICATION_DATE = 10
# How close to its own staleness cliff (verified + 30d12h UTC) an over-cap cohort may get
# before "stagger it" is no longer a credible plan and the gate hard-fails.
# HomeLab's tranche plan spreads ~8 cpa_deadlines records/day, so clearing
# even a large cohort takes days, not hours -- 14 days of lead time is
# comfortably more than that, with margin for a missed day.
CPA_DEADLINES_COHORT_IMMINENT_DAYS = 14
CPA_DEADLINES_STALENESS_THRESHOLD_DAYS = 30  # mirrors cpa_deadlines_staleness_check.py's own threshold -- the Worker guard trips at verified + 30d12h UTC (STALE-46), i.e. 12:00 UTC on the calendar date +30


def _cpa_deadlines_verification_date_counts(cpa_data: dict) -> tuple[dict[str, int], int]:
    """({normalized last_verified calendar date -> record count}, skipped
    count). Skips (and counts, AuditLab GATE-35: the skip used to be
    silent, so a dataset where most records carry no verification date at
    all would measure nothing and say nothing) missing/malformed dates --
    disclosing them is the whole fix, actually excluding them from the
    cohort count is still the staleness advisory's own job, not this
    one's.

    AuditLab GATE-36: keys on the NORMALIZED calendar date
    (`date.fromisoformat(value[:10])`), not the raw string -- "2026-12-01"
    and "2026-12-01T00:00:00Z" are the same real-world cohort and must
    count as one, or a single 20-record cohort split 50/50 between the two
    spellings would silently pass at 10 and 10 instead of failing at 20.
    Failure direction matters here: the old raw-string key failed SILENT
    (a pass that should have been a fail), the normalized key cannot
    under-count, only over-merge truly-same-day records, which is correct.
    """
    counts: dict[str, int] = {}
    skipped = 0
    for r in cpa_data.get("records", []):
        last_verified = r.get("last_verified")
        if not isinstance(last_verified, str) or not last_verified:
            skipped += 1
            continue
        try:
            normalized = date.fromisoformat(last_verified[:10]).isoformat()
        except ValueError:
            skipped += 1
            continue
        counts[normalized] = counts.get(normalized, 0) + 1
    return counts, skipped


CPA_DEADLINES_COHORT_BASELINE_RELPATH = "scripts/cohort_baseline.json"


def _cpa_deadlines_cohort_baseline_path(repo_root: Path) -> Path:
    return repo_root / "scripts" / "cohort_baseline.json"


def _load_cpa_deadlines_cohort_baseline(repo_root: Path) -> dict[str, int] | None:
    """Working-tree scripts/cohort_baseline.json: the per-date ceiling the
    ratchet enforces (STALE-37 fix -- see check_cpa_deadlines_verification_
    date_concentration()'s docstring for why this replaced reading data/
    cpa_deadlines.json's own HEAD commit as the baseline). A date present
    in this file but absent from its entries has no recorded ceiling
    tighter than the plain cap, so callers should default a missing ENTRY
    to CPA_DEADLINES_MAX_SHARED_VERIFICATION_DATE, not to "unbounded."

    Returns None -- distinct from {}, a real-but-empty baseline -- when the
    file itself doesn't exist or fails to parse: a checkout that has never
    adopted this mechanism (or lost the file) has nothing to ratchet
    against at all, which must fall through to the imminent-only backstop
    (same treatment as no git history), not be read as "every over-cap
    date just had its ceiling silently set to the plain cap."
    """
    path = _cpa_deadlines_cohort_baseline_path(repo_root)
    if not path.exists():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return None
    return {k: v for k, v in data.items() if isinstance(v, int) and not isinstance(v, bool)}


def _load_committed_cpa_deadlines_cohort_baseline(repo_root: Path) -> dict[str, int] | None:
    """The same baseline file as last COMMITTED (`git show HEAD:...`), used
    only to enforce that the baseline itself never moves up (STALE-37).
    Returns None -- distinct from {} -- if git isn't available, there's no
    HEAD yet, or the file didn't exist at HEAD: a caller must treat a
    missing committed baseline as "nothing to compare the working-tree
    baseline against," not as "every entry was just raised from zero.\""""
    git = shutil.which("git")
    if not git:
        return None
    result = subprocess.run(
        [git, "show", f"HEAD:{CPA_DEADLINES_COHORT_BASELINE_RELPATH}"], cwd=repo_root, capture_output=True, text=True,
    )
    if result.returncode != 0 or not result.stdout.strip():
        return None
    try:
        data = json.loads(result.stdout)
    except json.JSONDecodeError:
        return None
    return {k: v for k, v in data.items() if isinstance(v, int) and not isinstance(v, bool)}


def tighten_cpa_deadlines_cohort_baseline(repo_root: Path) -> dict[str, int]:
    """Lower (never raise) scripts/cohort_baseline.json to match the
    CURRENT working-tree cohort counts, for the nightly tranche job to call
    right after a shrink, in the same commit as the shrunk data. This is
    what "banks" remediation progress: without it, a cohort that shrinks
    from 81 to 40 and later bounces back up to 60 would still pass the
    ratchet (60 < the old 81 ceiling), silently giving back lead time that
    was already earned. Only ever lowers a date's ceiling, and only ever to
    its real current count -- never invents a tighter number than what the
    data actually shows, and never raises an existing entry (that direction
    is exactly what the STALE-37 fix blocks as laundering).
    """
    cpa_path = repo_root / "data" / "cpa_deadlines.json"
    current_counts: dict[str, int] = {}
    if cpa_path.exists():
        cpa_data = json.loads(cpa_path.read_text(encoding="utf-8"))
        current_counts, _skipped = _cpa_deadlines_verification_date_counts(cpa_data)
    existing = _load_cpa_deadlines_cohort_baseline(repo_root) or {}
    tightened = dict(existing)
    for verified_date, count in current_counts.items():
        ceiling = existing.get(verified_date, CPA_DEADLINES_MAX_SHARED_VERIFICATION_DATE)
        tightened[verified_date] = min(ceiling, count)
    path = _cpa_deadlines_cohort_baseline_path(repo_root)
    path.write_text(json.dumps(tightened, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    return tightened


def check_cpa_deadlines_verification_date_concentration(repo_root: Path) -> list[str]:
    """Hard-fails only on the three ratchet conditions below -- growth past
    a date's recorded ceiling, a ceiling itself being raised, or an
    over-cap cohort now too close to its own cliff to safely stagger.
    Everything else over cap is
    print_cpa_deadlines_cohort_concentration_advisory()'s job (loud, with
    a countdown, never affects the exit code).

    cpa_deadlines specifically (not cpe_hours/reinstatement/renewal_fees,
    which only block a build, never pause runtime) because it's the one
    dataset worker/src/deadline.ts's runtime guard reads -- a concentrated
    cohort there is a scheduled outage, not just a scheduled build-gate
    refusal. The other three share the same remediation discipline but
    rely on the existing advisory per-record staleness checks instead of a
    hard gate of their own.

    STALE-37 (AuditLab, MEDIUM, 2026-10-03): the first version of this
    ratchet used data/cpa_deadlines.json's own committed (HEAD) counts as
    the baseline. That has two failure modes, both measured by AuditLab:
    (a) a CLEAN working tree always equals its own HEAD, so the baseline
    reads flat every single run -- once the 2026-10-02 cohort enters its
    own 14-day imminent window (~2026-10-19), `preship_gate.py` run on an
    already-committed tree hard-fails even while remediation is actively
    shrinking the cohort, because a clean tree can never demonstrate the
    shrink the shrink-exemption needs to see. (b) a single commit that
    grows a cohort AND commits the grown data becomes its own new baseline
    forever after -- a one-time laundering move that permanently erases
    the early warning the ratchet exists to provide.

    Fixed by moving the baseline into its own committed file,
    scripts/cohort_baseline.json, which this gate treats as a ceiling that
    may only ever go DOWN:
      - the CURRENT data is compared against the baseline FILE's
        working-tree contents, never against data/cpa_deadlines.json's own
        git history -- so a clean post-commit tree still correctly reads
        as "at or under its ceiling," not "flat," and the shrink exemption
        keeps working after the commit that produced it, not only before.
      - the baseline file's working-tree contents are, separately, checked
        against its own last COMMITTED contents -- raising any date's
        ceiling is a hard failure in its own right, which is what closes
        the laundering hole: you can no longer grow the data and bump the
        ceiling to match in the same commit.
      - HomeLab's nightly tranche job calls
        tighten_cpa_deadlines_cohort_baseline() to lower the ceiling to the
        real current count once a shrink is confirmed, in the same commit
        as the shrunk data -- that is how progress gets permanently banked
        rather than being silently given back if a cohort bounces back up
        partway.
    """
    cpa_path = repo_root / "data" / "cpa_deadlines.json"
    if not cpa_path.exists():
        return [f"[GATE] {cpa_path} not found -- check_cpa_deadlines_verification_date_concentration() is measuring nothing."]
    cpa_data = json.loads(cpa_path.read_text(encoding="utf-8"))
    current_counts, _skipped = _cpa_deadlines_verification_date_counts(cpa_data)
    baseline = _load_cpa_deadlines_cohort_baseline(repo_root)
    committed_baseline = _load_committed_cpa_deadlines_cohort_baseline(repo_root)
    today = datetime.now(timezone.utc).date()

    errors = []
    # STALE-37: the baseline file is itself the ratchet's source of truth,
    # so it must be just as tamper-resistant as the thing it bounds -- a
    # working-tree edit that raises any date's ceiling above what was last
    # committed is exactly the laundering move this fix exists to close.
    # No committed baseline at all means nothing to compare against yet
    # (e.g. the commit that first introduces this file).
    if committed_baseline is not None:
        for verified_date, committed_ceiling in sorted(committed_baseline.items()):
            working_ceiling = (baseline or {}).get(verified_date, committed_ceiling)
            if working_ceiling > committed_ceiling:
                errors.append(
                    f"[STALE27-BASELINE][{verified_date}] {CPA_DEADLINES_COHORT_BASELINE_RELPATH} raises this "
                    f"date's ceiling from {committed_ceiling} to {working_ceiling} -- the baseline may only "
                    f"decrease. If the real cohort grew, that is the condition this ratchet exists to catch, "
                    f"not a reason to raise its own ceiling to match."
                )

    for verified_date, count in sorted(current_counts.items()):
        if count <= CPA_DEADLINES_MAX_SHARED_VERIFICATION_DATE:
            continue
        # (a) ratchet: a date's cohort may never exceed the best (lowest)
        # it has ever been recorded at in scripts/cohort_baseline.json. A
        # date absent from the baseline has no ceiling tighter than the
        # plain cap yet -- the first time a date goes over cap, there is
        # nothing recorded to shrink from, so it ratchets against the cap
        # itself until tighten_cpa_deadlines_cohort_baseline() records a
        # real ceiling for it. No baseline FILE at all (None -- a checkout
        # that has never adopted this mechanism, or lost the file) means
        # there is nothing to ratchet against -- skip straight to (b)
        # rather than silently treating "no baseline" as "every over-cap
        # date has a ceiling of exactly the plain cap."
        if baseline is not None:
            ceiling = baseline.get(verified_date, CPA_DEADLINES_MAX_SHARED_VERIFICATION_DATE)
            if count > ceiling:
                errors.append(
                    f"[STALE27-RATCHET][{verified_date}] this date's cohort is {count}, above its recorded "
                    f"ceiling of {ceiling} in {CPA_DEADLINES_COHORT_BASELINE_RELPATH} (cap "
                    f"{CPA_DEADLINES_MAX_SHARED_VERIFICATION_DATE}) -- never let a date's cohort get WORSE "
                    f"than the best it has ever been recorded at. Verify onto a different, less-crowded date "
                    f"instead."
                )
                continue  # (a) and (b) are not both reported for the same date -- (a) already explains why this ships red
            # AuditLab pre-review (2026-10-02, stale27_ratchet_prereview.md):
            # a cohort that SHRANK below its recorded ceiling is evidence
            # the remediation is actively working -- if (b) below fired on
            # it anyway once imminent, every one of HomeLab's own
            # incremental tranche commits (each one shrinking the cohort
            # by ~8) would hard-fail during the final 14 days, reproducing
            # the EXACT deadlock this gate was rewritten to fix, just
            # delayed to ~10-19 instead of today. Never block a shrinking
            # cohort on imminence grounds -- only a FLAT (stalled) or
            # growing one.
            if count < ceiling:
                continue
        # (b) imminent: already at its own recorded ceiling (flat -- a
        # stalled remediation, the real backstop this exists for) and
        # close enough to its own staleness cliff (verified + 30d12h UTC) that there's no
        # longer enough lead time to safely stagger it before it actually
        # pauses signups/sends.
        try:
            stale_on = date.fromisoformat(verified_date) + timedelta(days=CPA_DEADLINES_STALENESS_THRESHOLD_DAYS)  # STALE-46: guard trips at 12:00 UTC on this date
        except ValueError:
            continue  # malformed date -- the staleness advisory's own job, not this one's
        days_until_stale = (stale_on - today).days
        if days_until_stale <= CPA_DEADLINES_COHORT_IMMINENT_DAYS:
            errors.append(
                f"[STALE27-IMMINENT][{verified_date}] {count} cpa_deadlines records share this last_verified date "
                f"(cap {CPA_DEADLINES_MAX_SHARED_VERIFICATION_DATE}) and go stale together in "
                f"{days_until_stale} day(s) ({stale_on.isoformat()}) -- pausing signups and all outbound "
                f"sends on that one day. Too close to stagger safely now; this must be cleared before shipping."
            )
    return errors


_SUNSET_MON = r"(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)"
_SUNSET_DATE_RE = re.compile(r"(?P<iso>\b(?P<iy>\d{4})-(?P<im>\d{2})-(?P<id>\d{2})\b)|\b(?P<mon>" + _SUNSET_MON + r")\.?\s+(?P<d>\d{1,2})(?:,?\s+(?P<y>\d{4}))?\b", re.IGNORECASE)
_SUNSET_TRIG_RE = re.compile(r"\b(?:emergency|time-limited|temporary|interim|stopgap|sunset\w*)\b", re.IGNORECASE)
_SUNSET_VERB_RE = re.compile(
    r"\b(?:expir\w*|sunset\w*|laps\w*|terminat\w*|repeal\w*|valid through|effective until)\b|\bscheduled for repeal\b", re.IGNORECASE)
_SUNSET_WINDOW = 300
_SUNSET_MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]
# REG-7: states whose prose names a sunset we deliberately do NOT track as a field, each with the reason. Every
# entry must still be matched by the detector (test_mobility_sunset_gate), so a stale exemption fails loudly.
# Keyed on the exempted DATE, not the state (REG-8): another sunset in the same state still errors.
SUNSET_PROSE_EXEMPT = {
    "new-mexico": {
        "date": "2030-07-01",
        "reason": "statute-wide Public Accountancy Act sunset, routinely extended; no mobility rule hangs on it",
    },
}


def _sunset_prose_dates(text: str, today: date, include_past: bool = False) -> list:
    """Every pending sunset date the prose names, as ISO strings, in order of appearance; None stands for a
    year-less date (pending, but not comparable to an exemption). Shape, not list (REG-7): a time-limit word
    (emergency/temporary/time-limited/interim/stopgap/sunset) and an end verb (expir*/sunset*/laps*/terminat*/
    repeal*/valid through/effective until) within 300 chars of each other in either order and across sentence
    boundaries, with a date beside the verb that has NOT already passed (an already-passed repeal is history).
    include_past (SRC-123b, published copy only) keeps passed dates: a page asserting a sunset is more wrong
    after the date, not less."""
    out: list = []
    for v in _SUNSET_VERB_RE.finditer(text):
        if not _SUNSET_TRIG_RE.search(text[max(0, v.start() - _SUNSET_WINDOW): v.end() + _SUNSET_WINDOW]):
            continue
        for dm in _SUNSET_DATE_RE.finditer(text[max(0, v.start() - 120): v.end() + 120]):
            try:
                if dm.group("iso"):
                    d = date(int(dm.group("iy")), int(dm.group("im")), int(dm.group("id")))
                elif dm.group("y"):
                    d = date(int(dm.group("y")), _SUNSET_MONTHS.index(dm.group("mon")[:3].lower()) + 1, int(dm.group("d")))
                else:
                    iso = None
                    if iso not in out:
                        out.append(iso)
                    continue
            except ValueError:
                continue
            if (include_past or d >= today) and d.isoformat() not in out:
                out.append(d.isoformat())
    return out


def _sunset_prose_hit(text: str, today: date) -> bool:
    return bool(_sunset_prose_dates(text, today))


def _unexempted_sunset_dates(slug, r: dict, today: date) -> list:
    """Pending sunset dates in the record's prose that the date-keyed exemption does not cover (REG-8)."""
    exempt = (SUNSET_PROSE_EXEMPT.get(slug) or {}).get("date")
    found: list = []
    for f in ("citation", "data_gap_note", "notes"):
        for d in _sunset_prose_dates(r.get(f) or "", today):
            if d is None or d != exempt:
                found.append(d)
    return found


def check_mobility_sunset_field(repo_root: Path, today: date | None = None) -> list[str]:
    """AuditLab REG-6 (2026-10-12): a mobility rule that rests on time-limited legislation (D.C. Act 26-399, an
    emergency act expiring 2026-11-08) must carry its end date in the date-typed `rule_expires_on` field, because
    prose is the one place nothing can fire on. Three hard conditions on worker/src/mobility_rules.json:
      1. a record whose citation / data_gap_note / notes says emergency|temporary|time-limited ... expir*
         has a valid ISO `rule_expires_on`;
      2. any `rule_expires_on` present is a valid ISO date;
      3. once the date has arrived, verified_date must be on or after it -- the Worker is already returning
         not_verified for that row (mobility.ts sunsetHasPassedUnverified), so this is the alarm, not a new block."""
    path = repo_root / "worker" / "src" / "mobility_rules.json"
    if not path.exists():
        return []
    today = today or date.today()
    errors: list[str] = []
    for r in json.loads(path.read_text(encoding="utf-8"))["records"]:
        slug = r.get("state_slug")
        exp = r.get("rule_expires_on")
        parsed = None
        if exp is not None:
            try:
                parsed = date.fromisoformat(str(exp))
            except ValueError:
                errors.append(f"[REG-6][{slug}] rule_expires_on={exp!r} is not an ISO date")
        elif _unexempted_sunset_dates(slug, r, today):
            errors.append(
                f"[REG-6][{slug}] citation/data_gap_note/notes describe time-limited (emergency/temporary) "
                "legislation that expires, but the record has no date-typed rule_expires_on -- the sunset exists "
                "only in prose, so no gate or monitor can fire on it"
            )
        if parsed is not None and parsed <= today:
            vd = r.get("verified_date")
            try:
                ok = vd is not None and date.fromisoformat(str(vd)) >= parsed
            except ValueError:
                ok = False
            if not ok:
                errors.append(
                    f"[REG-6][{slug}] rule_expires_on={exp} has arrived and verified_date={vd} is before it: "
                    "re-verify what governs now (permanent law / successor / reversion), update the record, then "
                    "clear or move rule_expires_on. The Worker is returning not_verified for this state until then."
                )
    return errors


# SRC-122 (2026-10-29): published pages that name a pending sunset date no mobility record backs, keyed by
# docs-relative path -> {"date", "reason"}. Empty: nothing published today needs one.
SUNSET_PUBLISHED_EXEMPT: dict = {}


_PUBLISHED_ATTR_RE = re.compile(r"""\b(?:content|title|alt|aria-label)\s*=\s*(?:"([^"]*)"|'([^']*)')""", re.IGNORECASE)
_LD_JSON_RE = re.compile(r"""(?is)<script\b[^>]*type\s*=\s*["']application/ld\+json["'][^>]*>(.*?)</script>""")


def _ld_json_strings(node) -> list:
    if isinstance(node, str):
        return [node]
    if isinstance(node, dict):
        node = list(node.values())
    if isinstance(node, list):
        return [t for v in node for t in _ld_json_strings(v)]
    return []


def _published_text(raw: str) -> str:
    """Element text plus the copy that lives outside it (SRC-123a): meta/og/twitter descriptions, title/alt/
    aria-label attributes, and ld+json string values, each its own paragraph. Executable <script> and <style>
    stay out -- code, not copy."""
    parts = [re.sub(r"<[^>]+>", " ", re.sub(r"(?is)<(script|style)\b.*?</\1>", " ", raw))]
    parts += [m.group(1) if m.group(1) is not None else m.group(2) for m in _PUBLISHED_ATTR_RE.finditer(raw)]
    for m in _LD_JSON_RE.finditer(raw):
        try:
            parts += _ld_json_strings(json.loads(m.group(1)))
        except ValueError:
            parts.append(m.group(1))  # unparseable ld+json is still scanned as text
    return html.unescape("\n\n".join(parts))


def check_published_sunset_prose(repo_root: Path, today: date | None = None) -> list[str]:
    """AuditLab SRC-122 addendum (2026-10-29): check_mobility_sunset_field reads only the record prose, so when
    D.C.'s rule went permanent and its record was rewritten the gate went green while the blog body, <h1>, meta
    description and /blog/ card still asserted the dead 2026-11-08 sunset. Same detector, published corpus:
    every sunset date, passed or pending (SRC-123b), in the published text of docs/**/*.html|xml (SRC-123a:
    attributes and ld+json included) must be the rule_expires_on of some
    mobility record (a sunset the Worker is tracking), a SUNSET_PROSE_EXEMPT date, or a per-page
    SUNSET_PUBLISHED_EXEMPT date. A year-less date is never covered."""
    docs = repo_root / "docs"
    if not docs.exists():
        return []
    today = today or date.today()
    backed: set = {ex["date"] for ex in SUNSET_PROSE_EXEMPT.values()}
    rules = repo_root / "worker" / "src" / "mobility_rules.json"
    if rules.exists():
        for r in json.loads(rules.read_text(encoding="utf-8"))["records"]:
            if r.get("rule_expires_on"):
                backed.add(str(r["rule_expires_on"]))
    errors: list[str] = []
    for page in sorted([*docs.rglob("*.html"), *docs.rglob("*.xml")]):
        rel = page.relative_to(docs).as_posix()
        page_ok = backed | {(SUNSET_PUBLISHED_EXEMPT.get(rel) or {}).get("date")}
        bad = [d for d in _sunset_prose_dates(_published_text(page.read_text(encoding="utf-8", errors="replace")), today,
                                              include_past=True)
               if d is None or d not in page_ok]
        if bad:
            errors.append(
                f"[SRC-122][docs/{rel}] published text names a pending sunset {', '.join(d or 'with no year' for d in bad)} "
                "that no mobility record's rule_expires_on backs -- the rule it describes is untracked or no longer "
                "sunsets; correct the copy (generate.py) or record the date"
            )
    return errors


_CHANGEOVER_PRESENT_RE = re.compile(
    r"\b(?:right now|as of now|currently|today(?:'s)?|at present|for now|in the meantime|is (?:replacing|changing|switching)|"
    r"isn't changing)\b", re.IGNORECASE)
_PRESENT_THROUGH_RE = re.compile(r"\b(?:is|are)\s+(?:[\w=-]+\s+){0,3}?through\s+", re.IGNORECASE)
# SRC-126: a flux row must carry this stamp, dated its verified_date -- an absence test, because banning
# present-tense phrases (limb 1) misses every other wording of a transient status. SRC-128: dated rows too --
# a rule_changes_on does not bound a transient status that is about some other event (Illinois's rulemaking).
_FLUX_STAMP_RE = re.compile(r"\bas of our\s+(?P<when>[A-Za-z]+\.?\s+\d{1,2},?\s+\d{4})\s+check\b", re.IGNORECASE)
# slug -> reason: a flux row that genuinely states standing law (or names both changeover periods) and needs no
# as-of date. Re-read the row's flux_summary before trusting an entry here: an edit can add a transient status.
SRC126_EXEMPT: dict = {
    "alabama": "past-tense settled law: HB59 took effect 2026-10-01 and r. 30-X-3-.04 was amended eff. 2026-10-15",
    "arizona": "names both periods of the 2027-01-01 changeover; no pending step is asserted",
    "oklahoma": "names both periods of the 2026-11-01 changeover; no pending step is asserted",
}


def _iso_from_date_match(dm) -> str | None:
    try:
        if dm.group("iso"):
            return date(int(dm.group("iy")), int(dm.group("im")), int(dm.group("id"))).isoformat()
        if dm.group("y"):
            return date(int(dm.group("y")), _SUNSET_MONTHS.index(dm.group("mon")[:3].lower()) + 1,
                        int(dm.group("d"))).isoformat()
    except ValueError:
        pass
    return None


def check_mobility_changeover_tense(repo_root: Path) -> list[str]:
    """AuditLab SRC-124 (2026-10-29): Oklahoma's flux_summary said "Right now the test is close to universal" and
    its blog metadata said the rule "is open through Oct. 31, 2026" -- both true until 2026-11-01 and false after,
    while the Worker keeps serving flux_summary verbatim (mobility.ts flux not_verified path) and GATE-60 only
    blocks the next ship. Copy around a dated changeover must name the period, not assert the present:
      1. any record with a flux_summary: it carries no present-tense marker (right now / as of now / currently /
         today / for now / in the meantime / is replacing|changing|switching / isn't changing), whatever the date.
         SRC-125: this used to scan only rule_changes_on rows, so Oregon (no scheduled date) served a comment window
         that closed 2026-09-24 as open "right now" -- an undated flux row is the case nothing else is watching;
      2. published docs text (meta/attr/ld+json included): no "is/are ... through <date>" where that date is the
         day before some record's rule_changes_on or is some rule_expires_on;
      3. SRC-126: limb 1 is a vocabulary test, so "hasn't published anything yet" passed unstamped. Every flux row
         (not in SRC126_EXEMPT) must say "As of our <Month D, YYYY> check", and that date must equal its
         verified_date -- re-verifying a row forces its copy to be re-dated too. SRC-128: this used to skip rows
         with a rule_changes_on, so Illinois served "rules haven't been updated ... yet" unstamped."""
    rules = repo_root / "worker" / "src" / "mobility_rules.json"
    if not rules.exists():
        return []
    errors: list[str] = []
    boundary: set = set()
    for r in json.loads(rules.read_text(encoding="utf-8"))["records"]:
        slug = r.get("state_slug")
        rco = r.get("rule_changes_on")
        if rco:
            try:
                boundary.add((date.fromisoformat(str(rco)) - timedelta(days=1)).isoformat())
            except ValueError:
                pass
        hits = sorted({m.group(0).lower() for m in _CHANGEOVER_PRESENT_RE.finditer(r.get("flux_summary") or "")})
        if hits:
            errors.append(
                f"[SRC-124][{slug}] flux_summary says {', '.join(repr(h) for h in hits)} "
                + (f"around a rule_changes_on={rco} changeover -- it is served verbatim on both sides of that date; "
                   "name the period instead (\"through <day before>, ...\" / \"from <date>, ...\")" if rco else
                   "with no scheduled date to bound it (SRC-125) -- it goes false silently on the next action; "
                   "stamp it (\"As of our <verified_date> check, ...\") or put an elapsed step in the past tense")
            )
        flux = r.get("flux_summary") or ""
        if flux and slug not in SRC126_EXEMPT:
            sm = _FLUX_STAMP_RE.search(flux)
            dm = _SUNSET_DATE_RE.fullmatch(sm.group("when")) if sm else None
            stamped = _iso_from_date_match(dm) if dm else None
            if not sm:
                errors.append(
                    f"[SRC-126][{slug}] flux_summary has no \"As of our <date> check\" stamp -- "
                    "a transient status in any wording goes false silently on the board's next action; stamp it with "
                    "the verified_date, or add the slug to SRC126_EXEMPT with the reason it is standing law")
            elif stamped != str(r.get("verified_date")):
                errors.append(
                    f"[SRC-126][{slug}] flux_summary stamp {sm.group('when')!r} ({stamped}) != verified_date "
                    f"{r.get('verified_date')} -- re-date the copy when the row is re-verified")
        if r.get("rule_expires_on"):
            boundary.add(str(r["rule_expires_on"]))
    docs = repo_root / "docs"
    if docs.exists():
        for page in sorted([*docs.rglob("*.html"), *docs.rglob("*.xml")]):
            text = _published_text(page.read_text(encoding="utf-8", errors="replace"))
            bad = []
            for m in _PRESENT_THROUGH_RE.finditer(text):
                dm = _SUNSET_DATE_RE.match(text, m.end())
                iso = _iso_from_date_match(dm) if dm else None
                if iso in boundary and iso not in bad:
                    bad.append(iso)
            if bad:
                errors.append(
                    f"[SRC-124][docs/{page.relative_to(docs).as_posix()}] published text says a rule \"is ... through\" "
                    f"{', '.join(bad)}, a mobility changeover boundary -- false the day after; name both periods "
                    "(generate.py)"
                )
    return errors


def print_mobility_sunset_advisory(repo_root: Path, today: date | None = None) -> None:
    """Non-blocking countdown for every rule_expires_on still ahead, so the re-verify has a visible clock."""
    path = repo_root / "worker" / "src" / "mobility_rules.json"
    if not path.exists():
        return
    today = today or date.today()
    print("\n--- mobility-sunset advisory (REG-6; an ARRIVED unverified sunset is reported above as a failure) ---")
    rows = []
    for r in json.loads(path.read_text(encoding="utf-8"))["records"]:
        try:
            d = date.fromisoformat(str(r.get("rule_expires_on")))
        except ValueError:
            continue
        if d > today:
            rows.append((d, r.get("state_slug")))
    if not rows:
        print("  none pending")
    for d, slug in sorted(rows):
        print(f"  {slug}: rule_expires_on {d.isoformat()} in {(d - today).days} day(s) -- re-verify on or after that date")


def print_cpa_deadlines_cohort_concentration_advisory(repo_root: Path) -> None:
    """The loud, non-blocking half of STALE-27's gate: every cpa_deadlines
    cohort over CPA_DEADLINES_MAX_SHARED_VERIFICATION_DATE that the hard
    gate above did NOT fail on (not grown by this change, not yet
    imminent) -- printed with its own countdown so the remediation has a
    visible clock on every single ship, not just the ones that trip."""
    cpa_path = repo_root / "data" / "cpa_deadlines.json"
    if not cpa_path.exists():
        return
    cpa_data = json.loads(cpa_path.read_text(encoding="utf-8"))
    current_counts, skipped = _cpa_deadlines_verification_date_counts(cpa_data)
    over_cap = {d: c for d, c in current_counts.items() if c > CPA_DEADLINES_MAX_SHARED_VERIFICATION_DATE}
    print("\n--- cpa-deadlines-cohort-concentration advisory (STALE-27; a HARD-FAILING date is reported above, not here) ---")
    if skipped:
        # AuditLab GATE-35: this used to be a silent skip -- a dataset where
        # most records carry no (or a malformed) last_verified would measure
        # nothing and say nothing. Reported unconditionally, not just when
        # it's suspiciously large, so the measurement is always honest
        # about its own coverage.
        print(f"  {skipped} record(s) skipped (missing/malformed last_verified) -- not counted in any cohort; see the staleness advisory.")
    if not over_cap:
        print(f"  no cpa_deadlines last_verified date currently shares more than {CPA_DEADLINES_MAX_SHARED_VERIFICATION_DATE} records.")
        return
    today = datetime.now(timezone.utc).date()
    for verified_date, count in sorted(over_cap.items()):
        try:
            stale_on = date.fromisoformat(verified_date) + timedelta(days=CPA_DEADLINES_STALENESS_THRESHOLD_DAYS)  # STALE-46: guard trips at 12:00 UTC on this date
            days_until_stale = (stale_on - today).days
            countdown = f"goes stale in {days_until_stale}d ({stale_on.isoformat()}) -- pauses signups and all outbound sends that day"
        except ValueError:
            countdown = "last_verified is malformed -- see the staleness advisory"
        print(f"  [{verified_date}] {count} records (cap {CPA_DEADLINES_MAX_SHARED_VERIFICATION_DATE}) -- {countdown}")
    print("  Not blocking yet -- HomeLab's tranche remediation is staggering these onto separate dates.")


def check_renewal_fee_currency(repo_root: Path) -> list[str]:
    """Roadmap 2026-08-11 (14:30 item #6): the state pages now show a public,
    dated renewal-fee claim (or an honest "unconfirmed" disclosure) sourced
    from data/renewal_fees.json -- same promote-to-hard-gate shape as
    check_cpe_hours_currency() above, so this dataset can't silently drift
    stale the way CPE hours briefly did before BADGE-1 caught it."""
    sys.path.insert(0, str(repo_root / "scripts"))
    try:
        import renewal_fee_staleness_check as rfsc
    except Exception as e:
        # GATE-20 (AuditLab, 2026-08-29): was a truly silent skip.
        return [f"[GATE-20] scripts/renewal_fee_staleness_check.py could not be imported ({type(e).__name__}: {e}); check_renewal_fee_currency() is measuring nothing and must be repaired."]
    data_path = repo_root / "data" / "renewal_fees.json"
    if not data_path.exists():
        # GATE-19 (AuditLab, 2026-08-29): was a truly silent skip.
        return [f"[GATE-19] {data_path} not found -- this data file should always exist; check_renewal_fee_currency() is measuring nothing without it"]
    data = json.loads(data_path.read_text(encoding="utf-8"))
    _fresh, stale, unparseable, missing = rfsc.collect_stale(data["records"])
    errors = []
    for r, age_days in stale:
        errors.append(
            f"[FEE][{r['id']}] {r.get('state')} -- verified_date={r['verified_date']} is {age_days}d old, "
            f"past the {rfsc.STALENESS_THRESHOLD_DAYS}-day recheck cadence -- re-verify against the "
            f"official source and bump verified_date before shipping"
        )
    for r in unparseable:
        errors.append(f"[FEE][{r['id']}] {r.get('state')} -- verified_date={r.get('verified_date')!r} is unparseable -- treat as stale")
    for r in missing:
        errors.append(f"[FEE][{r['id']}] {r.get('state')} -- verified_date is missing entirely -- treat as stale")
    return errors


# ---------------------------------------------------------------------------
# DERIV-1 (2026-08-14). Some reinstatement records don't state an independent
# dollar amount -- they DERIVE one from a state's base renewal fee, and print
# the computed result as customer-facing copy. That coupling is invisible:
# editing renewal_fees.json looks like a one-record change and silently
# desyncs a different dataset's published figures.
#
# This is not hypothetical. Texas's base fee was corrected 118 -> 112 the same
# day this check was written; its reinstatement record multiplies that base by
# 22 TAC 515.5's 1.5x/2x/3x tiers and was still publishing $177/$236/$354.
# Nothing would have caught it -- the record's own verified_date was fresh and
# every citation was valid. It was found only because a build output was
# grepped by hand for the old number.
#
# Each entry names the base fee it depends on and the exact arithmetic, and
# the check asserts the RESULT literally appears in the prose. So a base-fee
# edit fails the build until the dependent copy is updated with it.
#
# Deliberately a hand-maintained registry, not a prose-scanner: a regex over
# "$N" in fee notes matches dozens of unrelated amounts and would be noise.
# Adding an entry is 3 lines; a wrong entry is worse than a missing one.
_DERIVED_FEE_CHECKS: list[dict] = [
    {
        "state": "texas", "field": "reinstatement_fee_notes",
        "why": "22 TAC 515.5 tiers the reinstatement fee as a multiple of the base renewal fee",
        # (label, multiplier, addend)
        "terms": [("1.5x tier", 1.5, 0), ("2x tier", 2.0, 0), ("3x tier", 3.0, 0)],
    },
    {
        "state": "wisconsin", "field": "reinstatement_fee_notes",
        "why": "the $68 total is the base renewal fee plus the $25 late fee at Wis. Stat. 440.08(3)(a)",
        "terms": [("renewal + $25 late fee", 1.0, 25)],
    },
    {
        "state": "rhode-island", "field": "reinstatement_fee_notes",
        "why": "total out-of-pocket is the $500 reinstatement fee plus the triennial renewal fee",
        "terms": [("reinstatement + renewal total", 1.0, 500)],
    },
    {
        "state": "south-dakota", "field": "reinstatement_fee_notes",
        "why": "ARSD 20:75:03:03 is the base renewal fee plus a $100/year late fee; the stated minimum is one year",
        "terms": [("minimum, lapse under 1 year", 1.0, 100)],
    },
    {
        "state": "montana", "field": "reinstatement_fee_notes",
        "why": "the late-renewal penalty is 100% of the renewal fee, so the stated rough total is double it",
        "terms": [("renewal + 100% penalty", 2.0, 0)],
    },
    {
        "state": "california", "field": "reinstatement_fee_notes",
        "why": "Bus. & Prof. Code 163.5 sets the delinquency fee at 50% of the renewal fee",
        "terms": [("50% delinquency fee", 0.5, 0)],
    },
    {
        "state": "idaho", "field": "reinstatement_fee_notes",
        "why": "IDAPA 24.30.01.400 sums the unpaid license fees for the preceding 3 cycles",
        "terms": [("3-cycle representative case", 3.0, 0)],
    },
    {
        "state": "vermont", "field": "reinstatement_fee_notes",
        "why": "3 V.S.A. 127(d)(1): renewal fee plus a $100 flat penalty within 30 days",
        "terms": [("renewal + $100 flat penalty", 1.0, 100)],
    },
    {
        "state": "south-carolina", "field": "reinstatement_fee_notes",
        # Registered 2026-08-14 when CITE-21 #6 closed: the field now carries
        # the codified $500 and the prose quotes the $595 total ($95 renewal +
        # $500 reinstatement), matching the rhode-island pattern above.
        "why": "total out-of-pocket is the $500 codified reinstatement fee plus the annual renewal fee",
        "terms": [("reinstatement + renewal total", 1.0, 500)],
    },
    # DERIV-2 (AuditLab, 2026-08-20): registered 6 real couplings an
    # arithmetic sweep found unguarded -- same exposure DERIV-1 exists to
    # prevent (Texas's base moved 118 -> 112 while its reinstatement record
    # kept publishing the old-base-derived totals; nothing caught it until a
    # build output was grepped by hand). All 6 are correct against current
    # base fees today; the risk is a future base-fee edit silently
    # falsifying them, which is exactly what already happened once.
    {
        # Structured field, not prose -- see check_derived_fee_consistency()'s
        # numeric-field branch above.
        "state": "maryland", "field": "reinstatement_fee_usd",
        "why": "COMAR 09.24.01.09.B(9)/(4) sets the reinstatement fee at double the standard renewal fee",
        "terms": [("2x renewal fee", 2.0, 0)],
    },
    {
        "state": "alaska", "field": "reinstatement_fee_usd",
        "why": "12 AAC 02.340(4)/(13): the biennial renewal fee plus a $100 delayed-renewal penalty",
        "terms": [("renewal + $100 penalty (under-1-year lapse)", 1.0, 100)],
    },
    {
        "state": "nebraska", "field": "reinstatement_fee_usd",
        "why": "no separately named reinstatement fee is published; a returning registrant pays the board's current Active Permit to Practice fee",
        "terms": [("equals the base renewal fee", 1.0, 0)],
    },
    {
        "state": "utah", "field": "reinstatement_fee_notes",
        "why": "DOPL's reinstatement application: $50 reinstatement fee plus the license renewal fee, for a license expired under 2 years",
        "terms": [("reinstatement + renewal total, under-2-year lapse", 1.0, 50)],
    },
    {
        "state": "pennsylvania", "field": "reinstatement_fee_notes",
        "why": "the reinstatement fee is paid IN ADDITION TO the current biennial renewal fee",
        "terms": [("reinstatement + renewal total", 1.0, 35)],
    },
    {
        "state": "west-virginia", "field": "reinstatement_fee_notes",
        "why": "W. Va. C.S.R. Sec1-1-18: base renewal fee, plus an $85 reinstatement fee and a $50 late fee (both fixed, not derived from the base)",
        "terms": [("base + $220 total", 1.0, 135)],
    },
]


# ---------------------------------------------------------------------------
# SRC-5 (2026-08-14, orchestrator/AuditLab recommendation after two block
# claims survived a sweep aimed at them): a reader-facing note may only
# assert that a source "blocks" access if source_check.py actually returns
# BLOCKED for that record's own URLs. Without this, "my parser choked"
# prose can quietly re-enter data_gap_note and nothing catches it until the
# next manual audit. Network calls at gate time are deliberately capped to
# ONLY the records whose notes make a block claim (a handful), not all 245.
#
# SRC-7 (2026-08-20): the phrase-list regex used to live here as its own
# copy; moved to source_check.BLOCK_CLAIM_RE (see that module for the full
# rationale) so this check and gap_list_check.py's inventory can't drift
# out of sync the way they already had -- see that constant's own comment.
#
# SRC-8 (2026-08-20): this list ALSO used to live here as its own copy, one
# field per dataset -- missing that cpa_deadlines.json carries a SECOND
# gap-note-shaped field (verification_note), which is where ak-individual/
# ak-firm's block claim actually lived. That meant those two records were
# never scanned by this check at all, before or after SRC-7's regex fix --
# a structurally different miss than a phrase-list gap. Moved to
# source_check.GAP_NOTE_FIELDS (imported, not copied) for the same reason
# as BLOCK_CLAIM_RE.
# ---------------------------------------------------------------------------


# ---------------------------------------------------------------------------
# DATA-7 (2026-08-14, AuditLab, found on a live page): correcting a claim in
# one field does NOT correct it in its siblings. Louisiana's fee_notes was
# rewritten to say no multiplier is codified while data_gap_note -- rendered
# right below it as "Sourcing note:" -- kept naming "twice the renewal fee"
# as a live possibility. The page argued with itself. A per-record content
# sweep cannot catch this, because each field reads fine alone; only grepping
# for the phrase you deleted finds it.
#
# This registry is that grep, run at build time. Each entry is a claim we
# affirmatively disproved against primary text, plus the record it belongs
# to -- so the phrase can never quietly reappear in ANY rendered field of
# that record. Scoped per-record on purpose: "$150" is wrong for Arkansas's
# renewal fee and perfectly correct for New Jersey's reinstatement fee, so a
# global phrase ban would be pure noise.
_RETIRED_CLAIMS: list[tuple[str, str, str]] = [
    # (record id, phrase that must not reappear, why it was retired)
    ("louisiana-reinstatement", "twice the renewal",
     "no multiplier is codified anywhere in the board's rules (SRC-1)"),
    # SRC-287 (2026-11-22): the 11-22 lapse_trigger retraction disproved two
    # more phrasings of the same superseded pre-2023 1105(B)(7) text (served by
    # the Cornell mirror). verification_history quotes them and is skipped.
    ("louisiana-reinstatement", "equal to the current renewal fee",
     "the current 1105(B)(7) says a delinquent fee 'may be assessed' and sets no amount; the Board fee table sets it (SRC-287)"),
    ("louisiana-reinstatement", "reinstatement renewal fee",
     "superseded pre-2023 1105(B)(7) wording; the current rule has no 'reinstatement renewal fee' multiple (SRC-287)"),
    ("oh-individual", "January 31 grace",
     "no ORC/OAC text establishes a grace period; a late fee accrues monthly (SRC-6)"),
    ("oh-individual", "3-group cohort",
     "the cohort is arithmetic of the triennial cycle, not a stated three-group system (SRC-6)"),
    ("rhode-island-renewal-fee", "statutory maximum",
     "R.I. Gen. Laws 5-3.1-7(f) sets $375 as a MINIMUM, not a maximum (SRC-6)"),
    ("virginia-renewal-fee", "no late fee",
     "18VAC5-22-20(A) codifies a $100 untimely-renewal fee (SRC-6)"),
    ("south-dakota-renewal-fee", "stale $50",
     "ARSD 20:75:03:12 was amended eff. 2026-07-01 and now codifies $100 (SRC-6)"),
    ("colorado-renewal-fee", "24-34-102",
     "repealed; the fee provision moved to 12-20-105 in 2019 (SRC-6)"),
    ("tn-all", "older administrative rule",
     "the conflicting annual-firm-permit rule is the CURRENT compilation (SRC-6)"),
    ("arkansas-renewal-fee", "$150 annual",
     "the board's rules set $110; $150 is the reinstatement fee (SRC-6)"),
    ("texas-renewal-fee", "$118",
     "unsourced; the Board's published figure is $112 (CITE-21)"),
    ("ga-cpe", "16 hours shall be in accounting",
     "superseded pre-2024 text; the current rule requires 50% technical (SRC-6)"),
    ("az-individual", "5:00pm",
     "no such cutoff in the current A.A.C. R4-1-345(B) text"),
    ("az-firm", "5:00pm",
     "no such cutoff in the current A.A.C. R4-1-345(B) text"),
    ("co-firm", "next up, 2029",
     "POST-10: a single firm year asserted for every Colorado firm is false for part -- the"
     " cohort a firm is in depends on when it last renewed. Do NOT shorten to a bare '2029':"
     " the correction note and cohort-evidence sentence legitimately contain it"),
]
_RETIRED_SKIP_FIELDS = {"verification_history", "verification_note", "status_evidence"}


# ---------------------------------------------------------------------------
# The published post states three rules that "now run on every build". Two of
# them were genuinely gated when it shipped (block claims -> SRC-5, derived
# figures -> DERIV-1). The first -- "primary sources only as the citation of
# record" -- was NOT: nothing stopped a new third-party-mirror citation from
# being added tomorrow, and SRC-6 proved that gap is live, finding
# oregon.public.law had survived SRC-1 because that sweep only matched three
# hosts by name. This closes it, so the claim on the public page is true.
#
# Only citation_url is policed. A mirror kept as secondary_source_url is the
# INTENDED end state of SRC-1 (demoted, not discarded) and is never an error.
_MIRROR_HOST_RE = re.compile(
    r"(law\.cornell\.edu|codes\.findlaw\.com|law\.justia\.com|regulations\.justia\.com"
    r"|casetext\.com|\.public\.law|anylaw\.com|leagle\.com|onecle\.com)",
    re.IGNORECASE,
)
# Records allowed to keep a mirror as citation_url, because no official host
# serves the text at all. Each needs a reason AND a disclosure in the record's
# own data_gap_note -- the gate checks that disclosure exists, so an exception
# can't be silently granted to dodge the rule.
# 2026-09-03 (gap-closure wave 2): tx-cpe's exception retired -- a real browser
# navigation of the Appian portal's View TAC tree found working state-hosted
# citation_url/secondary_source_url links for both cited rules (Sec.523.112,
# Sec.523.130), so the "no reachable official host" premise no longer holds.
# 2026-09-04 (gap-closure wave 5): nj-individual's exception retired -- a real
# browser search found DCA's own Rule Adoption notice for the 2019 rulemaking
# that produced N.J.A.C. 13:29-1.7 (accado_09032019.pdf, 51 N.J.R. 1424(a)),
# reachable by plain curl with no JS wall. citation_url promoted off the
# Cornell LII mirror to this official host, so the "no reachable official
# host" premise no longer holds.
# 2026-09-10 (CITE-69, AuditLab): nebraska-reinstatement's exception granted
# and retired the same day. rules.nebraska.gov 403'd whole-host for ~2 hours
# (dark by 06:34, confirmed recovered by 08:13 -- 3 consecutive 200s on the
# host root, 2 on the actual citation PDF with correct content, plain curl
# with no browser UA). citation_url reverted to the official host; Cornell
# LII back to secondary_source_url. Left as a worked example: the exception
# mechanism did its job (blocked a bare swap with no disclosure), and the
# retirement comment it required is why this got re-tested and closed
# within hours instead of quietly becoming permanent.
# 2026-10-18 (SRC-59, AuditLab + AssetLab): ut-all/ut-cpe/utah-reinstatement
# granted. The Office of Administrative Rules relaunched its entire eRules
# platform 2026-10-16 (rules.utah.gov's own announcement); every
# adminrules.utah.gov/public/rule/... path now 404s to a real browser
# ("No results were found") and the site's full-text search returns zero
# results for ANY query -- a platform-wide outage, not a dead link specific
# to these 3 rules, so there is currently no reachable official host for
# any Utah CPA citation. Retire these the same way tx-cpe/nj-individual/
# nebraska-reinstatement were retired above: re-check adminrules.utah.gov
# periodically, and the moment it serves real content again, repoint
# citation_url back and demote the Cornell mirror to secondary_source_url.
# SRC-93 (AuditLab, 2026-10-25): the /public/rule/<RULE>/Current%20Rules
# scheme is RETIRED (hard 404, byte-identical to a nonce path), so re-checking
# it can never fire. Re-check the successor instead: adminrules.utah.gov/Code
# (200 but a JS shell with no R156 text as of 2026-10-25) and rules.utah.gov.
# Retire these once /Code (or a per-rule URL under it) serves R156-1 /
# R156-26a text to a plain fetch.
# SRC-211 (AuditLab + AssetLab, 2026-11-09): all three Utah entries retired. R156-1 is
# /Rule/250 and R156-26a is /Rule/263, both serving the rule text to a plain fetch, and
# the three records now cite those pages. A real browser with a service worker left
# over from the old site renders them blank until a hard reload; new visitors are fine.
_MIRROR_CITATION_EXCEPTIONS: dict[str, str] = {}


def check_citations_are_primary(repo_root: Path) -> list[str]:
    """Enforce the published 'primary sources only as the citation of record' rule."""
    errors = []
    # GATE-162 (AuditLab, 2026-12-08): ptin_federal.json added. It sat outside this
    # list with a Cornell citation_url, i.e. an undeclared exception. A new data/
    # file carrying citation_url belongs here only if its list is keyed "records";
    # reg_change_events.json keys "events" and raises KeyError here (GATE-152 arm E),
    # so it would need a (fname, list_key) pair, not a bare filename.
    for fname in ("cpa_deadlines.json", "cpe_hours.json", "reinstatement.json", "renewal_fees.json",
                  "ptin_federal.json"):
        path = repo_root / "data" / fname
        if not path.exists():
            continue
        for r in json.loads(path.read_text(encoding="utf-8"))["records"]:
            url = r.get("citation_url")
            if not isinstance(url, str) or not _MIRROR_HOST_RE.search(url):
                continue
            rid = r.get("id")
            if rid not in _MIRROR_CITATION_EXCEPTIONS:
                errors.append(
                    f"[MIRROR][{rid}] citation_url points at a third-party legal mirror ({url}) -- "
                    f"the site publicly commits to primary sources as the citation of record. Repoint "
                    f"it at the state's own publication, or add it to _MIRROR_CITATION_EXCEPTIONS with "
                    f"a reason and disclose the gap in the record's data_gap_note."
                )
                continue
            gap = r.get("data_gap_note")
            if not isinstance(gap, str) or not gap.strip():
                errors.append(
                    f"[MIRROR][{rid}] is an allowed mirror-citation exception but has no data_gap_note "
                    f"telling the reader why -- an exception the reader can't see is just an "
                    f"unannounced broken promise"
                )
    return errors + _check_firm_mobility_mirrors(repo_root)


def _check_firm_mobility_mirrors(repo_root: Path) -> list[str]:
    """GATE-191: the firm-mobility dataset still cites mirrors. The known ones are
    frozen in firm_mobility_mirror_backlog.json (url -> count); any new one fails.
    Shrink the backlog as records are repointed; never add to it."""
    path = repo_root / "worker" / "src" / "firm_mobility_rules.json"
    if not path.exists():
        return []
    backlog_path = repo_root / "scripts" / "firm_mobility_mirror_backlog.json"
    backlog = json.loads(backlog_path.read_text(encoding="utf-8")) if backlog_path.exists() else {}
    seen: dict[str, int] = {}
    stack = [json.loads(path.read_text(encoding="utf-8"))]
    while stack:
        node = stack.pop()
        if isinstance(node, dict):
            url = node.get("citation_url")
            if isinstance(url, str) and _MIRROR_HOST_RE.search(url):
                seen[url] = seen.get(url, 0) + 1
            stack.extend(node.values())
        elif isinstance(node, list):
            stack.extend(node)
    return [
        f"[MIRROR][firm-mobility] new third-party-mirror citation_url ({url}) -- cite the state's "
        f"own publication"
        for url, n in sorted(seen.items()) if n > backlog.get(url, 0)
    ]


_FEE_LINE_RE = re.compile(r"<strong>Renewal fee:</strong>\s*\$[\d,]+\.(.{0,600}?)</p>", re.DOTALL)


def check_published_figures_link_source(html_files: list[Path]) -> list[str]:
    """The published post 'How a superseded rule hid on an official site' tells
    readers, in its closing line, that EVERY figure on this site links to its
    source. That was false when it shipped: six board-set renewal fees (DC,
    IN, MT, PR, TX, USVI) have no citation_url and were rendering the dollar
    amount with no link at all. Fixed by falling back to source_url -- this
    gate keeps the promise true, because a public claim about our own rigour
    should be enforced, not just asserted once and hoped for."""
    errors = []
    for f in html_files:
        text = f.read_text(encoding="utf-8")
        for m in _FEE_LINE_RE.finditer(text):
            if "cite-link" not in m.group(1):
                errors.append(
                    f"[FIGURE][{f}] a rendered renewal-fee figure has no source link -- the published "
                    f"blog post promises every figure links to its source, so either give this record "
                    f"a citation_url/source_url or change that published claim"
                )
    return errors


def _iter_retired_scan_strings(node, path: str = ""):
    """Yield (dotted_path, str) for every str value under a record, skipping
    any key in _RETIRED_SKIP_FIELDS at any depth."""
    if isinstance(node, str):
        yield path, node
    elif isinstance(node, dict):
        for k, v in node.items():
            if k in _RETIRED_SKIP_FIELDS:
                continue
            yield from _iter_retired_scan_strings(v, f"{path}.{k}" if path else str(k))
    elif isinstance(node, (list, tuple)):
        for n, v in enumerate(node):
            yield from _iter_retired_scan_strings(v, f"{path}[{n}]")


def check_retired_claims_absent(repo_root: Path) -> list[str]:
    """Fail the build if a disproved claim reappears in any reader-facing field
    of the record it was retired from. See the registry comment above."""
    by_id: dict[str, dict] = {}
    for fname in ("cpa_deadlines.json", "cpe_hours.json", "reinstatement.json", "renewal_fees.json"):
        path = repo_root / "data" / fname
        if not path.exists():
            continue
        for r in json.loads(path.read_text(encoding="utf-8"))["records"]:
            if r.get("id"):
                by_id[r["id"]] = r

    errors = []
    for rid, phrase, why in _RETIRED_CLAIMS:
        rec = by_id.get(rid)
        if rec is None:
            errors.append(
                f"[RETIRED][{rid}] registered as having a retired claim but the record no longer "
                f"exists -- update _RETIRED_CLAIMS if it was intentionally removed"
            )
            continue
        # GATE-144 (AuditLab, 2026-11-22): walk nested lists/dicts, not just
        # top-level str values -- oh-individual.cohort_groups[].group renders on
        # /ohio/ and citation_links[].title renders as chip text, so a retired
        # claim could re-enter through either. _RETIRED_SKIP_FIELDS still
        # matches by key name at any depth.
        for field, value in _iter_retired_scan_strings(rec):
            if phrase.lower() in value.lower():
                errors.append(
                    f"[RETIRED][{rid}] .{field} contains the retired claim {phrase!r} -- {why}. "
                    f"This claim was disproved against primary text; if it is back, either a sibling "
                    f"field was missed when the correction was applied or the correction was reverted."
                )
    return errors


_SRC5_UNVERIFIED: list[str] = []


def check_block_claims_corroborated(repo_root: Path) -> list[str]:
    _SRC5_UNVERIFIED.clear()
    sys.path.insert(0, str(repo_root / "scripts"))
    try:
        import source_check
    except Exception as e:
        # GATE-20 (AuditLab, 2026-08-29): was a truly silent skip.
        return [f"[GATE-20] scripts/source_check.py could not be imported ({type(e).__name__}: {e}); check_block_claims_corroborated() is measuring nothing and must be repaired."]
    errors = []
    for fname, fields in source_check.GAP_NOTE_FIELDS:
        path = repo_root / "data" / fname
        if not path.exists():
            continue
        data = json.loads(path.read_text(encoding="utf-8"))
        for r in data["records"]:
            matched_field = next((f for f in fields
                                   if isinstance(r.get(f), str) and source_check.BLOCK_CLAIM_RE.search(r.get(f))), None)
            if matched_field is None:
                continue
            field = matched_field
            urls = [r.get(k) for k in ("citation_url", "source_url") if r.get(k)]
            if not urls:
                continue
            verdicts = {}
            for u in urls:
                try:
                    res = source_check.check(u)
                    cls = res["classification"]
                    # A timeout or connection failure is NOT evidence about the
                    # host's behaviour -- source_check reports both as BLOCKED
                    # with http_status None, while a real refusal carries a
                    # status code. Treating the two alike made this gate
                    # nondeterministic: the SAME tree passed or failed depending
                    # on whether a state server happened to answer in 30s (slow
                    # -> BLOCKED -> "claim corroborated" -> pass; responsive ->
                    # SOFT_404 -> fail). Observed live 2026-08-14: three
                    # consecutive runs gave exit 0, 1, 0 with nothing changed.
                    # A hard gate whose verdict depends on the network is worse
                    # than no gate -- it teaches you to re-run until it's green.
                    if cls == "BLOCKED" and res.get("http_status") is None:
                        cls = "INCONCLUSIVE(transient)"
                    verdicts[u] = cls
                except Exception as e:  # network hiccup at gate time: warn, don't false-fail
                    verdicts[u] = "CHECK_ERROR(%s)" % type(e).__name__
            # The claim is corroborated if at least one of the record's own URLs
            # is genuinely BLOCKED, or EXTRACTION_FAILED -- STALE-9's residual
            # (AuditLab, 2026-08-20): EXTRACTION_FAILED means real bytes came
            # back but nothing readable did (an SPA shell, a PDF our ladder
            # can't parse) -- source_check.py's own docstring calls this "OUR
            # failure," never a host block, but from THIS gate's perspective a
            # record honestly saying "renders only in a browser" or "requires a
            # browser" about a URL that source_check independently confirms is
            # unreadable is telling the truth, not asserting a block that
            # doesn't exist. Excluding it here was the same harm SRC-9 fixed
            # one classification over: a true caveat pressured into deletion
            # because the corroboration path was too narrow. If every URL
            # fetches with genuinely readable text, the prose asserts a
            # problem that does not exist. Anything inconclusive suppresses
            # the verdict entirely rather than deciding it in either direction.
            if not any(v in ("BLOCKED", "EXTRACTION_FAILED") for v in verdicts.values()) and \
               not any(v.startswith("CHECK_ERROR") for v in verdicts.values()) and \
               not any(v.startswith("INCONCLUSIVE") for v in verdicts.values()):
                errors.append(
                    f"[SRC5][{r.get('id')}] {fname}.{field} claims a source blocks access, but "
                    f"source_check classifies its URLs as {verdicts} -- either the block healed "
                    f"(remove/reword the claim) or the note is the parser-choke misdiagnosis this "
                    f"gate exists to stop"
                )
            elif any(str(v).startswith(("INCONCLUSIVE", "CHECK_ERROR"))
                     for v in verdicts.values()):
                _SRC5_UNVERIFIED.append(f"{r.get('id')} ({fname})")

    # Say out loud which records this check could not actually assess. A gate
    # that quietly checks nothing reads identically to one that checked and
    # found nothing -- that is how a passing build stops meaning anything.
    if _SRC5_UNVERIFIED:
        print(f"  [SRC5] NOT ASSESSED this run ({len(_SRC5_UNVERIFIED)} record(s)) -- their hosts "
              f"did not answer, so the block claim was neither corroborated nor refuted: "
              f"{', '.join(sorted(set(_SRC5_UNVERIFIED)))}")
    return errors


# ---------------------------------------------------------------------------
# HEDGE-1 (2026-08-19, Orchestrator/accuracy_plan.md section 2, dispatched
# 2026-08-18T18:05): the direct structural fix for how New Jersey happened.
# NJ's 2026-07-17 verification_history entry already said the njcpa.org/
# NASBA "December 31" figure was "insufficient to publish as fact" -- but
# the record's data_gap_note stayed null (no reader-facing caveat at all)
# and cycle_description/citation shipped that exact unverified claim as
# settled fact anyway. The caveat existed in the record's OWN history;
# nothing machine-enforced it reaching the reader. Same bug shape as the
# Stripe classifier note and the admin-digest cron this session: a
# human-readable warning existed, nothing checked it at build time.
#
# Deliberately narrow, not a blanket "hedge word" scanner: a record whose
# verification_history discusses a PAST problem it has since fixed (this
# session alone wrote dozens of entries like "AuditLab flagged X, checked
# it, here's the correction") must NOT trip this -- only a record that (a)
# has hedge language ANYWHERE in its own history, AND (b) currently ships
# with NO data_gap_note at all (i.e. presents to the reader as fully
# confirmed, no caveat whatsoever) is the exact NJ shape: an internal
# caveat that never reached the surface. A record with any data_gap_note,
# however worded, has already reflected SOME caveat and is not this bug.
_HEDGE_MARKER_RE = re.compile(
    r"insufficient to (ship|publish)|not enough to confirm|secondary source only|"
    r"flagged\b.{0,40}\bnot fixed",
    re.IGNORECASE | re.DOTALL,
)


def _latest_history_entry(history: str) -> str:
    """verification_history is a sequence of dated entries appended in order,
    each starting 'YYYY-MM-DD (...)', joined by blank lines (confirmed
    convention -- checked against real records, no entry itself contains an
    internal blank line). Split on that separator and return the LAST one --
    positional append-order, not a max() over the date strings, since same-
    day entries (a record can get 2+ entries in one session) would tie on
    date alone."""
    return history.split("\n\n")[-1]


def check_hedge_language_enforced(repo_root: Path) -> list[str]:
    """Fail the build if a record's own verification_history flags its
    sourcing as insufficient/unconfirmed but the record currently ships
    with no data_gap_note -- an internal caveat that never reached the
    reader. See HEDGE-1 above.

    2026-08-19 (AuditLab GATE-4, found the same day HEDGE-1 shipped): the
    original version searched the WHOLE history string for the marker
    phrases. A record whose CURRENT state is genuinely clean -- an earlier
    entry once used trigger language, a LATER entry resolved it, no
    data_gap_note today because there's nothing left to caveat -- still
    tripped this, because the marker search doesn't care which entry it
    matches in. 0 live records affected (reran against all 4 real datasets),
    but the next record narrating a past hedge-language problem in a
    resolution entry would false-positive. Scoped to the LATEST entry only:
    a record whose most recent history entry still uses hedge language is
    the actual NJ shape (an unresolved caveat as of right now); one whose
    hedge language is confined to an OLDER, superseded entry is not.

    Deliberately checks ONLY the reader-facing data_gap_note field, not
    cpa_deadlines.json's internal-only verification_note (SRC-8, 2026-08-20,
    split GAP_NOTE_FIELDS off into source_check.py with both fields for the
    block-claim check's purposes -- this check's purpose is different: "did
    the caveat reach the reader," which verification_note structurally
    cannot answer since it never renders anywhere)."""
    errors = []
    field = "data_gap_note"
    for fname in ("cpa_deadlines.json", "cpe_hours.json", "reinstatement.json", "renewal_fees.json"):
        path = repo_root / "data" / fname
        if not path.exists():
            continue
        for r in json.loads(path.read_text(encoding="utf-8"))["records"]:
            history = r.get("verification_history")
            if not isinstance(history, str):
                continue
            latest = _latest_history_entry(history)
            match = _HEDGE_MARKER_RE.search(latest)
            if not match:
                continue
            if r.get(field):
                continue  # data_gap_note present -- caveat already reflected, not this bug
            errors.append(
                f"[HEDGE1][{r.get('id')}] {fname}: verification_history's LATEST entry flags this "
                f"record's own sourcing as insufficient/unconfirmed ({match.group(0)!r}), "
                f"but {field} is empty -- the record ships with no reader-facing caveat at all. "
                f"Either the flagged claim was never actually corrected (add {field} explaining the "
                f"gap, same as every other unconfirmed record) or the history entry describing a "
                f"since-fixed problem needs a follow-up entry making clear it was resolved."
            )
    return errors


# AuditLab CITE-29 (2026-08-20): CITE-13's own fix (same commit as CITE-12's,
# which DID set the flag) rewrote ak-firm's cycle_description to admit its
# citation doesn't establish the current renewal window, but forgot the
# machine-readable half -- citation_covers_full_claim stayed unset (defaults
# True). trust_line() reads ONLY that flag, so /alaska/ rendered the exact
# contradiction the flag exists to prevent: "checked against ... not just a
# board webpage" directly beside a caveat admitting a board document is
# exactly what established the date. The existing dual-credential-citation
# advisory (above) couldn't have caught this even in principle -- ak-firm's
# license_type_label is "Firm permit," a single credential, never in that
# advisory's candidate population at all. This is the third instance today
# of the same shape (SRC-8's missed field, CITE-28's un-updated helper): a
# prose fix shipped without its machine-readable sibling. Closes the CLASS,
# not just ak-firm -- tested against the full live dataset before adopting:
# matches all 4 records that currently and correctly carry the flag
# (dc-all, de-all, ak-firm, us-virgin-islands-all), zero false positives
# against the other 85.
#
# AuditLab re-verify (same day): a hand-built phrase list, the same SRC-7
# shape -- tested it against 8 plausible future phrasings and missed all 8,
# including the gate's OWN docstring wording ("doesn't establish"). Widened
# the verb list and added a few more phrase shapes (silent-on, inferred-not-
# cited, corroborated-separately). Deliberately did NOT go as far as a bare
# "does not (establish|cover|confirm|state|name)" with no "itself" anchor --
# tested that broader version against the live dataset first and it produced
# a real false positive on or-individual, whose "The Board's page does NOT
# state how parity is originally assigned" is legitimate prose about a fact
# the record explicitly does NOT claim (only the recurring pattern, which
# IS fully cited) -- not an admission that its OWN claim is under-cited.
# Unlike SRC-7's "over-matching is cheap" (a missed live-check), a false
# positive here would push someone to add a citation_covers_full_claim=false
# flag to a record that is genuinely fully covered, which is its own kind of
# dishonesty. The "itself" anchor is the line between "this citation doesn't
# itself establish X" (an admission about THIS record's own coverage) and
# "the source doesn't state Y" (routine prose about an unrelated fact) --
# kept it. Re-tested full coverage + zero false positives after this change.
_PARTIAL_CITATION_ADMISSION_RE = re.compile(
    r"does not itself (state|say|name|spell out|establish|cover|confirm)|"
    r"not independently (?:confirmed|verified)|not confirmed in|"
    r"instead confirmed|confirmed instead|corroborated (?:separately|instead)|"
    r"(?:is|remains|stays) silent on|"
    r"inferred,? not cited|inferred rather than cited|"
    # GATE-112 residual (comment corrected per GATE-114): this is an
    # ENUMERATED-WORDING gate, not a structural one. It matches only the exact
    # connectives/verbs listed ("and does not", "neither the ... nor",
    # "not from statute", the verb sets above); a one-word rewording of the
    # same admission ("but does not", "never states", "not in statute",
    # "does not itself pin") escapes. When a record admits a partial citation
    # in new words, add those words here. The law-text subject keeps
    # "the Board's page does not state" (or-individual) and va-*'s
    # superseded-citation note clean. Live matches: ny-individual, vt-firm,
    # tn-all, ne-cpe -- all already flagged; zero unflagged hits.
    r"\bnot from (?:the )?(?:statute|regulation|rule|code)s?\b|"
    r"\bneither the [^.;]{0,60}\b(?:rules?|statutes?|regulations?|code)\b[^.;]{0,60}"
    r"\bnor\b[^.;]{0,80}\b(?:says|states|sets|specifies|establishes)\b|"
    r"\b(?:statute|rule|regulation|code)s?\b[^.;]{0,120}"
    r"\band does not (?:state|say|set|specify|establish)\b",
    re.IGNORECASE,
)


# SRC-179: fields that are not this project's own page-bound prose, so an
# admission-shaped match in them says nothing about what a page claims.
# Everything else is scanned, so a prose field added later is covered by default.
_CITE29_NOT_PROSE_FIELDS = frozenset({
    "citation_url", "source_url", "secondary_source_url", "url",
    "manual_verified_raw_hash",
    "manual_verified_anchor",  # a quote from the source, not our wording
    "verification_history", "verification_note",  # audit trail, never rendered
    "citation_gap_limbs",  # names sentences already scanned in their own field
})
# GATE-119 (AuditLab, 2026-11-08): the admission scan is phrase-level but its only
# remedy is record-level, so one honest sentence about one sub-question demoted the
# record's whole sourcing line. A record may name such a sentence in
# citation_gap_limbs: [{field, sentence}]. It must be verbatim, must itself be an
# admission, and may sit only in a field listed here, because a field that states
# the record's headline claim can't be a side limb.
_CITE29_LIMB_FIELDS = frozenset({"penalty_cpe_notes"})
# SRC-179: how each dataset's pages stop a confident sourcing claim sitting beside
# an admission. citation_covers_full_claim is read only by trust_line()'s callers,
# which take cpa_deadlines and reinstatement records. cpe_hours pages key off
# hours_basis_note instead (SRC-175/176). _renewal_fee_html reads neither.
_CITE29_CLEARED_BY = {
    "cpa_deadlines": "citation_covers_full_claim",
    "reinstatement": "citation_covers_full_claim",
    "cpe_hours": "hours_basis_note",
    "renewal_fees": None,
}


def _cite29_prose_fields(record: dict, prefix: str = ""):
    """Yield (path, text) for every string in a record, nested ones included,
    except _CITE29_NOT_PROSE_FIELDS."""
    for key, value in record.items():
        if key in _CITE29_NOT_PROSE_FIELDS:
            continue
        path = f"{prefix}{key}"
        if isinstance(value, str):
            yield path, value
        elif isinstance(value, dict):
            yield from _cite29_prose_fields(value, f"{path}.")
        elif isinstance(value, list):
            for item in value:
                if isinstance(item, str):
                    yield path, item
                elif isinstance(item, dict):
                    yield from _cite29_prose_fields(item, f"{path}.")


def check_partial_citation_flag_set(repo_root: Path) -> list[str]:
    """A record whose prose admits its own citation doesn't establish the full
    claim must set citation_covers_full_claim=False -- otherwise trust_line()
    (which reads ONLY that flag, never the prose) asserts full codified-law
    confirmation right beside a caveat saying otherwise. See CITE-29.

    CITE-32 (AuditLab, 2026-08-20): this only ever read cpa_deadlines.json.
    trust_line() and _record_fully_cited() are already dataset-agnostic
    (generate.py's guide-page call sites at :19010/:19602 pass records from
    all four files) -- only the GATE was scoped to one file, so
    reinstatement.json/cpe_hours.json/renewal_fees.json records could carry
    the same admission with no gate ever checking them. Live proof:
    louisiana-reinstatement's data_gap_note says its ethics-hours figure is
    'not independently confirmed in the codified rule text' while
    citation_covers_full_claim was unset -- the page rendered the confident
    sentence directly above its own contradiction. Widened to loop all four
    datasets and both admission-bearing fields (cycle_description is
    cpa_deadlines-only; the other three datasets carry the same kind of
    prose in data_gap_note), same loop shape as
    check_retired_claims_absent_from_guides's sibling fix for the identical
    one-dataset-only gap.

    CITE-60 (AuditLab, 2026-08-21): the CITE-32 fix above widened which
    FILES got scanned but left an `or` short-circuit on which FIELD got
    scanned per record -- `r.get("cycle_description") or
    r.get("data_gap_note")` means data_gap_note is only ever reached when
    cycle_description is falsy. Every cpa_deadlines record has a truthy
    cycle_description, so that dataset's data_gap_note was NEVER examined --
    the same asymmetry recurring one level down, on the 10 cpa_deadlines
    records that carry both fields. Zero live exposure when found (proven by
    replicating the gate against both fields independently), but exactly the
    population -- records that already disclose a gap -- most likely to pick
    up admission-shaped prose in a future edit. Now scans both fields
    independently per record rather than taking the first truthy one.

    SRC-179 (AuditLab, 2026-11-06): CITE-32 widened the files but not the
    fields. cpe_hours, reinstatement and renewal_fees have no
    cycle_description, so the gate examined 95 of 246 records and never read
    fee_notes (54/55 populated). It now scans every prose field. CITE-32's
    "dataset-agnostic" claim above was also wrong in practice: no fee or CPE
    record reaches trust_line(), so the flag suppressed nothing there and only
    removed the record from this scan. _CITE29_CLEARED_BY now names what clears
    each dataset, and the flag is an error on a dataset that never reads it."""
    errors = []
    for name in ("cpa_deadlines", "cpe_hours", "reinstatement", "renewal_fees"):
        data_path = repo_root / "data" / f"{name}.json"
        if not data_path.exists():
            continue
        data = json.loads(data_path.read_text(encoding="utf-8"))
        cleared_by = _CITE29_CLEARED_BY[name]
        for r in data["records"]:
            if cleared_by != "citation_covers_full_claim" and "citation_covers_full_claim" in r:
                errors.append(
                    f"[CITE29][{name}.json:{r.get('id')}] sets citation_covers_full_claim, but no "
                    f"{name} page reads it, so it discloses nothing. Remove it."
                )
            if r.get("citation_class") == "operational_record":
                continue  # trust_line() never renders the codified-law sentence for these -- no contradiction possible
            if cleared_by == "citation_covers_full_claim" and r.get(cleared_by, True) is False:
                continue  # already flagged -- the contradiction is already suppressed
            if cleared_by == "hours_basis_note" and r.get(cleared_by):
                continue  # already disclosed -- the sourced-to-the-rule wording is already suppressed
            limb_sentences: dict[str, list[str]] = {}
            limbs = r.get("citation_gap_limbs")
            for limb in limbs if isinstance(limbs, list) else []:
                if not isinstance(limb, dict):
                    continue  # a malformed entry clears nothing, so the scan below still fires
                limb_field, sentence = limb.get("field"), limb.get("sentence") or ""
                if cleared_by != "citation_covers_full_claim" or limb_field not in _CITE29_LIMB_FIELDS:
                    errors.append(f"[CITE29][{name}.json:{r.get('id')}] citation_gap_limbs can't name {limb_field!r} here.")
                elif not _PARTIAL_CITATION_ADMISSION_RE.search(sentence):
                    errors.append(f"[CITE29][{name}.json:{r.get('id')}] citation_gap_limbs sentence is not an admission: {sentence[:60]!r}")
                elif sentence not in (r.get(limb_field) or ""):
                    errors.append(f"[CITE29][{name}.json:{r.get('id')}] citation_gap_limbs sentence is not in {limb_field}: {sentence[:60]!r}")
                else:
                    limb_sentences.setdefault(limb_field, []).append(sentence)
            for field, prose in _cite29_prose_fields(r):
                for sentence in limb_sentences.get(field, ()):
                    prose = prose.replace(sentence, "")
                match = _PARTIAL_CITATION_ADMISSION_RE.search(prose)
                if not match:
                    continue
                if cleared_by == "citation_covers_full_claim":
                    remedy = (
                        "but citation_covers_full_claim is unset (defaults True) -- trust_line() will "
                        "render the confident 'not just a board webpage' sentence directly beside this "
                        "admission. Set citation_covers_full_claim: false."
                    )
                elif cleared_by == "hours_basis_note":
                    remedy = (
                        "but hours_basis_note is unset -- the page will say the figure is sourced to "
                        "the state's rule. Set hours_basis_note."
                    )
                else:
                    remedy = (
                        "and _renewal_fee_html has no flag that discloses this -- it links the citation "
                        "as 'read the rule'. Name the real source in fee_notes, or add a disclosure "
                        "to the renderer."
                    )
                errors.append(
                    f"[CITE29][{name}.json:{r.get('id')}] {field} admits its citation doesn't establish "
                    f"the full claim ({match.group(0)!r}), {remedy}"
                )
    return errors


def check_retired_claims_absent_from_guides(repo_root: Path, html_files) -> list[str]:
    """Retired claims must not survive in hand-written guide prose either.

    DATA-8 (AuditLab, 2026-08-14): f51791c37 corrected Arizona's deadline in the
    data record, but /blog/arizona-cpa-license-renewal-guide/ kept the old
    "5:00pm on the last business day" wording -- twice. Two different filing
    deadlines for the same license were live simultaneously.

    The galling part: _RETIRED_CLAIMS ALREADY carried ("az-individual", "5:00pm").
    check_retired_claims_absent() only ever scans data records, so the identical
    phrase sat untouched in prose the generator hard-codes. Same registry, same
    phrase, a surface nothing was looking at.

    Scoped by slug prefix: a phrase retired for Arizona is sought only in blog
    pages whose slug starts with "arizona". Deliberate limitation, stated plainly
    -- a guide that discusses another state in passing is not covered, and
    widening it to every page would resurrect the per-record scoping problem the
    main registry exists to avoid ("$150" is wrong for Arkansas, right for New
    Jersey). Slug scoping is what would have caught this defect.

    Sibling check to check_retired_claims_absent(); both read one registry.
    """
    errors = []
    rec_state: dict[str, str] = {}
    for name in ("cpa_deadlines", "cpe_hours", "reinstatement", "renewal_fees"):
        path = repo_root / "data" / f"{name}.json"
        if not path.exists():
            continue
        try:
            doc = json.loads(path.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            continue
        for rec in doc.get("records", []):
            if rec.get("id"):
                rec_state[rec["id"]] = rec.get("state_slug") or ""

    blog_pages = [p for p in html_files if "blog" in p.parts]
    if not blog_pages:
        return ["check_retired_claims_absent_from_guides found NO built blog "
                "pages. Either guides stopped building or the docs/blog/ layout "
                "changed -- this check is measuring nothing and must be repaired."]

    for page in blog_pages:
        slug = page.parent.name
        html = page.read_text(encoding="utf-8", errors="ignore")
        for rid, phrase, why in _RETIRED_CLAIMS:
            state = rec_state.get(rid)
            if not state or not slug.startswith(state):
                continue
            if phrase in html:
                errors.append(
                    f"blog/{slug}: contains \"{phrase}\", a claim retired for "
                    f"record {rid} ({why}). The data record was corrected but "
                    f"this guide's prose still states the old fact -- the page "
                    f"and its state page now disagree. Update the guide text in "
                    f"generate.py's BLOG_ARTICLES."
                )
    return errors


def check_sitewide_freshness_stat_uses_wall_clock(repo_root: Path) -> list[str]:
    """FRESH-2 (AuditLab, 2026-08-29, HIGH): _sitewide_freshness_stat(real_today)
    computes the homepage/pricing/for-firms/deadline-calculator trust stat
    ("N of 246 dated records ... re-checked in the last 30 days"). Four of
    its five call sites passed `as_of` (the dataset's manually-bumped stamp)
    instead of the wall clock -- so a rebuild on a LATER date recomputed the
    exact same frozen number instead of the true, decaying one, and the
    stat could read "246 of 246" while the site's own staleness guard was
    simultaneously refusing signups because the data was stale.
    build_methodology_page() already called it correctly the whole time
    (the fifth call site), so the two only ever visibly agreed while
    as_of == real_today by coincidence.

    Cheap, targeted version of the general "parameter name declares a
    clock kind, every call site must match" AST detector AuditLab
    suggested: this function's own parameter is already named
    `real_today`, so the fix is enforceable by asserting every call site
    passes that exact identifier -- narrower than the general detector,
    but directly closes the one function that actually broke, at zero
    false-positive risk (a byte-for-byte source match, not a heuristic)."""
    path = repo_root / "generate.py"
    if not path.exists():
        # GATE-19 (AuditLab, 2026-08-29): was a truly silent skip -- generate.py
        # itself should always exist; if it's missing, this whole gate run
        # already has bigger problems than this one check.
        return [f"[GATE-19] {path} not found -- generate.py should always exist; check_sitewide_freshness_stat_uses_wall_clock() is measuring nothing without it"]
    text = path.read_text(encoding="utf-8")
    # Excludes the function's own `def _sitewide_freshness_stat(real_today:
    # date)` line -- that's a parameter declaration, not a call, and would
    # otherwise false-positive on its type annotation.
    calls = re.findall(r"(?<!def )_sitewide_freshness_stat\(([^)]*)\)", text)
    if not calls:
        return [
            "[FRESH-2] found ZERO calls to _sitewide_freshness_stat() in generate.py -- the "
            "function was renamed/removed or this check's regex no longer matches, and it is "
            "measuring nothing and must be repaired."
        ]
    errors = []
    for i, arg in enumerate(calls):
        if arg.strip() != "real_today":
            errors.append(
                f"[FRESH-2] _sitewide_freshness_stat() call #{i + 1} in generate.py passes "
                f"{arg.strip()!r}, not real_today -- this is the exact FRESH-2 defect (a "
                f"trust stat frozen at the dataset's as_of_date stamp instead of tracking the "
                f"wall clock). Pass real_today (computed once in main() from date.today())."
            )
    return errors


def check_stale_thresholds_unified(html_files, repo_root: Path | None = None) -> list[str]:
    """The seal and the small text caveat must flip on the SAME day count.

    Orchestrator decision 2026-08-14, replacing an earlier 30/45 split: a record
    aged 31-44 days rendered a green "Verified" caveat directly beside a red
    "RE-VERIFY NEEDED" seal for that same record -- a self-contradiction visible
    to any reader. Both now derive from generate.py's _STALE_DAYS.

    Checked against BUILT output, not the source constants, because the failure
    mode that matters is what a visitor's browser actually evaluates: the two
    values are inlined into every page's JS by separate runtime blocks, and
    nothing but this check stops a future edit from re-splitting them. Source
    comments say "do not re-split"; a comment cannot fail a build.

    Zero false-positive risk by construction -- it compares two numbers that are
    required to be equal, rather than inferring intent from prose.

    STALE-12 (AuditLab, 2026-08-29): the 2026-08-14 unification above only
    bound the two STATIC-PAGE surfaces (the seal and the text caveat). The
    THIRD copy -- worker/src/deadline.ts's STALENESS_THRESHOLD_DAYS, which
    is the one that actually refuses signups with a 503 and pauses the
    cron -- was never gated at all, linked to generate.py's _STALE_DAYS by
    nothing but a comment, and that comment had already rotted (pointed at
    a line number that had drifted onto unrelated CSS). Same failure shape
    the 2026-08-14 fix addressed, one layer further out: a page can show no
    "re-verification overdue" caveat while the server has already started
    refusing signups underneath it, or vice versa."""
    errors = []
    seal_re = re.compile(r"SEAL_STALE_DAYS\s*=\s*(\d+)")
    badge_re = re.compile(r"RUNTIME_STALE_DAYS\s*=\s*(\d+)")
    checked = 0
    for path in html_files:
        html = path.read_text(encoding="utf-8", errors="ignore")
        seal = seal_re.search(html)
        badge = badge_re.search(html)
        if not seal or not badge:
            continue
        checked += 1
        if seal.group(1) != badge.group(1):
            errors.append(
                f"{path.name}: staleness thresholds diverged -- seal flips at "
                f"{seal.group(1)} days but the text caveat flips at "
                f"{badge.group(1)}. A record aged between them shows a green "
                f"'Verified' caveat beside a red 'RE-VERIFY NEEDED' seal. Both "
                f"must read generate.py's _STALE_DAYS."
            )
    if checked == 0 and html_files:
        errors.append(
            "check_stale_thresholds_unified found NO page carrying both "
            "SEAL_STALE_DAYS and RUNTIME_STALE_DAYS. Either the seal/badge "
            "runtimes stopped shipping or their variable names changed -- this "
            "check is no longer measuring anything and must be repaired."
        )

    if repo_root is not None:
        deadline_ts = repo_root / "worker" / "src" / "deadline.ts"
        generate_py = repo_root / "generate.py"
        if deadline_ts.exists() and generate_py.exists():
            ts_match = re.search(r"STALENESS_THRESHOLD_DAYS\s*=\s*(\d+)", deadline_ts.read_text(encoding="utf-8"))
            py_match = re.search(r"_STALE_DAYS\s*=\s*(\d+)", generate_py.read_text(encoding="utf-8"))
            if not ts_match or not py_match:
                errors.append(
                    "[STALE-12] could not find worker/src/deadline.ts's STALENESS_THRESHOLD_DAYS "
                    "or generate.py's _STALE_DAYS -- a variable name changed and this check is no "
                    "longer measuring the worker boundary and must be repaired."
                )
            elif ts_match.group(1) != py_match.group(1):
                errors.append(
                    f"[STALE-12] worker/src/deadline.ts's STALENESS_THRESHOLD_DAYS "
                    f"({ts_match.group(1)}) does not match generate.py's _STALE_DAYS "
                    f"({py_match.group(1)}) -- the server-side signup refusal/cron pause would "
                    f"trip on a different day than the page's own seal/caveat. Keep both at the "
                    f"same value."
                )
    return errors


_STALE46_TS_AGE_EXPR = re.compile(
    r"Math\.round\(\(realToday\.getTime\(\) - (asOf|verified)\.getTime\(\)\) / 86_400_000\)"
)
_STALE46_TS_COMPARE = re.compile(r"\bageDays\s*>\s*STALENESS_THRESHOLD_DAYS\b")


def check_stale_boundary_parity(repo_root: Path) -> list[str]:
    """AuditLab STALE-46: STALE-12 above pins only the integer threshold (30 == 30). Two
    implementations can share that constant and still trip a day apart -- the Worker guard
    rounds an INSTANT (Math.round, trips at verified + 30d12h UTC) while the Python
    pre-expiry lane used to floor CALENDAR dates (verified + 31). This pins the boundary:
    the shipped TS age expression must keep the exact shape measured here, and
    cpa_deadlines_staleness_check.stale_instant() must flip at the same instant that
    expression crosses the threshold (evaluated in node at the instant -1ms / exact)."""
    errors = []
    ts_path = repo_root / "worker" / "src" / "deadline.ts"
    if not ts_path.exists():
        return [f"[STALE-46] {ts_path} not found -- boundary parity is measuring nothing and must be repaired."]
    ts = ts_path.read_text(encoding="utf-8")
    exprs = _STALE46_TS_AGE_EXPR.findall(ts)
    if len(exprs) < 2 or not _STALE46_TS_COMPARE.search(ts):
        return [
            "[STALE-46] worker/src/deadline.ts no longer has the age expression "
            "Math.round((realToday.getTime() - asOf|verified.getTime()) / 86_400_000) in both "
            "ageDaysFromAsOf and worstRecordAgeDays (and `ageDays > STALENESS_THRESHOLD_DAYS`). "
            "This gate models that exact boundary; if the Worker's rounding changed, change "
            "cpa_deadlines_staleness_check.stale_instant()/runtime_age_days() and this pin together."
        ]
    node = shutil.which("node")
    if not node:
        return ["[STALE-46] node not found on PATH -- the Worker boundary cannot be measured; install node or this gate is blind."]
    sys.path.insert(0, str(repo_root / "scripts"))
    try:
        import cpa_deadlines_staleness_check as cdsc
    except Exception as e:
        return [f"[STALE-46] cpa_deadlines_staleness_check.py could not be imported ({type(e).__name__}: {e})."]
    # STALE-47: the threshold comes from the Worker's own constant, not cdsc's -- sharing cdsc's
    # made a Python-only threshold change invisible to both sides of this comparison.
    t_match = re.search(r"export const STALENESS_THRESHOLD_DAYS\s*=\s*(\d+)", ts)
    if not t_match:
        return ["[STALE-47] could not find 'export const STALENESS_THRESHOLD_DAYS = N' in worker/src/deadline.ts; the boundary is unmeasured."]
    threshold = int(t_match.group(1))
    # STALE-48: the other hand-kept copies of the same number, each unpinned until now.
    if CPA_DEADLINES_STALENESS_THRESHOLD_DAYS != threshold:
        errors.append(
            f"[STALE-48] preship_gate.CPA_DEADLINES_STALENESS_THRESHOLD_DAYS ({CPA_DEADLINES_STALENESS_THRESHOLD_DAYS}) != "
            f"worker/src/deadline.ts STALENESS_THRESHOLD_DAYS ({threshold}) -- the STALE27-IMMINENT countdown and "
            f"advisory would report the wrong number of days left before the Worker pauses signups and sends."
        )
    gen_path = repo_root / "generate.py"
    gen_match = re.search(r"^STALENESS_THRESHOLD_DAYS\s*=\s*(\d+)", gen_path.read_text(encoding="utf-8") if gen_path.exists() else "", re.M)
    if not gen_match:
        errors.append("[STALE-48] could not find module-level STALENESS_THRESHOLD_DAYS in generate.py; that copy is unpinned.")
    elif int(gen_match.group(1)) != threshold:
        errors.append(
            f"[STALE-48] generate.py STALENESS_THRESHOLD_DAYS ({gen_match.group(1)}) != worker/src/deadline.ts "
            f"STALENESS_THRESHOLD_DAYS ({threshold}) -- the build-refusal guard and the reminders scheduler "
            f"(which imports it) would trip on a different day than the Worker."
        )
    if cdsc.STALENESS_THRESHOLD_DAYS != threshold:
        errors.append(
            f"[STALE-47] cpa_deadlines_staleness_check.STALENESS_THRESHOLD_DAYS ({cdsc.STALENESS_THRESHOLD_DAYS}) != "
            f"worker/src/deadline.ts STALENESS_THRESHOLD_DAYS ({threshold}) -- the Python lane would warn on a different day than the Worker pauses."
        )
    samples = [date(2026, 2, 28), date(2026, 9, 21), date(2026, 10, 25), date(2027, 3, 14)]
    probes = []
    for v in samples:
        edge_ms = int(cdsc.stale_instant(v).timestamp() * 1000)
        probes.append([v.isoformat(), edge_ms - 1, edge_ms])
    js = (
        "const T=%d;const out=[];"
        "for(const [v,before,at] of %s){const verified=new Date(v+'T00:00:00Z');"
        "const age=(n)=>Math.round((new Date(n).getTime()-verified.getTime())/86_400_000);"
        "out.push([v,age(before)>T,age(at)>T]);}"
        "console.log(JSON.stringify(out));"
    ) % (threshold, json.dumps(probes))
    try:
        proc = subprocess.run([node, "-e", js], capture_output=True, text=True, timeout=30)
        results = json.loads(proc.stdout)
    except Exception as e:
        return [f"[STALE-46] node boundary probe failed ({type(e).__name__}: {e}); parity unmeasured."]
    for v, stale_before, stale_at in results:
        # STALE-47: also classify with runtime_age_days(), the function the report actually uses
        vd = date.fromisoformat(v)
        edge_dt = cdsc.stale_instant(vd)
        py_before = cdsc.runtime_age_days(vd, edge_dt - timedelta(milliseconds=1)) > threshold
        py_at = cdsc.runtime_age_days(vd, edge_dt) > threshold
        if (py_before, py_at) != (stale_before, stale_at):
            errors.append(
                f"[STALE-47] record verified {v}: cpa_deadlines_staleness_check.runtime_age_days() classifies "
                f"({py_before}, {py_at}) at edge-1ms/edge but the Worker expression says ({stale_before}, {stale_at})."
            )
        if stale_before or not stale_at:
            errors.append(
                f"[STALE-46] record verified {v}: the Worker guard expression says stale-1ms={stale_before}, "
                f"stale-at-edge={stale_at}, but cpa_deadlines_staleness_check.stale_instant() claims the flip "
                f"is at that instant (expected False then True). The Python lane and the runtime guard trip "
                f"at different instants -- the warning would flip after (or before) the pause."
            )
    return errors


def check_derived_fee_consistency(repo_root: Path) -> list[str]:
    """Fail the build when a published figure derived from a base renewal fee
    no longer matches that fee. See the registry comment above."""
    fees_path = repo_root / "data" / "renewal_fees.json"
    reinst_path = repo_root / "data" / "reinstatement.json"
    # GATE-19 (AuditLab, 2026-08-29): was a truly silent skip -- both files
    # should always exist.
    if not fees_path.exists():
        return [f"[GATE-19] {fees_path} not found -- this data file should always exist; check_derived_fee_consistency() is measuring nothing without it"]
    if not reinst_path.exists():
        return [f"[GATE-19] {reinst_path} not found -- this data file should always exist; check_derived_fee_consistency() is measuring nothing without it"]
    fees = {r.get("state_slug"): r for r in json.loads(fees_path.read_text(encoding="utf-8"))["records"]}
    reinst = {r.get("state_slug"): r for r in json.loads(reinst_path.read_text(encoding="utf-8"))["records"]}

    errors = []
    for spec in _DERIVED_FEE_CHECKS:
        slug = spec["state"]
        base_row, dep_row = fees.get(slug), reinst.get(slug)
        if base_row is None or dep_row is None:
            errors.append(f"[DERIV][{slug}] registered as a derived-fee dependency but the record is missing -- "
                          f"update _DERIVED_FEE_CHECKS if this state was intentionally removed")
            continue
        base = base_row.get("fee_usd")
        if not isinstance(base, (int, float)):
            errors.append(f"[DERIV][{slug}] base renewal fee is {base!r}, so the derived figures in "
                          f"reinstatement.{spec['field']} can no longer be checked -- either restore the base "
                          f"fee or reword that copy to stop quoting a computed amount ({spec['why']})")
            continue
        # DERIV-2 (AuditLab, 2026-08-20): 3 of 6 newly-registered couplings
        # derive the STRUCTURED reinstatement_fee_usd number itself (the
        # page's headline figure), not just prose -- the original substring-
        # in-prose check can't validate a bare int field. Numeric fields are
        # checked by exact equality instead of substring match.
        field_value = dep_row.get(spec["field"])
        if isinstance(field_value, (int, float)):
            for label, mult, add in spec["terms"]:
                expected = int(round(base * mult + add))
                if int(field_value) != expected:
                    errors.append(
                        f"[DERIV][{slug}] reinstatement.{spec['field']} is {field_value}, but should be "
                        f"{expected} for the {label} (base renewal fee ${int(base)} -- {spec['why']}). "
                        f"A base-fee edit desyncs this derived figure silently; update both together."
                    )
            continue
        prose = field_value or ""
        for label, mult, add in spec["terms"]:
            expected = int(round(base * mult + add))
            if f"${expected}" not in prose:
                found = sorted({int(x) for x in re.findall(r"\$(\d+)", prose)})
                errors.append(
                    f"[DERIV][{slug}] reinstatement.{spec['field']} should quote ${expected} for the "
                    f"{label} (base renewal fee ${int(base)} -- {spec['why']}), but that amount does not "
                    f"appear. Amounts currently in that copy: {found}. A base-fee edit desyncs derived "
                    f"copy silently; update both together."
                )
    return errors


# SRC-269 (AuditLab LOW, 2026-11-17, remedy amended 15:21Z). One bill's
# effective date is copied as free text across many records and files; the
# copies were never compared. Kansas HB 2573 carried 2026-04-23 (correct,
# mobility files) and 2026-07-01 (wrong, 4 sibling files) for ~3 months.
# Same class as check_derived_fee_consistency, for legislative dates.
_BILL_RE = re.compile(
    r"\b(H\.?\s?B\.?|S\.?\s?B\.?|House Bill|Senate Bill|A\.?B\.?|L\.?B\.?|H\.?F\.?|S\.?F\.?)\s?(\d{1,5})\b")
_BILL_EFF_MARK_RE = re.compile(r"\b(eff\.|effective|in force since|takes effect(?: on)?)", re.I)
_BILL_MONTHS = ("January", "February", "March", "April", "May", "June", "July",
                "August", "September", "October", "November", "December")
# SRC-270 (AuditLab MEDIUM, 2026-11-18): the old regex parsed only ISO and
# full month names, so "eff. Sept. 1, 2025" / "08/01/2026" were invisible and
# a wider window walked PAST them to the next parseable date -- some other
# instrument's (SB 522 <- a TAC rule's date; HB 548 <- its signing date).
# Now abbreviations and US MM/DD/YYYY parse, and the FIRST date-like token
# after the marker decides: if it doesn't parse, the bill yields nothing
# (never walk past it). The date window also stops at the next bill id.
_BILL_MON_ABBR = {"Jan": 1, "Feb": 2, "Mar": 3, "Apr": 4, "Jun": 6, "Jul": 7, "Aug": 8,
                  "Sept": 9, "Sep": 9, "Oct": 10, "Nov": 11, "Dec": 12}
_BILL_MON_ALT = "|".join(_BILL_MONTHS + tuple(_BILL_MON_ABBR))
_BILL_DATE_RE = re.compile(
    r"\b(\d{4})-(\d{2})-(\d{2})\b|\b(" + _BILL_MON_ALT + r")\.?\s+(\d{1,2}),?\s+(\d{4})\b"
    r"|\b(\d{1,2})/(\d{1,2})/(\d{4})\b")
_BILL_DATEISH_RE = re.compile(
    r"\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}/\d{1,2}/\d{2,4}\b"
    r"|\b(?:" + _BILL_MON_ALT + r")\b\.?(?:\s+\d{1,2}(?:st|nd|rd|th)?,?)?\s+\d{4}\b"
    r"|\b\d{1,2}\s+(?:" + _BILL_MON_ALT + r")\.?\s+\d{4}\b")
_BILL_ARROW_RE = re.compile(r"\s*(?:->|\u2192|=>)\s*")
_BILL_MARK_WINDOW = 80   # chars from the bill id to its effective-marker
_BILL_DATE_WINDOW = 200  # chars from the marker to the date. SRC-271 restored 200 (SRC-270 had cut to 40): the first-date-like-token-must-parse guard is what prevents misattribution, not the window; at 200 SB 522/HB 548 still take their own dates, and 40 silently misses a date pushed out by a parenthetical (+63 probe). Do NOT widen _BILL_MARK_WINDOW (80->160 costs 1 FP).
# (state, bill, frozenset of conflicting dates) -> one-line reason. An entry
# that no longer matches anything fails too, so this list can't rot.
_BILL_DATE_ALLOWLIST: dict[tuple[str, str, frozenset], str] = {}


def _bill_effective_pairs(s: str) -> list[tuple[str, str]]:
    """(normalized bill, ISO effective date) pairs asserted in one string.
    Tight windows on purpose: a bill id, then an effective-marker within
    _BILL_MARK_WINDOW chars (before the next bill id), then the first
    date-like token within _BILL_DATE_WINDOW chars of the marker (and before
    the next bill id), which must parse or the bill yields nothing. Two phrasings are resolved, not
    skipped: "X -> Y" (a correction note) asserts Y, and "effective from and
    after D" means D + 1 day."""
    import datetime as _dt
    out = []
    bills = list(_BILL_RE.finditer(s))
    for i, b in enumerate(bills):
        lim = min(bills[i + 1].start() if i + 1 < len(bills) else len(s), b.end() + _BILL_MARK_WINDOW)
        mk = _BILL_EFF_MARK_RE.search(s, b.end(), lim)
        if not mk:
            continue
        nxt = bills[i + 1].start() if i + 1 < len(bills) else len(s)
        di = _BILL_DATEISH_RE.search(s, mk.end(), min(nxt, mk.end() + _BILL_DATE_WINDOW))
        if not di:
            continue
        d = _BILL_DATE_RE.match(s, di.start())
        if not d or d.end() != di.end():
            continue  # first date-like token doesn't parse: yield nothing, never walk past it
        between = s[mk.end():d.start()]
        a = _BILL_ARROW_RE.match(s, d.end())
        if a:
            d2 = _BILL_DATE_RE.match(s, a.end())
            if d2:
                d = d2
        try:
            if d.group(1):
                iso = _dt.date(int(d.group(1)), int(d.group(2)), int(d.group(3)))
            elif d.group(4):
                mon = d.group(4)
                n = _BILL_MONTHS.index(mon) + 1 if mon in _BILL_MONTHS else _BILL_MON_ABBR[mon]
                iso = _dt.date(int(d.group(6)), n, int(d.group(5)))
            else:
                iso = _dt.date(int(d.group(9)), int(d.group(7)), int(d.group(8)))
        except ValueError:
            continue  # e.g. 13/01/2026 is not a US date we can attribute
        if "from and after" in between.lower():
            iso += _dt.timedelta(days=1)
        kind = re.sub(r"[\s.]", "", b.group(1)).upper()
        kind = {"HOUSEBILL": "HB", "SENATEBILL": "SB"}.get(kind, kind)
        out.append((f"{kind} {int(b.group(2))}", iso.isoformat()))
    return out


def check_bill_effective_date_consistency(repo_root: Path) -> list[str]:
    """SRC-269: fail when one (state, bill) is asserted effective on two
    different dates in two different data files. Scans every string leaf of
    every data/*.json and worker/src/*.json; the state comes from the nearest
    enclosing state_slug / jurisdiction_slug / state. data/ and worker/src/
    copies of a file count as one file (check_json_copies_identical keeps
    them equal). Conflicts inside a single file are not flagged: mobility
    narratives legitimately walk through several dates for one bill
    (AuditLab's census: HB 121, HB 246, HB 2736, HB 643, SB 166, SB 432).
    Does NOT catch a copy that states no date at all (same hole DERIV-1
    recorded for fees). Fails closed when no data file is found."""
    tag = "[SRC-269]"
    paths = sorted((repo_root / "data").glob("*.json")) + sorted((repo_root / "worker" / "src").glob("*.json"))
    if not paths:
        return [f"{tag} no data/*.json or worker/src/*.json found -- this check is measuring nothing and must be repaired."]
    seen: dict[tuple[str, str], dict[str, set[str]]] = {}

    def walk(o, state):
        if isinstance(o, dict):
            st = o.get("state_slug") or o.get("jurisdiction_slug") or o.get("state") or state
            st = st if isinstance(st, str) else state
            for v in o.values():
                yield from walk(v, st)
        elif isinstance(o, list):
            for v in o:
                yield from walk(v, state)
        elif isinstance(o, str):
            yield state, o

    for p in paths:
        try:
            obj = json.loads(p.read_text(encoding="utf-8"))
        except Exception as e:
            return [f"{tag} {p.relative_to(repo_root).as_posix()} did not parse ({type(e).__name__}: {e}) -- fix it before shipping."]
        for state, s in walk(obj, None):
            for bill, iso in _bill_effective_pairs(s):
                seen.setdefault((state or "?", bill), {}).setdefault(iso, set()).add(p.name)

    errs: list[str] = []
    used: set = set()
    for (state, bill), by_date in sorted(seen.items()):
        if len(by_date) < 2:
            continue
        files = {f for fs in by_date.values() for f in fs}
        cross = any(fa != fb for da in by_date for db in by_date if da != db
                    for fa in by_date[da] for fb in by_date[db])
        if not cross or len(files) < 2:
            continue
        key = (state, bill, frozenset(by_date))
        if key in _BILL_DATE_ALLOWLIST:
            used.add(key)
            continue
        detail = "; ".join(f"{d} in {', '.join(sorted(fs))}" for d, fs in sorted(by_date.items()))
        errs.append(f"{tag}[{state}] {bill} is stated effective on {len(by_date)} different dates across files: "
                    f"{detail}. One legislative fact, copied as text, has diverged -- find the primary source "
                    f"and correct every copy (or add a reasoned _BILL_DATE_ALLOWLIST entry if both are right).")
    for key in sorted(set(_BILL_DATE_ALLOWLIST) - used, key=str):
        errs.append(f"{tag} allowlist entry {key[0]}/{key[1]} {sorted(key[2])} no longer matches any conflict -- remove it.")
    return errs


def check_renewal_rules_currency(repo_root: Path) -> list[str]:
    """SRC-257 (AuditLab MEDIUM, 2026-11-13): data/renewal_rules.json (COUNCIL #2
    carryover + late-renewal pages) sits in _FRESHNESS_DENOMINATOR_EXCLUSIONS
    and had no staleness gate on any path. Its 2 gap-note pages show only a
    static "(Last checked <date>.)" with no data-verified attribute, so the
    runtime caveat can't see them either -- BADGE-2's "the build gate still
    enforces it" was false for this dataset. Same hard gate as
    check_cpe_hours_currency(): same field (verified_date), same 30-day bar,
    reusing cpe_hours_staleness_check.collect_stale(). Limb 4 (same day): the
    "Last checked" date now carries data-verified, so a live build past 30 days
    self-caveats at view time too; this gate still bounds the build itself."""
    sys.path.insert(0, str(repo_root / "scripts"))
    try:
        import cpe_hours_staleness_check as chsc
    except Exception as e:
        return [f"[GATE-20] scripts/cpe_hours_staleness_check.py could not be imported ({type(e).__name__}: {e}); check_renewal_rules_currency() is measuring nothing and must be repaired."]
    data_path = repo_root / "data" / "renewal_rules.json"
    if not data_path.exists():
        return [f"[GATE-19] {data_path} not found -- this data file should always exist; check_renewal_rules_currency() is measuring nothing without it"]
    data = json.loads(data_path.read_text(encoding="utf-8"))
    _fresh, stale, unparseable, missing = chsc.collect_stale(data["records"])
    errors = []
    for r, age_days in stale:
        errors.append(
            f"[SRC-257][renewal_rules/{r['id']}] {r.get('state')} -- verified_date={r['verified_date']} is {age_days}d old, "
            f"past the {chsc.STALENESS_THRESHOLD_DAYS}-day bar the carryover/late-renewal pages' 'Verified' badge or "
            f"'Last checked' date asserts -- re-verify and bump verified_date before shipping"
        )
    for r in unparseable:
        errors.append(f"[SRC-257][renewal_rules/{r['id']}] {r.get('state')} -- verified_date={r.get('verified_date')!r} is unparseable -- treat as stale")
    for r in missing:
        errors.append(f"[SRC-257][renewal_rules/{r['id']}] {r.get('state')} -- verified_date is missing entirely -- treat as stale")
    return errors


def check_reinstatement_currency(repo_root: Path) -> list[str]:
    """AuditLab BADGE-1 (MEDIUM, 2026-08-09): same promotion as
    check_cpe_hours_currency() above, for the sibling reinstatement dataset
    -- see that function's own docstring for the full reasoning."""
    sys.path.insert(0, str(repo_root / "scripts"))
    try:
        import reinstatement_staleness_check as rsc
    except Exception as e:
        # GATE-20 (AuditLab, 2026-08-29): was a truly silent skip.
        return [f"[GATE-20] scripts/reinstatement_staleness_check.py could not be imported ({type(e).__name__}: {e}); check_reinstatement_currency() is measuring nothing and must be repaired."]
    data_path = repo_root / "data" / "reinstatement.json"
    if not data_path.exists():
        # GATE-19 (AuditLab, 2026-08-29): was a truly silent skip.
        return [f"[GATE-19] {data_path} not found -- this data file should always exist; check_reinstatement_currency() is measuring nothing without it"]
    data = json.loads(data_path.read_text(encoding="utf-8"))
    records = data["records"] if isinstance(data, dict) else data
    _fresh, stale, unparseable, missing = rsc.collect_stale(records)
    errors = []
    for r, age_days in stale:
        errors.append(
            f"[BADGE][reinstatement/{r['id']}] {r.get('state')} -- last_verified={r['last_verified']} is {age_days}d old, "
            f"past the {rsc.STALENESS_THRESHOLD_DAYS}-day bar the public 'Last verified {r['last_verified']}' badge "
            f"asserts -- re-verify and bump last_verified before shipping"
        )
    for r in unparseable:
        errors.append(f"[BADGE][reinstatement/{r['id']}] {r.get('state')} -- last_verified={r.get('last_verified')!r} is unparseable -- treat as stale")
    for r in missing:
        errors.append(f"[BADGE][reinstatement/{r['id']}] {r.get('state')} -- last_verified is missing entirely -- treat as stale")
    return errors


def check_competitor_price_currency(repo_root: Path) -> list[str]:
    """Roadmap #336 (2026-08-11, the real cost calculator): Devin's own
    condition before shipping a calculator that names real competitor
    prices was a price-recheck cadence commitment, not just a one-time
    check -- "90 days it is." Same promote-to-hard-gate shape as
    check_deadline_currency() above: a competitor's published price can
    change at any time, and nothing else re-derives verified_date, so a
    stale figure would otherwise sit silently on /compare/ and its per-
    competitor pages forever. /compare/ and /cost-calculator/ (the two
    surfaces that ever rendered this data) were both removed 2026-08-12
    (roadmap #336, #33) -- AuditLab's GATE-3 finding caught this docstring
    still claiming a live surface after the removal. Auto-skips while
    docs/compare/ doesn't exist so this can't silently block unrelated
    ships over data nothing renders; reinstating the /compare/ write-out
    loop in generate.py re-arms the check automatically, no manual flip
    needed. Small, self-contained dataset (4 records total) -- inlined
    directly rather than a separate staleness-check module, matching
    check_deadline_currency()'s own simpler shape rather than the bigger
    datasets' import-a-script indirection (those also serve a standalone
    advisory script; this one doesn't need one yet).

    GATE-19 (AuditLab, 2026-08-29): the docs/compare/ skip below stays a
    genuinely silent no-print return -- unlike worker/ in a docs-only
    checkout, /compare/ being absent is the CURRENT, EXPECTED, indefinite
    state (deliberately removed, not a checkout shape), so printing a skip
    line on every single run forever would be pure noise, not signal.
    data_path missing is different: that data file should always exist
    regardless of whether /compare/ is currently built, so it errors."""
    data_path = repo_root / "data" / "competitor_prices.json"
    if not data_path.exists():
        return [f"[GATE-19] {data_path} not found -- this data file should always exist (independent of whether /compare/ is currently built); check_competitor_price_currency() is measuring nothing without it"]
    if not (repo_root / "docs" / "compare").exists():
        return []
    data = json.loads(data_path.read_text(encoding="utf-8"))
    threshold_days = data.get("_meta", {}).get("staleness_threshold_days", 90)
    today = date.today()
    errors = []
    records = list(data.get("records", []))
    if data.get("mycpe_one"):
        records.append(data["mycpe_one"])
    for r in records:
        vd = r.get("verified_date")
        if not vd:
            errors.append(f"[PRICE][{r.get('slug')}] {r.get('name')} -- verified_date is missing entirely -- treat as stale")
            continue
        try:
            age_days = (today - date.fromisoformat(vd)).days
        except ValueError:
            errors.append(f"[PRICE][{r.get('slug')}] {r.get('name')} -- verified_date={vd!r} is unparseable -- treat as stale")
            continue
        if age_days > threshold_days:
            errors.append(
                f"[PRICE][{r.get('slug')}] {r.get('name')} -- verified_date={vd} is {age_days}d old, "
                f"past the {threshold_days}-day recheck cadence -- re-verify the published price against "
                f"the vendor's own pricing page and bump verified_date before shipping"
            )
    return errors


def check_terms_version_sync(repo_root: Path) -> list[str]:
    """Roadmap #56 (2026-08-07): generate.py's TERMS_LAST_CHANGED (the
    "Last updated" date shown on /terms/) and worker/src/validation.ts's
    TERMS_VERSION (the value written into firms.tos_accepted_version at
    signup) are two copies of the same fact in two languages that can't
    share a literal constant. A silent drift between them would mean a
    firm's stored "version accepted" date doesn't match what the live
    Terms page actually claims was last changed -- the exact kind of
    hand-maintained-copy decay check_json_copies_identical() already
    guards for the cpa_deadlines.json/mobility_rules.json pair, applied to
    a single date string instead of a whole file."""
    generate_py = repo_root / "generate.py"
    validation_ts = repo_root / "worker" / "src" / "validation.ts"
    if not validation_ts.exists():
        print("  (skipping terms-version-sync check -- worker/ tree not present in this checkout)")
        return []
    py_text = generate_py.read_text(encoding="utf-8")
    ts_text = validation_ts.read_text(encoding="utf-8")

    py_match = re.search(r"TERMS_LAST_CHANGED\s*=\s*date\((\d+),\s*(\d+),\s*(\d+)\)", py_text)
    if not py_match:
        return ["[TERMS] generate.py's TERMS_LAST_CHANGED constant not found -- can't verify sync with worker/src"]
    py_date = f"{int(py_match.group(1)):04d}-{int(py_match.group(2)):02d}-{int(py_match.group(3)):02d}"

    ts_match = re.search(r'TERMS_VERSION\s*=\s*"([\d-]+)"', ts_text)
    if not ts_match:
        return ["[TERMS] worker/src/validation.ts's TERMS_VERSION constant not found -- can't verify sync with generate.py"]
    ts_date = ts_match.group(1)

    if py_date != ts_date:
        return [
            f"[TERMS] generate.py's TERMS_LAST_CHANGED ({py_date}) and worker/src/validation.ts's "
            f"TERMS_VERSION ({ts_date}) have drifted -- update both together, at the same time the "
            "Terms wording actually changes"
        ]
    return []


def check_sms_consent_version_sync(repo_root: Path) -> list[str]:
    """AuditLab DOC-1 report, SMS_CONSENT_VERSION advisory (2026-08-21,
    orchestrator-approved): sms.ts's SMS_CONSENT_VERSION is exported and
    read by nothing at runtime -- SMS-3's design deliberately records
    whatever version string the client sends rather than validating it
    server-side -- but its own docstring instructs a future maintainer to
    "bump this AND the matching string literal generate.py's /my/ SMS
    panel sends," two hand-kept copies with nothing enforcing they match.
    A drift here is a TCPA consent-artifact defect: the version recorded
    against a real consent would silently stop matching what the current
    UI actually presented at the moment of consent. Same
    hand-maintained-copy-decay shape check_terms_version_sync() already
    guards for TERMS_LAST_CHANGED/TERMS_VERSION, applied to this pair."""
    sms_ts = repo_root / "worker" / "src" / "sms.ts"
    generate_py = repo_root / "generate.py"
    if not sms_ts.exists():
        print("  (skipping sms-consent-version-sync check -- worker/ tree not present in this checkout)")
        return []
    ts_text = sms_ts.read_text(encoding="utf-8")
    py_text = generate_py.read_text(encoding="utf-8")

    ts_match = re.search(r'SMS_CONSENT_VERSION\s*=\s*"([^"]+)"', ts_text)
    if not ts_match:
        return ["[SMS-CONSENT] worker/src/sms.ts's SMS_CONSENT_VERSION constant not found -- can't verify sync with generate.py"]
    ts_version = ts_match.group(1)

    # GATE-9 (AuditLab, 2026-08-21, self-directed): consent_version is a
    # JSON PAYLOAD KEY, not a declaration -- unlike every other sync check
    # in this file (a language-enforced-unique constant declaration), a
    # second `consent_version: '...'` literal is a normal, expected shape
    # (a second consent panel, a variant signup flow, a re-send path each
    # naturally carrying their own), not a duplicate-definition error. The
    # original re.search() silently validated only the FIRST occurrence and
    # would let any later one drift unseen -- exactly the hand-maintained-
    # copy decay this gate exists to prevent, just one hop further in. Uses
    # findall() and requires EVERY occurrence to match, not just the first.
    py_versions = re.findall(r"consent_version:\s*'([^']+)'", py_text)
    if not py_versions:
        return ["[SMS-CONSENT] generate.py's consent_version literal (the /my/ SMS panel's consent send) not found -- can't verify sync with worker/src/sms.ts"]

    drifted = sorted({v for v in py_versions if v != ts_version})
    if drifted:
        return [
            f"[SMS-CONSENT] worker/src/sms.ts's SMS_CONSENT_VERSION ({ts_version}) and generate.py's "
            f"consent_version literal(s) ({', '.join(drifted)}) have drifted -- bump every copy "
            "together, at the same time the actual SMS consent wording changes"
        ]
    return []


def check_attribution_src_allowlist_sync(repo_root: Path) -> list[str]:
    """AuditLab ATTR-4 (2026-10-02): generate.py's client-side
    `_ATTRIBUTION_SRC_ALLOWLIST_JS` and worker/src/validation.ts's server-side
    `ATTRIBUTION_SRC_ALLOWLIST` are two copies of the same `src` tag set, kept
    in sync by hand on purpose (no runtime coupling between the static build
    and the Worker) -- but nothing enforced it. Drift here is silent and
    reads as missing data, not an error: a tag added to one side only means
    every beacon for that channel 400s and the channel's real traffic reads
    as zero, indistinguishable from a channel nobody ever clicked. Same
    hand-maintained-copy-decay shape as check_terms_version_sync() /
    check_sms_consent_version_sync(), applied to this set."""
    generate_py = repo_root / "generate.py"
    validation_ts = repo_root / "worker" / "src" / "validation.ts"
    if not validation_ts.exists():
        print("  (skipping attribution-src-allowlist-sync check -- worker/ tree not present in this checkout)")
        return []
    py_text = generate_py.read_text(encoding="utf-8")
    ts_text = validation_ts.read_text(encoding="utf-8")

    py_match = re.search(r'_ATTRIBUTION_SRC_ALLOWLIST_JS\s*=\s*"([^"]*)"', py_text)
    if not py_match:
        return ["[ATTR-SYNC] generate.py's _ATTRIBUTION_SRC_ALLOWLIST_JS constant not found -- can't verify sync with worker/src/validation.ts"]
    py_tags = {t.strip() for t in py_match.group(1).split(",") if t.strip()}

    ts_match = re.search(r"ATTRIBUTION_SRC_ALLOWLIST:\s*Set<string>\s*=\s*new Set\(\[([^\]]*)\]\)", ts_text)
    if not ts_match:
        return ["[ATTR-SYNC] worker/src/validation.ts's ATTRIBUTION_SRC_ALLOWLIST constant not found -- can't verify sync with generate.py"]
    ts_tags = {m.strip().strip('"').strip("'") for m in ts_match.group(1).split(",") if m.strip()}

    if not py_tags or not ts_tags:
        return ["[ATTR-SYNC] parsed an EMPTY allow-list from one or both sides -- this check is measuring nothing and must be repaired."]

    only_py = sorted(py_tags - ts_tags)
    only_ts = sorted(ts_tags - py_tags)
    errors = []
    if only_py:
        errors.append(
            f"[ATTR-SYNC] generate.py's client allow-list has tag(s) the server rejects: {', '.join(only_py)} "
            "-- every beacon for these 400s, and that channel's traffic reads as zero"
        )
    if only_ts:
        errors.append(
            f"[ATTR-SYNC] worker/src/validation.ts's server allow-list has tag(s) the client never sends: "
            f"{', '.join(only_ts)} -- dead server-side entries, harmless but drifted"
        )
    return errors


def _py_module_literal(py_text: str, name: str):
    """Return the literal value of a top-level `name = <literal>` assignment
    in a Python source, read with ast (so quote style, trailing commas and
    line breaks don't matter). Returns an error string instead if the
    assignment is missing, repeated, or not a plain literal."""
    import ast
    try:
        tree = ast.parse(py_text)
    except SyntaxError as e:
        return f"source does not parse ({e.msg})"
    hits = [n for n in tree.body if isinstance(n, ast.Assign)
            and any(isinstance(t, ast.Name) and t.id == name for t in n.targets)]
    if not hits:
        return "top-level assignment not found"
    if len(hits) > 1:
        return f"assigned {len(hits)} times at top level (the last one wins at runtime)"
    nb = _py_name_bindings(tree, name)
    if nb != 1:
        return f"bound {nb} times in the module (+=, a nested/if/try/for rebind, globals()[...], del, import-as or def) -- need exactly 1 plain assignment, or the checked value may not be the runtime one"
    try:
        return ast.literal_eval(hits[0].value)
    except ValueError:
        return "value is not a plain literal"


_TS_STR = r"""(?:"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)')"""


def _ts_string_tuples(block: str, width: int):
    """Parse a TS array body of string literals (width=1: `"a", 'b',`) or
    string tuples (width=2: `["a", 'A'],`). Either quote style, trailing
    commas, // comments and any line breaks are accepted. Returns
    (items, leftover): leftover is whatever non-separator text was NOT
    consumed, so an entry the parser can't read is reported, never silently
    dropped."""
    block = re.sub(r"//[^\n]*", "", block)
    if width == 1:
        pat = _TS_STR
    else:
        pat = r"\[\s*" + r"\s*,\s*".join([_TS_STR] * width) + r"\s*,?\s*\]"
    items = []
    for m in re.finditer(pat, block):
        g = m.groups()
        vals = [g[i] if g[i] is not None else g[i + 1] for i in range(0, len(g), 2)]
        items.append(vals[0] if width == 1 else tuple(vals))
    leftover = re.sub(pat, "", block)
    leftover = re.sub(r"[\s,]", "", leftover)
    return items, leftover


def check_how_heard_detail_keys_sync(repo_root: Path) -> list[str]:
    """AuditLab GATE-82 (LOW, 2026-10-31): which how_heard answers SHOW the
    free-text box is decided by generate.py's PAGE_CSS
    (`.dr-how-heard option[value=K]:checked ... .dr-how-heard-detail`); which
    answers KEEP that text is validation.ts's HOW_HEARD_DETAIL_KEYS (index.ts
    and store.ts null it otherwise). Two hand-kept copies, no gate. If the CSS
    gains a key the server lacks, the visitor types into a visible box and the
    text is silently discarded. Fails on either direction, and on any detail
    key that is not a real how_heard option."""
    generate_py = repo_root / "generate.py"
    validation_ts = repo_root / "worker" / "src" / "validation.ts"
    if not validation_ts.exists():
        print("  (skipping how-heard-detail-keys-sync check -- worker/ tree not present in this checkout)")
        return []
    py_text = generate_py.read_text(encoding="utf-8")
    ts_text = validation_ts.read_text(encoding="utf-8")

    css_keys = re.findall(
        r"""\.dr-how-heard\s+option\[\s*value\s*=\s*["']?([^"'\]\s]+)["']?\s*\]\s*:checked\s*\)\s*\.dr-how-heard-detail""",
        py_text,
    )
    # Every :checked rule that reveals the box must be one the regex above
    # read; a selector spelled some other way would otherwise pass unseen.
    reveal_rules = len(re.findall(r":checked[^{,]*\.dr-how-heard-detail", py_text))
    if reveal_rules != len(css_keys):
        return [f"[HOW-DETAIL-SYNC] generate.py has {reveal_rules} :checked rule(s) revealing .dr-how-heard-detail but this check parsed {len(css_keys)} -- repair the check or the selector"]
    if not css_keys:
        return ["[HOW-DETAIL-SYNC] found NO CSS rule revealing .dr-how-heard-detail in generate.py -- this check is measuring nothing and must be repaired."]

    ts_block = re.search(r"HOW_HEARD_DETAIL_KEYS:\s*Set<string>\s*=\s*new Set\(\[(.*?)\]\);", ts_text, re.S)
    if not ts_block:
        return ["[HOW-DETAIL-SYNC] worker/src/validation.ts's HOW_HEARD_DETAIL_KEYS set not found -- can't verify sync with generate.py"]
    ts_keys, leftover = _ts_string_tuples(ts_block.group(1), 1)
    if leftover:
        return [f"[HOW-DETAIL-SYNC] validation.ts's HOW_HEARD_DETAIL_KEYS has an entry this check can't parse ({leftover[:60]!r})"]
    if not ts_keys:
        return ["[HOW-DETAIL-SYNC] parsed an EMPTY HOW_HEARD_DETAIL_KEYS -- this check is measuring nothing and must be repaired."]

    errors = []
    css_set, ts_set = set(css_keys), set(ts_keys)
    only_css = sorted(css_set - ts_set)
    only_ts = sorted(ts_set - css_set)
    if only_css:
        errors.append(
            f"[HOW-DETAIL-SYNC] the form shows the free-text box for how_heard key(s) the Worker discards the text of: "
            f"{', '.join(only_css)} -- visitors type into it and the answer is silently dropped"
        )
    if only_ts:
        errors.append(
            f"[HOW-DETAIL-SYNC] HOW_HEARD_DETAIL_KEYS keeps text for key(s) whose box the form never shows: "
            f"{', '.join(only_ts)} -- drifted"
        )
    opts = _py_module_literal(py_text, "_HOW_HEARD_OPTIONS")
    if isinstance(opts, tuple):
        option_keys = {e[0] for e in opts if isinstance(e, tuple) and e}
        bogus = sorted((css_set | ts_set) - option_keys)
        if bogus:
            errors.append(f"[HOW-DETAIL-SYNC] detail key(s) that are not a how_heard option at all: {', '.join(bogus)}")
    errors += _how_heard_detail_reveal_shape(py_text, repo_root / "docs" / "styles.css")
    store_ts = repo_root / "worker" / "src" / "store.ts"
    if not store_ts.exists():
        return errors + ["[HOW-DETAIL-SYNC] worker/src/store.ts not found -- can't verify the how_heard_detail truncation length"]
    errors += _how_heard_detail_maxlen_sync(py_text, ts_text, store_ts.read_text(encoding="utf-8"))
    return errors


def _py_toplevel_assigns(py_text: str, names: tuple):
    """One ast.parse (generate.py costs ~1.3s each) for several names:
    {name: (first_line, last_line, node)}, 1-based inclusive, of each single
    top-level `name = ...` assignment, or an error string."""
    import ast
    try:
        tree = ast.parse(py_text)
    except SyntaxError as e:
        return f"source does not parse ({e.msg})"
    out = {}
    for name in names:
        hits = [n for n in tree.body if isinstance(n, ast.Assign)
                and any(isinstance(t, ast.Name) and t.id == name for t in n.targets)]
        if len(hits) != 1:
            return f"{name}: top-level assignment found {len(hits)}x (need exactly 1)"
        nb = _py_name_bindings(tree, name)
        if nb != 1:
            return f"{name}: bound {nb}x in the module (+=, a nested/if/try/for rebind, globals()[...], del, import-as or def) -- need exactly 1 plain assignment, or the checked value may not be the runtime one"
        out[name] = (hits[0].lineno, hits[0].end_lineno, hits[0].value)
    out[None] = tree
    return out


def _py_name_bindings(tree, name: str) -> int:
    """GATE-93 (2026-11-01): count EVERY binding of `name` anywhere in the
    module, not just top-level `ast.Assign` -- `+=`, a rebind nested in
    if/try/for/with, `globals()["name"] = ...`, `del`, `import x as name`,
    `def name`/`class name`, walrus and annotated assigns all change (or may
    change) the value the build reads at call time, while the gate checked the
    first plain assignment. Fail-closed: a local of the same name inside a
    function also counts."""
    import ast
    n = 0
    for node in ast.walk(tree):
        if isinstance(node, ast.Name) and node.id == name and isinstance(node.ctx, (ast.Store, ast.Del)):
            n += 1
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and node.name == name:
            n += 1
        elif isinstance(node, ast.alias) and (node.asname or node.name.split(".")[0]) == name:
            n += 1
        elif isinstance(node, (ast.Global, ast.Nonlocal)) and name in node.names:
            n += 1
        elif (isinstance(node, ast.Subscript) and isinstance(node.ctx, (ast.Store, ast.Del))
              and isinstance(node.value, ast.Call) and isinstance(node.value.func, ast.Name)
              and node.value.func.id in ("globals", "vars", "locals")):
            # any store through globals()/vars()/locals() counts unless its key
            # is a constant naming something else
            k = node.slice
            if not (isinstance(k, ast.Constant) and k.value != name):
                n += 1
        elif (isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "setattr"
              and len(node.args) >= 2
              and not (isinstance(node.args[1], ast.Constant) and node.args[1].value != name)):
            n += 1
    return n


def _shipped_css_matches_page_css(tree, page_css: str, shipped_css: Path) -> list[str]:
    """GATE-95 (2026-11-01): rebuild the shipped stylesheet with generate.py's
    own _strip_css_comments (taken from the checked source tree, not an
    `import generate` that may resolve elsewhere) and require docs/styles.css
    to match it exactly. Fail closed on any failure to read or rebuild."""
    import ast
    tag = "[HOW-DETAIL-SYNC] [STYLES-SYNC]"
    fns = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "_strip_css_comments"]
    if len(fns) != 1 or _py_name_bindings(tree, "_strip_css_comments") != 1:
        return [f"{tag} generate.py must define _strip_css_comments exactly once at top level and bind it nowhere else (found {len(fns)} def(s), {_py_name_bindings(tree, "_strip_css_comments")} binding(s)) -- can't rebuild docs/styles.css to compare"]
    try:
        ns = {"re": re, "_STRIPPED_CSS_CACHE": {}}
        exec(compile(ast.Module(body=[fns[0]], type_ignores=[]), "<generate._strip_css_comments>", "exec"), ns)
        rebuilt = ns["_strip_css_comments"](page_css)
    except Exception as e:  # noqa: BLE001 -- any failure means the shipped CSS can't be verified
        return [f"{tag} could not rebuild _strip_css_comments(PAGE_CSS) ({type(e).__name__}: {str(e)[:80]}) -- can't verify docs/styles.css"]
    try:
        shipped = shipped_css.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as e:
        return [f"{tag} {shipped_css.name} unreadable ({type(e).__name__}) -- can't verify the stylesheet the browser applies"]
    if shipped != rebuilt:
        i = next((k for k, (a, b) in enumerate(zip(shipped, rebuilt)) if a != b), min(len(shipped), len(rebuilt)))
        line = shipped.count(chr(10), 0, i) + 1
        return [
            f"{tag} docs/styles.css != _strip_css_comments(PAGE_CSS) from generate.py (first difference near line {line}; "
            f"{len(shipped)} vs {len(rebuilt)} chars) -- the browser applies a stylesheet the gate did not check; rebuild with generate.py, never hand-edit styles.css"
        ]
    return []


_HOW_HEARD_FIELD_TAGS = frozenset({"label", "select", "option", "div", "input"})
# GATE-92 (2026-11-01): sha256 of _HOW_HEARD_FIELD_HTML as RENDERED
# (.format(id_prefix="")). Every hole in GATE-82..92 fails this pin. A
# deliberate field change updates it in the same commit, after review.
_HOW_HEARD_FIELD_SHA256 = "721fce57a60f494165697c7e7c3481620c88b256e6511e1c6fd60ee665201b37"


def _how_heard_detail_reveal_shape(py_text: str, shipped_css: Path | None = None) -> list[str]:
    """AuditLab GATE-82 residual (2026-10-31): the key-sync above only counts
    `:checked` reveal rules, so a reveal that is not :checked-shaped (an
    unconditional `.dr-how-heard-detail { display: block }`, or the base hide
    rule flipped/removed) shows the box for every answer while the counts still
    match. Assert (a) every CSS occurrence of the class sits in a rule this
    parser read, (b) a bare `.dr-how-heard-detail { display: none }` hide rule
    exists, (c) every rule that sets a non-none display on the class does so
    ONLY through :checked option selectors, and (d) the form's detail <div>
    carries no inline style/hidden attribute that would override the CSS.

    GATE-84 (2026-10-31): (c) only reads CSS, so a JS reveal
    (`querySelector(".dr-how-heard-detail").style.display = "block"`) passed.
    The rules are now read from the PAGE_CSS literal ONLY, and (e) the
    how_heard hooks a script would grab (`dr-how-heard*`, `how_heard_detail`)
    may appear nowhere in generate.py outside PAGE_CSS and
    _HOW_HEARD_FIELD_HTML, and that field markup may carry no <script>.
    CSS property names are matched case-insensitively.
    GATE-85 (2026-10-31): a selector split across lines is read whole (CSS
    comments stripped, whitespace collapsed), not by its last line only.
    GATE-86 (2026-11-01): the hide rule must sit at brace depth 0 -- one
    nested in an @media (or any other block) that doesn't match leaves the box
    shown. GATE-87: a hide selector qualified by plain ancestor classes/types
    (`.dr-signup .dr-how-heard-detail`) counts; pseudo/attribute ancestors don't.
    GATE-89 (2026-11-01): EVERY display rule on the class (reveal too, not just
    the hide) must sit at depth 0 -- a reveal nested in @media print leaves the
    box never shown on screen. Depth and rule bounds are read with quoted
    strings blanked, so a `content:"}"` can't shift them. GATE-88/90: the field
    markup may use only allowlisted tags and no style/on* attributes (live CSP
    has no style-src, so a <style> or <link> would apply).
    GATE-95 (2026-11-01): all of the above reads the PAGE_CSS literal, but the
    browser applies docs/styles.css. When `shipped_css` is given, it must equal
    generate.py's own _strip_css_comments(PAGE_CSS) byte for byte (fail closed),
    so a hand-edit or bad merge of the shipped file can't diverge unseen."""
    errors = []
    import ast
    found = _py_toplevel_assigns(py_text, ("PAGE_CSS", "_HOW_HEARD_FIELD_HTML", "_HOW_HEARD_OPTIONS"))
    if isinstance(found, str):
        return [f"[HOW-DETAIL-SYNC] generate.py {found} -- can't verify the detail-box reveal path"]
    try:
        css = ast.literal_eval(found["PAGE_CSS"][2])
    except ValueError:
        css = None
    if not isinstance(css, str):
        return ["[HOW-DETAIL-SYNC] generate.py PAGE_CSS is not a plain string literal -- can't verify the detail-box reveal rules"]
    if shipped_css is not None:
        errors += _shipped_css_matches_page_css(found[None], css, shipped_css)
    # GATE-91 (2026-11-01): read the field as the build renders it, not its
    # source text -- a \x3c / \N{...} / \074 / style\x3d escape puts a tag or
    # attribute in the value that the source doesn't contain.
    try:
        opts = ast.literal_eval(found["_HOW_HEARD_OPTIONS"][2])
        field_val = eval(compile(ast.Expression(found["_HOW_HEARD_FIELD_HTML"][2]), "<_HOW_HEARD_FIELD_HTML>", "eval"),
                         {"__builtins__": {}, "_HOW_HEARD_OPTIONS": opts})
        field_src = field_val.format(id_prefix="")
    except Exception as e:  # noqa: BLE001 -- any failure means the field can't be verified
        return [f"[HOW-DETAIL-SYNC] generate.py _HOW_HEARD_FIELD_HTML could not be evaluated standalone ({type(e).__name__}: {str(e)[:80]}) -- can't verify the field markup"]
    # GATE-92: pin the field's structure instead of enumerating bad shapes.
    want_vals = [""] + [k for k, _ in opts]
    got_vals = re.findall(r'<option\s+value="([^"]*)"', field_src)
    n_cls = len(re.findall(r"(?<![\w-])dr-how-heard(?![\w-])", field_src))
    n_sel = len(re.findall(r"(?i)<\s*select\b", field_src))
    n_opt = len(re.findall(r"(?i)<\s*option\b", field_src))
    if n_cls != 1 or n_sel != 1 or n_opt != len(want_vals) or got_vals != want_vals:
        errors.append(
            f"[HOW-DETAIL-SYNC] _HOW_HEARD_FIELD_HTML must render exactly 1 .dr-how-heard, 1 <select>, and one <option> per "
            f"_HOW_HEARD_OPTIONS key plus the empty one; found {n_cls} / {n_sel} / {n_opt} (values {got_vals[:12]}) "
            f"-- a forged select/option can make the :checked reveal match for every answer"
        )
    import hashlib
    sha = hashlib.sha256(field_src.encode("utf-8")).hexdigest()
    if sha != _HOW_HEARD_FIELD_SHA256:
        errors.append(
            f"[HOW-DETAIL-SYNC] rendered _HOW_HEARD_FIELD_HTML sha256 {sha[:16]}... != pinned {_HOW_HEARD_FIELD_SHA256[:16]}... "
            f"-- if the field changed on purpose, review the rendered markup and update _HOW_HEARD_FIELD_SHA256 in preship_gate.py"
        )
    spans = {name: found[name][:2] for name in ("PAGE_CSS", "_HOW_HEARD_FIELD_HTML")}
    lines = py_text.split("\n")
    outside = "\n".join(
        ln for i, ln in enumerate(lines, 1)
        if not any(a <= i <= b for a, b in spans.values())
    )
    hooks = re.findall(r"(?<![\w-])(dr-how-heard[\w-]*|how_heard_detail)(?![\w-])", outside)
    # GATE-94 (2026-11-01): the source-text scan above is blind to an escaped
    # hook (a \x64 / \N{...} / octal escape in the literal); also scan every string constant's
    # EVALUATED value outside the two spans (the GATE-91 lesson).
    for c in ast.walk(found[None]):
        if (isinstance(c, ast.Constant) and isinstance(c.value, str)
                and not any(a <= c.lineno and c.end_lineno <= b for a, b in spans.values())):
            hooks += re.findall(r"(?<![\w-])(dr-how-heard[\w-]*|how_heard_detail)(?![\w-])", c.value)
    if hooks:
        errors.append(
            f"[HOW-DETAIL-SYNC] generate.py references {hooks[0]!r} outside PAGE_CSS and _HOW_HEARD_FIELD_HTML "
            f"({len(hooks)}x) -- a script or inline style could reveal the free-text box where the CSS check can't see it"
        )
    # GATE-90: allowlist the field's tags rather than enumerate bad ones -- a
    # <link rel=stylesheet> slipped past the old script|style denylist.
    field_tags = {t.lower() for t in re.findall(r"<\s*/?\s*([A-Za-z][\w:-]*)", field_src)}
    bad_tags = sorted(field_tags - _HOW_HEARD_FIELD_TAGS)
    if bad_tags:
        errors.append(f"[HOW-DETAIL-SYNC] _HOW_HEARD_FIELD_HTML carries <{bad_tags[0]}> (allowed: {', '.join(sorted(_HOW_HEARD_FIELD_TAGS))}) -- the detail box must be revealed by PAGE_CSS :checked rules only")
    if re.search(r"(?i)\b(?:on[a-z]+|style)\s*=", field_src):
        errors.append("[HOW-DETAIL-SYNC] _HOW_HEARD_FIELD_HTML carries an inline on* handler or style attribute -- the detail box must be revealed by PAGE_CSS :checked rules only")

    css = re.sub(r"/\*.*?\*/", " ", css, flags=re.S)
    sel_re = re.compile(
        r"""\.dr-how-heard\s+option\[\s*value\s*=\s*["']?[^"'\]\s]+["']?\s*\]\s*:checked\s*\)\s*\.dr-how-heard-detail\s*$"""
    )
    # Anchor on each occurrence (a [^{}]* scan over the whole sheet is
    # quadratic): its rule's selector text runs back to the previous brace,
    # its body from the next "{" to the following "}".
    # Same-length copy with quoted strings blanked, so a brace inside a string
    # (`content:"}"`) can't move rule bounds or depth (AuditLab N2).
    pos = re.sub(r""""(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'""", lambda m: " " * len(m.group()), css)
    rules = {}
    for occ in re.finditer(r"\.dr-how-heard-detail(?![\w-])", css):
        p = occ.start()
        open_i, close_i = pos.find("{", p), pos.find("}", p)
        if open_i == -1 or (close_i != -1 and close_i < open_i):
            return [f"[HOW-DETAIL-SYNC] PAGE_CSS mentions .dr-how-heard-detail outside a CSS selector this check can read (offset {p}) -- repair the check or the CSS"]
        start = max(pos.rfind("{", 0, p), pos.rfind("}", 0, p)) + 1
        end = pos.find("}", open_i)
        rules[start] = (css[start:open_i], css[open_i + 1:end])
    hide_sel_re = re.compile(r"^(?:[\w.#-]+\s*[>\s]\s*)*\.dr-how-heard-detail$")
    hide_rules = 0
    for start, (sel_text, body) in rules.items():
        depth = pos.count("{", 0, start) - pos.count("}", 0, start)
        sels = [" ".join(x.split()) for x in sel_text.split(",")]
        sels = [x for x in sels if ".dr-how-heard-detail" in x]
        disp = [d.lower() for d in re.findall(r"(?i)(?<![\w-])display\s*:\s*([^;}\s]+)", body)]
        if not disp:
            continue
        if depth != 0:
            errors.append(
                f"[HOW-DETAIL-SYNC] a CSS rule sets display on .dr-how-heard-detail inside a nested block (@media/@supports, depth {depth}): "
                f"{sels[0][:80]!r} -- it applies only when that block matches, so the box's show/hide is not what this check verified"
            )
            continue
        if all(d == "none" for d in disp):
            if any(hide_sel_re.match(x) for x in sels):
                hide_rules += 1
            continue
        bad = [x for x in sels if not sel_re.search(x)]
        if bad:
            errors.append(
                f"[HOW-DETAIL-SYNC] a CSS rule shows .dr-how-heard-detail (display: {disp[-1]}) through a selector that is not a "
                f":checked how_heard option ({bad[0][:80]!r}) -- the box appears for answers the Worker discards the text of"
            )
    if hide_rules != 1:
        errors.append(
            f"[HOW-DETAIL-SYNC] expected exactly 1 base `.dr-how-heard-detail {{ display: none }}` rule at top level (not inside @media), found {hide_rules} -- "
            "without it the free-text box shows for every how_heard answer"
        )
    div = re.findall(r"<div\b[^>]*class=\"dr-how-heard-detail\"[^>]*>", py_text)
    if len(div) != 1:
        errors.append(f"[HOW-DETAIL-SYNC] expected 1 `<div class=\"dr-how-heard-detail\">` in generate.py, found {len(div)}")
    elif re.search(r"\b(style|hidden)\b", div[0].replace('class="dr-how-heard-detail"', "")):
        errors.append(f"[HOW-DETAIL-SYNC] the detail <div> carries an inline style/hidden attribute that overrides the CSS reveal rules: {div[0][:80]!r}")
    return errors


def _how_heard_detail_maxlen_sync(py_text: str, ts_text: str, store_text: str) -> list[str]:
    """AuditLab GATE-83 (LOW, 2026-10-31): the form's how_heard_detail
    `maxlength` and validation.ts MAX_HOW_HEARD_DETAIL_LEN are hand-kept
    copies. sanitizeFreeText truncates silently, so form > server means the
    visitor's longer answer 200s and is cut with no error anywhere."""
    tags = re.findall(r"""<input\b[^>]*name=["']how_heard_detail["'][^>]*>""", py_text)
    if len(tags) != 1:
        return [f"[HOW-DETAIL-SYNC] expected 1 how_heard_detail <input> in generate.py, found {len(tags)} -- can't verify its maxlength"]
    form_len = re.findall(r"""\bmaxlength\s*=\s*["']?(\d+)""", tags[0])
    srv = re.findall(r"\bMAX_HOW_HEARD_DETAIL_LEN\s*=\s*(\d+)\s*;", ts_text)
    if len(srv) != 1:
        return [f"[HOW-DETAIL-SYNC] validation.ts MAX_HOW_HEARD_DETAIL_LEN found {len(srv)}x (need exactly 1 numeric literal) -- can't verify sync"]
    if len(form_len) != 1:
        return [f"[HOW-DETAIL-SYNC] the how_heard_detail <input> has {len(form_len)} numeric maxlength attribute(s), need 1 -- "
                f"without it the form accepts text the Worker silently truncates at {srv[0]}"]
    if int(form_len[0]) != int(srv[0]):
        return [f"[HOW-DETAIL-SYNC] how_heard_detail maxlength={form_len[0]} in the form but MAX_HOW_HEARD_DETAIL_LEN={srv[0]} in validation.ts -- "
                "the Worker truncates silently, so keep them equal"]
    # GATE-84 M1 (2026-10-31): the constant only binds if it is the length
    # store.ts actually truncates at; a literal there passed while the
    # declaration still read 120.
    calls = re.findall(r"sanitizeFreeText\(\s*input\.howHeardDetail\s*,\s*([^)]*?)\s*\)", store_text)
    if calls != ["MAX_HOW_HEARD_DETAIL_LEN"]:
        return [f"[HOW-DETAIL-SYNC] store.ts must truncate howHeardDetail with exactly one sanitizeFreeText(input.howHeardDetail, MAX_HOW_HEARD_DETAIL_LEN); "
                f"found length arg(s) {calls!r} -- the form's maxlength is checked against a constant the Worker doesn't use"]
    return []


def check_how_heard_options_sync(repo_root: Path) -> list[str]:
    """AuditLab GATE-81 (LOW, 2026-10-31): generate.py's `_HOW_HEARD_OPTIONS`
    (the signup form's <select>) and worker/src/validation.ts's
    `HOW_HEARD_ALLOWLIST` are two hand-kept copies of the same key/label
    pairs -- the same shape as ATTR-SYNC above, but it had no gate. Drift is
    silent by construction: handleSubscribe stores an off-allowlist key as
    NULL with no error, and the operator email then prints "(not answered)"
    for a visitor who did answer. Labels are compared too, because the
    operator email prints the server's label, so a label-only drift
    mislabels the answer. Fails on either direction, on keys and labels."""
    generate_py = repo_root / "generate.py"
    validation_ts = repo_root / "worker" / "src" / "validation.ts"
    if not validation_ts.exists():
        print("  (skipping how-heard-options-sync check -- worker/ tree not present in this checkout)")
        return []
    py_text = generate_py.read_text(encoding="utf-8")
    ts_text = validation_ts.read_text(encoding="utf-8")

    # GATE-81 parser gap (AuditLab 22:31Z): a regex over the py tuple missed
    # single quotes, trailing commas and pairs split across lines -- each a
    # legal spelling that still renders a live <option>. Read the tuple the
    # way Python does instead.
    py_value = _py_module_literal(py_text, "_HOW_HEARD_OPTIONS")
    if isinstance(py_value, str):
        return [f"[HOW-HEARD-SYNC] generate.py's _HOW_HEARD_OPTIONS: {py_value} -- can't verify sync with worker/src/validation.ts"]
    if not isinstance(py_value, tuple) or not all(
        isinstance(e, tuple) and len(e) == 2 and all(isinstance(x, str) for x in e) for e in py_value
    ):
        return ["[HOW-HEARD-SYNC] generate.py's _HOW_HEARD_OPTIONS is not a tuple of (key, label) string pairs -- can't verify sync"]
    py_pairs = [tuple(e) for e in py_value]

    ts_block = re.search(r"HOW_HEARD_ALLOWLIST:\s*Map<string,\s*string>\s*=\s*new Map\(\[(.*?)\]\);", ts_text, re.S)
    if not ts_block:
        return ["[HOW-HEARD-SYNC] worker/src/validation.ts's HOW_HEARD_ALLOWLIST map not found -- can't verify sync with generate.py"]
    ts_pairs, ts_leftover = _ts_string_tuples(ts_block.group(1), 2)
    if ts_leftover:
        return [f"[HOW-HEARD-SYNC] validation.ts's HOW_HEARD_ALLOWLIST has an entry this check can't parse ({ts_leftover[:60]!r}) -- repair the check or the entry"]

    if not py_pairs or not ts_pairs:
        return ["[HOW-HEARD-SYNC] parsed an EMPTY option list from one or both sides -- this check is measuring nothing and must be repaired."]

    errors = []
    for side, pairs in (("generate.py", py_pairs), ("validation.ts", ts_pairs)):
        keys = [k for k, _ in pairs]
        dups = sorted({k for k in keys if keys.count(k) > 1})
        if dups:
            errors.append(f"[HOW-HEARD-SYNC] {side} lists how_heard key(s) more than once: {', '.join(dups)}")
    py_map, ts_map = dict(py_pairs), dict(ts_pairs)
    only_py = sorted(set(py_map) - set(ts_map))
    only_ts = sorted(set(ts_map) - set(py_map))
    if only_py:
        errors.append(
            f"[HOW-HEARD-SYNC] the signup form offers how_heard key(s) the Worker drops to NULL: {', '.join(only_py)} "
            "-- those visitors' answers are lost and the operator email says \"(not answered)\""
        )
    if only_ts:
        errors.append(
            f"[HOW-HEARD-SYNC] validation.ts's HOW_HEARD_ALLOWLIST has key(s) the form never offers: "
            f"{', '.join(only_ts)} -- dead server-side entries, drifted"
        )
    for k in sorted(set(py_map) & set(ts_map)):
        if py_map[k] != ts_map[k]:
            errors.append(
                f"[HOW-HEARD-SYNC] label drift for how_heard key {k!r}: form shows {py_map[k]!r}, "
                f"operator email prints {ts_map[k]!r}"
            )
    return errors


# AuditLab CPE-5 (LOW, 2026-08-21, orchestrator-approved): six dr* helpers
# are authored twice in generate.py, one copy per bundle (the pages have no
# shared module system to import from) -- but "authored twice" splits into
# two different classes, and only one belongs in a text-equality gate:
#   - SAME-CODE duplicates (this dict): the two copies are meant to be the
#     same logic, byte-identical modulo indentation/comments/Python
#     f-string brace-escaping. A divergence here is the CPE-4 precondition
#     (one calculation, two implementations, nothing keeping them in sync)
#     and a text-equality gate is the right, cheap guard.
#   - INDEPENDENT implementations (drCpeBarHtml, drDaysUntil) are NOT in
#     this dict -- their two copies are legitimately different (different
#     signatures, or a different date-diffing strategy with the same
#     whole-day result) and a text-equality gate would false-fail on
#     correct code. Those get a same-tick comment naming the sibling
#     instead, not a gate -- see the comments at each of their own
#     definitions. drTriggerCsvDownload was originally classified this way
#     too (BOM literal vs its unicode-escape form) but AuditLab's residual
#     note (2026-08-21) found the literal was the sole outlier of
#     generate.py's three BOM sites, not a second convention -- normalized
#     to the escape form and moved into this dict instead.
# Do not add a name here without first reading BOTH bodies and confirming
# they're meant to be identical -- same-name does not mean same-code
# (drCpeBarHtml has 3 params in one copy, 4 in the other).
CPE_CYCLE_WINDOW_SYNC_FUNCTIONS = {
    "drCpeCycleWindow": "/my/'s drCpeProgressFor() and the firm dashboard's drCpeProgressForSubscriber() (CPE-4)",
    "drUpdateFields": "the homepage signup form and the firm dashboard's own copy",
    "drCsvField": "the firm dashboard's CSV export and /firm-mobility/'s own roster export",
    "drTriggerCsvDownload": "the firm dashboard's CSV export and /firm-mobility/'s own roster export",
}


def check_cpe_cycle_window_sync(repo_root: Path) -> list[str]:
    """AuditLab CPE-4 decay-gate advisory (2026-08-21, orchestrator-approved),
    widened for CPE-5 (2026-08-21, orchestrator-approved) to cover every
    function in CPE_CYCLE_WINDOW_SYNC_FUNCTIONS above, not just
    drCpeCycleWindow(). The CPE-4 fix ported (not shared) the cycle-window
    scoping logic from the firm dashboard's drCpeProgressForSubscriber()
    into /my/'s own separate drCpeProgressFor() -- the pragmatic call,
    since the two pages are entirely separate generated scripts with no
    common module to import from. AuditLab verified the port was
    byte-identical the day it shipped, but flagged that two verbatim
    copies of a compliance calculation is exactly the precondition that
    produced CPE-4 in the first place: one number, two implementations,
    nothing making them agree if either is edited without the other. Same
    hand-maintained-copy decay shape as check_sms_consent_version_sync()
    above. CPE-5 found five more same-name duplicate pairs elsewhere in
    generate.py and asked that each be individually classified before
    touching this gate -- drUpdateFields and drCsvField are genuinely the
    same code (comments differ, logic doesn't) and belong here;
    drCpeBarHtml and drDaysUntil are genuinely different implementations
    and do NOT (a text-equality gate would false-fail on correct code).
    drTriggerCsvDownload was provisionally classified independent too
    (BOM literal vs escape) but AuditLab's residual note found the literal
    was the sole outlier of generate.py's three BOM sites, not a second
    convention -- normalized to the escape form and added here instead --
    see CPE_CYCLE_WINDOW_SYNC_FUNCTIONS's own comment."""
    generate_py = repo_root / "generate.py"
    if not generate_py.exists():
        return ["[CPE-CYCLE-WINDOW] generate.py not found -- can't verify sync"]
    src = generate_py.read_text(encoding="utf-8")

    errors = []
    for name, sync_description in CPE_CYCLE_WINDOW_SYNC_FUNCTIONS.items():
        matches = list(re.finditer(rf"function {re.escape(name)}\([^)]*\)\s*\{{\{{?", src))
        if len(matches) != 2:
            errors.append(
                f"[CPE-CYCLE-WINDOW] expected exactly 2 copies of {name}() in generate.py "
                f"({sync_description}), found {len(matches)} -- either a copy was removed (fold the "
                "callers back onto a single shared definition, one is enough) or a third was added "
                "(this gate needs updating to cover it too)."
            )
            continue

        bodies = []
        ok = True
        for m in matches:
            # Inline bracket match, not shared with the consent-gate check's
            # _bracket_match() below -- this one only ever runs a handful of
            # times per gate invocation and keeping it self-contained avoids
            # a forward reference to a helper defined 1000+ lines later.
            depth = 0
            end = None
            for i in range(m.end() - 1, len(src)):
                if src[i] == "{":
                    depth += 1
                elif src[i] == "}":
                    depth -= 1
                    if depth == 0:
                        end = i
                        break
            if end is None:
                errors.append(f"[CPE-CYCLE-WINDOW] a {name}() definition has unbalanced braces -- can't verify sync")
                ok = False
                break
            body = src[m.end() - 1 : end + 1]
            # Undo Python f-string double-brace escaping first (harmless
            # no-op on a plain, non-f-string copy) -- generate.py's homepage
            # bundle is an f-string, so its `{`/`}` are doubled in the
            # SOURCE without changing what JS actually ships; comparing the
            # raw doubled form against a plain copy would always mismatch
            # on formatting that isn't a real divergence.
            body = body.replace("{{", "{").replace("}}", "}")
            # Strip comments (CSRF-3's own lesson: a substring/equality test
            # over raw source is defeated by prose that differs even when
            # the code doesn't -- one copy here typically carries the fuller
            # explanatory comment, the other doesn't) before normalizing
            # whitespace, which absorbs the different nesting depths each
            # bundle's own IIFE/module scope puts these functions at.
            body = re.sub(r"/\*.*?\*/", " ", body, flags=re.S)
            body = re.sub(r"//[^\n]*", " ", body)
            bodies.append(re.sub(r"\s+", " ", body).strip())
        if not ok:
            continue

        if bodies[0] != bodies[1]:
            errors.append(
                f"[CPE-CYCLE-WINDOW] the two {name}() copies in generate.py ({sync_description}) have "
                "diverged -- this is the exact precondition that produced CPE-4 (one calculation, two "
                "implementations, nothing keeping them in sync). Keep them logically identical (comments "
                "and indentation may differ), or fold them into one shared definition."
            )
    return errors


def check_signin_ttl_copy_sync(repo_root: Path) -> list[str]:
    """AuditLab UX-9 (LOW, 2026-08-21, orchestrator-approved): "expires in 15
    minutes" was hand-restated in 12 places in emails.ts, 2 in index.ts, and
    1 in generate.py's /signin/ pre-submit copy, with none of them tied to
    either of the two real TTL constants (SUBSCRIBER_LOGIN_TOKEN_TTL_MINUTES
    firm-vs-subscriber pair) -- a change to just one constant would produce
    PARTIAL drift, since the identical-looking sentences would silently
    split into some-true/some-false rather than all going stale together.
    The 14 worker-side copies now derive directly (same house standard as
    index.ts's SMS verification message). generate.py's copy can't easily
    cross the Python/TypeScript boundary to derive directly, so this is the
    CPE-4 shape instead: assert the number in EVERY such sentence in the
    file still matches SUBSCRIBER_LOGIN_TOKEN_TTL_MINUTES (every one found
    by inspection describes a subscriber-facing sign-in link, not the
    firm-side LOGIN_TOKEN_TTL_MINUTES). AuditLab GATE-31 (2026-09-26):
    originally checked only the first match (in practice, only /signin/'s
    copy) -- a second, identically-worded sentence on the firm dashboard's
    CPE panel went stale at the same time /signin/'s did, and a
    single-match gate called that clean. Now checks every match."""
    store_ts = repo_root / "worker" / "src" / "store.ts"
    generate_py = repo_root / "generate.py"
    if not store_ts.exists() or not generate_py.exists():
        return ["[SIGNIN-TTL] worker/src/store.ts or generate.py not found -- can't verify the "
                "/signin/ TTL copy stays in sync."]

    ts_text = store_ts.read_text(encoding="utf-8")
    # The constant is a literal arithmetic expression ("24 * 60"), not a
    # bare number -- caught 2026-09-26 when this regex silently captured
    # just the "24" and compared it against generate.py's minutes, which
    # would have flagged every correctly-synced value as drifted. Capture
    # up to the statement terminator and evaluate it as int arithmetic only
    # (digits/whitespace/+/* -- rejects anything else rather than eval'ing
    # arbitrary source text).
    ts_match = re.search(r"SUBSCRIBER_LOGIN_TOKEN_TTL_MINUTES\s*=\s*([0-9\s*+]+);", ts_text)
    if not ts_match or not re.fullmatch(r"[0-9\s*+]+", ts_match.group(1)):
        return ["[SIGNIN-TTL] worker/src/store.ts's SUBSCRIBER_LOGIN_TOKEN_TTL_MINUTES constant not "
                "found -- can't verify sync with generate.py's /signin/ copy."]
    ts_minutes = str(eval(ts_match.group(1), {"__builtins__": {}}))

    py_text = generate_py.read_text(encoding="utf-8")
    # AuditLab GATE-31 (2026-09-26): this used to be re.search (first match
    # only), scoped to the /signin/ page. A second, identically-shaped
    # subscriber-link-TTL sentence on the firm dashboard's CPE panel went
    # stale right alongside /signin/'s and this gate, checking only one
    # occurrence, called that clean. finditer + checking every match closes
    # that -- every hand-written "expire(s) in N minutes/hours" sentence in
    # generate.py describes a subscriber-facing sign-in link (the only
    # TTL prose in this file today; verified by inspection, not assumed --
    # see the function docstring), so each is checked against the same
    # constant. The sentence line-wraps in the Python source (a plain
    # "15 minutes" grep misses it) -- \s+ between the number and the unit
    # tolerates that. Accepts either unit (same house standard as store.ts's
    # formatTokenTtl()): a whole-hour TTL renders as "N hours" in user-facing
    # copy rather than a raw minute count nobody wants to read.
    py_matches = list(re.finditer(r"expire[sd]? in\s+(\d+)\s+(minutes?|hours?)", py_text))
    if not py_matches:
        return ["[SIGNIN-TTL] generate.py has no 'expire(s) in N minutes/hours' TTL sentence -- "
                "can't verify sync with worker/src/store.ts."]

    errors = []
    for m in py_matches:
        py_number, py_unit = m.group(1), m.group(2)
        py_minutes = str(int(py_number) * 60) if py_unit.startswith("hour") else py_number
        if py_minutes != ts_minutes:
            line_no = py_text.count("\n", 0, m.start()) + 1
            errors.append(
                f"[SIGNIN-TTL] worker/src/store.ts's SUBSCRIBER_LOGIN_TOKEN_TTL_MINUTES ({ts_minutes}) "
                f"and generate.py:{line_no}'s copy ({py_number} {py_unit} = {py_minutes} minutes) have "
                "drifted -- bump both together, at the same time the actual token TTL changes."
            )
    return errors


def check_rate_limit_defined_only_in_validation_ts(repo_root: Path) -> list[str]:
    """SecurityLab/AuditLab RL-9 retention-drift gate, half 2 of 2 (2026-09-26).
    RATE_LIMIT_HITS_RETENTION_SECONDS (store.ts) must exceed every real
    RateLimit.windowSeconds, and that half is enforced by a vitest test
    (rl9-rate-limit-hits-purge.spec.ts) that imports worker/src/validation.ts
    and evaluates the real runtime values -- it sees a COMPUTED window
    (e.g. `7 * 86_400`) a source-text scan never could. But that same
    import-based test structurally cannot see a RateLimit defined in some
    OTHER file (AuditLab's "scope-inheritance trap": the gate's scope is a
    coincidence of where these 75 definitions happen to live today, not a
    constructed guarantee) -- vitest-pool-workers' sandbox has no real
    filesystem access for a repo-wide source-text scan (confirmed by
    trying it there), so this half lives here instead, as an ordinary
    Python process with normal file access."""
    validation_ts = repo_root / "worker" / "src" / "validation.ts"
    worker_src = repo_root / "worker" / "src"
    if not validation_ts.exists() or not worker_src.exists():
        return ["[RL9-SCOPE] worker/src/validation.ts not found -- can't verify no RateLimit is "
                "defined elsewhere."]

    pattern = re.compile(r":\s*RateLimit\s*=")
    errors = []
    for ts_file in sorted(worker_src.rglob("*.ts")):
        if ts_file == validation_ts:
            continue
        text = ts_file.read_text(encoding="utf-8")
        for m in pattern.finditer(text):
            line_no = text.count("\n", 0, m.start()) + 1
            errors.append(
                f"[RL9-SCOPE] {ts_file.relative_to(repo_root)}:{line_no} defines a RateLimit outside "
                "worker/src/validation.ts -- the retention-drift test in "
                "rl9-rate-limit-hits-purge.spec.ts only ever checks validation.ts's own exports, so "
                "this one's windowSeconds is invisible to it. Move the definition into validation.ts, "
                "or widen that test to import this file too."
            )
    return errors


def check_reminder_threshold_authorities_sync(repo_root: Path) -> list[str]:
    """AuditLab COPY-8 (MEDIUM, 2026-08-21, orchestrator-approved) subordinate
    note: the fixed 6-tier reminder schedule (60/30/14/7/3/1 days) is
    independently declared in FIVE places -- scheduler.ts's
    ESCALATION_THRESHOLDS_DAYS (the actual send default), validation.ts's
    ALLOWED_REMINDER_THRESHOLDS (the only values a firm may pick), emails.ts's
    URGENCY_LEAD keys (one copy line per tier) and its
    DEFAULT_REMINDER_THRESHOLDS_DESC (COPY-8's own fix), plus prose in
    generate.py's marketing copy (56 rendered pages + homepage, all templated
    from one _REMIND_LIST_HTML string). All five agree today; nothing ties
    them. Same CPE-4/UX-9 shape as the other decay gates in this file --
    cheap set-equality check, not a live defect. Filed as an observation
    attached to COPY-8, orchestrator approved it as lower-priority, land-
    whenever-convenient. This checks SET equality of values only (order is
    presentation, not substance -- scheduler.ts declares ascending,
    validation.ts/emails.ts/generate.py's prose all read descending)."""
    scheduler_ts = repo_root / "worker" / "src" / "scheduler.ts"
    validation_ts = repo_root / "worker" / "src" / "validation.ts"
    emails_ts = repo_root / "worker" / "src" / "emails.ts"
    generate_py = repo_root / "generate.py"
    missing = [
        p for p in (scheduler_ts, validation_ts, emails_ts, generate_py) if not p.exists()
    ]
    if missing:
        return [
            f"[REMINDER-THRESHOLDS] {', '.join(str(p.relative_to(repo_root)) for p in missing)} "
            "not found -- can't verify the 6-tier reminder schedule stays in sync across its 5 "
            "independent declarations."
        ]

    def parse_int_list(text: str) -> set[int] | None:
        nums = re.findall(r"\d+", text)
        return {int(n) for n in nums} if nums else None

    sources: dict[str, set[int] | None] = {}

    scheduler_text = scheduler_ts.read_text(encoding="utf-8")
    m = re.search(r"ESCALATION_THRESHOLDS_DAYS\s*=\s*\[([^\]]+)\]", scheduler_text)
    sources["scheduler.ts's ESCALATION_THRESHOLDS_DAYS"] = parse_int_list(m.group(1)) if m else None

    validation_text = validation_ts.read_text(encoding="utf-8")
    m = re.search(r"ALLOWED_REMINDER_THRESHOLDS\s*=\s*new Set\(\[([^\]]+)\]\)", validation_text)
    sources["validation.ts's ALLOWED_REMINDER_THRESHOLDS"] = parse_int_list(m.group(1)) if m else None

    emails_text = emails_ts.read_text(encoding="utf-8")
    m = re.search(r"URGENCY_LEAD:\s*Record<number,\s*string>\s*=\s*\{([\s\S]*?)\n\};", emails_text)
    if m:
        # Only the KEYS (the day-count before each colon), not the lead
        # sentences on the right -- those are prose, not numbers this gate
        # cares about.
        keys = re.findall(r"^\s*(\d+):", m.group(1), flags=re.MULTILINE)
        sources["emails.ts's URGENCY_LEAD keys"] = {int(k) for k in keys} if keys else None
    else:
        sources["emails.ts's URGENCY_LEAD keys"] = None

    m = re.search(r"DEFAULT_REMINDER_THRESHOLDS_DESC\s*=\s*\[([^\]]+)\]", emails_text)
    sources["emails.ts's DEFAULT_REMINDER_THRESHOLDS_DESC"] = parse_int_list(m.group(1)) if m else None

    generate_text = generate_py.read_text(encoding="utf-8")
    m = re.search(r"Reminders at ([\d, and]+?) day before", generate_text)
    sources["generate.py's _REMIND_LIST_HTML marketing copy"] = parse_int_list(m.group(1)) if m else None

    missing_sources = [name for name, values in sources.items() if values is None]
    if missing_sources:
        return [
            f"[REMINDER-THRESHOLDS] could not locate {name} -- can't verify sync (moved, renamed, or "
            "reworded away from the pattern this gate expects)."
            for name in missing_sources
        ]

    canonical_name, canonical_values = next(iter(sources.items()))
    errors = []
    for name, values in sources.items():
        if values != canonical_values:
            errors.append(
                f"[REMINDER-THRESHOLDS] {name} reads {sorted(values)} but {canonical_name} reads "
                f"{sorted(canonical_values)} -- the 6-tier reminder schedule has drifted across its "
                "independent declarations. Update every source to agree, or a customer will be told "
                "a schedule that doesn't match what actually sends."
            )
    return errors


def check_document_size_limit_sync(repo_root: Path) -> list[str]:
    """AuditLab COPY-9 (LOW, 2026-08-21, orchestrator-approved): UX-10's new
    client-side 2MB file-size checks in generate.py inverted their own drift
    failure mode -- before UX-10, a stale "up to 2MB" sentence just misled a
    reader; now the SAME hardcoded number rejecting an upload before it
    starts means a raised DOCUMENT_MAX_FILE_BYTES would leave the client
    hard-blocking files the server would accept, telling the customer a
    limit that is simply false. One authority (store.ts's
    DOCUMENT_MAX_FILE_BYTES), restated in generate.py: three numeric
    `.size > N * 1024 * 1024` checks (drSubmitDocumentUpload,
    drSubmitCpeEntry's certificate step, and roadmap #96/#157/#115's
    drAutoFillCpeFromCertificate -- a separate upload path, same client-
    side guard before it starts) and five "up to NMB" prose sentences
    beside the three file inputs plus drAutoFillCpeFromCertificate's own
    oversized-file error message. Same CPE-4/UX-9 shape as this file's
    other decay gates -- assert every restatement still equals the real
    constant, converted to MB."""
    store_ts = repo_root / "worker" / "src" / "store.ts"
    generate_py = repo_root / "generate.py"
    if not store_ts.exists() or not generate_py.exists():
        return ["[DOC-SIZE-LIMIT] worker/src/store.ts or generate.py not found -- can't verify the "
                "2MB file-size checks stay in sync."]

    ts_text = store_ts.read_text(encoding="utf-8")
    ts_match = re.search(r"DOCUMENT_MAX_FILE_BYTES\s*=\s*(\d+)\s*\*\s*1024\s*\*\s*1024", ts_text)
    if not ts_match:
        return ["[DOC-SIZE-LIMIT] worker/src/store.ts's DOCUMENT_MAX_FILE_BYTES constant not found "
                "in its expected `N * 1024 * 1024` form -- can't verify sync with generate.py."]
    ts_mb = int(ts_match.group(1))

    py_text = generate_py.read_text(encoding="utf-8")
    errors = []

    numeric_matches = re.findall(r"\.size\s*>\s*(\d+)\s*\*\s*1024\s*\*\s*1024", py_text)
    if len(numeric_matches) != 3:
        errors.append(
            f"[DOC-SIZE-LIMIT] expected exactly 3 client-side `.size > N * 1024 * 1024` checks in "
            f"generate.py (drSubmitDocumentUpload's, drSubmitCpeEntry's certificate step, and "
            f"drAutoFillCpeFromCertificate's), found {len(numeric_matches)} -- either one was removed "
            "(this gate needs narrowing) or a new file input gained its own size check (this gate "
            "needs widening to cover it)."
        )
    else:
        for mb in numeric_matches:
            if int(mb) != ts_mb:
                errors.append(
                    f"[DOC-SIZE-LIMIT] a client-side check in generate.py compares against {mb}MB but "
                    f"store.ts's DOCUMENT_MAX_FILE_BYTES is {ts_mb}MB -- the client would reject (or "
                    "accept) a file the server disagrees with. Update both together."
                )

    prose_matches = re.findall(r"up to (\d+)MB", py_text)
    if len(prose_matches) != 5:
        errors.append(
            f"[DOC-SIZE-LIMIT] expected exactly 5 'up to NMB' prose sentences in generate.py (beside "
            f"#dr-documents-file, #dr-cpe-certificate, their two modal hints, and "
            f"drAutoFillCpeFromCertificate's oversized-file error message), found {len(prose_matches)} "
            "-- either one was reworded away from this pattern (this gate needs updating) or a new "
            "disclosure was added (this gate needs widening)."
        )
    else:
        for mb in prose_matches:
            if int(mb) != ts_mb:
                errors.append(
                    f"[DOC-SIZE-LIMIT] a disclosed 'up to {mb}MB' sentence in generate.py doesn't match "
                    f"store.ts's DOCUMENT_MAX_FILE_BYTES ({ts_mb}MB) -- bump both together, at the same "
                    "time the actual limit changes."
                )

    return errors


def check_field_computed_states_sync(repo_root: Path) -> list[str]:
    """AuditLab SYNC-1 (MEDIUM, 2026-08-09): worker/src/deadline.ts's
    FIELD_COMPUTED_STATES and generate.py's _WORKER_FIELD_COMPUTED_STATES
    are the same set of states hand-duplicated across two languages -- and
    unlike TERMS_LAST_CHANGED/TERMS_VERSION above (which at least admit
    they're two copies), both comments here claimed the sets "can never
    drift out of sync", which was false: nothing enforced it. A drift
    breaks signup in BOTH directions for the affected state (the page
    renders one set of fields, the worker expects the other -- see
    generate.py's own docstring on _WORKER_FIELD_COMPUTED_STATES for the
    exact 400 each direction produces), and hits both public signup and
    the dashboard staff-add form. Same "parse both literals, diff them"
    shape as check_terms_version_sync() above -- this is the 5th instance
    of this hand-maintained-duplicate-list class in the codebase (after
    CRAWL-1/2, RETAIN-1, DEMO-4/5, SEC-1/2), and the first one that was
    actively documented as impossible, which is exactly why it survived a
    hand review."""
    generate_py = repo_root / "generate.py"
    deadline_ts = repo_root / "worker" / "src" / "deadline.ts"
    if not deadline_ts.exists():
        print("  (skipping field-computed-states-sync check -- worker/ tree not present in this checkout)")
        return []
    py_text = generate_py.read_text(encoding="utf-8")
    ts_text = deadline_ts.read_text(encoding="utf-8")

    py_match = re.search(r"_WORKER_FIELD_COMPUTED_STATES\s*=\s*\{([^}]*)\}", py_text)
    if not py_match:
        return ["[SYNC] generate.py's _WORKER_FIELD_COMPUTED_STATES literal not found -- can't verify sync with worker/src"]
    py_states = set(re.findall(r'"([a-z][a-z-]*)"', py_match.group(1)))

    ts_match = re.search(r"FIELD_COMPUTED_STATES\s*=\s*new Set\(\[([^\]]*)\]\)", ts_text)
    if not ts_match:
        return ["[SYNC] worker/src/deadline.ts's FIELD_COMPUTED_STATES literal not found -- can't verify sync with generate.py"]
    ts_states = set(re.findall(r'"([a-z][a-z-]*)"', ts_match.group(1)))

    if py_states != ts_states:
        only_py = sorted(py_states - ts_states)
        only_ts = sorted(ts_states - py_states)
        detail = []
        if only_py:
            detail.append(f"only in generate.py's _WORKER_FIELD_COMPUTED_STATES: {only_py}")
        if only_ts:
            detail.append(f"only in deadline.ts's FIELD_COMPUTED_STATES: {only_ts}")
        return [
            "[SYNC] generate.py's _WORKER_FIELD_COMPUTED_STATES and worker/src/deadline.ts's "
            "FIELD_COMPUTED_STATES have drifted (" + "; ".join(detail) + ") -- a state on only one "
            "side breaks signup, since the page and the worker disagree on which fields to show/"
            "require. Update both together."
        ]
    return []


def check_json_copies_identical(repo_root: Path) -> list[str]:
    # Roadmap #9/#319 (2026-08-08): reg_change_events.json added as a SECOND
    # data/ -> worker/src/ hand-synced pair, same "two copies, byte-identical"
    # convention cpa_deadlines.json already established -- same decay risk,
    # same guard, just a second file name.
    pairs = [
        (repo_root / "data" / "cpa_deadlines.json", repo_root / "worker" / "src" / "cpa_deadlines.json"),
        (repo_root / "data" / "reg_change_events.json", repo_root / "worker" / "src" / "reg_change_events.json"),
        # 2026-08-27: added for the /api/assistant/* read-only endpoints --
        # same "two copies, byte-identical" convention, same decay risk.
        (repo_root / "data" / "cpe_hours.json", repo_root / "worker" / "src" / "cpe_hours.json"),
        (repo_root / "data" / "reinstatement.json", repo_root / "worker" / "src" / "reinstatement.json"),
        (repo_root / "data" / "renewal_fees.json", repo_root / "worker" / "src" / "renewal_fees.json"),
        # SRC-269 LOW-1 (AuditLab, 2026-11-18): the bill-effective-date check
        # collapses copies by basename on the premise this guard keeps them
        # equal; ptin_federal.json was the 6th same-basename pair, unguarded.
        (repo_root / "data" / "ptin_federal.json", repo_root / "worker" / "src" / "ptin_federal.json"),
    ]
    errors = []
    for a, b in pairs:
        if not b.exists():
            # Scratch/partial checkouts (e.g. a data-only copy for render verification)
            # won't have the worker tree -- this check only makes sense against a full
            # repo checkout, so skip it rather than false-failing.
            print(f"  (skipping byte-identical check -- {b} not present in this checkout)")
            continue
        if a.read_bytes() != b.read_bytes():
            errors.append(f"[C] {a} and {b} are NOT byte-identical")
    return errors


def check_citation_manifest_coverage(repo_root: Path) -> list[str]:
    """AuditLab RC-29 (LOW-MED, 2026-09-23, ruled together with CITE-76):
    citation_urls_for_difflab_manifest.json (DiffLab's capture target list)
    had no gate ensuring it actually covers every dataset citation_url/
    secondary_url. RC-27 (Michigan's citation repoint going unmonitored for
    a full commit) went unnoticed until AuditLab caught it by hand --
    exactly the class of silent miss this check exists to catch going
    forward.

    NOT a naive string-equality superset check. AuditLab wrote one, ran it
    against HEAD, and found it flags 4 non-defects: NMI's citation_url
    (cnmilaw.gov) and the manifest's monitor URL (cnmilaw.org) are a host
    alias that resolves to the byte-identical PDF, and Wyoming's 3 Drive
    citations were deliberately repointed (CITE-75) from the manifest's raw-
    PDF download form to a reader-facing viewer form -- syncing the manifest
    to match would swap monitoring the RULE'S BYTES for monitoring GOOGLE'S
    JS VIEWER SHELL, a real downgrade. A gate that would have forced either
    "fix" is worse than no gate.

    Coverage rule per in-scope URL:
      1. PASS if the exact string is in that jurisdiction's own manifest
         entry (monitor_urls).
      2. PASS if a monitor_url_overrides entry maps this exact dataset URL
         to a manifest URL that IS present in that jurisdiction's entry --
         a documented, deliberate divergence, not a silent one. Each
         override carries its own `reason` and `verified` field; it is a
         live claim to be re-confirmed if the underlying pages change
         shape, not a standing exemption.
      3. Otherwise: FAIL. Either a real regression (RC-27's shape -- fix by
         regenerating the manifest in the same commit as the citation
         change) or a legitimate new divergence that needs its own override
         entry with a stated reason, never a silent pass either way.

    An override whose own `monitor_url` is NOT actually in the manifest is
    ALSO a failure (override drift) -- the override claims coverage that
    doesn't exist.

    Content-hash monitoring of what these citations currently resolve to
    (CITE-76, ruled together with this) is a separate mechanism -- DiffLab's
    own capture-side concern, coordinated directly, not built here. This
    check only answers "is DiffLab's capture list watching the right
    documents," not "did any of them change."

    RC-32 (LOW, 2026-09-23, SecurityLab, confirmed by AuditLab): the
    original `if not manifest_path.exists(): return []` was a truly silent
    skip, same GATE-19 shape 9 other checks in this file already learned
    the hard way -- delete or rename the manifest and RC-27's whole
    regression class goes back to unguarded with zero gate output. My own
    RC-29 review read that skip and never mutation-tested it; SecurityLab
    did. Fixed with the same discriminator those 9 siblings use: the 4 base
    datasets should ALWAYS exist by the time this runs (main() itself
    FATALs before this point if they don't) -- if any of them is present
    and the manifest is not, that is the repo-problem case and fails loud;
    only skip silently in a genuine scratch/partial checkout where the
    datasets are absent too.
    """
    manifest_path = repo_root / "citation_urls_for_difflab_manifest.json"
    dataset_paths = [
        repo_root / "data" / name
        for name in ("cpa_deadlines.json", "cpe_hours.json", "reinstatement.json", "renewal_fees.json")
    ]
    if not manifest_path.exists():
        if any(p.exists() for p in dataset_paths):
            return [
                f"[GATE-19] {manifest_path} not found, but dataset file(s) are present -- this file "
                f"should always exist alongside the datasets it covers; check_citation_manifest_coverage() "
                f"is measuring nothing without it (RC-32)"
            ]
        # Genuine scratch/partial checkout (no datasets either) -- same
        # skip convention as check_json_copies_identical above.
        return []
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    monitor_by_state: dict[str, set[str]] = {
        s["state_slug"]: set(s.get("monitor_urls", [])) for s in manifest.get("states", [])
    }
    override_by_key: dict[tuple[str, str], str] = {
        (o["state_slug"], o["dataset_url"]): o["monitor_url"] for o in manifest.get("monitor_url_overrides", [])
    }

    errors: list[str] = []

    def check_url(state_slug: str, url: object, source: str) -> None:
        if not isinstance(url, str) or not url.startswith(("http://", "https://")):
            return
        monitored = monitor_by_state.get(state_slug, set())
        if url in monitored:
            return
        override_target = override_by_key.get((state_slug, url))
        if override_target is not None:
            if override_target in monitored:
                return
            errors.append(
                f"[MANIFEST][{state_slug}] monitor_url_overrides claims {url!r} is covered by "
                f"{override_target!r}, but that URL is NOT actually in the manifest's monitor_urls for "
                f"{state_slug} -- override drift, not real coverage. ({source})"
            )
            return
        errors.append(
            f"[MANIFEST][{state_slug}] {source} citation {url!r} is not in "
            f"citation_urls_for_difflab_manifest.json for {state_slug}, and no monitor_url_overrides "
            f"entry covers it -- DiffLab's capture never sees changes to this document. Regenerate the "
            f"manifest in the same commit as the citation change (RC-20/RC-27's precedent), or, if this "
            f"is a deliberate divergence, add a monitor_url_overrides entry with a stated reason instead "
            f"of syncing the string."
        )

    for filename in ("cpa_deadlines.json", "cpe_hours.json", "reinstatement.json", "renewal_fees.json"):
        path = repo_root / "data" / filename
        if not path.exists():
            continue
        data = json.loads(path.read_text(encoding="utf-8"))
        for r in data.get("records", []):
            check_url(r.get("state_slug", ""), r.get("citation_url"), filename)

    events_path = repo_root / "data" / "reg_change_events.json"
    if events_path.exists():
        events = json.loads(events_path.read_text(encoding="utf-8"))
        for e in events.get("events", []):
            if e.get("kind") != "source_conflict":
                continue
            slug = e.get("jurisdiction_slug", "")
            check_url(slug, e.get("citation_url"), "reg_change_events.json source_conflict citation_url")
            check_url(slug, e.get("secondary_url"), "reg_change_events.json source_conflict secondary_url")
            # SRC-231: the conflict card now renders these too, so they need monitoring like the other two.
            for src in e.get("additional_sources") or []:
                if isinstance(src, dict):
                    check_url(slug, src.get("url"), "reg_change_events.json source_conflict additional_sources")

    return errors


SITE_BASE_URL_RE = re.compile(r'<loc>(https?://[^<]+)</loc>')


def check_sms_cron_hour_matches_wrangler(repo_root: Path) -> list[str]:
    """AuditLab SYNC-2 (2026-08-09, fixed 2026-08-13): worker/src/sms.ts's
    SMS_UNAVAILABLE_STATE_SLUGS used to be a hand-maintained literal that
    happened to be correct at the current "0 18 * * *" cron by only a
    two-hour margin on each side (AuditLab quantified the drift: a 2-hour
    earlier cron under-reports, silently letting Alaska/Hawaii subscribers
    opt into a channel that will never fire for them -- the exact harm
    SMS-1 exists to prevent). Fixed by computing the set from a named
    CRON_HOUR_UTC constant instead, but that constant is now its OWN
    hand-maintained duplicate of the real schedule in wrangler.toml/
    wrangler.preview.toml -- same class this function's siblings
    (check_terms_version_sync, check_field_computed_states_sync) already
    guard against. Asserts all three agree: CRON_HOUR_UTC, wrangler.toml's
    cron, and wrangler.preview.toml's cron."""
    sms_ts = repo_root / "worker" / "src" / "sms.ts"
    wrangler_toml = repo_root / "worker" / "wrangler.toml"
    wrangler_preview_toml = repo_root / "worker" / "wrangler.preview.toml"
    if not sms_ts.exists():
        print("  (skipping sms-cron-hour-sync check -- worker/ tree not present in this checkout)")
        return []

    ts_match = re.search(r"CRON_HOUR_UTC\s*=\s*(\d+)", sms_ts.read_text(encoding="utf-8"))
    if not ts_match:
        return ["[SYNC] worker/src/sms.ts's CRON_HOUR_UTC constant not found -- can't verify sync with the real cron schedule"]
    ts_hour = int(ts_match.group(1))

    errors = []
    for wrangler_path in (wrangler_toml, wrangler_preview_toml):
        if not wrangler_path.exists():
            errors.append(f"[SYNC] {wrangler_path.relative_to(repo_root)} not found -- can't verify sms.ts's CRON_HOUR_UTC against it")
            continue
        cron_match = re.search(r'crons\s*=\s*\[\s*"(\d+)\s+(\d+)\s+\*\s+\*\s+\*"\s*\]', wrangler_path.read_text(encoding="utf-8"))
        if not cron_match:
            errors.append(f"[SYNC] {wrangler_path.relative_to(repo_root)}'s daily cron expression not found in the expected 'M H * * *' shape")
            continue
        wrangler_hour = int(cron_match.group(2))
        if wrangler_hour != ts_hour:
            errors.append(
                f"[SYNC] worker/src/sms.ts's CRON_HOUR_UTC ({ts_hour}) does not match "
                f"{wrangler_path.relative_to(repo_root)}'s cron hour ({wrangler_hour}) -- "
                f"SMS_UNAVAILABLE_STATE_SLUGS would be computed against the WRONG cron time, "
                f"silently reintroducing the under-report risk SYNC-2 fixed. Update CRON_HOUR_UTC "
                f"to match the real schedule (or fix the schedule, if that's what changed)."
            )
    return errors


def check_monthly_billing_flag_consistency(repo_root: Path) -> list[str]:
    """BILL-27 (AuditLab, LOW, latent, 2026-10-03): "the monthly billing
    flag" is actually THREE independently-hardcoded literals, with nothing
    asserting they agree -- proven by mutation (flipping the Python one
    leaves the dashboard JS literal byte-identical, since nothing feeds
    one from the other):

        generate.py       MONTHLY_BILLING_ENABLED           (Python bool, pricing pages)
        generate.py       var DR_MONTHLY_BILLING_ENABLED     (JS literal, embedded in the
                                                               dashboard's shipped <script>)
        worker/src/tiers.ts  MONTHLY_BILLING_ENABLED         (TS const, server-side checkout gate)

    All three already comment-reference each other as "halves" of one
    gate, so the intent is that they move together -- but nothing enforces
    it, and a partial flip (ship the pricing-page toggle, forget the
    dashboard one; or flip both UI flags and leave the server still
    refusing every monthly checkout at the 400) is the DEFAULT outcome of
    editing "the flag" by hand, not a hypothetical. Nothing is wrong today
    -- all three read false, consistently -- which is exactly why this
    would go unnoticed until the monthly launch itself, the worst possible
    time to discover a 3-way desync. Same shape as
    check_sms_cron_hour_matches_wrangler()'s cross-file literal pin just
    above."""
    generate_py = repo_root / "generate.py"
    tiers_ts = repo_root / "worker" / "src" / "tiers.ts"
    if not tiers_ts.exists():
        print("  (skipping monthly-billing-flag-consistency check -- worker/ tree not present in this checkout)")
        return []

    py_text = generate_py.read_text(encoding="utf-8")
    ts_text = tiers_ts.read_text(encoding="utf-8")

    py_match = re.search(r"^MONTHLY_BILLING_ENABLED\s*=\s*(True|False)\s*$", py_text, re.MULTILINE)
    js_match = re.search(r"var DR_MONTHLY_BILLING_ENABLED\s*=\s*(true|false);", py_text)
    ts_match = re.search(r"export const MONTHLY_BILLING_ENABLED\s*=\s*(true|false);", ts_text)

    missing = []
    if not py_match:
        missing.append("generate.py's MONTHLY_BILLING_ENABLED (Python bool)")
    if not js_match:
        missing.append("generate.py's embedded `var DR_MONTHLY_BILLING_ENABLED` (JS literal)")
    if not ts_match:
        missing.append("worker/src/tiers.ts's MONTHLY_BILLING_ENABLED (TS const)")
    if missing:
        return [f"[SYNC] Could not find: {'; '.join(missing)} -- markup/literal shape may have changed; update check_monthly_billing_flag_consistency()"]

    py_value = py_match.group(1) == "True"
    js_value = js_match.group(1) == "true"
    ts_value = ts_match.group(1) == "true"
    if py_value == js_value == ts_value:
        return []
    return [
        f"[SYNC] The three monthly-billing-enabled literals disagree -- generate.py's "
        f"MONTHLY_BILLING_ENABLED={py_value}, generate.py's DR_MONTHLY_BILLING_ENABLED={js_value} "
        f"(dashboard JS), worker/src/tiers.ts's MONTHLY_BILLING_ENABLED={ts_value} (server checkout "
        f"gate). All three must read the same value or the UI and the server disagree about whether "
        f"monthly billing is actually on."
    ]


def check_self_serve_plan_change_flag_consistency(repo_root: Path) -> list[str]:
    """Self-serve plan change (2026-10-07): the UI half of the gate is two
    literals in generate.py -- the Python bool that picks the pricing page's
    already_subscribed copy and the `var DR_SELF_SERVE_PLAN_CHANGE_ENABLED`
    JS literal that shows the dashboard's "Manage billing" button. Flipping one
    and not the other ships a pricing page that points customers at a button
    that is not there (or a button on a page that still says "contact
    support"). The Worker half is the SELF_SERVE_PLAN_CHANGE Env secret, which
    is not visible to this gate -- the deploy runbook flips it last."""
    py_text = (repo_root / "generate.py").read_text(encoding="utf-8")
    py_match = re.search(r"^SELF_SERVE_PLAN_CHANGE_ENABLED\s*=\s*(True|False)\s*$", py_text, re.MULTILINE)
    js_match = re.search(r"var DR_SELF_SERVE_PLAN_CHANGE_ENABLED\s*=\s*(true|false);", py_text)
    missing = []
    if not py_match:
        missing.append("generate.py's SELF_SERVE_PLAN_CHANGE_ENABLED (Python bool)")
    if not js_match:
        missing.append("generate.py's embedded `var DR_SELF_SERVE_PLAN_CHANGE_ENABLED` (JS literal)")
    if missing:
        return [f"[SYNC] Could not find: {'; '.join(missing)} -- literal shape may have changed; update check_self_serve_plan_change_flag_consistency()"]
    py_value = py_match.group(1) == "True"
    js_value = js_match.group(1) == "true"
    if py_value == js_value:
        return []
    return [
        f"[SYNC] generate.py's SELF_SERVE_PLAN_CHANGE_ENABLED={py_value} (pricing-page copy) and "
        f"DR_SELF_SERVE_PLAN_CHANGE_ENABLED={js_value} (dashboard Manage billing button) disagree -- "
        f"flip them together."
    ]


def check_date_kinds(repo_root: Path) -> list[str]:
    """DATA-14 prevention (Devin, 2026-10-08: "that can never happen again").
    /alabama/ labelled December 31 "Next renewal date" when the permit expires
    September 30 and December 31 is only the post-expiry filing deadline.
    data/date_kinds.json says what each record's displayed date IS, with a
    verbatim evidence quote. Hard-fails when:
      - a record with next_deadline_computed has no entry, or the sidecar names a
        record that has none;
      - the kind is not a known kind;
      - evidence is not a verbatim substring of the record's citation or
        cycle_description (an unquotable classification is a guess);
      - the kind is license_expiry / renewal_due / filing_deadline_after_expiry and
        the evidence does not name the month of next_deadline_computed (this is
        the check that catches the Alabama shape: evidence about September cannot
        back a December date);
      - a record whose kind is not license_expiry / renewal_due is RENDERED with
        the "Next renewal date" label in docs/<state>/index.html.
    What it cannot prove: that the kind classification is TRUE. That is the
    human + AuditLab review at classification time."""
    import json as _json
    errors: list[str] = []
    kinds_path = repo_root / "data" / "date_kinds.json"
    if not kinds_path.exists():
        return ["[DATEKIND] data/date_kinds.json is missing"]
    side = _json.loads(kinds_path.read_text(encoding="utf-8")).get("records", {})
    d = _json.loads((repo_root / "data" / "cpa_deadlines.json").read_text(encoding="utf-8"))
    recs = d if isinstance(d, list) else d.get("records", [])
    known = {"license_expiry", "renewal_due", "filing_deadline_after_expiry", "cpe_or_statement_deadline"}
    populations = {"uniform", "cohort_dependent", "per_licensee"}
    # Un-negated tells that the date is NOT the same for every licensee (Colorado firms: "does not publish
    # which specific years anchor the cycle"). A record whose text carries one cannot be population uniform.
    caveat_tells = re.compile("does not publish which|what determines the cohort|depends on when|each firm" + chr(39) + "s own last-renewed|anchor year (?:is )?not", re.IGNORECASE)
    month_names = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"]
    dated = {r["id"]: r for r in recs if r.get("next_deadline_computed")}
    for rid in sorted(set(dated) - set(side)):
        errors.append(f"[DATEKIND][{rid}] has a computed date but no entry in data/date_kinds.json")
    for rid in sorted(set(side) - set(dated)):
        errors.append(f"[DATEKIND][{rid}] is in data/date_kinds.json but has no computed date (stale entry)")
    for rid, r in dated.items():
        e = side.get(rid)
        if not e:
            continue
        kind, ev = e.get("kind"), e.get("evidence") or ""
        if kind not in known:
            errors.append(f"[DATEKIND][{rid}] unknown kind {kind!r}")
            continue
        hay = (r.get("citation") or "") + chr(10) + (r.get("cycle_description") or "")
        ev_field = e.get("evidence_field")
        ev_hay = hay
        if ev_field:
            # Evidence may be quoted from another field of the SAME record (mn-firm: the statute text in verification_history).
            if ev_field != "verification_history":
                errors.append(f"[DATEKIND][{rid}] evidence_field {ev_field!r} not allowed (only verification_history)")
                continue
            ev_hay = r.get(ev_field) or ""
        if not ev or ev not in ev_hay:
            errors.append(f"[DATEKIND][{rid}] evidence is not a verbatim quote from the record's {ev_field or 'citation/cycle_description'}: {ev!r}")
            continue
        pop = e.get("population")
        if pop not in populations:
            errors.append(f"[DATEKIND][{rid}] population must be one of {sorted(populations)}, got {pop!r}")
            continue
        if pop != "uniform":
            pev = e.get("population_evidence") or ""
            if not pev or pev not in hay:
                errors.append(f"[DATEKIND][{rid}] population {pop} needs a population_evidence that is a verbatim quote: {pev!r}")
            if not isinstance(e.get("anchor_published"), bool):
                errors.append(f"[DATEKIND][{rid}] population {pop} needs anchor_published true/false")
        else:
            tell = caveat_tells.search(hay)
            if tell:
                errors.append(
                    f"[DATEKIND][{rid}] population is uniform but the record's own text says otherwise: {tell.group(0)!r} "
                    f"-- classify cohort_dependent/per_licensee with population_evidence (Colorado firms shape)"
                )
        if kind in ("license_expiry", "renewal_due", "filing_deadline_after_expiry"):
            m = int(r["next_deadline_computed"].split("-")[1])
            name = month_names[m - 1]
            if not re.search("(?:^|[^a-z])(?:" + name + "|" + name[:3] + ")(?:[^a-z]|$)", ev, re.IGNORECASE):
                errors.append(
                    f"[DATEKIND][{rid}] kind {kind} but its evidence never names {name.title()} "
                    f"(computed {r['next_deadline_computed']}): {ev!r}"
                )
        if kind in ("license_expiry", "renewal_due"):
            # The record's own text says the computed month's date FOLLOWS an
            # expiration (Alabama: "December 31 following expiration of the
            # permit"). Such a date is a post-expiry filing deadline, never the
            # expiry/renewal date, whatever the evidence quote says.
            m_idx = int(r["next_deadline_computed"].split("-")[1]) - 1
            mname = month_names[m_idx]
            follow = re.search(
                "(?:" + mname + "|" + mname[:3] + ")[a-z]*[.]? +[0-9]{1,2}[a-z]* +(?:following|after) +(?:the +)?(?:expir|lapse)",
                hay,
                re.IGNORECASE,
            )
            if follow:
                errors.append(
                    f"[DATEKIND][{rid}] classified {kind} but its own text says that date comes AFTER expiration: "
                    f"{follow.group(0)!r} -- it is a filing deadline, not the renewal/expiry date"
                )
        if kind not in ("license_expiry", "renewal_due") or pop != "uniform":
            page = repo_root / "docs" / r["state_slug"] / "index.html"
            if page.exists():
                html_text = page.read_text(encoding="utf-8")
                label = r["license_type_label"]
                import html as _html
                i = html_text.find(_html.escape(label, quote=True))
                if i == -1:
                    i = html_text.find(label)
                if i == -1:
                    errors.append(f"[DATEKIND][{rid}] cannot find its rendered sheet in docs/{r['state_slug']}/index.html")
                else:
                    m2 = re.search(r'<div class="k">([^<]*)</div>', html_text[i:i + 1500])
                    if not m2 or m2.group(1).strip() == "Next renewal date":
                        errors.append(
                            f"[DATEKIND][{rid}] kind {kind} / population {pop} is not a plain uniform renewal date but docs/{r['state_slug']}/index.html still labels it "
                            f"{(m2.group(1) if m2 else '(no label found)')!r}"
                        )
    return errors


def check_pricing_matches_tiers(repo_root: Path) -> list[str]:
    """AuditLab PRICE-1 (2026-08-09, closed 2026-08-13): worker/src/tiers.ts's
    FIRM_TIERS is the source of truth for what a firm is actually charged and
    how many seats that buys; generate.py duplicates those numbers as literal
    marketing copy in roughly 20 places. All correct at filing time and still
    correct today, but nothing enforced it -- and a drifted price is worse
    than the other hand-maintained-duplicate classes this file already
    guards (terms version, computed-field states, the SMS cron hour):
    it's advertised to every visitor on /pricing/ while Stripe bills
    something else, silently.

    Deliberately scoped to structurally-identifiable surfaces rather than a
    blind whole-file '$NNN' sweep -- generate.py legitimately contains other
    dollar amounts that are NOT DeadlineRadar's own pricing (state-board
    late/reinstatement fees baked into the CPA-deadline dataset, a
    folded-away $39/year individual tier mentioned only in a docstring) and
    a blind sweep would false-positive on every one of them. The first two
    surfaces below carry a `data-tier` attribute that maps directly to a
    FIRM_TIERS entry, so there's no ordering assumption to get wrong: the
    /pricing/ page's 4 price cards, and the in-app paywall modal's upgrade
    buttons.

    BILL-14 (AuditLab, 2026-08-29): a mutation test proved those two checks
    alone are a trap -- fixing exactly what they name and re-running the
    gate goes GREEN while 4 more public surfaces still advertise the old
    price, which reads as "pricing verified against Stripe" when only 2 of
    6 surfaces were. Extended with 3 more structurally-identifiable shapes:
    the homepage/for-firms "bounds" prose ("from $X/year (N staff) to
    $Y/year (M staff)"), the /for-firms/ segment-detail cards (matched by
    their own tier label text, since they don't carry data-tier), and the
    same bounds prose in i18n.py's Spanish copy -- the first time this
    check has ever read i18n.py at all."""
    tiers_ts = repo_root / "worker" / "src" / "tiers.ts"
    generate_py = repo_root / "generate.py"
    if not tiers_ts.exists():
        print("  (skipping pricing-matches-tiers check -- worker/ tree not present in this checkout)")
        return []

    ts_text = tiers_ts.read_text(encoding="utf-8")
    tiers_match = re.search(r"FIRM_TIERS[^=]*=\s*\[(.*?)\n\];", ts_text, re.DOTALL)
    if not tiers_match:
        return ["[SYNC] worker/src/tiers.ts's FIRM_TIERS literal not found -- can't verify generate.py's pricing copy against it"]
    tier_rows = re.findall(
        r'planTier:\s*"([a-z_]+)".*?label:\s*"([^"]+)".*?priceUsd:\s*(\d+(?:\.\d+)?).*?monthlyPriceUsd:\s*(\d+(?:\.\d+)?).*?seatCap:\s*(\d+)',
        tiers_match.group(1),
    )
    if not tier_rows:
        return ["[SYNC] Could not parse individual tier entries out of worker/src/tiers.ts's FIRM_TIERS -- check monthlyPriceUsd (PR6, 2026-10-02) is still present"]
    by_plan_tier = {
        # GATE-57 (AuditLab, 2026-10-18): monthlyPriceUsd must stay decimal-tolerant
        # (float), not int -- an integer-only capture truncates a real non-integer
        # charge (e.g. $19.50) to $19, so a gate meant to catch an advertised-vs-
        # charged drift would instead manufacture a false match against the
        # truncated value. GATE-58 (AuditLab, 2026-10-18): priceUsd (annual) had
        # the identical hole -- widened the same way. seatCap has no non-integer
        # use today, left as int.
        pt: {"label": label, "priceUsd": float(price), "monthlyPriceUsd": float(monthly), "seatCap": int(cap)}
        for pt, label, price, monthly, cap in tier_rows
    }
    by_label = {v["label"]: v for v in by_plan_tier.values()}
    lowest_tier, highest_tier = by_plan_tier[tier_rows[0][0]], by_plan_tier[tier_rows[-1][0]]

    # PR6 per-seat add-on (2026-10-02): PER_SEAT_ADDON_ANNUAL_USD/
    # PER_SEAT_ADDON_MONTHLY_USD in tiers.ts vs. generate.py's own
    # PER_SEAT_ADDON_ANNUAL_USD_JS/PER_SEAT_ADDON_MONTHLY_USD_JS (the
    # dashboard's per-seat-over-cap label). Checked below, after py_text
    # is read.
    # SEC-38 (SecurityLab, 2026-10-24): every price capture in this function
    # was int-only somewhere -- `15.50` matched as `15`, so drift to a decimal
    # price passed GREEN and a consistent decimal price failed; a decimal
    # segment card didn't match at all and was dropped with no error. Same
    # truncation hole GATE-57/58 closed for FIRM_TIERS; all widened here.
    per_seat_annual_match = re.search(r"PER_SEAT_ADDON_ANNUAL_USD\s*=\s*(\d+(?:\.\d+)?)", ts_text)
    per_seat_monthly_match = re.search(r"PER_SEAT_ADDON_MONTHLY_USD\s*=\s*([\d.]+)", ts_text)

    py_text = generate_py.read_text(encoding="utf-8")
    errors = []
    # GATE-71 (AuditLab, 2026-10-24): both per-seat legs below are gated
    # on these two matches with no else, so a miss (a `: number`
    # annotation, a derived initialiser) dropped all four per-seat checks
    # silently. Say so instead, like every other not-found case here.
    if not (per_seat_annual_match and per_seat_monthly_match):
        errors.append("[SYNC] Could not find tiers.ts's PER_SEAT_ADDON_ANNUAL_USD/PER_SEAT_ADDON_MONTHLY_USD numeric literals -- markup shape may have changed; update check_pricing_matches_tiers()")

    # PR6 (2026-10-02): both the dashboard paywall modal and the /pricing/
    # page cards moved from hardcoded per-tier HTML to generating from a
    # small literal table (DR_BILLING_TIERS for the dashboard's JS,
    # _PRICING_TIERS for /pricing/'s Python) -- checking the table against
    # tiers.ts's FIRM_TIERS is now the structurally-identifiable surface,
    # same "data-tier maps directly to a FIRM_TIERS entry, no ordering
    # assumption" principle the original two checks used, extended to cover
    # monthlyPriceUsd (neither existed before PR6).
    dashboard_rows = re.findall(
        r"\{tier:\s*'([a-z_]+)',\s*label:\s*'([^']+)',\s*seatCap:\s*(\d+),\s*annualUsd:\s*(\d+(?:\.\d+)?),\s*monthlyUsd:\s*(\d+(?:\.\d+)?)\}",
        py_text,
    )
    if not dashboard_rows:
        errors.append("[SYNC] Could not find the dashboard's DR_BILLING_TIERS table in generate.py -- markup shape may have changed; update check_pricing_matches_tiers()")
    # GATE-57 (AuditLab, 2026-10-18, mode A): a row whose monthlyUsd fails this
    # regex's own capture (e.g. a shape this check doesn't anticipate) silently
    # drops out of `dashboard_rows` instead of raising -- `found` being truthy
    # from the OTHER rows let that pass as if nothing were missing. Assert the
    # population explicitly so a dropped row is never silent.
    found_dashboard_tiers = {row[0] for row in dashboard_rows}
    if dashboard_rows and found_dashboard_tiers != set(by_plan_tier.keys()):
        missing = sorted(set(by_plan_tier.keys()) - found_dashboard_tiers)
        extra = sorted(found_dashboard_tiers - set(by_plan_tier.keys()))
        errors.append(
            f"[SYNC] generate.py's dashboard DR_BILLING_TIERS table doesn't cover the same tiers as "
            f"worker/src/tiers.ts's FIRM_TIERS -- missing: {missing or 'none'}, unexpected: {extra or 'none'}. "
            f"A row that fails to match this check's own regex shape drops out of the comparison silently "
            f"otherwise."
        )
    for plan_tier, label_str, seat_cap_str, annual_str, monthly_str in dashboard_rows:
        tier = by_plan_tier.get(plan_tier)
        if tier is None:
            errors.append(f'[SYNC] generate.py\'s DR_BILLING_TIERS references tier "{plan_tier}", which is not in worker/src/tiers.ts\'s FIRM_TIERS')
            continue
        if float(annual_str) != tier["priceUsd"] or float(monthly_str) != tier["monthlyPriceUsd"] or int(seat_cap_str) != tier["seatCap"] or label_str != tier["label"]:
            errors.append(
                f'[SYNC] generate.py\'s dashboard DR_BILLING_TIERS entry for "{plan_tier}" shows '
                f"label=\"{label_str}\", ${annual_str}/year, ${monthly_str}/month, seatCap={seat_cap_str}, but "
                f"worker/src/tiers.ts's FIRM_TIERS says label=\"{tier['label']}\", ${tier['priceUsd']:g}/year, "
                f"${tier['monthlyPriceUsd']:g}/month, {tier['seatCap']} seats for it -- the dashboard and the "
                f"actual seat-cap gate/checkout would disagree."
            )

    pricing_rows = re.findall(
        r'\{"tier":\s*"([a-z_]+)",\s*"label":\s*"([^"]+)",\s*"seat_cap":\s*(\d+),\s*"annual_usd":\s*(\d+(?:\.\d+)?),\s*"monthly_usd":\s*(\d+(?:\.\d+)?)\}',
        py_text,
    )
    if not pricing_rows:
        errors.append("[SYNC] Could not find /pricing/ page's _PRICING_TIERS table in generate.py -- markup shape may have changed; update check_pricing_matches_tiers()")
    # GATE-57 (AuditLab, 2026-10-18, mode A) -- same population-loss risk as
    # DR_BILLING_TIERS above, asserted the same way.
    found_pricing_tiers = {row[0] for row in pricing_rows}
    if pricing_rows and found_pricing_tiers != set(by_plan_tier.keys()):
        missing = sorted(set(by_plan_tier.keys()) - found_pricing_tiers)
        extra = sorted(found_pricing_tiers - set(by_plan_tier.keys()))
        errors.append(
            f"[SYNC] generate.py's /pricing/ page _PRICING_TIERS table doesn't cover the same tiers as "
            f"worker/src/tiers.ts's FIRM_TIERS -- missing: {missing or 'none'}, unexpected: {extra or 'none'}. "
            f"A row that fails to match this check's own regex shape drops out of the comparison silently "
            f"otherwise."
        )
    for plan_tier, label_str, seat_cap_str, annual_str, monthly_str in pricing_rows:
        tier = by_plan_tier.get(plan_tier)
        if tier is None:
            errors.append(f'[SYNC] generate.py\'s _PRICING_TIERS references tier "{plan_tier}", which is not in worker/src/tiers.ts\'s FIRM_TIERS')
            continue
        if float(annual_str) != tier["priceUsd"] or float(monthly_str) != tier["monthlyPriceUsd"] or int(seat_cap_str) != tier["seatCap"] or label_str != tier["label"]:
            errors.append(
                f'[SYNC] generate.py\'s /pricing/ page _PRICING_TIERS entry for "{plan_tier}" shows '
                f"label=\"{label_str}\", ${annual_str}/year, ${monthly_str}/month, seat_cap={seat_cap_str}, but "
                f"worker/src/tiers.ts's FIRM_TIERS says label=\"{tier['label']}\", ${tier['priceUsd']:g}/year, "
                f"${tier['monthlyPriceUsd']:g}/month, {tier['seatCap']} seats for it -- the pricing page and "
                f"the actual seat-cap gate/checkout would disagree."
            )

    if per_seat_annual_match and per_seat_monthly_match:
        ts_per_seat_annual = float(per_seat_annual_match.group(1))
        ts_per_seat_monthly = float(per_seat_monthly_match.group(1))
        js_per_seat_annual_match = re.search(r"PER_SEAT_ADDON_ANNUAL_USD_JS\s*=\s*(\d+(?:\.\d+)?)", py_text)
        js_per_seat_monthly_match = re.search(r"PER_SEAT_ADDON_MONTHLY_USD_JS\s*=\s*([\d.]+)", py_text)
        if not (js_per_seat_annual_match and js_per_seat_monthly_match):
            errors.append("[SYNC] Could not find generate.py's PER_SEAT_ADDON_ANNUAL_USD_JS/PER_SEAT_ADDON_MONTHLY_USD_JS -- markup shape may have changed; update check_pricing_matches_tiers()")
        else:
            js_per_seat_annual = float(js_per_seat_annual_match.group(1))
            js_per_seat_monthly = float(js_per_seat_monthly_match.group(1))
            if js_per_seat_annual != ts_per_seat_annual or js_per_seat_monthly != ts_per_seat_monthly:
                errors.append(
                    f"[SYNC] generate.py's PER_SEAT_ADDON_ANNUAL_USD_JS/PER_SEAT_ADDON_MONTHLY_USD_JS are "
                    f"${js_per_seat_annual:g}/${js_per_seat_monthly:g}, but worker/src/tiers.ts's "
                    f"PER_SEAT_ADDON_ANNUAL_USD/PER_SEAT_ADDON_MONTHLY_USD are "
                    f"${ts_per_seat_annual:g}/${ts_per_seat_monthly:g} -- the dashboard's per-seat label and the "
                    f"actual checkout add-on price would disagree."
                )

    # BILL-14 (AuditLab, 2026-08-29): the two checks above only cover the
    # /pricing/ cards and the paywall modal -- a mutation test proved a
    # developer who fixes exactly what the gate names, then re-runs it,
    # gets a GREEN result while 4 other public surfaces still advertise
    # the OLD price: the homepage/for-firms "bounds" prose ("from $X/year
    # ... to $Y/year"), the /for-firms/ segment-detail cards, and Spanish
    # copy in i18n.py (which this check never even opened before). A gate
    # that passes having verified only 2 of 6 surfaces is worse than an
    # honest gap -- it actively certifies a still-wrong price as checked.
    # GATE-58 (AuditLab, 2026-10-18): the annual captures here were int-only too --
    # same truncation hole GATE-57 closed for monthlyPriceUsd. Widened so a decimal
    # annual price in the advertised prose doesn't fail to match this pattern at
    # all, which would drop the surface from the comparison silently rather than
    # flag it.
    bounds_pat = re.compile(
        r"\$(\d+(?:\.\d+)?)/year(?: or \$(\d+(?:\.\d+)?)/month)?\s*\((?:up to\s+)?(\d+)\s+staff\)\s*to\s*"
        r"\$(\d+(?:\.\d+)?)/year(?: or \$(\d+(?:\.\d+)?)/month)?\s*\((?:up to\s+)?(\d+)\s+staff\)"
    )
    bounds_matches = list(bounds_pat.finditer(py_text))
    for m in bounds_matches:
        lo_price_g, lo_mo_g, lo_cap_g, hi_price_g, hi_mo_g, hi_cap_g = m.groups()
        lo_price = float(lo_price_g) if lo_price_g is not None else None
        lo_mo = float(lo_mo_g) if lo_mo_g is not None else None
        lo_cap = int(lo_cap_g) if lo_cap_g is not None else None
        hi_price = float(hi_price_g) if hi_price_g is not None else None
        hi_mo = float(hi_mo_g) if hi_mo_g is not None else None
        hi_cap = int(hi_cap_g) if hi_cap_g is not None else None
        # Monthly billing (2026-10-07): when the prose also states the monthly
        # price it must match the tier's monthlyPriceUsd (annual-only prose is
        # still accepted so a page can legitimately omit it).
        if (lo_mo is not None and lo_mo != lowest_tier["monthlyPriceUsd"]) or \
           (hi_mo is not None and hi_mo != highest_tier["monthlyPriceUsd"]):
            errors.append(
                f"[SYNC] generate.py bounds prose states monthly prices ${lo_mo}/${hi_mo}/month, but worker/src/tiers.ts's "
                f"FIRM_TIERS lowest/highest monthlyPriceUsd are ${lowest_tier['monthlyPriceUsd']}/${highest_tier['monthlyPriceUsd']}."
            )
        if (lo_price, lo_cap) != (lowest_tier["priceUsd"], lowest_tier["seatCap"]) or \
           (hi_price, hi_cap) != (highest_tier["priceUsd"], highest_tier["seatCap"]):
            errors.append(
                f"[SYNC] generate.py has bounds prose reading \"${lo_price:g}/year ({lo_cap} staff) to "
                f"${hi_price:g}/year ({hi_cap} staff)\", but worker/src/tiers.ts's FIRM_TIERS lowest/"
                f"highest tiers are ${lowest_tier['priceUsd']:g}/year ({lowest_tier['seatCap']} staff) / "
                f"${highest_tier['priceUsd']:g}/year ({highest_tier['seatCap']} staff)."
            )

    segment_pat = re.compile(r'<div class="dr-segment-detail">([^<]+?) &mdash; \$(\d+(?:\.\d+)?)/year(?: or \$(\d+(?:\.\d+)?)/month)?\.</div>')
    segment_matches = segment_pat.findall(py_text)
    if not segment_matches:
        errors.append("[SYNC] Could not find the /for-firms/ segment-card price lines in generate.py -- markup shape may have changed; update check_pricing_matches_tiers()'s segment_pat")
    for label, price_str, monthly_str in segment_matches:
        tier = by_label.get(label)
        if tier is None:
            errors.append(f'[SYNC] generate.py\'s /for-firms/ segment cards show a "{label}" detail line with no matching label in worker/src/tiers.ts\'s FIRM_TIERS')
            continue
        if float(price_str) != tier["priceUsd"]:
            errors.append(
                f'[SYNC] generate.py\'s /for-firms/ segment card for "{label}" shows ${price_str}/year, but '
                f"worker/src/tiers.ts's FIRM_TIERS says ${tier['priceUsd']:g}/year for it."
            )
        if monthly_str and float(monthly_str) != tier["monthlyPriceUsd"]:
            errors.append(
                f'[SYNC] generate.py\'s /for-firms/ segment card for "{label}" shows ${monthly_str}/month, but '
                f"worker/src/tiers.ts's FIRM_TIERS says ${tier['monthlyPriceUsd']:g}/month for it."
            )

    # BILL-16 (AuditLab, 2026-08-29): the segment card's OWN "up to N staff"
    # line (dr-segment-name, e.g. "Small firm, up to 5 staff") sits right
    # above the detail line segment_pat above already checks, but was never
    # itself compared to the same tier's seatCap -- confirmed unguarded by
    # mutation (a "5" changed to "6" here passed clean) before adding this.
    segment_seatcap_pat = re.compile(
        r'<div class="dr-segment-name">[^<]*?up to (\d+) staff</div>\s*'
        r'<div class="dr-segment-detail">([^<]+?) &mdash; \$\d+(?:\.\d+)?/year(?: or \$\d+(?:\.\d+)?/month)?\.</div>'
    )
    segment_seatcap_matches = segment_seatcap_pat.findall(py_text)
    if not segment_seatcap_matches:
        errors.append("[SYNC] Could not find the /for-firms/ segment-card 'up to N staff' lines in generate.py -- markup shape may have changed; update check_pricing_matches_tiers()'s segment_seatcap_pat")
    for seat_cap_str, label in segment_seatcap_matches:
        tier = by_label.get(label)
        if tier is None:
            continue  # already reported by segment_pat above
        if int(seat_cap_str) != tier["seatCap"]:
            errors.append(
                f'[SYNC] generate.py\'s /for-firms/ segment card for "{label}" says "up to {seat_cap_str} '
                f"staff\", but worker/src/tiers.ts's FIRM_TIERS says {tier['seatCap']} seats for it."
            )

    i18n_path = repo_root / "i18n.py"
    if i18n_path.exists():
        i18n_text = i18n_path.read_text(encoding="utf-8")
        # BILL-43 (AuditLab, 2026-10-20): this arm's pattern used to match
        # i18n.py's old "$X/year for up to N staff, up to $Y/year for up to
        # M." bounds prose, but db8ec6c9b (2026-10-02) rewrote that copy to
        # "firm plans from $X to $Y/year (or $X to $Y/month)" without
        # touching this check -- the pattern then matched nothing, forever,
        # with no assertion to say so, so the arm silently verified nothing
        # for 18 days. Repointed at the current text (pricing.meta_description,
        # i18n.py's only remaining bounds-prose surface) and given the same
        # "could not find" assertion its sibling arms already have.
        i18n_bounds_pat = re.compile(
            r"firm plans from \$(\d+(?:\.\d+)?) to \$(\d+(?:\.\d+)?)/year \(or \$(\d+(?:\.\d+)?) to \$(\d+(?:\.\d+)?)/month\)"
        )
        i18n_bounds_matches = list(i18n_bounds_pat.finditer(i18n_text))
        for m in i18n_bounds_matches:
            lo_price_str, hi_price_str, lo_mo_str, hi_mo_str = m.groups()
            lo_price, hi_price = float(lo_price_str), float(hi_price_str)
            lo_mo, hi_mo = float(lo_mo_str), float(hi_mo_str)
            if (lo_price, hi_price) != (lowest_tier["priceUsd"], highest_tier["priceUsd"]) or \
               (lo_mo, hi_mo) != (lowest_tier["monthlyPriceUsd"], highest_tier["monthlyPriceUsd"]):
                errors.append(
                    f"[SYNC] i18n.py's pricing.meta_description reads \"firm plans from ${lo_price:g} to "
                    f"${hi_price:g}/year (or ${lo_mo:g} to ${hi_mo:g}/month)\", but worker/src/tiers.ts's "
                    f"FIRM_TIERS lowest/highest tiers are ${lowest_tier['priceUsd']:g}/${highest_tier['priceUsd']:g}/year, "
                    f"${lowest_tier['monthlyPriceUsd']:g}/${highest_tier['monthlyPriceUsd']:g}/month."
                )
        if not i18n_bounds_matches:
            errors.append(
                "[SYNC] Could not find i18n.py's pricing.meta_description bounds prose "
                "(\"firm plans from $X to $Y/year (or $X to $Y/month)\") -- markup shape may have "
                "changed; update check_pricing_matches_tiers()'s i18n_bounds_pat"
            )

    # BILL-43 (AuditLab, 2026-10-20): two more structurally-identifiable
    # surfaces this check never read. /founding-firms/'s only dollar
    # amount is the Growth plan's annual price by name ("normally $N a
    # year"); matched by key, same idiom as the DR_BILLING_TIERS/
    # _PRICING_TIERS tables above, since the prose doesn't carry the
    # tier's seat cap or monthly price to cross-check.
    # AuditLab (2026-10-20, LOW): these two arms check py_text (generate.py),
    # not i18n_text, so they were wrongly nested under `if i18n_path.exists():`
    # -- moved to the same indent as the other py_text arms above so they
    # cannot silently stop verifying if i18n.py is ever removed or renamed.
    founding_pat = re.compile(r"Growth plan, normally \$(\d+(?:\.\d+)?) a year")
    founding_matches = founding_pat.findall(py_text)
    growth_tier = by_label.get("Growth")
    if not founding_matches:
        errors.append(
            "[SYNC] Could not find /founding-firms/'s \"Growth plan, normally $N a year\" prose in "
            "generate.py -- markup shape may have changed; update check_pricing_matches_tiers()"
        )
    elif growth_tier is None:
        errors.append("[SYNC] generate.py's /founding-firms/ prose names a \"Growth\" plan, but worker/src/tiers.ts's FIRM_TIERS has no tier labelled \"Growth\"")
    else:
        for price_str in founding_matches:
            if float(price_str) != growth_tier["priceUsd"]:
                errors.append(
                    f"[SYNC] generate.py's /founding-firms/ page says the Growth plan is \"normally "
                    f"${price_str} a year\", but worker/src/tiers.ts's FIRM_TIERS says ${growth_tier['priceUsd']:g}/year for it."
                )

    # /for-firms/'s meta description (rendered into <meta name="description">,
    # og:description, and twitter:description -- 3 live occurrences from one
    # source literal) states the lowest tier's bounds in prose.
    for_firms_meta_pat = re.compile(
        r"from \$(\d+(?:\.\d+)?)/year or \$(\d+(?:\.\d+)?)/month\."
    )
    for_firms_meta_matches = for_firms_meta_pat.findall(py_text)
    if not for_firms_meta_matches:
        errors.append(
            "[SYNC] Could not find /for-firms/'s meta-description pricing prose "
            "(\"from $X/year or $Y/month.\") in generate.py -- markup shape may have changed; "
            "update check_pricing_matches_tiers()"
        )
    for annual_str, monthly_str in for_firms_meta_matches:
        if float(annual_str) != lowest_tier["priceUsd"] or float(monthly_str) != lowest_tier["monthlyPriceUsd"]:
            errors.append(
                f"[SYNC] generate.py's /for-firms/ meta description says \"from ${annual_str}/year or "
                f"${monthly_str}/month.\", but worker/src/tiers.ts's FIRM_TIERS lowest tier is "
                f"${lowest_tier['priceUsd']:g}/year / ${lowest_tier['monthlyPriceUsd']:g}/month."
            )

    # AuditLab (2026-10-07, LOW): the customer-facing per-seat prose is the
    # one price literal the constants check above never reaches -- any
    # "$N/seat/year" (i18n.py) or "$N/seat/month" (generate.py) prose is a
    # hardcoded string, not built from tiers.ts.
    # BILL-52 (2026-10-25): /pricing/ no longer states a per-seat rate (no
    # new firm can reach the add-on), so the prose is checked if present,
    # not required. The dashboard's over-cap label is still checked via
    # PER_SEAT_ADDON_*_USD_JS above.
    if per_seat_annual_match and per_seat_monthly_match:
        prose_annual = [float(m) for m in re.findall(r"\$(\d+(?:\.\d+)?)/seat/year", i18n_text)] if i18n_path.exists() else []
        prose_monthly = [float(m) for m in re.findall(r"\$(\d+(?:\.\d+)?)/seat/month", py_text)]
        for v in prose_annual:
            if v != ts_per_seat_annual:
                errors.append(f"[SYNC] i18n.py says ${v:g}/seat/year but worker/src/tiers.ts's PER_SEAT_ADDON_ANNUAL_USD is ${ts_per_seat_annual:g} -- the customer-facing add-on price would disagree with checkout.")
        for v in prose_monthly:
            if v != ts_per_seat_monthly:
                errors.append(f"[SYNC] generate.py says ${v:g}/seat/month but worker/src/tiers.ts's PER_SEAT_ADDON_MONTHLY_USD is ${ts_per_seat_monthly:g} -- the customer-facing add-on price would disagree with checkout.")

    if not bounds_matches:
        errors.append(
            "[SYNC] Could not find the homepage/for-firms 'bounds' pricing prose in generate.py -- "
            "markup shape may have changed; update check_pricing_matches_tiers()'s bounds_pat"
        )

    # SEC-39 (SecurityLab, AuditLab-extended, 2026-10-24): the seat-cap arms
    # above cover 4 surfaces, but 7 more customer-facing copies state a
    # FIRM_TIERS cap and 9 state NEW_SIGNUP_FREE_SEAT_CAP, which this check
    # never read -- fixing what the gate named went GREEN with them stale,
    # and a free-cap drift produced 0 errors. Each pattern is one phrasing,
    # with its own not-found guard; `expect` gives the cap every captured
    # number must equal. faq.firm.4_a is checked per tier, since it states
    # all four caps and splits one across a string-literal join.
    free_cap_match = re.search(r"NEW_SIGNUP_FREE_SEAT_CAP\s*=\s*(\d+)", ts_text)
    if not free_cap_match:
        errors.append("[SYNC] Could not find tiers.ts's NEW_SIGNUP_FREE_SEAT_CAP numeric literal -- markup shape may have changed; update check_pricing_matches_tiers()")
    free_cap = int(free_cap_match.group(1)) if free_cap_match else None
    i18n_cap_text = i18n_text if i18n_path.exists() else ""
    lo_cap, hi_cap = lowest_tier["seatCap"], highest_tier["seatCap"]
    # SEC-39 residual: the free cap is also worded "up to 3 people" (3
    # sites, all missed by a staff-only noun). AuditLab enumerated every noun
    # after a cap number in both copy files: staff/people/seats, no fourth.
    noun = r"(?:staff|people|person)"
    cap_arms = [
        ("generate.py", py_text, r"More than (\d+) staff\?", [hi_cap]),
        ("i18n.py", i18n_cap_text, r"More than (\d+) staff\?", [hi_cap]),
        ("i18n.py", i18n_cap_text, r"From (\d+) to (\d+) staff", [lo_cap, hi_cap]),
        ("i18n.py", i18n_cap_text, r"covers up to (\d+) staff, the largest plan you can start online\. Need more than (\d+)\?", [hi_cap, hi_cap]),
        ("generate.py", py_text, r"DR_FREE_STAFF_CAP\s*=\s*(\d+)", [free_cap]),
        ("generate.py", py_text, r"Free plan \(up to (\d+) " + noun + r"\)", [free_cap]),
        ("generate.py", py_text, r"free up to (\d+) " + noun + r"\.", [free_cap]),
        ("generate.py", py_text, r"free for up to (\d+) " + noun + r"\b", [free_cap]),
        ("generate.py", py_text, r"up to (\d+) " + noun + r"</strong>, no card required", [free_cap]),
        ("generate.py", py_text, r"above (\d+) " + noun + r"(?: then)?, you choose which (\d+) stay", [free_cap, free_cap]),
        ("i18n.py", i18n_cap_text, r"up to (\d+) " + noun + r"</strong>, no card required", [free_cap]),
        ("i18n.py", i18n_cap_text, r"above (\d+) " + noun + r"(?: then)?, you choose which (\d+) stay", [free_cap, free_cap]),
        ("i18n.py", i18n_cap_text, r'"pricing\.row_roster_free":\s*"Up to (\d+) ' + noun + '"', [free_cap]),
        ("i18n.py", i18n_cap_text, r"up to (\d+) " + noun + r", no card and no time limit", [free_cap]),
    ]
    for t in by_plan_tier.values():
        cap_arms.append(("i18n.py", i18n_cap_text, re.escape(t["label"]) + r' \(up to\s*(?:"\s*")?(\d+)\)', [t["seatCap"]]))
    for fname, text, pat, expect in cap_arms:
        if None in expect:
            continue  # NEW_SIGNUP_FREE_SEAT_CAP not-found already reported
        found = re.findall(pat, text)
        if not found:
            errors.append(f"[SYNC] Could not find the seat-cap copy matching /{pat}/ in {fname} -- markup shape may have changed; update check_pricing_matches_tiers()'s SEC-39 cap_arms")
        for groups in found:
            got = [int(g) for g in (groups if isinstance(groups, tuple) else (groups,))]
            if got != expect:
                errors.append(f"[SYNC] {fname} seat-cap copy /{pat}/ states {got}, but worker/src/tiers.ts says {expect} -- the advertised seat cap would disagree with what checkout bills.")


    # SEC-40 (SecurityLab, AuditLab-confirmed, 2026-10-24): emails.ts's
    # trial-ending notice hardcoded "up to 3 staff" and no arm above reads
    # emails.ts. Its cap now comes from the caller's seatCapForFirmTier(), so
    # the arms are: no literal "up to N <noun>" in emails.ts at all, the
    # interpolated phrase present in both bodies, and scheduler.ts passing
    # freeCap (the Worker bundle isn't typechecked, so a dropped argument
    # would render "up to undefined staff").
    emails_ts = repo_root / "worker" / "src" / "emails.ts"
    scheduler_ts = repo_root / "worker" / "src" / "scheduler.ts"
    for p in (emails_ts, scheduler_ts):
        if not p.exists():
            errors.append(f"[SYNC] worker/src/{p.name} not found -- can't verify the trial-ending notice's seat cap (SEC-40)")
    if emails_ts.exists():
        emails_cap_text = emails_ts.read_text(encoding="utf-8")
        for m in re.finditer(r"up to (\d+) " + noun + r"\b", emails_cap_text):
            line_no = emails_cap_text.count("\n", 0, m.start()) + 1
            errors.append(f"[SYNC] worker/src/emails.ts:{line_no} states a literal seat cap {m.group(0)!r} -- email copy must interpolate the caller's freeCap, not restate tiers.ts (SEC-40)")
        n = emails_cap_text.count("Your roster of up to ${details.freeCap} staff")
        if n != 2:
            errors.append(f"[SYNC] Could not find the trial-ending notice's interpolated 'Your roster of up to ${{details.freeCap}} staff' in both bodies of worker/src/emails.ts (found {n}, want 2) -- markup shape may have changed; update check_pricing_matches_tiers()'s SEC-40 arm")
        # SEC-41 (AuditLab, 2026-10-24, recovered 2026-11-09): the trial-ending
        # notice states the entry price in prose and no arm read it, so a wrong
        # price in a customer email passed the whole gate. Anchor count fails
        # closed on a rewording; the census catches a literal price added
        # anywhere else in the file. Comment lines are exempt.
        price_anchor = re.compile(r"Paid plans start at \$(\d+(?:\.\d+)?) a year or \$(\d+(?:\.\d+)?) a month")
        anchors = list(price_anchor.finditer(emails_cap_text))
        if len(anchors) != 2:
            errors.append(f"[SYNC] Could not find the trial-ending notice's 'Paid plans start at $X a year or $Y a month' in both bodies of worker/src/emails.ts (found {len(anchors)}, want 2) -- markup shape may have changed; update check_pricing_matches_tiers()'s SEC-41 arm")
        want_entry = (lowest_tier["priceUsd"], lowest_tier["monthlyPriceUsd"])
        for m in anchors:
            if (float(m.group(1)), float(m.group(2))) != want_entry:
                line_no = emails_cap_text.count("\n", 0, m.start()) + 1
                errors.append(f"[SYNC] worker/src/emails.ts:{line_no} states {m.group(0)!r}, but worker/src/tiers.ts's entry tier is ${want_entry[0]:g} a year or ${want_entry[1]:g} a month (SEC-41)")
        for line_no, line in enumerate(price_anchor.sub("", emails_cap_text).splitlines(), 1):
            if line.lstrip().startswith(("//", "*", "/*")):
                continue
            for m in re.finditer(r"\$\d+(?:\.\d+)?", line):
                errors.append(f"[SYNC] worker/src/emails.ts:{line_no} states a literal dollar amount {m.group(0)!r} outside the SEC-41 anchor -- interpolate it, or extend check_pricing_matches_tiers()'s SEC-41 arm to tie it to tiers.ts")
    if scheduler_ts.exists():
        if not re.search(r"buildTrialEndingNoticeEmail\(\{[^}]*\bfreeCap\b[^}]*\}\)", scheduler_ts.read_text(encoding="utf-8")):
            errors.append("[SYNC] worker/src/scheduler.ts's buildTrialEndingNoticeEmail({...}) call does not pass freeCap -- the notice would render 'up to undefined staff' (SEC-40)")

    return errors


def _noindex_paths(html_files: list[Path], docs_dir: Path) -> set[str]:
    """Shared by check_sitemap_completeness and check_noindex_set_matches_intent
    (CRAWL-8) so the two checks can never disagree about what "noindexed"
    means. Matches any robots directive whose comma-separated token list
    includes "noindex" (SEO fix, 2026-10-02: a bare `content="noindex,follow"`
    doesn't contain the literal substring `content="noindex"`, so the
    original exact-match version misread those pages as indexable).

    GATE-42 (AuditLab, 2026-10-03): covers every built HTML file, not just
    index.html -- the old index.html-only filter left docs/404.html's
    noindex entirely unasserted by either caller, so a template edit that
    dropped it (making a soft-404 indexable) or a future stray top-level
    .html page would pass both gates silently. A directory page
    (foo/index.html) still maps to its clean URL ("/foo/"); any other file
    maps to its own path ("/404.html")."""
    paths: set[str] = set()
    for f in html_files:
        text = f.read_text(encoding="utf-8")
        robots_match = re.search(r'<meta\s+name="robots"\s+content="([^"]*)"', text)
        if not (robots_match and "noindex" in {t.strip() for t in robots_match.group(1).split(",")}):
            continue
        rel = f.relative_to(docs_dir)
        if f.name == "index.html":
            rel_dir = rel.parent.as_posix()
            paths.add("/" if rel_dir == "." else f"/{rel_dir}/")
        else:
            paths.add(f"/{rel.as_posix()}")
    return paths


# CRAWL-8 (AuditLab, 2026-10-02): check_sitemap_completeness treats noindex as a
# blanket exemption from the sitemap requirement -- correct for the 32 thin
# reinstatement pages by design, but nothing anywhere asserted WHICH pages are
# *supposed* to carry it. Proved by simulation: a throwaway /nevada/
# noindex-added + sitemap-removal produced 0 gate errors, identical to
# baseline -- scope #9's exact failure mode, reachable by a stray template
# edit or a wrong slug added to SEO_NOINDEX_REINSTATEMENT_SLUGS. Fix is the
# same idiom as BLOG-1's GRANDFATHERED.txt assertion below: the INTENDED
# noindex set must equal the ACTUAL one, both directions. The slug set's
# length+hash are pinned too, so adding or removing a slug is a deliberate
# edit to both constants here AND to scripts/test_noindex_gate.py REAL_SLUGS,
# not a silent one in generate.py alone (CRAWL-17: the full 4-edit change set
# is listed above SEO_NOINDEX_REINSTATEMENT_SLUGS in generate.py).
NOINDEX_REINSTATEMENT_SLUG_COUNT = 32  # was 34; ND+VA removed 2026-11-11 (Devin)
NOINDEX_REINSTATEMENT_SLUG_SHA256 = "d7974eb6a27826bd368ebe1fe746991cea471bf8beeea6b057d77df2da6b0964"

# Signed-in app screens and mid-authentication utility pages -- noindexed for
# an entirely different reason than the thinness exemption above (see each
# builder's own "`noindex`: ..." docstring line in generate.py), so listed
# explicitly here rather than derived from any single constant.
#
# /404.html (GATE-42, AuditLab 2026-10-03): a soft-404 utility page, not an
# index.html directory page, noindexed for yet another distinct reason
# (nothing should ever rank a 404) -- included now that _noindex_paths
# covers non-index.html files.
#
# /roadmap/ (Devin, 2026-10-16): the public roadmap voting page was
# retired; this path now serves a redirect stub pointing at /for-firms/,
# noindexed so a stale index entry doesn't outlive the page it described.
NOINDEX_APP_AUTH_ALLOWLIST: frozenset[str] = frozenset({
    "/firm-dashboard/", "/firm-login/2fa/", "/firm-mobility/", "/my/", "/set-password/",
    "/404.html", "/roadmap/",
})


def check_noindex_set_matches_intent(
    html_files: list[Path], docs_dir: Path, repo_root: Path,
    reinstatement_slugs: frozenset[str] | None = None,
    year_end_target_date: date | None = None,
    year_end_slug: str | None = None,
    today: date | None = None,
) -> list[str]:
    """CRAWL-8: the actual noindexed set in docs/ must equal the intended one
    -- SEO_NOINDEX_REINSTATEMENT_SLUGS's reinstatement pages, plus
    NOINDEX_APP_AUTH_ALLOWLIST, plus /year-end-renewals/ ONCE its own target
    date has passed (YE-5) -- exactly, both directions. A page missing from
    `actual` was never built, or lost its noindex tag; a page present in
    `actual` but not `expected` was silently de-indexed by a template edit
    or an unreviewed slug addition. The year-end page's membership is
    computed "by date rule", the same comparison generate.py's own page
    builder makes, never a hand-added allowlist entry that could drift from
    when the page actually expires. All of `reinstatement_slugs`,
    `year_end_target_date`, `year_end_slug` are injectable for tests;
    production leaves them None and imports the real generate.py."""
    if reinstatement_slugs is None or year_end_target_date is None or year_end_slug is None:
        sys.path.insert(0, str(repo_root))
        try:
            import generate as generate_module
        except ImportError:
            return [
                "[NOINDEX-GATE] generate.py could not be imported -- this check is measuring "
                "nothing and must be repaired, not silently skipped"
            ]
        if reinstatement_slugs is None:
            reinstatement_slugs = generate_module.SEO_NOINDEX_REINSTATEMENT_SLUGS
        if year_end_target_date is None:
            year_end_target_date = generate_module.YEAR_END_TARGET_DATE
        if year_end_slug is None:
            year_end_slug = generate_module.YEAR_END_PAGE_SLUG

    if today is None:
        today = datetime.now(timezone.utc).date()

    errors = []
    if len(reinstatement_slugs) != NOINDEX_REINSTATEMENT_SLUG_COUNT:
        errors.append(
            f"[NOINDEX-GATE] SEO_NOINDEX_REINSTATEMENT_SLUGS has {len(reinstatement_slugs)} slug(s), "
            f"expected {NOINDEX_REINSTATEMENT_SLUG_COUNT} -- changing this set requires deliberately "
            f"updating NOINDEX_REINSTATEMENT_SLUG_COUNT and NOINDEX_REINSTATEMENT_SLUG_SHA256 in "
            f"preship_gate.py and REAL_SLUGS in scripts/test_noindex_gate.py too, not just generate.py"
        )
    digest = hashlib.sha256(("\n".join(sorted(reinstatement_slugs)) + "\n").encode("utf-8")).hexdigest()
    if digest != NOINDEX_REINSTATEMENT_SLUG_SHA256:
        errors.append(
            f"[NOINDEX-GATE] SEO_NOINDEX_REINSTATEMENT_SLUGS content hash {digest} != expected "
            f"{NOINDEX_REINSTATEMENT_SLUG_SHA256} -- an undeclared edit to the set, or the pinned "
            f"constant is stale"
        )

    expected = {f"/{slug}-cpa-license-reinstatement/" for slug in reinstatement_slugs} | NOINDEX_APP_AUTH_ALLOWLIST
    if today > year_end_target_date:
        expected.add(f"/{year_end_slug}/")
    actual = _noindex_paths(html_files, docs_dir)

    if not actual:
        return errors + [
            "[NOINDEX-GATE] found ZERO noindexed built pages -- noindex-detection is measuring "
            "nothing and must be repaired, not silently skipped"
        ]

    missing = sorted(expected - actual)
    extra = sorted(actual - expected)
    if missing:
        errors.append(
            f"[NOINDEX-GATE] {len(missing)} page(s) expected to be noindexed but are not (or weren't "
            f"built): {', '.join(missing)}"
        )
    if extra:
        errors.append(
            f"[NOINDEX-GATE] {len(extra)} page(s) are noindexed but not in the intended set -- a page "
            f"may have been silently de-indexed: {', '.join(extra)}"
        )
    return errors


def check_year_end_page_no_raw_enum_tokens(
    docs_dir: Path, repo_root: Path, year_end_slug: str | None = None
) -> list[str]:
    """YE-4 (AuditLab/Orchestrator, 2026-10-02): the year-end page's KS/MD
    individual-licence cells must show cycle_description's human text,
    never the raw renewal_pattern machine token -- Maryland's own value is
    literally the string "other", which would otherwise render as-is to a
    customer. Derives the full set of renewal_pattern values straight from
    data/cpa_deadlines.json rather than hardcoding them, so a future state
    added with a new pattern name is covered automatically. Scoped to this
    one page, not site-wide -- a few of these tokens (e.g. "other") are
    ordinary English words and would false-positive against unrelated
    prose elsewhere on the site."""
    if year_end_slug is None:
        sys.path.insert(0, str(repo_root))
        try:
            import generate as generate_module
        except ImportError:
            return [
                "[YE-GATE] generate.py could not be imported -- this check is measuring nothing "
                "and must be repaired, not silently skipped"
            ]
        year_end_slug = generate_module.YEAR_END_PAGE_SLUG

    page_path = docs_dir / year_end_slug / "index.html"
    if not page_path.exists():
        return [f"[YE-GATE] {page_path} not found -- did generate.py run?"]

    cpa_path = repo_root / "data" / "cpa_deadlines.json"
    records = json.loads(cpa_path.read_text(encoding="utf-8"))["records"]
    tokens = sorted({r["renewal_pattern"] for r in records if r.get("renewal_pattern")})
    if not tokens:
        return ["[YE-GATE] parsed ZERO renewal_pattern values from data/cpa_deadlines.json -- this "
                "check is measuring nothing and must be repaired."]

    text = page_path.read_text(encoding="utf-8")
    errors = []
    for token in tokens:
        if re.search(rf"\b{re.escape(token)}\b", text):
            errors.append(
                f"[YE-GATE] raw renewal_pattern token {token!r} appears verbatim on the year-end "
                "page -- a machine enum value leaked into customer-facing copy, use "
                "cycle_description instead"
            )
    return errors


def check_sitemap_completeness(html_files: list[Path], docs_dir: Path) -> list[str]:
    """AuditLab CRAWL-2 (LOW, 2026-08-07): the third hand-maintained-list
    decay found in ~24 hours (after CRAWL-1's /terms/ omission and RETAIN-1's
    deletion-loop gap) -- build_sitemap() adds each new standalone page from
    a hardcoded literal list, and /roadmap/ was forgotten the same way
    /terms/ was. Same fix shape as RETAIN-1: don't just add the one missing
    entry, assert the invariant so the NEXT omission fails the gate instead
    of waiting for another live audit to find it.

    Checks both directions: every built page without a noindex meta tag
    must appear in sitemap.xml (a page nobody can find via the sitemap is
    an SEO gap), and every sitemap.xml entry must resolve to a real built
    page (a dead sitemap entry wastes crawl budget on a 404)."""
    sitemap_path = docs_dir / "sitemap.xml"
    if not sitemap_path.exists():
        return ["[SITEMAP] docs/sitemap.xml not found -- did generate.py run?"]

    sitemap_urls = set(SITE_BASE_URL_RE.findall(sitemap_path.read_text(encoding="utf-8")))
    # /path/ from a URL like https://deadline-radar.com/path/
    sitemap_paths = {re.sub(r"^https?://[^/]+", "", u) for u in sitemap_urls}

    all_index_paths: set[str] = set()
    for f in html_files:
        if f.name != "index.html":
            continue
        rel = f.relative_to(docs_dir).parent.as_posix()
        all_index_paths.add("/" if rel == "." else f"/{rel}/")
    indexable_paths = all_index_paths - _noindex_paths(html_files, docs_dir)

    # GATE-11 (AuditLab, 2026-08-22): both sides of this comparison are
    # derived sets -- a URL-regex or noindex-detection change that empties
    # either one would make `missing`/`dead` trivially empty too, passing
    # silently on a check that has stopped comparing anything real.
    if not sitemap_paths:
        return ["[SITEMAP] parsed ZERO URLs out of sitemap.xml -- SITE_BASE_URL_RE's shape or the "
                "sitemap format changed, and this check is measuring nothing and must be repaired."]
    if not indexable_paths:
        return ["[SITEMAP] found ZERO indexable built pages (every index.html is noindex, or none "
                "exist) -- this check is measuring nothing and must be repaired."]

    missing = sorted(indexable_paths - sitemap_paths)
    dead = sorted(sitemap_paths - indexable_paths)

    errors = []
    if missing:
        errors.append(
            f"[SITEMAP] {len(missing)} indexable page(s) built but missing from sitemap.xml: {', '.join(missing)}"
        )
    if dead:
        errors.append(
            f"[SITEMAP] {len(dead)} sitemap.xml entr(y/ies) point at no built page: {', '.join(dead)}"
        )
    return errors


def _blank_strings_and_comments(text: str, keep_strings: bool = False) -> str:
    """AuditLab GUARD-1 (2026-08-20): the original `_strip_ts_comments()`
    doesn't understand string literals, so a `/*`/`*/`/`//`-shaped sequence
    INSIDE a string confuses it two ways -- a live comment-shaped iCalendar
    PRODID ('PRODID:-//Deadline-Radar//...', real code already in
    worker/src/ics.ts) can truncate a real check off the end of a `//`
    match (false alarm on correct code), and a string literal containing
    both `/*` and `*/` (e.g. two separate `const pattern = "/*"` / `const
    closer = "*/"` string constants) can make the block-comment regex
    swallow everything between them -- including a real sendEmail()
    call -- making the whole function INVISIBLE to a guard, worse than a
    false pass since nothing hints anything was skipped. Also closes
    GUARD-1's case E: a bare identifier like `demo_locked` mentioned inside
    an ordinary string ("demo_locked handled upstream") read as a real code
    reference to a substring search.

    The first version of this fix ran string-blanking and comment-stripping
    as two SEPARATE sequential passes (string-blank, then the existing
    `_strip_ts_comments`) -- and that was itself broken by the identical
    class of bug it was fixing: a `//` comment containing an apostrophe
    ("...became demo_locked and confirm it after, same 'don't trust an
    earlier gate alone' posture...", real prose already in
    worker/src/index.ts) was misread as OPENING a string literal by the
    string-blanking pass, which then ran to the NEXT apostrophe anywhere
    later in the file, silently swallowing the real `if (firm.demo_locked)`
    check that comment sits directly above. Caught by testing this fix
    against the live codebase before shipping, not by the fix's own design
    -- proof that two passes over an ambiguous grammar (comments can
    contain quote characters, strings can contain comment-opener
    characters) can't be ordered correctly no matter which runs first.

    This function is the corrected single-pass tokenizer: walks the text
    once, character by character, and handles whichever construct -- a
    string/template literal or a `//`/`/* */` comment -- actually opens at
    the current position, so the other's delimiter characters occurring
    INSIDE it are never misinterpreted. String/template contents are
    blanked (space-for-char, newlines kept); comments are removed entirely
    (newlines kept for block comments so line-based reporting elsewhere
    stays accurate). Not a real tokenizer -- template literal `${...}`
    interpolations are blanked along with the rest of the template rather
    than parsed, which is conservative (a real code reference inside one is
    missed, never fabricated).

    `keep_strings=True` copies string/template contents through verbatim
    and only removes comments -- what `_strip_ts_comments()` needs (GATE-69).

    GATE-132 (AuditLab 2026-11-19): regex literals are a third construct. With
    no regex branch, a quote inside one (`/"/g`) flipped string state and a
    `//` inside one (`/^https:\\/\\//`) deleted the rest of the line as a
    comment -- the second in BOTH modes. A `/` now opens a regex where
    `_ts_lex_lines` would (same prev-char/keyword/postfix rule, COPY-64 G4);
    its body is blanked like a string unless `keep_strings`. A regex that
    hits a newline before its closing `/` was a division after all: the `/`
    is emitted as code and the walk resumes after it. Templates now track
    `${}` depth like `_ts_lex_lines` (a nested template inside an
    interpolation used to close the outer one, which only went unnoticed
    because nothing in the "code" between could open a regex). With
    `keep_strings=True` the output is byte-identical to `_ts_lex_lines` joined
    on newlines (pinned by test); without it, every char equals that output or
    is a space."""
    def lit(s):
        return s if keep_strings else "".join("\n" if ch == "\n" else " " for ch in s)

    out = []
    i, n = 0, len(text)
    state = "code"          # code | tpl
    stack = []              # brace depth per open `${` (as in _ts_lex_lines)
    prev = ""               # last significant code char ("a" after a literal)
    word = ""               # last identifier in code
    postfix = False         # prev is a postfix `!`/`++`/`--`, so `/` divides
    prev_postfix_base = False
    while i < n:
        c = text[i]
        nx = text[i + 1] if i + 1 < n else ""
        if state == "tpl":
            if c == "\\" and nx:
                out.append(lit(text[i : i + 2]))
                i += 2
            elif c == "`":
                out.append(lit(c))
                i += 1
                state, prev, word, postfix = "code", "a", "", False
            elif c == "$" and nx == "{":
                out.append(lit("${"))
                i += 2
                stack.append(0)
                state, prev, word, postfix = "code", "{", "", False
            else:
                out.append(lit(c))
                i += 1
            continue
        # code: top level, or inside a `${}` interpolation (blanked with its
        # template unless keep_strings -- the documented conservatism above)
        hide = bool(stack) and not keep_strings
        if c == "/" and nx == "/":
            i += 2
            while i < n and text[i] != "\n":
                i += 1
            continue
        if c == "/" and nx == "*":
            i += 2
            while i < n and not (text[i] == "*" and i + 1 < n and text[i + 1] == "/"):
                out.append("\n" if text[i] == "\n" else "")
                i += 1
            i += 2
            continue
        if c == "/" and not postfix and (
                prev == "" or prev in _TS_REGEX_PREV_CHARS
                or (prev.isalnum() and word in _TS_REGEX_PREV_WORDS)):
            j, in_class = i + 1, False
            while j < n and text[j] != "\n":
                cj = text[j]
                if cj == "\\" and j + 1 < n and text[j + 1] != "\n":
                    j += 2
                    continue
                if cj == "/" and not in_class:
                    break
                if cj == "[":
                    in_class = True
                elif cj == "]":
                    in_class = False
                j += 1
            if j < n and text[j] == "/":
                body = lit(text[i + 1 : j])
                out.append(lit(text[i : j + 1]) if hide else "/" + body + "/")
                i = j + 1
                prev, word, postfix = "a", "", False
                continue
            # no closing `/` on this line: a division after all, emitted as code
        if c in ("'", '"'):
            j = i + 1
            while j < n:
                if text[j] == "\\" and j + 1 < n:
                    j += 2
                    continue
                if text[j] == c:
                    j += 1
                    break
                j += 1
            out.append(lit(text[i:j]))
            i = j
            prev, word, postfix = "a", "", False
            continue
        if c == "`":
            out.append(lit(c))
            i += 1
            state = "tpl"
            continue
        if c == "{" and stack:
            stack[-1] += 1
        elif c == "}" and stack:
            if stack[-1] == 0:
                stack.pop()
                out.append(lit(c))
                i += 1
                state = "tpl"
                continue
            stack[-1] -= 1
        if not c.isspace():
            operand = ((prev.isalnum() or prev in "_$)]")
                       and not (prev.isalnum() and word in _TS_REGEX_PREV_WORDS))
            if c == "!":
                postfix = operand
            elif c in "+-" and i > 0 and text[i - 1] == c and prev == c:
                postfix = prev_postfix_base
            else:
                postfix = False
            if c in "+-":
                prev_postfix_base = operand
            if c.isalnum() or c in "_$":
                word = word + c if (prev.isalnum() or prev in "_$") else c
            prev = c
        out.append(lit(c) if hide else c)
        i += 1
    return "".join(out)


def _is_constant_zero(expr: str) -> bool:
    """True if `expr` is a bare `0`, alone or ANDed in, so it can never be truthy.

    GATE-109 (SecurityLab, filed as GATE-108, 2026-11-07): this was a regex for
    `0` followed by `&&` or end of string, which also matched the right operand
    of `x > 0`, `x || 0` and `a ? b : 0`. That blanked live blocks, 26 functions
    in worker/src, and hid handleFirmRuleChangeNotify's send from the DEMO-EMAIL
    check. Reads the condition's structure instead, so a comparison is never dead."""
    e = _strip_enclosing_parens(expr.strip()).strip()
    while e.startswith("!!"):
        e = _strip_enclosing_parens(e[2:].strip()).strip()
    disjuncts = _split_top_level(e, "||")
    if len(disjuncts) > 1:
        return all(_is_constant_zero(d) for d in disjuncts)
    conjuncts = _split_top_level(e, "&&")
    if len(conjuncts) > 1:
        return any(_is_constant_zero(c) for c in conjuncts)
    return e == "0"


def _condition_is_constant_false(cond: str) -> bool:
    """True if an `if(...)` condition string is a literal-false short-circuit
    (`false`, `false && x`, `x && false`, `!true`, `!1`) rather than a real
    comparison (`x === false`, `x !== false`) -- the latter is legitimate
    code that happens to compare against the boolean literal and must not
    be treated as dead. Strips `===`/`!==`/`==`/`!=` comparisons against
    `false` first, then checks whether a bare `false`/`!true`/`!1` remains.

    AuditLab GUARD-1 follow-up (2026-08-20, adversarial mutation testing
    against the shipped fix): `!true` and `!1` are the same constant-false
    short-circuit as `false`/`0`, one negation away, and weren't
    recognised -- `if (!true) { if (firm.demo_locked) return; }` and
    `if (!true) { checkRateLimit(...) }` both still passed. Confirmed
    real code uses bare negated variables (`!allowed`) legitimately, so
    only the LITERAL `!true`/`!1` forms are treated as dead, never a
    negated identifier."""
    stripped = re.sub(r"[=!]==?\s*false\b", "", cond)
    stripped = re.sub(r"\bfalse\s*[=!]==?", "", stripped)
    if re.search(r"\bfalse\b", stripped):
        return True
    if _is_constant_zero(cond):
        return True
    if re.search(r"(?<![!\w])!\s*true\b", cond):
        return True
    if re.search(r"(?<![!\w])!\s*1\b(?!\d)", cond):
        return True
    return False


def _find_if_conditions(text: str) -> list[tuple[str, int, int]]:
    """Yields (condition_text, if_keyword_start, index_just_past_the_close_paren)
    for every `if (...)` in text, using balanced-paren matching -- NOT the
    naive `if\\s*\\(([^)]*)\\)` regex every caller in this file used to use,
    which stops at the FIRST `)` and mis-extracts as soon as the condition
    contains a nested call.

    AuditLab GUARD-1 follow-up (2026-08-20, adversarial mutation testing):
    demonstrated `if (ok(a, b) && firm.demo_locked)` -- the naive regex
    captures only `ok(a, b`, so the real `demo_locked` flag falls OUTSIDE
    the captured condition and correctly-guarded code gets flagged as a
    violation. Not firing today against the live tree, but it silently
    constrains how a future guard may legally be written (a function call
    before the flag in the same condition breaks the gate on working
    code) -- exactly the kind of false-positive that makes a gate get
    disabled or ignored, which is its own path back to GUARD-1's original
    problem."""
    results = []
    n = len(text)
    for m in re.finditer(r"if\s*\(", text):
        start = m.end() - 1
        depth = 0
        i = start
        while i < n:
            if text[i] == "(":
                depth += 1
            elif text[i] == ")":
                depth -= 1
                if depth == 0:
                    break
            i += 1
        if i >= n:
            continue
        results.append((text[start + 1 : i], m.start(), i + 1))
    return results


def _split_top_level(cond: str, operator: str) -> list[str]:
    """Split `cond` on every occurrence of `operator` (`&&` or `||`) that
    sits at paren/bracket/brace depth 0 -- a sub-expression's own use of the
    OTHER operator, one level deeper, is never split on. `(!x || y) && z`
    split on `&&` yields `["(!x || y)", " z"]`, never touching the `||`
    inside the group."""
    parts: list[str] = []
    depth = 0
    i = 0
    n = len(cond)
    start = 0
    op_len = len(operator)
    while i < n:
        ch = cond[i]
        if ch in "([{":
            depth += 1
        elif ch in ")]}":
            depth -= 1
        elif depth == 0 and cond[i : i + op_len] == operator:
            parts.append(cond[start:i])
            i += op_len
            start = i
            continue
        i += 1
    parts.append(cond[start:])
    return parts


def _strip_enclosing_parens(s: str) -> str:
    """Repeatedly strips a single balanced paren pair that wraps the ENTIRE
    string (`(!x.y)` -> `!x.y`, `((a))` -> `a`), never a pair that merely
    happens to open at the start and close at the end without spanning the
    whole thing (`(a) && (b)` is not touched -- that string doesn't even
    reach here as one fragment, but this guards the same mistake for a
    single fragment like `(a).b(c)`, where the first `(` closes long before
    the final `)`)."""
    s = s.strip()
    while s.startswith("(") and s.endswith(")"):
        depth = 0
        wraps_whole = True
        for idx, ch in enumerate(s):
            if ch == "(":
                depth += 1
            elif ch == ")":
                depth -= 1
                if depth == 0 and idx != len(s) - 1:
                    wraps_whole = False
                    break
        if not wraps_whole:
            break
        s = s[1:-1].strip()
    return s


# SecurityLab N2 (2026-09-23, GATE-25 residual gap): the object a
# demo_locked/is_test_tenant reference is checked ON must be one of the
# objects this codebase actually uses for the firm being acted on --
# otherwise `!otherFirm.is_test_tenant` (right flag, wrong object) passes a
# check that protects nothing. Originally enumerated from only the
# direct-wrap (email-send) call sites; AuditLab GATE-29 (2026-09-23) added
# `_is_pure_positive_atom()` for the containment branch and its first real
# run found `signoutFirm` (handleFirmSignOutOtherDevices's own local name
# for the firm being acted on) missing -- re-enumerated from BOTH shapes
# across BOTH gates this time (every function in worker/src with a live
# demo_locked/is_test_tenant condition feeding either
# check_demo_locked_email_coverage or check_demo_locked_mutation_coverage),
# not guessed. No call site uses a `sub`-rooted path today -- if one is
# added later for a genuinely new principal type, add it here explicitly
# rather than widening the pattern to accept any identifier.
_GUARD_OBJECT_ALLOWLIST = ("firm", "session.firm", "firmInfo", "signoutFirm")


def _is_pure_negation_atom(fragment: str, flag: str) -> bool:
    """True if `fragment` -- one top-level `&&` conjunct of a send
    condition -- is NOTHING BUT a negated reference to `flag` on an
    allowlisted firm object, with no top-level `||` surviving inside it once
    enclosing parens are stripped.

    SecurityLab N1/N3 (2026-09-23): `_condition_guards_flag()` used to
    presence-test the `!` anywhere in the whole condition string, so
    `(!is_test_tenant || is_admin)` and `(!is_test_tenant || 2)` both read as
    "negation present" even though the disjunction means the send fires
    whenever the OTHER side is truthy, regardless of the flag. A negation
    only genuinely blocks the send when it is ANDed at the top level with
    everything else (AND requires every conjunct true, so `!flag` being one
    of them forces flag=false whenever the whole condition is true) -- an OR
    provides no such guarantee. This checks exactly that, structurally, with
    no literal-truthiness enumeration (`_condition_is_constant_true()`'s old
    job, now unnecessary and removed: ANY top-level `||` inside the
    conjunct is disqualifying, whatever is on its other side).

    SecurityLab N2: the object the negation is checked on must be the one
    the send actually goes out for -- see `_GUARD_OBJECT_ALLOWLIST`."""
    atom = _strip_enclosing_parens(fragment)
    if len(_split_top_level(atom, "||")) > 1:
        return False
    m = re.fullmatch(r"!\s*\(*\s*([\w$]+(?:\??\.[\w$]+)*)\s*\)*", atom)
    if not m:
        return False
    path = m.group(1)
    if path != flag and not path.endswith("." + flag):
        return False
    obj = path[: -(len(flag) + 1)].rstrip("?") if path != flag else ""
    return obj in _GUARD_OBJECT_ALLOWLIST


def _is_pure_positive_atom(fragment: str, flag: str) -> bool:
    """AuditLab GATE-29 (2026-09-23): the exact dual of
    `_is_pure_negation_atom()`, for the CONTAINMENT branch (an early-exit/
    403 guard placed BEFORE the protected call, e.g. `if (COND) { 403 }`).
    Safety there requires `flag ⟹ COND` -- COND must be true whenever the
    flag is, so the guard always fires and blocks the protected call from
    ever being reached. That holds when `flag` is a pure positive atom
    among COND's top-level `||` disjuncts (`flag`, or `flag || X`: either
    way `flag=true` forces that disjunct, hence COND, true) but NOT when
    `flag` is ANDed with anything (`flag && X`: `flag=true, X=false` makes
    that whole disjunct false, so COND can be false and the guard can be
    skipped even though the flag is set) -- `_is_pure_negation_atom()`'s
    `&&`-vs-`||` logic, mirrored. `flag in cond` (the old check) accepted
    all three shapes; mutation-proven (AuditLab, `runRuleChangeAlertPass`
    and 24 other real containment guards) that the AND-weakened shape
    passes the gate clean while structurally not protecting anything.
    Same `\\b`-anchored atom match as the negation sibling also closes
    GATE-29b (a renamed flag like `demo_lockedX` no longer substring-matches)."""
    atom = _strip_enclosing_parens(fragment)
    if len(_split_top_level(atom, "&&")) > 1:
        return False
    m = re.fullmatch(r"\(*\s*([\w$]+(?:\??\.[\w$]+)*)\s*\)*", atom)
    if not m:
        return False
    path = m.group(1)
    if path != flag and not path.endswith("." + flag):
        return False
    obj = path[: -(len(flag) + 1)].rstrip("?") if path != flag else ""
    return obj in _GUARD_OBJECT_ALLOWLIST


def _find_if_blocks(text: str) -> list[tuple[str, str]]:
    """Yields (condition_text, block_text) for every `if (...) { ... }` OR
    bodyless `if (...) stmt;` in text, via the same balanced-paren/
    balanced-brace walk `_strip_dead_if_false_blocks()` already uses.
    Bodyless is INCLUDED here (unlike that function, which explicitly defers
    it) -- real guards in this codebase use it (scheduler.ts's
    `if (firmInfo?.demo_locked) continue;`), and `_condition_guards_flag()`
    needs to see that block text (`continue;`) to tell an early-exit from a
    combined send-guarding condition. Capturing a bodyless statement just
    reads to the next top-level `;`, which is exactly this codebase's real
    shape (a single `continue`/`return ...`), not general statement parsing."""
    results = []
    n = len(text)
    for m in re.finditer(r"if\s*\(", text):
        cond_start = m.end() - 1
        depth = 0
        k = cond_start
        while k < n:
            if text[k] == "(":
                depth += 1
            elif text[k] == ")":
                depth -= 1
                if depth == 0:
                    break
            k += 1
        if k >= n:
            continue
        cond = text[cond_start + 1 : k]
        after_paren = k + 1
        brace_m = re.match(r"\s*\{", text[after_paren:])
        if brace_m:
            brace_start = after_paren + brace_m.end() - 1
            depth = 0
            j = brace_start
            while j < n:
                if text[j] == "{":
                    depth += 1
                elif text[j] == "}":
                    depth -= 1
                    if depth == 0:
                        break
                j += 1
            block_end = j + 1 if j < n else n
            results.append((cond, text[brace_start:block_end]))
        else:
            semi = text.find(";", after_paren)
            block_end = semi + 1 if semi != -1 else after_paren
            results.append((cond, text[after_paren:block_end]))
    return results


def _condition_guards_flag(
    cond: str, block: str, flag: str, protected_substrings: tuple[str, ...] = ("sendEmail(",)
) -> bool:
    """True if this `if (cond) { block }` (or bodyless `if (cond) stmt;`)
    genuinely keeps a firm/session where `flag` is true from reaching a
    protected call (default `sendEmail(`; callers guarding a different
    action -- e.g. a mutating `store.*(` call -- pass their own
    `protected_substrings`), for any of the shapes this codebase actually
    uses: a standalone early-exit, an if/else-if/else chain that sets a
    `reason`/403s and skips the protected call elsewhere, or a combined
    condition wrapping the protected call directly.

    SecurityLab (2026-09-23, GATE send-exclusion polarity finding) +
    AuditLab GATE-25 (2026-09-23, two extensions, Orchestrator GO): the
    prior version required only that `flag`'s NAME appear somewhere in a
    live (non-constant-false) if() condition, with no regard for polarity or
    for whether that if is the one actually guarding the protected call.
    Real weakenings that passed clean: a dropped `!` in a condition that
    directly wraps the protected call (inverts to "only flagged firms/rows
    get through"); an OR-true short-circuit (`(is_test_tenant || true)`,
    always enters regardless of the flag); and -- GATE-25's own new
    evidence -- a stray `!` ADDED to a positive early-exit/403 guard
    (`if (!session.firm.demo_locked) { 403 }`), which blocks REAL firms and
    lets flagged ones through. That last shape is the dominant convention in
    this codebase (11 of 13 email senders, 33 of 36 mutation guards) and the
    original GO's literal "require negation" wording would have broken all
    of them -- AuditLab's recommended fix, applied here, is
    negation-IFF-containment: a NEGATED reference is required exactly when
    `block` contains the protected call (this condition directly wraps it),
    and a genuinely POSITIVE (non-negated) reference is required exactly
    when it doesn't (this condition exits/blocks before the protected call,
    reached elsewhere) -- both real conventions pass, either a dropped OR an
    added `!` fails.

    SecurityLab N1-N3 (2026-09-23, residual gaps in the fix above): the
    direct-wrap branch's negation check was still a bare presence test
    anywhere in `cond`, so `(!is_test_tenant || is_admin)`,
    `!otherFirm.is_test_tenant`, and `(!is_test_tenant || 2)` all read as
    "negated" while none of them actually stop the send. Replaced with
    `_is_pure_negation_atom()` per top-level `&&` conjunct -- see its own
    docstring for why AND (not OR) is the only shape that structurally
    guarantees the flag is false whenever the condition is true, and why the
    object matters (N2).

    AuditLab GATE-29/29b (2026-09-23): the CONTAINMENT branch (below) still
    had the pre-N1 bare-presence bug, just on its own dual shape --
    `flag in cond` accepted `(flag && X)`, which does NOT guarantee the
    guard fires whenever the flag is set (see `_is_pure_positive_atom()`'s
    own docstring), and accepted a substring match like `demo_lockedX`.
    Replaced with `_is_pure_positive_atom()` per top-level `||` disjunct --
    the exact mirror of the direct-wrap branch's `&&`-conjunct rule."""
    if any(marker in block for marker in protected_substrings):
        return any(_is_pure_negation_atom(c, flag) for c in _split_top_level(cond, "&&"))
    negated = bool(re.search(r"!\s*\(*\s*(?:[\w$]+\.)*" + re.escape(flag) + r"\b", cond))
    if negated:
        return False
    return any(_is_pure_positive_atom(d, flag) for d in _split_top_level(cond, "||"))


def _strip_dead_if_false_blocks(text: str) -> str:
    """AuditLab GUARD-1 (2026-08-20): a guard's own invariant check can be
    neutralised by wrapping it in dead code -- `if (false) { if
    (firm.demo_locked) return; }` -- and a bare substring search still
    finds the token, passing clean with the real call left fully live.
    Balanced-brace-walks every `if (<condition>) { ... }` block whose
    condition contains a literal `false` (or a bare `0` ANDed in / alone),
    and blanks that block's contents (newlines kept, so line-based error
    reporting elsewhere stays accurate) before any caller searches the body
    for a token -- so a check buried inside dead code no longer counts as
    real coverage. Deliberately narrow (constant-false conditions only, not
    general dead-code elimination): this is the exact shape demonstrated
    live, and a full control-flow solver is the "full TS parsing is
    overkill" AuditLab itself ruled out."""
    out = []
    i = 0
    n = len(text)
    if_re = re.compile(r"if\s*\(")
    while i < n:
        m = if_re.search(text, i)
        if not m:
            out.append(text[i:])
            break
        cond_start = m.end() - 1
        depth = 0
        k = cond_start
        while k < n:
            if text[k] == "(":
                depth += 1
            elif text[k] == ")":
                depth -= 1
                if depth == 0:
                    break
            k += 1
        if k >= n:
            out.append(text[i:])
            break
        cond = text[cond_start + 1 : k]
        after_paren = k + 1
        brace_m = re.match(r"\s*\{", text[after_paren:])
        if not brace_m:
            # Bodyless `if (cond) statement;` -- not this function's shape
            # (it only blanks braced blocks); leave it for the caller's own
            # condition-level check via _find_if_conditions() instead.
            out.append(text[i:after_paren])
            i = after_paren
            continue
        is_dead = _condition_is_constant_false(cond)
        brace_start = after_paren + brace_m.end() - 1
        depth = 0
        j = brace_start
        while j < n:
            if text[j] == "{":
                depth += 1
            elif text[j] == "}":
                depth -= 1
                if depth == 0:
                    break
            j += 1
        block_end = j + 1 if j < n else n
        if is_dead:
            out.append(text[i : m.start()])
            dead_slice = text[m.start() : block_end]
            out.append(re.sub(r"[^\n]", " ", dead_slice))
        else:
            out.append(text[i:block_end])
        i = block_end
    return "".join(out)


def _strip_ts_comments(text: str) -> str:
    """Comment-stripped, string-intact TS/JS text, for guards whose substring
    search must ignore a comment that merely NAMES a function (2026-08-07:
    "...checkRateLimit()'s `ip` parameter..." in prose read as a real call)
    but must still see string contents (check_mutating_get_coverage()'s DML
    regex matches SQL inside `.prepare("...")` literals).

    AuditLab/SecurityLab GATE-69 (LOW, 2026-10-24): this name was defined
    twice -- a regex version here with a `(?<!:)` URL guard, and a second
    regex version further down without it. Python binds the later `def`, so
    the guarded copy was dead and the live one erased everything after an
    in-string `https://` (`const u = "https://x/p"; await store.write(x);`
    lost the call). Both regex copies are gone; this delegates to the
    single-pass tokenizer, which knows a `//` inside a string is not a
    comment. Every guard gating a security/billing invariant should still
    use `_blank_strings_and_comments()` (strings blanked too)."""
    return _blank_strings_and_comments(text, keep_strings=True)


_EMAIL_TRANSPORT_SCOPE_MARKERS: tuple[str, ...] = (
    # SendGrid was fully removed 2026-09-23 (Orchestrator directive, Devin:
    # "Replace SendGrid completely") -- its host stays in this list
    # deliberately, as a permanent guard against anyone ever re-adding a
    # direct SendGrid call, not because it's expected to appear.
    "api.sendgrid.com",
    "api.resend.com",
)


def check_email_transport_scope(repo_root: Path) -> list[str]:
    """SecurityLab SEND-1 (LOW-MED, 2026-09-23): every send-exclusion gate in
    this file (`check_demo_locked_email_coverage()` and its mutation
    sibling) finds senders by the literal string `sendEmail(` --
    invisible to a code path that calls a transport API directly. Live
    proof, not hypothetical: `bf8bd300b` (a Devin-approved, token-gated,
    single-recipient diagnostic route, deployed and reverted within a
    minute) called `fetch("https://api.sendgrid.com/v3/mail/send", ...)`
    straight from `index.ts`, bypassing `demo_locked`/`is_test_tenant`
    exclusion, `EMAIL_ALLOWLIST`, and the daily send cap entirely -- and
    both send-exclusion gates scored it 0 errors.

    `sendEmail()` (renamed from `sendViaSendGrid()` when SendGrid was fully
    removed, 2026-09-23) in `worker/src/sender.ts` is the ONLY place
    allowed to reach either provider: assert that no OTHER file under
    `worker/src` contains the literal provider host. This is deliberately
    a blunt, file-scoped assertion
    (not a call-graph analysis) -- cheap and decidable, which is the same
    tradeoff every sibling gate in this file makes, and it is exactly what
    would have caught `bf8bd300b` pre-ship (see the selftest control in
    `main()`/the test harness that exercises this function with a fixture
    matching that commit's shape).

    Deliberately searches the RAW, unstripped source -- no comment removal
    and no string blanking. Two reasons, both proven while building this
    check, not assumed: (1) `_blank_strings_and_comments()` blanks the
    CONTENTS of string literals, and `bf8bd300b`'s own leak lived entirely
    inside one (`fetch("https://api.sendgrid.com/...")`) -- blanking
    strings first erases the exact evidence this check exists to find; (2) a
    naive standalone block-comment-stripping regex, tried first
    here, silently swallowed a 195KB span of REAL code in `index.ts`
    including a freshly-injected `bf8bd300b`-shaped fixture -- the same
    string/comment-ambiguity failure `_blank_strings_and_comments()`'s own
    docstring describes, just reproduced in a second, simpler function
    instead of avoided. Re-verified (2026-09-23, SendGrid-removal pass) that
    no other file under `worker/src` mentions either provider host even in
    a comment, so scanning raw text carries no live false-positive risk; if
    a future comment ever legitimately names one of these markers in prose,
    that is a one-line rewording, not a reason to reach for either broken
    alternative."""
    worker_src = repo_root / "worker" / "src"
    if not worker_src.exists():
        print("  (skipping email-transport-scope check -- worker/ tree not present in this checkout)")
        return []
    errors = []
    for ts_file in sorted(worker_src.rglob("*.ts")):
        if ts_file.name == "sender.ts":
            continue
        body = ts_file.read_text(encoding="utf-8")
        for marker in _EMAIL_TRANSPORT_SCOPE_MARKERS:
            if marker in body:
                line_no = body[: body.index(marker)].count("\n") + 1
                errors.append(
                    f"[SEND-1][{ts_file.name}:{line_no}] '{marker}' appears outside "
                    "worker/src/sender.ts -- only sendEmail() (sender.ts) may reach "
                    "an email provider. A direct call here bypasses demo_locked/"
                    "is_test_tenant exclusion, EMAIL_ALLOWLIST, and the daily send cap "
                    "entirely, invisible to check_demo_locked_email_coverage(). Route the "
                    "send through sendEmail() instead."
                )
    return errors


class TempExemption(NamedTuple):
    """SecurityLab TEMP-1 (LOW-MED, 2026-09-23): every `allowlisted = {name:
    reason}` dict in this file (send-exclusion, mutation-exclusion, rate-
    limit) is PERMANENT by construction -- there was no way to add an
    entry that expires, so this session's own temporary Resend-cutover-
    test-send exemption (`ff49b26c7`, keyed to `routeRequest`, the
    1052-line top-level dispatcher) had to rely on a human remembering to
    remove it later, same shape as the 2026-08-18 admin-digest incident
    (`worker/src/env.ts`'s own comment: a "HELD pending review" prose note
    "ran on every cron tick for 8 days anyway, because nothing in the code
    actually checked it"). The reverse-direction stale-allowlist check
    below (an entry for a function that no longer exists) does NOT catch
    this shape either: `routeRequest` itself never goes away, so an entry
    keyed to it survives forever regardless of whether the route inside it
    is still there.

    A dict value that is a plain `str` is a PERMANENT entry (unchanged
    behavior). A value that is a `TempExemption` is honored only through
    `expires` (`YYYY-MM-DD`, inclusive) -- once real wall-clock `date.today()`
    passes it, `_allowlist_covers()` below stops treating the entry as
    covering anything, and the gate fails with a message naming exactly
    what expired and why, rather than silently granting the exemption
    forever. Use this for any entry added for a specific, time-bounded
    reason (a live test, a migration window) -- a permanent structural
    exemption (front-door-gated, hardcoded operator recipient, etc.) stays
    a plain string."""

    reason: str
    expires: str


def _allowlist_covers(
    allowlisted: dict[str, "str | TempExemption"], name: str, today: date | None = None
) -> tuple[bool, str | None]:
    """Shared by every `allowlisted = {name: reason}` gate in this file
    (SecurityLab TEMP-1). Returns `(True, None)` when `name` permanently or
    still-validly covers the finding it would otherwise raise; `(False,
    None)` when `name` simply isn't in the allowlist at all (the caller's
    existing not-covered message applies unchanged); `(False, error)` when
    `name` IS in the allowlist but its `TempExemption` has expired (or its
    `expires` string doesn't even parse as a date) -- the caller should
    raise `error` instead of its normal message, so an expired temporary
    exemption fails loudly and specifically, not as an ordinary missing-
    coverage finding that could read as "nobody ever exempted this."""
    if name not in allowlisted:
        return False, None
    entry = allowlisted[name]
    if isinstance(entry, str):
        return True, None
    if today is None:
        today = date.today()
    try:
        expiry = date.fromisoformat(entry.expires)
    except ValueError:
        return False, (
            f"[TEMP-EXPIRY] allowlist entry for {name!r} has an unparseable expiry "
            f"{entry.expires!r} (must be YYYY-MM-DD) -- fix the date or make this a permanent "
            "string entry if that's what's actually meant"
        )
    if today > expiry:
        return False, (
            f"[TEMP-EXPIRY] allowlist entry for {name!r} expired on {entry.expires} "
            f"({entry.reason}) -- it no longer exempts anything. Remove the exemption together "
            "with whatever it was covering for, or if it's still genuinely needed, extend "
            "`expires` deliberately (never let it pass silently by not noticing)"
        )
    return True, None


def check_demo_locked_email_coverage(repo_root: Path) -> list[str]:
    """AuditLab DEMO-4 (MEDIUM, 2026-08-07): the 4th sibling-decay in ~24
    hours -- an invariant (session-authenticated handlers that email a
    roster-controlled/attacker-suppliable address must skip the send for
    demo_locked firms) enforced ad hoc, nothing asserting it. Without this,
    "one new roster-email feature away from reopening" per AuditLab's own
    framing, since roster-email features have shipped several times a day
    this session.

    AuditLab DEMO-5 (MEDIUM, 2026-08-07): this guard originally scanned
    ONLY `async function handle*` in index.ts -- exactly the scope of the
    finding it was built from, which is exactly how the four decay classes
    in this file all started. The reminder cron (worker/src/scheduler.ts)
    also calls sendEmail() with no demo_locked check and this guard
    did not catch it. Broadened to every function (any name, async or not)
    in every worker/src/*.ts file -- the invariant is "does this function
    send to a roster-derived address," which has nothing to do with what
    the function is named or which file it lives in.

    Source-scanned (balanced-brace parse), not imported, same
    source-of-truth-not-import approach every sibling guard in this file
    uses. Requires each sender to also reference demo_locked -- UNLESS
    explicitly allowlisted below with the reason it's safe. The allowlist
    is the opt-out AuditLab itself asked for; every entry names why the
    recipient isn't attacker-controlled, not just "already reviewed"."""
    # GATE-30 (SecurityLab, 2026-09-23, LOW-MED, filed against GATE-11 right
    # below: "preship_gate.py:4835 only trips when senders_found == 0, so
    # losing 28 of 32 senders passes green"). GATE-11 catches the function
    # being renamed/removed outright; it does NOT catch a refactor that
    # moves most sends behind a helper this scan doesn't reach -- that would
    # silently report a small nonzero senders_found and still pass. These
    # are FLOORS (recorded baseline at commit 9ebb96f2d, the SendGrid
    # rename -- AuditLab and SecurityLab jointly re-enumerated and confirmed
    # it survived the rename identically to the pre-rename commit
    # cc817ccb5), not exact-match assertions: growth is normal and expected
    # and never trips this. Only a DROP below the recorded baseline does. A
    # deliberate commit that legitimately removes/consolidates senders
    # should lower these constants in that same commit, with a comment
    # explaining why -- same posture as every other hand-maintained
    # baseline in this file.
    #
    # GATE-110 (AuditLab + SecurityLab, 2026-11-06): re-anchored from 32/13/9
    # to the counts measured at af3626de4. GATE-109 made the stripper stop
    # hiding code behind a zero comparison, which raised the real counts to
    # 38/18/13 and left the backstop with 6/5/4 of slack it had no reason to
    # have.
    SENDER_COUNT_FLOOR = 38
    DEMO_LOCKED_GUARDED_FLOOR = 18
    DEMO_LOCKED_ENFORCED_FLOOR = 13
    worker_src = repo_root / "worker" / "src"
    if not worker_src.exists():
        print("  (skipping demo-locked-email-coverage check -- worker/ tree not present in this checkout)")
        return []

    # name -> reason the recipient is NOT attacker/demo-visitor-controlled.
    allowlisted = {
        "handleSubscribe": "public /subscribe form -- no firm session exists at all (anonymous signup)",
        "handleUnsubscribe": "sends only to firm.admin_email (the firm's own address), not an attacker-suppliable one",
        "handleRenewed": "sends only to the subscriber's OWN address, keyed by a token minted for that same address",
        "handleFirmSignOutOtherDevices": "sends only to firm.admin_email (the firm's own address)",
        "handleOauthCallback": "sends only to firm.admin_email on a genuine new-signup notification",
        "handleFirmChangeEmailRequest": "already demo_locked-gated for the whole request (403), not just the send",
        "handleFirmPasswordSet": "already demo_locked-gated for the whole request (403), not just the send",
        "handleFirmAccountDelete": "already demo_locked-gated for the whole request (403), not just the send",
        # Surfaced by DEMO-5's broadened per-function (not just handle*)
        # scan -- these are HELPERS the handle* functions above delegate
        # the actual send to, so the old index.ts/handle*-only scope never
        # looked inside them directly.
        "sendSignupNotification": "sends to the hardcoded INTERNAL_NOTIFY_EMAIL operator address, never a roster/attacker-suppliable one",
        "notifyOperatorOfStaleData": "AuditLab STALE-3 -- sends to the hardcoded INTERNAL_NOTIFY_EMAIL operator address, same category as sendSignupNotification above; also structurally not firm-scoped at all (fires from scheduled(), not a firm's own session)",
        "issueAndSendFirmLoginLink": "sends only to a firm's OWN admin_email -- callers pass either the just-typed signup email (self-referential, same category as handleSubscribe) or the email of an ALREADY-EXISTING firm looked up by store.findFirmByAdminEmail(), never an arbitrary third party",
        "issueAndSendFirmMemberInviteEmail": "recipient IS admin-suppliable (any address a Partner/Office Manager wants to invite), but handleFirmMemberInvite() 403s the WHOLE request for a demo_locked firm before this is ever called -- same front-door posture as handleFirmPasswordSet/handleFirmChangeEmailRequest/handleFirmAccountDelete above, not a per-send check",
        "issueAndSendSubscriberLoginLink": "free-tier individual magic-link sign-in -- public, anonymous, no firm session exists at all (same category as handleSubscribe); demo_locked is a firm-scoped property and doesn't apply here",
        "handleSubscriberChangeEmailRequest": "roadmap #12 subscriber self-service email change -- subscriber_sessions has no firm_id/demo_locked concept at all (migration 0012's own docstring: an individual principal must never be resolvable to a firm), and both sends go to addresses the subscriber's OWN request supplies for their OWN account, same category as handleFirmChangeEmailRequest's already-demo_locked-gated pattern but for a principal type demo_locked was never defined for",
        "runDripCoursePass": "roadmap #34 drip course cron -- targets ONLY confirmed free-tier (firm_id IS NULL) subscribers by construction (store.findEligibleDripCourseLeads()'s own query), so recipients have no firm association at all; demo_locked is a firm-scoped property and structurally cannot apply, same category as issueAndSendSubscriberLoginLink/handleSubscriberChangeEmailRequest above",
        "handleNewsletterSubscribe": "roadmap #124 compliance-news newsletter -- public /newsletter/subscribe form, own newsletter_subscribers table with no firm_id/demo_locked column at all (migration 0066), same category as handleSubscribe above (anonymous signup, no firm session exists)",
        "runComplianceNewsletterPass": "roadmap #124 -- targets ONLY store.listConfirmedNewsletterSubscribers(), a table with no firm association at all (migration 0066), same category as runDripCoursePass above; demo_locked is a firm-scoped property and structurally cannot apply",
        "runMobilityStalenessAlertPass": "AuditLab STALE-10 -- sends to the hardcoded INTERNAL_NOTIFY_EMAIL operator address, same category as sendSignupNotification/notifyOperatorOfStaleData above; also structurally not firm-scoped at all (reads mobility_rules.json/firm_mobility_rules.json directly, fires from scheduled(), not any firm's own session)",
        "alertUnsynced": "self-serve plan change (2026-10-07) -- sends to the hardcoded INTERNAL_NOTIFY_EMAIL operator address only (same category as sendSignupNotification above), consent-gated behind requireSendApproval('billingSyncAlert'); a billing-sync problem on ANY firm is an operator concern, the firm itself is never emailed by this function (the customer-facing over-cap notice is sent from applySubscriptionUpdatedEvent, which has its own live demo_locked/is_test_tenant guard)",
        "runAssistantLatencyAlertPass": "AuditLab (2026-08-31 latency-monitoring directive) -- sends to the hardcoded INTERNAL_NOTIFY_EMAIL operator address, same category as runMobilityStalenessAlertPass immediately above; also structurally not firm-scoped (reads assistant_chat_latency_log directly, fires from scheduled(), not any firm's own session)",
        "sendBackupCodeRedeemedNotice": "AuditLab 2FA-4's backup-code-redeemed notice (currently held behind BACKUP_CODE_REDEEMED_EMAIL_ENABLED=false besides; extracted from handleFirm2faVerify() into its own function by 2FA-6, for direct testability -- this allowlist entry follows that rename) -- structurally unreachable for a demo_locked firm regardless: handleFirm2faEnroll() 400s the WHOLE enrollment request for a demo_locked firm before totp_secret_encrypted is ever set, and handleFirm2faVerify()'s own early guard (member.totp_secret_encrypted required) means a demo firm's member can never reach the call site that invokes this function at all, same front-door-gated category as issueAndSendFirmMemberInviteEmail above",
        "handleAssistantTicket": "2026-09-01 assistant support-ticket walkthrough -- sends to the hardcoded INTERNAL_NOTIFY_EMAIL operator address only (same category as sendSignupNotification above); the visitor-supplied address is the reply-to, never the recipient, and it is public/no-session by design like handleSubscribe. The one demo_locked interaction (a demo-firm session's placeholder member email being used as that reply-to) is closed inside optionalVisitorEmail(), which resolves a demo_locked firm's session to null so the visitor is asked for a real address",
        "runStripePriceParityAlertPass": "AuditLab BILL-17 -- sends to the hardcoded INTERNAL_NOTIFY_EMAIL operator address, same category as runMobilityStalenessAlertPass/runAssistantLatencyAlertPass above; also structurally not firm-scoped at all (reads Stripe Price objects directly via STRIPE_PRICE_FIRM_* env vars, fires from scheduled(), not any firm's own session)",
        "runGatedDatasetStalenessAlertPass": "FRESH-3 (AuditLab, 2026-09-12) -- sends to the hardcoded INTERNAL_NOTIFY_EMAIL operator address, same category as runMobilityStalenessAlertPass/runAssistantLatencyAlertPass/runStripePriceParityAlertPass above; also structurally not firm-scoped at all (reads cpe_hours.json/reinstatement.json/renewal_fees.json directly, fires from scheduled(), not any firm's own session)",
        "runAssistantErrorBurstAlertPass": "MON-9 (AuditLab, 2026-10-02) -- sends to the hardcoded INTERNAL_NOTIFY_EMAIL operator address, same category as runAssistantLatencyAlertPass immediately above (the complementary alert for the same assistant_chat_latency_log data, same email target); also structurally not firm-scoped (reads assistant_chat_latency_log directly, fires from scheduled(), not any firm's own session)",
        "noteWebhookSignatureFailure": "BILL-68 (AuditLab, 2026-11-12) -- sends to the hardcoded INTERNAL_NOTIFY_EMAIL operator address only, consent-gated behind requireSendApproval('webhookSignatureFailureAlert'), same category as alertUnsynced above; also structurally not firm-scoped at all (fires on a request whose signature failed to verify, so no event body, firm id or session is ever read)",
    }

    errors = []
    found_names = set()
    senders_found = 0
    demo_locked_guarded_count = 0
    demo_locked_enforced_count = 0
    for ts_file in sorted(worker_src.rglob("*.ts")):
        text = ts_file.read_text(encoding="utf-8")
        for name, raw_body in _balanced_brace_function_bodies(text, r"\w+"):
            found_names.add(name)
            # GUARD-1 (AuditLab, 2026-08-20): single-pass string/comment
            # tokenizer first (a separate string-blank-then-comment-strip
            # pipeline mis-tokenizes each other's delimiters -- see that
            # function's docstring), then strip dead `if (false...)` blocks
            # so a demo_locked check nested inside unreachable code doesn't
            # count as coverage.
            body = _blank_strings_and_comments(raw_body)
            body = _strip_dead_if_false_blocks(body)
            if "sendEmail(" not in body:
                continue
            senders_found += 1
            # Require demo_locked to genuinely GUARD the send, not merely be
            # PRESENT in a live if() condition -- closes both
            # `if (false && firm.demo_locked)` (no enclosing braces for
            # _strip_dead_if_false_blocks to catch) and, per SecurityLab's
            # 2026-09-23 polarity finding, a mention whose polarity is wrong
            # for its shape (see _condition_guards_flag()'s own docstring).
            # Block-based (not just condition-based) extraction -- see
            # _find_if_blocks()'s docstring, GUARD-1 follow-up lineage.
            demo_locked_guarded = any(
                _condition_guards_flag(cond, block, "demo_locked")
                for cond, block in _find_if_blocks(body)
            )
            # migration 0079 (Orchestrator ruling, 2026-09-23, unblock
            # AuditLab's cross-tenant IDOR test): is_test_tenant is a
            # SEPARATE flag from demo_locked (never reused -- see
            # FirmBasicInfo.is_test_tenant's own comment in store.ts for
            # why), so it needs its OWN live-condition guard, not just
            # demo_locked's. Reuses the SAME allowlist below: every entry's
            # reasoning (fixed operator recipient, no firm association,
            # front-door-gated, self-referential) applies identically to a
            # test tenant as it does to the demo firm -- none of them turn
            # on demo_locked specifically.
            test_tenant_guarded = any(
                _condition_guards_flag(cond, block, "is_test_tenant")
                for cond, block in _find_if_blocks(body)
            )
            # GATE-30 counters: "guarded" is every sender with a live
            # demo_locked check, full stop. "enforced" narrows that to the
            # ones NOT also sitting on the allowlist below -- those are the
            # senders that pass ONLY because of the guard, i.e. the ones
            # that would actually start failing if the guard broke. A
            # guarded-but-allowlisted sender would still pass via the
            # allowlist even if its guard silently rotted, so it can't be
            # counted as evidence the guard itself is doing anything.
            if demo_locked_guarded:
                demo_locked_guarded_count += 1
                if name not in allowlisted:
                    demo_locked_enforced_count += 1
            if demo_locked_guarded and test_tenant_guarded:
                continue
            covered, expiry_error = _allowlist_covers(allowlisted, name)
            if covered:
                continue
            if expiry_error:
                errors.append(f"[DEMO-EMAIL] {expiry_error}")
                continue
            missing = []
            if not demo_locked_guarded:
                missing.append("demo_locked")
            if not test_tenant_guarded:
                missing.append("is_test_tenant")
            errors.append(
                f"[DEMO-EMAIL] {name}() ({ts_file.name}) calls sendEmail() but has no live "
                f"{'/'.join(missing)} check and isn't in check_demo_locked_email_coverage()'s allowlist "
                "-- either gate the send for a demo_locked or is_test_tenant firm, or add it to the "
                "allowlist with the reason its recipient is never attacker-controlled"
            )

    # Reverse direction: an allowlist entry for a function that no longer
    # exists, or that NOW has demo_locked (so the entry is stale/redundant),
    # should be trimmed -- same "both directions" discipline the sitemap and
    # retention guards apply.
    stale_allowlist = sorted(set(allowlisted) - found_names)
    if stale_allowlist:
        errors.append(
            f"[DEMO-EMAIL] allowlist entry for function(s) that no longer exist: {', '.join(stale_allowlist)}"
        )
    # GATE-11 (AuditLab, 2026-08-22): if `sendEmail(` itself is ever
    # renamed, senders_found silently drops to 0 and every check above
    # trivially passes on nothing -- assert the derivation actually found
    # something, same pattern CSRF-2 already established.
    if senders_found == 0:
        errors.append(
            "[DEMO-EMAIL] found ZERO functions calling sendEmail( anywhere in worker/src/*.ts "
            "-- the function was renamed or removed, and this check is measuring nothing and must "
            "be repaired."
        )
    elif senders_found < SENDER_COUNT_FLOOR:
        errors.append(
            f"[GATE-30] found only {senders_found} functions calling sendEmail( anywhere in "
            f"worker/src/*.ts -- below the recorded floor of {SENDER_COUNT_FLOOR} (2026-11-06 "
            "baseline, commit af3626de4). GATE-11 above only catches a full drop to zero; this "
            "catches a partial one -- either the scan broke (a refactor moved sends somewhere "
            "_balanced_brace_function_bodies() doesn't reach) or senders were actually removed. "
            "If this drop is real and reviewed, lower SENDER_COUNT_FLOOR in the same commit with "
            "a comment explaining why."
        )
    # GATE-30 (SecurityLab, 2026-09-23): the sender-count floor above only
    # proves sendEmail( is still being called somewhere -- it says nothing
    # about whether the demo_locked GUARD itself survived. A refactor could
    # hold senders_found steady while every guard on them quietly
    # broke (e.g. a shared helper's condition gets inverted or deleted) and
    # this whole function would still report 0 [DEMO-EMAIL] errors, because
    # every one of those would just fail the per-function check above --
    # which is loud -- UNLESS the same refactor also widened the allowlist
    # to cover them, which is exactly the silent-decay shape this file's
    # other GATE-3x/DEMO-x siblings exist to catch. These two floors are the
    # backstop for that: independent evidence the guard, not the allowlist,
    # is still doing real work.
    if demo_locked_guarded_count < DEMO_LOCKED_GUARDED_FLOOR:
        errors.append(
            f"[GATE-30] only {demo_locked_guarded_count} functions have a live demo_locked guard "
            f"on their sendEmail( call -- below the recorded floor of {DEMO_LOCKED_GUARDED_FLOOR} "
            "(2026-11-06 baseline, commit af3626de4). A guard may have been silently removed or "
            "broken. If this drop is real and reviewed, lower DEMO_LOCKED_GUARDED_FLOOR in the "
            "same commit with a comment explaining why."
        )
    if demo_locked_enforced_count < DEMO_LOCKED_ENFORCED_FLOOR:
        errors.append(
            f"[GATE-30] only {demo_locked_enforced_count} functions rely on their demo_locked "
            "guard (rather than the allowlist) to pass -- below the recorded floor of "
            f"{DEMO_LOCKED_ENFORCED_FLOOR} (2026-11-06 baseline, commit af3626de4). If this drop "
            "is real and reviewed (e.g. a guarded sender was legitimately moved to the allowlist), "
            "lower DEMO_LOCKED_ENFORCED_FLOOR in the same commit with a comment explaining why."
        )
    return errors


def check_demo_locked_mutation_coverage(repo_root: Path) -> list[str]:
    """AuditLab DEMO-9 (MEDIUM, 2026-08-22): the 5th sibling-decay in this
    family (after DEMO-4/5's email version and SEC-2's rate-limit version).
    Task #27 found 3 Account-tab mutations the demo_locked front-door check
    never actually covered; DEMO-9 found 3 MORE (handleFirmMemberRoleChange/
    Remove/MakePrimary) via the same reachability chain
    (/firm/demo-login -> a memberId-less session -> resolves to the demo
    firm's own Partner) -- because coverage was hand-maintained per route,
    exactly the decay shape every sibling in this file exists to close.

    Scope: index.ts's handle* functions that (a) are gated by
    requireFirmRole(/requireFirmSession( -- i.e. operate on an existing
    firm session, the only way a mutation here is reachable at all -- and
    (b) call a mutating store.* function (same source-of-truth derivation
    check_write_endpoint_rate_limits() already uses against store.ts's own
    .prepare() SQL). Each such handler must reference demo_locked in a live
    if() condition, unless allowlisted below with the reason it's safe --
    same opt-out shape as check_demo_locked_email_coverage()'s allowlist."""
    index_ts = repo_root / "worker" / "src" / "index.ts"
    store_ts = repo_root / "worker" / "src" / "store.ts"
    if not index_ts.exists() or not store_ts.exists():
        print("  (skipping demo-locked-mutation-coverage check -- worker/ tree not present in this checkout)")
        return []

    store_src = store_ts.read_text(encoding="utf-8")
    mutating_fns = _mutating_store_functions(store_src)

    # name -> reason a demo_locked check doesn't apply here. Every entry
    # names why, same discipline every sibling allowlist in this file uses.
    # The first 6 are DEMO-9's own "data-playground mutation" carve-out
    # (DEMO-3's line: the demo's data is deliberately mutable so a visitor
    # can try the product); the last 3 are session lifecycle, not a roster/
    # identity/permission change.
    allowlisted = {
        "handleCpeEntryCreate": "demo data-playground mutation (DEMO-3) -- the shared demo's CPE log is deliberately editable so a visitor can try the feature, not a roster/permission change",
        "handleCpeEntryDelete": "demo data-playground mutation (DEMO-3), same category as handleCpeEntryCreate",
        "handleDocumentDelete": "demo data-playground mutation (DEMO-3) -- deleting a demo document doesn't alter who can sign in or what they can do",
        "handleFirmLicenseDelete": "demo data-playground mutation (DEMO-3) -- deleting a demo license row doesn't alter the roster or its permissions",
        "handleFirmLicenseRenew": "demo data-playground mutation (DEMO-3), same category as handleFirmLicenseDelete -- advances a license row's own renewal cycle, not the roster or its permissions",
        "handleMobilityCompletionCreate": "demo data-playground mutation (DEMO-3), same category as handleCpeEntryCreate",
        "handleMobilityCompletionDelete": "demo data-playground mutation (DEMO-3), same category as handleCpeEntryDelete",
        "handleDocumentUpload": "demo data-playground mutation (DEMO-3), the exact mirror of handleDocumentDelete's already-allowlisted case -- rate-limited (RATE_LIMIT_FIRM_DOCUMENT_UPLOAD) and doesn't alter the roster or its permissions",
        "handleFirmLogout": "session lifecycle, not a roster/permission change -- deletes the caller's OWN session by its own random token, same posture as any sign-out",
        "handleFirmSessionRevoke": "session lifecycle -- revokes one of the CALLER's own other sessions (store.ts scopes the delete to session.firmId), never another member's",
        "handleFirmPasswordLogin": "session lifecycle (mints a session, does not require one) -- demo_locked is a property of an EXISTING firm session and doesn't gate signing in to begin with",
        # Forms & Documents cluster (roadmap #303/#304/#306, 2026-08-31).
        # handleAttestationCreate is deliberately NOT here -- it takes
        # DEMO-3's OTHER treatment (a real if(session.firm.demo_locked)
        # no-op inside the handler, same as handleFirmQuestionnaireSubmit)
        # rather than this allowlist, because an attestation is a
        # compliance sign-off / diligence artifact, not a data-playground
        # row -- see that handler's own comment.
        "handleChecklistItemCreate": "demo data-playground mutation (DEMO-3), same category as handleCpeEntryCreate -- a firm's renewal checklist is exactly the kind of thing a demo visitor should be able to try",
        "handleChecklistItemUpdate": "demo data-playground mutation (DEMO-3), same category as handleFirmLicenseRenew -- marking a checklist item complete/linking a document doesn't alter the roster or its permissions",
        "handleChecklistItemDelete": "demo data-playground mutation (DEMO-3), same category as handleDocumentDelete -- deleting a demo checklist item doesn't alter who can sign in or what they can do",
        # GATE-25 (AuditLab, 2026-09-23): the OLD whole-function presence
        # check accidentally passed these two because each function ALSO
        # has a demo_locked-guarded EMAIL send later in the same body (see
        # check_demo_locked_email_coverage()) -- that mention was never
        # actually protecting the mutation below. The block-scoped fix
        # correctly finds no guard on the mutation itself, which is by
        # DESIGN, not a gap: both functions' own comments already invoke
        # DEMO-4's "gate the send, not the edit" line (index.ts:7908-ish and
        # :7996-ish) -- adding/editing a staff license row is the exact same
        # data-playground category as handleFirmLicenseRenew immediately
        # above, just via a different store.* function.
        "handleFirmLicenseCreate": "demo data-playground mutation (DEMO-4's own 'gate the send, not the edit' line, stated in this function's own comment) -- adding a staff/license row, same category as handleFirmLicenseRenew; the EMAIL notification is separately demo_locked-gated (see check_demo_locked_email_coverage)",
        "handleFirmLicensePatch": "demo data-playground mutation (DEMO-4's own 'gate the send, not the edit' line, stated in this function's own comment), same category as handleFirmLicenseCreate immediately above -- the EMAIL notification is separately demo_locked-gated",
    }

    index_src = index_ts.read_text(encoding="utf-8")
    errors = []
    found_names = set()
    candidates_found = 0
    if not mutating_fns:
        errors.append(
            "[DEMO-MUTATION] _mutating_store_functions() derived ZERO mutating functions from "
            "store.ts -- the .prepare(/INSERT|UPDATE|DELETE detection broke again, and this check "
            "is measuring nothing and must be repaired."
        )
    for name, raw_body in _balanced_brace_function_bodies(index_src, r"handle\w+"):
        found_names.add(name)
        body = _blank_strings_and_comments(raw_body)
        body = _strip_dead_if_false_blocks(body)
        if not re.search(r"\brequireFirmRole\(|\brequireFirmSession\(", body):
            continue
        if not any(f"store.{fn}(" in body for fn in mutating_fns):
            continue
        candidates_found += 1
        # AuditLab GATE-25 EXTENSION B (2026-09-23, Orchestrator GO): same
        # presence-not-polarity blind spot as the email gate -- an ADDED `!`
        # on this codebase's dominant positive-403-guard shape
        # (`if (session.firm.demo_locked) { 403 }` -> `if (!session.firm
        # .demo_locked) { 403 }`) blocks real firms and lets demo/test firms
        # mutate, and the old presence check (blind to polarity in this
        # branch) passed it clean. `_condition_guards_flag()`'s own
        # negation-iff-containment rule applies identically here with the
        # PROTECTED call swapped from sendEmail( to this handler's own
        # mutating store.* call(s).
        mutating_call_markers = tuple(f"store.{fn}(" for fn in mutating_fns)
        guarded = any(
            _condition_guards_flag(cond, block, "demo_locked", protected_substrings=mutating_call_markers)
            for cond, block in _find_if_blocks(body)
        )
        if guarded:
            continue
        covered, expiry_error = _allowlist_covers(allowlisted, name)
        if covered:
            continue
        if expiry_error:
            errors.append(f"[DEMO-MUTATION] {expiry_error}")
            continue
        errors.append(
            f"[DEMO-MUTATION] {name}() is gated by an existing firm session and calls a mutating "
            "store.* function, but has no demo_locked check and isn't in "
            "check_demo_locked_mutation_coverage()'s allowlist -- either gate the mutation for a "
            "demo_locked firm, or add it to the allowlist with the reason it's safe"
        )

    stale_allowlist = sorted(set(allowlisted) - found_names)
    if stale_allowlist:
        errors.append(
            f"[DEMO-MUTATION] allowlist entry for function(s) that no longer exist: {', '.join(stale_allowlist)}"
        )
    # GATE-11 (AuditLab, 2026-08-22): if requireFirmRole(/requireFirmSession(
    # is ever renamed, candidates_found silently drops to 0 (even with a
    # healthy, non-empty mutating_fns) and this whole check passes on
    # nothing -- same "measuring nothing" failure mode as the mutating_fns
    # check above, for the OTHER half of the derivation.
    if mutating_fns and candidates_found == 0:
        errors.append(
            "[DEMO-MUTATION] found ZERO index.ts handlers matching requireFirmRole(/requireFirmSession( "
            "AND a mutating store.* call -- the auth-helper name changed or nothing matched, and this "
            "check is measuring nothing and must be repaired."
        )
    return errors


def check_send_pass_names_listed(repo_root: Path) -> list[str]:
    """scheduler.ts KNOWN_SEND_PASSES must list every pass name any
    requireSendApproval(env, "<name>") call in worker/src asks about, and
    nothing else. The cron's presence diagnostic reports the intersection of the
    write-only SEND_APPROVED_PASSES with that list, so a pass missing from it
    would be invisible to the one tool that can say whether it is approved."""
    src_dir = repo_root / "worker" / "src"
    scheduler = (src_dir / "scheduler.ts").read_text(encoding="utf-8")
    m = re.search(r"KNOWN_SEND_PASSES\s*=\s*\[([\s\S]*?)\]\s*as const", scheduler)
    if not m:
        return ["[SENDPASS] scheduler.ts KNOWN_SEND_PASSES not found"]
    listed = set(re.findall(r'"(\w+)"', m.group(1)))
    used: set[str] = set()
    # rglob + any identifier/member as the first argument (SecurityLab 13:53): a
    # future worker/src/passes/foo.ts, or a helper taking `e: Env`, must not be
    # invisible to this guard.
    for f in src_dir.rglob("*.ts"):
        used |= set(re.findall(r'requireSendApproval\(\s*[\w.]+\s*,\s*"(\w+)"\s*\)', f.read_text(encoding="utf-8")))
    errors = []
    if used - listed:
        errors.append(f"[SENDPASS] requireSendApproval pass name(s) missing from KNOWN_SEND_PASSES: {', '.join(sorted(used - listed))}")
    if listed - used:
        errors.append(f"[SENDPASS] KNOWN_SEND_PASSES lists name(s) no requireSendApproval call uses: {', '.join(sorted(listed - used))}")
    return errors


def check_retention_coverage(repo_root: Path) -> list[str]:
    """AuditLab RETAIN-1 (MEDIUM, 2026-08-07): store.hardDeleteExpiredFirms()'s
    table list is hand-maintained with nothing enforcing it -- 5 firm-scoped
    tables (documents, feature_questionnaire_responses, reminder_log,
    firm_nps_responses, firm_testimonials) were added across migrations
    0029-0043 and none was added to the deletion loop, silently breaking the
    "permanently erased" promise the Terms of Service and delete-account
    modal both make. This is a HARD gate check, not an advisory -- a
    data-retention promise silently going unkept is worse than a broken page
    render, and the fix is always a one-line addition, never a judgment call
    that needs a human to weigh in before the gate can pass.

    Parses worker/migrations/*.sql directly (the same source of truth a
    human would check) for every CREATE TABLE with a firm_id column, and
    worker/src/store.ts's FIRM_SCOPED_TABLES array -- source-scanned rather
    than imported, same pattern guide_review_staleness_check.py already uses
    on generate.py, so this runs without a TypeScript toolchain."""
    migrations_dir = repo_root / "worker" / "migrations"
    store_ts = repo_root / "worker" / "src" / "store.ts"
    if not migrations_dir.exists() or not store_ts.exists():
        print("  (skipping retention-coverage check -- worker/ tree not present in this checkout)")
        return []

    # firms: the root row itself, deleted last, not "firm-scoped data".
    # subscribers: deleted via its own dedicated DELETE line (children of a
    #   firm's roster, not a flat firm-id-keyed log table).
    # stripe_webhook_events: migration 0018's own comment -- a raw Stripe
    #   idempotency/audit log; erasing it could let a late-redelivered
    #   webhook for this firm_id be reprocessed as new.
    # founding_firm_grants: migration 0090 -- the "exactly 5, ever" cap. A
    #   slot must stay consumed after its firm is deleted, so purging it with
    #   the firm would hand the slot back.
    # Both of those last two are RETAINED-AND-SCRUBBED, not "unchecked": the
    # gate also requires hardDeleteExpiredFirms() to contain an
    # `UPDATE <table> SET` statement for each (SecurityLab 13:17: "retained"
    # must not be a synonym for "nobody looked"), so a retained table cannot be
    # added here without a scrub that releases its firm linkage.
    # Each entry names the columns hardDeleteExpiredFirms() must release (set to
    # NULL or ''), not just the table: a scrub that keeps an UPDATE but forgets
    # one linkage field (the round-2 evidence_note bug) must go red (AuditLab
    # FFT-9 / SecurityLab M5).
    scrubbed_retained = {
        "stripe_webhook_events": ("firm_id",),
        "founding_firm_grants": ("firm_id", "stripe_subscription_id", "evidence_note"),
    }
    deliberately_excluded = {"firms", "subscribers"} | set(scrubbed_retained)

    # GATE-7 (AuditLab, 2026-08-21, LOW, self-directed): the original
    # `\n\);` closer only matched a CREATE TABLE whose closing paren is the
    # first thing on its own line -- a one-line or indented-`);` table
    # definition parsed as zero firm_id tables, silently. Relaxed to
    # `\)\s*;` (still safe against a CHECK(...)'s own inner closing paren,
    # since that is followed by more of the table body, not immediately by
    # `;`). Also now scans `ALTER TABLE <t> ADD [COLUMN] firm_id` -- not
    # hypothetical here: subscribers gains firm_id exactly this way in
    # 0008_firm_accounts.sql, and the original regex could not see it at
    # all. Zero effect on today's result (subscribers is already in
    # deliberately_excluded below) -- this closes the blind spot in the
    # exact decay path the gate exists to catch, before a future table
    # ever needs it.
    table_block_re = re.compile(r"CREATE TABLE(?:\s+IF NOT EXISTS)?\s+(\w+)\s*\(([\s\S]*?)\)\s*;")
    alter_firm_id_re = re.compile(r"ALTER TABLE\s+(\w+)\s+ADD\s+(?:COLUMN\s+)?firm_id\b")
    # RETAIN-2 (AuditLab, 2026-08-21, orchestrator-approved, HIGH): a THIRD
    # blind-spot class, on top of GATE-7's ALTER/one-line ones -- a table
    # with no firm_id of its own but a FK column into a table that IS
    # (transitively) firm-scoped is exactly as unpurged-forever as one with
    # a bare, unlisted firm_id. Found via 4 real tables (Slack/Teams/SMS/
    # admin-digest notification dedup) that reference subscribers(id), one
    # hop from firms. Any `<col> ... REFERENCES <parent>(` anywhere in a
    # table body or an ALTER ADD COLUMN is an edge in the same graph.
    references_re = re.compile(r"\w+\s+[^,\n]*?REFERENCES\s+(\w+)\s*\(")
    alter_references_re = re.compile(r"ALTER TABLE\s+(\w+)\s+ADD\s+(?:COLUMN\s+)?\w+[^;]*?REFERENCES\s+(\w+)\s*\(")
    in_migrations: set[str] = set()
    ref_edges: dict[str, set[str]] = {}
    for sql_file in sorted(migrations_dir.glob("*.sql")):
        text = sql_file.read_text(encoding="utf-8")
        for name, body in table_block_re.findall(text):
            if re.search(r"\bfirm_id\b", body):
                in_migrations.add(name)
            for parent in references_re.findall(body):
                ref_edges.setdefault(name, set()).add(parent)
        for name in alter_firm_id_re.findall(text):
            in_migrations.add(name)
        for table, parent in alter_references_re.findall(text):
            ref_edges.setdefault(table, set()).add(parent)

    store_src = store_ts.read_text(encoding="utf-8")
    m = re.search(r"FIRM_SCOPED_TABLES\s*=\s*\[([\s\S]*?)\]", store_src)
    if not m:
        return ["[RETAIN] store.ts's FIRM_SCOPED_TABLES array not found -- hardDeleteExpiredFirms()'s table list can't be verified"]
    covered = set(re.findall(r'"(\w+)"', m.group(1)))

    def _no_firm_id_registry(const_name: str) -> set[str]:
        rm = re.search(rf"{const_name}\s*=\s*\[([\s\S]*?)\]", store_src)
        return set(re.findall(r'"(\w+)"', rm.group(1))) if rm else set()

    subscriber_scoped_covered = _no_firm_id_registry("SUBSCRIBER_SCOPED_NO_FIRM_ID_TABLES")
    member_scoped_covered = _no_firm_id_registry("FIRM_MEMBER_SCOPED_NO_FIRM_ID_TABLES")
    no_firm_id_covered = subscriber_scoped_covered | member_scoped_covered

    missing = sorted(in_migrations - covered - deliberately_excluded)
    stale = sorted(covered - in_migrations)

    hd = re.search(r"export async function hardDeleteExpiredFirms[\s\S]*?\n}\n", store_src)
    hard_delete_body = hd.group(0) if hd else ""
    def _unreleased(table: str, columns: tuple[str, ...]) -> list[str]:
        # EVERY `UPDATE <table> SET ...` in the function counts (AuditLab FFT-11:
        # a second, earlier UPDATE on the same table must not hide the scrub),
        # each bounded at WHERE or the closing template-literal backtick so a
        # `WHERE col = NULL` can never satisfy a SET requirement (SecurityLab
        # 13:58). Multi-column SETs are fine; NULL is matched case-insensitively.
        set_clauses = [
            m.group(1)
            for m in re.finditer(rf"UPDATE\s+{table}\s+SET([\s\S]*?)(?:\bWHERE\b|`)", hard_delete_body)
        ]
        if not set_clauses:
            return list(columns)
        return [
            c
            for c in columns
            if not any(re.search(rf"(?<![A-Za-z0-9_]){c}\s*=\s*(NULL|'')", sc, re.IGNORECASE) for sc in set_clauses)
        ]

    unscrubbed = sorted(
        f"{t} ({', '.join(missing_cols)})"
        for t, cols in scrubbed_retained.items()
        if t in in_migrations and (missing_cols := _unreleased(t, cols))
    )

    # Anchors: tables whose rows are known to be purged (or, for
    # `subscribers` itself, deliberately handled by a dedicated DELETE)
    # when a firm is hard-deleted. NOT the full deliberately_excluded set --
    # stripe_webhook_events is deliberately KEPT, so something referencing
    # it is not thereby "covered" the way referencing subscribers is.
    anchors = {"firms", "subscribers"} | covered | no_firm_id_covered

    def _descends_from_firms(table: str, seen: set[str]) -> bool:
        if table in seen:
            return False  # cycle guard
        seen.add(table)
        for parent in ref_edges.get(table, ()):
            if parent in anchors:
                return True
            if _descends_from_firms(parent, seen):
                return True
        return False

    transitive_gap = sorted(
        table
        for table in ref_edges
        if table not in anchors
        and table not in in_migrations  # already has its own firm_id -- covered by missing/stale above
        and _descends_from_firms(table, set())
    )

    # RETAIN-11 (AuditLab, MED, 2026-12-07): every arm above is keyed on
    # firm_id or a REFERENCES edge, so a table that identifies a PERSON by
    # email / phone / IP (or by a bare, FK-less subscriber_id) was invisible
    # to this gate: 10 such tables, incl. plaintext phone numbers + consent
    # IPs, had no eraser at all. Population = every migration table with an
    # identifying column that is not itself firm-scoped / an anchor / already
    # transitively covered. Each must be erased (store.ts's
    # EMAIL_KEYED_SUBSCRIBER_TABLES, or a subscriber/member registry) or sit
    # in the retained_identifying allowlist below with a basis this gate CHECKS:
    #   suppression  -> the cited privacy sentence must be in generate.py
    #   ttl_purged   -> a `DELETE FROM <t>` must exist in worker/src
    #   no_writer    -> no `INSERT INTO <t>` may exist in worker/src
    #   independent  -> a separate public signup, not account data; the
    #                   reason is recorded, nothing mechanical to check
    retained_identifying = {
        "email_deliverability_events": ("suppression", "retain a suppressed record of your address"),
        "newsletter_subscribers": ("suppression", "retain a suppressed record of your address"),
        "rate_limit_hits": ("ttl_purged", "per-visitor rate-limit rows, daily cleanup deletes anything older than 24 hours"),
        "drip_course_enrollments": ("independent", "public email-course signup, not tied to a firm account; own opt-out"),
        "feature_idea_notify_signups": ("independent", "public 'notify me' signup, not tied to a firm account; own unsubscribe"),
        "firm_leads": ("independent", "public lead form; converted_at is never set, so no row is linked to an account"),
        "individual_accounts": ("no_writer", "individual product not built; table empty by construction"),
        "individual_cpe_entries": ("no_writer", "individual product not built; table empty by construction"),
        "individual_mobility_completions": ("no_writer", "individual product not built; table empty by construction"),
    }
    identifying_col_re = re.compile(
        # GATE-161: limbs cover every person-key spelling (attested_by_member_id, user_id, phone_e164 ...),
        # not just the one spelling RETAIN-11 broke on.
        r"^(?:\w*email\w*|\w*phone\w*|ip|ip_address|\w+_ip|\w*subscriber_id|\w*member_id|\w*user_id)$"
    )
    table_cols: dict[str, set[str]] = {}
    for sql_file in sorted(migrations_dir.glob("*.sql")):
        sql_text = re.sub(r"--[^\n]*", "", sql_file.read_text(encoding="utf-8"))
        for name, body in table_block_re.findall(sql_text):
            for piece in body.split(","):
                cm = re.match(r"\s*(\w+)\s", piece)
                if cm:
                    table_cols.setdefault(name, set()).add(cm.group(1))
        for name, col in re.findall(r"ALTER TABLE\s+(\w+)\s+ADD\s+(?:COLUMN\s+)?(\w+)", sql_text):
            table_cols.setdefault(name, set()).add(col)
    ekm = re.search(r"EMAIL_KEYED_SUBSCRIBER_TABLES\s*=\s*\[([\s\S]*?)\]\s*as const", store_src)
    email_keyed_registry = dict(re.findall(r'\[\s*"(\w+)"\s*,\s*"(\w+)"\s*\]', ekm.group(0))) if ekm else {}
    worker_src_text = "\n".join(
        f.read_text(encoding="utf-8") for f in sorted((repo_root / "worker" / "src").glob("*.ts"))
    )
    generate_py = repo_root / "generate.py"
    generate_text = " ".join(generate_py.read_text(encoding="utf-8").split()) if generate_py.exists() else ""
    identifying_population = sorted(
        t for t, cols in table_cols.items()
        if any(identifying_col_re.match(c) for c in cols)
        and t not in in_migrations and t not in anchors and t not in deliberately_excluded
        and not _descends_from_firms(t, set())
    )
    identifying_errors: list[str] = []
    uncovered_identifying = [
        t for t in identifying_population if t not in email_keyed_registry and t not in retained_identifying
    ]
    if uncovered_identifying:
        identifying_errors.append(
            "[RETAIN] table(s) identifying a person (email/phone/IP/subscriber_id/member_id column) that no "
            "hardDeleteExpiredFirms() registry erases and the retained_identifying allowlist (check_retention_coverage) doesn't justify -- a deleted "
            f"firm's people survive here forever: {', '.join(uncovered_identifying)}"
        )
    for t, col in sorted(email_keyed_registry.items()):
        if col not in table_cols.get(t, set()):
            identifying_errors.append(f"[RETAIN] EMAIL_KEYED_SUBSCRIBER_TABLES names {t}.{col}, which no migration creates")
    # RETAIN-12 (AuditLab, MED, 2026-12-07): membership in a registry is not
    # erasure on every hard-delete path. The demo reset hard-deleted roster
    # rows without the SUBSCRIBER_SCOPED loop, so silent_drop_log kept a real
    # email while this arm (then: one assertion on hardDeleteExpiredFirms)
    # stayed green. The set of paths is DERIVED from store.ts's
    # `DELETE FROM subscribers` call sites, so a third path can't land
    # unasserted: each enclosing function must run the subscriber-scoped
    # registry loop BEFORE its first subscribers DELETE (after it the
    # subscriber_id rows are unreachable) and eraseEmailKeyedSubscriberRows()
    # AFTER it (its surviving-row guard needs the rows gone).
    store_code = re.sub(r"/\*[\s\S]*?\*/|//[^\n]*", lambda c: re.sub(r"[^\n]", " ", c.group(0)), store_src)
    roster_delete_fns: dict[str, str] = {}
    for dm in re.finditer(r"DELETE FROM subscribers\b", store_code):
        fn_heads = list(re.finditer(r"\n(?:export )?(?:async )?function (\w+)\s*\(", store_code[: dm.start()]))
        if not fn_heads:
            identifying_errors.append("[RETAIN] a `DELETE FROM subscribers` in store.ts sits outside any function")
            continue
        fn_name = fn_heads[-1].group(1)
        fb = re.search(rf"\n(?:export )?(?:async )?function {fn_name}\s*\([\s\S]*?\n}}\n", store_code)
        roster_delete_fns[fn_name] = fb.group(0) if fb else ""
    if not roster_delete_fns:
        identifying_errors.append("[RETAIN] found ZERO `DELETE FROM subscribers` in store.ts -- the hard-delete path arm is measuring nothing")
    for fn_name, fn_body in sorted(roster_delete_fns.items()):
        first_delete = re.search(r"DELETE FROM subscribers\b", fn_body)
        cut = first_delete.start() if first_delete else 0
        if not re.search(r"for\s*\(\s*const\s+\w+\s+of\s+SUBSCRIBER_SCOPED_NO_FIRM_ID_TABLES\s*\)", fn_body[:cut]):
            identifying_errors.append(
                f"[RETAIN] {fn_name}() hard-deletes subscribers rows without first iterating SUBSCRIBER_SCOPED_NO_FIRM_ID_TABLES "
                "-- their subscriber_id rows (silent_drop_log's email snapshot) become unreachable forever"
            )
        if email_keyed_registry and "eraseEmailKeyedSubscriberRows(" not in fn_body[cut:]:
            identifying_errors.append(
                f"[RETAIN] {fn_name}() hard-deletes subscribers rows but never calls eraseEmailKeyedSubscriberRows() after it "
                "-- the deleted people's EMAIL_KEYED_SUBSCRIBER_TABLES rows survive"
            )
    if "hardDeleteExpiredFirms" not in roster_delete_fns:
        identifying_errors.append("[RETAIN] hardDeleteExpiredFirms() no longer deletes subscribers rows -- the firm purge arm is unmeasured")
    # RETAIN-12 review note: firm_leads' "independent" justification is a
    # factual claim ("converted_at is never set") -- assert it, don't trust it.
    if "firm_leads" in retained_identifying and re.search(r"UPDATE\s+firm_leads\b|SET\s+converted_at\b", worker_src_text):
        identifying_errors.append(
            "[RETAIN] firm_leads is retained as independent because converted_at is never set, but worker/src now "
            "UPDATEs firm_leads / sets converted_at -- a lead can link to an account; decide its erasure"
        )
    for t, (basis, why) in sorted(retained_identifying.items()):
        if t not in identifying_population:
            identifying_errors.append(f"[RETAIN] retained_identifying entry {t} is stale (not an uncovered identifying table)")
        elif t in email_keyed_registry:
            identifying_errors.append(f"[RETAIN] {t} is both erased and retained -- pick one")
        elif basis == "suppression" and why not in generate_text:
            identifying_errors.append(f"[RETAIN] {t} retained as suppression, but the privacy sentence '{why}' is not in generate.py")
        elif basis == "ttl_purged" and not re.search(rf"DELETE FROM\s+{t}\b", worker_src_text):
            identifying_errors.append(f"[RETAIN] {t} retained as ttl_purged, but worker/src has no DELETE FROM {t}")
        elif basis == "no_writer" and re.search(rf"INSERT\s+(?:OR\s+\w+\s+)?INTO\s+{t}\b", worker_src_text):
            identifying_errors.append(f"[RETAIN] {t} retained as no_writer, but worker/src now INSERTs into it -- decide its erasure")
        elif basis not in ("suppression", "ttl_purged", "no_writer", "independent"):
            identifying_errors.append(f"[RETAIN] {t} has unknown retention basis {basis!r}")

    errors = []
    if missing:
        errors.append(
            "[RETAIN] firm-scoped table(s) NOT in store.ts's FIRM_SCOPED_TABLES and not "
            f"deliberately excluded -- a deleted firm's rows here survive forever: {', '.join(missing)}"
        )
    if unscrubbed:
        errors.append(
            "[RETAIN] retained table(s) whose hardDeleteExpiredFirms() scrub does not release every linkage column "
            f"(missing columns in parentheses) -- a deleted firm's linkage survives in them: {', '.join(unscrubbed)}"
        )
    if stale:
        errors.append(
            f"[RETAIN] store.ts's FIRM_SCOPED_TABLES lists table(s) no migration creates: {', '.join(stale)}"
        )
    if transitive_gap:
        errors.append(
            "[RETAIN] table(s) with no firm_id of their own, but transitively reachable from firms via "
            "a foreign key, and not covered by SUBSCRIBER_SCOPED_NO_FIRM_ID_TABLES or "
            f"FIRM_MEMBER_SCOPED_NO_FIRM_ID_TABLES -- a deleted firm's rows here survive forever: {', '.join(transitive_gap)}"
        )
    errors += identifying_errors
    return errors


# RETAIN-4/RETAIN-5 (AuditLab, 2026-10-02): the original version of this
# check was a hand-maintained {"stripe_webhook_events"} literal -- itself
# exactly the kind of drift-prone list this file exists to replace with a
# derived one. RETAIN-5 is the proof: firms.referred_by_firm_id (migration
# 0058) is a SECOND enforced FK into firms(id) with nothing releasing it,
# and a firm_id-keyed scan would never find it anyway -- it's a SELF-
# reference (another live firm's row points at the one being deleted), not
# a child table's firm_id column at all. Derived straight from the
# migrations' REFERENCES clauses instead: every (table, column) pair with
# an enforced REFERENCES firms(id), minus the ones already covered because
# their OWNING ROW is deleted outright (a FIRM_SCOPED_TABLES table, or
# `subscribers` via its own dedicated DELETE -- both always keyed on a
# literal `firm_id` column). Whatever's left must be explicitly released.
def _firms_referencing_columns(repo_root: Path) -> set[tuple[str, str]]:
    """Every (table, column) pair across worker/migrations/*.sql where
    `column` carries an enforced `REFERENCES firms(id)` -- including a
    self-reference on `firms` itself (referred_by_firm_id), which is a
    table referencing ITSELF, not a child table referencing a parent."""
    migrations_dir = repo_root / "worker" / "migrations"
    table_block_re = re.compile(r"CREATE TABLE(?:\s+IF NOT EXISTS)?\s+(\w+)\s*\(([\s\S]*?)\)\s*;")
    col_ref_firms_re = re.compile(r"(\w+)\s+[^,\n]*?REFERENCES\s+firms\s*\(\s*id\s*\)", re.IGNORECASE)
    alter_ref_firms_re = re.compile(
        r"ALTER TABLE\s+(\w+)\s+ADD\s+(?:COLUMN\s+)?(\w+)[^;]*?REFERENCES\s+firms\s*\(\s*id\s*\)",
        re.IGNORECASE,
    )
    pairs: set[tuple[str, str]] = set()
    for sql_file in sorted(migrations_dir.glob("*.sql")):
        sql_text = sql_file.read_text(encoding="utf-8")
        for table, body in table_block_re.findall(sql_text):
            for col in col_ref_firms_re.findall(body):
                pairs.add((table, col))
        for table, col in alter_ref_firms_re.findall(sql_text):
            pairs.add((table, col))
    return pairs


def check_retained_table_fk_released(repo_root: Path) -> list[str]:
    """RETAIN-4/RETAIN-5: every (table, column) with an enforced
    `REFERENCES firms(id)` must either have its owning row deleted
    (table is in FIRM_SCOPED_TABLES or is `subscribers`, AND column is the
    literal `firm_id` those deletes key on), or have that specific column
    explicitly released -- `UPDATE <table> SET <column> = NULL WHERE
    <column> = ?1`, the same statement shape migration 0045's
    primary_member_id release already uses -- BEFORE the `DELETE FROM
    firms`, not just somewhere in the function. A release after the firms
    DELETE would never match anything: the row (or, for a self-reference,
    the OTHER firm's row) the WHERE clause is looking for is unaffected by
    this firm's own deletion, so lateness is harmless for a self-reference
    specifically -- but still flagged, since a reordering that happened to
    land late here could land fatally early for a future child-table case."""
    store_ts = repo_root / "worker" / "src" / "store.ts"
    migrations_dir = repo_root / "worker" / "migrations"
    if not store_ts.exists() or not migrations_dir.exists():
        print("  (skipping retained-table-fk-released check -- worker/ tree not present in this checkout)")
        return []
    text = store_ts.read_text(encoding="utf-8")

    m = re.search(r"FIRM_SCOPED_TABLES\s*=\s*\[([\s\S]*?)\]", text)
    covered_by_deletion = (set(re.findall(r'"(\w+)"', m.group(1))) if m else set()) | {"subscribers"}

    m = re.search(r"export async function hardDeleteExpiredFirms\b[\s\S]*?\n\}", text)
    if not m:
        return ["[RETAIN-FK] hardDeleteExpiredFirms() not found in worker/src/store.ts -- can't verify FK release"]
    body = m.group(0)

    firms_delete_match = re.search(r"DELETE FROM firms\b", body)
    if not firms_delete_match:
        return ["[RETAIN-FK] hardDeleteExpiredFirms() has no `DELETE FROM firms` -- can't verify FK-release ordering"]

    # RETAIN-7 (SecurityLab, LOW, 2026-10-02): migrations_dir existing is
    # not the same as the derivation actually finding anything -- a schema
    # change this parser doesn't understand (a `) STRICT;`/`) WITHOUT
    # ROWID;` table, a table-level FOREIGN KEY(...) constraint, a migrations
    # path move) would make _firms_referencing_columns() return an empty
    # set, and the loop below would then report 0 errors -- the exact
    # "derived check fails silently when the derivation breaks" shape
    # ATTR-4's sibling gate already guards against.
    pairs = _firms_referencing_columns(repo_root)
    if not pairs:
        return [
            f"[RETAIN-FK] parsed 0 `REFERENCES firms(id)` declarations from "
            f"{len(list(migrations_dir.glob('*.sql')))} migration file(s) -- the derivation is broken, "
            "this check is measuring nothing"
        ]

    errors = []
    for table, column in sorted(pairs):
        if table in covered_by_deletion and column == "firm_id":
            continue  # the row itself is deleted, taking the FK with it
        release_match = re.search(
            rf"UPDATE\s+{re.escape(table)}\s+SET\s+{re.escape(column)}\s*=\s*NULL\s+WHERE\s+{re.escape(column)}\s*=\s*\?1",
            body,
        )
        if not release_match:
            errors.append(
                f"[RETAIN-FK] {table}.{column} references firms(id) and is neither deleted with its "
                "own row nor released in hardDeleteExpiredFirms() -- the firms DELETE will throw "
                "SQLITE_CONSTRAINT_FOREIGNKEY for any firm with a row pointing at it here"
            )
        elif release_match.start() > firms_delete_match.start():
            errors.append(
                f"[RETAIN-FK] {table}.{column}'s release runs AFTER `DELETE FROM firms` in "
                "hardDeleteExpiredFirms() -- too late to prevent the FK violation"
            )
    return errors


# GATE-8 (AuditLab, 2026-08-21, LOW, self-directed): the original pattern
# only matched backtick-delimited SQL literals. This codebase also writes
# SQL as `.prepare("...")` with double quotes (stop(), confirmIfPending(),
# updateFirmMemberRole() among others) -- zero exposure today (both real
# cycle-bump statements happen to use backticks), but the same blind spot
# GATE-7 closed for the retention-coverage gate's own CREATE TABLE parser.
# Widened to match either delimiter.
_CYCLE_BUMP_SQL_RE = re.compile(
    r"`([^`]*?cycle\s*=\s*cycle\s*\+\s*1[^`]*?)`" r'|"([^"]*?cycle\s*=\s*cycle\s*\+\s*1[^"]*?)"', re.DOTALL
)


def check_snoozed_until_cleared_on_cycle_bump(repo_root: Path) -> list[str]:
    """AuditLab SNOOZE-1 (MEDIUM, 2026-08-21, orchestrator-approved defense-
    in-depth, self-directed as a static gate rather than a runtime schema
    change): migration 0040's own invariant is that a snooze from the PRIOR
    cycle must never suppress the NEW cycle's reminders, so every UPDATE
    that bumps `cycle` must also clear `snoozed_until` in the same
    statement -- exactly the one line rearm() omitted while its twin
    applyRenewAndRearm() had it. subscribers has no column recording which
    cycle a snooze was set during, so a genuinely cycle-aware RUNTIME check
    in scheduler.ts would need a migration; this instead closes the same
    gap at the source that actually decays -- a future cycle-bumping
    UPDATE that forgets the one line -- the same shape check_retention_coverage()
    above uses for a different invariant. Source-scanned (every backtick-
    OR double-quote-delimited SQL literal containing `cycle = cycle + 1`
    -- GATE-8, AuditLab, 2026-08-21: the original backtick-only pattern
    missed this codebase's double-quoted `.prepare("...")` calls, zero
    exposure today since both real cycle-bump statements use backticks,
    but the same blind spot GATE-7 closed for the retention gate), not
    imported, same pattern every sibling guard in this file uses."""
    store_ts = repo_root / "worker" / "src" / "store.ts"
    if not store_ts.exists():
        print("  (skipping snoozed-until-on-cycle-bump check -- worker/ tree not present in this checkout)")
        return []
    text = store_ts.read_text(encoding="utf-8")
    matches = _CYCLE_BUMP_SQL_RE.findall(text)
    errors = []
    # GATE-11 (AuditLab, 2026-08-22): if `cycle = cycle + 1`'s exact
    # whitespace/quoting shape ever changes, this regex silently matches
    # nothing and the check passes on zero statements examined.
    if not matches:
        return ["[SNOOZE] found ZERO cycle-bumping UPDATE statements in store.ts matching "
                "_CYCLE_BUMP_SQL_RE -- the SQL's shape changed or the statements are gone, and this "
                "check is measuring nothing and must be repaired."]
    for i, (backtick_sql, dquote_sql) in enumerate(matches, start=1):
        sql = backtick_sql or dquote_sql
        if "snoozed_until" not in sql:
            snippet = " ".join(sql.split())[:100]
            errors.append(
                f"[SNOOZE] a cycle-bumping UPDATE in store.ts (occurrence {i}: \"{snippet}...\") does not "
                "also clear snoozed_until in the same statement -- a snooze from the prior cycle would "
                "silently suppress reminders in the new one, contradicting migration 0040's own stated "
                "invariant. Add `snoozed_until = NULL` to this UPDATE's SET clause."
            )
    return errors


def _skip_return_type_to_body_brace(text: str, i: int) -> int | None:
    """GATE-13 (AuditLab, 2026-08-22, found by mutation testing):
    `_balanced_brace_function_bodies` used to take the FIRST `{` after the
    parameter list as the body-open -- wrong whenever the return type
    itself contains a `{`, e.g. `Promise<{ id: string }>` or a bare/union
    object-literal return type (`{ ok: true } | { ok: false; error:
    string }`, real code in worker/src/password.ts). 26 real store.ts
    functions were invisible to both check_write_endpoint_rate_limits
    (SEC-2) and check_demo_locked_mutation_coverage (DEMO-9) because of
    this -- their bodies were truncated to just the return type's own
    object literal, which contains no SQL and no demo_locked reference.

    `i` is the position right after the parameter list's closing `)`.
    Returns the index of the real body-opening `{`, or None if the shape
    is unrecognizable (caller should skip this match, same as before).

    Walks the return-type expression (everything between `:` and the
    body), tracking balanced `<...>` (generics), `(...)` (function
    types), and `[...]` (array types) so a `{` inside any of those is
    never mistaken for the body. A bare top-level `{...}` block (object
    literal type, not nested in any of the above) is scanned to its own
    close, then re-examined: if immediately followed by another `{` or by
    a `|`/`&` connector (a union/intersection of object-literal types),
    it was type syntax and scanning continues past it; otherwise it WAS
    the function body, and its own opening position is the answer. Does
    not currently handle an intersection/union chain broken by an
    unparenthesized non-object type between two object-literal arms
    (e.g. `{ a: 1 } | SomeAlias | { b: 2 }`) -- not a shape this codebase
    uses; would fall through to the "not '{' or '|'/'&'" default-skip
    branch below and likely still resolve correctly since SomeAlias itself
    is just skipped character-by-character before the next `|`/`{`."""
    n = len(text)

    def skip_ws(pos: int) -> int:
        while pos < n and text[pos].isspace():
            pos += 1
        return pos

    def skip_balanced(pos: int, open_ch: str, close_ch: str) -> int | None:
        depth = 0
        j = pos
        while j < n:
            if text[j] == open_ch:
                depth += 1
            elif text[j] == close_ch:
                depth -= 1
                if depth == 0:
                    return j + 1
            j += 1
        return None

    i = skip_ws(i)
    if i < n and text[i] == "{":
        return i  # no return-type annotation at all
    if i >= n or text[i] != ":":
        return None
    i += 1
    while True:
        i = skip_ws(i)
        if i >= n:
            return None
        c = text[i]
        if c == "{":
            close = skip_balanced(i, "{", "}")
            if close is None:
                return None
            block_start = i
            k = skip_ws(close)
            if k < n and text[k] == "{":
                i = k
                continue
            if k < n and text[k] in "|&":
                i = k + 1
                continue
            return block_start  # nothing type-shaped follows -- this was the body
        if c in "<([":
            close = skip_balanced(i, c, {"<": ">", "(": ")", "[": "]"}[c])
            if close is None:
                return None
            i = close
            continue
        i += 1  # an identifier/keyword/connector character -- keep scanning


def _balanced_brace_function_bodies(text: str, name_pattern: str) -> list[tuple[str, str]]:
    """Balanced-brace parse: for every `(export )?(async )?function <name>(...)`
    whose name matches `name_pattern`, returns (name, full body text
    including the outer braces). Source-scanned, not imported -- same
    posture every sibling guard in this file uses so it runs without a
    TypeScript toolchain."""
    results = []
    for m in re.finditer(rf"(?:export )?(?:async )?function ({name_pattern})\s*\(", text):
        name = m.group(1)
        # Balance the parameter list's own parens (a default value like
        # `now: Date = new Date()` has a nested pair) rather than assuming
        # the first ')' anywhere is the real close.
        depth = 0
        i = m.end() - 1
        while i < len(text):
            if text[i] == "(":
                depth += 1
            elif text[i] == ")":
                depth -= 1
                if depth == 0:
                    i += 1
                    break
            i += 1
        else:
            continue
        start = _skip_return_type_to_body_brace(text, i)
        if start is None:
            continue
        depth = 0
        j = start
        while j < len(text):
            if text[j] == "{":
                depth += 1
            elif text[j] == "}":
                depth -= 1
                if depth == 0:
                    break
            j += 1
        results.append((name, text[start : j + 1]))
    return results


def _mutating_store_functions(store_src: str) -> set[str]:
    """AuditLab (self-found, 2026-08-22, while building DEMO-9's structural
    gate): the SQL-keyword regex this derivation runs is meant to search
    the CONTENTS of a `.prepare(\\`...\\`)` template literal -- but
    `_blank_strings_and_comments()` blanks every string/template literal's
    contents (space-for-char, by design, so a comment or unrelated string
    mentioning a keyword can't be misread as real code). Run in sequence,
    the blank pass erases the SQL text before the keyword regex ever sees
    it. The result: this derivation has matched ZERO functions against the
    real store.ts since it was written -- verified directly, not inferred --
    which means both of its callers (`check_write_endpoint_rate_limits`
    SEC-2 and `check_demo_locked_mutation_coverage` DEMO-9) have been
    silently vacuous: every handler's `if not any(f"store.{{fn}}(" ...):
    continue` always continues, so neither gate has ever been able to
    flag a real missing-rate-limit or missing-demo_locked defect. `/security/`'s
    "every write endpoint is rate-limited" claim has been resting on
    discipline alone, not on the gate that was built to enforce it.

    Fix: run the SQL-keyword regex against the RAW body (comments/strings
    intact) instead -- `_balanced_brace_function_bodies` and
    `_strip_dead_if_false_blocks` already brace-count raw, unblanked text
    elsewhere in this file (SQL/strings in this codebase never contain an
    unbalanced brace), so this is no less safe, and a `.prepare(` call
    appearing coincidentally inside a comment is not a real pattern this
    codebase has anywhere -- checked via a positive control (a synthetic
    store.ts fixture where blanking would produce zero matches and this
    version correctly finds 3, matching setPrimaryMember/updateFirmMemberRole/
    removeFirmMember's real shapes) before wiring this into either caller."""
    mutating_fns = set()
    for name, body in _balanced_brace_function_bodies(store_src, r"\w+"):
        live_body = _strip_dead_if_false_blocks(body)
        if re.search(r"\.prepare\(\s*[`\"'][^`\"']*?\b(?:INSERT|UPDATE|DELETE)\b", live_body, re.IGNORECASE):
            mutating_fns.add(name)
    return mutating_fns


def check_write_endpoint_rate_limits(repo_root: Path) -> list[str]:
    """AuditLab SEC-2 (LOW, 2026-08-07): the third hand-maintained-list
    decay found in ~24 hours, and the one sibling of the pattern that
    hadn't landed a hard gate yet -- SEC-1 fixed 7 write endpoints that
    shipped with no rate limit (4 of them from copying a sibling's
    session+CSRF shape without the checkRateLimit line), but nothing
    asserted new write endpoints keep the pattern. /security/'s own claim
    ("Every write endpoint is rate-limited...") only stays true if
    something enforces it.

    Deliberately scoped to index.ts's handle* functions ONLY (unlike
    check_demo_locked_email_coverage()'s DEMO-5 broadening to every
    worker/src/*.ts function) -- AuditLab flagged this same index.ts-only
    scoping assumption on that guard and it's worth being explicit here:
    "rate limit" is a per-HTTP-request concept, and handle* functions are
    the only HTTP-request-triggered code in this codebase. scheduler.ts's
    cron isn't triggered by a request at all (no caller to rate-limit), so
    broadening this guard the same way would be a category error, not
    just extra work.

    A handle* function in index.ts is "write" if it calls a store.ts
    function whose OWN SQL contains INSERT/UPDATE/DELETE -- derived from
    store.ts's actual .prepare() calls, not guessed from the handler or
    store function's name (a store function like `rearm` or `stop` doesn't
    obviously read as a write verb), same "source of truth, not
    convention" posture check_retention_coverage already uses against
    store.ts. Every such handler must reference checkRateLimit(, unless
    allowlisted below with the reason a rate limit doesn't apply there."""
    index_ts = repo_root / "worker" / "src" / "index.ts"
    store_ts = repo_root / "worker" / "src" / "store.ts"
    if not index_ts.exists() or not store_ts.exists():
        print("  (skipping write-endpoint-rate-limit check -- worker/ tree not present in this checkout)")
        return []

    store_src = store_ts.read_text(encoding="utf-8")
    mutating_fns = _mutating_store_functions(store_src)

    index_src = index_ts.read_text(encoding="utf-8")

    # name -> reason a per-caller rate limit doesn't apply here. Every entry
    # names why, same discipline check_demo_locked_email_coverage's
    # allowlist already established.
    allowlisted = {
        "handleStripeWebhook": "Stripe-signed (verified via webhook secret) server-to-server callback, not a "
        "client-reachable form -- rate-limiting it risks dropping legitimate billing events "
        "under a burst, and the signature check is the real access control here",
        "handleSmsInbound": "Twilio-signed (verified via X-Twilio-Signature, isValidTwilioSignature()) "
        "server-to-server callback, same category as handleStripeWebhook above -- rate-limiting it "
        "risks dropping a legitimate burst of real inbound STOP replies, and the signature check is "
        "the real access control here, not a counter",
        "handleEmailEventsWebhook": "Resend-signed (Svix-style svix-id/svix-timestamp/svix-signature "
        "headers, verifyResendEventSignature()) server-to-server callback, same category as "
        "handleStripeWebhook/handleSmsInbound above -- rate-limiting it risks dropping a legitimate "
        "burst of real bounce/complaint deliveries, and the signature check is the real access "
        "control here, not a counter",
        # Token-keyed action links (AuditLab's own suggested exception
        # category): each takes a large random unguessable `token` as its
        # actual identifier, so the token's own entropy -- not a per-IP/
        # global counter -- is the real access control. Confirmed each
        # genuinely requires `token: string | null` before doing anything,
        # not just named like one.
        "handleFirmLoginVerify": "consumes a firm login/magic-link token (store.verifyAndConsumeLoginToken) -- "
        "the token's entropy is the access control, not a counter",
        "handleSubscriberLoginVerify": "consumes a subscriber login/magic-link token (store.verifyAndConsumeSubscriberLoginToken)",
        "handleRoadmapNotifyConfirm": "consumes a roadmap-notify confirmation token",
        "handleUnsubscribe": "consumes a subscriber's own unsubscribe token -- the one-click, no-login unsubscribe promise means this can't require a session, and the token itself is the only credential by design",
        "handleSnooze": "consumes a subscriber's own snooze token (store.snoozeByToken)",
        "handleRearm": "consumes a subscriber's own rearm token (store.renewAndRearmByToken)",
        "handleDripCourseUnsubscribe": "consumes a drip-course enrollment's own unsubscribe token (store.stopDripCourseByToken) -- same one-click, no-login, token-is-the-credential shape as handleUnsubscribe",
        "handleFirmAdminUnsubscribe": "consumes a firm's own admin_unsubscribe_token (store.findFirmByAdminUnsubscribeToken, migration 0062, AuditLab UNSUB-2) -- same one-click, no-login, token-is-the-credential shape as handleUnsubscribe, RFC 8058 List-Unsubscribe-Post requires this to work without a session",
        "handleFeatureIdeaSignupUnsubscribe": "consumes a feature-idea signup row's own id-as-token (store.optOutFeatureIdeaSignupByToken, migration 0065, AuditLab UNSUB-4) -- same one-click, no-login, token-is-the-credential shape as handleUnsubscribe, RFC 8058 List-Unsubscribe-Post requires this to work without a session",
        # AuditLab GATE-13 (2026-08-22): these 4 were invisible to this gate
        # until _balanced_brace_function_bodies' return-type-brace bug was
        # fixed (their bodies had been truncated to Promise<...>'s own
        # return-type text). Each is the exact same one-click, no-login,
        # token-is-the-credential shape as handleUnsubscribe right above --
        # not a newly-discovered gap, just newly visible.
        "handleConfirm": "consumes a subscriber's own confirm_token (store.confirmIfPending) -- same one-click, no-login, token-is-the-credential shape as handleUnsubscribe",
        "handleRenewed": "consumes a subscriber's own token via store.stop(..., \"renewed\") -- the exact same call handleUnsubscribe makes with a different reason string, same token-is-the-credential shape",
        "handleNewsletterConfirm": "consumes a newsletter subscriber's own confirm token (store.confirmNewsletterSubscriberIfPending) -- same one-click, no-login, token-is-the-credential shape as handleUnsubscribe",
        "handleNewsletterUnsubscribe": "consumes a newsletter subscriber's own unsubscribe token (store.unsubscribeNewsletterSubscriber) -- same one-click, no-login, token-is-the-credential shape as handleUnsubscribe, RFC 8058 List-Unsubscribe-Post requires this to work without a session",
        # PR6-B (migration 0086, 2026-10-02): the primary dashboard load --
        # called on every page view/tab switch by design, the opposite of
        # the rare, deliberate actions a per-caller counter is meant to
        # throttle. Session-authenticated already (the real access
        # control); the one mutating call it now makes
        # (reconcileRosterPauseState) is idempotent and derives its result
        # entirely from already-stored facts, so hammering it has no abuse
        # value to bound -- same reasoning MUTATING_GET_HANDLERS' entry for
        # this same function uses for the CSRF-4 half of this exact change.
        "handleFirmLicensesList": "primary dashboard load, called on every page view by design; its one mutating call (reconcileRosterPauseState) is idempotent and server-derived, nothing to rate-limit against",
    }

    errors = []
    found_names = set()
    candidates_found = 0
    # GATE-11 (AuditLab, 2026-08-22): the exact SEC-2 vacuity this was self-
    # found while fixing -- assert the SQL-derived set itself is non-empty,
    # not just that nothing downstream matched it.
    if not mutating_fns:
        errors.append(
            "[RATELIMIT] _mutating_store_functions() derived ZERO mutating functions from store.ts "
            "-- the .prepare(/INSERT|UPDATE|DELETE detection broke again, and this check is "
            "measuring nothing and must be repaired."
        )
    # GATE-155 (AuditLab, MED, 2026-12-07): the population was index.ts's
    # handle* functions calling a mutating store.* function. A request
    # handler in another module (tracked_links.ts's handleTrackedLink) or a
    # handler writing through its own inline `.prepare("INSERT ...")` was
    # invisible, so /r/<code> wrote per request with no limiter while
    # /security/ said every write endpoint is rate-limited (TL-12). Now: every
    # worker/src/*.ts handle* function, and a write is a mutating store.* call
    # OR an inline mutating SQL literal in the handler's own body.
    handler_bodies = []
    for ts_file in sorted((repo_root / "worker" / "src").glob("*.ts")):
        handler_bodies += _balanced_brace_function_bodies(ts_file.read_text(encoding="utf-8"), r"handle\w+")
    inline_write_re = re.compile(r"\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b")
    for name, raw_body in handler_bodies:
        found_names.add(name)
        # GUARD-1 (AuditLab, 2026-08-20): same hardening as the mutating_fns
        # scan above -- single-pass tokenizer, then strip dead if(false)
        # blocks, before the checkRateLimit( substring search, so a bypass
        # shaped like `if (false) { checkRateLimit(...) }` or a string
        # literal mentioning "checkRateLimit(" can't fool it. Deliberately
        # NOT requiring checkRateLimit( inside a live if()-condition the way
        # check_demo_locked_email_coverage does -- real usage here is
        # typically `const limited = await checkRateLimit(...); if
        # (limited) return 429;`, a statement followed by a separate
        # condition, not the call itself inside the if().
        inline_write = bool(inline_write_re.search(re.sub(r"/\*.*?\*/|//[^\n]*", " ", raw_body, flags=re.S)))
        body = _blank_strings_and_comments(raw_body)
        body = _strip_dead_if_false_blocks(body)
        if not inline_write and not any(f"store.{fn}(" in body for fn in mutating_fns):
            continue
        candidates_found += 1
        if "checkRateLimit(" in body:
            continue
        covered, expiry_error = _allowlist_covers(allowlisted, name)
        if covered:
            continue
        if expiry_error:
            errors.append(f"[RATELIMIT] {expiry_error}")
            continue
        errors.append(
            f"[RATELIMIT] {name}() writes (a mutating store.* call or inline INSERT/UPDATE/DELETE) but has no checkRateLimit() "
            "and isn't in check_write_endpoint_rate_limits()'s allowlist -- either add a rate limit, "
            "or add it to the allowlist with the reason one doesn't apply"
        )

    stale_allowlist = sorted(set(allowlisted) - found_names)
    if stale_allowlist:
        errors.append(
            f"[RATELIMIT] allowlist entry for function(s) that no longer exist: {', '.join(stale_allowlist)}"
        )
    # The old /go/mtcpa shape: a write inline in routeRequest()'s own
    # preamble, outside every handle* body, so no arm above could see it.
    # Every mutating SQL literal in index.ts must sit inside a handle*
    # function (whose body the arm above then checks).
    index_handler_spans = []
    for hm in re.finditer(r"(?:export )?(?:async )?function (handle\w+)\s*\(", index_src):
        bodies = _balanced_brace_function_bodies(index_src[hm.start():], re.escape(hm.group(1)))
        if bodies:
            rel = index_src[hm.start():].find(bodies[0][1])
            index_handler_spans.append((hm.start(), hm.start() + rel + len(bodies[0][1])))
    index_no_comments = re.sub(r"/\*.*?\*/|//[^\n]*", lambda c: re.sub(r"[^\n]", " ", c.group(0)), index_src, flags=re.S)
    inline_writes = list(inline_write_re.finditer(index_no_comments))
    stray = [
        index_src.count("\n", 0, sm.start()) + 1
        for sm in inline_writes
        if not any(a0 <= sm.start() < b0 for a0, b0 in index_handler_spans)
    ]
    if stray:
        errors.append(
            "[RATELIMIT] mutating SQL inline in index.ts outside every handle* function "
            f"(line(s) {', '.join(map(str, stray))}) -- no rate-limit gate can see it; move it into a handler"
        )
    if not inline_writes:
        errors.append("[RATELIMIT] found ZERO inline mutating SQL in index.ts -- the inline-write arm is measuring nothing")
    if mutating_fns and candidates_found == 0:
        errors.append(
            "[RATELIMIT] found ZERO index.ts handle* functions calling a mutating store.* function -- "
            "the call shape (`store.<fn>(`) changed or nothing matched, and this check is measuring "
            "nothing and must be repaired."
        )
    return errors


_SRC289_RETIRED_UNIVERSALS = (
    # (built page relative to docs/, retired phrase) -- each was a universal the
    # operational_record class falsified (SRC-289, AuditLab 2026-11-22).
    ("methodology/index.html", "must trace to two independent things"),
    ("methodology/index.html", "That's the same standard behind every date on this site"),
    ("methodology/index.html", "labeled “Source of record.”"),
    ("index.html", "sourced-to-codified-"),
    ("index.html", "clearly labeled when only the board page confirms it"),
    # SRC-290 (AuditLab LOW, 2026-11-22): the meta/og/twitter/JSON-LD description
    # slots kept "labeled by which" after the body dropped it; 19 of 55 state
    # pages carry neither label.
    ("methodology/index.html", "labeled by which — never a guess"),
    ("es/methodology/index.html", "labeled by which — never a guess"),
)


def check_operational_class_disclosed(repo_root: Path, docs_dir: Path) -> list[str]:
    """SRC-289 (AuditLab HIGH, 2026-11-22): /methodology/ and / generalised
    over the data as if every date were codified-sourced, while 10 records in
    8 states cite the regulator's own operational records
    (citation_class: operational_record). Ties the two surfaces to the data:
    if the class exists, /methodology/ must name its label, every state with
    an operational record must carry the index "Official records" badge
    unless it already carries the stronger "Partial citation" one, and the
    retired universals must stay gone."""
    sys.path.insert(0, str(repo_root))
    try:
        import generate as _g
    except Exception as e:
        return [f"[GATE-20] generate.py could not be imported ({type(e).__name__}: {e}); check_operational_class_disclosed() is measuring nothing and must be repaired."]
    recs = json.loads((repo_root / "data" / "cpa_deadlines.json").read_text(encoding="utf-8"))["records"]
    by_slug: dict[str, list[dict]] = {}
    for r in recs:
        by_slug.setdefault(r["state_slug"], []).append(r)
    op_slugs = {s for s, rs in by_slug.items() if any(_g._is_operational_record(r) for r in rs)}
    partial_slugs = {s for s, rs in by_slug.items() if any(_g._record_citation_status(r) == "partial" for r in rs)}
    errors = []
    meth = docs_dir / "methodology" / "index.html"
    idx = docs_dir / "index.html"
    if not meth.exists() or not idx.exists():
        return [f"[SRC289] {meth} or {idx} missing -- check_operational_class_disclosed() is measuring nothing"]
    meth_html = meth.read_text(encoding="utf-8")
    idx_html = idx.read_text(encoding="utf-8")
    if op_slugs and "Confirmed via official records" not in meth_html:
        errors.append("[SRC289] data has operational_record citations but /methodology/ never names the "
                      "\"Confirmed via official records\" label -- the sourcing rule must disclose the class")
    cards = re.findall(r'<a class="state-card[^"]*" href="([^"/]+)/"[^>]*>(.*?)</a>', idx_html, flags=re.S)
    if len(cards) != len(by_slug):
        errors.append(f"[SRC289] parsed {len(cards)} index state cards but the data has {len(by_slug)} states -- "
                      "the card shape changed and this check is measuring nothing; repair the regex")
    badged = {slug for slug, body in cards if ">Official records</div>" in body}
    want = op_slugs - partial_slugs
    if badged != want:
        errors.append(f"[SRC289] index \"Official records\" badge set != operational states: "
                      f"missing {sorted(want - badged)}, unexpected {sorted(badged - want)}")
    for rel, phrase in _SRC289_RETIRED_UNIVERSALS:
        page = docs_dir / rel
        if page.exists() and phrase in page.read_text(encoding="utf-8"):
            errors.append(f"[SRC289] /{rel} contains the retired universal {phrase!r}, falsified by the "
                          "operational_record class")
    return errors


def check_stale_note_full_opacity(docs_dir: Path) -> list[str]:
    """A11Y-43 (AuditLab MEDIUM, 2026-11-22): opacity on .verified-stale-note
    dropped the staleness caveat to 3.53:1 / 3.84:1 in the light theme (AA
    needs 4.5:1; at --muted on --accent-bg it needs opacity >= 0.98). The
    caveat must render at full opacity."""
    css = docs_dir / "styles.css"
    if not css.exists():
        return [f"[A11Y43] {css} missing -- check_stale_note_full_opacity() is measuring nothing"]
    rules = re.findall(r"\.verified-stale-note\s*\{([^}]*)\}", css.read_text(encoding="utf-8"))
    if not rules:
        return ["[A11Y43] no .verified-stale-note rule in styles.css -- check_stale_note_full_opacity() is measuring nothing"]
    if any(re.search(r"(^|;)\s*opacity\s*:", r) for r in rules):
        return ["[A11Y43] .verified-stale-note sets opacity; the staleness caveat must render at full "
                "opacity (AA 4.5:1 fails below 0.98 on --accent-bg)"]
    return []


_SRC292_NOTE = "(that check read the state board&rsquo;s own page)"
# SRC-294 (AuditLab MEDIUM, 2026-11-23): a PDF source_url is not a page.
_SRC294_PDF_NOTE = "(that check re-read a PDF file posted on the state board&rsquo;s site"


def _src292_board_recheck(r: dict, codified: bool) -> bool:
    # Independent of generate._latest_check_read_board_page so the gate is not
    # the helper checking itself: every verification_history entry dated
    # last_verified is an auto-anchor line served from source_url.
    if not codified:
        return False
    lv, vh, src = r.get("last_verified") or "", r.get("verification_history") or "", r.get("source_url")
    cites = {r.get("citation_url")} | {l.get("url") for l in (r.get("citation_links") or []) if isinstance(l, dict)}
    if not (lv and vh and src) or src in cites:
        return False
    day = [e for e in re.split(r"(?=\b\d{4}-\d{2}-\d{2} \()", vh) if e.startswith(lv)]
    if not day:
        return False
    for e in day:
        m = re.search(r"confirmed via (\S+?),", e)
        if "auto-anchor" not in e[:80] or not m or m.group(1) != src:
            return False
    return True


def check_board_recheck_disclosed(repo_root: Path, docs_dir: Path) -> list[str]:
    """SRC-292 (AuditLab MEDIUM, 2026-11-23): the codified trust-line sentence
    ("checked against the state's codified statute ... not just a board webpage")
    sat beside a Last-verified date that was advanced only by an auto-anchor read
    of the board's own page. Every page whose displayed date comes from such a
    record must say so, and no other page may.

    GATE-145 (AuditLab MEDIUM, 2026-11-23): this read only docs/<state>/ (9 of the
    24 note-bearing pages). trust_line() also renders the note on the firm landing
    pages (the record _firm_relevant_record() picks) and on the reinstatement pages
    (a data/reinstatement.json record). All three families are checked now, and any
    other docs page carrying either note is an error, so a fourth renderer cannot
    ship the sentence unguarded."""
    sys.path.insert(0, str(repo_root))
    try:
        import generate as generate_module
    except Exception as e:
        return [f"[SRC292] generate.py could not be imported ({type(e).__name__}: {e}); "
                "check_board_recheck_disclosed() is measuring nothing"]
    data = json.loads((repo_root / "data" / "cpa_deadlines.json").read_text(encoding="utf-8"))
    rein = json.loads((repo_root / "data" / "reinstatement.json").read_text(encoding="utf-8"))
    by_slug: dict[str, list[dict]] = {}
    for r in data["records"]:
        by_slug.setdefault(r["state_slug"], []).append(r)
    targets: list[tuple[str, str, list[dict]]] = []
    for slug, recs in sorted(by_slug.items()):
        targets.append((slug, min(r["last_verified"] for r in recs), recs))
        firm = generate_module._firm_relevant_record(recs)
        if firm:
            targets.append((f"{slug}-cpa-firm-renewal", firm["last_verified"], [firm]))
    for r in rein["records"]:
        targets.append((f"{r['state_slug']}-cpa-license-reinstatement", r["last_verified"], [r]))
    errors, checked, covered = [], {"state": 0, "firm": 0, "reinstatement": 0}, set()
    for slug, shown, recs in targets:
        page = docs_dir / slug / "index.html"
        if not page.exists():
            continue
        covered.add(page.resolve())
        fam = ("firm" if slug.endswith("-cpa-firm-renewal")
               else "reinstatement" if slug.endswith("-cpa-license-reinstatement") else "state")
        checked[fam] += 1
        gov = next((
            r for r in recs
            if r["last_verified"] == shown
            and _src292_board_recheck(r, generate_module._record_citation_status(r) == "codified")
        ), None)
        html = page.read_text(encoding="utf-8")
        has_page, has_pdf = _SRC292_NOTE in html, _SRC294_PDF_NOTE in html
        if gov is None:
            if has_page or has_pdf:
                errors.append(f"[SRC292] /{slug}/ says the last check read a board page/PDF, but the "
                              "governing record's last_verified entry is not a board-source auto-anchor")
            continue
        is_pdf = urllib.parse.urlsplit(gov["source_url"]).path.lower().endswith(".pdf")
        if is_pdf and not has_pdf:
            errors.append(f"[SRC294] /{slug}/ Last-verified date came from an auto-anchor re-read of a "
                          "PDF (not a page) but the trust line does not say it was a PDF")
        if is_pdf and has_page:
            errors.append(f"[SRC294] /{slug}/ trust line calls a PDF source 'the state board's own page'")
        if not is_pdf and not has_page:
            errors.append(f"[SRC292] /{slug}/ Last-verified date came from a board-page auto-anchor "
                          "read but the trust line does not say so")
        if not is_pdf and has_pdf:
            errors.append(f"[SRC294] /{slug}/ trust line says PDF but the governing source_url is a page")
    for fam, n in checked.items():
        if n == 0:
            errors.append(f"[GATE145] no {fam} pages found -- check_board_recheck_disclosed() is "
                          "measuring nothing for that family")
    for page in sorted(docs_dir.rglob("index.html")):
        if page.resolve() in covered:
            continue
        html = page.read_text(encoding="utf-8", errors="replace")
        if _SRC292_NOTE in html or _SRC294_PDF_NOTE in html:
            errors.append(f"[GATE145] {page.relative_to(docs_dir).as_posix()} carries the board-recheck "
                          "note but no check maps it to a governing record")
    return errors


def check_i18n_reviewed_entries_not_stale(repo_root: Path) -> list[str]:
    """i18n.py's t() already refuses to show an unreviewed or stale Spanish
    string at runtime (falls back to English) -- that's the primary
    protection. This is the data-integrity backstop: if an ES entry is
    marked reviewed=True but its stored en_hash does NOT match the
    CURRENT hash of the English string it claims to translate, something
    is wrong (a hand-edit set reviewed=True without actually re-approving
    the new English text, or the hash was computed against stale EN).
    That combination is exactly the "not self-certified" invariant this
    whole i18n system exists to enforce -- fail loud rather than let a
    reviewed-but-actually-stale translation quietly ship."""
    sys.path.insert(0, str(repo_root))
    try:
        import i18n
    except Exception as e:
        # GATE-20 (AuditLab, 2026-08-29): was a truly silent skip.
        return [f"[GATE-20] i18n.py could not be imported ({type(e).__name__}: {e}); check_i18n_reviewed_entries_not_stale() is measuring nothing and must be repaired."]
    errors = []
    for key, entry in i18n.ES.items():
        if key not in i18n.EN:
            errors.append(f"[I18N] i18n.py ES has a translation for {key!r}, which no longer exists in EN -- remove the stale entry")
            continue
        if entry.get("reviewed") and entry.get("en_hash") != i18n.en_hash(key):
            errors.append(
                f"[I18N] i18n.py ES[{key!r}] is marked reviewed=True but its en_hash doesn't match "
                f"the current English text -- either the English changed after review (needs a fresh "
                f"draft + re-review, not reviewed=True carried over) or the hash was set wrong. "
                f"A reviewed=True entry must always be provably translated FROM the current EN string."
            )
    return errors


def _strip_ws(s: str) -> str:
    return re.sub(r"\s+", "", s)


def check_date_bound_parity(repo_root: Path) -> list[str]:
    """AuditLab PROC-12 (LOW, 2026-10-26). The signup date pickers' client
    bounds (generate.py _DATE_BOUND_RUNTIME_JS, served on every page that
    carries a data-dr-bound input) and the worker's accept/reject bounds
    (worker/src/index.ts license_expiration_date, anchor_date, Florida
    certificate date) are duplicated with no cross-check. The class failed
    twice in two days -- DATE-14 (anchor max frozen at build date) and
    DATE-15 (client keyed to the later of local/UTC while the worker keys to
    UTC) -- and both were found by audit, not by a gate. This pins both
    sides: the worker's bound expressions and 400 strings must be present
    as shipped, USER_DEADLINE_MAX_DAYS must agree between deadline.ts and
    generate.py, and every built page's bound script must use UTC, the
    worker's future window, and the worker's 366*10-day anchor floor (read
    from index.ts, not hardcoded). A change to either side fails here until
    the other side and this check are updated together. Fails closed on a
    missing file or zero bound pages."""
    tag = "[PROC-12]"
    errs: list[str] = []
    index_ts = repo_root / "worker" / "src" / "index.ts"
    deadline_ts = repo_root / "worker" / "src" / "deadline.ts"
    gen_py = repo_root / "generate.py"
    for p in (index_ts, deadline_ts, gen_py):
        if not p.exists():
            return [f"{tag} {p.relative_to(repo_root).as_posix()} not found -- date-bound parity "
                    "can't be verified and this check must be repaired."]

    m_ts = re.search(r"export const USER_DEADLINE_MAX_DAYS = (\d+);", deadline_ts.read_text(encoding="utf-8"))
    m_py = re.search(r"^_USER_DEADLINE_MAX_DAYS = (\d+)", gen_py.read_text(encoding="utf-8"), re.M)
    if not m_ts or not m_py:
        return [f"{tag} USER_DEADLINE_MAX_DAYS not found in "
                f"{'worker/src/deadline.ts' if not m_ts else 'generate.py'} -- this check must be repaired."]
    max_days = int(m_ts.group(1))
    if int(m_py.group(1)) != max_days:
        errs.append(f"{tag} generate.py _USER_DEADLINE_MAX_DAYS={m_py.group(1)} but worker/src/deadline.ts "
                    f"USER_DEADLINE_MAX_DAYS={max_days}: the client future window disagrees with the worker.")

    ts_raw = index_ts.read_text(encoding="utf-8")
    ts = _strip_ws(ts_raw)
    m_floor = re.search(r"minAnchorDate=newDate\(todayUtcForAnchor\.getTime\(\)-(\d+)\*(\d+)\*86_400_000\);", ts)
    if not m_floor:
        errs.append(f"{tag} worker/src/index.ts: anchor floor `minAnchorDate = new Date(todayUtcForAnchor"
                    ".getTime() - N * M * 86_400_000)` not found -- re-anchor this check on the new expression.")
        floor_days = None
    else:
        floor_days = int(m_floor.group(1)) * int(m_floor.group(2))
    # Each pin ends at its closing `)`/`;` so an appended slack term breaks it.
    utc_today = "=newDate(Date.UTC({n}.getUTCFullYear(),{n}.getUTCMonth(),{n}.getUTCDate()));"
    server_exprs = [
        "todayUtcForAnchor" + utc_today.format(n="nowForAnchor"),
        "if(parsedAnchor.getTime()>todayUtcForAnchor.getTime())",
        "if(parsedAnchor.getTime()<minAnchorDate.getTime())",
        "todayUtcForCert" + utc_today.format(n="nowForCert"),
        "if(parsedCertDate.getTime()>todayUtcForCert.getTime())",
        "todayUtc" + utc_today.format(n="now"),
        "if(parsedDate.getTime()<=todayUtc.getTime())",
        "maxDate=newDate(todayUtc.getTime()+USER_DEADLINE_MAX_DAYS*86_400_000);",
        "if(parsedDate.getTime()>maxDate.getTime())",
    ]
    for expr in server_exprs:
        if expr not in ts:
            errs.append(f"{tag} worker/src/index.ts: bound expression `{expr}` (whitespace-stripped) not found. "
                        "If the worker's bound changed, change _DATE_BOUND_RUNTIME_JS to match and re-pin here.")
    for msg in ("needs a date that already happened -- your last issuance or renewal, not a future date.",
                "That date looks too far in the past -- please double-check your license.",
                "That date has already passed -- please double-check your license.",
                "That date looks too far out -- please double-check your license.",
                "Florida needs a certificate date that already happened, not a future date."):
        if msg not in ts_raw:
            errs.append(f"{tag} worker/src/index.ts: 400 string \"{msg}\" not found -- a bound check was "
                        "removed or reworded; re-pin it here deliberately.")

    docs_dir = repo_root / "docs"
    want = ["varutc=iso(now)", "returnd.toISOString().slice(0,10)", "el.min=addDays(utc,1)",
            f"el.max=addDays(utc,{max_days})", "el.max=utc"]
    if floor_days is not None:
        want.append(f"el.min=addDays(utc,-{floor_days})")
    banned = ["getTimezoneOffset", ".getFullYear(", ".getMonth(", ".getDate(", "latest"]
    script_re = re.compile(r"<script[^>]*>(.*?)</script>", re.S | re.I)
    # PROC-30 (AuditLab, 2026-11-15): the emitted data-dr-bound kinds and the kinds the runtime
    # JS branches on are also duplicated, and the JS has no else -- an emitted kind it doesn't
    # name gets no bounds at all, silently. Both sets are read from the built page itself.
    kind_attr_re = re.compile(r'data-dr-bound="([^"]*)"')
    kind_js_re = re.compile(r"""kind===?["']([^"']+)["']""")
    pages = 0
    bad: dict[str, list[str]] = {}
    unhandled: dict[str, list[str]] = {}
    for page in sorted(docs_dir.rglob("*.html")) if docs_dir.exists() else []:
        html = page.read_text(encoding="utf-8", errors="replace")
        if "data-dr-bound" not in html:
            continue
        pages += 1
        bound = [s for s in script_re.findall(html) if "data-dr-bound" in s]
        if len(bound) != 1:
            bad.setdefault(f"{len(bound)} bound scripts (expected 1)", []).append(page.relative_to(docs_dir).as_posix())
            continue
        js = _strip_ws(bound[0])
        handled = set(kind_js_re.findall(js))
        emitted = set(kind_attr_re.findall(script_re.sub("", html)))
        if not handled:
            unhandled.setdefault("no `kind === '...'` branch found in the bound script (this check "
                                 "must be re-anchored)", []).append(page.relative_to(docs_dir).as_posix())
        for k in sorted(emitted - handled):
            unhandled.setdefault(f'data-dr-bound="{k}" is emitted but the bound script only handles '
                                 f'{sorted(handled)}', []).append(page.relative_to(docs_dir).as_posix())
        for w in want:
            if w not in js:
                bad.setdefault(f"missing `{w}`", []).append(page.relative_to(docs_dir).as_posix())
        for b in banned:
            if b in js:
                bad.setdefault(f"contains `{b}`", []).append(page.relative_to(docs_dir).as_posix())
    if pages == 0:
        errs.append(f"{tag} found NO built page with a data-dr-bound input under docs/ -- the signup "
                    "forms moved or the build is missing; this check is measuring nothing.")
    for why, ps in bad.items():
        errs.append(f"{tag} date-bound script {why} on {len(ps)} page(s), e.g. {', '.join(ps[:3])} -- "
                    "client bounds no longer match the worker's (UTC, +1..+USER_DEADLINE_MAX_DAYS, "
                    "<= today, >= today-366*10).")
    for why, ps in unhandled.items():
        errs.append(f"[PROC-30] {why} on {len(ps)} page(s), e.g. {', '.join(ps[:3])} -- an unhandled "
                    "kind keeps its stale build-time min/max with no runtime re-key. Add the branch to "
                    "generate.py _DATE_BOUND_RUNTIME_JS (and its worker bound) or fix the emitted kind.")
    return errs


def check_json_ld_script_breakout(repo_root: Path) -> list[str]:
    """AuditLab JSONLD-1 (2026-09-26, latent not live): generate.py's
    _json_ld_html() embeds json.dumps() output directly inside a <script
    type="application/ld+json"> block. json.dumps() passes '<' straight
    through, so a value containing the literal text '</script>' closes the
    tag early -- everything after it renders as markup, not JSON. The fix
    (_json_ld_script_safe()) escapes '<' to the six literal characters
    '\\u003c'; a real regression here is a guard that LOOKS present (a
    reader sees a .replace("<", ...) call) but resolves to a no-op if the
    backslash in the escape sequence is ever accidentally unescaped in
    Python source -- exactly what happened when this was first drafted.
    So this asserts the ACTUAL runtime behavior against a hostile value,
    not just that some replace() call exists. Also asserts against a real
    regression AssetLab hit while making the fix more reviewable: writing
    the U+2028/U+2029 search argument as escape-sequence TEXT on both sides
    of .replace() (instead of the actual character on the search side)
    silently turns it into a no-op that leaks the raw separator -- caught
    only by executing the code, never by reading the diff.

    GATE-32 (AuditLab, LOW, 2026-09-26): a real </script> breakout still
    FAILS this gate, but not via the assertion written to catch it -- the
    extraction regex below is non-greedy, so on a real breakout it stops
    AT the injected closer and the captured body never contains '</script>'
    (the closer sits just past the capture boundary). The gate used to fall
    through to the JSON round-trip check instead, reporting "the escaping
    broke the payload" -- true, but it points an operator at the escaping
    helper rather than at a tag breakout. Counting closers in the RAW html,
    before extraction, catches the same failure with the right message."""
    sys.path.insert(0, str(repo_root))
    try:
        import generate as generate_module
    except Exception as e:
        return [
            f"[JSONLD-1] generate.py could not be imported ({type(e).__name__}: {e}); "
            f"check_json_ld_script_breakout() is measuring nothing and must be repaired."
        ]
    hostile = {
        "name": "CPA Board </script><img src=x onerror=alert(1)>",
        "sep": chr(0x2028) + chr(0x2029),
    }
    try:
        html = generate_module._json_ld_html([hostile])
    except Exception as e:
        return [f"[JSONLD-1] _json_ld_html() raised {type(e).__name__}: {e} on a hostile value it must handle safely."]
    errors = []
    if html.count("</script>") != 1:
        errors.append(
            f"[JSONLD-1][GATE-32] _json_ld_html([hostile]) produced {html.count('</script>')} '</script>' "
            f"closer(s) instead of exactly 1 -- a value containing the literal text '</script>' is closing "
            f"the tag early, letting anything after it (e.g. an <img onerror=...>) execute as markup. "
            f"_json_ld_script_safe() must escape '<'."
        )
        return errors
    bodies = re.findall(r'<script type="application/ld\+json">(.*?)</script>', html, re.S)
    if len(bodies) != 1:
        return [
            f"[JSONLD-1] _json_ld_html([hostile]) produced {len(bodies)} <script>...</script> block(s) "
            f"for one schema instead of exactly 1 -- a breakout is splitting or multiplying the tag."
        ]
    body = bodies[0]
    if chr(0x2028) in body or chr(0x2029) in body:
        errors.append(
            "[JSONLD-1] A raw U+2028/U+2029 separator survives unescaped inside generate.py's JSON-LD "
            "<script> block -- the .replace() call for it is a no-op (its search argument no longer "
            "matches the real character)."
        )
    if errors:
        return errors
    try:
        roundtripped = json.loads(body)
    except json.JSONDecodeError as e:
        errors.append(f"[JSONLD-1] The escaped JSON-LD body is not valid JSON ({e}) -- the escaping broke the payload.")
        return errors
    if roundtripped != hostile:
        errors.append(
            f"[JSONLD-1] The escaped JSON-LD body round-trips to {roundtripped!r}, not the original "
            f"{hostile!r} -- the escaping changed the data, not just its script-safety."
        )
    return errors


def check_inline_script_json_breakout(repo_root: Path) -> list[str]:
    """AuditLab XSS-2 (2026-10-23, MEDIUM, latent): rule-change event text (model output) and i18n
    strings were interpolated into plain inline <script> blocks via bare json.dumps(), which
    check_json_ld_script_breakout() cannot see (its regex only matches application/ld+json). Two
    halves, both required: (1) _script_json() must actually defuse a hostile value at runtime, since
    a no-op .replace() reads as present (the JSONLD-1 trap); (2) generate.py must carry no bare
    '{json.dumps(' f-string interpolation left, so a new site can't skip the helper. The positive
    control in (2) is that '{_script_json(' is present at all."""
    sys.path.insert(0, str(repo_root))
    try:
        import generate as generate_module
    except Exception as e:
        return [f"[XSS-2] generate.py could not be imported ({type(e).__name__}: {e}); this gate is measuring nothing."]
    errors = []
    hostile = {"summary": "Rule </script><img src=x onerror=alert(1)> and </SCRIPT >", "n": [1, "a<b"]}
    try:
        out = generate_module._script_json(hostile)
    except Exception as e:
        return [f"[XSS-2] _script_json() raised {type(e).__name__}: {e} on a hostile value."]
    if "<" in out:
        errors.append("[XSS-2] _script_json() output still contains a raw '<' -- a '</script>' in the value would close the inline script tag.")
    try:
        if json.loads(out) != hostile:
            errors.append("[XSS-2] _script_json() output does not round-trip to the original value -- the escaping changed the data.")
    except json.JSONDecodeError as e:
        errors.append(f"[XSS-2] _script_json() output is not valid JSON ({e}).")
    # End to end through the real page pipeline. _strip_shipped_comments() splits on the literal
    # '</script>' BEFORE terser runs, but a browser also ends the element on other spellings
    # (AuditLab/SecurityLab 2026-10-23: 7 of 8 shipped), so each one is pushed through and the
    # shipped body is judged by the HTML tokenizer's rule: '</script' + whitespace, '/' or '>'.
    end_tag = re.compile(r"</script[\t\n\f\r />]", re.I)
    spellings = ["</script>", "</SCRIPT>", "</Script >", "</script\t>", "</script\n>", "</script\f>",
                 "</script\r>", "</script/>", "</script x>", "<!--<script>"]
    for sp in spellings:
        val = generate_module._script_json({"s": "a " + sp + "<img src=x onerror=alert(1)> b"})
        try:
            page = generate_module._strip_shipped_comments("<script>var X = " + val + ";</script>")
        except Exception as e:
            errors.append(f"[XSS-2] the shipped-page pipeline failed on {sp!r} ({type(e).__name__}: {e}).")
            continue
        body = page[len("<script>"):-len("</script>")] if page.startswith("<script>") and page.endswith("</script>") else page
        if not (page.startswith("<script>") and page.endswith("</script>")) or end_tag.search(body) or "<!--" in body:
            errors.append(f"[XSS-2] a value containing {sp!r} breaks out of its inline <script> after the shipped-page pipeline.")
    src = (repo_root / "generate.py").read_text(encoding="utf-8")
    bare = src.count("{json.dumps(")
    if bare:
        errors.append(f"[XSS-2] generate.py has {bare} bare '{{json.dumps(' interpolation(s); use _script_json() for anything inside a <script> body.")
    if "{_script_json(" not in src:
        errors.append("[XSS-2] no '{_script_json(' call sites found in generate.py -- the ratchet above is measuring nothing.")
    return errors


def check_email_link_helper_usage(repo_root: Path) -> list[str]:
    """AuditLab EMAIL-2 (LOW-MED, filed 2026-08-08, widened 2026-08-12): dark
    mode recolors links by CSS class (.dr-accent/.dr-btn), not by attribute --
    a hand-rolled `<a style="color:...">` with no dr- class keeps its light-
    mode color on a dark card (2.72:1 measured, vs 7.54:1 through
    textLink()). The finding's own root-cause note: half the 6 instances
    were introduced by a LATER commit (7d6ca102, the UNSUB-2 fix) that had
    nothing stopping it from hand-rolling a new link. This is that stop.

    Flags any `<a href=...>` in emails.ts carrying an inline `style="color:`
    with no `class="dr-` in the same opening tag -- textLink()'s own
    definition is exempt because its two template-literal halves both
    contain `class="dr-accent"` before the `style="color:` half, same for
    button()'s `class="dr-btn"` (which never matches `style="color:` at all
    -- its style starts `display:inline-block;background:...`). The shell
    logo link is exempt too: its style is `text-decoration:none`, no color."""
    emails_ts = repo_root / "worker" / "src" / "emails.ts"
    if not emails_ts.exists():
        print("  (skipping email-link-helper check -- worker/ tree not present in this checkout)")
        return []
    src = emails_ts.read_text(encoding="utf-8")
    errors = []
    anchors_found = 0
    for m in re.finditer(r'<a\s+href="[^"]*"([^>]*)>', src):
        anchors_found += 1
        attrs = m.group(1)
        if 'style="color:' in attrs and 'class="dr-' not in attrs:
            line_no = src.count("\n", 0, m.start()) + 1
            errors.append(
                f"[EMAIL-LINK] emails.ts:{line_no} -- hand-rolled <a> with an inline color and no "
                f"dr- class; dark mode will not recolor it (EMAIL-2 class). Use textLink()/button() "
                f"instead of a raw anchor tag."
            )
    # GATE-11 (AuditLab, 2026-08-22): if emails.ts stops building `<a
    # href="...">` tags in this exact shape (e.g. a template-string
    # refactor), this regex silently matches nothing and the check passes
    # on zero anchors examined -- there are dozens of real ones today.
    if anchors_found == 0:
        return ["[EMAIL-LINK] found ZERO <a href=\"...\"> tags in emails.ts -- the anchor-tag shape "
                "changed or they're gone entirely, and this check is measuring nothing and must be "
                "repaired."]
    return errors


# Orchestrator consent-gate directive (Devin, 2026-08-21, filed during the
# DEAD-2 investigation): "NOTHING is sent without my consent." Any NEW send
# pass wired into scheduled() going forward must call
# requireSendApproval(env, "<name>") (scheduler.ts) at its own entry point.
# These 8 are the passes dispatched BEFORE that directive existed and are
# explicitly NOT required to retrofit it -- the directive's own scope was
# going-forward only, not a sweep of every existing send. Do NOT add a name
# here to make a new pass pass this gate; grandfathering is for history,
# not for skipping the actual requirement on new work.
GRANDFATHERED_PRE_CONSENT_GATE_PASSES = {
    "runReminderPass",
    "runDripCoursePass",
    "runRuleChangeAlertPass",
    "runDigestPass",
    "runSlackAlertPass",
    "runTeamsAlertPass",
    "runSmsAlertPass",
    "runComplianceNewsletterPass",
}


def _bracket_match(src: str, open_brace_index: int) -> int | None:
    """Returns the index of the `{` at open_brace_index's own matching `}`,
    or None if unbalanced. Shared by check_send_pass_consent_gate_coverage()
    below for both scheduled()'s body and each dispatched pass's body --
    same "no TypeScript toolchain" source-scan posture as every other
    gate in this file."""
    depth = 0
    for i in range(open_brace_index, len(src)):
        if src[i] == "{":
            depth += 1
        elif src[i] == "}":
            depth -= 1
            if depth == 0:
                return i
    return None


def check_send_pass_consent_gate_coverage(repo_root: Path) -> list[str]:
    """AuditLab advisory (2026-08-21, orchestrator-approved): the consent
    gate's fail-closed default (requireSendApproval()) is solid, but
    ADOPTION of it by a future pass #9 still depended on the author reading
    a comment and choosing to call it -- structurally the same "trust the
    prose" shape the whole directive exists to close, just moved up one
    level. Same in-house precedent as check_retention_coverage()'s
    FIRM_SCOPED_TABLES check: extract every run*Pass awaited inside
    scheduled() (worker/src/index.ts) and require each one to either call
    requireSendApproval() in its own body (scheduler.ts), or appear in the
    explicit GRANDFATHERED_PRE_CONSENT_GATE_PASSES list above. Converts
    "the next author will remember" into "the next author cannot forget."
    """
    index_ts = repo_root / "worker" / "src" / "index.ts"
    scheduler_ts = repo_root / "worker" / "src" / "scheduler.ts"
    # AuditLab observation (2026-08-21, orchestrator-approved, same class as
    # GATE-10): a missing worker/src/ file used to return [] here -- a
    # silent clean pass, unlike every OTHER guard clause in this function
    # (below), which fails closed with a real error. Matched to this
    # function's own posture rather than left as its one fail-open exit.
    if not index_ts.exists() or not scheduler_ts.exists():
        return ["[CONSENT-GATE] worker/src/index.ts or worker/src/scheduler.ts not found -- "
                "consent-gate coverage can't be verified and must be repaired."]

    index_src = index_ts.read_text(encoding="utf-8")
    sig_m = re.search(r"async scheduled\([^)]*\)[^{]*\{", index_src)
    if not sig_m:
        return ["[CONSENT-GATE] worker/src/index.ts's scheduled() handler not found -- "
                "consent-gate coverage can't be verified and must be repaired."]
    body_end = _bracket_match(index_src, sig_m.end() - 1)
    if body_end is None:
        return ["[CONSENT-GATE] scheduled()'s closing brace not found (unbalanced braces?) -- "
                "consent-gate coverage can't be verified and must be repaired."]
    scheduled_body = index_src[sig_m.end() - 1 : body_end]

    passes = sorted(set(re.findall(r"await\s+(run\w+Pass)\(env\b", scheduled_body)))
    if not passes:
        return ["[CONSENT-GATE] found NO run*Pass dispatches inside scheduled(). Either the cron "
                "dispatch changed shape or nothing is wired -- this check is measuring nothing and "
                "must be repaired."]

    scheduler_src = scheduler_ts.read_text(encoding="utf-8")
    errors = []
    for pass_name in passes:
        if pass_name in GRANDFATHERED_PRE_CONSENT_GATE_PASSES:
            continue
        fn_m = re.search(rf"export async function {re.escape(pass_name)}\([^)]*\)[^{{]*\{{", scheduler_src)
        if not fn_m:
            errors.append(
                f"[CONSENT-GATE] {pass_name} is dispatched in scheduled() but its definition was not "
                f"found in scheduler.ts as `export async function {pass_name}(...)` -- consent-gate "
                f"coverage can't be verified for it."
            )
            continue
        fn_end = _bracket_match(scheduler_src, fn_m.end() - 1)
        fn_body = scheduler_src[fn_m.end() - 1 : fn_end] if fn_end is not None else ""
        # GATE-68 (2026-10-24): a comment naming requireSendApproval() used to
        # satisfy this with the real call deleted -- test code only.
        if "requireSendApproval(" not in _blank_strings_and_comments(fn_body):
            errors.append(
                f"[CONSENT-GATE] {pass_name} is dispatched in scheduled() but is neither in "
                f"GRANDFATHERED_PRE_CONSENT_GATE_PASSES nor calls requireSendApproval() in its own "
                f"body -- a new send pass must not go live without Devin's explicit consent-gate "
                f"sign-off (orchestrator directive, 2026-08-21)."
            )
    return errors


# AuditLab GATE-25 (LOW, 2026-09-10): CSRF-2, AUTH-1, and CSRF-4 each
# independently defined `return\s+await\s+(handle\w+)\(` to find dispatched
# handlers -- which is blind to the 6 GET routes index.ts dispatches as
# `return handleX(url)` (no `await`, legal since they return a Response
# directly rather than a Promise). All 6 are the /assistant/* routes, each
# `(url: URL): Response` with no `env`/D1 handle at all -- provably unable to
# touch tenant data, so this was a coverage-claim gap, not a live leak.
# Single source of truth now, so a future widening can't fix two gates and
# miss the third the way three independent copies just did.
_HANDLER_DISPATCH_RE = re.compile(r"return\s+(?:await\s+)?(handle\w+)\(")


# GATE-155 (AuditLab, MED, 2026-12-07): CSRF-2, AUTH-1 and CSRF-4 each
# classify a dispatch by the nearest PRECEDING `request.method === "X"`
# literal. A dispatch that comes before the first such literal had method
# None and was silently dropped by all three -- handleTrackedLink (/r/<code>,
# any method, writes D1) sat there unseen since August. Such a dispatch must
# now be named here with the reason it is method-agnostic, or the gates fail
# loudly ("unclassifiable dispatch"). Audited both ways: an entry that is no
# longer an unclassified dispatch is stale and fails too.
METHOD_AGNOSTIC_DISPATCHES = {
    "handleTrackedLink": "/r/<code> outreach redirect, answers any method; no session or cookie read, "
    "nothing request-controlled reaches Location; per-IP checkRateLimit before its one INSERT (TL-12)",
    "handleMtcpaClick": "/go/mtcpa newsletter redirect, answers any method; no session or cookie read, "
    "fixed Location; per-IP checkRateLimit before its one INSERT (TL-12)",
}


def _unclassified_dispatch_errors(src: str, tag: str) -> list[str]:
    """Shared GATE-155 arm for every nearest-preceding-method dispatch gate."""
    method_re = re.compile(r'request\.method\s*===\s*"(\w+)"')
    events = [(m.start(), "method", m.group(1)) for m in method_re.finditer(src)]
    events += [(m.start(), "dispatch", m.group(1)) for m in _HANDLER_DISPATCH_RE.finditer(src)]
    events.sort(key=lambda e: e[0])
    current_method = None
    unclassified: set[str] = set()
    for _, kind, val in events:
        if kind == "method":
            current_method = val
        elif current_method is None:
            unclassified.add(val)
    errors = []
    unexplained = sorted(unclassified - set(METHOD_AGNOSTIC_DISPATCHES))
    if unexplained:
        errors.append(
            f"[{tag}] unclassifiable dispatch(es) -- dispatched before any `request.method ===` literal in "
            f"index.ts, so this gate cannot tell read from write: {', '.join(unexplained)}. Move the dispatch "
            "under a method branch, or name it in METHOD_AGNOSTIC_DISPATCHES with the reason."
        )
    stale = sorted(set(METHOD_AGNOSTIC_DISPATCHES) - unclassified)
    if stale:
        errors.append(
            f"[{tag}] METHOD_AGNOSTIC_DISPATCHES names handler(s) that are no longer dispatched ahead of "
            f"every method literal: {', '.join(stale)} -- remove the stale entry."
        )
    return errors




# AuditLab CSRF-2 (LOW advisory, 2026-08-21, orchestrator-approved): the
# 55-call/29-exempt origin-check partition over every write-dispatched
# handler in worker/src/index.ts is correct today only because someone
# keeps it correct by hand -- nothing catches drift. First raised under
# SESS-1 (2026-08-20) as an unfiled structural note and genuinely lost;
# re-found and given an ID specifically so it gets a real disposition.
# Grouped by REASON, matching AuditLab's own exhaustive item-35 audit --
# do NOT add a name here without the same reasoning: a handler belongs in
# exactly one bucket because it is provably read-only, provably
# pre-authentication, provably signature-verified, or provably reachable
# only via a single-use emailed token, not because it's inconvenient to
# add originAllowed().
CSRF_EXEMPT_WRITE_HANDLERS = {
    # Emailed single-use token (15) -- dispatched from the ACTION_PATHS
    # switch, gated by a cryptographically random, single-use token
    # (newToken()) a store lookup invalidates on first use; guessing is
    # infeasible and a correct guess is spent immediately.
    "handleConfirm": "emailed-token",
    "handleRearm": "emailed-token",
    "handleRenewed": "emailed-token",
    "handleRenewedNextCycle": "emailed-token",
    "handleSnooze": "emailed-token",
    "handleUnsubscribe": "emailed-token",
    "handleDigestUnsubscribe": "emailed-token",
    "handleDripCourseUnsubscribe": "emailed-token",
    "handleFeatureIdeaSignupUnsubscribe": "emailed-token",
    "handleFirmAdminUnsubscribe": "emailed-token",
    "handleNewsletterConfirm": "emailed-token",
    "handleNewsletterUnsubscribe": "emailed-token",
    "handleRoadmapNotifyConfirm": "emailed-token",
    "handleFirmLoginVerify": "emailed-token",
    "handleSubscriberLoginVerify": "emailed-token",
    # Webhook signature (3) -- authenticated by a cryptographic signature
    # over the raw body (Stripe/Resend/Twilio each verified separately),
    # which a same-site cookie could never satisfy regardless of origin.
    "handleStripeWebhook": "webhook-signature",
    "handleEmailEventsWebhook": "webhook-signature",
    "handleSmsInbound": "webhook-signature",
    # Session-authenticated but READ-ONLY (4) -- POST only because they
    # take a JSON body; each calls a read-only store function (no INSERT/
    # UPDATE/DELETE), and the reply is unreadable cross-origin regardless
    # (corsHeaders() sets an exact-origin Access-Control-Allow-Origin,
    # never reflected, empty in production).
    "handleMobilityCheck": "read-only",
    "handleMobilityCheckBatch": "read-only",
    "handleMobilityCheckRoster": "read-only",
    "handleFirmMobilityFirmCheck": "read-only",
    # Pre-authentication public forms (7) -- no victim session exists yet
    # for a forged request to ride; six carry Turnstile plus a rate limit,
    # handleDemoLogin is covered by the central ACTION_PATHS double-submit
    # nonce instead (see actionCsrfOk()).
    "handleFirmSignup": "pre-auth",
    "handleFirmLead": "pre-auth",
    "handleFirmLogin": "pre-auth",
    "handleSubscribe": "pre-auth",
    "handleNewsletterSubscribe": "pre-auth",
    "handleSubscriberLoginRequest": "pre-auth",
    "handleDemoLogin": "pre-auth",
}


def check_origin_check_coverage(repo_root: Path) -> list[str]:
    """AuditLab CSRF-2 advisory (2026-08-21, orchestrator-approved): every
    write-dispatched handler in worker/src/index.ts must either call
    originAllowed() in its own body, or be named (with a reason) in
    CSRF_EXEMPT_WRITE_HANDLERS above. Same anchoring style as
    check_send_pass_consent_gate_coverage(): tracks the nearest-preceding
    `request.method === "..."` for every `return await handleXxx(...)`
    dispatch found anywhere in the file (this naturally covers both the
    main url.pathname route table AND the ACTION_PATHS token-dispatch
    switch, since both sit inside the same method-gated block), and
    treats POST/PATCH/DELETE dispatches as writes. Audited in BOTH
    directions per the approved spec: a write handler missing both the
    call and the exemption fails, and an exemption naming a handler that
    is no longer write-dispatched (renamed, removed, or reclassified)
    fails too, so the list can't rot into a rubber stamp."""
    index_ts = repo_root / "worker" / "src" / "index.ts"
    if not index_ts.exists():
        return ["[CSRF-2] worker/src/index.ts not found -- origin-check coverage can't be verified "
                "and must be repaired."]
    src = index_ts.read_text(encoding="utf-8")

    method_re = re.compile(r'request\.method\s*===\s*"(\w+)"')
    dispatch_re = _HANDLER_DISPATCH_RE
    events = [(m.start(), "method", m.group(1)) for m in method_re.finditer(src)]
    events += [(m.start(), "dispatch", m.group(1)) for m in dispatch_re.finditer(src)]
    events.sort(key=lambda e: e[0])

    current_method = None
    write_handlers: set[str] = set()
    for _, kind, val in events:
        if kind == "method":
            current_method = val
        # AuditLab CSRF-3 (LOW, 2026-08-21, orchestrator-approved): PUT was
        # missing from this tuple. Latent only -- zero PUT-dispatched routes
        # exist in index.ts today -- but a synthetic test confirmed a PUT
        # handler was invisible to this gate before this fix. Added while
        # the file is open, before the first real PUT route makes it live.
        elif current_method in ("POST", "PATCH", "DELETE", "PUT"):
            write_handlers.add(val)

    if not write_handlers:
        return ["[CSRF-2] found NO write-dispatched (POST/PATCH/DELETE/PUT) handlers in index.ts. "
                "Either the dispatch shape changed or nothing is wired -- this check is measuring "
                "nothing and must be repaired."]

    errors = _unclassified_dispatch_errors(src, "CSRF-2")
    stale_exemptions = sorted(set(CSRF_EXEMPT_WRITE_HANDLERS) - write_handlers)
    if stale_exemptions:
        errors.append(
            "[CSRF-2] CSRF_EXEMPT_WRITE_HANDLERS names handler(s) that are no longer "
            f"write-dispatched in index.ts (renamed, removed, or reclassified): "
            f"{', '.join(stale_exemptions)} -- remove the stale entry."
        )

    # GATE-25 follow-up (AuditLab, 2026-09-10): was `async function` only,
    # so a synchronous, non-exempted handler reported a misleading
    # "definition was not found" instead of the real reason. Dormant until
    # f3049f1d1 (same day) made the 6 assistant handlers -- the only sync
    # ones in the tree -- reachable here at all; confirmed live by removing
    # one from its allowlist and reading the corrected message.
    for name in sorted(write_handlers - set(CSRF_EXEMPT_WRITE_HANDLERS)):
        fn_m = re.search(rf"(?:async\s+)?function {re.escape(name)}\([^)]*\)[^{{]*\{{", src)
        if not fn_m:
            errors.append(
                f"[CSRF-2] {name} is write-dispatched in index.ts but its definition was not found "
                f"as `async function {name}(...)` -- origin-check coverage can't be verified for it."
            )
            continue
        fn_end = _bracket_match(src, fn_m.end() - 1)
        fn_body = src[fn_m.end() - 1 : fn_end] if fn_end is not None else ""
        # AuditLab CSRF-3 (LOW, 2026-08-21, orchestrator-approved): the bare
        # substring check below is defeated by a comment that merely NAMES
        # originAllowed() -- confirmed on the exact handler this gate exists
        # to catch a regression of (handleFirmLogout, whose comment reads
        # "originAllowed() call, where every sibling firm route has one").
        # Stripped before the membership test; verified to flip that
        # handler from pass to fail with the real call removed, while
        # leaving all handlers with a genuine call passing.
        fn_body_no_comments = re.sub(r"/\*.*?\*/", " ", fn_body, flags=re.S)
        fn_body_no_comments = re.sub(r"//[^\n]*", " ", fn_body_no_comments)
        if "originAllowed(" not in fn_body_no_comments:
            errors.append(
                f"[CSRF-2] {name} is write-dispatched in index.ts but is neither in "
                f"CSRF_EXEMPT_WRITE_HANDLERS nor calls originAllowed() in its own body -- a "
                f"state-changing handler reachable by a same-site cookie needs one or the other."
            )
    return errors


# AuditLab AUTH-1 (LOW, 2026-08-28): the CSRF-origin gate above covers every
# write-dispatched handler but selects on POST/PATCH/DELETE/PUT, so a GET
# handler is invisible to it -- as it was, when this was written, to every
# other gate in this file (GATE-157: CSRF-4 below now also selects GET
# dispatches).
# Read routes are the whole of charter scope #1's data-leak surface, so the
# one route class with no coverage assertion is the class where a miss
# leaks rather than mutates. Seeded with the 3 handlers AuditLab's own live
# sweep (2026-08-28) confirmed are correctly public, out of 21 total
# GET-dispatched handlers at the time (GATE-25, 2026-09-10, widened the
# dispatch pattern to also see the non-`await` form -- 30 total today, +6
# more added below with the same reasoning) -- do NOT add a name here
# without the same "provably no tenant data" reasoning
# check_origin_check_coverage's sibling dict demands for writes.
PUBLIC_READ_HANDLERS = {
    # OAuth handshake (2) -- no session exists yet for either leg; the
    # callback is what CREATES the session, so it cannot itself require one.
    "handleOauthStart": "pre-auth",
    "handleOauthCallback": "pre-auth",
    # GATE-25 (AuditLab, 2026-09-10): the /assistant/* routes (6) -- newly
    # visible once _HANDLER_DISPATCH_RE started matching the non-`await`
    # `return handleX(url)` dispatch form these use. Each is
    # `(url: URL): Response`, synchronous, no `env` parameter at all -- there
    # is no D1 handle in scope for these to read or write tenant data with.
    "handleAssistantDeadline": "public-no-tenant-data",
    "handleAssistantCpe": "public-no-tenant-data",
    "handleAssistantReinstatement": "public-no-tenant-data",
    "handleAssistantRenewalFee": "public-no-tenant-data",
    "handleAssistantMobility": "public-no-tenant-data",
    "handleAssistantRuleChanges": "public-no-tenant-data",
}


def check_read_route_auth_coverage(repo_root: Path) -> list[str]:
    """AuditLab AUTH-1 advisory (LOW, 2026-08-28): every GET-dispatched
    handler in worker/src/index.ts must either call one of the
    session-establishing helpers (any `require*Session*(` variant --
    requireFirmSession/requireFirmSessionWithFirm/
    requireFirmSessionAndPaidTier/requireSubscriberSession, or
    requireFirmRole, which doesn't carry "Session" in its name -- in its
    own body, OR call constantTimeEqual() as evidence of the X-Debug-Secret
    shared-secret pattern (handleAttrSummary, Orchestrator ruling
    2026-10-02: traffic-attribution counts are business data, gated the
    same way POST /debug/run-reminder-pass already was -- no session
    exists for an internal/fleet caller to establish), or be named (with a
    reason) in PUBLIC_READ_HANDLERS above.
    Matching by the "Session" substring rather than an exact name list on
    purpose: a first draft hardcoded 3 names, missed
    requireFirmSessionWithFirm/AndPaidTier entirely, and produced 9 false
    positives against real, correctly-gated handlers -- caught by running
    it against the live file as a positive/negative control before
    shipping, not by inspection. Same anchoring/comment-stripping
    machinery as check_origin_check_coverage (its sibling for writes):
    tracks the nearest-preceding `request.method === "..."` for every
    `return await handleXxx(...)` dispatch, treating GET dispatches as
    reads. Audited in both directions so the allowlist can't rot into a
    rubber stamp: a read handler missing both the helper call and the
    allowlist entry fails, and an allowlist entry naming a handler that is
    no longer GET-dispatched (renamed, removed, or reclassified) fails
    too."""
    index_ts = repo_root / "worker" / "src" / "index.ts"
    if not index_ts.exists():
        return ["[AUTH-1] worker/src/index.ts not found -- read-route auth "
                "coverage can't be verified and must be repaired."]
    src = index_ts.read_text(encoding="utf-8")

    method_re = re.compile(r'request\.method\s*===\s*"(\w+)"')
    dispatch_re = _HANDLER_DISPATCH_RE
    events = [(m.start(), "method", m.group(1)) for m in method_re.finditer(src)]
    events += [(m.start(), "dispatch", m.group(1)) for m in dispatch_re.finditer(src)]
    events.sort(key=lambda e: e[0])

    current_method = None
    read_handlers: set[str] = set()
    for _, kind, val in events:
        if kind == "method":
            current_method = val
        elif current_method == "GET":
            read_handlers.add(val)

    if not read_handlers:
        return ["[AUTH-1] found NO GET-dispatched handlers in index.ts. Either the dispatch "
                "shape changed or nothing is wired -- this check is measuring nothing and "
                "must be repaired."]

    errors = _unclassified_dispatch_errors(src, "AUTH-1")
    stale_allowlist = sorted(set(PUBLIC_READ_HANDLERS) - read_handlers)
    if stale_allowlist:
        errors.append(
            "[AUTH-1] PUBLIC_READ_HANDLERS names handler(s) that are no longer "
            f"GET-dispatched in index.ts (renamed, removed, or reclassified): "
            f"{', '.join(stale_allowlist)} -- remove the stale entry."
        )

    # `Session` substring, not an exact name list -- see the docstring
    # above for why an exact list already produced 9 false positives here.
    # requireFirmRole() doesn't carry "Session" in its name, so it needs
    # its own alternative.
    session_helper_re = re.compile(r"require\w*Session\w*\(|requireFirmRole\(|constantTimeEqual\(")
    # GATE-25 follow-up (AuditLab, 2026-09-10) -- see check_origin_check_coverage's
    # sibling comment for the async-only body-lookup fix this mirrors.
    for name in sorted(read_handlers - set(PUBLIC_READ_HANDLERS)):
        fn_m = re.search(rf"(?:async\s+)?function {re.escape(name)}\([^)]*\)[^{{]*\{{", src)
        if not fn_m:
            errors.append(
                f"[AUTH-1] {name} is GET-dispatched in index.ts but its definition was not "
                f"found as `async function {name}(...)` -- read-route auth coverage can't be "
                f"verified for it."
            )
            continue
        fn_end = _bracket_match(src, fn_m.end() - 1)
        fn_body = src[fn_m.end() - 1 : fn_end] if fn_end is not None else ""
        fn_body_no_comments = re.sub(r"/\*.*?\*/", " ", fn_body, flags=re.S)
        fn_body_no_comments = re.sub(r"//[^\n]*", " ", fn_body_no_comments)
        if not session_helper_re.search(fn_body_no_comments):
            errors.append(
                f"[AUTH-1] {name} is GET-dispatched in index.ts but is neither in "
                f"PUBLIC_READ_HANDLERS nor calls requireFirmSession()/requireFirmRole()/"
                f"requireSubscriberSession() in its own body -- a read handler reachable "
                f"without a session check leaks tenant data to any caller."
            )
    return errors


# AuditLab CSRF-4 (LOW, 2026-09-10): CSRF-2 above covers write-dispatched
# (POST/PATCH/DELETE/PUT) handlers, and AUTH-1 covers every GET-dispatched
# handler for session presence -- but neither asks whether a GET handler
# MUTATES. A mutating GET is worse than an uncovered write: `<img src="...">`
# triggers it cross-site with the victim's cookies attached, with no
# preflight and no origin header for a check like CSRF-2's to inspect. Seeded
# with the 5 handlers AuditLab's own transitive call-graph sweep (2026-09-10)
# found reaching a mutating store.ts/sender.ts/validation.ts function, out of
# 24 total GET-dispatched handlers at the time (GATE-25, same day, widened
# the dispatch pattern -- 30 total today; the 6 newly-visible /assistant/*
# routes take no `env` parameter at all and were confirmed to reach nothing
# mutating, so no new entry was needed here) -- do NOT add a name here
# without reading the actual defense the way AuditLab did for the two OAuth
# callbacks
# (consumeOauthState's fail-closed, browser-bound single-use token).
MUTATING_GET_HANDLERS = {
    # Rate-limit/bookkeeping writes (3) -- state-changing, but nothing an
    # attacker gains from forging the request cross-site.
    "handleFirmPacketExport": "infrastructural-write (rate-limit counter only)",
    "handleFirmSlackConnectStart": "infrastructural-write (rate-limit counter + OAuth state row, itself CSRF-inert -- the state row is looked up by its own random id, not trusted input)",
    "handleOauthStart": "infrastructural-write (rate-limit counter + OAuth state row, same reasoning)",
    "handleAttrSummary": "infrastructural-write (rate-limit counter only, same reasoning as handleFirmPacketExport)",
    # PR6-B (migration 0086, 2026-10-02): reconcileRosterPauseState() is a
    # pure, idempotent, DERIVED reconciliation off already-stored facts
    # (live roster count vs. the firm's own cap, trial status, any
    # existing explicit pick) -- nothing an attacker chooses or supplies.
    # A forged cross-site GET can't read the response (CORS) and can't
    # influence WHICH staff end up paused (deterministic earliest-added
    # math, or an existing admin pick); it can only cause this firm's own
    # already-correct state to be (re-)computed early, which is the exact
    # behavior the real dashboard load triggers on purpose. Same
    # "infrastructural-write, nothing to gain by forging it" category as
    # the three entries above.
    "handleFirmLicensesList": "infrastructural-write (idempotent roster-pause reconciliation off server-derived facts, same reasoning as handleFirmPacketExport)",
    # OAuth callbacks (2) -- GET by protocol necessity; the only possible
    # defense is the `state` parameter, verified end to end by AuditLab:
    # consumeOauthState() requires state to exist, be unused, be unexpired,
    # AND its stored binding hash to match a hash of the dr_oauth_handshake
    # cookie (HttpOnly/Secure/SameSite=Lax, read from the cookie, never the
    # URL) -- an attacker's own binding cookie never matches the victim's
    # stored hash, so the redemption fails closed. Single-use is enforced by
    # a conditional `UPDATE ... WHERE used_at IS NULL` requiring changes==1.
    "handleFirmSlackConnectCallback": "oauth-state-bound (consumeOauthState fails closed on browser-bound hash)",
    "handleOauthCallback": "oauth-state-bound (consumeOauthState fails closed on browser-bound hash)",
}


def _extract_top_level_ts_functions(src: str) -> dict[str, str]:
    """Returns {name: comment-stripped body} for every top-level
    `[export ][async ]function name(...) { ... }` in src, using the same
    brace-matching as every other coverage gate in this file (no TypeScript
    toolchain available). Arrow-function exports (`export const f = async
    (...) => {`) are a known blind spot -- checked against store.ts/
    sender.ts/validation.ts during development and found unused there
    (0 matches), so not worth the added complexity unless that changes."""
    fn_def_re = re.compile(r"^(?:export\s+)?(?:async\s+)?function\s+(\w+)\s*\(", re.M)
    functions: dict[str, str] = {}
    for m in fn_def_re.finditer(src):
        brace_idx = src.find("{", m.end())
        if brace_idx == -1:
            continue
        end = _bracket_match(src, brace_idx)
        if end is None:
            continue
        functions[m.group(1)] = _strip_ts_comments(src[brace_idx : end + 1])
    return functions


# INSERT/DELETE/REPLACE are unambiguous; UPDATE needs a following SET (within
# a generous span, since D1's .prepare() template literals can carry a long
# column list) to avoid matching an unrelated use of the word "update".
_MUTATING_DML_RE = re.compile(
    r"\bINSERT\s+INTO\b|\bDELETE\s+FROM\b|\bREPLACE\s+INTO\b|\bUPDATE\s+\w+[\s\S]{0,300}?\bSET\b"
)


def check_mutating_get_coverage(repo_root: Path) -> list[str]:
    """AuditLab CSRF-4 advisory (LOW, 2026-09-10): every GET-dispatched
    handler in worker/src/index.ts that TRANSITIVELY reaches a mutating
    database function (direct call, or a call chain through other named
    functions) must be named, with a justification, in
    MUTATING_GET_HANDLERS above. "Transitively" matters: index.ts itself
    contains no SQL (confirmed -- every write delegates to store.ts), so a
    naive scan of handler bodies for INSERT/UPDATE/DELETE finds nothing,
    which is indistinguishable from a genuine all-clear without also
    checking what each handler calls. Verified against AuditLab's own
    finding before shipping (positive control): the same 5 of 24
    GET-dispatched handlers came out of this implementation, and only after
    comment-stripping was added -- see _strip_ts_comments()'s docstring for
    the false positive that caught (a docstring mentioning a function BY
    NAME reads as a real call to a naive regex). Audited in both
    directions like CSRF-2/AUTH-1: a mutating GET handler missing from
    MUTATING_GET_HANDLERS fails, and an entry that no longer reaches a
    mutator (or is no longer GET-dispatched) fails too, so the allowlist
    can't rot into a rubber stamp."""
    index_ts = repo_root / "worker" / "src" / "index.ts"
    store_ts = repo_root / "worker" / "src" / "store.ts"
    sender_ts = repo_root / "worker" / "src" / "sender.ts"
    validation_ts = repo_root / "worker" / "src" / "validation.ts"
    for p in (index_ts, store_ts, sender_ts, validation_ts):
        if not p.exists():
            return [f"[CSRF-4] {p} not found -- mutating-GET coverage can't be verified and must be repaired."]

    index_src = index_ts.read_text(encoding="utf-8")
    functions: dict[str, str] = {}
    for p in (store_ts, sender_ts, validation_ts):
        functions.update(_extract_top_level_ts_functions(p.read_text(encoding="utf-8")))
    functions.update(_extract_top_level_ts_functions(index_src))

    mutating = {name for name, body in functions.items() if _MUTATING_DML_RE.search(body)}
    if not mutating:
        return ["[CSRF-4] found NO functions containing INSERT/UPDATE/DELETE/REPLACE in "
                "store.ts/sender.ts/validation.ts. Either the DML shape changed or nothing is "
                "wired -- this check is measuring nothing and must be repaired."]

    call_re = re.compile(r"\b(\w+)\(")
    known_names = set(functions)
    calls: dict[str, set[str]] = {
        name: {m for m in call_re.findall(body) if m in known_names and m != name}
        for name, body in functions.items()
    }

    # Fixed-point closure: propagate "reaches a mutator" backward through the
    # call graph until nothing new is added. Terminates because it's a
    # monotonic set growth bounded by len(functions); handles cycles fine
    # (a cycle member either reaches the mutating set through some exit edge
    # or it never gets added, either way the loop still converges).
    reaches_mutator = set(mutating)
    changed = True
    while changed:
        changed = False
        for name, called in calls.items():
            if name not in reaches_mutator and called & reaches_mutator:
                reaches_mutator.add(name)
                changed = True

    method_re = re.compile(r'request\.method\s*===\s*"(\w+)"')
    dispatch_re = _HANDLER_DISPATCH_RE
    events = [(m.start(), "method", m.group(1)) for m in method_re.finditer(index_src)]
    events += [(m.start(), "dispatch", m.group(1)) for m in dispatch_re.finditer(index_src)]
    events.sort(key=lambda e: e[0])

    current_method = None
    read_handlers: set[str] = set()
    for _, kind, val in events:
        if kind == "method":
            current_method = val
        elif current_method == "GET":
            read_handlers.add(val)

    if not read_handlers:
        return ["[CSRF-4] found NO GET-dispatched handlers in index.ts. Either the dispatch "
                "shape changed or nothing is wired -- this check is measuring nothing and "
                "must be repaired."]

    mutating_get_handlers = {h for h in read_handlers if h in reaches_mutator}

    errors = _unclassified_dispatch_errors(index_src, "CSRF-4")
    stale_allowlist = sorted(set(MUTATING_GET_HANDLERS) - mutating_get_handlers)
    if stale_allowlist:
        errors.append(
            "[CSRF-4] MUTATING_GET_HANDLERS names handler(s) that no longer reach a mutating "
            f"database function, or are no longer GET-dispatched: {', '.join(stale_allowlist)} "
            f"-- remove the stale entry."
        )

    for name in sorted(mutating_get_handlers - set(MUTATING_GET_HANDLERS)):
        errors.append(
            f"[CSRF-4] {name} is GET-dispatched and transitively reaches a mutating database "
            f"function (INSERT/UPDATE/DELETE/REPLACE), but is not named in MUTATING_GET_HANDLERS "
            f"with a justification -- a GET route that mutates state is triggerable cross-site via "
            f"<img src>, with no preflight and no origin header for CSRF-2's check to inspect. "
            f"Either remove the mutation from this GET path, or add it to MUTATING_GET_HANDLERS "
            f"with the specific defense (e.g. a fail-closed, single-use, browser-bound token) that "
            f"makes it safe."
        )
    return errors


def check_action_pages_post_switch_parity(repo_root: Path) -> list[str]:
    """AuditLab UX-7 (LOW, 2026-08-21, orchestrator-approved): every
    ACTION_PAGES key in worker/src/index.ts is a page an emailed link points
    at (Confirm, I renewed, Snooze, Unsubscribe...); the GET side renders
    generically from that registry (audit scope #5's single-derivation
    property, already correctly applied there), but the POST switch that
    actually PERFORMS the action restates the key list by hand, one handler
    call per case, with nothing checking the two stay in sync. A key added
    without its POST case still renders a working confirm page (the GET
    side can't tell), and clicking its button returns "Not found." -- a
    customer hitting a dead end after doing exactly what the email asked,
    through the one channel that already had a silent failure land
    unnoticed once tonight (SMS-4). Parity is exact today (17/17); this
    locks in a known-good state, same both-direction shape as every other
    adoption gate tonight."""
    index_ts = repo_root / "worker" / "src" / "index.ts"
    if not index_ts.exists():
        return ["[UX-7] worker/src/index.ts not found -- ACTION_PAGES/POST-switch parity can't be "
                "verified and must be repaired."]
    src = index_ts.read_text(encoding="utf-8")

    pages_m = re.search(r"const ACTION_PAGES: Record<string, \{[^}]*\}> = \{", src)
    if not pages_m:
        return ["[UX-7] worker/src/index.ts's ACTION_PAGES declaration not found -- parity can't be "
                "verified and must be repaired."]
    pages_end = _bracket_match(src, pages_m.end() - 1)
    if pages_end is None:
        return ["[UX-7] ACTION_PAGES has unbalanced braces -- parity can't be verified."]
    pages_body = src[pages_m.end() - 1 : pages_end]
    keys = set(re.findall(r'^\s*"(/[^"]*)":', pages_body, re.M))
    if not keys:
        return ["[UX-7] found NO keys in ACTION_PAGES. Either the declaration shape changed or the "
                "registry is empty -- this check is measuring nothing and must be repaired."]

    switch_m = re.search(r"switch \(url\.pathname\) \{", src)
    if not switch_m:
        return ["[UX-7] the ACTION_PATHS dispatch's `switch (url.pathname)` was not found -- parity "
                "can't be verified and must be repaired."]
    switch_end = _bracket_match(src, switch_m.end() - 1)
    if switch_end is None:
        return ["[UX-7] the POST switch has unbalanced braces -- parity can't be verified."]
    switch_body = src[switch_m.end() - 1 : switch_end]
    cases = set(re.findall(r'case "(/[^"]*)":', switch_body))
    if not cases:
        return ["[UX-7] found NO cases in the ACTION_PATHS POST switch. Either the dispatch shape "
                "changed or nothing is wired -- this check is measuring nothing and must be repaired."]

    errors = []
    keys_without_case = sorted(keys - cases)
    if keys_without_case:
        errors.append(
            "[UX-7] ACTION_PAGES key(s) with no matching POST switch case -- the emailed confirm "
            f"page renders (GET is generic) but its button 404s on click: {', '.join(keys_without_case)}"
        )
    cases_without_key = sorted(cases - keys)
    if cases_without_key:
        errors.append(
            "[UX-7] POST switch case(s) with no matching ACTION_PAGES key -- dead dispatch code, or "
            f"the GET confirm page for it is missing: {', '.join(cases_without_key)}"
        )
    return errors


def check_migration_numbering_uniqueness(repo_root: Path) -> list[str]:
    """AuditLab DEPLOY-3 (MEDIUM, 2026-08-21, orchestrator-approved). The
    reverted SMS-2/phone-encryption branch (c199c641a, reverted by
    c5fe62915 after causing a live silent SMS-send failure -- SMS-4) still
    carries its own migration numbered 0068_encrypt_phone_numbers.sql,
    "ready to re-apply" per the revert commit's own message. The
    just-shipped admin-digest audit trail also claims 0068
    (0068_admin_digest_send_log.sql). No conflict exists today -- both are
    unapplied to production -- but re-applying the SMS-2 branch would put
    two files sharing a numeric prefix in the repo at once, and
    `worker_deploy_staleness_check.py`'s pending-migration report reads by
    FILENAME, so a reader reconciling "is 0068 applied?" would get an
    ambiguous answer on the one guard standing between a schema change and
    the exact silent-failure class that already hit production once on
    this pair of changes (DEPLOY-2). Same glob as check_retention_coverage()
    above (worker/migrations/*.sql is the source of truth both checks
    read), narrowed here to the numbering property alone: no two files
    share a numeric prefix, and the sequence has no gaps. Fails closed on
    a missing/empty migrations directory or a filename that doesn't match
    the numbering convention at all, rather than silently skipping it."""
    migrations_dir = repo_root / "worker" / "migrations"
    if not migrations_dir.exists():
        return ["[DEPLOY-3] worker/migrations/ not found -- migration numbering can't be verified "
                "and must be repaired."]
    files = sorted(migrations_dir.glob("*.sql"))
    if not files:
        return ["[DEPLOY-3] found NO .sql files under worker/migrations/. Either the directory moved "
                "or nothing is there -- this check is measuring nothing and must be repaired."]

    numbered: dict[int, list[str]] = {}
    unnumbered = []
    for f in files:
        m = re.match(r"^(\d{4})_", f.name)
        if not m:
            unnumbered.append(f.name)
            continue
        numbered.setdefault(int(m.group(1)), []).append(f.name)

    errors = []
    if unnumbered:
        errors.append(
            "[DEPLOY-3] migration file(s) don't match the NNNN_name.sql numbering convention -- "
            f"can't verify their place in the sequence: {', '.join(sorted(unnumbered))}"
        )
    duplicates = {n: names for n, names in numbered.items() if len(names) > 1}
    if duplicates:
        for n in sorted(duplicates):
            errors.append(
                f"[DEPLOY-3] migration number {n:04d} is claimed by more than one file -- "
                f"{', '.join(sorted(duplicates[n]))}. Renumber one to the next free number before "
                "either can be applied; the pending-migration report reads by filename and can't "
                "disambiguate two files sharing a prefix."
            )
    if numbered:
        gaps = sorted(set(range(min(numbered), max(numbered) + 1)) - set(numbered))
        if gaps:
            errors.append(
                f"[DEPLOY-3] gap(s) in the migration number sequence: "
                f"{', '.join(f'{n:04d}' for n in gaps)} -- confirm this is a deliberate skip, not a "
                "file that was deleted without renumbering the ones after it."
            )
    return errors


TITLE_RE = re.compile(r"<title>(.*?)</title>", re.DOTALL)
META_DESCRIPTION_RE = re.compile(r'<meta name="description" content="(.*?)">', re.DOTALL)
SEO_TITLE_MAX = 60
SEO_DESCRIPTION_MAX = 160


def print_seo_length_drift_advisory(html_files: list[Path], repo_root: Path) -> None:
    """AuditLab SEO-4 (LOW, 2026-08-04): 115 titles / 22 descriptions already
    exceeded Google's ~60/~160-char SERP display limits when first filed --
    fixing all of them wasn't worth the effort at LOW severity, but nothing
    enforced a budget, so the count DRIFTED UPWARD (22 -> 28 descriptions)
    just from ordinary copy edits during other fixes this same session. This
    doesn't re-fix the existing 143 (that's still a deliberate LOW-priority
    call) -- it only stops the drift by surfacing the current count every
    build, the same "advisory, never gates" treatment as every other
    detector here. If this number climbs on a future page you're actively
    writing, that's the signal to trim ITS title/description, not to chase
    the whole backlog.

    AuditLab SEO-6 (LOW, 2026-08-28): the count alone couldn't answer "which
    page drifted" -- the CA blog post shipped over budget and was only
    identified by re-implementing this same regex with filenames attached.
    Now prints every over-budget path (repo-root-relative, matching how
    AuditLab's own findings cite files) alongside the count, longest first,
    so the next drift is traceable from this output alone."""
    over_title: list[tuple[int, str]] = []
    over_description: list[tuple[int, str]] = []
    for f in html_files:
        text = f.read_text(encoding="utf-8")
        rel = f.relative_to(repo_root).as_posix()
        m = TITLE_RE.search(text)
        if m:
            length = len(html.unescape(m.group(1)))
            if length > SEO_TITLE_MAX:
                over_title.append((length, rel))
        m = META_DESCRIPTION_RE.search(text)
        if m:
            length = len(html.unescape(m.group(1)))
            if length > SEO_DESCRIPTION_MAX:
                over_description.append((length, rel))
    over_title.sort(reverse=True)
    over_description.sort(reverse=True)
    print(f"\n--- SEO title/description length advisory (does not affect gate exit code) ---")
    print(f"titles > {SEO_TITLE_MAX} chars       : {len(over_title)} / {len(html_files)}")
    for length, rel in over_title:
        print(f"  {length:4d}  {rel}")
    print(f"descriptions > {SEO_DESCRIPTION_MAX} chars : {len(over_description)} / {len(html_files)}")
    for length, rel in over_description:
        print(f"  {length:4d}  {rel}")


def print_worker_deploy_staleness_advisory(repo_root: Path) -> None:
    """Surfaces the existing worker_deploy_staleness_check.py advisory as part
    of the normal pre-ship run, instead of relying on someone remembering to
    invoke it separately -- this is the exact "static site and Worker deploy
    through separate pipelines" class that silently broke South Dakota/Hawaii/
    Oklahoma signups on 2026-07-09 (see that script's own docstring). Advisory
    only, matching every other detector here: printed, never affects exit code
    or blocks a commit -- data/cpa_deadlines.json and worker/src/cpa_deadlines.json
    changing together is normal and expected; this just reminds a human to run
    `wrangler deploy` (and update worker/.last_deploy_commit) before assuming
    the live Worker has picked up a data change."""
    sys.path.insert(0, str(repo_root / "scripts"))
    try:
        import worker_deploy_staleness_check as wdsc
    except ImportError:
        print("  (skipping worker-deploy-staleness advisory -- worker_deploy_staleness_check.py not importable)")
        return
    print("\n--- worker-deploy-staleness advisory (does not affect gate exit code) ---")
    try:
        wdsc.main()
    except SystemExit:
        pass


def print_silent_drop_advisory(repo_root: Path) -> None:
    """AuditLab DROP-1 (MEDIUM, 2026-08-21): silent_dropped_subscribers_check.py
    is the last mile of AuditLab's own SILENT-1 (2026-08-19) -- it detects
    subscribers receiving NO reminders at all, the exact failure mode
    neither the customer nor we can otherwise tell is happening -- but had
    no automated caller. Twelve sibling monitoring scripts are wired into
    this gate; this one wasn't, so an open silent_drop_log row was only
    ever found if a human remembered to run it manually with
    CLOUDFLARE_API_TOKEN set. Same wiring shape as
    print_worker_deploy_staleness_advisory() above (also network-dependent,
    also degrades gracefully) -- advisory only, never affects exit code.

    silent_dropped_subscribers_check.main() raises SystemExit(int) on its
    normal path (1 if anything is dropped/open, 0 if clean -- its own
    prints already ran before that) and SystemExit(str) if the live D1
    query itself failed (missing credentials, network). Only the second
    shape gets a skip line here; the first shape's informative output
    already printed."""
    sys.path.insert(0, str(repo_root / "scripts"))
    try:
        import silent_dropped_subscribers_check as sdsc
    except ImportError:
        print("  (skipping silent-drop advisory -- silent_dropped_subscribers_check.py not importable)")
        return
    print("\n--- silent-drop advisory (does not affect gate exit code) ---")
    try:
        sdsc.main()
    except SystemExit as exc:
        if isinstance(exc.code, str):
            print(f"  (skipping silent-drop advisory -- {exc.code})")


def print_rule_change_ingestion_lag_advisory(repo_root: Path) -> None:
    """REGEN-11 (AuditLab, 2026-08-29): the same "derive it, don't trust
    someone remembered" pattern CRAWL-5 and STALE-12 landed, one stage
    upstream of MON-3 -- nothing measured the gap between what DiffLab's
    producer directory has validated and what /rule-changes/ actually
    publishes, so 4 of 9 validated events sat unpublished with nothing
    surfacing it. Advisory only (unlike MON-3): some lag here is NORMAL,
    build_change_events.py is human-run by design, so hard-gating any
    nonzero gap would flag routine, harmless lag as a shipped defect.
    Degrades to a skip when the producer dir isn't present, same posture
    as check_competitor_price_currency()'s docs/compare/ auto-skip."""
    sys.path.insert(0, str(repo_root / "scripts"))
    try:
        import rule_change_ingestion_lag_check as rcilc
    except ImportError:
        print("  (skipping rule-change-ingestion-lag advisory -- rule_change_ingestion_lag_check.py not importable)")
        return
    print("\n--- rule-change-ingestion-lag advisory (does not affect gate exit code) ---")
    try:
        rcilc.main()
    except SystemExit:
        pass


def print_dated_change_staleness_advisory(repo_root: Path) -> None:
    """STALE-18 (AuditLab, 2026-09-19): the four per-dataset staleness
    checks below all ask "when did someone last look?" against a fixed
    threshold -- none of them join against a KNOWN, confirmed, dated rule
    change already sitting in reg_change_events.json for the same
    jurisdiction. CITE-70 (this same session) is a live example of the
    gap: fl-cpe's verified_date predated the Florida CPE-deadline event's
    own confirmation, so a routine re-verification in that window would
    have re-certified the old date as current with no signal a change was
    already on the books. Advisory only, not a hard gate -- see
    scripts/dated_change_staleness_check.py's own docstring for why (the
    jurisdiction-level join isn't guaranteed topically relevant; checked
    against live data before shipping this and found a real
    false-positive-for-this-specific-fact case, Louisiana's Act 653 vs.
    la-individual/la-firm, before choosing advisory over hard-gate)."""
    sys.path.insert(0, str(repo_root / "scripts"))
    try:
        import dated_change_staleness_check as dcsc
    except ImportError:
        print("  (skipping dated-change-staleness advisory -- dated_change_staleness_check.py not importable)")
        return
    print("\n--- dated-change-staleness advisory (does not affect gate exit code) ---")
    try:
        dcsc.main()
    except SystemExit:
        pass


def print_dual_credential_citation_advisory(repo_root: Path) -> None:
    """AuditLab DATA-3 (MEDIUM, 2026-08-04): dc-all's citation covered the firm-permit
    half of an "individual CPA license and firm permit" claim, not the individual half
    -- a citation existing is not the same as a citation covering everything a record
    claims. That can't be checked automatically (it requires reading the cited legal
    text, which is AuditLab's job, not this gate's), so this only surfaces the
    candidate list: every record whose license_type_label names more than one
    credential type, and whether it currently opts out of the full-claim assumption
    via citation_covers_full_claim. Advisory only -- a name change here doesn't mean a
    problem, it means "read this one against its citation if nobody has yet."""
    data_path = repo_root / "data" / "cpa_deadlines.json"
    if not data_path.exists():
        print("  (skipping dual-credential-citation advisory -- data/cpa_deadlines.json not present in this checkout)")
        return
    data = json.loads(data_path.read_text(encoding="utf-8"))
    dual = [r for r in data["records"] if " and " in (r.get("license_type_label") or "").lower()]
    print(f"\n--- dual-credential-citation advisory (does not affect gate exit code) ---")
    print(f"{len(dual)} record(s) whose license_type_label names more than one credential type:")
    for r in dual:
        scoped = r.get("citation_covers_full_claim", True)
        flag = "full-claim citation assumed" if scoped else "EXPLICITLY SCOPED (partial citation, see cycle_description)"
        print(f"  [{r['id']}] {r['state']} -- \"{r['license_type_label']}\" -- {flag}")


def _collect_flux_blocked_rows(data: dict, today: date) -> list[tuple[str, str, int]]:
    """Shared by print_flux_blocked_pending_reverification_advisory() (display) and
    check_mobility_flux_settled() (GATE-60 hard gate) so the two can never drift apart
    on what counts as blocked."""
    blocked = []
    for r in data["records"]:
        if not r.get("rule_in_flux") or not r.get("rule_changes_on"):
            continue
        try:
            changes_on = date.fromisoformat(r["rule_changes_on"])
        except ValueError:
            continue
        if changes_on > today:
            continue  # not due yet -- not a gap, just not settled because the date hasn't arrived
        verified_date = r.get("verified_date")
        settled_post_hoc = False
        if verified_date:
            try:
                settled_post_hoc = date.fromisoformat(verified_date) >= changes_on
            except ValueError:
                pass
        settled_forward = r.get("forward_updated_for_change_on") == r["rule_changes_on"]
        if not settled_post_hoc and not settled_forward:
            blocked.append((r["state"], r["rule_changes_on"], (today - changes_on).days))
    return blocked


def print_flux_blocked_pending_reverification_advisory(repo_root: Path) -> None:
    """AuditLab FLUX-3 (MEDIUM, 2026-08-22): fluxHasSettled()'s fix (FLUX-2)
    is correctly fail-closed, but that means every pending flux row goes
    silently `not_verified` the moment its `rule_changes_on` passes, unless
    someone already re-verified it (post-hoc) or explicitly forward-updated
    it for that exact date (`forward_updated_for_change_on`) -- and nothing
    surfaced which rows are in that state or since when. This is SILENT-2's
    shape again: a permanent state with no observability. Advisory only --
    the gate can't decide whether a row SHOULD be forward-updated yet
    (research takes time), it can only say which ones already need it.

    GATE-60 (AuditLab, 2026-10-19): this printout alone has no consumer and
    cannot block a ship (it sat inside _run_advisories(), which swallows
    every exception so no advisory can affect the verdict) -- that's the gap
    SRC-63/SRC-64 shipped through for 18 days. check_mobility_flux_settled()
    below is the hard-gate twin that actually enforces this; this function
    stays only for the human-readable printout during a run."""
    data_path = repo_root / "worker" / "src" / "mobility_rules.json"
    if not data_path.exists():
        print("  (skipping flux-blocked-pending-reverification advisory -- worker/src/mobility_rules.json not present in this checkout)")
        return
    data = json.loads(data_path.read_text(encoding="utf-8"))
    blocked = _collect_flux_blocked_rows(data, date.today())
    print("\n--- flux-blocked-pending-reverification advisory (informational; check_mobility_flux_settled enforces this as a hard gate) ---")
    if not blocked:
        print("  PASS -- no flux row is past its rule_changes_on without being settled.")
        return
    print(f"  {len(blocked)} row(s) past their change date, blocked (honestly) pending re-verification:")
    for state, changes_on, days in sorted(blocked, key=lambda x: -x[2]):
        print(f"    {state} -- changed {changes_on}, blocked {days}d")


def check_mobility_flux_settled(repo_root: Path, today: date | None = None) -> list[str]:
    """GATE-60 (AuditLab, 2026-10-19): print_flux_blocked_pending_reverification_advisory()
    (FLUX-3, 2026-08-22) correctly identified the Alabama SRC-63/SRC-64 record as past its
    rule_changes_on for 18 consecutive days, but as a pure advisory inside _run_advisories()
    -- which swallows SystemExit and every other Exception so no advisory can ever change the
    gate verdict -- it had no path to block a ship, and nothing else reads its stdout either.
    This is the hard-gate twin: a flux row past its rule_changes_on without a settling
    verified_date or forward_updated_for_change_on now fails the gate, same treatment as every
    other dataset's currency check (check_cpe_hours_currency et al.)."""
    path = repo_root / "worker" / "src" / "mobility_rules.json"
    if not path.exists():
        return []
    data = json.loads(path.read_text(encoding="utf-8"))
    today = today or date.today()
    errors: list[str] = []
    for state, changes_on, days in _collect_flux_blocked_rows(data, today):
        errors.append(
            f"[GATE-60][{state}] rule_in_flux row changed {changes_on}, blocked {days}d pending "
            "re-verification -- neither verified_date nor forward_updated_for_change_on settles "
            "it. Re-verify what the rule now says and either set forward_updated_for_change_on to "
            "this exact date, or bump verified_date on/after it once the change is confirmed "
            "handled."
        )
    return errors


def print_cpe_hours_staleness_advisory(repo_root: Path) -> None:
    """Surfaces cpe_hours_staleness_check.py (AuditLab ST-2, 2026-08-04) as
    part of the normal pre-ship run, same treatment as the worker-deploy
    advisory above -- printed, never affects exit code. cpe_hours.json has no
    runtime guard of its own (it's inlined into static pages at build time),
    so this is the only place staleness gets surfaced at all."""
    sys.path.insert(0, str(repo_root / "scripts"))
    try:
        import cpe_hours_staleness_check as chsc
    except ImportError:
        print("  (skipping cpe-hours-staleness advisory -- cpe_hours_staleness_check.py not importable)")
        return
    print("\n--- cpe-hours-staleness advisory (does not affect gate exit code) ---")
    try:
        chsc.main()
    except SystemExit:
        pass


def print_cpa_deadlines_staleness_advisory(repo_root: Path) -> None:
    """Surfaces cpa_deadlines_staleness_check.py (roadmap #45, 2026-08-07) as
    part of the normal pre-ship run, same treatment as the CPE-hours/
    reinstatement/rule-change-monitoring ADVISORY PRINTS specifically
    (print_cpe_hours_staleness_advisory()/print_reinstatement_staleness_
    advisory()) -- printed, never affects exit code. cpa_deadlines.json's 89
    records each have their own last_verified date.

    AuditLab STALE-22 (2026-09-25): this docstring's comparison used to read
    as ambiguous about which cpe_hours/reinstatement mechanism it meant --
    worth being explicit, since it decides whether anyone believes the build
    will catch a stale dataset before a deploy does. cpe_hours and
    reinstatement each have TWO separate mechanisms: this kind of advisory
    print (informational only) AND a completely separate HARD GATE
    (check_cpe_hours_currency()/check_reinstatement_currency() above, which
    DO feed all_errors and DO block the build). cpa_deadlines has no
    equivalent hard gate here in preship_gate.py at all -- its hard gate is
    a Worker RUNTIME guard instead (deadline.ts's checkDataFreshness()),
    which pauses signups and every outbound send rather than blocking a
    deploy. So a stale cpa_deadlines record will NOT stop `git push`; it
    stops the live site instead, the next time this pass runs post-deploy.
    worker/src/scheduler.ts's gatedDatasetRowsNearingExpiry() now covers
    cpa_deadlines with its own (longer) warning window precisely because
    this build-time advisory was, until now, the dataset's only signal, and
    it fires no exit code either.

    AuditLab STALE-17 (2026-09-12): this docstring used to claim the
    Worker's runtime guard (checkDataFreshness() -> combinedAgeDays())
    "only checks a single whole-dataset as_of_date" and is "blind to one
    state's citation quietly going stale" -- true when written (2026-08-07),
    false since STALE-5 (2026-08-13, ef4744eca) anchored the guard on the
    WORSE of as_of_date's own age and worker/src/deadline.ts's
    worstRecordAgeDays() -- the oldest last_verified across EVERY record.
    The guard does not miss an individually-stale record; if any record
    crosses the threshold, the whole pipeline refuses, regardless of
    as_of_date.

    What the runtime guard's refusal message does NOT do is name which
    record is the culprit -- it says only whether "as_of_date" or "its
    single oldest record's last_verified date" is binding, not the specific
    state/id. That is this advisory's real remaining value: a full,
    individually-named breakdown of every record's age (this script sorts
    stale ones oldest-first with id/state/source_url), so a human can see
    which citations are approaching the bar and re-verify them BEFORE one
    of them becomes the runtime guard's silent single-number trip."""
    sys.path.insert(0, str(repo_root / "scripts"))
    try:
        import cpa_deadlines_staleness_check as cdsc
    except ImportError:
        print("  (skipping cpa-deadlines-staleness advisory -- cpa_deadlines_staleness_check.py not importable)")
        return
    print("\n--- cpa-deadlines-staleness advisory (does not affect gate exit code) ---")
    try:
        cdsc.main()
    except SystemExit:
        pass


def print_conflict_events_staleness_advisory(repo_root: Path) -> None:
    """Surfaces conflict_events_staleness_check.py (AuditLab RC-19,
    2026-09-23) as part of the normal pre-ship run, same treatment as every
    sibling staleness advisory here -- printed, never affects exit code.

    The "Sources under active disagreement" cards had NO staleness
    mechanism at all before this: no visible date, no gate, no script.
    Confirmed live at the time RC-19 was filed: Guam's card was 26 days
    old, the other 5 were 53 days old, with nothing surfacing it -- this
    is the fix, plus the visible verified_date generate.py's
    _rule_conflict_card_html() now renders on the card itself."""
    sys.path.insert(0, str(repo_root / "scripts"))
    try:
        import conflict_events_staleness_check as cesc
    except ImportError:
        print("  (skipping conflict-events-staleness advisory -- conflict_events_staleness_check.py not importable)")
        return
    print("\n--- conflict-events-staleness advisory (does not affect gate exit code) ---")
    try:
        cesc.main()
    except SystemExit:
        pass


def print_reinstatement_staleness_advisory(repo_root: Path) -> None:
    """Surfaces reinstatement_staleness_check.py (AuditLab REIN-1, 2026-08-05)
    as part of the normal pre-ship run, same treatment as the CPE-hours
    advisory above -- printed, never affects exit code. reinstatement.json
    has no runtime guard of its own (inlined into static pages at build
    time), so this is the only place its 51 "Last verified" dates get a
    freshness check at all."""
    sys.path.insert(0, str(repo_root / "scripts"))
    try:
        import reinstatement_staleness_check as rsc
    except ImportError:
        print("  (skipping reinstatement-staleness advisory -- reinstatement_staleness_check.py not importable)")
        return
    print("\n--- reinstatement-staleness advisory (does not affect gate exit code) ---")
    try:
        rsc.main()
    except SystemExit:
        pass


def print_renewal_fee_staleness_advisory(repo_root: Path) -> None:
    """Surfaces renewal_fee_staleness_check.py (2026-08-11) as part of the
    normal pre-ship run, same treatment as the CPE-hours/reinstatement
    advisories above -- printed, never affects exit code (check_renewal_fee_currency()
    above is the actual hard gate). renewal_fees.json has no runtime guard
    of its own (inlined into static pages at build time), so this is the
    only place its 55 verified_date stamps get a freshness check at all."""
    sys.path.insert(0, str(repo_root / "scripts"))
    try:
        import renewal_fee_staleness_check as rfsc
    except ImportError:
        print("  (skipping renewal-fee-staleness advisory -- renewal_fee_staleness_check.py not importable)")
        return
    print("\n--- renewal-fee-staleness advisory (does not affect gate exit code) ---")
    try:
        rfsc.main()
    except SystemExit:
        pass


def print_gap_list_advisory(repo_root: Path) -> None:
    """Surfaces gap_list_check.py (SRC-4, AuditLab 2026-08-14) as part of the
    normal pre-ship run -- printed, never affects exit code. Regenerates
    data/gap_list.json on every run so the mechanically-derived inventory of
    every sourcing-gap/verification-note record can never be a stale or
    remembered subset; see that script's own docstring for the finding this
    closes."""
    sys.path.insert(0, str(repo_root / "scripts"))
    try:
        import gap_list_check as glc
    except ImportError:
        print("  (skipping gap-list advisory -- gap_list_check.py not importable)")
        return
    print("\n--- gap-list advisory (does not affect gate exit code) ---")
    try:
        glc.main()
    except SystemExit:
        pass


def print_es_translation_review_advisory(repo_root: Path) -> None:
    """Phase A i18n rollout (2026-08-19) status at a glance: how many keys
    exist, how many have a reviewed+current Spanish translation, how many
    are still pending AuditLab's review. Informational only -- t()'s own
    runtime fallback is what actually keeps an unreviewed string off a
    real page, this is just visibility into the review queue."""
    sys.path.insert(0, str(repo_root))
    try:
        import i18n
    except ImportError:
        print("  (skipping ES translation-review advisory -- i18n.py not importable)")
        return
    print("\n--- es-translation-review advisory (does not affect gate exit code) ---")
    total = len(i18n.EN)
    pending = i18n.stale_or_missing_keys()
    reviewed = total - len(pending)
    print(f"i18n.py Phase A keys: {total}   reviewed & current: {reviewed}   pending review: {len(pending)}")
    if pending:
        # AuditLab SRC-22 (2026-10-10): the old alphabetical [:10] hid keys
        # that render on a LIVE /es/ page behind keys that don't. Print the
        # live ones in full first -- they are English text served at a
        # Spanish URL, not a review queue. NOTE the key->page map below is
        # by key NAME (a guess about rendering; the rendered page is the
        # only authority) -- a key with an unmapped prefix lands in "rest",
        # which is why that bucket is labelled "unmapped", not "not live".
        live_prefix = {
            "pricing.": "pricing", "methodology.": "methodology", "msf.": "multi-state-firms",
            "ppc.": "practice-privilege-check", "calc.": "deadline-calculator", "contact.": "contact",
        }
        live_pages = {
            pfx: slug for pfx, slug in live_prefix.items() if (repo_root / "docs" / "es" / slug / "index.html").exists()
        }
        # AuditLab SRC-23: nav./footer./a11y./site. keys render on EVERY
        # published /es/ page, so they count as live whenever any /es/ page
        # exists (a11y.skip_to_content was once mislabelled "no live page").
        global_prefixes = ("nav.", "footer.", "a11y.", "site.") if live_pages else ()
        on_live = sorted(k for k in pending if any(k.startswith(p) for p in (*live_pages, *global_prefixes)))
        rest = sorted(k for k in pending if k not in on_live)
        if on_live:
            print(f"  ON A LIVE /es/ PAGE ({len(on_live)} -- English served at a Spanish URL): {', '.join(on_live)}")
        print(f"  Other pending (no mapped live /es/ page; falls back to English until AuditLab approves): {', '.join(rest[:10])}"
              + (f" ... and {len(rest) - 10} more" if len(rest) > 10 else ""))
    else:
        print("  PASS -- every Phase A key has a reviewed, current Spanish translation.")


def print_rule_change_monitoring_staleness_advisory(repo_root: Path) -> None:
    """Surfaces rule_change_monitoring_staleness_check.py (AuditLab MON-1,
    2026-08-04) as part of the normal pre-ship run, same treatment as the
    CPE-hours/reinstatement advisories above -- printed, never affects exit
    code. /rule-changes/'s "daily" monitoring claim had no freshness check
    at all before this; see the checker's own docstring for why."""
    sys.path.insert(0, str(repo_root / "scripts"))
    try:
        import rule_change_monitoring_staleness_check as rcmsc
    except ImportError:
        print("  (skipping rule-change-monitoring-staleness advisory -- rule_change_monitoring_staleness_check.py not importable)")
        return
    print("\n--- rule-change-monitoring-staleness advisory (does not affect gate exit code) ---")
    try:
        rcmsc.main()
    except SystemExit:
        pass


def print_deployed_rule_change_staleness_advisory(repo_root: Path) -> None:
    """AuditLab REGEN-8 (2026-08-26): worker_deploy_staleness_check.py only
    answers "has anything under worker/src/ changed since the last deploy"
    -- a git-diff notion. It structurally cannot see this failure mode: the
    deployed worker/src/reg_change_events.json can be byte-for-byte
    unchanged and still go wrong, purely because the calendar advanced past
    an event's effective_date while its stored `upcoming: true` never got a
    chance to flip (that only happens on the next sync + `wrangler deploy`,
    both manual, median real-world gap ~5 days). The runtime fix
    (scheduler.ts's isEmailableRuleChangeEvent now recomputes against the
    real current date) stops a bad email from actually sending; this
    advisory is the other half AuditLab asked for -- it tells a human the
    DEPLOYED data has drifted, which is the more general problem (the same
    drift would eventually mislabel the /rule-changes/ badge shown to admins
    on the dashboard, not just the email). Advisory only, same as every
    other detector here."""
    events_path = repo_root / "worker" / "src" / "reg_change_events.json"
    if not events_path.is_file():
        return
    try:
        events = json.loads(events_path.read_text(encoding="utf-8")).get("events", [])
    except (OSError, json.JSONDecodeError):
        return
    # AuditLab DATE-19 (2026-11-01): both runtimes this shadows anchor on the UTC
    # date (scheduler.ts Date.UTC, generate.py datetime.now(timezone.utc)); local
    # date.today() left the advisory reading PASS for the host's UTC offset (6-7h
    # each evening) after the runtime had already flipped the record.
    today_iso = datetime.now(timezone.utc).date().isoformat()
    # AuditLab DET-1 (2026-08-27): the runtime this detector shadows treats
    # an event whose effective_date IS today as already not-upcoming
    # (isStillUpcoming compares strictly >), so `<` here left the detector
    # blind on exactly the day the drift starts -- an event effective today
    # would read PASS while already emailing wrong at runtime. `<=` matches
    # the runtime's own boundary.
    stale = [
        e for e in events
        if e.get("kind") == "rule_change" and e.get("upcoming") is True
        and e.get("effective_date") and e["effective_date"] <= today_iso
    ]
    print("\n--- deployed-rule-change-staleness advisory (does not affect gate exit code) ---")
    if not stale:
        print(f"PASS -- no deployed event has an elapsed effective_date still marked upcoming=true (as of {today_iso}).")
        return
    print(f"STALE -- {len(stale)} deployed event(s) have an effective_date already past but upcoming=true "
          f"still baked into worker/src/reg_change_events.json (as of {today_iso}):")
    for e in stale:
        print(f"  {e.get('event_id')}: effective_date={e.get('effective_date')}")
    print("The runtime check now recomputes freshness itself, so this alone won't send a bad email -- "
          "but re-run scripts/build_change_events.py + `python scripts/deploy_worker.py` to bring the "
          "deployed data current before it drifts further.")


def print_guide_review_staleness_advisory(repo_root: Path) -> None:
    """Surfaces guide_review_staleness_check.py (AuditLab PROSE-1, 2026-08-04
    -> tripwire built 2026-08-07) as part of the normal pre-ship run, same
    treatment as the four sibling advisories above -- printed, never affects
    exit code. The blog guides' prose-only regulatory facts had no freshness
    machinery of any kind before this; see the checker's own docstring."""
    sys.path.insert(0, str(repo_root / "scripts"))
    try:
        import guide_review_staleness_check as grsc
    except ImportError:
        print("  (skipping guide-review-staleness advisory -- guide_review_staleness_check.py not importable)")
        return
    print("\n--- guide-review-staleness advisory (does not affect gate exit code) ---")
    try:
        grsc.main()
    except SystemExit:
        pass


def print_changelog_staleness_advisory(repo_root: Path) -> None:
    """DOC-4 (AuditLab, 2026-08-21): the public /changelog/ opens with "every
    change that could affect what a visitor sees," but it's hand-curated
    (schema_note says so deliberately -- raw commit messages reference
    internal tooling/finding codes never meant for public copy) and nothing
    was watching whether it kept up. It sat 15 days stale, missing several
    real visitor-visible corrections, before anyone noticed.

    Deliberately simple: an AGE check (days since the newest entry), same
    shape as guide_review_staleness_check.py's own age-based tripwire, not a
    diff against dataset verified_date/last_verified bumps. Most bumps are
    routine re-verification with no visible change, so diffing against them
    would produce mostly noise; age since the last entry is what actually
    correlates with "has anyone reviewed whether recent ships need an
    entry," which is the failure mode this exists to catch. Advisory only --
    never blocks a build, same as every sibling staleness check here."""
    import datetime

    changelog_path = repo_root / "data" / "changelog.json"
    print("\n--- changelog-staleness advisory (does not affect gate exit code) ---")
    if not changelog_path.exists():
        print("  (skipping -- data/changelog.json not found)")
        return
    try:
        entries = json.loads(changelog_path.read_text(encoding="utf-8"))["entries"]
        newest = max(e["date"] for e in entries)
        age_days = (datetime.date.today() - datetime.date.fromisoformat(newest)).days
    except (KeyError, ValueError, TypeError):
        print("  (skipping -- could not parse data/changelog.json's entries/dates)")
        return
    threshold = 14
    if age_days > threshold:
        print(
            f"REVIEW -- newest changelog entry is {newest} ({age_days} days old, "
            f"threshold {threshold}d). Check recent commits for visitor-visible "
            f"corrections (a live citation/fee/copy fix, not internal tooling) "
            f"that should get a plain-language entry."
        )
    else:
        print(f"Fresh -- newest changelog entry is {newest} ({age_days} days old).")


# SecurityLab + AuditLab, SEC-HDR-2 (2026-09-23, consolidated after several
# rounds of mutual self-correction between them -- see
# securitylab_20260923_SECHDR2_* / auditlab_20260923_SECHDR2_* in
# Orchestrator's inbox for the full derivation, not repeated here). Nothing
# in this codebase detected a change to the LIVE header set this site
# actually serves: the static layer's header config lives entirely in a
# Cloudflare zone Transform Rule, outside this repo, and every existing
# header assertion (worker/test/*.spec.ts) dispatches to the in-process
# Worker via SELF.fetch(), never the real edge. This is preship_gate.py's
# first network dependency, added deliberately for exactly that reason --
# not a check that can be satisfied by reading source.
#
# Two traps both reviewers independently hit while designing this, and
# which any future change to it must preserve the fix for:
#   1. The stdlib default User-Agent is Cloudflare-blocked (403, "error
#      code: 1010") on EVERY route, both layers. A request with no
#      explicit UA never reaches the origin at all.
#   2. That same 403 block page carries THIS SITE'S OWN header set on the
#      static layer (the zone Transform Rule applies to block responses
#      too) -- so a header-only comparison reads clean on a request that
#      reached nothing. Identity (status + exact body) must be checked
#      BEFORE headers are trusted, on BOTH layers, permanently -- not a
#      today-only quirk, since the block page will carry whatever CSP-1
#      eventually ships too.
def _health_body_shape_ok(body: bytes) -> bool:
    """DEPLOY-4 (2026-09-26): /api/health's body includes a per-deploy
    version id that must legitimately differ from one check to the next --
    verifies shape (status == "ok", version a non-empty string), never the
    literal bytes, so this check doesn't fail on every real deploy."""
    try:
        parsed = json.loads(body)
    except (ValueError, UnicodeDecodeError):
        return False
    return (
        isinstance(parsed, dict)
        and parsed.get("status") == "ok"
        and isinstance(parsed.get("version"), str)
        and len(parsed["version"]) > 0
    )


def _assistant_health_body_shape_ok(body: bytes) -> bool:
    """HDR-3: the assistant host's /health body carries a per-release `build`
    id, so this checks shape (status == "ok", build a non-empty string), never
    the literal bytes -- same reasoning as `_health_body_shape_ok` above. The
    key is `build`, not `version`: a Worker /api/health body answering on this
    host is the wrong origin and must fail identity."""
    try:
        parsed = json.loads(body)
    except (ValueError, UnicodeDecodeError):
        return False
    return (
        isinstance(parsed, dict)
        and parsed.get("status") == "ok"
        and isinstance(parsed.get("build"), str)
        and len(parsed["build"]) > 0
    )


# AuditLab GATE-53 (LOW, 2026-10-16): the live security headers for the whole static surface are set
# by an OFF-REPO Cloudflare zone Transform Rule named "SEC-HDR-1" on the deadline-radar.com zone --
# a dashboard setting with no diff, no review, no history the fleet can read. `docs/_headers` used to
# sit in the repo looking like the mechanism and WAS NOT ONE (GitHub Pages doesn't read it; it was
# published as dead cargo at /_headers) -- deleted for exactly that reason. This block is now the ONE
# declared intent: it is in the repo, it shows up in diffs, and `check_security_header_layers()` below
# checks it against what the live site actually serves.
# ORDER OF OPERATIONS when a header changes: edit the Transform Rule FIRST (ruleset id and token
# location in AssetLab's ops notes -- deliberately not repeated here, this is a public repo), THEN
# update `expected` below to match, then re-run this gate. Doing it the other way round makes the gate
# correctly red in between -- that's the system working, but only if someone actually runs it before
# reporting the change as shipped (CSP-1 partial, 2026-10-16, was "live" for 86 minutes without being
# live -- the gate would have caught it had it been run first).
_SECURITY_HEADER_LAYERS = (
    {
        "name": "static",
        "url": "https://deadline-radar.com/kansas/",
        "identity_ok": lambda status, body: status == 200 and body.startswith(b"<!doctype html>"),
        "identity_desc": "200 with a body starting '<!doctype html>'",
        "expected": {
            "x-content-type-options": "nosniff",
            "x-frame-options": "SAMEORIGIN",
            # AuditLab CSP-1 (2026-09-23, cost measured 2026-10-16): base-uri/
            # form-action/object-src added here -- a zero-cost narrowing that
            # needs no nonces (confirmed 0 <base>/<object>/<embed> tags and no
            # cross-origin form actions site-wide). script-src is the real
            # substance of CSP-1 and STILL NOT HERE -- it needs 20 inline
            # <script> nonces + removing 2 inline on* handlers + allow-listing
            # Turnstile, a generate.py change, not a header change. Update
            # this value deliberately when that lands; it is not a literal to
            # "fix" when the gate goes red for an unrelated reason.
            "content-security-policy": "frame-ancestors 'self'; base-uri 'none'; form-action 'self'; object-src 'none'",
            # SEC-112 (AuditLab 2026-11-22): static headers are off-repo zone
            # config, so they can vanish with no commit/deploy; /security/
            # promises HSTS on every connection. Values measured 11-22 with
            # this gate's own URL+UA. No `preload` (see note below the tuple).
            "strict-transport-security": "max-age=31536000; includeSubDomains",
            "referrer-policy": "strict-origin-when-cross-origin",
        },
    },
    {
        "name": "api",
        "url": "https://deadline-radar.com/api/health",
        # AuditLab DEPLOY-4 (2026-09-26): body now also carries an opaque
        # per-deploy `version` (env.CF_VERSION_METADATA?.id) that changes on
        # every deploy by design -- an exact byte match here would fail on
        # every real deploy, which is exactly backwards for a check meant to
        # confirm identity survives one. Checks shape (status == "ok" and a
        # non-empty version string) instead of the literal body.
        "identity_ok": lambda status, body: status == 200 and _health_body_shape_ok(body),
        "identity_desc": '200 with body {"status": "ok", "version": "<non-empty string>"}',
        "expected": {
            "x-content-type-options": "nosniff",
            "x-frame-options": "DENY",
            "content-security-policy": (
                "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; "
                "form-action 'self'; frame-ancestors 'none'"
            ),
            # SEC-112: same two headers, exact (worker.spec.ts only checks them loosely).
            "strict-transport-security": "max-age=31536000; includeSubDomains",
            "referrer-policy": "strict-origin-when-cross-origin",
        },
    },
    {
        # HDR-3 (AuditLab LOW, 2026-11-27): the assistant host is a third origin
        # with its own header set, configured outside this repo, and this gate
        # covered two of three. Values measured 2026-11-27 with this gate's own
        # fetcher. /health is the only route pinned: the host serves no HTML page
        # of its own to check. The CSP here carries frame-ancestors only, fewer
        # directives than the other two layers; this pins what is served, it does
        # not endorse it. Adding directives is a separate deliberate change on that
        # host first, then here.
        "name": "assistant",
        "url": "https://assistant.deadline-radar.com/health",
        "identity_ok": lambda status, body: status == 200 and _assistant_health_body_shape_ok(body),
        "identity_desc": '200 with body {"status": "ok", "build": "<non-empty string>"}',
        "expected": {
            "x-content-type-options": "nosniff",
            "x-frame-options": "SAMEORIGIN",
            "content-security-policy": "frame-ancestors 'self'",
            "strict-transport-security": "max-age=31536000; includeSubDomains",
            "referrer-policy": "strict-origin-when-cross-origin",
            "x-robots-tag": "noindex, nofollow",
        },
    },
)
# Known LOW, not drift (SecurityLab, confirmed by AuditLab): no
# layer's Strict-Transport-Security carries `preload`. The asserted value
# (SEC-112) is the measured one without `preload`, so that known gap never
# shows up as a false drift; adding `preload` later means updating it here.


def _fetch_with_identity(url: str, timeout: float = 10.0):
    """Fetches `url` with an explicit User-Agent -- see trap #1 in the
    block comment above `_SECURITY_HEADER_LAYERS`; the stdlib default is
    Cloudflare-blocked on every route this file checks. Returns (status,
    body, headers, network_error): `network_error` is None whenever an
    HTTP response of any status came back (even a 403 or 500 -- that is
    still "reached something," for the caller's identity check to
    evaluate), and is set only when the request never got a response at
    all (DNS, timeout, connection refused), so the caller can tell
    "reached the server and didn't like what it said" from "reached
    nothing" -- the third-outcome distinction both reviewers required."""
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (compatible; DeadlineRadarPreshipGate/1.0)"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, resp.read(), dict(resp.headers.items()), None
    except urllib.error.HTTPError as e:
        return e.code, e.read(), dict(e.headers.items()) if e.headers else {}, None
    except (urllib.error.URLError, OSError, TimeoutError) as e:
        return None, b"", {}, str(e)


# COPY-64 (AuditLab LOW, 2026-11-19): the customer-facing brand is "Deadline-Radar",
# hyphenated. Before this arm the spelling was convention only, and an unhyphenated
# string nearly reached a meta description via copy supplied inside an audit finding.
# Lowercase "deadlineradar-" is allowed: it only appears in CSV download filenames.
_BRAND_MISSPELLING_RE = re.compile(r"DeadlineRadar|Deadline Radar")
_BRAND_TEXT_SUFFIXES = (".html", ".xml", ".txt", ".json", ".js", ".css", ".webmanifest", ".md",
                        ".svg")  # G1: an SVG wordmark/OG image carries text too


_TS_REGEX_PREV_CHARS = set("(,=:[!&|?{};+-*%<>~^")
_TS_REGEX_PREV_WORDS = {"return", "typeof", "case", "in", "of", "void", "delete",
                        "throw", "else", "yield", "await", "instanceof", "new"}


def _ts_lex_lines(text: str):
    """COPY-64 G3 (AuditLab t857): a real tokenizer, not a line-prefix heuristic.
    Returns (lines, ok): `lines` is the file split on newlines with comment text
    removed and string/template/regex text kept; `ok` is False when the tokenizer
    ends inside a string, template, block comment or `${}` -- i.e. it lost sync, and
    the caller must fail loud rather than trust the result. Template literals are
    tracked with a `${}` depth stack, so a line inside a template that starts with
    `*` or `//` (CSS `*{box-sizing...}`, a URL) is checked, not skipped."""
    out = [[]]
    state = "code"          # code | line | block | ' | " | tpl | re | reclass
    stack = []              # brace depth per open `${`
    prev = ""               # last significant code char
    word = ""               # last identifier in code
    postfix = False         # G4: prev is a postfix `!` (non-null) or postfix `++`/`--`
    prev_postfix_base = False  # whether the char before a first `+`/`-` ends an operand
    i, n = 0, len(text)
    while i < n:
        c = text[i]
        nx = text[i + 1] if i + 1 < n else ""
        if c == "\n":
            if state == "line":
                state = "code"
            elif state in ("re", "reclass"):
                return [''.join(x) for x in out], False
            out.append([])
            i += 1
            continue
        if state == "line":
            i += 1
            continue
        if state == "block":
            if c == "*" and nx == "/":
                state = "code"
                i += 2
            else:
                i += 1
            continue
        if state == "code":
            if c == "/" and nx == "/":
                state = "line"
                i += 2
                continue
            if c == "/" and nx == "*":
                state = "block"
                i += 2
                continue
            if c == "/" and not postfix and (
                    prev == "" or prev in _TS_REGEX_PREV_CHARS
                    or (prev.isalnum() and word in _TS_REGEX_PREV_WORDS)):
                state = "re"
            elif c in "'\"":
                state = c
            elif c == "`":
                state = "tpl"
            elif c == "{" and stack:
                stack[-1] += 1
            elif c == "}" and stack:
                if stack[-1] == 0:
                    stack.pop()
                    state = "tpl"
                else:
                    stack[-1] -= 1
            if not c.isspace():
                # COPY-64 G4 (AuditLab 2026-11-19): `a! / b`, `i++ / 2` -- a `!`,
                # `++` or `--` right after an operand (identifier, `)`, `]`) is
                # postfix, so a following `/` divides. A `!` after a keyword
                # (`return !/re/.test(x)`) or after an operator stays prefix.
                operand = ((prev.isalnum() or prev in "_$)]")
                           and not (prev.isalnum() and word in _TS_REGEX_PREV_WORDS))
                if c == "!":
                    postfix = operand
                elif c in "+-" and text[i - 1] == c and prev == c:
                    postfix = prev_postfix_base
                else:
                    postfix = False
                if c in "+-":
                    prev_postfix_base = operand
            if c.isalnum() or c in "_$":
                word = word + c if (prev.isalnum() or prev in "_$") else c
            if not c.isspace():
                prev = c
            out[-1].append(c)
            i += 1
            continue
        # inside a string / template / regex
        if c == "\\":
            out[-1].append(c)
            if nx and nx != "\n":
                out[-1].append(nx)
                i += 2
            else:
                i += 1
            continue
        out[-1].append(c)
        i += 1
        if state in ("'", '"'):
            if c == state:
                state, prev = "code", "a"
                word = ""
        elif state == "tpl":
            if c == "`":
                state, prev = "code", "a"
                word = ""
            elif c == "$" and nx == "{":
                out[-1].append(nx)
                i += 1
                stack.append(0)
                state, prev = "code", "{"
        elif state == "re":
            if c == "[":
                state = "reclass"
            elif c == "/":
                state, prev = "code", "a"
                word = ""
        elif state == "reclass":
            if c == "]":
                state = "re"
    ok = state in ("code", "line") and not stack
    return ["".join(x) for x in out], ok


def _ts_code_lines(text: str):
    """Yield (lineno, code_text) for worker TS: each line with its comment text
    removed (so internal names in docstrings/`//` notes don't trip the arm) and its
    string/template text kept. Raises ValueError if the tokenizer lost sync."""
    lines, ok = _ts_lex_lines(text)
    if not ok:
        raise ValueError("TS tokenizer ended out of sync (unterminated string/template/comment)")
    for i, line in enumerate(lines, 1):
        if line.strip():
            yield i, line


def check_brand_spelling(repo_root: Path) -> list[str]:
    """COPY-64: no unhyphenated brand in shipped static files (docs/**) or in
    customer-reachable Worker code (worker/src/**/*.ts, comments excluded)."""
    errors = []
    docs_dir = repo_root / "docs"
    scanned = 0
    for p in sorted(docs_dir.rglob("*")):
        if not p.is_file() or p.suffix.lower() not in _BRAND_TEXT_SUFFIXES:
            continue
        scanned += 1
        text = p.read_text(encoding="utf-8", errors="replace")
        m = _BRAND_MISSPELLING_RE.search(text)
        if m:
            ctx = text[max(0, m.start() - 40): m.end() + 40].replace("\n", " ")
            errors.append(
                f"[COPY-64] {p.relative_to(repo_root).as_posix()}: unhyphenated brand "
                f"{m.group(0)!r} in shipped file -- the brand is 'Deadline-Radar'. ...{ctx}..."
            )
    if scanned == 0:
        return ["[COPY-64] scanned ZERO files under docs/ -- this check is measuring nothing "
                "and must be repaired."]
    ts_files = sorted((repo_root / "worker" / "src").rglob("*.ts"))  # G2: recursive
    if not ts_files:
        return errors + ["[COPY-64] found ZERO worker/src/*.ts files -- the Worker half of this "
                         "check is measuring nothing and must be repaired."]
    for p in ts_files:
        try:
            code_lines = list(_ts_code_lines(p.read_text(encoding="utf-8", errors="replace")))
        except ValueError as e:
            errors.append(f"[COPY-64] {p.relative_to(repo_root).as_posix()}: {e} -- the Worker "
                          "half of this check cannot trust its comment stripping and must be repaired.")
            continue
        for lineno, line in code_lines:
            m = _BRAND_MISSPELLING_RE.search(line)
            if m:
                errors.append(
                    f"[COPY-64] {p.relative_to(repo_root).as_posix()}:{lineno}: unhyphenated brand "
                    f"{m.group(0)!r} in Worker code (customer-reachable string) -- use "
                    f"'Deadline-Radar'. {line.strip()[:120]}"
                )
    return errors


def check_security_header_layers(fetch=None) -> list[str]:
    """SEC-HDR-2 -- see the block comment above `_SECURITY_HEADER_LAYERS`
    for the full derivation. Fetches each real layer, verifies IDENTITY
    (never headers alone -- trap #2 above) before trusting anything it
    says, then compares the expected header values. `fetch` is an
    injection seam (defaults to `_fetch_with_identity`) so a test can
    prove both failure modes the reviewers required without touching the
    network: an unreachable host must fail this check, and a mutated
    expected value must too."""
    fetch = fetch or _fetch_with_identity
    errors = []
    for layer in _SECURITY_HEADER_LAYERS:
        status, body, headers, net_error = fetch(layer["url"])
        if net_error is not None:
            errors.append(
                f"[SEC-HDR-2] could not verify headers for the {layer['name']} layer "
                f"({layer['url']}) -- {net_error}. This is NOT the same finding as "
                "'headers are wrong': the check could not reach the server at all."
            )
            continue
        if not layer["identity_ok"](status, body):
            errors.append(
                f"[SEC-HDR-2] {layer['name']} layer ({layer['url']}) did not return "
                f"identity {layer['identity_desc']} -- got status={status}, "
                f"body={body[:80]!r}. This can mean a Cloudflare interstitial or block "
                "page answered instead of the real origin (headers cannot tell the two "
                "apart on their own), or the page is genuinely broken. Either way, "
                "headers were not trusted or compared."
            )
            continue
        headers_lower = {k.lower(): v for k, v in headers.items()}
        for header_name, expected_value in layer["expected"].items():
            actual = headers_lower.get(header_name)
            if actual != expected_value:
                errors.append(
                    f"[SEC-HDR-2] {layer['name']} layer ({layer['url']}) header "
                    f"{header_name!r} drifted -- expected {expected_value!r}, got "
                    f"{actual!r}. If this is an intentional change (e.g. CSP-1 "
                    "landing), update the expected value in _SECURITY_HEADER_LAYERS "
                    "deliberately."
                )
    return errors


def _run_advisories(repo_root: Path, html_files, docs_dir: Path) -> None:
    """Run every advisory so none can change the gate verdict: a SystemExit or any
    other exception from one advisory is reported and skipped, never propagated
    (an advisory raising after the PASS line used to exit non-zero and skip the rest)."""
    advisories = (
        (lambda: print_worker_deploy_staleness_advisory(repo_root), "print_worker_deploy_staleness_advisory"),
        (lambda: print_silent_drop_advisory(repo_root), "print_silent_drop_advisory"),
        (lambda: print_cpa_deadlines_staleness_advisory(repo_root), "print_cpa_deadlines_staleness_advisory"),
        (lambda: print_cpa_deadlines_cohort_concentration_advisory(repo_root), "print_cpa_deadlines_cohort_concentration_advisory"),
        (lambda: print_mobility_sunset_advisory(repo_root), "print_mobility_sunset_advisory"),
        (lambda: print_cpe_hours_staleness_advisory(repo_root), "print_cpe_hours_staleness_advisory"),
        (lambda: print_reinstatement_staleness_advisory(repo_root), "print_reinstatement_staleness_advisory"),
        (lambda: print_renewal_fee_staleness_advisory(repo_root), "print_renewal_fee_staleness_advisory"),
        (lambda: print_rule_change_monitoring_staleness_advisory(repo_root), "print_rule_change_monitoring_staleness_advisory"),
        (lambda: print_deployed_rule_change_staleness_advisory(repo_root), "print_deployed_rule_change_staleness_advisory"),
        (lambda: print_rule_change_ingestion_lag_advisory(repo_root), "print_rule_change_ingestion_lag_advisory"),
        (lambda: print_dated_change_staleness_advisory(repo_root), "print_dated_change_staleness_advisory"),
        (lambda: print_conflict_events_staleness_advisory(repo_root), "print_conflict_events_staleness_advisory"),
        (lambda: print_firm_mobility_internal_notes_advisory(repo_root), "print_firm_mobility_internal_notes_advisory"),
        (lambda: print_mobility_internal_notes_advisory(repo_root), "print_mobility_internal_notes_advisory"),
        (lambda: print_guide_review_staleness_advisory(repo_root), "print_guide_review_staleness_advisory"),
        (lambda: print_changelog_staleness_advisory(repo_root), "print_changelog_staleness_advisory"),
        (lambda: print_dual_credential_citation_advisory(repo_root), "print_dual_credential_citation_advisory"),
        (lambda: print_flux_blocked_pending_reverification_advisory(repo_root), "print_flux_blocked_pending_reverification_advisory"),
        (lambda: print_gap_list_advisory(repo_root), "print_gap_list_advisory"),
        (lambda: print_es_translation_review_advisory(repo_root), "print_es_translation_review_advisory"),
        (lambda: print_seo_length_drift_advisory(html_files, repo_root), "print_seo_length_drift_advisory"),
        (lambda: print_double_hyphen_backlog_advisory(html_files, docs_dir), "print_double_hyphen_backlog_advisory"),
        (lambda: print_runtime_hidden_unbound_advisory(html_files), "print_runtime_hidden_unbound_advisory"),
    )
    for fn, name in advisories:
        try:
            fn()
        except SystemExit:
            pass
        except Exception as exc:
            enc = getattr(sys.stdout, "encoding", None) or "utf-8"
            msg = f"  (advisory {name} errored, ignored: {type(exc).__name__}: {exc})"
            print(msg.encode(enc, "backslashreplace").decode(enc))


def check_no_past_date_in_title_meta(html_files, docs_dir: Path, today: date | None = None) -> list[str]:
    """SRC-333 (AuditLab, 2026-12-04): a calendar date in <title> or the meta description is
    indexed and syndicated, so it must not be earlier than the build date.

    SRC-335: two cases never block. A field whose own text says the date is past is correct copy.
    A blog post is a dated article with hand-written metadata that no rebuild can roll, so it
    prints a warning instead of failing every later ship."""
    today = today or date.today()
    months = "|".join(MONTH_NAMES) + r"|(?:Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept|Sep|Oct|Nov|Dec)\.?"
    dated = re.compile(r"\b(" + months + r") (\d{1,2}), (\d{4})\b")
    marked_past = re.compile(r"\(Past\)|That date has passed\.")
    fields = re.compile(r'<title>(.*?)</title>|<meta name="description" content="([^"]*)"', re.S)
    prefixes = [name[:3] for name in MONTH_NAMES]
    errors = []
    for path in html_files:
        for m in fields.finditer(path.read_text(encoding="utf-8")):
            text = m.group(1) or m.group(2) or ""
            if marked_past.search(text):
                continue
            for month, day, year in dated.findall(text):
                if date(int(year), prefixes.index(month[:3]) + 1, int(day)) >= today:
                    continue
                msg = f"SRC-333: past date '{month} {day}, {year}' in title/meta of {path}"
                if "blog" in path.relative_to(docs_dir).parts:
                    print(f"WARNING (dated article, not blocking) {msg}")
                else:
                    errors.append(msg)
    return errors


def main():
    repo_root = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parent.parent
    docs_dir = repo_root / "docs"
    data_path = repo_root / "data" / "cpa_deadlines.json"

    html_files = sorted(docs_dir.rglob("*.html"))
    if not html_files:
        print(f"FATAL: no HTML files found under {docs_dir} -- did you run generate.py first?")
        sys.exit(2)

    # GATE-10 (MEDIUM, 2026-08-21): cpa_deadlines.json is protected --
    # check_data_manifest_consistency() reads it with no .exists() guard, so
    # a missing file throws and nothing ships. The other three sibling
    # datasets were not: both generate.py (returns {} on a missing file) and
    # the six sourcing gates below (each .continue()s or return []s past a
    # dataset that isn't there) fail OPEN -- a renamed/moved dataset makes
    # every one of those gates report clean having audited 3 of 4 datasets,
    # while the guide pages built from the fourth ship with whatever {}
    # renders as. Same fail-closed shape as the HTML-corpus check above,
    # covering all four dataset paths at one entry point rather than
    # thirteen individual call sites -- every per-gate .exists() becomes
    # harmless defense-in-depth instead of the only control.
    for sibling_name in ("cpe_hours.json", "reinstatement.json", "renewal_fees.json"):
        sibling_path = repo_root / "data" / sibling_name
        if not sibling_path.exists():
            print(f"FATAL: expected dataset missing: {sibling_path}")
            sys.exit(2)

    state_dirs = {p.parent for p in html_files if p.parent.name not in ("privacy", "contact", "terms")} - {docs_dir}
    state_page_files = [d / "index.html" for d in state_dirs if (d / "index.html").exists()]

    all_errors = []
    all_errors += check_copy_hygiene(html_files)
    all_errors += check_rendering_integrity(html_files)
    all_errors += check_prose_leak_shapes(html_files)
    all_errors += check_no_past_date_in_title_meta(html_files, docs_dir)
    all_errors += check_double_hyphen_hand_copy_pages(docs_dir)
    all_errors += check_blog_approval_gate(repo_root)
    all_errors += check_no_replacement_char_in_shipped_data(repo_root)
    all_errors += check_blog_body_change_advances_modified(repo_root)
    all_errors += check_no_shipped_html_comments(html_files)
    all_errors += check_description_claim_matches_sourcing_note(html_files)
    all_errors += check_no_fleet_codenames_in_shipped_html(html_files)
    all_errors += check_no_internal_ids_in_shipped_comments(html_files)
    all_errors += check_calculator_widget_data_no_internal_notes(html_files)
    all_errors += check_assistant_api_fields_no_internal_notes(repo_root / "data")
    all_errors += check_assistant_projection_classifies_every_field(repo_root)
    all_errors += check_cpe_requirements_blob_no_internal_notes(html_files)
    all_errors += check_firm_mobility_verification_marker_leak(repo_root)
    all_errors += check_mobility_verification_marker_leak(repo_root)
    all_errors += check_worker_error_strings_no_api_internals(repo_root)
    all_errors += check_no_secret_paths_resolve_inside_repo(repo_root)
    all_errors += check_no_claude_attribution_in_commit_history(repo_root)
    all_errors += check_rule_change_characterization_sourced(repo_root)
    all_errors += check_installed_git_hooks_match_head(repo_root)
    all_errors += check_no_untracked_secret_looking_files(repo_root)
    all_errors += check_stylesheet_integrity(html_files, docs_dir)
    all_errors += check_focus_indicator_compensation(docs_dir)
    all_errors += check_img_alt_attributes(html_files)
    all_errors += check_legal_safety(html_files, state_page_files)
    all_errors += check_affiliate_disclosure(html_files)
    all_errors += check_named_vendor_disparagement(html_files)
    all_errors += check_data_manifest_consistency(data_path, docs_dir)
    all_errors += check_cpe_hours_manifest_consistency(repo_root)
    all_errors += check_deadline_currency(data_path)
    all_errors += check_cleartext_citation_hosts(repo_root)
    all_errors += check_gap_reason_date_consistency(repo_root)
    all_errors += check_self_rolling_dates_rendered_correctly(repo_root, data_path)
    all_errors += check_birth_month_table_currency(html_files)
    all_errors += check_hidden_display_override(html_files, docs_dir)
    all_errors += check_runtime_hidden_display_override(html_files, docs_dir)
    all_errors += check_cpe_hours_currency(repo_root)
    all_errors += check_freshness_denominator_covers_datasets(repo_root)
    all_errors += check_freshness_claim_names_its_datasets(html_files)
    all_errors += check_manual_date_promise_count(repo_root, docs_dir)
    all_errors += check_annual_minimum_not_alternative_track(repo_root)
    all_errors += check_penalty_cpe_basis_matches_notes(repo_root)
    all_errors += check_penalty_ethics_referent_matches_basis(repo_root)
    all_errors += check_rule_change_monitoring_currency(repo_root)
    all_errors += check_mobility_sunset_field(repo_root)
    all_errors += check_published_sunset_prose(repo_root)
    all_errors += check_mobility_changeover_tense(repo_root)
    all_errors += check_mobility_flux_settled(repo_root)
    all_errors += check_reinstatement_currency(repo_root)
    all_errors += check_renewal_rules_currency(repo_root)
    all_errors += check_sitewide_freshness_stat_uses_wall_clock(repo_root)
    all_errors += check_clock_kind_consistency(repo_root)
    all_errors += check_stale_thresholds_unified(html_files, repo_root)
    all_errors += check_stale_boundary_parity(repo_root)
    all_errors += check_derived_fee_consistency(repo_root)
    all_errors += check_bill_effective_date_consistency(repo_root)
    all_errors += check_block_claims_corroborated(repo_root)
    all_errors += check_hedge_language_enforced(repo_root)
    all_errors += check_partial_citation_flag_set(repo_root)
    all_errors += check_retired_claims_absent(repo_root)
    all_errors += check_retired_claims_absent_from_guides(repo_root, html_files)
    all_errors += check_published_figures_link_source(html_files)
    all_errors += check_citations_are_primary(repo_root)
    all_errors += check_fee_basis_supported(repo_root)
    all_errors += check_uncodified_cited_fee_caveat_reviewed(repo_root)
    all_errors += check_firm_fee_disclosure(repo_root)
    all_errors += check_cpa_deadlines_verification_date_concentration(repo_root)
    all_errors += check_renewal_fee_currency(repo_root)
    all_errors += check_competitor_price_currency(repo_root)
    all_errors += check_field_computed_states_sync(repo_root)
    all_errors += check_sms_cron_hour_matches_wrangler(repo_root)
    all_errors += check_pricing_matches_tiers(repo_root)
    all_errors += check_monthly_billing_flag_consistency(repo_root)
    all_errors += check_self_serve_plan_change_flag_consistency(repo_root)
    all_errors += check_date_kinds(repo_root)
    all_errors += check_json_copies_identical(repo_root)
    all_errors += check_citation_manifest_coverage(repo_root)
    all_errors += check_terms_version_sync(repo_root)
    all_errors += check_sms_consent_version_sync(repo_root)
    all_errors += check_attribution_src_allowlist_sync(repo_root)
    all_errors += check_how_heard_options_sync(repo_root)
    all_errors += check_how_heard_detail_keys_sync(repo_root)
    all_errors += check_cpe_cycle_window_sync(repo_root)
    all_errors += check_signin_ttl_copy_sync(repo_root)
    all_errors += check_rate_limit_defined_only_in_validation_ts(repo_root)
    all_errors += check_reminder_threshold_authorities_sync(repo_root)
    all_errors += check_document_size_limit_sync(repo_root)
    all_errors += check_retention_coverage(repo_root)
    all_errors += check_send_pass_names_listed(repo_root)
    all_errors += check_retained_table_fk_released(repo_root)
    all_errors += check_snoozed_until_cleared_on_cycle_bump(repo_root)
    all_errors += check_sitemap_completeness(html_files, docs_dir)
    all_errors += check_noindex_set_matches_intent(html_files, docs_dir, repo_root)
    all_errors += check_year_end_page_no_raw_enum_tokens(docs_dir, repo_root)
    all_errors += check_email_transport_scope(repo_root)
    all_errors += check_demo_locked_email_coverage(repo_root)
    all_errors += check_demo_locked_mutation_coverage(repo_root)
    all_errors += check_write_endpoint_rate_limits(repo_root)
    all_errors += check_email_link_helper_usage(repo_root)
    all_errors += check_i18n_reviewed_entries_not_stale(repo_root)
    all_errors += check_operational_class_disclosed(repo_root, docs_dir)
    all_errors += check_stale_note_full_opacity(docs_dir)
    all_errors += check_board_recheck_disclosed(repo_root, docs_dir)
    all_errors += check_send_pass_consent_gate_coverage(repo_root)
    all_errors += check_origin_check_coverage(repo_root)
    all_errors += check_read_route_auth_coverage(repo_root)
    all_errors += check_mutating_get_coverage(repo_root)
    all_errors += check_action_pages_post_switch_parity(repo_root)
    all_errors += check_migration_numbering_uniqueness(repo_root)
    all_errors += check_date_bound_parity(repo_root)
    all_errors += check_json_ld_script_breakout(repo_root)
    all_errors += check_inline_script_json_breakout(repo_root)
    all_errors += check_brand_spelling(repo_root)
    all_errors += check_security_header_layers()
    all_errors += check_reverify_expect_text_not_inside_anchor(repo_root)

    print(f"Pre-ship gate: scanned {len(html_files)} rendered pages, {len(state_dirs)} state dirs.")
    for why in _SKIPPED_CHECKS:  # SEC-102 limb 2: a skipped check is never reported as a pass
        print(f"SKIPPED (not evaluated): {why}")
    if all_errors:
        print(f"\nFAIL -- {len(all_errors)} violation(s):\n")
        for e in all_errors:
            print(" ", e)
        _run_advisories(repo_root, html_files, docs_dir)
        sys.exit(1)
    print("\nPASS -- no violations found.")
    _run_advisories(repo_root, html_files, docs_dir)
    sys.exit(0)


if __name__ == "__main__":
    main()
