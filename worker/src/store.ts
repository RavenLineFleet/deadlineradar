/**
 * D1-backed subscriber storage -- ported field-for-field from
 * reminders/store.py. Read that file's own docstrings first; every
 * abuse-hardening comment there (the Gmail dot/+tag cooldown-key folding,
 * the double-opt-in-bypass fix in `stop()`, the permanent-suppression
 * "unless a later confirm happened" rule) applies unchanged here -- this
 * file only changes WHERE the data lives (D1 instead of a flat JSON file),
 * never the lifecycle rules themselves.
 */

import {
  MAX_ADMIN_NAME_LEN,
  MAX_FIRM_NAME_LEN,
  MAX_STAFF_COUNT_HINT_LEN,
  MAX_STAFF_LABEL_LEN,
  MAX_OFFICE_TAG_LEN,
  MAX_INTERNAL_NOTES_LEN,
  MAX_HOW_HEARD_DETAIL_LEN,
  HOW_HEARD_DETAIL_KEYS,
  sanitizeFirstName,
  sanitizeFreeText,
} from "./validation";
import { computeSubscriberDeadline, nearestSimpleFixedCalendarDeadlines } from "./deadline";
// PR6-B (migration 0086, 2026-10-02): reconcileRosterPauseState() below
// needs the same "is this firm actually paid, is a trial active" logic
// index.ts's gates already use -- both are `import type`-safe from
// entitlements.ts's own side (it imports FirmRow as a type only), so this
// doesn't introduce a real circular runtime dependency.
import { checkPaidFeatureAccess, hasActiveTrial } from "./entitlements";
import { seatCapForFirmTier } from "./tiers";
import { computeSeatUsage, isFirmEntityRow, personKeyForEmail, PER_PERSON_LINE_CEILING } from "./seat_usage";

export const STATUS_PENDING = "pending_confirmation";
export const STATUS_CONFIRMED = "confirmed";
export const STATUS_STOPPED = "stopped";

// Firm-dashboard MVP (2026-07-28). `stop_reason` has always been free TEXT
// with no SQL CHECK constraint (see migration 0001_init_schema.sql's own
// comment on that column) specifically so a new value could be added
// without a migration -- this is that new value. Distinguishes a firm
// admin's deliberate DELETE /firm/licenses/:id ("this person left the firm,
// take them off the roster") from the two existing self-serve reasons
// ("unsubscribed" -- the subscriber themselves opted out; "renewed" -- the
// subscriber said "I renewed," normally now only ever a fleeting
// intermediate state since renewAndRearm() below never leaves a row sitting
// in it). Without this third value, GET /firm/licenses would have no way to
// tell "this staff member left the firm, stop showing them" apart from
// "this staff member is mid-cycle after renewing and just hasn't re-armed
// yet" -- exactly the ambiguity Part A #1 of this build called out.
// listFirmLicenses() below is the one place that filters this value out.
export const STOP_REASON_REMOVED_BY_ADMIN = "removed_by_admin";

// Task #3 (2026-08-06): the firm deleted its own account -- distinguishes
// this from an admin removing one specific staffer. requestFirmDeletion()
// below is the only writer.
export const STOP_REASON_FIRM_DELETED = "firm_deleted";

export const FIRM_STATUS_DELETED = "deleted";

export const SIGNUP_COOLDOWN_HOURS = 24; // store.py:44

// migration 0006. A repeat /subscribe for an email+state that already has a
// pending record now triggers a real resend (index.ts) instead of a silent
// no-op -- these are the resend's OWN two throttles, separate from
// SIGNUP_COOLDOWN_HOURS (which this path deliberately bypasses -- see
// index.ts): a minimum gap between resends, AND a hard cap on how many a
// single record can ever receive, so a lost-email retry stays fast while a
// sustained resend-spam attempt against one record still gets refused.
export const RESEND_COOLDOWN_MINUTES = 15;
export const RESEND_MAX_ATTEMPTS = 3;

export const DEADLINE_SOURCE_COMPUTED = "computed";
export const DEADLINE_SOURCE_USER = "user";

export interface SubscriberRow {
  id: string;
  email: string;
  cooldown_key: string;
  state_slug: string;
  deadline_fields: string;
  first_name: string | null;
  status: string;
  confirm_token: string;
  unsubscribe_token: string;
  renewed_token: string;
  created_at: string;
  confirmed_at: string | null;
  stopped_at: string | null;
  stop_reason: string | null;
  reminders_sent: string;
  cycle: number;
  // migration 0005 -- see that file's own comment for the full rationale.
  // 'computed' (the only value that existed before "bring your own date")
  // or 'user'. user_deadline (ISO 'YYYY-MM-DD') is set only when 'user'.
  deadline_source: string;
  user_deadline: string | null;
  // migration 0006 -- null until the first resend, then the ISO timestamp of
  // the most recent one. See RESEND_COOLDOWN_MINUTES / resendEligible().
  last_resend_at: string | null;
  // migration 0006 -- total resends this record has ever received, capped at
  // RESEND_MAX_ATTEMPTS by resendEligible().
  resend_count: number;
  // migration 0008. NULL means "free individual subscriber, not
  // firm-tracked" -- every row before this build. Non-NULL means this row is
  // a staff member on a firm admin's roster (added via POST /firm/licenses,
  // index.ts) -- every query that lists/mutates a firm's roster MUST filter
  // by this column (see listFirmLicenses/getFirmLicense/updateFirmLicense/
  // removeFirmLicense/renewAndRearm below -- the ownership check this
  // build's own review singled out as the highest-priority thing to get
  // right).
  firm_id: string | null;
  // migration 0008. The firm admin's OWN label for this person (e.g. "Jane
  // D. -- Audit team"), deliberately separate from first_name (see that
  // migration's own comment). NULL for every free-tier row.
  staff_label: string | null;
  // migration 0017. NULL until the first PATCH /firm/licenses/:id (an admin
  // edit) or POST .../renew (a marked-renewed) respectively -- these are the
  // real facts toFirmLicenseJson()'s old comment said didn't exist yet. Both
  // feed the dashboard's Recent Activity panel as their own distinct event
  // types, separate from 'added' (see generate.py's drRenderActivity()).
  last_edited_at: string | null;
  renewed_at: string | null;
  // migration 0034 (roadmap #7). Self-reported, in cents -- see that
  // migration's own docstring for why this is never a verified/sourced
  // fact. NULL means the admin hasn't entered a fee for this license.
  renewal_fee_cents: number | null;
  // migration 0036 (roadmap #10). Self-reported hours carried over from a
  // PRIOR CPE cycle -- see that migration's own docstring for why this is
  // never a state-asserted fact. NULL means the admin hasn't entered any.
  // Applied only to the TOTAL-hours progress calc, never ethics -- see
  // generate.py's drCpeProgressForSubscriber() comment for why.
  carryover_hours: number | null;
  // migration 0037 (roadmap #16). Admin's own office/department label --
  // same free-text, no-implied-structure posture as staff_label. NULL means
  // untagged.
  office_tag: string | null;
  // migration 0063 (roadmap #317 Phase 2 Part A). ISO YYYY-MM-DD or null,
  // self-reported -- when this person was ORIGINALLY licensed. Used only as
  // an informational grandfather-date HINT for individual-criteria mobility
  // states (mobility.ts's own MobilityInput docstring explains why this can
  // never drive a definitive verdict alone -- most grandfather clauses also
  // require "already had privileges in THAT target state," a fact this
  // field cannot prove). Same self-reported, never-verified posture as
  // renewal_fee_cents/office_tag above.
  license_issue_date: string | null;
  // migration 0040 (roadmap #26). ISO YYYY-MM-DD or null. Self-service,
  // fixed 14-day snooze -- see that migration's own docstring. scheduler.ts
  // skips threshold evaluation entirely while this is today-or-later;
  // applyRenewAndRearm() always clears it back to null on any renewal path.
  snoozed_until: string | null;
  // migration 0041 (roadmap #68). Admin's own free-text note about this
  // staff member -- internal-only, never shown to the subscriber or in any
  // email. NULL means no note. Edit-only, same as carryover_hours (no
  // create-time field -- a brand-new roster entry has nothing to note yet).
  internal_notes: string | null;
  // migration 0046 (roadmap #12). Same JSON-array-subset shape as
  // firms.reminder_thresholds -- NULL means "inherit the firm's setting"
  // (or the full 6-value default for a free-tier row with no firm at
  // all). scheduler.ts's runReminderPass() reads this as an override
  // AFTER resolving the firm's own thresholds, never in place of it.
  reminder_thresholds: string | null;
  // migration 0051 (roadmap #24). "immediate" (default, today's only prior
  // behavior) or "digest" -- scheduler.ts's runReminderPass() skips any
  // "digest" row entirely; runDigestPass() is the only pass that acts on
  // it. See setSubscriberNotificationMode()'s own docstring for the
  // cross-row-write reach.
  notification_mode: string;
  // migration 0051. NULL until the first digest actually sends, then a
  // rolling +7-day window -- see advanceDigestWindow()'s own docstring.
  digest_next_send_at: string | null;
  // migration 0054 (roadmap #22). E.164 format, null until verified via
  // the phone-verification flow. sms_opted_in is the actual gate
  // runSmsAlertPass() reads -- a phone_number can exist (mid-verification
  // or after an opt-out) without sms_opted_in being true. sms_opted_in_at
  // is the TCPA consent timestamp, kept even after an opt-out -- see
  // clearSubscriberSmsOptIn()'s own docstring for why.
  phone_number: string | null;
  sms_opted_in: number;
  sms_opted_in_at: string | null;
  // AuditLab SMS-3 (2026-08-09): the actual TCPA consent record --
  // disclosure-text version + the IP that asserted it, captured at
  // start-verification time and carried through by setSubscriberSmsOptedIn().
  // Kept even after opt-out, same audit-trail reasoning as sms_opted_in_at.
  sms_consent_version: string | null;
  sms_consent_ip: string | null;
  // migration 0074 (2026-09-01): federal PTIN reminder opt-in. Same cross-
  // row-write-by-email convention as notification_mode above -- a per-
  // PERSON preference, not a per-license one. The deadline itself (always
  // the next December 31) is never stored here; see
  // deadline.ts's nextAnnualMonthEnd(asOf, 12).
  ptin_tracking_enabled: number;
  // migration 0082 (Orchestrator directive, 2026-10-02): the allow-listed
  // channel tag (validation.ts's ATTRIBUTION_SRC_ALLOWLIST) stored in the
  // browser's localStorage as this person's FIRST-ever ?src= touch, carried
  // through on whichever signup eventually happened. Write-once -- nothing
  // in this codebase ever updates it after insert, same "first touch wins"
  // contract the client JS enforces for the localStorage value itself. NULL
  // for every row before this build and for any signup with no ?src= in its
  // history -- never a guess.
  first_touch_src: string | null;
  // migration 0092 (Orchestrator directive, 2026-10-28): self-reported
  // "How did you hear about us?" -- an HOW_HEARD_ALLOWLIST key or NULL, plus
  // an optional sanitized follow-up (referral/other only). Write-once at
  // signup, same as first_touch_src; never inferred.
  how_heard: string | null;
  how_heard_detail: string | null;
  // migration 0086 (PR6 round 2, 2026-10-02). NULL = active (gets
  // reminders, counts toward the roster same as today). Non-NULL = paused
  // by the trial over-cap picker -- set/cleared ONLY by
  // reconcileRosterPauseState()/setRosterActivePicks(), never by the
  // ordinary add-staff path. allConfirmedActive() filters on this.
  paused_at: string | null;
}

function nowIso(): string {
  return new Date().toISOString();
}

/** store.py:63 `_new_token()` -- 32 bytes CSPRNG, url-safe base64. */
export function newToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// Roadmap #31 (2026-08-09, referral program). Excludes visually-ambiguous
// characters (0/O, 1/I/L) -- unlike newToken() above, this is a
// human-typed/shared value (a URL query param someone reads off a link or
// retypes), not an opaque bearer credential, so ambiguity is a real UX cost
// a session token doesn't have.
const REFERRAL_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const REFERRAL_CODE_LENGTH = 8;

/** Short, human-shareable referral code -- CSPRNG, never Math.random(), same
 * discipline as every other code/secret generated in this codebase. */
export function newReferralCode(): string {
  const bytes = new Uint8Array(REFERRAL_CODE_LENGTH);
  crypto.getRandomValues(bytes);
  let code = "";
  for (const b of bytes) code += REFERRAL_CODE_ALPHABET[b % REFERRAL_CODE_ALPHABET.length];
  return code;
}

/**
 * migration 0008. Hashes a raw CSPRNG token (a login link or a session
 * token) to hex-encoded SHA-256, via the Web Crypto API the Workers runtime
 * provides natively -- no bcrypt/argon2 dependency (neither is available in
 * a Workers isolate without a WASM add-on). This is a defensible choice
 * specifically BECAUSE the input is always a 32-byte CSPRNG value from
 * `newToken()`, never a human-guessable password: there is no offline
 * dictionary/brute-force risk a slow, salted KDF exists to mitigate, only
 * the risk of the raw value leaking from wherever it's stored -- which a
 * single fast hash already fully defeats (an attacker who steals the DB
 * gets `token_hash`, not anything they can present back as a valid token
 * without already knowing the 256 bits of the original). Deliberately NOT
 * used for subscribers' confirm_token/unsubscribe_token/renewed_token --
 * those are stored plaintext, an accepted existing pattern for this
 * codebase's single-purpose action links (see this migration's own
 * docstring for why login/session tokens are different: standing account
 * access, not a one-shot action).
 */
export async function hashToken(raw: string): Promise<string> {
  const data = new TextEncoder().encode(raw);
  const digest = await crypto.subtle.digest("SHA-256", data);
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (const b of bytes) hex += b.toString(16).padStart(2, "0");
  return hex;
}

/** store.py:83 `_normalize_email()`. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * store.py:92 `_cooldown_key()` -- deliberately MORE aggressive than
 * `normalizeEmail()`, used ONLY for cooldown/dedupe/suppression-adjacent
 * comparisons, never as the stored/sent-to address. Folds Gmail-style
 * '+tag' sub-addressing and dot-insensitivity in the local part. See
 * store.py's own docstring for the exact attack this closes.
 */
export function cooldownKey(email: string): string {
  const normalized = normalizeEmail(email);
  const at = normalized.indexOf("@");
  const local = normalized.slice(0, at === -1 ? normalized.length : at);
  const domain = at === -1 ? "" : normalized.slice(at + 1);
  const folded = (local.split("+")[0] ?? "").replaceAll(".", "");
  return `${folded}@${domain}`;
}

/** store.py:116 `within_signup_cooldown()`. */
export async function withinSignupCooldown(
  db: D1Database,
  email: string,
  cooldownHours: number = SIGNUP_COOLDOWN_HOURS
): Promise<boolean> {
  const key = cooldownKey(email);
  const cutoff = new Date(Date.now() - cooldownHours * 3_600_000).toISOString();
  // Orchestrator cross-flow finding (2026-08-05): this cooldown is the
  // free-individual /subscribe flow's own mail-bombing backstop (see
  // index.ts's comment at the one call site -- stops a burst of brand-new
  // confirmation emails across many states hitting one inbox). A firm
  // admin adding someone to their roster writes a subscribers row too, but
  // that path is authenticated, separately rate-limited, sends a DIFFERENT
  // email (buildFirmStaffAddedEmail(), under its own send budget), and
  // skips confirmation entirely -- it was never the abuse pattern this
  // cooldown defends against, so it must not consume the SAME person's
  // cooldown slot for the unrelated individual product. firm_id is set
  // only at INSERT time by the firm-add path (never backfilled onto an
  // existing row -- see AddPendingInput.firmId's own docstring), so
  // excluding it here is exact, not a heuristic.
  //
  // Deliberately NOT narrowed to (cooldown_key, state_slug) instead -- that
  // was considered and rejected: it would reopen the exact cross-state
  // mail-bombing pattern this cooldown exists to stop, since an attacker
  // could then just submit once per state per window.
  const row = await db
    .prepare("SELECT 1 FROM subscribers WHERE cooldown_key = ?1 AND created_at >= ?2 AND firm_id IS NULL LIMIT 1")
    .bind(key, cutoff)
    .first();
  return row !== null;
}

/** store.py:133 `find_active_or_pending()`. */
export async function findActiveOrPending(
  db: D1Database,
  email: string,
  stateSlug: string
): Promise<SubscriberRow | null> {
  const key = cooldownKey(email);
  const row = await db
    .prepare(
      `SELECT * FROM subscribers
       WHERE cooldown_key = ?1 AND state_slug = ?2 AND status IN (?3, ?4)
       LIMIT 1`
    )
    .bind(key, stateSlug, STATUS_PENDING, STATUS_CONFIRMED)
    .first<SubscriberRow>();
  return row ?? null;
}

/**
 * Reported directly, 2026-08-05: a firm can add/edit a roster row onto an
 * email ALREADY live elsewhere on their own roster (a different state, or a
 * genuine typo of someone already added), with no signal at all -- both
 * rows count toward the 25-staff cap and the roster reports them as
 * distinct people. NOT a hard block: (email, state_slug) is findActiveOrPending()'s
 * deliberate uniqueness key, not (email) alone, because one real CPA
 * licensed in multiple states is legitimately tracked as multiple rows
 * sharing an email -- a firm-wide email-uniqueness constraint would break
 * that intentional case. This is a same-firm, state-agnostic lookup used
 * ONLY to surface a non-blocking warning back to the admin ("this email is
 * already on your roster for X") so an honest typo gets caught without
 * disallowing the legitimate multi-state one.
 */
export async function findOtherFirmRowsByEmail(
  db: D1Database,
  firmId: string,
  email: string,
  excludeId: string
): Promise<SubscriberRow[]> {
  const key = cooldownKey(email);
  const result = await db
    .prepare(
      `SELECT * FROM subscribers
       WHERE cooldown_key = ?1 AND firm_id = ?2 AND status IN (?3, ?4) AND id != ?5`
    )
    .bind(key, firmId, STATUS_PENDING, STATUS_CONFIRMED, excludeId)
    .all<SubscriberRow>();
  return result.results ?? [];
}

/**
 * store.py:149 `is_permanently_suppressed()`.
 *
 * Filtered in SQL by `LOWER(TRIM(email)) = ?1` -- the same normalization
 * `normalizeEmail()` does in JS, pushed into the query itself -- backed by
 * the expression index `idx_subscribers_email_normalized` (migration 0003).
 * An earlier version of this function ran `SELECT ... FROM subscribers` with
 * no WHERE clause at all and filtered by normalized email in JavaScript
 * afterward: a full-table scan on every call. Caught in adversarial review
 * (real, but dead-code at the time -- this function isn't called from any
 * Phase-1 route yet) before Phase 2 wires the scheduler to it against a
 * non-trivial subscriber table. See migration 0003's own comment and
 * `test/worker.spec.ts`'s "does not fall back to a full table scan" test,
 * which asserts the query plan actually uses the index.
 */
// Roadmap #55 (2026-08-09): stop_reason values that mean "never send here
// again unless a later real confirm proves renewed consent" -- broadened
// from the original unsubscribe-only set to also cover a hard bounce
// (address doesn't exist) or spam complaint, since both hurt sender
// reputation for every subsequent send exactly the way an unsubscribe
// does. See suppressByEmail()'s own docstring for how these get set.
const PERMANENT_SUPPRESSION_REASONS = new Set(["unsubscribed", "hard_bounced", "spam_complaint"]);

export async function isPermanentlySuppressed(db: D1Database, email: string): Promise<boolean> {
  const normalized = normalizeEmail(email);
  const { results } = await db
    .prepare(
      `SELECT stop_reason, stopped_at, confirmed_at, email FROM subscribers
       WHERE LOWER(TRIM(email)) = ?1`
    )
    .bind(normalized)
    .all<Pick<SubscriberRow, "stop_reason" | "stopped_at" | "confirmed_at" | "email">>();
  const records = results;
  const unsubStops = records.filter((r) => r.stop_reason && PERMANENT_SUPPRESSION_REASONS.has(r.stop_reason) && r.stopped_at);
  if (unsubStops.length === 0) return false;
  const mostRecentUnsubAt = Math.max(...unsubStops.map((r) => Date.parse(r.stopped_at as string)));
  for (const r of records) {
    if (r.confirmed_at && Date.parse(r.confirmed_at) > mostRecentUnsubAt) {
      return false; // a real, later confirm -- the subscriber re-initiated consent
    }
  }
  return true;
}

export interface AddPendingInput {
  email: string;
  stateSlug: string;
  deadlineFields: Record<string, string>;
  firstName: string | null;
  /** migration 0005. Defaults to 'computed' when omitted -- every call site
   * that predates "bring your own date" doesn't need to change. */
  deadlineSource?: string;
  /** Only meaningful when deadlineSource is 'user'; null otherwise. */
  userDeadline?: string | null;
  /** migration 0008. Set only by the firm-dashboard staff-add route
   * (index.ts's handleFirmLicenseCreate()) -- omitted (-> null) for every
   * free-tier /subscribe signup, exactly like every call site that predates
   * firm accounts. */
  firmId?: string | null;
  /** migration 0008. Only meaningful alongside firmId; null otherwise. */
  staffLabel?: string | null;
  /**
   * HYBRID consent model (2026-07-28, firm-tier only): when true, the row is
   * created already `confirmed` (reminders active immediately) instead of
   * `pending_confirmation` -- no confirm_token flow is used at all for this
   * person. Set ONLY by handleFirmLicenseCreate() for admin-added staff; the
   * free-tier `/subscribe` path never passes this (always double opt-in,
   * unchanged). This is what makes an admin-added staffer "vouched for" by
   * their firm rather than self-attesting their own email -- the tradeoff
   * Devin explicitly chose over a silent "pending" gap in firm coverage, kept
   * CAN-SPAM-clean by the caller always sending buildFirmStaffAddedEmail()
   * (transparent first-contact + one-click opt-out) right after this returns.
   */
  skipConfirmation?: boolean;
  /** migration 0034 (roadmap #7). Self-reported, in cents. Omitted (-> null)
   * for the free-tier /subscribe path, same posture as firmId/staffLabel --
   * a fee rollup is a firm-dashboard concept, not something a free
   * individual reminder signup has any use for. */
  renewalFeeCents?: number | null;
  /** migration 0037 (roadmap #16). Optional office/department label, same
   * firm-dashboard-only posture as renewalFeeCents above. */
  officeTag?: string | null;
  /** migration 0063 (roadmap #317 Phase 2 Part A). Optional, self-reported
   * ISO date -- when this person was originally licensed. Same
   * firm-dashboard-only, never-verified posture as officeTag above. */
  licenseIssueDate?: string | null;
  /** migration 0082 (Orchestrator directive, 2026-10-02). The caller
   * (index.ts's handleSubscribe) has already validated this against
   * ATTRIBUTION_SRC_ALLOWLIST -- this function stores it as-is, same
   * trust-the-caller-already-validated posture as deadlineSource above. */
  firstTouchSrc?: string | null;
  /** migration 0092. The caller has already validated howHeard against
   * HOW_HEARD_ALLOWLIST and only passes howHeardDetail for referral/other;
   * the detail is re-sanitized here regardless, same defense-in-depth as
   * staffLabel/officeTag. */
  howHeard?: string | null;
  howHeardDetail?: string | null;
}

/**
 * store.py:186 `add_pending()`. Does not send anything -- pure storage.
 * `sanitizeFirstName()` is called again here even though index.ts's
 * `handleSubscribe()` already trims/caps `first_name` before calling this --
 * store.py:206 does the exact same independent re-sanitization (never trust
 * a caller's validation blindly, see store.py's own `_sanitize_first_name()`
 * docstring) so a future caller of `addPending()` that forgets to validate
 * still can't smuggle an oversized or non-printable name into storage.
 */
export async function addPending(db: D1Database, input: AddPendingInput): Promise<SubscriberRow> {
  const now = nowIso();
  // PREF-1: cadence and delivery mode belong to the PERSON, but live on each
  // row, so a row added after the person chose them must inherit them. The
  // oldest row has received every setter write, so it is the one to copy.
  const prior = await db
    .prepare(`SELECT reminder_thresholds, notification_mode, digest_next_send_at FROM subscribers WHERE LOWER(TRIM(email)) = ?1 ORDER BY created_at ASC LIMIT 1`)
    .bind(normalizeEmail(input.email))
    .first<{ reminder_thresholds: string | null; notification_mode: string; digest_next_send_at: string | null }>();
  const record: SubscriberRow = {
    id: newToken(),
    email: input.email,
    cooldown_key: cooldownKey(input.email),
    state_slug: input.stateSlug,
    deadline_fields: JSON.stringify(input.deadlineFields ?? {}),
    first_name: sanitizeFirstName(input.firstName),
    status: input.skipConfirmation ? STATUS_CONFIRMED : STATUS_PENDING,
    // Still generated even when skipped -- the column is NOT NULL UNIQUE and
    // nothing else in this codebase special-cases a null confirm_token; an
    // unused-but-valid token is simpler than widening the schema for one
    // call path. It's just never emailed to anyone for a skip-confirmation
    // row (handleFirmLicenseCreate() sends buildFirmStaffAddedEmail()
    // instead of buildConfirmationEmail(), which is the only place a
    // confirm_token ever reaches an email).
    confirm_token: newToken(),
    unsubscribe_token: newToken(),
    renewed_token: newToken(),
    created_at: now,
    confirmed_at: input.skipConfirmation ? now : null,
    stopped_at: null,
    stop_reason: null,
    reminders_sent: "[]",
    cycle: 1,
    deadline_source: input.deadlineSource ?? DEADLINE_SOURCE_COMPUTED,
    user_deadline: input.userDeadline ?? null,
    last_resend_at: null,
    resend_count: 0,
    firm_id: input.firmId ?? null,
    // Re-sanitized here independently of index.ts's own request-layer
    // validation, same defense-in-depth rationale as sanitizeFirstName()
    // above.
    staff_label: sanitizeFreeText(input.staffLabel, MAX_STAFF_LABEL_LEN),
    last_edited_at: null,
    renewed_at: null,
    renewal_fee_cents: input.renewalFeeCents ?? null,
    // Roadmap #10: edit-only field (a new staffer never has carryover hours
    // to enter yet -- that only becomes a real fact once a prior cycle has
    // actually elapsed), so AddPendingInput has no corresponding field.
    carryover_hours: null,
    office_tag: sanitizeFreeText(input.officeTag, MAX_OFFICE_TAG_LEN),
    // Roadmap #317 Phase 2 Part A: caller (index.ts) has already validated
    // this as a real, non-future ISO date via parseStrictIsoDate() -- no
    // re-sanitization needed here since it's not free text, just passed
    // through (or null if omitted).
    license_issue_date: input.licenseIssueDate ?? null,
    // Roadmap #26: a new staffer starts un-snoozed, same as every other
    // brand-new record.
    snoozed_until: null,
    // Roadmap #12 / PREF-1: inherited from the person's existing row; NULL
    // ("use the firm's setting") for a brand-new person.
    reminder_thresholds: prior?.reminder_thresholds ?? null,
    // Roadmap #68: edit-only, same reasoning as carryover_hours above --
    // not part of the INSERT column list either, same as that field.
    internal_notes: null,
    // Roadmap #24 / PREF-1: inherited the same way.
    notification_mode: prior?.notification_mode ?? NOTIFICATION_MODE_IMMEDIATE,
    // An empty window on a row that sorts first by state would send an early digest.
    digest_next_send_at: prior?.digest_next_send_at ?? null,
    // Roadmap #22: a brand-new record has no phone number and has not
    // consented to SMS -- matches the columns' own DB defaults, not part
    // of the INSERT column list either, same as notification_mode above.
    phone_number: null,
    sms_opted_in: 0,
    sms_opted_in_at: null,
    sms_consent_version: null,
    sms_consent_ip: null,
    // migration 0074: a brand-new record always starts opted out, same as
    // every other person-level preference above -- not part of the INSERT
    // column list either (matches the column's own DB default).
    ptin_tracking_enabled: 0,
    // migration 0082: write-once at signup, see SubscriberRow's own comment.
    first_touch_src: input.firstTouchSrc ?? null,
    // migration 0092: write-once at signup, see SubscriberRow's own comment.
    how_heard: input.howHeard ?? null,
    how_heard_detail: input.howHeard && HOW_HEARD_DETAIL_KEYS.has(input.howHeard) ? sanitizeFreeText(input.howHeardDetail, MAX_HOW_HEARD_DETAIL_LEN) : null,
    // migration 0086: a brand-new record is never paused at creation --
    // only reconcileRosterPauseState()/setRosterActivePicks() ever touch
    // this column, same "not part of the INSERT column list" posture as
    // the other PR6-era defaults above.
    paused_at: null,
  };
  await db
    .prepare(
      `INSERT INTO subscribers
       (id, email, cooldown_key, state_slug, deadline_fields, first_name, status,
        confirm_token, unsubscribe_token, renewed_token, created_at, confirmed_at,
        stopped_at, stop_reason, reminders_sent, cycle, deadline_source, user_deadline,
        last_resend_at, resend_count, firm_id, staff_label, renewal_fee_cents, office_tag, license_issue_date,
        first_touch_src, how_heard, how_heard_detail, reminder_thresholds, notification_mode, digest_next_send_at)
       VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22,?23,?24,?25,?26,?27,?28,?29,?30,?31)`
    )
    .bind(
      record.id,
      record.email,
      record.cooldown_key,
      record.state_slug,
      record.deadline_fields,
      record.first_name,
      record.status,
      record.confirm_token,
      record.unsubscribe_token,
      record.renewed_token,
      record.created_at,
      record.confirmed_at,
      record.stopped_at,
      record.stop_reason,
      record.reminders_sent,
      record.cycle,
      record.deadline_source,
      record.user_deadline,
      record.last_resend_at,
      record.resend_count,
      record.firm_id,
      record.staff_label,
      record.renewal_fee_cents,
      record.office_tag,
      record.license_issue_date,
      record.first_touch_src,
      record.how_heard,
      record.how_heard_detail,
      record.reminder_thresholds,
      record.notification_mode,
      record.digest_next_send_at
    )
    .run();
  return record;
}

/**
 * AuditLab LC-1 (LOW, 2026-08-04): remove-then-re-add is a legitimate,
 * common admin action (undoing a mistaken removal, or a genuine rehire) and
 * addPending() correctly creates a fresh row for it rather than colliding
 * with the removed one (findActiveOrPending() only matches pending/confirmed
 * status, never stopped) -- but that fresh row starts with no CPE history,
 * and the person's real, previously-logged hours are left permanently
 * attached to the now-inert removed row, attributed to "Removed staff
 * member" and counting toward nobody's requirement.
 *
 * Deliberately reattaches records rather than resurrecting the OLD
 * subscriber row itself (the alternative AuditLab also named) -- reusing
 * the old row would mean silently reusing its tokens/consent timestamps/
 * reminder-send history for what the admin experiences as a brand new add,
 * a much larger and more consent-sensitive change for a LOW-severity, safe-
 * direction (understates compliance, never overclaims) finding. Only
 * migrates rows from a PRIOR row for the exact same (firm, email, state)
 * -- CPE entries/mobility completions/documents are all state-scoped
 * through their subscriber_id, so records logged against a different
 * state's removed row must not follow here.
 *
 * AuditLab LC-5/LC-6 (LOW, 2026-08-21, orchestrator-approved): the original
 * version of this function (named reattachOrphanedCpeEntries) migrated only
 * cpe_entries, leaving mobility_completions and documents stranded the same
 * way -- a rehired staffer's practice-privilege verifications silently
 * reverted to "action required" on the Map, and their uploaded license/CPE
 * certificates orphaned while still counting against the firm's 50MB
 * quota with no screen able to reach or free them. Renamed and extended to
 * reuse the same resolved removedRows set for both tables, same shape as
 * the cpe_entries migration.
 *
 * Deliberately NOT extended to the four *_notified_thresholds tables
 * (firm_slack_/firm_teams_/sms_/firm_admin_digest_notified_thresholds) or
 * silent_drop_log -- AuditLab verified this as the correct behavior, not an
 * omission: those tables gate SENDS, keyed UNIQUE(subscriber_id, threshold)
 * (or subscriber_id as the PRIMARY KEY for silent_drop_log), and a new
 * subscriber row re-earning its own send gates from a clean slate is
 * exactly right -- reattaching a "this threshold was already notified"
 * marker would risk silently suppressing a real reminder the rehired
 * person is now due to receive again.
 */
export async function reattachOrphanedSubscriberRecords(
  db: D1Database,
  firmId: string,
  email: string,
  stateSlug: string,
  newSubscriberId: string
): Promise<number> {
  const key = cooldownKey(email);
  const { results: removedRows } = await db
    .prepare(
      `SELECT id FROM subscribers
       WHERE firm_id = ?1 AND cooldown_key = ?2 AND state_slug = ?3
         AND status = ?4 AND stop_reason = ?5 AND id != ?6`
    )
    .bind(firmId, key, stateSlug, STATUS_STOPPED, STOP_REASON_REMOVED_BY_ADMIN, newSubscriberId)
    .all<{ id: string }>();
  if (removedRows.length === 0) return 0;

  let migrated = 0;
  for (const row of removedRows) {
    for (const table of ["cpe_entries", "mobility_completions", "documents"]) {
      const result = await db
        .prepare(`UPDATE ${table} SET subscriber_id = ?1 WHERE subscriber_id = ?2 AND firm_id = ?3`)
        .bind(newSubscriberId, row.id, firmId)
        .run();
      migrated += result.meta.changes ?? 0;
    }
  }
  return migrated;
}

/**
 * Pure (no I/O) so it's trivially unit-testable: true only if this record is
 * both under RESEND_MAX_ATTEMPTS total AND (never resent, or its last resend
 * is older than RESEND_COOLDOWN_MINUTES). Both checks matter -- the count cap
 * alone would still allow 3 resends back-to-back in the same minute, and the
 * time throttle alone would allow unlimited resends spread out over time
 * (see migration 0006's comment for why that's a real, distinct abuse
 * vector, not just belt-and-suspenders). Deliberately does NOT check
 * record.status -- callers (index.ts) only call this after already
 * confirming the record is still pending_confirmation.
 */
export function resendEligible(
  row: Pick<SubscriberRow, "last_resend_at" | "resend_count">,
  now: Date,
  cooldownMinutes: number = RESEND_COOLDOWN_MINUTES,
  maxAttempts: number = RESEND_MAX_ATTEMPTS
): boolean {
  if (row.resend_count >= maxAttempts) return false;
  if (!row.last_resend_at) return true;
  const cutoff = now.getTime() - cooldownMinutes * 60_000;
  return Date.parse(row.last_resend_at) <= cutoff;
}

/**
 * Records a resend attempt for resendEligible()'s next check. Every attempt
 * starts the cooldown; only a delivered one counts toward the lifetime cap, so
 * a mail outage can't use up a subscriber's resends (SILENT-6). The caller
 * bounds failed attempts with RATE_LIMIT_SUBSCRIBE_RESEND. A send that times
 * out after the provider accepted it reads as not delivered, so that real email
 * isn't counted here: only the slot limits it, at 3 a day per record.
 */
export async function recordResend(db: D1Database, id: string, delivered: boolean): Promise<void> {
  await db
    .prepare(
      delivered
        ? "UPDATE subscribers SET last_resend_at = ?1, resend_count = resend_count + 1 WHERE id = ?2"
        : "UPDATE subscribers SET last_resend_at = ?1 WHERE id = ?2"
    )
    .bind(nowIso(), id)
    .run();
}

/**
 * store.py:244 `confirm()` -- idempotent, matches the Python original.
 * Thin wrapper over confirmIfPending() below; see that function for why the
 * transition flag exists.
 */
export async function confirm(db: D1Database, confirmToken: string): Promise<SubscriberRow | null> {
  const result = await confirmIfPending(db, confirmToken);
  return result ? result.subscriber : null;
}

/**
 * Same PENDING -> CONFIRMED transition as confirm() above, but also reports
 * whether THIS call is what performed it, vs. finding the subscriber
 * already confirmed (confirm() is deliberately idempotent, so a repeat hit
 * on the same link -- an email client prefetching it, a double-click --
 * returns the same row either way). index.ts's handleConfirm() needs this
 * distinction so it fires the internal signup-notification email (2026-08-05)
 * exactly once per real confirmation, not once per request that happens to
 * land on an already-confirmed token.
 */
export async function confirmIfPending(
  db: D1Database,
  confirmToken: string
): Promise<{ subscriber: SubscriberRow; wasNewlyConfirmed: boolean } | null> {
  const row = await db
    .prepare("SELECT * FROM subscribers WHERE confirm_token = ?1")
    .bind(confirmToken)
    .first<SubscriberRow>();
  if (!row) return null;
  const wasNewlyConfirmed = row.status === STATUS_PENDING;
  if (wasNewlyConfirmed) {
    const confirmedAt = nowIso();
    await db
      .prepare("UPDATE subscribers SET status = ?1, confirmed_at = ?2 WHERE id = ?3")
      .bind(STATUS_CONFIRMED, confirmedAt, row.id)
      .run();
    row.status = STATUS_CONFIRMED;
    row.confirmed_at = confirmedAt;
  }
  return { subscriber: row, wasNewlyConfirmed };
}

/**
 * store.py:260 `stop()`. Carries forward the double-opt-in-bypass fix
 * verbatim: reason="renewed" only ever applies to a subscriber who was
 * actually confirmed at some point (`confirmed_at IS NOT NULL`) -- a
 * still-pending record's own signup-time tokens must never be able to
 * reach STOPPED/renewed (and, via rearm() below, all the way to
 * STOPPED->CONFIRMED) without a real `/confirm` ever happening.
 * reason="unsubscribed" is honored regardless of confirmed_at.
 *
 * Idempotent as of AuditLab UNSUB-1 (2026-08-06, MEDIUM): unsubscribe_token
 * is a stable, never-rotated, never-expiring link by design (the SELECT
 * above matches it regardless of current status) -- so this function has
 * always been re-visitable indefinitely, and that was harmless right up
 * until Task #10 hung a real outbound email off every call. A repeat visit
 * (corporate email-security scanners routinely pre-fetch/re-scan
 * unsubscribe links, sometimes more than once) now SKIPS the write
 * entirely rather than re-stamping `stopped_at`/`stop_reason` to "now" --
 * both because there's nothing left to change, and because overwriting the
 * real original stop time on every scanner re-visit was its own silent
 * data-integrity bug AuditLab caught in passing. `alreadyStopped` on the
 * returned row is what callers use to skip a repeat-triggered notification
 * email without needing a second query.
 */
export async function stop(
  db: D1Database,
  token: string,
  reason: "unsubscribed" | "renewed"
): Promise<(SubscriberRow & { alreadyStopped: boolean }) | null> {
  const row = await db
    .prepare("SELECT * FROM subscribers WHERE unsubscribe_token = ?1 OR renewed_token = ?1")
    .bind(token)
    .first<SubscriberRow>();
  if (!row) return null;
  if (reason === "renewed" && !row.confirmed_at) return null;
  if (row.status === STATUS_STOPPED) {
    return { ...row, alreadyStopped: true };
  }
  const stoppedAt = nowIso();
  await db
    .prepare("UPDATE subscribers SET status = ?1, stopped_at = ?2, stop_reason = ?3 WHERE id = ?4")
    .bind(STATUS_STOPPED, stoppedAt, reason, row.id)
    .run();
  row.status = STATUS_STOPPED;
  row.stopped_at = stoppedAt;
  row.stop_reason = reason;
  return { ...row, alreadyStopped: false };
}

/**
 * store.py:298 `rearm()`. Belt-and-suspenders with `stop()`'s own fix:
 * requires `confirmed_at IS NOT NULL` even though only `stop()` should ever
 * be able to reach STOPPED/renewed in the first place -- so even a future
 * regression in `stop()` can't let an unconfirmed record re-arm into
 * CONFIRMED here.
 */
export async function rearm(db: D1Database, unsubscribeToken: string): Promise<SubscriberRow | null> {
  const row = await db
    .prepare(
      `SELECT * FROM subscribers
       WHERE unsubscribe_token = ?1 AND status = ?2 AND stop_reason = ?3 AND confirmed_at IS NOT NULL`
    )
    .bind(unsubscribeToken, STATUS_STOPPED, "renewed")
    .first<SubscriberRow>();
  if (!row) return null;
  // "Bring your own date" (migration 0005): a user-provided date is now in
  // the past with no way for us to derive their NEXT one automatically (a
  // computed-state subscriber doesn't have this problem -- their state's
  // rule naturally yields the next occurrence with no stored value needing
  // to change). Refuse rather than silently reactivate against a stale
  // date -- see index.ts's handleRearm(), which gives this its own tailored
  // message via isUserDateRearmBlocked() below, distinct from "link
  // invalid/already used".
  if (row.deadline_source === DEADLINE_SOURCE_USER) return null;
  const newUnsubscribeToken = newToken();
  const newRenewedToken = newToken();
  await db
    .prepare(
      `UPDATE subscribers
       SET status = ?1, stopped_at = NULL, stop_reason = NULL, reminders_sent = '[]',
           cycle = cycle + 1, unsubscribe_token = ?2, renewed_token = ?3, snoozed_until = NULL
       WHERE id = ?4`
    )
    .bind(STATUS_CONFIRMED, newUnsubscribeToken, newRenewedToken, row.id)
    .run();
  row.status = STATUS_CONFIRMED;
  row.stopped_at = null;
  row.stop_reason = null;
  row.reminders_sent = "[]";
  row.cycle = (row.cycle ?? 1) + 1;
  row.unsubscribe_token = newUnsubscribeToken;
  row.renewed_token = newRenewedToken;
  // SNOOZE-1 (AuditLab, 2026-08-21, orchestrator-approved, MEDIUM -- note:
  // reuses an ID a 2026-08-07 finding about the final-reminder snooze
  // exception already used; unrelated concerns, flagging the collision,
  // not renaming either since both are already shipped/referenced
  // elsewhere): rearm() bumped cycle/reset reminders_sent/rotated tokens
  // but never cleared snoozed_until, unlike its twin applyRenewAndRearm
  // (which does, per migration 0040's own "a snooze from the PRIOR cycle
  // must never suppress the NEW cycle's reminders" invariant) -- so a
  // snooze -> "I've renewed" -> regret -> re-arm sequence (all first-party
  // UI) silently suppressed the new cycle's reminders for up to
  // SNOOZE_DAYS while handleRearm()'s own confirmation copy told the
  // subscriber the opposite ("We'll remind you again as your next
  // deadline approaches").
  row.snoozed_until = null;
  return row;
}

/**
 * Distinguishes WHY rearm() returned null, for handleRearm()'s error copy:
 * a genuinely invalid/already-used link vs. a real, otherwise-eligible
 * record that was refused specifically because it's a "bring your own
 * date" subscriber (migration 0005). Re-runs rearm()'s own eligibility
 * query without the deadline_source restriction rather than threading a
 * discriminated result back through rearm() itself, so rearm()'s contract
 * (SubscriberRow | null) stays exactly what every existing caller expects.
 */
export async function isUserDateRearmBlocked(db: D1Database, unsubscribeToken: string): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT deadline_source FROM subscribers
       WHERE unsubscribe_token = ?1 AND status = ?2 AND stop_reason = ?3 AND confirmed_at IS NOT NULL`
    )
    .bind(unsubscribeToken, STATUS_STOPPED, "renewed")
    .first<Pick<SubscriberRow, "deadline_source">>();
  return row?.deadline_source === DEADLINE_SOURCE_USER;
}

/**
 * store.py:329 `mark_reminder_sent()`. Not called from any Phase-1 route --
 * Phase 1 has no scheduler and sends no reminders -- ported now so Phase 2's
 * scheduler port (reminders/scheduler.py's `run_once()`) is a drop-in, not
 * new storage logic.
 */
export async function markReminderSent(db: D1Database, subscriberId: string, thresholdDays: number): Promise<void> {
  const row = await db
    .prepare("SELECT reminders_sent FROM subscribers WHERE id = ?1")
    .bind(subscriberId)
    .first<{ reminders_sent: string }>();
  if (!row) return;
  const sent: number[] = JSON.parse(row.reminders_sent);
  if (!sent.includes(thresholdDays)) {
    sent.push(thresholdDays);
    await db
      .prepare("UPDATE subscribers SET reminders_sent = ?1 WHERE id = ?2")
      .bind(JSON.stringify(sent), subscriberId)
      .run();
  }
}

/**
 * Atomically claims a reminder threshold for a subscriber BEFORE sending --
 * closes AuditLab SCHED-A (two overlapping runReminderPass() calls, e.g. a
 * cron retry or a redeploy mid-run, both reading reminders_sent=[] and both
 * sending the same tier). Optimistic concurrency: the UPDATE only applies if
 * reminders_sent still equals the exact JSON string the caller read earlier
 * in its own pass, so whichever call reaches this UPDATE first wins and the
 * loser's WHERE clause matches zero rows.
 *
 * Returns true if this call won the claim (caller should proceed to send);
 * false if the threshold was already present or another pass claimed it
 * first (caller should skip -- not its tier to send).
 */
export async function claimReminderThreshold(
  db: D1Database,
  subscriberId: string,
  previousRemindersSentJson: string,
  thresholdDays: number,
  nowMs: number = Date.now()
): Promise<boolean> {
  const sent: number[] = JSON.parse(previousRemindersSentJson || "[]");
  if (sent.includes(thresholdDays)) {
    // SEC-96: the tier is already in reminders_sent. That used to be a
    // plain `return false`, which made a stranded claim permanent. Now it
    // can still be won if its lease is open and stale (claimed long ago,
    // never completed). A single conditional UPDATE is both the check and
    // the re-lease: it moves claimed_at to now, so a second overlapping
    // pass reading the same snapshot no longer sees a stale lease and
    // matches zero rows. A tier with no lease row (sent before 0093, or a
    // completed claim) never matches, so this can't resend a real send.
    const result = await db
      .prepare(
        `UPDATE reminder_claims SET claimed_at = ?1
         WHERE subscriber_id = ?2 AND threshold_days = ?3 AND completed_at IS NULL AND claimed_at < ?4
           AND cycle = (SELECT cycle FROM subscribers WHERE id = ?2 AND reminders_sent = ?5)`
      )
      .bind(nowMs, subscriberId, thresholdDays, nowMs - REMINDER_CLAIM_LEASE_MS, previousRemindersSentJson)
      .run();
    return (result.meta.changes ?? 0) > 0;
  }
  const next = JSON.stringify([...sent, thresholdDays]);
  // SEC-96: the lease row and the reminders_sent claim go in one batch
  // (one transaction), both conditional on the same snapshot predicate, so
  // either both land or neither does. The INSERT runs first because its
  // predicate would be false after the UPDATE. ON CONFLICT re-opens a row
  // left by an earlier claim of this tier in the same cycle (a retired
  // unclaim, or a resetConfirmation edit that put the tier back up for
  // grabs) instead of failing the PK and rolling the whole batch back. The
  // cycle comes from the same SELECT, so there is no extra round trip.
  const [, update] = await db.batch([
    db
      .prepare(
        `INSERT INTO reminder_claims (subscriber_id, cycle, threshold_days, claimed_at, completed_at)
         SELECT id, cycle, ?2, ?3, NULL FROM subscribers WHERE id = ?1 AND reminders_sent = ?4
         ON CONFLICT (subscriber_id, cycle, threshold_days)
         DO UPDATE SET claimed_at = excluded.claimed_at, completed_at = NULL`
      )
      .bind(subscriberId, thresholdDays, nowMs, previousRemindersSentJson),
    db
      .prepare("UPDATE subscribers SET reminders_sent = ?1 WHERE id = ?2 AND reminders_sent = ?3")
      .bind(next, subscriberId, previousRemindersSentJson),
  ]);
  return (update?.meta.changes ?? 0) > 0;
}

/**
 * SEC-96: how long an uncompleted reminder claim is treated as still in
 * flight. The reminder cron runs once a day, so a claim stranded by a
 * swallowed unclaim is re-leased on the next day's pass; an overlapping pass
 * (cron retry, redeploy mid-run) inside this window leaves it alone.
 */
export const REMINDER_CLAIM_LEASE_MS = 2 * 60 * 60 * 1000;

/**
 * SEC-96: every open reminder claim older than the lease, for the
 * subscriber's CURRENT cycle only (a rearm bumps cycle, so a stale lease
 * from a finished cycle never counts). One query per pass, not one per
 * subscriber. Returns subscriber_id -> stranded tiers. The caller drops
 * these tiers from its reminders_sent view so nextDueThreshold() can pick
 * them again; claimReminderThreshold() then re-leases them.
 */
export async function listStaleReminderClaims(db: D1Database, nowMs: number = Date.now()): Promise<Map<string, Set<number>>> {
  const { results } = await db
    .prepare(
      `SELECT rc.subscriber_id AS subscriber_id, rc.threshold_days AS threshold_days
       FROM reminder_claims rc JOIN subscribers s ON s.id = rc.subscriber_id AND s.cycle = rc.cycle
       WHERE rc.completed_at IS NULL AND rc.claimed_at < ?1`
    )
    .bind(nowMs - REMINDER_CLAIM_LEASE_MS)
    .all<{ subscriber_id: string; threshold_days: number }>();
  const out = new Map<string, Set<number>>();
  for (const r of results) {
    let set = out.get(r.subscriber_id);
    if (!set) {
      set = new Set<number>();
      out.set(r.subscriber_id, set);
    }
    set.add(r.threshold_days);
  }
  return out;
}

/**
 * SEC-96: marks a claim's send as done, so the claim is never re-leased.
 * Called right after send() reports success. If this write fails, the lease
 * stays open and the reminder goes out again once it ages past
 * REMINDER_CLAIM_LEASE_MS -- deliberate at-least-once, same doctrine as the
 * unclaim-on-failure path below (a duplicate beats a missed reminder).
 */
export async function completeReminderClaim(db: D1Database, subscriberId: string, thresholdDays: number, nowMs: number = Date.now()): Promise<void> {
  await db
    .prepare(
      `UPDATE reminder_claims SET completed_at = ?1
       WHERE subscriber_id = ?2 AND threshold_days = ?3 AND completed_at IS NULL
         AND cycle = (SELECT cycle FROM subscribers WHERE id = ?2)`
    )
    .bind(nowMs, subscriberId, thresholdDays)
    .run();
}

/**
 * Reverts a claimReminderThreshold() claim after a failed send (cap reached
 * or send() returned false), so the threshold is retried on the next pass
 * instead of being silently lost -- preserves the deliberate at-least-once
 * delivery semantics (a duplicate reminder beats a missed one) on failure,
 * while still preventing the double-send race claimReminderThreshold() closes
 * on success. Best-effort against whatever reminders_sent holds NOW rather
 * than the claim-time snapshot, since another tier may have been claimed for
 * the same subscriber in the interim.
 *
 * SEC-96: the open lease row is retired in the same batch, not deleted:
 * claimed_at goes to 0 and completed_at stays NULL, so the row reads as a
 * stale open claim. While the tier is out of reminders_sent that is inert
 * (nothing to drop from the pass's view, and the next claim re-opens the row
 * via ON CONFLICT). If something later puts the tier back without a send --
 * restoreFirmLicenseAfterLostEdit() restoring prior.reminders_sent is the
 * known case -- the retired row makes it recoverable on the next pass instead
 * of reading as completed. If this whole call throws (and the caller's
 * last-resort retry is swallowed), the lease stays open and ages out the same
 * way.
 */
export async function unclaimReminderThreshold(db: D1Database, subscriberId: string, thresholdDays: number): Promise<void> {
  const row = await db
    .prepare("SELECT reminders_sent FROM subscribers WHERE id = ?1")
    .bind(subscriberId)
    .first<{ reminders_sent: string }>();
  if (!row) return;
  const sent: number[] = JSON.parse(row.reminders_sent);
  const next = sent.filter((t) => t !== thresholdDays);
  if (next.length !== sent.length) {
    await db.batch([
      db.prepare("UPDATE subscribers SET reminders_sent = ?1 WHERE id = ?2").bind(JSON.stringify(next), subscriberId),
      db
        .prepare(
          `UPDATE reminder_claims SET claimed_at = 0
           WHERE subscriber_id = ?1 AND threshold_days = ?2 AND completed_at IS NULL
             AND cycle = (SELECT cycle FROM subscribers WHERE id = ?1)`
        )
        .bind(subscriberId, thresholdDays),
    ]);
  }
}

/**
 * store.py:339 `all_confirmed_active()` -- subscribers eligible for
 * reminder scheduling: confirmed, not stopped. Not called from any Phase-1
 * route (no scheduler exists yet) -- ported for the same Phase-2
 * drop-in-readiness reason as `markReminderSent()` above.
 *
 * PR6-B (AuditLab, 2026-10-02, migration 0086): `paused_at IS NULL` added.
 * Without it, a firm that accumulated staff during the (now-capped-at-35,
 * previously unbounded) 14-day trial window kept every one of them on
 * full reminder service forever past trial end -- this is the fix for
 * exactly that: a staff member the roster-pause picker has paused is
 * never eligible here, firm-tier-blind (this query has no firm_id filter
 * at all -- it is the one place every firm's reminders funnel through).
 */
export async function allConfirmedActive(db: D1Database): Promise<SubscriberRow[]> {
  const { results } = await db
    .prepare("SELECT * FROM subscribers WHERE status = ?1 AND paused_at IS NULL")
    .bind(STATUS_CONFIRMED)
    .all<SubscriberRow>();
  return results;
}

// ---------------------------------------------------------------------------
// Drip course (2026-08-08, roadmap #34, migration 0049). A free renewal-
// reminder email course for confirmed free-tier subscribers who haven't
// converted to a paying firm account. Identity here is the EMAIL, not a
// `subscribers` row -- same reasoning individual_accounts/firm_leads already
// established for cross-cutting per-person concepts (one person can have
// several `subscribers` rows, one per state/license tracked).
// ---------------------------------------------------------------------------

export interface DripCourseEnrollmentRow {
  id: string;
  email_normalized: string;
  email: string;
  first_name: string | null;
  state_slug: string | null;
  started_at: string;
  steps_sent: string;
  opted_out_at: string | null;
  unsubscribe_token: string;
  created_at: string;
}

export interface DripCourseLead {
  email: string;
  first_name: string | null;
  state_slug: string;
}

/**
 * Eligible = confirmed, free-tier (firm_id IS NULL), not already enrolled,
 * not already running a firm (checked against BOTH firms.admin_email and
 * firm_members.email -- a person can convert as either), and not
 * permanently suppressed. `LIMIT` bounds each pass so a large backlog on
 * first deploy doesn't try to enroll everyone in one burst -- mirrors the
 * reminder pass's own per-pass bounding.
 *
 * `GROUP BY` collapses a person's multiple `subscribers` rows (one per
 * state/license tracked) to one lead -- state_slug is taken from whichever
 * row sorts first, which is an arbitrary but harmless choice (the drip
 * course's own personalization is a nice-to-have, not a correctness-
 * critical fact).
 */
export async function findEligibleDripCourseLeads(db: D1Database, limit: number): Promise<DripCourseLead[]> {
  const { results } = await db
    .prepare(
      `SELECT s.email AS email, s.first_name AS first_name, s.state_slug AS state_slug
       FROM subscribers s
       WHERE s.status = ?1
         AND s.firm_id IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM drip_course_enrollments d WHERE d.email_normalized = LOWER(TRIM(s.email))
         )
         AND NOT EXISTS (
           SELECT 1 FROM firms f WHERE LOWER(TRIM(f.admin_email)) = LOWER(TRIM(s.email))
         )
         AND NOT EXISTS (
           SELECT 1 FROM firm_members m WHERE LOWER(TRIM(m.email)) = LOWER(TRIM(s.email))
         )
       GROUP BY LOWER(TRIM(s.email))
       LIMIT ?2`
    )
    .bind(STATUS_CONFIRMED, limit)
    .all<DripCourseLead>();
  const leads: DripCourseLead[] = [];
  for (const r of results) {
    // isPermanentlySuppressed() isn't expressible as a single SQL predicate
    // (it compares timestamps across rows) -- checked per-candidate here,
    // same as every other caller of this function has to.
    if (!(await isPermanentlySuppressed(db, r.email))) leads.push(r);
  }
  return leads;
}

/** `INSERT ... ON CONFLICT DO NOTHING` -- idempotent, so a caller never has
 * to pre-check whether a lead is already enrolled (findEligibleDripCourseLeads()
 * already excludes existing enrollments, but this stays safe under a
 * concurrent pass too, same belt-and-suspenders posture as elsewhere). */
export async function enrollDripCourseLead(db: D1Database, lead: DripCourseLead): Promise<void> {
  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO drip_course_enrollments
         (id, email_normalized, email, first_name, state_slug, started_at, steps_sent, opted_out_at, unsubscribe_token, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, '[]', NULL, ?7, ?6)
       ON CONFLICT (email_normalized) DO NOTHING`
    )
    .bind(newToken(), normalizeEmail(lead.email), lead.email, lead.first_name, lead.state_slug, now, newToken())
    .run();
}

export async function listActiveDripCourseEnrollments(db: D1Database): Promise<DripCourseEnrollmentRow[]> {
  const { results } = await db
    .prepare("SELECT * FROM drip_course_enrollments WHERE opted_out_at IS NULL")
    .all<DripCourseEnrollmentRow>();
  return results;
}

/** Same optimistic-concurrency shape as claimReminderThreshold(): the
 * UPDATE only applies if steps_sent still equals the exact JSON string the
 * caller read earlier in its own pass, so two overlapping passes can't
 * double-send the same step. */
export async function claimDripCourseStep(
  db: D1Database,
  enrollmentId: string,
  previousStepsSentJson: string,
  step: number
): Promise<boolean> {
  const sent: number[] = JSON.parse(previousStepsSentJson || "[]");
  if (sent.includes(step)) return false;
  const next = JSON.stringify([...sent, step]);
  const result = await db
    .prepare("UPDATE drip_course_enrollments SET steps_sent = ?1 WHERE id = ?2 AND steps_sent = ?3")
    .bind(next, enrollmentId, previousStepsSentJson)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

/** Reverts a claimDripCourseStep() claim after a failed send, mirroring
 * unclaimReminderThreshold()'s own at-least-once-delivery reasoning. */
export async function unclaimDripCourseStep(db: D1Database, enrollmentId: string, step: number): Promise<void> {
  const row = await db
    .prepare("SELECT steps_sent FROM drip_course_enrollments WHERE id = ?1")
    .bind(enrollmentId)
    .first<{ steps_sent: string }>();
  if (!row) return;
  const sent: number[] = JSON.parse(row.steps_sent);
  const next = sent.filter((s) => s !== step);
  if (next.length !== sent.length) {
    await db.prepare("UPDATE drip_course_enrollments SET steps_sent = ?1 WHERE id = ?2").bind(JSON.stringify(next), enrollmentId).run();
  }
}

/** Idempotent, mirrors store.stop()'s own repeat-visit posture (a scanner
 * re-hitting the unsubscribe link must not error). */
export async function stopDripCourseByToken(db: D1Database, token: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT id, opted_out_at FROM drip_course_enrollments WHERE unsubscribe_token = ?1")
    .bind(token)
    .first<{ id: string; opted_out_at: string | null }>();
  if (!row) return false;
  if (row.opted_out_at) return true;
  await db.prepare("UPDATE drip_course_enrollments SET opted_out_at = ?1 WHERE id = ?2").bind(nowIso(), row.id).run();
  return true;
}

// ---------------------------------------------------------------------------
// Rule-change alerts (2026-08-08, roadmap #9/#319, migration 0050). Wires
// two systems that already existed independently: the reg_change_events.json
// feed /rule-changes/ and the dashboard calendar already publish, and the
// reminder engine's own email-sending machinery -- no new data collection.
// Proactively alerts the firm ADMIN (not staff directly) when a new rule
// change touches a state their roster is actually licensed in, preserving
// the existing human-in-the-loop "Notify staff in this state" button as the
// admin's own next step, not something this bypasses.
// ---------------------------------------------------------------------------

/**
 * Firms eligible for a proactive alert about ONE event: alerts enabled,
 * active firm status, at least one roster license in `stateSlug` that isn't
 * opted out (same "opted_out" definition index.ts's firmLicenseStatus()
 * uses: status='stopped' AND stop_reason='unsubscribed' -- pending/needs-
 * attention staff still count, mirroring the existing admin-triggered
 * notify flow's own reasoning that a rule change isn't about any one
 * staffer's deadline status), and not already notified about this exact
 * `eventId` (firm_rule_change_notifications).
 */
export async function findFirmsEligibleForRuleChangeAlert(db: D1Database, stateSlug: string, eventId: string, limit: number): Promise<FirmRow[]> {
  const { results } = await db
    .prepare(
      `SELECT f.* FROM firms f
       WHERE f.status = 'active'
         AND f.rule_change_alerts_enabled = 1
         AND EXISTS (
           SELECT 1 FROM subscribers s
           WHERE s.firm_id = f.id AND s.state_slug = ?1
             AND NOT (s.status = ?2 AND s.stop_reason = 'unsubscribed')
         )
         AND NOT EXISTS (
           SELECT 1 FROM firm_rule_change_notifications n WHERE n.firm_id = f.id AND n.event_id = ?3
         )
       LIMIT ?4`
    )
    .bind(stateSlug, STATUS_STOPPED, eventId, limit)
    .all<FirmRow>();
  return results;
}

/** Claim-before-send, same shape as claimReminderThreshold()/
 * claimDripCourseStep(): the UNIQUE(firm_id, event_id) constraint means a
 * concurrent pass's INSERT loses the race and this returns false, so the
 * event is not claimed twice. */
export async function claimRuleChangeNotification(db: D1Database, firmId: string, eventId: string): Promise<boolean> {
  const result = await db
    .prepare(
      `INSERT INTO firm_rule_change_notifications (id, firm_id, event_id, notified_at) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT (firm_id, event_id) DO NOTHING`
    )
    .bind(newToken(), firmId, eventId, nowIso())
    .run();
  return (result.meta.changes ?? 0) > 0;
}

/** Reverts a claimRuleChangeNotification() claim after a failed send, same
 * at-least-once-delivery reasoning as unclaimReminderThreshold()/
 * unclaimDripCourseStep(). */
export async function unclaimRuleChangeNotification(db: D1Database, firmId: string, eventId: string): Promise<void> {
  await db.prepare(`DELETE FROM firm_rule_change_notifications WHERE firm_id = ?1 AND event_id = ?2`).bind(firmId, eventId).run();
}

export async function setFirmRuleChangeAlertsEnabled(db: D1Database, firmId: string, enabled: boolean): Promise<void> {
  await db.prepare(`UPDATE firms SET rule_change_alerts_enabled = ?1 WHERE id = ?2`).bind(enabled ? 1 : 0, firmId).run();
}

/** migration 0061 (roadmap #151 Phase 5). Same shape as
 * setFirmRuleChangeAlertsEnabled() above. */
export async function setFirmAdminDigestEnabled(db: D1Database, firmId: string, enabled: boolean): Promise<void> {
  await db.prepare(`UPDATE firms SET admin_digest_enabled = ?1 WHERE id = ?2`).bind(enabled ? 1 : 0, firmId).run();
}

/** AuditLab UNSUB-2 (migration 0062). Backs the new unauthenticated
 * GET /firm-admin-unsubscribe route -- same shape as looking a subscriber
 * up by unsubscribe_token, just against firms.admin_unsubscribe_token. */
export async function findFirmByAdminUnsubscribeToken(db: D1Database, token: string): Promise<FirmRow | null> {
  const row = await db.prepare(`SELECT * FROM firms WHERE admin_unsubscribe_token = ?1`).bind(token).first<FirmRow>();
  return row ?? null;
}

/**
 * migration 0007. A firm_leads row -- NOT a subscriber. This table has no
 * confirm/unsubscribe/renewed lifecycle at all: it just records that someone
 * expressed interest in the firm dashboard's early-access list via the
 * /for-firms/ page's POST /api/firm/lead form (index.ts's handleFirmLead()).
 */
export interface FirmLeadRow {
  id: string;
  email: string;
  firm_name: string | null;
  staff_count_hint: string | null;
  created_at: string;
  converted_at: string | null;
}

export interface AddFirmLeadInput {
  email: string;
  firmName: string | null;
  staffCountHint: string | null;
}

/**
 * Inserts a firm_leads row. Deliberately no dedupe/cooldown/resend logic --
 * unlike addPending() (the subscribers table this deliberately does NOT
 * reuse), a lead isn't a consent record and sends nobody anything, so there
 * is no mail-bombing vector a repeat submission from the same email could
 * open; the caller's rate limiter (index.ts's handleFirmLead(), same
 * checkRateLimit() bucket pattern as handleSubscribe()) is what actually
 * bounds submission volume. sanitizeFreeText() is called here independently
 * of index.ts's own validation, same defense-in-depth rationale as
 * addPending()'s re-call of sanitizeFirstName() above -- a future caller
 * that forgets to validate still can't smuggle an oversized or
 * non-printable value into storage.
 */
export async function addFirmLead(db: D1Database, input: AddFirmLeadInput): Promise<FirmLeadRow> {
  const record: FirmLeadRow = {
    id: newToken(),
    email: input.email,
    firm_name: sanitizeFreeText(input.firmName, MAX_FIRM_NAME_LEN),
    staff_count_hint: sanitizeFreeText(input.staffCountHint, MAX_STAFF_COUNT_HINT_LEN),
    created_at: nowIso(),
    converted_at: null,
  };
  await db
    .prepare(
      `INSERT INTO firm_leads (id, email, firm_name, staff_count_hint, created_at, converted_at)
       VALUES (?1,?2,?3,?4,?5,?6)`
    )
    .bind(
      record.id,
      record.email,
      record.firm_name,
      record.staff_count_hint,
      record.created_at,
      record.converted_at
    )
    .run();
  return record;
}

// ---------------------------------------------------------------------------
// migration 0008 -- firm accounts + login/session auth. This is the repo's
// FIRST real login system (everything above this line is capability-URL
// tokens, never a login) -- see index.ts's requireFirmSession() for the one
// place every firm-scoped route MUST call to enforce firm_id ownership, and
// this migration's own SQL file for the hashing-convention rationale.
// ---------------------------------------------------------------------------

export interface FirmRow {
  id: string;
  name: string;
  admin_email: string;
  // migration 0020: optional, collected at signup, used only to personalize
  // outbound emails ("Hi Sarah" instead of a generic greeting) -- never
  // required, never validated as a real legal name.
  admin_name: string | null;
  plan_tier: string;
  status: string;
  created_at: string;
  // migration 0010 (auth suite). ALL nullable: a firm that signs in only
  // via the emailed link, or only via SSO, legitimately has no password.
  // Callers must treat null as "no password set", never as an error.
  password_hash: string | null;
  password_salt: string | null;
  password_algo: string | null;
  password_iterations: number | null;
  password_rounds: number | null;
  password_updated_at: string | null;
  // migration 0018 (paid tiers). Both nullable: a pilot firm that has never
  // reached checkout has neither.
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  // migration 0021 (self-serve cancellation). cancel_at_period_end is
  // display/UI state only -- plan_tier (and therefore real access) never
  // changes until Stripe's own customer.subscription.deleted webhook fires
  // at the actual period end. current_period_end is null until a cancel or
  // resume call has actually run at least once.
  cancel_at_period_end: number;
  current_period_end: string | null;
  // migration 0024 (Task #27): a shared public/sandbox account. See that
  // migration's own docstring -- blocks self-serve in-session password
  // changes and SSO linking, NOT the emailed password-reset path.
  demo_locked: number;
  // migration 0079 (Orchestrator ruling, 2026-09-23): synthetic operator
  // test data, excluded from every real send path exactly like demo_locked
  // -- see FirmBasicInfo.is_test_tenant's own comment for why this is a
  // separate column, never demo_locked reused.
  is_test_tenant: number;
  // migration 0026 (Task #3). Null unless deletion has been requested; once
  // set, requestFirmDeletion() has already flipped status to
  // FIRM_STATUS_DELETED, so these three are otherwise inert (nothing reads
  // them to make an access decision -- status already did that).
  deletion_requested_at: string | null;
  deletion_survey_reason: string | null;
  deletion_survey_detail: string | null;
  // migration 0027 (Task #32). Both null when no refund applied.
  deletion_refund_cents: number | null;
  deletion_refund_id: string | null;
  // migration 0029 (Task #19). Null = still show the one-time post-signup
  // feature-request questionnaire; set (real submission or an explicit
  // skip) = never show it again for this firm.
  feature_questionnaire_dismissed_at: string | null;
  // migration 0030 (roadmap #28). Null = still show the guided onboarding
  // checklist; set (explicit dismiss) = never show it again for this firm.
  onboarding_checklist_dismissed_at: string | null;
  // migration 0031 (roadmap #30). Null = still auto-show the product tour on
  // next load; set (skip or finish) = never auto-show again. A voluntary
  // replay from the Account tab is client-side only and doesn't touch this.
  product_tour_dismissed_at: string | null;
  // migration 0033 (roadmap #6). Firm-level (not per-staff) -- the firm's
  // own next peer-review due date, admin-entered. Null = not tracked yet.
  peer_review_due_date: string | null;
  // migration 0038 (roadmap #19). Self-reported, optional -- routes a
  // recipient's reply to the firm instead of DeadlineRadar. Null = every
  // reminder email keeps its existing (no explicit Reply-To) behavior.
  reply_to_email: string | null;
  // migration 0039 (roadmap #23). JSON array of a SUBSET of
  // ESCALATION_THRESHOLDS_DAYS (scheduler.ts), or null for every threshold
  // (today's fixed behavior). Validated server-side on write -- see that
  // migration's own docstring for why this is a subset, not arbitrary values.
  reminder_thresholds: string | null;
  // migration 0042 (roadmap #144). Null = never prompted yet. Set whenever
  // the NPS prompt is SHOWN (answered or dismissed either way) -- see
  // shouldPromptNps()'s own docstring for the quarterly-cadence rule.
  nps_last_prompted_at: string | null;
  // migration 0044 (roadmap #56). The ISO date (validation.ts's
  // TERMS_VERSION) of the Terms text this firm accepted at signup. Null
  // for every firm created before this migration, or created via a path
  // that didn't pass it (e.g. a test helper) -- no fabricated backfill.
  tos_accepted_version: string | null;
  // migration 0045 (roadmap #11/#13/#14/#51). The firm's current primary/
  // billing contact -- a firm_members.id. Transferring ownership (#51)
  // updates this pointer; nothing about the member row itself changes.
  primary_member_id: string | null;
  // migration 0050 (roadmap #9/#319). Opt-out, defaults to 1 (enabled) --
  // see that migration's own docstring for why on-by-default is the
  // deliberate call here, not the usual "new email type defaults off."
  rule_change_alerts_enabled: number;
  // migration 0052 (roadmap #20). NULL slack_webhook_url = not connected --
  // the single source of truth read everywhere "is Slack on" matters.
  // AuditLab SLACK-1 (2026-08-09): slack_webhook_url is AES-GCM encrypted
  // at rest (migration 0056), same primitive and contextId=firm-id
  // convention as slack_access_token_encrypted already used -- a webhook
  // URL is itself a live bearer credential (possession alone posts to that
  // channel), not just an address. Never serialized to the client, same
  // posture as password_hash.
  slack_webhook_url: string | null;
  slack_webhook_url_iv: string | null;
  slack_access_token_encrypted: string | null;
  slack_access_token_iv: string | null;
  slack_team_name: string | null;
  slack_channel_name: string | null;
  // migration 0053 (roadmap #21), encrypted per SLACK-1/migration 0056 --
  // same reasoning as slack_webhook_url above, arguably more acute here
  // since this is the ONLY credential Teams has (no OAuth access token).
  // NULL = not connected. Never serialized to the client.
  teams_webhook_url: string | null;
  teams_webhook_url_iv: string | null;
  // migration 0058 (roadmap #31), rotated per migration 0059 (referral v2,
  // 2026-08-09). NULL until this firm's first paid invoice -- minted (and
  // re-minted on every subsequent paid invoice, each time replacing the
  // prior value) by store.mintReferralCode(), called only from
  // handleStripeWebhook's invoice.created branch. Never written at
  // createFirm() time, never lazily generated on a dashboard touch.
  referral_code: string | null;
  // Use-counter for the CURRENT referral_code above -- reset to 0 every
  // time mintReferralCode() rotates the code. Capped at 10 by
  // incrementReferralCodeUse()'s atomic conditional UPDATE.
  referral_code_uses: number;
  // The referrer firm's own id, set ONLY at createFirm() time from a valid,
  // non-self referral_code -- no code path updates this after signup.
  referred_by_firm_id: string | null;
  // Null until THIS firm's own one-time referred-checkout discount has
  // been spent -- set UNCONDITIONALLY the moment this firm's first paid
  // checkout completes, regardless of whether the referrer turns out to
  // be reward-eligible (see claimReferralReward()'s own docstring; a
  // firm-scoped marker rather than one on the referrer's row because
  // referrals are uncapped). The idempotency guard against a webhook
  // redelivery, a concurrent double-checkout race, or an unrelated later
  // re-checkout re-requesting the discount.
  referral_reward_applied_at: string | null;
  // Null until the REFERRER actually received a Stripe discount because
  // of THIS firm's conversion -- deliberately separate from
  // referral_reward_applied_at above (see migration 0058's own
  // docstring for why conflating the two would overcount the dashboard's
  // reward count). Read by countRewardedReferrals().
  referrer_rewarded_at: string | null;
  // migration 0084 (Orchestrator ruling, 2026-10-02): set by
  // hardDeleteExpiredFirms() ONLY when a referee's referred_by_firm_id is
  // about to be nulled (its referrer was just hard-deleted) AND
  // referral_reward_applied_at is still null (the discount hasn't been
  // spent yet) -- preserves the entitlement independently of the
  // attribution pointer that's about to disappear. handleFirmBillingCheckout
  // honors this the same as referred_by_firm_id. Never set any other way.
  referral_discount_pending: number;
  // Self-referral fraud check (matched against a NEW signup's own IP) --
  // same raw-IP-for-fraud-evidence precedent as migration 0057's
  // consent_ip. Null for any firm created before this migration.
  signup_ip: string | null;
  // migration 0060 (roadmap #153, "usage-boxed trial"). Lifetime counter of
  // how many POST /firm/mobility/check calls a MULTI-person free-tier firm
  // has spent against its 3-query trial budget -- see
  // requireFirmSessionAndPaidTier()'s own docstring in index.ts. Never
  // resets, no expiry. Capped by incrementMobilityTrialUse()'s atomic
  // conditional UPDATE, same shape as referral_code_uses above. A solo
  // free firm or a paid firm never reads or increments this -- 0 forever.
  mobility_trial_uses: number;
  // migration 0061 (roadmap #151 Phase 5). Opt-out, defaults to 1 (enabled)
  // for an eligible firm -- same on-by-default reasoning as
  // rule_change_alerts_enabled above (the closest existing precedent: the
  // only other email that bundles roster-wide state to firm.admin_email).
  admin_digest_enabled: number;
  // migration 0062 (AuditLab UNSUB-2). One persistent, never-rotating
  // per-firm token backing the List-Unsubscribe header on
  // buildRuleChangeAdminAlertEmail/buildAdminDigestEmail -- same
  // never-expires-by-design reasoning as subscribers.unsubscribe_token.
  // Always non-null in practice: every existing firm was backfilled by
  // migration 0062 itself, and createFirm() sets it on every new row.
  admin_unsubscribe_token: string;
  // migration 0085 (PR6, 2026-10-02). Which Stripe Price cadence a paid
  // firm is actually on -- see that migration's own comment for why this
  // is metadata-sourced at webhook time, never inferred from the Price id.
  billing_interval: string;
  // migration 0085 (PR6, 2026-10-02). Set once at signup to created_at+14d,
  // never reset -- see that migration's own comment. Null for any firm
  // created before this migration (no retroactive grant).
  trial_ends_at: string | null;
  // migration 0086 (PR6 round 2, 2026-10-02). Null = the admin has never
  // explicitly picked which staff stay active past an over-cap trial end;
  // reconcileRosterPauseState() applies its own earliest-added default and
  // may keep re-applying it. Non-null = set the moment setRosterActivePicks()
  // is first called -- reconciliation then only acts within that choice.
  active_staff_choice_at: string | null;
  // migration 0087 (PR6-B, 2026-10-02). One-time notice markers -- see that
  // migration's own comment for why these are per-firm timestamps, not a
  // shared month-keyed claim table.
  trial_ending_soon_notified_at: string | null;
  roster_paused_notified_at: string | null;
}

export interface FirmLoginTokenRow {
  id: string;
  firm_id: string;
  token_hash: string;
  created_at: string;
  expires_at: string;
  used_at: string | null;
  /** migration 0045; absent on rows written before it. Every token issued
   * going forward always sets this -- see createLoginToken()'s own
   * comment. */
  member_id?: string | null;
  /** migration 0013. Optional on the TYPE because rows written before that
   * migration predate the column; normalizeLoginTokenPurpose() turns any
   * absent/unrecognised value into the safe "login" default. */
  purpose?: string;
  /** migration 0022. Only ever set (and only ever meaningful) when
   * purpose === "email_change" -- see createLoginToken()'s own comment. */
  pending_new_email?: string | null;
}

export interface FirmSessionRow {
  /** migration 0014; absent on rows written before it. */
  password_reset_authorized?: number | null;
  id: string;
  firm_id: string;
  session_token_hash: string;
  created_at: string;
  expires_at: string;
  last_seen_at: string;
  /** migration 0045. Nullable on the TYPE only for pre-0045 rows the
   * migration's own backfill already resolved -- every row read through
   * verifySession() is required to have one (see that function's INNER
   * JOIN on firm_members). */
  member_id?: string | null;
}

/**
 * migration 0045 (roadmap #11/#13/#14/#51): one row per person who can sign
 * into a firm, each with their own credentials and a role. See that
 * migration's own docstring for the full "why" -- firms.admin_email/
 * password_* stay in place for backward compatibility (billing/Stripe
 * correspondence, every existing outbound-email call site) but a session
 * is now attributed to a SPECIFIC member, not just a firm.
 */
export type FirmMemberRole = "partner" | "office_manager" | "staff";

export interface FirmMemberRow {
  id: string;
  firm_id: string;
  email: string;
  name: string | null;
  role: FirmMemberRole;
  password_hash: string | null;
  password_salt: string | null;
  password_algo: string | null;
  password_iterations: number | null;
  password_rounds: number | null;
  password_updated_at: string | null;
  invited_at: string;
  invited_by_member_id: string | null;
  joined_at: string | null;
  removed_at: string | null;
  created_at: string;
  // migration 0047 (roadmap #53). NULL = 2FA not enrolled. The secret is
  // ENCRYPTED, not hashed (unlike a password, TOTP needs the secret back
  // to compute the current code) -- see worker/src/totp.ts's own
  // docstring. totp_secret_iv is the per-row random AES-GCM IV, never
  // derived from the key alone.
  totp_secret_encrypted: string | null;
  totp_secret_iv: string | null;
  totp_enrolled_at: string | null;
  // migration 0048 (AuditLab 2FA-1, MEDIUM): the RFC 6238 Section 5.2
  // replay-prevention floor -- see claimFirmMemberTotpTimestep()'s
  // own docstring below.
  totp_last_used_timestep: number | null;
}

export interface CreateFirmMemberInput {
  firmId: string;
  email: string;
  name?: string | null;
  role: FirmMemberRole;
  invitedByMemberId?: string | null;
  /** Set only for the very first (backfilled/signup-created) partner, who
   * is active from the moment the firm exists -- every INVITED member
   * starts with joined_at unset (an outstanding invite) until they
   * actually sign in once. */
  alreadyJoined?: boolean;
}

/** Re-sanitizes name independently of the request-layer validation in
 * index.ts, same defense-in-depth posture as createFirm()'s own re-call of
 * sanitizeFreeText() above. */
export async function createFirmMember(db: D1Database, input: CreateFirmMemberInput): Promise<{ id: string }> {
  const id = newToken();
  const name = sanitizeFreeText(input.name ?? null, MAX_ADMIN_NAME_LEN);
  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO firm_members (id, firm_id, email, name, role, invited_at, invited_by_member_id, joined_at, created_at)
       VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)`
    )
    .bind(
      id,
      input.firmId,
      input.email.trim(),
      name,
      input.role,
      now,
      input.invitedByMemberId ?? null,
      input.alreadyJoined ? now : null,
      now
    )
    .run();
  return { id };
}

/** Mirrors findFirmByAdminEmail()'s own normalization/no-index reasoning --
 * firm_members is expected to stay just as small as firms itself. Excludes
 * soft-removed members, same as the migration's own partial unique index. */
export async function findFirmMemberByEmail(db: D1Database, email: string): Promise<FirmMemberRow | null> {
  const normalized = normalizeEmail(email);
  const row = await db
    .prepare(`SELECT * FROM firm_members WHERE LOWER(TRIM(email)) = ?1 AND removed_at IS NULL LIMIT 1`)
    .bind(normalized)
    .first<FirmMemberRow>();
  return row ?? null;
}

/** AuditLab MEMBER-1 (LOW, 2026-08-07): firmId is REQUIRED and bound into
 * the WHERE clause -- every current caller already has it in scope and
 * already double-checks `target.firm_id === session.firmId` itself, so
 * this was "not exploitable today," but it was the exact unguarded-
 * primitive shape that's decayed 5 times already in this codebase
 * (SEC-1/RETAIN-1/DEMO-4/DEMO-5) the moment a future caller forgets the
 * check. A mismatched firmId now returns null from the query itself,
 * not from an easy-to-omit caller-side comparison. */
export async function getFirmMemberById(db: D1Database, firmId: string, memberId: string): Promise<FirmMemberRow | null> {
  const row = await db
    .prepare(`SELECT * FROM firm_members WHERE id = ?1 AND firm_id = ?2 AND removed_at IS NULL`)
    .bind(memberId, firmId)
    .first<FirmMemberRow>();
  return row ?? null;
}

/** Active (non-removed) members for a firm's own "Team" panel, ordered so a
 * newly-invited member reads naturally at the bottom of the list. */
export async function listFirmMembers(db: D1Database, firmId: string): Promise<FirmMemberRow[]> {
  const { results } = await db
    .prepare(`SELECT * FROM firm_members WHERE firm_id = ?1 AND removed_at IS NULL ORDER BY created_at ASC`)
    .bind(firmId)
    .all<FirmMemberRow>();
  return results;
}

/** How many ACTIVE partners a firm has -- the guard every role-change/
 * removal call site uses to refuse leaving a firm with zero partners (the
 * same "can't lock yourself out" posture the single-admin model has always
 * had implicitly, made explicit now that a firm can have more than one
 * person and one of them could otherwise demote/remove the last one). */
export async function countActivePartners(db: D1Database, firmId: string): Promise<number> {
  const row = await db
    .prepare(`SELECT COUNT(*) AS n FROM firm_members WHERE firm_id = ?1 AND role = 'partner' AND removed_at IS NULL`)
    .bind(firmId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/** AuditLab MEMBER-1: firmId bound into the WHERE clause, same reasoning
 * as getFirmMemberById() above. */
export async function updateFirmMemberRole(db: D1Database, firmId: string, memberId: string, role: FirmMemberRole): Promise<void> {
  await db.prepare(`UPDATE firm_members SET role = ?1 WHERE id = ?2 AND firm_id = ?3`).bind(role, memberId, firmId).run();
}

/** Soft-delete only -- keeps history for #51's "transfer keeps history"
 * requirement, matching this codebase's existing soft-delete convention
 * (cpe_entries.deleted_at etc.). Callers MUST check countActivePartners()
 * first if this could remove the firm's last partner; this function does
 * not re-check (same "caller validates, store executes" split as
 * setFirmPassword() above). AuditLab MEMBER-1: firmId bound into the WHERE
 * clause, same reasoning as getFirmMemberById() above. */
export async function removeFirmMember(db: D1Database, firmId: string, memberId: string): Promise<void> {
  await db.prepare(`UPDATE firm_members SET removed_at = ?1 WHERE id = ?2 AND firm_id = ?3`).bind(nowIso(), memberId, firmId).run();
}

export async function setFirmMemberEmail(db: D1Database, memberId: string, newEmail: string): Promise<boolean> {
  try {
    await db.prepare(`UPDATE firm_members SET email = ?1 WHERE id = ?2`).bind(newEmail.trim(), memberId).run();
    return true;
  } catch (err) {
    if (err instanceof Error && err.message.includes("idx_firm_members_email_unique")) {
      return false;
    }
    throw err;
  }
}

/** PREVENT-1 (AuditLab, 2026-08-20): returns whether a row was actually
 * written, same meta.changes-as-authority discipline as
 * setFirmMemberTotpSecret()/claimFirmMemberTotpTimestep() above -- not
 * because a password SET has a "first writer wins" invariant to guard (it
 * doesn't; overwriting is the intended behavior on every call), but
 * because the previous `Promise<void>` signature gave a caller no way to
 * detect the one real failure mode: memberId no longer exists (removed
 * concurrently between the caller's own read and this write). Silently
 * "succeeding" at nothing is exactly the silent-no-op shape this
 * codebase's own incident history keeps finding real bugs in. */
export async function setFirmMemberPassword(
  db: D1Database,
  memberId: string,
  record: { algo: string; salt: string; iterations: number; rounds: number; hash: string }
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE firm_members
          SET password_hash = ?1, password_salt = ?2, password_algo = ?3,
              password_iterations = ?4, password_rounds = ?5, password_updated_at = ?6
        WHERE id = ?7`
    )
    .bind(record.hash, record.salt, record.algo, record.iterations, record.rounds, nowIso(), memberId)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

/** Marks a joined_at on first-ever successful login -- mirrors
 * hasAnyFirmSession()'s "first-ever session" signal, but per-member (an
 * invited member's FIRST successful sign-in is when the invite is
 * genuinely accepted, not just issued). No-op if already set. */
export async function markFirmMemberJoined(db: D1Database, memberId: string): Promise<void> {
  await db
    .prepare(`UPDATE firm_members SET joined_at = ?1 WHERE id = ?2 AND joined_at IS NULL`)
    .bind(nowIso(), memberId)
    .run();
}

// ---------------------------------------------------------------------------
// Two-factor authentication (2026-08-07, roadmap #53, migration 0047).
// Encryption/decryption of the secret itself lives in totp.ts (needs the
// TOTP_ENCRYPTION_KEY env secret, which store.ts functions deliberately
// never receive -- same separation password.ts's pepper-taking functions
// vs. store.ts's plain column reads/writes already established). These
// functions only ever handle the already-encrypted blob.
// ---------------------------------------------------------------------------

/** Persists an already-encrypted secret (see totp.ts's encryptTotpSecret())
 * and marks enrollment complete. Called only after the caller has already
 * verified a real code against this exact secret -- this function itself
 * does not verify anything, same "caller validates, store executes" split
 * as setFirmPassword(). `confirmedTimestep` (totp.ts's verifyTotp() return
 * value for the code that just proved enrollment) seeds
 * totp_last_used_timestep immediately -- AuditLab 2FA-1: without this, the
 * exact code that completed enrollment would still be replayable against
 * /firm/2fa/verify for the rest of its validity window. */
export async function setFirmMemberTotpSecret(
  db: D1Database,
  memberId: string,
  encryptedSecret: string,
  iv: string,
  confirmedTimestep: number
): Promise<boolean> {
  // 2FA-2 review follow-up (confirmed pre-existing race): the handler's
  // `if (member.totp_enrolled_at)` guard was the last non-atomic
  // check-then-act in the TOTP family -- two concurrent enroll-confirms
  // with DIFFERENT secrets both passed it off stale reads, both returned
  // 200, and the loser's backup codes stayed live as a second credential.
  // Same cure as claimFirmMemberTotpTimestep(): the not-already-enrolled
  // condition lives in the WHERE, meta.changes is the authority, and the
  // caller must treat false as "someone else enrolled first".
  const result = await db
    .prepare(
      `UPDATE firm_members SET totp_secret_encrypted = ?1, totp_secret_iv = ?2, totp_enrolled_at = ?3, totp_last_used_timestep = ?4 WHERE id = ?5 AND totp_enrolled_at IS NULL`
    )
    .bind(encryptedSecret, iv, nowIso(), confirmedTimestep, memberId)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

/** Disables 2FA -- nulls all four columns. Callers should also delete
 * this member's backup codes (deleteFirmMemberBackupCodes() below); kept
 * as two calls rather than one, matching this codebase's existing
 * "removal is the caller's explicit sequence, not one hidden cascade"
 * posture elsewhere (e.g. hardDeleteExpiredFirms()'s own table-by-table
 * loop). */
/** PREVENT-1 (AuditLab, 2026-08-20): returns whether a row was actually
 * cleared -- see setFirmMemberPassword()'s docstring for why (the same
 * "caller has no way to detect the row vanished" gap, applied here). */
export async function clearFirmMemberTotpSecret(db: D1Database, memberId: string): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE firm_members SET totp_secret_encrypted = NULL, totp_secret_iv = NULL, totp_enrolled_at = NULL, totp_last_used_timestep = NULL WHERE id = ?1`
    )
    .bind(memberId)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

/**
 * migration 0048 (AuditLab 2FA-1, MEDIUM, 2026-08-07; made atomic for
 * 2FA-2, 2026-08-14): advances the RFC 6238 Section 5.2 replay-prevention
 * floor -- the counter (totp.ts's verifyTotp() return value) most recently
 * accepted for this member -- and returns whether THIS call is the one
 * that claimed it.
 *
 * 2FA-2: the original shape ("caller checks the floor it read earlier,
 * then this function blindly persists") was a non-atomic read-check-write:
 * two concurrent verify calls holding distinct pending tokens and the same
 * code both read the stale floor, both passed the caller-side check, and
 * both signed in from one code. The check now lives INSIDE the UPDATE's
 * WHERE clause, so D1 executes check-and-advance as one statement; the
 * loser's UPDATE matches zero rows and it must treat the code as spent.
 * Same conditional-write/meta.changes pattern consumeFirmMemberBackupCode()
 * already uses. Callers may still pre-check the floor they read as a cheap
 * fast-path reject, but the return value of this function is the ONLY
 * authority on whether the code was accepted.
 */
export async function claimFirmMemberTotpTimestep(db: D1Database, memberId: string, timestep: number): Promise<boolean> {
  // 2FA-2 review follow-up: a NULL/non-integer bind would make the WHERE's
  // first disjunct match a NULL-floor row, "advance" it to NULL, and return
  // true having claimed nothing -- the one fail-OPEN direction this function
  // has. Unreachable through today's callers (both guard matchedCounter !==
  // null), but this function is the authority and must not depend on them.
  if (!Number.isInteger(timestep)) return false;
  const result = await db
    .prepare(
      `UPDATE firm_members SET totp_last_used_timestep = ?1 WHERE id = ?2 AND (totp_last_used_timestep IS NULL OR totp_last_used_timestep < ?1)`
    )
    .bind(timestep, memberId)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

/** Bulk-inserts a freshly generated set of backup-code HASHES (never the
 * raw codes -- those are shown to the member exactly once, at enrollment,
 * and never stored). Deletes any PRIOR set first -- re-enrolling (or
 * regenerating codes) invalidates the old set outright rather than
 * accumulating across enrollments. */
export async function createFirmMemberBackupCodes(db: D1Database, memberId: string, codeHashes: string[]): Promise<void> {
  await db.prepare(`DELETE FROM firm_member_backup_codes WHERE member_id = ?1`).bind(memberId).run();
  const now = nowIso();
  for (const codeHash of codeHashes) {
    await db
      .prepare(`INSERT INTO firm_member_backup_codes (id, member_id, code_hash, used_at, created_at) VALUES (?1,?2,?3,NULL,?4)`)
      .bind(newToken(), memberId, codeHash, now)
      .run();
  }
}

export async function deleteFirmMemberBackupCodes(db: D1Database, memberId: string): Promise<void> {
  await db.prepare(`DELETE FROM firm_member_backup_codes WHERE member_id = ?1`).bind(memberId).run();
}

/** Redeems ONE unused backup code matching the given hash. Conditional
 * UPDATE (used_at IS NULL), same "two concurrent redemptions cannot both
 * succeed" pattern as verifyAndConsumeLoginToken() -- a backup code is a
 * genuine bearer credential once known, worth the same single-use
 * guarantee. Returns true only if a row was actually consumed. */
export async function consumeFirmMemberBackupCode(db: D1Database, memberId: string, codeHash: string): Promise<boolean> {
  const result = await db
    .prepare(`UPDATE firm_member_backup_codes SET used_at = ?1 WHERE member_id = ?2 AND code_hash = ?3 AND used_at IS NULL`)
    .bind(nowIso(), memberId, codeHash)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

export async function countUnusedFirmMemberBackupCodes(db: D1Database, memberId: string): Promise<number> {
  const row = await db
    .prepare(`SELECT COUNT(*) AS n FROM firm_member_backup_codes WHERE member_id = ?1 AND used_at IS NULL`)
    .bind(memberId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

const FIRM_2FA_PENDING_TOKEN_TTL_MINUTES = 5;
const FIRM_2FA_PENDING_MAX_ATTEMPTS = 6;

export interface Firm2faPendingRow {
  id: string;
  member_id: string;
  firm_id: string;
  purpose: string;
  pending_new_email: string | null;
  attempts: number;
  expires_at: string;
  used_at: string | null;
}

/**
 * Mints the "credential proven, TOTP not yet entered" pending token.
 * Carries the ORIGINAL login-token's purpose/pendingNewEmail forward,
 * since that token is already consumed by the time this fires -- see
 * migration 0047's own docstring for why gating happens at the earliest
 * point (right after the original token/password check succeeds, before
 * any purpose-specific side effect) rather than only before
 * createSession().
 */
export async function createFirm2faPendingToken(
  db: D1Database,
  memberId: string,
  firmId: string,
  purpose: string,
  pendingNewEmail: string | null
): Promise<{ rawToken: string }> {
  const rawToken = newToken();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + FIRM_2FA_PENDING_TOKEN_TTL_MINUTES * 60_000).toISOString();
  await db
    .prepare(
      `INSERT INTO firm_2fa_pending_tokens (id, member_id, firm_id, token_hash, purpose, pending_new_email, attempts, created_at, expires_at, used_at)
       VALUES (?1,?2,?3,?4,?5,?6,0,?7,?8,NULL)`
    )
    .bind(newToken(), memberId, firmId, await hashToken(rawToken), purpose, pendingNewEmail, now.toISOString(), expiresAt)
    .run();
  return { rawToken };
}

/** Looks up a pending token WITHOUT consuming it -- the TOTP-verify step
 * needs to check attempts/expiry BEFORE spending the (comparatively
 * expensive) HMAC work of checking a code, and needs to know the outcome
 * to decide whether to increment attempts or consume outright. Unknown,
 * expired, already-used, and attempts-exhausted are all treated
 * identically by the caller (jsonResponse-level), same no-oracle posture
 * every other token lookup in this file uses -- this function itself just
 * reports the raw state. */
export async function peekFirm2faPendingToken(db: D1Database, rawToken: string): Promise<Firm2faPendingRow | null> {
  const tokenHash = await hashToken(rawToken);
  const row = await db.prepare(`SELECT * FROM firm_2fa_pending_tokens WHERE token_hash = ?1`).bind(tokenHash).first<Firm2faPendingRow>();
  if (!row) return null;
  if (row.used_at) return null;
  if (Date.parse(row.expires_at) <= Date.now()) return null;
  if (row.attempts >= FIRM_2FA_PENDING_MAX_ATTEMPTS) return null;
  return row;
}

/** Records one failed code attempt. Called after a submitted code fails
 * verification -- bounds brute-force guessing independent of the token's
 * own expiry (a long-enough-lived window alone doesn't stop a fast
 * guesser; this hard cap does, per FIRM_2FA_PENDING_MAX_ATTEMPTS above). */
export async function incrementFirm2faPendingAttempts(db: D1Database, id: string): Promise<void> {
  await db.prepare(`UPDATE firm_2fa_pending_tokens SET attempts = attempts + 1 WHERE id = ?1`).bind(id).run();
}

/** Marks a pending token consumed on a SUCCESSFUL code verification.
 * Conditional UPDATE (used_at IS NULL), same "two concurrent redemptions
 * cannot both succeed" pattern as verifyAndConsumeLoginToken(). Returns
 * false if it was already consumed (a race), true otherwise. */
export async function consumeFirm2faPendingToken(db: D1Database, id: string): Promise<boolean> {
  const result = await db
    .prepare(`UPDATE firm_2fa_pending_tokens SET used_at = ?1 WHERE id = ?2 AND used_at IS NULL`)
    .bind(nowIso(), id)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

// A login link is a one-shot bearer credential emailed in plaintext -- kept
// short-lived so a delayed-open/forwarded/logged copy of the email has a
// narrow window to matter. 15 minutes matches this codebase's existing
// "short-lived one-time link" precedent (see RESEND_COOLDOWN_MINUTES's
// neighborhood) and is generous enough for "click the email you just got."
export const LOGIN_TOKEN_TTL_MINUTES = 15;

/** Renders a token TTL for user-facing copy -- "15 minutes", "24 hours".
 * AuditLab (2026-09-25): every login-link email interpolated the raw
 * MINUTES number next to a hardcoded literal "minutes" -- true for
 * SUBSCRIBER_LOGIN_TOKEN_TTL_MINUTES's 15-minute era, but bumping that
 * constant to 24h (1440) would have rendered "expires in 1440 minutes" to
 * an actual customer. Whole hours render as hours; anything else (any
 * current or future TTL that isn't an exact multiple of 60) falls back to
 * minutes, so this never silently mis-renders a value nobody's chosen yet. */
export function formatTokenTtl(minutes: number): string {
  if (minutes >= 60 && minutes % 60 === 0) {
    const hours = minutes / 60;
    return `${hours} hour${hours === 1 ? "" : "s"}`;
  }
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
}

// A firm admin dashboard session, not a one-time action link -- 30 days is
// a reasonable "stay signed in" duration for a low-frequency B2B admin tool
// (an office manager checking renewal status, not a consumer app opened
// hourly). Deliberate MVP simplification, noted again on verifySession()
// below: this is a HARD 30-day lifetime from creation, never extended by
// activity (no "sliding" expiry) -- simpler to reason about and to test,
// and a firm admin who's still active well past 30 days just gets a fresh
// login-link email, which costs them one click.
export const SESSION_TTL_DAYS = 30;

// SecurityLab SEC-47 (MEDIUM, 2026-10-24): how long after a reset-minted
// session is created its password_reset_authorized flag is still honoured.
// The flag exempts four step-up gates (password set, account delete, 2FA
// enroll, email change) but was only spent at the first, so an abandoned
// reset left the other three password-free for the session's full 30 days.
// Enforced once, in verifySession(), so every gate that reads the flag --
// including any added later -- inherits the bound. Its own literal rather
// than LOGIN_TOKEN_TTL_MINUTES, so lengthening the emailed link's lifetime
// can't silently widen this window too.
export const PASSWORD_RESET_AUTHORITY_TTL_MINUTES = 15;

// SEC-48 (2026-10-24): how long after ANY sign-in a session still counts as
// freshly authenticated. It is the step-up for a member with no password
// (magic-link / SSO only): the four gates above have no password to check
// for them, so without this a stolen session could delete the firm, enroll
// 2FA, change the login email or set a password with no re-proof at all.
// Every session row is minted only by a credential-proving sign-in and
// created_at is never rewritten, so its age is the age of that proof. The same
// holds for subscriber_sessions, which SEC-67 gates on this window too. Its
// own literal for the same reason as the constant above.
export const RECENT_AUTH_WINDOW_MINUTES = 15;

export interface CreateFirmInput {
  name: string;
  adminEmail: string;
  // Optional, never required -- see FirmRow.admin_name's own comment.
  adminName?: string | null;
  // Roadmap #56 (2026-08-07): optional so every existing test call site
  // (and any future one that doesn't care) stays byte-identical -- only
  // the REAL signup handler passes validation.ts's TERMS_VERSION. Absent
  // or null means "no record of what version, if any, this firm saw,"
  // which is the honest state for a synthetic/test-created firm.
  tosAcceptedVersion?: string | null;
  // Roadmap #31 (2026-08-09, referral program). Both optional, same
  // "absent/null is the honest default for a synthetic/test firm" posture
  // as tosAcceptedVersion above. ALREADY VALIDATED by the caller
  // (handleFirmSignup's own self-referral-by-email/IP checks) before this
  // ever reaches createFirm() -- store.ts persists, index.ts decides.
  // Written ONCE here; no other code path ever sets referred_by_firm_id
  // after signup.
  referredByFirmId?: string | null;
  signupIp?: string | null;
}

/**
 * Inserts a new `firms` row. Re-sanitizes `name` independently of the
 * request-layer validation in index.ts's handleFirmSignup() -- same
 * defense-in-depth rationale as `addPending()`'s re-call of
 * `sanitizeFirstName()` and `addFirmLead()`'s re-call of `sanitizeFreeText()`
 * above: a future caller that forgets to validate still can't smuggle an
 * oversized or non-printable name into storage. Falls back to an empty
 * string (never null -- `firms.name` is NOT NULL, unlike firm_leads.firm_name)
 * in the pathological case where sanitization strips a name down to
 * nothing; index.ts's own validation should never let that input through in
 * the first place.
 */
export async function createFirm(db: D1Database, input: CreateFirmInput): Promise<{ id: string; memberId: string }> {
  const id = newToken();
  const name = sanitizeFreeText(input.name, MAX_FIRM_NAME_LEN) ?? "";
  const adminName = sanitizeFreeText(input.adminName ?? null, MAX_ADMIN_NAME_LEN);
  // Referral v2 (2026-08-09): referral_code is deliberately left NULL here
  // -- codes are minted only by handleStripeWebhook's invoice.created
  // branch (store.mintReferralCode()) on a firm's first paid invoice, never
  // at signup. A brand-new free-tier firm that hasn't paid yet has no code
  // to share; the dashboard shows its own "no active code yet" state for
  // that (see handleFirmLicensesList in index.ts).
  //
  // PR6 (migration 0085, 2026-10-02): trial_ends_at is signup time + 14
  // days, computed from the SAME `now` as created_at (not two separate
  // `new Date()` calls) so the two can never land a millisecond apart.
  // One grant, set here only -- see that migration's own comment for why
  // nothing else ever rewrites this column.
  const now = new Date();
  const trialEndsAt = new Date(now.getTime() + 14 * 86_400_000).toISOString();
  await db
    .prepare(
      `INSERT INTO firms (id, name, admin_email, admin_name, plan_tier, status, created_at, tos_accepted_version, referred_by_firm_id, signup_ip, admin_unsubscribe_token, trial_ends_at)
       VALUES (?1,?2,?3,?4,'free','active',?5,?6,?7,?8,?9,?10)`
    )
    .bind(
      id,
      name,
      input.adminEmail,
      adminName,
      now.toISOString(),
      input.tosAcceptedVersion ?? null,
      input.referredByFirmId ?? null,
      input.signupIp ?? null,
      newToken(),
      trialEndsAt
    )
    .run();
  // migration 0045 (roadmap #11/#13/#14/#51): every firm now needs a
  // firm_members row from the moment it exists, not just from the next
  // migration's backfill -- this IS the "backfill" for every firm created
  // from here on. Deliberately joined_at = NULL (NOT alreadyJoined) even
  // though this is the founding partner -- hasAnyFirmSession()'s "first
  // login fires the internal signup notification" signal is being ported
  // to member.joined_at (see handleFirmLoginVerify()), and that has to
  // stay NULL until their actual first login or the notification would
  // never fire for a brand-new firm. primary_member_id is set in the SAME
  // call (not a separate UPDATE) so a firm can never exist, even
  // momentarily, without a resolvable primary contact.
  //
  // D1 has no cross-statement transaction here (three separate .run()
  // calls, not a .batch()) -- if the member insert fails (its own
  // idx_firm_members_email_unique conflict: this exact email is already
  // an active member of a DIFFERENT firm, a distinct race from the
  // firms.admin_email one the caller already handles), the firms row
  // above has already committed. Deleted here rather than left as an
  // orphan with no primary_member_id, which every downstream caller
  // assumes is always resolvable.
  let founderMemberId: string;
  try {
    founderMemberId = (
      await createFirmMember(db, { firmId: id, email: input.adminEmail, name: adminName, role: "partner" })
    ).id;
  } catch (err) {
    await db.prepare(`DELETE FROM firms WHERE id = ?1`).bind(id).run();
    throw err;
  }
  await db.prepare(`UPDATE firms SET primary_member_id = ?1 WHERE id = ?2`).bind(founderMemberId, id).run();
  return { id, memberId: founderMemberId };
}

/**
 * Roadmap #51 (2026-08-07, migration 0045): "transfer firm account" --
 * moves firm-level billing/email correspondence to a DIFFERENT existing
 * Partner. The OLD primary keeps their Partner role; this only moves the
 * pointer, it never removes anyone (removal is handleFirmMemberRemove()'s
 * own, separate action, which itself refuses to remove a firm's CURRENT
 * primary contact -- so a transfer is the one way to hand that role off
 * before an old primary can be removed at all). Mirrors firms.admin_email/
 * admin_name to the new primary's own values so every existing billing/
 * Stripe/outbound-email call site that still reads those columns directly
 * keeps working unchanged. Returns false (not a throw) if memberId isn't
 * an active member of this firm -- the caller 404s, same "ownership-scoped,
 * caller decides the status code" convention as deleteSessionByIdForFirm().
 */
export async function setPrimaryMember(db: D1Database, firmId: string, newPrimaryMemberId: string): Promise<boolean> {
  const member = await db
    .prepare(`SELECT email, name FROM firm_members WHERE id = ?1 AND firm_id = ?2 AND removed_at IS NULL`)
    .bind(newPrimaryMemberId, firmId)
    .first<{ email: string; name: string | null }>();
  if (!member) return false;
  await db.prepare(`UPDATE firms SET primary_member_id = ?1, admin_name = ?2 WHERE id = ?3`).bind(newPrimaryMemberId, member.name, firmId).run();
  await updateFirmAdminEmail(db, firmId, member.email);
  return true;
}

/**
 * By id (the session-scoped id every firm-scoped route already trusts, via
 * requireFirmSession()) -- used where the firm's own NAME is needed, e.g. the
 * hybrid-consent first-contact email (buildFirmStaffAddedEmail()) naming
 * which firm added a staff member.
 */
export async function getFirmById(db: D1Database, firmId: string): Promise<FirmRow | null> {
  const row = await db.prepare(`SELECT * FROM firms WHERE id = ?1`).bind(firmId).first<FirmRow>();
  return row ?? null;
}

/**
 * The one shared, public demo account -- resolved by `demo_locked = 1`,
 * never by a hardcoded email, so this can never drift from generate.py's
 * own DEMO_FIRM_EMAIL constant (which already carries its own drift-risk
 * warning against the real row's actual credential). Used only by
 * handleDemoLogin() to mint a session with no credential check at all.
 * `status = 'active'` matches every other login path's own liveness gate. */
export async function getDemoFirm(db: D1Database): Promise<FirmRow | null> {
  const row = await db.prepare(`SELECT * FROM firms WHERE demo_locked = 1 AND status = 'active' LIMIT 1`).first<FirmRow>();
  return row ?? null;
}

/**
 * Orchestrator walkthrough finding (2026-08-24): `/for-firms/` embeds a
 * screenshot of the shared live demo's Roster tab captioned "not a mockup",
 * showing a populated 5-staff roster -- but the demo is deliberately left
 * mutable for visitor exploration (roster add/remove is the one class of
 * mutation `demo_locked` never gates, see handleFirmLicenseCreate()'s own
 * comment on why: "roster/role changes aren't a data-playground mutation").
 * A visitor who removes every staffer leaves the NEXT visitor landing on an
 * empty roster that contradicts the marketing page seconds after they
 * clicked through from it. This reseeds a small baseline roster ONLY when
 * the live count has fallen below a floor, and is called from `scheduled()`
 * on the existing daily cron trigger (not a new one) so the baseline
 * self-heals without a human noticing the drift first -- same "standing
 * baseline," not "one-time patch," the finding asked for.
 *
 * Uses `addPending()` directly (store-layer only, never the HTTP handler),
 * so this can never trigger `buildFirmStaffAddedEmail()` -- that send lives
 * in index.ts's `handleFirmLicenseCreate()` and is never called here.
 * `skipConfirmation: true` matches how every real admin-added staffer on
 * this account would land (`demo_locked` firms never see a pending row).
 *
 * "Jordan Mitchell" and "Morgan Patel" are deliberately reused as two of the
 * five names -- both already appear in this account's `activity_log` (the
 * orchestrator's original finding flagged them as confusing ghosts because
 * they matched nobody on the empty roster); reinstating them as real,
 * current roster rows makes the existing audit-trail entries make sense
 * again instead of adding yet more unrelated names.
 *
 * Each of the 5 uses a `license_type_id` explicitly (not a bare state slug)
 * even for the one single-record state (North Carolina) -- Georgia/
 * Illinois/Virginia/Missouri all carry BOTH an individual and a firm record
 * per state, and `computeSubscriberDeadline()` returns null for a
 * multi-record state with no `license_type_id` (see that function's own
 * "Fixed-calendar states, possibly with multiple records" comment) --
 * passing it explicitly for all five is one code path to reason about
 * rather than a state-count-dependent special case.
 *
 * All 5 baseline emails live on the `demo.deadline-radar.com` subdomain
 * deliberately -- there is exactly one `demo_locked = 1` firm in production
 * and no real customer will ever coincidentally sign up on this reserved
 * subdomain, but a test file exercising more than one demo-locked firm
 * with these same fixed emails WILL see them collide across firms --
 * demo-roster-reseed.spec.ts's own `beforeEach` clears `subscribers`
 * between tests for exactly this reason; found the hard way while writing
 * it, not a theoretical caveat.
 *
 * DEMO-12 (2026-08-27): the reseed loop below dedupes each reserved
 * identity by (firm_id, cooldown_key) alone, NOT `findActiveOrPending()`'s
 * usual (cooldown_key, state_slug) -- deliberately, since `deriveDemoBaselineRoster()`
 * means the target state for a given identity can itself change over time.
 * Keying dedup by state too would let a state rotation spawn a SECOND row
 * for the same demo person instead of updating the one that's already
 * there (`reconcileDemoFirmRosterDeadlines()` below is what performs that
 * update). One row per reserved identity is the actual product intent here
 * -- unlike a real customer's roster, these 5 are never meant to represent
 * one person licensed in more than one state.
 */
const DEMO_ROSTER_FLOOR = 2;
// AuditLab DEMO-10 (2026-08-27): the original 5 rows all had real deadlines
// 300+ days out, so the demo dashboard's at-risk view, due-within-30-days
// count, and coverage rank were empty by construction -- guaranteed, not
// this week's luck -- until mid-2027. A prospect clicking "Live Demo" saw a
// product with nothing to do, while the OTHER demo path (drBuildSampleLicenses(),
// generate.py) deliberately ships an overdue + a due-soon row for exactly
// this reason.
//
// AuditLab DEMO-12 (2026-08-27): a first pass hardcoded two specific
// near-term records (mo-firm, me-all) -- but a fixed pick decays as dates
// roll (same stale-fixture class as TEST-6/STALE-11), and one of the two
// picks turned out not to even clear the dashboard's own `daysUntilDeadline
// <= 30` gate on the day it shipped. Replaced with `deriveDemoBaselineRoster()`
// below: the 5 identities (name/email) stay fixed, for DEMO-1's audit-trail
// continuity, but WHICH license/state each tracks is derived fresh from
// `nearestSimpleFixedCalendarDeadlines()` every time this runs -- so it's
// never more than a state's own renewal cycle away from "due soon," with no
// re-pick needed as dates roll. Deliberately can never land on co-firm
// specifically-that-day-only edge cases either: nearest-first naturally
// rotates off a record the moment it's no longer nearest, before the
// no-safe-rollover caveat AuditLab raised about it would matter.
// AuditLab outside-review DEMO-14 (2026-10-01): staffLabel was never set at
// seed time (only firstName, a different field used for reminder-email
// greetings, not the dashboard roster display), so every demo row fell
// through drRenderRow()'s staff_label||email fallback and showed an em dash
// plus the raw email. staffLabel added here; reseedDemoFirmRosterIfBelowFloor()
// below now passes it through.
const DEMO_ROSTER_IDENTITIES: { email: string; firstName: string; staffLabel: string }[] = [
  { email: "jordan.mitchell@demo.deadline-radar.com", firstName: "Jordan", staffLabel: "Jordan Mitchell" },
  { email: "morgan.patel@demo.deadline-radar.com", firstName: "Morgan", staffLabel: "Morgan Patel" },
  { email: "alexis.rivera@demo.deadline-radar.com", firstName: "Alexis", staffLabel: "Alexis Rivera" },
  { email: "sam.okafor@demo.deadline-radar.com", firstName: "Sam", staffLabel: "Sam Okafor" },
  { email: "taylor.brooks@demo.deadline-radar.com", firstName: "Taylor", staffLabel: "Taylor Brooks" },
];

/** Picks 5 distinct-state, nearest-deadline (state, license type) pairs for
 * DEMO_ROSTER_IDENTITIES above -- see that constant's own comment. Falls
 * back to repeating a state only if fewer than 5 distinct computable states
 * exist at all (never true in production; the dataset covers 50+). */
function deriveDemoBaselineRoster(asOf: Date): { email: string; firstName: string; staffLabel: string; licenseTypeId: string; stateSlug: string }[] {
  const candidates = nearestSimpleFixedCalendarDeadlines(asOf);
  const picks: { licenseTypeId: string; stateSlug: string }[] = [];
  const pickedStates = new Set<string>();
  for (const c of candidates) {
    if (picks.length >= DEMO_ROSTER_IDENTITIES.length) break;
    if (pickedStates.has(c.stateSlug)) continue;
    pickedStates.add(c.stateSlug);
    picks.push({ licenseTypeId: c.licenseTypeId, stateSlug: c.stateSlug });
  }
  for (const c of candidates) {
    if (picks.length >= DEMO_ROSTER_IDENTITIES.length) break;
    picks.push({ licenseTypeId: c.licenseTypeId, stateSlug: c.stateSlug });
  }
  return DEMO_ROSTER_IDENTITIES.map((identity, idx) => ({ ...identity, ...picks[idx]! }));
}

export async function reseedDemoFirmRosterIfBelowFloor(db: D1Database): Promise<{ seeded: boolean; count: number }> {
  const firm = await getDemoFirm(db);
  if (!firm) return { seeded: false, count: 0 };
  const currentCount = await countFirmRosterLines(db, firm.id);
  if (currentCount >= DEMO_ROSTER_FLOOR) return { seeded: false, count: currentCount };

  for (const staffer of deriveDemoBaselineRoster(new Date())) {
    // By identity alone (firm_id, cooldown_key), not findActiveOrPending()'s
    // usual (cooldown_key, state_slug) -- see DEMO-12's comment above.
    const existing = await db
      .prepare(`SELECT 1 FROM subscribers WHERE firm_id = ?1 AND cooldown_key = ?2 AND status IN (?3, ?4) LIMIT 1`)
      .bind(firm.id, cooldownKey(staffer.email), STATUS_PENDING, STATUS_CONFIRMED)
      .first();
    if (existing) continue; // already there (e.g. only some rows were removed) -- don't duplicate
    const record = await addPending(db, {
      email: staffer.email,
      stateSlug: staffer.stateSlug,
      deadlineFields: { license_type_id: staffer.licenseTypeId },
      firstName: staffer.firstName,
      staffLabel: staffer.staffLabel,
      firmId: firm.id,
      skipConfirmation: true,
    });
    try {
      await logActivity(db, {
        firmId: firm.id,
        subscriberId: record.id,
        staffLabel: record.staff_label,
        email: record.email,
        eventType: "added",
      });
    } catch {
      // Best-effort, same posture as the real add-staff handler.
    }
  }
  return { seeded: true, count: await countFirmRosterLines(db, firm.id) };
}

/**
 * AuditLab DEMO-11 (2026-08-27): `reseedDemoFirmRosterIfBelowFloor()` above
 * only ever ADDS rows when the roster is below `DEMO_ROSTER_FLOOR` -- it
 * never touches an already-populated roster, so a baseline pick change
 * (like DEMO-10/DEMO-12's) can ship in code and still never reach the live
 * demo firm, which already sits at 5 (well above the floor). This is the
 * missing other half: reconciles each of the 5 RESERVED demo emails'
 * CURRENT (state, license type) against what `deriveDemoBaselineRoster()`
 * says it should be right now, updating only when they differ.
 *
 * Deliberately narrower than the generic `updateFirmLicense()` (the real
 * admin-edit HTTP handler's storage layer): this is a shared, publicly
 * mutable live account (see `reseedDemoFirmRosterIfBelowFloor()`'s own
 * docstring), so a visitor may have already set a `staff_label`,
 * `internal_notes`, or `renewal_fee_cents` on one of these rows while
 * exploring. `updateFirmLicense()` requires re-supplying every column and
 * would silently clobber those with blanks. This UPDATE touches only
 * `state_slug` + `deadline_fields` (the two fields the roster PICK actually
 * is) and leaves everything else on the row untouched.
 *
 * Matches by (firm_id, cooldown_key) rather than (cooldown_key, state_slug)
 * like `findActiveOrPending()` -- the whole point here is finding a row
 * whose state_slug may no longer match its target, so state can't be part
 * of the lookup key.
 */
export async function reconcileDemoFirmRosterDeadlines(db: D1Database): Promise<{ updated: number }> {
  const firm = await getDemoFirm(db);
  if (!firm) return { updated: 0 };

  let updated = 0;
  for (const staffer of deriveDemoBaselineRoster(new Date())) {
    const key = cooldownKey(staffer.email);
    const row = await db
      .prepare(
        `SELECT * FROM subscribers WHERE firm_id = ?1 AND cooldown_key = ?2 AND status IN (?3, ?4) LIMIT 1`
      )
      .bind(firm.id, key, STATUS_PENDING, STATUS_CONFIRMED)
      .first<SubscriberRow>();
    if (!row) continue; // this reserved staffer isn't currently on the roster -- reseed's job, not this one's

    // AuditLab outside-review DEMO-14 (2026-10-01): backfill staff_label on a
    // row seeded before staffLabel existed in DEMO_ROSTER_IDENTITIES -- ONLY
    // when it's currently empty, same "never clobber a visitor's own edit"
    // posture as this function's own docstring. An empty string is the
    // explicit-clear sentinel elsewhere in this file, so NULL is the only
    // "never set" state worth backfilling. `updated` counts ROWS touched,
    // not individual field-groups -- a row needing both this backfill AND
    // the state/license reconcile below still counts once.
    let rowChanged = false;
    if (row.staff_label === null) {
      await db
        .prepare(`UPDATE subscribers SET staff_label = ?1, last_edited_at = ?2 WHERE id = ?3 AND firm_id = ?4`)
        .bind(staffer.staffLabel, nowIso(), row.id, firm.id)
        .run();
      rowChanged = true;
    }

    const currentFields = JSON.parse(row.deadline_fields || "{}") as { license_type_id?: string };
    if (row.state_slug !== staffer.stateSlug || currentFields.license_type_id !== staffer.licenseTypeId) {
      await db
        .prepare(`UPDATE subscribers SET state_slug = ?1, deadline_fields = ?2, last_edited_at = ?3 WHERE id = ?4 AND firm_id = ?5`)
        .bind(staffer.stateSlug, JSON.stringify({ license_type_id: staffer.licenseTypeId }), nowIso(), row.id, firm.id)
        .run();
      rowChanged = true;
    }
    if (rowChanged) updated++;
  }
  return { updated };
}

// AuditLab outside-review DEMO-15 (2026-10-01): two neutral, state-agnostic
// CPE entries reseeded onto the first two reserved identities every reset --
// gives the CPE tab something to show without asserting a specific course
// exists in any particular state's approved-provider list (which is exactly
// the class of claim DEMO-1's ethics-course-named-after-the-wrong-state bug
// made, by accident, via real visitor input).
const DEMO_RESET_CPE_SEED: { staffEmail: string; hours: number; category: "ethics" | "general"; description: string }[] = [
  { staffEmail: "jordan.mitchell@demo.deadline-radar.com", hours: 8, category: "general", description: "Sample entry" },
  { staffEmail: "alexis.rivera@demo.deadline-radar.com", hours: 2, category: "ethics", description: "Professional ethics (state-approved)" },
];

/**
 * AuditLab outside-review DEMO-1/DEMO-13/DEMO-14/DEMO-16 (2026-10-01): the
 * shared live demo account is publicly editable by every visitor with no
 * reset, so junk (extra staff rows) and wrong data (an ethics course named
 * after a state the staffer isn't licensed in -- a real visitor typed a real
 * wrong state, this wasn't a code bug) accumulate indefinitely. Nightly
 * reset: remove every subscriber that isn't one of the 5 reserved demo
 * identities, wipe every CPE entry on the demo firm (both reserved and
 * visitor-added), clear the other visitor-mutable fields DEMO_ROSTER_IDENTITIES
 * doesn't own (notes/office tag/snooze/fee), reseed two neutral CPE entries,
 * then run the same state/license-type/staff-label reconciliation the
 * `/firm/demo-login` path already runs on every visit. Hard DELETE, not the
 * usual soft-delete convention -- this is synthetic, visitor-entered demo
 * data with no audit-trail value to preserve, the opposite posture from a
 * real customer's data.
 */
export async function resetDemoFirmToCleanState(
  db: D1Database
): Promise<{ removedSubscribers: number; wipedCpeEntries: number; reseeded: boolean; rosterReconciled: number; activityLabelsBackfilled: number }> {
  const firm = await getDemoFirm(db);
  if (!firm) return { removedSubscribers: 0, wipedCpeEntries: 0, reseeded: false, rosterReconciled: 0, activityLabelsBackfilled: 0 };

  const reservedEmails = DEMO_ROSTER_IDENTITIES.map((d) => d.email);
  const placeholders = reservedEmails.map((_, i) => `?${i + 2}`).join(", ");
  const extras = await db
    .prepare(`SELECT id, email FROM subscribers WHERE firm_id = ?1 AND email NOT IN (${placeholders})`)
    .bind(firm.id, ...reservedEmails)
    .all<{ id: string; email: string }>();
  const extraIds = (extras.results ?? []).map((r) => r.id);
  for (const id of extraIds) {
    await db.prepare(`DELETE FROM cpe_entries WHERE firm_id = ?1 AND subscriber_id = ?2`).bind(firm.id, id).run();
    // RETAIN-12 (AuditLab, MED, 2026-12-07): the same subscriber-scoped
    // registry the firm purge erases. These tables key on a bare
    // subscriber_id (no FK), so once the subscribers row below is gone no
    // later purge can find them -- silent_drop_log's email snapshot was
    // kept forever. Must run BEFORE the subscribers DELETE.
    for (const table of SUBSCRIBER_SCOPED_NO_FIRM_ID_TABLES) {
      await db.prepare(`DELETE FROM ${table} WHERE subscriber_id = ?1`).bind(id).run();
    }
    await db.prepare(`DELETE FROM subscribers WHERE firm_id = ?1 AND id = ?2`).bind(firm.id, id).run();
  }
  // RETAIN-11: same email-keyed erasure as the firm purge, for the visitor
  // rows this hard-deletes.
  await eraseEmailKeyedSubscriberRows(db, (extras.results ?? []).map((r) => r.email));

  const wiped = await db.prepare(`DELETE FROM cpe_entries WHERE firm_id = ?1`).bind(firm.id).run();

  await db
    .prepare(
      `UPDATE subscribers SET internal_notes = NULL, office_tag = NULL, snoozed_until = NULL,
       renewal_fee_cents = NULL, last_edited_at = ?1 WHERE firm_id = ?2`
    )
    .bind(nowIso(), firm.id)
    .run();

  for (const seed of DEMO_RESET_CPE_SEED) {
    const row = await db
      .prepare(`SELECT id FROM subscribers WHERE firm_id = ?1 AND email = ?2 LIMIT 1`)
      .bind(firm.id, seed.staffEmail)
      .first<{ id: string }>();
    if (!row) continue; // reseed (below, same caller) will have put it back; nothing to attach to yet
    await addCpeEntry(db, {
      firmId: firm.id,
      subscriberId: row.id,
      entryDate: nowIso().slice(0, 10),
      hours: seed.hours,
      category: seed.category,
      description: seed.description,
      enteredByFirmSessionId: null,
      enteredByActorType: "admin",
      certificateDocumentId: null,
    });
  }

  const reseedResult = await reseedDemoFirmRosterIfBelowFloor(db);
  const reconcileResult = await reconcileDemoFirmRosterDeadlines(db);

  // AuditLab outside-review DEMO defect (2026-10-02, Phase 1 live verify):
  // activity_log.staff_label is a SNAPSHOT taken when each event was first
  // logged, not a live join against subscribers -- a roster row seeded
  // before staffLabel existed (or backfilled by reconcileDemoFirmRosterDeadlines
  // above) left its historical "added to the roster" entry showing the raw
  // email forever, even after the roster itself got a name. Backfill is a
  // no-op (writes the same NULL back) for any row whose subscriber genuinely
  // still has no staff_label, so this is always safe to run unconditionally.
  const activityBackfill = await db
    .prepare(
      `UPDATE activity_log SET staff_label = (SELECT s.staff_label FROM subscribers s WHERE s.id = activity_log.subscriber_id)
       WHERE firm_id = ?1 AND staff_label IS NULL
       AND (SELECT s.staff_label FROM subscribers s WHERE s.id = activity_log.subscriber_id) IS NOT NULL`
    )
    .bind(firm.id)
    .run();

  return {
    removedSubscribers: extraIds.length,
    wipedCpeEntries: wiped.meta.changes ?? 0,
    reseeded: reseedResult.seeded,
    rosterReconciled: reconcileResult.updated,
    activityLabelsBackfilled: activityBackfill.meta.changes ?? 0,
  };
}

/**
 * Task #3 (2026-08-06, Devin's decision: soft-deactivate immediately + a
 * 30-day hard-delete grace period). Two things happen atomically-in-effect
 * (D1 has no multi-statement transactions from the Workers binding, so this
 * is two sequential UPDATEs, not a real transaction -- accepted, since a
 * failure between them just leaves the firm deleted with an active-looking
 * roster for a moment, never the reverse, and the caller in index.ts wraps
 * both in an overall best-effort posture anyway):
 *
 *   1. The firm itself: status -> FIRM_STATUS_DELETED (blocks every future
 *      login/API call immediately -- requireFirmSession() already treats
 *      ANY non-'active' status as denied, so no other code needed to change
 *      for access to actually stop).
 *   2. Every one of its subscriber rows that's still ACTUALLY going to
 *      receive future reminders (confirmed or pending) gets stopped too --
 *      allConfirmedActive() (the reminder cron's own query) has no idea
 *      what a firm's status is, so without this step a "deleted" account's
 *      staff would keep getting emailed forever. Already-inert rows
 *      (opted-out, previously removed, etc.) are left alone -- nothing to
 *      do there.
 *
 * The survey fields are optional and skippable by design (Devin's original
 * task scope) -- both may be null.
 */
export async function requestFirmDeletion(
  db: D1Database,
  firmId: string,
  survey: { reason: string | null; detail: string | null }
): Promise<void> {
  const now = nowIso();
  await db
    .prepare(
      `UPDATE firms SET status = ?1, deletion_requested_at = ?2, deletion_survey_reason = ?3, deletion_survey_detail = ?4 WHERE id = ?5`
    )
    .bind(FIRM_STATUS_DELETED, now, survey.reason, survey.detail, firmId)
    .run();
  await db
    .prepare(
      `UPDATE subscribers SET status = ?1, stopped_at = ?2, stop_reason = ?3
       WHERE firm_id = ?4 AND status IN (?5, ?6)`
    )
    .bind(STATUS_STOPPED, now, STOP_REASON_FIRM_DELETED, firmId, STATUS_CONFIRMED, STATUS_PENDING)
    .run();
}

/** Task #32 (2026-08-06). Durable record of the prorated refund issued on
 * account deletion, alongside the best-effort internal notification email
 * -- real money moving deserves more than "we sent an email" as its only
 * trail. */
export async function recordFirmDeletionRefund(db: D1Database, firmId: string, refundCents: number, refundId: string): Promise<void> {
  await db
    .prepare(`UPDATE firms SET deletion_refund_cents = ?1, deletion_refund_id = ?2 WHERE id = ?3`)
    .bind(refundCents, refundId, firmId)
    .run();
}

/**
 * The other half of Task #3 -- the daily cron sweep (index.ts's own
 * scheduled() handler) that actually erases a firm's data once its 30-day
 * grace period has elapsed. CORRECTION (2026-08-31, opus adversarial
 * review): the comment that used to sit here claimed "D1/SQLite here
 * doesn't enforce or cascade FKs" -- that first half is false and was
 * never actually tested until checklist_items (migration 0072) shipped a
 * `subscriber_id TEXT NOT NULL REFERENCES subscribers(id)` column that
 * WASN'T in FIRM_SCOPED_TABLES: hard-deleting a firm with a checklist item
 * threw a real `SQLITE_CONSTRAINT_FOREIGNKEY` and left the firm
 * half-deleted. D1/SQLite DOES enforce declared FK constraints; what it
 * does NOT do is CASCADE them. So every firm-scoped table still must be
 * deleted explicitly, in an order that respects those real constraints
 * (children before the firms row itself, and before whatever they
 * reference is deleted out from under them) -- not because FKs are inert
 * here, but because they very much are not. stripe_webhook_events is
 * DELIBERATELY left alone -- it's a raw idempotency/audit log of Stripe
 * events, not the firm's own data, and erasing it could let a
 * late-redelivered webhook for this firm_id be reprocessed as if new.
 * founding_firm_grants (migration 0090) is left alone for the same reason in
 * reverse: it is the "exactly 5, ever" cap, and deleting a firm's row would
 * hand its slot back. Like stripe_webhook_events it is scrubbed, not purged:
 * firm_id and stripe_subscription_id are set NULL and evidence_note blanked
 * (RETAIN-4 shape).
 *
 * Returns the ids actually deleted, so the caller can log a real count
 * instead of a silent no-op either way.
 */
/**
 * AuditLab RETAIN-1 (MEDIUM, 2026-08-07): every firm-scoped table with a
 * firm_id column MUST be listed here explicitly -- see this function's own
 * comment above for why (no ON DELETE CASCADE in this schema). Migrations
 * 0029/0032/0035/0042/0043 added five firm-scoped tables after this
 * function was last touched and none was added here, silently breaking the
 * "permanently erased" promise the Terms of Service and the delete-account
 * modal both make. scripts/preship_gate.py's check_retention_coverage()
 * asserts every firm_id table in worker/migrations/ appears in this list,
 * so a sixth omission fails the gate instead of decaying quietly like
 * these five did.
 */
export const FIRM_SCOPED_TABLES = [
  "firm_login_tokens",
  "firm_sessions",
  "cpe_entries",
  "firm_oauth_identities",
  "mobility_completions",
  "activity_log",
  "documents",
  "feature_questionnaire_responses",
  "reminder_log",
  "firm_nps_responses",
  "firm_testimonials",
  // migration 0050 (roadmap #9/#319): same "permanently erased" promise --
  // has its own firm_id column, no dependency on firm_members ordering.
  "firm_rule_change_notifications",
  // migration 0047 (roadmap #53): same "permanently erased" promise --
  // has its own firm_id column (unlike firm_member_backup_codes below,
  // which is member-scoped only and needs its own explicit cleanup step
  // in hardDeleteExpiredFirms(), since this loop's WHERE firm_id = ?1
  // can't reach it). Listed BEFORE firm_members: its own rows reference
  // firm_members(id) via member_id, so they must be gone before that
  // table's own DELETE runs, same circular-FK reasoning as
  // primary_member_id's own explicit clear below.
  "firm_2fa_pending_tokens",
  // migration 0045 (roadmap #11/#13/#14/#51): a firm's members are exactly
  // as firm-scoped as every table above -- AuditLab RETAIN-1's own
  // "permanently erased" promise applies here too, and this table's hard
  // gate (check_retention_coverage in preship_gate.py) would have caught
  // this omission at ship time regardless.
  "firm_members",
  // migration 0068 (orchestrator directive, 2026-08-21): admin_digest_send_log
  // has its own firm_id column directly (unlike SUBSCRIBER_SCOPED_NO_FIRM_ID_TABLES
  // below), so it rides this loop's flat `WHERE firm_id = ?1` like every
  // other durable audit table above rather than needing special handling.
  "admin_digest_send_log",
  // migrations 0072/0073 (roadmap #303/#304/#306, 2026-08-31): both have
  // their own firm_id column directly. checklist_items ALSO has a
  // subscriber_id REFERENCES subscribers(id) FK -- caught live by an opus
  // adversarial review (2026-08-31) that this loop runs BEFORE the
  // subscribers DELETE below, so listing it here (rather than needing
  // SUBSCRIBER_SCOPED_NO_FIRM_ID_TABLES's subquery treatment) is already
  // correct: no special-case needed, just don't repeat the omission these
  // two tables shipped with for a few hours -- see that review's own
  // finding for the FK-constraint-failure repro this omission caused.
  "checklist_items",
  "compliance_attestations",
] as const;

/**
 * RETAIN-2 (AuditLab, 2026-08-21, orchestrator-approved, HIGH): four tables
 * that dedup a per-subscriber notification threshold declare
 * `subscriber_id TEXT NOT NULL REFERENCES subscribers(id)` with no `firm_id`
 * of their own and no `ON DELETE CASCADE` -- same shape as
 * firm_member_backup_codes above (member-scoped, not firm-scoped, so they
 * can't ride FIRM_SCOPED_TABLES's flat `WHERE firm_id = ?1` loop), just one
 * hop further from `firms` (subscriber -> firm, not member -> firm). Left
 * unhandled, the outcome depended on FK enforcement this codebase had no
 * direct way to observe (no PRAGMA foreign_keys anywhere in the repo) --
 * AuditLab's report gave both branches (silent orphan vs. mid-purge abort)
 * rather than asserting one. Confirmed empirically while proving this fix
 * (positive control against the pre-fix code, in this test environment's
 * D1 emulation): it throws `FOREIGN KEY constraint failed` right at the
 * `subscribers` DELETE below and aborts the whole per-firm purge -- the
 * worse of the two branches. Either way it contradicts the "permanently
 * erased 30 days later" promise. Deleted here, before the `subscribers`
 * DELETE below, same circular-FK reasoning as firm_member_backup_codes.
 */
export const SUBSCRIBER_SCOPED_NO_FIRM_ID_TABLES = [
  "firm_slack_notified_thresholds",
  "firm_teams_notified_thresholds",
  "sms_notified_thresholds",
  "firm_admin_digest_notified_thresholds",
  // SEC-96 (migration 0093): the email reminder claim lease. Declared with
  // no foreign key, so leaving it would orphan rows rather than abort the
  // purge, but it's still per-subscriber data the erasure promise covers.
  "reminder_claims",
  // RETAIN-11 (found while widening the gate, 2026-12-07): silent_drop_log
  // keys on subscriber_id with NO foreign key (plus an email snapshot), so
  // the REFERENCES-graph arm of the retention gate never saw it, and
  // nothing ever deleted it.
  "silent_drop_log",
] as const;

/**
 * migration 0047 (roadmap #53): firm_member_backup_codes has no firm_id
 * column of its own (only member_id -> firm_members(id)), same shape as
 * SUBSCRIBER_SCOPED_NO_FIRM_ID_TABLES above, just one hop via firm_members
 * instead of subscribers. Named as its own registry (RETAIN-2, 2026-08-21,
 * self-directed refactor) rather than the single inline DELETE this used
 * to be, so preship_gate.py's retention-coverage check can verify EVERY
 * no-firm_id table transitively descending from firms is covered by SOME
 * registry, not just eyeball one hardcoded statement -- a check that can
 * only see a named list is a check that can only ever cover what someone
 * remembered to name.
 */
export const FIRM_MEMBER_SCOPED_NO_FIRM_ID_TABLES = ["firm_member_backup_codes"] as const;

/**
 * RETAIN-11 (AuditLab, MED, 2026-12-07): per-subscriber account data keyed
 * by a NORMALIZED EMAIL, not by firm_id / member_id / subscriber_id, so none
 * of the three registries above can reach it. Left alone, a purged firm's
 * staff kept their plaintext phone number + consent IP (phone verifications)
 * and their magic-link rows (login tokens) forever, against the Terms'
 * "permanently erased 30 days later". Erased by eraseEmailKeyedSubscriberRows()
 * using the emails captured BEFORE the subscribers DELETE (after it, nothing
 * links these rows to the firm any more). Each entry: [table, email column].
 * preship_gate.py's check_retention_coverage() requires every migration
 * table with an email/phone column to be in this registry or in its own
 * explicit retained-table allowlist.
 */
export const EMAIL_KEYED_SUBSCRIBER_TABLES = [
  ["subscriber_phone_verifications", "subscriber_email_normalized"],
  ["subscriber_login_tokens", "email_normalized"],
  // Expiry-purged (14-day TTL) already, but a purged person's live session
  // is account data too; erase it now rather than up to 14 days later.
  ["subscriber_sessions", "email_normalized"],
] as const;

/**
 * Erase the EMAIL_KEYED_SUBSCRIBER_TABLES rows for the given (raw) emails.
 * Runs AFTER the caller has deleted the subscribers rows: an email that is
 * still on some OTHER subscribers row (the same person on another firm's
 * roster) keeps its rows, since they're that live account's data, not the
 * erased one's. Emails are normalized the same way the writers normalize
 * them (normalizeEmail), and the surviving-row check compares on the same
 * normalization.
 *
 * Bound (AuditLab, RETAIN-11 review): the guard's SQL LOWER() is ASCII-only
 * while JS toLowerCase() is Unicode-aware. They agree only because
 * validation.ts's EMAIL_RE admits ASCII-only addresses. If EMAIL_RE is ever
 * widened (IDN / non-ASCII local parts), this guard misses a live account
 * and over-erases its sessions and phone verification -- fix the guard first.
 */
export async function eraseEmailKeyedSubscriberRows(db: D1Database, rawEmails: string[]): Promise<void> {
  const emails = [...new Set(rawEmails.map(normalizeEmail).filter((e) => e.length > 0))];
  for (const email of emails) {
    const stillOnARoster = await db
      .prepare(`SELECT 1 AS x FROM subscribers WHERE LOWER(TRIM(email)) = ?1 LIMIT 1`)
      .bind(email)
      .first<{ x: number }>();
    if (stillOnARoster) continue;
    for (const [table, column] of EMAIL_KEYED_SUBSCRIBER_TABLES) {
      await db.prepare(`DELETE FROM ${table} WHERE ${column} = ?1`).bind(email).run();
    }
  }
}

export async function hardDeleteExpiredFirms(
  db: D1Database, bucket: R2Bucket, asOf: Date, graceDays = 30, staleAlertDays = 35
): Promise<string[]> {
  const cutoff = new Date(asOf.getTime() - graceDays * 86_400_000).toISOString();
  const { results } = await db
    .prepare(`SELECT id FROM firms WHERE status = ?1 AND deletion_requested_at IS NOT NULL AND deletion_requested_at <= ?2`)
    .bind(FIRM_STATUS_DELETED, cutoff)
    .all<{ id: string }>();

  const ids = results.map((r) => r.id);
  const deleted: string[] = [];
  const failed: string[] = [];
  for (const firmId of ids) {
    // RETAIN-4 (AuditLab, HIGH, 2026-10-02): one firm failing here must
    // never stall every OTHER firm queued behind it in the same daily cron
    // pass. RETAIN-3's own comment flagged this exact blast radius in
    // August for one specific missing table; this closes it for the whole
    // loop, for any cause. A firm whose attempt throws keeps its
    // status/deletion_requested_at untouched, so it's simply re-selected
    // and retried on the next daily pass -- never silently dropped.
    try {
      // Delete the R2 objects BEFORE the D1 rows that name them -- if this
      // worker instance dies mid-loop, an orphaned documents row (pointing
      // at an R2 object not yet deleted) is recoverable on the next cron
      // pass; an orphaned R2 object with no row left to find it is not.
      // Queried without a deleted_at filter -- a soft-deleted row's object
      // should already be gone via removeDocument()'s own caller, but this
      // is the LAST chance to catch one that wasn't, and a redundant delete
      // on an already-gone key is a harmless no-op.
      const { results: docs } = await db
        .prepare(`SELECT r2_key FROM documents WHERE firm_id = ?1`)
        .bind(firmId)
        .all<{ r2_key: string }>();
      for (const doc of docs) {
        try {
          await bucket.delete(doc.r2_key);
        } catch {
          // Best-effort: an R2 delete failure must never abort the D1
          // cleanup for this firm (leaving them stuck un-deletable forever
          // is worse than one orphaned object) -- same posture as every
          // other best-effort side-effect in this codebase.
        }
      }
      // migration 0045: firms.primary_member_id is a foreign key INTO
      // firm_members, which is itself firm-scoped and about to be deleted
      // by the loop below (firm_members.firm_id -> firms.id, the other
      // direction) -- a genuine circular reference between the two tables.
      // Cleared here, before either delete, or the firm_members DELETE
      // below fails its FK constraint while firms.primary_member_id still
      // points at the row being removed.
      await db.prepare(`UPDATE firms SET primary_member_id = NULL WHERE id = ?1`).bind(firmId).run();
      // See FIRM_MEMBER_SCOPED_NO_FIRM_ID_TABLES's own comment -- deleted
      // here, before the loop's own firm_members DELETE, for the same
      // circular-FK reasoning as primary_member_id above.
      for (const table of FIRM_MEMBER_SCOPED_NO_FIRM_ID_TABLES) {
        await db
          .prepare(`DELETE FROM ${table} WHERE member_id IN (SELECT id FROM firm_members WHERE firm_id = ?1)`)
          .bind(firmId)
          .run();
      }
      for (const table of FIRM_SCOPED_TABLES) {
        await db.prepare(`DELETE FROM ${table} WHERE firm_id = ?1`).bind(firmId).run();
      }
      // RETAIN-2: see SUBSCRIBER_SCOPED_NO_FIRM_ID_TABLES's own comment --
      // subscriber-scoped, not firm-scoped, so reached via a subquery rather
      // than FIRM_SCOPED_TABLES's flat WHERE firm_id = ?1, and must run
      // before the subscribers DELETE below or the subquery finds nothing.
      for (const table of SUBSCRIBER_SCOPED_NO_FIRM_ID_TABLES) {
        await db
          .prepare(`DELETE FROM ${table} WHERE subscriber_id IN (SELECT id FROM subscribers WHERE firm_id = ?1)`)
          .bind(firmId)
          .run();
      }
      // RETAIN-11: capture the roster's emails BEFORE the subscribers DELETE
      // -- afterwards nothing ties the email-keyed rows to this firm.
      const { results: rosterEmails } = await db
        .prepare(`SELECT email FROM subscribers WHERE firm_id = ?1`)
        .bind(firmId)
        .all<{ email: string }>();
      await db.prepare(`DELETE FROM subscribers WHERE firm_id = ?1`).bind(firmId).run();
      await eraseEmailKeyedSubscriberRows(db, (rosterEmails ?? []).map((r) => r.email));
      // RETAIN-4 (AuditLab, HIGH, 2026-10-02): stripe_webhook_events is
      // deliberately RETAINED (migration 0018's own comment -- a raw
      // Stripe idempotency/audit ledger; erasing it could let a late-
      // redelivered webhook for this firm be reprocessed as new), but its
      // firm_id is an ENFORCED foreign key into firms(id) with no ON
      // DELETE action, and nothing released it -- so the DELETE FROM
      // firms below threw SQLITE_CONSTRAINT_FOREIGNKEY for any firm that
      // ever had a Stripe event (every paying firm), leaving it half-
      // deleted. recordWebhookEventIfNew()'s own docstring: idempotency
      // keys on `id` (the PRIMARY KEY), never firm_id, so nulling it here
      // doesn't weaken the duplicate-redelivery guard the ledger exists
      // for -- the column is already nullable and already written null
      // for non-firm events. Must run BEFORE the firms DELETE, or the
      // WHERE clause's match is gone along with the row it would have
      // matched.
      await db.prepare(`UPDATE stripe_webhook_events SET firm_id = NULL WHERE firm_id = ?1`).bind(firmId).run();
      // Founding Firms (migration 0090, SecurityLab MEDIUM-2): the grant row
      // is retained (the slot stays consumed: "exactly 5, ever") but released
      // from the deleted firm, its Stripe subscription and the operator's
      // evidence note (which can name the firm; AuditLab FFT-4), so what
      // survives is only "slot N was used, when, and by whom it was verified".
      await db
        .prepare(
          `UPDATE founding_firm_grants SET firm_id = NULL, stripe_subscription_id = NULL, evidence_note = '' WHERE firm_id = ?1`
        )
        .bind(firmId)
        .run();
      // RETAIN-5 (AuditLab/SecurityLab, HIGH, 2026-10-02): same shape as
      // RETAIN-4 above, a different retained row -- migration 0058's
      // `firms.referred_by_firm_id` is an enforced FK into firms(id) with
      // no ON DELETE action. This firm may be the REFERRER on another
      // live firm's row (that OTHER firm is correctly retained -- it's a
      // real customer, not deleted), but that other row still points at
      // THIS firm's id, which the DELETE below removes. Nulling it here
      // only zeroes the deleted referrer's own `countRewardedReferrals()`
      // count (keyed on `referrer_rewarded_at`), which is moot -- the
      // referrer is being erased. It is NOT inert for the referred firm,
      // though (RETAIN-8, SecurityLab, 2026-10-02, caught an earlier
      // version of this comment overclaiming the opposite):
      // `referred_by_firm_id` IS re-read, at index.ts:3603, guarded by
      // `!referral_reward_applied_at` -- the UN-claimed case. Orchestrator's
      // ruling (2026-10-02): KEEP the referee's discount rather than let it
      // silently vanish with the pointer -- migration 0084's
      // `referral_discount_pending` records the entitlement independently,
      // set ONLY for a referee that hasn't spent its discount yet
      // (`referral_reward_applied_at IS NULL`); index.ts:3603 now honors
      // either signal. Must run BEFORE the null/DELETE below, for the same
      // reason the release itself must.
      await db.prepare(
        `UPDATE firms SET referral_discount_pending = 1 WHERE referred_by_firm_id = ?1 AND referral_reward_applied_at IS NULL`
      ).bind(firmId).run();
      await db.prepare(`UPDATE firms SET referred_by_firm_id = NULL WHERE referred_by_firm_id = ?1`).bind(firmId).run();
      await db.prepare(`DELETE FROM firms WHERE id = ?1`).bind(firmId).run();
      deleted.push(firmId);
    } catch (err) {
      failed.push(firmId);
      console.log(`[hard-delete-firm-failed] firmId=${firmId} err=${String(err)}`);
    }
  }

  // RETAIN-6 (SecurityLab, LOW, 2026-10-02): the per-firm try/catch above
  // (RETAIN-4) fixed "one bad firm blocks the queue" but turned every
  // failure permanently QUIET instead -- the only trace was the one-line
  // log per firm, with nothing counting failures, nothing in a summary,
  // and nothing watching how long a firm has been stuck. A firm that
  // fails here is re-selected and retried every daily pass forever,
  // reporting identically to "nothing was pending" at the call site
  // unless someone is grep-ing logs. This summary line fires every run
  // failures occur, independent of the per-firm lines, so a log-volume
  // alert or a simple grep on this one line is enough to notice.
  if (failed.length > 0) {
    console.log(`[hard-delete-sweep] ${deleted.length} succeeded, ${failed.length} failed: ${failed.join(", ")}`);
  }

  // A firm stuck past staleAlertDays (5 days beyond the normal grace
  // period) has failed at least 5 consecutive daily passes -- loud enough
  // to distinguish "today's transient failure" (covered by the summary
  // line above) from "something is persistently broken for this firm and
  // a human should look," without needing to correlate daily log lines
  // by hand.
  const staleCutoff = new Date(asOf.getTime() - staleAlertDays * 86_400_000).toISOString();
  const { results: staleRows } = await db
    .prepare(`SELECT id FROM firms WHERE status = ?1 AND deletion_requested_at IS NOT NULL AND deletion_requested_at <= ?2`)
    .bind(FIRM_STATUS_DELETED, staleCutoff)
    .all<{ id: string }>();
  if (staleRows.length > 0) {
    console.log(
      `[hard-delete-stale-alert] ${staleRows.length} firm(s) pending deletion past ${staleAlertDays} days: ` +
        staleRows.map((r) => r.id).join(", ")
    );
  }

  return deleted;
}

/**
 * Case/whitespace-insensitive match on admin_email, mirroring
 * `isPermanentlySuppressed()`'s `LOWER(TRIM(email))` convention above (the
 * same normalization `normalizeEmail()` does in JS, pushed into the query).
 * No expression index backs this one (unlike
 * `idx_subscribers_email_normalized`, migration 0003) -- deliberately: the
 * `firms` table is expected to stay small (one row per paying/pilot firm,
 * not per end-user) for a long time, so a full-table scan here is cheap and
 * not worth a migration until real growth says otherwise, unlike
 * `subscribers` (see migration 0008's own comment on `idx_subscribers_firm_id`
 * for why THAT table gets an index up front instead of waiting).
 */
export async function findFirmByAdminEmail(db: D1Database, email: string): Promise<FirmRow | null> {
  const normalized = normalizeEmail(email);
  const row = await db
    .prepare(`SELECT * FROM firms WHERE LOWER(TRIM(admin_email)) = ?1 LIMIT 1`)
    .bind(normalized)
    .first<FirmRow>();
  return row ?? null;
}

/**
 * Task #29 (2026-08-05). Applied only at email-change TOKEN REDEMPTION time
 * (proven control of the new inbox), never at request time. Returns `false`
 * instead of throwing on a UNIQUE-constraint hit (migration 0015) -- the
 * target address can legitimately get claimed by a DIFFERENT firm in the
 * window between when this token was issued and when it's redeemed (e.g. two
 * firms both requesting the same address), and that is a real, expected
 * outcome for the caller to show a clean error for, not a crash.
 *
 * Adversarial-review L1 (2026-08-05): a bare catch-all here would mislabel
 * ANY D1 failure (a transient connectivity blip, a future schema change) as
 * "someone else claimed this email" -- confusing the admin AND burning the
 * single-use token for a failure that had nothing to do with a real
 * conflict. Matches on the specific error text confirmed live against this
 * table's real index (`D1_ERROR: UNIQUE constraint failed: index
 * 'idx_firms_admin_email_unique'...`) and re-throws anything else, so an
 * unrelated failure surfaces as the generic 500 every other route already
 * gets instead of a wrong, misleading "conflict" outcome.
 */
export async function updateFirmAdminEmail(db: D1Database, firmId: string, newEmail: string): Promise<boolean> {
  try {
    await db
      .prepare(`UPDATE firms SET admin_email = ?1 WHERE id = ?2`)
      .bind(newEmail.trim(), firmId)
      .run();
    return true;
  } catch (err) {
    if (err instanceof Error && err.message.includes("idx_firms_admin_email_unique")) {
      return false;
    }
    throw err;
  }
}

/**
 * Generates a raw CSPRNG login token, stores only its hash (see
 * `hashToken()`'s own docstring), and returns the RAW value for the caller
 * to email -- this function is the only place the raw value ever exists
 * outside the recipient's inbox; it is never logged, never stored anywhere
 * else. `expires_at` = now + LOGIN_TOKEN_TTL_MINUTES.
 */
/**
 * What a login token is FOR (migration 0013). Set at issue time from which
 * form the user submitted; read at redemption to decide where they land.
 *
 * Deliberately a closed set with a safe default: anything unrecognised
 * normalises to "login", so a typo or a future caller that forgets the
 * argument degrades to the ORDINARY sign-in rather than the privileged
 * password-set branch.
 */
export type LoginTokenPurpose = "login" | "password_reset" | "email_change";

export function normalizeLoginTokenPurpose(raw: unknown): LoginTokenPurpose {
  if (raw === "password_reset" || raw === "email_change") return raw;
  return "login";
}

/**
 * `pendingNewEmail` (migration 0022, Task #29) is required for -- and only
 * meaningful for -- purpose "email_change": the specific address that was
 * proven reachable by emailing THIS token to it, applied at redemption and
 * never at the redeeming request's discretion (same "intent lives on the
 * token row" reasoning migration 0013 already established for
 * password_reset). Any other purpose leaves it unset/NULL.
 */
export async function createLoginToken(
  db: D1Database,
  firmId: string,
  purpose: LoginTokenPurpose = "login",
  pendingNewEmail: string | null = null,
  /** migration 0045. OPTIONAL and placed LAST (not inserted earlier in
   * this list) deliberately -- this function has dozens of existing
   * positional call sites across the test suite that pass `purpose`/
   * `pendingNewEmail` positionally (e.g. `createLoginToken(db, id,
   * "password_reset")`); inserting memberId any earlier would have
   * silently reinterpreted a purpose STRING as memberId and silently
   * defaulted purpose back to "login" everywhere -- a real, serious
   * near-miss caught by re-reading every call site before running
   * anything, not by a type error (both params are string-shaped).
   * Resolved to the firm's primary_member_id when omitted, same
   * reasoning as createSession()'s own memberId param. */
  memberId?: string
): Promise<{ rawToken: string }> {
  let resolvedMemberId = memberId;
  if (!resolvedMemberId) {
    const firm = await db.prepare(`SELECT primary_member_id FROM firms WHERE id = ?1`).bind(firmId).first<{
      primary_member_id: string | null;
    }>();
    if (!firm?.primary_member_id) {
      throw new Error(`createLoginToken: firm ${firmId} has no primary_member_id and no memberId was given`);
    }
    resolvedMemberId = firm.primary_member_id;
  }
  const rawToken = newToken();
  const tokenHash = await hashToken(rawToken);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + LOGIN_TOKEN_TTL_MINUTES * 60_000).toISOString();
  await db
    .prepare(
      `INSERT INTO firm_login_tokens (id, firm_id, member_id, token_hash, created_at, expires_at, used_at, purpose, pending_new_email)
       VALUES (?1,?2,?3,?4,?5,?6,NULL,?7,?8)`
    )
    .bind(
      newToken(),
      firmId,
      resolvedMemberId,
      tokenHash,
      now.toISOString(),
      expiresAt,
      normalizeLoginTokenPurpose(purpose),
      purpose === "email_change" ? pendingNewEmail : null
    )
    .run();
  return { rawToken };
}

/**
 * Invalidates every UNUSED login token for a firm.
 *
 * Called after a password is successfully set: any other reset link sitting
 * in an inbox (or in a mail archive, or in a forwarded thread) is a live
 * bearer credential for this account, and the whole point of finishing a
 * reset is that the previous ones stop mattering. Only unused rows are
 * touched, so this can never resurrect or alter an already-consumed token.
 */
export async function invalidateOutstandingLoginTokens(db: D1Database, firmId: string): Promise<number> {
  const result = await db
    .prepare(`UPDATE firm_login_tokens SET used_at = ?1 WHERE firm_id = ?2 AND used_at IS NULL`)
    .bind(nowIso(), firmId)
    .run();
  return result.meta.changes ?? 0;
}

/** migration 0045: same intent as invalidateOutstandingLoginTokens() above,
 * scoped to ONE member instead of every member of the firm -- a firm can
 * now have more than one person, and invalidating the whole firm's
 * outstanding tokens on ONE member's email change would silently burn a
 * completely unrelated member's pending invite or password-reset link. */
export async function invalidateOutstandingLoginTokensForMember(db: D1Database, memberId: string): Promise<number> {
  const result = await db
    .prepare(`UPDATE firm_login_tokens SET used_at = ?1 WHERE member_id = ?2 AND used_at IS NULL`)
    .bind(nowIso(), memberId)
    .run();
  return result.meta.changes ?? 0;
}

/** migration 0045: scoped to ONE member instead of the whole firm -- same
 * "don't burn a completely unrelated member's pending request" reasoning
 * as invalidateOutstandingLoginTokensForMember() above. */
export async function invalidateOutstandingEmailChangeTokensForMember(db: D1Database, memberId: string): Promise<number> {
  const result = await db
    .prepare(`UPDATE firm_login_tokens SET used_at = ?1 WHERE member_id = ?2 AND purpose = 'email_change' AND used_at IS NULL`)
    .bind(nowIso(), memberId)
    .run();
  return result.meta.changes ?? 0;
}

/**
 * Hashes the incoming raw token and looks it up by `token_hash` -- the raw
 * value itself is never compared or stored. Single-use (`used_at`) and
 * time-bound (`expires_at`): either an already-used or an expired token is
 * rejected exactly like an invalid one (same "no oracle" posture as every
 * other token check in this file -- store.confirm()/store.stop() also just
 * return null on any of several distinct failure reasons). On success,
 * marks `used_at` so a second attempt with the same raw token -- e.g. an
 * email link opened twice, or a forwarded/leaked copy -- can never succeed
 * again.
 */
export async function verifyAndConsumeLoginToken(
  db: D1Database,
  rawToken: string
): Promise<{ firmId: string; memberId: string; purpose: LoginTokenPurpose; pendingNewEmail: string | null } | null> {
  const tokenHash = await hashToken(rawToken);
  const row = await db
    .prepare(`SELECT * FROM firm_login_tokens WHERE token_hash = ?1`)
    .bind(tokenHash)
    .first<FirmLoginTokenRow>();
  if (!row) return null;
  if (row.used_at) return null;
  if (Date.parse(row.expires_at) <= Date.now()) return null;
  // A pre-0045 token (member_id NULL) can genuinely still be outstanding
  // right at migration time (15-minute TTL) -- treat as invalid rather
  // than crash; it expires on its own within minutes either way.
  if (!row.member_id) return null;
  // Conditional on used_at IS NULL so two concurrent redemptions of one
  // emailed link cannot both succeed (the same shape as the subscriber
  // token; this route previously used an unconditional UPDATE).
  const result = await db
    .prepare(`UPDATE firm_login_tokens SET used_at = ?1 WHERE id = ?2 AND used_at IS NULL`)
    .bind(nowIso(), row.id)
    .run();
  if ((result.meta.changes ?? 0) === 0) return null;
  // The purpose (and, for email_change, the target address) are read from
  // the ROW -- never from anything the redeeming request supplied. See
  // migration 0013 and 0022.
  const purpose = normalizeLoginTokenPurpose(row.purpose);
  return {
    firmId: row.firm_id,
    memberId: row.member_id,
    purpose,
    pendingNewEmail: purpose === "email_change" ? row.pending_new_email ?? null : null,
  };
}

/**
 * Read-only lookup of a login token's purpose AND whether its firm already
 * has a password, for the GET render of /firm/login/verify ONLY (index.ts's
 * actionConfirmPage()) -- never marks the token used. Exists because that
 * page needs to know whether to show the "set a password now" optional
 * field: it's a no-op for a password_reset token (that flow always lands on
 * /set-password/ next) and a no-op for a firm that already has a password
 * (handleFirmLoginVerify() ignores the submitted value either way) --
 * showing the field in either case reads as asking for a password that gets
 * silently discarded (reported directly, 2026-08-03 for the purpose case,
 * VAL-2 2026-08-04 for the already-has-a-password case). Same expired/used-
 * then-treat-as-unknown posture as verifyAndConsumeLoginToken() -- a dead
 * link gets the generic invalid-link error on submit either way, so there is
 * nothing to gain from distinguishing purpose on a token that won't redeem.
 * One joined query, no extra round trip, token still unconsumed.
 */
export async function peekLoginTokenPasswordEligibility(
  db: D1Database,
  rawToken: string
): Promise<{ purpose: LoginTokenPurpose; firmHasPassword: boolean } | null> {
  const tokenHash = await hashToken(rawToken);
  // migration 0045: joined to firm_members (the specific member this token
  // is FOR), not firms -- "does this member already have a password" is
  // the question that actually matters now that more than one person can
  // exist per firm. Field name kept as firmHasPassword (not renamed to
  // memberHasPassword) since every caller of this function still reads it
  // that way; renaming is cosmetic churn with no behavior change.
  const row = await db
    .prepare(
      `SELECT t.used_at, t.expires_at, t.purpose, m.password_hash
       FROM firm_login_tokens t JOIN firm_members m ON m.id = t.member_id
       WHERE t.token_hash = ?1`
    )
    .bind(tokenHash)
    .first<{ used_at: string | null; expires_at: string; purpose: unknown; password_hash: string | null }>();
  if (!row) return null;
  if (row.used_at) return null;
  if (Date.parse(row.expires_at) <= Date.now()) return null;
  return { purpose: normalizeLoginTokenPurpose(row.purpose), firmHasPassword: row.password_hash !== null };
}

/**
 * Generates a raw CSPRNG session token, stores only its hash, and returns
 * the RAW value for the caller to set as the `dr_firm_session` cookie (see
 * index.ts). `expires_at` = now + SESSION_TTL_DAYS.
 */

/**
 * Whether this firm has ever had a session before (2026-08-05, signup
 * notification). Checked BEFORE createSession() inserts the new one, so
 * "true" here means "this login-verify is genuinely the first session this
 * firm has ever had" -- used to fire a one-time internal notification email
 * rather than one on every sign-in. Not race-proof against two truly
 * concurrent first logins (both could read zero before either inserts) --
 * accepted: the cost of a rare duplicate internal notification is far lower
 * than the complexity of locking this, and it is not a security boundary.
 */
/**
 * Task #7 (2026-08-06): operator-managed block, separate from validation.ts's
 * compiled-in DISPOSABLE_EMAIL_DOMAINS/COMPETITOR_EMAIL_DOMAINS (migration
 * 0023's own docstring explains the split). Domain matching reuses the exact
 * same "exact match or real subdomain" semantics as validation.ts's
 * matchesBlockedDomain() -- done in JS after a plain SELECT rather than a SQL
 * LIKE, since a domain containing `%`/`_` (SQL wildcard chars) could
 * otherwise match more than intended. The domain-pattern list is expected to
 * stay small (a curated, manually-managed blocklist), so fetching all of it
 * per check is cheap.
 */
export async function isEmailBlocklisted(db: D1Database, email: string): Promise<boolean> {
  const emailLower = email.toLowerCase();
  const domain = emailLower.slice(emailLower.lastIndexOf("@") + 1);

  const exactHit = await db
    .prepare(`SELECT 1 FROM signup_blocklist WHERE pattern_type = 'email' AND pattern = ?1 LIMIT 1`)
    .bind(emailLower)
    .first();
  if (exactHit) return true;
  // SEC-42 site 3 (2026-10-24): the exact match above lets a +tag/dot alias
  // of a blocklisted address (abuser+1@, a.buser@) straight through, so an
  // operator who blocked one address hadn't blocked its aliases. Compare
  // cooldownKey() on both sides -- folded in JS, not SQL, so it holds
  // whatever form the pattern was stored in. Same small curated list as the
  // domain fetch below.
  const emailKey = cooldownKey(emailLower);
  const { results: emailPatterns } = await db
    .prepare(`SELECT pattern FROM signup_blocklist WHERE pattern_type = 'email'`)
    .all<{ pattern: string }>();
  if ((emailPatterns ?? []).some((r) => cooldownKey(r.pattern) === emailKey)) return true;
  if (!domain) return false;

  const { results } = await db
    .prepare(`SELECT pattern FROM signup_blocklist WHERE pattern_type = 'domain'`)
    .all<{ pattern: string }>();
  return (results ?? []).some((r) => domain === r.pattern || domain.endsWith(`.${r.pattern}`));
}

export async function hasAnyFirmSession(db: D1Database, firmId: string): Promise<boolean> {
  const row = await db.prepare(`SELECT 1 FROM firm_sessions WHERE firm_id = ?1 LIMIT 1`).bind(firmId).first();
  return row !== null;
}

export async function createSession(
  db: D1Database,
  firmId: string,
  /** migration 0045. WHICH person this session belongs to -- see
   * firm_members' own docstring. OPTIONAL and resolved to the firm's own
   * primary_member_id when omitted -- this is what keeps every existing
   * caller (production login handlers passed through their own resolved
   * member below, but the many test-suite helpers across this codebase
   * that call `createSession(env.DB, firm.id)` directly, bypassing the
   * real login handlers for setup speed) working unchanged: a freshly
   * createFirm()-ed test firm always has exactly one partner, so
   * resolving "the firm's primary member" is exactly correct for that
   * single-partner case, with zero call-site changes required. */
  memberId?: string,
  /** migration 0014. TRUE only when this session was minted by redeeming a
   * password-RESET token, which proves control of the account's email inbox
   * and is therefore allowed to set a password without knowing the old one.
   * Derived from the token row, never from anything a client sends. */
  passwordResetAuthorized = false
): Promise<{ rawSessionToken: string }> {
  let resolvedMemberId = memberId;
  if (!resolvedMemberId) {
    const firm = await db.prepare(`SELECT primary_member_id FROM firms WHERE id = ?1`).bind(firmId).first<{
      primary_member_id: string | null;
    }>();
    if (!firm?.primary_member_id) {
      throw new Error(`createSession: firm ${firmId} has no primary_member_id and no memberId was given`);
    }
    resolvedMemberId = firm.primary_member_id;
  }
  const rawSessionToken = newToken();
  const sessionTokenHash = await hashToken(rawSessionToken);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_DAYS * 86_400_000).toISOString();
  await db
    .prepare(
      `INSERT INTO firm_sessions (id, firm_id, member_id, session_token_hash, created_at, expires_at, last_seen_at, password_reset_authorized)
       VALUES (?1,?2,?3,?4,?5,?6,?7,?8)`
    )
    .bind(
      newToken(), firmId, resolvedMemberId, sessionTokenHash, now.toISOString(), expiresAt, now.toISOString(),
      passwordResetAuthorized ? 1 : 0
    )
    .run();
  return { rawSessionToken };
}

/**
 * Spends the one-shot reset authority.
 *
 * Called immediately after a successful password set, so one emailed link
 * authorises exactly ONE password change. Without this the flag would sit on
 * a 30-day session and let anyone holding that cookie rewrite the password
 * repeatedly without ever knowing the old one -- which is the very thing the
 * prove-the-current-password rule exists to prevent.
 */
export async function clearSessionResetAuthorization(db: D1Database, sessionId: string): Promise<void> {
  await db
    .prepare(`UPDATE firm_sessions SET password_reset_authorized = 0 WHERE id = ?1`)
    .bind(sessionId)
    .run();
}

/**
 * Hashes the incoming raw session token and looks it up by
 * `session_token_hash`. Rejects an expired session. On success, updates
 * `last_seen_at` to now -- deliberately does NOT extend `expires_at` (no
 * sliding-window renewal): a hard 30-day session lifetime from creation is
 * simpler to reason about and test, and is a deliberate MVP simplification
 * -- a real product might want sliding renewal so an active user is never
 * logged out mid-use, but that's a real design decision for a later pass,
 * not something to sneak in un-discussed here.
 */
export async function verifySession(
  db: D1Database,
  rawSessionToken: string
): Promise<
  | { firmId: string; sessionId: string; memberId: string; role: FirmMemberRole; passwordResetAuthorized: boolean; recentlyAuthenticated: boolean; firmStatus: string }
  | null
> {
  const sessionTokenHash = await hashToken(rawSessionToken);
  // JOIN firms so the caller learns the firm's CURRENT status in the same
  // query, not a second round trip -- a suspended firm's session must stop
  // working the moment status changes, not just at its next re-authenticate.
  // (AuditLab F-1, 2026-08-02: `firms.status` was previously enforced on 2
  // of 12+ firm routes; requireFirmSession() is the one gate every one of
  // them already calls, so fixing it here fixes all of them at once.)
  //
  // migration 0045: INNER JOIN firm_members, requiring removed_at IS NULL
  // -- same posture as the firm_status check right above it. A member who
  // was removed from a firm must stop working the moment they're removed,
  // not just at their session's natural 30-day expiry; a plain JOIN (not
  // LEFT JOIN) makes a removed member's lingering session simply not
  // resolve, the same "fail closed" shape firm_status already uses.
  const row = await db
    .prepare(
      `SELECT s.*, f.status AS firm_status, m.role AS member_role
         FROM firm_sessions s
         JOIN firms f ON f.id = s.firm_id
         JOIN firm_members m ON m.id = s.member_id AND m.removed_at IS NULL
        WHERE s.session_token_hash = ?1`
    )
    .bind(sessionTokenHash)
    .first<FirmSessionRow & { firm_status: string; member_role: FirmMemberRole }>();
  if (!row) return null;
  if (Date.parse(row.expires_at) <= Date.now()) return null;
  await db.prepare(`UPDATE firm_sessions SET last_seen_at = ?1 WHERE id = ?2`).bind(nowIso(), row.id).run();
  // sessionId (2026-07-30, CPE-hours tracker): the session row's own id was
  // already fetched above -- returning it too (previously discarded) costs
  // nothing extra and lets cpe_entries.entered_by_firm_session_id record
  // WHICH session logged an entry, not just which firm.
  return {
    firmId: row.firm_id,
    sessionId: row.id,
    memberId: row.member_id as string,
    role: row.member_role,
    // Strict truthiness on 1 -- a NULL from a pre-0014 row, or anything
    // unexpected, must read as NOT authorized. The permissive direction is
    // the dangerous one here. SEC-47: also NOT authorized once the session
    // is older than PASSWORD_RESET_AUTHORITY_TTL_MINUTES, or if created_at
    // doesn't parse -- the same fail-closed direction.
    passwordResetAuthorized:
      (row as { password_reset_authorized?: unknown }).password_reset_authorized === 1 &&
      Date.now() - Date.parse(row.created_at) <= PASSWORD_RESET_AUTHORITY_TTL_MINUTES * 60_000,
    // SEC-48: same fail-closed direction -- an unparseable created_at is NaN,
    // which fails the comparison and reads as NOT recent.
    recentlyAuthenticated: Date.now() - Date.parse(row.created_at) <= RECENT_AUTH_WINDOW_MINUTES * 60_000,
    firmStatus: row.firm_status,
  };
}

/** Logout: hash + delete the matching session row. Idempotent -- deleting a
 * session that doesn't exist (already logged out, already expired and
 * reaped, or a garbage cookie value) is a silent no-op, not an error;
 * index.ts's handleFirmLogout() always returns the same success response
 * regardless. */
export async function deleteSession(db: D1Database, rawSessionToken: string): Promise<void> {
  const sessionTokenHash = await hashToken(rawSessionToken);
  await db.prepare(`DELETE FROM firm_sessions WHERE session_token_hash = ?1`).bind(sessionTokenHash).run();
}

// ---------------------------------------------------------------------------
// Firm-dashboard MVP (2026-07-28, step 2/3) -- staff license CRUD. Every
// function below that reads or writes a specific subscriber row takes
// `firmId` and filters/binds it directly in its OWN SQL statement (not "the
// caller already checked, so I don't need to") -- the same defense-in-depth
// posture this file already applies to input sanitization
// (sanitizeFirstName()/sanitizeFreeText() re-called here even though
// index.ts's request layer already validated). A future route that forgets
// to re-check ownership still cannot cross firm A/firm B here, because the
// WHERE clause itself enforces it.
// ---------------------------------------------------------------------------

/**
 * Every row on firm `firmId`'s roster EXCEPT ones an admin has explicitly
 * removed (stop_reason = STOP_REASON_REMOVED_BY_ADMIN) -- see that
 * constant's own comment for why "removed" needed a distinct value from the
 * existing "renewed"/"unsubscribed" reasons. A row stopped for any OTHER
 * reason (the subscriber renewed via their own email link and hasn't been
 * re-armed, or unsubscribed themselves) still appears -- index.ts's
 * toFirmLicenseJson() maps that to a "needs-attention" status so the admin
 * notices it, rather than silently disappearing the way a truly-removed
 * person does.
 */
export async function listFirmLicenses(db: D1Database, firmId: string): Promise<SubscriberRow[]> {
  const { results } = await db
    .prepare(
      `SELECT * FROM subscribers
       WHERE firm_id = ?1 AND NOT (status = ?2 AND stop_reason = ?3)`
    )
    .bind(firmId, STATUS_STOPPED, STOP_REASON_REMOVED_BY_ADMIN)
    .all<SubscriberRow>();
  return results;
}

/** AuditLab MAP-1 (MEDIUM, 2026-08-07): the firm's own roster's distinct
 * home states, for scope-based mobility-check rate limiting -- a query
 * for a state the firm actually has staff in is the firm reviewing its
 * own data, not harvesting. Same "on the roster" definition as
 * listFirmLicenses() above (excludes admin-removed rows) so removing a
 * staffer doesn't retroactively meter a state the firm was legitimately
 * reviewing, per Devin's own spec for this fix. */
export async function getFirmRosterStateSlugs(db: D1Database, firmId: string): Promise<Set<string>> {
  const { results } = await db
    .prepare(
      `SELECT DISTINCT state_slug FROM subscribers
       WHERE firm_id = ?1 AND NOT (status = ?2 AND stop_reason = ?3)`
    )
    .bind(firmId, STATUS_STOPPED, STOP_REASON_REMOVED_BY_ADMIN)
    .all<{ state_slug: string }>();
  return new Set(results.map((r) => r.state_slug));
}

export interface ActivityLogRow {
  id: string;
  firm_id: string;
  subscriber_id: string;
  staff_label: string | null;
  email: string;
  event_type: string;
  created_at: string;
}

/** Task #26 (migration 0025). Best-effort by every call site (never allowed
 * to roll back the mutation it's logging) -- see this file's own convention
 * for the transparency emails right next to each call site. */
export async function logActivity(
  db: D1Database,
  input: { firmId: string; subscriberId: string; staffLabel: string | null; email: string; eventType: string }
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO activity_log (id, firm_id, subscriber_id, staff_label, email, event_type, created_at)
       VALUES (?1,?2,?3,?4,?5,?6,?7)`
    )
    .bind(newToken(), input.firmId, input.subscriberId, input.staffLabel, input.email, input.eventType, nowIso())
    .run();
}

/** Newest-first, capped -- this is a "Recent Activity" panel, not a full
 * audit-export surface. */
export async function listRecentActivity(db: D1Database, firmId: string, limit: number): Promise<ActivityLogRow[]> {
  const { results } = await db
    .prepare(`SELECT * FROM activity_log WHERE firm_id = ?1 ORDER BY created_at DESC LIMIT ?2`)
    .bind(firmId, limit)
    .all<ActivityLogRow>();
  return results;
}

/** Roadmap #8 (2026-08-07): the "dates tracked" half of the audit-trail
 * export -- every roster event, uncapped (unlike listRecentActivity()'s
 * own small-panel cap above), oldest first (a chronological record reads
 * more naturally start-to-end than newest-first for an export). */
export async function listActivityLogForFirm(db: D1Database, firmId: string): Promise<ActivityLogRow[]> {
  const { results } = await db
    .prepare(`SELECT * FROM activity_log WHERE firm_id = ?1 ORDER BY created_at ASC`)
    .bind(firmId)
    .all<ActivityLogRow>();
  return results;
}

// ---------------------------------------------------------------------------
// Reminder-send log (2026-08-07, roadmap #8, migration 0035). The "dates
// reminded" half of the audit-trail export -- see that migration's own
// docstring for why this is a NEW table rather than a reshaping of
// subscribers.reminders_sent (which stays exactly as-is, still the atomic
// claim/dedupe mechanism reminder delivery depends on).
// ---------------------------------------------------------------------------

export interface ReminderLogRow {
  id: string;
  firm_id: string;
  subscriber_id: string;
  threshold_days: number;
  sent_at: string;
}

/** Called ONLY after a real, successful send (scheduler.ts, right where
 * `summary.sent += 1` already fires) -- never on a claimed-but-failed or
 * unclaimed attempt. Best-effort by the caller, same posture as every
 * other non-critical logging call in this codebase: a logging failure
 * must never affect whether the actual reminder delivery counts as sent. */
export async function logReminderSent(db: D1Database, firmId: string, subscriberId: string, thresholdDays: number): Promise<void> {
  await db
    .prepare(`INSERT INTO reminder_log (id, firm_id, subscriber_id, threshold_days, sent_at) VALUES (?1,?2,?3,?4,?5)`)
    .bind(newToken(), firmId, subscriberId, thresholdDays, nowIso())
    .run();
}

export async function listReminderLogForFirm(db: D1Database, firmId: string): Promise<ReminderLogRow[]> {
  const { results } = await db
    .prepare(`SELECT * FROM reminder_log WHERE firm_id = ?1 ORDER BY sent_at ASC`)
    .bind(firmId)
    .all<ReminderLogRow>();
  return results;
}

/**
 * Same "on the roster" definition as listFirmLicenses() (excludes only
 * admin-removed rows), but a COUNT instead of hydrating every row -- for the
 * BILL-1 seat-cap check, which runs on every staff-create request and only
 * needs the number.
 */
export async function countFirmRosterLines(db: D1Database, firmId: string): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM subscribers
       WHERE firm_id = ?1 AND NOT (status = ?2 AND stop_reason = ?3)`
    )
    .bind(firmId, STATUS_STOPPED, STOP_REASON_REMOVED_BY_ADMIN)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/**
 * SEATS used by this firm (Devin 2026-10-10, option 2b): distinct PEOPLE, not
 * roster lines -- one person in several states is one seat, and firm-entity
 * ("-firm") lines use none. See seat_usage.ts for the identity rule and the
 * ceilings. Every seat comparison (add gate, checkout tier, portal config,
 * over-cap emails, subscription sync, pause reconciler) goes through here or
 * through computeSeatUsage() on the same rows, so they cannot disagree.
 * Raw line count (demo seeding only): countFirmRosterLines() above.
 */
export async function countFirmLicenses(db: D1Database, firmId: string): Promise<number> {
  return computeSeatUsage(await listFirmLicenses(db, firmId)).people;
}

// ---------------------------------------------------------------------------
// Roster-pause picker (PR6-B, migration 0086, 2026-10-02). Devin's ruling,
// via orchestrator: the trial seat cap is 35 (tiers.ts's TRIAL_SEAT_CAP
// equivalent, imported here as the top FIRM_TIERS entry's own cap via
// seatCapForFirmTier -- see reconcileRosterPauseState()'s own comment for
// why it reads the firm's ORDINARY (non-trial) cap, not that one), not
// unlimited -- but a firm can still have added up to 35 staff during the
// trial, which is still above the free tier's own cap (3, or 25 if
// grandfathered) once the trial lapses unpaid. At that point the admin
// picks which staff stay active; everyone else is PAUSED (no reminders,
// nothing deleted, restored the moment the roster is back at or under cap
// -- an upgrade, or the admin removing staff another way). Days 14-21 are a
// grace window before the automatic default applies -- see
// rosterPauseGraceHasElapsed()'s own comment below.
// ---------------------------------------------------------------------------

/**
 * The single source of truth for "is this firm currently over its own
 * (non-trial) free/paid cap, unpaid, and NOT mid-trial" -- the one state
 * where roster pausing is even relevant. A paid firm's own cap is enforced
 * at add-staff time already (BILL-1) and never needs pausing; a firm still
 * mid-trial is deliberately exempt (TRIAL_SEAT_CAP covers it) until the
 * trial itself lapses.
 */
// PR6-D (Devin ruling via orchestrator, pr6d, 2026-10-02): trial end (day
// 14) is not the moment the AUTOMATIC default-pause applies. Days 14-21 are
// a grace window -- everyone keeps reminders regardless of cap, giving the
// admin time to choose, and the default (earliest-`cap` stay active) only
// applies at day 21 if they haven't. The admin's own explicit pick
// (active_staff_choice_at) is never subject to this delay -- it can be made
// and takes effect at any point, including during grace; only the
// AUTOMATIC fallback is deferred. A firm with no trial_ends_at at all (pre-
// PR6, or malformed) has no grace window to be in, so it falls through to
// immediate reconciliation same as before this fix.
const ROSTER_PAUSE_GRACE_DAYS = 7;

function rosterPauseGraceHasElapsed(trialEndsAt: string | null): boolean {
  if (!trialEndsAt) return true;
  const t = Date.parse(trialEndsAt);
  if (!Number.isFinite(t)) return true;
  return Date.now() >= t + ROSTER_PAUSE_GRACE_DAYS * 86_400_000;
}

/**
 * Over this firm's own (non-trial) cap, unpaid, and not mid-trial -- the
 * base condition both firmNeedsRosterPauseReconciliation() below and the
 * active-picks handler (index.ts) need, factored out so they can't drift.
 *
 * AuditLab PR6-H (MEDIUM, 2026-10-02, on 413ab77af): `POST
 * /firm/licenses/active-picks` had no check at all before recording a
 * choice, so a pick made WHILE STILL MID-TRIAL set `active_staff_choice_at`
 * even though there was nothing to choose between yet (the trial covers
 * the whole roster) -- `reconcileRosterPauseState()`'s own mid-trial branch
 * then unpaused everyone the pick had just paused (trial exemption wins),
 * but the choice marker survived. When the trial later lapsed, the
 * "admin already chose" branch early-returned on that stale marker, so
 * the over-cap roster was NEVER actually paused -- a one-call, permanent,
 * self-service bypass of the entire PR6-B mechanism. Exported so
 * handleFirmRosterActivePicks() can refuse the pick outright (400) rather
 * than recording a choice that isn't meaningful yet -- a pick is refused
 * for the identical reason reconciliation would have been a no-op anyway,
 * so this single function is what both call sites trust instead of two
 * independently-maintained conditions that could drift. (The grace window,
 * PR6-D, does NOT gate this -- an admin picking during grace is choosing
 * early, which this function correctly treats as meaningful; only the
 * AUTOMATIC default is deferred by grace, never the admin's own action.)
 */
export function firmRosterOverCapUnpaidPostTrial(firm: FirmRow, liveRosterCount: number): boolean {
  if (checkPaidFeatureAccess(firm).allowed) return false;
  if (hasActiveTrial(firm.trial_ends_at)) return false;
  const cap = seatCapForFirmTier(firm.plan_tier, firm.created_at);
  return liveRosterCount > cap;
}

function firmNeedsRosterPauseReconciliation(firm: FirmRow, liveRosterCount: number): boolean {
  if (!firmRosterOverCapUnpaidPostTrial(firm, liveRosterCount)) return false;
  if (firm.active_staff_choice_at) return true;
  return rosterPauseGraceHasElapsed(firm.trial_ends_at);
}

/**
 * Reconciles ONE firm's subscriber rows' `paused_at` against its current
 * (non-trial) cap -- idempotent and safe to call from multiple places
 * (GET /firm/licenses on load, the checkout webhook on upgrade, and the
 * nightly runRosterPauseReconciliationPass() cron for a firm that never
 * logs back in) rather than depending on exactly one of them running.
 *
 *   under/at cap, or paid, or mid-trial  -> unpause everyone (covers
 *                                           "upgrade restores all instantly"
 *                                           and the ordinary non-trial case)
 *   over cap, trial lapsed < 7 days ago,
 *     no explicit admin choice yet       -> unpause everyone (grace window,
 *                                           PR6-D -- nobody auto-paused
 *                                           before day 21 of a 14-day trial)
 *   over cap, grace elapsed (>= 7 days),
 *     no explicit admin choice           -> pause all but the earliest-
 *                                           added `cap` rows (by created_at)
 *   over cap, admin HAS chosen           -> leave existing paused_at exactly
 *                                           as the admin's own pick set it
 *                                           (applies immediately, grace or
 *                                           not);
 *                                           never silently revert to the
 *                                           earliest-N default once a real
 *                                           choice exists
 *
 * Returns the firm's current live roster (post-reconciliation) so a caller
 * that already needs it (the dashboard load) doesn't have to re-fetch.
 */
export async function reconcileRosterPauseState(db: D1Database, firmId: string): Promise<SubscriberRow[]> {
  const firm = await getFirmById(db, firmId);
  const roster = await listFirmLicenses(db, firmId);
  if (!firm) return roster;

  if (!firmNeedsRosterPauseReconciliation(firm, computeSeatUsage(roster).people)) {
    // SecurityLab PR6-M (MEDIUM, 2026-10-03): `active_staff_choice_at` records
    // that a pick happened but carries no payload of its own -- the payload
    // IS the `paused_at` wholesale-unpause this branch just below performs
    // (e.g. on upgrade to paid). Leaving the marker set here meant a later
    // cancel-while-still-over-cap re-entered the `firm.active_staff_choice_at`
    // early-return below with the payload already gone, permanently
    // disarming the earliest-N default. Clear it in the same branch that
    // wipes the payload, so a later reconcile sees "no real choice" and
    // re-applies the default instead of trusting a marker with nothing behind it.
    if (firm.active_staff_choice_at) {
      await db.prepare(`UPDATE firms SET active_staff_choice_at = NULL WHERE id = ?1`).bind(firmId).run();
    }
    const anyPaused = roster.some((r) => r.paused_at !== null);
    if (anyPaused) {
      await db.prepare(`UPDATE subscribers SET paused_at = NULL WHERE firm_id = ?1 AND paused_at IS NOT NULL`).bind(firmId).run();
      return roster.map((r) => ({ ...r, paused_at: null }));
    }
    return roster;
  }

  if (firm.active_staff_choice_at) {
    // The admin has made a real choice -- reconciliation never overrides
    // it. (A roster that grew further past that same choice just stays
    // over-cap on the un-chosen side; the admin can always re-pick.)
    //
    // ONE exception (AuditLab SEAT-3, 2026-10-13): firm-entity lines use no
    // seat and are never the admin's to pause. Picks made before the
    // setRosterActivePicks() guard existed may have paused some; restore them
    // here so a firm that already hit this heals on its next dashboard load
    // or nightly pass without having to re-pick.
    const pausedFirmLines = roster.filter((r) => isFirmEntityRow(r) && r.paused_at !== null);
    if (pausedFirmLines.length > 0) {
      const placeholders = pausedFirmLines.map((_, i) => `?${i + 2}`).join(", ");
      await db
        .prepare(`UPDATE subscribers SET paused_at = NULL WHERE firm_id = ?1 AND id IN (${placeholders})`)
        .bind(firmId, ...pausedFirmLines.map((r) => r.id))
        .run();
      const healed = new Set(pausedFirmLines.map((r) => r.id));
      return roster.map((r) => (healed.has(r.id) ? { ...r, paused_at: null } : r));
    }
    return roster;
  }

  const cap = seatCapForFirmTier(firm.plan_tier, firm.created_at);
  // Seats are PEOPLE (seat_usage.ts): the earliest-added `cap` people stay
  // active with ALL their lines, firm-entity lines never use a seat so they
  // stay active too, everyone else's lines are paused.
  const sorted = [...roster].sort((a, b) => a.created_at.localeCompare(b.created_at));
  const activePeople = new Set<string>();
  const activeIds = new Set<string>();
  for (const r of sorted) {
    if (isFirmEntityRow(r)) {
      activeIds.add(r.id);
      continue;
    }
    const key = personKeyForEmail(r.email);
    if (activePeople.has(key)) {
      activeIds.add(r.id);
    } else if (activePeople.size < cap) {
      activePeople.add(key);
      activeIds.add(r.id);
    }
  }
  const now = nowIso();
  const toPause = roster.filter((r) => !activeIds.has(r.id) && r.paused_at === null).map((r) => r.id);
  const toUnpause = roster.filter((r) => activeIds.has(r.id) && r.paused_at !== null).map((r) => r.id);
  for (const id of toPause) {
    await db.prepare(`UPDATE subscribers SET paused_at = ?1 WHERE id = ?2`).bind(now, id).run();
  }
  for (const id of toUnpause) {
    await db.prepare(`UPDATE subscribers SET paused_at = NULL WHERE id = ?1`).bind(id).run();
  }
  return roster.map((r) => (activeIds.has(r.id) ? { ...r, paused_at: null } : { ...r, paused_at: r.paused_at ?? now }));
}

/**
 * The admin's own explicit picker action -- POST /firm/licenses/active-picks
 * (index.ts). `activeSubscriberIds` must already be validated by the
 * caller (real ids, owned by this firm, count <= this firm's own cap) --
 * this function trusts its input the same way updateFirmLicense() etc. do,
 * leaving ownership/bounds checks to the HTTP layer where the session is.
 * Sets firms.active_staff_choice_at so reconcileRosterPauseState() never
 * silently re-applies the earliest-added default over a real choice again.
 */
export async function setRosterActivePicks(db: D1Database, firmId: string, requestedSubscriberIds: string[]): Promise<void> {
  const now = nowIso();
  const markerStmt = db.prepare(`UPDATE firms SET active_staff_choice_at = ?1 WHERE id = ?2`).bind(now, firmId);
  // AuditLab SEAT-3 (MEDIUM, 2026-10-13): the firm's OWN permit/registration
  // lines use no staff seat (seat_usage.ts), so the picker must never pause
  // them -- the same force-keep reconcileRosterPauseState() applies to the
  // default path. Enforced HERE, server-side, because the picker UI lists every
  // row as an undifferentiated checkbox and reconcile's "admin already chose"
  // early-return never reaches its own force-keep loop; an unchecked firm line
  // was paused permanently and its renewal reminders stopped silently.
  const firmEntityIds = (await listFirmLicenses(db, firmId)).filter((r) => isFirmEntityRow(r)).map((r) => r.id);
  const activeSubscriberIds = [...new Set([...requestedSubscriberIds, ...firmEntityIds])];
  if (activeSubscriberIds.length === 0) {
    // An empty pick is a deliberate, valid choice (pause everyone) -- NOT
    // the same as "no choice yet." Caught by its own test after the first
    // draft of this function wrongly treated length===0 as "nothing to do"
    // and left every row at whatever paused_at it already had.
    // SEAT-3: pausing by firm_id with no firm-entity exclusion is only safe because of the
    // union above -- this branch is reachable only when the firm has NO firm-entity rows. If
    // that union is ever refactored out, exclude firm-entity rows here too.
    await db.batch([markerStmt, db.prepare(`UPDATE subscribers SET paused_at = ?1 WHERE firm_id = ?2`).bind(now, firmId)]);
    return;
  }
  // SecurityLab PR6-N (LOW, 2026-10-03): these were 3 separate awaited round
  // trips, so between the wholesale unpause and the re-pause-not-in-list
  // statement the firm had NO pause state at all. db.batch() runs as one
  // transaction, closing that window -- same idiom this file already uses
  // in createSubscriberLoginToken() for the identical hazard.
  const placeholders = activeSubscriberIds.map((_, i) => `?${i + 2}`).join(", ");
  await db.batch([
    markerStmt,
    db.prepare(`UPDATE subscribers SET paused_at = NULL WHERE firm_id = ?1`).bind(firmId),
    db
      .prepare(`UPDATE subscribers SET paused_at = ?1 WHERE firm_id = ?${activeSubscriberIds.length + 2} AND id NOT IN (${placeholders})`)
      .bind(now, ...activeSubscriberIds, firmId),
  ]);
}

/**
 * Candidate firm ids for the nightly runRosterPauseReconciliationPass()
 * (scheduler.ts) -- any firm whose trial has ever been granted and has
 * already lapsed. Deliberately broad (does not pre-filter on plan_tier or
 * roster size in SQL): reconcileRosterPauseState() itself re-derives
 * "paid, or under cap -> unpause everyone" per firm, so a firm that
 * upgraded or never went over cap is simply a fast no-op there rather than
 * a second place this list's own filtering logic could drift from it.
 */
export async function listFirmIdsWithLapsedTrial(db: D1Database, nowIsoStr: string): Promise<string[]> {
  const { results } = await db
    .prepare(`SELECT id FROM firms WHERE trial_ends_at IS NOT NULL AND trial_ends_at < ?1 AND status = 'active' AND is_test_tenant = 0 AND demo_locked = 0`)
    .bind(nowIsoStr)
    .all<{ id: string }>();
  return results.map((r) => r.id);
}

/** Candidate firms for the "your trial ends soon" notice -- trial ends
 * within `windowDays`, hasn't ended yet, never notified. */
export async function listFirmsForTrialEndingSoonNotice(db: D1Database, nowIsoStr: string, windowEndIsoStr: string): Promise<FirmRow[]> {
  const { results } = await db
    .prepare(
      `SELECT * FROM firms
       WHERE trial_ends_at IS NOT NULL AND trial_ends_at >= ?1 AND trial_ends_at < ?2
         AND trial_ending_soon_notified_at IS NULL AND status = 'active' AND is_test_tenant = 0 AND demo_locked = 0`
    )
    .bind(nowIsoStr, windowEndIsoStr)
    .all<FirmRow>();
  return results;
}

/** Candidate firms for the "your trial ended, N staff paused" notice --
 * trial already lapsed, never notified. The caller (scheduler.ts) still
 * has to check whether anyone actually ended up paused after reconciling
 * -- a firm that never went over cap gets no notice despite matching here. */
export async function listFirmsForRosterPausedNotice(db: D1Database, nowIsoStr: string): Promise<FirmRow[]> {
  const { results } = await db
    .prepare(
      `SELECT * FROM firms
       WHERE trial_ends_at IS NOT NULL AND trial_ends_at < ?1
         AND roster_paused_notified_at IS NULL AND status = 'active' AND is_test_tenant = 0 AND demo_locked = 0`
    )
    .bind(nowIsoStr)
    .all<FirmRow>();
  return results;
}

/** Same one-time-marker shape as claimReferralReward() above -- atomic,
 * idempotent: a second call for the same firm is a harmless no-op. */
export async function claimTrialEndingSoonNotice(db: D1Database, firmId: string): Promise<boolean> {
  const result = await db
    .prepare(`UPDATE firms SET trial_ending_soon_notified_at = ?1 WHERE id = ?2 AND trial_ending_soon_notified_at IS NULL`)
    .bind(nowIso(), firmId)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

export async function claimRosterPausedNotice(db: D1Database, firmId: string): Promise<boolean> {
  const result = await db
    .prepare(`UPDATE firms SET roster_paused_notified_at = ?1 WHERE id = ?2 AND roster_paused_notified_at IS NULL`)
    .bind(nowIso(), firmId)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Stripe billing (2026-08-05, migration 0018).
// ---------------------------------------------------------------------------

/**
 * Flips a firm onto a paid tier and records its Stripe ids -- the ONLY place
 * `firms.plan_tier` is written by the billing path (handleStripeWebhook's
 * `checkout.session.completed` branch is the sole caller). Also used by the
 * `customer.subscription.deleted` branch to revert a firm to `pilot`, so
 * `stripeSubscriptionId` is nullable: a reverted-to-pilot firm keeps its
 * `stripe_customer_id` (so a future checkout reuses the same Customer) but
 * loses the now-cancelled subscription id.
 */
export async function updateFirmBilling(
  db: D1Database,
  firmId: string,
  fields: {
    planTier: string;
    stripeCustomerId: string;
    stripeSubscriptionId: string | null;
    // PR6 (migration 0085, 2026-10-02). Optional so the existing
    // customer.subscription.deleted call site (which reverts to 'free' and
    // has no interval to report) can keep passing 3 fields -- undefined
    // leaves the column exactly as it already was rather than forcing a
    // value on a call site this feature doesn't touch.
    billingInterval?: "annual" | "monthly";
  }
): Promise<void> {
  if (fields.billingInterval) {
    await db
      .prepare(
        `UPDATE firms SET plan_tier = ?1, stripe_customer_id = ?2, stripe_subscription_id = ?3, billing_interval = ?4 WHERE id = ?5`
      )
      .bind(fields.planTier, fields.stripeCustomerId, fields.stripeSubscriptionId, fields.billingInterval, firmId)
      .run();
    return;
  }
  await db
    .prepare(
      `UPDATE firms SET plan_tier = ?1, stripe_customer_id = ?2, stripe_subscription_id = ?3 WHERE id = ?4`
    )
    .bind(fields.planTier, fields.stripeCustomerId, fields.stripeSubscriptionId, firmId)
    .run();
}

// ---------------------------------------------------------------------------
// Founding Firms (migration 0090, Devin 2026-10-09). Rows are written only by
// the operator script; the Worker reads at checkout and stamps once at
// checkout.session.completed.
// ---------------------------------------------------------------------------

export interface FoundingFirmGrantRow {
  slot: number;
  firm_id: string | null; // NULL once the firm is hard-deleted
  granted_at: string;
  verified_by: string;
  evidence_note: string;
  trial_started_at: string | null;
  stripe_subscription_id: string | null;
}

export async function getFoundingFirmGrant(db: D1Database, firmId: string): Promise<FoundingFirmGrantRow | null> {
  const row = await db
    .prepare(`SELECT * FROM founding_firm_grants WHERE firm_id = ?1 LIMIT 1`)
    .bind(firmId)
    .first<FoundingFirmGrantRow>();
  return row ?? null;
}

/**
 * Stamps the grant as used: true for the call that moved trial_started_at
 * from NULL, and true again for a re-run with the SAME subscription id (SEC-90
 * remedy 3 re-enters a webhook whose first run may already have stamped; a
 * re-run must not read its own earlier stamp as "no grant" and cancel the
 * subscription it just recorded -- SecurityLab 2026-11-12). COALESCE keeps the
 * original trial start on that re-run. Keyed on firm_id ALONE (UNIQUE), never
 * on a slot taken from session metadata: a slot number can go stale (revoke +
 * re-grant between session creation and completion), and a stale-slot miss
 * must not be confused with a live grant (AuditLab FFT-1). `false` therefore
 * means exactly "this firm has no unstarted grant, and its started grant is
 * not this subscription's".
 */
export async function claimFoundingFirmTrialStart(
  db: D1Database,
  firmId: string,
  stripeSubscriptionId: string
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE founding_firm_grants SET trial_started_at = COALESCE(trial_started_at, ?1), stripe_subscription_id = ?2
       WHERE firm_id = ?3 AND (trial_started_at IS NULL OR stripe_subscription_id = ?2)`
    )
    .bind(nowIso(), stripeSubscriptionId, firmId)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

/** Self-serve cancel/resume (migration 0021) -- display/UI state only, see
 * that migration's own comment for why this never touches plan_tier. */
export async function updateFirmCancellation(
  db: D1Database,
  firmId: string,
  fields: { cancelAtPeriodEnd: boolean; currentPeriodEnd: string }
): Promise<void> {
  await db
    .prepare(`UPDATE firms SET cancel_at_period_end = ?1, current_period_end = ?2 WHERE id = ?3`)
    .bind(fields.cancelAtPeriodEnd ? 1 : 0, fields.currentPeriodEnd, firmId)
    .run();
}

/**
 * Looked up by `customer.subscription.deleted`/`invoice.payment_failed`
 * webhook branches -- those events carry only the Stripe subscription id,
 * not the original Checkout Session's `metadata.firm_id`, so this is the
 * only way back to the firm row for them.
 */
export async function findFirmByStripeSubscriptionId(
  db: D1Database,
  stripeSubscriptionId: string
): Promise<FirmRow | null> {
  const row = await db
    .prepare(`SELECT * FROM firms WHERE stripe_subscription_id = ?1 LIMIT 1`)
    .bind(stripeSubscriptionId)
    .first<FirmRow>();
  return row ?? null;
}

// ---------------------------------------------------------------------------
// Referral program (2026-08-09, roadmap #31). See migration 0058's own
// docstring and handleFirmSignup()/handleFirmBillingCheckout()/
// handleStripeWebhook()'s own comments in index.ts for the full flow --
// self-referral checks and reward-eligibility decisions live THERE, not
// here; these are pure persistence helpers.
// ---------------------------------------------------------------------------

/** Resolves an attacker-controlled referral_code (query param / signup
 * form field) to the referrer firm, or null for unresolvable/malformed --
 * the caller's own posture (handleFirmSignup) is "an invalid code never
 * fails the signup," so this deliberately returns null rather than
 * throwing on a miss.
 *
 * Adversarial review (2026-08-09, model: opus, referral v2): `status =
 * 'active'` is REQUIRED here, not optional -- without it, a firm that
 * self-serve-deletes (requestFirmDeletion(), refunded near-in-full) keeps
 * its last-minted code fully resolvable for the rest of its 10 uses, each
 * one still handing a real new signup 10% off. Same "any non-'active'
 * status is denied" convention this file already uses elsewhere (see
 * requestFirmDeletion()'s own docstring). */
export async function findFirmByReferralCode(db: D1Database, code: string): Promise<FirmRow | null> {
  const row = await db.prepare(`SELECT * FROM firms WHERE referral_code = ?1 AND status = 'active' LIMIT 1`).bind(code).first<FirmRow>();
  return row ?? null;
}

/**
 * Referral v2 (2026-08-09): mints a FRESH referral_code for a firm and
 * resets its use-counter to 0, replacing whatever code (if any) was live
 * before -- called only from handleStripeWebhook's invoice.created branch,
 * on every paid invoice (first checkout AND every renewal), never lazily
 * on a dashboard touch. The old code is simply overwritten here: nothing
 * else in the schema stores it, so it stops resolving via
 * findFirmByReferralCode() the instant this commits -- that's the whole
 * mechanism behind "the old code dies immediately when a new one is
 * minted." Same retry-on-idx_firms_referral_code-collision shape
 * createFirm() uses for its own initial insert.
 */
export async function mintReferralCode(db: D1Database, firmId: string): Promise<string> {
  const MAX_ATTEMPTS = 5;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const code = newReferralCode();
    try {
      await db.prepare(`UPDATE firms SET referral_code = ?1, referral_code_uses = 0 WHERE id = ?2`).bind(code, firmId).run();
      return code;
    } catch (err) {
      if (err instanceof Error && err.message.includes("idx_firms_referral_code") && attempt < MAX_ATTEMPTS - 1) {
        continue;
      }
      throw err;
    }
  }
  // Unreachable (the loop above always returns or throws), but TypeScript
  // can't see that -- satisfies the return type.
  throw new Error("mintReferralCode: exhausted retry attempts");
}

/**
 * Referral v2 (2026-08-09): the ONE enforcement point for a referral
 * code's use-cap -- deliberately the only place that checks "is this code
 * still current AND under 10 uses," rather than a separate read-then-check
 * in findFirmByReferralCode() plus a second check here, which would leave
 * a TOCTOU window between the two reads. Binding on BOTH the firm id AND
 * the exact code closes the race where a NEW invoice mints a replacement
 * code for this same firm between the caller's lookup and this call: the
 * UPDATE's WHERE clause simply matches zero rows (referral_code has moved
 * on), so this returns false instead of incrementing the wrong (new)
 * code's counter. Same atomic claim-before-act shape as
 * claimReferralReward() above. Returns true only if this call itself
 * pushed the counter past the previous value while still under the cap --
 * the caller (handleFirmSignup) must only attribute the referral when this
 * returns true.
 */
export async function incrementReferralCodeUse(db: D1Database, firmId: string, code: string): Promise<boolean> {
  const result = await db
    .prepare(`UPDATE firms SET referral_code_uses = referral_code_uses + 1 WHERE id = ?1 AND referral_code = ?2 AND referral_code_uses < 10`)
    .bind(firmId, code)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

/**
 * Atomic, capped increment for a multi-person free-tier firm's lifetime
 * Practice Privilege Check trial budget (roadmap #153). Same shape as
 * incrementReferralCodeUse() above -- the WHERE clause is what makes this
 * safe under concurrent requests; a race can never push the stored count
 * past `limit`. Returns whether it actually incremented (false only if the
 * cap was already hit, which the caller should not normally see since
 * handleMobilityCheck() checks the cap before doing any determination work).
 */
export async function incrementMobilityTrialUse(db: D1Database, firmId: string, limit: number): Promise<boolean> {
  const result = await db
    .prepare(`UPDATE firms SET mobility_trial_uses = mobility_trial_uses + 1 WHERE id = ?1 AND mobility_trial_uses < ?2`)
    .bind(firmId, limit)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

/**
 * The idempotency gate for one referral relationship's reward pair --
 * keyed on the REFERRED firm (not the referrer): referrals are uncapped
 * (a firm can refer arbitrarily many others), so a single marker column
 * on the REFERRER's row could only ever represent "was I rewarded once,
 * ever" -- wrong the moment a second, distinct referral converts. Each
 * referred firm converts at most once, so its own row is the correct,
 * uniquely-scoped place for this marker; countRewardedReferrals() reads
 * exactly this column across every firm a given referrer sponsored.
 *
 * ATOMIC claim-before-act, same optimistic-concurrency shape as
 * claimReminderThreshold()/claimSlackThresholdNotification() elsewhere in
 * this file -- the conditional `AND referral_reward_applied_at IS NULL`
 * is what actually closes the race two genuinely distinct
 * checkout.session.completed events for the same referred firm could
 * otherwise hit (both reading null before either write lands). Returns
 * false if this call lost the race (or the reward was already applied) --
 * the caller must not proceed to call Stripe in that case.
 *
 * AuditLab DOC-2 (LOW, 2026-08-21): this used to describe a
 * claim -> Stripe call -> UNCLAIM-ON-FAILURE sequence here, which is wrong
 * and dangerous to act on -- there is no unclaimReferralReward, and there
 * must not be. See applyReferralRewardIfEligible()'s own comment at its
 * claim site: the claim is UNCONDITIONAL and deliberately never reverted,
 * because the referred firm's own discount was already spent on a real,
 * paid checkout session regardless of what happens after -- reverting it
 * on a later failure would let that same discount be spent a second time.
 * A referrer-side failure (the coupon application on the OTHER firm's
 * account) is handled separately and does log, but leaves this claim
 * alone.
 */
export async function claimReferralReward(db: D1Database, referredFirmId: string): Promise<boolean> {
  // RETAIN-10 (SecurityLab, MEDIUM, 2026-10-02): also clears
  // referral_discount_pending (migration 0084) on claim -- it's already
  // harmless left set (referral_reward_applied_at gates both signals, so
  // a stale 1 can't be re-spent), but a residual flag with no clearer is
  // exactly the shape that bites whoever reads this column next without
  // re-deriving that argument themselves. Unconditional 0 is a no-op for
  // the vast majority of firms that never had it set to 1.
  const result = await db
    .prepare(`UPDATE firms SET referral_reward_applied_at = ?1, referral_discount_pending = 0 WHERE id = ?2 AND referral_reward_applied_at IS NULL`)
    .bind(nowIso(), referredFirmId)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

/** Records that the REFERRER actually received a Stripe discount because
 * of this referred firm's conversion -- called only after
 * applyCouponToSubscription() succeeds (see handleStripeWebhook's
 * applyReferralRewardIfEligible() own docstring). Deliberately separate
 * from claimReferralReward() above: that one is set unconditionally the
 * moment the REFERRED firm's own discount is spent, this one only on the
 * REFERRER's actual success -- countRewardedReferrals() reads this
 * column, not that one, so the dashboard count never overstates rewards
 * the referrer didn't actually get. */
export async function markReferrerRewarded(db: D1Database, referredFirmId: string): Promise<void> {
  await db.prepare(`UPDATE firms SET referrer_rewarded_at = ?1 WHERE id = ?2`).bind(nowIso(), referredFirmId).run();
}

/**
 * Reverses a referrer's reward -- called from handleFirmAccountDelete()
 * when a REFERRED firm that had already earned its referrer a discount
 * gets refunded on deletion (see that function's own comment for the
 * exploit this closes: pay, trigger the referrer's reward, immediately
 * self-serve-delete-and-refund, repeat -- a real, profitable loop an
 * adversarial review surfaced, 2026-08-09). Best-effort: if the Stripe
 * call to remove the discount fails, this is logged for manual
 * reconciliation by the caller, same posture as every other Stripe
 * side-effect failure in this codebase -- the firm is being deleted
 * either way, so there is no local state left to revert past clearing
 * this marker (kept non-null, timestamped as reversed, for the audit
 * trail rather than reset to null, which would look identical to "never
 * rewarded at all").
 */
export async function markReferrerRewardReversed(db: D1Database, referredFirmId: string): Promise<void> {
  await db
    .prepare(`UPDATE firms SET referrer_rewarded_at = 'reversed:' || referrer_rewarded_at WHERE id = ?1 AND referrer_rewarded_at IS NOT NULL AND referrer_rewarded_at NOT LIKE 'reversed:%'`)
    .bind(referredFirmId)
    .run();
}

/** Rewarded-referral count for the dashboard panel -- reads
 * referrer_rewarded_at (the referrer's OWN actual-success marker), not
 * referral_reward_applied_at (the referred firm's own one-time-discount
 * marker, which is set even when the referrer never actually got
 * anything) -- see migration 0058's own docstring for why conflating the
 * two would overcount. */
export async function countRewardedReferrals(db: D1Database, referrerFirmId: string): Promise<number> {
  const row = await db
    .prepare(`SELECT count(*) as n FROM firms WHERE referred_by_firm_id = ?1 AND referrer_rewarded_at IS NOT NULL AND referrer_rewarded_at NOT LIKE 'reversed:%'`)
    .bind(referrerFirmId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/**
 * Idempotency guard for /stripe/webhook (migration 0018's
 * `stripe_webhook_events` ledger). Stripe retries any delivery that doesn't
 * get a 2xx, and can redeliver even after a 2xx in rare cases -- this makes
 * a duplicate delivery a harmless no-op instead of double-applying a plan
 * change. Returns true the FIRST time a given Stripe event.id is seen (the
 * caller should process it), false on every subsequent delivery of the same
 * id (caller should skip processing and still return 200). Relies on `id`
 * being the PRIMARY KEY -- same "let a DB unique constraint be the race
 * guard" idiom handleFirmSignup() already uses, so two concurrent
 * deliveries of the same event can't both win.
 *
 * BILL-15 (AuditLab, 2026-08-29): a bare catch-all here used to swallow
 * EVERY error, not just the intended PK conflict -- so a transient D1 write
 * failure was indistinguishable from "already processed," the caller
 * skipped applying the plan change, and still returned 200 (all four call
 * sites return 200 regardless of `isNew`), so Stripe never retries. That is
 * the exact outcome this file's own BILL-2 comment calls unacceptable:
 * money taken, plan_tier never updated, nothing on our side reports it.
 * Same fix idiom as updateFirmAdminEmail() above: match on the confirmed
 * real error text for THIS table's PK conflict and re-throw anything else,
 * so a genuine transient failure here becomes a non-2xx (the /stripe/webhook
 * dispatcher returns 400 and logs it) and Stripe retries, instead of a
 * silently-dropped event. That retry repairs a failure of THIS insert only:
 * a throw later in the handler, after this row exists, is not re-run on
 * redelivery (SEC-90, 2026-11-12) -- unless the caller follows a false with
 * reclaimWebhookEvent() below, which checkout.session.completed does.
 */
export async function recordWebhookEventIfNew(
  db: D1Database,
  eventId: string,
  eventType: string,
  firmId: string | null
): Promise<boolean> {
  try {
    await db
      .prepare(`INSERT INTO stripe_webhook_events (id, event_type, firm_id, received_at) VALUES (?1,?2,?3,?4)`)
      .bind(eventId, eventType, firmId, nowIso())
      .run();
    return true;
  } catch (err) {
    if (err instanceof Error && err.message.includes("stripe_webhook_events.id")) {
      // Real PK conflict -- already recorded, so already processed (or
      // concurrently being processed). Either way, not new.
      return false;
    }
    throw err;
  }
}

/**
 * SEC-90 remedy 3 (AuditLab 2026-11-12): processed_at is the authority, not
 * the row's existence. Called only after recordWebhookEventIfNew() returned
 * false (PK hit). A row with processed_at NULL means a run claimed the event
 * and never finished (a throw after the claim, e.g. updateFirmBilling). The
 * insert stays FIRST, so the BILL-15 double-delivery guard is unchanged.
 *   "reclaimed" -- the row was unfinished and older than the lease: this call
 *                  atomically took it over (received_at is moved to now, so a
 *                  concurrent redelivery sees a fresh lease): process again.
 *   "in_flight" -- unfinished but inside the lease (or unreadable): another
 *                  run may still be working. The caller returns non-2xx so
 *                  Stripe retries later, instead of a 200 that ends retries.
 *   "done"      -- processed_at is set: the existing no-op 200.
 */
export const WEBHOOK_RECLAIM_AFTER_MS = 5 * 60 * 1000;
export type WebhookEventReclaim = "reclaimed" | "in_flight" | "done";
export async function reclaimWebhookEvent(db: D1Database, eventId: string): Promise<WebhookEventReclaim> {
  const now = Date.now();
  const reclaim = await db
    .prepare(`UPDATE stripe_webhook_events SET received_at = ?1 WHERE id = ?2 AND processed_at IS NULL AND received_at < ?3`)
    .bind(new Date(now).toISOString(), eventId, new Date(now - WEBHOOK_RECLAIM_AFTER_MS).toISOString())
    .run();
  if ((reclaim.meta?.changes ?? 0) > 0) return "reclaimed";
  const row = await db
    .prepare(`SELECT processed_at FROM stripe_webhook_events WHERE id = ?1`)
    .bind(eventId)
    .first<{ processed_at: string | null }>();
  return row && row.processed_at !== null ? "done" : "in_flight";
}

/**
 * BILL-69 / RL-11 (AuditLab 2026-11-12, LOW): a once-per-UTC-day marker row
 * in the webhook ledger (`stripe_sig_fail:<day>`, `stripe_mode_reject:<day>`).
 * ON CONFLICT DO NOTHING, so the 2nd..Nth call of a day is one no-op
 * statement, not a thrown constraint exception per request. True only for
 * the call that wrote the row.
 */
export async function recordDailyWebhookMarkerIfNew(db: D1Database, markerId: string, eventType: string): Promise<boolean> {
  const res = await db
    .prepare(`INSERT INTO stripe_webhook_events (id, event_type, firm_id, received_at) VALUES (?1,?2,NULL,?3) ON CONFLICT(id) DO NOTHING`)
    .bind(markerId, eventType, nowIso())
    .run();
  return (res.meta?.changes ?? 0) === 1;
}

/**
 * BILL-70 (AuditLab 2026-11-20, MEDIUM): the evidence-row counterpart of
 * recordDailyWebhookMarkerIfNew. One row per UTC day as before, but every
 * hit after the first increments hit_count and moves last_seen_at
 * (migration 0095), so "1 control POST + 1 live delivery" reads as 2, not 1.
 * COALESCE(hit_count, 1): a NULL row was written by pre-0095 code and stands
 * for >=1 hit, exact count unknown (DO NOTHING recorded nothing on hits
 * 2..N), so an absolute read of such a row can understate. The DELTA across
 * one event is still exact (BILL-72). Never used for email-claim rows, whose
 * claim semantics depend on the conflict doing nothing.
 */
export async function bumpDailyWebhookEvidenceRow(db: D1Database, markerId: string, eventType: string): Promise<void> {
  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO stripe_webhook_events (id, event_type, firm_id, received_at, hit_count, last_seen_at) VALUES (?1,?2,NULL,?3,1,?3)
       ON CONFLICT(id) DO UPDATE SET hit_count = COALESCE(hit_count, 1) + 1, last_seen_at = ?3`
    )
    .bind(markerId, eventType, now)
    .run();
}

/** SEC-91: claim -> send -> unclaim-on-failure, same pattern as
 * unclaimReminderThreshold(). Deletes a once-a-day email claim row so a
 * later attempt that day gets a real retry. Never used on evidence rows. */
export async function releaseDailyWebhookMarker(db: D1Database, markerId: string): Promise<void> {
  await db.prepare(`DELETE FROM stripe_webhook_events WHERE id = ?1`).bind(markerId).run();
}

/** event_type of a ledger row, or null if absent. Used to tell a founding-
 * reject re-run (row type "founding_trial:rejected") from a first run. */
export async function getWebhookEventType(db: D1Database, eventId: string): Promise<string | null> {
  const row = await db
    .prepare(`SELECT event_type FROM stripe_webhook_events WHERE id = ?1`)
    .bind(eventId)
    .first<{ event_type: string }>();
  return row?.event_type ?? null;
}

export async function markWebhookEventProcessed(db: D1Database, eventId: string): Promise<void> {
  await db
    .prepare(`UPDATE stripe_webhook_events SET processed_at = ?1 WHERE id = ?2`)
    .bind(nowIso(), eventId)
    .run();
}

/**
 * The ownership-scoped single-record lookup every PATCH/DELETE/renew route
 * uses to decide 404-vs-proceed BEFORE doing anything else -- returns null
 * for a nonexistent id AND for an id that belongs to a different firm,
 * identically, so index.ts can return the same 404 either way (never a 403
 * that would confirm the record exists under another firm -- the exact
 * anti-enumeration posture this whole codebase already uses everywhere
 * else).
 */
export async function getFirmLicense(db: D1Database, firmId: string, id: string): Promise<SubscriberRow | null> {
  const row = await db
    .prepare(`SELECT * FROM subscribers WHERE id = ?1 AND firm_id = ?2`)
    .bind(id, firmId)
    .first<SubscriberRow>();
  return row ?? null;
}

export interface UpdateFirmLicenseInput {
  email: string;
  staffLabel: string | null;
  stateSlug: string;
  deadlineFields: Record<string, string>;
  deadlineSource: string;
  userDeadline: string | null;
  /**
   * True when index.ts detected the (normalized) email actually changed.
   * Editing the delivery address is, in effect, re-consenting a DIFFERENT
   * inbox -- the person who now owns that address has never clicked a
   * confirm link. Forcing the record back through pending_confirmation
   * mirrors this codebase's existing double-opt-in-bypass posture in
   * stop()/rearm() (an address only ever reaches CONFIRMED by actually
   * clicking a confirm link, never by an admin edit alone) -- without this,
   * a firm admin could redirect someone else's reminders to an address that
   * never agreed to receive them.
   */
  resetConfirmation: boolean;
  /** migration 0034 (roadmap #7). Self-reported, in cents. index.ts always
   * passes a value here (the new one from the PATCH body, or the record's
   * existing one when the client didn't touch this field) -- true partial-
   * update semantics live at the HTTP layer, same as every other field on
   * this interface despite none of them being optional here. */
  renewalFeeCents: number | null;
  /** migration 0036 (roadmap #10). Self-reported carryover hours. Same
   * always-passed, HTTP-layer-partial-update convention as renewalFeeCents
   * above. */
  carryoverHours: number | null;
  /** migration 0037 (roadmap #16). Office/department tag. Same
   * always-passed, re-sanitized-here-independently convention as
   * staffLabel above. */
  officeTag: string | null;
  /** migration 0041 (roadmap #68). Internal-only note. Same always-passed,
   * re-sanitized-here-independently convention as officeTag above. */
  internalNotes: string | null;
  /** migration 0063 (roadmap #317 Phase 2 Part A). Optional, self-reported
   * ISO date. Same always-passed, HTTP-layer-partial-update convention as
   * officeTag above -- already validated as a real, non-future date by the
   * caller. */
  licenseIssueDate: string | null;
}

/**
 * PATCH /firm/licenses/:id's storage layer. Ownership-scoped (own SELECT AND
 * own UPDATE...WHERE, both filtered on firm_id, not just the caller's prior
 * check) -- returns null if `id` doesn't exist or isn't on this firm's
 * roster. See UpdateFirmLicenseInput.resetConfirmation's own doc for the
 * email-change re-consent rule.
 */
export async function updateFirmLicense(
  db: D1Database,
  firmId: string,
  id: string,
  input: UpdateFirmLicenseInput
): Promise<SubscriberRow | null> {
  const existing = await db
    .prepare(`SELECT * FROM subscribers WHERE id = ?1 AND firm_id = ?2`)
    .bind(id, firmId)
    .first<SubscriberRow>();
  if (!existing) return null;

  const newCooldownKey = cooldownKey(input.email);
  const newStaffLabel = sanitizeFreeText(input.staffLabel, MAX_STAFF_LABEL_LEN);
  const newOfficeTag = sanitizeFreeText(input.officeTag, MAX_OFFICE_TAG_LEN);
  const newInternalNotes = sanitizeFreeText(input.internalNotes, MAX_INTERNAL_NOTES_LEN);

  let status = existing.status;
  let confirmedAt = existing.confirmed_at;
  let confirmToken = existing.confirm_token;
  let stoppedAt = existing.stopped_at;
  let stopReason = existing.stop_reason;
  let remindersSent = existing.reminders_sent;

  if (input.resetConfirmation) {
    status = STATUS_PENDING;
    confirmedAt = null;
    confirmToken = newToken();
    stoppedAt = null;
    stopReason = null;
    remindersSent = "[]";
  }

  const lastEditedAt = nowIso();

  await db
    .prepare(
      `UPDATE subscribers
       SET email = ?1, cooldown_key = ?2, staff_label = ?3, state_slug = ?4, deadline_fields = ?5,
           deadline_source = ?6, user_deadline = ?7, status = ?8, confirmed_at = ?9, confirm_token = ?10,
           stopped_at = ?11, stop_reason = ?12, reminders_sent = ?13, last_edited_at = ?14, renewal_fee_cents = ?15,
           carryover_hours = ?16, office_tag = ?17, internal_notes = ?18, license_issue_date = ?19
       WHERE id = ?20 AND firm_id = ?21`
    )
    .bind(
      input.email,
      newCooldownKey,
      newStaffLabel,
      input.stateSlug,
      JSON.stringify(input.deadlineFields ?? {}),
      input.deadlineSource,
      input.userDeadline,
      status,
      confirmedAt,
      confirmToken,
      stoppedAt,
      stopReason,
      remindersSent,
      lastEditedAt,
      input.renewalFeeCents,
      input.carryoverHours,
      newOfficeTag,
      newInternalNotes,
      input.licenseIssueDate,
      id,
      firmId
    )
    .run();

  return {
    ...existing,
    email: input.email,
    cooldown_key: newCooldownKey,
    staff_label: newStaffLabel,
    state_slug: input.stateSlug,
    deadline_fields: JSON.stringify(input.deadlineFields ?? {}),
    deadline_source: input.deadlineSource,
    user_deadline: input.userDeadline,
    status,
    confirmed_at: confirmedAt,
    confirm_token: confirmToken,
    stopped_at: stoppedAt,
    stop_reason: stopReason,
    reminders_sent: remindersSent,
    last_edited_at: lastEditedAt,
    renewal_fee_cents: input.renewalFeeCents,
    carryover_hours: input.carryoverHours,
    office_tag: newOfficeTag,
    internal_notes: newInternalNotes,
    license_issue_date: input.licenseIssueDate,
  };
}

/**
 * SecurityLab SEC-58 (MEDIUM, 2026-11-01): undo a PATCH that lost the
 * post-write seat re-check. Puts back every column updateFirmLicense() writes,
 * from the row as it was read before the edit (so a reset confirmation, its
 * new token and the edit stamp are all reverted too). Conditional on the row
 * still holding exactly what this request wrote (its own last_edited_at, email
 * and deadline_fields): if a later request has re-edited the line since, that
 * edit is left alone. Ownership-scoped like every roster write. Returns
 * whether the row was restored.
 */
export async function restoreFirmLicenseAfterLostEdit(
  db: D1Database,
  firmId: string,
  prior: SubscriberRow,
  written: Pick<SubscriberRow, "email" | "deadline_fields" | "last_edited_at">
): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE subscribers
       SET email = ?1, cooldown_key = ?2, staff_label = ?3, state_slug = ?4, deadline_fields = ?5,
           deadline_source = ?6, user_deadline = ?7, status = ?8, confirmed_at = ?9, confirm_token = ?10,
           stopped_at = ?11, stop_reason = ?12, reminders_sent = ?13, last_edited_at = ?14, renewal_fee_cents = ?15,
           carryover_hours = ?16, office_tag = ?17, internal_notes = ?18, license_issue_date = ?19
       WHERE id = ?20 AND firm_id = ?21 AND email = ?22 AND deadline_fields IS ?23 AND last_edited_at IS ?24`
    )
    .bind(
      prior.email,
      prior.cooldown_key,
      prior.staff_label,
      prior.state_slug,
      prior.deadline_fields,
      prior.deadline_source,
      prior.user_deadline,
      prior.status,
      prior.confirmed_at,
      prior.confirm_token,
      prior.stopped_at,
      prior.stop_reason,
      prior.reminders_sent,
      prior.last_edited_at ?? null,
      prior.renewal_fee_cents ?? null,
      prior.carryover_hours ?? null,
      prior.office_tag ?? null,
      prior.internal_notes ?? null,
      prior.license_issue_date ?? null,
      prior.id,
      firmId,
      written.email,
      written.deadline_fields,
      written.last_edited_at ?? null
    )
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

/**
 * DELETE /firm/licenses/:id's storage layer -- "remove from roster," NOT a
 * SQL DELETE (see STOP_REASON_REMOVED_BY_ADMIN's own comment for why this is
 * a status/stop_reason value rather than a row deletion: it reuses the
 * exact same STATUS_STOPPED gate scheduler.ts's allConfirmedActive() already
 * filters on, so a removed staff member stops receiving reminders for the
 * same reason an unsubscribed one does -- no separate "is this person still
 * on the roster" check needed anywhere else in the send pipeline). Ownership
 * -scoped in both the SELECT and the UPDATE's WHERE clause.
 */
export async function removeFirmLicense(db: D1Database, firmId: string, id: string): Promise<SubscriberRow | null> {
  const existing = await db
    .prepare(`SELECT * FROM subscribers WHERE id = ?1 AND firm_id = ?2`)
    .bind(id, firmId)
    .first<SubscriberRow>();
  if (!existing) return null;
  const stoppedAt = nowIso();
  await db
    .prepare(`UPDATE subscribers SET status = ?1, stopped_at = ?2, stop_reason = ?3 WHERE id = ?4 AND firm_id = ?5`)
    .bind(STATUS_STOPPED, stoppedAt, STOP_REASON_REMOVED_BY_ADMIN, id, firmId)
    .run();
  return { ...existing, status: STATUS_STOPPED, stopped_at: stoppedAt, stop_reason: STOP_REASON_REMOVED_BY_ADMIN };
}

/**
 * The actual atomic write shared by BOTH renew entry points below
 * (renewAndRearm -- firm-dashboard, ownership-authorized; renewAndRearmByToken
 * -- free-tier email CTA, token-authorized): stop this cycle's reminders AND
 * immediately re-arm for next cycle, as a SINGLE UPDATE statement rather than
 * calling stop() then rearm() as two sequential prepared statements.
 *
 * Why one statement is enough (no explicit D1 BEGIN/COMMIT transaction
 * needed): a D1/SQLite UPDATE is already atomic with respect to every other
 * statement touching the same row -- there is no partial-write state another
 * request could observe mid-way through ONE statement. The old two-hop UX
 * this replaces (stop() now, a human clicks a second link minutes/days
 * later, rearm() then) genuinely needed two statements because a real person
 * was in between them; doing both halves of THIS action in direct response
 * to one click has no such gap, so collapsing them into the same single
 * UPDATE rearm() itself already uses (status/stopped_at/stop_reason/
 * reminders_sent/cycle/token-rotation, all in one SET clause) removes the
 * intermediate STOPPED state entirely rather than just making it brief -- a
 * concurrent GET /firm/licenses, or the reminder cron's
 * allConfirmedActive() (status='confirmed' only), can never observe this
 * subscriber sitting in STOPPED between the two halves, because that state
 * never exists on disk in the first place.
 */
async function applyRenewAndRearm(db: D1Database, row: SubscriberRow): Promise<SubscriberRow> {
  const newUnsubscribeToken = newToken();
  const newRenewedToken = newToken();
  const renewedAt = nowIso();
  await db
    .prepare(
      `UPDATE subscribers
       SET status = ?1, stopped_at = NULL, stop_reason = NULL, reminders_sent = '[]',
           cycle = cycle + 1, unsubscribe_token = ?2, renewed_token = ?3, renewed_at = ?4,
           snoozed_until = NULL
       WHERE id = ?5`
    )
    .bind(STATUS_CONFIRMED, newUnsubscribeToken, newRenewedToken, renewedAt, row.id)
    .run();
  return {
    ...row,
    status: STATUS_CONFIRMED,
    stopped_at: null,
    stop_reason: null,
    reminders_sent: "[]",
    cycle: (row.cycle ?? 1) + 1,
    unsubscribe_token: newUnsubscribeToken,
    renewed_token: newRenewedToken,
    renewed_at: renewedAt,
    // Roadmap #26: a snooze from the PRIOR cycle must never suppress the
    // NEW cycle's reminders -- see migration 0040's own docstring.
    snoozed_until: null,
  };
}

// AuditLab SNOOZE-1 (LOW, 2026-08-07): "no snooze on the final 1-day
// reminder" was previously enforced ONLY by buildReminderEmail() omitting
// the CTA from that specific email -- but every reminder tier's email
// reuses the SAME renewed_token (see the "shared token" comment on every
// action-link build site), so an OLDER 60/30/14-day email still sitting in
// an inbox has a snooze link that works exactly as well as a fresh one.
// Self-defeat, not a security issue (nothing cross-subscriber): someone
// could click a stale link 2 days before their real deadline and snooze
// 14 days past it. Fixed at the STORAGE layer instead of re-relying on
// which specific email happened to get clicked -- recomputes the
// subscriber's REAL current deadline the same way scheduler.ts does and
// refuses the snooze once they're inside the final-tier window, regardless
// of which email's link was used.
function deadlineForSnoozeCheck(row: SubscriberRow, now: Date): Date | null {
  return row.deadline_source === DEADLINE_SOURCE_USER && row.user_deadline
    ? new Date(`${row.user_deadline}T00:00:00Z`)
    : computeSubscriberDeadline(row.state_slug, JSON.parse(row.deadline_fields || "{}"), now);
}

function daysUntilDeadlineForSnoozeCheck(row: SubscriberRow, now: Date): number | null {
  const deadline = deadlineForSnoozeCheck(row, now);
  if (!deadline) return null;
  const nowDay = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  return Math.round((deadline.getTime() - nowDay.getTime()) / 86_400_000);
}

/** Roadmap #26 (migration 0040). Self-service snooze via the subscriber's
 * existing renewed_token/unsubscribe_token -- same lookup and eligibility
 * posture as renewAndRearmByToken() above (must be confirmed; a stopped
 * subscription has nothing to snooze). Returns null for an invalid token,
 * an unconfirmed row, a stopped row, or (AuditLab SNOOZE-1) a subscriber
 * already inside the final-reminder window regardless of which email's
 * link was clicked -- the caller (handleSnooze) gives a specific reason
 * for each case since they're genuinely different situations from "bad
 * link." The requested `days` duration is a ceiling, not a guarantee
 * (AuditLab SNOOZE-2): it's clamped so it can never push snoozed_until
 * past the point where the final reminder would still have a chance to
 * fire, so a caller cannot assume the returned snoozed_until is always
 * exactly `days` out. */
export async function snoozeByToken(db: D1Database, token: string, days: number): Promise<SubscriberRow | null> {
  const row = await db
    .prepare(`SELECT * FROM subscribers WHERE unsubscribe_token = ?1 OR renewed_token = ?1`)
    .bind(token)
    .first<SubscriberRow>();
  if (!row) return null;
  if (!row.confirmed_at) return null;
  if (row.status === STATUS_STOPPED) return null;
  const now = new Date();
  const daysRemaining = daysUntilDeadlineForSnoozeCheck(row, now);
  if (daysRemaining !== null && daysRemaining <= 1) return null;
  const requestedSnoozedUntil = new Date(now.getTime() + days * 86_400_000);
  // AuditLab SNOOZE-2 (HIGH, 2026-09-19): the guard above only refuses a
  // snooze inside the final (1-day) tier's own window -- it never checked
  // whether the FIXED `days` duration itself would overshoot the deadline
  // from an earlier tier (3/7/14 days out), which silently cancelled every
  // remaining reminder (runReminderPass's grace-period branch only catches
  // up a `neverNotified` subscriber; anyone who already clicked a link
  // fails that check and gets logSilentDrop'd, forever). Clamp rather than
  // refuse, so the button stays usable from every tier that reaches here:
  // never let snoozed_until land later than one day before the deadline --
  // the same "1" the guard above already treats as the universal final
  // safety-net threshold, not a per-firm reminder_thresholds lookup (this
  // function has no cheap access to the firm's own subset, and every
  // existing snooze-eligibility check in this function already makes that
  // same simplifying assumption).
  const deadline = deadlineForSnoozeCheck(row, now);
  let snoozedUntilDate = requestedSnoozedUntil;
  if (deadline) {
    const latestSafeSnooze = new Date(deadline.getTime() - 86_400_000);
    if (snoozedUntilDate.getTime() > latestSafeSnooze.getTime()) snoozedUntilDate = latestSafeSnooze;
  }
  const snoozedUntil = snoozedUntilDate.toISOString().slice(0, 10);
  await db.prepare(`UPDATE subscribers SET snoozed_until = ?1 WHERE id = ?2`).bind(snoozedUntil, row.id).run();
  return { ...row, snoozed_until: snoozedUntil };
}

/**
 * POST /firm/licenses/:id/renew's storage layer -- the dashboard's "Mark
 * renewed" action. Ownership-scoped (own SELECT filtered on firm_id, same
 * posture as every other mutation in this section) and guarded by the same
 * three eligibility rules as the free-tier path below, applied consistently:
 *   - never-confirmed (confirmed_at IS NULL) -- same double-opt-in-bypass
 *     guard stop()/rearm() already enforce; there's nothing to "renew" for
 *     someone who never confirmed in the first place.
 *   - already removed from the roster (stop_reason = STOP_REASON_REMOVED_BY_ADMIN)
 *     -- renewing must never resurrect someone the admin explicitly took off
 *     the roster; re-adding them is a deliberate separate action
 *     (POST /firm/licenses), not a side effect of this one.
 *   - "bring your own date" (deadline_source = DEADLINE_SOURCE_USER) --
 *     same refusal as rearm() (there is no rule to auto-derive their NEXT
 *     date); index.ts's route gives this its own tailored error copy.
 * Returns null on any of the three refusals OR a firm-ownership mismatch,
 * all indistinguishable at this layer -- index.ts's handleFirmLicenseRenew()
 * re-reads the row via getFirmLicense() first to tell them apart for the
 * error message.
 */
export async function renewAndRearm(db: D1Database, firmId: string, id: string): Promise<SubscriberRow | null> {
  const row = await db
    .prepare(`SELECT * FROM subscribers WHERE id = ?1 AND firm_id = ?2`)
    .bind(id, firmId)
    .first<SubscriberRow>();
  if (!row) return null;
  if (!row.confirmed_at) return null;
  if (row.stop_reason === STOP_REASON_REMOVED_BY_ADMIN) return null;
  if (row.deadline_source === DEADLINE_SOURCE_USER) return null;
  return applyRenewAndRearm(db, row);
}

/**
 * The free-tier reminder email's new co-equal "I've renewed -- remind me
 * next cycle" CTA (Part B, index.ts's handleRenewedNextCycle()). Looks the
 * row up by EITHER existing token (renewed_token or unsubscribe_token --
 * same lookup stop() already does; no new token type minted), same
 * double-opt-in-bypass guard as stop()/rearm(), and the same "bring your own
 * date can't auto-rearm" refusal as rearm(). Also refuses a row an admin has
 * removed from a firm's roster (STOP_REASON_REMOVED_BY_ADMIN) -- otherwise a
 * removed staff member's OLD reminder email (sent before they were removed)
 * would let them re-arm their own roster entry, silently undoing the
 * admin's removal.
 */
export async function renewAndRearmByToken(db: D1Database, token: string): Promise<SubscriberRow | null> {
  const row = await db
    .prepare(`SELECT * FROM subscribers WHERE unsubscribe_token = ?1 OR renewed_token = ?1`)
    .bind(token)
    .first<SubscriberRow>();
  if (!row) return null;
  if (!row.confirmed_at) return null;
  if (row.stop_reason === STOP_REASON_REMOVED_BY_ADMIN) return null;
  if (row.deadline_source === DEADLINE_SOURCE_USER) return null;
  return applyRenewAndRearm(db, row);
}

/**
 * Distinguishes WHY renewAndRearmByToken() returned null, for
 * handleRenewedNextCycle()'s error copy -- mirrors isUserDateRearmBlocked()'s
 * own docstring exactly, just against this action's different eligibility
 * pre-state (that function requires status=stopped/reason=renewed already;
 * this one runs against whatever state the row is ALREADY in, since this
 * action stops-and-rearms in one step rather than acting on an
 * already-stopped row).
 */
export async function isUserDateRenewBlocked(db: D1Database, token: string): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT deadline_source, confirmed_at FROM subscribers WHERE unsubscribe_token = ?1 OR renewed_token = ?1`
    )
    .bind(token)
    .first<Pick<SubscriberRow, "deadline_source" | "confirmed_at">>();
  return row !== null && row.confirmed_at !== null && row.deadline_source === DEADLINE_SOURCE_USER;
}

// ---------------------------------------------------------------------------
// CPE-hours tracker (migration 0009, 2026-07-30). See that migration's own
// comment for the forward-compat rationale behind entered_by_actor_type/
// entered_by_firm_session_id -- v1 only ever writes 'admin', but the columns
// exist so a future individual staff login doesn't need a schema change.
// ---------------------------------------------------------------------------

export type CpeCategory = "general" | "ethics" | "other";

export interface CpeEntryRow {
  id: string;
  firm_id: string;
  subscriber_id: string;
  entry_date: string;
  hours: number;
  category: string;
  description: string | null;
  certificate_document_id: string | null;
  entered_by_actor_type: string;
  entered_by_firm_session_id: string | null;
  created_at: string;
  deleted_at: string | null;
  /** migration 0091: shared by the rows of one "log once, apply to several states" submission; null otherwise. */
  group_id: string | null;
}

export interface AddCpeEntryInput {
  firmId: string;
  subscriberId: string;
  entryDate: string;
  hours: number;
  category: CpeCategory;
  description: string | null;
  enteredByFirmSessionId: string | null;
  /** 'staff' (2026-08-05, self-service CPE entry) is the future login the
   * migration 0009 comment already anticipated -- the staffer THIS entry is
   * about, signed in via their own subscriber session, logging their own
   * hours. `enteredByFirmSessionId` is always null on a 'staff' entry (no
   * firm session exists in that flow); kept as a separate field rather than
   * inferring actor type FROM null-ness of the session id, so a future
   * caller can't accidentally mislabel one by leaving a field unset. */
  enteredByActorType: "admin" | "staff";
  /** Roadmap #1/#2 (2026-08-07): optional link to a supporting certificate
   * already uploaded for this same subscriber. The CALLER (handleCpeEntry
   * Create) is responsible for verifying the document actually belongs to
   * both this firm AND this subscriber before passing it in -- this
   * function trusts its input the same way it already trusts firmId/
   * subscriberId's OWN ownership check (the query below) to have been the
   * real gate. */
  certificateDocumentId: string | null;
}

/**
 * Confirms `subscriberId` actually belongs to `firmId` BEFORE writing a CPE
 * entry against it -- same "look the parent up scoped to the firm first"
 * discipline getFirmLicense() already uses, so a crafted subscriber_id
 * belonging to a DIFFERENT firm can never get a CPE entry attached to it.
 * Returns null (the caller 404s) rather than throwing, matching this file's
 * existing anti-enumeration convention.
 */
export async function addCpeEntry(db: D1Database, input: AddCpeEntryInput): Promise<CpeEntryRow | null> {
  const owns = await db
    .prepare(`SELECT id FROM subscribers WHERE id = ?1 AND firm_id = ?2`)
    .bind(input.subscriberId, input.firmId)
    .first<{ id: string }>();
  if (!owns) return null;

  const id = newToken();
  const createdAt = nowIso();
  await db
    .prepare(
      `INSERT INTO cpe_entries
       (id, firm_id, subscriber_id, entry_date, hours, category, description,
        certificate_document_id, entered_by_actor_type, entered_by_firm_session_id, created_at)
       VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)`
    )
    .bind(
      id,
      input.firmId,
      input.subscriberId,
      input.entryDate,
      input.hours,
      input.category,
      input.description,
      input.certificateDocumentId,
      input.enteredByActorType,
      input.enteredByFirmSessionId,
      createdAt
    )
    .run();

  return {
    id,
    firm_id: input.firmId,
    subscriber_id: input.subscriberId,
    entry_date: input.entryDate,
    hours: input.hours,
    category: input.category,
    description: input.description,
    certificate_document_id: input.certificateDocumentId,
    entered_by_actor_type: input.enteredByActorType,
    entered_by_firm_session_id: input.enteredByFirmSessionId,
    created_at: createdAt,
    deleted_at: null,
    group_id: null,
  };
}

/**
 * The subscriber-self-service counterpart to addCpeEntry() (2026-08-05).
 * Ownership is proven by EMAIL, not firm_id: a signed-in subscriber may log
 * hours only against a subscriber row that (a) matches their own
 * session.emailNormalized and (b) has a firm_id at all -- cpe_entries.firm_id
 * is NOT NULL by schema (migration 0009), so a free individual subscriber
 * (no firm_id) structurally cannot have CPE entries, matching this feature's
 * actual scope (firm staff logging their own hours, not the free tier).
 * Returns null (caller 404s) for a nonexistent id, someone else's row, or a
 * firm-less row -- identically, so a client can't distinguish "not yours"
 * from "doesn't exist" (same anti-enumeration posture as getFirmLicense()).
 */
/** Read-only form of addCpeEntryForSubscriber's ownership check, so a bogus id can be refused before a rate-limit slot is spent (SEC-70/71). */
export async function subscriberOwnsFirmLine(db: D1Database, emailNormalized: string, subscriberId: string): Promise<boolean> {
  const owned = await db
    .prepare(`SELECT firm_id FROM subscribers WHERE id = ?1 AND LOWER(TRIM(email)) = ?2 AND firm_id IS NOT NULL`)
    .bind(subscriberId, emailNormalized)
    .first<{ firm_id: string }>();
  return owned != null;
}

export async function addCpeEntryForSubscriber(
  db: D1Database,
  emailNormalized: string,
  input: { subscriberId: string; entryDate: string; hours: number; category: CpeCategory; description: string | null }
): Promise<CpeEntryRow | null> {
  const owned = await db
    .prepare(`SELECT firm_id FROM subscribers WHERE id = ?1 AND LOWER(TRIM(email)) = ?2 AND firm_id IS NOT NULL`)
    .bind(input.subscriberId, emailNormalized)
    .first<{ firm_id: string }>();
  if (!owned) return null;

  return addCpeEntry(db, {
    firmId: owned.firm_id,
    subscriberId: input.subscriberId,
    entryDate: input.entryDate,
    hours: input.hours,
    category: input.category,
    description: input.description,
    // Self-service staff CPE entries have no upload UI yet -- attaching a
    // certificate stays an admin-side-only capability for this first pass.
    certificateDocumentId: null,
    enteredByFirmSessionId: null,
    enteredByActorType: "staff",
  });
}

/**
 * Every non-deleted CPE entry across every subscriber row this email owns
 * (2026-08-05) -- the self-service counterpart to listCpeEntriesForFirm().
 * Scoped by email through a subquery against `subscribers` (mirroring
 * listSubscriberLicenses()'s own email-match condition) rather than
 * requiring the caller to already know their subscriber_id(s), since a
 * signed-in subscriber's session only carries their email.
 */
export async function listCpeEntriesForSubscriberEmail(db: D1Database, emailNormalized: string): Promise<CpeEntryRow[]> {
  const { results } = await db
    .prepare(
      `SELECT ce.* FROM cpe_entries ce
        JOIN subscribers s ON s.id = ce.subscriber_id
       WHERE LOWER(TRIM(s.email)) = ?1 AND ce.deleted_at IS NULL
       ORDER BY ce.entry_date DESC`
    )
    .bind(emailNormalized)
    .all<CpeEntryRow>();
  return results ?? [];
}

/** Every non-deleted CPE entry across the WHOLE firm's roster -- the
 * dashboard's CPE tab rolls this up per staffer client-side, same pattern
 * listFirmLicenses() already established for the roster itself. */
export async function listCpeEntriesForFirm(db: D1Database, firmId: string): Promise<CpeEntryRow[]> {
  const { results } = await db
    .prepare(`SELECT * FROM cpe_entries WHERE firm_id = ?1 AND deleted_at IS NULL ORDER BY entry_date DESC`)
    .bind(firmId)
    .all<CpeEntryRow>();
  return results;
}

/** Soft-delete only (deleted_at, never a real DELETE) -- see migration
 * 0009's own comment for why: preserves the audit trail of what was
 * actually logged, matching subscribers.stopped_at's existing convention.
 * firm_id-bound in the UPDATE's own WHERE clause, not just the earlier
 * lookup -- defense-in-depth, same as every other mutating query here. */
/** Read-only check that a live entry exists, so a bogus id can be refused before a rate-limit slot is spent (SEC-70/71). */
export async function cpeEntryExistsForFirm(db: D1Database, firmId: string, id: string): Promise<boolean> {
  const row = await db
    .prepare(`SELECT id FROM cpe_entries WHERE id = ?1 AND firm_id = ?2 AND deleted_at IS NULL`)
    .bind(id, firmId)
    .first<{ id: string }>();
  return row != null;
}

export async function removeCpeEntry(db: D1Database, firmId: string, id: string): Promise<boolean> {
  const result = await db
    .prepare(`UPDATE cpe_entries SET deleted_at = ?1 WHERE id = ?2 AND firm_id = ?3 AND deleted_at IS NULL`)
    .bind(nowIso(), id, firmId)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

/**
 * "Remove all linked" (migration 0091): soft-deletes every live row sharing this
 * entry's group_id, firm-bound at the SQL layer. The group id is looked up from
 * the entry first, scoped to the firm, so a crafted id from another firm finds
 * nothing. An entry with no group falls back to the single-row removal.
 * Returns the number of rows removed (0 = not found).
 */
export async function removeCpeEntryGroup(db: D1Database, firmId: string, id: string): Promise<number> {
  const row = await db
    .prepare(`SELECT group_id FROM cpe_entries WHERE id = ?1 AND firm_id = ?2 AND deleted_at IS NULL`)
    .bind(id, firmId)
    .first<{ group_id: string | null }>();
  if (!row) return 0;
  if (!row.group_id) return (await removeCpeEntry(db, firmId, id)) ? 1 : 0;
  const result = await db
    .prepare(`UPDATE cpe_entries SET deleted_at = ?1 WHERE firm_id = ?2 AND group_id = ?3 AND deleted_at IS NULL`)
    .bind(nowIso(), firmId, row.group_id)
    .run();
  return result.meta.changes ?? 0;
}

export interface CpeGroupTarget {
  subscriberId: string;
  hours: number;
  category: CpeCategory;
}

export interface AddCpeEntryGroupInput {
  firmId: string;
  entryDate: string;
  description: string | null;
  enteredByFirmSessionId: string | null;
  /** First element is the PRIMARY line (the staffer the form was opened for); the rest are the "also count toward" lines. */
  targets: CpeGroupTarget[];
  /** Certificate for the primary line only (documents are per subscriber). */
  primaryCertificateDocumentId: string | null;
}

export type CpeGroupRefusal = "not_found" | "different_person" | "firm_entity_line" | "too_many";

export type AddCpeEntryGroupResult =
  | { ok: true; groupId: string; entries: CpeEntryRow[] }
  | { ok: false; reason: CpeGroupRefusal };

/** Most lines one submission can write: the per-person ceiling (one constant, seat_usage.ts). */
export const CPE_GROUP_MAX_LINES = PER_PERSON_LINE_CEILING;

/** The read-only half of addCpeEntryGroup's checks: lets the handler refuse before it spends a rate-limit slot (SEC-70/71). Null means every line passes. */
export async function checkCpeGroupTargets(db: D1Database, firmId: string, ids: string[]): Promise<CpeGroupRefusal | null> {
  if (ids.length === 0 || ids.length > CPE_GROUP_MAX_LINES || new Set(ids).size !== ids.length) {
    return "too_many";
  }
  const roster = await listFirmLicenses(db, firmId);
  const byId = new Map(roster.map((r) => [r.id, r]));
  const lines = ids.map((id) => byId.get(id));
  if (lines.some((l) => !l)) return "not_found";
  const personKey = personKeyForEmail(lines[0]!.email);
  for (let i = 0; i < lines.length; i++) {
    if (personKeyForEmail(lines[i]!.email) !== personKey) return "different_person";
    if (isFirmEntityRow(lines[i]!)) return "firm_entity_line";
  }
  return null;
}

/**
 * Writes one CPE entry per chosen line, all sharing a group_id, in ONE db.batch
 * (atomic). Every check happens server-side against the firm's own roster and
 * nothing the client says about WHO a line belongs to is trusted:
 *   - every subscriber_id must be a live line of THIS firm (else not_found, the
 *     same anti-enumeration answer as a cross-firm id);
 *   - every line must be the SAME PERSON as the primary: exact normalized email
 *     (the identity the seat count uses), never a client-supplied claim;
 *   - firm-entity (-firm) lines are not people and can't take CPE hours.
 * The exact-email rule holds at WRITE time only (AuditLab CPE-7): a later reattach
 * (reattachOrphanedSubscriberRecords) matches on the wider cooldown_key, so one group_id
 * can end up spanning two exact emails of the same folded identity, always inside one
 * firm. Not cross-tenant, and group_id is display + "remove all linked" only.
 * Each INSERT also re-asserts firm ownership of its subscriber in SQL (INSERT ...
 * SELECT ... WHERE EXISTS), so a line removed between the check and the write
 * simply inserts nothing and the whole result is reported not_found.
 */
export async function addCpeEntryGroup(db: D1Database, input: AddCpeEntryGroupInput): Promise<AddCpeEntryGroupResult> {
  const refusal = await checkCpeGroupTargets(db, input.firmId, input.targets.map((t) => t.subscriberId));
  if (refusal) return { ok: false, reason: refusal };

  const groupId = newToken();
  const createdAt = nowIso();
  const rows: CpeEntryRow[] = input.targets.map((t, i) => ({
    id: newToken(),
    firm_id: input.firmId,
    subscriber_id: t.subscriberId,
    entry_date: input.entryDate,
    hours: t.hours,
    category: t.category,
    description: input.description,
    certificate_document_id: i === 0 ? input.primaryCertificateDocumentId : null,
    entered_by_actor_type: "admin",
    entered_by_firm_session_id: input.enteredByFirmSessionId,
    created_at: createdAt,
    deleted_at: null,
    group_id: groupId,
  }));
  const results = await db.batch(
    rows.map((r) =>
      db
        .prepare(
          `INSERT INTO cpe_entries
           (id, firm_id, subscriber_id, entry_date, hours, category, description,
            certificate_document_id, entered_by_actor_type, entered_by_firm_session_id, created_at, group_id)
           SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12
           WHERE EXISTS (SELECT 1 FROM subscribers WHERE id = ?3 AND firm_id = ?2
                         AND NOT (status = ?13 AND stop_reason = ?14))`
        )
        .bind(
          r.id,
          r.firm_id,
          r.subscriber_id,
          r.entry_date,
          r.hours,
          r.category,
          r.description,
          r.certificate_document_id,
          r.entered_by_actor_type,
          r.entered_by_firm_session_id,
          r.created_at,
          r.group_id,
          STATUS_STOPPED,
          STOP_REASON_REMOVED_BY_ADMIN
        )
    )
  );
  if (results.some((res) => (res.meta.changes ?? 0) !== 1)) {
    // Never leave a half-visible group behind: soft-delete whatever landed.
    await db
      .prepare(`UPDATE cpe_entries SET deleted_at = ?1 WHERE firm_id = ?2 AND group_id = ?3`)
      .bind(createdAt, input.firmId, groupId)
      .run();
    return { ok: false, reason: "not_found" };
  }
  return { ok: true, groupId, entries: rows };
}

// ---------------------------------------------------------------------------
// Document storage (2026-08-07, roadmap #1/#2, migration 0032). D1 holds
// only metadata; the R2 bucket (env.DOCUMENTS, see env.ts) holds the actual
// file bytes, keyed by r2_key. Same one-to-many-per-subscriber shape and
// firm_id-bound-in-every-query convention as cpe_entries just above.
// ---------------------------------------------------------------------------

export type DocumentKind = "license" | "cpe";
export const DOCUMENT_KINDS: DocumentKind[] = ["license", "cpe"];

// Deliberately narrow -- these are the only content types a real scanned/
// photographed certificate needs, and every entry here is something a
// browser can safely display as a plain download (never inline-rendered as
// HTML/script, see handleDocumentDownload's own Content-Disposition +
// X-Content-Type-Options headers for the second half of that guarantee).
export const DOCUMENT_ALLOWED_CONTENT_TYPES = ["application/pdf", "image/jpeg", "image/png"];

// 2MB -- comfortable headroom over a typical compressed scan/photo of a
// one-page certificate, well under D1's unrelated 2,000,000-byte column-
// value ceiling (moot here anyway, since the bytes never touch D1).
export const DOCUMENT_MAX_FILE_BYTES = 2 * 1024 * 1024;

// 50MB per firm -- generous for a free-tier feature at this product's
// actual scale (a firm with 25 staff, a handful of documents each, is
// nowhere close), while still being a real, enforced ceiling rather than
// no cap at all.
export const DOCUMENT_MAX_FIRM_TOTAL_BYTES = 50 * 1024 * 1024;

export interface DocumentRow {
  id: string;
  firm_id: string;
  subscriber_id: string;
  kind: DocumentKind;
  r2_key: string;
  filename: string;
  content_type: string;
  size_bytes: number;
  uploaded_at: string;
  deleted_at: string | null;
}

/** Sum of size_bytes across every non-deleted document a firm has -- the
 * per-firm storage quota check reads this BEFORE an upload is accepted. */
export async function sumFirmDocumentBytes(db: D1Database, firmId: string): Promise<number> {
  const row = await db
    .prepare(`SELECT COALESCE(SUM(size_bytes), 0) as total FROM documents WHERE firm_id = ?1 AND deleted_at IS NULL`)
    .bind(firmId)
    .first<{ total: number }>();
  return row?.total ?? 0;
}

/** Ownership-checks the subscriber belongs to firmId before inserting --
 * same guard addCpeEntry() already uses. Returns null (never throws) on a
 * failed ownership check so the caller can return a clean 404, matching
 * addCpeEntry()'s own contract. Does NOT enforce the size/quota caps itself
 * -- those are checked by the caller (handleDocumentUpload) before this is
 * ever called, using the SAME size_bytes value passed in here. */
export async function createDocument(
  db: D1Database,
  input: {
    firmId: string;
    subscriberId: string;
    kind: DocumentKind;
    r2Key: string;
    filename: string;
    contentType: string;
    sizeBytes: number;
  }
): Promise<DocumentRow | null> {
  const owns = await db
    .prepare(`SELECT id FROM subscribers WHERE id = ?1 AND firm_id = ?2`)
    .bind(input.subscriberId, input.firmId)
    .first<{ id: string }>();
  if (!owns) return null;

  const id = newToken();
  const uploadedAt = nowIso();
  await db
    .prepare(
      `INSERT INTO documents (id, firm_id, subscriber_id, kind, r2_key, filename, content_type, size_bytes, uploaded_at)
       VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)`
    )
    .bind(id, input.firmId, input.subscriberId, input.kind, input.r2Key, input.filename, input.contentType, input.sizeBytes, uploadedAt)
    .run();

  return {
    id,
    firm_id: input.firmId,
    subscriber_id: input.subscriberId,
    kind: input.kind,
    r2_key: input.r2Key,
    filename: input.filename,
    content_type: input.contentType,
    size_bytes: input.sizeBytes,
    uploaded_at: uploadedAt,
    deleted_at: null,
  };
}

export async function listDocumentsForSubscriber(db: D1Database, firmId: string, subscriberId: string): Promise<DocumentRow[]> {
  const { results } = await db
    .prepare(
      `SELECT * FROM documents WHERE firm_id = ?1 AND subscriber_id = ?2 AND deleted_at IS NULL ORDER BY uploaded_at DESC`
    )
    .bind(firmId, subscriberId)
    .all<DocumentRow>();
  return results;
}

/** firm_id-bound -- a document id alone is never enough to read it, same
 * defense-in-depth every other per-firm lookup in this file already uses.
 * Returns the full row (including r2_key) so the caller can fetch/delete
 * the matching R2 object without a second query. */
export async function getDocumentForFirm(db: D1Database, firmId: string, id: string): Promise<DocumentRow | null> {
  return db
    .prepare(`SELECT * FROM documents WHERE id = ?1 AND firm_id = ?2 AND deleted_at IS NULL`)
    .bind(id, firmId)
    .first<DocumentRow>();
}

/** Soft-delete only (deleted_at), same convention as removeCpeEntry() --
 * the caller is responsible for ALSO deleting the R2 object (this function
 * only returns the row so the caller has r2_key to do that with; it does
 * not touch R2 itself, keeping this file's own dependency surface D1-only
 * like every other function here). */
export async function removeDocument(db: D1Database, firmId: string, id: string): Promise<DocumentRow | null> {
  const row = await getDocumentForFirm(db, firmId, id);
  if (!row) return null;
  await db
    .prepare(`UPDATE documents SET deleted_at = ?1 WHERE id = ?2 AND firm_id = ?3 AND deleted_at IS NULL`)
    .bind(nowIso(), id, firmId)
    .run();
  return row;
}

// ---------------------------------------------------------------------------
// Renewal document checklist (2026-08-31, roadmap #303, migration 0072).
// Firm-customizable per-license checklist, Suralink-style upload slots +
// status per requirement. See that migration's own docstring for why this
// isn't a hand-authored per-state requirement catalog. Same
// one-to-many-per-subscriber shape and firm_id-bound-in-every-query
// convention as documents just above.
// ---------------------------------------------------------------------------

export type ChecklistItemStatus = "pending" | "complete" | "not_applicable";
export const CHECKLIST_ITEM_STATUSES: ChecklistItemStatus[] = ["pending", "complete", "not_applicable"];

export const CHECKLIST_ITEM_MAX_LABEL_LEN = 200;
// Generous headroom over any realistic renewal checklist (documents.ts's
// DOCUMENT_MAX_FIRM_TOTAL_BYTES-style "real ceiling, not no ceiling" -- a
// runaway client loop hitting POST in tandem with the rate limit is the
// actual threat this caps, not a legitimate firm's real usage).
export const CHECKLIST_MAX_ITEMS_PER_LICENSE = 30;

// A small generic starting point a firm can apply to a license with one
// click, then customize freely -- NOT a per-state verified requirement
// list (see migration 0072's own docstring for why this repo doesn't ship
// one yet). Purely a client-supplied convenience: the server never treats
// these strings as anything but ordinary user-supplied checklist labels.
export const CHECKLIST_DEFAULT_TEMPLATE = [
  "CPE certificate(s) for this renewal period",
  "Renewal application / form",
  "Fee payment confirmation",
  "Peer review report (if applicable)",
];

export interface ChecklistItemRow {
  id: string;
  firm_id: string;
  subscriber_id: string;
  label: string;
  status: ChecklistItemStatus;
  document_id: string | null;
  sort_order: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export async function countChecklistItems(db: D1Database, firmId: string, subscriberId: string): Promise<number> {
  const row = await db
    .prepare(`SELECT COUNT(*) AS n FROM checklist_items WHERE firm_id = ?1 AND subscriber_id = ?2 AND deleted_at IS NULL`)
    .bind(firmId, subscriberId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/** Ownership-checks the subscriber belongs to firmId before inserting --
 * same guard createDocument()/addCpeEntry() already use. Returns null on a
 * failed ownership check (matching their contract) OR when the insert
 * would push this license over CHECKLIST_MAX_ITEMS_PER_LICENSE.
 *
 * The cap enforcement is a single `INSERT ... SELECT ... WHERE (COUNT) <
 * cap` statement, not a separate SELECT-then-INSERT pair -- an opus
 * adversarial review (2026-08-31) found the earlier count-then-insert
 * split (count checked once in the handler, before a multi-row `template:
 * true` insert loop) had a real TOCTOU window: N concurrent requests could
 * each read the same under-cap count and all insert, overshooting the cap.
 * A single statement's SELECT subquery and INSERT execute atomically
 * against D1/SQLite (no other statement can interleave inside one
 * `.run()` call), so this closes the race per-row rather than merely
 * narrowing it. `result.meta.changes === 0` means the guard fired -- the
 * cap was already reached by the time this exact row was about to land. */
export async function createChecklistItem(
  db: D1Database,
  input: { firmId: string; subscriberId: string; label: string; sortOrder: number }
): Promise<ChecklistItemRow | null> {
  const owns = await db
    .prepare(`SELECT id FROM subscribers WHERE id = ?1 AND firm_id = ?2`)
    .bind(input.subscriberId, input.firmId)
    .first<{ id: string }>();
  if (!owns) return null;

  const id = newToken();
  const now = nowIso();
  const result = await db
    .prepare(
      `INSERT INTO checklist_items (id, firm_id, subscriber_id, label, status, document_id, sort_order, created_at, updated_at)
       SELECT ?1,?2,?3,?4,'pending',NULL,?5,?6,?6
       WHERE (SELECT COUNT(*) FROM checklist_items WHERE firm_id = ?2 AND subscriber_id = ?3 AND deleted_at IS NULL) < ?7`
    )
    .bind(id, input.firmId, input.subscriberId, input.label, input.sortOrder, now, CHECKLIST_MAX_ITEMS_PER_LICENSE)
    .run();
  if ((result.meta.changes ?? 0) === 0) return null;

  return {
    id,
    firm_id: input.firmId,
    subscriber_id: input.subscriberId,
    label: input.label,
    status: "pending",
    document_id: null,
    sort_order: input.sortOrder,
    created_at: now,
    updated_at: now,
    deleted_at: null,
  };
}

export async function listChecklistItemsForSubscriber(db: D1Database, firmId: string, subscriberId: string): Promise<ChecklistItemRow[]> {
  const { results } = await db
    .prepare(
      `SELECT * FROM checklist_items WHERE firm_id = ?1 AND subscriber_id = ?2 AND deleted_at IS NULL ORDER BY sort_order ASC, created_at ASC`
    )
    .bind(firmId, subscriberId)
    .all<ChecklistItemRow>();
  return results;
}

/** firm_id-bound -- an item id alone is never enough to read or mutate it,
 * same defense-in-depth every other per-firm lookup in this file uses. */
export async function getChecklistItemForFirm(db: D1Database, firmId: string, id: string): Promise<ChecklistItemRow | null> {
  return db
    .prepare(`SELECT * FROM checklist_items WHERE id = ?1 AND firm_id = ?2 AND deleted_at IS NULL`)
    .bind(id, firmId)
    .first<ChecklistItemRow>();
}

/** Patches status and/or the linked document. When documentId is provided
 * (non-null), it is re-validated against getDocumentForFirm() scoped to
 * THIS item's own subscriber_id, not just firm_id -- linking a real
 * document from a different staff member's license to this checklist item
 * would be a cross-license data-association bug, not merely a cosmetic
 * one, so it's rejected (returns null) rather than silently allowed.
 * Passing documentId: null clears the link without touching status. */
export async function updateChecklistItem(
  db: D1Database,
  firmId: string,
  id: string,
  patch: { status?: ChecklistItemStatus; documentId?: string | null; label?: string }
): Promise<ChecklistItemRow | null> {
  const existing = await getChecklistItemForFirm(db, firmId, id);
  if (!existing) return null;

  // AuditLab-style opus review (2026-08-31): this MUST be a presence check
  // (undefined/null), not a truthiness check -- `if (patch.documentId)`
  // let a falsy-but-present value like `""` skip the ownership lookup
  // entirely and get written straight into the column, neither a real
  // document id nor cleanly null. `null` clears the link (skips this
  // branch, falls through to nextDocumentId below); any other non-null
  // value, including `""`, is validated and 404s if it doesn't resolve to
  // a real document owned by this item's own subscriber.
  if (patch.documentId !== undefined && patch.documentId !== null) {
    const doc = await getDocumentForFirm(db, firmId, patch.documentId);
    if (!doc || doc.subscriber_id !== existing.subscriber_id) return null;
  }

  const nextStatus = patch.status ?? existing.status;
  const nextDocumentId = patch.documentId === undefined ? existing.document_id : patch.documentId;
  const nextLabel = patch.label ?? existing.label;
  const now = nowIso();

  await db
    .prepare(`UPDATE checklist_items SET status = ?1, document_id = ?2, label = ?3, updated_at = ?4 WHERE id = ?5 AND firm_id = ?6`)
    .bind(nextStatus, nextDocumentId, nextLabel, now, id, firmId)
    .run();

  return { ...existing, status: nextStatus, document_id: nextDocumentId, label: nextLabel, updated_at: now };
}

/** Soft-delete only, same convention as removeDocument()/removeCpeEntry(). */
export async function removeChecklistItem(db: D1Database, firmId: string, id: string): Promise<boolean> {
  const result = await db
    .prepare(`UPDATE checklist_items SET deleted_at = ?1 WHERE id = ?2 AND firm_id = ?3 AND deleted_at IS NULL`)
    .bind(nowIso(), id, firmId)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Compliance sign-off audit trail + lightweight e-signature (2026-08-31,
// roadmap #304 + #306, migration 0073). See that migration's own docstring
// -- especially its SECURITY NOTE -- before touching anything here.
// ---------------------------------------------------------------------------

export const ATTESTATION_STATEMENT =
  "I attest that I have reviewed this license's current compliance status and renewal-tracking " +
  "information, and confirm it is accurate to the best of my knowledge as of this date.";

export const ATTESTATION_SIGNATURE_MIN_LEN = 2;
export const ATTESTATION_SIGNATURE_MAX_LEN = 200;

export interface ComplianceAttestationRow {
  id: string;
  firm_id: string;
  subscriber_id: string;
  staff_label: string | null;
  staff_email: string | null;
  attested_by_member_id: string | null;
  attested_by_name: string;
  attested_by_email: string;
  signature_text: string;
  statement: string;
  status_snapshot: string;
  created_at: string;
}

/** Ownership-checks the subscriber belongs to firmId, same guard every
 * other per-subscriber create in this file uses. Takes the license row
 * directly (rather than re-fetching it) so the caller's own
 * requireFirmRole + getFirmLicense lookup is the single source of the
 * status_snapshot -- no risk of a second, later read racing the first. */
export async function createComplianceAttestation(
  db: D1Database,
  input: {
    firmId: string;
    subscriber: SubscriberRow;
    attestedByMemberId: string;
    attestedByName: string;
    attestedByEmail: string;
    signatureText: string;
  }
): Promise<ComplianceAttestationRow> {
  const id = newToken();
  const now = nowIso();
  const statusSnapshot = JSON.stringify({
    state_slug: input.subscriber.state_slug,
    status: input.subscriber.status,
    deadline_source: input.subscriber.deadline_source,
    user_deadline: input.subscriber.user_deadline,
  });

  await db
    .prepare(
      `INSERT INTO compliance_attestations
         (id, firm_id, subscriber_id, staff_label, staff_email, attested_by_member_id, attested_by_name,
          attested_by_email, signature_text, statement, status_snapshot, created_at)
       VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)`
    )
    .bind(
      id,
      input.firmId,
      input.subscriber.id,
      input.subscriber.staff_label,
      input.subscriber.email,
      input.attestedByMemberId,
      input.attestedByName,
      input.attestedByEmail,
      input.signatureText,
      ATTESTATION_STATEMENT,
      statusSnapshot,
      now
    )
    .run();

  return {
    id,
    firm_id: input.firmId,
    subscriber_id: input.subscriber.id,
    staff_label: input.subscriber.staff_label,
    staff_email: input.subscriber.email,
    attested_by_member_id: input.attestedByMemberId,
    attested_by_name: input.attestedByName,
    attested_by_email: input.attestedByEmail,
    signature_text: input.signatureText,
    statement: ATTESTATION_STATEMENT,
    status_snapshot: statusSnapshot,
    created_at: now,
  };
}

export async function listComplianceAttestationsForSubscriber(
  db: D1Database,
  firmId: string,
  subscriberId: string
): Promise<ComplianceAttestationRow[]> {
  const { results } = await db
    .prepare(`SELECT * FROM compliance_attestations WHERE firm_id = ?1 AND subscriber_id = ?2 ORDER BY created_at DESC`)
    .bind(firmId, subscriberId)
    .all<ComplianceAttestationRow>();
  return results;
}

/** Firm-wide, oldest-first -- the audit-trail EXPORT shape (same
 * chronological-record posture as listActivityLogForFirm()/
 * listReminderLogForFirm()), not the small per-license panel above. */
export async function listComplianceAttestationsForFirm(db: D1Database, firmId: string): Promise<ComplianceAttestationRow[]> {
  const { results } = await db
    .prepare(`SELECT * FROM compliance_attestations WHERE firm_id = ?1 ORDER BY created_at ASC`)
    .bind(firmId)
    .all<ComplianceAttestationRow>();
  return results;
}

// ---------------------------------------------------------------------------
// Practice-privilege completion tracking (2026-08-04, migration 0016). See
// that migration's own comment for the full rationale -- this records ONLY
// that a firm marked a person/state/service-type combination complete and
// against what rule version, never a claim that the underlying legal work
// was actually done correctly. The Map/Practice-Privilege-Check UI is what
// decides how to render that (a visually distinct "self-reported" state,
// deliberately never painted the same as the engine's own independently-
// verified "Clear" -- Devin's own call, asked directly).
// ---------------------------------------------------------------------------

export interface MobilityCompletionRow {
  id: string;
  firm_id: string;
  subscriber_id: string;
  target_state_slug: string;
  service_type: string;
  rule_verified_date: string | null;
  completed_at: string;
  completed_by_firm_session_id: string | null;
  deleted_at: string | null;
}

export interface AddMobilityCompletionInput {
  firmId: string;
  subscriberId: string;
  targetStateSlug: string;
  serviceType: string;
  ruleVerifiedDate: string | null;
  completedByFirmSessionId: string | null;
}

/**
 * Marks (subscriber, target state, service type) complete. Upserts against
 * whatever non-deleted row already exists for that exact key rather than
 * inserting a duplicate -- re-marking something (e.g. after the underlying
 * rule changed and rule_verified_date moved) refreshes the same record
 * instead of accumulating stale ones. Same "confirm subscriber_id actually
 * belongs to firmId before writing" discipline addCpeEntry() uses, so a
 * crafted subscriber_id belonging to a different firm can never get a
 * completion attached to it.
 */
export async function addMobilityCompletion(
  db: D1Database,
  input: AddMobilityCompletionInput
): Promise<MobilityCompletionRow | null> {
  const owns = await db
    .prepare(`SELECT id FROM subscribers WHERE id = ?1 AND firm_id = ?2`)
    .bind(input.subscriberId, input.firmId)
    .first<{ id: string }>();
  if (!owns) return null;

  const existing = await db
    .prepare(
      `SELECT id FROM mobility_completions
       WHERE firm_id = ?1 AND subscriber_id = ?2 AND target_state_slug = ?3 AND service_type = ?4
         AND deleted_at IS NULL`
    )
    .bind(input.firmId, input.subscriberId, input.targetStateSlug, input.serviceType)
    .first<{ id: string }>();

  const completedAt = nowIso();
  const id = existing?.id ?? newToken();

  if (existing) {
    await db
      .prepare(
        `UPDATE mobility_completions
         SET rule_verified_date = ?1, completed_at = ?2, completed_by_firm_session_id = ?3
         WHERE id = ?4 AND firm_id = ?5`
      )
      .bind(input.ruleVerifiedDate, completedAt, input.completedByFirmSessionId, id, input.firmId)
      .run();
  } else {
    await db
      .prepare(
        `INSERT INTO mobility_completions
         (id, firm_id, subscriber_id, target_state_slug, service_type, rule_verified_date,
          completed_at, completed_by_firm_session_id)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8)`
      )
      .bind(
        id,
        input.firmId,
        input.subscriberId,
        input.targetStateSlug,
        input.serviceType,
        input.ruleVerifiedDate,
        completedAt,
        input.completedByFirmSessionId
      )
      .run();
  }

  return {
    id,
    firm_id: input.firmId,
    subscriber_id: input.subscriberId,
    target_state_slug: input.targetStateSlug,
    service_type: input.serviceType,
    rule_verified_date: input.ruleVerifiedDate,
    completed_at: completedAt,
    completed_by_firm_session_id: input.completedByFirmSessionId,
    deleted_at: null,
  };
}

/** Every non-deleted completion across the whole firm's roster -- the Map
 * view cross-references this list against each live mobility verdict,
 * same "fetch the whole firm's rows once, filter/join client-side" pattern
 * listCpeEntriesForFirm()/listFirmLicenses() already established. */
export async function listMobilityCompletionsForFirm(db: D1Database, firmId: string): Promise<MobilityCompletionRow[]> {
  const { results } = await db
    .prepare(`SELECT * FROM mobility_completions WHERE firm_id = ?1 AND deleted_at IS NULL ORDER BY completed_at DESC`)
    .bind(firmId)
    .all<MobilityCompletionRow>();
  return results;
}

/** Soft-delete only, firm_id-bound in the UPDATE's own WHERE clause -- same
 * reasoning and same defense-in-depth as removeCpeEntry(). */
/** Read-only check that a live completion exists, so a bogus id can be refused before a rate-limit slot is spent (SEC-70/71). */
export async function mobilityCompletionExistsForFirm(db: D1Database, firmId: string, id: string): Promise<boolean> {
  const row = await db
    .prepare(`SELECT id FROM mobility_completions WHERE id = ?1 AND firm_id = ?2 AND deleted_at IS NULL`)
    .bind(id, firmId)
    .first<{ id: string }>();
  return row != null;
}

export async function removeMobilityCompletion(db: D1Database, firmId: string, id: string): Promise<boolean> {
  const result = await db
    .prepare(`UPDATE mobility_completions SET deleted_at = ?1 WHERE id = ?2 AND firm_id = ?3 AND deleted_at IS NULL`)
    .bind(nowIso(), id, firmId)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Auth suite (2026-07-30, migration 0010) -- password storage + OAuth/SSO
// identity linking and handshake state.
//
// Same defense-in-depth posture as the firm-license CRUD above: every
// function that resolves a firm from an external identity binds the
// matching value directly in its OWN WHERE clause rather than trusting a
// caller's prior check.
// ---------------------------------------------------------------------------

/** Persists a password hash + the exact parameters it was derived with, so
 * verification never has to assume the current defaults were in force when
 * this row was written (see password.ts's needsRehash()). Overwrites any
 * existing password. Callers MUST have validated strength first -- this
 * function deliberately does not, because it is also the target of the
 * transparent re-hash path, where the plaintext already passed validation
 * at set time. */
/** migration 0045: production code no longer reads firms.password_hash for
 * LOGIN purposes (every real login handler checks the signed-in/resolved
 * MEMBER's own password now -- see setFirmMemberPassword()) -- this
 * write is kept only so the column stays a truthful "does this firm have
 * a password at all" snapshot for any remaining incidental reader, and so
 * every existing test-suite call site (there are several, all setting up
 * a single-partner test firm's password the pre-0045 way) keeps working
 * unchanged: also resolves and writes the firm's PRIMARY member's own
 * password_* columns in the same call, which is what actually gets
 * checked at login now. Direct callers that already know the specific
 * memberId should prefer setFirmMemberPassword() instead. */
export async function setFirmPassword(
  db: D1Database,
  firmId: string,
  record: { algo: string; salt: string; iterations: number; rounds: number; hash: string }
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE firms
          SET password_hash = ?1, password_salt = ?2, password_algo = ?3,
              password_iterations = ?4, password_rounds = ?5, password_updated_at = ?6
        WHERE id = ?7`
    )
    .bind(record.hash, record.salt, record.algo, record.iterations, record.rounds, nowIso(), firmId)
    .run();
  const changed = (result.meta.changes ?? 0) > 0;
  const firm = await db.prepare(`SELECT primary_member_id FROM firms WHERE id = ?1`).bind(firmId).first<{
    primary_member_id: string | null;
  }>();
  if (firm?.primary_member_id) {
    await setFirmMemberPassword(db, firm.primary_member_id, record);
  }
  return changed;
}

export interface FirmOauthIdentityRow {
  id: string;
  firm_id: string;
  provider: string;
  provider_subject: string;
  provider_email: string | null;
  created_at: string;
  last_login_at: string | null;
}

/**
 * Looks up a linked identity by the provider's STABLE subject claim.
 *
 * Deliberately keyed on (provider, provider_subject) and never on email.
 * A provider's `sub` is documented as immutable for the life of the
 * account; an email address is not -- it can be renamed or reassigned to a
 * different human inside the same tenant. Resolving a login by email would
 * therefore hand the firm account to whoever inherits the address.
 */
export async function findOauthIdentity(
  db: D1Database,
  provider: string,
  providerSubject: string
): Promise<FirmOauthIdentityRow | null> {
  const row = await db
    .prepare(`SELECT * FROM firm_oauth_identities WHERE provider = ?1 AND provider_subject = ?2 LIMIT 1`)
    .bind(provider, providerSubject)
    .first<FirmOauthIdentityRow>();
  return row ?? null;
}

/** Every provider identity currently linked to a firm -- powers the
 * "connected accounts" view.
 *
 * An earlier version of this comment claimed it also backed a check
 * stopping an admin from unlinking their LAST way to sign in. No such
 * check existed, and security review rightly flagged the comment as
 * misleading. It is also unnecessary: the emailed sign-in link is ALWAYS
 * available to the firm's admin address, so removing every password and
 * every linked provider still cannot lock anyone out. Unlinking is
 * therefore safe unconditionally -- that is a property of the design, not
 * an oversight. */
export async function listOauthIdentitiesForFirm(db: D1Database, firmId: string): Promise<FirmOauthIdentityRow[]> {
  const { results } = await db
    .prepare(`SELECT * FROM firm_oauth_identities WHERE firm_id = ?1 ORDER BY created_at ASC`)
    .bind(firmId)
    .all<FirmOauthIdentityRow>();
  return results ?? [];
}

/**
 * Binds a provider account to a firm.
 *
 * Returns null when the (provider, subject) pair is ALREADY linked -- the
 * UNIQUE constraint from migration 0010 is what enforces this, and the
 * insert is allowed to fail rather than being preceded by a check-then-act
 * that could race two concurrent callbacks into a double link. The caller
 * treats null as "already linked" and re-reads, instead of assuming
 * success.
 */
export async function linkOauthIdentity(
  db: D1Database,
  input: { firmId: string; provider: string; providerSubject: string; providerEmail: string | null }
): Promise<FirmOauthIdentityRow | null> {
  const id = newToken();
  const now = nowIso();
  try {
    await db
      .prepare(
        `INSERT INTO firm_oauth_identities
           (id, firm_id, provider, provider_subject, provider_email, created_at, last_login_at)
         VALUES (?1,?2,?3,?4,?5,?6,?6)`
      )
      .bind(id, input.firmId, input.provider, input.providerSubject, input.providerEmail, now)
      .run();
  } catch {
    return null;
  }
  return {
    id,
    firm_id: input.firmId,
    provider: input.provider,
    provider_subject: input.providerSubject,
    provider_email: input.providerEmail,
    created_at: now,
    last_login_at: now,
  };
}

/** Records a successful SSO sign-in. Also refreshes the cached
 * provider_email purely for display -- it is never used to resolve a
 * login. */
export async function touchOauthIdentityLogin(
  db: D1Database,
  id: string,
  firmId: string,
  providerEmail: string | null
): Promise<void> {
  // firm_id bound here too. It is not reachable today (the id comes from a
  // row just read), but this was the ONE new mutating query that broke the
  // convention this section's own header promises, and review flagged it
  // as the shape a future caller would copy somewhere it does matter.
  await db
    .prepare(`UPDATE firm_oauth_identities SET last_login_at = ?1, provider_email = ?2 WHERE id = ?3 AND firm_id = ?4`)
    .bind(nowIso(), providerEmail, id, firmId)
    .run();
}

/** Unlinks a provider from a firm. firm_id is bound in the WHERE clause so
 * one firm can never unlink another's identity even if a route forgets to
 * check ownership. */
export async function unlinkOauthIdentity(db: D1Database, firmId: string, id: string): Promise<boolean> {
  const result = await db
    .prepare(`DELETE FROM firm_oauth_identities WHERE id = ?1 AND firm_id = ?2`)
    .bind(id, firmId)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

/** An in-flight OAuth handshake is short-lived by design: it exists only
 * between the redirect out and the callback back. 10 minutes is generous
 * for a human completing a provider consent screen, and short enough that
 * a captured `state` is stale almost immediately. */
export const OAUTH_STATE_TTL_MINUTES = 10;

export interface CreateOauthStateResult {
  rawState: string;
  codeVerifier: string;
  nonce: string;
  /** Raw value for the short-lived handshake COOKIE. Only its hash is
   * persisted; this is the copy that goes to the browser. */
  rawBrowserBinding: string;
}

/**
 * Opens a handshake: mints the CSRF `state`, the PKCE code_verifier, and
 * the OIDC `nonce`, persisting only the HASH of state (same
 * never-store-a-live-bearer-value rule as login/session tokens).
 *
 * code_verifier and nonce are stored in the clear because they must be
 * replayed to the provider / compared against a returned claim, and
 * neither is presented back to us by the browser as proof of anything --
 * only `state` is, which is why only `state` is hashed.
 */
export async function createOauthState(db: D1Database, provider: string): Promise<CreateOauthStateResult> {
  const rawState = newToken();
  const codeVerifier = newToken();
  const nonce = newToken();
  // migration 0011: the browser binding. `state` travels through the
  // provider and back via the URL, so anyone can hold a valid one; THIS
  // value only ever exists in the initiating browser's cookie jar, which
  // is what actually proves same-browser and stops login CSRF.
  const rawBrowserBinding = newToken();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + OAUTH_STATE_TTL_MINUTES * 60_000).toISOString();
  await db
    .prepare(
      `INSERT INTO firm_oauth_states
         (id, provider, state_hash, code_verifier, nonce, created_at, expires_at, used_at, browser_binding_hash)
       VALUES (?1,?2,?3,?4,?5,?6,?7,NULL,?8)`
    )
    .bind(
      newToken(),
      provider,
      await hashToken(rawState),
      codeVerifier,
      nonce,
      now.toISOString(),
      expiresAt,
      await hashToken(rawBrowserBinding)
    )
    .run();
  return { rawState, codeVerifier, nonce, rawBrowserBinding };
}

/**
 * Validates and CONSUMES a handshake. Returns null for unknown, expired,
 * or already-used state -- all three indistinguishable to the caller, the
 * same no-oracle posture as verifyAndConsumeLoginToken().
 *
 * Marking used_at is what makes a captured callback URL non-replayable:
 * the second attempt to redeem the same state finds used_at set and fails,
 * so an attacker who records a full callback URL still cannot mint a
 * session with it.
 *
 * The provider is returned (not accepted as a parameter) so the caller can
 * assert it matches the route it arrived on -- a state opened for Google
 * must not be redeemable at the Microsoft callback.
 */
export async function consumeOauthState(
  db: D1Database,
  rawState: string,
  rawBrowserBinding: string | null
): Promise<{ provider: string; codeVerifier: string; nonce: string } | null> {
  const stateHash = await hashToken(rawState);
  const row = await db
    .prepare(`SELECT * FROM firm_oauth_states WHERE state_hash = ?1`)
    .bind(stateHash)
    .first<{
      id: string;
      provider: string;
      code_verifier: string;
      nonce: string;
      expires_at: string;
      used_at: string | null;
      browser_binding_hash: string | null;
    }>();
  if (!row) return null;
  if (row.used_at) return null;
  if (Date.parse(row.expires_at) <= Date.now()) return null;

  // migration 0011. Fails CLOSED on a missing cookie, a missing stored
  // binding (a pre-0011 row), or a mismatch -- all indistinguishable to
  // the caller, same no-oracle posture as every other check here. This is
  // what makes a callback URL captured by someone else useless in a
  // victim's browser: they hold the state, but not this cookie.
  if (!rawBrowserBinding || !row.browser_binding_hash) return null;
  if ((await hashToken(rawBrowserBinding)) !== row.browser_binding_hash) return null;

  // Conditional UPDATE (not a bare one): `used_at IS NULL` in the WHERE
  // clause makes redemption atomic, so two concurrent callbacks carrying
  // the same state cannot both observe used_at as null above and both
  // proceed. Exactly one gets changes=1; the loser is rejected.
  const result = await db
    .prepare(`UPDATE firm_oauth_states SET used_at = ?1 WHERE id = ?2 AND used_at IS NULL`)
    .bind(nowIso(), row.id)
    .run();
  if ((result.meta.changes ?? 0) === 0) return null;

  return { provider: row.provider, codeVerifier: row.code_verifier, nonce: row.nonce };
}

/** Housekeeping: drop handshakes that were opened and never completed.
 * Called opportunistically from the OAuth start route so the table cannot
 * grow without bound from abandoned sign-in attempts. */
export async function deleteExpiredOauthStates(db: D1Database): Promise<void> {
  await db.prepare(`DELETE FROM firm_oauth_states WHERE expires_at <= ?1`).bind(nowIso()).run();
}

/**
 * Deletes every session for a firm EXCEPT the one making the request.
 *
 * Called after a successful password change. If someone else's stolen
 * session is what prompted the change, leaving that session alive would
 * make the password change pointless -- the attacker simply keeps using
 * the cookie they already have. The caller's own session is preserved so
 * changing a password doesn't log you out of the tab you're in.
 */
export async function deleteOtherSessionsForFirm(
  db: D1Database,
  firmId: string,
  keepSessionId: string
): Promise<number> {
  const result = await db
    .prepare(`DELETE FROM firm_sessions WHERE firm_id = ?1 AND id != ?2`)
    .bind(firmId, keepSessionId)
    .run();
  return result.meta.changes ?? 0;
}

/** migration 0045: scoped to ONE member instead of the whole firm -- a
 * firm can now have more than one person, and a password change is a
 * per-PERSON credential rotation. Ending every OTHER member's sessions
 * too (the firm-wide version above) would sign out people who did
 * nothing wrong and whose own credential was never touched. Used by
 * handleFirmPasswordSet().
 *
 * AuditLab DOC-1 (LOW, 2026-08-21, orchestrator-approved): the sentence
 * that used to be here ("deleteOtherSessionsForFirm() stays in use for
 * genuinely firm-wide actions (account deletion, suspension)") was false
 * -- that function has no caller anywhere in worker/src or the test
 * corpus, and account deletion calls a DIFFERENT function that ends
 * EVERY session, including the caller's own (see that function's own
 * comment). Suspension/removal are protected by a stronger mechanism
 * that doesn't need any session-deletion call at all: verifySession()
 * INNER JOINs and re-reads firm.status/member.removed_at on every single
 * request, so a suspended firm's or a removed member's sessions stop
 * resolving immediately, without waiting for something to delete the row.
 * deleteOtherSessionsForFirm() itself is fine to keep (superseded by this
 * per-member version, not dangerous) -- the defect was only the stale
 * claim about what protects suspension, which pointed a future "does
 * suspension kill sessions?" audit at the wrong function. */
export async function deleteOtherSessionsForMember(
  db: D1Database,
  memberId: string,
  keepSessionId: string
): Promise<number> {
  const result = await db
    .prepare(`DELETE FROM firm_sessions WHERE member_id = ?1 AND id != ?2`)
    .bind(memberId, keepSessionId)
    .run();
  return result.meta.changes ?? 0;
}

/** Task #3 (2026-08-06): account deletion ends EVERY session, including the
 * caller's own -- unlike deleteOtherSessionsForFirm() above, there's no
 * session worth preserving once the account itself is gone. */
export async function deleteAllSessionsForFirm(db: D1Database, firmId: string): Promise<number> {
  const result = await db.prepare(`DELETE FROM firm_sessions WHERE firm_id = ?1`).bind(firmId).run();
  return result.meta.changes ?? 0;
}

/** migration 0045: member-scoped counterpart to deleteAllSessionsForFirm()
 * above -- removing ONE member from a firm must end only THEIR sessions,
 * not every other member's (used by handleFirmMemberRemove()). */
export async function deleteAllSessionsForMember(db: D1Database, memberId: string): Promise<number> {
  const result = await db.prepare(`DELETE FROM firm_sessions WHERE member_id = ?1`).bind(memberId).run();
  return result.meta.changes ?? 0;
}

/**
 * SESS-3 (AuditLab, 2026-09-19, LOW): expiry is already enforced at READ
 * time and fails closed -- an expired row can never authenticate (see
 * verifySession()/verifySubscriberSession()) -- so this is a data-
 * retention fix, not a security one. Without it, every session row ever
 * created persists forever, including for a member who left a firm
 * months ago. The cutoff is comfortably PAST expiry itself (not just
 * `expires_at < now`), so a row stays queryable for a reasonable "when
 * did this session last run" window before it's swept.
 */
export const SESSION_RETENTION_DAYS_PAST_EXPIRY = 90;

export async function purgeExpiredSessions(
  db: D1Database,
  asOf: Date,
  retentionDaysPastExpiry = SESSION_RETENTION_DAYS_PAST_EXPIRY
): Promise<{ firmSessionsDeleted: number; subscriberSessionsDeleted: number }> {
  const cutoff = new Date(asOf.getTime() - retentionDaysPastExpiry * 86_400_000).toISOString();
  const firmResult = await db.prepare(`DELETE FROM firm_sessions WHERE expires_at < ?1`).bind(cutoff).run();
  const subscriberResult = await db.prepare(`DELETE FROM subscriber_sessions WHERE expires_at < ?1`).bind(cutoff).run();
  return {
    firmSessionsDeleted: firmResult.meta.changes ?? 0,
    subscriberSessionsDeleted: subscriberResult.meta.changes ?? 0,
  };
}

/**
 * AuditLab RL-9 (LOW, 2026-09-26, originated with SecurityLab): checkRateLimit()'s
 * own DELETE (validation.ts) only reclaims rows for the (ip, bucket) key being
 * checked in the CURRENT request -- an address that hits a bucket once and never
 * comes back keeps its rows forever, so migration 0002's "self-trims rather than
 * growing forever" comment is false for that case. This is the actual, unkeyed
 * cleanup that closes the gap: one pass a day, every table row, no per-key
 * revisit required.
 *
 * The cutoff must be >= the longest windowSeconds among all current
 * RATE_LIMIT_* definitions (86400s today) -- strictly older than the
 * longest window means no request anywhere could still legitimately be
 * counting that row, with no separate safety margin needed. AuditLab
 * (2026-09-26): a one-time enumeration is a snapshot, not a standing
 * guarantee, so this relationship is ENFORCED, not just documented --
 * see rl9-rate-limit-hits-purge.spec.ts's "retention-drift gate" describe
 * block, which fails the day a longer window is added anywhere in
 * validation.ts (or a RateLimit is defined outside it). `ts` is the third
 * column of this table's only index (ip, bucket, ts), so a ts-only
 * predicate can't use it and this is a full table scan -- fine once a
 * day, not fine more often.
 */
export const RATE_LIMIT_HITS_RETENTION_SECONDS = 86_400;

export async function purgeStaleRateLimitHits(
  db: D1Database,
  nowSeconds: number,
  retentionSeconds = RATE_LIMIT_HITS_RETENTION_SECONDS
): Promise<number> {
  const cutoff = nowSeconds - retentionSeconds;
  const result = await db.prepare(`DELETE FROM rate_limit_hits WHERE ts < ?1`).bind(cutoff).run();
  return result.meta.changes ?? 0;
}

/**
 * Roadmap #66 (2026-08-07): "what changed since your last login" banner.
 * Reuses firm_sessions (no new column/migration needed) -- the most recent
 * OTHER session's created_at IS the previous login, by definition. Excludes
 * currentSessionId explicitly rather than assuming "most recent row" is the
 * current one, since a firm can have several concurrent sessions and the
 * one making this request isn't necessarily the newest of them. Returns
 * null for a firm's very first-ever session (nothing to compare against).
 */
export async function getPreviousLoginAt(db: D1Database, firmId: string, currentSessionId: string): Promise<string | null> {
  const row = await db
    .prepare(`SELECT created_at FROM firm_sessions WHERE firm_id = ?1 AND id != ?2 ORDER BY created_at DESC LIMIT 1`)
    .bind(firmId, currentSessionId)
    .first<{ created_at: string }>();
  return row?.created_at ?? null;
}

/** Subset of FirmSessionRow (above) returned to the client -- deliberately
 * excludes session_token_hash/password_reset_authorized. */
export interface FirmSessionListRow {
  id: string;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
}

/** Roadmap #52: self-service session listing. firm_sessions never captured
 * user-agent/IP (see migration 0008's own comment -- only timestamps), so
 * this can only show WHEN each session was created/last used, not device or
 * location -- an honest scope limit, not an oversight. */
export async function listSessionsForFirm(db: D1Database, firmId: string): Promise<FirmSessionListRow[]> {
  const result = await db
    .prepare(`SELECT id, created_at, last_seen_at, expires_at FROM firm_sessions WHERE firm_id = ?1 ORDER BY last_seen_at DESC`)
    .bind(firmId)
    .all<FirmSessionListRow>();
  return result.results ?? [];
}

/** migration 0045: a member's OWN sessions only -- the Account tab's
 * "where you're signed in" list is deliberately scoped per-person, not
 * firm-wide. A firm can now have more than one person, and showing a
 * Staff member (or anyone) every OTHER member's login activity/devices
 * would be a real, unrequested privacy exposure -- "you can always see
 * and manage your own sessions" is the baseline this ships instead,
 * regardless of role. listSessionsForFirm() above stays available for a
 * genuinely firm-wide security-audit view if that's ever built as its
 * own explicit, separately-considered feature -- not implied by this one. */
export async function listSessionsForMember(db: D1Database, memberId: string): Promise<FirmSessionListRow[]> {
  const result = await db
    .prepare(`SELECT id, created_at, last_seen_at, expires_at FROM firm_sessions WHERE member_id = ?1 ORDER BY last_seen_at DESC`)
    .bind(memberId)
    .all<FirmSessionListRow>();
  return result.results ?? [];
}

/** Ownership-scoped: only ever deletes a row that belongs to firmId, same
 * pattern as deleteOtherSessionsForFirm() above. Returns false if the id
 * didn't exist or belonged to a different firm, so the handler can 404. */
export async function deleteSessionByIdForFirm(db: D1Database, firmId: string, sessionId: string): Promise<boolean> {
  const result = await db
    .prepare(`DELETE FROM firm_sessions WHERE firm_id = ?1 AND id = ?2`)
    .bind(firmId, sessionId)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

/** migration 0045: member-scoped counterpart to deleteSessionByIdForFirm()
 * above, same reasoning as listSessionsForMember(). */
export async function deleteSessionByIdForMember(db: D1Database, memberId: string, sessionId: string): Promise<boolean> {
  const result = await db
    .prepare(`DELETE FROM firm_sessions WHERE member_id = ?1 AND id = ?2`)
    .bind(memberId, sessionId)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Free-tier individual sign-in (2026-07-31, migration 0012).
//
// Deliberately parallel to the firm auth functions above rather than shared
// with them. An individual principal and a firm principal must never be
// interchangeable, and the cheapest way to guarantee that is for them to
// live in different tables read by different functions -- so a bug in one
// cannot produce a principal of the other kind.
// ---------------------------------------------------------------------------

/** Orchestrator directive (2026-09-25, Devin: "the 15 mins is way too short --
 * a reminder gets opened hours later"): 24 hours, not the firm login link's
 * 15-minute contract -- this token is mailed unprompted (a CPE/renewal
 * reminder), not requested in the moment a person is sitting at a sign-in
 * form, so it routinely sits unread for hours. Deliberately NOT the same
 * contract as LOGIN_TOKEN_TTL_MINUTES (the firm side) -- SecurityLab/
 * AuditLab pre-registered that only THIS constant may move; the firm login
 * link, the 2FA pending token, the OAuth CSRF state, and the phone
 * verification code all stay at their existing (shorter) TTLs.
 *
 * A longer-lived bearer credential sitting in an inbox (or a mail archive,
 * or a forwarded thread) for 24 hours instead of 15 minutes is a real risk
 * increase on its own terms -- bounded two ways, not by entropy (256 bits
 * either way): the daily send-rate cap (RATE_LIMIT_SUBSCRIBER_LOGIN_ACCOUNT)
 * turns from a request throttle into a genuine concurrent-credential cap
 * because createSubscriberLoginToken() below now burns any outstanding
 * unused purpose='login' token for the same email before issuing a new one
 * -- at most ONE live login-purpose token per address at any moment,
 * regardless of TTL, rather than up to (cap x TTL) of them accumulating
 * from repeated re-sends. */
export const SUBSCRIBER_LOGIN_TOKEN_TTL_MINUTES = 24 * 60;

/**
 * Roadmap #12 (2026-08-07). Same "carry INTENT on the token row" pattern
 * migrations 0013/0022 established for firm_login_tokens (see those
 * migrations' own docstrings) -- mirrored here for the subscriber-side
 * self-service email change. 'login' is the safe default: any caller that
 * forgets the argument, or any pre-migration row, degrades to the
 * ordinary sign-in, never the privileged branch.
 */
export type SubscriberLoginTokenPurpose = "login" | "email_change";

export function normalizeSubscriberLoginTokenPurpose(raw: unknown): SubscriberLoginTokenPurpose {
  if (raw === "email_change") return raw;
  return "login";
}

/** Shorter than the firm's 30 days. A firm dashboard is a work tool; this
 * is a check-in-occasionally view, so a shorter window costs the user
 * little and reduces what a stolen cookie is worth. */
export const SUBSCRIBER_SESSION_TTL_DAYS = 14;

/**
 * Identity for an individual is their EMAIL, normalised with
 * `normalizeEmail()` (trim + lowercase) -- NOT `cooldownKey()`.
 *
 * That distinction is load-bearing: cooldownKey folds Gmail dots and
 * +tags together, which is right for abuse throttling and WRONG for
 * identity. Using it here would let first.last@gmail.com sign in and see
 * firstlast@gmail.com's licences, which may belong to a different person.
 */
export async function createSubscriberLoginToken(
  db: D1Database,
  email: string,
  purpose: SubscriberLoginTokenPurpose = "login",
  /** Roadmap #12: required for -- and only meaningful for -- purpose
   * "email_change". The specific new address that was proven reachable by
   * emailing THIS token to it, applied at redemption and never at the
   * redeeming request's discretion -- same "intent lives on the token"
   * rule migration 0022 already established for firm_login_tokens. */
  pendingNewEmail: string | null = null
): Promise<{ rawToken: string; id: string }> {
  const rawToken = newToken();
  // AuditLab DROP-5 (LOW, 2026-08-21): `id` used to be inlined straight into
  // the INSERT's bind list and never returned, so a caller that needed a
  // non-secret handle to log (e.g. a failed-send line) had nothing but the
  // raw email or the live bearer token itself to reach for. Captured here so
  // issueAndSendSubscriberLoginLink() can log this instead of the address --
  // an operator can still resolve it back to the email with one lookup,
  // symmetric with the firm-side send log using firmId.
  const id = newToken();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SUBSCRIBER_LOGIN_TOKEN_TTL_MINUTES * 60_000).toISOString();
  // SecurityLab PASS condition #2 (2026-09-25, pre-registered ahead of the
  // 15min->24h TTL change): with a 24-hour window, a caller who requests
  // several links (a slow first email, an impatient re-click, a genuine
  // re-send request) would otherwise accumulate that many live bearer
  // credentials at once -- up to (5/hour cap x 24h) = 120 concurrent tokens
  // for one mailbox, not the 15-minute-era ~5. Burning every outstanding
  // unused purpose='login' token for this email BEFORE issuing a new one
  // caps concurrent live login-purpose credentials at exactly 1 regardless
  // of TTL or send count, same "invalidate the old ones on issue" posture
  // invalidateOutstandingSubscriberEmailChangeTokens() already uses for the
  // email_change purpose. Scoped to purpose='login' only -- an email_change
  // token in flight must survive a login link being requested (and vice
  // versa), so this must never touch the other purpose's rows.
  const normalizedPurpose = normalizeSubscriberLoginTokenPurpose(purpose);
  const insertStmt = db
    .prepare(
      `INSERT INTO subscriber_login_tokens (id, email_normalized, token_hash, created_at, expires_at, used_at, purpose, pending_new_email)
       VALUES (?1,?2,?3,?4,?5,NULL,?6,?7)`
    )
    .bind(
      id,
      normalizeEmail(email),
      await hashToken(rawToken),
      now.toISOString(),
      expiresAt,
      normalizedPurpose,
      normalizedPurpose === "email_change" ? pendingNewEmail : null
    );
  // SecurityLab LOW (2026-09-25, caught in its own review of the change
  // right below): the burn and the insert used to be two separate awaited
  // statements with no transaction, so two near-simultaneous issuances
  // could interleave (burn, burn, insert, insert) and leave 2 live tokens
  // instead of the intended 1 -- same "conditional UPDATE instead of
  // check-then-act" hazard this file's own verifyAndConsumeSubscriberLoginToken()
  // (a few lines below) already guards against on this exact table.
  // db.batch() runs as one transaction, closing that window.
  if (normalizedPurpose === "login") {
    await db.batch([
      db
        .prepare(`UPDATE subscriber_login_tokens SET used_at = ?1 WHERE email_normalized = ?2 AND purpose = 'login' AND used_at IS NULL`)
        .bind(now.toISOString(), normalizeEmail(email)),
      insertStmt,
    ]);
  } else {
    await insertStmt.run();
  }
  return { rawToken, id };
}

/**
 * Validates and CONSUMES a sign-in link. Unknown, expired and
 * already-used are indistinguishable to the caller -- the same no-oracle
 * posture as verifyAndConsumeLoginToken().
 *
 * Redemption is a CONDITIONAL update (`used_at IS NULL`) rather than
 * check-then-act, so two concurrent clicks on the same emailed link cannot
 * both succeed. Exactly one gets changes=1.
 */
export async function verifyAndConsumeSubscriberLoginToken(
  db: D1Database,
  rawToken: string
): Promise<{ emailNormalized: string; purpose: SubscriberLoginTokenPurpose; pendingNewEmail: string | null } | null> {
  const tokenHash = await hashToken(rawToken);
  const row = await db
    .prepare(`SELECT * FROM subscriber_login_tokens WHERE token_hash = ?1`)
    .bind(tokenHash)
    .first<{
      id: string;
      email_normalized: string;
      expires_at: string;
      used_at: string | null;
      purpose: string | null;
      pending_new_email: string | null;
    }>();
  if (!row) return null;
  if (row.used_at) return null;
  if (Date.parse(row.expires_at) <= Date.now()) return null;

  const result = await db
    .prepare(`UPDATE subscriber_login_tokens SET used_at = ?1 WHERE id = ?2 AND used_at IS NULL`)
    .bind(nowIso(), row.id)
    .run();
  if ((result.meta.changes ?? 0) === 0) return null;

  // Purpose (and, for email_change, the target address) are read from the
  // ROW -- never from anything the redeeming request supplied. Same rule
  // as verifyAndConsumeLoginToken()'s own comment.
  const purpose = normalizeSubscriberLoginTokenPurpose(row.purpose);
  return {
    emailNormalized: row.email_normalized,
    purpose,
    pendingNewEmail: purpose === "email_change" ? row.pending_new_email ?? null : null,
  };
}

/** Roadmap #12: invalidates every UNUSED email_change token for this
 * subscriber -- same reasoning as invalidateOutstandingEmailChangeTokensForMember()
 * for firm members: requesting a second email change must not leave a
 * stale link for the FIRST requested address still live. Scoped to
 * purpose = 'email_change' only, so an outstanding plain login link isn't
 * silently burned by requesting an email change. */
export async function invalidateOutstandingSubscriberEmailChangeTokens(db: D1Database, emailNormalized: string): Promise<number> {
  const result = await db
    .prepare(`UPDATE subscriber_login_tokens SET used_at = ?1 WHERE email_normalized = ?2 AND purpose = 'email_change' AND used_at IS NULL`)
    .bind(nowIso(), emailNormalized)
    .run();
  return result.meta.changes ?? 0;
}

/** Roadmap #12: does ANY subscribers row already use this email --
 * the conflict check a self-service email change needs, same "does an
 * account already exist for this address" role findFirmMemberByEmail()
 * plays for handleFirmChangeEmailRequest(). ASCII-only comparison, same
 * caveat as listSubscriberLicenses()'s own docstring: every write path
 * into subscribers.email is gated by isValidEmail() today, so LOWER()'s
 * ASCII-only behavior cannot diverge from normalizeEmail()'s full-Unicode
 * one -- if that validation is ever relaxed, this comparison needs to
 * change with it. */
export async function hasAnySubscriberRowForEmail(db: D1Database, email: string): Promise<boolean> {
  const row = await db
    .prepare(`SELECT 1 FROM subscribers WHERE LOWER(TRIM(email)) = LOWER(TRIM(?1)) LIMIT 1`)
    .bind(email)
    .first();
  return row !== null;
}

/** Roadmap #12: applies a self-service email change across EVERY
 * subscribers row belonging to this person (their free-tier row and every
 * firm-tracked row alike -- identity is the shared email, not a single
 * account row, per migration 0012's own docstring). Applies only if no
 * row already holds the new address, checked in the SAME statement
 * (AuditLab SUBSESS-3, 2026-10-26): a separate hasAnySubscriberRowForEmail()
 * read followed by this write was two D1 round trips, and
 * subscribers.email has no UNIQUE constraint to back it up. The subquery is
 * uncorrelated, so SQLite evaluates it once, before any row is rewritten --
 * a multi-row move does not block itself. Returns rows changed; 0 means the
 * address was taken (or the old one has no rows), and nothing moved. */
export async function setSubscriberEmail(db: D1Database, oldEmailNormalized: string, newEmail: string): Promise<number> {
  const result = await db
    .prepare(
      `UPDATE subscribers SET email = ?1 WHERE LOWER(TRIM(email)) = ?2
         AND NOT EXISTS (SELECT 1 FROM subscribers WHERE LOWER(TRIM(email)) = LOWER(TRIM(?1)))`
    )
    .bind(newEmail.trim(), oldEmailNormalized)
    .run();
  return result.meta.changes ?? 0;
}

/** Roadmap #12: the subscriber's own self-edited name, across every row
 * sharing their email -- same "identity is the email, not a row" reach as
 * setSubscriberEmail() above. Distinct from staff_label (the FIRM's own
 * organizational tag for a tracked row, e.g. "Jane D. -- Audit team"),
 * which this never touches -- first_name has always been the
 * subscriber-supplied, cosmetic-only field (migration 0001's own
 * comment), exactly the right one for self-edit. */
export async function setSubscriberFirstName(db: D1Database, emailNormalized: string, firstName: string | null): Promise<number> {
  const result = await db
    .prepare(`UPDATE subscribers SET first_name = ?1 WHERE LOWER(TRIM(email)) = ?2`)
    .bind(firstName, emailNormalized)
    .run();
  return result.meta.changes ?? 0;
}

export async function createSubscriberSession(
  db: D1Database,
  emailNormalized: string
): Promise<{ rawSessionToken: string; sessionId: string }> {
  const rawSessionToken = newToken();
  const sessionId = newToken();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SUBSCRIBER_SESSION_TTL_DAYS * 86_400_000).toISOString();
  await db
    .prepare(
      `INSERT INTO subscriber_sessions (id, email_normalized, session_token_hash, created_at, expires_at, last_seen_at)
       VALUES (?1,?2,?3,?4,?5,?6)`
    )
    .bind(sessionId, emailNormalized, await hashToken(rawSessionToken), now.toISOString(), expiresAt, now.toISOString())
    .run();
  return { rawSessionToken, sessionId };
}

/**
 * Revokes every OTHER session for this email (2026-07-31, from the security
 * review). Called on each successful sign-in, which makes requesting a fresh
 * link the universal "sign me out everywhere" -- the only recovery an
 * individual has, since this tier has no account screen and no session list.
 *
 * It matters because a magic link is a bearer credential that lands in an
 * inbox: opened on a hotel PC, or archived by a corporate mail system that
 * later replays it, it yields a 14-day session the real owner cannot see.
 * Without this, requesting a new link would leave that session untouched.
 *
 * Mirrors deleteOtherSessionsForFirm() above, keyed on the email instead of
 * a firm id.
 */
export async function deleteOtherSubscriberSessions(
  db: D1Database,
  emailNormalized: string,
  keepSessionId: string
): Promise<number> {
  const result = await db
    .prepare(`DELETE FROM subscriber_sessions WHERE email_normalized = ?1 AND id != ?2`)
    .bind(emailNormalized, keepSessionId)
    .run();
  return result.meta.changes ?? 0;
}

/**
 * Revokes EVERY session for this email, keeping none. SUBSESS-1: on an
 * applied email change A -> B, the sign-in that follows is keyed on B, so
 * deleteOtherSubscriberSessions(B, ...) never reaches A's rows. Those
 * would otherwise outlive the change for their full TTL, and once someone
 * else re-claims A they resolve to that person's rows. Deleting is the
 * fix; re-keying them onto B would hand the old sessions the new account.
 */
export async function deleteAllSubscriberSessionsForEmail(db: D1Database, emailNormalized: string): Promise<number> {
  const result = await db
    .prepare(`DELETE FROM subscriber_sessions WHERE email_normalized = ?1`)
    .bind(emailNormalized)
    .run();
  return result.meta.changes ?? 0;
}

export async function verifySubscriberSession(
  db: D1Database,
  rawSessionToken: string
): Promise<{ emailNormalized: string; sessionId: string; recentlyAuthenticated: boolean } | null> {
  const sessionTokenHash = await hashToken(rawSessionToken);
  const row = await db
    .prepare(`SELECT * FROM subscriber_sessions WHERE session_token_hash = ?1`)
    .bind(sessionTokenHash)
    .first<{ id: string; email_normalized: string; expires_at: string; created_at: string }>();
  if (!row) return null;
  if (Date.parse(row.expires_at) <= Date.now()) return null;
  await db.prepare(`UPDATE subscriber_sessions SET last_seen_at = ?1 WHERE id = ?2`).bind(nowIso(), row.id).run();
  return {
    emailNormalized: row.email_normalized,
    sessionId: row.id,
    // SEC-67: same fail-closed direction as verifySession() -- an unparseable
    // created_at is NaN, which fails the comparison and reads as NOT recent.
    recentlyAuthenticated: Date.now() - Date.parse(row.created_at) <= RECENT_AUTH_WINDOW_MINUTES * 60_000,
  };
}

export async function deleteSubscriberSession(db: D1Database, rawSessionToken: string): Promise<void> {
  await db
    .prepare(`DELETE FROM subscriber_sessions WHERE session_token_hash = ?1`)
    .bind(await hashToken(rawSessionToken))
    .run();
}

/**
 * Every licence belonging to this email.
 *
 * Scoped by `LOWER(TRIM(email))` bound directly in this statement -- the
 * same defence-in-depth rule the firm CRUD follows: the WHERE clause
 * enforces ownership, so a future route that forgets to check still cannot
 * cross between people.
 *
 * FIRM-MANAGED ROWS ARE INCLUDED, deliberately, and the caller must render
 * them read-only. A staffer added by their firm has a real licence being
 * tracked and already receives those reminder emails, so hiding it would
 * show them an incomplete and confusing picture of their own deadlines.
 * But they must not be able to edit or remove it: those rows belong to the
 * firm's roster, and letting an individual mutate one would silently break
 * the firm's coverage. `firm_id` is returned so the UI can enforce that
 * distinction, and the one action they DO retain is the unsubscribe already
 * present in every email, which is a legal requirement rather than ours to
 * withhold.
 *
 * Removed-by-admin rows are excluded, matching listFirmLicenses().
 *
 * DEPENDS ON EMAIL_RE BEING ASCII-ONLY (2026-07-31, security review).
 * SQLite's LOWER() is ASCII-only; JavaScript's toLowerCase() (inside
 * normalizeEmail) is full-Unicode, so the two are NOT the same function --
 * e.g. U+212A KELVIN SIGN lowercases to "k" in JS and not at all in SQLite,
 * and SQLite's TRIM strips only spaces where JS trim() strips all Unicode
 * whitespace. Today that divergence is unreachable because every write path
 * into `subscribers.email` is gated by isValidEmail(), whose EMAIL_RE
 * rejects non-ASCII and whitespace outright, so no stored address can
 * differ between the two. If that regex is ever relaxed to accept
 * internationalised addresses, THIS COMPARISON BECOMES A SECURITY BUG in
 * both directions: over-matching (one person's normalised form colliding
 * with another's stored row) and under-matching (an owner locked out of
 * their own rows). Change the regex and this query together, or store a
 * single normalised column and compare that.
 */
export async function listSubscriberLicenses(
  db: D1Database,
  emailNormalized: string
): Promise<SubscriberRow[]> {
  const { results } = await db
    .prepare(
      `SELECT * FROM subscribers
        WHERE LOWER(TRIM(email)) = ?1
          AND NOT (status = ?2 AND stop_reason = ?3)
        ORDER BY state_slug ASC`
    )
    .bind(emailNormalized, STATUS_STOPPED, STOP_REASON_REMOVED_BY_ADMIN)
    .all<SubscriberRow>();
  return results ?? [];
}

// ---------------------------------------------------------------------------
// Feature requests: post-signup questionnaire (private, per-firm) + what's
// left of the public /roadmap/ voting page (Task #19, 2026-08-06, migration
// 0029) after Devin retired it 2026-10-16 (near-zero engagement). Voting and
// the signup ENTRY POINT are gone (no live route creates a new row here
// anymore) -- what remains is the confirm/unsubscribe half, kept live so an
// existing confirmed/pending signup from before the retirement still works,
// plus the ops-only "mark an idea shipped and notify" path a fleet operator
// can still drive by hand. See that migration's own docstring for the full
// original design reasoning.
// ---------------------------------------------------------------------------

export type FeatureIdeaStatus = "open" | "in_progress" | "shipped";
const FEATURE_IDEA_STATUSES: ReadonlySet<string> = new Set(["open", "in_progress", "shipped"]);

/**
 * Queues (or re-queues) a "notify me when this ships" signup -- NOT yet
 * confirmed. UNIQUE(idea_id, email) means a repeat request for the same
 * pair just rotates the token/timestamp rather than creating a duplicate
 * row, so a lost confirmation email can always be re-requested. Returns
 * null if this email/domain is already confirmed for this idea (nothing
 * to re-send, avoids burning a send on a no-op).
 *
 * Ops-only, no HTTP route since the public signup entry point (the old
 * POST /roadmap/notify-signup) was retired 2026-10-16 alongside the voting
 * page -- kept for a fleet operator to drive by hand (same posture as
 * setFeatureIdeaStatus below) and as the real seed path this file's own
 * tests use for the confirm/unsubscribe flows that are still live.
 */
export async function createFeatureIdeaNotifySignup(
  db: D1Database,
  ideaId: string,
  email: string
): Promise<{ rawToken: string } | null> {
  const normalized = normalizeEmail(email);
  const existing = await db
    .prepare(`SELECT confirmed_at FROM feature_idea_notify_signups WHERE idea_id = ?1 AND email = ?2`)
    .bind(ideaId, normalized)
    .first<{ confirmed_at: string | null }>();
  if (existing && existing.confirmed_at) return null;

  const rawToken = newToken();
  const tokenHash = await hashToken(rawToken);
  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO feature_idea_notify_signups (id, idea_id, email, confirm_token, confirmed_at, notified_at, created_at)
       VALUES (?1,?2,?3,?4,NULL,NULL,?5)
       ON CONFLICT(idea_id, email) DO UPDATE SET confirm_token = excluded.confirm_token, created_at = excluded.created_at`
    )
    .bind(newToken(), ideaId, normalized, tokenHash, now)
    .run();
  return { rawToken };
}

/**
 * Same no-oracle posture as verifyAndConsumeSubscriberLoginToken() --
 * unknown, already-confirmed, and never-issued are indistinguishable to
 * the caller. confirm_token is cleared on success (not the row itself),
 * so notify-on-ship still has a live email address to send to later.
 */
export async function confirmFeatureIdeaNotifySignup(db: D1Database, rawToken: string): Promise<boolean> {
  const tokenHash = await hashToken(rawToken);
  const row = await db
    .prepare(`SELECT id FROM feature_idea_notify_signups WHERE confirm_token = ?1 AND confirmed_at IS NULL`)
    .bind(tokenHash)
    .first<{ id: string }>();
  if (!row) return false;
  const result = await db
    .prepare(`UPDATE feature_idea_notify_signups SET confirmed_at = ?1, confirm_token = NULL WHERE id = ?2 AND confirmed_at IS NULL`)
    .bind(nowIso(), row.id)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

export async function submitFeatureQuestionnaire(
  db: D1Database,
  firmId: string,
  selectedFeatures: string[],
  otherText: string | null
): Promise<void> {
  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO feature_questionnaire_responses (id, firm_id, selected_features, other_text, created_at)
       VALUES (?1,?2,?3,?4,?5)`
    )
    .bind(newToken(), firmId, JSON.stringify(selectedFeatures), otherText, now)
    .run();
  await db.prepare(`UPDATE firms SET feature_questionnaire_dismissed_at = ?1 WHERE id = ?2`).bind(now, firmId).run();
}

/**
 * Ops-only, no HTTP route (2026-08-06, Devin: "update it when starting a
 * new task") -- same "human judgment call, driven by whoever's operating
 * the fleet" reasoning as listConfirmedUnnotifiedSignupsForIdea() just
 * below. Call this the moment real work on an idea actually starts
 * (in_progress) and again the moment it ships -- not automatic, and not
 * gated on anything voting-related.
 */
export async function setFeatureIdeaStatus(db: D1Database, ideaId: string, status: FeatureIdeaStatus): Promise<boolean> {
  if (!FEATURE_IDEA_STATUSES.has(status)) return false;
  const result = await db.prepare(`UPDATE feature_ideas SET status = ?1 WHERE id = ?2`).bind(status, ideaId).run();
  return (result.meta.changes ?? 0) > 0;
}

export async function dismissFeatureQuestionnaire(db: D1Database, firmId: string): Promise<void> {
  await db
    .prepare(`UPDATE firms SET feature_questionnaire_dismissed_at = ?1 WHERE id = ?2 AND feature_questionnaire_dismissed_at IS NULL`)
    .bind(nowIso(), firmId)
    .run();
}

/** Roadmap #28 (migration 0030). Same idempotent-dismiss shape as
 * dismissFeatureQuestionnaire() just above. */
export async function dismissOnboardingChecklist(db: D1Database, firmId: string): Promise<void> {
  await db
    .prepare(`UPDATE firms SET onboarding_checklist_dismissed_at = ?1 WHERE id = ?2 AND onboarding_checklist_dismissed_at IS NULL`)
    .bind(nowIso(), firmId)
    .run();
}

/** Roadmap #30 (migration 0031). Same idempotent-dismiss shape as
 * dismissOnboardingChecklist() just above. Called on "Skip tour" AND on
 * finishing the last step -- both mean "don't auto-show this again",
 * matching how the onboarding checklist's own single dismiss action works. */
export async function dismissProductTour(db: D1Database, firmId: string): Promise<void> {
  await db
    .prepare(`UPDATE firms SET product_tour_dismissed_at = ?1 WHERE id = ?2 AND product_tour_dismissed_at IS NULL`)
    .bind(nowIso(), firmId)
    .run();
}

/** Roadmap #6 (migration 0033). `dueDate` is `null` to clear (stop tracking)
 * or an ISO YYYY-MM-DD string -- validated by the CALLER (index.ts's own
 * strict-ISO-date parser, same one every per-staff deadline field already
 * uses) before this is ever called; this function trusts its input the same
 * way every other single-column setter in this file does. */
export async function setPeerReviewDueDate(db: D1Database, firmId: string, dueDate: string | null): Promise<void> {
  await db.prepare(`UPDATE firms SET peer_review_due_date = ?1 WHERE id = ?2`).bind(dueDate, firmId).run();
}

/** Roadmap #19 (migration 0038). `email` is `null` to clear or an address
 * validated by the CALLER (index.ts's own isValidEmail()) before this is
 * ever called -- same trust-the-caller posture as setPeerReviewDueDate()
 * above. */
export async function setReplyToEmail(db: D1Database, firmId: string, email: string | null): Promise<void> {
  await db.prepare(`UPDATE firms SET reply_to_email = ?1 WHERE id = ?2`).bind(email, firmId).run();
}

/** Roadmap #23 (migration 0039). `thresholdsJson` is `null` to clear (use
 * every default threshold) or an already-validated JSON array string --
 * validated by the CALLER (index.ts's own parseReminderThresholds()) before
 * this is ever called, same trust-the-caller posture as the setters above. */
export async function setReminderThresholds(db: D1Database, firmId: string, thresholdsJson: string | null): Promise<void> {
  await db.prepare(`UPDATE firms SET reminder_thresholds = ?1 WHERE id = ?2`).bind(thresholdsJson, firmId).run();
}

/** Roadmap #12 (migration 0046): the subscriber-level override of
 * setReminderThresholds() above -- same "validated by the caller before
 * this is ever called" trust posture. Applies across EVERY row sharing
 * this email, same "identity is the email, not a row" reach as
 * setSubscriberEmail()/setSubscriberFirstName(). */
export async function setSubscriberReminderThresholds(db: D1Database, emailNormalized: string, thresholdsJson: string | null): Promise<number> {
  const result = await db
    .prepare(`UPDATE subscribers SET reminder_thresholds = ?1 WHERE LOWER(TRIM(email)) = ?2`)
    .bind(thresholdsJson, emailNormalized)
    .run();
  return result.meta.changes ?? 0;
}

export const NOTIFICATION_MODE_IMMEDIATE = "immediate";
export const NOTIFICATION_MODE_DIGEST = "digest";

/** Roadmap #24 (migration 0051): "immediate" (today's only behavior, sent
 * per-threshold as each becomes due) or "digest" (batched into one weekly
 * email by scheduler.ts's runDigestPass()). Same cross-row-write reach as
 * setSubscriberReminderThresholds() above -- this is a per-PERSON delivery
 * preference, not a per-deadline one. */
export async function setSubscriberNotificationMode(db: D1Database, emailNormalized: string, mode: string): Promise<number> {
  const result = await db
    .prepare(`UPDATE subscribers SET notification_mode = ?1 WHERE LOWER(TRIM(email)) = ?2`)
    .bind(mode, emailNormalized)
    .run();
  return result.meta.changes ?? 0;
}

/** Migration 0074 (2026-09-01): federal PTIN reminder opt-in. Same cross-
 * row-write-by-email reach as setSubscriberNotificationMode() above --
 * PTIN is a per-PERSON fact, independent of which state license(s) this
 * email tracks. Returns the number of rows touched so the caller can 404
 * if this email has no subscriber rows at all (same "changes === 0 means
 * nothing to act on" convention as every other cross-row-write here). */
export async function setSubscriberPtinTracking(db: D1Database, emailNormalized: string, enabled: boolean): Promise<number> {
  const result = await db
    .prepare(`UPDATE subscribers SET ptin_tracking_enabled = ?1 WHERE LOWER(TRIM(email)) = ?2`)
    .bind(enabled ? 1 : 0, emailNormalized)
    .run();
  return result.meta.changes ?? 0;
}

/** AuditLab UNSUB-3 (MEDIUM, 2026-08-12): the one-click List-Unsubscribe
 * target for the weekly digest. Deliberately does NOT stop() the
 * subscriber -- "stop receiving this recurring digest" is not "stop
 * tracking my licenses entirely," and the digest's own footer already
 * offers real per-item stop links for that stronger action. Switches the
 * whole email back to immediate/per-item delivery (setSubscriberNotificationMode's
 * existing cross-row-by-email reach), which is exactly what turns off the
 * digest cadence -- same action the session-gated /my/ "manage
 * notifications" toggle performs, just reachable without signing in, the
 * way RFC 8058 one-click requires. Any of that email's own
 * unsubscribe_token values works as the lookup key -- they all resolve to
 * the same email, and this never consumes or invalidates the token (unlike
 * stop(), which is meant to be a one-way action). */
export async function digestUnsubscribeByToken(
  db: D1Database,
  token: string
): Promise<{ email: string; alreadyImmediate: boolean } | null> {
  const row = await db
    .prepare("SELECT email, notification_mode FROM subscribers WHERE unsubscribe_token = ?1")
    .bind(token)
    .first<{ email: string; notification_mode: string }>();
  if (!row) return null;
  if (row.notification_mode === NOTIFICATION_MODE_IMMEDIATE) {
    return { email: row.email, alreadyImmediate: true };
  }
  await setSubscriberNotificationMode(db, row.email, NOTIFICATION_MODE_IMMEDIATE);
  return { email: row.email, alreadyImmediate: false };
}

/** AuditLab STALE-3 (MEDIUM, 2026-08-09/2026-08-13): checkDataFreshness()'s
 * pause was signalled only by a console.log -- this is the atomic claim
 * that lets a real operator alert fire exactly once per UTC day no matter
 * how many of the ~7 independent cron passes hit the same StaleDataError in
 * the same tick, or how many ticks the pause spans. Same INSERT-and-report-
 * whether-it-landed shape as sender.ts's checkAndCountSend() family --
 * migration 0064's `day TEXT PRIMARY KEY` does the deduplication, this
 * function just reports whether ITS caller was the one that inserted the
 * row. Returns true = "you own today's alert, send it." false = "already
 * sent today, don't." */
export async function claimStaleDataAlertForToday(db: D1Database, dayUtc: string): Promise<boolean> {
  const result = await db
    .prepare(`INSERT INTO stale_data_alert_log (day, sent_at) VALUES (?1, ?2) ON CONFLICT(day) DO NOTHING`)
    .bind(dayUtc, nowIso())
    .run();
  return (result.meta.changes ?? 0) > 0;
}

/** AuditLab DROP-3 (LOW, 2026-08-21): the claim above used to be permanent
 * even when the alert it was claimed for never actually sent (cap refusal,
 * a `false` return, a throw) -- same "burn the day, lose the alert"
 * shape as DROP-2, just for the operator's own stale-data notice instead
 * of a customer login link. Called on every failure branch in
 * notifyOperatorOfStaleData() so a later pass (same day or the next) gets
 * a real retry, same claim->send->unclaim-on-failure pattern
 * runDripCoursePass() already uses. */
export async function unclaimStaleDataAlertForToday(db: D1Database, dayUtc: string): Promise<void> {
  await db.prepare(`DELETE FROM stale_data_alert_log WHERE day = ?1`).bind(dayUtc).run();
}

/** AuditLab STALE-10 (LOW, 2026-08-21, orchestrator-approved), migration
 * 0069. Same INSERT-and-report-whether-it-landed shape as
 * claimStaleDataAlertForToday() above, month-keyed instead of day-keyed --
 * a 30-day pre-expiry warning window only needs a periodic reminder, not a
 * daily one, so this limits the mobility-data staleness alert to at most
 * one email per UTC calendar month regardless of how many cron ticks find
 * a row still inside its warning window. Returns true = "you own this
 * month's alert, send it." false = "already sent this month, don't." */
export async function claimMobilityStalenessAlertForMonth(db: D1Database, monthUtc: string): Promise<boolean> {
  const result = await db
    .prepare(`INSERT INTO mobility_staleness_alert_log (month, sent_at) VALUES (?1, ?2) ON CONFLICT(month) DO NOTHING`)
    .bind(monthUtc, nowIso())
    .run();
  return (result.meta.changes ?? 0) > 0;
}

/** Same DROP-3-shaped "claim burned even when the alert never actually
 * sent" fix as unclaimStaleDataAlertForToday() above, for this month-keyed
 * claim instead of a day-keyed one -- called on every failure branch so a
 * later tick this same month gets a real retry. */
export async function unclaimMobilityStalenessAlertForMonth(db: D1Database, monthUtc: string): Promise<void> {
  await db.prepare(`DELETE FROM mobility_staleness_alert_log WHERE month = ?1`).bind(monthUtc).run();
}

/** AuditLab BILL-17 (MEDIUM, 2026-09-09), migration 0076; rekeyed for
 * BILL-24 (SecurityLab, LOW, confirmed by AuditLab, 2026-10-03), migration
 * 0088. Same INSERT-and-report-whether-it-landed shape as
 * claimMobilityStalenessAlertForMonth() above, but keyed on (month,
 * mismatchSignature) rather than month alone -- the pure month key meant
 * the FIRST mismatch of a month claimed the whole month, so a different,
 * later mismatch sent nothing (AuditLab's ablation: mismatch A alerts,
 * mismatch B the same month sends 0, B alone with the month cleared sends
 * fine). mismatchSignature is a stable hash of the CURRENT mismatch set's
 * content (buildStripePriceParityMismatchSignature() in scheduler.ts) --
 * an unchanged, persistently-failing set still claims the same row and
 * sends at most once per month (the original "slow-moving signal, not a
 * daily nag" intent, preserved); a changed set gets its own row and its
 * own alert. Returns true = "you own this (month, signature) alert, send
 * it." false = "already sent this exact mismatch set this month, don't." */
export async function claimStripePriceParityAlertForMonth(db: D1Database, monthUtc: string, mismatchSignature: string): Promise<boolean> {
  const result = await db
    .prepare(`INSERT INTO stripe_price_parity_alert_log (month, mismatch_signature, sent_at) VALUES (?1, ?2, ?3) ON CONFLICT(month, mismatch_signature) DO NOTHING`)
    .bind(monthUtc, mismatchSignature, nowIso())
    .run();
  return (result.meta.changes ?? 0) > 0;
}

/** Same DROP-3-shaped "claim burned even when the alert never actually
 * sent" fix as unclaimMobilityStalenessAlertForMonth() above -- called on
 * every failure branch so a later tick this same month gets a real retry
 * instead of losing the alert until next month. BILL-24: now scoped to
 * the specific (month, mismatchSignature) row claimed above, not the
 * whole month -- clearing the whole month on a send failure would also
 * forget any OTHER mismatch signature's own already-sent row this month. */
export async function unclaimStripePriceParityAlertForMonth(db: D1Database, monthUtc: string, mismatchSignature: string): Promise<void> {
  await db.prepare(`DELETE FROM stripe_price_parity_alert_log WHERE month = ?1 AND mismatch_signature = ?2`).bind(monthUtc, mismatchSignature).run();
}

/** FRESH-3 (AuditLab, 2026-09-12), migration 0078. Same INSERT-and-report-
 * whether-it-landed shape as claimStaleDataAlertForToday() above -- DAY-
 * keyed, not month-keyed like claimMobilityStalenessAlertForMonth(), since
 * the cpe_hours/reinstatement/renewal_fees pre-expiry warning window is
 * only 7 days against a 30-day TTL (a much tighter ratio than mobility's
 * 30-day window on a 180-day TTL), so it needs a daily reminder while risk
 * is unresolved, not a monthly one. Returns true = "you own today's alert,
 * send it." false = "already sent today, don't." */
export async function claimGatedDatasetStalenessAlertForDay(db: D1Database, dayUtc: string): Promise<boolean> {
  const result = await db
    .prepare(`INSERT INTO gated_dataset_staleness_alert_log (day, sent_at) VALUES (?1, ?2) ON CONFLICT(day) DO NOTHING`)
    .bind(dayUtc, nowIso())
    .run();
  return (result.meta.changes ?? 0) > 0;
}

/** Same DROP-3-shaped "claim burned even when the alert never actually
 * sent" fix as unclaimStaleDataAlertForToday() above, for this dataset's
 * claim -- called on every failure branch so a later tick the same day
 * gets a real retry. */
export async function unclaimGatedDatasetStalenessAlertForDay(db: D1Database, dayUtc: string): Promise<void> {
  await db.prepare(`DELETE FROM gated_dataset_staleness_alert_log WHERE day = ?1`).bind(dayUtc).run();
}

/** AuditLab SILENT-1 (HIGH, 2026-08-19), migration 0067: called from
 * runReminderPass() every time a confirmed subscriber's deadline fails to
 * compute -- the exact "believes they're covered, told nothing" gap.
 * Upserts one row per subscriber (not one row per occurrence -- this is a
 * durable CURRENT-STATE table, not an unbounded event log): a subscriber
 * dropped for the first time gets first_detected_at = last_seen_at = now;
 * one still dropped on a later run gets last_seen_at advanced and
 * resolved_at re-cleared (covers the resolved-then-broke-again case, not
 * just monotonic "still broken"). See resolveSilentDrop() below for the
 * other half. */
export async function logSilentDrop(
  db: D1Database,
  subscriberId: string,
  email: string,
  stateSlug: string,
  reason: string
): Promise<void> {
  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO silent_drop_log (subscriber_id, email, state_slug, reason, first_detected_at, last_seen_at, resolved_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?5, NULL)
       ON CONFLICT(subscriber_id) DO UPDATE SET
         email = excluded.email,
         state_slug = excluded.state_slug,
         reason = excluded.reason,
         last_seen_at = excluded.last_seen_at,
         resolved_at = NULL`
    )
    .bind(subscriberId, email, stateSlug, reason, now)
    .run();
}

/** Closes a silent_drop_log row the first run a previously-affected
 * subscriber's deadline computes cleanly again. Conditional UPDATE
 * (resolved_at IS NULL) so calling this for every successfully-computed
 * subscriber on every run -- the common case, never affected -- is a cheap
 * no-op rather than a needless write; only a subscriber with a real open
 * row is actually touched. resolved_at is left in place on subsequent
 * clean runs (not re-written), so it answers "when did this get fixed",
 * not just "was it ever fixed".
 *
 * SILENT-3 (AuditLab, 2026-08-22): the table is keyed on subscriber_id
 * ALONE, and the original unconditional version resolved ANY open row for
 * that subscriber regardless of which pass wrote it or why -- so
 * runReminderPass's own resolve (called for every subscriber whose
 * deadline just computed cleanly, unrelated to SMS) closed a row
 * runSmsAlertPass had written moments earlier for a completely different,
 * still-true reason (e.g. "sms_unavailable_timezone" for a Guam
 * subscriber), making that signal flap open/closed instead of persisting.
 * `ownedReasons` scopes the resolve to only the reasons the CALLING pass
 * itself ever writes, so a sibling pass's still-open row survives. */
export async function resolveSilentDrop(db: D1Database, subscriberId: string, ownedReasons: readonly string[]): Promise<void> {
  if (ownedReasons.length === 0) return;
  const placeholders = ownedReasons.map((_, i) => `?${i + 3}`).join(", ");
  await db
    .prepare(`UPDATE silent_drop_log SET resolved_at = ?1 WHERE subscriber_id = ?2 AND resolved_at IS NULL AND reason IN (${placeholders})`)
    .bind(nowIso(), subscriberId, ...ownedReasons)
    .run();
}

/** Roadmap #24: distinct confirmed digest-mode emails, PERIOD -- the
 * digest_next_send_at window is deliberately NOT filtered here (AuditLab
 * DIGEST-1, 2026-08-09). The window only decides whether a NON-urgent item
 * waits for the next digest; it must never gate an item at the most urgent
 * escalation tier out of being examined at all, or that tier's own deadline
 * can pass while the item sits unclaimed waiting for a window that reopens
 * too late. Because the actual deadline is computed in JS from per-state
 * rules (computeSubscriberDeadline()), not a raw SQL-comparable column,
 * that open-vs-urgent decision is made per-row inside runDigestPass()
 * itself, which already has each row's resolved threshold in hand -- this
 * query's only remaining job is the same confirmed/digest-mode membership
 * check listSubscriberLicenses() re-verifies row-by-row right after,
 * mirroring allConfirmedActive()'s own posture for the immediate pass. */
export async function listDigestEligibleEmails(db: D1Database, limit: number): Promise<string[]> {
  const { results } = await db
    .prepare(
      `SELECT DISTINCT LOWER(TRIM(email)) AS email_normalized
         FROM subscribers
        WHERE status = ?1
          AND notification_mode = ?2
        LIMIT ?3`
    )
    .bind(STATUS_CONFIRMED, NOTIFICATION_MODE_DIGEST, limit)
    .all<{ email_normalized: string }>();
  return (results ?? []).map((r) => r.email_normalized);
}

/** Roadmap #24: advances the rolling window -- called ONLY after an actual
 * digest send, never speculatively, so a quiet week (nothing due) leaves
 * digest_next_send_at untouched and the next pass just checks again. Same
 * cross-row-write reach as setSubscriberNotificationMode() above -- every
 * row sharing this email advances together, since the digest bundles all
 * of them into one email. */
export async function advanceDigestWindow(db: D1Database, emailNormalized: string, nextSendAtIso: string): Promise<void> {
  await db
    .prepare(`UPDATE subscribers SET digest_next_send_at = ?1 WHERE LOWER(TRIM(email)) = ?2`)
    .bind(nextSendAtIso, emailNormalized)
    .run();
}

// Roadmap #144 (2026-08-07): 1-question NPS/CSAT micro-survey. Fired after a
// "Mark renewed" action (a genuine positive moment) or quarterly otherwise --
// never more than once per NPS_PROMPT_COOLDOWN_DAYS regardless of whether the
// firm answered or dismissed the previous prompt.
export const NPS_PROMPT_COOLDOWN_DAYS = 90;

export function shouldPromptNps(firm: Pick<FirmRow, "nps_last_prompted_at">, now: Date = new Date()): boolean {
  if (!firm.nps_last_prompted_at) return true;
  const elapsedMs = now.getTime() - Date.parse(firm.nps_last_prompted_at);
  return elapsedMs >= NPS_PROMPT_COOLDOWN_DAYS * 86_400_000;
}

/** Marks the prompt as shown (resets the cooldown) without recording a
 * score -- the firm dismissed it without answering. */
export async function recordNpsPromptDismissed(db: D1Database, firmId: string): Promise<void> {
  await db.prepare(`UPDATE firms SET nps_last_prompted_at = ?1 WHERE id = ?2`).bind(nowIso(), firmId).run();
}

/** Records a real response AND resets the cooldown -- an answered prompt
 * should never immediately re-prompt any more than a dismissed one should. */
export async function recordNpsResponse(db: D1Database, firmId: string, score: number): Promise<void> {
  const now = nowIso();
  await db
    .prepare(`INSERT INTO firm_nps_responses (id, firm_id, score, submitted_at) VALUES (?1,?2,?3,?4)`)
    .bind(newToken(), firmId, score, now)
    .run();
  await db.prepare(`UPDATE firms SET nps_last_prompted_at = ?1 WHERE id = ?2`).bind(now, firmId).run();
}

/** Roadmap #312 (2026-08-07): 1-click post-renewal review/testimonial
 * capture, chained off a promoter-tier NPS score rather than its own
 * cadence -- see migration 0043's own docstring. Never auto-published --
 * this is a private submission a human reviews before any public use. */
export async function recordTestimonial(db: D1Database, firmId: string, quoteText: string, canPublish: boolean): Promise<void> {
  await db
    .prepare(`INSERT INTO firm_testimonials (id, firm_id, quote_text, can_publish, submitted_at) VALUES (?1,?2,?3,?4,?5)`)
    .bind(newToken(), firmId, quoteText, canPublish ? 1 : 0, nowIso())
    .run();
}

/** Roadmap #19: one query for scheduler.ts's own per-subscriber loop to
 * build a { firm_id -> {name, reply_to_email} } lookup from, rather than a
 * per-subscriber firm fetch (N+1) inside a pass that can process a real
 * cohort of subscribers across every firm. Unfiltered -- this product's
 * `firms` table is small by design (unlike `subscribers`, which this
 * codebase is deliberately careful about NOT loading unbounded elsewhere),
 * so one full read is simpler and cheaper than a dynamic IN-clause. */
export interface FirmBasicInfo {
  id: string;
  name: string;
  reply_to_email: string | null;
  // Roadmap #23: JSON array string or null -- scheduler.ts parses this
  // itself (same "raw column value, caller decides" posture as every other
  // field here).
  reminder_thresholds: string | null;
  // AuditLab DEMO-5 (MEDIUM, 2026-08-07): the reminder cron sends via this
  // lookup and had no way to know a subscriber's firm was demo_locked --
  // same "gate the send, not the mutation" line DEMO-3/DEMO-4 already
  // drew, applied to the one send site those two missed (this file's
  // scope was index.ts's handle* functions; the cron lives in
  // scheduler.ts). 0/1 as returned by D1, coerced by the caller.
  demo_locked: number;
  // migration 0079 (Orchestrator ruling, 2026-09-23, unblock AuditLab's
  // cross-tenant IDOR test): a firm minted as synthetic operator test data
  // -- excluded from every real send path exactly like demo_locked, but
  // deliberately a SEPARATE column (never reuse demo_locked for this: that
  // flag is wired into the public /firm/demo-login route's non-deterministic
  // `LIMIT 1` lookup and the reserved demo-roster reseed logic, both of
  // which assume exactly one demo_locked=1 row exists in production --
  // see getDemoFirm()'s own comment). 0/1 as returned by D1, same coercion
  // posture as demo_locked above.
  is_test_tenant: number;
  // Roadmap #151 Phase 3 (2026-08-10): runSmsAlertPass() reads these three
  // (hasValueLineAccess() needs status too, not just plan_tier/created_at)
  // to gate the SEND, not just the earlier connect step -- closes the gap
  // where downgrading after connecting never clears anything on its own.
  // Free to add: same query, three more columns.
  plan_tier: string;
  created_at: string;
  status: string;
  // Roadmap #151 Phase 5 (2026-08-10): runAdminDigestAlertPass() reads
  // these two -- the recipient address, and the firm's own opt-out
  // (migration 0061, on by default for an eligible firm). Free to add:
  // same query, two more columns.
  admin_email: string;
  admin_digest_enabled: number;
  // AuditLab UNSUB-2 (2026-08-10, migration 0062): runAdminDigestAlertPass()
  // needs this to build a real List-Unsubscribe target -- same "free to
  // add" reasoning as the two fields above.
  admin_unsubscribe_token: string;
  // PR6 (migration 0085, 2026-10-02): hasValueLineAccess() (which
  // runSmsAlertPass()/runAdminDigestAlertPass() gate the send with) now
  // requires this field.
  trial_ends_at: string | null;
}

export async function listAllFirmsBasicInfo(db: D1Database): Promise<FirmBasicInfo[]> {
  const { results } = await db
    .prepare(
      `SELECT id, name, reply_to_email, reminder_thresholds, demo_locked, is_test_tenant, plan_tier, created_at, status, admin_email, admin_digest_enabled, admin_unsubscribe_token, trial_ends_at
         FROM firms`
    )
    .all<FirmBasicInfo>();
  return results;
}

// ---------------------------------------------------------------------------
// Slack integration (2026-08-08, roadmap #20). "Add to Slack" (incoming-
// webhook scope) lets a firm admin connect a channel; scheduler.ts's
// runSlackAlertPass() posts one daily digest per firm of newly-due reminder
// thresholds. Firm-centric (not subscriber-centric like
// listAllFirmsBasicInfo() above) -- same shape as
// findFirmsEligibleForRuleChangeAlert(), since only a small subset of firms
// will ever have Slack connected, so filtering at the query is cheaper than
// fetching every firm and checking a null column in JS.
// ---------------------------------------------------------------------------

export interface FirmSlackConnectedInfo {
  id: string;
  name: string;
  // AuditLab SLACK-1: ciphertext + IV now, not a raw webhook URL -- the
  // caller (runSlackAlertPass()) decrypts with decryptSecretAesGcm()
  // (contextId = firm id) right before use.
  slack_webhook_url: string;
  slack_webhook_url_iv: string | null;
  // JSON array string or null -- same "raw column value, caller decides"
  // posture as FirmBasicInfo.reminder_thresholds above. runSlackAlertPass()
  // reuses the SAME firm-then-subscriber threshold resolution
  // runReminderPass()/runDigestPass() already use -- no new threshold logic.
  reminder_thresholds: string | null;
  // Same AuditLab DEMO-5 reasoning as FirmBasicInfo.demo_locked above.
  demo_locked: number;
  // migration 0079: same reasoning as FirmBasicInfo.is_test_tenant above.
  is_test_tenant: number;
  // Roadmap #151 Phase 3: same reasoning as FirmBasicInfo.plan_tier/
  // created_at/status above -- runSlackAlertPass() gates the SEND with
  // these, not just the connect step.
  plan_tier: string;
  created_at: string;
  status: string;
  // PR6 (migration 0085, 2026-10-02): hasValueLineAccess() (which
  // runSlackAlertPass() gates the send with) now requires this field.
  trial_ends_at: string | null;
}

export async function listFirmsWithSlackConnected(db: D1Database): Promise<FirmSlackConnectedInfo[]> {
  const { results } = await db
    .prepare(
      `SELECT id, name, slack_webhook_url, slack_webhook_url_iv, reminder_thresholds, demo_locked, is_test_tenant, plan_tier, created_at, status, trial_ends_at
         FROM firms
        WHERE slack_webhook_url IS NOT NULL`
    )
    .all<FirmSlackConnectedInfo>();
  return results;
}

export interface SetFirmSlackIntegrationInput {
  // AuditLab SLACK-1: ciphertext + IV, encrypted by the CALLER
  // (handleFirmSlackConnectCallback(), which has env.TOTP_ENCRYPTION_KEY)
  // before this store function ever sees it -- same division of
  // responsibility accessTokenEncrypted already had.
  webhookUrlEncrypted: string;
  webhookUrlIv: string;
  // Null when TOTP_ENCRYPTION_KEY isn't configured at connect time --
  // posting alerts only ever needs webhookUrl, so a missing encryption key
  // degrades ONLY the disconnect-time auth.revoke call (best-effort
  // regardless), never the core "receive alerts" feature.
  accessTokenEncrypted: string | null;
  accessTokenIv: string | null;
  teamName: string;
  channelName: string;
}

export async function setFirmSlackIntegration(db: D1Database, firmId: string, input: SetFirmSlackIntegrationInput): Promise<void> {
  await db
    .prepare(
      `UPDATE firms
          SET slack_webhook_url = ?1,
              slack_webhook_url_iv = ?2,
              slack_access_token_encrypted = ?3,
              slack_access_token_iv = ?4,
              slack_team_name = ?5,
              slack_channel_name = ?6
        WHERE id = ?7`
    )
    .bind(input.webhookUrlEncrypted, input.webhookUrlIv, input.accessTokenEncrypted, input.accessTokenIv, input.teamName, input.channelName, firmId)
    .run();
}

export async function clearFirmSlackIntegration(db: D1Database, firmId: string): Promise<void> {
  await db
    .prepare(
      `UPDATE firms
          SET slack_webhook_url = NULL,
              slack_webhook_url_iv = NULL,
              slack_access_token_encrypted = NULL,
              slack_access_token_iv = NULL,
              slack_team_name = NULL,
              slack_channel_name = NULL
        WHERE id = ?1`
    )
    .bind(firmId)
    .run();
}

/** Roadmap #20's own dedup, INDEPENDENT of claimReminderThreshold()/
 * reminders_sent (that claim belongs to the email lifecycle) -- see
 * migration 0052's own docstring for why the two channels must never
 * starve each other. Same INSERT-with-UNIQUE-conflict shape as
 * claimRuleChangeNotification(). */
export async function claimSlackThresholdNotification(db: D1Database, subscriberId: string, threshold: number): Promise<boolean> {
  const result = await db
    .prepare(
      `INSERT INTO firm_slack_notified_thresholds (id, subscriber_id, threshold, notified_at) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT (subscriber_id, threshold) DO NOTHING`
    )
    .bind(newToken(), subscriberId, threshold, nowIso())
    .run();
  return (result.meta.changes ?? 0) > 0;
}

/** Reverts a claimSlackThresholdNotification() claim after a failed send,
 * same at-least-once-delivery reasoning as unclaimReminderThreshold()/
 * unclaimRuleChangeNotification(). */
export async function unclaimSlackThresholdNotification(db: D1Database, subscriberId: string, threshold: number): Promise<void> {
  await db
    .prepare(`DELETE FROM firm_slack_notified_thresholds WHERE subscriber_id = ?1 AND threshold = ?2`)
    .bind(subscriberId, threshold)
    .run();
}

/**
 * Every threshold already notified via Slack for this subscriber -- the
 * Slack-side equivalent of parsing subscribers.reminders_sent, but from
 * firm_slack_notified_thresholds instead. runSlackAlertPass() uses this
 * (NOT reminders_sent) for nextDueThreshold()'s own escalation-ordering
 * logic, so a threshold already claimed by EMAIL never suppresses its
 * INDEPENDENT Slack notification -- see migration 0052's own docstring for
 * why the two channels must never starve each other.
 */
export async function listSlackNotifiedThresholds(db: D1Database, subscriberId: string): Promise<number[]> {
  const { results } = await db
    .prepare(`SELECT threshold FROM firm_slack_notified_thresholds WHERE subscriber_id = ?1`)
    .bind(subscriberId)
    .all<{ threshold: number }>();
  return results.map((r) => r.threshold);
}

// ---------------------------------------------------------------------------
// Microsoft Teams integration (2026-08-08, roadmap #21). Same shape as the
// Slack block above, minus anything OAuth-token-related -- see teams.ts's
// own docstring for why there's nothing to encrypt or revoke here.
// ---------------------------------------------------------------------------

export interface FirmTeamsConnectedInfo {
  id: string;
  name: string;
  // AuditLab SLACK-1 (extends to Teams -- migration 0056's own docstring):
  // ciphertext + IV, decrypted by the caller right before use.
  teams_webhook_url: string;
  teams_webhook_url_iv: string | null;
  reminder_thresholds: string | null;
  demo_locked: number;
  // migration 0079: same reasoning as FirmBasicInfo.is_test_tenant above.
  is_test_tenant: number;
  // Roadmap #151 Phase 3: same reasoning as FirmBasicInfo.plan_tier/
  // created_at/status above -- runTeamsAlertPass() gates the SEND with
  // these, not just the connect step.
  plan_tier: string;
  created_at: string;
  status: string;
  // PR6 (migration 0085, 2026-10-02): hasValueLineAccess() (which
  // runTeamsAlertPass() gates the send with) now requires this field.
  trial_ends_at: string | null;
}

export async function listFirmsWithTeamsConnected(db: D1Database): Promise<FirmTeamsConnectedInfo[]> {
  const { results } = await db
    .prepare(
      `SELECT id, name, teams_webhook_url, teams_webhook_url_iv, reminder_thresholds, demo_locked, is_test_tenant, plan_tier, created_at, status, trial_ends_at
         FROM firms
        WHERE teams_webhook_url IS NOT NULL`
    )
    .all<FirmTeamsConnectedInfo>();
  return results;
}

/** webhookUrlEncrypted/webhookUrlIv -- encrypted by the CALLER
 * (handleFirmTeamsWebhookSet(), which has env.TOTP_ENCRYPTION_KEY) before
 * this store function ever sees it. AuditLab SLACK-1: this is arguably
 * MORE acute than Slack's own webhook URL, since it's the only credential
 * Teams has at all -- no OAuth access token to also protect. */
export async function setFirmTeamsWebhook(db: D1Database, firmId: string, webhookUrlEncrypted: string, webhookUrlIv: string): Promise<void> {
  await db
    .prepare(`UPDATE firms SET teams_webhook_url = ?1, teams_webhook_url_iv = ?2 WHERE id = ?3`)
    .bind(webhookUrlEncrypted, webhookUrlIv, firmId)
    .run();
}

export async function clearFirmTeamsWebhook(db: D1Database, firmId: string): Promise<void> {
  await db.prepare(`UPDATE firms SET teams_webhook_url = NULL, teams_webhook_url_iv = NULL WHERE id = ?1`).bind(firmId).run();
}

/** Same INSERT-with-UNIQUE-conflict dedup shape as claimSlackThresholdNotification()
 * -- deliberately independent of reminders_sent AND firm_slack_notified_thresholds,
 * see migration 0053's own docstring. */
export async function claimTeamsThresholdNotification(db: D1Database, subscriberId: string, threshold: number): Promise<boolean> {
  const result = await db
    .prepare(
      `INSERT INTO firm_teams_notified_thresholds (id, subscriber_id, threshold, notified_at) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT (subscriber_id, threshold) DO NOTHING`
    )
    .bind(newToken(), subscriberId, threshold, nowIso())
    .run();
  return (result.meta.changes ?? 0) > 0;
}

/** Reverts a claimTeamsThresholdNotification() claim after a failed send,
 * same at-least-once-delivery reasoning as unclaimSlackThresholdNotification(). */
export async function unclaimTeamsThresholdNotification(db: D1Database, subscriberId: string, threshold: number): Promise<void> {
  await db
    .prepare(`DELETE FROM firm_teams_notified_thresholds WHERE subscriber_id = ?1 AND threshold = ?2`)
    .bind(subscriberId, threshold)
    .run();
}

/** Same Teams-side equivalent as listSlackNotifiedThresholds() -- used by
 * runTeamsAlertPass() for its own independent escalation-ordering, never
 * reminders_sent. */
export async function listTeamsNotifiedThresholds(db: D1Database, subscriberId: string): Promise<number[]> {
  const { results } = await db
    .prepare(`SELECT threshold FROM firm_teams_notified_thresholds WHERE subscriber_id = ?1`)
    .bind(subscriberId)
    .all<{ threshold: number }>();
  return results.map((r) => r.threshold);
}

// ---------------------------------------------------------------------------
// Firm-wide admin digest (2026-08-10, roadmap #151 Phase 5). Same
// INSERT-with-UNIQUE-conflict dedup shape as claimSlackThresholdNotification()/
// claimTeamsThresholdNotification() -- independent of reminders_sent AND
// both chat channels' own dedup tables, see migration 0061's own docstring.
// ---------------------------------------------------------------------------

export async function claimAdminDigestThresholdNotification(db: D1Database, subscriberId: string, threshold: number): Promise<boolean> {
  const result = await db
    .prepare(
      `INSERT INTO firm_admin_digest_notified_thresholds (id, subscriber_id, threshold, notified_at) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT (subscriber_id, threshold) DO NOTHING`
    )
    .bind(newToken(), subscriberId, threshold, nowIso())
    .run();
  return (result.meta.changes ?? 0) > 0;
}

/** Reverts a claimAdminDigestThresholdNotification() claim after a failed
 * send, same at-least-once-delivery reasoning as the Slack/Teams
 * equivalents. */
export async function unclaimAdminDigestThresholdNotification(db: D1Database, subscriberId: string, threshold: number): Promise<void> {
  await db
    .prepare(`DELETE FROM firm_admin_digest_notified_thresholds WHERE subscriber_id = ?1 AND threshold = ?2`)
    .bind(subscriberId, threshold)
    .run();
}

/** Same shape as listSlackNotifiedThresholds()/listTeamsNotifiedThresholds()
 * -- used by runAdminDigestAlertPass() for its own independent
 * escalation-ordering, never reminders_sent. */
export async function listAdminDigestNotifiedThresholds(db: D1Database, subscriberId: string): Promise<number[]> {
  const { results } = await db
    .prepare(`SELECT threshold FROM firm_admin_digest_notified_thresholds WHERE subscriber_id = ?1`)
    .bind(subscriberId)
    .all<{ threshold: number }>();
  return results.map((r) => r.threshold);
}

/** Orchestrator directive (2026-08-21) + AuditLab DEAD-3: durable,
 * append-only record of every admin-digest send ATTEMPT (one row per
 * `send(firm.admin_email, built)` call in runAdminDigestAlertPass(), not
 * per staff-threshold item) -- migration 0068's own docstring has the full
 * reasoning for why firm_admin_digest_notified_thresholds is the wrong
 * table for "who did we actually email". staff_count/thresholds answer
 * DEAD-3's "1 to 6 emails" ambiguity for every future send; outcome
 * records a failed attempt too, not just successes. */
export async function logAdminDigestSend(
  db: D1Database,
  firmId: string,
  adminEmail: string,
  thresholds: number[],
  staffCount: number,
  outcome: "sent" | "failed"
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO admin_digest_send_log (id, firm_id, admin_email, thresholds, staff_count, outcome, created_at)
       VALUES (?1,?2,?3,?4,?5,?6,?7)`
    )
    .bind(newToken(), firmId, adminEmail, JSON.stringify(thresholds), staffCount, outcome, nowIso())
    .run();
}

// ---------------------------------------------------------------------------
// SMS reminders (2026-08-09, roadmap #22). Opt-in ADDITIONAL channel on top
// of email -- see migration 0054's own docstring for the real TCPA
// compliance reasoning behind this shape (double opt-in, cross-row reach,
// consent timestamp kept even after opt-out).
// ---------------------------------------------------------------------------

export const PHONE_VERIFICATION_TTL_MINUTES = 10;

/** Mints a phone-verification row. `codeHash` is the caller's
 * hashToken(rawCode) -- this function never sees or logs the raw code,
 * same never-store-a-live-secret-in-the-clear posture as every other
 * token/code in this file.
 *
 * AuditLab SMS-3 (MEDIUM, 2026-08-09): consentVersion/consentIp are the
 * actual TCPA consent record -- captured HERE, at the moment consent is
 * asserted (start-verification), not inferred later from the fact that
 * verification eventually completed. TCPA's prior-express-consent
 * requirement puts the burden of proof on the sender; "our JavaScript
 * required a checkbox" is materially weaker than a stored timestamp + IP
 * + disclosure-version record. */
export async function createPhoneVerification(
  db: D1Database,
  emailNormalized: string,
  phoneNumber: string,
  codeHash: string,
  consentVersion: string,
  consentIp: string
): Promise<void> {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + PHONE_VERIFICATION_TTL_MINUTES * 60_000).toISOString();
  await db
    .prepare(
      `INSERT INTO subscriber_phone_verifications
         (id, subscriber_email_normalized, phone_number, code_hash, created_at, expires_at, used_at, consent_version, consent_ip)
       VALUES (?1,?2,?3,?4,?5,?6,NULL,?7,?8)`
    )
    .bind(newToken(), emailNormalized, phoneNumber, codeHash, now.toISOString(), expiresAt, consentVersion, consentIp)
    .run();
}

export interface ConsumedPhoneVerification {
  phoneNumber: string;
  consentVersion: string | null;
  consentIp: string | null;
}

/**
 * Validates and CONSUMES the most recent still-open verification for this
 * email. Returns the verified phone_number (plus the consent record
 * captured at createPhoneVerification() time) on success, null for
 * unknown/expired/already-used/wrong-code -- all indistinguishable to the
 * caller, same no-oracle posture as verifyAndConsumeLoginToken()/
 * consumeOauthState(). Marking used_at atomically (conditional UPDATE) is
 * what makes a captured code non-replayable even within its own TTL.
 */
export async function consumePhoneVerification(db: D1Database, emailNormalized: string, rawCode: string): Promise<ConsumedPhoneVerification | null> {
  const row = await db
    .prepare(
      `SELECT id, phone_number, code_hash, expires_at, used_at, consent_version, consent_ip
         FROM subscriber_phone_verifications
        WHERE subscriber_email_normalized = ?1
        ORDER BY created_at DESC
        LIMIT 1`
    )
    .bind(emailNormalized)
    .first<{
      id: string;
      phone_number: string;
      code_hash: string;
      expires_at: string;
      used_at: string | null;
      consent_version: string | null;
      consent_ip: string | null;
    }>();
  if (!row) return null;
  if (row.used_at) return null;
  if (Date.parse(row.expires_at) <= Date.now()) return null;
  if ((await hashToken(rawCode)) !== row.code_hash) return null;

  const result = await db
    .prepare(`UPDATE subscriber_phone_verifications SET used_at = ?1 WHERE id = ?2 AND used_at IS NULL`)
    .bind(nowIso(), row.id)
    .run();
  if ((result.meta.changes ?? 0) === 0) return null;

  return { phoneNumber: row.phone_number, consentVersion: row.consent_version, consentIp: row.consent_ip };
}

/** Cross-row write, same reach as setSubscriberNotificationMode() -- a
 * phone number and its consent belong to the PERSON, not one deadline.
 * Called only after consumePhoneVerification() succeeds, passing THAT
 * call's own consent record through (AuditLab SMS-3) -- never re-derived,
 * never defaulted, so a row with sms_opted_in=1 always has the consent
 * record that justified it. */
export async function setSubscriberSmsOptedIn(
  db: D1Database,
  emailNormalized: string,
  phoneNumber: string,
  consentVersion: string | null,
  consentIp: string | null
): Promise<void> {
  await db
    .prepare(
      `UPDATE subscribers SET phone_number = ?1, sms_opted_in = 1, sms_opted_in_at = ?2, sms_consent_version = ?3, sms_consent_ip = ?4
        WHERE LOWER(TRIM(email)) = ?5`
    )
    .bind(phoneNumber, nowIso(), consentVersion, consentIp, emailNormalized)
    .run();
}

/**
 * The STOP path (self-service or Twilio inbound webhook). Deliberately
 * clears ONLY sms_opted_in, never phone_number or sms_opted_in_at -- the
 * consent timestamp is a compliance record of when consent was GIVEN, and
 * erasing it on opt-out would destroy the audit trail that consent (and
 * its later withdrawal) ever happened. Same "never delete the suppression
 * record" instinct as isPermanentlySuppressed()'s own reach for email.
 */
export async function clearSubscriberSmsOptIn(db: D1Database, emailNormalized: string): Promise<void> {
  await db.prepare(`UPDATE subscribers SET sms_opted_in = 0 WHERE LOWER(TRIM(email)) = ?1`).bind(emailNormalized).run();
}

/** Same clear-by-phone-number path for the Twilio inbound STOP webhook,
 * which identifies the sender by phone number, not an authenticated
 * email session. Every row sharing this phone number is cleared -- same
 * cross-row reach as the email-keyed setter above. */
export async function clearSubscriberSmsOptInByPhoneNumber(db: D1Database, phoneNumber: string): Promise<void> {
  await db.prepare(`UPDATE subscribers SET sms_opted_in = 0 WHERE phone_number = ?1`).bind(phoneNumber).run();
}

/** Same INSERT-with-UNIQUE-conflict dedup shape as claimSlackThresholdNotification()/
 * claimTeamsThresholdNotification() -- independent of reminders_sent and
 * both of those tables, see migration 0054's own docstring. */
export async function claimSmsThresholdNotification(db: D1Database, subscriberId: string, threshold: number): Promise<boolean> {
  const result = await db
    .prepare(
      `INSERT INTO sms_notified_thresholds (id, subscriber_id, threshold, notified_at) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT (subscriber_id, threshold) DO NOTHING`
    )
    .bind(newToken(), subscriberId, threshold, nowIso())
    .run();
  return (result.meta.changes ?? 0) > 0;
}

/** Reverts a claimSmsThresholdNotification() claim after a failed send,
 * same at-least-once-delivery reasoning as the other channels' unclaim
 * functions. */
export async function unclaimSmsThresholdNotification(db: D1Database, subscriberId: string, threshold: number): Promise<void> {
  await db
    .prepare(`DELETE FROM sms_notified_thresholds WHERE subscriber_id = ?1 AND threshold = ?2`)
    .bind(subscriberId, threshold)
    .run();
}

/** Same per-channel escalation-ordering source as listSlackNotifiedThresholds()/
 * listTeamsNotifiedThresholds() -- used by runSmsAlertPass() instead of
 * reminders_sent. */
export async function listSmsNotifiedThresholds(db: D1Database, subscriberId: string): Promise<number[]> {
  const { results } = await db
    .prepare(`SELECT threshold FROM sms_notified_thresholds WHERE subscriber_id = ?1`)
    .bind(subscriberId)
    .all<{ threshold: number }>();
  return results.map((r) => r.threshold);
}

/** Filtered at the query, same "small subset of the table" reasoning as
 * listFirmsWithSlackConnected()/listFirmsWithTeamsConnected() -- most
 * subscribers will never opt into SMS. runSmsAlertPass() iterates this
 * directly (per-subscriber, unlike the firm-centric Slack/Teams passes).
 *
 * AuditLab PR6-K (MEDIUM, 2026-10-02): used to have no `paused_at` filter
 * at all, unlike allConfirmedActive() right above it -- a paused staff
 * member (over-cap trial lapsed, not one of the admin's chosen active N)
 * kept getting SMS reminders regardless. Same fix, same place: filtered in
 * SQL rather than per-row in runSmsAlertPass(), matching
 * allConfirmedActive()'s own posture. */
export async function allSmsOptedInConfirmed(db: D1Database): Promise<SubscriberRow[]> {
  const { results } = await db
    .prepare(`SELECT * FROM subscribers WHERE status = ?1 AND sms_opted_in = 1 AND paused_at IS NULL`)
    .bind(STATUS_CONFIRMED)
    .all<SubscriberRow>();
  return results;
}

// ---------------------------------------------------------------------------
// Email deliverability (2026-08-09, roadmap #55). Resend's webhook (the
// SendGrid Event Webhook until the 2026-09-23 removal) reports what
// happened to an email AFTER it was accepted for sending -- see
// resend_webhook.ts's own docstring for the signature verification this
// feeds into.
// ---------------------------------------------------------------------------

export type PermanentSuppressionReason = "hard_bounced" | "spam_complaint";

/**
 * Cross-row suppression by EMAIL (not a single token, unlike stop()) --
 * a bounce/complaint event is about the ADDRESS, not one subscriber row.
 * Same UPDATE shape as stop() (status -> STOPPED, stopped_at, stop_reason),
 * skipping rows already STATUS_STOPPED (same idempotent posture stop()
 * itself has). Returns the number of rows actually changed.
 */
export async function suppressByEmail(db: D1Database, emailNormalized: string, reason: PermanentSuppressionReason): Promise<number> {
  const result = await db
    .prepare(
      `UPDATE subscribers SET status = ?1, stopped_at = ?2, stop_reason = ?3
        WHERE LOWER(TRIM(email)) = ?4 AND status != ?1`
    )
    .bind(STATUS_STOPPED, nowIso(), reason, emailNormalized)
    .run();
  return result.meta.changes ?? 0;
}

/** True once this delivery id has been handled to completion. */
export async function hasDeliverabilityEvent(db: D1Database, sgEventId: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 FROM email_deliverability_events WHERE sg_event_id = ?1")
    .bind(sgEventId)
    .first();
  return row !== null;
}

/** Idempotent log insert, keyed by the webhook provider's own delivery id
 * (Resend/Svix's svix-id header since the 2026-09-23 SendGrid removal;
 * `sg_event_id`/`sgEventId` naming is unchanged from the SendGrid era to
 * avoid a schema migration for a same-day provider swap -- the column is
 * a generic "provider event id," not SendGrid-specific data) -- see
 * migration 0055's own docstring for why this is the real dedup guard
 * against a redelivered webhook. */
export async function recordDeliverabilityEvent(
  db: D1Database,
  input: { sgEventId: string; email: string; eventType: string; reason: string | null }
): Promise<boolean> {
  const result = await db
    .prepare(
      `INSERT INTO email_deliverability_events (id, sg_event_id, email, event_type, reason, received_at)
       VALUES (?1,?2,?3,?4,?5,?6)
       ON CONFLICT (sg_event_id) DO NOTHING`
    )
    .bind(newToken(), input.sgEventId, input.email, input.eventType, input.reason, nowIso())
    .run();
  return (result.meta.changes ?? 0) > 0;
}

/**
 * Ops-only, no HTTP route (2026-08-06) -- deliberately not wired up as an
 * endpoint yet. "An idea shipped" is a human judgment call with no
 * automatic trigger, made rarely, so this is meant to be driven by a
 * one-off script run by whoever's operating the fleet when the day
 * actually comes, using this + buildFeatureIdeaShippedEmail() +
 * sendEmail() directly -- not worth a whole admin-auth surface for
 * something invoked a handful of times a year. Returns every CONFIRMED,
 * not-yet-notified, not-unsubscribed (AuditLab UNSUB-4) signup for the
 * idea; the caller sends -- building each row's own List-Unsubscribe URL as
 * `${actionBaseUrl}/unsubscribe/feature-idea?token=${row.id}`, per-recipient
 * since each row's `id` is its own unsubscribe token -- and then calls
 * markFeatureIdeaNotifySignupsNotified() with the ids that actually sent.
 */
export async function listConfirmedUnnotifiedSignupsForIdea(
  db: D1Database,
  ideaId: string
): Promise<{ id: string; email: string }[]> {
  const { results } = await db
    .prepare(
      `SELECT id, email FROM feature_idea_notify_signups
        WHERE idea_id = ?1 AND confirmed_at IS NOT NULL AND notified_at IS NULL AND unsubscribed_at IS NULL`
    )
    .bind(ideaId)
    .all<{ id: string; email: string }>();
  return results ?? [];
}

/**
 * AuditLab UNSUB-4 (migration 0065): the List-Unsubscribe target for
 * buildFeatureIdeaShippedEmail(). Each signup row's own `id` doubles as its
 * unsubscribe token -- it's already a newToken() value never exposed
 * anywhere except this one email, same "long-lived, no rotation" posture
 * subscribers.unsubscribe_token and firms.admin_unsubscribe_token already
 * use elsewhere in this file. Idempotent (same no-oracle-on-repeat shape as
 * rearm()/confirmFeatureIdeaNotifySignup() above): a second click just finds
 * zero rows changed rather than erroring, so a double-fired one-click
 * request from a mailbox provider is harmless.
 */
export async function optOutFeatureIdeaSignupByToken(db: D1Database, token: string): Promise<boolean> {
  const result = await db
    .prepare(`UPDATE feature_idea_notify_signups SET unsubscribed_at = ?1 WHERE id = ?2 AND unsubscribed_at IS NULL`)
    .bind(nowIso(), token)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

export async function markFeatureIdeaNotifySignupsNotified(db: D1Database, ids: string[]): Promise<void> {
  const now = nowIso();
  for (const id of ids) {
    await db.prepare(`UPDATE feature_idea_notify_signups SET notified_at = ?1 WHERE id = ?2`).bind(now, id).run();
  }
}

// ---------------------------------------------------------------------------
// Compliance-news newsletter (roadmap #124, migration 0066). A NEW public
// opt-in list, deliberately its own table/token pair rather than a
// repurposed subscribers row -- see the migration's own docstring. Mirrors
// the individual reminder flow's addPending()/confirmIfPending()/stop()
// shape (double opt-in, idempotent unsubscribe, no-enumeration-oracle
// responses) but has no state_slug/deadline_fields at all: this list has no
// relationship to any one person's renewal deadline.
// ---------------------------------------------------------------------------

export interface NewsletterSubscriberRow {
  id: string;
  email: string;
  cooldown_key: string;
  status: string;
  confirm_token: string;
  unsubscribe_token: string;
  created_at: string;
  confirmed_at: string | null;
  unsubscribed_at: string | null;
}

/** Looks up by cooldown_key, not raw email -- same dedupe-key convention as
 * findActiveOrPending() above, so a '+tag' variant of an address already on
 * the list is recognized as the same person rather than let back in. */
export async function findNewsletterSubscriberByCooldownKey(
  db: D1Database,
  email: string
): Promise<NewsletterSubscriberRow | null> {
  const key = cooldownKey(email);
  const row = await db
    .prepare("SELECT * FROM newsletter_subscribers WHERE cooldown_key = ?1")
    .bind(key)
    .first<NewsletterSubscriberRow>();
  return row ?? null;
}

export async function addNewsletterSubscriber(db: D1Database, email: string): Promise<NewsletterSubscriberRow> {
  const row: NewsletterSubscriberRow = {
    id: newToken(),
    email,
    cooldown_key: cooldownKey(email),
    status: STATUS_PENDING,
    confirm_token: newToken(),
    unsubscribe_token: newToken(),
    created_at: nowIso(),
    confirmed_at: null,
    unsubscribed_at: null,
  };
  await db
    .prepare(
      `INSERT INTO newsletter_subscribers
       (id, email, cooldown_key, status, confirm_token, unsubscribe_token, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`
    )
    .bind(row.id, row.email, row.cooldown_key, row.status, row.confirm_token, row.unsubscribe_token, row.created_at)
    .run();
  return row;
}

export async function confirmNewsletterSubscriberIfPending(
  db: D1Database,
  confirmToken: string
): Promise<{ subscriber: NewsletterSubscriberRow; wasNewlyConfirmed: boolean } | null> {
  const row = await db
    .prepare("SELECT * FROM newsletter_subscribers WHERE confirm_token = ?1")
    .bind(confirmToken)
    .first<NewsletterSubscriberRow>();
  if (!row) return null;
  const wasNewlyConfirmed = row.status === STATUS_PENDING;
  if (wasNewlyConfirmed) {
    const confirmedAt = nowIso();
    await db
      .prepare("UPDATE newsletter_subscribers SET status = ?1, confirmed_at = ?2 WHERE id = ?3")
      .bind(STATUS_CONFIRMED, confirmedAt, row.id)
      .run();
    row.status = STATUS_CONFIRMED;
    row.confirmed_at = confirmedAt;
  }
  return { subscriber: row, wasNewlyConfirmed };
}

/** Idempotent, same reasoning as stop() above (subscribers table): a
 * corporate scanner pre-fetching the unsubscribe link must not overwrite a
 * real unsubscribed_at with "now" on a repeat visit. */
export async function unsubscribeNewsletterSubscriber(
  db: D1Database,
  unsubscribeToken: string
): Promise<(NewsletterSubscriberRow & { alreadyUnsubscribed: boolean }) | null> {
  const row = await db
    .prepare("SELECT * FROM newsletter_subscribers WHERE unsubscribe_token = ?1")
    .bind(unsubscribeToken)
    .first<NewsletterSubscriberRow>();
  if (!row) return null;
  if (row.status === "unsubscribed") {
    return { ...row, alreadyUnsubscribed: true };
  }
  const unsubscribedAt = nowIso();
  await db
    .prepare("UPDATE newsletter_subscribers SET status = 'unsubscribed', unsubscribed_at = ?1 WHERE id = ?2")
    .bind(unsubscribedAt, row.id)
    .run();
  row.status = "unsubscribed";
  row.unsubscribed_at = unsubscribedAt;
  return { ...row, alreadyUnsubscribed: false };
}

export async function listConfirmedNewsletterSubscribers(db: D1Database): Promise<NewsletterSubscriberRow[]> {
  const result = await db
    .prepare("SELECT * FROM newsletter_subscribers WHERE status = ?1")
    .bind(STATUS_CONFIRMED)
    .all<NewsletterSubscriberRow>();
  return result.results ?? [];
}

export interface NewsletterDigestState {
  id: number;
  last_sent_at: string | null;
  last_included_event_ids: string;
}

export async function getNewsletterDigestState(db: D1Database): Promise<NewsletterDigestState> {
  const row = await db
    .prepare("SELECT * FROM newsletter_digest_state WHERE id = 1")
    .first<NewsletterDigestState>();
  if (row) return row;
  return { id: 1, last_sent_at: null, last_included_event_ids: "[]" };
}

export async function recordNewsletterDigestSent(db: D1Database, includedEventIds: string[]): Promise<void> {
  await db
    .prepare(
      `INSERT INTO newsletter_digest_state (id, last_sent_at, last_included_event_ids)
       VALUES (1, ?1, ?2)
       ON CONFLICT(id) DO UPDATE SET last_sent_at = ?1, last_included_event_ids = ?2`
    )
    .bind(nowIso(), JSON.stringify(includedEventIds))
    .run();
}

export type AssistantChatLatencyStatus = "success" | "rate_limited" | "error";

/** AuditLab (2026-08-31, migration 0070/0071): one row per real assistant/
 * chat request. Fire-and-forget from callAssistantDroplet -- errors here
 * must never surface to the caller, so this function itself never throws
 * outward; a failed insert just means one missing sample, not a broken
 * response. `nowSeconds` is passed in (not computed here) so a test can
 * control it without mocking Date. `status` mirrors AssistantDropletResult
 * (index.ts) -- see recentAssistantChatLatencyStats()'s own docstring for
 * why only 'success' rows feed p95/max (MON-4). */
export async function logAssistantChatLatency(
  db: D1Database,
  elapsedMs: number,
  nowSeconds: number,
  status: AssistantChatLatencyStatus
): Promise<void> {
  try {
    await db
      .prepare(`INSERT INTO assistant_chat_latency_log (ts, elapsed_ms, status) VALUES (?1, ?2, ?3)`)
      .bind(nowSeconds, elapsedMs, status)
      .run();
  } catch {
    // Logging failure is never the caller's problem -- see docstring above.
  }
}

export interface AssistantChatLatencyStats {
  n: number;
  p95Ms: number | null;
  maxMs: number | null;
  totalN: number;
}

/** AuditLab MON-4 (2026-08-31): p95/max are computed over 'success' rows
 * ONLY -- the droplet's own ~0.4s 429 fast-reject writes into the same
 * table, and a 429-heavy spike (exactly the load shape a real degradation
 * would also produce) dilutes an all-rows p95 low enough to mask a genuine
 * 25-30s stall (AuditLab's own simulation: 950 429-rows + 50 real 26s
 * responses -> all-rows p95 = 400ms, breach=false; success-only p95 = 26s,
 * breach=true -- the whole point of the fix). `totalN` counts every row in
 * the window regardless of status, so a 429 storm is still visible as a
 * volume signal even though it doesn't move p95/max.
 *
 * Reads every sample within `sinceSeconds` of `nowSeconds` and, in the
 * same call, opportunistically deletes rows older than that window, unkeyed
 * -- every stale row, not just ones tied to whatever triggered this call.
 * AuditLab RL-9 (2026-09-26): NOT the same shape as checkRateLimit()'s
 * rate_limit_hits cleanup (0002), which only reclaims the specific
 * (ip, bucket) being checked in the current request -- a key that never
 * recurs is never revisited. This table's cleanup is the better pattern;
 * rate_limit_hits now gets its own daily purge instead (purgeStaleRateLimitHits,
 * scheduled() below). p95 uses the
 * standard nearest-rank method (ceil(0.95 * n), 1-indexed) on samples
 * sorted ascending; p95Ms/maxMs are null when there are zero SUCCESS
 * samples (even if totalN > 0, e.g. an all-429 window) so the caller can't
 * mistake "no successful data" for "0ms" or silently alert on nothing. */
export async function recentAssistantChatLatencyStats(
  db: D1Database,
  nowSeconds: number,
  sinceSeconds: number
): Promise<AssistantChatLatencyStats> {
  const cutoff = nowSeconds - sinceSeconds;
  await db.prepare(`DELETE FROM assistant_chat_latency_log WHERE ts < ?1`).bind(cutoff).run();
  const totalRow = await db
    .prepare(`SELECT COUNT(*) as cnt FROM assistant_chat_latency_log WHERE ts >= ?1`)
    .bind(cutoff)
    .first<{ cnt: number }>();
  const totalN = totalRow?.cnt ?? 0;
  const { results } = await db
    .prepare(`SELECT elapsed_ms FROM assistant_chat_latency_log WHERE ts >= ?1 AND status = 'success' ORDER BY elapsed_ms ASC`)
    .bind(cutoff)
    .all<{ elapsed_ms: number }>();
  const n = results.length;
  if (n === 0) return { n: 0, p95Ms: null, maxMs: null, totalN };
  const p95Index = Math.min(n - 1, Math.ceil(0.95 * n) - 1);
  const p95Row = results[p95Index];
  const maxRow = results[n - 1];
  if (!p95Row || !maxRow) return { n: 0, p95Ms: null, maxMs: null, totalN }; // unreachable given n > 0, satisfies noUncheckedIndexedAccess
  return { n, p95Ms: p95Row.elapsed_ms, maxMs: maxRow.elapsed_ms, totalN };
}

export interface AssistantChatErrorBurstStats {
  windowCount: number; // how many of the most recent chats were actually examined (<= limit)
  errorCount: number; // status = 'error' among them -- rate_limited excluded, that's an expected signal, not a backend failure
}

/** MON-9 (AuditLab, MEDIUM, 2026-10-02): recentAssistantChatLatencyStats()'s
 * p95/max alert is structurally blind to a FAST failure -- a total outage
 * where every leg throws in ~1-3s instead of the ~15-18s steady state
 * actually LOWERS p95 (it was computing from status='success' rows, and
 * MON-9 also fixed index.ts to stop mislabelling the apology non-answer as
 * success). This is the complementary check: a COUNT-based window over the
 * most recent `limit` chats (not a time window -- a burst during a quiet
 * hour needs the same floor as one during a busy hour), ordered by rowid
 * (insertion order) rather than `ts` (1-second resolution ties under any
 * real burst). windowCount can be less than limit early in the table's
 * life or after a purge; the caller's threshold must account for that
 * (see runAssistantErrorBurstAlertPass's own comment). */
export async function recentAssistantChatErrorBurstStats(db: D1Database, limit = 10): Promise<AssistantChatErrorBurstStats> {
  const { results } = await db
    .prepare(`SELECT status FROM assistant_chat_latency_log ORDER BY rowid DESC LIMIT ?1`)
    .bind(limit)
    .all<{ status: string }>();
  return {
    windowCount: results.length,
    errorCount: results.filter((r) => r.status === "error").length,
  };
}

/** Same day-keyed claim shape as claimStaleDataAlertForToday() -- at most
 * one assistant-latency-degradation email per UTC day regardless of how
 * many cron ticks still see the breach. Returns true = "you own today's
 * alert, send it." Inserts with outcome='pending' -- resolveAssistant
 * LatencyAlertForToday() below records what actually happened.
 *
 * AuditLab MON-6 (2026-09-09), migration 0077: this used to pair with
 * unclaimAssistantLatencyAlertForToday(), which DELETED the row on any
 * send failure "so a later tick the same day could retry" -- but the cron
 * is once daily, so there is no later tick, and the delete only erased the
 * sole evidence an alert was ever attempted. A real failure on 2026-09-09
 * was misread as a successful send by two independent readers who
 * happened to query inside the pre-deletion window. Never delete now --
 * resolveAssistantLatencyAlertForToday() persists the outcome instead. */
export async function claimAssistantLatencyAlertForToday(db: D1Database, dayUtc: string): Promise<boolean> {
  const result = await db
    .prepare(`INSERT INTO assistant_latency_alert_log (day, sent_at, outcome) VALUES (?1, ?2, 'pending') ON CONFLICT(day) DO NOTHING`)
    .bind(dayUtc, nowIso())
    .run();
  return (result.meta.changes ?? 0) > 0;
}

/** AuditLab MON-6 (2026-09-09), migration 0077: replaces the old
 * delete-on-failure unclaim. `outcome` is 'sent' on success or
 * 'failed_after_3_attempts' on exhausted retries/an uncaught error;
 * `detail` carries the last status/error for a human reading the table
 * directly. The row now survives either way, so "did today's alert get
 * out" is answerable from this table alone, not from a race against the
 * pass's own retry window. */
export async function resolveAssistantLatencyAlertForToday(
  db: D1Database,
  dayUtc: string,
  outcome: "sent" | "failed_after_3_attempts",
  detail?: string
): Promise<void> {
  await db
    .prepare(`UPDATE assistant_latency_alert_log SET outcome = ?1, detail = ?2 WHERE day = ?3`)
    .bind(outcome, detail ?? null, dayUtc)
    .run();
}

/** MON-9 (2026-10-02), migration 0083: same day-keyed claim/resolve shape
 * as claimAssistantLatencyAlertForToday()/resolveAssistantLatencyAlertForToday()
 * above, for the complementary error-burst alert's own dedup table --
 * deliberately NOT sharing 0070's table (see that migration's own
 * comment for why). */
export async function claimAssistantErrorBurstAlertForToday(db: D1Database, dayUtc: string): Promise<boolean> {
  const result = await db
    .prepare(`INSERT INTO assistant_error_burst_alert_log (day, sent_at, outcome) VALUES (?1, ?2, 'pending') ON CONFLICT(day) DO NOTHING`)
    .bind(dayUtc, nowIso())
    .run();
  return (result.meta.changes ?? 0) > 0;
}

export async function resolveAssistantErrorBurstAlertForToday(
  db: D1Database,
  dayUtc: string,
  outcome: "sent" | "failed_after_3_attempts",
  detail?: string
): Promise<void> {
  await db
    .prepare(`UPDATE assistant_error_burst_alert_log SET outcome = ?1, detail = ?2 WHERE day = ?3`)
    .bind(outcome, detail ?? null, dayUtc)
    .run();
}

/** BILL-46 (SecurityLab, MEDIUM, 2026-10-24): retained outcome of the
 * nightly Stripe price-parity pass. Its outcome lines were console.log only
 * and nothing retains Worker logs, so "ran clean" vs "never ran" was
 * unknowable the next day -- the same gap MON-5 closed for the cron itself.
 * One row per UTC day in the stripe_webhook_events ledger (the
 * send_approval_presence:* precedent, no migration), id
 * `stripe_price_parity:<YYYY-MM-DD>`, event_type a counts-only summary
 * (env var NAMES, never price ids or keys). Last write wins, so a manual
 * re-run the same day replaces the cron's row rather than being dropped.
 * Read it with `SELECT id, event_type, received_at FROM stripe_webhook_events
 * WHERE id LIKE 'stripe_price_parity:%' ORDER BY received_at DESC LIMIT 7`. */
export async function recordStripePriceParityOutcome(db: D1Database, dayUtc: string, summary: string): Promise<void> {
  await db
    .prepare(
      `INSERT INTO stripe_webhook_events (id, event_type, firm_id, received_at) VALUES (?1, ?2, NULL, ?3)
       ON CONFLICT(id) DO UPDATE SET event_type = ?2, received_at = ?3`
    )
    .bind(`stripe_price_parity:${dayUtc}`, `stripe_price_parity:${summary}`, nowIso())
    .run();
}

/** MON-5 (2026-09-02): unconditional cron-liveness heartbeat. Upserts the
 * single scheduler_heartbeat row (id=1) at the top of every scheduled()
 * tick, BEFORE any gate. `last_run_at` becomes a hard "the nightly tick
 * fired at T" fact -- the thing whose absence made the 2026-09-02 latency
 * alert failure undiagnosable (every other pass's trace is conditional). */
export async function recordCronHeartbeat(db: D1Database): Promise<void> {
  await db
    .prepare(
      `INSERT INTO scheduler_heartbeat (id, last_run_at, run_count) VALUES (1, ?1, 1)
       ON CONFLICT(id) DO UPDATE SET last_run_at = ?1, run_count = run_count + 1`
    )
    .bind(nowIso())
    .run();
}

/** Reads the cron heartbeat, or null if the tick has never run (fresh DB). */
export async function getCronHeartbeat(
  db: D1Database
): Promise<{ last_run_at: string; run_count: number } | null> {
  const row = await db
    .prepare(`SELECT last_run_at, run_count FROM scheduler_heartbeat WHERE id = 1`)
    .first<{ last_run_at: string; run_count: number }>();
  return row ?? null;
}
