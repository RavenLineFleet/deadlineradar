#!/usr/bin/env python3
"""Extract PUBLISHABLE rule-change events from the mobility ruleset.

## Why this is a separate file and a separate build step

The changes feed must be able to publish the change FACTS + citations while the
mobility DETERMINATION ENGINE stays held from production (orchestrator's
directive, 2026-08-01). Deriving events into their own dataset -- rather than
having the feed read the engine's ruleset directly -- is what keeps those two
separable. The feed depends on this file; it never imports mobility.

## Why status is derived from STRUCTURED FIELDS ONLY, never from prose

`EDITORIAL_CHARTER_law_coverage.md` mandates one explicit status label per item
(ENACTED / ADOPTED RULE / PROPOSED / DIED) and warns, with Florida's
died-two-sessions mobility bills as the example, that blurring them actively
misleads a CPA.

I measured whether the label could be inferred from each record's prose
(`flux_note` / `notes` / `citation`). It cannot: **27 of 55 records match
enacted-signals AND proposed-signals AND rule-signals simultaneously**, because
a single flux_note routinely discusses a signed act, the rulemaking that
follows it, and the board rule it amends. A regex over that prose would emit a
confident label with no basis -- precisely the failure the charter exists to
prevent.

So this script derives ONLY what the structured fields support:

  * `rule_changes_on` in the FUTURE  -> a dated, signed change not yet in force.
  * `last_changed_on`                -> the most recent CONSUMMATED change.
    Powers "recently changed". The charter forbids asserting it took effect
    without re-verification after the date, so these carry
    `needs_reverification` and the feed must render "effective [date]; we
    re-verify on/after that date", never "is now in effect".
  * `rule_in_flux` with NO date      -> NOT a rule change. These are the
    source-disagreement records (board page contradicts the statute). The
    directive is explicit that these must not be conflated with rule changes,
    so they get their own kind and never appear in the changes list.

## The 2026-08-02 schema split, and why a past `rule_changes_on` is WITHHELD

ScoutLab found `rule_changes_on` was carrying two meanings at once: 34 of 55
records held a PAST date while the field is consumed as forward-looking. A past
date in a forward field makes change-alerts fire on history. The orchestrator
split it: `rule_changes_on` is now strictly forward-looking (null if nothing
pending) and `last_changed_on` is new for the most recent consummated change.

Until the corrected dataset lands, a PAST date sitting in `rule_changes_on` is
explicitly untrustworthy -- it may mean "already happened" or it may be a
stale forward value. This script therefore WITHHOLDS those records to the work
queue rather than publishing them as "recently changed", and only treats a past
date as a real recent change when it arrives in `last_changed_on`. Future dates
are unambiguous under both schemas and still publish.

Anything else is not emitted. A smaller, correct feed beats a complete one
with a guessed label.

## Hard rejections (charter: "No item without a source. Ever.")

A candidate is DROPPED, loudly, if it lacks a citation, lacks a primary-source
URL, has a non-http(s) URL, or names a jurisdiction outside our 55. The script
prints every rejection so a gap is visible rather than silent.
"""

from __future__ import annotations

import json
import os
import pathlib
import re
import sys
from datetime import date, timedelta

ROOT = pathlib.Path(__file__).resolve().parent.parent
RULES = ROOT / "worker" / "src" / "mobility_rules.json"
OUT = ROOT / "data" / "reg_change_events.json"
QUEUE = ROOT / "data" / "reg_change_withheld.json"
DEADLINES = ROOT / "data" / "cpa_deadlines.json"

# DiffLab's live regulatory-change monitor writes one JSON file per confirmed
# event here (outside this repo -- a sibling project's own workspace). This
# script only READS from it; DiffLab owns writing. An env override exists
# because the absolute default path is this machine's layout, not a repo
# assumption -- on any other machine (or if DiffLab hasn't produced anything
# yet) the directory is simply absent, which degrades to zero events, not an
# error. That degrade-to-empty is deliberate: see the module docstring on the
# honest-empty-state requirement.
#
# SRC-260 (AuditLab, 2026-11-15): the default used to be the fixed
# ROOT.parent.parent.parent, which is right only for a checkout exactly two
# levels below the home dir (b3_saas/<repo>). A worktree one level shallower
# (AssetLab/_wt_*) resolved to a path that doesn't exist, so the ingest and
# its lag advisory silently degraded to "no producer dir" there. Now walks up
# from ROOT and takes the first ancestor that actually holds the directory.
def _default_difflab_events_dir() -> pathlib.Path:
    for ancestor in ROOT.parents:
        candidate = ancestor / "Orchestrator" / "reg_change_events"
        if candidate.is_dir():
            return candidate
    return ROOT.parent.parent.parent / "Orchestrator" / "reg_change_events"


DIFFLAB_EVENTS_DIR = pathlib.Path(
    os.environ.get("DR_DIFFLAB_EVENTS_DIR") or _default_difflab_events_dir()
)

# SRC-97 (AuditLab 2026-10-26; DiffLab ruling 19:55Z): DiffLab retired these
# event ids as duplicates of a surviving record of the same change. Keyed on
# the explicit id, never on citation_url -- two distinct changes can share a
# section URL (the 326.289 pair is one such case).
#
# SRC-260 (AuditLab, 2026-11-15; DiffLab ruling requested the same day) adds
# two retirements that are not duplicates, so the reason is per id:
#   * idaho a006847c8874 is SUPERSEDED: it records docket 24-3001-2601 at its
#     earlier "pending vote" stage, and the same docket is already published at
#     the later adopted-pending-rule stage (3189d3f2b9ba, 4712ef063e63).
#   * virginia 2598e165accc is NOT A RULE CHANGE: its whole evidence is the LIS
#     page's own date stamp moving 10/11/2026 -> 10/12/2026, and its own summary
#     says the excerpt "does not state what this date represents". Publishing it
#     as ENACTED_DATE_PENDING would assert a statutory change nobody made.
#
# COPY-61 limb 2 (AuditLab, 2026-11-23; Orchestrator decision the same day):
#   * idaho 3189d3f2b9ba is MERGED into 4712ef063e63. Both recorded docket
#     24-3001-2601 at the same adopted-pending-rule stage; one carried an
#     effective_date and one did not, so /rule-changes/ showed the docket in
#     two buckets whose definitions exclude each other. Its sourced points now
#     live in 4712's upstream summary_public/status_evidence.
RETIRED_EVENT_IDS = frozenset({
    "missouri-regwatch-4b9dc4971d5a",  # same SB1233 326.283 change as d4c826d1ac09
    "idaho-regwatch-a006847c8874",     # superseded by the adopted-pending-rule stage of the same docket
    "virginia-regwatch-2598e165accc",  # page date-stamp churn, not a change to 54.1-4411
    "idaho-regwatch-3189d3f2b9ba",     # COPY-61: merged into 4712ef063e63 (same docket, same stage)
})

KIND_CHANGE = "rule_change"
KIND_CONFLICT = "source_conflict"

# REGEN-6 (AuditLab, filed 2026-08-26, still open 2026-08-29): the charter's
# 5 labels, matching generate.py's _rule_change_status_label() dict exactly
# (that function is the sole consumer of this field on the public page --
# these two lists must never drift apart). A missing OR off-charter status
# (a typo, a case variant like "died_withdrawn", or a producer-internal label
# like "candidate_unverified_needs_interpretation") used to silently become
# "ENACTED" -- the site's strongest legal claim -- with no whitelist check at
# all. Now anything that isn't exactly one of these 5 is rejected rather than
# guessed, same treatment as every other required field below.
VALID_RULE_CHANGE_STATUSES = {
    "ENACTED",
    "ENACTED_DATE_PENDING",
    "ADOPTED_RULE",
    "ADOPTED_PENDING_LEGISLATURE",
    "PROPOSED",
    "DIED_WITHDRAWN",
}

# CONF-2 (AuditLab, 2026-08-29): confidence's sibling problem to REGEN-6/
# REGEN-10 above -- both _rule_change_card_html() (generate.py) and its JS
# mirror end their source-label branch with `else -> "dual-source legal
# research"`, so a missing or unrecognised confidence silently renders as
# the site's STRONGEST sourcing claim, on a product whose core promise is
# exactly that sourcing standard. Only matters for KIND_CHANGE events (the
# only ones that render a confidence-based label at all -- conflict cards
# never do), but validated the same way status is: a bad value withholds
# the event rather than publishing an unverifiable sourcing claim.
VALID_CONFIDENCE_VALUES = {"single_source", "dual_source"}


# Known jurisdiction-slug aliases between ScoutLab's vocabulary and ours.
#
# Deliberately an explicit, tiny, DOCUMENTED map rather than fuzzy matching:
# a slug mismatch must stay loud. This one was caught by the script's own
# rejection gate on 2026-08-01 -- ScoutLab emits "district-of-columbia" while
# every deadline record, URL and page on this site uses "dc". Without the
# alias, DC would silently vanish from the changes feed; with fuzzy matching,
# the NEXT mismatch would silently resolve to the wrong jurisdiction.
#
# Reported upstream so the source vocabulary converges. If this map grows
# beyond a couple of entries, fix it at the source instead.
SLUG_ALIASES = {"district-of-columbia": "dc"}


def _public_summary(r: dict, is_conflict: bool) -> str:
    """A short, public-safe one-liner, synthesized from STRUCTURED fields only.

    `flux_note`/`notes` are internal research prose -- they routinely contain
    review annotations like "UPDATE (verifier): ... REFUTED ... CiteID 552496"
    that must never reach a public page (or this repo's public data/ files,
    which ship alongside the site). preship_gate.py caught exactly this leak
    on the first render of this page; this function is the fix, not a
    stripped/redacted version of the prose -- stripping specific patterns out
    of free text is exactly the kind of check that silently misses the next
    variant. Never derive this from flux_note/notes again.

    REMOVED, not just guarded (AuditLab REGEN-4, filed 2026-08-26, re-
    verified 2026-08-29): this used to have a `basis` branch that read
    `equivalence_test` -- the record's CURRENT classification -- and
    asserted the rule "is changing to" that same basis. Self-contradictory
    for any state whose target basis IS its current one (confirmed live-
    wrong for Indiana and Massachusetts), and never a verified current-vs-
    target distinction for the others either -- there is no field anywhere
    in this data model for what a mobility rule is actually changing TO,
    only what it currently IS, so "changing to <current basis>" could never
    be right except by accident. It was dead code at the time (every record
    that could reach it was withheld, missing `status`), and re-verification
    found the count of records one `status` field away from republishing it
    had grown 6.5x (9 -> 44) with zero gate watching for that -- a docstring
    warning is not a control, it just delays the incident to whoever adds a
    status field without having read this comment. Deleted the guess
    entirely rather than gate it: the generic sentence below is honest with
    zero fields to author, and stays honest regardless of what any current
    or future flux record's status/equivalence_test look like. If a specific
    "changing to X" claim is ever wanted, it needs its own explicitly-
    authored target field (e.g. rule_changes_to) that only gets set once
    someone has actually researched the target -- never derived from a
    CURRENT-state field again.
    """
    state = r.get("state") or r.get("state_slug") or "This jurisdiction"
    if is_conflict:
        # Devin, live, 2026-08-28: "We need to be positive in what we tell
        # people and a IDK isn't something i want to publish." This sentence
        # was the ORIGINAL source of "withhold a determination" for every
        # conflict record -- fixed directly in data/reg_change_events.json
        # and generate.py that day, but this function is what regenerates
        # that file's summary_public field from scratch. Left unfixed here,
        # the very next time this script runs (a new conflict detected, or
        # an existing one re-synced) would have silently reintroduced the
        # retired phrasing, undoing that fix without anyone touching the
        # data file directly. Matches the exact reframe applied everywhere
        # else: leads with what was actually found, not with "we don't
        # know."
        return (
            f"{state}'s own primary legal sources don't agree with each other on this rule. "
            f"Rather than guess, we found the conflict and are showing you exactly where it is "
            f"below — read both citations yourself, or confirm directly with the {state} board."
        )
    return f"{state}'s CPA mobility rule is changing. See the citation below for the exact requirements."


def _http(url: object) -> str | None:
    """Only http(s) survives -- these render into href attributes, where HTML
    escaping does nothing against a javascript: URI."""
    if isinstance(url, str) and url.startswith(("http://", "https://")):
        return url
    return None


def _parses_as_date(value: object) -> bool:
    """SRC-58: a producer's needs_reverification=False claim is only trustworthy when paired with a
    real date saying WHEN it was re-verified -- an unparseable or missing verified_date means the
    claim has no evidence behind it, and callers fall back to the date-comparison default instead."""
    try:
        date.fromisoformat(str(value))
        return True
    except (TypeError, ValueError):
        return False

# SRC-230 (AuditLab, 2026-11-11): needs_reverification used to come only from "has the effective
# date passed?", which is unfireable for a record with NO effective date -- every PROPOSED,
# ADOPTED_PENDING_LEGISLATURE and SOURCE_CONFLICT record (7 of 22 at 74ef8721a). Those are the
# records whose status is most likely to move without us noticing. Same 30-day bar as every
# sibling staleness check (cpa_deadlines_staleness_check.py et al.). A dated record keeps its
# existing derivation untouched; a missing/unparseable verified_date counts as stale.
NULL_DATE_REVERIFY_DAYS = 30


def _null_date_record_stale(parsed: "date | None", verified_date: object, today: date) -> bool:
    if parsed is not None:
        return False
    try:
        verified = date.fromisoformat(str(verified_date))
    except (TypeError, ValueError):
        return True
    return (today - verified).days > NULL_DATE_REVERIFY_DAYS


def build(today: date) -> tuple[list[dict], list[str]]:
    rules = json.loads(RULES.read_text(encoding="utf-8"))["records"]
    valid_slugs = {
        r["state_slug"] for r in json.loads(DEADLINES.read_text(encoding="utf-8"))["records"]
    }

    events: list[dict] = []
    rejected: list[str] = []
    withheld_ambiguous: list[dict] = []

    for r in rules:
        slug = SLUG_ALIASES.get(r.get("state_slug"), r.get("state_slug"))
        if slug not in valid_slugs:
            rejected.append(f"{slug}: jurisdiction not in our 55")
            continue
        if r.get("rule_in_flux") is not True:
            continue  # nothing changing and no disagreement -> not an event

        citation = r.get("citation")
        citation_url = _http(r.get("citation_url"))
        if not citation or not citation_url:
            rejected.append(f"{slug}: no citation or no primary-source URL -- charter forbids publishing")
            continue

        def _iso(value: object, field: str) -> date | None:
            if not value:
                return None
            try:
                return date.fromisoformat(str(value))
            except (TypeError, ValueError):
                rejected.append(f"{slug}: unparseable {field} {value!r}")
                return None

        changes_on = r.get("rule_changes_on")
        last_changed = r.get("last_changed_on")
        forward = _iso(changes_on, "rule_changes_on")
        recent = _iso(last_changed, "last_changed_on")

        # Schema-split transition guard. A PAST value in the forward-looking
        # field is ambiguous until ScoutLab's corrected dataset lands, so it is
        # queued, never published. See the module docstring.
        if forward is not None and forward <= today and recent is None:
            withheld_ambiguous.append({
                "jurisdiction_slug": slug,
                "jurisdiction": r.get("state") or slug,
                "status": "UNDETERMINED",
                "reason": (f"rule_changes_on={changes_on} is in the past and last_changed_on is "
                           "absent -- ambiguous under the 2026-08-02 schema split; may be a "
                           "consummated change or a stale forward value"),
                "has_citation_url": bool(citation_url),
                "confidence": r.get("confidence"),
                "next_action": "awaiting the corrected forward-only rule_changes_on / last_changed_on split for this record",
            })
            continue

        parsed = forward if (forward is not None and forward > today) else recent

        # AuditLab RC-17 (HIGH, 2026-09-23): a dateless flux record used to
        # become a "sources disagree" conflict card purely because `parsed
        # is None` -- datelessness, not disagreement. Confirmed live-wrong
        # for Puerto Rico and US Virgin Islands: both records' own flux_note
        # explicitly says nothing disagrees (PR: "the act does NOT touch
        # the mobility text quoted here"; USVI: "no PRIMARY evidence of a
        # pending change exists"), yet the page told a reader "we found the
        # conflict." Classification now requires an explicitly AUTHORED
        # `source_conflict` field on the record -- never inferred from the
        # presence/absence of a date, and never pattern-matched out of
        # flux_note (that marker is a research convention, not a control;
        # same reasoning as this file's other structured-fields-only rules).
        is_conflict = parsed is None and r.get("source_conflict") is True

        # ID suffix mirrors whichever date actually produced `parsed` (or,
        # for a genuine no-date source conflict, the literal fallback) --
        # NOT simply "changes_on or fallback", which mislabelled a real,
        # dated, last_changed_on-derived event as "source-conflict" purely
        # because rule_changes_on had gone null (2026-08-02 schema split: a
        # consummated change nulls the forward-looking field on purpose).
        id_date = parsed.isoformat() if parsed is not None else "source-conflict"
        base = {
            "event_id": f"{slug}-mobility-{id_date}",
            "jurisdiction_slug": slug,
            "jurisdiction": r.get("state") or slug,
            "topic": "practice privilege (mobility)",
            "citation": citation,
            "citation_url": citation_url,
            "secondary_url": _http(r.get("source_url")),
            "verified_date": r.get("verified_date"),
            "confidence": r.get("confidence"),
            # Synthesized, public-safe -- NEVER the raw flux_note/notes
            # prose. See _public_summary()'s docstring for why.
            "summary_public": _public_summary(r, is_conflict=is_conflict),
        }

        if parsed is None and not is_conflict:
            # Dateless AND not an authored conflict: this is not a rule
            # change (no date to publish one with) and not a source
            # disagreement (no authored basis for one). Orchestrator ruling
            # 2026-09-22 (RC-17): drop from the conflict section rather than
            # invent a third public bucket this data doesn't cleanly support
            # -- a guessed "pending rulemaking watch" status would repeat
            # the exact mistake (REGEN-1/REGEN-3, just above) of asserting a
            # charter status label the structured fields don't back.
            withheld_ambiguous.append({
                "jurisdiction_slug": slug,
                "jurisdiction": r.get("state") or slug,
                "status": "UNDETERMINED",
                "reason": ("rule_in_flux with no date and source_conflict is not True -- not a "
                           "rule change (no date) and not an authored source conflict; withheld "
                           "rather than defaulting to the conflict card with no basis"),
                "has_citation_url": bool(citation_url),
                "confidence": r.get("confidence"),
                "next_action": "if this should publish, it needs either a rule_changes_on/"
                               "last_changed_on date, or an authored source_conflict=true + "
                               "conflict_summary in worker/src/mobility_rules.json",
            })
            continue
        elif is_conflict:
            base.update({
                "kind": KIND_CONFLICT,
                "effective_date": None,
                # Deliberately NOT one of the charter's law-status labels: this
                # is not a law changing, it is our two sources disagreeing.
                "status": "SOURCE_CONFLICT",
                # SRC-230: was hardcoded False, so a conflict card could never flag.
                "needs_reverification": _null_date_record_stale(None, r.get("verified_date"), today),
                # Authored basis for the classification (RC-17) -- internal
                # field, not rendered on its own; _public_summary() already
                # produces the public-safe sentence for this kind.
                "conflict_summary": r.get("conflict_summary"),
                # SRC-232 (AuditLab, 2026-11-11): the record's citation_url is
                # the mobility page's primary link (e.g. MI 727a = individual
                # privilege), which need not carry the conflict's claim (MI
                # 339.728(1); NMI codified 4 CMC 3422, not the enacting PDF).
                # A regen used to swap the card's link back to it.
                "citation_url": _http(r.get("conflict_citation_url")) or citation_url,
                # SRC-231 (AuditLab, 2026-11-11): Oregon's card linked only
                # the side that agrees with the statute (ORS + Board page);
                # the OAR it says disagrees had no URL. These carry the
                # second link's label and any further sources, so the card
                # can link every side of the conflict it asserts.
                "secondary_citation": r.get("secondary_citation"),
                **({"additional_sources": r["additional_sources"]}
                   if isinstance(r.get("additional_sources"), list) else {}),
            })
        elif not r.get("status"):
            # AuditLab REGEN-1/REGEN-3 (2026-08-26): every record in this
            # dataset lacks a `status` key (mobility_rules.json predates the
            # DiffLab schema and never carries one), so the old `r.get(
            # "status") or "ENACTED"` fallback fired unconditionally --
            # published Massachusetts and Indiana as ENACTED law with a
            # 2027-01-01 effective date while their own flux_note says
            # neither has actually been enacted (MA: bill sitting in House
            # committee; IN: mobility statute unchanged since 2007). A
            # missing field is not evidence of enactment -- charter forbids
            # asserting a status the data doesn't support, same rule that
            # already governs the past-dated/no-last_changed_on withhold
            # above. Withhold instead of guessing.
            withheld_ambiguous.append({
                "jurisdiction_slug": slug,
                "jurisdiction": r.get("state") or slug,
                "status": "UNDETERMINED",
                "reason": (f"rule_in_flux with a determinable date ({id_date}) but no explicit "
                           "`status` field in mobility_rules.json -- withheld rather than "
                           "defaulting to ENACTED with no basis"),
                "has_citation_url": bool(citation_url),
                "confidence": r.get("confidence"),
                "next_action": "needs an explicit status field (ENACTED / ADOPTED RULE / PROPOSED / "
                               "DIED) added to this record in worker/src/mobility_rules.json, "
                               "sourced the same way DiffLab's regwatch events are",
            })
            continue
        elif base.get("confidence") not in VALID_CONFIDENCE_VALUES:
            # CONF-2: a missing/unrecognised confidence on a record that
            # would otherwise publish as a real rule_change event -- see
            # VALID_CONFIDENCE_VALUES's own comment for why this can't be
            # allowed to fall through to the renderer's fail-open default.
            withheld_ambiguous.append({
                "jurisdiction_slug": slug,
                "jurisdiction": r.get("state") or slug,
                "status": "UNDETERMINED",
                "reason": (f"confidence={r.get('confidence')!r} is not one of "
                           f"{sorted(VALID_CONFIDENCE_VALUES)} -- withheld rather than letting the "
                           "renderer's own fallback silently claim dual-source sourcing"),
                "has_citation_url": bool(citation_url),
                "confidence": r.get("confidence"),
                "next_action": "set confidence to 'single_source' or 'dual_source' in worker/src/mobility_rules.json",
            })
            continue
        else:
            base.update({
                "kind": KIND_CHANGE,
                "effective_date": parsed.isoformat(),
                "status": r.get("status"),
                "status_evidence": r.get("status_evidence"),
                "status_source_url": _http(r.get("status_source_url")),
                "upcoming": parsed > today,
                # The charter forbids asserting a change took effect without
                # re-verifying after the date passed.
                "needs_reverification": parsed <= today,
            })
        events.append(base)

    events.sort(key=lambda e: (e.get("effective_date") or "9999-99-99", e["jurisdiction_slug"]))
    return events, rejected, withheld_ambiguous


def load_difflab_events(today: date) -> tuple[list[dict], list[str]]:
    """Ingest DiffLab's live-monitoring events (see schema agreement,
    2026-08-02: `Orchestrator/inbox/difflab_..._reg_change_events_schema_agreed.md`).

    Each file is one already-classified event, already in this script's output
    shape. `event_id`s are namespaced `-regwatch-` (vs. this script's own
    `-mobility-`), so there is no collision merging the two sources. Still
    re-validated against the SAME hard-rejection gate as the mobility path
    (charter: "no item without a source, ever") -- a producer bug elsewhere
    must not become a silent citation-less item on the public page.
    """
    valid_slugs = {
        r["state_slug"] for r in json.loads(DEADLINES.read_text(encoding="utf-8"))["records"]
    }
    events: list[dict] = []
    rejected: list[str] = []
    if not DIFFLAB_EVENTS_DIR.is_dir():
        return events, rejected

    for path in sorted(DIFFLAB_EVENTS_DIR.glob("event_*.json")):
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            rejected.append(f"{path.name}: unreadable/invalid JSON ({exc})")
            continue

        slug = SLUG_ALIASES.get(raw.get("jurisdiction_slug"), raw.get("jurisdiction_slug"))
        if slug not in valid_slugs:
            rejected.append(f"{path.name}: jurisdiction {raw.get('jurisdiction_slug')!r} not in our 55")
            continue

        citation_url = _http(raw.get("citation_url"))
        if not citation_url:
            rejected.append(f"{path.name}: no http(s) citation_url -- charter forbids publishing")
            continue

        # `detail` is DiffLab's own internal/audit field and is NEVER
        # rendered publicly -- only `summary_public` (their schema's
        # explicit "reader-safe one-liner") is. A producer bug that omits
        # summary_public must not silently fall back to unreviewed text on
        # a public page, so the event is rejected instead.
        summary_public = raw.get("summary_public")
        if not summary_public:
            rejected.append(f"{path.name}: no summary_public -- refusing to publish unreviewed detail text")
            continue

        effective_date = raw.get("effective_date")
        parsed = None
        if effective_date:
            try:
                parsed = date.fromisoformat(str(effective_date))
            except (TypeError, ValueError):
                rejected.append(f"{path.name}: unparseable effective_date {effective_date!r}")
                continue

        # REGEN-6/REGEN-10 (AuditLab): a missing status used to silently
        # become "ENACTED" -- the strongest claim the site makes -- and any
        # OFF-CHARTER value (a case variant like "died_withdrawn", or a
        # producer-internal label like
        # "candidate_unverified_needs_interpretation") passed through
        # verbatim with no check at all, where generate.py's renderer would
        # then ALSO fail open to "Enacted" on anything it didn't recognize.
        # Reject here, loudly, same as every other required field above --
        # a human must supply a real charter status, never a guess.
        status = raw.get("status")
        if status not in VALID_RULE_CHANGE_STATUSES:
            rejected.append(
                f"{path.name}: status {status!r} is missing or not one of the charter's 5 labels "
                f"({sorted(VALID_RULE_CHANGE_STATUSES)}) -- refusing to guess a legal-status claim"
            )
            continue

        events.append({
            "event_id": raw.get("event_id") or f"{slug}-regwatch-{path.stem}",
            "jurisdiction_slug": slug,
            "jurisdiction": raw.get("jurisdiction") or slug,
            "topic": raw.get("topic") or "CPA regulatory/statutory change",
            "citation": raw.get("citation"),
            "citation_url": citation_url,
            "secondary_url": _http(raw.get("secondary_url")),
            "verified_date": raw.get("verified_date"),
            # SRC-57b (AuditLab, 2026-10-16) / DiffLab's own policy answer the same day: this used to
            # hardcode "single_source" on the premise that the pipeline is single-source by
            # construction -- wrong for a record DiffLab genuinely re-sources from two independent
            # hosts (dual_source is only ever set upstream, in DiffLab's own reg_change_interpret.py,
            # when a real secondary_url is present -- never inferred, never from re-fetching the same
            # URL twice). Trust the producer's own field now; still never let a missing/invalid value
            # silently claim the STRONGEST sourcing (CONF-2's same fail-safe direction) -- defaults to
            # the weakest label, not the dict's own fallback below.
            "confidence": raw.get("confidence") if raw.get("confidence") in VALID_CONFIDENCE_VALUES else "single_source",
            "summary_public": summary_public,
            "kind": KIND_CHANGE,
            "effective_date": parsed.isoformat() if parsed else None,
            "status": status,
            "status_evidence": raw.get("status_evidence"),
            "status_source_url": _http(raw.get("status_source_url")) or citation_url,
            "upcoming": bool(parsed and parsed > today),
            # SRC-58 (AuditLab, 2026-10-16): this used to derive needs_reverification from "has the
            # effective date passed?" ALONE, discarding the producer's own needs_reverification/
            # verified_date entirely -- a one-way door where no amount of DiffLab re-verification
            # could ever clear the flag once the date passed, re-ingesting forever included. Now
            # honours an explicit producer claim, but only when it is paired with a verified_date that
            # actually parses (an unexplained "trust me, re-verified" with no date behind it falls back
            # to the same conservative default as before, never to the charter's weaker posture).
            # SRC-230: the age arm is ORed over BOTH branches -- LA/CO producer files carry an
            # explicit needs_reverification: false + verified_date, so an arm applied only when the
            # producer is silent would still never fire for them.
            "needs_reverification": (
                (
                    bool(raw.get("needs_reverification"))
                    if isinstance(raw.get("needs_reverification"), bool) and _parses_as_date(raw.get("verified_date"))
                    else bool(parsed and parsed <= today)
                )
                or _null_date_record_stale(parsed, raw.get("verified_date"), today)
            ),
            "source": "difflab_reg_change_engine",
        })
    return events, rejected


def withheld_queue(today: date) -> list[dict]:
    """Records we are NOT publishing, as a WORK QUEUE rather than a silent drop.

    Orchestrator refinement (2026-08-02): "a withheld item is a work queue, not
    a decision." Anything held back for want of a defensible charter status
    lands here with the reason, so it gets resolved instead of forgotten.
    """
    rules = json.loads(RULES.read_text(encoding="utf-8"))["records"]
    events, _, ambiguous = build(today)
    published = {e["jurisdiction_slug"] for e in events}
    out = []
    for r in rules:
        slug = SLUG_ALIASES.get(r.get("state_slug"), r.get("state_slug"))
        if slug in published:
            continue
        if r.get("rule_in_flux") is True:
            reason = "flagged in flux but no citation/primary-source URL"
        else:
            reason = ("no rule_changes_on and not flagged in flux -- no evidence of a change; "
                      "a charter status cannot be derived from structure alone")
        out.append({
            "jurisdiction_slug": slug,
            "jurisdiction": r.get("state") or slug,
            "status": "UNDETERMINED",
            "reason": reason,
            "has_citation_url": bool(_http(r.get("citation_url"))),
            "confidence": r.get("confidence"),
            "next_action": "needs an explicit status classification + justifying evidence before it can publish",
        })
    seen = {a["jurisdiction_slug"] for a in ambiguous}
    out = [o for o in out if o["jurisdiction_slug"] not in seen] + ambiguous
    return sorted(out, key=lambda x: x["jurisdiction_slug"])


# AuditLab REGEN-9 (2026-08-27, self-corrected same day): these 5 of the 11
# _meta keys can carry hand-authored prose worth protecting -- including
# `generated_from`, which is templated but NOT pure noise: its only dynamic
# part is one embedded count, so it only changes when that count actually
# does (5 distinct values across 25 days of history, not every run). This
# is exactly the field the original incident destroyed -- at 75e5bc747 it
# ended with a 2026-08-21 hand-written note on a 3-vs-4 monitoring-count
# discrepancy; 4950497b7 silently replaced it with the bare template. The
# other 6 keys (as_of, the five counts) are genuine noise -- they change on
# literally every run and must NOT be diffed, or the guard would cry wolf
# on every single invocation.
_META_HAND_EDITABLE_KEYS = ("purpose", "separable", "status_derivation", "reverification_rule", "generated_from")


# GUARD-70 (AuditLab 2026-11-29): the gate used to print drifted field NAMES
# only, so a -68% prose rewrite (SRC-315 Oklahoma) and a typo fix looked the
# same, and a +75 ch rewrite that dropped a rule number (SRC-315 Alabama 26ea)
# was invisible to any length check. These tokens are what the page's honesty
# rests on: dates, bill/rule citations, and pending-status caveats. Caveats
# are matched case-SENSITIVELY on purpose -- AuditLab's case-folded arm read
# "re-confirmed current" as a surviving "Confirm" caveat (a false pass).
_DROP_TOKEN_RES = (
    re.compile(r"\b(?:January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2}, \d{4}\b"),
    re.compile(r"\b\d{4}-\d{2}-\d{2}\b"),
    re.compile(r"\b\d+-[A-Z]+-\d+-\.\d+\b"),                       # Alabama 30-X-3-.04
    re.compile(r"\b(?:OAC|CMR|NAC|WAC|IAC|AAC|CCR|COMAR|DCMR|DCR) [\d:.\-]+\d\b"),
    re.compile(r"\b(?:Act|Law|Bill|HB|SB|AB|HF|SF|LB|Public Act|P\.A\.) ?\d[\d\-]*\b"),
    re.compile(r"\b(?:proposed|pending|not yet final|not yet|not final|not confirmed|Confirm|emergency|conditional|temporary|subject to|would)\b"),
)
_SHORT_FIELD_CHARS = 240   # at or under this, print both values whole (citation, effective_date ...)
_SHRINK_FLAG = 0.20        # a prose field losing more than this share gets its own ^ line


def _drop_tokens(old: str, new: str) -> list[str]:
    lost: list[str] = []
    for rx in _DROP_TOKEN_RES:
        for tok in dict.fromkeys(m.group(0) for m in rx.finditer(old)):
            if tok not in new and tok not in lost:
                lost.append(tok)
    return lost


def _describe_field_delta(old, new) -> list[str]:
    """Lines (already indented) telling an operator WHAT a field change does,
    not just that it happened. Strings get old/new in full when short, a
    length delta when long, a shrink flag past _SHRINK_FLAG, and the list of
    dates / citations / caveats present before and absent after."""
    if not (isinstance(old, str) and isinstance(new, str)):
        def _r(v):
            t = json.dumps(v, ensure_ascii=False)
            return t if len(t) <= 160 else t[:157] + "..."
        return [f"        {_r(old)} -> {_r(new)}"]
    out: list[str] = []
    if len(old) <= _SHORT_FIELD_CHARS and len(new) <= _SHORT_FIELD_CHARS:
        out.append(f"        - {old}")
        out.append(f"        + {new}")
    else:
        d = len(new) - len(old)
        pct = (d / len(old) * 100) if old else 0.0
        out.append(f"        len {len(old)} -> {len(new)} ({d:+d} ch, {pct:+.0f}%)")
        if old and -d / len(old) > _SHRINK_FLAG:
            out.append(f"      ^ SHRINKS {-pct:.0f}% -- read the new text before accepting")
    # A bare ISO date (verified_date, effective_date) is already shown whole
    # above; listing the old date as "dropped" would fire on every re-verify.
    lost = [] if re.fullmatch(r"\d{4}-\d{2}-\d{2}", old) else _drop_tokens(old, new)
    if lost:
        out.append(f"      ^ DROPS {len(lost)} date/citation/caveat token(s): " + " | ".join(lost))
    # GUARD-71 (AuditLab 2026-11-29): SRC-317 Missouri GREW +95 ch while its
    # rewrite deleted a statutory eligibility clause ("whose principal place of
    # business, domicile, or residency is not in Missouri ... in good standing").
    # No length test or token whitelist can see that, so for long fields print
    # the old text that is going away, whatever the sign of the length change.
    if len(old) > _SHORT_FIELD_CHARS or len(new) > _SHORT_FIELD_CHARS:
        removed = _removed_runs(old, new)
        if removed:
            out.append(f"      ^ REMOVES {len(removed)} run(s) of the old text -- read each before accepting:")
            for run in removed[:_REMOVED_RUNS_MAX]:
                out.append(f"          - {run if len(run) <= 200 else run[:197] + '...'}")
            if len(removed) > _REMOVED_RUNS_MAX:
                out.append(f"          (+{len(removed) - _REMOVED_RUNS_MAX} more)")
    return out


_REMOVED_RUNS_MAX = 8


def _removed_runs(old: str, new: str) -> list[str]:
    """Word runs present in old and replaced/deleted in new (difflib on words).
    Vocabulary-free on purpose: GUARD-71's point is that the token whitelist
    cannot know which words are load-bearing."""
    import difflib
    a, b = old.split(), new.split()
    runs = []
    for tag, i1, i2, _j1, _j2 in difflib.SequenceMatcher(None, a, b, autojunk=False).get_opcodes():
        if tag in ("replace", "delete"):
            runs.append(" ".join(a[i1:i2]))
    return runs


def _report_pending_clobber(new_events: list[dict], new_meta: dict) -> set[str]:
    """AuditLab REGEN-2 addendum (2026-08-27): this generator is write-only
    -- it never reads its own prior output, so any hand-correction made
    directly in data/reg_change_events.json (rather than upstream in
    mobility_rules.json or a DiffLab event file) survives only until the
    next run. That's exactly how 4950497b7 silently reverted a 10-day-old
    fix to a reported Massachusetts/Indiana defect (e09525b84) -- nobody
    saw it happen until the live site was already wrong.

    Making the generator itself read-modify-write would fix this, but
    AuditLab's point is sharper: the check that would have caught it is
    much cheaper than that redesign. Diff the freshly-built event set
    against whatever's already on disk, BEFORE overwriting it, and print
    anything that would be silently removed, added, or field-changed. A
    clean diff means no hand-edit is sitting in the blast radius; a dirty
    one is the loud warning that was missing on 2026-08-26.

    Also diffs the hand-editable _meta prose keys (REGEN-9) -- the first
    version of this guard only compared events and reported "clean" while
    about to destroy a hand-edited _meta field, which is worse than no
    check at all.

    SRC-312 (AuditLab 2026-11-28): this used to print and return None, so a
    dirty diff could not stop the write -- the 2026-11-28 dry run would have
    reverted 10 shipped records (SRC-181's Virginia caveat among them) and
    rolled 5 verified_dates backward with exit 0. It now returns the set of
    drifted keys (event ids, plus "_meta.<key>"), and main() refuses to write
    unless every one is named in --accept-clobber. A verified_date moving
    BACKWARD is called out on its own line: that is never a re-verification."""
    if not OUT.is_file():
        return set()
    try:
        old_doc = json.loads(OUT.read_text(encoding="utf-8"))
        old_events = {e["event_id"]: e for e in old_doc.get("events", [])}
        old_meta = old_doc.get("_meta", {})
    except (OSError, json.JSONDecodeError, KeyError):
        print("  pending-clobber check FAILED -- existing data/reg_change_events.json unreadable; "
              "refusing to overwrite what cannot be diffed")
        return {"<unreadable>"}
    new_by_id = {e["event_id"]: e for e in new_events}
    removed = sorted(set(old_events) - set(new_by_id))
    added = sorted(set(new_by_id) - set(old_events))
    changed = []
    for event_id in sorted(set(old_events) & set(new_by_id)):
        old_e, new_e = old_events[event_id], new_by_id[event_id]
        drifted_fields = sorted(k for k in (set(old_e) | set(new_e)) if old_e.get(k) != new_e.get(k))
        if drifted_fields:
            changed.append((event_id, drifted_fields))
    meta_changed = sorted(
        k for k in _META_HAND_EDITABLE_KEYS if old_meta.get(k) != new_meta.get(k)
    )
    if not removed and not added and not changed and not meta_changed:
        print("  pending-clobber check: clean -- this run matches what's already on disk, no hand-edit at risk.")
        return set()
    print("  pending-clobber check: this run WOULD CHANGE the committed file --")
    if removed:
        print(f"    would REMOVE {len(removed)} event(s): {', '.join(removed)}")
    if added:
        print(f"    would ADD {len(added)} event(s): {', '.join(added)}")
    for event_id, fields in changed:
        print(f"    would change {event_id}: {', '.join(fields)}")
        for field in fields:
            print(f"      {field}:")
            for line in _describe_field_delta(old_events[event_id].get(field), new_by_id[event_id].get(field)):
                print(line)
        old_vd = old_events[event_id].get("verified_date")
        new_vd = new_by_id[event_id].get("verified_date")
        if old_vd and new_vd and str(new_vd) < str(old_vd):
            print(f"      ^ verified_date would roll BACKWARD {old_vd} -> {new_vd}")
        elif old_vd and not new_vd:
            print(f"      ^ verified_date would be DROPPED (was {old_vd})")
    for key in meta_changed:
        print(f"    would change _meta.{key}")
        for line in _describe_field_delta(old_meta.get(key), new_meta.get(key)):
            print(line)
    print("  If any of the above is a hand-correction made directly in data/reg_change_events.json "
          "(not upstream in mobility_rules.json or a DiffLab event file), it will be lost -- move the "
          "fix upstream before re-running, or confirm the change is intentional.")
    return set(removed) | set(added) | {e for e, _ in changed} | {f"_meta.{k}" for k in meta_changed}


def _parse_id_flag(argv: list[str], flag: str) -> set[str]:
    ids: set[str] = set()
    for arg in argv:
        if arg.startswith(flag + "="):
            ids |= {x.strip() for x in arg.split("=", 1)[1].split(",") if x.strip()}
        elif arg == flag:
            raise SystemExit(f"{flag} needs =<event_id>[,<event_id>...]")
    return ids


def _parse_accept_clobber(argv: list[str]) -> set[str]:
    """--accept-clobber=<id>[,<id>...] (repeatable). No wildcard on purpose:
    each drifted record has to be looked at and named to be overwritten."""
    accepted: set[str] = set()
    for arg in argv:
        if arg.startswith("--accept-clobber="):
            accepted |= {x.strip() for x in arg.split("=", 1)[1].split(",") if x.strip()}
        elif arg == "--accept-clobber":
            raise SystemExit("--accept-clobber needs =<event_id>[,<event_id>...]; there is no accept-all")
    return accepted


def _selftest_rc17_no_conflict_without_authored_field() -> None:
    """AuditLab RC-17's requested regression test: a dateless flux record
    with no `source_conflict` field must not render the "sources disagree"
    sentence. Runs `build()` against a small synthetic ruleset (not the
    real data files) so this is a real exercise of the classifier, not a
    restatement of its own condition. Runs unconditionally at the top of
    main() -- not an opt-in flag -- so the next dateless record can't
    silently reintroduce this the way PR/USVI did.
    """
    import tempfile

    synthetic_records = [
        {
            # No rule_changes_on / last_changed_on, no source_conflict --
            # the exact PR/USVI shape before this fix.
            "state_slug": "test-no-conflict-field",
            "state": "Test No Conflict Field",
            "citation": "Test Code § 1",
            "citation_url": "https://example.test/1",
            "rule_in_flux": True,
        },
        {
            "state_slug": "test-conflict-false",
            "state": "Test Conflict False",
            "citation": "Test Code § 2",
            "citation_url": "https://example.test/2",
            "rule_in_flux": True,
            "source_conflict": False,
        },
        {
            # The one shape that SHOULD still publish as a conflict.
            "state_slug": "test-conflict-true",
            "state": "Test Conflict True",
            "citation": "Test Code § 3",
            "citation_url": "https://example.test/3",
            "rule_in_flux": True,
            "source_conflict": True,
        },
        # AuditLab RC-22 (2026-09-23): mutation-tested this selftest and
        # found two survivors. (1) `_public_summary()` regressed to emit
        # the conflict sentence unconditionally still passed, because
        # nothing in the synthetic set published as kind=rule_change --
        # the exact defect RC-17 fixed (wrong sentence on a non-conflict
        # record) was never exercised on the one code path that actually
        # writes it. This record closes that: a real, dated, non-conflict
        # rule_change.
        {
            "state_slug": "test-dated-change",
            "state": "Test Dated Change",
            "citation": "Test Code § 4",
            "citation_url": "https://example.test/4",
            "rule_in_flux": True,
            "rule_changes_on": (date.today() + timedelta(days=30)).isoformat(),
            "status": "ENACTED",
            "confidence": "single_source",
        },
        # (2) Mutating `is True` to `bool(...)` also passed -- the shipped
        # code is correct, but nothing caught a future loosening or a
        # hand-authoring slip like this truthy-but-not-True string.
        {
            "state_slug": "test-conflict-truthy-not-true",
            "state": "Test Conflict Truthy Not True",
            "citation": "Test Code § 5",
            "citation_url": "https://example.test/5",
            "rule_in_flux": True,
            "source_conflict": "false",
        },
    ]
    synthetic_deadlines = [{"state_slug": r["state_slug"]} for r in synthetic_records]

    with tempfile.TemporaryDirectory() as tmp:
        tmp_path = pathlib.Path(tmp)
        rules_path = tmp_path / "mobility_rules.json"
        deadlines_path = tmp_path / "cpa_deadlines.json"
        rules_path.write_text(json.dumps({"records": synthetic_records}), encoding="utf-8")
        deadlines_path.write_text(json.dumps({"records": synthetic_deadlines}), encoding="utf-8")

        global RULES, DEADLINES
        real_rules, real_deadlines = RULES, DEADLINES
        RULES, DEADLINES = rules_path, deadlines_path
        try:
            events, _rejected, withheld = build(date.today())
        finally:
            RULES, DEADLINES = real_rules, real_deadlines

    by_slug = {e["jurisdiction_slug"]: e for e in events}
    withheld_slugs = {w["jurisdiction_slug"] for w in withheld}

    assert "test-no-conflict-field" not in by_slug, (
        "RC-17 REGRESSION: a dateless record with no source_conflict field published as an event"
    )
    assert "test-no-conflict-field" in withheld_slugs, (
        "RC-17 REGRESSION: a dateless, non-conflict record should be withheld, not silently dropped"
    )
    assert "test-conflict-false" not in by_slug, (
        "RC-17 REGRESSION: source_conflict=false must not publish as a conflict"
    )
    assert by_slug.get("test-conflict-true", {}).get("kind") == KIND_CONFLICT, (
        "an explicit source_conflict=true record must still classify as a conflict"
    )
    assert "don't agree" not in json.dumps(withheld), (
        "the conflict sentence must never appear anywhere in the withheld-queue output"
    )

    # RC-22 (1): the dated rule_change must publish, and its summary_public
    # must never carry the conflict sentence -- this is _public_summary()
    # itself, not the classifier, and it has TWO prior silent
    # reintroductions on record (REGEN-4's `basis` branch, and the
    # 2026-08-28 "withhold a determination" phrasing) -- the worst
    # track-record function in this file, and until now the one function
    # in the conflict-classification path with no test coverage at all.
    dated = by_slug.get("test-dated-change")
    assert dated is not None and dated.get("kind") == KIND_CHANGE, (
        "RC-22 REGRESSION: a dated, non-conflict record must publish as a rule_change"
    )
    assert "don't agree" not in dated.get("summary_public", ""), (
        "RC-22 REGRESSION: _public_summary() emitted the conflict sentence on a dated rule_change "
        "-- this is RC-17's exact defect, reachable through _public_summary() rather than the "
        "classifier"
    )

    # RC-22 (2): a truthy-but-not-True source_conflict (e.g. a hand-authored
    # "false" string in mobility_rules.json) must not publish as a
    # conflict. Guards the `is True` identity check specifically, not just
    # its current correct behavior.
    assert "test-conflict-truthy-not-true" not in by_slug, (
        "RC-22 REGRESSION: source_conflict must be checked with `is True`, not truthiness -- a "
        "truthy non-True value (e.g. a hand-authored string) published as a conflict"
    )


def _selftest_src57b_src58_confidence_and_reverification_from_producer() -> None:
    """SRC-57b/SRC-58 (AuditLab, 2026-10-16): load_difflab_events() used to hardcode confidence to
    single_source and derive needs_reverification from the effective date ALONE, discarding both of
    the producer's own claims. Runs load_difflab_events() against synthetic event files (not the real
    DiffLab directory) so this is a real exercise of the function, not a restatement of its own
    condition. Runs unconditionally at the top of main(), same posture as RC-17's own selftest above.
    """
    import tempfile

    def _write(dirpath: pathlib.Path, name: str, record: dict) -> None:
        (dirpath / name).write_text(json.dumps(record), encoding="utf-8")

    base = {
        "jurisdiction_slug": "test-src58",
        "citation": "Test Code SS 1",
        "citation_url": "https://example.test/primary",
        "status": "ENACTED",
        "summary_public": "A test change.",
        "effective_date": "2020-01-01",  # always in the past, every scenario below
    }
    today = date(2026, 10, 16)

    with tempfile.TemporaryDirectory() as tmp:
        tmp_path = pathlib.Path(tmp)
        # 1. A genuine dual_source claim must survive ingestion (SRC-57b: it used to be clobbered to
        #    single_source unconditionally).
        _write(tmp_path, "event_dual.json", {**base, "jurisdiction_slug": "test-dual", "confidence": "dual_source", "secondary_url": "https://example.test/secondary"})
        # 2. A garbage/missing confidence must default to the WEAKEST label, never silently upgrade
        #    (CONF-2's fail-safe direction, still honoured).
        _write(tmp_path, "event_garbage_conf.json", {**base, "jurisdiction_slug": "test-garbage-conf", "confidence": "extremely_confident"})
        # 3. A past-dated record the producer asserts is re-verified, WITH a real verified_date, must
        #    clear needs_reverification (SRC-58's exact bug: this used to be a one-way door).
        _write(tmp_path, "event_reverified.json", {**base, "jurisdiction_slug": "test-reverified", "confidence": "single_source", "needs_reverification": False, "verified_date": "2026-10-16"})
        # 4. The same False claim with NO verified_date behind it must NOT be trusted -- falls back to
        #    the conservative date-comparison default (still needs_reverification=True, past-dated).
        _write(tmp_path, "event_unevidenced.json", {**base, "jurisdiction_slug": "test-unevidenced", "confidence": "single_source", "needs_reverification": False})

        global DIFFLAB_EVENTS_DIR, DEADLINES
        real_dir = DIFFLAB_EVENTS_DIR
        real_deadlines = DEADLINES
        deadlines_path = tmp_path / "cpa_deadlines.json"
        deadlines_path.write_text(json.dumps({"records": [
            {"state_slug": s} for s in ("test-dual", "test-garbage-conf", "test-reverified", "test-unevidenced")
        ]}), encoding="utf-8")
        DIFFLAB_EVENTS_DIR, DEADLINES = tmp_path, deadlines_path
        try:
            events, rejected = load_difflab_events(today)
        finally:
            DIFFLAB_EVENTS_DIR, DEADLINES = real_dir, real_deadlines

    by_slug = {e["jurisdiction_slug"]: e for e in events}
    assert not rejected, f"synthetic fixtures should all ingest cleanly: {rejected}"
    assert by_slug["test-dual"]["confidence"] == "dual_source", (
        "SRC-57b REGRESSION: a genuine dual_source claim with a real secondary_url was downgraded to single_source"
    )
    assert by_slug["test-garbage-conf"]["confidence"] == "single_source", (
        "CONF-2 REGRESSION: an invalid confidence value must default to the weakest label, not pass through or upgrade"
    )
    assert by_slug["test-reverified"]["needs_reverification"] is False, (
        "SRC-58 REGRESSION: a producer's needs_reverification=False, backed by a real verified_date, must be honoured"
    )
    assert by_slug["test-unevidenced"]["needs_reverification"] is True, (
        "SRC-58 REGRESSION: needs_reverification=False with no verified_date behind it must NOT be trusted -- "
        "falls back to the conservative past-effective-date default"
    )


def _selftest_guard70_field_delta() -> None:
    """GUARD-70: the three shapes AuditLab caught on 2026-11-29 must each be
    visible in the gate's output. Mutation-checked: emptying _DROP_TOKEN_RES
    or the short-field branch makes this raise."""
    # SRC-315 Alabama 26ea: text GROWS yet loses the rule number and date.
    al = _describe_field_delta(
        "Under rule 30-X-3-.04, published August 31, 2026, a firm whose principal place of business is not in Alabama" + " x" * 120,
        "A firm may practise with no Alabama certificate, notice, fee, or firm registration required" + " y" * 140)
    assert any("DROPS" in l and "30-X-3-.04" in l and "August 31, 2026" in l for l in al), al
    # SRC-315 Oklahoma: -68% shrink and a lost pending caveat.
    ok = _describe_field_delta("Its 2027 permanent rules are proposed, not yet final. " * 30,
                               "The Board implemented this via emergency rules (re-confirmed current). " * 7)
    assert any("SHRINKS" in l for l in ok) and any("DROPS" in l and "proposed" in l for l in ok), ok
    # Case-folding must not rescue a caveat: "re-confirmed" is not "Confirm".
    cf = _describe_field_delta("Confirm rule status with the Board.", "Status re-confirmed current.")
    assert any("DROPS" in l and "Confirm" in l for l in cf), cf
    # SRC-316: a short field (citation) prints both values whole.
    cit = _describe_field_delta("implementing rules proposed for OAC 10:15-3-2",
                                "implementing emergency rules OAC 10:15-3-2")
    assert "        - implementing rules proposed for OAC 10:15-3-2" in cit, cit
    assert "        + implementing emergency rules OAC 10:15-3-2" in cit, cit
    assert any("DROPS" in l and "proposed" in l for l in cit), cit
    # Forward verified_date move: plain old -> new, no false DROP of the new date.
    vd = _describe_field_delta("2026-11-18", "2026-11-29")
    assert vd[0].endswith("- 2026-11-18") and vd[1].endswith("+ 2026-11-29"), vd
    assert len(vd) == 2, vd
    # A no-loss rewrite must not raise a DROPS line (negative control).
    assert not any("DROPS" in l for l in _describe_field_delta("Effective August 1, 2026.", "Took effect August 1, 2026.")), "neg ctrl"
    # GUARD-71 / SRC-317 Missouri: field GROWS, loses an eligibility clause no
    # token regex knows. The removed words must be printed.
    pad = " The board may by rule set further conditions on practice." * 6
    mo = _describe_field_delta(
        "An individual whose principal place of business, domicile, or residency is not in Missouri and who "
        "holds a valid, unrestricted CPA license in good standing from any state may practice." + pad,
        "An individual with a valid, unrestricted CPA license from any state may practice." + pad
        + " Individuals and firms consent to Missouri board jurisdiction and to administrative notice.")
    assert not any("SHRINKS" in l or "DROPS" in l for l in mo), mo   # the GUARD-71 blind spot, still blind
    assert any("REMOVES" in l for l in mo), mo
    assert any("domicile, or residency is not in Missouri" in l for l in mo), mo
    assert any("good standing" in l for l in mo), mo
    # Pure append must not print REMOVES (negative control).
    assert not any("REMOVES" in l for l in _describe_field_delta(pad, pad + " Added sentence.")), "append neg ctrl"


def main() -> int:
    _selftest_rc17_no_conflict_without_authored_field()
    _selftest_guard70_field_delta()
    _selftest_src57b_src58_confidence_and_reverification_from_producer()
    today = date.today()
    mobility_events, rejected, _ = build(today)
    difflab_events, difflab_rejected = load_difflab_events(today)
    rejected = rejected + difflab_rejected

    # No id collisions by construction (-mobility- vs -regwatch- namespacing,
    # per DiffLab's schema agreement) -- still de-duped defensively so a
    # producer bug on either side can't double-publish the same event_id.
    events = mobility_events + difflab_events
    seen_ids: set[str] = set()
    deduped = []
    for e in events:
        if e["event_id"] in RETIRED_EVENT_IDS:
            rejected.append(f"{e['event_id']}: retired (see RETIRED_EVENT_IDS), dropped")
            continue
        if e["event_id"] in seen_ids:
            rejected.append(f"{e['event_id']}: duplicate event_id, second occurrence dropped")
            continue
        seen_ids.add(e["event_id"])
        deduped.append(e)
    events = deduped
    events.sort(key=lambda e: (e.get("effective_date") or "9999-99-99", e["jurisdiction_slug"]))

    changes = [e for e in events if e["kind"] == KIND_CHANGE]
    upcoming = [e for e in changes if e.get("upcoming")]
    recent = [e for e in changes if not e.get("upcoming")]
    conflicts = [e for e in events if e["kind"] == KIND_CONFLICT]
    difflab_live = [e for e in changes if e.get("source") == "difflab_reg_change_engine"]

    meta = {
        "purpose": "Publishable rule-change events for the public changes feed.",
        "generated_from": "worker/src/mobility_rules.json (batch research) + "
                          "automated day-to-day source monitoring "
                          f"({len(difflab_live)} currently promoted).",
        "separable": "Deliberately independent of the mobility determination engine (AuditLab "
                     "MON-2, 2026-08-06: the engine shipped to production 2026-07-30 -- "
                     "/firm/mobility/check, /firm/mobility/check-batch, /firm/mobility/coverage, "
                     "and the /firm-mobility/ Practice Privilege Check UI are all live; this note "
                     "previously said HELD, which stopped being true and would have misled a "
                     "future maintainer about what's deployed). This feed publishes change facts "
                     "+ citations only and stays architecturally independent of that engine "
                     "either way -- a change fact does not require or imply a mobility "
                     "determination for the same state.",
        "status_derivation": "Structured fields ONLY (rule_changes_on presence + direction, or "
                             "the monitoring pipeline's own classified status). Status is NOT inferred from "
                             "prose: 27 of 55 mobility records match enacted/proposed/rule "
                             "signals simultaneously, so a regex label would be a guess. Records "
                             "whose status cannot be established from structure are not emitted.",
        "reverification_rule": "needs_reverification=true means the effective date has passed "
                               "and we have NOT re-checked. The page must say 'effective [date]; "
                               "we re-verify on/after that date' -- never 'is now in effect'. "
                               "For a record with no effective date (proposed, pending, source "
                               "conflict) it means verified_date is more than 30 days old (SRC-230).",
        "as_of": today.isoformat(),
        # Plain numeric fields so the page renders honest counts without
        # string-parsing `generated_from` or hardcoding a figure that
        # drifts from the data the next time this script runs.
        "changes_published": len(changes),
        "changes_upcoming": len(upcoming),
        "changes_recent": len(recent),
        "source_conflicts_published": len(conflicts),
        "live_monitoring_count": len(difflab_live),
    }

    # SRC-317 (2026-11-29): --hold=<id> keeps the committed copy of one event
    # verbatim so the rest of a producer batch can sync while that record's
    # upstream fix is pending. A held id absent from the committed file is an
    # error, not a silent no-op.
    held_ids = _parse_id_flag(sys.argv[1:], "--hold")
    if held_ids:
        committed = {e["event_id"]: e for e in json.loads(OUT.read_text(encoding="utf-8")).get("events", [])}
        missing = sorted(held_ids - set(committed))
        if missing:
            raise SystemExit(f"--hold names id(s) not in the committed file: {', '.join(missing)}")
        events = [committed[e["event_id"]] if e["event_id"] in held_ids else e for e in events]
        for h in sorted(held_ids - {e["event_id"] for e in events}):
            events.append(committed[h])
        events.sort(key=lambda e: (e.get("effective_date") or "9999-99-99", e["jurisdiction_slug"]))
        print(f"  HELD at committed copy (producer version ignored): {', '.join(sorted(held_ids))}")

    drifted = _report_pending_clobber(events, meta)
    unaccepted = sorted(drifted - _parse_accept_clobber(sys.argv[1:]))
    if unaccepted:
        print(f"\nREFUSING TO WRITE (SRC-312): {len(unaccepted)} drifted key(s) not accepted: "
              f"{', '.join(unaccepted)}", file=sys.stderr)
        print("  Move the hand-correction upstream (producer event_*.json / mobility_rules.json), or re-run "
              "with --accept-clobber=<id>[,<id>...] naming each one you have checked.", file=sys.stderr)
        return 2

    OUT.write_text(json.dumps({
        "_meta": meta,
        "events": events,
    }, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    held = withheld_queue(today)
    QUEUE.write_text(json.dumps({
        "_meta": {
            "purpose": "Jurisdictions NOT published to the changes feed, and why. A WORK QUEUE.",
            "policy": "Orchestrator 2026-08-02: withhold rather than guess a charter status; 40 "
                      "well-labelled items beat 55 with some mislabelled. Tracked here so held-back "
                      "items get resolved rather than silently forgotten.",
            "as_of": today.isoformat(),
        },
        "withheld": held,
    }, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    print(f"wrote {OUT.relative_to(ROOT)}")
    print(f"wrote {QUEUE.relative_to(ROOT)}  ({len(held)} withheld, tracked not dropped)")
    print(f"  rule changes   : {len(changes)}  ({len(upcoming)} upcoming, {len(recent)} past-dated, "
          f"{len(difflab_live)} from DiffLab live monitoring)")
    print(f"  source conflicts: {len(conflicts)}  (rendered separately -- NOT rule changes)")
    print(f"  past-dated needing re-verification before we may claim they took effect: "
          f"{sum(1 for e in changes if e['needs_reverification'])}")
    if rejected:
        print(f"\n  REJECTED {len(rejected)} (visible, not silent):")
        for r in rejected:
            print(f"    - {r}")
    if not events:
        print("\n  no events -- nothing to publish", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
