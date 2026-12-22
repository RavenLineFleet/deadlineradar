/**
 * DeadlineRadar Worker -- the escalating reminder scheduler (Phase 3).
 *
 * Ported from reminders/scheduler.py `run_once()`. Runs one pass: for each
 * confirmed subscriber, compute their OWN next deadline, find the nearest
 * newly-due escalation threshold (60/30/14/7/3/1 days), and send exactly one
 * reminder for it. Driven by a daily Cloudflare Cron Trigger (see index.ts's
 * scheduled() and wrangler.toml's [triggers]).
 *
 * Every abuse/correctness rule from the Python original is carried over:
 *   - next-due-threshold never regresses to a less-urgent tier once a more
 *     urgent one has fired (a scheduler gap must not send reminders out of order).
 *   - a never-yet-notified subscriber whose first evaluation lands past the
 *     deadline gets exactly one bounded catch-up, not silence forever.
 *   - a permanently-unsubscribed address is re-checked right before the send,
 *     independent of the status filter (defense-in-depth).
 *   - one bad subscriber record never aborts the whole run.
 *   - every send counts against the same daily circuit breaker the
 *     confirmation email uses (shared total-sends-per-day cap).
 *   - a threshold is claimed atomically BEFORE send() is called (optimistic
 *     concurrency on reminders_sent), so two overlapping passes -- a cron
 *     retry, a redeploy mid-run, a manual /debug/run-reminder-pass racing the
 *     cron -- can't both send the same tier. The loser's claim fails and it
 *     skips. See store.claimReminderThreshold()/unclaimReminderThreshold().
 *   - a lost claim is reverted (unclaimed) on any handled failure -- send()
 *     returning false, the daily cap being hit, or any thrown error from the
 *     per-subscriber body -- so a transient failure re-tries that tier on the
 *     next pass rather than silently losing it. Delivery is at-least-once for
 *     every failure this code can observe and react to; the only remaining
 *     miss window is the Worker being killed outright between the claim
 *     write and send() returning, which no non-transactional external-side-
 *     effect system can fully close.
 */

import type { Env } from "./env";
import type { BuiltEmail } from "./emails";
import * as store from "./store";
import { computeSeatUsage } from "./seat_usage";
import { StaleDataError, checkDataFreshness, computeSubscriberDeadline, stateNameForSlug } from "./deadline";
import {
  buildReminderEmail,
  fmtDate,
  SNOOZE_DAYS,
  buildDripCourseStep1Email,
  buildDripCourseStep2Email,
  buildDripCourseStep3Email,
  buildDripCourseStep4Email,
  buildRuleChangeAdminAlertEmail,
  buildDigestEmail,
  type DigestItem,
  buildAdminDigestEmail,
  type AdminDigestItem,
  buildNewsletterDigestEmail,
  type NewsletterDigestItem,
  buildMobilityStalenessAlertEmail,
  buildAssistantLatencyAlertEmail,
  buildAssistantErrorBurstAlertEmail,
  buildStripePriceParityAlertEmail,
  buildGatedDatasetStalenessAlertEmail,
  buildTrialEndingSoonEmail,
  buildTrialEndingNoticeEmail,
  buildRosterPausedEmail,
} from "./emails";
import {
  EXPECTED_PRICE_INTERVAL_COUNT,
  EXPECTED_PRICE_USAGE_TYPE,
  FIRM_TIERS,
  MONTHLY_BILLING_ENABLED,
  PER_SEAT_ADDON_ANNUAL_USD,
  PER_SEAT_ADDON_MONTHLY_USD,
  seatCapForFirmTier,
  stripePriceIdForPerSeatAddon,
  stripePriceIdForTier,
} from "./tiers";
import { fetchStripePrice } from "./stripe";
import {
  DEFAULT_DAILY_SEND_CAP,
  resolveDailySendCap,
  checkAndCountSend,
  DEFAULT_DAILY_DRIP_COURSE_SEND_CAP,
  checkAndCountDripCourseSend,
  DEFAULT_DAILY_RULE_CHANGE_ALERT_SEND_CAP,
  checkAndCountRuleChangeAlertSend,
  DEFAULT_DAILY_DIGEST_SEND_CAP,
  checkAndCountDigestSend,
  DEFAULT_DAILY_SLACK_ALERT_SEND_CAP,
  checkAndCountSlackAlertSend,
  DEFAULT_DAILY_TEAMS_ALERT_SEND_CAP,
  checkAndCountTeamsAlertSend,
  DEFAULT_DAILY_SMS_SEND_CAP,
  checkAndCountSmsSend,
  DEFAULT_DAILY_ADMIN_DIGEST_SEND_CAP,
  checkAndCountAdminDigestSend,
  DEFAULT_DAILY_NEWSLETTER_SEND_CAP,
  checkAndCountNewsletterSend,
  sendEmail,
} from "./sender";
import { sendToSlack } from "./slack";
import { sendToTeams } from "./teams";
import { sendSms, isWithinSmsQuietHours } from "./sms";
import { decryptSecretAesGcm } from "./totp";
import { checkPaidFeatureAccess, hasValueLineAccess } from "./entitlements";
import cpaDataForDripCourse from "./cpa_deadlines.json";
import regChangeEventsData from "./reg_change_events.json";
import mobilityRulesDataForStaleness from "./mobility_rules.json";
import firmMobilityRulesDataForStaleness from "./firm_mobility_rules.json";
import { mobilityRuleTtlDays, normalizeRuleRow as normalizeMobilityRuleRow, safeHttpUrl } from "./mobility";
import { firmRuleTtlDays, normalizeFirmRuleRow as normalizeFirmMobilityRuleRow } from "./firm_mobility";
import cpeHoursDataForStaleness from "./cpe_hours.json";
import reinstatementDataForStaleness from "./reinstatement.json";
import renewalFeesDataForStaleness from "./renewal_fees.json";

// scheduler.py: store.ESCALATION_THRESHOLDS_DAYS.
export const ESCALATION_THRESHOLDS_DAYS = [1, 3, 7, 14, 30, 60];

const GRACE_PERIOD_PAST_DEADLINE_DAYS = 3;
const NEVER_NOTIFIED_CATCHUP_WINDOW_DAYS = 14;

/** SILENT-3 (AuditLab, 2026-08-22): the exhaustive set of silent_drop_log
 * `reason` values runReminderPass() itself ever writes -- passed to
 * resolveSilentDrop() so it only closes rows THIS pass owns, never a
 * sibling pass's (e.g. runSmsAlertPass's "sms_unavailable_timezone").
 * Keep in sync with every logSilentDrop() call inside runReminderPass(). */
export const REMINDER_PASS_SILENT_DROP_REASONS = ["no_computable_deadline", "unknown_state", "past_deadline_no_reminder"] as const;

// AuditLab DIGEST-1 (2026-08-09): a threshold at or below this many days
// remaining bypasses a still-closed digest window rather than waiting for
// it to reopen -- otherwise a 1- or 3-day item claimed mid-window can sit
// unsent until the rolling window catches up, which can land AFTER the
// deadline it was warning about. Matches ESCALATION_THRESHOLDS_DAYS' own
// two most urgent tiers.
const DIGEST_URGENT_BYPASS_THRESHOLD_DAYS = 3;

// Action links point back at the Worker's /api route (Cloudflare delivers the
// /api prefix; the fetch handler strips it again on the way in).
const ACTION_BASE_URL = "https://deadline-radar.com/api";

// Preview/staging override -- see env.ts's ACTION_BASE_URL docstring and
// index.ts's identical helper. Kept as a separate local copy rather than a
// shared import since this module already duplicates ACTION_BASE_URL itself
// (see the comment above) rather than importing it from index.ts.
function actionBaseUrl(env: Env): string {
  return env.ACTION_BASE_URL || ACTION_BASE_URL;
}

// AuditLab UNSUB-2 (2026-08-10): one-click List-Unsubscribe target for the
// two admin-facing passes below, backed by firms.admin_unsubscribe_token
// (migration 0062). Two distinct literal paths (not a query-string
// `channel` param) so this rides the SAME generic ACTION_PAGES/ACTION_PATHS
// GET-renders-a-page/POST-changes-state machinery every other action link
// in this file already uses, unmodified -- each path flips its own single
// toggle, same as their Account-settings equivalents already do.
function adminUnsubscribeUrl(env: Env, token: string, channel: "rule-change" | "digest"): string {
  return `${actionBaseUrl(env)}/firm-admin-unsubscribe/${channel}?token=${encodeURIComponent(token)}`;
}

// AuditLab LINK-1 (2026-08-10, HIGH -- live customer email, fixed same day):
// the static site's own absolute origin, same "why a browser-redirect-style
// relative fallback is WRONG here" reasoning as index.ts's own
// staticSiteAbsoluteBaseUrl()/SITE_ORIGIN (index.ts:721-735, built
// 2026-08-05 for the identical bug class against Stripe's Checkout Session
// API) -- an email client has no browser context to resolve a relative
// href against, so `env.STATIC_SITE_BASE_URL || ""` rendered a bare path
// like `/my/` as a dead link in every one of runDigestPass/
// runRuleChangeAlertPass/runAdminDigestAlertPass's real emails.
// STATIC_SITE_BASE_URL is unset in production (confirmed live by AuditLab
// via the session-cookie SameSite oracle), so this was live, not
// theoretical -- do NOT fix by setting the env var directly, it also flips
// firmSessionCookieSameSite() to SameSite=None site-wide (index.ts's own
// docstring on that function). Kept as its own local copy, same
// "duplicate rather than import from index.ts" precedent as
// actionBaseUrl() above (importing FROM index.ts would be a circular
// import -- index.ts already imports this module's own passes).
const STATIC_SITE_ORIGIN = "https://deadline-radar.com";
function staticSiteAbsoluteBaseUrl(env: Env): string {
  return env.STATIC_SITE_BASE_URL || STATIC_SITE_ORIGIN;
}

const MS_PER_DAY = 86_400_000;

/**
 * Standing consent-gate directive (Devin, 2026-08-21, filed during the
 * DEAD-2 investigation): "NOTHING is sent without my consent." Any NEW send
 * pass wired into index.ts's scheduled() going forward must call this at
 * its own entry point and return its empty summary (or simply do nothing)
 * if it's false -- an explicit, code-enforced hold instead of the
 * comment-only "HELD pending review" that let the admin-digest pass run
 * unsupervised for 8 days after its call site was wired in without anyone
 * updating the comment describing the hold.
 *
 * FAILS CLOSED by construction: env.SEND_APPROVED_PASSES unset, empty, or
 * simply not naming this pass all resolve to false. A pass becomes
 * approved by Devin adding its name to that comma-separated wrangler var --
 * a deploy-time config change, not a code change, so approving a
 * copy-reviewed pass never requires touching this function again.
 *
 * GOING FORWARD ONLY: the 8 passes wired into scheduled() before this
 * directive existed are not required to call this (not a retroactive sweep
 * of every existing send -- see the directive's own scope). This is the
 * mechanism the NEXT new pass reuses, not a gate on today's passes.
 *
 * SCOPE, confirmed 2026-08-21 during the 2FA-4 mechanism review: this
 * covers RECURRING scheduled() cron passes specifically -- it answers "is
 * this batch job allowed to run this period," which is meaningless for a
 * one-off, per-request send. A per-request/event-triggered send (fired
 * from inside an HTTP handler, not scheduled()) uses a different,
 * deliberate pattern instead: an explicit const flag defaulted false,
 * guarding the send call site directly, requiring a reviewed source edit
 * and a deploy to flip -- see index.ts's BACKUP_CODE_REDEEMED_EMAIL_ENABLED
 * (2FA-4) for the worked example. Both patterns give the same real
 * property (not reachable in production without Devin's explicit,
 * reviewed go-ahead); which one applies is decided by whether the send is
 * a recurring batch job or a one-off request-triggered event, not a
 * preference call -- don't route an event-triggered send through this
 * function just for consistency, and don't build a const-flag for a new
 * recurring pass instead of using this one.
 */
export function requireSendApproval(env: Env, passName: string): boolean {
  const approved = (env.SEND_APPROVED_PASSES ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return approved.includes(passName);
}

/**
 * Every pass name any requireSendApproval(env, "...") call in worker/src asks
 * about. scripts/preship_gate.py (check_send_pass_names_listed) fails the build
 * if a call site's literal is missing from this list, so it cannot rot.
 *
 * Exists so the write-only SEND_APPROVED_PASSES secret can be checked for
 * PRESENCE without ever being read back (SecurityLab 2026-10-09 13:38): the
 * diagnostic reports the INTERSECTION of the live value with this fixed list,
 * never the raw string and never an unrecognised token, so its output is
 * bounded to one bit per known pass and can't print a value nobody expected.
 */
export const KNOWN_SEND_PASSES = [
  "assistantErrorBurstAlert",
  "assistantLatencyAlert",
  "billingSyncAlert",
  "gatedDatasetStalenessAlert",
  "mobilityStalenessAlert",
  "planChangeOverCapNotice",
  "rosterPauseReconciliation",
  "stripePriceParityAlert",
  "trialEndingAlert",
  "trialEndingNotice",
  "webhookSignatureFailureAlert",
] as const;

/** The known passes currently approved (names only). */
export function approvedKnownPasses(env: Env): string[] {
  return KNOWN_SEND_PASSES.filter((name) => requireSendApproval(env, name));
}

/**
 * scheduler.py `next_due_threshold()` -- the single nearest (most urgent)
 * threshold that's newly due, and NEVER a less-urgent tier than one already
 * sent (so a scheduler gap can't deliver reminders out of order).
 */
// Roadmap #23: optional 3rd param, defaulting to the full fixed set --
// every existing caller (including every test that doesn't pass one) is
// byte-identical to before this parameter existed. `thresholds` is always
// a SUBSET of ESCALATION_THRESHOLDS_DAYS by construction (validated at
// write time, index.ts's parseReminderThresholds()) -- this function
// doesn't re-validate that, same trust-the-caller posture as the rest of
// this file.
export function nextDueThreshold(
  daysRemaining: number,
  alreadySent: number[],
  thresholds: number[] = ESCALATION_THRESHOLDS_DAYS,
  // SEC-100 (SecurityLab, 2026-11-14): the set the ordering guard is
  // computed from. Defaults to alreadySent, so every caller that doesn't
  // pass it is unchanged. The two email passes pass the RAW reminders_sent
  // here while alreadySent is the stale-adjusted view: dropping a stranded
  // tier from the view must make that tier re-pickable, never weaken the
  // guard (r3 fed the view to both and a less-urgent tier could go out).
  orderingSent: number[] = alreadySent
): number | null {
  const mostUrgentSent = orderingSent.length > 0 ? Math.min(...orderingSent) : null;
  // Noted alongside SEND-1 (AuditLab, 2026-08-20): reminders_sent/steps_sent
  // is only guarded for JSON parse failure at the call sites, not for
  // parsing to something that isn't an array of numbers -- e.g. a stray
  // non-numeric entry makes Math.min(...alreadySent) NaN. `threshold >=
  // NaN` is always false, so the "never go less urgent than what's already
  // sent" guard below would be silently defeated rather than holding.
  // Same non-finite family and same reachability profile as SEND-1/BILL-13
  // (the column is only ever written by our own code); the consequence
  // here is a duplicate reminder, not a missed one, but holding is still
  // the safer, consistent-with-the-rest-of-the-file answer.
  if (mostUrgentSent !== null && !Number.isFinite(mostUrgentSent)) return null;
  for (const threshold of [...thresholds].sort((a, b) => a - b)) {
    if (alreadySent.includes(threshold)) continue;
    // Strictly greater: threshold === mostUrgentSent is either already in
    // alreadySent (skipped above -- always the case when orderingSent is
    // alreadySent, so this is identical to the old `>=` for those callers)
    // or a stranded copy of the most urgent tier sent, which may be re-sent.
    if (mostUrgentSent !== null && threshold > mostUrgentSent) continue;
    if (daysRemaining <= threshold) return threshold;
  }
  return null;
}

/**
 * SEC-96: an attributable line for a last-resort unclaim that itself failed.
 * These used to be `.catch(() => {})` with nothing recorded, so a stranded
 * claim left no trace. For the email reminder tiers the reminder_claims lease
 * recovers the claim on the next pass; for every other claim table this line
 * is the only record that a retry was lost.
 */
export function logUnclaimFailure(pass: string, ids: Record<string, string | number>, err: unknown): void {
  const idPart = Object.entries(ids)
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");
  console.log(`[unclaim-failed] pass=${pass} ${idPart} error=${String(err)}`);
}

/**
 * SEC-96: tiers whose reminder claim is stranded (lease open past
 * REMINDER_CLAIM_LEASE_MS), per subscriber. Best-effort: if the lookup
 * fails, the pass runs exactly as it did before the lease existed and the
 * recovery waits for the next pass.
 */
async function loadStaleReminderClaims(env: Env, pass: string): Promise<Map<string, Set<number>>> {
  try {
    return await store.listStaleReminderClaims(env.DB);
  } catch (err) {
    console.log(`[reminder-claim-lease] pass=${pass} stale-lease lookup failed: ${String(err)}`);
    return new Map();
  }
}

/** SEC-96: reminders_sent as the pass should see it, i.e. minus stranded tiers. */
function parseRemindersSentMinusStale(remindersSent: string | null, stale: Set<number> | undefined): number[] {
  let sent: number[];
  try {
    sent = JSON.parse(remindersSent || "[]");
  } catch {
    sent = [];
  }
  if (!stale || !Array.isArray(sent)) return sent;
  return sent.filter((t) => !stale.has(t));
}

/**
 * SEC-100: the email tier pick shared by runReminderPass() and
 * runDigestPass(). `rawSent` is the reminders_sent column as stored;
 * `alreadySent` is the same set minus stranded tiers. Eligibility reads the
 * view (a stranded tier may be picked again), ordering reads the column (no
 * tier less urgent than one already sent, stranded or not, ever goes out).
 * Returns the tier to send, "none" (nothing due today), or "grace" (past
 * the deadline with nothing to send -- the caller records the silent drop).
 *
 * The past-deadline catch-up goes through the same guard. With an empty
 * column it picks Math.min(thresholds) exactly as before (every threshold
 * is positive, so it is due). With only stranded tiers in the column, it
 * picks the most urgent tier that is not less urgent than the most urgent
 * one sent; if the cadence no longer has one, nothing is
 * sent and the drop is logged, same as a subscriber with a real sent tier.
 */
export function selectEmailReminderTier(
  daysRemaining: number,
  alreadySent: number[],
  rawSent: number[],
  thresholds: number[]
): number | "none" | "grace" {
  if (daysRemaining < -GRACE_PERIOD_PAST_DEADLINE_DAYS) {
    const neverNotified = alreadySent.length === 0;
    if (!neverNotified || daysRemaining < -NEVER_NOTIFIED_CATCHUP_WINDOW_DAYS) return "grace";
    return nextDueThreshold(daysRemaining, alreadySent, thresholds, rawSent) ?? "grace";
  }
  return nextDueThreshold(daysRemaining, alreadySent, thresholds, rawSent) ?? "none";
}

export interface ReminderSummary {
  checked: number;
  sent: number;
  skipped_no_deadline: number;
  skipped_grace_period: number;
  // Roadmap #26: a subscriber whose self-service snooze hasn't expired yet.
  skipped_snoozed: number;
  errors: { subscriber_id: string; error: string }[];
}

// Roadmap #26 (migration 0040): re-exported so callers/tests can import the
// fixed snooze duration from either module -- see the top-of-file import
// for why it's actually DEFINED in emails.ts, not here.
export { SNOOZE_DAYS };

// Roadmap #19: optional 3rd param, added after every existing caller/mock
// was already written with 1-2 params -- safe by TS's own function-type
// compatibility rules (a function accepting fewer params satisfies a type
// expecting more), so no existing test mock needed updating for this.
export type ReminderSendFn = (toEmail: string, email: BuiltEmail, replyTo?: string) => Promise<boolean>;

export interface RunReminderOptions {
  /** Scheduling clock. Defaults to now. A test can advance it without waiting
   * real days. */
  asOf?: Date;
  /** Injected sender for tests -- defaults to the real Resend send. Mirrors
   * the Python original passing an EmailSender in. */
  send?: ReminderSendFn;
}

function dailySendCap(env: Env): number {
  return resolveDailySendCap(env.REMINDERS_DAILY_SEND_CAP, DEFAULT_DAILY_SEND_CAP);
}

/**
 * One scheduling pass. Returns a summary for logging/testing. Never throws for
 * a single bad subscriber; only throws (StaleDataError) if the reference data
 * is too stale to schedule off at all -- a stale reminder is a wrong-date
 * email, worse than a stale static page.
 */
export async function runReminderPass(env: Env, opts: RunReminderOptions = {}): Promise<ReminderSummary> {
  const asOf = opts.asOf ?? new Date();
  // Freshness is judged against the REAL current date, even when a test
  // simulates asOf far in the future -- mirrors scheduler.py's
  // `check_data_freshness(... date.today())`. A simulated future asOf must not
  // trip the staleness guard on its own.
  const freshnessToday = opts.asOf ? new Date() : asOf;
  checkDataFreshness(freshnessToday);

  // AuditLab SCHED-E (2026-08-05, HIGH): the cron fires at 18:00 UTC
  // (wrangler.toml), so an un-normalised `asOf` is always ~0.75 days short of
  // a full day before the UTC-midnight-anchored deadline -- Math.round() then
  // rounds every daysRemaining down by exactly one (k - 0.75 rounds to k - 1),
  // understating every reminder's day count and shifting every threshold a
  // day early. Normalised to UTC midnight here, used ONLY for the
  // daysRemaining subtraction below -- deadline computation above still uses
  // the raw asOf, unchanged.
  const asOfDay = new Date(Date.UTC(asOf.getUTCFullYear(), asOf.getUTCMonth(), asOf.getUTCDate()));

  const send: ReminderSendFn =
    opts.send ??
    ((to, built, replyTo) => {
      if (!env.RESEND_API_KEY) return Promise.resolve(false);
      return sendEmail(env.RESEND_API_KEY, to, built, env.EMAIL_ALLOWLIST, env.EMAIL_PREVIEW_LOG_BODY, replyTo);
    });

  // Roadmap #19: one query, not one per subscriber -- see
  // store.listAllFirmsBasicInfo()'s own docstring for why.
  const firmsById = new Map((await store.listAllFirmsBasicInfo(env.DB)).map((f) => [f.id, f]));

  const cap = dailySendCap(env);
  const summary: ReminderSummary = {
    checked: 0,
    sent: 0,
    skipped_no_deadline: 0,
    skipped_grace_period: 0,
    skipped_snoozed: 0,
    errors: [],
  };

  const todayIso = asOfDay.toISOString().slice(0, 10);

  const subscribers = await store.allConfirmedActive(env.DB);
  const staleClaims = await loadStaleReminderClaims(env, "reminder");

  // AuditLab SEND-3 (2026-08-27): allConfirmedActive() has no ORDER BY, so
  // SQLite returns rows in whatever order the plan yields (in practice
  // rowid/signup order). Once REMINDERS_DAILY_SEND_CAP binds, whoever
  // happens to sort last silently loses their reminder for the day --
  // including a subscriber 1 day from their deadline, while a 60-day-out
  // reminder already consumed the cap. Same reasoning as DIGEST-2's
  // within-email sort (this file, "day-driven order"): the only defensible
  // thing for a cap to truncate is the least-urgent tail. Sorting here
  // changes ONLY the traversal order the loop below runs in -- every side
  // effect, threshold rule, and grace-period check inside that loop is
  // completely unchanged, it just now considers the most-urgent
  // subscribers first when the cap is what decides who gets left out.
  // Errors/no-computable-deadline subscribers sort last (Infinity) -- the
  // loop below already handles them identically (skipped_no_deadline /
  // recorded error) regardless of when in the pass it reaches them.
  const approxDaysRemaining = (sub: store.SubscriberRow): number => {
    try {
      const deadline =
        sub.deadline_source === store.DEADLINE_SOURCE_USER && sub.user_deadline
          ? new Date(`${sub.user_deadline}T00:00:00Z`)
          : computeSubscriberDeadline(sub.state_slug, JSON.parse(sub.deadline_fields || "{}"), asOf);
      if (!deadline) return Number.POSITIVE_INFINITY;
      return Math.round((deadline.getTime() - asOfDay.getTime()) / MS_PER_DAY);
    } catch {
      return Number.POSITIVE_INFINITY;
    }
  };
  subscribers.sort((a, b) => approxDaysRemaining(a) - approxDaysRemaining(b));

  for (const sub of subscribers) {
    summary.checked += 1;

    // Roadmap #26: checked before any deadline/threshold work -- a snoozed
    // subscriber gets NO evaluation at all this pass, same as a not-yet-due
    // one, rather than a suppressed-at-send-time special case.
    if (sub.snoozed_until && sub.snoozed_until >= todayIso) {
      summary.skipped_snoozed += 1;
      continue;
    }

    // Roadmap #24: a digest-mode subscriber is handled ENTIRELY by
    // runDigestPass() below, on its own weekly cadence -- if this pass
    // sent to them too they'd get both an immediate ping AND a later
    // digest for the same threshold. Not counted in any summary field
    // (this is a routing decision, not a skip condition like snoozed_until
    // above -- the digest pass has its own summary for its own outcomes).
    if (sub.notification_mode === store.NOTIFICATION_MODE_DIGEST) {
      continue;
    }

    let deadline: Date | null;
    let fields: Record<string, string>;
    try {
      fields = JSON.parse(sub.deadline_fields || "{}");
      // "Bring your own date" (migration 0005): a user-provided subscriber's
      // deadline is a literal stored value, not something to re-derive from
      // state rules -- use it directly and skip computeSubscriberDeadline()
      // entirely. Every escalation/threshold/grace-period rule below is
      // completely unchanged; it only ever sees a Date, never cares how it
      // was derived.
      deadline =
        sub.deadline_source === store.DEADLINE_SOURCE_USER && sub.user_deadline
          ? new Date(`${sub.user_deadline}T00:00:00Z`)
          : computeSubscriberDeadline(sub.state_slug, fields, asOf);
    } catch (err) {
      summary.errors.push({ subscriber_id: sub.id, error: String(err) });
      continue;
    }
    if (deadline === null) {
      summary.skipped_no_deadline += 1;
      // SILENT-1 (AuditLab, 2026-08-19): this branch is exactly the
      // "believes they're covered, never told otherwise" gap -- log it
      // durably instead of letting the count evaporate into a console.log
      // line nobody watches. Best-effort: a logging failure must not skip
      // this subscriber's own summary accounting above, which already ran.
      try {
        await store.logSilentDrop(env.DB, sub.id, sub.email, sub.state_slug, "no_computable_deadline");
      } catch {
        // See comment above -- never let this fail the pass.
      }
      continue;
    }
    const stateName = stateNameForSlug(sub.state_slug);
    if (stateName === null) {
      summary.skipped_no_deadline += 1;
      try {
        await store.logSilentDrop(env.DB, sub.id, sub.email, sub.state_slug, "unknown_state");
      } catch {
        // See comment above.
      }
      continue;
    }
    // A deadline computed cleanly this run -- if this subscriber had a
    // still-open silent_drop_log row from an earlier run, close it. Cheap
    // no-op (a conditional UPDATE matching zero rows) for the common case
    // of a subscriber who was never affected.
    try {
      await store.resolveSilentDrop(env.DB, sub.id, REMINDER_PASS_SILENT_DROP_REASONS);
    } catch {
      // Best-effort, same reasoning as the two logSilentDrop() calls above.
    }

    const daysRemaining = Math.round((deadline.getTime() - asOfDay.getTime()) / MS_PER_DAY);
    // SEC-96: a stranded tier is dropped from this view so nextDueThreshold()
    // can pick it again; claimReminderThreshold() then re-leases it.
    // SEC-100: the escalation-order guard reads rawSent, never the view.
    const rawSent = parseRemindersSentMinusStale(sub.reminders_sent, undefined);
    const alreadySent = parseRemindersSentMinusStale(sub.reminders_sent, staleClaims.get(sub.id));

    // Roadmap #19/#23: looked up once here (not per-use below) since both
    // the catch-up tier and nextDueThreshold() need the firm's own
    // threshold subset, not just the email-building step further down.
    // null for a free-tier individual (sub.firm_id is null) or,
    // defensively, if the firm_id somehow doesn't resolve.
    const firmInfo = sub.firm_id ? firmsById.get(sub.firm_id) ?? null : null;
    let thresholds: number[] = ESCALATION_THRESHOLDS_DAYS;
    if (firmInfo?.reminder_thresholds) {
      try {
        const parsed = JSON.parse(firmInfo.reminder_thresholds);
        if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((v) => Number.isFinite(v))) thresholds = parsed;
      } catch {
        // Malformed value somehow reached storage -- fall back to the full
        // default set rather than silently sending nothing.
      }
    }
    // Roadmap #12 (migration 0046): a per-subscriber override, applied
    // AFTER the firm's own setting -- "my own communication preferences"
    // wins over the firm's default, never the reverse. NULL means
    // "inherit," same posture as the firm-level column itself.
    if (sub.reminder_thresholds) {
      try {
        const parsed = JSON.parse(sub.reminder_thresholds);
        if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((v) => Number.isFinite(v))) thresholds = parsed;
      } catch {
        // Same fall-through posture as the firm-level parse above.
      }
    }

    // SEC-100: one shared pick for both email passes (selectEmailReminderTier).
    // Past-deadline catch-up (first-ever evaluation landed past-deadline):
    // one bounded catch-up at the most urgent tier this firm actually uses,
    // rather than silent-forever OR a tier they've deliberately turned off --
    // now through the same ordering guard as the main branch. SEND-2
    // (AuditLab, 2026-08-21): thresholds is all-finite by adoption time.
    const picked = selectEmailReminderTier(daysRemaining, alreadySent, rawSent, thresholds);
    if (picked === "none") continue;
    if (picked === "grace") {
      summary.skipped_grace_period += 1;
      // SILENT-2 (AuditLab, 2026-08-22): this branch used to record nothing --
      // for a state-derived subscriber whose deadline never rolls forward
      // (DATE-2's unprotected records) it was entered every day forever with
      // no operator signal. Best-effort, same reasoning as the calls above.
      try {
        await store.logSilentDrop(env.DB, sub.id, sub.email, sub.state_slug, "past_deadline_no_reminder");
      } catch {
        // See comment above -- never let this fail the pass.
      }
      continue;
    }
    const threshold: number = picked;

    // SCHED-B: every D1/network call below can throw (client hiccup, D1
    // blip). One bad subscriber must not abort the whole pass -- the module
    // docstring promises that but previously only JSON.parse/computeSubscriberDeadline
    // and buildReminderEmail were actually guarded. This try wraps the rest of
    // the per-subscriber body so any unhandled throw is recorded and the loop
    // moves on to the next subscriber instead of aborting the pass.
    let claimedThreshold = false;
    try {
      // AuditLab DEMO-5 (MEDIUM, 2026-08-07): the shared public demo
      // account's roster is deliberately still mutable (DEMO-3/DEMO-4's
      // own "gate the send, not the mutation" line) -- a demo visitor's
      // Add Staff row with an arbitrary email and a "bring your own date"
      // deadline landing on a threshold day would otherwise reach this
      // cron and get emailed for real, up to ~24h later. Checked before
      // isPermanentlySuppressed (no DB call needed) and, per AuditLab's
      // own framing, WITHOUT claiming the threshold -- claiming would mark
      // it as sent when nothing was, silently breaking the demo's own
      // "try the reminder feature" story for the next visitor.
      if (firmInfo?.demo_locked) {
        summary.errors.push({
          subscriber_id: sub.id,
          error: "SKIPPED: firm is demo_locked -- no email sent from the shared demo account.",
        });
        continue;
      }
      // migration 0079 (Orchestrator ruling, 2026-09-23): a synthetic
      // operator test tenant, same "gate the send" posture as demo_locked
      // immediately above -- never demo_locked itself (see FirmBasicInfo.
      // is_test_tenant's own comment for why).
      if (firmInfo?.is_test_tenant) {
        summary.errors.push({
          subscriber_id: sub.id,
          error: "SKIPPED: firm is a test tenant -- no email sent.",
        });
        continue;
      }

      // Defense-in-depth: allConfirmedActive() already filters to confirmed, but
      // a permanently-unsubscribed address must never be sent to even if a status
      // bug elsewhere left it confirmed. Re-check right before the send.
      if (await store.isPermanentlySuppressed(env.DB, sub.email)) {
        summary.errors.push({
          subscriber_id: sub.id,
          error: "BLOCKED: email is permanently suppressed (unsubscribed) -- refusing despite status=confirmed.",
        });
        continue;
      }

      // Both action links use the SAME renewed_token -- store.renewAndRearmByToken()
      // and store.stop() both accept either renewed_token or unsubscribe_token, so
      // this is not a new token type, just a new URL path over an existing one.
      const renewedNextCycleUrl = `${actionBaseUrl(env)}/renewed-next-cycle?token=${encodeURIComponent(sub.renewed_token)}`;
      const renewedUrl = `${actionBaseUrl(env)}/renewed?token=${encodeURIComponent(sub.renewed_token)}`;
      const unsubscribeUrl = `${actionBaseUrl(env)}/unsubscribe?token=${encodeURIComponent(sub.unsubscribe_token)}`;
      // Roadmap #26: same shared-token reasoning as the two links above.
      const snoozeUrl = `${actionBaseUrl(env)}/snooze?token=${encodeURIComponent(sub.renewed_token)}`;
      let built: BuiltEmail;
      try {
        built = buildReminderEmail(
          stateName,
          fmtDate(deadline),
          threshold,
          daysRemaining,
          renewedNextCycleUrl,
          renewedUrl,
          unsubscribeUrl,
          sub.first_name,
          firmInfo?.name ?? null,
          snoozeUrl
        );
      } catch (err) {
        summary.errors.push({ subscriber_id: sub.id, error: `email build failed: ${String(err)}` });
        continue;
      }

      // SCHED-A: claim this threshold atomically BEFORE calling send(). If
      // another overlapping pass already claimed it (or already sent it),
      // this loses the race and skips -- the tier is not ours to send.
      const claimed = await store.claimReminderThreshold(env.DB, sub.id, sub.reminders_sent || "[]", threshold);
      if (!claimed) continue;
      claimedThreshold = true;

      // Circuit breaker last, right before the send, so a build/suppression skip
      // above never consumes a day's send budget.
      const underCap = await checkAndCountSend(env.DB, cap);
      if (!underCap) {
        await store.unclaimReminderThreshold(env.DB, sub.id, threshold);
        summary.errors.push({ subscriber_id: sub.id, error: "daily send cap reached -- halting further sends today." });
        // SCHED-C: actually halt (matches the message above) instead of
        // `continue`-ing through the rest of the cohort, which used to churn
        // one wasted D1 write plus an errors[] entry per remaining subscriber.
        break;
      }

      const ok = await send(sub.email, built, firmInfo?.reply_to_email ?? undefined);
      if (ok) {
        summary.sent += 1;
        // SEC-96: the send is done; nothing below may revert this claim.
        claimedThreshold = false;
        await store.completeReminderClaim(env.DB, sub.id, threshold).catch((err) =>
          console.log(`[reminder-claim-lease] pass=reminder subscriber_id=${sub.id} threshold=${threshold} complete failed: ${String(err)}`)
        );
        // Roadmap #8: the "dates reminded" half of the audit-trail export --
        // only for firm-tracked subscribers (a free-tier individual has no
        // dashboard to show this in), and only after send() genuinely
        // reports success. Best-effort: a logging failure must never affect
        // whether this reminder counts as sent.
        if (sub.firm_id) {
          await store.logReminderSent(env.DB, sub.firm_id, sub.id, threshold).catch((err) =>
            console.log(`[reminder-log] subscriber_id=${sub.id} threshold=${threshold} log write failed: ${String(err)}`)
          );
        }
      } else {
        await store.unclaimReminderThreshold(env.DB, sub.id, threshold);
        summary.errors.push({ subscriber_id: sub.id, error: "send returned false" });
      }
    } catch (err) {
      if (claimedThreshold) {
        await store
          .unclaimReminderThreshold(env.DB, sub.id, threshold)
          .catch((e) => logUnclaimFailure("reminder", { subscriber_id: sub.id, threshold }, e));
      }
      summary.errors.push({ subscriber_id: sub.id, error: `unexpected error: ${String(err)}` });
    }
  }

  return summary;
}

// ---------------------------------------------------------------------------
// Drip course (2026-08-08, roadmap #34). Same daily-cron trigger, own
// independent pass -- see index.ts's scheduled(). Anchored on
// drip_course_enrollments.started_at (days SINCE enrollment), the opposite
// orientation from the reminder pass above (days UNTIL a deadline) -- see
// nextDueDripStep()'s own comment for how the never-regress rule inverts.
// ---------------------------------------------------------------------------

export const DRIP_COURSE_STEP_DAYS = [0, 7, 14, 21];
export const DRIP_COURSE_ENROLL_BATCH_SIZE = 50;

interface DripCourseCpaRecord {
  state_slug: string;
  cycle_description?: string;
  // AuditLab DRIP-1 (MEDIUM, 2026-08-09): present (non-null) was assumed to
  // mean this record's own public state page deliberately publishes NO
  // computed date and shows a sourcing caveat instead. 2026-08-17: that
  // assumption broke for `computation`-backed records (Texas etc.) --
  // data_gap_note is also used to record confident dual-source
  // VERIFICATION methodology, unrelated to whether a date is published.
  // Texas's own page (render_texas() in generate.py) shows a full
  // confident birth-month lookup table, no caveat at all, despite
  // carrying a data_gap_note -- see dripCourseCycleFact() below for how
  // `computation` narrows this back to the intended signal.
  data_gap_note?: string | null;
  // Present when the record's date is a per-licensee FORMULA (birth-month,
  // etc.) rather than unknown -- the page still states the rule
  // confidently (generate.py's render_texas()/computation-aware paths),
  // so cycle_description is safe to quote even though no single
  // next_deadline_computed date exists.
  computation?: Record<string, unknown> | null;
}
const DRIP_COURSE_CPA_RECORDS = (cpaDataForDripCourse as unknown as { records: DripCourseCpaRecord[] }).records;

const DRIP_COURSE_CYCLE_FACT_MAX_LEN = 220;
const DRIP_COURSE_GENERIC_CYCLE_FACT =
  "renewal cycles vary by state (fixed calendar date, birth-month, or a multi-year cohort), so it's " +
  "worth confirming which pattern applies to you specifically, not assuming it matches a neighboring state.";

/** A short excerpt of the subscriber's own state's real renewal mechanic,
 * sourced from the SAME cpa_deadlines.json field the public state pages
 * render -- never a fact invented for this email. Falls back to a
 * deliberately generic (never wrong) sentence when no record matches or the
 * description is empty, rather than fabricating a per-state claim.
 *
 * AuditLab DRIP-1 (MEDIUM, 2026-08-09): these fields are routinely written
 * as claim-first, caveat-second ("X expires biennially on July 31. Neither
 * official source specifies which year of the cycle applies..."), so a
 * mid-sentence truncation preserves grammar but not meaning -- the cut can
 * land exactly between the claim and the caveat that qualifies it,
 * simulated to affect 14/55 states. Two guards now, both from the
 * finding's own cheapest-fix list: (1) a record with data_gap_note AND no
 * `computation` formula (the public page itself deliberately publishes no
 * date and shows a sourcing caveat) never gets excerpted at all -- the
 * email must never be MORE assertive than the product's own page for that
 * exact record. 2026-08-17: narrowed from "any data_gap_note" -- that was
 * also silently suppressing `computation`-backed records (Texas etc.),
 * whose public page states the rule confidently with no caveat at all;
 * data_gap_note there records verification methodology, not a sourcing
 * gap. (2) the excerpt is only used when the WHOLE cycle_description fits
 * under the cap, otherwise fall back to the generic (never-wrong)
 * sentence rather than ever truncating -- removes the truncation failure
 * mode entirely instead of patching individual instances of it. */
export function dripCourseCycleFact(stateSlug: string | null): string {
  if (!stateSlug) return DRIP_COURSE_GENERIC_CYCLE_FACT;
  const record = DRIP_COURSE_CPA_RECORDS.find((r) => r.state_slug === stateSlug && r.cycle_description);
  if (record?.data_gap_note && !record.computation) return DRIP_COURSE_GENERIC_CYCLE_FACT;
  const desc = record?.cycle_description?.trim();
  if (!desc) return DRIP_COURSE_GENERIC_CYCLE_FACT;
  if (desc.length <= DRIP_COURSE_CYCLE_FACT_MAX_LEN) return desc;
  return DRIP_COURSE_GENERIC_CYCLE_FACT;
}

/**
 * Finds the nearest due-and-unsent step, never regressing to an EARLIER
 * step than the most recent one already sent. Inverted from
 * nextDueThreshold() above: there, smaller = more urgent and time counts
 * DOWN toward a deadline; here, larger = later-in-the-series and time
 * counts UP from enrollment, so "never regress" means never re-sending a
 * numerically smaller step after a larger one has already gone out.
 */
export function nextDueDripStep(daysSinceStart: number, alreadySent: number[], steps: number[] = DRIP_COURSE_STEP_DAYS): number | null {
  const mostRecentSent = alreadySent.length > 0 ? Math.max(...alreadySent) : -1;
  for (const step of [...steps].sort((a, b) => a - b)) {
    if (alreadySent.includes(step)) continue;
    if (step <= mostRecentSent) continue;
    if (daysSinceStart >= step) return step;
  }
  return null;
}

export interface DripCourseSummary {
  enrolled: number;
  checked: number;
  sent: number;
  errors: { enrollment_id: string; error: string }[];
}

function dailyDripCourseSendCap(env: Env): number {
  return resolveDailySendCap(env.DRIP_COURSE_DAILY_SEND_CAP, DEFAULT_DAILY_DRIP_COURSE_SEND_CAP);
}

export async function runDripCoursePass(env: Env, opts: RunReminderOptions = {}): Promise<DripCourseSummary> {
  const asOf = opts.asOf ?? new Date();
  // AuditLab DRIP-3 (MEDIUM, 2026-08-09): this pass builds email 1's
  // cycleFact from the SAME cpa_deadlines.json runReminderPass() guards
  // with checkDataFreshness() -- without this, once the data aged past 30
  // days, reminders to paying subscribers correctly stopped while
  // marketing emails kept quoting that same stale file to leads, the
  // guard doing the opposite of its purpose in the channel with the least
  // context. Same real-vs-simulated freshness split as runReminderPass()'s
  // own comment explains -- a simulated future asOf must not trip this on
  // its own.
  const freshnessToday = opts.asOf ? new Date() : asOf;
  checkDataFreshness(freshnessToday);
  const asOfDay = new Date(Date.UTC(asOf.getUTCFullYear(), asOf.getUTCMonth(), asOf.getUTCDate()));

  const send: ReminderSendFn =
    opts.send ??
    ((to, built) => {
      if (!env.RESEND_API_KEY) return Promise.resolve(false);
      return sendEmail(env.RESEND_API_KEY, to, built, env.EMAIL_ALLOWLIST, env.EMAIL_PREVIEW_LOG_BODY);
    });

  const summary: DripCourseSummary = { enrolled: 0, checked: 0, sent: 0, errors: [] };

  // Phase 1: enroll newly-eligible leads. Bounded per pass so a large
  // backlog on first deploy doesn't try to enroll everyone in one burst.
  const eligible = await store.findEligibleDripCourseLeads(env.DB, DRIP_COURSE_ENROLL_BATCH_SIZE);
  for (const lead of eligible) {
    await store.enrollDripCourseLead(env.DB, lead);
    summary.enrolled += 1;
  }

  const cap = dailyDripCourseSendCap(env);
  const actionBase = actionBaseUrl(env);
  const enrollments = await store.listActiveDripCourseEnrollments(env.DB);

  for (const enr of enrollments) {
    summary.checked += 1;
    // Normalized to its own UTC midnight, same as asOfDay -- started_at
    // carries a real time-of-day (whenever the cron happened to enroll
    // them), and subtracting that against asOfDay's midnight would
    // otherwise floor to -1 for the entire rest of enrollment day (any
    // enrollment after 00:00 UTC looks like it happened "tomorrow" relative
    // to today's midnight until normalized the same way).
    const startedAtRaw = new Date(enr.started_at);
    const startedAtDay = new Date(Date.UTC(startedAtRaw.getUTCFullYear(), startedAtRaw.getUTCMonth(), startedAtRaw.getUTCDate()));
    const daysSinceStart = Math.floor((asOfDay.getTime() - startedAtDay.getTime()) / MS_PER_DAY);
    let alreadySent: number[];
    try {
      alreadySent = JSON.parse(enr.steps_sent || "[]");
    } catch {
      alreadySent = [];
    }
    const step = nextDueDripStep(daysSinceStart, alreadySent);
    if (step === null) continue;

    // AuditLab DRIP-2 (MEDIUM, 2026-08-09): enrollment checks permanent
    // suppression (findEligibleDripCourseLeads()) but the send loop never
    // did, so unsubscribing from a REMINDER after enrolling didn't stop the
    // marketing drip -- up to three more sends over the next three weeks,
    // the exact thing runReminderPass() itself refuses to do. Checked here,
    // before claiming a step, so a skipped send doesn't burn a step the
    // person would otherwise never get credit for (irrelevant once
    // suppressed, but keeps steps_sent an honest record either way).
    if (await store.isPermanentlySuppressed(env.DB, enr.email)) continue;

    let claimedStep = false;
    try {
      const unsubscribeUrl = `${actionBase}/drip-course/unsubscribe?token=${encodeURIComponent(enr.unsubscribe_token)}`;
      const stateName = (enr.state_slug ? stateNameForSlug(enr.state_slug) : null) ?? "your state";
      let built: BuiltEmail;
      switch (step) {
        case 0:
          built = buildDripCourseStep1Email(enr.first_name, stateName, dripCourseCycleFact(enr.state_slug), unsubscribeUrl);
          break;
        case 7:
          built = buildDripCourseStep2Email(enr.first_name, stateName, unsubscribeUrl);
          break;
        case 14:
          built = buildDripCourseStep3Email(enr.first_name, stateName, unsubscribeUrl);
          break;
        case 21:
          built = buildDripCourseStep4Email(enr.first_name, unsubscribeUrl);
          break;
        default:
          continue;
      }

      const claimed = await store.claimDripCourseStep(env.DB, enr.id, enr.steps_sent || "[]", step);
      if (!claimed) continue;
      claimedStep = true;

      const underCap = await checkAndCountDripCourseSend(env.DB, cap);
      if (!underCap) {
        await store.unclaimDripCourseStep(env.DB, enr.id, step);
        summary.errors.push({ enrollment_id: enr.id, error: "daily send cap reached -- halting further sends today." });
        break;
      }

      const ok = await send(enr.email, built);
      if (ok) {
        summary.sent += 1;
      } else {
        await store.unclaimDripCourseStep(env.DB, enr.id, step);
        summary.errors.push({ enrollment_id: enr.id, error: "send returned false" });
      }
    } catch (err) {
      if (claimedStep) {
        await store
          .unclaimDripCourseStep(env.DB, enr.id, step)
          .catch((e) => logUnclaimFailure("drip-course", { enrollment_id: enr.id, step }, e));
      }
      summary.errors.push({ enrollment_id: enr.id, error: `unexpected error: ${String(err)}` });
    }
  }

  return summary;
}

// ---------------------------------------------------------------------------
// Rule-change alerts (2026-08-08, roadmap #9/#319). Same daily-cron trigger,
// own independent pass -- see index.ts's scheduled(). Proactively alerts a
// firm's admin when a new rule-change event touches a state their roster is
// actually licensed in, wiring the existing reg_change_events.json feed
// together with the existing send/suppression machinery. Deliberately does
// NOT notify staff itself -- see buildRuleChangeAdminAlertEmail()'s own
// comment for why that stays the admin's own choice via the existing
// button.
// ---------------------------------------------------------------------------

export interface RuleChangeEvent {
  event_id: string;
  jurisdiction_slug: string;
  jurisdiction: string;
  topic?: string;
  effective_date: string;
  summary_public?: string;
  citation?: string;
  citation_url?: string;
  kind: string;
  upcoming: boolean;
  // AuditLab ALERT-1 (MEDIUM, 2026-08-09): these two exist specifically to
  // mark an event as not-yet-trustworthy, and upcomingRuleChangeEvents()
  // below didn't read either -- today's safety against emailing a
  // not-yet-real change was an accident of `upcoming` timing, not an
  // actual check. See that function's own comment.
  status?: string;
  needs_reverification?: boolean;
  confidence?: string;
}
const RULE_CHANGE_EVENTS = (regChangeEventsData as unknown as { events: RuleChangeEvent[] }).events;

// Same filter generate.py's own DR_RULE_CHANGE_EVENTS construction and
// build_rule_changes_page() both use, PLUS two conditions those pages
// don't need (their own reader can weigh a caveat visually; this filter's
// output goes straight into an email asserting the change as fact) --
// AuditLab REGEN-8 (2026-08-26): `upcoming` is a boolean baked into
// worker/src/reg_change_events.json at whatever moment this repo's data
// pipeline last ran (a manual step, median real-world gap ~5 days per git
// history) -- it never updates itself as the calendar advances between
// syncs. generate.py's `_is_still_upcoming()` fixed the identical bug for
// the static site (2026-08-14, Colorado rendered "not yet in force" two
// days after its effective date); this is the same fix for the worker,
// which unlike a rebuilt static page has NO forcing function to re-check
// itself -- a stale `worker/src/reg_change_events.json` left deployed past
// an event's effective_date will keep emailing "an upcoming rule change"
// about a change already in force, silently, for however long nobody
// re-syncs and redeploys. Pure TIGHTENING of the stored flag, same as the
// Python original: an event never marked upcoming stays not-upcoming
// regardless of date; only "the date has now passed" gets corrected.
function isStillUpcoming(e: RuleChangeEvent, today: Date): boolean {
  if (!e.upcoming || !e.effective_date) return false;
  const effMs = Date.parse(`${e.effective_date}T00:00:00Z`);
  if (Number.isNaN(effMs)) return false;
  const todayMs = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  return effMs > todayMs;
}

// AuditLab ALERT-1: `kind`/`upcoming`/`effective_date` alone let a future
// event flagged needs_reverification=true through (Louisiana qualified on
// every axis except the calendar), and let a PROPOSED rule (frequently
// doesn't pass) through the moment it got a future effective_date, since
// `status` was never compared to ENACTED. A false positive here is worse
// than a missed alert -- it triggers the admin's own "notify staff"
// follow-up, propagating one wrong event to a whole roster. Exported as
// its own pure function (rather than inlined into the .filter() call) so
// it's unit-testable against synthetic events -- no currently-live event
// combines needs_reverification=true or a non-ENACTED status with
// upcoming=true, so a live-data test alone couldn't prove this closes the
// gap it's meant to.
//
// `today` defaults to `new Date()` (not passed by any existing caller/test)
// so this stays backward-compatible; runRuleChangeAlertPass/the newsletter
// digest pass their own `asOf` so a test can simulate a future date without
// waiting real days, same pattern as every other date-derived check here.
export function isEmailableRuleChangeEvent(e: RuleChangeEvent, today: Date = new Date()): boolean {
  return (
    e.kind === "rule_change" &&
    isStillUpcoming(e, today) &&
    Boolean(e.effective_date) &&
    e.status === "ENACTED" &&
    !e.needs_reverification
  );
}

function upcomingRuleChangeEvents(today: Date = new Date()): RuleChangeEvent[] {
  return RULE_CHANGE_EVENTS.filter((e) => isEmailableRuleChangeEvent(e, today));
}

export interface RuleChangeAlertSummary {
  eventsChecked: number;
  firmsChecked: number;
  sent: number;
  errors: { firm_id: string; event_id: string; error: string }[];
}

function dailyRuleChangeAlertSendCap(env: Env): number {
  return resolveDailySendCap(env.RULE_CHANGE_ALERT_DAILY_SEND_CAP, DEFAULT_DAILY_RULE_CHANGE_ALERT_SEND_CAP);
}

export async function runRuleChangeAlertPass(env: Env, opts: RunReminderOptions = {}): Promise<RuleChangeAlertSummary> {
  const send: ReminderSendFn =
    opts.send ??
    ((to, built) => {
      if (!env.RESEND_API_KEY) return Promise.resolve(false);
      return sendEmail(env.RESEND_API_KEY, to, built, env.EMAIL_ALLOWLIST, env.EMAIL_PREVIEW_LOG_BODY);
    });
  const asOf = opts.asOf ?? new Date();

  const summary: RuleChangeAlertSummary = { eventsChecked: 0, firmsChecked: 0, sent: 0, errors: [] };
  const cap = dailyRuleChangeAlertSendCap(env);
  const staticBase = staticSiteAbsoluteBaseUrl(env);
  const calendarUrl = `${staticBase}/firm-dashboard/#calendar`;
  const accountSettingsUrl = `${staticBase}/firm-dashboard/#account`;

  let capReached = false;
  for (const event of upcomingRuleChangeEvents(asOf)) {
    if (capReached) break;
    summary.eventsChecked += 1;
    const stateName = stateNameForSlug(event.jurisdiction_slug) ?? event.jurisdiction;
    const firms = await store.findFirmsEligibleForRuleChangeAlert(env.DB, event.jurisdiction_slug, event.event_id, 200);

    for (const firm of firms) {
      summary.firmsChecked += 1;
      // AuditLab DEMO-5's own reasoning, same as runReminderPass()'s
      // identical check above: the shared public demo account's roster is
      // deliberately still mutable, so it could otherwise be structurally
      // eligible here too. Checked BEFORE claiming (no DB write) and
      // WITHOUT claiming -- claiming would mark this event as "handled"
      // for the demo firm when nothing was actually sent, silently
      // breaking a future real send once the account is unlocked.
      if (firm.demo_locked) {
        summary.errors.push({
          firm_id: firm.id,
          event_id: event.event_id,
          error: "SKIPPED: firm is demo_locked -- no email sent from the shared demo account.",
        });
        continue;
      }
      // migration 0079: same "gate the send" posture as demo_locked above,
      // for a synthetic operator test tenant -- never demo_locked itself.
      if (firm.is_test_tenant) {
        summary.errors.push({
          firm_id: firm.id,
          event_id: event.event_id,
          error: "SKIPPED: firm is a test tenant -- no email sent.",
        });
        continue;
      }
      // AuditLab ALERT-2 (LOW-MED, 2026-08-09): permanent suppression is
      // the one signal that means "stop emailing me" globally --
      // runReminderPass() already refuses on it ("BLOCKED: email is
      // permanently suppressed"); this pass didn't. Same before-claim,
      // no-DB-write placement as the demo_locked check above.
      if (await store.isPermanentlySuppressed(env.DB, firm.admin_email)) {
        summary.errors.push({
          firm_id: firm.id,
          event_id: event.event_id,
          error: "BLOCKED: admin_email is permanently suppressed -- refusing despite an active account.",
        });
        continue;
      }
      let claimed = false;
      try {
        claimed = await store.claimRuleChangeNotification(env.DB, firm.id, event.event_id);
        if (!claimed) continue;

        const underCap = await checkAndCountRuleChangeAlertSend(env.DB, cap);
        if (!underCap) {
          await store.unclaimRuleChangeNotification(env.DB, firm.id, event.event_id);
          summary.errors.push({
            firm_id: firm.id,
            event_id: event.event_id,
            error: "daily send cap reached -- halting further sends today.",
          });
          capReached = true;
          break;
        }

        const built = buildRuleChangeAdminAlertEmail(
          firm.name,
          event.jurisdiction,
          stateName,
          event.summary_public || "",
          fmtDate(new Date(`${event.effective_date}T00:00:00Z`)),
          event.citation_url && event.citation_url.startsWith("https://") ? event.citation_url : null,
          calendarUrl,
          accountSettingsUrl,
          adminUnsubscribeUrl(env, firm.admin_unsubscribe_token, "rule-change"),
          event.confidence || "unverified",
          event.topic || "practice/license rule change"
        );

        const ok = await send(firm.admin_email, built);
        if (ok) {
          summary.sent += 1;
        } else {
          await store.unclaimRuleChangeNotification(env.DB, firm.id, event.event_id);
          summary.errors.push({ firm_id: firm.id, event_id: event.event_id, error: "send returned false" });
        }
      } catch (err) {
        if (claimed) {
          await store
            .unclaimRuleChangeNotification(env.DB, firm.id, event.event_id)
            .catch((e) => logUnclaimFailure("rule-change", { firm_id: firm.id, event_id: event.event_id }, e));
        }
        summary.errors.push({ firm_id: firm.id, event_id: event.event_id, error: `unexpected error: ${String(err)}` });
      }
    }
  }

  return summary;
}

// ---------------------------------------------------------------------------
// Digest mode (2026-08-08, roadmap #24). Same daily-cron trigger, own
// independent pass -- see index.ts's scheduled(). A per-subscriber delivery-
// cadence preference (store.NOTIFICATION_MODE_DIGEST) that bundles every
// currently-due item for a person -- who can own several `subscribers` rows,
// one per state/license tracked -- into ONE weekly email instead of
// runReminderPass()'s one-per-threshold sends (that pass excludes digest-mode
// rows entirely -- see its own notification_mode check above). Replays that
// same per-row deadline/threshold-resolution/claim body verbatim per row
// below; digest mode only changes WHEN a claimed item's email goes out, never
// the escalation machinery itself. Gated on a rolling +7-day window
// (digest_next_send_at) rather than a fixed day-of-week -- advanced only on
// an actual send, so a quiet week (nothing due) never fires an empty
// "nothing to report" email and a due item arriving mid-window simply waits,
// unclaimed, for the window to reopen and bundle with whatever else is due
// by then.
// ---------------------------------------------------------------------------

export interface DigestSummary {
  emailsChecked: number;
  itemsClaimed: number;
  digestsSent: number;
  errors: { email: string; error: string }[];
  // AuditLab SILENT-4 (MEDIUM, 2026-09-20): mirrors runReminderPass()'s own
  // skipped_grace_period -- see this pass's identical branch below for why.
  skipped_grace_period: number;
}

const DIGEST_WINDOW_DAYS = 7;
const DIGEST_ELIGIBLE_EMAIL_BATCH_SIZE = 200;

function dailyDigestSendCap(env: Env): number {
  return resolveDailySendCap(env.DIGEST_DAILY_SEND_CAP, DEFAULT_DAILY_DIGEST_SEND_CAP);
}

export async function runDigestPass(env: Env, opts: RunReminderOptions = {}): Promise<DigestSummary> {
  const asOf = opts.asOf ?? new Date();
  // Same real-vs-simulated freshness split as runReminderPass() above.
  const freshnessToday = opts.asOf ? new Date() : asOf;
  checkDataFreshness(freshnessToday);
  const asOfDay = new Date(Date.UTC(asOf.getUTCFullYear(), asOf.getUTCMonth(), asOf.getUTCDate()));
  const todayIso = asOfDay.toISOString().slice(0, 10);

  const send: ReminderSendFn =
    opts.send ??
    ((to, built) => {
      if (!env.RESEND_API_KEY) return Promise.resolve(false);
      return sendEmail(env.RESEND_API_KEY, to, built, env.EMAIL_ALLOWLIST, env.EMAIL_PREVIEW_LOG_BODY);
    });

  const firmsById = new Map((await store.listAllFirmsBasicInfo(env.DB)).map((f) => [f.id, f]));
  const cap = dailyDigestSendCap(env);
  const staticBase = staticSiteAbsoluteBaseUrl(env);
  const manageUrl = `${staticBase}/my/`;

  const summary: DigestSummary = {
    emailsChecked: 0,
    itemsClaimed: 0,
    digestsSent: 0,
    errors: [],
    skipped_grace_period: 0,
  };

  const emails = await store.listDigestEligibleEmails(env.DB, DIGEST_ELIGIBLE_EMAIL_BATCH_SIZE);
  const staleClaims = await loadStaleReminderClaims(env, "digest");

  let capReached = false;
  for (const emailNormalized of emails) {
    if (capReached) break;
    summary.emailsChecked += 1;

    const rows = await store.listSubscriberLicenses(env.DB, emailNormalized);
    // Same value on every row sharing this email -- advanceDigestWindow()
    // writes it across all of them unconditionally. AuditLab DIGEST-1: this
    // no longer gates WHICH emails get examined (listDigestEligibleEmails()
    // returns all digest-mode confirmed emails now); it only gates whether
    // a NON-urgent item waits below.
    const digestNextSendAt = rows[0]?.digest_next_send_at ?? null;
    const windowOpen = !digestNextSendAt || digestNextSendAt <= todayIso;
    const items: DigestItem[] = [];
    const claimedRows: { sub: store.SubscriberRow; threshold: number }[] = [];
    let firstName: string | null = null;

    try {
      for (const sub of rows) {
        // Defense-in-depth, same posture as allConfirmedActive()'s own
        // status filter for the immediate pass -- listSubscriberLicenses()
        // includes non-removed stopped/pending rows too, which must never
        // reach threshold evaluation.
        if (sub.status !== store.STATUS_CONFIRMED) continue;
        // AuditLab PR6-K (MEDIUM, 2026-10-02): listSubscriberLicenses() (and
        // listDigestEligibleEmails() above it) carry no paused_at filter --
        // same reasoning as allConfirmedActive()'s own filter for the
        // immediate pass, applied here per-row instead of in SQL since this
        // function's query is deliberately coarse (see its own docstring).
        if (sub.paused_at !== null) continue;
        // A person's rows can straddle both modes mid-transition (a mode
        // change writes across every row sharing the email, but a row
        // added between that write and this pass could theoretically
        // differ) -- only digest-mode rows belong in this bundle; any
        // immediate-mode row was already handled by runReminderPass().
        if (sub.notification_mode !== store.NOTIFICATION_MODE_DIGEST) continue;
        if (sub.snoozed_until && sub.snoozed_until >= todayIso) continue;
        if (!firstName && sub.first_name) firstName = sub.first_name;

        let deadline: Date | null;
        let fields: Record<string, string>;
        try {
          fields = JSON.parse(sub.deadline_fields || "{}");
          deadline =
            sub.deadline_source === store.DEADLINE_SOURCE_USER && sub.user_deadline
              ? new Date(`${sub.user_deadline}T00:00:00Z`)
              : computeSubscriberDeadline(sub.state_slug, fields, asOf);
        } catch (err) {
          summary.errors.push({ email: emailNormalized, error: `subscriber ${sub.id}: ${String(err)}` });
          continue;
        }
        if (deadline === null) continue;
        const stateName = stateNameForSlug(sub.state_slug);
        if (stateName === null) continue;

        const daysRemaining = Math.round((deadline.getTime() - asOfDay.getTime()) / MS_PER_DAY);
        // SEC-96: same stranded-tier view as runReminderPass(); SEC-100: same
        // raw column for the ordering guard.
        const rawSent = parseRemindersSentMinusStale(sub.reminders_sent, undefined);
        const alreadySent = parseRemindersSentMinusStale(sub.reminders_sent, staleClaims.get(sub.id));

        // AuditLab DEMO-5's own reasoning, same as runReminderPass()'s
        // identical check -- checked before claiming, without claiming.
        const firmInfo = sub.firm_id ? firmsById.get(sub.firm_id) ?? null : null;
        if (firmInfo?.demo_locked) continue;
        // migration 0079: same "gate the send" posture, synthetic operator
        // test tenant -- never demo_locked itself.
        if (firmInfo?.is_test_tenant) continue;

        let thresholds: number[] = ESCALATION_THRESHOLDS_DAYS;
        if (firmInfo?.reminder_thresholds) {
          try {
            const parsed = JSON.parse(firmInfo.reminder_thresholds);
            if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((v) => Number.isFinite(v))) thresholds = parsed;
          } catch {
            // Same fall-through posture as runReminderPass() above.
          }
        }
        if (sub.reminder_thresholds) {
          try {
            const parsed = JSON.parse(sub.reminder_thresholds);
            if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((v) => Number.isFinite(v))) thresholds = parsed;
          } catch {
            // Same fall-through posture as runReminderPass() above.
          }
        }

        // SEC-100: same shared pick as runReminderPass().
        const picked = selectEmailReminderTier(daysRemaining, alreadySent, rawSent, thresholds);
        if (picked === "none") continue;
        if (picked === "grace") {
          // AuditLab SILENT-4 (MEDIUM, 2026-09-20): mirrors runReminderPass()'s
          // SILENT-2 treatment -- runReminderPass() skips digest-mode
          // subscribers, so this pass is the ONLY path that records a
          // digest-mode drop here. Same reason string, so both delivery paths
          // report into one place.
          summary.skipped_grace_period += 1;
          try {
            await store.logSilentDrop(env.DB, sub.id, sub.email, sub.state_slug, "past_deadline_no_reminder");
          } catch {
            // See runReminderPass()'s identical comment -- never let this fail the pass.
          }
          continue;
        }
        const threshold: number = picked;

        // Same defense-in-depth re-check as runReminderPass() above.
        if (await store.isPermanentlySuppressed(env.DB, sub.email)) continue;

        // Claimed BEFORE this row's item is added to the batch -- same
        // atomic-claim-before-any-side-effect posture as runReminderPass().
        // A lost race here just means this row's item isn't in TODAY's
        // digest; it stays claimed by whichever pass won, exactly as
        // intended.
        const claimed = await store.claimReminderThreshold(env.DB, sub.id, sub.reminders_sent || "[]", threshold);
        if (!claimed) continue;
        claimedRows.push({ sub, threshold });
        summary.itemsClaimed += 1;

        const unsubscribeUrl = `${actionBaseUrl(env)}/unsubscribe?token=${encodeURIComponent(sub.unsubscribe_token)}`;
        items.push({
          stateName,
          deadlineDateStr: fmtDate(deadline),
          threshold,
          daysRemaining,
          rowUnsubscribeUrl: unsubscribeUrl,
        });
      }

      // Nothing due for this person this pass -- leave digest_next_send_at
      // untouched (whether NULL or already in the future) and retry next
      // pass. No claim was taken above, so there's nothing to revert.
      if (items.length === 0) continue;

      // AuditLab DIGEST-2 (2026-08-09, fixed 2026-08-13): items arrive in
      // whatever order store.listSubscriberLicenses() returns its rows --
      // ORDER BY state_slug ASC, i.e. alphabetical, not urgency.
      // buildDigestEmail() itself just renders items in the order given
      // (verified: it doesn't sort), so an unsorted caller means a digest
      // subject "N renewals need attention" lists a 28-day-out Alabama
      // item above a 2-day-out Wyoming one, every week, for as long as
      // both stay open -- the one signal this bundle carries (what to do
      // first) was encoding the alphabet instead. Sorted here, once, right
      // after the collection loop finishes, rather than inside
      // buildDigestEmail() itself -- keeps the builder a pure renderer and
      // leaves listSubscriberLicenses()'s own ORDER BY untouched for its
      // other callers.
      items.sort((a, b) => a.daysRemaining - b.daysRemaining);

      // AuditLab DIGEST-1: the window is still closed and nothing claimed
      // this pass is urgent enough to bypass it -- release the claims so a
      // later pass (window reopening, or one of these items escalating to
      // an urgent tier) re-evaluates them fresh. Same "no send happened,
      // nothing to revert but the claims themselves" posture as the
      // cap-reached and send-failed paths below.
      const hasUrgentItem = items.some((item) => item.threshold <= DIGEST_URGENT_BYPASS_THRESHOLD_DAYS);
      if (!windowOpen && !hasUrgentItem) {
        for (const { sub, threshold } of claimedRows) {
          await store.unclaimReminderThreshold(env.DB, sub.id, threshold);
        }
        continue;
      }

      // Circuit breaker right before the send, same "claims above this
      // point are cheap to lose, the send itself is not" placement as
      // runReminderPass().
      const underCap = await checkAndCountDigestSend(env.DB, cap);
      if (!underCap) {
        for (const { sub, threshold } of claimedRows) {
          await store.unclaimReminderThreshold(env.DB, sub.id, threshold);
        }
        summary.errors.push({ email: emailNormalized, error: "daily send cap reached -- halting further sends today." });
        capReached = true;
        break;
      }

      // AuditLab UNSUB-3: any of this email's own subscriber rows' tokens
      // resolves to the same email in digestUnsubscribeByToken() -- reusing
      // one of claimedRows' (guaranteed non-empty here, items.length > 0
      // above and the two arrays are pushed in lockstep) rather than
      // minting anything new.
      const firstClaimedRow = claimedRows[0];
      if (!firstClaimedRow) {
        throw new Error("buildDigestEmail: claimedRows must be non-empty when items is non-empty");
      }
      const digestUnsubscribeUrl = `${actionBaseUrl(env)}/unsubscribe/digest?token=${encodeURIComponent(firstClaimedRow.sub.unsubscribe_token)}`;
      const built = buildDigestEmail(items, manageUrl, digestUnsubscribeUrl, firstName);
      const ok = await send(emailNormalized, built);
      if (ok) {
        summary.digestsSent += 1;
        // SEC-96 / SecurityLab r3 item 2: the digest really went out, so
        // nothing after this point may revert these claims. Emptying
        // claimedRows makes the catch below unclaim nothing -- the twin of
        // runReminderPass()'s `claimedThreshold = false`. Before this, an
        // advanceDigestWindow() throw stripped every sent tier from
        // reminders_sent and the next pass sent the digest again.
        const sentRows = claimedRows.splice(0, claimedRows.length);
        // Completed before advanceDigestWindow() so a throw there can't
        // strand an open lease, and each completion is best-effort (a
        // failure means a re-send after the lease ages out, never a lost
        // reminder).
        for (const { sub, threshold } of sentRows) {
          await store.completeReminderClaim(env.DB, sub.id, threshold).catch((err) =>
            console.log(`[reminder-claim-lease] pass=digest subscriber_id=${sub.id} threshold=${threshold} complete failed: ${String(err)}`)
          );
        }
        const nextSendAt = new Date(asOfDay.getTime() + DIGEST_WINDOW_DAYS * MS_PER_DAY).toISOString().slice(0, 10);
        await store.advanceDigestWindow(env.DB, emailNormalized, nextSendAt);
      } else {
        for (const { sub, threshold } of claimedRows) {
          await store.unclaimReminderThreshold(env.DB, sub.id, threshold);
        }
        summary.errors.push({ email: emailNormalized, error: "send returned false" });
      }
    } catch (err) {
      for (const { sub, threshold } of claimedRows) {
        await store
          .unclaimReminderThreshold(env.DB, sub.id, threshold)
          .catch((e) => logUnclaimFailure("digest", { subscriber_id: sub.id, threshold }, e));
      }
      summary.errors.push({ email: emailNormalized, error: `unexpected error: ${String(err)}` });
    }
  }

  return summary;
}

// ---------------------------------------------------------------------------
// Slack alerts (2026-08-08, roadmap #20). Same daily-cron trigger, own
// independent pass -- see index.ts's scheduled(). Firm-centric (only firms
// with slack_webhook_url set), unlike runReminderPass()/runDigestPass()
// above which iterate subscribers first: one daily digest per firm bundling
// every newly-due reminder threshold across its OWN roster, never one
// message per threshold (which would flood a shared channel). Reuses the
// SAME per-row deadline/threshold-resolution body those two passes already
// use, and the firm's own reminder_thresholds setting -- no new threshold
// logic. Dedup is INDEPENDENT of reminders_sent (migration 0052's own
// docstring) via claimSlackThresholdNotification(), so the email and Slack
// channels can never starve each other.
// ---------------------------------------------------------------------------

export interface SlackAlertSummary {
  firmsChecked: number;
  itemsClaimed: number;
  digestsSent: number;
  errors: { firm_id: string; error: string }[];
}

interface SlackDigestItem {
  stateName: string;
  deadlineDateStr: string;
  daysRemaining: number;
}

export interface RunSlackAlertOptions {
  asOf?: Date;
  /** Injected for tests -- defaults to the real Slack webhook POST. Takes a
   * plain message string, not a BuiltEmail -- deliberately its own shape,
   * not ReminderSendFn, since Slack has nothing resembling a subject/HTML
   * body. */
  send?: (webhookUrl: string, text: string) => Promise<boolean>;
}

function dailySlackAlertSendCap(env: Env): number {
  return resolveDailySendCap(env.SLACK_ALERT_DAILY_SEND_CAP, DEFAULT_DAILY_SLACK_ALERT_SEND_CAP);
}

function daysPhraseForSlack(actual: number): string {
  if (actual > 0) return `in ${actual} day${actual !== 1 ? "s" : ""}`;
  if (actual === 0) return "today";
  return `${-actual} day${actual !== -1 ? "s" : ""} ago`;
}

// SLACK-2 (AuditLab, 2026-08-21, LOW): Slack's message-text mini-markup
// requires &/</> to be escaped -- an unescaped firm name lets a firm's own
// partner/office_manager (the only one who can set firm.name) make our
// branded alert ping the whole channel (`<!channel>`) or render an
// arbitrary labelled link, on every send, in that firm's own webhook.
// Single-tenant, self-inflicted (AuditLab's own framing), but a two-line
// fix at the one place firmName enters the template. Order matters: & must
// be escaped first, or a firm name containing "&lt;" would double-escape
// into "&amp;lt;" instead of passing "&lt;" through as literal text.
function escapeSlackText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Plain-text Slack message (Slack's own light "mrkdwn" -- `*bold*`, not
 * full Markdown). No links/citations here unlike the email builders in
 * emails.ts -- this is a heads-up, not the determination itself; staff
 * still go to the dashboard or their email for the full reminder. */
function buildSlackDigestText(firmName: string, items: SlackDigestItem[]): string {
  const count = items.length;
  const safeFirmName = escapeSlackText(firmName);
  const header =
    count === 1
      ? `*Deadline-Radar: 1 renewal newly due for ${safeFirmName}*`
      : `*Deadline-Radar: ${count} renewals newly due for ${safeFirmName}*`;
  const lines = items.map((it) => `• ${it.stateName}: due ${it.deadlineDateStr} (${daysPhraseForSlack(it.daysRemaining)})`);
  return `${header}\n${lines.join("\n")}`;
}

export async function runSlackAlertPass(env: Env, opts: RunSlackAlertOptions = {}): Promise<SlackAlertSummary> {
  const asOf = opts.asOf ?? new Date();
  // Same real-vs-simulated freshness split as runReminderPass()/
  // runDigestPass() above -- this pass computes deadlines the same way.
  const freshnessToday = opts.asOf ? new Date() : asOf;
  checkDataFreshness(freshnessToday);
  const asOfDay = new Date(Date.UTC(asOf.getUTCFullYear(), asOf.getUTCMonth(), asOf.getUTCDate()));
  const todayIso = asOfDay.toISOString().slice(0, 10);

  const send = opts.send ?? sendToSlack;
  const cap = dailySlackAlertSendCap(env);

  const summary: SlackAlertSummary = { firmsChecked: 0, itemsClaimed: 0, digestsSent: 0, errors: [] };

  const firms = await store.listFirmsWithSlackConnected(env.DB);

  let capReached = false;
  for (const firm of firms) {
    if (capReached) break;
    summary.firmsChecked += 1;

    // AuditLab DEMO-5's own reasoning, same as every other pass's identical
    // check -- checked before any claiming, without claiming.
    if (firm.demo_locked) {
      summary.errors.push({ firm_id: firm.id, error: "SKIPPED: firm is demo_locked -- no Slack post from the shared demo account." });
      continue;
    }
    // migration 0079: same "gate the send" posture, synthetic operator
    // test tenant -- never demo_locked itself.
    if (firm.is_test_tenant) {
      summary.errors.push({ firm_id: firm.id, error: "SKIPPED: firm is a test tenant -- no Slack post sent." });
      continue;
    }

    // Roadmap #151 Phase 3 (2026-08-10): layer 2 of the multi-channel gate
    // -- handleFirmSlackConnectCallback() (index.ts) already stops a NEW
    // post-cutover free firm from connecting, but downgrading AFTER
    // connecting (customer.subscription.deleted) never clears
    // slack_webhook_url on its own, so this send-time check is what
    // actually closes that gap. Skip, don't error -- same posture as the
    // demo_locked check just above.
    if (!hasValueLineAccess(firm)) {
      summary.errors.push({ firm_id: firm.id, error: "SKIPPED: firm no longer has value-line access to multi-channel alerts (downgraded since connecting)." });
      continue;
    }

    let thresholds: number[] = ESCALATION_THRESHOLDS_DAYS;
    if (firm.reminder_thresholds) {
      try {
        const parsed = JSON.parse(firm.reminder_thresholds);
        if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((v) => Number.isFinite(v))) thresholds = parsed;
      } catch {
        // Same fall-through posture as runReminderPass() above.
      }
    }

    const roster = await store.listFirmLicenses(env.DB, firm.id);
    const items: SlackDigestItem[] = [];
    const claimed: { subscriberId: string; threshold: number }[] = [];

    try {
      for (const sub of roster) {
        if (sub.status !== store.STATUS_CONFIRMED) continue;
        // AuditLab PR6-K (MEDIUM, 2026-10-02): listFirmLicenses() deliberately
        // includes paused rows (the dashboard needs to show them) -- this
        // pass must exclude them itself, same as allConfirmedActive()'s own
        // filter for the immediate email pass.
        if (sub.paused_at !== null) continue;
        if (sub.snoozed_until && sub.snoozed_until >= todayIso) continue;

        let deadline: Date | null;
        let fields: Record<string, string>;
        try {
          fields = JSON.parse(sub.deadline_fields || "{}");
          deadline =
            sub.deadline_source === store.DEADLINE_SOURCE_USER && sub.user_deadline
              ? new Date(`${sub.user_deadline}T00:00:00Z`)
              : computeSubscriberDeadline(sub.state_slug, fields, asOf);
        } catch (err) {
          summary.errors.push({ firm_id: firm.id, error: `subscriber ${sub.id}: ${String(err)}` });
          continue;
        }
        if (deadline === null) continue;
        const stateName = stateNameForSlug(sub.state_slug);
        if (stateName === null) continue;

        const daysRemaining = Math.round((deadline.getTime() - asOfDay.getTime()) / MS_PER_DAY);
        // Deliberately NOT sub.reminders_sent -- that's the EMAIL claim
        // history. This pass's own escalation-ordering (nextDueThreshold()
        // below) must be independent of it, or a threshold already claimed
        // by email would silently suppress its own separate Slack
        // notification -- exactly the coupling migration 0052's docstring
        // says must never happen. listSlackNotifiedThresholds() reads
        // firm_slack_notified_thresholds instead.
        const alreadySent = await store.listSlackNotifiedThresholds(env.DB, sub.id);
        const neverNotified = alreadySent.length === 0;

        // Same subscriber-level override as runReminderPass()/runDigestPass()
        // -- "my own communication preferences" wins over the firm's default.
        let effectiveThresholds = thresholds;
        if (sub.reminder_thresholds) {
          try {
            const parsed = JSON.parse(sub.reminder_thresholds);
            if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((v) => Number.isFinite(v))) effectiveThresholds = parsed;
          } catch {
            // Same fall-through posture as above.
          }
        }

        let threshold: number | null;
        if (daysRemaining < -GRACE_PERIOD_PAST_DEADLINE_DAYS) {
          if (neverNotified && daysRemaining >= -NEVER_NOTIFIED_CATCHUP_WINDOW_DAYS) {
            // SEND-2: thresholds is guaranteed all-finite by adoption time
            // now -- see runReminderPass()'s identical comment.
            threshold = Math.min(...effectiveThresholds);
          } else {
            continue;
          }
        } else {
          threshold = nextDueThreshold(daysRemaining, alreadySent, effectiveThresholds);
          if (threshold === null) continue;
        }

        // Independent of claimReminderThreshold()/reminders_sent -- see
        // migration 0052's own docstring for why the two channels must
        // never starve each other. A lost race here just means this item
        // isn't in TODAY's Slack digest; already-claimed-by-a-concurrent-
        // pass is not an error.
        const wasClaimed = await store.claimSlackThresholdNotification(env.DB, sub.id, threshold);
        if (!wasClaimed) continue;
        claimed.push({ subscriberId: sub.id, threshold });
        summary.itemsClaimed += 1;
        items.push({ stateName, deadlineDateStr: fmtDate(deadline), daysRemaining });
      }

      // Nothing newly due for this firm -- no message, same "no filler"
      // posture as runDigestPass() above. Nothing was claimed above, so
      // there's nothing to revert.
      if (items.length === 0) continue;

      const underCap = await checkAndCountSlackAlertSend(env.DB, cap);
      if (!underCap) {
        for (const { subscriberId, threshold } of claimed) {
          await store.unclaimSlackThresholdNotification(env.DB, subscriberId, threshold);
        }
        summary.errors.push({ firm_id: firm.id, error: "daily send cap reached -- halting further sends today." });
        capReached = true;
        break;
      }

      // AuditLab SLACK-1: decrypt right before use -- never held in a
      // wider-scoped variable than this. A decrypt failure (missing
      // TOTP_ENCRYPTION_KEY, tampered ciphertext, or a pre-migration-0056
      // plaintext value that no longer parses as ciphertext) fails closed
      // exactly like a failed send -- claims are released, retried next
      // pass once/if the key is restored.
      const webhookUrl = firm.slack_webhook_url_iv && env.TOTP_ENCRYPTION_KEY
        ? await decryptSecretAesGcm(firm.slack_webhook_url, firm.slack_webhook_url_iv, firm.id, env.TOTP_ENCRYPTION_KEY)
        : null;
      const text = buildSlackDigestText(firm.name, items);
      const ok = webhookUrl ? await send(webhookUrl, text) : false;
      if (ok) {
        summary.digestsSent += 1;
      } else {
        for (const { subscriberId, threshold } of claimed) {
          await store.unclaimSlackThresholdNotification(env.DB, subscriberId, threshold);
        }
        summary.errors.push({ firm_id: firm.id, error: webhookUrl ? "send returned false" : "failed to decrypt webhook URL" });
      }
    } catch (err) {
      for (const { subscriberId, threshold } of claimed) {
        await store
          .unclaimSlackThresholdNotification(env.DB, subscriberId, threshold)
          .catch((e) => logUnclaimFailure("slack", { firm_id: firm.id, subscriber_id: subscriberId, threshold }, e));
      }
      summary.errors.push({ firm_id: firm.id, error: `unexpected error: ${String(err)}` });
    }
  }

  return summary;
}

// ---------------------------------------------------------------------------
// Microsoft Teams alerts (2026-08-08, roadmap #21). Near-identical
// structure to runSlackAlertPass() above -- same firm-centric daily digest,
// same per-row threshold-resolution body reused from runReminderPass(),
// same "own dedup table, independent of reminders_sent AND
// firm_slack_notified_thresholds" posture (migration 0053's own docstring).
// Kept as its own separate function rather than sharing one with the Slack
// pass, matching this codebase's own established "one function per
// channel" precedent (drip course/rule-change/digest/Slack are all
// separate top-level passes, never unified into one generic notification
// engine). Real differences from runSlackAlertPass(): source table
// (listFirmsWithTeamsConnected), dedup table (firm_teams_notified_thresholds),
// send counter (teams_alert_send_counters), and the send function
// (sendToTeams) -- no OAuth/access-token concern at all, see teams.ts's
// own docstring for why.
// ---------------------------------------------------------------------------

export interface TeamsAlertSummary {
  firmsChecked: number;
  itemsClaimed: number;
  digestsSent: number;
  errors: { firm_id: string; error: string }[];
}

export interface RunTeamsAlertOptions {
  asOf?: Date;
  /** Injected for tests -- defaults to the real Teams webhook POST. Same
   * plain-message-string shape as RunSlackAlertOptions.send, not
   * ReminderSendFn. */
  send?: (webhookUrl: string, text: string) => Promise<boolean>;
}

function dailyTeamsAlertSendCap(env: Env): number {
  return resolveDailySendCap(env.TEAMS_ALERT_DAILY_SEND_CAP, DEFAULT_DAILY_TEAMS_ALERT_SEND_CAP);
}

/** Same digest-text shape as buildSlackDigestText() above -- Teams'
 * confirmed-minimal payload ({"text": "..."}) accepts the identical plain
 * message, no Adaptive Card envelope required (teams.ts's own docstring).
 *
 * SLACK-2 (AuditLab, 2026-08-21): firmName is deliberately left unescaped
 * here, WON'T-FIX, recorded rather than left ambiguous. AuditLab's own
 * SLACK-2 report found Teams' simple-webhook `text` field treats `<>` far
 * less specially than Slack's mrkdwn does -- no channel-ping syntax, no
 * markup that turns a bracketed string into a live link -- so there is no
 * equivalent exposure to close here. Applying escapeSlackText()'s HTML-
 * entity escaping to this field regardless would risk a REAL regression
 * instead: if Teams' client does not decode `&amp;`/`&lt;`/`&gt;` back out
 * of a plain `text` field, a firm name as ordinary as "Smith & Co" would
 * render with a literal, visible "&amp;" -- worse than the risk being
 * avoided, since that firm's own name is guaranteed traffic, and neither
 * AuditLab nor this fix has a Teams tenant to verify the decode behavior
 * against. Escaping here is a real, separate unit of work if it's ever
 * decided the risk analysis is wrong, not a same-fix rename. */
function buildTeamsDigestText(firmName: string, items: SlackDigestItem[]): string {
  const count = items.length;
  const header =
    count === 1
      ? `Deadline-Radar: 1 renewal newly due for ${firmName}`
      : `Deadline-Radar: ${count} renewals newly due for ${firmName}`;
  const lines = items.map((it) => `- ${it.stateName}: due ${it.deadlineDateStr} (${daysPhraseForSlack(it.daysRemaining)})`);
  return `${header}\n${lines.join("\n")}`;
}

export async function runTeamsAlertPass(env: Env, opts: RunTeamsAlertOptions = {}): Promise<TeamsAlertSummary> {
  const asOf = opts.asOf ?? new Date();
  const freshnessToday = opts.asOf ? new Date() : asOf;
  checkDataFreshness(freshnessToday);
  const asOfDay = new Date(Date.UTC(asOf.getUTCFullYear(), asOf.getUTCMonth(), asOf.getUTCDate()));
  const todayIso = asOfDay.toISOString().slice(0, 10);

  const send = opts.send ?? sendToTeams;
  const cap = dailyTeamsAlertSendCap(env);

  const summary: TeamsAlertSummary = { firmsChecked: 0, itemsClaimed: 0, digestsSent: 0, errors: [] };

  const firms = await store.listFirmsWithTeamsConnected(env.DB);

  let capReached = false;
  for (const firm of firms) {
    if (capReached) break;
    summary.firmsChecked += 1;

    if (firm.demo_locked) {
      summary.errors.push({ firm_id: firm.id, error: "SKIPPED: firm is demo_locked -- no Teams post from the shared demo account." });
      continue;
    }
    // migration 0079: same "gate the send" posture, synthetic operator
    // test tenant -- never demo_locked itself.
    if (firm.is_test_tenant) {
      summary.errors.push({ firm_id: firm.id, error: "SKIPPED: firm is a test tenant -- no Teams post sent." });
      continue;
    }

    // Roadmap #151 Phase 3 (2026-08-10): same layer-2 gate as
    // runSlackAlertPass() above -- see its own comment.
    if (!hasValueLineAccess(firm)) {
      summary.errors.push({ firm_id: firm.id, error: "SKIPPED: firm no longer has value-line access to multi-channel alerts (downgraded since connecting)." });
      continue;
    }

    let thresholds: number[] = ESCALATION_THRESHOLDS_DAYS;
    if (firm.reminder_thresholds) {
      try {
        const parsed = JSON.parse(firm.reminder_thresholds);
        if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((v) => Number.isFinite(v))) thresholds = parsed;
      } catch {
        // Same fall-through posture as runReminderPass() above.
      }
    }

    const roster = await store.listFirmLicenses(env.DB, firm.id);
    const items: SlackDigestItem[] = [];
    const claimed: { subscriberId: string; threshold: number }[] = [];

    try {
      for (const sub of roster) {
        if (sub.status !== store.STATUS_CONFIRMED) continue;
        // AuditLab PR6-K (MEDIUM, 2026-10-02): listFirmLicenses() deliberately
        // includes paused rows (the dashboard needs to show them) -- this
        // pass must exclude them itself, same as allConfirmedActive()'s own
        // filter for the immediate email pass.
        if (sub.paused_at !== null) continue;
        if (sub.snoozed_until && sub.snoozed_until >= todayIso) continue;

        let deadline: Date | null;
        let fields: Record<string, string>;
        try {
          fields = JSON.parse(sub.deadline_fields || "{}");
          deadline =
            sub.deadline_source === store.DEADLINE_SOURCE_USER && sub.user_deadline
              ? new Date(`${sub.user_deadline}T00:00:00Z`)
              : computeSubscriberDeadline(sub.state_slug, fields, asOf);
        } catch (err) {
          summary.errors.push({ firm_id: firm.id, error: `subscriber ${sub.id}: ${String(err)}` });
          continue;
        }
        if (deadline === null) continue;
        const stateName = stateNameForSlug(sub.state_slug);
        if (stateName === null) continue;

        const daysRemaining = Math.round((deadline.getTime() - asOfDay.getTime()) / MS_PER_DAY);
        // Deliberately NOT sub.reminders_sent -- same independence
        // reasoning as runSlackAlertPass() above, but from Teams' own
        // dedup table instead of Slack's.
        const alreadySent = await store.listTeamsNotifiedThresholds(env.DB, sub.id);
        const neverNotified = alreadySent.length === 0;

        let effectiveThresholds = thresholds;
        if (sub.reminder_thresholds) {
          try {
            const parsed = JSON.parse(sub.reminder_thresholds);
            if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((v) => Number.isFinite(v))) effectiveThresholds = parsed;
          } catch {
            // Same fall-through posture as above.
          }
        }

        let threshold: number | null;
        if (daysRemaining < -GRACE_PERIOD_PAST_DEADLINE_DAYS) {
          if (neverNotified && daysRemaining >= -NEVER_NOTIFIED_CATCHUP_WINDOW_DAYS) {
            // SEND-2: thresholds is guaranteed all-finite by adoption time
            // now -- see runReminderPass()'s identical comment.
            threshold = Math.min(...effectiveThresholds);
          } else {
            continue;
          }
        } else {
          threshold = nextDueThreshold(daysRemaining, alreadySent, effectiveThresholds);
          if (threshold === null) continue;
        }

        const wasClaimed = await store.claimTeamsThresholdNotification(env.DB, sub.id, threshold);
        if (!wasClaimed) continue;
        claimed.push({ subscriberId: sub.id, threshold });
        summary.itemsClaimed += 1;
        items.push({ stateName, deadlineDateStr: fmtDate(deadline), daysRemaining });
      }

      if (items.length === 0) continue;

      const underCap = await checkAndCountTeamsAlertSend(env.DB, cap);
      if (!underCap) {
        for (const { subscriberId, threshold } of claimed) {
          await store.unclaimTeamsThresholdNotification(env.DB, subscriberId, threshold);
        }
        summary.errors.push({ firm_id: firm.id, error: "daily send cap reached -- halting further sends today." });
        capReached = true;
        break;
      }

      // AuditLab SLACK-1 (extends to Teams): same decrypt-right-before-use,
      // fail-closed-on-decrypt-failure posture as runSlackAlertPass() above.
      const webhookUrl = firm.teams_webhook_url_iv && env.TOTP_ENCRYPTION_KEY
        ? await decryptSecretAesGcm(firm.teams_webhook_url, firm.teams_webhook_url_iv, firm.id, env.TOTP_ENCRYPTION_KEY)
        : null;
      const text = buildTeamsDigestText(firm.name, items);
      const ok = webhookUrl ? await send(webhookUrl, text) : false;
      if (ok) {
        summary.digestsSent += 1;
      } else {
        for (const { subscriberId, threshold } of claimed) {
          await store.unclaimTeamsThresholdNotification(env.DB, subscriberId, threshold);
        }
        summary.errors.push({ firm_id: firm.id, error: webhookUrl ? "send returned false" : "failed to decrypt webhook URL" });
      }
    } catch (err) {
      for (const { subscriberId, threshold } of claimed) {
        await store
          .unclaimTeamsThresholdNotification(env.DB, subscriberId, threshold)
          .catch((e) => logUnclaimFailure("teams", { firm_id: firm.id, subscriber_id: subscriberId, threshold }, e));
      }
      summary.errors.push({ firm_id: firm.id, error: `unexpected error: ${String(err)}` });
    }
  }

  return summary;
}

// ---------------------------------------------------------------------------
// SMS alerts (2026-08-09, roadmap #22). Same daily-cron trigger, own
// independent pass. Per-SUBSCRIBER (like runReminderPass() above), not
// per-firm like Slack/Teams -- filtered to store.allSmsOptedInConfirmed().
// Reuses the identical threshold-resolution body, the firm-then-subscriber
// reminder_thresholds resolution, and the same demo_locked check, but:
//   - a quiet-hours gate (sms.ts's isWithinSmsQuietHours()) runs FIRST,
//     before any threshold work -- a subscriber outside 8am-9pm their
//     licensing state's approximate local time is skipped entirely this
//     pass, real TCPA requirement, not a style choice.
//   - dedup is via sms_notified_thresholds, INDEPENDENT of reminders_sent
//     and both Slack's/Teams' own tables -- migration 0054's own docstring.
//   - ONE text per newly-due threshold, never batched into a digest like
//     Slack/Teams -- a text is already minimal/single-purpose, batching
//     would only delay urgent per-deadline information for no benefit.
// ---------------------------------------------------------------------------

export interface SmsAlertSummary {
  checked: number;
  itemsClaimed: number;
  sent: number;
  skippedQuietHours: number;
  errors: { subscriber_id: string; error: string }[];
}

export interface RunSmsAlertOptions {
  asOf?: Date;
  /** Injected for tests -- defaults to the real Twilio send. Plain
   * (to, body) shape, not ReminderSendFn -- an SMS has no subject/HTML. */
  send?: (to: string, body: string) => Promise<boolean>;
}

function dailySmsSendCap(env: Env): number {
  return resolveDailySendCap(env.SMS_DAILY_SEND_CAP, DEFAULT_DAILY_SMS_SEND_CAP);
}

function smsBodyFor(stateName: string, deadlineStr: string, daysRemaining: number): string {
  const dp =
    daysRemaining > 0
      ? `in ${daysRemaining} day${daysRemaining !== 1 ? "s" : ""}`
      : daysRemaining === 0
        ? "today"
        : `${-daysRemaining} day${daysRemaining !== -1 ? "s" : ""} ago`;
  return `Deadline-Radar: your ${stateName} CPA renewal is due ${dp} (${deadlineStr}). Reply STOP to opt out.`;
}

export async function runSmsAlertPass(env: Env, opts: RunSmsAlertOptions = {}): Promise<SmsAlertSummary> {
  const asOf = opts.asOf ?? new Date();
  const freshnessToday = opts.asOf ? new Date() : asOf;
  checkDataFreshness(freshnessToday);
  const asOfDay = new Date(Date.UTC(asOf.getUTCFullYear(), asOf.getUTCMonth(), asOf.getUTCDate()));
  const todayIso = asOfDay.toISOString().slice(0, 10);

  const send: (to: string, body: string) => Promise<boolean> =
    opts.send ??
    ((to, body) => {
      if (!env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN || !env.TWILIO_FROM_NUMBER) return Promise.resolve(false);
      return sendSms(env.TWILIO_ACCOUNT_SID, env.TWILIO_AUTH_TOKEN, env.TWILIO_FROM_NUMBER, to, body);
    });

  const firmsById = new Map((await store.listAllFirmsBasicInfo(env.DB)).map((f) => [f.id, f]));
  const cap = dailySmsSendCap(env);

  const summary: SmsAlertSummary = { checked: 0, itemsClaimed: 0, sent: 0, skippedQuietHours: 0, errors: [] };

  const subscribers = await store.allSmsOptedInConfirmed(env.DB);
  let capReached = false;
  for (const sub of subscribers) {
    if (capReached) break;
    summary.checked += 1;

    if (!sub.phone_number) continue; // defensive -- sms_opted_in=1 should always carry a number

    // TCPA quiet hours -- checked before ANY threshold work, same
    // "evaluated at all" gate as snoozed_until below.
    if (!isWithinSmsQuietHours(sub.state_slug, asOf)) {
      summary.skippedQuietHours += 1;
      // SMS-5 (AuditLab, 2026-08-22): for Guam/CNMI this fires every day,
      // permanently (their local hour never falls inside the fixed cron's
      // window) -- same never-read-counter shape SILENT-2 fixed for the
      // grace-period skip. Best-effort, same reasoning as SILENT-2's call.
      try {
        await store.logSilentDrop(env.DB, sub.id, sub.email, sub.state_slug, "sms_unavailable_timezone");
      } catch {
        // See comment above -- never let this fail the pass.
      }
      continue;
    }

    if (sub.snoozed_until && sub.snoozed_until >= todayIso) continue;

    let deadline: Date | null;
    let fields: Record<string, string>;
    try {
      fields = JSON.parse(sub.deadline_fields || "{}");
      deadline =
        sub.deadline_source === store.DEADLINE_SOURCE_USER && sub.user_deadline
          ? new Date(`${sub.user_deadline}T00:00:00Z`)
          : computeSubscriberDeadline(sub.state_slug, fields, asOf);
    } catch (err) {
      summary.errors.push({ subscriber_id: sub.id, error: String(err) });
      continue;
    }
    if (deadline === null) continue;
    const stateName = stateNameForSlug(sub.state_slug);
    if (stateName === null) continue;

    const daysRemaining = Math.round((deadline.getTime() - asOfDay.getTime()) / MS_PER_DAY);
    // Deliberately NOT sub.reminders_sent -- same independence reasoning
    // as runSlackAlertPass()/runTeamsAlertPass() above, from SMS' own
    // dedup table instead.
    const alreadySent = await store.listSmsNotifiedThresholds(env.DB, sub.id);
    const neverNotified = alreadySent.length === 0;

    const firmInfo = sub.firm_id ? firmsById.get(sub.firm_id) ?? null : null;
    let thresholds: number[] = ESCALATION_THRESHOLDS_DAYS;
    if (firmInfo?.reminder_thresholds) {
      try {
        const parsed = JSON.parse(firmInfo.reminder_thresholds);
        if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((v) => Number.isFinite(v))) thresholds = parsed;
      } catch {
        // Same fall-through posture as runReminderPass() above.
      }
    }
    if (sub.reminder_thresholds) {
      try {
        const parsed = JSON.parse(sub.reminder_thresholds);
        if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((v) => Number.isFinite(v))) thresholds = parsed;
      } catch {
        // Same fall-through posture as above.
      }
    }

    let threshold: number | null;
    if (daysRemaining < -GRACE_PERIOD_PAST_DEADLINE_DAYS) {
      if (neverNotified && daysRemaining >= -NEVER_NOTIFIED_CATCHUP_WINDOW_DAYS) {
        // SEND-2: thresholds is guaranteed all-finite by adoption time now
        // -- see runReminderPass()'s identical comment.
        threshold = Math.min(...thresholds);
      } else {
        continue;
      }
    } else {
      threshold = nextDueThreshold(daysRemaining, alreadySent, thresholds);
      if (threshold === null) continue;
    }

    let claimedThreshold = false;
    try {
      // Same AuditLab DEMO-5 reasoning as every other pass -- checked
      // before claiming, without claiming.
      if (firmInfo?.demo_locked) {
        summary.errors.push({ subscriber_id: sub.id, error: "SKIPPED: firm is demo_locked -- no SMS sent from the shared demo account." });
        continue;
      }
      // migration 0079: same "gate the send" posture, synthetic operator
      // test tenant -- never demo_locked itself.
      if (firmInfo?.is_test_tenant) {
        summary.errors.push({ subscriber_id: sub.id, error: "SKIPPED: firm is a test tenant -- no SMS sent." });
        continue;
      }

      // Roadmap #151 Phase 3 (2026-08-10): SAME send-time gate as Slack/
      // Teams, but ONLY for a subscriber attached to a firm -- a firm-less
      // subscriber (firmInfo === null, sub.firm_id IS NULL) has no
      // meaningful signup date or tier to gate on at all, since this
      // feature is a FIRM-tier economics lever and a standalone individual
      // subscriber isn't a firm-billing entity. SMS's own connect step
      // (phone verification) is deliberately left ungated for the same
      // reason -- this is the one and only #151 check for SMS.
      if (firmInfo && !hasValueLineAccess(firmInfo)) {
        summary.errors.push({ subscriber_id: sub.id, error: "SKIPPED: firm no longer has value-line access to multi-channel alerts (downgraded since connecting)." });
        continue;
      }

      const claimed = await store.claimSmsThresholdNotification(env.DB, sub.id, threshold);
      if (!claimed) continue;
      claimedThreshold = true;
      summary.itemsClaimed += 1;

      const underCap = await checkAndCountSmsSend(env.DB, cap);
      if (!underCap) {
        await store.unclaimSmsThresholdNotification(env.DB, sub.id, threshold);
        summary.errors.push({ subscriber_id: sub.id, error: "daily send cap reached -- halting further sends today." });
        capReached = true;
        break;
      }

      const body = smsBodyFor(stateName, fmtDate(deadline), daysRemaining);
      const ok = await send(sub.phone_number, body);
      if (ok) {
        summary.sent += 1;
      } else {
        await store.unclaimSmsThresholdNotification(env.DB, sub.id, threshold);
        summary.errors.push({ subscriber_id: sub.id, error: "send returned false" });
      }
    } catch (err) {
      if (claimedThreshold) {
        await store
          .unclaimSmsThresholdNotification(env.DB, sub.id, threshold)
          .catch((e) => logUnclaimFailure("sms", { subscriber_id: sub.id, threshold }, e));
      }
      summary.errors.push({ subscriber_id: sub.id, error: `unexpected error: ${String(err)}` });
    }
  }

  return summary;
}

// ---------------------------------------------------------------------------
// Firm-wide admin digest (2026-08-10, roadmap #151 Phase 5, "move the value
// line" -- the last of five phases). Same firm-centric daily-digest shape
// as runSlackAlertPass()/runTeamsAlertPass() (own roster scan, own
// threshold resolution, own dedup table, ONE bundled message per firm), but
// delivered by email (like runRuleChangeAlertPass()) rather than a chat
// webhook, since firm.admin_email is always known -- no "connect" step
// exists for this channel the way Slack/Teams need one. Closes the gap
// /for-firms/'s own copy names directly: "the partner who actually carries
// the regulatory risk never sees any of this -- only the individual
// licensee's own inbox gets the reminder."
// ---------------------------------------------------------------------------

export interface AdminDigestAlertSummary {
  firmsChecked: number;
  itemsClaimed: number;
  digestsSent: number;
  errors: { firm_id: string; error: string }[];
}

export interface RunAdminDigestAlertOptions {
  asOf?: Date;
  send?: ReminderSendFn;
}

function dailyAdminDigestSendCap(env: Env): number {
  return resolveDailySendCap(env.ADMIN_DIGEST_DAILY_SEND_CAP, DEFAULT_DAILY_ADMIN_DIGEST_SEND_CAP);
}

export async function runAdminDigestAlertPass(env: Env, opts: RunAdminDigestAlertOptions = {}): Promise<AdminDigestAlertSummary> {
  const asOf = opts.asOf ?? new Date();
  const freshnessToday = opts.asOf ? new Date() : asOf;
  checkDataFreshness(freshnessToday);
  const asOfDay = new Date(Date.UTC(asOf.getUTCFullYear(), asOf.getUTCMonth(), asOf.getUTCDate()));
  const todayIso = asOfDay.toISOString().slice(0, 10);

  const send: ReminderSendFn =
    opts.send ??
    ((to, built) => {
      if (!env.RESEND_API_KEY) return Promise.resolve(false);
      return sendEmail(env.RESEND_API_KEY, to, built, env.EMAIL_ALLOWLIST, env.EMAIL_PREVIEW_LOG_BODY);
    });
  const cap = dailyAdminDigestSendCap(env);
  const staticBase = staticSiteAbsoluteBaseUrl(env);
  const accountSettingsUrl = `${staticBase}/firm-dashboard/#account`;

  const summary: AdminDigestAlertSummary = { firmsChecked: 0, itemsClaimed: 0, digestsSent: 0, errors: [] };

  const firms = await store.listAllFirmsBasicInfo(env.DB);

  let capReached = false;
  for (const firm of firms) {
    if (capReached) break;
    // Every ACTIVE firm is a candidate (no "connect" step like Slack/Teams
    // -- admin_email always exists), so firmsChecked is meaningfully larger
    // here than the chat-channel passes'.
    if (firm.status !== "active") continue;
    summary.firmsChecked += 1;

    // Same AuditLab DEMO-5 reasoning as every other pass -- checked before
    // any claiming, without claiming.
    if (firm.demo_locked) {
      summary.errors.push({ firm_id: firm.id, error: "SKIPPED: firm is demo_locked -- no email sent from the shared demo account." });
      continue;
    }
    // migration 0079: same "gate the send" posture, synthetic operator
    // test tenant -- never demo_locked itself. (This function is currently
    // dead code, see index.ts's own short-circuit comment where it would
    // be called -- kept in sync with the other passes anyway, cheap and
    // correct if it's ever wired back in.)
    if (firm.is_test_tenant) {
      summary.errors.push({ firm_id: firm.id, error: "SKIPPED: firm is a test tenant -- no email sent." });
      continue;
    }

    // Roadmap #151 Phase 5's own send-time gate -- same hasValueLineAccess()
    // check Phase 3 already uses for Slack/Teams/SMS.
    if (!hasValueLineAccess(firm)) {
      summary.errors.push({ firm_id: firm.id, error: "SKIPPED: firm no longer has value-line access to the firm-wide admin digest." });
      continue;
    }

    // Opt-out (migration 0061, on by default for an eligible firm) --
    // checked here, not folded into hasValueLineAccess(), since it's a
    // firm PREFERENCE, not an entitlement.
    if (!firm.admin_digest_enabled) continue;

    // Same AuditLab ALERT-2 reasoning as runRuleChangeAlertPass() -- the one
    // signal that means "stop emailing me" globally, checked before
    // claiming, without claiming.
    if (await store.isPermanentlySuppressed(env.DB, firm.admin_email)) {
      summary.errors.push({ firm_id: firm.id, error: "BLOCKED: admin_email is permanently suppressed -- refusing despite an active account." });
      continue;
    }

    let thresholds: number[] = ESCALATION_THRESHOLDS_DAYS;
    if (firm.reminder_thresholds) {
      try {
        const parsed = JSON.parse(firm.reminder_thresholds);
        if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((v) => Number.isFinite(v))) thresholds = parsed;
      } catch {
        // Same fall-through posture as runReminderPass() above.
      }
    }

    const roster = await store.listFirmLicenses(env.DB, firm.id);
    const items: AdminDigestItem[] = [];
    const claimed: { subscriberId: string; threshold: number }[] = [];

    try {
      for (const sub of roster) {
        if (sub.status !== store.STATUS_CONFIRMED) continue;
        // Same PR6-K fix as runSlackAlertPass()/runTeamsAlertPass() above --
        // kept in sync even though this pass is currently dead code (see
        // this function's own top-of-loop comment), cheap insurance against
        // it being wired back in with the same gap.
        if (sub.paused_at !== null) continue;
        if (sub.snoozed_until && sub.snoozed_until >= todayIso) continue;

        let deadline: Date | null;
        let fields: Record<string, string>;
        try {
          fields = JSON.parse(sub.deadline_fields || "{}");
          deadline =
            sub.deadline_source === store.DEADLINE_SOURCE_USER && sub.user_deadline
              ? new Date(`${sub.user_deadline}T00:00:00Z`)
              : computeSubscriberDeadline(sub.state_slug, fields, asOf);
        } catch (err) {
          summary.errors.push({ firm_id: firm.id, error: `subscriber ${sub.id}: ${String(err)}` });
          continue;
        }
        if (deadline === null) continue;
        const stateName = stateNameForSlug(sub.state_slug);
        if (stateName === null) continue;

        const daysRemaining = Math.round((deadline.getTime() - asOfDay.getTime()) / MS_PER_DAY);
        // Independent of reminders_sent AND every other channel's own dedup
        // table -- see migration 0061's own docstring.
        const alreadySent = await store.listAdminDigestNotifiedThresholds(env.DB, sub.id);
        const neverNotified = alreadySent.length === 0;

        let effectiveThresholds = thresholds;
        if (sub.reminder_thresholds) {
          try {
            const parsed = JSON.parse(sub.reminder_thresholds);
            if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((v) => Number.isFinite(v))) effectiveThresholds = parsed;
          } catch {
            // Same fall-through posture as above.
          }
        }

        let threshold: number | null;
        if (daysRemaining < -GRACE_PERIOD_PAST_DEADLINE_DAYS) {
          if (neverNotified && daysRemaining >= -NEVER_NOTIFIED_CATCHUP_WINDOW_DAYS) {
            // SEND-2: thresholds is guaranteed all-finite by adoption time
            // now -- see runReminderPass()'s identical comment.
            threshold = Math.min(...effectiveThresholds);
          } else {
            continue;
          }
        } else {
          threshold = nextDueThreshold(daysRemaining, alreadySent, effectiveThresholds);
          if (threshold === null) continue;
        }

        const wasClaimed = await store.claimAdminDigestThresholdNotification(env.DB, sub.id, threshold);
        if (!wasClaimed) continue;
        claimed.push({ subscriberId: sub.id, threshold });
        summary.itemsClaimed += 1;
        items.push({ staffLabel: sub.staff_label || sub.email, stateName, daysRemaining });
      }

      // Nothing newly due for this firm -- no email, same "no filler"
      // posture as every other digest pass.
      if (items.length === 0) continue;

      const underCap = await checkAndCountAdminDigestSend(env.DB, cap);
      if (!underCap) {
        for (const { subscriberId, threshold } of claimed) {
          await store.unclaimAdminDigestThresholdNotification(env.DB, subscriberId, threshold);
        }
        summary.errors.push({ firm_id: firm.id, error: "daily send cap reached -- halting further sends today." });
        capReached = true;
        break;
      }

      const built = buildAdminDigestEmail(
        firm.name,
        items,
        accountSettingsUrl,
        adminUnsubscribeUrl(env, firm.admin_unsubscribe_token, "digest")
      );
      const ok = await send(firm.admin_email, built);
      // Orchestrator directive (2026-08-21) + AuditLab DEAD-3: durable audit
      // record of this send ATTEMPT, independent of whether the pass is
      // ever un-paused -- see logAdminDigestSend()'s own docstring for why
      // firm_admin_digest_notified_thresholds (the dedup table above) can't
      // answer "who did we actually email". Logged before the unclaim loop
      // below so a failed send is recorded even though its claims get
      // released. Best-effort, same posture as logReminderSent(): a logging
      // failure must never affect whether this send counts as attempted.
      await store
        .logAdminDigestSend(
          env.DB,
          firm.id,
          firm.admin_email,
          claimed.map((c) => c.threshold),
          claimed.length,
          ok ? "sent" : "failed"
        )
        .catch(() => {});
      if (ok) {
        summary.digestsSent += 1;
      } else {
        for (const { subscriberId, threshold } of claimed) {
          await store.unclaimAdminDigestThresholdNotification(env.DB, subscriberId, threshold);
        }
        summary.errors.push({ firm_id: firm.id, error: "send returned false" });
      }
    } catch (err) {
      for (const { subscriberId, threshold } of claimed) {
        await store
          .unclaimAdminDigestThresholdNotification(env.DB, subscriberId, threshold)
          .catch((e) => logUnclaimFailure("admin-digest", { firm_id: firm.id, subscriber_id: subscriberId, threshold }, e));
      }
      summary.errors.push({ firm_id: firm.id, error: `unexpected error: ${String(err)}` });
    }
  }

  return summary;
}

// ---------------------------------------------------------------------------
// Compliance-news newsletter (roadmap #124, 2026-08-13, Devin: "Good to
// build 2"). A NEW public list (own table, own tokens -- store.ts's
// newsletter_subscribers, migration 0066), unrelated to any subscriber's own
// renewal deadline. Same daily-cron trigger as every other independent pass
// in this file (index.ts's scheduled()), but a MONTHLY-cadence send, not a
// daily one -- gated here, inside the pass itself, on newsletter_digest_state
// (a singleton row), the same "the pass decides its own cadence, not the
// cron dispatcher" shape runDigestPass()'s per-subscriber weekly window
// already uses, just for one shared piece of content instead of N personal
// ones.
//
// Content selection reuses isEmailableRuleChangeEvent() VERBATIM -- the
// exact same safety filter (ENACTED status, not needs_reverification, has a
// real effective_date, upcoming) that already gates the firm rule-change
// admin alert. This pass adds no new judgment about which events are safe
// to assert as fact in an email; it only decides WHICH of the already-safe
// events haven't been reported yet (via last_included_event_ids) and
// whether there's enough real content to justify a send at all -- see
// buildNewsletterDigestEmail()'s own refusal to build an empty issue.
// ---------------------------------------------------------------------------

const NEWSLETTER_DIGEST_MIN_INTERVAL_DAYS = 27;
const NEWSLETTER_DIGEST_MAX_ITEMS = 12;

export interface ComplianceNewsletterSummary {
  dueForSend: boolean;
  candidateEvents: number;
  itemsIncluded: number;
  subscribersChecked: number;
  sent: number;
  errors: { subscriber_id: string; error: string }[];
  skippedReason?: string;
}

function newsletterCap(env: Env): number {
  return resolveDailySendCap(env.NEWSLETTER_DAILY_SEND_CAP, DEFAULT_DAILY_NEWSLETTER_SEND_CAP);
}

export async function runComplianceNewsletterPass(
  env: Env,
  opts: RunReminderOptions = {}
): Promise<ComplianceNewsletterSummary> {
  const send: ReminderSendFn =
    opts.send ??
    ((to, built) => {
      if (!env.RESEND_API_KEY) return Promise.resolve(false);
      return sendEmail(env.RESEND_API_KEY, to, built, env.EMAIL_ALLOWLIST, env.EMAIL_PREVIEW_LOG_BODY);
    });
  const asOf = opts.asOf ?? new Date();

  const summary: ComplianceNewsletterSummary = {
    dueForSend: false,
    candidateEvents: 0,
    itemsIncluded: 0,
    subscribersChecked: 0,
    sent: 0,
    errors: [],
  };

  const state = await store.getNewsletterDigestState(env.DB);
  if (state.last_sent_at) {
    const daysSinceLastSend = (asOf.getTime() - new Date(state.last_sent_at).getTime()) / 86_400_000;
    // SEND-1 (AuditLab, 2026-08-20, orchestrator-approved): this is the one
    // date-derived ordering guard in the codebase that failed OPEN on an
    // unparseable timestamp -- `NaN < 27` is false, so the throttle would
    // silently disengage and re-send the compliance newsletter to every
    // subscriber. Every sibling guard (checkDataFreshness, worstRecordAgeDays)
    // fails CLOSED on purpose; matching that posture here, same as BILL-13's
    // fix to computeProratedRefundCents the same night. Not reachable today
    // (the column is only ever written via nowIso()), same latent status as
    // BILL-13.
    if (!Number.isFinite(daysSinceLastSend) || daysSinceLastSend < NEWSLETTER_DIGEST_MIN_INTERVAL_DAYS) {
      summary.skippedReason = Number.isFinite(daysSinceLastSend)
        ? `not due -- last sent ${daysSinceLastSend.toFixed(1)}d ago, interval is ${NEWSLETTER_DIGEST_MIN_INTERVAL_DAYS}d`
        : `held -- last_sent_at ("${state.last_sent_at}") is unparseable; refusing to send rather than risk a repeat`;
      return summary;
    }
  }
  summary.dueForSend = true;

  let alreadyIncluded: string[];
  try {
    const parsed: unknown = JSON.parse(state.last_included_event_ids);
    alreadyIncluded = Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    alreadyIncluded = [];
  }
  const alreadyIncludedSet = new Set(alreadyIncluded);

  const candidates = upcomingRuleChangeEvents(asOf).filter((e) => !alreadyIncludedSet.has(e.event_id));
  summary.candidateEvents = candidates.length;

  // Never manufacture filler -- a content-free month simply doesn't send,
  // and does NOT update newsletter_digest_state, so the next day's cron
  // tries again rather than waiting a further full interval for nothing.
  if (candidates.length === 0) {
    summary.skippedReason = "due, but no new emailable events since the last issue -- not sending an empty digest";
    return summary;
  }

  const sorted = [...candidates].sort((a, b) => a.effective_date.localeCompare(b.effective_date));
  const selected = sorted.slice(0, NEWSLETTER_DIGEST_MAX_ITEMS);
  const staticBase = staticSiteAbsoluteBaseUrl(env);
  const detailUrl = `${staticBase}/rule-changes/`;

  const items: NewsletterDigestItem[] = [];
  for (const e of selected) {
    // AuditLab-style discipline carried forward: a summary-less event isn't
    // publishable content even if it passed the ENACTED/not-reverification
    // filter above -- summary_public is optional on the underlying type
    // (admin alerts don't require it since the admin already sees full
    // context on the dashboard), but this digest IS the full context a
    // reader gets, so skip rather than print an empty line.
    if (!e.summary_public) continue;
    items.push({
      jurisdiction: stateNameForSlug(e.jurisdiction_slug) ?? e.jurisdiction,
      topic: e.topic ?? "practice/license rule change",
      summary: e.summary_public,
      effectiveDate: e.effective_date || null,
      citation: e.citation ?? null,
      citationUrl: safeHttpUrl(e.citation_url ?? null),
      detailUrl,
    });
  }
  summary.itemsIncluded = items.length;

  if (items.length === 0) {
    summary.skippedReason = "due, had candidate events, but none had a publishable summary -- not sending";
    return summary;
  }

  const cap = newsletterCap(env);
  const subscribers = await store.listConfirmedNewsletterSubscribers(env.DB);
  summary.subscribersChecked = subscribers.length;

  let capReached = false;
  for (const subscriber of subscribers) {
    if (capReached) break;
    try {
      const underCap = await checkAndCountNewsletterSend(env.DB, cap);
      if (!underCap) {
        capReached = true;
        summary.errors.push({ subscriber_id: subscriber.id, error: "SKIPPED: daily newsletter send cap reached." });
        continue;
      }
      const unsubscribeUrl = `${actionBaseUrl(env)}/newsletter/unsubscribe?token=${encodeURIComponent(subscriber.unsubscribe_token)}`;
      const built = buildNewsletterDigestEmail(items, unsubscribeUrl);
      const ok = await send(subscriber.email, built);
      if (ok) {
        summary.sent += 1;
      } else {
        summary.errors.push({ subscriber_id: subscriber.id, error: "send returned false" });
      }
    } catch (err) {
      summary.errors.push({ subscriber_id: subscriber.id, error: `unexpected error: ${String(err)}` });
    }
  }

  // Only mark the issue "sent" if it genuinely was -- a run that hit the
  // cap partway through, or every send call failed, must not advance
  // last_sent_at/last_included_event_ids, so the next day's cron retries
  // the SAME content rather than skipping it forever.
  if (summary.sent > 0) {
    await store.recordNewsletterDigestSent(env.DB, [...alreadyIncluded, ...selected.map((e) => e.event_id)]);
  }

  return summary;
}

// ---------------------------------------------------------------------------
// AuditLab STALE-10 (LOW, 2026-08-21, orchestrator-approved). mobility.ts's
// own staleness guard (isRuleStale()/isFirmRuleStale(), 180-day TTL) is
// correct -- refusing a favorable verdict on genuinely stale data is the
// right behavior -- but all 110 rows in mobility_rules.json/
// firm_mobility_rules.json were verified inside one ~17-day burst, so
// every row would otherwise expire inside one ~17-day window with no
// warning beforehand. This is the pre-expiry half: an internal-only
// operator notice, same INTERNAL_NOTIFY_EMAIL/no-unsubscribe-apparatus
// convention as index.ts's notifyOperatorOfStaleData(), naming which rows
// are about to expire and when.
// ---------------------------------------------------------------------------

// Duplicated rather than imported from index.ts -- same "avoids a
// circular import" precedent STATIC_SITE_ORIGIN above already documents
// (index.ts already imports value exports from this module).
const INTERNAL_NOTIFY_EMAIL = "support@deadline-radar.com";

// How many days a warning fires before a row would otherwise silently
// downgrade to not_verified. Independent of MOBILITY_VERIFICATION_TTL_DAYS
// (the actual TTL, owned by mobility.ts) -- this is the alert's own lead
// time, not a second copy of the guard's own cutoff. Exported (2026-09-23,
// orchestrator ruling) for the same reason GATED_DATASET_STALENESS_*
// below are -- the test suite recomputes an independent expectation from
// this real threshold instead of hardcoding the resulting live-data count.
export const MOBILITY_STALENESS_WARNING_DAYS = 30;

export interface MobilityRowNearingExpiry {
  state: string;
  type: "individual" | "firm";
  daysUntilExpiry: number;
  expiresOn: string;
}

/** Rows whose verification TTL (180 days; 90 for thin-source rows, GUARD-22
 * individual / GUARD-23 firm) will lapse within the next
 * MOBILITY_STALENESS_WARNING_DAYS, sorted soonest-first -- the data half
 * of STALE-10. Already-stale rows (daysUntilExpiry <= 0) are deliberately
 * excluded: those are the guard's own job (isRuleStale()/isFirmRuleStale()
 * already refuse a favorable verdict on them), not this warning's. Reads
 * the bundled JSON directly (same "duplicate the import, don't reach into
 * index.ts's already-built lookup maps" reasoning as everything else in
 * this file) rather than index.ts's MOBILITY_RULES_BY_SLUG/
 * FIRM_MOBILITY_RULES_BY_SLUG. */
export function mobilityRowsNearingExpiry(now: Date): MobilityRowNearingExpiry[] {
  const results: MobilityRowNearingExpiry[] = [];
  // GUARD-22: individual rows expire on their own per-row TTL (90 days for
  // thin-source rows), so the warning has to count down to that same date.
  const consider = (state: string, type: "individual" | "firm", verifiedDateStr: string | null, ttlDays: number) => {
    const ttlMs = ttlDays * 86_400_000;
    if (!verifiedDateStr) return;
    const verified = Date.parse(verifiedDateStr);
    if (Number.isNaN(verified)) return;
    const daysUntilExpiry = Math.ceil((verified + ttlMs - now.getTime()) / 86_400_000);
    if (daysUntilExpiry <= 0 || daysUntilExpiry > MOBILITY_STALENESS_WARNING_DAYS) return;
    results.push({
      state,
      type,
      daysUntilExpiry,
      expiresOn: new Date(verified + ttlMs).toISOString().slice(0, 10),
    });
  };
  for (const raw of (mobilityRulesDataForStaleness.records ?? []) as unknown[]) {
    const row = normalizeMobilityRuleRow(raw);
    if (row) consider(row.state, "individual", row.verified_date, mobilityRuleTtlDays(row));
  }
  for (const raw of Object.values(firmMobilityRulesDataForStaleness as Record<string, unknown>)) {
    const row = normalizeFirmMobilityRuleRow(raw);
    if (row) consider(row.state, "firm", row.verifiedDate, firmRuleTtlDays(row));
  }
  results.sort((a, b) => a.daysUntilExpiry - b.daysUntilExpiry);
  return results;
}

/** The send half. Standing consent-gate directive (Devin, 2026-08-21) --
 * gated behind requireSendApproval() since this is a NEW send pass wired
 * into scheduled(), same mechanism every pass added after that directive
 * must use. No dedicated daily-cap circuit breaker (unlike this file's
 * other 9 passes): this send is already bounded to at most ONE per UTC
 * calendar month by the claim below, far under any daily cap those passes
 * actually need for their much higher per-day volume -- a tenth circuit
 * breaker table would add nothing a monthly dedup doesn't already give.
 * Claim/unclaim-on-failure mirrors notifyOperatorOfStaleData()'s own
 * DROP-3-shaped retry posture, month-keyed instead of day-keyed (see
 * mobility_staleness_alert_log's own migration comment for why). */
export async function runMobilityStalenessAlertPass(env: Env): Promise<void> {
  if (!requireSendApproval(env, "mobilityStalenessAlert")) return;
  const nearing = mobilityRowsNearingExpiry(new Date());
  if (nearing.length === 0) return;
  if (!env.RESEND_API_KEY) return;
  const monthUtc = new Date().toISOString().slice(0, 7);
  const claimed = await store.claimMobilityStalenessAlertForMonth(env.DB, monthUtc);
  if (!claimed) return;
  try {
    const built = buildMobilityStalenessAlertEmail(nearing);
    const ok = await sendEmail(env.RESEND_API_KEY, INTERNAL_NOTIFY_EMAIL, built, env.EMAIL_ALLOWLIST, env.EMAIL_PREVIEW_LOG_BODY);
    if (!ok) {
      await store.unclaimMobilityStalenessAlertForMonth(env.DB, monthUtc);
    }
  } catch (err) {
    // SEC-96: guarded so a failed unclaim can't skip the log line below.
    await store
      .unclaimMobilityStalenessAlertForMonth(env.DB, monthUtc)
      .catch((e) => logUnclaimFailure("mobility-staleness-alert", { month: monthUtc }, e));
    console.log(`[mobility-staleness-alert-cron] error: ${String(err)}`);
  }
}

/** FRESH-3 (AuditLab, 2026-09-12): the structural half of the fix, not just
 * the one-time 74-record re-verification. `cpe_hours.json`, `reinstatement.
 * json`, and `renewal_fees.json` each have their OWN 30-day
 * verified_date/last_verified gate in preship_gate.py (check_cpe_hours_
 * currency/check_reinstatement_currency/check_renewal_fee_currency) --
 * unlike mobility_rules.json's TTL above, a record crossing this bar
 * HARD-BLOCKS ALL SHIPPING, not just one feature's own answer. A batch-
 * verification burst (2026-08-13/08-14) put 74 records on a collision
 * course to go stale within one day of each other, discovered by AuditLab
 * with ~24h notice -- and the very fix for that (re-verifying all 74 in
 * one pass) re-created the same condition at roughly double the size,
 * 157 records due 2026-10-13 (AuditLab's own follow-up finding). This is
 * that dataset's pre-expiry warning, same shape as
 * mobilityRowsNearingExpiry() above but for a 30-day TTL instead of a
 * 180-day one, so the warning window is deliberately much shorter
 * (GATED_DATASET_STALENESS_WARNING_DAYS, not the 30-day
 * MOBILITY_STALENESS_WARNING_DAYS) -- a 30-day heads-up on a 30-day TTL
 * would fire on literally every record, every day. */
// Exported (2026-09-23, orchestrator ruling on decoupling worker.spec.ts's
// hardcoded live-data counts) so the test suite can recompute an
// independent expectation from these SAME thresholds, rather than either
// hardcoding its own copy (a second place to drift) or hardcoding the
// resulting count (which drifted on every legitimate re-verification).
export const GATED_DATASET_STALENESS_THRESHOLD_DAYS = 30;
export const GATED_DATASET_STALENESS_WARNING_DAYS = 7;

export interface GatedDatasetRowNearingExpiry {
  dataset: "cpe_hours" | "reinstatement" | "renewal_fees" | "cpa_deadlines";
  id: string;
  state: string;
  daysUntilExpiry: number;
  expiresOn: string;
}

/** AuditLab STALE-22 (MEDIUM, 2026-09-25): cpa_deadlines is the highest-
 * consequence of the four gated datasets -- deadline.ts's checkDataFreshness()
 * pauses signups AND every outbound send on it, where the other three only
 * block a build (preship_gate.py) -- but was the only one of the four with
 * NO advance warning; its sole signal was notifyOperatorOfStaleData(),
 * called from inside the SAME catch that means sends are already paused.
 * Given the higher consequence, a longer runway than the other three
 * datasets' shared 7-day window: enough that the smallest realistic
 * re-verification batch (a handful of records sharing the oldest
 * last_verified date) is a comfortable ask, not a 3-day scramble. */
export const CPA_DEADLINES_STALENESS_WARNING_DAYS = 14;

/** Mirror of scripts/validity_rule.py is_covered(): a board_confirmed_correspondence record whose Board-named
 * period (basis_valid_through) has not ended and whose last_light_check is <= 90 days old is covered and not
 * warned about. Anything else falls back to the 30-day verified_date clock. */
export const VALIDITY_RULE_LIGHT_CHECK_DAYS = 90;
/** STALE-114 limb 2: mirror of validity_rule.py MAX_PERIOD_DAYS; a period past ~36 months fails closed. */
export const VALIDITY_RULE_MAX_PERIOD_DAYS = 1096;
export function isValidityRuleCovered(raw: Record<string, unknown>, now: Date): boolean {
  if (raw.fee_basis !== "board_confirmed_correspondence") return false;
  const iso = /^\d{4}-\d{2}-\d{2}$/;
  const get = (k: string): number | null => {
    const v = raw[k];
    if (typeof v !== "string" || !iso.test(v)) return null;
    const ms = Date.parse(v);
    // STALE-114 limb 1: round-trip so a rolled date (2026-11-31) is rejected, same as validity_rule.py.
    return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === v ? ms : null;
  };
  const corr = get("basis_correspondence_date"), thru = get("basis_valid_through"), light = get("last_light_check");
  if (corr === null || thru === null || light === null) return false;
  if (thru > corr + VALIDITY_RULE_MAX_PERIOD_DAYS * 86_400_000) return false;
  const today = Date.parse(now.toISOString().slice(0, 10));
  return today <= thru && corr <= light && light <= today && (today - light) / 86_400_000 <= VALIDITY_RULE_LIGHT_CHECK_DAYS;
}

/** Rows whose 30-day staleness bar will trip within their dataset's own
 * warning window, sorted soonest-first, across all four gated datasets
 * combined -- one alert for the shared failure mode (batch-verification
 * bursts), not four near-identical passes. Already-stale rows are excluded
 * -- the gate itself has already refused by then, so this warning exists to
 * make re-verification happen BEFORE that refusal, not after.
 *
 * The gate differs by dataset, which is exactly why cpa_deadlines gets its
 * own longer warning window (AuditLab STALE-22, 2026-09-25): for
 * cpe_hours/reinstatement/renewal_fees the 30-day bar is preship_gate.py's,
 * a build-time failure an operator can't miss. For cpa_deadlines it's
 * deadline.ts's checkDataFreshness(), a RUNTIME guard that pauses signups
 * and every outbound send -- a live customer-facing outage, not a blocked
 * deploy, and the highest-consequence of the four with previously the
 * *weakest* pre-emptive coverage.
 *
 * Reads the bundled JSON directly, same "duplicate the import, don't reach
 * into another module's already-built lookup tables" reasoning as
 * mobilityRowsNearingExpiry() above. `age_days > 30` is what actually goes
 * stale, so the first stale day is `verified + 31 days`, not `verified +
 * 30`. */
export function gatedDatasetRowsNearingExpiry(now: Date): GatedDatasetRowNearingExpiry[] {
  const results: GatedDatasetRowNearingExpiry[] = [];
  const thresholdMs = (GATED_DATASET_STALENESS_THRESHOLD_DAYS + 1) * 86_400_000;
  const consider = (
    dataset: GatedDatasetRowNearingExpiry["dataset"],
    id: unknown,
    state: unknown,
    verifiedDateStr: unknown,
    warningDays: number = GATED_DATASET_STALENESS_WARNING_DAYS
  ) => {
    if (typeof id !== "string" || typeof state !== "string" || typeof verifiedDateStr !== "string") return;
    const verified = Date.parse(verifiedDateStr);
    if (Number.isNaN(verified)) return;
    const daysUntilExpiry = Math.ceil((verified + thresholdMs - now.getTime()) / 86_400_000);
    if (daysUntilExpiry <= 0 || daysUntilExpiry > warningDays) return;
    results.push({ dataset, id, state, daysUntilExpiry, expiresOn: new Date(verified + thresholdMs).toISOString().slice(0, 10) });
  };
  for (const raw of (cpeHoursDataForStaleness.records ?? []) as Record<string, unknown>[]) {
    consider("cpe_hours", raw.id, raw.state, raw.verified_date);
  }
  for (const raw of (reinstatementDataForStaleness.records ?? []) as Record<string, unknown>[]) {
    consider("reinstatement", raw.id, raw.state, raw.last_verified);
  }
  for (const raw of (renewalFeesDataForStaleness.records ?? []) as Record<string, unknown>[]) {
    // Validity rule (scripts/validity_rule.py): official written confirmation of a fixed period is not on the 30-day clock.
    if (isValidityRuleCovered(raw, now)) continue;
    consider("renewal_fees", raw.id, raw.state, raw.verified_date);
  }
  for (const raw of (cpaDataForDripCourse.records ?? []) as Record<string, unknown>[]) {
    consider("cpa_deadlines", raw.id, raw.state, raw.last_verified, CPA_DEADLINES_STALENESS_WARNING_DAYS);
  }
  results.sort((a, b) => a.daysUntilExpiry - b.daysUntilExpiry);
  return results;
}

/** The send half. New pass added after the standing consent-gate directive
 * (Devin, 2026-08-21) -- gated behind requireSendApproval() like every pass
 * added since. Approved in production: the send_approval_presence ledger
 * row for 2026-10-10 18:00:07Z shows gatedDatasetStalenessAlert=1 (AuditLab
 * STALE-86). SEND_APPROVED_PASSES is write-only, so re-check that ledger
 * (the query is in index.ts scheduled(), "Send-approval presence
 * diagnostic") rather than .dev.vars before assuming either way. DAY-keyed dedup (not month-keyed like
 * runMobilityStalenessAlertPass() above) -- see the migration's own
 * comment for why a 7-day warning window needs a daily, not monthly, nag. */
export async function runGatedDatasetStalenessAlertPass(env: Env): Promise<void> {
  if (!requireSendApproval(env, "gatedDatasetStalenessAlert")) return;
  const nearing = gatedDatasetRowsNearingExpiry(new Date());
  if (nearing.length === 0) return;
  if (!env.RESEND_API_KEY) return;
  const dayUtc = new Date().toISOString().slice(0, 10);
  const claimed = await store.claimGatedDatasetStalenessAlertForDay(env.DB, dayUtc);
  if (!claimed) return;
  try {
    const built = buildGatedDatasetStalenessAlertEmail(nearing);
    const ok = await sendEmail(env.RESEND_API_KEY, INTERNAL_NOTIFY_EMAIL, built, env.EMAIL_ALLOWLIST, env.EMAIL_PREVIEW_LOG_BODY);
    if (!ok) {
      await store.unclaimGatedDatasetStalenessAlertForDay(env.DB, dayUtc);
    }
  } catch (err) {
    // SEC-96: guarded so a failed unclaim can't skip the log line below.
    await store
      .unclaimGatedDatasetStalenessAlertForDay(env.DB, dayUtc)
      .catch((e) => logUnclaimFailure("gated-dataset-staleness-alert", { day: dayUtc }, e));
    console.log(`[gated-dataset-staleness-alert-cron] error: ${String(err)}`);
  }
}

/**
 * AuditLab BILL-17 (MEDIUM, 2026-09-09), migration 0076. The recurring half
 * of the fix -- scripts/check_stripe_price_reconciliation.py already did
 * the one-time reconciliation (offline, run by hand; PASS as of 2026-09-09,
 * every configured price matched tiers.ts exactly), but nothing previously
 * ran it automatically, so a later dashboard edit or a repointed
 * STRIPE_PRICE_FIRM_* secret would desync silently -- every existing gate
 * (preship_gate.py's check_pricing_matches_tiers()) only ever compares HTML
 * to tiers.ts, never to Stripe. This is that check, wired into the nightly
 * cron: GET each configured FIRM_TIERS price, compare unit_amount/currency/
 * recurring.interval/active against what the site advertises, and alert if
 * any diverge. Standing consent-gate directive (Devin, 2026-08-21) -- the
 * alert email is gated behind requireSendApproval() since this is a NEW send
 * pass; the read-only detection + log runs regardless (BILL-44). Month-keyed
 * dedup (not daily), same reasoning as mobility staleness: a price desync
 * is a slow-moving config-drift signal, not something needing a daily nag
 * once known. An unset price env var is a MISMATCH wherever /pricing/
 * advertises that price (every annual tier and the annual per-seat add-on;
 * every monthly id while MONTHLY_BILLING_ENABLED) -- checkout for it would
 * 503 (BILL-45). Only an unset monthly id with monthly billing off is
 * "not configured" and skipped. scripts/check_stripe_price_reconciliation.py
 * applies the same rule (BILL-47). Every run's outcome is retained as a D1
 * row (BILL-46, store.recordStripePriceParityOutcome).
 */
/**
 * BILL-24 (SecurityLab, LOW, confirmed by AuditLab, 2026-10-03): a stable
 * hash of the CURRENT mismatch set's content, used as half of the dedup
 * key in claimStripePriceParityAlertForMonth() below -- see that
 * function's own docstring for why month-alone was the bug. `checks`
 * iterates FIRM_TIERS in a fixed order every run, so `mismatches` is
 * already deterministically ordered; this just needs to be a stable
 * string encoding of envVar+problems, not a cryptographic property --
 * reuses store.hashToken() (plain SHA-256) rather than inventing a new
 * hash primitive for a non-secret dedup key.
 */
async function buildStripePriceParityMismatchSignature(
  mismatches: { envVar: string; problems: string[] }[]
): Promise<string> {
  const content = mismatches.map((m) => `${m.envVar}:${m.problems.join("|")}`).join(";");
  return store.hashToken(content);
}

export async function runStripePriceParityAlertPass(env: Env): Promise<void> {
  // BILL-44 (AuditLab, MEDIUM, 2026-10-24): the approval gate used to be
  // this function's first line, so with stripePriceParityAlert unset in
  // SEND_APPROVED_PASSES (true on every recorded day) the Stripe comparison
  // never ran and the skip logged nothing -- "ran clean" and "never ran"
  // looked identical. Detection is read-only Stripe GETs and sends nothing,
  // so it always runs and always logs its outcome; requireSendApproval()
  // now gates only the email, below.
  //
  // BILL-46 (SecurityLab, MEDIUM, 2026-10-24): those log lines are not
  // retained anywhere, so every exit below also records its outcome as a D1
  // row. A write failure is logged, never thrown, so it can't block the send.
  const retain = async (summary: string): Promise<void> => {
    try {
      await store.recordStripePriceParityOutcome(env.DB, new Date().toISOString().slice(0, 10), summary);
    } catch (err) {
      console.log(`[stripe-price-parity-cron] outcome record error: ${String(err)}`);
    }
  };
  if (!env.STRIPE_SECRET_KEY) {
    console.log("[stripe-price-parity-cron] STRIPE_SECRET_KEY unset -- parity check skipped");
    await retain("outcome=skipped_no_stripe_key");
    return;
  }
  // AuditLab BILL-67 (MEDIUM, 2026-11-12): every other retain() is at a
  // terminal exit, after up to 10 Stripe round-trips. A run cut short in
  // between (waitUntil ended) wrote nothing, so 11-11 read the same as
  // "never ran". Same-day id, so any terminal exit below overwrites this;
  // a row left at "started" means the run began and never finished.
  await retain("outcome=started");

  // PR6-A (AuditLab, 2026-10-02, HOLD on a2a9471b4): stripePriceIdForTier()'s
  // new `interval` parameter defaults to "annual" so every PRE-PR6 call
  // site stays byte-identical -- which is exactly what made this loop
  // (unchanged in that commit) silently narrower than its real subject
  // matter without a line of it changing: it guarded 4 prices when PR6
  // shipped 10. Built as one flat list of checks -- 4 tiers x 2 intervals,
  // plus the 2 per-seat add-on prices -- so a future tier or interval
  // addition is one more entry here, not a parallel loop to remember.
  const checks: { envVar: string; label: string; priceId: string | null; expectedUsd: number; expectedInterval: "year" | "month" }[] = [];
  for (const tier of FIRM_TIERS) {
    const envBase = `STRIPE_PRICE_FIRM_${tier.planTier.replace(/^firm_/, "").toUpperCase()}`;
    checks.push({ envVar: envBase, label: `${tier.label} (annual)`, priceId: stripePriceIdForTier(env, tier.planTier, "annual"), expectedUsd: tier.priceUsd, expectedInterval: "year" });
    checks.push({ envVar: `${envBase}_MONTHLY`, label: `${tier.label} (monthly)`, priceId: stripePriceIdForTier(env, tier.planTier, "monthly"), expectedUsd: tier.monthlyPriceUsd, expectedInterval: "month" });
  }
  checks.push({ envVar: "STRIPE_PRICE_PER_SEAT_ADDON_ANNUAL", label: "Per-seat add-on (annual)", priceId: stripePriceIdForPerSeatAddon(env, "annual"), expectedUsd: PER_SEAT_ADDON_ANNUAL_USD, expectedInterval: "year" });
  checks.push({ envVar: "STRIPE_PRICE_PER_SEAT_ADDON_MONTHLY", label: "Per-seat add-on (monthly)", priceId: stripePriceIdForPerSeatAddon(env, "monthly"), expectedUsd: PER_SEAT_ADDON_MONTHLY_USD, expectedInterval: "month" });

  const mismatches: { envVar: string; label: string; expectedUsd: number; expectedInterval: "year" | "month"; problems: string[] }[] = [];
  // BILL-45 (AuditLab, MEDIUM, 2026-10-24): the clean-run line used to print
  // checks.length, a constant 10, however many prices were actually fetched
  // -- so "10 checked" read the same whether 10 or 6 were compared. Count
  // and name what really happened instead.
  let compared = 0;
  const notConfigured: string[] = [];
  for (const check of checks) {
    const { envVar, label, priceId, expectedUsd, expectedInterval } = check;
    if (!priceId) {
      if (envVar.startsWith("STRIPE_PRICE_PER_SEAT_ADDON_")) {
        // AuditLab BILL-56 (2026-10-26): neither add-on is offered. Tier
        // caps are 5/10/20/35 and no seat cap anywhere exceeds the top
        // tier's 35, so firmTierForSeatCount() always finds a tier,
        // checkout's extraSeats is always 0 and no request reaches the
        // add-on line item (BILL-52/54). Any cap above 35 that isn't the
        // top FIRM_TIERS entry (e.g. one written straight to D1) would make
        // extraSeats > 0 reachable: a 503 at checkout, silent here. And
        // /pricing/ no longer advertises a per-seat rate (BILL-55, see the
        // i18n.py "pricing.card_more_detail" comment). OVER-2 (2026-10-09)
        // made the annual id a MISMATCH on the premise that /pricing/
        // advertised it; that premise is gone. Checked before the
        // MONTHLY_BILLING_ENABLED arm so the monthly add-on, unoffered for
        // the same reason, is not reported as a monthly-checkout 503.
        notConfigured.push(envVar);
      } else if (MONTHLY_BILLING_ENABLED && envVar.endsWith("_MONTHLY")) {
        // SecurityLab BLOCK-1 (2026-10-07): with MONTHLY_BILLING_ENABLED the
        // UI offers Monthly unconditionally, so an unset monthly price id is
        // a 503 at purchase time, not "not configured in this environment".
        mismatches.push({ envVar, label, expectedUsd, expectedInterval, problems: [`env var unset while MONTHLY_BILLING_ENABLED -- the site offers monthly but checkout would 503`] });
      } else if (expectedInterval === "year") {
        // BILL-45: the 4 annual tier prices are the primary purchase path and
        // /pricing/ advertises every one unconditionally, so OVER-2's argument
        // applies to them too -- an unset id is a 503 at checkout, not
        // "not configured".
        mismatches.push({ envVar, label, expectedUsd, expectedInterval, problems: [`env var unset while /pricing/ advertises this tier -- checkout for it would 503`] });
      } else {
        notConfigured.push(envVar); // monthly id with monthly billing off -- not offered, not a mismatch
      }
      continue;
    }
    let price;
    try {
      price = await fetchStripePrice(env.STRIPE_SECRET_KEY, priceId);
    } catch (err) {
      mismatches.push({ envVar, label, expectedUsd, expectedInterval, problems: [`fetch failed: ${String(err)}`] });
      continue;
    }
    if (!price) {
      mismatches.push({ envVar, label, expectedUsd, expectedInterval, problems: [`price id ${priceId} not found or rejected by Stripe -- checkout for this price would fail`] });
      continue;
    }
    compared++;
    const problems: string[] = [];
    const expectedCents = Math.round(expectedUsd * 100);
    if (price.unitAmount !== expectedCents) {
      problems.push(`unit_amount=${price.unitAmount ?? "null"} (expected ${expectedCents}, i.e. $${expectedUsd})`);
    }
    if (price.currency !== "usd") {
      problems.push(`currency=${price.currency ?? "null"} (expected "usd")`);
    }
    if (price.recurringInterval !== expectedInterval) {
      problems.push(`recurring.interval=${price.recurringInterval ?? "null"} (expected "${expectedInterval}")`);
    }
    if (!price.active) {
      problems.push(`active=false -- Stripe would refuse a checkout using this price entirely`);
    }
    // BILL-23 (SecurityLab, MEDIUM, confirmed by AuditLab, 2026-10-03):
    // interval_count=3 on a "month" price bills quarterly, passing every
    // check above clean while charging 1/3 as often.
    if (price.recurringIntervalCount !== EXPECTED_PRICE_INTERVAL_COUNT) {
      problems.push(`recurring.interval_count=${price.recurringIntervalCount ?? "null"} (expected ${EXPECTED_PRICE_INTERVAL_COUNT})`);
    }
    // BILL-23b: only the per-seat add-on prices are sent with a line-item
    // quantity (stripe.ts), which a "metered" price does not accept the
    // same way a "licensed" one does -- asserted on all prices uniformly.
    if (price.usageType !== EXPECTED_PRICE_USAGE_TYPE) {
      problems.push(`recurring.usage_type=${price.usageType ?? "null"} (expected "${EXPECTED_PRICE_USAGE_TYPE}")`);
    }
    if (problems.length > 0) {
      mismatches.push({ envVar, label, expectedUsd, expectedInterval, problems });
    }
  }

  const counts = `compared=${compared},checks=${checks.length},mismatches=${mismatches.length},mismatched=${mismatches.map((m) => m.envVar).join("|")},not_configured=${notConfigured.join("|")}`;
  if (mismatches.length === 0) {
    const skipped = notConfigured.length > 0 ? ` -- not configured, skipped: ${notConfigured.join(", ")}` : "";
    console.log(`[stripe-price-parity-cron] ${compared} of ${checks.length} price(s) checked, 0 mismatches${skipped}`);
    await retain(`outcome=clean,${counts}`);
    return;
  }
  if (!requireSendApproval(env, "stripePriceParityAlert")) {
    console.log(`[stripe-price-parity-cron] ${mismatches.length} mismatch(es) found but stripePriceParityAlert not in SEND_APPROVED_PASSES -- not alerting: ${JSON.stringify(mismatches)}`);
    await retain(`outcome=mismatch_unapproved,${counts}`);
    return;
  }
  if (!env.RESEND_API_KEY) {
    console.log(`[stripe-price-parity-cron] ${mismatches.length} mismatch(es) found but RESEND_API_KEY unset -- cannot alert: ${JSON.stringify(mismatches)}`);
    await retain(`outcome=mismatch_no_resend,${counts}`);
    return;
  }
  const monthUtc = new Date().toISOString().slice(0, 7);
  // BILL-24 (SecurityLab, LOW, confirmed by AuditLab, 2026-10-03): the
  // claim used to be keyed on `monthUtc` alone, so the FIRST mismatch of
  // a month claimed the whole month and a different, later mismatch sent
  // nothing. Signing the current mismatch SET's content means a changed
  // set claims its own row (and alerts), while an unchanged, persistently
  // -failing set still claims the same row it already has (still at most
  // one send per month for the SAME problem -- the original intent).
  const mismatchSignature = await buildStripePriceParityMismatchSignature(mismatches);
  const claimed = await store.claimStripePriceParityAlertForMonth(env.DB, monthUtc, mismatchSignature);
  if (!claimed) {
    await retain(`outcome=mismatch_already_alerted_this_month,${counts}`);
    return;
  }
  try {
    const built = buildStripePriceParityAlertEmail(mismatches);
    const ok = await sendEmail(env.RESEND_API_KEY, INTERNAL_NOTIFY_EMAIL, built, env.EMAIL_ALLOWLIST, env.EMAIL_PREVIEW_LOG_BODY);
    if (!ok) {
      await store.unclaimStripePriceParityAlertForMonth(env.DB, monthUtc, mismatchSignature);
    }
    await retain(`outcome=${ok ? "alert_sent" : "alert_send_failed"},${counts}`);
  } catch (err) {
    // SEC-96: guarded so a failed unclaim can't skip the log line or the
    // retain() below.
    await store
      .unclaimStripePriceParityAlertForMonth(env.DB, monthUtc, mismatchSignature)
      .catch((e) => logUnclaimFailure("stripe-price-parity-alert", { month: monthUtc }, e));
    console.log(`[stripe-price-parity-cron] error: ${String(err)}`);
    await retain(`outcome=alert_error,${counts}`);
  }
}

// ---------------------------------------------------------------------------
// Roster-pause reconciliation + notices (PR6-B, migration 0086/0087,
// 2026-10-02, Devin's ruling via orchestrator). The trial seat cap is 35,
// not unlimited -- a firm can still end up over its own non-trial free/paid
// cap once the trial lapses unpaid. Two SEPARATE passes, deliberately:
//
//   runRosterPauseReconciliationPass() -- pure state maintenance, no email,
//     no consent gate needed (nothing is communicated to anyone). Ensures
//     a firm that never logs back into the dashboard still gets its
//     over-cap roster paused (store.ts's reconcileRosterPauseState() also
//     runs lazily on dashboard load and on checkout webhook, but a firm
//     that does neither still needs this to actually stop sending
//     reminders for staff beyond its cap -- see allConfirmedActive()'s
//     own comment for why the reminder cron trusts paused_at being
//     already correct by the time IT runs, rather than reconciling itself).
//
//   runTrialEndingAlertPass() -- the two real customer emails ("ends soon",
//     "has ended, N paused"). Gated behind requireSendApproval() per the
//     standing consent-gate directive, same as every pass added after it.
// ---------------------------------------------------------------------------

export interface RosterPauseReconciliationSummary {
  firmsChecked: number;
  errors: { firm_id: string; error: string }[];
}

export async function runRosterPauseReconciliationPass(env: Env): Promise<RosterPauseReconciliationSummary> {
  const summary: RosterPauseReconciliationSummary = { firmsChecked: 0, errors: [] };
  // preship_gate.py's check_send_pass_consent_gate_coverage() requires
  // EVERY dispatched run*Pass to call requireSendApproval() or be
  // explicitly grandfathered -- no exception for "this one sends no
  // email." Used here as a generic "may this pass run at all" switch,
  // not specifically a send gate: pausing a real firm's reminders is a
  // consequential behavior change in its own right, and holding it
  // behind the same explicit go/no-go as every other new automated
  // action is the more conservative reading of the standing directive,
  // not a weaker one.
  if (!requireSendApproval(env, "rosterPauseReconciliation")) return summary;
  const firmIds = await store.listFirmIdsWithLapsedTrial(env.DB, new Date().toISOString());
  for (const firmId of firmIds) {
    summary.firmsChecked += 1;
    try {
      await store.reconcileRosterPauseState(env.DB, firmId);
    } catch (err) {
      summary.errors.push({ firm_id: firmId, error: String(err) });
    }
  }
  return summary;
}

export interface TrialEndingAlertSummary {
  endingSoonChecked: number;
  endingSoonSent: number;
  pausedChecked: number;
  pausedSent: number;
  errors: { firm_id: string; error: string }[];
}

export interface TrialEndingNoticeSummary {
  checked: number;
  sent: number;
  errors: { firm_id: string; error: string }[];
}

export interface RunTrialEndingNoticeOptions {
  now?: Date;
  send?: ReminderSendFn;
}

/**
 * TRIAL-3 (Devin OK on option (a), 2026-10-09): warn a firm BEFORE its 14-day
 * trial ends even when its roster is at or under the free cap -- the group
 * runTrialEndingAlertPass() skips on purpose (that pass is about over-cap
 * rosters being paused). The two passes are disjoint on rosterCount vs freeCap
 * and share ONE once-per-trial marker (claimTrialEndingSoonNotice), so a firm
 * can never receive both. Built DARK: gated by requireSendApproval(
 * "trialEndingNotice"), a name that is not in any SEND_APPROVED_PASSES value;
 * the exact email text needs Devin's consent before it is added (standing
 * no-new-send-triggers policy).
 */
export async function runTrialEndingNoticePass(env: Env, opts: RunTrialEndingNoticeOptions = {}): Promise<TrialEndingNoticeSummary> {
  const now = opts.now ?? new Date();
  const summary: TrialEndingNoticeSummary = { checked: 0, sent: 0, errors: [] };
  if (!requireSendApproval(env, "trialEndingNotice")) return summary;

  const send: ReminderSendFn =
    opts.send ??
    ((to, built) => {
      if (!env.RESEND_API_KEY) return Promise.resolve(false);
      return sendEmail(env.RESEND_API_KEY, to, built, env.EMAIL_ALLOWLIST, env.EMAIL_PREVIEW_LOG_BODY);
    });
  const staticBase = staticSiteAbsoluteBaseUrl(env);
  const dashboardUrl = `${staticBase}/firm-dashboard/#account`;
  const pricingUrl = `${staticBase}/pricing/`;

  const windowEnd = new Date(now.getTime() + TRIAL_ENDING_SOON_WARNING_DAYS * 86_400_000);
  const endingSoon = await store.listFirmsForTrialEndingSoonNotice(env.DB, now.toISOString(), windowEnd.toISOString());
  for (const firm of endingSoon) {
    // Filtered at the SQL layer too; checked again here (DEMO-EMAIL gate wants a live guard in the sending function's own body).
    if (firm.demo_locked || firm.is_test_tenant) continue;
    // A firm that already pays has no trial to warn about (same truthiness the dashboard banner uses).
    if (checkPaidFeatureAccess(firm).allowed) continue;
    summary.checked += 1;
    try {
      const rosterCount = await store.countFirmLicenses(env.DB, firm.id);
      const freeCap = seatCapForFirmTier(firm.plan_tier, firm.created_at);
      if (rosterCount > freeCap) continue; // over cap: runTrialEndingAlertPass() owns that email
      const trialEndsAtMs = Date.parse(firm.trial_ends_at ?? "");
      const daysRemaining = Math.max(1, Math.ceil((trialEndsAtMs - now.getTime()) / 86_400_000));
      const claimed = await store.claimTrialEndingSoonNotice(env.DB, firm.id);
      if (!claimed) continue;
      const built = buildTrialEndingNoticeEmail({ firmName: firm.name, daysRemaining, freeCap, pricingUrl, dashboardUrl });
      const ok = await send(firm.admin_email, built);
      if (ok) summary.sent += 1;
      else summary.errors.push({ firm_id: firm.id, error: "send returned false" });
    } catch (err) {
      summary.errors.push({ firm_id: firm.id, error: String(err) });
    }
  }
  return summary;
}

export interface RunTrialEndingAlertOptions {
  now?: Date;
  send?: ReminderSendFn;
}

// PR6-B spec: "before day 14" -- a 3-day warning window, same order of
// magnitude as the other pre-expiry warnings in this file (mobility
// staleness, gated-dataset staleness) rather than inventing a new constant
// class for one feature.
const TRIAL_ENDING_SOON_WARNING_DAYS = 3;

export async function runTrialEndingAlertPass(env: Env, opts: RunTrialEndingAlertOptions = {}): Promise<TrialEndingAlertSummary> {
  const now = opts.now ?? new Date();
  const summary: TrialEndingAlertSummary = { endingSoonChecked: 0, endingSoonSent: 0, pausedChecked: 0, pausedSent: 0, errors: [] };
  if (!requireSendApproval(env, "trialEndingAlert")) return summary;

  const send: ReminderSendFn =
    opts.send ??
    ((to, built) => {
      if (!env.RESEND_API_KEY) return Promise.resolve(false);
      return sendEmail(env.RESEND_API_KEY, to, built, env.EMAIL_ALLOWLIST, env.EMAIL_PREVIEW_LOG_BODY);
    });
  const staticBase = staticSiteAbsoluteBaseUrl(env);
  const dashboardUrl = `${staticBase}/firm-dashboard/#account`;

  const windowEnd = new Date(now.getTime() + TRIAL_ENDING_SOON_WARNING_DAYS * 86_400_000);
  const endingSoon = await store.listFirmsForTrialEndingSoonNotice(env.DB, now.toISOString(), windowEnd.toISOString());
  for (const firm of endingSoon) {
    summary.endingSoonChecked += 1;
    // Same AuditLab DEMO-5 reasoning as every other pass -- already
    // filtered at the SQL layer (listFirmsForTrialEndingSoonNotice()'s
    // own WHERE clause), checked again here too (DEMO-EMAIL gate wants a
    // live guard in the sending function's own body, not just upstream).
    if (firm.demo_locked || firm.is_test_tenant) continue;
    try {
      const rosterCount = await store.countFirmLicenses(env.DB, firm.id);
      const freeCap = seatCapForFirmTier(firm.plan_tier, firm.created_at);
      if (rosterCount <= freeCap) continue; // not actually over cap -- nothing to warn about
      const trialEndsAtMs = Date.parse(firm.trial_ends_at ?? "");
      const daysRemaining = Math.max(1, Math.ceil((trialEndsAtMs - now.getTime()) / 86_400_000));
      const claimed = await store.claimTrialEndingSoonNotice(env.DB, firm.id);
      if (!claimed) continue;
      const built = buildTrialEndingSoonEmail({ firmName: firm.name, daysRemaining, rosterCount, freeCap, dashboardUrl });
      const ok = await send(firm.admin_email, built);
      if (ok) summary.endingSoonSent += 1;
      else summary.errors.push({ firm_id: firm.id, error: "send returned false" });
    } catch (err) {
      summary.errors.push({ firm_id: firm.id, error: String(err) });
    }
  }

  const paused = await store.listFirmsForRosterPausedNotice(env.DB, now.toISOString());
  for (const firm of paused) {
    summary.pausedChecked += 1;
    if (firm.demo_locked || firm.is_test_tenant) continue;
    try {
      // Reconciles first -- this pass may run before
      // runRosterPauseReconciliationPass() does on the same tick, and the
      // notice must reflect the REAL post-reconciliation state, not a
      // stale pre-reconciliation roster.
      const roster = await store.reconcileRosterPauseState(env.DB, firm.id);
      // Counted in PEOPLE, same unit as the cap (seat_usage.ts): the email says
      // "staff", so a person with several state lines is one, and firm-entity
      // lines (which use no seat and are never paused by default) are not staff.
      const activePeople = new Set(computeSeatUsage(roster.filter((r) => r.paused_at === null)).linesByPerson.keys());
      const pausedPeopleOnly = [...computeSeatUsage(roster.filter((r) => r.paused_at !== null)).linesByPerson.keys()].filter(
        (k) => !activePeople.has(k)
      );
      const pausedCount = pausedPeopleOnly.length;
      if (pausedCount === 0) continue; // trial lapsed but never went over cap -- no notice needed
      const activeCount = activePeople.size;
      const claimed = await store.claimRosterPausedNotice(env.DB, firm.id);
      if (!claimed) continue;
      const built = buildRosterPausedEmail({ firmName: firm.name, pausedCount, activeCount, dashboardUrl });
      const ok = await send(firm.admin_email, built);
      if (ok) summary.pausedSent += 1;
      else summary.errors.push({ firm_id: firm.id, error: "send returned false" });
    } catch (err) {
      summary.errors.push({ firm_id: firm.id, error: String(err) });
    }
  }

  return summary;
}

// ---------------------------------------------------------------------------
// AuditLab (2026-08-31, Devin's "get to 100%" latency-monitoring directive).
// Confirmed the assistant chat endpoint sits in a ~15-18s steady state
// (recurring, not a one-off, across independent samples). AuditLab's own
// charter is read-only measurement -- this is the persistent-in-prod half
// they can't build themselves: read what handleAssistantChat has been
// logging (index.ts's logAssistantChatLatency call), and alert only on a
// real departure from that known baseline.
// ---------------------------------------------------------------------------

/** AuditLab's own recommended thresholds (2026-08-31): set well above the
 * known ~15-18s steady state specifically so routine variance never trips
 * them, but a real stall or creeping p95 does. 30s max = halfway to the
 * 60s client-side / 120s droplet subprocess timeout -- the shape of a real
 * hang, not a slow-but-real answer. */
const ASSISTANT_LATENCY_ALERT_P95_MS = 25_000;
const ASSISTANT_LATENCY_ALERT_MAX_MS = 30_000;

/** How far back to look for samples on each daily check. 24h (not "since
 * last run") so a single day's cron tick sees a full day of traffic
 * regardless of exactly when in the day it fires. */
const ASSISTANT_LATENCY_LOOKBACK_HOURS = 24;

/** MON-5 (2026-09-02): the send is retried with backoff. On 2026-09-02 a
 * SINGLE transient SendGrid 4xx dropped the whole day's only alert -- and
 * because the payload is fixed and always valid, a failure is far more
 * likely transient (a momentary rate-limit/5xx-shaped rejection) than a
 * permanent client error, so bounded retries are worth it. Double-send
 * risk is bounded and accepted: a RECEIVED non-2xx delivered nothing, so
 * retrying it cannot duplicate; only the 10s-timeout / network-drop path
 * (POST possibly transmitted, no response seen) can produce a duplicate --
 * and this is an INTERNAL alert to support@, where a duplicate beats the
 * silent drop it replaces. Backoff is BACKOFF_MS * attempt (2s, then 4s)
 * -- ~6s worst case, trivial inside a once-daily cron's waitUntil. */
const ASSISTANT_LATENCY_ALERT_SEND_ATTEMPTS = 3;
const ASSISTANT_LATENCY_ALERT_SEND_BACKOFF_MS = 2_000;

/** Test seam (same injection shape as RunSmsAlertOptions): `send` overrides
 * the real SendGrid call, `sleep` the backoff wait, so retry behaviour is
 * exercised deterministically without real timers or fetch. Kept as a named
 * type (not inlined in the signature) so preship_gate.py's CONSENT-GATE
 * parser, which reads the pass body from `export async function X(...)`, still
 * finds the requireSendApproval() call below. */
export interface RunAssistantLatencyAlertOptions {
  send?: (built: ReturnType<typeof buildAssistantLatencyAlertEmail>) => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
}

export async function runAssistantLatencyAlertPass(
  env: Env,
  opts: RunAssistantLatencyAlertOptions = {}
): Promise<void> {
  if (!requireSendApproval(env, "assistantLatencyAlert")) return;
  const nowSeconds = Math.floor(Date.now() / 1000);
  const stats = await store.recentAssistantChatLatencyStats(env.DB, nowSeconds, ASSISTANT_LATENCY_LOOKBACK_HOURS * 3600);
  if (stats.n === 0 || stats.p95Ms === null || stats.maxMs === null) return;
  const breached = stats.p95Ms > ASSISTANT_LATENCY_ALERT_P95_MS || stats.maxMs > ASSISTANT_LATENCY_ALERT_MAX_MS;
  if (!breached) return;
  if (!env.RESEND_API_KEY) return;
  const apiKey = env.RESEND_API_KEY;
  const send =
    opts.send ?? ((built: ReturnType<typeof buildAssistantLatencyAlertEmail>) => sendEmail(apiKey, INTERNAL_NOTIFY_EMAIL, built, env.EMAIL_ALLOWLIST, env.EMAIL_PREVIEW_LOG_BODY));
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const dayUtc = new Date().toISOString().slice(0, 10);
  const claimed = await store.claimAssistantLatencyAlertForToday(env.DB, dayUtc);
  if (!claimed) return;
  try {
    const built = buildAssistantLatencyAlertEmail({
      n: stats.n,
      p95Ms: stats.p95Ms,
      maxMs: stats.maxMs,
      p95ThresholdMs: ASSISTANT_LATENCY_ALERT_P95_MS,
      maxThresholdMs: ASSISTANT_LATENCY_ALERT_MAX_MS,
      lookbackHours: ASSISTANT_LATENCY_LOOKBACK_HOURS,
    });
    let ok = false;
    for (let attempt = 1; attempt <= ASSISTANT_LATENCY_ALERT_SEND_ATTEMPTS; attempt++) {
      ok = await send(built);
      if (ok) break;
      // MON-5: was a SILENT single failure. Name each failed attempt (the
      // status+body are in sendEmail's own [resend-fail] line).
      console.log(
        `[assistant-latency-alert-cron] send attempt ${attempt}/${ASSISTANT_LATENCY_ALERT_SEND_ATTEMPTS} failed`
      );
      if (attempt < ASSISTANT_LATENCY_ALERT_SEND_ATTEMPTS) {
        await sleep(ASSISTANT_LATENCY_ALERT_SEND_BACKOFF_MS * attempt);
      }
    }
    if (ok) {
      await store.resolveAssistantLatencyAlertForToday(env.DB, dayUtc, "sent");
    } else {
      // MON-6 (AuditLab, 2026-09-09): used to be a bare unclaim (DELETE) with
      // no log at all -- the day's only alert vanished silently, and the
      // cron is once daily, so "releasing the day claim" never actually
      // enabled a retry. Persist the failure instead so "did today's alert
      // get out" survives as a query rather than requiring a read inside
      // the now-eliminated pre-deletion race window.
      console.log(
        `[assistant-latency-alert-cron] all ${ASSISTANT_LATENCY_ALERT_SEND_ATTEMPTS} send attempts failed for ${dayUtc}`
      );
      await store.resolveAssistantLatencyAlertForToday(env.DB, dayUtc, "failed_after_3_attempts", "all send attempts exhausted");
    }
  } catch (err) {
    await store.resolveAssistantLatencyAlertForToday(env.DB, dayUtc, "failed_after_3_attempts", String(err).slice(0, 500));
    console.log(`[assistant-latency-alert-cron] error: ${String(err)}`);
  }
}

// MON-9 (AuditLab, MEDIUM, 2026-10-02): runAssistantLatencyAlertPass() above
// is structurally blind to a fast-failure outage -- it alerts on p95/max
// computed from status='success' rows only, and a total outage where every
// leg fails in ~1-3s (instead of the ~15-18s steady state) LOWERS p95
// instead of raising it. Confirmed live: the 2026-10-02 chat outage (the
// claude CLI missing from the droplet service user's PATH) was logged
// entirely as 'success' and never came close to tripping that alert. This
// pass catches the shape that one can't: a straight error count/rate over
// the most recent chats, independent of timing. Requires index.ts's chat
// handler to log the apology non-answer as 'error' (same MON-9 fix,
// computed before the log rather than after) -- without that half, this
// pass would also stay blind to the exact outage it was added for.
const ASSISTANT_ERROR_BURST_WINDOW = 10;
const ASSISTANT_ERROR_BURST_COUNT_THRESHOLD = 3;
const ASSISTANT_ERROR_BURST_RATE_THRESHOLD = 0.5;

export interface RunAssistantErrorBurstAlertOptions {
  send?: (built: ReturnType<typeof buildAssistantErrorBurstAlertEmail>) => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
}

export async function runAssistantErrorBurstAlertPass(
  env: Env,
  opts: RunAssistantErrorBurstAlertOptions = {}
): Promise<void> {
  if (!requireSendApproval(env, "assistantErrorBurstAlert")) return;
  const stats = await store.recentAssistantChatErrorBurstStats(env.DB, ASSISTANT_ERROR_BURST_WINDOW);
  // Needs at least ASSISTANT_ERROR_BURST_COUNT_THRESHOLD samples to mean
  // anything at all -- a 1-of-1 window is 100% but tells you nothing.
  if (stats.windowCount < ASSISTANT_ERROR_BURST_COUNT_THRESHOLD) return;
  const breached =
    stats.errorCount >= ASSISTANT_ERROR_BURST_COUNT_THRESHOLD ||
    stats.errorCount / stats.windowCount >= ASSISTANT_ERROR_BURST_RATE_THRESHOLD;
  if (!breached) return;
  if (!env.RESEND_API_KEY) return;
  const apiKey = env.RESEND_API_KEY;
  const send =
    opts.send ?? ((built: ReturnType<typeof buildAssistantErrorBurstAlertEmail>) => sendEmail(apiKey, INTERNAL_NOTIFY_EMAIL, built, env.EMAIL_ALLOWLIST, env.EMAIL_PREVIEW_LOG_BODY));
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const dayUtc = new Date().toISOString().slice(0, 10);
  const claimed = await store.claimAssistantErrorBurstAlertForToday(env.DB, dayUtc);
  if (!claimed) return;
  try {
    const built = buildAssistantErrorBurstAlertEmail({
      errorCount: stats.errorCount,
      windowCount: stats.windowCount,
      errorCountThreshold: ASSISTANT_ERROR_BURST_COUNT_THRESHOLD,
      errorRateThreshold: ASSISTANT_ERROR_BURST_RATE_THRESHOLD,
    });
    let ok = false;
    for (let attempt = 1; attempt <= ASSISTANT_LATENCY_ALERT_SEND_ATTEMPTS; attempt++) {
      ok = await send(built);
      if (ok) break;
      console.log(
        `[assistant-error-burst-alert-cron] send attempt ${attempt}/${ASSISTANT_LATENCY_ALERT_SEND_ATTEMPTS} failed`
      );
      if (attempt < ASSISTANT_LATENCY_ALERT_SEND_ATTEMPTS) {
        await sleep(ASSISTANT_LATENCY_ALERT_SEND_BACKOFF_MS * attempt);
      }
    }
    if (ok) {
      await store.resolveAssistantErrorBurstAlertForToday(env.DB, dayUtc, "sent");
    } else {
      console.log(
        `[assistant-error-burst-alert-cron] all ${ASSISTANT_LATENCY_ALERT_SEND_ATTEMPTS} send attempts failed for ${dayUtc}`
      );
      await store.resolveAssistantErrorBurstAlertForToday(env.DB, dayUtc, "failed_after_3_attempts", "all send attempts exhausted");
    }
  } catch (err) {
    await store.resolveAssistantErrorBurstAlertForToday(env.DB, dayUtc, "failed_after_3_attempts", String(err).slice(0, 500));
    console.log(`[assistant-error-burst-alert-cron] error: ${String(err)}`);
  }
}

export { StaleDataError };
