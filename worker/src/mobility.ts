/**
 * CPA practice-privilege ("mobility") determinations (2026-07-30).
 *
 * ## Read this before changing anything in this file
 *
 * A wrong answer here means a CPA practices in a state without authority to
 * do so. That is a real legal exposure for them and for us. Every design
 * decision below exists to make a confidently-wrong answer STRUCTURALLY
 * IMPOSSIBLE rather than merely unlikely:
 *
 *   1. There is no boolean "allowed" in the output. The verdict is a
 *      three-state enum, and the third state -- NOT_VERIFIED -- is the
 *      DEFAULT that every unknown falls into. You cannot get a permissive
 *      answer by forgetting a case; forgetting a case yields
 *      "confirm with the board".
 *   2. A permissive verdict REQUIRES a citation. `evaluateMobility()`
 *      downgrades any would-be CLEAR result that lacks one -- see
 *      requireCitationOrDowngrade(). A rule row with no `citation` can
 *      never produce a green answer no matter what its booleans say.
 *   3. Missing data is never treated as permission. `null` means "we do not
 *      know", and every null path routes to NOT_VERIFIED, never to CLEAR.
 *      This is the opposite of the usual "default to the happy path"
 *      instinct and it is deliberate.
 *
 * ## What this is NOT
 *
 * This is informational, rule-cited, and explicitly not legal advice. The
 * product surface must say so, must show the citation next to every
 * determination, and must always tell the user to confirm with the state
 * board. See the directive: "NEVER assert 'you're cleared' without a
 * verified, cited rule."
 *
 * ## Staged data is expected, not a defect
 *
 * The rules dataset ships in batches. A state absent from the dataset
 * returns NOT_VERIFIED with an explanatory note -- that is the designed
 * behavior, not a gap to paper over. Do NOT add a state to the dataset
 * without a primary-source citation just to make the map look complete.
 */

export type MobilityVerdict =
  /** A verified, cited rule says the practitioner may proceed on this
   * basis. Requires a citation -- enforced, not assumed. */
  | "clear"
  /** A verified, cited rule says something is required first (firm
   * registration, notice, a fee, peer review). */
  | "action_required"
  /** We do not have verified data for this combination. The ONLY safe
   * default, and where every unknown lands. */
  | "not_verified"
  /** The question does not apply (e.g. home state == target state). NOT
   * the same as "we lack data", and conflating the two told a CPA we had
   * no information about their OWN home state -- false and alarming.
   * Separated 2026-07-30 after review. */
  | "not_applicable";

export type ServiceType = "attest" | "tax" | "other_non_attest";

const SERVICE_TYPES = new Set<ServiceType>(["attest", "tax", "other_non_attest"]);

/**
 * Roadmap #342 (2026-08-12). Real primary-source research (a scoping pass,
 * then per-state statute verification) found that a minority of states draw
 * a genuine legal distinction WITHIN "attest" for FIRM REGISTRATION purposes
 * (never for individual practice privilege -- verified that axis never
 * varies by engagement sub-type, including in the Uniform Accountancy Act
 * model text itself): SAS audits, SSAE examinations of prospective
 * financial information, and PCAOB engagements ("core") commonly REQUIRE a
 * no-office out-of-state firm to register, while SSARS reviews and
 * compilations commonly do NOT (typically conditioned on peer review).
 * "Other SSAE" engagements are kept as their OWN type rather than folded
 * into either bucket -- confirmed states genuinely disagree on which side
 * it falls (Connecticut: mandatory; Arkansas/Kentucky/Wyoming: exempt, each
 * via a general exemption or an exemption that expressly names the "other
 * SSAE" clause; West Virginia: the statute names neither a mandatory nor an
 * exempt path for it, so it is withheld as not_verified rather than guessed
 * -- see ATTEST-4, 2026-08-12), so guessing a uniform placement would repeat
 * exactly the fabrication risk this granularity exists to avoid. GAGAS is
 * deliberately NOT a type here -- no
 * evidence found anywhere in the 55-jurisdiction research corpus or the UAA
 * model act that it is a distinct legal category (Yellow Book/GAGAS work is
 * a SAS audit with an overlay, not a different mobility answer).
 */
export type AttestEngagementType =
  | "sas_audit"
  | "ssae_pfi_exam"
  | "pcaob"
  | "ssars_review"
  | "compilation"
  | "ssae_other";

const ATTEST_ENGAGEMENT_TYPES = new Set<AttestEngagementType>([
  "sas_audit",
  "ssae_pfi_exam",
  "pcaob",
  "ssars_review",
  "compilation",
  "ssae_other",
]);

export function isValidAttestEngagementType(v: string): v is AttestEngagementType {
  return ATTEST_ENGAGEMENT_TYPES.has(v as AttestEngagementType);
}

/** Which tier a raw engagement type maps to on a state's rule row.
 *
 * NOT a clean 2-way split, even though the feature that requested this was
 * framed as one -- per-state verification (2026-08-12, 9 states directly
 * fetched against primary statute text) found SSARS review and compilation
 * genuinely diverge from each other in real states: New Jersey requires
 * registration for SSARS review but exempts compilation; Connecticut has
 * an unresolved internal statutory conflict specifically about SSARS
 * review while compilation has none; Guam puts "other SSAE" in the
 * MANDATORY tier while most other states exempt it. Bundling ssars_review
 * and compilation into one field would have forced a wrong answer for New
 * Jersey specifically -- so each raw type maps to its OWN tier here, and
 * MobilityRuleRow carries an independent nullable field per tier. */
function attestEngagementTier(
  t: AttestEngagementType
): "core" | "ssars_review" | "compilation" | "other_ssae" {
  if (t === "sas_audit" || t === "ssae_pfi_exam" || t === "pcaob") return "core";
  if (t === "ssars_review") return "ssars_review";
  if (t === "compilation") return "compilation";
  return "other_ssae";
}

export function isValidServiceType(v: string): v is ServiceType {
  return SERVICE_TYPES.has(v as ServiceType);
}

/**
 * Coerces an untrusted rule field to a STRICT tri-state.
 *
 * This exists because of a confirmed critical defect (2026-07-30 review):
 * every guard in this engine was written `=== null`, so any non-null
 * unknown -- most importantly an OMITTED JSON KEY, which reads as
 * `undefined` -- sailed through both the null check and the false check
 * and landed in the PERMISSIVE branch. A researcher adding a state and
 * leaving out the fields they could not verify (the natural reading of
 * "when in doubt, leave it null") produced a green "practice privilege
 * exists, no notice or fee" verdict from a row that verified none of it.
 * The reviewer reproduced that end-to-end over HTTP.
 *
 * TypeScript did not catch it (`as MobilityRuleRow[]` erases the shape at
 * the JSON boundary), and the tests did not either -- they exercised
 * explicit `null` exhaustively and `undefined` not at all.
 *
 * Fixing it at 15 comparison sites would have left the next one to be
 * added wrong. Normalizing once, here, means anything that is not
 * literally `true` or `false` becomes `null`, and every downstream
 * `=== null` guard becomes correct by construction.
 */
export function strictTriState(v: unknown): boolean | null {
  if (v === true) return true;
  if (v === false) return false;
  return null;
}

/**
 * A citation must be substantive, not merely present.
 *
 * requireCitationOrDowngrade() was a truthiness test, so `"   "`, `"TBD"`,
 * `"pending"` or `"-"` all satisfied it and produced a green verdict --
 * exactly the placeholder-masquerading-as-a-source case its own docstring
 * warned about. This does not attempt to validate a legal citation format
 * (too varied across jurisdictions to do without false negatives); it
 * rejects the placeholder shapes that were actually getting through.
 */
export function isSubstantiveCitation(c: string | null | undefined): boolean {
  if (typeof c !== "string") return false;
  const trimmed = c.trim();
  if (trimmed.length < 8) return false;
  const placeholder = /^(tbd|todo|pending|unknown|n\/a|na|none|see board|see website|-+|\?+)$/i;
  return !placeholder.test(trimmed);
}

/**
 * Normalizes a raw JSON row into a trustworthy MobilityRuleRow, or returns
 * null if it is too malformed to use. Called by the loader so no unchecked
 * row ever reaches an evaluator.
 */
export function normalizeRuleRow(raw: unknown): MobilityRuleRow | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.state_slug !== "string" || r.state_slug.length === 0) return null;

  const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);
  const conf = r.confidence;
  return {
    state: typeof r.state === "string" ? r.state : r.state_slug,
    state_slug: r.state_slug,
    individual_practice_privilege: strictTriState(r.individual_practice_privilege),
    notice_required: strictTriState(r.notice_required),
    fee_required: strictTriState(r.fee_required),
    firm_registration_attest: strictTriState(r.firm_registration_attest),
    firm_registration_tax: strictTriState(r.firm_registration_tax),
    peer_review_required: strictTriState(r.peer_review_required),
    // A non-substantive citation is normalized AWAY, so the downstream
    // guard sees null and downgrades -- rather than being handed "TBD".
    citation: isSubstantiveCitation(str(r.citation)) ? (r.citation as string) : null,
    citation_url: safeHttpUrl(str(r.citation_url)),
    source_url: safeHttpUrl(str(r.source_url)),
    verified_date: str(r.verified_date),
    confidence:
      conf === "dual_source" || conf === "single_source" || conf === "unverified" ? conf : null,
    data_gap_note: str(r.data_gap_note),
    notes: str(r.notes),
    equivalence_test:
      r.equivalence_test === "nasba_state_level" ||
      r.equivalence_test === "individual_criteria" ||
      r.equivalence_test === "other"
        ? r.equivalence_test
        : null,
    rule_in_flux: strictTriState(r.rule_in_flux),
    flux_note: str(r.flux_note),
    flux_summary: str(r.flux_summary),
    rule_changes_on: str(r.rule_changes_on),
    rule_expires_on: str(r.rule_expires_on),
    source_conflict: r.source_conflict === true,
    forward_updated_for_change_on: str(r.forward_updated_for_change_on),
    mobility_rule_change_enacted: strictTriState(r.mobility_rule_change_enacted),
    home_state_substantially_equivalent: strictTriState(r.home_state_substantially_equivalent),
    home_state_substantially_equivalent_note: str(r.home_state_substantially_equivalent_note),
    // Roadmap #317 Phase 2 Part A. A malformed/non-array pathways value is
    // normalized to null (not verified) rather than trusting a partial or
    // wrong-shaped value -- same "don't trust unchecked input" posture
    // every other field on this row already follows.
    individual_criteria_pathways:
      Array.isArray(r.individual_criteria_pathways) && r.individual_criteria_pathways.every((p) => typeof p === "string")
        ? (r.individual_criteria_pathways as string[])
        : null,
    individual_criteria_exam_required: strictTriState(r.individual_criteria_exam_required),
    individual_criteria_grandfather_date: str(r.individual_criteria_grandfather_date),
    individual_criteria_grandfather_note: str(r.individual_criteria_grandfather_note),
    individual_criteria_confirmed: strictTriState(r.individual_criteria_confirmed),
    individual_criteria_ambiguity_note: str(r.individual_criteria_ambiguity_note),
    firm_registration_attest_core: strictTriState(r.firm_registration_attest_core),
    firm_registration_attest_ssars_review: strictTriState(r.firm_registration_attest_ssars_review),
    firm_registration_attest_compilation: strictTriState(r.firm_registration_attest_compilation),
    firm_registration_attest_other_ssae: strictTriState(r.firm_registration_attest_other_ssae),
    firm_registration_attest_split_conditions: str(r.firm_registration_attest_split_conditions),
  };
}

/**
 * Only http(s) URLs survive. These values are rendered into `href`
 * attributes, where HTML-escaping does NOTHING to stop a
 * `javascript:` URI -- it contains none of the escaped characters and
 * executes as same-origin script on click. Confirmed reachable in review.
 * The dataset is populated in batches from URLs found on the web, so a
 * poisoned or mistyped row is a realistic path, not a theoretical one.
 */
export function safeHttpUrl(v: string | null): string | null {
  if (!v) return null;
  try {
    const u = new URL(v);
    return u.protocol === "https:" || u.protocol === "http:" ? v : null;
  } catch {
    return null;
  }
}

/** One state's verified rules. Every field is nullable BY DESIGN: null
 * means "not verified", and null must never be read as permission. */
export interface MobilityRuleRow {
  state: string;
  state_slug: string;
  individual_practice_privilege: boolean | null;
  notice_required: boolean | null;
  fee_required: boolean | null;
  firm_registration_attest: boolean | null;
  firm_registration_tax: boolean | null;
  peer_review_required: boolean | null;
  citation: string | null;
  citation_url: string | null;
  source_url: string | null;
  verified_date: string | null;
  confidence: "dual_source" | "single_source" | "unverified" | null;
  data_gap_note: string | null;
  notes: string | null;

  /**
   * WHICH TEST this state uses to decide substantial equivalence. Added
   * 2026-07-30 after primary-source research found this cannot be modelled
   * as one boolean, because the states are actively DIVERGING on what the
   * question even is:
   *   - `nasba_state_level` -- the state defers to NASBA's National
   *     Qualification Appraisal Service determination about your home
   *     STATE (Illinois adopted this, P.A. 104-0228 eff. 2026-01-01)
   *   - `individual_criteria` -- the state tests YOUR credentials directly,
   *     regardless of your home state's status (Texas moved to this, SB 522
   *     eff. 2025-09-01; New York follows 2026-11-21)
   *
   * A single "are you substantially equivalent?" self-attestation asks the
   * WRONG question for whichever kind the state doesn't use. The engine
   * therefore refuses to interpret that attestation until it knows which
   * test applies. null = unknown, which forces not_verified.
   */
  equivalence_test: "nasba_state_level" | "individual_criteria" | "other" | null;

  /**
   * True when this state's rule is mid-change or its primary sources
   * disagree -- e.g. Illinois, where the enrolled Public Act and the
   * compiled statute currently state DIFFERENT tests for the same section,
   * and the compiled text cites the very act that contradicts it.
   *
   * Forces not_verified regardless of every other field. This is precisely
   * the situation where a confident product answer is worse than no answer,
   * so the engine refuses to pick a side between conflicting primary
   * sources.
   */
  rule_in_flux: boolean | null;

  /** Full internal research trail for the flux -- multi-paragraph prose
   * written for a researcher/verifier (dated updates, citation-checking
   * asides, "REFUTED true -> set null" style notes), NEVER shown to a
   * customer directly. Same "internal methodology, not customer copy"
   * posture generate.py's own docstring already established for
   * data_gap_note. Kept for audit trail / the source paragraph flux_summary
   * below is distilled from. */
  flux_note: string | null;

  /**
   * Roadmap #317 Phase 2 (2026-08-10). Short (2-4 sentence), customer-safe
   * plain-English explanation of WHY this specific row is unverified --
   * required precisely because flux_note above is not fit for that purpose
   * (before this field existed, blockingRuleCondition() showed the entire
   * raw flux_note as a "requirement", including internal-researcher prose
   * like "UPDATE (verifier): REFUTED true -> set null"). Not every
   * rule_in_flux row has the same SHAPE of uncertainty (a genuine
   * disagreement between two live sources, e.g. Guam; a bill that hasn't
   * passed yet, e.g. Michigan; a law that's already in effect but whose
   * implementing board rule hasn't caught up yet, e.g. Louisiana; or
   * "no evidence of a change, but can't rule one out either", e.g. USVI) --
   * this field is deliberately free text, not a rigid two-source schema,
   * so each row's real shape can be stated accurately rather than forced
   * into a template that doesn't fit it. null falls back to the generic
   * sentence in blockingRuleCondition(). */
  flux_summary: string | null;

  /** A known future date on which this state's rule changes, so the product
   * can warn ahead of time instead of silently going stale on the morning
   * the new rule takes effect. */
  rule_changes_on: string | null;

  /**
   * REG-6 (AuditLab, 2026-10-12): the date a TIME-LIMITED rule stops being law
   * (emergency legislation with a sunset; D.C. Act 26-399 -> 2026-11-08). A
   * DIFFERENT boundary from rule_changes_on, which is strictly forward-looking
   * for a pending change and must not carry a past effective date. On or
   * after this date the row blocks (not_verified) until it is re-verified on
   * or after it; before it, every answer carries the sunset as a caveat.
   * Optional so rows without a sunset (all but one) need no field.
   */
  rule_expires_on?: string | null;

  /** GUARD-22: an authored `source_conflict: true` (the record's own primaries
   * disagree, with no scheduled change date). Read only to pick the tighter
   * verification TTL -- see mobilityRuleTtlDays(). Optional; absent = false. */
  source_conflict?: boolean;

  /**
   * FLUX-3 (AuditLab, 2026-08-22): FLUX-2's `verified_date >= rule_changes_on`
   * guard is only satisfiable by re-verifying ON OR AFTER the change date --
   * a researcher who does Missouri's workflow (reads the future-effective
   * text and forward-updates the row's fields BEFORE the change date
   * arrives, which is the whole point of tracking a known future date at
   * all) can never post-date verified_date to a day that hasn't happened,
   * so that work is otherwise invisible to fluxHasSettled() and the row
   * still silently blocks on its own change date. Set this to the EXACT
   * rule_changes_on value the forward-update was performed for -- fixed to
   * one value, not a boolean, so a later edit to rule_changes_on (a
   * corrected date, a newly-discovered second change) can't let a flag
   * meant for one date silently cover a different one. null = no
   * deliberate forward-update has been recorded for this row. */
  forward_updated_for_change_on: string | null;

  /**
   * MOB-1/MOB-3 (ReviewLab 2027-01-01): does the `rule_changes_on` date change THE
   * MOBILITY RULE ITSELF? `false` = it does not (the change is pending/not enacted,
   * or it touches something adjacent, e.g. Indiana's 2027-01-01 licensure-pathway
   * change, whose mobility statute IC 25-2.1-4-10 is unchanged since 2007), so a
   * past date must never produce "This state's rule changed on <date>". `true`/null =
   * the date is a real mobility-rule change (legacy behaviour; null stays unchanged
   * for the 27 rows AuditLab has graded). Date passing alone never implies enactment.
   */
  mobility_rule_change_enacted?: boolean | null;

  /**
   * Roadmap #317 Phase 1 (2026-08-08). A HOME-state fact, independent of
   * `equivalence_test` above (which is about what a TARGET state requires of
   * an incoming out-of-state CPA -- a different question): is a CPA
   * licensed here, in good standing, substantially equivalent under the UAA
   * three-E's test (150 hours, one year experience, the Uniform CPA Exam)?
   * Source: NASBA's own Substantial Equivalency tracking page
   * (https://nasba.org/licensure/substantialequivalency/, checked
   * 2026-08-08), which currently lists all 55 jurisdictions as substantially
   * equivalent -- EXCEPT this field stays null for New York and Ohio, whose
   * "Legacy Pathway" carve-out means a post-2012 alternative-pathway license
   * may NOT actually qualify, a fact about the INDIVIDUAL this dataset
   * cannot know from state-level data alone. See
   * `home_state_substantially_equivalent_note` for jurisdictions where this
   * needs explaining. null = not verified (never read as permission), same
   * posture as every other field on this row.
   */
  home_state_substantially_equivalent: boolean | null;

  /** Explanation, populated only when the plain boolean above needs context
   * (currently: New York/Ohio's Legacy Pathway carve-out). null for every
   * other jurisdiction -- this is not a general-purpose notes field. */
  home_state_substantially_equivalent_note: string | null;

  /**
   * Roadmap #317 Phase 2 Part A (2026-08-12). Fixes a real gap in how
   * `equivalence_test === "individual_criteria"` rows were being evaluated:
   * `evaluateIndividualMobilityInner()` was asking every practitioner the
   * SAME generic "150 hours, 1 year, exam" self-attestation question
   * regardless of target state -- but individual-criteria states often
   * publish SEVERAL alternative pathways (e.g. Ohio requires no experience
   * at all; Idaho, Louisiana and others offer 3 alternative degree/
   * experience combinations), so that generic question produces a wrong
   * "you don't qualify" answer for anyone who meets an ALTERNATIVE pathway.
   * These 5 fields (extracted 2026-08-11 from research already cited on
   * this same row, not fresh research -- see
   * data/mobility_individual_criteria_research.json for the source pass)
   * let the engine ask the ACTUAL, state-specific question instead.
   * null/empty for every non-individual_criteria row.
   */
  individual_criteria_pathways: string[] | null;
  /** Whether passing the Uniform CPA Exam is a confirmed, separate element
   * of this state's individual-criteria test (distinct from the pathways
   * above, which are about degree/experience only). null = not verified. */
  individual_criteria_exam_required: boolean | null;
  /** ISO date, if this state's law grandfathers CPAs who already held
   * privileges here before a cutoff -- informational only (see
   * MobilityInput.licenseIssueDate's own docstring for why this can never
   * drive a definitive verdict alone). null = no grandfather clause found,
   * or not verified. */
  individual_criteria_grandfather_date: string | null;
  /** Plain-English description of who the grandfather clause covers, shown
   * alongside the date above. null when grandfather_date is null. */
  individual_criteria_grandfather_note: string | null;
  /**
   * true for the 16 of 25 individual-criteria states where the 2026-08-11
   * extraction pass found the pathways/exam-requirement facts stated
   * plainly and consistently. false for the 9 where the underlying law
   * itself has a genuine, currently-unresolved conflict (most often: the
   * legislature delegated the specific criteria to the board "by rule," but
   * the board hasn't adopted conforming rules yet, so there IS no settled
   * pathway list to check anyone against). null for every non-
   * individual_criteria row. This is a NARROWLY-SCOPED flag, deliberately
   * separate from the pre-existing rule_in_flux/rule_changes_on mechanism
   * above (which serves several OTHER fields on this same row too, e.g.
   * firm registration, and is calibrated for "has the underlying statute's
   * effective date passed" -- not the same question as "has the board
   * actually defined a checkable pathway list yet"). Consulted by
   * evaluateIndividualMobilityInner() to withhold a definitive individual-
   * criteria verdict honestly rather than silently answering a question
   * the underlying law hasn't actually settled yet.
   */
  individual_criteria_confirmed: boolean | null;
  /** Customer-safe (not raw research prose) explanation of what's unresolved,
   * shown when individual_criteria_confirmed is false. null otherwise. */
  individual_criteria_ambiguity_note: string | null;

  /**
   * Roadmap #342 (2026-08-12). FIRM-REGISTRATION-ONLY finer split within
   * "attest" -- see AttestEngagementType's own docstring for the legal
   * reasoning. Four independently nullable tiers, NOT a clean 2-way split
   * (see attestEngagementTier()'s own docstring for why SSARS review and
   * compilation could not safely be bundled into one field: per-state
   * verification found them diverging in real states -- New Jersey requires
   * registration for SSARS review but exempts compilation). A state can
   * have `_core` resolved while `_other_ssae` stays null (not yet verified
   * for that one engagement type), and each null still routes to
   * not_verified, never to a guessed answer -- same discipline as every
   * other field on this row. Presence of a non-null `_core` value is what
   * signals "this state has a confirmed split" to evaluateFirmRegistration
   * -- states without one keep using the flat `firm_registration_attest`
   * boolean above, completely unchanged.
   */
  firm_registration_attest_core: boolean | null;
  /** SSARS review, on its own -- see the field group's own docstring for
   * why this isn't bundled with compilation. */
  firm_registration_attest_ssars_review: boolean | null;
  /** Compilation, on its own. */
  firm_registration_attest_compilation: boolean | null;
  /** "Other SSAE" engagements -- kept separate from every other tier because
   * confirmed states genuinely disagree on which side it falls (e.g.
   * Connecticut/Guam: mandatory; Arkansas/Kentucky/Wyoming: exempt). null =
   * not verified for this state (e.g. West Virginia, whose statute names
   * neither side for this clause), which is the honest default until a
   * state is individually confirmed either way. */
  firm_registration_attest_other_ssae: boolean | null;
  /** Plain-English condition attached to an exempt tier (e.g. "subject to
   * peer review"), shown as a requirement even on an otherwise-clear verdict
   * so the exemption's real condition is never silently dropped. Shared
   * across whichever tier produced the exempt verdict -- null when no split
   * is confirmed, or the exemption is unconditional. */
  firm_registration_attest_split_conditions: string | null;
}

/**
 * How long a verified row stays trustworthy.
 *
 * Research found FOUR of five priority states changed or will change their
 * mobility rules inside a 14-month window (2025-09-01 through 2026-11-21).
 * A dataset that treats verification as durable would be confidently wrong
 * within months, so rows EXPIRE -- and expiry downgrades to not_verified
 * rather than merely annotating, because a stale permission is the exact
 * failure this feature cannot have.
 */
export const MOBILITY_VERIFICATION_TTL_DAYS = 180;

/**
 * GUARD-22 (AuditLab, 2026-10-29): the tighter bar for THIN-SOURCE rows --
 * single_source confidence, or an authored source_conflict. The re-
 * verification schedule set this at 90 days because nothing else will ever
 * trigger a re-check on them (no scheduled change, no second source to
 * disagree), but nothing enforced it: every row got the uniform 180 above,
 * so a thin row past its 90-day bar kept answering as verified for another
 * ~90 days. Keyed on structured fields only, never on prose.
 */
export const MOBILITY_THIN_SOURCE_TTL_DAYS = 90;

export function mobilityRuleTtlDays(rule: Pick<MobilityRuleRow, "confidence" | "source_conflict">): number {
  return rule.confidence === "single_source" || rule.source_conflict === true
    ? MOBILITY_THIN_SOURCE_TTL_DAYS
    : MOBILITY_VERIFICATION_TTL_DAYS;
}

export function isRuleStale(rule: MobilityRuleRow, now: Date = new Date()): boolean {
  if (!rule.verified_date) return true;
  const verified = Date.parse(rule.verified_date);
  if (Number.isNaN(verified)) return true;
  return now.getTime() - verified > mobilityRuleTtlDays(rule) * 86_400_000;
}

export interface MobilityInput {
  homeStateSlug: string;
  targetStateSlug: string;
  serviceType: ServiceType;
  /** The practitioner's own attestation that they hold an active license in
   * good standing. We cannot verify this and must not imply that we do --
   * it is an input to the determination, never a fact we assert. */
  licenseInGoodStanding: boolean;
  /** Substantial equivalence (the UAA "3E" test: 150 hours, 1 year
   * experience, passed the Uniform CPA Exam). Self-attested for the same
   * reason. */
  substantiallyEquivalent: boolean;
  /**
   * Roadmap #317 Phase 2 Part A (2026-08-12). Optional ISO date -- when the
   * practitioner was originally licensed, from the roster row's own
   * self-reported subscribers.license_issue_date (migration 0063). Used
   * ONLY to show an informational grandfather-date hint alongside an
   * individual-criteria "action_required" finding -- NEVER to upgrade a
   * verdict to "clear" on its own, because most grandfather clauses ALSO
   * require "already had privileges in THAT target state as of the
   * cutoff," a historical fact this single date cannot prove. undefined
   * when no roster row is involved (an anonymous "just checking" query) or
   * the field was never filled in.
   */
  licenseIssueDate?: string | null;
  /**
   * Roadmap #342 (2026-08-12). Optional -- only reads for
   * `serviceType === "attest"` states with a confirmed
   * `firm_registration_attest_core` split (most states ignore this
   * entirely and keep using the flat `firm_registration_attest` boolean).
   * undefined when the user hasn't specified one, which produces an honest
   * not_verified for a split state rather than guessing which tier applies.
   */
  attestEngagementType?: AttestEngagementType;
}

export interface MobilityFinding {
  verdict: MobilityVerdict;
  /** Plain-language, and deliberately never phrased as permission unless
   * the verdict is "clear" AND a citation exists. */
  summary: string;
  /** Everything the practitioner must do before proceeding. */
  requirements: string[];
  citation: string | null;
  citationUrl: string | null;
  sourceUrl: string | null;
  verifiedDate: string | null;
  confidence: MobilityRuleRow["confidence"];
  // AuditLab LEAK-4 (2026-08-27): this interface used to carry a
  // `dataGapNote: string | null` field, populated as a straight passthrough
  // of the raw MobilityRuleRow.data_gap_note. That field is authored as
  // INTERNAL verification methodology across most of this dataset's records
  // (dated corrections, "UPDATE (verifier)"/"RESOLVED (verifier)" research
  // narrative, and -- the specific live leak -- literal references to other
  // internal field names like flux_note/firm_registration_attest), never
  // customer copy; generate.py's own 2026-08-05 fix already stopped
  // RENDERING it on the static site for exactly this reason. Removing it
  // from the type (rather than rewording ~25 internal-research-style
  // records one at a time, which the next re-verification pass could just
  // as easily reintroduce) is the durable fix -- confirmed safe by grep:
  // dataGapNote was assigned in every branch below but never READ anywhere
  // in this codebase, so no UI or downstream logic depended on it.
  /** Always present. The UI must render it next to every determination. */
  disclaimer: string;
}

export const MOBILITY_DISCLAIMER =
  "Informational only, not legal advice. Practice-privilege rules change and depend on facts we " +
  "can't see. Confirm with the state board of accountancy before you rely on this.";

const NOT_VERIFIED_SUMMARY =
  "We haven't verified this state's rule against a primary source yet, so we're not going to guess. " +
  "Confirm directly with the state board before providing services there.";

// AuditLab MOB-6 (2026-08-11, LOW): the ic-ambiguous branch below is dual-source
// verified (citation/citationUrl/verifiedDate are all populated) -- the gap is the
// qualifying PATHWAY being unsettled in the underlying law, not a lack of
// verification on our end. Reusing NOT_VERIFIED_SUMMARY there contradicted the
// citation shown right beside it.
const PATHWAY_UNSETTLED_SUMMARY =
  "This state's rule is verified, but the specific qualifying pathway for out-of-state CPAs is still " +
  "unsettled in the underlying law, so we're not going to guess. Confirm directly with the state board " +
  "before providing services there.";

// Roadmap #342 (2026-08-12): this state's firm-registration answer genuinely depends
// on which attest engagement type is being performed (see AttestEngagementType's own
// docstring) -- distinct from "we haven't verified this state" (we HAVE verified it,
// down to the engagement-type level) and distinct from "not verified for this specific
// engagement type" (see ATTEST_ENGAGEMENT_TYPE_UNRESOLVED_SUMMARY below).
const ATTEST_ENGAGEMENT_TYPE_NEEDED_SUMMARY =
  "This state's firm-registration requirement for attest work depends on the specific engagement type " +
  "(audit vs. review vs. compilation, etc.) -- select one to get a precise answer instead of a guess.";

const ATTEST_ENGAGEMENT_TYPE_UNRESOLVED_SUMMARY =
  "This state draws a real distinction by attest engagement type, but we haven't independently verified " +
  "this specific one yet, so we're not going to guess. Confirm directly with the state board before " +
  "providing this service there.";

/**
 * The guard that makes a wrong green answer structurally impossible: a
 * "clear" verdict without a citation is downgraded to "not_verified".
 *
 * This exists because the dangerous failure is not a missing state -- it is
 * a PRESENT state whose booleans got filled in without a source. Rather
 * than trusting data review to catch that, the engine refuses to emit a
 * permissive verdict it cannot show a citation for.
 */
function requireCitationOrDowngrade(finding: MobilityFinding): MobilityFinding {
  if (finding.verdict === "clear" && !isSubstantiveCitation(finding.citation)) {
    return {
      ...finding,
      verdict: "not_verified",
      summary: NOT_VERIFIED_SUMMARY,
      requirements: [
        "This state's rule is in our dataset but has no usable primary-source citation, so we won't treat it as verified.",
      ],
      // Provenance is cleared, not carried over: a downgraded finding that
      // still advertises `confidence: "single_source"` and a source URL
      // reads to any other consumer of this JSON as verified. Flagged in
      // review as harmless in THIS UI and wrong in general.
      citation: null,
      citationUrl: null,
      sourceUrl: null,
      verifiedDate: null,
      confidence: null,
    };
  }
  return finding;
}

/**
 * Severity split for `rule_in_flux` (2026-08-03, orchestrator directive --
 * the flux-severity recommendation from the 2026-08-02 HANDOFF analysis had
 * never actually been implemented; `blockingRuleCondition` still blocked
 * every flux row on the boolean alone regardless of date).
 *
 * That analysis found the "44/55 in flux" framing overstated: of the 44,
 * 28 already had a `rule_changes_on` date in the PAST -- the record
 * describes the settled new rule, not an open question, so blocking it is
 * a false "we don't know" on a state we actually do. Only 9 were genuinely
 * pending and 7 were undated source disagreements -- both of those stay
 * blocked below, since the outcome there really is unsettled.
 *
 * Sample-verification (2026-08-02, all 28 past-date records checked against
 * `verified_date`) found 27 were verified AFTER their change date (safe to
 * treat as settled) and one exception (Louisiana, verified one day BEFORE
 * its effective date) which was corrected in the data at the time --
 * `rule_changes_on` is the single signal this function trusts, so if a
 * future record repeats that mistake (verified before its own change date
 * but with a past `rule_changes_on`), fix the DATA, not this logic.
 */
/** REG-6: true once `rule_expires_on` has arrived and the row has not been re-verified on or after it. An
 * unparseable value fails CLOSED (blocks), never silently ignored. null/absent = no sunset. */
function sunsetHasPassedUnverified(rule: MobilityRuleRow, now: Date): boolean {
  if (!rule.rule_expires_on) return false;
  const expires = Date.parse(rule.rule_expires_on);
  if (Number.isNaN(expires)) return true;
  if (expires > now.getTime()) return false;
  const verified = rule.verified_date ? Date.parse(rule.verified_date) : NaN;
  return Number.isNaN(verified) || verified < expires;
}

/** REG-6: before the sunset, an answer that rests on time-limited legislation says so. */
function applySunsetCaveat(finding: MobilityFinding, rule: MobilityRuleRow | null, now: Date): MobilityFinding {
  if (!rule || !rule.rule_expires_on || sunsetHasPassedUnverified(rule, now)) return finding;
  if (finding.verdict === "not_verified" || finding.verdict === "not_applicable") return finding;
  const expires = Date.parse(rule.rule_expires_on);
  if (Number.isNaN(expires) || expires <= now.getTime()) return finding;
  return {
    ...finding,
    summary: `${finding.summary} (This rule rests on time-limited legislation that expires on ${rule.rule_expires_on}.)`,
    requirements: [
      ...finding.requirements,
      `This rule rests on time-limited legislation that expires on ${rule.rule_expires_on}. Unless the state makes it ` +
        "permanent or enacts a successor, the earlier rule may return -- re-confirm with the board before relying on this past that date.",
    ],
  };
}

function fluxHasSettled(rule: MobilityRuleRow, now: Date): boolean {
  if (!rule.rule_changes_on) return false; // undated source disagreement -- never "settled"
  const changesOn = Date.parse(rule.rule_changes_on);
  if (Number.isNaN(changesOn)) return false;
  if (changesOn > now.getTime()) return false;
  // FLUX-2 (2026-08-22): the change date passing is not enough on its own --
  // it only proves the OLD rule has expired, not that this row's fields were
  // forward-updated to the NEW one. A POST-HOC re-verification (verified_date
  // on or after the change date) is one safe signal for that.
  if (rule.verified_date) {
    const verifiedDate = Date.parse(rule.verified_date);
    if (!Number.isNaN(verifiedDate) && verifiedDate >= changesOn) return true;
  }
  // FLUX-3 (AuditLab, 2026-08-22): verified_date can ONLY be post-dated
  // after the fact -- a researcher who forward-updates a row BEFORE its
  // change date (Missouri's real workflow: read the future-effective text,
  // write the new field values, in advance) can never satisfy the check
  // above on the date they did the work, so that legitimate case needs its
  // own explicit signal rather than being inferred from verified_date.
  // Exact-match against rule_changes_on so a later edit to that date can't
  // let a flag recorded for one change silently cover a different one.
  return rule.forward_updated_for_change_on === rule.rule_changes_on;
}

/**
 * Conditions that make a row untrustworthy AS A WHOLE, checked before any
 * of its fields are read. Returns a finding to short-circuit with, or null
 * to proceed. Both evaluators call it, so a state in flux or past its
 * verification TTL cannot produce an answer through either path.
 */
function blockingRuleCondition(rule: MobilityRuleRow, now: Date): MobilityFinding | null {
  if (sunsetHasPassedUnverified(rule, now)) {
    return {
      verdict: "not_verified",
      summary:
        "This state's rule rests on time-limited legislation whose end date has arrived, and we have not yet " +
        "re-confirmed what governs now. We are not going to guess. Confirm directly with the state board " +
        "before relying on this.",
      requirements: [
        `The rule we have on file was due to expire on ${rule.rule_expires_on}. Unless the state has made it permanent or ` +
          "enacted a successor, the earlier rule may be back in force.",
      ],
      citation: rule.citation,
      citationUrl: rule.citation_url,
      sourceUrl: rule.source_url,
      verifiedDate: rule.verified_date,
      confidence: rule.confidence,
      disclaimer: MOBILITY_DISCLAIMER,
    };
  }
  if (rule.rule_in_flux === true && !fluxHasSettled(rule, now)) {
    return {
      verdict: "not_verified",
      summary:
        "This state's rule is mid-change, or its primary sources currently disagree with each other. " +
        "We are not going to pick a side. Confirm directly with the state board before relying on this.",
      // Roadmap #317 Phase 2: flux_summary, never the raw flux_note --
      // flux_note is internal research prose (dated updates, citation-
      // checking asides), not something written for a customer to read.
      // flux_summary is null-safe here (falls back to a generic sentence)
      // for the rare case a flux row hasn't been distilled yet.
      requirements: [rule.flux_summary ?? "The governing rule is in transition or disputed between sources -- ask the board what specifically is unresolved."],
      citation: rule.citation,
      citationUrl: rule.citation_url,
      sourceUrl: rule.source_url,
      verifiedDate: rule.verified_date,
      confidence: rule.confidence,
      disclaimer: MOBILITY_DISCLAIMER,
    };
  }
  if (isRuleStale(rule, now)) {
    return {
      verdict: "not_verified",
      summary:
        "Our verification of this state's rule is older than we are willing to rely on. Rules in this " +
        "area have been changing quickly, so treat it as unverified and confirm with the board.",
      requirements: [
        "Last verified " +
          (rule.verified_date ?? "never") +
          "; we re-verify at least every " +
          mobilityRuleTtlDays(rule) +
          " days.",
      ],
      citation: rule.citation,
      citationUrl: rule.citation_url,
      sourceUrl: rule.source_url,
      verifiedDate: rule.verified_date,
      confidence: rule.confidence,
      disclaimer: MOBILITY_DISCLAIMER,
    };
  }
  return null;
}

function notVerified(rule: MobilityRuleRow | null, reason: string, summary: string = NOT_VERIFIED_SUMMARY): MobilityFinding {
  return {
    verdict: "not_verified",
    summary,
    requirements: [reason],
    citation: rule?.citation ?? null,
    citationUrl: rule?.citation_url ?? null,
    sourceUrl: rule?.source_url ?? null,
    verifiedDate: rule?.verified_date ?? null,
    confidence: rule?.confidence ?? null,
    disclaimer: MOBILITY_DISCLAIMER,
  };
}

/**
 * Appends an informational (never blocking) caveat when a settled flux row
 * produced a real finding -- so "this rule recently changed" stays visible
 * even though it's no longer forcing not_verified. Skipped for a
 * not_verified finding: its requirements already explain the situation, and
 * a second, differently-worded note about the same row reads as confused
 * rather than careful. Skipped for not_applicable (home state) for the same
 * reason evaluateIndividualMobility's home-state branch never reads `rule`
 * at all -- the flux question doesn't apply there either.
 */
function applyRecentChangeCaveat(finding: MobilityFinding, rule: MobilityRuleRow | null, now: Date): MobilityFinding {
  if (!rule || rule.rule_in_flux !== true || !fluxHasSettled(rule, now)) return finding;
  if (rule.mobility_rule_change_enacted === false) return finding; // MOB-1/3: no "rule changed on" claim
  if (finding.verdict === "not_verified" || finding.verdict === "not_applicable") return finding;
  return {
    ...finding,
    // AuditLab MOB-2 (2026-08-05, LOW), narrowed after independent
    // verification: the dashboard MAP tooltip reads `summary` only, never
    // `requirements` (unlike the Practice Privilege Check page, which
    // renders both) -- so the requirements-only caveat this function
    // already appended was invisible on the Map for exactly the 27 settled-
    // flux states it applies to. `blockingRuleCondition`'s genuinely-
    // UNSETTLED branch already sets a flux-specific `summary` (so those 17
    // states were never actually blind on the Map, contrary to MOB-2's
    // original "44 of 55... no UI could show them" framing) -- this closes
    // the one real remaining gap: the SETTLED half. Appended to `summary`
    // in addition to (not instead of) the existing `requirements` entry, so
    // the single-check page keeps its fuller detail and the Map gains a
    // short version of the same signal. Purely additive text -- does not
    // touch verdict, citation, or any of the correctness guards above.
    summary: `${finding.summary} (This state's rule changed on ${rule.rule_changes_on}.)`,
    requirements: [
      ...finding.requirements,
      `This state's rule changed on ${rule.rule_changes_on} -- if any part of your engagement spans ` +
        "that date, confirm with the board which rule applied when.",
    ],
  };
}

/**
 * Roadmap #317 Phase 1 (2026-08-08). Source for
 * `home_state_substantially_equivalent` -- referenced in the requirements
 * text below whenever the sourced-equivalence branch fires, so the "this
 * was verified from data, not just your own say-so" claim is itself
 * checkable.
 */
export const NASBA_SUBSTANTIAL_EQUIVALENCE_SOURCE_URL = "https://nasba.org/licensure/substantialequivalency/";

/**
 * True when the TARGET state's substantial-equivalence question is fully
 * answered by a sourced fact about the practitioner's HOME state, making
 * the self-attestation checkbox unnecessary for this specific pair. Only
 * fires for `nasba_state_level` target states (the ones that defer to
 * NASBA's determination about the home STATE, not the individual's own
 * credentials -- see `equivalence_test`'s own docstring) with a home state
 * whose equivalency is itself verified true. Every other combination
 * (`individual_criteria`/`other`/null target test, or an unverified/false/
 * missing home rule) falls through to the existing self-attestation gate
 * completely unchanged.
 */
function hasSourcedEquivalence(rule: MobilityRuleRow | null, homeRule: MobilityRuleRow | null): boolean {
  return rule?.equivalence_test === "nasba_state_level" && homeRule?.home_state_substantially_equivalent === true;
}

/**
 * Appends an informational (never blocking) note when a finding was reached
 * via sourced home-state equivalence rather than the practitioner's own
 * attestation -- same "additive, not `applyRecentChangeCaveat`" is applied
 * with the same not_verified/not_applicable exclusions, since those
 * findings either already explain themselves or never depended on
 * equivalence at all (not_applicable's home-state branch above never
 * reaches this far).
 */
function applySourcedEquivalenceNote(
  finding: MobilityFinding,
  sourced: boolean,
  homeRule: MobilityRuleRow | null
): MobilityFinding {
  if (!sourced || finding.verdict === "not_verified" || finding.verdict === "not_applicable") return finding;
  const note =
    "Your home state's substantial-equivalence status was verified from NASBA's own tracking " +
    `(${NASBA_SUBSTANTIAL_EQUIVALENCE_SOURCE_URL}), not just your own attestation.`;
  return {
    ...finding,
    summary: `${finding.summary} (${note})`,
    requirements: [...finding.requirements, note],
  };
}

/**
 * Individual practice privilege in the TARGET state.
 *
 * Note the ordering: the practitioner's own attestations are checked FIRST,
 * because a CPA who is not in good standing or not substantially equivalent
 * has no practice privilege regardless of what the target state's rule
 * says. Answering "the state allows mobility" to someone who doesn't
 * qualify for it would be exactly the kind of technically-true, practically
 * dangerous answer this engine is built to avoid.
 *
 * `homeRule` (roadmap #317 Phase 1, 2026-08-08): the HOME state's own row,
 * used ONLY to check `home_state_substantially_equivalent` via
 * `hasSourcedEquivalence()` above -- optional/defaulted so every existing
 * caller that doesn't pass one renders byte-identical to before this
 * parameter existed (falls through to the self-attestation gate exactly as
 * today).
 */
export function evaluateIndividualMobility(
  input: MobilityInput,
  rule: MobilityRuleRow | null,
  homeRule: MobilityRuleRow | null = null,
  now: Date = new Date()
): MobilityFinding {
  const sourced = hasSourcedEquivalence(rule, homeRule);
  return applySourcedEquivalenceNote(
    applySunsetCaveat(applyRecentChangeCaveat(evaluateIndividualMobilityInner(input, rule, sourced, now), rule, now), rule, now),
    sourced,
    homeRule
  );
}

// UX-33: exported so the assistant route (which never collects an attestation)
// can recognise this early return and restate it as an assumption instead of
// attributing a statement to a caller who made none.
export const GOOD_STANDING_NOT_MET_SUMMARY =
  "Practice privilege depends on holding an active license in good standing in your home state. " +
  "You've indicated yours isn't, so resolve that first.";
export const GOOD_STANDING_NOT_MET_REQUIREMENT = "Restore your home-state license to active, good standing.";

function evaluateIndividualMobilityInner(
  input: MobilityInput,
  rule: MobilityRuleRow | null,
  sourcedEquivalence: boolean,
  now: Date
): MobilityFinding {
  if (input.homeStateSlug === input.targetStateSlug) {
    return {
      verdict: "not_applicable",
      summary:
        "That's your home state, so practice privilege doesn't apply -- you're working under your own " +
        "license. Check your license status and renewal date instead.",
      requirements: [],
      citation: null,
      citationUrl: null,
      sourceUrl: null,
      verifiedDate: null,
      confidence: null,
      disclaimer: MOBILITY_DISCLAIMER,
    };
  }

  if (!input.licenseInGoodStanding) {
    return {
      verdict: "action_required",
      summary: GOOD_STANDING_NOT_MET_SUMMARY,
      requirements: [GOOD_STANDING_NOT_MET_REQUIREMENT],
      citation: rule?.citation ?? null,
      citationUrl: rule?.citation_url ?? null,
      sourceUrl: rule?.source_url ?? null,
      verifiedDate: rule?.verified_date ?? null,
      confidence: rule?.confidence ?? null,
      disclaimer: MOBILITY_DISCLAIMER,
    };
  }

  // Roadmap #317 Phase 2 Part A (2026-08-12). Individual-criteria states
  // get their OWN, EARLIER gate here -- the generic substantial-equivalence
  // question below asks the WRONG thing for them (see
  // MobilityRuleRow.individual_criteria_pathways's own docstring for why:
  // many of these states offer several alternative pathways, not the one
  // "150 hours" test). Deliberately placed as an early special-case rather
  // than reordering the existing checks below, so every OTHER
  // equivalence_test (including a null rule, since `rule?.` is undefined
  // there too) falls through to the untouched, byte-identical generic path.
  if (rule?.equivalence_test === "individual_criteria") {
    const blocked = blockingRuleCondition(rule, now);
    if (blocked) return blocked;

    // The board hasn't actually settled a checkable pathway list yet (a
    // genuine, currently-unresolved gap in the underlying law -- see the
    // field's own docstring) -- withhold rather than silently answer a
    // question the law itself hasn't answered.
    if (rule.individual_criteria_confirmed === false) {
      return notVerified(
        rule,
        rule.individual_criteria_ambiguity_note ??
          "This state's specific qualifying criteria for out-of-state CPAs are still unsettled. Confirm directly with the board.",
        PATHWAY_UNSETTLED_SUMMARY
      );
    }

    if (!input.substantiallyEquivalent && !sourcedEquivalence) {
      const pathways = rule.individual_criteria_pathways;
      const pathwayText =
        pathways && pathways.length > 0
          ? "This state's specific qualifying pathways (met at your initial licensure): " + pathways.join("; ") + "."
          : "Confirm your qualifying pathway with the target state's board of accountancy.";
      const requirements = [pathwayText];
      // Informational only -- see MobilityInput.licenseIssueDate's own
      // docstring for why this is a hint, never grounds to upgrade the
      // verdict. Shown ONLY when it's actually relevant (a real grandfather
      // date exists and the practitioner's own reported issue date
      // predates it), not as a blanket disclaimer on every action_required
      // result.
      if (
        rule.individual_criteria_grandfather_date &&
        input.licenseIssueDate &&
        Date.parse(input.licenseIssueDate) < Date.parse(rule.individual_criteria_grandfather_date)
      ) {
        requirements.push(
          "You were licensed before this state's grandfather cutoff of " +
            rule.individual_criteria_grandfather_date +
            (rule.individual_criteria_grandfather_note ? " (" + rule.individual_criteria_grandfather_note + ")" : "") +
            " -- if you already had practice privilege here before that date, you likely still qualify " +
            "regardless of the pathways above. Confirm with the board if you're not sure."
        );
      }
      return {
        verdict: "action_required",
        summary:
          "This state tests your OWN qualifying credentials directly, not just your license status. " +
          "You've indicated you don't meet the pathways below, so this needs checking with the target " +
          "state's board.",
        requirements,
        citation: rule.citation,
        citationUrl: rule.citation_url,
        sourceUrl: rule.source_url,
        verifiedDate: rule.verified_date,
        confidence: rule.confidence,
        disclaimer: MOBILITY_DISCLAIMER,
      };
    }
    // Meets a pathway (or sourcedEquivalence already established it) --
    // fall through to the unchanged privilege-exists logic below, exactly
    // like the generic path does.
  } else if (!input.substantiallyEquivalent && !sourcedEquivalence) {
    // Roadmap #317 Phase 1: `sourcedEquivalence` means we already KNOW the
    // answer from data (the home state's own NASBA-verified status), so the
    // self-attestation checkbox is not the deciding factor for this pair --
    // skip straight past it to the rule-based evaluation below, same as if
    // the practitioner HAD checked the box.
    return {
      verdict: "action_required",
      summary:
        "Practice privilege generally requires meeting substantial-equivalence (150 semester hours, " +
        "one year of experience, and the Uniform CPA Exam). You've indicated you don't, so this needs " +
        "checking with the target state's board.",
      requirements: [
        "Confirm your substantial-equivalence status with the target state's board of accountancy.",
      ],
      citation: rule?.citation ?? null,
      citationUrl: rule?.citation_url ?? null,
      sourceUrl: rule?.source_url ?? null,
      verifiedDate: rule?.verified_date ?? null,
      confidence: rule?.confidence ?? null,
      disclaimer: MOBILITY_DISCLAIMER,
    };
  }

  if (!rule) {
    return notVerified(null, "This state isn't in our verified rules dataset yet.");
  }
  const blocked = blockingRuleCondition(rule, now);
  if (blocked) return blocked;
  // The practitioner's substantial-equivalence attestation cannot be
  // interpreted without knowing WHICH test this state applies: a
  // state-level NASBA determination and an individual-criteria test are
  // different questions, and answering one as though it were the other is
  // exactly the silent wrongness this engine exists to prevent.
  if (rule.equivalence_test === null) {
    return notVerified(rule, "We haven't verified which substantial-equivalence test this state applies.");
  }
  if (rule.individual_practice_privilege === null) {
    return notVerified(rule, "We haven't verified this state's individual practice-privilege rule.");
  }
  if (rule.individual_practice_privilege === false) {
    return {
      verdict: "action_required",
      summary:
        "This state does not extend practice privilege on the usual terms. You'll likely need a " +
        "license or another form of authorization before providing services here.",
      requirements: ["Contact the state board about licensure or authorization before providing services."],
      citation: rule.citation,
      citationUrl: rule.citation_url,
      sourceUrl: rule.source_url,
      verifiedDate: rule.verified_date,
      confidence: rule.confidence,
      disclaimer: MOBILITY_DISCLAIMER,
    };
  }

  // Privilege exists. Surface any conditions attached to it. A null
  // condition is reported as unverified rather than assumed absent --
  // "we didn't find a notice requirement" is not the same as "there is
  // none", and only the first is honest.
  const requirements: string[] = [];
  if (rule.notice_required === true) requirements.push("File notice with the state board before practicing.");
  if (rule.notice_required === null) requirements.push("Notice requirement not verified -- confirm with the board.");
  if (rule.fee_required === true) requirements.push("A fee is payable to the state board.");
  if (rule.fee_required === null) requirements.push("Fee requirement not verified -- confirm with the board.");

  const hasUnverifiedCondition = rule.notice_required === null || rule.fee_required === null;

  return requireCitationOrDowngrade({
    verdict: requirements.length === 0 ? "clear" : hasUnverifiedCondition ? "not_verified" : "action_required",
    summary:
      requirements.length === 0
        ? "This state extends practice privilege to substantially-equivalent CPAs in good standing, " +
          "with no notice or fee we've identified."
        : "This state extends practice privilege, but with conditions -- see below.",
    requirements,
    citation: rule.citation,
    citationUrl: rule.citation_url,
    sourceUrl: rule.source_url,
    verifiedDate: rule.verified_date,
    confidence: rule.confidence,
    disclaimer: MOBILITY_DISCLAIMER,
  });
}

/**
 * FIRM registration in the target state.
 *
 * Kept separate from individual mobility because they genuinely are
 * separate: an individual may hold practice privilege while the FIRM still
 * must register -- and that gap is the most common real-world mobility
 * mistake. Attest work commonly triggers firm registration where tax work
 * does not, which is why serviceType drives this and not the individual
 * determination.
 */
export function evaluateFirmRegistration(
  input: MobilityInput,
  rule: MobilityRuleRow | null,
  now: Date = new Date()
): MobilityFinding {
  return applySunsetCaveat(applyRecentChangeCaveat(evaluateFirmRegistrationInner(input, rule, now), rule, now), rule, now);
}

function evaluateFirmRegistrationInner(
  input: MobilityInput,
  rule: MobilityRuleRow | null,
  now: Date
): MobilityFinding {
  if (input.homeStateSlug === input.targetStateSlug) {
    return {
      verdict: "not_applicable",
      summary: "That's your home state -- firm registration there is a licensing question, not a mobility one.",
      requirements: [],
      citation: null,
      citationUrl: null,
      sourceUrl: null,
      verifiedDate: null,
      confidence: null,
      disclaimer: MOBILITY_DISCLAIMER,
    };
  }
  if (!rule) {
    return notVerified(null, "This state isn't in our verified rules dataset yet.");
  }
  const blockedFirm = blockingRuleCondition(rule, now);
  if (blockedFirm) return blockedFirm;

  // Explicit per-service mapping. `other_non_attest` deliberately has NO
  // fallback: an earlier version resolved it to the TAX rule, which is
  // inferring one service's requirement from another's -- the exact error
  // this dataset's research brief forbids. "Other non-attest" covers
  // consulting, advisory and compilation-adjacent work whose treatment
  // genuinely varies by state, so until the dataset carries its own field
  // it returns not_verified rather than borrowing tax's answer.
  //
  // Roadmap #342 (2026-08-12): a confirmed-split state (non-null
  // firm_registration_attest_core) uses the finer engagement-type-aware
  // logic below INSTEAD of the flat firm_registration_attest boolean --
  // every other state's behavior is completely unchanged, since this whole
  // branch is gated on that one field being non-null.
  let required: boolean | null;
  let splitConditions: string | null = null;
  let attestSplitUnresolvedTier = false;
  if (input.serviceType === "attest" && rule.firm_registration_attest_core !== null) {
    if (!input.attestEngagementType) {
      return notVerified(rule, "Select an attest engagement type to get a precise answer for this state.", ATTEST_ENGAGEMENT_TYPE_NEEDED_SUMMARY);
    }
    const tier = attestEngagementTier(input.attestEngagementType);
    required =
      tier === "core"
        ? rule.firm_registration_attest_core
        : tier === "ssars_review"
          ? rule.firm_registration_attest_ssars_review
          : tier === "compilation"
            ? rule.firm_registration_attest_compilation
            : rule.firm_registration_attest_other_ssae;
    attestSplitUnresolvedTier = required === null;
    if (required === false) splitConditions = rule.firm_registration_attest_split_conditions;
  } else {
    required =
      input.serviceType === "attest"
        ? rule.firm_registration_attest
        : input.serviceType === "tax"
          ? rule.firm_registration_tax
          : null;
  }

  if (required === null) {
    return notVerified(
      rule,
      attestSplitUnresolvedTier
        ? "We haven't independently verified this state's requirement for this specific attest engagement type yet."
        : input.serviceType === "attest"
          ? "We haven't verified whether attest work requires firm registration here."
          : input.serviceType === "tax"
            ? "We haven't verified whether tax work requires firm registration here."
            : "We don't hold a separate verified rule for non-attest services other than tax, and we " +
              "won't infer one from the tax rule. Confirm with the board.",
      attestSplitUnresolvedTier ? ATTEST_ENGAGEMENT_TYPE_UNRESOLVED_SUMMARY : undefined
    );
  }

  if (required === false) {
    return requireCitationOrDowngrade({
      verdict: "clear",
      summary: "We haven't identified a firm-registration requirement in this state for this service type.",
      requirements: splitConditions ? [splitConditions] : [],
      citation: rule.citation,
      citationUrl: rule.citation_url,
      sourceUrl: rule.source_url,
      verifiedDate: rule.verified_date,
      confidence: rule.confidence,
      disclaimer: MOBILITY_DISCLAIMER,
    });
  }

  const requirements = ["Register the firm with this state's board of accountancy before providing services."];
  if (rule.peer_review_required === true) {
    requirements.push("Peer review / practice monitoring is required as a condition of registration.");
  } else if (rule.peer_review_required === null) {
    requirements.push("Peer-review requirement not verified -- confirm with the board.");
  }

  return {
    verdict: "action_required",
    summary: "This state requires the firm to register before providing this service.",
    requirements,
    citation: rule.citation,
    citationUrl: rule.citation_url,
    sourceUrl: rule.source_url,
    verifiedDate: rule.verified_date,
    confidence: rule.confidence,
    disclaimer: MOBILITY_DISCLAIMER,
  };
}

export interface MobilityResult {
  individual: MobilityFinding;
  firm: MobilityFinding;
  /** The most conservative of the two, so a caller rendering one badge
   * cannot accidentally show the greener half. Ordering is deliberate:
   * action_required outranks not_verified, because "we know you must do X"
   * is more actionable than "we don't know" -- but neither is ever
   * displaced by "clear". */
  overall: MobilityVerdict;
}

export function evaluateMobility(
  input: MobilityInput,
  rule: MobilityRuleRow | null,
  now: Date = new Date(),
  // Roadmap #317 Phase 1 (2026-08-08): optional/defaulted so every existing
  // caller renders byte-identical to before this parameter existed -- only
  // evaluateIndividualMobility() reads it (see hasSourcedEquivalence()'s own
  // docstring); firm registration is unaffected, it's a target-state-only
  // question.
  homeRule: MobilityRuleRow | null = null
): MobilityResult {
  const individual = evaluateIndividualMobility(input, rule, homeRule, now);
  const firm = evaluateFirmRegistration(input, rule, now);
  const verdicts = [individual.verdict, firm.verdict];
  // not_verified now outranks action_required. Review finding: merging them
  // the other way let "we know nothing about this state" surface as
  // "do X and you're set" -- action_required IMPLIES we evaluated the
  // state, which is a stronger claim than we can make when any part is
  // unverified. not_applicable ranks lowest; it is not a finding about the
  // state at all.
  const overall: MobilityVerdict = verdicts.includes("not_verified")
    ? "not_verified"
    : verdicts.includes("action_required")
      ? "action_required"
      : verdicts.includes("clear")
        ? "clear"
        : "not_applicable";
  return { individual, firm, overall };
}
