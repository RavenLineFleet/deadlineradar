/**
 * Date math + deadline-computability probe -- ported from generate.py's
 * `next_birth_month_parity_date()` / `next_annual_month_end()` and
 * reminders/scheduler.py's `compute_subscriber_deadline()` /
 * `check_data_freshness()`.
 *
 * Phase 1 uses this ONLY as a "can we compute a deadline at all" probe
 * before persisting a signup (server.py's "probe before persist" hardening
 * -- a malformed-but-form-valid submission must never create an orphaned,
 * never-confirmable pending record). Phase 1 does not need `fmt_date()` or
 * the full scheduler -- no email is ever built or sent in this Worker, so
 * there is nothing to format a date string INTO yet.
 *
 * All dates are handled as UTC midnight `Date` objects (`Date.UTC(...)`) to
 * keep this deterministic regardless of the Worker's runtime timezone --
 * Python's `date` objects are naive (no timezone), which in practice meant
 * whatever the host machine's local date was; a Workers deployment always
 * runs in UTC, so anchoring here to UTC is the closest faithful port, not a
 * behavior change for the deployed environment.
 */

import cpaData from "./cpa_deadlines.json";
import boardTz from "./board_timezones.json";

// STALE-12 (AuditLab, 2026-08-29): must equal generate.py's _STALE_DAYS --
// the prior "generate.py:701" line-number comment had already rotted (line
// 701 is now unrelated CSS), which is exactly why this is a name reference,
// not a line number, AND enforced by preship_gate.py's
// check_stale_thresholds_unified() rather than left to the comment alone.
export const STALENESS_THRESHOLD_DAYS = 30;

// "Bring your own date" upper bound: ~3.5 years, comfortably covering the
// longest real renewal cycle in this dataset (triennial, 3 years) plus
// slack -- orchestrator-approved 2026-07-05 design plan.
export const USER_DEADLINE_MAX_DAYS = 1280;

export interface CpaRecord {
  id: string;
  state: string;
  state_slug: string;
  // AuditLab outside-review DEMO-13 (2026-10-01): exposed so callers can
  // exclude firm/entity-level records (license_type "firm"/"cpa_firm") from
  // picks meant to represent a PERSON's own license -- see
  // nearestSimpleFixedCalendarDeadlines() below. Values observed in the live
  // data: "individual" | "individual_cpa" | "firm" | "cpa_firm" | "all"
  // ("all" covers both on one shared deadline, safe to assign to a person).
  license_type?: string | null;
  next_deadline_computed: string | null;
  // AuditLab DATE-3 (2026-08-21), corrected STALE-60 (2026-10-20): present
  // on records carrying a `computation` block of any type (46 of 89 at
  // 2026-10-20); rollForwardRecurringDeadline() acts only on
  // type: fixed_calendar_recurring_no_anchor (26, all dated). The other 20
  // have next_deadline_computed: null. See rollForwardRecurringDeadline()
  // below.
  computation?: { type?: string; period_years?: number } | null;
  cohort_groups?: { group: string; years: number[]; next_deadline: string }[];
  last_verified: string;
}

interface CpaData {
  as_of_date: string;
  records: CpaRecord[];
}

const DATA = cpaData as unknown as CpaData;

const MONTH_LAST_DAY = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function monthLastDay(year: number, month: number): number {
  if (month === 2 && isLeapYear(year)) return 29;
  const days = MONTH_LAST_DAY[month - 1];
  if (days === undefined) throw new Error(`invalid month ${month}`);
  return days;
}

function utcDate(year: number, month: number, day: number): Date {
  return new Date(Date.UTC(year, month - 1, day));
}

/**
 * CLK-1 (ReviewLab 2027-01-01): a deadline day ends at 24:00 in the BOARD'S
 * time zone, not at 00:00 UTC (= 17:00 MST the evening of the deadline day).
 * Returns a Date at UTC midnight of the board-local calendar day of `asOf`,
 * so every downstream `startOfUtcDay` / getUTC* read sees the board-local
 * date. NOT idempotent: pass the real instant, localize exactly once.
 * generate.py's board_local_today() reads the same board_timezones.json.
 */
export function boardLocalAsOf(stateSlug: string, asOf: Date): Date {
  const zone = (boardTz.zones as Record<string, string>)[stateSlug];
  // Unknown slug (never a real state: clk1-board-day.spec.ts asserts every
  // state in cpa_deadlines.json is mapped) falls back to UTC rather than 500.
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone ?? "UTC", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(asOf);
  const [y, m, d] = parts.split("-").map(Number);
  return new Date(Date.UTC(y as number, (m as number) - 1, d as number));
}

/** Start of `asOf`'s own UTC calendar day. AuditLab DEADLINE-1: comparing a
 * candidate date (always UTC midnight) against a real timestamped `asOf`
 * directly made a deadline falling ON the current day read as "already
 * passed" for the whole day from 00:00:00.001 UTC onward -- inverting this
 * codebase's own "a date due today has not passed" principle (generate.py
 * ~9916) for exactly the two dynamically-computed states. Truncating `asOf`
 * to its own midnight before comparing makes "today" compare equal, not
 * greater-than, regardless of what time of day the check runs. */
function startOfUtcDay(d: Date): Date {
  return utcDate(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
}

/** generate.py:92 `next_birth_month_parity_date()`. */
export function nextBirthMonthParityDate(asOf: Date, month: number, parity: "odd" | "even"): Date {
  const today = startOfUtcDay(asOf);
  let y = asOf.getUTCFullYear();
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const yearIsTargetParity = parity === "odd" ? y % 2 === 1 : y % 2 === 0;
    if (yearIsTargetParity) {
      const d = utcDate(y, month, monthLastDay(y, month));
      if (d.getTime() >= today.getTime()) return d;
    }
    y += 1;
  }
}

/** generate.py's `next_fixed_date_parity()` -- Kansas/Kentucky/Oregon/
 * Nebraska's ONE fixed month/day (not month-end) gated by a parity-
 * determining number, added 2026-08-18. */
export function nextFixedDateParity(asOf: Date, month: number, day: number, parity: "odd" | "even"): Date {
  const today = startOfUtcDay(asOf);
  let y = asOf.getUTCFullYear();
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const yearIsTargetParity = parity === "odd" ? y % 2 === 1 : y % 2 === 0;
    if (yearIsTargetParity) {
      const d = utcDate(y, month, day);
      if (d.getTime() >= today.getTime()) return d;
    }
    y += 1;
  }
}

/** generate.py:105 `next_annual_month_end()`. */
export function nextAnnualMonthEnd(asOf: Date, month: number): Date {
  const today = startOfUtcDay(asOf);
  const y = asOf.getUTCFullYear();
  let d = utcDate(y, month, monthLastDay(y, month));
  if (d.getTime() < today.getTime()) {
    d = utcDate(y + 1, month, monthLastDay(y + 1, month));
  }
  return d;
}

/** generate.py's `next_anchor_date_plus_term()` -- New Hampshire/Northern
 * Mariana Islands's exact-N-years-from-your-own-date shape, added
 * 2026-08-18. No separate fixed month/day: the anchor's own month/day
 * carries forward unchanged, only the year advances by termYears at a
 * time. Feb 29 anchors fall back to Feb 28 in a non-leap target year. */
export function nextAnchorDatePlusTerm(anchor: Date, termYears: number, asOf: Date): Date {
  const today = startOfUtcDay(asOf);
  let d = anchor;
  while (d.getTime() < today.getTime()) {
    const targetYear = d.getUTCFullYear() + termYears;
    const day = Math.min(d.getUTCDate(), monthLastDay(targetYear, d.getUTCMonth() + 1));
    d = utcDate(targetYear, d.getUTCMonth() + 1, day);
  }
  return d;
}

/** generate.py's `next_anchor_year_term()` -- Washington/Puerto Rico's ONE
 * shared fixed month/day (varying only by the licensee's own anchor
 * year), added 2026-08-18. An N-way modulus split (termYears=3 for both),
 * not a 2-way odd/even split like nextFixedDateParity(). */
export function nextAnchorYearTerm(anchorYear: number, month: number, day: number, termYears: number, asOf: Date): Date {
  const today = startOfUtcDay(asOf);
  let y = anchorYear;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const d = utcDate(y, month, day);
    if (d.getTime() >= today.getTime()) return d;
    y += termYears;
  }
}

/** generate.py's `next_certificate_date_initial_term()` -- Florida
 * individual (Fla. Admin. Code R. 61H1-33.003(1)(a)), added 2026-08-19,
 * corrected same day (AuditLab DATA-11). The INITIAL CPE reestablishment
 * period ends on the Nth fixed month/day (June 30) STRICTLY AFTER the
 * licensee's own certificate date (N=3, "the third June 30 following"),
 * which locates the YEAR the cycle belongs to; every period after that is
 * a standard fixed-term rollover from that computed period-end year --
 * exactly nextAnchorYearTerm()'s own math, reused rather than re-derived.
 * June 30 is the CPE cutoff, not the renewal deadline: the license itself
 * renews December 31 of that SAME year (DBPR's renewal cycle runs Oct 1 -
 * Dec 31 of the year the license expires), so `periodEndMonth`/`Day`
 * (June 30) and `renewalMonth`/`Day` (December 31, defaults to the
 * period-end date if omitted) are two different dates -- the original
 * single month/day signature shipped June 30 as the renewal date, which
 * hid an imminent December deadline for half of every renewal year.
 * Different from nextAnchorDatePlusTerm() (NH/CNMI): there the anchor's
 * own month/day carries forward forever; here the anchor DATE only
 * determines the INITIAL year, then a fixed month/day takes over. */
export function nextCertificateDateInitialTerm(
  certDate: Date,
  initialPeriods: number,
  termYears: number,
  periodEndMonth: number,
  periodEndDay: number,
  asOf: Date,
  renewalMonth: number = periodEndMonth,
  renewalDay: number = periodEndDay
): Date {
  const y0 = certDate.getUTCFullYear();
  const periodEndDateY0 = utcDate(y0, periodEndMonth, periodEndDay);
  const firstFollowingYear = certDate.getTime() < periodEndDateY0.getTime() ? y0 : y0 + 1;
  const initialEndYear = firstFollowingYear + (initialPeriods - 1);
  return nextAnchorYearTerm(initialEndYear, renewalMonth, renewalDay, termYears, asOf);
}

export class StaleDataError extends Error {}

function ageDaysFromAsOf(realToday: Date): number {
  const asOf = new Date(`${DATA.as_of_date}T00:00:00Z`);
  return Math.round((realToday.getTime() - asOf.getTime()) / 86_400_000);
}

/** AuditLab STALE-5: `as_of_date` is a single whole-file stamp, but nothing
 * ever forced it to move in lockstep with the per-record `last_verified`
 * fields the public "N of 88 citations re-verified" stat is built from --
 * a file touch that bumps `as_of_date` without actually re-verifying every
 * record makes the guard read fresher than the data underneath it actually
 * is. Fix: the guard is anchored on the WORSE (older) of `as_of_date`'s own
 * age and the single oldest `last_verified` across every record, so it can
 * only ever get tighter than `as_of_date` alone, never looser. Same
 * fail-toward-refusing posture as `ageDaysFromAsOf`'s own unparseable case
 * -- a record with a missing/unparseable `last_verified` counts as
 * infinitely old rather than being silently skipped. */
function worstRecordAgeDays(realToday: Date, records: CpaRecord[] = DATA.records): number {
  let worst = -Infinity;
  for (const r of records) {
    const verified = new Date(`${r.last_verified}T00:00:00Z`);
    const age = Number.isNaN(verified.getTime())
      ? Infinity
      : Math.round((realToday.getTime() - verified.getTime()) / 86_400_000);
    if (age > worst) worst = age;
  }
  return worst;
}

/** AuditLab STALE-6 (LOW, 2026-08-13) fixed the operator EMAIL alert's
 * subject/instruction so it never spelled out the literal computed number
 * for this case, but the underlying `ageDays = Infinity` sentinel was still
 * being interpolated into `checkDataFreshness()`'s own thrown message below
 * ("reference data is Infinity days old") -- which every consumer of that
 * message (the email's quoted guard-message body, cron console.log lines,
 * the /debug/run-reminder-pass JSON response) still showed verbatim, since
 * they all just pass `err.message` through unchanged. Root-cause fix: name
 * the actual offending record's id instead of ever interpolating the
 * numeric age when it is infinite, so no consumer downstream of this single
 * message-construction site can render "Infinity" again. Returns null when
 * every record parses fine (the normal case, so callers don't pay for a
 * second full-array scan on every request). `records` defaults to the real
 * bundled data; overridable so a test can exercise this branch with a
 * synthetic bad record instead of ever writing an invalid last_verified
 * into the actual production dataset just to cover it. */
function firstUnparseableRecordId(records: CpaRecord[] = DATA.records): string | null {
  for (const r of records) {
    if (Number.isNaN(new Date(`${r.last_verified}T00:00:00Z`).getTime())) return r.id;
  }
  return null;
}

function combinedAgeDays(realToday: Date, records: CpaRecord[] = DATA.records): number {
  return Math.max(ageDaysFromAsOf(realToday), worstRecordAgeDays(realToday, records));
}

/** scheduler.py:68 `check_data_freshness()`. AuditLab ST-3: an unparseable
 * `as_of_date` used to produce `NaN` age, and `NaN > threshold` is `false` --
 * failing OPEN (signups allowed off data of unknown freshness) instead of
 * closed. Reachability is low (generate.py's `date.fromisoformat()` plus
 * preship_gate.py's two-copy check both reject malformed input before it
 * reaches the bundled JSON), but this is the one runtime control a
 * data-integrity product has for this, so it must fail toward refusing, not
 * toward silently trusting unknown data. `records` defaults to the real
 * bundled data; overridable for tests (see firstUnparseableRecordId()). */
export function checkDataFreshness(realToday: Date, records: CpaRecord[] = DATA.records): void {
  const asOfAgeDays = ageDaysFromAsOf(realToday);
  if (Number.isNaN(asOfAgeDays)) {
    throw new StaleDataError(
      `REFUSING: reference data's as_of_date ("${DATA.as_of_date}") is unparseable -- treating as ` +
        `stale rather than trusting data of unknown freshness. Every pass that depends on this data ` +
        `(deadline-reminder sign-ups and all outbound sends) is paused until it is re-verified.`
    );
  }
  const ageDays = combinedAgeDays(realToday, records);
  if (!Number.isFinite(ageDays)) {
    const badId = firstUnparseableRecordId(records);
    throw new StaleDataError(
      `REFUSING: record "${badId ?? "unknown"}" has a missing or unparseable last_verified date -- ` +
        `treating as stale rather than trusting data of unknown freshness. Every pass that depends ` +
        `on this data (deadline-reminder sign-ups and all outbound sends) is paused until it is re-verified.`
    );
  }
  if (ageDays > STALENESS_THRESHOLD_DAYS) {
    const which = ageDays === asOfAgeDays ? "as_of_date" : "its single oldest record's last_verified date";
    throw new StaleDataError(
      `REFUSING: reference data is ${ageDays} days old (anchored on ${which}), past the ` +
        `${STALENESS_THRESHOLD_DAYS}-day freshness threshold. Every pass that depends on this data ` +
        `(deadline-reminder sign-ups and all outbound sends) is paused until it is re-verified.`
    );
  }
}

/** AuditLab ST-1: the write guard above pauses signups and roster-adds once
 * data is stale (checkDataFreshness()'s four call sites -- POST /subscribe,
 * POST /firm/licenses, PATCH /firm/licenses/:id, POST /firm/billing/checkout
 * (STALE-68) -- plus POST /firm/billing/portal, which calls dataFreshnessInfo()
 * below and withholds plan switching instead of 503ing (STALE-78). NOT the
 * renew route, which stays unguarded on purpose since it doesn't persist a
 * computed deadline, and NOT POST /firm/billing/cancel or /resume, which
 * create no charge at the stale moment (STALE-81, see
 * handleFirmBillingCancellationToggle in index.ts)), but every READ path (GET /firm/licenses, the roster list) kept
 * serving dates derived from that same data with no disclosure -- a customer
 * could be refused a new staff member while the dashboard confidently showed
 * 40 existing ones. Exposes the same age/threshold computation as a
 * non-throwing read so API responses can carry a `data_as_of`/`data_stale`
 * signal instead of staying silent. */
// AuditLab STALE-11 (2026-08-27): `records` defaults to the real bundled
// data, overridable for the same reason checkDataFreshness()'s own
// `records` param exists -- so a test can exercise the "worse of the two"
// anchoring with a synthetic record instead of depending on the shipped
// data's own last_verified spacing, which is vacuous whenever a full
// re-verification sweep leaves as_of_date and every record's last_verified
// on the same day (the normal case, not a rare one).
export function dataFreshnessInfo(
  realToday: Date,
  records: CpaRecord[] = DATA.records
): { as_of_date: string; age_days: number; stale: boolean } {
  const asOfAgeDays = ageDaysFromAsOf(realToday);
  const unparseable = Number.isNaN(asOfAgeDays);
  const ageDays = unparseable ? asOfAgeDays : combinedAgeDays(realToday, records);
  return {
    as_of_date: DATA.as_of_date,
    age_days: unparseable ? -1 : ageDays,
    stale: unparseable || ageDays > STALENESS_THRESHOLD_DAYS,
  };
}

/** The canonical display name for a state slug ("north-carolina" -> "North
 * Carolina"), read from the same reference data the site uses. Null if the
 * slug isn't in the data. Used by the reminder scheduler to name the state in
 * the email. */
export function stateNameForSlug(slug: string): string | null {
  const r = DATA.records.find((rec) => rec.state_slug === slug);
  return r ? r.state : null;
}

/**
 * Every state slug present in the reference data -- computed from the data
 * itself, not a hand-maintained list. Discovered 2026-07-05 while building
 * "bring your own date": this used to be a hardcoded 9-entry set in
 * validation.ts (the original wave-1/2/3 states only), silently rejecting
 * /subscribe for all 20 batch-2/3 states regardless of computability --
 * confirmed via the test suite having zero coverage of any batch-2/3 state
 * at all. Moved here and computed from DATA so it can never drift out of
 * sync with the site again. New York is now INCLUDED: it was previously
 * excluded because it has no computable rule, but "bring your own date"
 * means every state -- computable or not -- can accept a signup now.
 */
export const SUPPORTED_STATE_SLUGS: ReadonlySet<string> = new Set(DATA.records.map((r) => r.state_slug));

// Mirrors generate.py's `_state_signup_supported()` -- same rule, same
// underlying cpa_deadlines.json for the DATA-derived half of that function
// (the `any(next_deadline_computed)` fallback below IS drift-proof, since
// both sides read the same JSON). This hardcoded literal is NOT -- AuditLab
// SYNC-1 (2026-08-09): an earlier version of this comment claimed the two
// could "never drift out of sync", which was false; nothing enforced it.
// preship_gate.py's check_field_computed_states_sync() is the actual
// enforcement -- it parses this literal and generate.py's
// _WORKER_FIELD_COMPUTED_STATES and fails the build on any difference.
// Add a state to BOTH sets together, or the page and the worker disagree
// on which fields to show/require and signup 400s in that state.
const FIELD_COMPUTED_STATES = new Set([
  "california", "texas", "ohio", "kansas", "kentucky", "oregon", "nebraska", "idaho",
  "oklahoma", "new-mexico", "arizona", "new-hampshire", "northern-mariana-islands",
  "washington", "puerto-rico", "florida", "guam",
]);

/** Whether the worker can EVER derive a deadline for this state from state
 * rules alone (via computeSubscriberDeadline below), with no user input
 * beyond the per-state fields it already asks for. False means the state
 * needs "bring your own date" instead -- see index.ts's handleSubscribe(). */
export function isStateComputable(stateSlug: string): boolean {
  if (FIELD_COMPUTED_STATES.has(stateSlug)) return true;
  return DATA.records.some((r) => r.state_slug === stateSlug && r.next_deadline_computed);
}

export type DeadlineFields = Record<string, string>;

/**
 * generate.py:323 `_roll_forward_recurring_deadline()` -- AuditLab DATE-3
 * (2026-08-21, orchestrator-approved). generate.py's DATE-2 fix rolls an
 * elapsed next_deadline_computed forward IN MEMORY at build time, but
 * neither JSON on disk is rewritten and this Worker had no equivalent --
 * so from the moment a record's published date elapses, the static page
 * (rolled forward) and this Worker (raw, stale value) would silently
 * disagree, feeding signup validation, a dashboard date, and the reminder
 * pass itself a past-due deadline. Ported so both surfaces derive
 * identically from the same source data (the CPE-4 single-derivation
 * shape). Only ever advances a date that has ALREADY elapsed, using the
 * currently-published, human-verified date as its own anchor -- never
 * invents an anchor for a record with no computation.type, same
 * restriction as the Python original.
 */
function rollForwardRecurringDeadline(
  computed: string,
  computation: CpaRecord["computation"],
  asOf: Date
): string {
  if (!computation || computation.type !== "fixed_calendar_recurring_no_anchor") return computed;
  const periodYears = computation.period_years;
  if (!periodYears) return computed;
  // Day-granularity comparison, matching Python's `date < date` -- asOf may
  // carry a real time-of-day (callers default to `new Date()`), and a
  // computed date equal to today's calendar date must NOT be rolled
  // forward one cycle early.
  const asOfDay = Date.UTC(asOf.getUTCFullYear(), asOf.getUTCMonth(), asOf.getUTCDate());
  let d = new Date(`${computed}T00:00:00Z`);
  while (d.getTime() < asOfDay) {
    const nextYear = d.getUTCFullYear() + periodYears;
    const candidate = new Date(Date.UTC(nextYear, d.getUTCMonth(), d.getUTCDate()));
    // Feb 29 anchor rolling into a non-leap target year overflows into
    // March instead of raising (JS Date has no equivalent of Python's
    // ValueError here) -- detected via the month shifting, then clamped to
    // Feb 28, mirroring generate.py's own try/except.
    d = candidate.getUTCMonth() !== d.getUTCMonth() ? new Date(Date.UTC(nextYear, 1, 28)) : candidate;
  }
  return d.toISOString().slice(0, 10);
}

/** Applies rollForwardRecurringDeadline() to a record's own
 * next_deadline_computed, or null if the record has none. The one place
 * every raw read of that field in computeSubscriberDeadline() below
 * should go through, so a future new read site can't reintroduce DATE-3
 * by reading the field directly again. */
export function resolvedNextDeadlineComputed(r: CpaRecord, asOf: Date): string | null {
  return resolvedOnBoardDay(r, boardLocalAsOf(r.state_slug, asOf));
}

/** Same, for an `asOf` ALREADY localized by boardLocalAsOf(). */
function resolvedOnBoardDay(r: CpaRecord, localAsOf: Date): string | null {
  if (!r.next_deadline_computed) return null;
  return rollForwardRecurringDeadline(r.next_deadline_computed, r.computation, localAsOf);
}

/**
 * scheduler.py:83 `compute_subscriber_deadline()`, narrowed to Phase 1's
 * one actual use: a computability PROBE (returns a Date or null), never
 * raises on bad input -- a malformed record should fail the probe, not
 * crash the request.
 */
export function computeSubscriberDeadline(
  stateSlug: string,
  deadlineFields: DeadlineFields,
  realAsOf: Date
): Date | null {
  const stateRecords = DATA.records.filter((r) => r.state_slug === stateSlug);
  if (stateRecords.length === 0) return null;
  // CLK-1: every day comparison below is on the board-local calendar day.
  const asOf = boardLocalAsOf(stateSlug, realAsOf);

  if (stateSlug === "california" && deadlineFields.license_type_id === "ca-firm") {
    // SRC-239(c): firm permit, keyed to the month/year it was originally
    // approved (index.ts resolveDeadlineInput). Same parity arithmetic, but
    // searched from the year after approval, so a permit approved this
    // month first expires two years out, not at the end of this month.
    const month = Number.parseInt(deadlineFields.permit_month ?? "", 10);
    const year = Number.parseInt(deadlineFields.permit_year ?? "", 10);
    if (!Number.isInteger(month) || month < 1 || month > 12 || !Number.isInteger(year) || year < 1900 || year > 2100) return null;
    const firstEligible = new Date(Date.UTC(year + 1, 0, 1));
    const from = asOf.getTime() > firstEligible.getTime() ? asOf : firstEligible;
    return nextBirthMonthParityDate(from, month, year % 2 === 1 ? "odd" : "even");
  }

  if (stateSlug === "california" || stateSlug === "arizona") {
    // Arizona added 2026-08-18 (AuditLab DNC sweep) -- same birth-month +
    // birth-year-parity mechanism as California, see
    // BIRTH_MONTH_YEAR_PARITY_STATES' comment in generate.py.
    const month = deadlineFields.birth_month;
    const parity = deadlineFields.birth_year_parity;
    if (!month || (parity !== "odd" && parity !== "even")) return null;
    const monthInt = Number.parseInt(month, 10);
    if (!Number.isInteger(monthInt)) return null;
    return nextBirthMonthParityDate(asOf, monthInt, parity);
  }

  if (stateSlug === "washington" || stateSlug === "puerto-rico") {
    // ANCHOR_YEAR_TERM_SIGNUP_STATES -- one shared fixed month/day per
    // state, only the anchor YEAR is personal. Washington's individual and
    // firm records compute identically, see generate.py's comment.
    const ANCHOR_YEAR_TERM: Record<string, [number, number, number]> = {
      washington: [6, 30, 3],
      "puerto-rico": [12, 1, 3],
    };
    const anchorYearStr = deadlineFields.anchor_year;
    if (!anchorYearStr) return null;
    const anchorYearInt = Number.parseInt(anchorYearStr, 10);
    if (!Number.isInteger(anchorYearInt) || anchorYearInt < 1900 || anchorYearInt > 2100) return null;
    const [month, day, termYears] = ANCHOR_YEAR_TERM[stateSlug] as [number, number, number];
    return nextAnchorYearTerm(anchorYearInt, month, day, termYears, asOf);
  }

  if (stateSlug === "florida") {
    // CERTIFICATE_DATE_INITIAL_TERM_STATES -- fl-individual's own original
    // certificate date determines the INITIAL period, fl-firm is already
    // a single shared computed date. Requires an explicit license_type_id
    // (see index.ts's comment on the pre-existing mis-assignment bug this
    // closes).
    const licenseTypeId = deadlineFields.license_type_id;
    if (licenseTypeId === "fl-firm") {
      const r = stateRecords.find((rec) => rec.id === "fl-firm" && rec.next_deadline_computed);
      if (!r) return null;
      const resolved = resolvedOnBoardDay(r, asOf);
      return resolved ? new Date(`${resolved}T00:00:00Z`) : null;
    }
    if (licenseTypeId === "fl-individual") {
      const anchorDateStr = deadlineFields.anchor_date;
      if (!anchorDateStr || !/^\d{4}-\d{2}-\d{2}$/.test(anchorDateStr)) return null;
      const anchor = new Date(`${anchorDateStr}T00:00:00Z`);
      if (Number.isNaN(anchor.getTime())) return null;
      return nextCertificateDateInitialTerm(anchor, 3, 2, 6, 30, asOf, 12, 31);
    }
    return null;
  }

  if (stateSlug === "guam") {
    // ANCHOR_YEAR_CHOSEN_TERM_SIGNUP_STATES -- Guam individual (22 GCA
    // 35106(b)) and firm (22 GCA 35107(b)) use the IDENTICAL formula shape
    // (fixed June 30, a CHOSEN term of 1-3 years), so one shared field
    // pair covers both, unlike New Mexico where individual/firm needed
    // different mechanisms. Single-shot, no further rollover assumed
    // (same honesty posture as New Mexico firm): the term can vary each
    // renewal, so once the computed date passes we can't safely predict
    // the next one without a fresh anchor.
    const anchorYearStr = deadlineFields.anchor_year;
    const termStr = deadlineFields.term_years;
    if (!anchorYearStr || !termStr) return null;
    const anchorYearInt = Number.parseInt(anchorYearStr, 10);
    const termInt = Number.parseInt(termStr, 10);
    if (!Number.isInteger(anchorYearInt) || anchorYearInt < 1900 || anchorYearInt > 2100) return null;
    if (![1, 2, 3].includes(termInt)) return null;
    const d = utcDate(anchorYearInt + termInt, 6, 30);
    const today = startOfUtcDay(asOf);
    return d.getTime() >= today.getTime() ? d : null;
  }

  if (stateSlug === "new-hampshire" || stateSlug === "northern-mariana-islands") {
    // ANCHOR_DATE_PLUS_TERM_STATES -- no fixed month/day, the anchor's own
    // month/day carries forward, see generate.py's comment.
    const ANCHOR_TERM_YEARS: Record<string, number> = { "new-hampshire": 2, "northern-mariana-islands": 3 };
    const anchorDateStr = deadlineFields.anchor_date;
    if (!anchorDateStr || !/^\d{4}-\d{2}-\d{2}$/.test(anchorDateStr)) return null;
    const anchor = new Date(`${anchorDateStr}T00:00:00Z`);
    if (Number.isNaN(anchor.getTime())) return null;
    return nextAnchorDatePlusTerm(anchor, ANCHOR_TERM_YEARS[stateSlug] as number, asOf);
  }

  if (stateSlug === "texas" && deadlineFields.license_type_id === "tx-firm") {
    // SRC-239(c): a Texas firm office license (22 TAC 515.3(c)(1)) is due the
    // last day of a board-assigned renewal month, every year. Same arithmetic
    // as the individual rule below, keyed to that assigned month instead of a
    // birth month; a bad or missing month returns null, never the birth month.
    const month = Number.parseInt(deadlineFields.renewal_month ?? "", 10);
    if (!Number.isInteger(month) || month < 1 || month > 12) return null;
    return nextAnnualMonthEnd(asOf, month);
  }

  if (stateSlug === "texas" || stateSlug === "oklahoma" || stateSlug === "new-mexico") {
    // Same pure birth-month-annual mechanism as Texas -- see
    // BIRTH_MONTH_ANNUAL_STATES' comment in generate.py for why Oklahoma
    // and New Mexico individual are the same shape (2026-08-18 AuditLab
    // DNC sweep).
    const month = deadlineFields.birth_month;
    if (!month) return null;
    const monthInt = Number.parseInt(month, 10);
    if (!Number.isInteger(monthInt)) return null;
    return nextAnnualMonthEnd(asOf, monthInt);
  }

  if (stateSlug === "ohio") {
    const group = deadlineFields.cohort_group;
    const record = stateRecords[0];
    const match = record?.cohort_groups?.find((g) => g.group === group);
    return match ? new Date(`${match.next_deadline}T00:00:00Z`) : null;
  }

  // 2026-08-18: Kansas/Kentucky/Oregon/Nebraska's ONE fixed month/day gated
  // by a parity-determining number -- see nextFixedDateParity's own
  // comment. `deadlineFields.parity` is already reduced to "odd"/"even" by
  // the time it reaches here (server.py/index.ts strip the raw number
  // before persisting, same PII-minimization as California's birth_year).
  const PARITY_STATE_MONTH_DAY: Record<string, [number, number]> = {
    kansas: [7, 1],
    kentucky: [8, 1],
    oregon: [6, 30],
    nebraska: [6, 30],
    idaho: [6, 30],
  };
  if (stateSlug in PARITY_STATE_MONTH_DAY) {
    const parity = deadlineFields.parity;
    if (parity !== "odd" && parity !== "even") return null;
    const [month, day] = PARITY_STATE_MONTH_DAY[stateSlug] as [number, number];
    return nextFixedDateParity(asOf, month, day, parity);
  }

  // Fixed-calendar states, possibly with multiple records (e.g. Georgia's
  // individual-vs-firm) -- the subscriber picks which record applies to
  // them at signup (license_type_id). Florida has its own explicit branch
  // above and never reaches here.
  const licenseTypeId = deadlineFields.license_type_id;
  if (licenseTypeId) {
    const r = stateRecords.find((rec) => rec.id === licenseTypeId && rec.next_deadline_computed);
    if (!r) return null;
    const resolved = resolvedOnBoardDay(r, asOf);
    return resolved ? new Date(`${resolved}T00:00:00Z`) : null;
  }

  // Single-record states (no license_type_id needed).
  const computed = stateRecords.filter((r) => r.next_deadline_computed);
  if (computed.length === 1 && computed[0]) {
    const resolved = resolvedOnBoardDay(computed[0], asOf);
    return resolved ? new Date(`${resolved}T00:00:00Z`) : null;
  }
  return null;
}

/**
 * AuditLab DEMO-12 (2026-08-27): the shared demo firm's baseline roster
 * used to hardcode which states/license types count as "due soon" -- a pick
 * that's only true for a few weeks around when it was written, then decays
 * back to the exact "nothing due for months" symptom the fix was for (see
 * store.ts's DEMO_BASELINE_ROSTER comment). This derives candidates fresh
 * instead: every (state, license type) whose deadline `computeSubscriberDeadline`
 * can resolve from `license_type_id` ALONE, with no personal field
 * (birth_month/parity/anchor_year/anchor_date/cohort_group) -- i.e. every
 * state branch above that a demo person can plausibly represent without
 * fabricating a fake birthdate or license-anchor date. Passing only
 * `{license_type_id: r.id}` is what does the filtering: a state that
 * requires one of those personal fields returns null on its own guard
 * clause, so it's excluded for free, no separate state-slug allowlist to
 * keep in sync as new states are added (2026-08-18's DNC sweep already
 * added several after this shape existed for fl-firm/etc.).
 */
export function nearestSimpleFixedCalendarDeadlines(
  asOf: Date
): { licenseTypeId: string; stateSlug: string; daysUntil: number }[] {
  const seen = new Set<string>();
  const out: { licenseTypeId: string; stateSlug: string; daysUntil: number }[] = [];
  for (const r of DATA.records) {
    // AuditLab outside-review DEMO-13 (2026-10-01): a firm/entity-level
    // record (e.g. mo-firm, md-firm) has no individual staff member behind
    // it -- picking one for a PERSON's demo roster row produced a license
    // type like "MO Firm" on a named individual, who then also appeared to
    // be accruing CPE hours against a firm permit. "all" is fine: it covers
    // both individual and firm on one shared deadline, not a firm-only record.
    if (r.license_type === "firm" || r.license_type === "cpa_firm") continue;
    const key = `${r.state_slug}:${r.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const d = computeSubscriberDeadline(r.state_slug, { license_type_id: r.id }, asOf);
    if (!d) continue;
    const today = boardLocalAsOf(r.state_slug, asOf); // CLK-1: board-local day
    const daysUntil = Math.round((d.getTime() - today.getTime()) / 86400000);
    if (daysUntil <= 0) continue; // already elapsed data, not a candidate to hand a demo visitor
    out.push({ licenseTypeId: r.id, stateSlug: r.state_slug, daysUntil });
  }
  out.sort((a, b) => a.daysUntil - b.daysUntil);
  return out;
}
