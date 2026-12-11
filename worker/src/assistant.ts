/**
 * Read-only lookup functions backing /api/assistant/* -- built for
 * orchestrator's DeadlineRadar chat assistant (droplet-side service) to call
 * live instead of keeping a second copy of this data (2026-08-27, see
 * AssetLab/inbox/orchestrator_20260827_1720_data_access_design.md for the
 * request). Every function here returns ONLY an explicit allowlist of
 * customer-safe fields, never a raw record spread -- the LEAK-2 lesson from
 * the same night: `verification_history` (every dataset) and
 * `computation.note` (cpa_deadlines.json specifically) are internal
 * maintainer audit trail, never customer copy, and a raw spread would ship
 * them the moment a new internal field is added without anyone touching
 * this file. `data_gap_note` is safe here (matches its established
 * convention across generate.py's own renderers for these same 4 datasets)
 * -- NOT true of mobility_rules.json's own data_gap_note, which is the
 * opposite convention (internal there); mobility/rule-changes below use
 * mobility.ts's own MobilityResult and reg_change_events.json's already-
 * public-by-design fields instead, not a data_gap_note read.
 *
 * Pure functions only -- no D1, no rate limiting, no HTTP. index.ts's route
 * handlers own the HTTP concerns (query parsing, jsonResponse, rate limit
 * buckets) and call into these, same separation this file's siblings
 * (mobility.ts holds evaluateMobility, index.ts holds the route wrapping
 * it) already use.
 */
import cpaData from "./cpa_deadlines.json";
import cpeHoursData from "./cpe_hours.json";
import reinstatementData from "./reinstatement.json";
import renewalFeesData from "./renewal_fees.json";
import regChangeEventsData from "./reg_change_events.json";
import { stateNameForSlug, resolvedNextDeadlineComputed, type CpaRecord } from "./deadline";
import type { MobilityResult } from "./mobility";
import { safeHttpUrl, GOOD_STANDING_NOT_MET_SUMMARY, GOOD_STANDING_NOT_MET_REQUIREMENT } from "./mobility";

// SRC-120 (AuditLab, 2026-10-29): a record whose citation spans two chapters
// (Hawaii: fees in HAR 16-53, CPE in HAR 16-71) carries citation_links, one
// labeled link per chapter -- the page renders them (SRC-119), and the API has
// to as well, or a consumer verifying the CPE claim lands in the fee chapter.
// Each entry passes the same safeHttpUrl gate as citation_url; null when absent.
// SRC-121 (AuditLab, 2026-10-29): _source_cite_html in generate.py is generic
// across datasets, so every assistant shape that carries citation_url carries
// citation_links too -- otherwise a deadline/CPE/fee/rule-change record that
// gains a second chapter repeats SRC-120 one surface over.
function assistantCitationLinks(raw: unknown): { url: string; label: string }[] | null {
  if (!Array.isArray(raw)) return null;
  const links: { url: string; label: string }[] = [];
  for (const c of raw) {
    if (!c || typeof c !== "object") continue;
    const entry = c as Record<string, unknown>;
    const url = safeHttpUrl(typeof entry.url === "string" ? entry.url : null);
    const label = typeof entry.label === "string" ? entry.label.trim() : "";
    if (url && label) links.push({ url, label });
  }
  return links.length ? links : null;
}

// SRC-201 (AuditLab, 2026-11-08): a record whose citation covers only part of its
// claim looks identical to a fully cited one if the API serves just the cite. The
// page says so in a sentence (generate.py trust_line, status "partial"), so the API
// serves that sentence. Same test as _record_citation_status: an operational record
// is not "partial", and an absent flag means fully cited.
export const PARTIAL_CITATION_NOTE =
  "Sourced from the state board's own page. The citation covers part of this claim but not all of it, " +
  "so we could not independently confirm the rest against codified statute or administrative rule text.";

function assistantCitationScopeNote(citation: unknown, citationClass: unknown, coversFullClaim: unknown): string | null {
  if (citationClass === "operational_record" || !citation) return null;
  return coversFullClaim !== undefined && !coversFullClaim ? PARTIAL_CITATION_NOTE : null;
}

interface AssistantDeadlineResult {
  state: string;
  state_slug: string;
  license_type: string;
  license_type_label: string;
  cycle_description: string;
  next_deadline_computed: string | null;
  grace_period_note: string | null;
  data_gap_note: string | null;
  // SRC-239: the firm rule shown on an individual-only state page.
  firm_scope_note: string | null;
  // The board's own firm page for that note (http(s) only), or null.
  firm_scope_url: string | null;
  citation_scope_note: string | null;
  citation: string | null;
  citation_url: string | null;
  citation_links: { url: string; label: string }[] | null;
  last_verified: string;
}

export function lookupAssistantDeadlines(
  stateSlug: string,
  licenseType?: string,
  asOf: Date = new Date()
): AssistantDeadlineResult[] {
  const records = (cpaData.records as unknown[]).filter(
    (r): r is Record<string, unknown> => typeof r === "object" && r !== null
  );
  return records
    .filter((r) => r.state_slug === stateSlug && (!licenseType || r.license_type === licenseType))
    .map((r) => ({
      state: String(r.state ?? ""),
      state_slug: String(r.state_slug ?? ""),
      license_type: String(r.license_type ?? ""),
      license_type_label: String(r.license_type_label ?? ""),
      cycle_description: String(r.cycle_description ?? ""),
      // Must go through resolvedNextDeadlineComputed(), not a raw read --
      // AuditLab DATE-7 (2026-09-09): a raw read here served an elapsed
      // date past the DATE-2/DATE-3 roll-forward that every other surface
      // already applies. See deadline.ts's own docstring on that function.
      next_deadline_computed: resolvedNextDeadlineComputed(r as unknown as CpaRecord, asOf),
      grace_period_note: typeof r.grace_period_note === "string" && r.grace_period_note ? r.grace_period_note : null,
      data_gap_note: typeof r.data_gap_note === "string" && r.data_gap_note ? r.data_gap_note : null,
      firm_scope_note: typeof r.firm_scope_note === "string" && r.firm_scope_note ? r.firm_scope_note : null,
      firm_scope_url: safeHttpUrl(typeof r.firm_scope_url === "string" ? r.firm_scope_url : null),
      citation_scope_note: assistantCitationScopeNote(r.citation, r.citation_class, r.citation_covers_full_claim),
      citation: typeof r.citation === "string" ? r.citation : null,
      citation_url: safeHttpUrl(typeof r.citation_url === "string" ? r.citation_url : null),
      citation_links: assistantCitationLinks(r.citation_links),
      last_verified: String(r.last_verified ?? ""),
    }));
}

interface AssistantCpeResult {
  state: string;
  state_slug: string;
  total_hours: number | null;
  period_years: number | null;
  annual_minimum_hours: number | null;
  annual_minimum_scope_note: string | null;
  ethics_hours: number | null;
  ethics_period_years: number | null;
  // Both are shown beside these hours on the state page (SRC-200).
  ethics_hours_note: string | null;
  hours_basis_note: string | null;
  notes: string | null;
  // Who the duty applies to / carve-outs (AuditLab SRC-87); null when the
  // record states no condition.
  applicability_note: string | null;
  data_gap_note: string | null;
  citation: string | null;
  citation_url: string | null;
  citation_links: { url: string; label: string }[] | null;
  verified_date: string;
}

export function lookupAssistantCpe(stateSlug: string): AssistantCpeResult | null {
  const records = cpeHoursData.records as Record<string, unknown>[];
  const r = records.find((rec) => rec.state_slug === stateSlug);
  if (!r) return null;
  return {
    state: String(r.state ?? ""),
    state_slug: String(r.state_slug ?? ""),
    total_hours: typeof r.total_hours === "number" ? r.total_hours : null,
    period_years: typeof r.period_years === "number" ? r.period_years : null,
    annual_minimum_hours: typeof r.annual_minimum_hours === "number" ? r.annual_minimum_hours : null,
    annual_minimum_scope_note:
      typeof r.annual_minimum_scope_note === "string" && r.annual_minimum_scope_note ? r.annual_minimum_scope_note : null,
    ethics_hours: typeof r.ethics_hours === "number" ? r.ethics_hours : null,
    ethics_period_years: typeof r.ethics_period_years === "number" ? r.ethics_period_years : null,
    ethics_hours_note: typeof r.ethics_hours_note === "string" && r.ethics_hours_note ? r.ethics_hours_note : null,
    hours_basis_note: typeof r.hours_basis_note === "string" && r.hours_basis_note ? r.hours_basis_note : null,
    notes: typeof r.notes === "string" && r.notes ? r.notes : null,
    applicability_note:
      typeof r.applicability_note === "string" && r.applicability_note.trim() ? r.applicability_note.trim() : null,
    data_gap_note: typeof r.data_gap_note === "string" && r.data_gap_note ? r.data_gap_note : null,
    citation: typeof r.citation === "string" ? r.citation : null,
    citation_url: safeHttpUrl(typeof r.citation_url === "string" ? r.citation_url : null),
    citation_links: assistantCitationLinks(r.citation_links),
    verified_date: String(r.verified_date ?? ""),
  };
}

interface AssistantReinstatementResult {
  state: string;
  state_slug: string;
  reinstatement_fee_usd: number | null;
  reinstatement_fee_notes: string | null;
  penalty_cpe_hours: number | null;
  // SRC-196: what penalty_cpe_hours MEANS -- "total" (the whole catch-up),
  // "minimum" (a floor; notes state more on some paths), "per_year"
  // (a rate per year lapsed) or "increment" (on top of normal CPE).
  // Same flag the static page's headline renders from.
  penalty_cpe_basis: "total" | "minimum" | "per_year" | "increment" | null;
  penalty_cpe_notes: string | null;
  penalty_ethics_hours: number | null;
  // What the ethics number counts, and any caveat on it. Read it with
  // penalty_ethics_hours: on some records the number alone misstates the rule (SRC-200).
  penalty_ethics_label: string | null;
  lapse_trigger: string | null;
  data_gap_note: string | null;
  citation_scope_note: string | null;
  citation: string | null;
  citation_url: string | null;
  citation_links: { url: string; label: string }[] | null;
  // SRC-320: which copy of the rule text the last check actually read, when it
  // was not the official text. The static page shows it in the Source-of-record block.
  source_note: string | null;
  last_verified: string;
}

export function lookupAssistantReinstatement(stateSlug: string): AssistantReinstatementResult | null {
  const records = reinstatementData.records as Record<string, unknown>[];
  const r = records.find((rec) => rec.state_slug === stateSlug);
  if (!r) return null;
  return {
    state: String(r.state ?? ""),
    state_slug: String(r.state_slug ?? ""),
    reinstatement_fee_usd: typeof r.reinstatement_fee_usd === "number" ? r.reinstatement_fee_usd : null,
    reinstatement_fee_notes: typeof r.reinstatement_fee_notes === "string" && r.reinstatement_fee_notes ? r.reinstatement_fee_notes : null,
    penalty_cpe_hours: typeof r.penalty_cpe_hours === "number" ? r.penalty_cpe_hours : null,
    penalty_cpe_basis: typeof r.penalty_cpe_hours !== "number"
      ? null
      : r.penalty_cpe_basis === "minimum" || r.penalty_cpe_basis === "per_year" || r.penalty_cpe_basis === "increment"
        ? r.penalty_cpe_basis
        : "total",
    penalty_cpe_notes: typeof r.penalty_cpe_notes === "string" && r.penalty_cpe_notes ? r.penalty_cpe_notes : null,
    penalty_ethics_hours: typeof r.penalty_ethics_hours === "number" ? r.penalty_ethics_hours : null,
    penalty_ethics_label: typeof r.penalty_ethics_label === "string" && r.penalty_ethics_label ? r.penalty_ethics_label : null,
    lapse_trigger: typeof r.lapse_trigger === "string" ? r.lapse_trigger : null,
    data_gap_note: typeof r.data_gap_note === "string" && r.data_gap_note ? r.data_gap_note : null,
    citation_scope_note: assistantCitationScopeNote(r.citation, r.citation_class, r.citation_covers_full_claim),
    citation: typeof r.citation === "string" ? r.citation : null,
    citation_url: safeHttpUrl(typeof r.citation_url === "string" ? r.citation_url : null),
    citation_links: assistantCitationLinks(r.citation_links),
    source_note: typeof r.source_note === "string" && r.source_note ? r.source_note : null,
    last_verified: String(r.last_verified ?? ""),
  };
}

interface AssistantRenewalFeeResult {
  state: string;
  state_slug: string;
  fee_usd: number | null;
  fee_notes: string | null;
  // Null unless the state page shows the note, which is generate.py's rule: a fee
  // below high confidence, or no fee and no fee_notes. The other records' notes are
  // not published anywhere (SRC-200).
  data_gap_note: string | null;
  fee_basis: string | null;
  confidence: string | null;
  citation: string | null;
  citation_url: string | null;
  citation_links: { url: string; label: string }[] | null;
  verified_date: string;
}

export function lookupAssistantRenewalFee(stateSlug: string): AssistantRenewalFeeResult | null {
  const records = renewalFeesData.records as Record<string, unknown>[];
  const r = records.find((rec) => rec.state_slug === stateSlug);
  if (!r) return null;
  return {
    state: String(r.state ?? ""),
    state_slug: String(r.state_slug ?? ""),
    fee_usd: typeof r.fee_usd === "number" ? r.fee_usd : null,
    fee_notes: typeof r.fee_notes === "string" && r.fee_notes ? r.fee_notes : null,
    data_gap_note:
      typeof r.data_gap_note === "string" && r.data_gap_note && (r.confidence !== "high" || (r.fee_usd == null && !r.fee_notes))
        ? r.data_gap_note
        : null,
    fee_basis: typeof r.fee_basis === "string" ? r.fee_basis : null,
    confidence: typeof r.confidence === "string" ? r.confidence : null,
    citation: typeof r.citation === "string" ? r.citation : null,
    citation_url: safeHttpUrl(typeof r.citation_url === "string" ? r.citation_url : null),
    citation_links: assistantCitationLinks(r.citation_links),
    verified_date: String(r.verified_date ?? ""),
  };
}

export interface AssistantMobilityResult {
  home_state: string;
  target_state: string;
  service_type: string;
  result: MobilityResult;
  disclaimer: string;
  attestation_note: string;
}

/** Builds the safe response envelope around an already-computed
 * evaluateMobility() result -- index.ts's route handler does the actual
 * evaluateMobility() call (it already has MOBILITY_RULES_BY_SLUG built at
 * module load; duplicating that lookup table here would be the same "two
 * copies" risk this whole endpoint set exists to avoid), this just adds the
 * caller-facing framing. MobilityResult (mobility.ts) is already a
 * determination shape (verdict/reasons/citation), never the raw
 * MobilityRuleRow -- no additional field-stripping needed here, unlike the
 * four lookups above which read straight off a raw JSON record. */
export function buildAssistantMobilityResponse(
  homeStateLabel: string,
  targetStateLabel: string,
  serviceType: string,
  result: MobilityResult
): AssistantMobilityResult {
  // UX-33: this route never collects an attestation, so the engine's
  // good-standing early return ("You've indicated yours isn't") would put
  // words in the caller's mouth. Restate it as the assumption it is, and keep
  // the disclaimer consistent with that (it used to say the opposite).
  const ind = result.individual;
  const assumed: MobilityResult =
    ind.summary.startsWith(GOOD_STANDING_NOT_MET_SUMMARY)
      ? {
          ...result,
          individual: {
            ...ind,
            // startsWith/slice, not ===: the engine may append a rule-change
            // suffix ("(This state's rule changed on ...)") to this summary.
            summary:
              "Practice privilege depends on holding an active license in good standing in your home state. " +
              "This result can't confirm your license standing, so it treats that as unconfirmed -- confirm " +
              "your home-state license is active and in good standing first." +
              ind.summary.slice(GOOD_STANDING_NOT_MET_SUMMARY.length),
            requirements: ind.requirements.map((r) =>
              r === GOOD_STANDING_NOT_MET_REQUIREMENT
                ? "Confirm your home-state license is active and in good standing."
                : r
            ),
          },
        }
      : result;
  return {
    home_state: homeStateLabel,
    target_state: targetStateLabel,
    service_type: serviceType,
    result: assumed,
    disclaimer:
      "This determination does not know your license standing or other personal facts, so it uses a " +
      "conservative default -- it is not legal advice.",
    attestation_note:
      "No personal attestation (license standing, substantial equivalence) was supplied for this query, so " +
      "this result reflects the conservative default -- ask the CPA to confirm their own good standing for a " +
      "definitive answer.",
  };
}

interface AssistantRuleChangeResult {
  jurisdiction: string;
  jurisdiction_slug: string;
  topic: string;
  kind: string;
  summary_public: string;
  citation: string | null;
  citation_url: string | null;
  citation_links: { url: string; label: string }[] | null;
  effective_date: string | null;
  status: string | null;
  verified_date: string;
  needs_reverification: boolean;
  in_force_status: RuleChangeInForceStatus;
}

type RuleChangeInForceStatus = "not_adopted" | "pending_legislative_approval" | "upcoming" | "pending_reverification" | "settled" | null;

/** Mirrors generate.py's _rule_change_card_html()/_is_still_upcoming() honesty
 * signals (AuditLab SRC-80, 2026-10-23): the HTML page hedges a passed-but-
 * unconfirmed effective date and holds "not yet in force" for a genuinely
 * future one, but this API had no field a consumer could use to reconstruct
 * either -- so the assistant droplet stated e.g. "Missouri's rule took effect
 * 2026-08-28" from a record verified 23 days *before* that date, with no
 * caveat. `asOfISODate` is lexical YYYY-MM-DD, same as effective_date/
 * verified_date, so no date parsing is needed -- same string-compare
 * technique generate.py already uses for the verified_date < effective_date
 * half of this check. It is the UTC date (asOf.toISOString()), and
 * generate.py's _is_still_upcoming uses the UTC date too (SRC-82): a local
 * date on either side makes the two disagree for the hours each day when
 * UTC is already tomorrow. */
function ruleChangeInForceStatus(
  e: Record<string, unknown>,
  asOfISODate: string
): RuleChangeInForceStatus {
  const eff = typeof e.effective_date === "string" ? e.effective_date : null;
  // AuditLab STATUS-10 (2026-11-04): the adoption test comes before the date guard, or a
  // proposal with no effective date reads null instead of not_adopted.
  // SRC-217: agency-adopted but awaiting the legislature is neither "not_adopted" nor in force.
  if (e.status === "ADOPTED_PENDING_LEGISLATURE") return "pending_legislative_approval";
  // AuditLab COPY-60 (2026-11-18): ENACTED_DATE_PENDING is enacted (PA's Oct 8 2026 amendment); it
  // read "not_adopted" here. Same status set as generate.py's _RC_ENACTED_STATUSES.
  if (e.status !== "ENACTED" && e.status !== "ENACTED_DATE_PENDING" && e.status !== "ADOPTED_RULE") return "not_adopted";
  if (!eff) return null;
  // AuditLab STATUS-4 (2026-10-25): every arm below is timing-only, so a
  // PROPOSED record with a future date came back "upcoming" -- the same value
  // as an ENACTED one -- on the API whose docstring above says it exists so a
  // consumer need not re-derive the page's hedge. Same adoption test as
  // generate.py's _rc_is_enacted (STATUS-3), checked first so a proposal's
  // target date passing can't promote it to pending_reverification/settled.
  if (Boolean(e.upcoming) && eff > asOfISODate) return "upcoming";
  const verifiedDate = typeof e.verified_date === "string" ? e.verified_date : null;
  const unconfirmedAsOfEffective = Boolean(verifiedDate && verifiedDate < eff);
  if (Boolean(e.needs_reverification) || unconfirmedAsOfEffective) return "pending_reverification";
  return "settled";
}

export function lookupAssistantRuleChanges(
  stateSlug: string,
  asOf: Date = new Date()
): AssistantRuleChangeResult[] {
  const asOfISODate = asOf.toISOString().slice(0, 10);
  const events = (regChangeEventsData.events as unknown[]).filter(
    (e): e is Record<string, unknown> => typeof e === "object" && e !== null
  );
  return events
    .filter((e) => e.jurisdiction_slug === stateSlug)
    .map((e) => ({
      jurisdiction: String(e.jurisdiction ?? ""),
      jurisdiction_slug: String(e.jurisdiction_slug ?? ""),
      topic: String(e.topic ?? ""),
      kind: String(e.kind ?? ""),
      // summary_public is the ONE field this dataset's own schema already
      // names as customer-safe (see reg_change_events.json's rule-conflict
      // records) -- unlike the other 4 datasets, this file has no separate
      // internal-vs-public split to get wrong, since every event was
      // authored knowing summary_public specifically ships to a reader.
      summary_public: String(e.summary_public ?? ""),
      citation: typeof e.citation === "string" ? e.citation : null,
      citation_url: safeHttpUrl(typeof e.citation_url === "string" ? e.citation_url : null),
      citation_links: assistantCitationLinks(e.citation_links),
      effective_date: typeof e.effective_date === "string" ? e.effective_date : null,
      status: typeof e.status === "string" ? e.status : null,
      verified_date: String(e.verified_date ?? ""),
      needs_reverification: Boolean(e.needs_reverification),
      in_force_status: ruleChangeInForceStatus(e, asOfISODate),
    }));
}

export function assistantStateName(stateSlug: string): string | null {
  return stateNameForSlug(stateSlug);
}
