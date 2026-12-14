/**
 * DeadlineRadar Worker -- capture + double-opt-in confirmation email.
 *
 * Endpoints, same route dispatch as reminders/server.py: POST /subscribe,
 * GET /confirm, GET /unsubscribe, GET /renewed, GET /rearm, GET /health.
 *
 * A successful /subscribe stores a `pending_confirmation` row and, when a
 * Resend key is configured (env.RESEND_API_KEY), sends ONE double-opt-in
 * confirmation email (see emails.ts / sender.ts). No further email is ever
 * sent unless the recipient clicks the confirm link. Reminder emails belong to
 * the Phase-3 scheduler (a cron the confirmation email promises: 60/30/14/7/3/1
 * days out) and are NOT sent from this Worker yet. If RESEND_API_KEY is
 * unset, /subscribe degrades safely to capture-only (store the row, send
 * nothing) rather than erroring.
 *
 * Sending is gated on env.RESEND_API_KEY and on Turnstile
 * (env.TURNSTILE_SECRET_KEY), but /subscribe passes allowMissingToken, so a
 * client that omits the token is NOT stopped by it (SEC-109): only the
 * subscribe IP bucket and the per-email cooldown bound a script, and the
 * action cap minus its auth reserve bounds the day's confirmations to
 * addresses of the caller's choosing. A per-day circuit
 * breaker (sender.checkAndCountActionSend) is the last-resort cap on total
 * sends -- its own counter (migration 0019, AuditLab TS-1), separate from
 * the reminder scheduler's, so a burst against any of these routes can never
 * starve real deadline reminders of the shared budget they used to share.
 *
 * Abuse-hardening carried forward from reminders/server.py's module
 * docstring, in the same checked order:
 *   1. Per-IP rate limiting (validation.ts, D1-backed).
 *   2. Hidden honeypot field.
 *   3. Cloudflare Turnstile hook (validation.ts) -- inert until a real
 *      secret is configured.
 *   4. Control-character / length / format validation on every field,
 *      BEFORE anything is persisted or computed.
 *   5. Cooldown + dedupe (store.ts) -- never more than one active record per
 *      email+state, and only one BRAND NEW state accepted per address per
 *      SIGNUP_COOLDOWN_HOURS. A repeat submission for an email+state that
 *      already has a pending record does NOT just no-op, though: it
 *      resends the same confirmation link (store.resendEligible /
 *      recordResend), itself rate-limited (RESEND_COOLDOWN_MINUTES) so this
 *      can't become its own mail-bombing vector. This closes the gap where
 *      someone who lost or never received their first confirmation email
 *      had no way to get a new one within the cooldown window.
 *   6. Deadline computability validated on a throwaway probe BEFORE
 *      store.addPending() ever runs.
 * Every one of these fails toward the SAME generic success response, so
 * none of them creates an oracle an attacker could use to enumerate which
 * addresses are already subscribed -- including the resend path: a real
 * resend and a no-op look identical from the outside.
 */

import { zipSync } from "fflate";
import type { Env } from "./env";
import {
  HONEYPOT_FIELD_NAME,
  MAX_ADMIN_NAME_LEN,
  MAX_BODY_BYTES,
  MAX_CPE_DESCRIPTION_LEN,
  MAX_CPE_HOURS_PER_ENTRY,
  MAX_FIELD_LEN,
  MAX_FIRM_NAME_LEN,
  MAX_STAFF_COUNT_HINT_LEN,
  MAX_STAFF_LABEL_LEN,
  MAX_OFFICE_TAG_LEN,
  MAX_INTERNAL_NOTES_LEN,
  RATE_LIMIT_ACTION,
  RATE_LIMIT_FIRM_PASSWORD_LOGIN,
  RATE_LIMIT_FIRM_DEMO_LOGIN_GLOBAL,
  RATE_LIMIT_FIRM_DEMO_LOGIN_PER_IP,
  RATE_LIMIT_FIRM_2FA_VERIFY,
  RATE_LIMIT_FIRM_2FA_VERIFY_ACCOUNT,
  RATE_LIMIT_FIRM_2FA_ENROLL,
  RATE_LIMIT_FIRM_2FA_DISABLE,
  RATE_LIMIT_FIRM_BILLING_CANCEL,
  RATE_LIMIT_FIRM_BILLING_PORTAL,
  RATE_LIMIT_FIRM_ACCOUNT_DELETE,
  DELETION_SURVEY_REASONS,
  MAX_DELETION_SURVEY_DETAIL_LEN,
  RATE_LIMIT_FIRM_SIGNOUT_OTHER,
  RATE_LIMIT_FIRM_SESSION_REVOKE,
  RATE_LIMIT_FIRM_MEMBER_INVITE,
  RATE_LIMIT_FIRM_MEMBER_ROLE_CHANGE,
  RATE_LIMIT_FIRM_MEMBER_REMOVE,
  RATE_LIMIT_FIRM_MEMBER_MAKE_PRIMARY,
  RATE_LIMIT_FIRM_NPS,
  RATE_LIMIT_FIRM_TESTIMONIAL,
  MAX_TESTIMONIAL_LEN,
  RATE_LIMIT_FIRM_DISMISS,
  RATE_LIMIT_LOGOUT,
  RATE_LIMIT_FIRM_CHANGE_EMAIL,
  RATE_LIMIT_FIRM_PASSWORD_SET,
  RATE_LIMIT_FIRM_PASSWORD_SET_SESSION,
  RATE_LIMIT_OAUTH_START,
  RATE_LIMIT_CPE_ENTRY_CREATE,
  RATE_LIMIT_FIRM_DOCUMENT_UPLOAD,
  RATE_LIMIT_FIRM_DOCUMENT_EXTRACT,
  RATE_LIMIT_FIRM_CHECKLIST_WRITE,
  RATE_LIMIT_FIRM_ATTESTATION_CREATE,
  RATE_LIMIT_FIRM_PACKET_EXPORT,
  RATE_LIMIT_FIRM_PEER_REVIEW_SET,
  RATE_LIMIT_FIRM_REPLY_TO_SET,
  RATE_LIMIT_FIRM_REMINDER_CADENCE_SET,
  RATE_LIMIT_FIRM_RULE_CHANGE_ALERTS_SET,
  RATE_LIMIT_FIRM_ADMIN_DIGEST_SET,
  RATE_LIMIT_FIRM_SLACK_CONNECT,
  RATE_LIMIT_FIRM_SLACK_DISCONNECT,
  RATE_LIMIT_FIRM_TEAMS_SET,
  RATE_LIMIT_SUBSCRIBER_PHONE_VERIFICATION_START,
  RATE_LIMIT_SUBSCRIBER_PHONE_VERIFICATION_CONFIRM,
  RATE_LIMIT_SUBSCRIBER_PHONE_OPT_OUT,
  parseReminderThresholds,
  RATE_LIMIT_SUBSCRIBER_CPE_CREATE,
  RATE_LIMIT_SUBSCRIBER_CHANGE_EMAIL,
  RATE_LIMIT_SUBSCRIBER_PROFILE_UPDATE,
  RATE_LIMIT_SUBSCRIBER_REMINDER_CADENCE,
  RATE_LIMIT_SUBSCRIBER_NOTIFICATION_MODE,
  RATE_LIMIT_SUBSCRIBER_PTIN_SET,
  RATE_LIMIT_FIRM_STAFF_CPE_REMINDER,
  RATE_LIMIT_FIRM_RULE_CHANGE_NOTIFY,
  RATE_LIMIT_FIRM_LEAD,
  RATE_LIMIT_MOBILITY_CHECK,
  RATE_LIMIT_FIRM_MOBILITY_CHECK,
  RATE_LIMIT_MOBILITY_CHECK_BATCH,
  RATE_LIMIT_MOBILITY_CHECK_UNMETERED,
  RATE_LIMIT_MOBILITY_CHECK_ROSTER,
  RATE_LIMIT_ASSISTANT_API,
  RATE_LIMIT_ASSISTANT_CHAT,
  RATE_LIMIT_ASSISTANT_TICKET,
  RATE_LIMIT_ATTR_BEACON,
  RATE_LIMIT_ATTR_SUMMARY,
  ATTRIBUTION_SRC_ALLOWLIST,
  HOW_HEARD_ALLOWLIST,
  HOW_HEARD_DETAIL_KEYS,
  RATE_LIMIT_FIRM_LICENSE_CREATE,
  RATE_LIMIT_FIRM_LICENSE_PATCH,
  RATE_LIMIT_FIRM_LICENSE_DELETE,
  RATE_LIMIT_FIRM_LICENSE_RENEW,
  RATE_LIMIT_CPE_ENTRY_DELETE,
  RATE_LIMIT_OAUTH_IDENTITY_DELETE,
  RATE_LIMIT_MOBILITY_COMPLETION_CREATE,
  RATE_LIMIT_MOBILITY_COMPLETION_DELETE,
  RATE_LIMIT_DEBUG_REMINDER_PASS,
  RATE_LIMIT_FIRM_LOGIN,
  RATE_LIMIT_SUBSCRIBER_LOGIN_ACCOUNT,
  RATE_LIMIT_SUBSCRIBER_LOGIN_ACCOUNT_TOKENLESS,
  RATE_LIMIT_FIRM_LOGIN_ACCOUNT,
  RATE_LIMIT_FIRM_LOGIN_ACCOUNT_TOKENLESS,
  RATE_LIMIT_FIRM_SIGNUP,
  RATE_LIMIT_FIRM_SIGNUP_ACCOUNT,
  RATE_LIMIT_FIRM_BILLING_CHECKOUT,
  RATE_LIMIT_FIRM_ROSTER_ACTIVE_PICKS,
  RATE_LIMIT_SUBSCRIBE,
  RATE_LIMIT_SUBSCRIBE_RESEND,
  RATE_LIMIT_NEWSLETTER_SUBSCRIBE,
  checkRateLimit,
  releaseRateLimitHit,
  checkSignupDomainGate,
  escapeHtml,
  getCookie,
  hasControlChars,
  isValidCpeCategory,
  isValidEmail,
  parseStrictCpeHours,
  parseStrictDollarsToCents,
  parseStrictCarryoverHours,
  sanitizeFreeText,
  strictParseInt,
  parseStrictIsoDate,
  checkTurnstile,
  TERMS_VERSION,
  CPE_EXTRACTION_DRAFT_EMPTY,
  parseCpeExtractionResponseText,
  type CpeExtractionDraft,
} from "./validation";
import {
  StaleDataError,
  checkDataFreshness,
  computeSubscriberDeadline,
  dataFreshnessInfo,
  isStateComputable,
  nextAnnualMonthEnd,
  stateNameForSlug,
  SUPPORTED_STATE_SLUGS,
  USER_DEADLINE_MAX_DAYS,
  type DeadlineFields,
} from "./deadline";
import * as store from "./store";
import {
  buildConfirmationEmail,
  buildFirmLoginEmail,
  buildFirmMemberInviteEmail,
  buildSubscriberLoginEmail,
  buildSubscriberEmailChangeConfirmEmail,
  buildSubscriberEmailChangeRequestedNoticeEmail,
  buildStaffCpeReminderEmail,
  buildRuleChangeNotificationEmail,
  buildStaffUnsubscribedNotificationEmail,
  buildFeatureIdeaNotifyConfirmEmail,
  buildFeatureIdeaShippedEmail,
  buildFirmPasswordChangedEmail,
  buildFirmTwoFactorChangedEmail,
  buildFirmBackupCodeRedeemedEmail,
  buildFirmSessionsEndedEmail,
  buildFirmEmailChangeConfirmEmail,
  buildFirmEmailChangeRequestedNoticeEmail,
  buildFirmOauthLinkedEmail,
  buildFirmStaffAddedEmail,
  buildStopConfirmationEmail,
  buildSignupNotificationEmail,
  buildAssistantTicketEmail,
  buildAccountDeletionNotificationEmail,
  buildStaleDataAlertEmail,
  buildNewsletterConfirmationEmail,
  fmtDate,
  SNOOZE_DAYS,
} from "./emails";
import {
  DEFAULT_DAILY_ACTION_SEND_CAP,
  resolveDailySendCap,
  checkAndCountActionSend,
  isEmailAllowlisted,
  sendEmail,
  DEFAULT_DAILY_NEWSLETTER_SEND_CAP,
  checkAndCountNewsletterSend,
} from "./sender";
import {
  StaleDataError as SchedulerStaleDataError,
  runReminderPass,
  runDripCoursePass,
  runRuleChangeAlertPass,
  runDigestPass,
  runSlackAlertPass,
  runTeamsAlertPass,
  runSmsAlertPass,
  runComplianceNewsletterPass,
  runMobilityStalenessAlertPass,
  runAssistantLatencyAlertPass,
  runAssistantErrorBurstAlertPass,
  runStripePriceParityAlertPass,
  runGatedDatasetStalenessAlertPass,
  runRosterPauseReconciliationPass,
  runTrialEndingAlertPass,
  KNOWN_SEND_PASSES,
  approvedKnownPasses,
  runTrialEndingNoticePass,
  logUnclaimFailure,
} from "./scheduler";
import { isUsFederalHoliday } from "./holidays";
import {
  MAX_PASSWORD_LEN,
  hashPassword,
  verifyPassword,
  validatePasswordStrength,
  needsRehash,
  dummyVerifyForTiming,
  constantTimeEqual,
} from "./password";
import {
  generateTotpSecretBase32,
  verifyTotp,
  buildOtpauthUri,
  encryptTotpSecret,
  decryptTotpSecret,
  encryptSecretAesGcm,
  decryptSecretAesGcm,
  sealEnrollmentSecret,
  openEnrollmentSecret,
  generateBackupCodes,
  hashBackupCode,
} from "./totp";
import {
  getConfiguredProvider,
  buildRedirectUri,
  buildAuthorizeUrl,
  exchangeCodeForTokens,
  parseAndValidateIdToken,
} from "./oauth";
import { buildSlackAuthorizeUrl, exchangeSlackCode, revokeSlackToken } from "./slack";
import { isTeamsWebhookUrl } from "./teams";
import { sendSms, generateVerificationCode, isValidTwilioSignature, SMS_UNAVAILABLE_STATE_SLUGS } from "./sms";
import { verifyResendEventSignature } from "./resend_webhook";
import mobilityRulesData from "./mobility_rules.json";
import {
  MOBILITY_DISCLAIMER,
  evaluateMobility,
  isValidServiceType,
  isValidAttestEngagementType,
  normalizeRuleRow,
  type MobilityRuleRow,
} from "./mobility";
import firmMobilityRulesData from "./firm_mobility_rules.json";
import { evaluateFirmMobility, normalizeFirmRuleRow, type FirmMobilityRuleRow } from "./firm_mobility";
import { checkPaidFeatureAccess, paidFeatureDenialMessage, hasValueLineAccess, hasActiveTrial, deferredFirstChargeAt, DEFERRED_CHECKOUT_SESSION_TTL_S, trialLiftsSeatCap, isPreCutoverSignup, PAID_PLAN_TIERS } from "./entitlements";
import { addViolatesAfterInsert, computeSeatUsage, decideAdd, decideEdit, editViolatesAfterUpdate, PER_PERSON_LINE_CEILING, FIRM_ENTITY_LINE_CEILING, FIRM_ENTITY_LINES_PER_TYPE } from "./seat_usage";
import {
  lookupAssistantDeadlines,
  lookupAssistantCpe,
  lookupAssistantReinstatement,
  lookupAssistantRenewalFee,
  lookupAssistantRuleChanges,
  buildAssistantMobilityResponse,
  assistantStateName,
} from "./assistant";
import {
  FIRM_TIERS,
  FOUNDING_FIRM_PLAN_TIER,
  FOUNDING_FIRM_TRIAL_DAYS,
  MONTHLY_BILLING_ENABLED,
  firmTierByPlanTier,
  deriveSubscriptionState,
  firmTierForSeatCount,
  portalConfigurationIdForFoundingTrial,
  portalConfigurationIdForRoster,
  referralTierCouponId,
  seatCapForFirmTier,
  selfServePlanChangeEnabled,
  stripePriceIdForPerSeatAddon,
  stripePriceIdForTier,
} from "./tiers";
import {
  createBillingPortalSession,
  fetchStripeSubscription,
  cancelSubscriptionNow,
  createCheckoutSession,
  updateSubscriptionCancelAtPeriodEnd,
  getLatestInvoiceForSubscription,
  computeProratedRefundCents,
  refundPaymentIntent,
  cancelSubscriptionImmediately,
  applyCouponToSubscription,
  removeCouponFromSubscription,
  setInvoiceReferralCustomField,
  verifyWebhookSignature,
  stripeKeyLivemode,
  StripeApiError,
  type StripeWebhookEvent,
} from "./stripe";
import { alertUnsynced, applySubscriptionUpdatedEvent, noteWebhookDroppedEvent, noteWebhookHandlerThrow, noteWebhookModeMismatch, noteWebhookSignatureFailure } from "./subscription_sync";
import { buildIcs, type IcsEvent } from "./ics";
import { handleMtcpaClick, handleTrackedLink } from "./tracked_links";

const SITE_NAME_FOR_WORKER = "Deadline-Radar";

// PR6 round 2 (Devin, 2026-10-02, via orchestrator): the 14-day trial's
// seat cap is the TOP named tier's cap (35), not unlimited -- reverses the
// first PR6 pass, which AuditLab found let a firm accumulate an unbounded
// free roster that would then keep getting reminders forever past trial
// end (PR6-B). FIRM_TIERS is a fixed non-empty literal; the fallback is
// unreachable in practice but keeps this from ever silently becoming
// `undefined` if that ever changes.
const TRIAL_SEAT_CAP = FIRM_TIERS[FIRM_TIERS.length - 1]?.seatCap ?? 35;

// Brand glyph, kept in sync by eye with generate.py's _BRAND_GLYPH_SVG --
// this worker has no build-time dependency on the static site's Python, so
// the two copies must be updated together if the mark ever changes.
const _WORKER_BRAND_GLYPH_SVG = `<svg viewBox="0 0 32 32" fill="none" aria-hidden="true" width="24" height="24">
  <circle cx="16" cy="16" r="13.5" stroke="#1f3d54" stroke-width="1.6"/>
  <circle cx="16" cy="16" r="8" stroke="#c8d2db" stroke-width="1.2"/>
  <circle cx="16" cy="16" r="2.3" fill="#8a6a33"/>
  <path d="M16 16 L26 9" stroke="#8a6a33" stroke-width="1.8" stroke-linecap="round"/>
  <path d="M16 3.5 L16 6" stroke="#1f3d54" stroke-width="1.6" stroke-linecap="round"/>
</svg>`;

// Reported directly, 2026-08-04: every one of these transactional pages
// (subscribe/confirm/unsubscribe/renew/rearm/login-verify -- the entire
// first-time consumer conversion funnel, landing right after a styled
// email) rendered as plain white/default-serif with no branding, "looks
// broken/abandoned mid-flow." This worker deliberately does NOT import
// generate.py's full page shell (52KB of inlined CSS per AuditLab's PERF-1)
// -- these are single-purpose action pages, not the marketing site, so a
// small purpose-built shell matching the SAME color tokens generate.py uses
// (light/dark via prefers-color-scheme, same hex values) is the right size
// for the job. homeUrl defaults to "" (a relative "/") because
// STATIC_SITE_BASE_URL is only ever set in preview/staging (see this file's
// other env.STATIC_SITE_BASE_URL call sites) -- production always resolves
// "/" correctly on the same origin.
function htmlPage(title: string, bodyHtml: string, homeUrl = ""): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
:root{color-scheme:light dark}
*{box-sizing:border-box}
html,body{margin:0;padding:0}
body{min-height:100vh;display:flex;flex-direction:column;background:#f7f9fb;color:#17212b;font-family:-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;line-height:1.55}
@media (prefers-color-scheme:dark){body{background:#12151a;color:#e7ebf0}}
.dr-hdr{padding:1rem 1.25rem;border-bottom:1px solid #e0e6ec}
@media (prefers-color-scheme:dark){.dr-hdr{border-bottom-color:#2a323c}}
.dr-hdr a{display:inline-flex;align-items:center;gap:.5rem;color:inherit;text-decoration:none;font-weight:700;font-size:1.05rem}
.dr-main{flex:1;display:flex;align-items:center;justify-content:center;padding:2.5rem 1.25rem}
.dr-card{max-width:440px;width:100%;background:#fff;border:1px solid #e0e6ec;border-radius:12px;padding:2rem}
@media (prefers-color-scheme:dark){.dr-card{background:#1a1f26;border-color:#2a323c}}
.dr-card h1{margin:0 0 .6rem;font-size:1.3rem;line-height:1.3}
.dr-card p{margin:0 0 1rem;color:#5a6b7a}
@media (prefers-color-scheme:dark){.dr-card p{color:#9aa5b1}}
.dr-card p:last-child{margin-bottom:0}
.dr-card a{color:#1f3d54}
@media (prefers-color-scheme:dark){.dr-card a{color:#7fa8d9}}
.dr-card button{font:inherit;font-size:1rem;font-weight:700;padding:.75rem 1.5rem;border:0;border-radius:8px;background:#1f3d54;color:#fff;cursor:pointer;width:100%}
@media (prefers-color-scheme:dark){.dr-card button{background:#7fa8d9;color:#0d1824}}
.dr-card button:hover{opacity:.92}
.dr-card input[type=password]{width:100%;font-size:16px;padding:.6rem .7rem;border:1px solid #e0e6ec;border-radius:6px;background:#fff;color:inherit;font-family:inherit}
@media (prefers-color-scheme:dark){.dr-card input[type=password]{background:#12151a;border-color:#2a323c}}
.dr-card label{display:block;font-size:.8rem;margin-bottom:.3rem}
.dr-ftr{padding:1.25rem;text-align:center;font-size:.78rem;color:#5a6b7a}
@media (prefers-color-scheme:dark){.dr-ftr{color:#9aa5b1}}
</style>
</head><body>
<div class="dr-hdr"><a href="${escapeHtml(homeUrl)}/">${_WORKER_BRAND_GLYPH_SVG}<span>${escapeHtml(SITE_NAME_FOR_WORKER)}</span></a></div>
<div class="dr-main"><div class="dr-card">${bodyHtml}</div></div>
<div class="dr-ftr">${escapeHtml(SITE_NAME_FOR_WORKER)} is an independent reminder service. Not affiliated with any state board of accountancy.</div>
</body></html>`;
}

// ValueLab labelled-demo-doors handoff (2026-09-22, orchestrator-routed via
// 12.4): every "Try the live demo" CTA site-wide always landed on Roster
// regardless of which page/feature the visitor was reading about --
// diagnosed as two independent bugs (the fragment never surviving the
// demo-login POST, and the auto-starting product tour clobbering whatever
// view a fragment did select; see handleDemoLogin()'s own comment for the
// second half). This is the fix for the first half: /firm/demo-login can
// now carry an explicit destination. Deliberately an ALLOWLIST of view
// keys, never a URL -- a `?next=<url>` parameter on an endpoint that mints
// a session is an open redirect, and six fixed strings can't be
// "simplified" into one later without reintroducing that.
const DEMO_LOGIN_DESTINATIONS: Record<string, string> = {
  roster: "/firm-dashboard/#roster",
  calendar: "/firm-dashboard/#calendar",
  map: "/firm-dashboard/#map",
  cpe: "/firm-dashboard/#cpe",
  reports: "/firm-dashboard/#reports",
  mobility: "/firm-mobility/",
};

// Copy for the GET confirmation pages -- the landing page an action link opens.
// The link itself changes nothing; only the button (a POST) does. This is what
// makes the actions prefetch-safe against email link scanners.
const ACTION_PAGES: Record<string, { heading: string; intro: string; button: string }> = {
  "/confirm": {
    heading: "Confirm your email",
    intro: "Click below to confirm your email and start your Deadline-Radar reminders.",
    button: "Confirm my email",
  },
  "/unsubscribe": {
    heading: "Unsubscribe",
    intro: "Click below to stop all reminder emails for this deadline. This is instant and permanent.",
    button: "Unsubscribe me",
  },
  // AuditLab UNSUB-3 (MEDIUM, 2026-08-12): the digest's own List-Unsubscribe
  // target -- deliberately separate from /unsubscribe above, which stops
  // ONE license row. This switches the whole email back to immediate
  // delivery instead (store.digestUnsubscribeByToken()'s own comment).
  "/unsubscribe/digest": {
    heading: "Turn off the weekly digest",
    intro: "Click below to switch back to individual reminders as each deadline comes due. Every reminder you're tracking is unaffected -- only the weekly digest itself turns off.",
    button: "Turn off the digest",
  },
  // AuditLab UNSUB-4 (LOW/latent, 2026-08-13, migration 0065): the
  // List-Unsubscribe target for buildFeatureIdeaShippedEmail()'s "an idea
  // you signed up for shipped" fan-out -- separate from /unsubscribe above,
  // which stops actual deadline tracking, not roadmap announcements.
  "/unsubscribe/feature-idea": {
    heading: "Unsubscribe from ship notifications",
    intro: "Click below to stop \"it shipped\" emails for the roadmap idea you signed up for. Nothing else about your account is affected.",
    button: "Unsubscribe me",
  },
  // Roadmap #34 (2026-08-08): separate from /unsubscribe above -- this only
  // stops the drip course series, never a subscriber's actual renewal-
  // deadline reminders (see store.stopDripCourseByToken()'s own comment).
  "/drip-course/unsubscribe": {
    heading: "Unsubscribe from this email series",
    intro: "Click below to stop the rest of this email series. Your actual renewal-deadline reminders are unaffected either way.",
    button: "Unsubscribe me from this series",
  },
  // AuditLab UNSUB-2 (2026-08-10, migration 0062): one-click unsubscribe
  // targets for the two admin-facing passes (buildRuleChangeAdminAlertEmail/
  // buildAdminDigestEmail, scheduler.ts) that previously had no
  // List-Unsubscribe at all. Two literal paths, not one path with a
  // `channel` param -- each toggle is independent (same as their
  // Account-settings equivalents), and this rides the existing generic
  // GET-renders/POST-changes-state machinery unmodified.
  "/firm-admin-unsubscribe/rule-change": {
    heading: "Unsubscribe from rule-change alerts",
    intro: "Click below to stop proactive rule-change alert emails for this firm. Your dashboard and every other notification channel are unaffected.",
    button: "Unsubscribe this firm",
  },
  "/firm-admin-unsubscribe/digest": {
    heading: "Unsubscribe from the admin digest",
    intro: "Click below to stop the firm-wide admin digest emails for this firm. Your dashboard and every other notification channel are unaffected.",
    button: "Unsubscribe this firm",
  },
  "/renewed": {
    heading: "Stop reminders entirely",
    intro: "Click below to stop all further reminders for this deadline, permanently.",
    button: "Yes, stop these reminders entirely",
  },
  "/renewed-next-cycle": {
    heading: "You've renewed -- keep my reminders going",
    intro:
      "Click below to confirm you've renewed. We'll immediately re-arm reminders for your next " +
      "renewal cycle -- nothing else to do.",
    button: "Yes, I've renewed -- remind me next cycle",
  },
  "/rearm": {
    heading: "Turn reminders back on",
    intro: "Click below to get reminders again for your next renewal cycle.",
    button: "Yes, remind me next cycle",
  },
  // Roadmap #26 (2026-08-07). SNOOZE_DAYS interpolated so this copy can
  // never drift from the actual MAXIMUM duration store.snoozeByToken()
  // applies. AuditLab SNOOZE-2 (2026-09-19): "nothing else changes" was
  // false whenever the fixed 14-day pause would have overshot the
  // deadline -- store.snoozeByToken() now clamps that case short instead,
  // so the copy says "up to" and states the actual guarantee rather than
  // promising an exact day count this route has no per-subscriber context
  // to compute.
  "/snooze": {
    heading: "Remind me again later",
    intro: `Click below to pause this reminder for up to ${SNOOZE_DAYS} days. You'll still get at least one more reminder on or before your deadline.`,
    button: `Remind me again in up to ${SNOOZE_DAYS} days`,
  },
  "/firm/login/verify": {
    heading: "Sign in to Deadline-Radar",
    intro: "Click below to finish signing in.",
    button: "Sign in",
  },
  // Orchestrator escalation (2026-08-09): replaces the old /firm-login/
  // ?demo=1 password-prefill flow, which Chrome's saved-credential autofill
  // silently hijacked on submit for any visitor with ANY saved credential
  // on this domain (their own real account, if they'd ever signed up
  // before) -- see handleDemoLogin()'s own docstring. No token/credential
  // involved: this path resolves to the one shared, already-public demo
  // account (its password is printed on the marketing site) regardless of
  // who clicks it.
  "/firm/demo-login": {
    heading: "View the live demo",
    intro: "Click below to sign in as the shared demo firm and look around.",
    button: "View the demo",
  },
  // Free-tier individual sign-in (2026-07-31). Routed through the same
  // render-then-POST machinery as everything above, for the same reason:
  // corporate mail scanners prefetch links, and a token consumed by a
  // scanner leaves the real person permanently stuck on "already used".
  "/subscriber/login/verify": {
    heading: "Sign in to Deadline-Radar",
    intro: "Click below to see the renewal deadlines we're tracking for you.",
    button: "Sign in",
  },
  // Task #19 (2026-08-06). Same prefetch-safety reasoning as every route
  // above -- an email scanner auto-visiting this link must not silently
  // confirm a real person's notify-signup.
  "/roadmap/notify-confirm": {
    heading: "Confirm your roadmap notification",
    intro: "Click below to confirm -- you'll get one email if and when this ships, nothing else.",
    button: "Confirm notification",
  },
  // Roadmap #124 (2026-08-13): compliance-news newsletter, a NEW public list
  // -- same GET-renders/POST-executes scanner-safety pattern as every action
  // link above, own confirm/unsubscribe token pair (store.ts's
  // newsletter_subscribers, migration 0066), never the reminder flow's
  // /confirm and /unsubscribe.
  "/newsletter/confirm": {
    heading: "Confirm your subscription",
    intro: "Click below to confirm and start receiving the compliance-news digest.",
    button: "Confirm my email",
  },
  "/newsletter/unsubscribe": {
    heading: "Unsubscribe from the compliance-news digest",
    intro: "Click below to stop the compliance-news digest. This doesn't affect any renewal reminder you may also have set up -- that's a separate list.",
    button: "Unsubscribe me",
  },
};

const ACTION_PATHS = new Set(Object.keys(ACTION_PAGES));

// ---------------------------------------------------------------------------
// LOGIN CSRF / session fixation defence (2026-07-31, from the free-tier
// security review, which demonstrated the attack against a live route).
//
// The attack: an attacker requests a sign-in link for THEIR OWN address,
// never clicks it, and instead hosts an auto-submitting cross-site form
// POSTing that still-valid token to /subscriber/login/verify. The victim's
// browser silently receives Set-Cookie and is now signed in AS THE
// ATTACKER, looking at the attacker's deadlines on our domain -- shown, for
// a renewal-deadline product, exactly the wrong dates. It also pre-poisons
// any write endpoint either dashboard grows later.
//
// SameSite=Lax does not stop this, and this repo already knows why:
// migration 0011 says it verbatim -- Lax governs cookie SENDING, not
// Set-Cookie. 0011 fixed this same attack class for the OAuth flow one day
// before the magic-link flow reintroduced it; this is the same fix carried
// across, and it closes the identical pre-existing hole on
// /firm/login/verify at the same time.
//
// The mechanism is double-submit: the GET render mints a CSPRNG nonce, puts
// it in a hidden field AND in a short-lived cookie, and the POST requires
// the two to match. An attacker can produce a valid token and a valid form,
// but cannot set a cookie in the victim's browser from their own site, so
// the halves can never match in a victim's browser.
const ACTION_CSRF_COOKIE_NAME = "dr_action_csrf";
const ACTION_CSRF_FIELD_NAME = "action_csrf";
// Long enough to read an email and click, short enough that a stale nonce
// on a shared machine is not lying around. Expiry is enforced only by the
// cookie: the nonce is a same-browser proof, not a credential -- the actual
// authority is the login token, which has its own 15-minute server-side TTL.
const ACTION_CSRF_MAX_AGE_SECONDS = 30 * 60;

/**
 * The paths where the POST actually requires the nonce.
 *
 * Deliberately NOT every action path. /unsubscribe in particular must keep
 * accepting a bare cross-origin POST, because RFC 8058 List-Unsubscribe
 * one-click is a POST issued by the MAIL CLIENT, which never renders our
 * page and so can never carry a nonce -- requiring one there would break
 * one-click unsubscribe, a deliverability and CAN-SPAM obligation.
 *
 * That is an acceptable line to draw because CSRF only matters where the
 * request GRANTS something. /confirm, /unsubscribe, /renewed and /rearm all
 * require an unguessable per-subscriber token and change only that
 * subscriber's own reminder state; the three login routes below are the
 * only ones that hand the browser a session.
 *
 * /firm/demo-login has no token at all -- but it hands out a session just
 * like the other two, so it needs the SAME defence for the SAME reason: a
 * bare cross-site GET (an <img> tag, an auto-navigating iframe) could
 * otherwise silently overwrite a real visitor's dr_firm_session cookie with
 * the demo account's, signing them out of their own paid account with no
 * warning. The double-submit nonce below requires an actual same-browser
 * click on our own rendered confirm page first.
 */
const ACTION_CSRF_REQUIRED_PATHS = new Set(["/firm/login/verify", "/subscriber/login/verify", "/firm/demo-login"]);

function actionCsrfSetCookieHeader(nonce: string, env: Env): string {
  return (
    `${ACTION_CSRF_COOKIE_NAME}=${encodeURIComponent(nonce)}; HttpOnly; Secure; ` +
    `SameSite=${firmSessionCookieSameSite(env)}; Path=/; Max-Age=${ACTION_CSRF_MAX_AGE_SECONDS}`
  );
}

/**
 * Compares the form's nonce against the cookie's. Constant-time is not
 * required (the nonce is not a secret being guessed one byte at a time --
 * it is a same-browser proof, and a mismatch reveals nothing), but a
 * non-empty check is: two absent values must never compare equal, or the
 * whole defence inverts into "send neither and you're in."
 */
function actionCsrfOk(request: Request, pathname: string, formNonce: string | null): boolean {
  const cookieNonce = getCookie(request, ACTION_CSRF_COOKIE_NAME);
  if (!cookieNonce || !formNonce) return false;
  // Bound to the PATH it was minted for, so a nonce handed out by one login
  // route cannot be replayed at the other (2026-07-31 verification pass).
  // The binding is in the cookie's own value rather than a second cookie,
  // which keeps this to one name and one comparison.
  return cookieNonce === `${pathname}|${formNonce}`;
}

/**
 * ORIGIN CHECK for the session-granting POSTs that are NOT action pages
 * (2026-07-31, verification pass).
 *
 * The nonce above only protects routes that have a GET render to mint it.
 * POST /firm/login/password has none -- it is a direct form POST that ends
 * in Set-Cookie: dr_firm_session -- so the verification pass demonstrated
 * the SAME login-CSRF/session-fixation attack against it: an attacker
 * auto-submits their own credentials from their own site, and the victim's
 * browser silently becomes signed in as the attacker. That route is the
 * PAID tier's primary sign-in, so leaving it open while announcing the
 * class closed would have been the worst of both.
 *
 * Origin is the right tool here because there is no render step to hang a
 * nonce on: every browser sends Origin on a cross-site POST, and a page on
 * evil.example cannot forge it.
 *
 * Absent Origin is ALLOWED, deliberately. Some non-browser clients and
 * older agents omit it entirely, and the attack this defends against is
 * inherently browser-driven -- a browser that can be made to submit a
 * cross-site form is also a browser that sends Origin on it. Rejecting
 * absent-Origin would break legitimate callers without closing anything.
 *
 * The allowed set mirrors the CORS allowlist: this Worker's own origin,
 * plus env.STATIC_SITE_BASE_URL when set. That second entry is required,
 * not optional -- on a preview deploy the static site and the Worker are
 * genuinely different origins, so the honest form POST IS cross-origin
 * there and would otherwise be rejected.
 */
function originAllowed(request: Request, env: Env): boolean {
  const origin = request.headers.get("Origin");
  if (!origin) return true;
  const allowed = new Set<string>();
  try {
    allowed.add(new URL(actionBaseUrl(env)).origin);
  } catch {
    // a malformed ACTION_BASE_URL must not silently allow everything
  }
  try {
    allowed.add(new URL(request.url).origin);
  } catch {
    /* unreachable for a real Request */
  }
  if (env.STATIC_SITE_BASE_URL) {
    try {
      allowed.add(new URL(env.STATIC_SITE_BASE_URL).origin);
    } catch {
      /* ignore a malformed override */
    }
  }
  return allowed.has(origin);
}

async function actionConfirmPage(
  pathname: string,
  token: string,
  env: Env,
  demoDestination: string | null = null
): Promise<Response> {
  const meta = ACTION_PAGES[pathname];
  if (!meta) return errorPage(404, "Not found.");
  const action = `/api${pathname}`; // the Worker is bound to /api/*
  const needsCsrf = ACTION_CSRF_REQUIRED_PATHS.has(pathname);
  const nonce = needsCsrf ? store.newToken() : null;
  const csrfFieldHtml = nonce
    ? `<input type="hidden" name="${ACTION_CSRF_FIELD_NAME}" value="${escapeHtml(nonce)}">`
    : "";
  // Optional password field, /firm/login/verify only (2026-08-02). Signup
  // never asks for a password and the dashboard's own account panel to set
  // one afterward went undiscovered in practice -- this puts the option on
  // the FIRST screen a firm sees, right where they're already about to
  // click "Sign in". Handled server-side in handleFirmLoginVerify(): a
  // value here is ignored for a password-reset link (that flow has its own
  // dedicated set-password page next) and ignored if the firm already has a
  // password, so this can only ever set a first password, never silently
  // change one.
  //
  // That "ignored for a password-reset link" behavior used to be invisible
  // here: this page rendered the field regardless of the token's purpose,
  // so a firm resetting their password would fill it in, submit, and land
  // on /set-password/ anyway with their input silently dropped -- reads as
  // being asked to set a password twice (reported directly, 2026-08-03).
  // A non-consuming peek at the token's purpose lets the copy match what
  // will actually happen, without spending the token's one-time use just to
  // render a page.
  const passwordEligibility =
    pathname === "/firm/login/verify" ? await store.peekLoginTokenPasswordEligibility(env.DB, token) : null;
  const tokenPurpose = passwordEligibility?.purpose ?? null;
  // AuditLab/adversarial-review M1 (2026-08-05, Task #29): was
  // `tokenPurpose !== "password_reset"` -- true for BOTH "login" and the
  // new "email_change" purpose, so an email-change confirmation link
  // (which can land in a STRANGER's inbox if the admin mistypes the new
  // address) also rendered an offer to set a password on the account,
  // wired to actually apply it below. A typo victim could then both
  // confirm the email swap and set a password in the same click -- a full
  // account takeover, not just a wrong-address annoyance. Narrowed to
  // exactly "login": password_reset already has its own dedicated flow,
  // and email_change gets nothing extra here now, matching the same posture.
  const passwordFieldHtml =
    pathname === "/firm/login/verify" && tokenPurpose === "login" && passwordEligibility?.firmHasPassword === false
      ? `<div style="margin:0 0 1rem;">` +
        `<label for="dr-optional-password">` +
        `Optional: set a password now, so you can skip this email next time</label>` +
        `<input type="password" id="dr-optional-password" name="new_password" minlength="12" maxlength="200" ` +
        `autocomplete="new-password" placeholder="At least 12 characters">` +
        `</div>`
      : "";
  // Same purpose peek as the password field above: a password-reset link
  // lands on "Choose a new password" next (handleFirmLoginVerify), so say
  // so here instead of the generic "finish signing in" copy that reads like
  // the reset is already done.
  const intro =
    pathname === "/firm/login/verify" && tokenPurpose === "password_reset"
      ? "Click below, then choose a new password on the next screen."
      : meta.intro;
  // /firm/demo-login has no token at all -- the field would just be an
  // empty, meaningless value for that one path.
  const tokenFieldHtml = token ? `<input type="hidden" name="token" value="${escapeHtml(token)}">` : "";
  // ValueLab labelled-demo-doors (2026-09-22): re-validated against the SAME
  // allowlist here (not just trusted from the query string) -- an unknown
  // key renders no hidden field at all, so an invalid/forged `to` silently
  // falls back to handleDemoLogin()'s own default rather than being echoed
  // back as a value that will just fail its OWN re-validation server-side.
  const demoDestinationFieldHtml =
    pathname === "/firm/demo-login" &&
    demoDestination &&
    Object.prototype.hasOwnProperty.call(DEMO_LOGIN_DESTINATIONS, demoDestination)
      ? `<input type="hidden" name="to" value="${escapeHtml(demoDestination)}">`
      : "";
  const body =
    `<h1>${escapeHtml(meta.heading)}</h1>` +
    `<p>${escapeHtml(intro)}</p>` +
    `<form method="post" action="${escapeHtml(action)}">` +
    tokenFieldHtml +
    csrfFieldHtml +
    passwordFieldHtml +
    demoDestinationFieldHtml +
    `<button type="submit">${escapeHtml(meta.button)}</button>` +
    `</form>`;
  const headers: Record<string, string> = { "Content-Type": "text/html; charset=utf-8" };
  if (nonce) headers["Set-Cookie"] = actionCsrfSetCookieHeader(`${pathname}|${nonce}`, env);
  // This page carries a live login token in its URL and its markup, and its
  // button grants a session (2026-07-31 verification pass):
  //   * DENY framing, so it cannot be overlaid in a clickjacking frame;
  //   * no-store, so a shared machine's cache/back-button cannot resurrect
  //     the token;
  //   * no-referrer, so the token in the URL is not leaked to anything the
  //     page links to.
  headers["X-Frame-Options"] = "DENY";
  // SEC-5 (AuditLab, 2026-08-29): withSecurityHeaders() only sets a header
  // if it's absent, so setting CSP here for the framing axis alone was
  // silently discarding the wrapper's content policy on the one page class
  // that carries a live token -- carry the full policy plus this route's
  // own frame-ancestors directive, not just the latter.
  headers["Content-Security-Policy"] =
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
  headers["Cache-Control"] = "no-store, no-cache, must-revalidate, private";
  headers["Referrer-Policy"] = "no-referrer";
  return new Response(htmlPage(meta.heading, body), { status: 200, headers });
}

function htmlResponse(status: number, body: string): Response {
  return new Response(body, { status, headers: { "Content-Type": "text/html; charset=utf-8" } });
}

function jsonResponse(status: number, obj: unknown): Response {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
}

// `link` (2026-08-03, AuditLab-adjacent finding): several of these error
// pages tell the reader to "request a new one" or "try again" with no
// actual way to do either from that page -- a dead end, reported directly
// off a screenshot of the reused-login-link case. Optional so every
// existing call site (most of which have no obvious next step to offer)
// is unaffected.
// Roadmap #61 (2026-08-07): sitewide error-message quality pass. Audited
// every distinct errorPage() message in this file -- the single biggest
// finding was structural, not wording: 23+ call sites (mostly defensive
// request-parsing catches that fire on a genuinely rare malformed/dropped
// request, not a normal validation failure) render with NO `link` param
// at all, leaving a visitor with nothing but the header logo to click
// back to the homepage -- no "try again," no way to get real help. Rather
// than hand-writing a bespoke link for 23 different call sites (many of
// which a generic "try again" would be actively WRONG for -- a permanently
// expired token retrying does nothing), fixed it at the one choke point
// every errorPage() call already passes through: an unset `link` now
// falls back to a real, always-correct-regardless-of-cause escape hatch
// instead of silently rendering nothing.
function errorPage(status: number, message: string, link?: { href: string; text: string }): Response {
  const resolvedLink = link ?? { href: "/contact/", text: "If this keeps happening, let us know." };
  const linkHtml = `<p><a href="${escapeHtml(resolvedLink.href)}">${escapeHtml(resolvedLink.text)}</a></p>`;
  return htmlResponse(status, htmlPage("Error", `<p>${escapeHtml(message)}</p>${linkHtml}`));
}

// Every /subscribe path (real signup, resend, honeypot no-op, cooldown/
// dedupe no-op) returns this SAME response, so none of them is an oracle an
// attacker could use to enumerate already-subscribed addresses -- some paths
// send a real email (first-time signup, or a rate-limited resend for an
// existing pending record) and some send nothing at all, but the copy is
// deliberately generic ("check your email") so it's accurate either way and
// never reveals which branch actually ran.
const SUBSCRIBE_SUCCESS_PAGE = htmlPage(
  "Almost there",
  "<h1>Almost there &mdash; check your email</h1><p>Look for a confirmation link in your inbox and " +
    "click it to start your reminders. If it's not there in a minute, check your spam folder. " +
    "(Didn't sign up? Just ignore it &mdash; you won't hear from us again.)</p>"
);

// The Worker is bound to deadline-radar.com/api/*, so action links the
// confirmation email points back at must include the /api prefix (the fetch
// handler strips it again on the way in). This is the public base for
// /confirm and /unsubscribe links.
const ACTION_BASE_URL = "https://deadline-radar.com/api";

// Preview/staging override -- see env.ts's ACTION_BASE_URL docstring. Every
// call site below must use this function, not the raw constant above,
// so a preview deployment's emailed links point back at itself.
function actionBaseUrl(env: Env): string {
  return env.ACTION_BASE_URL || ACTION_BASE_URL;
}

// Where signup notifications go (2026-08-05, Devin: "I want an email
// notification on every signup. So I can personally reach out and greet
// them."). Devin's own choice -- the existing public contact address, not a
// new one. A fixed constant, never derived from anything a request carries,
// so nothing about who signed up can redirect this to another address.
const INTERNAL_NOTIFY_EMAIL = "support@deadline-radar.com";

/**
 * Best-effort internal notification -- same posture as every other send in
 * this file (never fails the caller's real action, degrades to a no-op
 * without SENDGRID_API_KEY, shares the one daily circuit breaker). Fires on:
 *   - an individual's double-opt-in CONFIRMATION (handleConfirm), not the
 *     initial /subscribe capture -- confirms the address is real and the
 *     signup wasn't abandoned before ever being useful to greet.
 *   - a firm's FIRST-EVER successful login (handleFirmLoginVerify), not
 *     account creation -- confirms the admin email is real and the firm
 *     actually followed through, not just submitted a form (Devin's
 *     explicit choice over notifying at creation time).
 */
async function sendSignupNotification(
  env: Env,
  kind: "individual" | "firm",
  details: {
    email: string;
    stateName?: string;
    firmName?: string;
    adminName?: string | null;
    howHeard?: string | null;
    howHeardDetail?: string | null;
  }
): Promise<void> {
  if (!env.RESEND_API_KEY) return;
  try {
    const underCap = await checkAndCountActionSend(env.DB, actionDailySendCap(env));
    if (!underCap) return;
    const built = buildSignupNotificationEmail(kind, details);
    await sendEmail(env.RESEND_API_KEY, INTERNAL_NOTIFY_EMAIL, built, env.EMAIL_ALLOWLIST, env.EMAIL_PREVIEW_LOG_BODY);
  } catch {
    // Best-effort, same posture as every other send in this file -- never
    // let a notification failure affect the real signup/login it's about.
  }
}

/**
 * AuditLab STALE-3 (MEDIUM, 2026-08-09/2026-08-13): the real operator alert
 * for a stale-data pause, replacing the console.log-only signal. Called
 * from every `catch (err instanceof SchedulerStaleDataError)` block in
 * scheduled() below -- store.claimStaleDataAlertForToday() is what limits
 * this to one email per UTC day across however many of the ~7 independent
 * cron passes hit the guard, and however many ticks the pause spans, so
 * every catch site can call this unconditionally without coordinating with
 * the others. Best-effort, same posture as every other send in this file --
 * a notification failure must never turn a handled StaleDataError into an
 * unhandled one.
 */
async function notifyOperatorOfStaleData(env: Env, guardMessage: string): Promise<void> {
  if (!env.RESEND_API_KEY) return;
  const day = new Date().toISOString().slice(0, 10);
  // AuditLab DROP-4 (LOW, 2026-08-21): DROP-3 moved this claim above the try
  // (so `day` stays in scope for the catch's unclaim below), which left it
  // as the one statement in this function with no handler -- a transient D1
  // error here would escape this function, escape the caller's own catch
  // (every call site is itself inside a `catch (err instanceof
  // SchedulerStaleDataError)` block), and reject the ctx.waitUntil()
  // promise, exactly what this function's own docstring forbids ("a
  // notification failure must never turn a handled error into an unhandled
  // one"). Its own try/catch, NOT folded into the one below: the DELETE in
  // unclaimStaleDataAlertForToday() is keyed on `day` alone, so if the claim
  // itself throws (nothing won), the shared catch below would unclaim a day
  // this call never owned -- releasing a concurrent pass's real claim and
  // allowing a second alert the same day.
  let claimed: boolean;
  try {
    claimed = await store.claimStaleDataAlertForToday(env.DB, day);
  } catch (err) {
    console.log(`[stale-data-alert] claim error: ${String(err)}`);
    return;
  }
  if (!claimed) return;
  try {
    // SEC-109 (AuditLab 11:51Z, Orch 12:31Z): the operator class. Classed,
    // this send's shared-row ceiling is cap (300), not cap - reserve (200),
    // and its own 10-unit share is keyed day+operator, so no outsider-
    // triggered send can exhaust it.
    const underCap = await checkAndCountActionSend(env.DB, actionDailySendCap(env), { authCritical: "operator" });
    if (!underCap) {
      await store.unclaimStaleDataAlertForToday(env.DB, day);
      console.log(`[stale-data-alert] daily send cap reached, not sent for ${day}`);
      return;
    }
    const freshness = dataFreshnessInfo(new Date());
    const ageDays = freshness.age_days === -1 ? null : freshness.age_days;
    const built = buildStaleDataAlertEmail(ageDays, guardMessage);
    const ok = await sendEmail(env.RESEND_API_KEY, INTERNAL_NOTIFY_EMAIL, built, env.EMAIL_ALLOWLIST, env.EMAIL_PREVIEW_LOG_BODY);
    if (!ok) {
      await store.unclaimStaleDataAlertForToday(env.DB, day);
      console.log(`[stale-data-alert] send returned false for ${day}`);
    }
  } catch (err) {
    // AuditLab DROP-3: this used to be an empty catch with a comment
    // claiming a console.log fallback that didn't exist on this path --
    // this IS that log now. The day is unclaimed too, same as the two
    // failure branches above, so a later pass gets a real retry instead
    // of losing the alert until tomorrow regardless of the cause.
    await store
      .unclaimStaleDataAlertForToday(env.DB, day)
      .catch((e) => logUnclaimFailure("stale-data-alert", { day }, e));
    console.log(`[stale-data-alert] error: ${String(err)}`);
  }
}

// The static site's own absolute origin (no /api -- unlike ACTION_BASE_URL
// above, this points at the Pages-served site itself, e.g. /firm-dashboard/).
// Every OTHER `env.STATIC_SITE_BASE_URL || ""` call site in this file is a
// browser REDIRECT (a relative Location header resolves fine against
// whatever origin the browser is already on), so those correctly stay
// relative. Stripe's Checkout Session API is different: success_url/
// cancel_url are validated SERVER-SIDE by Stripe itself, which has no
// browser context to resolve a relative path against -- a relative value
// there is rejected outright (2026-08-05, live Gate-1 test: this is exactly
// what produced "Couldn't start checkout" / a 502, verified against the
// real Stripe API before this fix).
const SITE_ORIGIN = "https://deadline-radar.com";
function staticSiteAbsoluteBaseUrl(env: Env): string {
  return env.STATIC_SITE_BASE_URL || SITE_ORIGIN;
}

// migration 0008 -- firm admin login cookie. HttpOnly (never readable from
// JS -- the dashboard's frontend never needs the raw token, only the
// server does), Secure (HTTPS-only transmission), SameSite=Lax (sent on
// top-level navigation -- e.g. following the emailed login link and its
// redirect -- but not on cross-site subresource/XHR requests, a real CSRF
// mitigation for a cookie whose mere presence grants dashboard access).
// Max-Age matches store.SESSION_TTL_DAYS exactly -- kept as a separate
// literal (not imported) since this is a COOKIE lifetime (seconds, HTTP
// semantics) and that's a session-ROW lifetime (days, app semantics); see
// the comment on FIRM_SESSION_COOKIE_MAX_AGE_SECONDS below for what breaks
// if these two are ever allowed to drift apart.
const FIRM_SESSION_COOKIE_NAME = "dr_firm_session";
// Must stay equal to store.SESSION_TTL_DAYS * 86400 -- this is only the
// BROWSER's copy of the expiry (when the browser stops sending the cookie
// at all); store.ts's verifySession() independently checks the session
// row's own `expires_at` on every request regardless, so a mismatch here
// could only ever make the cookie disappear EARLIER than the server-side
// session actually expires, never grant extra access.
const FIRM_SESSION_COOKIE_MAX_AGE_SECONDS = store.SESSION_TTL_DAYS * 24 * 60 * 60;

// PREVIEW/STAGING cross-origin fix (2026-07-28): a preview deploy has the
// static site and the Worker on two different origins (pages.dev vs.
// workers.dev), so a Lax cookie is never sent on the dashboard's credentialed
// cross-origin fetch() calls -- the roster silently fails to load (401,
// looks like an auth bug, is really a cookie-scoping one). None=Secure fixes
// that, but ONLY when env.STATIC_SITE_BASE_URL is set (i.e. never in
// production, where Lax is the correct, tighter CSRF posture -- see the
// comment above these functions). Same gate used for CORS below.
function firmSessionCookieSameSite(env: Env): string {
  return env.STATIC_SITE_BASE_URL ? "None" : "Lax";
}

function firmSessionSetCookieHeader(rawSessionToken: string, env: Env): string {
  return (
    `${FIRM_SESSION_COOKIE_NAME}=${encodeURIComponent(rawSessionToken)}; HttpOnly; Secure; ` +
    `SameSite=${firmSessionCookieSameSite(env)}; Path=/; Max-Age=${FIRM_SESSION_COOKIE_MAX_AGE_SECONDS}`
  );
}

function firmSessionClearCookieHeader(env: Env): string {
  return `${FIRM_SESSION_COOKIE_NAME}=; HttpOnly; Secure; SameSite=${firmSessionCookieSameSite(env)}; Path=/; Max-Age=0`;
}

// ---------------------------------------------------------------------------
// FREE-TIER individual session cookie (2026-07-31, migration 0012).
//
// A DIFFERENT COOKIE NAME from the firm one, on purpose. If both principals
// shared `dr_firm_session`, a browser signed in as an individual would send
// a value that every firm-scoped route would then try to resolve -- and the
// only thing standing between that and a cross-principal bug would be
// store.verifySession() happening to miss. Separate names mean a firm route
// never even SEES an individual's token: getCookie() returns undefined and
// requireFirmSession() 401s before touching the database. It also means a
// person can be signed in as both at once (a firm admin who also tracks
// their own licence) without either session evicting the other.
const SUBSCRIBER_SESSION_COOKIE_NAME = "dr_sub_session";
// Mirrors store.SUBSCRIBER_SESSION_TTL_DAYS for the same reason the firm
// constant mirrors SESSION_TTL_DAYS: this is only the browser's copy of the
// expiry. verifySubscriberSession() re-checks the row's own expires_at on
// every request, so drift here can only ever expire the cookie EARLIER than
// the server-side session, never extend access.
const SUBSCRIBER_SESSION_COOKIE_MAX_AGE_SECONDS = store.SUBSCRIBER_SESSION_TTL_DAYS * 24 * 60 * 60;

function subscriberSessionSetCookieHeader(rawSessionToken: string, env: Env): string {
  return (
    `${SUBSCRIBER_SESSION_COOKIE_NAME}=${encodeURIComponent(rawSessionToken)}; HttpOnly; Secure; ` +
    `SameSite=${firmSessionCookieSameSite(env)}; Path=/; Max-Age=${SUBSCRIBER_SESSION_COOKIE_MAX_AGE_SECONDS}`
  );
}

function subscriberSessionClearCookieHeader(env: Env): string {
  return `${SUBSCRIBER_SESSION_COOKIE_NAME}=; HttpOnly; Secure; SameSite=${firmSessionCookieSameSite(env)}; Path=/; Max-Age=0`;
}

/** "north-carolina" -> "North Carolina", "california" -> "California". */
function stateNameFromSlug(slug: string): string {
  return slug
    .split("-")
    .map((w) => (w.length > 0 ? w.charAt(0).toUpperCase() + w.slice(1) : w))
    .join(" ");
}

// CAP-2 (AuditLab, 2026-08-21, orchestrator-approved, MEDIUM): this used to
// be actionDailySendCap(env), reading REMINDERS_DAILY_SEND_CAP -- the SAME knob
// as the reminder channel, even though every call site here is an action
// email (login link, signup/email-change confirmation, the operator
// stale-data alert), never a reminder. CAP-1's own documented kill switch
// (setting a cap to 0 mid-incident) therefore also silently killed
// authentication email. Now its own independent resolver, mirroring every
// other channel's own *_DAILY_SEND_CAP (digest, drip course, rule-change
// alert, Slack/Teams/SMS alerts, admin digest) -- see env.ts's own
// ACTION_DAILY_SEND_CAP docstring.
function actionDailySendCap(env: Env): number {
  return resolveDailySendCap(env.ACTION_DAILY_SEND_CAP, DEFAULT_DAILY_ACTION_SEND_CAP);
}

function clientIp(request: Request): string {
  return request.headers.get("cf-connecting-ip") ?? "0.0.0.0";
}

interface ResolvedDeadlineInput {
  deadlineFields: DeadlineFields;
  deadlineSource: string;
  userDeadline: string | null;
}

/**
 * Shared by handleSubscribe() (the public /subscribe form) and
 * handleFirmLicenseCreate()/handleFirmLicensePatch() (the firm dashboard's
 * add/edit-staff routes, added in the same build) -- the exact per-state
 * "what deadline-computation fields does this state need" logic, in ONE
 * place, so the dashboard's staff-add form and the public signup form can
 * never drift apart on what a valid submission for a given state looks like.
 * `stateSlug` must already be a validated member of SUPPORTED_STATE_SLUGS --
 * every caller checks that itself first (the error copy for an unsupported
 * slug differs slightly by caller: an HTML errorPage() for the public form,
 * a JSON error for the dashboard API).
 *
 * Returns the resolved fields on success, or an error Response the caller
 * should return immediately (an errorPage() -- callers that need a JSON
 * response instead read the same message off it; see toErrorMessage() below).
 */
function resolveDeadlineInput(stateSlug: string, form: Record<string, string>): ResolvedDeadlineInput | Response {
  const computable = isStateComputable(stateSlug);

  if (computable) {
    if (stateSlug === "california" && (form.license_type_id ?? "").trim() === "ca-firm") {
      // SRC-239(c): a California firm permit (Bus. & Prof. Code 5070.5(b))
      // expires on the last day of the month it was originally approved, in
      // years matching the approval year's parity (CBA firm licensure page).
      // Same arithmetic as the individual rule below, keyed to the firm's own
      // approval month/year. The year is kept (a firm fact, not personal
      // data): the first expiration is in the second year, never the
      // approval year itself.
      const permitMonthInt = strictParseInt((form.permit_month ?? "").trim());
      const permitYearInt = strictParseInt((form.permit_year ?? "").trim());
      if (permitMonthInt === null || permitYearInt === null || permitMonthInt < 1 || permitMonthInt > 12 || permitYearInt < 1900 || permitYearInt > 2100) {
        return errorPage(400, "California firm permit needs the month and year the permit was originally approved.");
      }
      const nowForPermit = new Date();
      if (permitYearInt * 12 + permitMonthInt > nowForPermit.getUTCFullYear() * 12 + nowForPermit.getUTCMonth() + 1) {
        return errorPage(400, "California firm permit approval month can't be in the future.");
      }
      return {
        deadlineFields: { license_type_id: "ca-firm", permit_month: String(permitMonthInt), permit_year: String(permitYearInt) },
        deadlineSource: store.DEADLINE_SOURCE_COMPUTED,
        userDeadline: null,
      };
    }
    if (stateSlug === "california" && !["", "ca-individual"].includes((form.license_type_id ?? "").trim())) {
      return errorPage(400, "California needs to know which license this is -- individual or firm permit.");
    }
    if (stateSlug === "texas" && (form.license_type_id ?? "").trim() === "tx-firm") {
      // SRC-239(c): a Texas firm office license (22 TAC 515.3(c)(1)) is due the
      // last day of the renewal month the Board assigned the firm, every year.
      const renewalMonthInt = strictParseInt((form.renewal_month ?? "").trim());
      if (renewalMonthInt === null || renewalMonthInt < 1 || renewalMonthInt > 12) {
        return errorPage(400, "Texas firm office license needs the renewal month the Board assigned your firm.");
      }
      return {
        deadlineFields: { license_type_id: "tx-firm", renewal_month: String(renewalMonthInt) },
        deadlineSource: store.DEADLINE_SOURCE_COMPUTED,
        userDeadline: null,
      };
    }
    if (stateSlug === "texas" && !["", "tx-individual"].includes((form.license_type_id ?? "").trim())) {
      return errorPage(400, "Texas needs to know which license this is -- individual or firm office.");
    }
    if (stateSlug === "california" || stateSlug === "arizona") {
      // Arizona added 2026-08-18 (AuditLab DNC sweep) -- same birth-month +
      // birth-year-parity mechanism as California, see
      // BIRTH_MONTH_YEAR_PARITY_STATES' comment in generate.py.
      const stateDisplayName = stateSlug === "arizona" ? "Arizona" : "California";
      const birthMonth = form.birth_month;
      const birthYear = form.birth_year;
      if (!birthMonth || !birthYear || birthYear.length > 4 || !/^\d+$/.test(birthYear)) {
        return errorPage(400, `${stateDisplayName} needs your birth month and birth year.`);
      }
      const birthMonthInt = strictParseInt(birthMonth);
      const birthYearInt = strictParseInt(birthYear);
      if (
        birthMonthInt === null ||
        birthYearInt === null ||
        birthMonthInt < 1 ||
        birthMonthInt > 12 ||
        birthYearInt < 1900 ||
        birthYearInt > 2100
      ) {
        return errorPage(400, `${stateDisplayName} needs a valid birth month and birth year.`);
      }
      // Only the odd/even parity is ever persisted -- the full birth year is
      // used transiently right here and discarded (PII minimization), same
      // as server.py:345's comment.
      const parity = birthYearInt % 2 === 1 ? "odd" : "even";
      return {
        deadlineFields: { birth_month: String(birthMonthInt), birth_year_parity: parity },
        deadlineSource: store.DEADLINE_SOURCE_COMPUTED,
        userDeadline: null,
      };
    } else if (stateSlug === "washington" || stateSlug === "puerto-rico") {
      // ANCHOR_YEAR_TERM_SIGNUP_STATES (2026-08-18) -- one shared fixed
      // month/day per state, only the anchor YEAR is personal. Washington's
      // individual and firm records compute identically, so one field
      // covers both -- see generate.py's comment.
      const anchorYearStateNames: Record<string, string> = { washington: "Washington", "puerto-rico": "Puerto Rico" };
      const anchorYearDisplayName = anchorYearStateNames[stateSlug] as string;
      const rawAnchorYear = (form.anchor_year ?? "").trim();
      const anchorYearInt = strictParseInt(rawAnchorYear);
      if (anchorYearInt === null || anchorYearInt < 1900 || anchorYearInt > 2100) {
        return errorPage(400, `${anchorYearDisplayName} needs a valid year.`);
      }
      return {
        deadlineFields: { anchor_year: String(anchorYearInt) },
        deadlineSource: store.DEADLINE_SOURCE_COMPUTED,
        userDeadline: null,
      };
    } else if (stateSlug === "florida") {
      // CERTIFICATE_DATE_INITIAL_TERM_STATES (2026-08-19, AuditLab DNC
      // sweep) -- fl-individual (Fla. Admin. Code R. 61H1-33.003(1)(a)) is
      // computable from the licensee's own ORIGINAL certificate date, but
      // fl-firm is already a single shared computed date (Dec 31, odd
      // years). A real pre-existing bug found while building this: with no
      // license_type_id required, EVERY Florida signup (individual or
      // firm) silently fell through to the single-computed-record path and
      // got fl-firm's date regardless of which license the subscriber
      // actually has. Requiring an explicit choice here closes that gap
      // for new signups going forward.
      const licenseTypeId = (form.license_type_id ?? "").trim();
      if (licenseTypeId !== "fl-individual" && licenseTypeId !== "fl-firm") {
        return errorPage(400, "Florida needs to know which license you have -- individual or firm.");
      }
      if (licenseTypeId === "fl-firm") {
        return {
          deadlineFields: { license_type_id: licenseTypeId },
          deadlineSource: store.DEADLINE_SOURCE_COMPUTED,
          userDeadline: null,
        };
      }
      const rawCertDate = (form.anchor_date ?? "").trim();
      const parsedCertDate = parseStrictIsoDate(rawCertDate);
      if (!parsedCertDate) {
        return errorPage(400, "Florida individual license needs your original certificate date (a real calendar date).");
      }
      const nowForCert = new Date();
      const todayUtcForCert = new Date(Date.UTC(nowForCert.getUTCFullYear(), nowForCert.getUTCMonth(), nowForCert.getUTCDate()));
      if (parsedCertDate.getTime() > todayUtcForCert.getTime()) {
        return errorPage(400, "Florida needs a certificate date that already happened, not a future date.");
      }
      const minCertDate = new Date(Date.UTC(1930, 0, 1));
      if (parsedCertDate.getTime() < minCertDate.getTime()) {
        return errorPage(400, "That certificate date looks too far in the past -- please double-check your license.");
      }
      return {
        deadlineFields: { license_type_id: licenseTypeId, anchor_date: rawCertDate },
        deadlineSource: store.DEADLINE_SOURCE_COMPUTED,
        userDeadline: null,
      };
    } else if (stateSlug === "guam") {
      // ANCHOR_YEAR_CHOSEN_TERM_SIGNUP_STATES (2026-08-19, AuditLab DNC
      // sweep) -- Guam individual (22 GCA 35106(b)) and firm (22 GCA
      // 35107(b)) use the IDENTICAL formula shape (fixed June 30, a
      // CHOSEN 1-3 year term), so one shared field pair covers both --
      // unlike Florida, no license_type_id disambiguation is needed since
      // the math is the same regardless of which one the subscriber means.
      const rawAnchorYear = (form.anchor_year ?? "").trim();
      const anchorYearInt = strictParseInt(rawAnchorYear);
      if (anchorYearInt === null || anchorYearInt < 1900 || anchorYearInt > 2100) {
        return errorPage(400, "Guam needs a valid year.");
      }
      const rawTerm = (form.term_years ?? "").trim();
      const termInt = strictParseInt(rawTerm);
      if (termInt === null || ![1, 2, 3].includes(termInt)) {
        return errorPage(400, "Guam needs a valid term length (1, 2, or 3 years).");
      }
      return {
        deadlineFields: { anchor_year: String(anchorYearInt), term_years: String(termInt) },
        deadlineSource: store.DEADLINE_SOURCE_COMPUTED,
        userDeadline: null,
      };
    } else if (stateSlug === "new-hampshire" || stateSlug === "northern-mariana-islands") {
      // ANCHOR_DATE_PLUS_TERM_STATES (2026-08-18, AuditLab DNC sweep) -- no
      // fixed month/day, exactly N years from the licensee's own last
      // issuance/renewal date. Unlike license_expiration_date's "bring your
      // own FUTURE date" (a raw pass-through), this is a PAST anchor date
      // the worker computes forward from -- see generate.py's comment.
      const anchorStateNames: Record<string, string> = { "new-hampshire": "New Hampshire", "northern-mariana-islands": "Northern Mariana Islands" };
      const anchorDisplayName = anchorStateNames[stateSlug] as string;
      const rawAnchor = (form.anchor_date ?? "").trim();
      const parsedAnchor = parseStrictIsoDate(rawAnchor);
      if (!parsedAnchor) {
        return errorPage(400, `${anchorDisplayName} needs a valid issuance or renewal date.`);
      }
      const nowForAnchor = new Date();
      const todayUtcForAnchor = new Date(Date.UTC(nowForAnchor.getUTCFullYear(), nowForAnchor.getUTCMonth(), nowForAnchor.getUTCDate()));
      if (parsedAnchor.getTime() > todayUtcForAnchor.getTime()) {
        return errorPage(400, `${anchorDisplayName} needs a date that already happened -- your last issuance or renewal, not a future date.`);
      }
      const minAnchorDate = new Date(todayUtcForAnchor.getTime() - 366 * 10 * 86_400_000);
      if (parsedAnchor.getTime() < minAnchorDate.getTime()) {
        return errorPage(400, `That date looks too far in the past -- please double-check your license.`);
      }
      return {
        deadlineFields: { anchor_date: rawAnchor },
        deadlineSource: store.DEADLINE_SOURCE_COMPUTED,
        userDeadline: null,
      };
    } else if (stateSlug === "texas" || stateSlug === "oklahoma" || stateSlug === "new-mexico") {
      // Oklahoma/New Mexico individual added 2026-08-18 (AuditLab DNC sweep)
      // -- same pure birth-month-annual mechanism as Texas, see
      // BIRTH_MONTH_ANNUAL_STATES' comment in generate.py. Display name
      // hand-mapped, not slug.charAt(0).toUpperCase()-derived -- "new-mexico"
      // would otherwise read "New-mexico" in user-facing error copy.
      const STATE_DISPLAY_NAMES: Record<string, string> = { texas: "Texas", oklahoma: "Oklahoma", "new-mexico": "New Mexico" };
      const stateDisplayName = STATE_DISPLAY_NAMES[stateSlug] ?? stateSlug;
      const birthMonth = form.birth_month;
      if (!birthMonth) return errorPage(400, `${stateDisplayName} needs your birth month.`);
      const birthMonthInt = strictParseInt(birthMonth);
      if (birthMonthInt === null || birthMonthInt < 1 || birthMonthInt > 12) {
        return errorPage(400, `${stateDisplayName} needs a valid birth month.`);
      }
      return {
        deadlineFields: { birth_month: String(birthMonthInt) },
        deadlineSource: store.DEADLINE_SOURCE_COMPUTED,
        userDeadline: null,
      };
    } else if (stateSlug === "ohio") {
      const cohortGroup = form.cohort_group;
      if (cohortGroup !== "Group 1" && cohortGroup !== "Group 2" && cohortGroup !== "Group 3") {
        return errorPage(400, "Ohio needs your cohort group.");
      }
      return {
        deadlineFields: { cohort_group: cohortGroup },
        deadlineSource: store.DEADLINE_SOURCE_COMPUTED,
        userDeadline: null,
      };
    } else if (stateSlug === "kansas" || stateSlug === "kentucky" || stateSlug === "oregon" || stateSlug === "nebraska" || stateSlug === "idaho") {
      // 2026-08-18: Devin caught Kansas live showing "Date not confirmed"
      // despite a real citation and cohort table -- generate.py's
      // PARITY_LOOKUP_STATES comment has the full research writeup on why
      // these states are buildable. Same PII-minimization pattern as
      // California above -- only the parity is ever persisted.
      // Idaho added same day, same shape (birth-year parity), sourced to
      // DOPL's own current press release rather than the codified rule,
      // which hasn't caught up yet -- see PARITY_LOOKUP_STATES' comment.
      const parityNumber = form.parity_number;
      if (!parityNumber || !/^\d+$/.test(parityNumber)) {
        return errorPage(400, `${stateSlug.charAt(0).toUpperCase()}${stateSlug.slice(1)} needs a valid number.`);
      }
      const lastDigit = strictParseInt(parityNumber.slice(-1));
      if (lastDigit === null) {
        return errorPage(400, `${stateSlug.charAt(0).toUpperCase()}${stateSlug.slice(1)} needs a valid number.`);
      }
      let isOdd = lastDigit % 2 === 1;
      if (stateSlug === "nebraska") isOdd = !isOdd; // Board's own FAQ: born-even renews odd years
      return {
        deadlineFields: { parity: isOdd ? "odd" : "even" },
        deadlineSource: store.DEADLINE_SOURCE_COMPUTED,
        userDeadline: null,
      };
    } else if (form.license_type_id) {
      const licenseTypeId = form.license_type_id;
      if (licenseTypeId.length > MAX_FIELD_LEN) {
        return errorPage(400, "Invalid license type.");
      }
      return {
        deadlineFields: { license_type_id: licenseTypeId },
        deadlineSource: store.DEADLINE_SOURCE_COMPUTED,
        userDeadline: null,
      };
    }
    return { deadlineFields: {}, deadlineSource: store.DEADLINE_SOURCE_COMPUTED, userDeadline: null };
  }

  // "Bring your own date": the worker has no way to derive this state's
  // deadline from state rules, so the subscriber supplies their own
  // (printed on their license). The <input type="date">'s HTML min/max
  // (generate.py) is a UX nicety only -- this is the real, authoritative
  // check, same "validation authority stays server-side" rule this file
  // already follows for every other per-state field.
  const rawDate = (form.license_expiration_date ?? "").trim();
  const parsedDate = parseStrictIsoDate(rawDate);
  if (!parsedDate) {
    return errorPage(400, "Please enter your license expiration date (a real calendar date).");
  }
  const now = new Date();
  const todayUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  if (parsedDate.getTime() <= todayUtc.getTime()) {
    return errorPage(400, "That date has already passed -- please double-check your license.");
  }
  const maxDate = new Date(todayUtc.getTime() + USER_DEADLINE_MAX_DAYS * 86_400_000);
  if (parsedDate.getTime() > maxDate.getTime()) {
    return errorPage(400, "That date looks too far out -- please double-check your license.");
  }
  return { deadlineFields: {}, deadlineSource: store.DEADLINE_SOURCE_USER, userDeadline: rawDate };
}

// AuditLab RL-15 (2026-12-08). Rejected: the token was refused, often because
// it expired (300 s) or was already used. The /api/subscribe form is a native
// POST, so "reload" first would wipe a long form; back + resubmit comes first. Unavailable: our verification dependency failed; the slot
// was refunded, so retrying later costs the caller nothing.
const TURNSTILE_REJECTED_MESSAGE =
  "Verification failed or expired. Please go back and submit the form again; if it fails a second time, reload the page first.";
const TURNSTILE_UNAVAILABLE_MESSAGE =
  "Our security check is temporarily unavailable, so nothing was submitted. Please try again in a few minutes.";

async function handleSubscribe(request: Request, env: Env, ip: string): Promise<Response> {
  const allowed = await checkRateLimit(env.DB, ip, "subscribe", RATE_LIMIT_SUBSCRIBE);
  if (!allowed) {
    // AuditLab RL-2 (LOW, 2026-08-04): "later" doesn't tell a real person --
    // e.g. several colleagues at one shared office IP signing up together --
    // when to come back. The sibling firm-lead rate limit (handleFirmLead,
    // same 10-minute window) already says the concrete wait; this route
    // didn't. Matches that copy exactly rather than inventing new wording.
    return errorPage(429, "Too many signups from this address. Please try again in about 10 minutes.");
  }

  // Cap the decoded body size -- the equivalent hardening to server.py's
  // pre-read Content-Length check (see validation.ts's MAX_BODY_BYTES
  // docstring for why the ORIGINAL bug -- an unhandled ValueError from a
  // malformed Content-Length header -- cannot occur in a Workers fetch
  // handler, since nothing here manually parses that header).
  let raw: string;
  try {
    raw = await request.text();
  } catch {
    return errorPage(400, "Something went wrong processing that request.");
  }
  if (raw.length === 0 || raw.length > MAX_BODY_BYTES) {
    return errorPage(400, "Request too large or empty.");
  }

  let form: Record<string, string>;
  try {
    form = Object.fromEntries(new URLSearchParams(raw).entries());
  } catch {
    return errorPage(400, "Something went wrong processing that request.");
  }

  // Honeypot: ANY non-empty raw value (including whitespace-only -- checked
  // against the raw value, not a `.trim()`ed/truthy form, per the same
  // adversarial-review finding server.py:292 documents) means "silently do
  // nothing, but look like it worked."
  const honeypotValue = form[HONEYPOT_FIELD_NAME];
  if (honeypotValue !== undefined && honeypotValue !== "") {
    return htmlResponse(200, SUBSCRIBE_SUCCESS_PAGE);
  }

  for (const value of Object.values(form)) {
    if (hasControlChars(value)) {
      return errorPage(400, "Invalid characters in submission.");
    }
  }

  const email = (form.email ?? "").trim();
  const stateSlug = (form.state ?? "").trim();
  const firstNameRaw = (form.first_name ?? "").trim().slice(0, 60);
  const firstName = firstNameRaw.length > 0 ? firstNameRaw : null;
  // Attribution (Orchestrator directive, 2026-10-02): the client JS
  // (generate.py's attribution script) populates this hidden field from
  // the visitor's own first-touch localStorage value, not from anything in
  // this request's URL -- a missing or off-allow-list value is never an
  // error, just "no attribution known," same "don't fabricate, disclose
  // the gap instead" posture as every optional field on this form.
  const srcRaw = (form.src ?? "").trim();
  const firstTouchSrc = ATTRIBUTION_SRC_ALLOWLIST.has(srcRaw) ? srcRaw : null;
  // Self-reported "How did you hear about us?" (migration 0092): optional,
  // so an empty or off-allow-list value is just "not answered", never an
  // error. The free-text follow-up is only kept for referral/other; the
  // control-char sweep above already covered it, and store.addPending()
  // re-sanitizes and caps it.
  const howHeardRaw = (form.how_heard ?? "").trim();
  const howHeard = HOW_HEARD_ALLOWLIST.has(howHeardRaw) ? howHeardRaw : null;
  const howHeardDetail = howHeard && HOW_HEARD_DETAIL_KEYS.has(howHeard) ? (form.how_heard_detail ?? null) : null;

  if (!isValidEmail(email)) {
    // AuditLab RL-16 (LOW, 2026-12-08): a typo is a correction, not volume.
    // Keeping the charge meant five typos from one (often shared office) IP
    // got "Too many signups", which blames the wrong thing. Refund the slot:
    // this branch has no side effect (no row written, no Turnstile call, no
    // email; the refund itself is one D1 DELETE), so it amplifies nothing.
    // It is uncapped per IP after the refund (AuditLab RL-16 bound 2); the
    // mitigation for request volume is zone-level, not here. Body-size, control-char and
    // blocklist branches keep the charge on purpose (abuse-shaped input).
    await releaseRateLimitHit(env.DB, ip, "subscribe");
    return errorPage(400, "That doesn't look like a valid email address.");
  }
  // Task #7 (2026-08-06): operator-managed blocklist, unconditional (unlike
  // checkSignupDomainGate's existing-account exemption below in
  // handleFirmSignup) -- an entry here means an operator specifically
  // decided to block this address/domain, so it applies every time, not
  // just to brand-new signups.
  if (await store.isEmailBlocklisted(env.DB, email)) {
    return errorPage(400, "We're not able to add that address right now.");
  }
  if (!SUPPORTED_STATE_SLUGS.has(stateSlug)) {
    // AuditLab RL-16: same reasoning as the invalid-email branch above.
    await releaseRateLimitHit(env.DB, ip, "subscribe");
    return errorPage(400, "Unsupported or missing state.");
  }

  const turnstile = await checkTurnstile(form["cf-turnstile-response"], env.TURNSTILE_SECRET_KEY, true);
  if (turnstile === "unavailable") {
    // AuditLab RL-15: our dependency failed, not the caller; refund the slot.
    await releaseRateLimitHit(env.DB, ip, "subscribe");
    return errorPage(503, TURNSTILE_UNAVAILABLE_MESSAGE);
  }
  if (turnstile !== "ok") {
    return errorPage(400, TURNSTILE_REJECTED_MESSAGE);
  }

  const resolved = resolveDeadlineInput(stateSlug, form);
  if (resolved instanceof Response) return resolved;
  const { deadlineFields, deadlineSource, userDeadline } = resolved;

  try {
    checkDataFreshness(new Date());
  } catch (err) {
    if (err instanceof StaleDataError) {
      // AuditLab STALE-105 (LOW, 2026-12-08): the limiter above already
      // charged this caller, but a staleness pause is our refusal, not theirs.
      // Without the release, 5 refused attempts turn the honest pause message
      // into a false "too many signups" 429. The 400s above keep their
      // charge (SEC-78/79 anti-abuse); the Turnstile 503 releases too (RL-15).
      await releaseRateLimitHit(env.DB, ip, "subscribe");
      return errorPage(503, STALE_DATA_CUSTOMER_MESSAGE);
    }
    throw err;
  }

  // Deliberately NO "mailing address configured" gate here -- unlike
  // server.py:395, Phase 1 makes no promise of ever sending an email, so
  // there is no orphaned-record-with-no-confirmation-email risk that gate
  // existed to prevent. See ../PHASE1_NOTES.md.

  // Only the computed path needs the throwaway probe -- a user-provided date
  // was already validated directly above and doesn't go through
  // computeSubscriberDeadline() at all (see scheduler.ts's own
  // deadline_source branch for the read-side of this same split).
  if (
    deadlineSource === store.DEADLINE_SOURCE_COMPUTED &&
    computeSubscriberDeadline(stateSlug, deadlineFields, new Date()) === null
  ) {
    return errorPage(400, "Couldn't compute a deadline from what you gave us -- please check your inputs.");
  }

  // Dedupe (same email+state) is checked FIRST, unconditionally -- this is
  // what lets a genuine "I lost my confirmation email, let me try again"
  // resubmission actually resend something (below) instead of silently
  // doing nothing. A still-pending record has no time bound here on purpose:
  // whether it's 5 minutes or 5 days old, a repeat attempt for the exact
  // same email+state is someone who didn't finish confirming, not abuse.
  const existing = await store.findActiveOrPending(env.DB, email, stateSlug);
  if (existing) {
    if (existing.status === store.STATUS_PENDING && env.RESEND_API_KEY) {
      try {
        if (store.resendEligible(existing, new Date())) {
          // SILENT-6: a failed send no longer counts against the lifetime cap,
          // so this per-record slot is what bounds attempts during a mail
          // outage. It sits above the global charge, which is never refunded.
          // A full global cap hands the slot back (SEC-77): nothing was sent,
          // and anyone can post this subscriber's email and state.
          const withinRecordLimit = await checkRateLimit(env.DB, existing.id, "subscribe_resend", RATE_LIMIT_SUBSCRIBE_RESEND);
          let underCap = false;
          if (withinRecordLimit) {
            underCap = await checkAndCountActionSend(env.DB, actionDailySendCap(env));
            if (!underCap) await releaseRateLimitHit(env.DB, existing.id, "subscribe_resend");
          }
          if (underCap) {
            const confirmUrl = `${actionBaseUrl(env)}/confirm?token=${encodeURIComponent(existing.confirm_token)}`;
            const unsubscribeUrl = `${actionBaseUrl(env)}/unsubscribe?token=${encodeURIComponent(existing.unsubscribe_token)}`;
            const built = buildConfirmationEmail(
              stateNameFromSlug(stateSlug),
              confirmUrl,
              unsubscribeUrl,
              existing.first_name,
              existing.user_deadline ? fmtDate(new Date(`${existing.user_deadline}T00:00:00Z`)) : null
            );
            const delivered = await sendEmail(env.RESEND_API_KEY, existing.email, built, env.EMAIL_ALLOWLIST, env.EMAIL_PREVIEW_LOG_BODY);
            await store.recordResend(env.DB, existing.id, delivered);
          }
        }
        // Not eligible yet (resent too recently) or over the daily cap: fall
        // through to the same generic response as every other path below --
        // still no oracle, since "nothing happened" and "we just resent it"
        // look identical from the outside, same as the original design.
      } catch {
        // Swallow, same reasoning as the first-send path below: a resend
        // failure must not surface differently than an ordinary duplicate.
      }
    }
    // A CONFIRMED existing record needs no resend -- they're already getting
    // reminders. Either way, same response as a brand-new signup: this
    // branch must never be distinguishable from one (no-enumeration-oracle).
    return htmlResponse(200, SUBSCRIBE_SUCCESS_PAGE);
  }

  // No record for this exact email+state. The broader per-IDENTITY cooldown
  // (ANY state, SIGNUP_COOLDOWN_HOURS) still applies here -- this is the real
  // mail-bombing backstop (stops a burst of brand-new confirmation emails
  // across many different states from hitting one inbox) and stays silent on
  // purpose: giving it distinct copy would create a NEW oracle ("this address
  // signed up recently, just for a different state") that doesn't exist
  // today. The resend fix above only ever applies to a matching email+state,
  // so it can't be used to route around this cooldown by varying the state.
  const cooldownHit = await store.withinSignupCooldown(env.DB, email);
  if (cooldownHit) {
    return htmlResponse(200, SUBSCRIBE_SUCCESS_PAGE);
  }

  const record = await store.addPending(env.DB, {
    email,
    stateSlug,
    deadlineFields,
    firstName,
    deadlineSource,
    userDeadline,
    firstTouchSrc,
    howHeard,
    howHeardDetail,
  });

  // Send the double-opt-in confirmation email. Best-effort and fully isolated:
  //   - Only when a SendGrid key is configured (absent key => capture-only).
  //   - Guarded by the daily circuit breaker (checkAndCountActionSend) so a
  //     burst can never blow past the cap and torch sender reputation.
  //   - Wrapped so ANY failure (SendGrid down, cap hit, build error) never
  //     turns an already-stored signup into an error response. The record is
  //     persisted regardless; the user sees the same success page either way,
  //     which also preserves the no-enumeration-oracle property.
  if (env.RESEND_API_KEY) {
    try {
      const underCap = await checkAndCountActionSend(env.DB, actionDailySendCap(env));
      if (underCap) {
        const confirmUrl = `${actionBaseUrl(env)}/confirm?token=${encodeURIComponent(record.confirm_token)}`;
        const unsubscribeUrl = `${actionBaseUrl(env)}/unsubscribe?token=${encodeURIComponent(record.unsubscribe_token)}`;
        const built = buildConfirmationEmail(
          stateNameFromSlug(stateSlug),
          confirmUrl,
          unsubscribeUrl,
          record.first_name,
          record.user_deadline ? fmtDate(new Date(`${record.user_deadline}T00:00:00Z`)) : null
        );
        await sendEmail(env.RESEND_API_KEY, record.email, built, env.EMAIL_ALLOWLIST, env.EMAIL_PREVIEW_LOG_BODY);
      }
    } catch {
      // Swallow -- the signup is stored; a confirmation-email failure is not
      // the subscriber's problem and must not fail their request.
    }
  }

  return htmlResponse(200, SUBSCRIBE_SUCCESS_PAGE);
}

// ---------------------------------------------------------------------------
// Compliance-news newsletter (roadmap #124, 2026-08-13, Devin: "Good to
// build 2"). Same abuse-hardening shape as handleSubscribe() above (rate
// limit, honeypot, control-char check, email validation, blocklist,
// Turnstile, double opt-in, no-enumeration-oracle response) minus everything
// state/deadline-specific -- this list has no relationship to any one
// person's renewal deadline. A NEW table (store.ts's newsletter_subscribers,
// migration 0066), a NEW confirm/unsubscribe token pair -- deliberately not
// reusing `subscribers`.
// ---------------------------------------------------------------------------

const NEWSLETTER_SUBSCRIBE_SUCCESS_PAGE = htmlPage(
  "Almost there",
  "<h1>Almost there &mdash; check your email</h1><p>Look for a confirmation link in your inbox and " +
    "click it to start receiving the compliance-news digest. If it's not there in a minute, check " +
    "your spam folder. (Didn't sign up? Just ignore it &mdash; you won't hear from us again.)</p>"
);

async function handleNewsletterSubscribe(request: Request, env: Env, ip: string): Promise<Response> {
  const allowed = await checkRateLimit(env.DB, ip, "newsletter_subscribe", RATE_LIMIT_NEWSLETTER_SUBSCRIBE);
  if (!allowed) {
    return errorPage(429, "Too many signups from this address. Please try again in about 10 minutes.");
  }

  let raw: string;
  try {
    raw = await request.text();
  } catch {
    return errorPage(400, "Something went wrong processing that request.");
  }
  if (raw.length === 0 || raw.length > MAX_BODY_BYTES) {
    return errorPage(400, "Request too large or empty.");
  }

  let form: Record<string, string>;
  try {
    form = Object.fromEntries(new URLSearchParams(raw).entries());
  } catch {
    return errorPage(400, "Something went wrong processing that request.");
  }

  const honeypotValue = form[HONEYPOT_FIELD_NAME];
  if (honeypotValue !== undefined && honeypotValue !== "") {
    return htmlResponse(200, NEWSLETTER_SUBSCRIBE_SUCCESS_PAGE);
  }

  for (const value of Object.values(form)) {
    if (hasControlChars(value)) {
      return errorPage(400, "Invalid characters in submission.");
    }
  }

  const email = (form.email ?? "").trim();
  if (!isValidEmail(email)) {
    // AuditLab RL-17 (LOW, 2026-12-08): same as RL-16 in handleSubscribe --
    // a typo is a correction, not volume, so refund the slot.
    await releaseRateLimitHit(env.DB, ip, "newsletter_subscribe");
    return errorPage(400, "That doesn't look like a valid email address.");
  }
  if (await store.isEmailBlocklisted(env.DB, email)) {
    return errorPage(400, "We're not able to add that address right now.");
  }

  const turnstile = await checkTurnstile(form["cf-turnstile-response"], env.TURNSTILE_SECRET_KEY, true);
  if (turnstile === "unavailable") {
    // AuditLab RL-15: our dependency failed, not the caller; refund the slot.
    await releaseRateLimitHit(env.DB, ip, "newsletter_subscribe");
    return errorPage(503, TURNSTILE_UNAVAILABLE_MESSAGE);
  }
  if (turnstile !== "ok") {
    return errorPage(400, TURNSTILE_REJECTED_MESSAGE);
  }

  // Same no-enumeration-oracle posture as handleSubscribe(): an existing
  // record (any status) gets the identical generic response a brand-new
  // signup does. Unlike handleSubscribe(), no resend-on-repeat-pending
  // logic -- this is a low-stakes, low-volume list; a genuinely lost
  // confirmation email is rare enough that the added complexity (and its
  // own abuse surface) isn't worth it for a first version.
  const existing = await store.findNewsletterSubscriberByCooldownKey(env.DB, email);
  if (existing) {
    return htmlResponse(200, NEWSLETTER_SUBSCRIBE_SUCCESS_PAGE);
  }

  const record = await store.addNewsletterSubscriber(env.DB, email);

  if (env.RESEND_API_KEY) {
    try {
      const underCap = await checkAndCountNewsletterSend(env.DB, resolveDailySendCap(env.NEWSLETTER_DAILY_SEND_CAP, DEFAULT_DAILY_NEWSLETTER_SEND_CAP));
      if (underCap) {
        const confirmUrl = `${actionBaseUrl(env)}/newsletter/confirm?token=${encodeURIComponent(record.confirm_token)}`;
        const unsubscribeUrl = `${actionBaseUrl(env)}/newsletter/unsubscribe?token=${encodeURIComponent(record.unsubscribe_token)}`;
        const built = buildNewsletterConfirmationEmail(confirmUrl, unsubscribeUrl);
        await sendEmail(env.RESEND_API_KEY, record.email, built, env.EMAIL_ALLOWLIST, env.EMAIL_PREVIEW_LOG_BODY);
      }
    } catch {
      // Swallow -- same reasoning as handleSubscribe(): the signup is
      // stored regardless; a confirmation-email failure is not the
      // subscriber's problem and must not fail their request.
    }
  }

  return htmlResponse(200, NEWSLETTER_SUBSCRIBE_SUCCESS_PAGE);
}

async function handleNewsletterConfirm(env: Env, token: string | null): Promise<Response> {
  if (!token) return errorPage(400, "Missing confirmation link.");
  const result = await store.confirmNewsletterSubscriberIfPending(env.DB, token);
  if (!result) return errorPage(404, "That confirmation link is invalid or already used.");
  return htmlResponse(
    200,
    htmlPage(
      "Confirmed",
      "<h1>You're all set</h1><p>Your email is confirmed. We'll send the compliance-news digest as " +
        "real, sourced law changes come up &mdash; and nothing else. You can unsubscribe instantly " +
        "from any email we send.</p>"
    )
  );
}

async function handleNewsletterUnsubscribe(env: Env, token: string | null): Promise<Response> {
  if (!token) return errorPage(400, "Missing unsubscribe link.");
  const result = await store.unsubscribeNewsletterSubscriber(env.DB, token);
  if (!result) return errorPage(404, "That link is invalid.");
  return htmlResponse(
    200,
    htmlPage(
      "Unsubscribed",
      "<h1>You're unsubscribed</h1><p>You won't get any more compliance-news digest emails. This " +
        "doesn't affect any renewal reminder you may also have set up &mdash; that's a separate list.</p>"
    )
  );
}

// Same "one generic response regardless of which internal branch ran"
// no-enumeration-oracle posture as SUBSCRIBE_SUCCESS_PAGE above -- a real
// insert and a honeypot no-op must look identical from the outside.
//
// COPY FIX (2026-08-05, orchestrator live-test): this used to say "we'll
// email you the moment self-serve signup opens... no account has been
// created yet" -- stale from before self-serve firm signup existed. A
// prospect who filled out THIS lower-commitment "just leave your email"
// form specifically because they weren't ready to commit was told to wait
// for a launch that already happened, instead of being pointed at the
// signup they could complete right now -- a real, avoidable lost
// conversion. Now offers the real signup link unconditionally, same
// pattern as firmLoginSentPage()'s "New here? create your account" line.
function firmLeadSuccessPage(env: Env): string {
  const homeUrl = env.STATIC_SITE_BASE_URL || "";
  return htmlPage(
    "You've got it saved",
    "<h1>You've got it saved</h1><p>We've got your info and may follow up. If you're ready now, " +
      `self-serve signup is live &mdash; <a href="${homeUrl}/firm-login/">create your firm account</a> ` +
      "any time, no waiting required.</p>" +
      `<p><a href="${homeUrl}/">&larr; Back to the homepage</a></p>`
  );
}

/**
 * POST /api/firm/lead -- the /for-firms/ page's "reserve early access" form
 * (generate.py's build_firms_page()). Structurally the same hardening as
 * handleSubscribe() above (rate limit -> body-size cap -> honeypot ->
 * control-char check -> email format -> Turnstile), deliberately simpler
 * where the two genuinely differ: no confirmation email, no token/lifecycle
 * fields, and no dedupe-by-cooldown-key -- a firm_leads row isn't a consent
 * record and this endpoint never sends anyone anything, so a repeat
 * submission from the same address isn't a mail-bombing vector the way a
 * repeat /subscribe would be. See store.addFirmLead()'s own docstring for
 * why this deliberately does not reuse the subscribers table/lifecycle.
 */
async function handleFirmLead(request: Request, env: Env, ip: string): Promise<Response> {
  const allowed = await checkRateLimit(env.DB, ip, "firm_lead", RATE_LIMIT_FIRM_LEAD);
  if (!allowed) {
    // Orchestrator abuse-test pass (2026-08-05, LOW, 4 UX defects fired via
    // real 429 testing): the generic errorPage() gave this real, user-
    // facing throttle no Retry-After header, a bare "Error" <title>, no
    // <h1> (unlike this route's own 200 success page), and no way back to
    // /for-firms/. Purpose-built response fixes all four. Typed firm name/
    // email being lost on throttle is real too (this is a full-page POST,
    // not AJAX) but isn't fixed here -- echoing submitted values back would
    // mean parsing the body BEFORE the rate-limit check, reordering a
    // security-relevant check ahead of doing real work for an IP already
    // being throttled; left as a separate, deliberate follow-up rather than
    // bundled into this fix.
    const homeUrl = env.STATIC_SITE_BASE_URL || "";
    return new Response(
      htmlPage(
        "Slow down a little",
        "<h1>Slow down a little</h1><p>Too many submissions from this address. Please try again in about " +
          "10 minutes.</p>" +
          `<p><a href="${homeUrl}/for-firms/">&larr; Back to Deadline-Radar for Firms</a></p>`,
        homeUrl
      ),
      { status: 429, headers: { "Content-Type": "text/html; charset=utf-8", "Retry-After": String(RATE_LIMIT_FIRM_LEAD.windowSeconds) } }
    );
  }

  let raw: string;
  try {
    raw = await request.text();
  } catch {
    return errorPage(400, "Something went wrong processing that request.");
  }
  if (raw.length === 0 || raw.length > MAX_BODY_BYTES) {
    return errorPage(400, "Request too large or empty.");
  }

  let form: Record<string, string>;
  try {
    form = Object.fromEntries(new URLSearchParams(raw).entries());
  } catch {
    return errorPage(400, "Something went wrong processing that request.");
  }

  // Honeypot: same "any non-empty raw value, including whitespace-only"
  // check as handleSubscribe() -- silently looks like success to a bot.
  const honeypotValue = form[HONEYPOT_FIELD_NAME];
  if (honeypotValue !== undefined && honeypotValue !== "") {
    return htmlResponse(200, firmLeadSuccessPage(env));
  }

  for (const value of Object.values(form)) {
    if (hasControlChars(value)) {
      return errorPage(400, "Invalid characters in submission.");
    }
  }

  const email = (form.email ?? "").trim();
  if (!isValidEmail(email)) {
    // AuditLab RL-17 (LOW, 2026-12-08): same as RL-16 in handleSubscribe --
    // a typo is a correction, not volume, so refund the slot.
    await releaseRateLimitHit(env.DB, ip, "firm_lead");
    return errorPage(400, "That doesn't look like a valid email address.");
  }

  const turnstile = await checkTurnstile(form["cf-turnstile-response"], env.TURNSTILE_SECRET_KEY, true);
  if (turnstile === "unavailable") {
    // AuditLab RL-15: our dependency failed, not the caller; refund the slot.
    await releaseRateLimitHit(env.DB, ip, "firm_lead");
    return errorPage(503, TURNSTILE_UNAVAILABLE_MESSAGE);
  }
  if (turnstile !== "ok") {
    return errorPage(400, TURNSTILE_REJECTED_MESSAGE);
  }

  const firmNameRaw = (form.firm_name ?? "").trim().slice(0, MAX_FIRM_NAME_LEN);
  const firmName = firmNameRaw.length > 0 ? firmNameRaw : null;
  const staffCountHintRaw = (form.staff_count_hint ?? "").trim().slice(0, MAX_STAFF_COUNT_HINT_LEN);
  const staffCountHint = staffCountHintRaw.length > 0 ? staffCountHintRaw : null;

  await store.addFirmLead(env.DB, { email, firmName, staffCountHint });

  return htmlResponse(200, firmLeadSuccessPage(env));
}

// ---------------------------------------------------------------------------
// migration 0008 -- firm accounts + login/session auth. This is the repo's
// FIRST real login system: every route above this line is a capability-URL
// token (one purpose, then inert), never a standing account. Auth-bypass is
// the top risk here (a later step adversarially tests whether firm A's
// admin can ever see firm B's data) -- requireFirmSession() at the bottom
// of this section is the ONE place every future firm-scoped route (staff
// CRUD, the dashboard itself -- neither built in this step) must call
// first, and is written to make that a single obvious line, not something
// easy to forget.
// ---------------------------------------------------------------------------

// Same anti-enumeration posture as SUBSCRIBE_SUCCESS_PAGE / FIRM_LEAD_SUCCESS_PAGE
// above: /firm/signup and /firm/login BOTH return this exact page regardless
// of which internal branch ran (new firm created, existing firm found and
// re-sent a link, honeypot no-op, or -- for /firm/login only -- no firm at
// all for that email). The copy is deliberately non-committal ("if that
// address has...") so it's truthful in every branch and never reveals
// whether a given email has an account.
/**
 * 2026-07-30 (UX fix): a first-time firm submitting the Sign In form here
 * used to land on this exact page with ZERO navigation and ZERO email ever
 * sent (handleFirmLogin no-ops for an unknown email, by design -- see its
 * own anti-enumeration comment) -- a real dead end for a brand-new
 * customer. Two additions, both deliberately generic (shown identically
 * regardless of whether the submitted email actually has an account, so
 * the anti-enumeration property this page exists for is unchanged): a
 * pointer to the Create-account form for anyone who doesn't already have
 * one, and a way back to the site instead of a blank terminal page.
 * `env.STATIC_SITE_BASE_URL` is the same preview-vs-production absolute-
 * vs-relative link pattern already used for the /firm/login/verify and
 * /firm/logout redirects just below.
 */
/** Short-lived cookie binding an in-flight OAuth handshake to the browser
 * that started it (migration 0011). SameSite=Lax is required, not Lax by
 * habit: the callback arrives as a cross-site TOP-LEVEL GET navigation
 * from the provider, which Lax permits and Strict would block -- Strict
 * here would break every SSO sign-in. 10 minutes matches the handshake TTL. */
const OAUTH_HANDSHAKE_COOKIE_NAME = "dr_oauth_handshake";

function oauthHandshakeSetCookieHeader(rawBinding: string): string {
  return (
    `${OAUTH_HANDSHAKE_COOKIE_NAME}=${encodeURIComponent(rawBinding)}; HttpOnly; Secure; ` +
    `SameSite=Lax; Path=/; Max-Age=600`
  );
}

/** Clears the short-lived handshake cookie. AuditLab SSO-D, 2026-08-03: this
 * existed with a docstring claiming exactly this, but no callback response
 * ever actually sent it -- harmless (the state row behind it is already
 * single-use and the cookie self-expires at 600s regardless), but a comment
 * claiming a control that isn't wired in is worse than no comment. Now
 * called from every successful-callback response via oauthSuccessResponse(). */
function oauthHandshakeClearCookieHeader(): string {
  return `${OAUTH_HANDSHAKE_COOKIE_NAME}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
}

/** The 302-with-session-cookie response every successful SSO callback
 * branch (existing identity, race-fallback, fresh link) returns. Also clears
 * the handshake cookie -- see oauthHandshakeClearCookieHeader(). */
function oauthSuccessResponse(env: Env, rawSessionToken: string): Response {
  const headers = new Headers({ Location: `${env.STATIC_SITE_BASE_URL || ""}/firm-dashboard/` });
  headers.append("Set-Cookie", firmSessionSetCookieHeader(rawSessionToken, env));
  headers.append("Set-Cookie", oauthHandshakeClearCookieHeader());
  return new Response(null, { status: 302, headers });
}

/** One message for every credential failure -- no such firm, no password
 * set, wrong password. Distinct wording per branch would rebuild exactly
 * the enumeration oracle the timing equalization exists to close. */
const INVALID_CREDENTIALS_MESSAGE = "That email and password combination isn't right.";

const SSO_FAILED_MESSAGE = "We couldn't complete that sign-in. Please try again.";

// ERR-4 (AuditLab, 2026-08-21): the three StaleDataError catch sites below
// used to render err.message verbatim to the customer -- internal operator
// diagnostic tone ("REFUSING:", "as_of_date", "last_verified", "pass") built
// for the console.log/notifyOperatorOfStaleData() paths, not for a CPA
// mid-signup. Same class as ERR-1, one shared plain-language string instead
// of three independently-drifting ones. err.message stays exactly as-is on
// the operator paths -- only the customer-facing response changes.
// UX-16 (AuditLab, 2026-08-29; premise corrected 2026-10-18 per STALE-56):
// "check back in a few hours" is a specific temporal promise nothing in
// the system can keep. The guard's anchor is always the OLDEST record --
// recovery for the manual-recipe records that anchor it is 100% manual
// (a human re-verifying the flagged citation); the automated reverify
// lane (scripts/reverify/runner.py) cannot stamp them, since their
// sources are robots.txt-disallowed. So no interval can be promised in
// the only case a customer ever sees this message, even though most
// records now carry an automated last_verified. Shown at the exact
// moment a prospective customer is turned away, this could be told to
// "check back in a few hours" for 14+ days straight. Dropped the interval
// rather than replace it with a different guess -- errorPage() already
// links every 503 to /contact/ for anyone who wants a real answer.
// STALE-68 (AuditLab, 2026-10-21): used to name only "signups and account
// changes" -- but STALE-71 (AuditLab, 2026-10-21) found the "reminder
// emails" clause overclaimed: it read as covering the on-demand per-staff
// reminder button too, which this message is never shown on and which
// isn't freshness-gated (handleFirmStaffCpeReminder has no
// checkDataFreshness() call, unlike the 4 call sites below). Scheduled
// reminder sends are still genuinely paused (scheduler.ts's 7
// checkDataFreshness() passes) but that isn't a customer-facing action on
// any page this message appears on, so it's dropped here rather than left
// to imply a pause this message's own call sites don't enforce.
const STALE_DATA_CUSTOMER_MESSAGE =
  "Deadline-reminder sign-ups and account changes are temporarily paused while we re-verify our reference data, to make sure the date we give you is right. Please check back soon.";

const SSO_UNVERIFIED_EMAIL_MESSAGE =
  "Your provider didn't confirm that email address is verified, so we can't connect it to a Deadline-Radar account. Please verify the address with your provider and try again.";

const SSO_NO_ACCOUNT_MESSAGE =
  "We couldn't find a Deadline-Radar firm account for that email address. Please create your firm account first, then connect this sign-in method.";

const SSO_EMAIL_REASSIGNED_MESSAGE =
  "This sign-in method was connected under a different admin email, which has since changed. Please sign in with the current admin email (or a password/magic link) and reconnect it from the Account tab.";

// AuditLab ROLE-1 (MEDIUM, 2026-08-07): migration 0045 gave every firm more
// than one signed-in identity, each with its own role -- but
// firm_oauth_identities has no member_id column (a known, flagged scope
// limit -- see handleOauthCallback()'s own comment), so createSession()
// falls back to the firm's PRIMARY member whenever no memberId is passed.
// A brand-new Google link for a NON-primary member's verified email would
// silently mint a session attributed to the PRIMARY member (a Partner) --
// a real privilege-escalation path the moment any endpoint gates on role,
// which requireFirmRole() now does. Cheapest correct fix until per-member
// OAuth linking exists: refuse to link/sign-in via SSO for anyone who
// isn't the firm's primary member. Fails closed, and matches this
// account's actual pre-0045 behavior exactly (there was only ever one
// person to resolve to). The already-linked-identity branch above needs no
// equivalent check: by the time this restriction is in place, every row
// that can ever exist in firm_oauth_identities was linked by a primary
// member, so it can never point at anyone else.
const SSO_NON_PRIMARY_MEMBER_MESSAGE =
  "Google sign-in is available for your firm's primary contact only right now. Please sign in with a password or emailed link instead.";

// AuditLab SSO-C, 2026-08-03: every SSO error page was a dead end -- the
// `link` param errorPage() grew in 38baca94 specifically to kill this class
// of page, but SSO never actually used it. Two destinations cover all of
// them: back to sign-in (works for anything the reader can just retry or
// switch method for) and contact (the two suspended-firm cases, where
// retrying accomplishes nothing).
function ssoSigninLink(env: Env): { href: string; text: string } {
  return { href: `${env.STATIC_SITE_BASE_URL || ""}/firm-login/`, text: "Go to firm sign-in" };
}
function ssoContactLink(env: Env): { href: string; text: string } {
  return { href: `${env.STATIC_SITE_BASE_URL || ""}/contact/`, text: "Contact us" };
}

function firmLoginSentPage(env: Env): string {
  const homeUrl = env.STATIC_SITE_BASE_URL || "";
  return htmlPage(
    "Check your email",
    "<h1>Check your email</h1><p>If that email has (or can have) a Deadline-Radar firm account, we've " +
      `just sent a sign-in link. It expires in ${store.formatTokenTtl(store.LOGIN_TOKEN_TTL_MINUTES)} and works once &mdash; if it's expired by ` +
      "the time you click it, just request a new one.</p>" +
      `<p>New here? If you haven't created a firm account yet, nothing will arrive for that address &mdash; ` +
      `<a href="${homeUrl}/firm-login/">create your account</a> instead.</p>` +
      `<p><a href="${homeUrl}/">&larr; Back to the homepage</a></p>`
  );
}

/**
 * The one response POST /subscriber/login ever returns -- real send,
 * no-such-subscriber, and honeypot alike. See that handler's own comment
 * for why the branch must be invisible.
 *
 * The second paragraph is what stops this being a dead end for someone who
 * never signed up: it can't ask "did you mean to create an account?"
 * conditionally without leaking the branch, so it offers the signup path
 * unconditionally, to everyone, as ordinary copy.
 */
function subscriberLoginSentPage(env: Env): string {
  const homeUrl = env.STATIC_SITE_BASE_URL || "";
  return htmlPage(
    "Check your email",
    "<h1>Check your email</h1><p>If we're tracking any renewal deadlines for that address, we've " +
      `just sent a sign-in link. It expires in ${store.formatTokenTtl(store.SUBSCRIBER_LOGIN_TOKEN_TTL_MINUTES)} and works once &mdash; if it's expired by ` +
      "the time you click it, just request a new one. If you had an older link from us, it's no " +
      "longer valid &mdash; this new one is the one to use.</p>" +
      `<p>Not signed up yet? Nothing will arrive for an address we don't have &mdash; ` +
      `<a href="${homeUrl}/">pick your state</a> to start getting free renewal reminders.</p>`
  );
}

/**
 * Shared by handleFirmSignup() and handleFirmLogin(): issues a login token
 * for `firmId` and, best-effort, emails it. Wrapped so ANY failure (SendGrid
 * down, daily cap hit, build error) never surfaces as an error response --
 * same posture as handleSubscribe()'s confirmation-email send: the caller
 * always returns the same generic success page regardless of whether this
 * actually sent anything, both for anti-enumeration and because a mail
 * failure here must not be the requester's problem.
 *
 * Deliberately follows /subscribe's existing "no SENDGRID_API_KEY => no-op,
 * don't crash" convention (see env.ts's own docstring) -- unconfigured
 * sending degrades to "token created in the DB, nothing emailed" rather
 * than an error.
 */
async function issueAndSendFirmLoginLink(
  env: Env,
  firmId: string,
  adminEmail: string,
  purpose: store.LoginTokenPurpose = "login",
  adminName: string | null = null,
  /** migration 0045: WHICH member this link is for -- optional (defaults
   * to the firm's primary_member_id inside createLoginToken()), but every
   * caller that has already resolved a SPECIFIC member (e.g. a
   * non-primary member requesting their own "email me a sign-in link")
   * must pass it explicitly, or the token would silently default to the
   * primary contact regardless of who actually asked. */
  memberId?: string
): Promise<void> {
  const { rawToken } = await store.createLoginToken(env.DB, firmId, purpose, undefined, memberId);
  if (!env.RESEND_API_KEY) return;
  try {
    const underCap = await checkAndCountActionSend(env.DB, actionDailySendCap(env), {
      // SEC-109: firm sign-in link (class firm_link) -- may spend the reserved top third of the cap.
      authCritical: "firm_link",
    });
    if (!underCap) return;
    const loginUrl = `${actionBaseUrl(env)}/firm/login/verify?token=${encodeURIComponent(rawToken)}`;
    // COPY HONESTY (2026-07-31): a link issued from "Forgot password" must
    // say it leads to setting a password. An email promising a plain sign-in
    // and then landing on a password screen is the same class of mismatch as
    // the bug this fixes, just pointed the other way.
    const built = buildFirmLoginEmail(loginUrl, purpose === "password_reset", adminName);
    const ok = await sendEmail(env.RESEND_API_KEY, adminEmail, built, env.EMAIL_ALLOWLIST, env.EMAIL_PREVIEW_LOG_BODY);
    // AuditLab DROP-2 (MEDIUM, 2026-08-21): the return value used to be
    // discarded here -- a clean `false` (SendGrid refused the send) was
    // indistinguishable from success, on the ONE path where a failure locks
    // someone out entirely. The RESPONSE must still never depend on this
    // (see the reasoning below), but a log line is the difference between
    // "wrangler tail shows nothing" and "wrangler tail shows why".
    if (!ok) console.log(`[firm-login-link] send returned false for firm ${firmId}`);
  } catch (err) {
    // Swallow -- same reasoning as every other best-effort send in this
    // file: the caller's response must never depend on whether this
    // succeeded. Logged rather than truly silent, same DROP-2 fix.
    console.log(`[firm-login-link] error for firm ${firmId}: ${String(err)}`);
  }
}

const ROLE_LABELS: Record<store.FirmMemberRole, string> = {
  partner: "Partner",
  office_manager: "Office Manager",
  staff: "Staff",
};

/**
 * migration 0045 (roadmap #11/#13/#14): issues the SAME kind of "login"-
 * purpose token issueAndSendFirmLoginLink() does, just for a brand-new
 * member instead of a returning one -- clicking it lands on the ordinary
 * /firm/login/verify flow, which already handles "this member has never
 * signed in before" via markFirmMemberJoined(), so no separate accept
 * endpoint is needed. Only the EMAIL COPY differs (buildFirmMemberInviteEmail
 * instead of buildFirmLoginEmail), since the recipient has no prior context.
 *
 * demo_locked NOT checked here (see check_demo_locked_email_coverage()'s
 * allowlist entry for this function in preship_gate.py): handleFirmMemberInvite()
 * below 403s the WHOLE request for a demo_locked firm before this is ever
 * called, the same front-door posture handleFirmPasswordSet()/
 * handleFirmChangeEmailRequest()/handleFirmAccountDelete() already use --
 * an invite creates a real login-capable identity from an admin-suppliable
 * address, which is exactly the class of self-serve credential path Devin
 * ruled out entirely for the shared demo account.
 */
async function issueAndSendFirmMemberInviteEmail(
  env: Env,
  firmId: string,
  memberId: string,
  email: string,
  firmName: string,
  roleLabel: string,
  inviterName: string | null
): Promise<void> {
  const { rawToken } = await store.createLoginToken(env.DB, firmId, "login", undefined, memberId);
  if (!env.RESEND_API_KEY) return;
  try {
    // SEC-109: deliberately NOT authCritical (see sender.ts
    // AUTH_SEND_CLASS_TENTHS) -- a stalled invite delays onboarding but
    // locks nobody out and hides no account change.
    const underCap = await checkAndCountActionSend(env.DB, actionDailySendCap(env));
    if (!underCap) return;
    const loginUrl = `${actionBaseUrl(env)}/firm/login/verify?token=${encodeURIComponent(rawToken)}`;
    const built = buildFirmMemberInviteEmail(loginUrl, firmName, roleLabel, inviterName);
    await sendEmail(env.RESEND_API_KEY, email, built, env.EMAIL_ALLOWLIST, env.EMAIL_PREVIEW_LOG_BODY);
  } catch {
    // Swallow -- same reasoning as issueAndSendFirmLoginLink() above.
  }
}

/**
 * POST /firm/signup -- body: `name` (firm name), `admin_email`. Same
 * hardening pipeline as handleFirmLead() (rate limit -> body-size cap ->
 * honeypot -> control-char check -> email format -> Turnstile).
 *
 * Anti-enumeration judgment call: if `admin_email` already has a firm, this
 * does NOT create a second one and does NOT say so -- it just sends that
 * firm a fresh login link, exactly like a /firm/login request would. An
 * attacker probing "does this email already have an account" gets the
 * identical response either way (firmLoginSentPage(env)), matching this
 * codebase's existing SUBSCRIBE_SUCCESS_PAGE / FIRM_LEAD_SUCCESS_PAGE
 * convention of one generic response regardless of internal branch.
 */
// Roadmap #31 (2026-08-09, referral program). Matches newReferralCode()'s
// own alphabet/length exactly (store.ts) -- cheap format validation before
// this attacker-controlled input reaches a DB lookup.
const REFERRAL_CODE_PATTERN = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/;

async function handleFirmSignup(request: Request, env: Env, ip: string): Promise<Response> {
  const allowed = await checkRateLimit(env.DB, ip, "firm_signup", RATE_LIMIT_FIRM_SIGNUP);
  if (!allowed) {
    // AuditLab ERR-6 (LOW, 2026-08-21, orchestrator-approved): RL-2's own
    // fix/wording (2026-08-04) already reached the individual subscribe
    // and newsletter forms -- the same shared-office-IP scenario applies
    // even more here, not less (a firm's whole staff signing up together
    // from one office is the expected arrival pattern for this route, the
    // paid product's front door), but this site was skipped. Matches the
    // sibling wording exactly, including the noun (orchestrator DROP-2
    // ruling, 2026-08-21: an earlier version of this comment claimed an
    // exact match while the noun still said "requests" -- fixed here).
    return errorPage(429, "Too many signups from this address. Please try again in about 10 minutes.");
  }

  let raw: string;
  try {
    raw = await request.text();
  } catch {
    return errorPage(400, "Something went wrong processing that request.");
  }
  if (raw.length === 0 || raw.length > MAX_BODY_BYTES) {
    return errorPage(400, "Request too large or empty.");
  }

  let form: Record<string, string>;
  try {
    form = Object.fromEntries(new URLSearchParams(raw).entries());
  } catch {
    return errorPage(400, "Something went wrong processing that request.");
  }

  const honeypotValue = form[HONEYPOT_FIELD_NAME];
  if (honeypotValue !== undefined && honeypotValue !== "") {
    return htmlResponse(200, firmLoginSentPage(env));
  }

  for (const value of Object.values(form)) {
    if (hasControlChars(value)) {
      return errorPage(400, "Invalid characters in submission.");
    }
  }

  const email = (form.admin_email ?? "").trim();
  if (!isValidEmail(email)) {
    // AuditLab RL-17 (LOW, 2026-12-08): same as RL-16 in handleSubscribe --
    // a typo is a correction, not volume, so refund the slot.
    await releaseRateLimitHit(env.DB, ip, "firm_signup");
    return errorPage(400, "That doesn't look like a valid email address.");
  }
  // Task #7 (2026-08-06): see handleSubscribe()'s own comment on this same
  // check for why it's unconditional, ahead of the existing-account
  // exemption the disposable/competitor domain gate below still has.
  if (await store.isEmailBlocklisted(env.DB, email)) {
    return errorPage(400, "We're not able to add that address right now.");
  }
  const nameRaw = (form.name ?? "").trim().slice(0, MAX_FIRM_NAME_LEN);
  if (nameRaw.length === 0) {
    return errorPage(400, "Please enter your firm's name.");
  }
  // Optional (2026-08-05, Devin: "to make the email more personal when I
  // email them") -- never required, same "empty -> null, never an error"
  // convention as handleSubscribe()'s first_name field. AuditLab review
  // (2026-08-05): sanitizeFreeText() strips C1 control chars (U+0080-U+009F)
  // that the blanket hasControlChars() sweep above does not cover (that regex
  // is /[\x00-\x1f\x7f]/, ASCII-only) -- no exploitable path today (this
  // field only ever reaches an email BODY greeting, never a subject/header),
  // but every other free-text field in this file uses sanitizeFreeText(), and
  // matching that standard here costs nothing.
  const adminName = sanitizeFreeText(form.admin_name, MAX_ADMIN_NAME_LEN);

  // Trial gate (2026-07-30, BUILD v2 item 4): a free-pilot firm account is a
  // real product surface a competitor could use to see how this works. Looked
  // up BEFORE the gate (not after) and skipped entirely when a firm already
  // exists for this email -- an adversarial RE-QA pass on the first version
  // of this gate (which ran unconditionally) correctly caught that blocking
  // an EXISTING account's repeat visit to the signup form would be a real
  // regression from today's silent-resend behavior, and that this product's
  // own target market includes solo practitioners who may only have a
  // personal-email-provider address as their "business" email -- an already-
  // created account under such a domain must keep working. This does mean
  // POST /firm/signup's response can now distinguish "blocked domain, has an
  // account" (generic resend) from "blocked domain, no account" (explicit
  // 400) -- a narrow anti-enumeration exception scoped ONLY to the 24
  // hardcoded domains in validation.ts, accepted as the better tradeoff (see the
  // "existing account" test for exactly what this proves).
  // Deliberately NOT applied to /firm/login at all: an existing account must
  // always be able to sign back in regardless of what domain it was created
  // under. Exempts env.EMAIL_ALLOWLIST addresses (preview/staging only, never
  // set in production -- see sender.ts's isEmailAllowlisted docstring) so a
  // real tester can still stand up a preview firm under their own personal
  // address, same posture as the rest of this Worker's EMAIL_ALLOWLIST gate.
  // migration 0045: findFirmMemberByEmail(), not findFirmByAdminEmail() --
  // the member table is the authoritative "does this email already have
  // firm access anywhere" answer now (a firm's admin_email is a mirror of
  // its PRIMARY member's email, which is not necessarily every member's
  // email).
  const existing = await store.findFirmMemberByEmail(env.DB, email);
  if (!existing && !isEmailAllowlisted(env.EMAIL_ALLOWLIST, email)) {
    const domainGate = checkSignupDomainGate(email);
    if (domainGate.blocked) {
      // Distinct copy per reason. A disposable address is a deliverability
      // problem the user can fix in seconds by using a real one, and saying
      // so is more useful than a generic refusal -- this product's entire
      // value is emailing you before a deadline, which a temp-mail address
      // structurally cannot receive.
      return errorPage(
        400,
        domainGate.reason === "disposable"
          ? "That looks like a temporary or disposable email address. Deadline-Radar works by emailing " +
              "you before your renewal is due, so please use an address you'll still be able to read " +
              "in a year -- a personal address is completely fine."
          : "We don't offer trial accounts to other compliance-software vendors."
      );
    }
  }

  // AuditLab TS-1 (2026-08-05, revised after correction; count/framing
  // corrected by TS-3, 2026-08-21): this is the ONE relaxed route that
  // creates a real TENANT (a new `firms` row with an attacker-chosen
  // name) -- the distinction that actually justifies making it strict, not
  // "the others only send an email" (4 of the other 6 relaxed routes also
  // persist a row -- addPending/recordResend, addNewsletterSubscriber,
  // addFirmLead, createFeatureIdeaNotifySignup -- just never a firm/tenant
  // record). AuditLab's explicit revised recommendation was to re-require
  // the token HERE specifically while leaving the tenant-free routes
  // relaxed, so this does NOT pass allowMissingToken. An ad-blocked
  // visitor hitting this one still gets a real, actionable error instead
  // of the original silent dead
  // end: the informational notice near the widget (visible after ~4s if it
  // never resolves) plus this message's own explicit "allow
  // challenges.cloudflare.com" instruction -- the fallback for THIS one
  // route is a clear explanation, not a bypass.
  const turnstile = await checkTurnstile(form["cf-turnstile-response"], env.TURNSTILE_SECRET_KEY);
  if (turnstile === "unavailable") {
    // AuditLab RL-15: our dependency failed, not the caller; refund the slot.
    await releaseRateLimitHit(env.DB, ip, "firm_signup");
    return errorPage(503, TURNSTILE_UNAVAILABLE_MESSAGE);
  }
  if (turnstile !== "ok") {
    return errorPage(
      400,
      "Verification failed. If you use an ad blocker or privacy extension, allow " +
        "challenges.cloudflare.com for this page and try again."
    );
  }

  // AuditLab RL-7 (2026-08-06): second bucket keyed on the RECIPIENT, same
  // shape as RL-6's fix on /firm/login just above. Unlike that route, this
  // one always sends on every non-blocked, Turnstile-passed submission (no
  // anti-enumeration branch to piggyback on -- the domain gate above already
  // distinguishes "has an account" from "doesn't" for blocked domains), so
  // the bucket is charged unconditionally on every such submission.
  // SEC-42 (2026-10-24): keyed on cooldownKey(), not normalizeEmail() --
  // the latter left one bucket per +tag/dot alias of the same inbox
  // (victim+1@, vic.tim@, ...), so 5/hour per alias was effectively
  // unbounded per recipient. And charged HERE, before the referral claim
  // and createFirm(), not right before the send: a refused alias must cost
  // no firm/member row and no referral-code use, or the bucket bounds the
  // sends but not the row spam. cooldownKey() folds dots at every domain,
  // so two people at one domain can share this signup allowance -- the
  // same trade /subscribe and /newsletter/subscribe already accept.
  const signupAccountAllowed = await checkRateLimit(
    env.DB,
    `account:${store.cooldownKey(email)}`,
    "firm_signup_account",
    RATE_LIMIT_FIRM_SIGNUP_ACCOUNT
  );
  if (!signupAccountAllowed) {
    return errorPage(429, "Too many requests for this account. Please try again later.");
  }

  // AuditLab F-4, 2026-08-02: `existing` was checked above, but nothing
  // stopped two concurrent signups for the same email from BOTH seeing
  // `existing === null` and both reaching createFirm() -- a plain TOCTOU
  // window, reproduced with two concurrent requests from the same IP (the
  // rate-limit bucket doesn't serialize them). Migration 0015 added a
  // UNIQUE index on the normalized admin_email specifically so the LOSING
  // insert now fails loudly instead of silently creating an unreachable
  // second row (findFirmByAdminEmail() is LIMIT 1 with no ORDER BY -- only
  // one of the two would ever be reachable by any auth path, orphaning the
  // other's roster). Caught here and re-read, same posture as
  // handleOauthCallback()'s existing linkOauthIdentity() race handling: a
  // concurrent winner is not an error condition for THIS request, it's the
  // expected outcome of the exact race this migration exists to survive.
  let firmId: string;
  let memberId: string;
  // Existing member's own stored name (if any) wins on a resend -- this
  // request's adminName field only ever applies to a BRAND NEW firm; a
  // repeat /firm/signup submission must not silently overwrite a name the
  // member already has on file (or blank it out, if this attempt left the
  // field empty).
  let resolvedAdminName = adminName;
  if (existing) {
    firmId = existing.firm_id;
    memberId = existing.id;
    resolvedAdminName = existing.name;
  } else {
    // Roadmap #31 (2026-08-09, referral program). Optional -- never
    // required, same "empty -> null, never an error" convention as
    // admin_name above. An unresolvable/malformed code, or one that fails
    // a self-referral check, is silently ignored: the signup proceeds
    // identically to today with referredByFirmId left null, never a 400.
    // Self-referral checks happen HERE, not in store.ts -- createFirm()
    // persists whatever referredByFirmId it's given, it doesn't validate.
    // Adversarial review (2026-08-09, model: opus, requested by Devin --
    // "ensure there's no exploit"): cooldownKey() (not normalizeEmail())
    // for the email comparison -- it folds Gmail-style +tag/dot variants
    // (owner+r1@gmail.com === owner@gmail.com), the cheapest realistic
    // self-referral trick. This is NOT a complete same-human check (any
    // two genuinely different inboxes the same person controls still pass
    // it) -- the real backstop against a profitable loop is the reward-
    // reversal-on-refund hook in handleFirmAccountDelete(), not this
    // string comparison; see that function's own comment.
    // Referral v2 (2026-08-09): a code is now capped at 10 uses and can be
    // rotated out from under this lookup by a concurrent invoice.created
    // webhook (see store.incrementReferralCodeUse()'s own docstring for the
    // race this closes). incrementReferralCodeUse() is the SOLE gate for
    // both "still the current code" and "under the cap" -- a resolved
    // referrer whose code has since rotated, or is already at 10 uses,
    // fails this exactly like an unresolvable code always has: silently,
    // never a 400.
    let referredByFirmId: string | null = null;
    const referralCodeRaw = (form.referral_code ?? "").trim().toUpperCase();
    if (REFERRAL_CODE_PATTERN.test(referralCodeRaw)) {
      const referrer = await store.findFirmByReferralCode(env.DB, referralCodeRaw);
      if (referrer) {
        const sameEmail = store.cooldownKey(referrer.admin_email) === store.cooldownKey(email);
        const sameIp = Boolean(referrer.signup_ip) && referrer.signup_ip === ip;
        if (!sameEmail && !sameIp) {
          const claimed = await store.incrementReferralCodeUse(env.DB, referrer.id, referralCodeRaw);
          if (claimed) {
            referredByFirmId = referrer.id;
          }
        }
      }
    }

    try {
      const created = await store.createFirm(env.DB, {
        name: nameRaw,
        adminEmail: email,
        adminName,
        tosAcceptedVersion: TERMS_VERSION,
        referredByFirmId,
        signupIp: ip,
      });
      firmId = created.id;
      memberId = created.memberId;
    } catch {
      const raced = await store.findFirmMemberByEmail(env.DB, email);
      if (!raced) throw new Error("firm signup: insert failed and no concurrent winner found");
      firmId = raced.firm_id;
      memberId = raced.id;
      resolvedAdminName = raced.name;
    }
  }

  await issueAndSendFirmLoginLink(env, firmId, email, undefined, resolvedAdminName, memberId);

  return htmlResponse(200, firmLoginSentPage(env));
}

/**
 * POST /firm/login -- body: `admin_email` only. If a firm exists for that
 * email, issues + emails a fresh login link. If NOT, this is a silent no-op
 * -- but the response is IDENTICAL either way (firmLoginSentPage(env)): never
 * reveal whether a given email has an account.
 */
async function handleFirmLogin(request: Request, env: Env, ip: string, ctx: ExecutionContext): Promise<Response> {
  // AuditLab ERR-6 durability note (2026-08-21, orchestrator-approved,
  // optional): unlike the signup-shaped 429s (RL-2, ERR-5, ERR-6 above),
  // this vague "later" is DELIBERATE, not unfinished -- this is an
  // authentication throttle (same posture at every other login/2FA/
  // password/OAuth rate limit in this file), and telling an attacker
  // hammering it exactly when the door reopens is a real cost with no
  // matching benefit the way it has for a shared-office-IP signup burst.
  // Recorded once here so a future consistency pass doesn't "fix" this
  // cluster into naming a concrete wait.
  const allowed = await checkRateLimit(env.DB, ip, "firm_login", RATE_LIMIT_FIRM_LOGIN);
  if (!allowed) {
    return errorPage(429, "Too many requests from this address. Please try again later.");
  }

  let raw: string;
  try {
    raw = await request.text();
  } catch {
    return errorPage(400, "Something went wrong processing that request.");
  }
  if (raw.length === 0 || raw.length > MAX_BODY_BYTES) {
    return errorPage(400, "Request too large or empty.");
  }

  let form: Record<string, string>;
  try {
    form = Object.fromEntries(new URLSearchParams(raw).entries());
  } catch {
    return errorPage(400, "Something went wrong processing that request.");
  }

  const honeypotValue = form[HONEYPOT_FIELD_NAME];
  if (honeypotValue !== undefined && honeypotValue !== "") {
    return htmlResponse(200, firmLoginSentPage(env));
  }

  for (const value of Object.values(form)) {
    if (hasControlChars(value)) {
      return errorPage(400, "Invalid characters in submission.");
    }
  }

  const email = (form.admin_email ?? "").trim();
  if (!isValidEmail(email)) {
    // AuditLab RL-17 (LOW, 2026-12-08): same as RL-16 in handleSubscribe --
    // a typo is a correction, not volume, so refund the slot.
    await releaseRateLimitHit(env.DB, ip, "firm_login");
    return errorPage(400, "That doesn't look like a valid email address.");
  }

  const turnstile = await checkTurnstile(form["cf-turnstile-response"], env.TURNSTILE_SECRET_KEY, true);
  if (turnstile === "unavailable") {
    // AuditLab RL-15: our dependency failed, not the caller; refund the slot.
    await releaseRateLimitHit(env.DB, ip, "firm_login");
    return errorPage(503, TURNSTILE_UNAVAILABLE_MESSAGE);
  }
  if (turnstile !== "ok") {
    return errorPage(400, TURNSTILE_REJECTED_MESSAGE);
  }

  // Which affordance the user came from. Client-supplied, and that is fine:
  // it only decides what the user is asking FOR, and the answer is then
  // written onto the server-side token row. An attacker submitting
  // intent=reset for someone else's address cannot reach the resulting link
  // -- it goes to that account's own inbox, exactly like any other magic
  // link. What they must never be able to do is flip the meaning of a token
  // at REDEMPTION time, which is why the purpose is stored, not passed
  // through the URL. See migration 0013.
  //
  // M2 (adversarial review, 2026-08-05, Task #29): store.normalizeLoginTokenPurpose()
  // widened to also accept "email_change" for POST /firm/change-email's own
  // use -- but THIS is an unauthenticated, pre-session form, and
  // "email_change" is a privileged purpose that's only ever supposed to be
  // mintable by an already-signed-in admin who supplied a real target
  // address. Letting this form pass "email_change" through would let
  // anyone mint one (with pending_new_email left NULL, since this form has
  // no such field) for ANY existing firm's email -- harmless today only
  // because handleFirmLoginVerify()'s apply branch happens to also check
  // `result.pendingNewEmail`, which is one future edit away from being the
  // only thing standing between "unauthenticated request" and "privileged
  // token minted." Restricted to exactly the two intents this form can
  // legitimately produce, independent of whatever normalizeLoginTokenPurpose()
  // accepts elsewhere.
  const purpose = form.intent === "password_reset" ? "password_reset" : "login";

  // migration 0045: findFirmMemberByEmail(), not findFirmByAdminEmail() --
  // resolves the SPECIFIC member requesting a link, which may not be the
  // firm's primary contact.
  const existingMember = await store.findFirmMemberByEmail(env.DB, email);
  const existingFirm = existingMember ? await store.getFirmById(env.DB, existingMember.firm_id) : null;
  // AuditLab re-verify follow-up, 2026-08-03: a suspended firm's magic link
  // still redeems to a 403 (requireFirmSession()/handleFirmLoginVerify()
  // both check status), so this was never an access gap -- but sending the
  // email at all spends one send from the GLOBAL daily cap shared with the
  // real reminder cron, and mails an account that's been cut off for a
  // reason. `existingFirm.status === "active"` added to the SAME condition
  // (not a separate branch) -- the response stays byte-identical to "no
  // firm for this email" either way, so this does not introduce a new
  // enumeration signal.
  if (existingMember && existingFirm && existingFirm.status === "active") {
    // AuditLab RL-6 (2026-08-06): second bucket keyed on the RECIPIENT, same
    // rationale/shape as handleSubscriberLoginRequest()'s account bucket --
    // the per-IP bucket above cannot see a distributed mail-bomb aimed at
    // one firm admin. Charged only on this branch (a send would actually
    // fire), so an attacker probing addresses with no active firm cannot
    // spend it, and the response below stays identical either way -- no new
    // enumeration signal.
    //
    // SEC-73: this form accepts a missing Turnstile token so an ad-blocker
    // can't lock anyone out (AuditLab TS-2), which also lets a script spend
    // the budget for free from any IP. A request with no token gets a smaller
    // budget of its own, so draining it can't stop someone whose browser
    // solved the challenge. A bad token was refused above and never gets here.
    const tokenless = !form["cf-turnstile-response"];
    const accountAllowed = await checkRateLimit(
      env.DB,
      `account:${store.normalizeEmail(email)}`,
      tokenless ? "firm_login_account_tokenless" : "firm_login_account",
      tokenless ? RATE_LIMIT_FIRM_LOGIN_ACCOUNT_TOKENLESS : RATE_LIMIT_FIRM_LOGIN_ACCOUNT
    );
    if (accountAllowed) {
      // ctx.waitUntil, NOT await (AuditLab TIMING-1, 2026-08-17): issuing
      // the token writes to D1 and sends an HTTPS request to SendGrid, work
      // the no-such-firm branch below never does. Awaiting it made the two
      // branches differ by a visible ~100-500ms -- byte-identical bodies
      // over a plainly different response time, the same timing oracle
      // handleSubscriberLoginRequest() already had to fix (see its own
      // comment). Off the response path, both branches return immediately.
      ctx.waitUntil(issueAndSendFirmLoginLink(env, existingMember.firm_id, email, purpose, existingMember.name, existingMember.id));
    }
  }
  // No firm for this email, an inactive one, or the account bucket above was
  // exhausted: fall through to the SAME response, sending nothing -- this is
  // the anti-enumeration branch this handler exists for.

  return htmlResponse(200, firmLoginSentPage(env));
}

/**
 * POST /firm/login/verify -- verifies + consumes the raw login token, and on
 * success creates a session and sets the session cookie. Follows this
 * Worker's standard GET-render/POST-act pattern (same as /confirm,
 * /unsubscribe, /renewed, /rearm -- see ACTION_PAGES/ACTION_PATHS): the
 * emailed link itself only renders a "Sign in" button (actionConfirmPage()),
 * this handler only runs when that button's POST arrives. An earlier version
 * of this route acted directly on GET (the standard "magic link" UX), but
 * corporate mail-security gateways (Microsoft Defender Safe Links and
 * similar, common at CPA firms -- exactly this product's buyer) routinely
 * prefetch links server-side before the human clicks, which would burn the
 * single-use token on the scanner's own request and leave the real admin
 * stuck on "invalid or expired" every time. Render-then-POST avoids that
 * failure mode entirely, at the cost of one extra click.
 *
 * `optionalNewPassword` (2026-08-02): signup never asked for a password, and
 * the only way to set one afterward was to find the account panel buried in
 * the dashboard -- in practice nobody did. actionConfirmPage() now offers an
 * optional password field on this same landing page, so a firm can set one
 * as part of the SAME click that signs them in, no extra step. Deliberately
 * narrow and fails silent-safe: ignored entirely for a password-reset token
 * (that flow already has its own dedicated /set-password/ page), ignored if
 * the firm already has a password (changing an EXISTING password must go
 * through handleFirmPasswordSet's current-password check or the reset flow,
 * never sneak in here), and a too-weak value is just skipped rather than
 * blocking sign-in over an optional field -- the firm still gets in, and can
 * set a password later from the dashboard exactly as before.
 */
async function handleFirmLoginVerify(
  env: Env,
  token: string | null,
  optionalNewPassword: string | null
): Promise<Response> {
  if (!token) return errorPage(400, "Missing sign-in link.");
  const result = await store.verifyAndConsumeLoginToken(env.DB, token);
  if (!result) {
    return errorPage(
      400,
      "That sign-in link is invalid, expired, or already used. Please request a new one and try again.",
      { href: `${env.STATIC_SITE_BASE_URL || ""}/firm-login/`, text: "Go to firm sign-in" }
    );
  }
  // The token is already consumed at this point (verifyAndConsumeLoginToken
  // is single-use), so a suspended firm's still-unused link is burned by
  // this check rather than reusable later once/if reactivated -- consistent
  // with every other "prove you're allowed in, THEN act" gate in this file.
  // (AuditLab F-1, 2026-08-02: session creation itself, not just an
  // existing session's continued use, must respect firms.status.)
  const firm = await store.getFirmById(env.DB, result.firmId);
  if (!firm || firm.status !== "active") {
    return errorPage(403, "This account isn't active. Get in touch and we'll sort it out.");
  }
  // migration 0045: the specific member this token is FOR -- a removed
  // member's still-outstanding token must not be able to sign back in
  // (getFirmMemberById already excludes removed_at rows).
  const member = await store.getFirmMemberById(env.DB, result.firmId, result.memberId);
  if (!member) {
    return errorPage(403, "This account isn't active. Get in touch and we'll sort it out.");
  }

  // Roadmap #53: gate at the EARLIEST point -- immediately after the
  // ORIGINAL token is resolved to a real member, before ANY purpose-
  // specific side effect (email_change apply, opportunistic password-set,
  // session creation). Gating only the final createSession() call while
  // letting those side effects fire immediately would leave a real hole:
  // a stolen/live session could request an email change, and the confirm
  // click alone (no TOTP) would complete the takeover. purpose/
  // pendingNewEmail are carried forward on the pending row so the SAME
  // deferred side effects replay, unchanged, once TOTP succeeds -- see
  // finishFirmLoginVerify() below and migration 0047's own docstring.
  if (member.totp_enrolled_at) {
    const { rawToken } = await store.createFirm2faPendingToken(env.DB, member.id, firm.id, result.purpose, result.pendingNewEmail);
    return new Response(null, {
      status: 302,
      headers: { Location: `${env.STATIC_SITE_BASE_URL || ""}/firm-login/2fa/?pending=${encodeURIComponent(rawToken)}` },
    });
  }

  return finishFirmLoginVerify(env, firm, member, result.purpose, result.pendingNewEmail, optionalNewPassword);
}

/**
 * The deferred continuation of handleFirmLoginVerify() -- everything that
 * happens once a login token's identity is fully proven, whether that
 * proof completed in one step (no 2FA) or two (2FA: original token, then
 * a TOTP/backup code against the pending token it minted). Called from
 * TWO places: directly above when 2FA isn't enrolled, and from
 * handleFirm2faVerify() after a successful code check. `optionalNewPassword`
 * is only ever non-null from the first call site -- the 2FA-entry page has
 * no such field (a member with 2FA enrolled already has a real credential
 * by construction, so the "set a password on first login" opportunity
 * doesn't apply to that path anyway).
 */
async function finishFirmLoginVerify(
  env: Env,
  firm: store.FirmRow,
  member: store.FirmMemberRow,
  purpose: store.LoginTokenPurpose,
  pendingNewEmail: string | null,
  optionalNewPassword: string | null
): Promise<Response> {
  const result = { firmId: firm.id, memberId: member.id, purpose, pendingNewEmail };
  // Task #29: the token PROVED control of the new inbox by arriving there at
  // all -- applying the change here, not on a separate page, since (unlike
  // password_reset) there is no follow-up form to fill in first. `newEmail`
  // comes only from the TOKEN row (pendingNewEmail), never from anything
  // this request supplied -- same "intent lives on the token" rule as
  // purpose itself. updateFirmAdminEmail() returns false rather than
  // throwing on the real, expected race where someone else claimed that
  // exact address between when this link was issued and clicked; either
  // way the click still signs the admin in (they proved a real inbox),
  // just without the swap applying, and the destination query string says
  // which happened so the dashboard can show the right banner.
  let emailChangeOutcome: "applied" | "conflict" | null = null;
  if (result.purpose === "email_change" && result.pendingNewEmail) {
    // migration 0045: applies to the MEMBER's own login email first (the
    // real source of truth going forward) -- if they're also the firm's
    // primary contact, firms.admin_email is kept as a mirror of that same
    // update so every existing billing/Stripe/outbound-email call site
    // that still reads it directly keeps working unchanged.
    const applied = await store.setFirmMemberEmail(env.DB, member.id, result.pendingNewEmail);
    const alsoMirrored =
      applied && firm.primary_member_id === member.id
        ? await store.updateFirmAdminEmail(env.DB, firm.id, result.pendingNewEmail)
        : true;
    emailChangeOutcome = applied && alsoMirrored ? "applied" : "conflict";
    if (applied) {
      member.email = result.pendingNewEmail;
      if (firm.primary_member_id === member.id) firm.admin_email = result.pendingNewEmail;
      // Adversarial-review L3 (2026-08-05): any OTHER unused login/reset
      // link was minted to and sits in the OLD address's inbox. If that
      // inbox outlives the account's association with it (a departing
      // employee, a shared address later reassigned), a still-live link
      // there could otherwise sign in to THIS account after the email
      // supposedly moved away from it. This token is already consumed
      // (verifyAndConsumeLoginToken) so the WHERE used_at IS NULL below
      // cannot touch it. Deliberately does NOT also end other SESSIONS
      // here (unlike a password change) -- unlike a password, no existing
      // session's authentication becomes invalid just because the sign-in
      // ADDRESS changed, and the old-address notice email is the intended
      // remediation path if this wasn't the real admin, same as it is for
      // every other account-security email in this file.
      await store.invalidateOutstandingLoginTokensForMember(env.DB, member.id);
    }
  }
  // M1 (see actionConfirmPage's matching comment): narrowed from
  // `!== "password_reset"` to `=== "login"` so an email_change token can
  // never ALSO set a password -- the apply-side half of that fix. Without
  // this, actionConfirmPage's own gate would be the only thing stopping a
  // mistyped-address stranger from a full takeover; defense-in-depth means
  // this side must independently refuse it too, not just trust the render.
  // AuditLab DEMO-1 (LOW, 2026-08-06): the demo_locked tightening pass gated
  // setFirmPassword's other two call sites but missed this one. Inert today
  // (a demo firm has a password by the nature of the feature, so
  // !member.password_hash is false) -- but demo_locked is a raw DB column with
  // no ordering guarantee against password_hash, and the invariant Devin
  // stated ("no self-serve password path AT ALL, even inbox-proving ones")
  // applies identically here.
  // AuditLab STALE-58 (LOW, 2026-10-19): comment corrected to member.password_hash
  // -- the condition this parenthetical describes reads member.password_hash
  // (:2611), not firm.password_hash; firms.password_hash has had zero
  // production writers since migration 0045 (see SEC-34). No behavior change.
  if (
    result.purpose === "login" &&
    typeof optionalNewPassword === "string" &&
    optionalNewPassword.length > 0 &&
    validatePasswordStrength(optionalNewPassword).ok &&
    !member.password_hash &&
    !firm.demo_locked
  ) {
    try {
      await store.setFirmMemberPassword(env.DB, member.id, await hashPassword(optionalNewPassword, env.PASSWORD_PEPPER));
    } catch {
      // Never let a failed opportunistic password-set fail the sign-in
      // itself -- same posture as handleFirmPasswordLogin's rehash step.
    }
  }
  // Checked BEFORE createSession() inserts the new row -- see
  // hasAnyFirmSession()'s own docstring for why this is the signal for
  // "the firm's first-ever successful login," not account creation.
  // Deliberately still keyed on the whole FIRM, not this one member --
  // this notification means "a brand-new firm just completed signup,"
  // which is a one-time firm-level event regardless of which member (the
  // founder, today; an invited member accepting their very first invite
  // in the future) happens to be the one triggering it.
  const isFirstEverSession = !(await store.hasAnyFirmSession(env.DB, result.firmId));
  const { rawSessionToken } = await store.createSession(
    env.DB,
    result.firmId,
    member.id,
    result.purpose === "password_reset"
  );
  // migration 0045: marks THIS member as having completed a real login --
  // independent of the firm-wide notification above, this is what lets a
  // "Team" panel show an invited member's status as accepted rather than
  // still-pending. No-op if already set (the founder's very first login
  // sets it once; every login after that is a no-op UPDATE).
  await store.markFirmMemberJoined(env.DB, member.id);
  if (isFirstEverSession) {
    await sendSignupNotification(env, "firm", { email: firm.admin_email, firmName: firm.name, adminName: firm.admin_name });
  }
  // The destination comes from the TOKEN's stored purpose, never from the
  // request. A password-reset link lands directly on "Choose a password"
  // instead of the dashboard -- the whole point of the fix, since the old
  // flow signed you in and then silently forgot you had asked to reset.
  let destination = result.purpose === "password_reset" ? "/set-password/" : "/firm-dashboard/";
  if (emailChangeOutcome === "applied") destination = "/firm-dashboard/#account?email_changed=1";
  else if (emailChangeOutcome === "conflict") destination = "/firm-dashboard/#account?email_change_failed=conflict";
  return new Response(null, {
    status: 302,
    headers: {
      Location: `${env.STATIC_SITE_BASE_URL || ""}${destination}`,
      "Set-Cookie": firmSessionSetCookieHeader(rawSessionToken, env),
    },
  });
}

/**
 * POST /firm/demo-login -- mints a session directly for the shared public
 * demo account. No password, no email round-trip, no token: routed through
 * the same GET-render/POST-act, CSRF-nonce-gated machinery as
 * /firm/login/verify just above (see ACTION_PAGES/ACTION_CSRF_REQUIRED_PATHS)
 * because it hands out a session exactly like that route does.
 *
 * Orchestrator escalation (2026-08-09), reproduced live: the old
 * /firm-login/?demo=1 flow pre-filled the demo password into a real
 * password field, and Chrome's saved-credential autofill silently
 * overwrote it with a saved credential on click -- for ANY visitor who had
 * ever saved a password on this domain (their own real account, if they'd
 * signed up before), the demo button submitted THEIR credential, not the
 * demo's. The "email me a link instead" fallback worked, but nobody on the
 * team can read demo@deadline-radar.com's inbox, so even that path only
 * verifies email delivery, not an actual working session.
 *
 * This route has no credential to intercept: demo_locked already blocks
 * every consequential action for this firm (password changes, SSO linking,
 * billing, referral rewards -- see demo_locked's own call sites throughout
 * this file), and the account's password is already printed on the public
 * marketing site, so resolving straight to its row grants nothing an
 * anonymous visitor couldn't already get by typing that published password
 * in themselves. getDemoFirm() resolves by demo_locked, not a hardcoded
 * email, so this can never drift from generate.py's own DEMO_FIRM_EMAIL
 * constant.
 *
 * Adversarial review (2026-08-09, model: opus): the old password flow's
 * real throughput protection wasn't just Turnstile -- it was ALSO a
 * 10/600s cap keyed on the demo account itself, GLOBAL across every IP
 * (handleFirmPasswordLogin's own account-keyed bucket). This route has no
 * credential for such a bucket to hang off of, so RATE_LIMIT_FIRM_DEMO_LOGIN_GLOBAL
 * applies that same real cap directly, keyed on a fixed string (there is
 * exactly one demo account) -- on top of, not instead of, the generic
 * per-IP RATE_LIMIT_ACTION every action-confirm path already shares.
 * Bounds both session-table growth and the resource-exhaustion class this
 * review also found downstream (handleFirmSignOutOtherDevices's own
 * comment).
 *
 * AuditLab DEMO-6 (2026-08-09, fixed 2026-08-13): that "on top of" claim
 * was structurally true and practically inert -- RATE_LIMIT_ACTION (30/600s)
 * is looser than the global cap (10/600s), so the per-IP layer could never
 * engage before the global one for a single source; one bored visitor could
 * 429 the demo for everyone. RATE_LIMIT_FIRM_DEMO_LOGIN_PER_IP (3/600s,
 * checked FIRST, before the global bucket) closes that: a single source now
 * exhausts its own bucket well before it could exhaust the shared one.
 */
async function handleDemoLogin(env: Env, ip: string, to: string | null = null): Promise<Response> {
  const perIpAllowed = await checkRateLimit(env.DB, ip, "firm_demo_login_per_ip", RATE_LIMIT_FIRM_DEMO_LOGIN_PER_IP);
  if (!perIpAllowed) {
    return errorPage(429, "The live demo is getting a lot of traffic right now. Please try again in a few minutes.");
  }
  const globalAllowed = await checkRateLimit(env.DB, "demo-login", "firm_demo_login_global", RATE_LIMIT_FIRM_DEMO_LOGIN_GLOBAL);
  if (!globalAllowed) {
    return errorPage(429, "The live demo is getting a lot of traffic right now. Please try again in a few minutes.");
  }
  const firm = await store.getDemoFirm(env.DB);
  if (!firm) {
    return errorPage(404, "The live demo isn't set up right now. Sorry about that -- get in touch and we'll help you look around another way.");
  }
  // AuditLab residual on the ValueLab P0 fix (2026-08-24): the daily cron
  // (see scheduled()) self-heals an emptied roster, but only once every 24h
  // -- a visitor who empties it mid-day leaves the NEXT visitor looking at
  // an empty dashboard for up to a day. Checked (and, cheaply, usually
  // no-op'd) on every demo login instead, so the very next visitor after an
  // empty-out sees a populated roster immediately rather than waiting for
  // the next cron tick. Awaited, not ctx.waitUntil()'d -- the whole point
  // is that the dashboard this redirect sends them to is already populated
  // by the time it loads, not populated some indeterminate time later.
  // Best-effort: a failure here must not block the demo login itself.
  try {
    await store.reseedDemoFirmRosterIfBelowFloor(env.DB);
  } catch {
    // Non-fatal -- the daily cron will still catch it eventually.
  }
  // DEMO-11 (2026-08-27): reseed above only fills an EMPTY-below-floor
  // roster; this is the half that keeps an already-populated one's picks
  // current as `deriveDemoBaselineRoster()`'s nearest-deadline picks
  // rotate over time. Same best-effort posture as the reseed call above.
  try {
    await store.reconcileDemoFirmRosterDeadlines(env.DB);
  } catch {
    // Non-fatal -- the daily cron will still catch it eventually.
  }
  const { rawSessionToken } = await store.createSession(env.DB, firm.id);
  // ValueLab labelled-demo-doors (2026-09-22): re-validated against the
  // SAME allowlist actionConfirmPage() checked before rendering the hidden
  // field -- this is the only place that actually matters, since a request
  // could reach here with a forged/malformed `to` even if the real form
  // never offered one. Unknown/absent falls back to the pre-existing
  // behaviour, byte-identical to before this field existed.
  const destinationPath =
    to && Object.prototype.hasOwnProperty.call(DEMO_LOGIN_DESTINATIONS, to)
      ? DEMO_LOGIN_DESTINATIONS[to]
      : "/firm-dashboard/";
  return new Response(null, {
    status: 302,
    headers: {
      Location: `${env.STATIC_SITE_BASE_URL || ""}${destinationPath}`,
      "Set-Cookie": firmSessionSetCookieHeader(rawSessionToken, env),
    },
  });
}

// AuditLab 2FA-4 (MEDIUM, 2026-08-21, orchestrator-approved -- diagnosis
// and build approved, LIVE SEND HELD). Redeeming a backup code is the one
// credential-state change in this file that notifies nobody -- see
// buildFirmBackupCodeRedeemedEmail()'s own comment in emails.ts for the
// full reasoning. The orchestrator approved building the fix now but
// explicitly held the live send for Devin's own sign-off, per the standing
// "nothing sent without Devin's consent" policy set after the DEAD-2
// incident (an unrelated pass had been silently re-enabled without that
// consent exactly once already -- not repeating that mistake).
//
// DO NOT flip this to true without Devin's explicit go-ahead landing in
// the orchestrator inbox/outbox first, same as any other plan-first item.
//
// AuditLab 2FA-6 (LOW, 2026-08-21, orchestrator-approved): an earlier draft
// of this comment claimed the call site was "tested with the flag forced
// true" -- it wasn't; only the builder and the flag's own off-by-default
// behavior were. sendBackupCodeRedeemedNotice() below is the actual fix:
// everything AFTER this flag check (the cap check, the remaining-count
// query, the build, the send) is a separate, directly-testable function
// that a test can call with no flag involved at all -- see its own tests
// in firm-2fa.spec.ts for real coverage of the guarded path, not just this
// gate. When Devin's go arrives: flip this one constant, positive-control
// the live send fires end to end, and remove this comment block's HELD
// framing in the same commit.
const BACKUP_CODE_REDEEMED_EMAIL_ENABLED = false;

// AuditLab 2FA-4/2FA-6: everything the flag above gates, pulled into its
// own function so the actual send mechanics (cap check, remaining-count
// query, build, send, best-effort catch) are unit-testable in isolation
// from BACKUP_CODE_REDEEMED_EMAIL_ENABLED -- the flag's job is only "should
// this be called at all," never re-verified inside here. Exported ONLY for
// this direct testability -- it is not itself a route handler and is not
// reachable over HTTP except through handleFirm2faVerify()'s own gate
// above, which this export does not bypass or change.
export async function sendBackupCodeRedeemedNotice(env: Env, firm: store.FirmRow, member: store.FirmMemberRow): Promise<void> {
  if (!env.RESEND_API_KEY) return;
  try {
    const underCap = await checkAndCountActionSend(env.DB, actionDailySendCap(env), { authCritical: "firm_session" });
    if (underCap) {
      const remaining = await store.countUnusedFirmMemberBackupCodes(env.DB, member.id);
      const built = buildFirmBackupCodeRedeemedEmail(firm.name, new Date().toISOString(), remaining, member.name);
      await sendEmail(env.RESEND_API_KEY, member.email, built, env.EMAIL_ALLOWLIST, env.EMAIL_PREVIEW_LOG_BODY);
    }
  } catch {
    // Intentionally swallowed -- best-effort, must never fail the sign-in.
  }
}

/**
 * POST /firm/2fa/verify -- roadmap #53. Body: pending (the token minted by
 * handleFirmPasswordLogin()/handleFirmLoginVerify() when 2FA is enrolled),
 * code (a 6-digit TOTP code or a 10-character backup code). On success,
 * replays the SAME deferred continuation the non-2FA path would have run
 * immediately -- see finishFirmLoginVerify()'s own docstring.
 */
async function handleFirm2faVerify(request: Request, env: Env, ip: string): Promise<Response> {
  // Same login-CSRF reasoning as handleFirmPasswordLogin() -- this route
  // ends in Set-Cookie: dr_firm_session with no separate GET-rendered
  // nonce of its own.
  if (!originAllowed(request, env)) {
    return errorPage(400, "That sign-in couldn't be completed. Please sign in from the Deadline-Radar site.");
  }

  const ipAllowed = await checkRateLimit(env.DB, ip, "firm_2fa_verify", RATE_LIMIT_FIRM_2FA_VERIFY);
  if (!ipAllowed) {
    return errorPage(429, "Too many attempts from this address. Please try again later.");
  }

  let raw: string;
  try {
    raw = await request.text();
  } catch {
    return errorPage(400, "Something went wrong processing that request.");
  }
  if (raw.length === 0 || raw.length > MAX_BODY_BYTES) {
    return errorPage(400, "Request too large or empty.");
  }
  let form: Record<string, string>;
  try {
    form = Object.fromEntries(new URLSearchParams(raw).entries());
  } catch {
    return errorPage(400, "Something went wrong processing that request.");
  }

  const signinLink = { href: `${env.STATIC_SITE_BASE_URL || ""}/firm-login/`, text: "Go to firm sign-in" };
  const pendingToken = (form.pending ?? "").trim();
  const submittedCode = (form.code ?? "").trim();
  if (!pendingToken || !submittedCode) {
    return errorPage(400, "Please enter your 6-digit code.", signinLink);
  }

  // peekFirm2faPendingToken() already refuses unknown/expired/used/
  // attempts-exhausted rows -- all indistinguishable to this caller, same
  // no-oracle posture every other token lookup in this file uses.
  const pending = await store.peekFirm2faPendingToken(env.DB, pendingToken);
  if (!pending) {
    return errorPage(400, "That sign-in attempt has expired or already been used. Please sign in again.", signinLink);
  }

  // Second bucket, keyed on the ACCOUNT rather than the source IP -- same
  // "per-IP alone does nothing against a distributed attack aimed at one
  // account" reasoning as handleFirmPasswordLogin()'s own account bucket.
  const accountAllowed = await checkRateLimit(env.DB, `account:${pending.member_id}`, "firm_2fa_verify_account", RATE_LIMIT_FIRM_2FA_VERIFY_ACCOUNT);
  if (!accountAllowed) {
    return errorPage(429, "Too many attempts for this account. Please try again later.", signinLink);
  }

  const member = await store.getFirmMemberById(env.DB, pending.firm_id, pending.member_id);
  if (!member || !member.totp_secret_encrypted || !member.totp_secret_iv || !env.TOTP_ENCRYPTION_KEY) {
    // 2FA was disabled (or the encryption key is unexpectedly unset)
    // between minting the pending token and now -- fail closed rather
    // than crash or silently succeed.
    return errorPage(400, "That sign-in attempt is no longer valid. Please sign in again.", signinLink);
  }

  let verified = false;
  const looksLikeTotp = /^\d{6}$/.test(submittedCode);
  if (looksLikeTotp) {
    const secret = await decryptTotpSecret(member.totp_secret_encrypted, member.totp_secret_iv, member.id, env.TOTP_ENCRYPTION_KEY);
    if (secret) {
      const matchedCounter = await verifyTotp(secret, submittedCode);
      // AuditLab 2FA-1 (MEDIUM, 2026-08-07): RFC 6238 Section 5.2 replay
      // prevention -- a code already accepted (matchedCounter <= the
      // stored floor) is refused even though it is still inside its +/-1
      // step validity window, closing the gap a real-time phishing proxy
      // would otherwise exploit (relay the victim's password+code, then
      // replay that same code into a second, attacker-controlled login).
      // 2FA-2 (2026-08-14): the floor check the caller does here is only a
      // fast-path reject on the row it already read -- the AUTHORITY is
      // claimFirmMemberTotpTimestep()'s conditional write, so two
      // concurrent verifies with distinct pending tokens and the same code
      // can no longer both pass off the same stale read.
      if (matchedCounter !== null && (member.totp_last_used_timestep === null || matchedCounter > member.totp_last_used_timestep)) {
        verified = await store.claimFirmMemberTotpTimestep(env.DB, member.id, matchedCounter);
      }
    }
  } else {
    // Not TOTP-shaped -- try it as a backup code instead of wasting a
    // decrypt+HMAC on a value that can never match.
    const codeHash = await hashBackupCode(submittedCode);
    verified = await store.consumeFirmMemberBackupCode(env.DB, member.id, codeHash);
  }
  // AuditLab 2FA-4: captured here, before consumeFirm2faPendingToken() and
  // the firm re-fetch below touch anything else, so the notification-worthy
  // fact ("this success came from a backup code, not the authenticator") is
  // never confused with which branch happened to run last.
  const usedBackupCode = !looksLikeTotp && verified;

  if (!verified) {
    await store.incrementFirm2faPendingAttempts(env.DB, pending.id);
    return errorPage(400, "That code wasn't right. Please try again.", {
      href: `${env.STATIC_SITE_BASE_URL || ""}/firm-login/2fa/?pending=${encodeURIComponent(pendingToken)}`,
      text: "Try again",
    });
  }

  const consumed = await store.consumeFirm2faPendingToken(env.DB, pending.id);
  if (!consumed) {
    // A race -- this exact pending token was already redeemed (e.g. two
    // tabs). Fails closed rather than signing in twice from one code.
    return errorPage(400, "That sign-in attempt was already completed. Please sign in again.", signinLink);
  }

  const firm = await store.getFirmById(env.DB, pending.firm_id);
  if (!firm || firm.status !== "active") {
    return errorPage(403, "This account isn't active. Get in touch and we'll sort it out.");
  }

  // AuditLab 2FA-4 (MEDIUM, 2026-08-21, orchestrator-approved -- diagnosis
  // and build approved, LIVE SEND HELD pending Devin's sign-off, see
  // BACKUP_CODE_REDEEMED_EMAIL_ENABLED's own comment above). Same
  // best-effort/never-fail-the-sign-in pattern as every other credential-
  // state-change notice in this file (buildFirmPasswordChangedEmail,
  // buildFirmTwoFactorChangedEmail, buildFirmOauthLinkedEmail) -- fires
  // AFTER the pending token is consumed (the sign-in itself is already
  // committed by this point) but BEFORE the response is built, matching
  // where those siblings sit in their own handlers.
  if (BACKUP_CODE_REDEEMED_EMAIL_ENABLED && usedBackupCode) {
    await sendBackupCodeRedeemedNotice(env, firm, member);
  }

  return finishFirmLoginVerify(env, firm, member, store.normalizeLoginTokenPurpose(pending.purpose), pending.pending_new_email, null);
}

/** POST /firm/logout -- reads the session cookie (if any), deletes the
 * matching session row (a no-op if there wasn't one), and clears the
 * cookie. Always succeeds from the caller's perspective -- there is no
 * meaningful "logout failed" state to report. */
async function handleFirmLogout(request: Request, env: Env, ip: string): Promise<Response> {
  // AuditLab SEC-1 (2026-08-07): no rate limit at all before this -- keyed
  // on IP, not firmId, since there's no verified session at this point
  // (the raw cookie may not even name a real session) -- same posture as
  // every other pre-session bucket in this file.
  //
  // AuditLab LOGOUT-1 (2026-08-17): the counter is still recorded (kept for
  // abuse visibility -- IP-keyed, shared-NAT floods are still worth seeing),
  // but it no longer GATES the deletion. It used to: once exhausted, this
  // response looked identical to a real logout (cookie cleared, redirected)
  // while the session row was never deleted, silently dropping a
  // defense-in-depth backstop for anyone whose token had separately leaked
  // (XSS, malware). Deleting a session by its own random 256-bit token has
  // no enumeration/brute-force angle a rate limit would meaningfully guard
  // against, so there is nothing worth trading away this response's
  // documented "always succeeds" contract for.
  //
  // AuditLab cookie/CSRF posture re-verify (2026-08-21): flagged this as
  // the only authenticated state-changing handler in this file without an
  // originAllowed() call. That census excluded the 4 mobility check POSTs
  // as read-only, and that basis was wrong: each calls checkRateLimit()
  // keyed on the victim firm, which writes rate_limit_hits (SEC-105, fixed
  // 2026-11-19). handleFirmPacketExport (GET) writes the same kind of row
  // but needs a 43-char random license id first. When re-censusing, follow
  // callees, not only the handler body. Original note: not
  // filed as a finding (impact is forced logout, a nuisance, and
  // SameSite=Lax likely makes it unreachable in the deployed same-origin
  // configuration) but flagged as worth a deliberate decision. Added for
  // consistency with every other route, at the same "before the rate
  // limit" position handleFirmPasswordLogin uses.
  if (!originAllowed(request, env)) {
    return errorPage(400, "That request couldn't be completed. Please try again from the Deadline-Radar site.");
  }
  await checkRateLimit(env.DB, ip, "firm_logout", RATE_LIMIT_LOGOUT);
  const raw = getCookie(request, FIRM_SESSION_COOKIE_NAME);
  if (raw) {
    await store.deleteSession(env.DB, raw);
  }
  return new Response(null, {
    status: 302,
    headers: {
      Location: `${env.STATIC_SITE_BASE_URL || ""}/`,
      "Set-Cookie": firmSessionClearCookieHeader(env),
    },
  });
}

/**
 * SEC-48: the step-up refusal for a member with no password. The four
 * credential-changing gates (password set, account delete, 2FA enroll,
 * email change) check the current password when there is one; a magic-link
 * or SSO-only member has none, so for them the proof is a recent sign-in
 * (store.RECENT_AUTH_WINDOW_MINUTES). 403 rather than 401: the session is
 * valid, and a 401 would bounce the dashboard to /firm-login/ with no reason.
 */
function passwordlessReauthRequired(): Response {
  return jsonResponse(403, {
    error: `For your security, please sign out and sign back in, then try this again within ${store.RECENT_AUTH_WINDOW_MINUTES} minutes.`,
    reauth_required: true,
  });
}

/**
 * SEC-68: runs ahead of the limiter on the routes whose bucket outlives a
 * sign-in. Gives the 403 the route's own gate would give further down, for
 * the one case that gate can only refuse: no password to check and no recent
 * sign-in. That refusal does no metered work, and spending a slot on it would
 * answer the 403's own remedy with a 429. A member with a password gets null
 * and meets the limiter, because a wrong password is a guess and stays metered.
 * A demo firm gets null too, so it still sees its own refusal rather than
 * advice to sign in again. A live reset authority falls through as well,
 * since the credential gates accept it; the route's own gate still decides.
 */
async function passwordlessStaleRefusal(
  env: Env,
  session: { firmId: string; memberId: string; passwordResetAuthorized: boolean; recentlyAuthenticated: boolean }
): Promise<Response | null> {
  if (session.recentlyAuthenticated || session.passwordResetAuthorized) return null;
  const member = await store.getFirmMemberById(env.DB, session.firmId, session.memberId);
  if (!member || member.password_hash) return null;
  const firm = await store.getFirmById(env.DB, session.firmId);
  if (!firm || firm.demo_locked) return null;
  return passwordlessReauthRequired();
}

/**
 * THE single auth gate every firm-scoped route (staff CRUD, the dashboard
 * itself -- both built by a later step on top of this branch) must call
 * FIRST, as a one-line check:
 *
 *   const session = await requireFirmSession(request, env);
 *   if (session instanceof Response) return session;
 *   // session.firmId is now a verified, current, non-expired firm id --
 *   // every query in this handler MUST filter by it.
 *
 * Returns either the resolved `{ firmId }` or a ready-to-return 401
 * Response -- there is no third "maybe" state, and no separate step a
 * future route could accidentally skip: either you get a firmId you can
 * trust, or you get a Response you return immediately. This shape (rather
 * than e.g. throwing, or returning `firmId | null` and leaving the 401 to
 * each caller) is deliberate: a caller that forgets to check
 * `instanceof Response` will fail TypeScript's type-narrowing on
 * `session.firmId` (a Response has no `firmId` property), so skipping the
 * check is a compile error, not a silent auth bypass.
 */
export async function requireFirmSession(
  request: Request,
  env: Env
): Promise<
  | { firmId: string; sessionId: string; memberId: string; role: store.FirmMemberRole; passwordResetAuthorized: boolean; recentlyAuthenticated: boolean }
  | Response
> {
  // Orchestrator abuse-test pass (2026-08-05, side note): every caller of
  // this function is a JSON API handler (jsonResponse() on every success
  // path) -- errorPage() returning a full HTML page here (2,921 bytes) was
  // a pure content-type inconsistency. Confirmed harmless in practice
  // (dashboard JS only ever checks res.status on a 401, never reads the
  // body -- window.location.href = '/firm-login/' pattern), but not free:
  // wasted bytes on every unauthenticated/expired request, and wrong for
  // any future consumer that actually parses the body. jsonResponse() to
  // match every real caller.
  const raw = getCookie(request, FIRM_SESSION_COOKIE_NAME);
  if (!raw) {
    return jsonResponse(401, { error: "You need to sign in to view this." });
  }
  const result = await store.verifySession(env.DB, raw);
  if (!result) {
    return jsonResponse(401, { error: "Your session has expired or is invalid. Please sign in again." });
  }
  // A suspended/inactive firm must not keep working just because its
  // session predates the suspension (AuditLab F-1, 2026-08-02: this was
  // previously checked on 2 of 12+ firm routes -- the two mobility ones --
  // leaving every other route, including the roster and CPE data, fully
  // readable/writable regardless of status). This is the ONE place that
  // check now needs to live, since it's the one gate every firm route
  // already calls first.
  if (result.firmStatus !== "active") {
    return jsonResponse(403, { error: "This account isn't active. Get in touch and we'll sort it out." });
  }
  return result;
}

/**
 * requireFirmSession() -> getFirmById(), with NO entitlement check at all
 * (2026-08-06) -- for the standing free-tier routes (Roster, Calendar, CPE
 * Hours, billing self-management) that still need the FirmRow itself
 * (name, admin_email, plan_tier, stripe ids, ...) but must never be
 * paywalled. Replaces requireFirmSessionAndEntitlement() at every call site
 * that isn't Map/Practice Privilege Check -- those free features have no
 * expiration and no tier requirement, just "signed in, account active."
 */
async function requireFirmSessionWithFirm(
  request: Request,
  env: Env
): Promise<
  | { firmId: string; sessionId: string; memberId: string; role: store.FirmMemberRole; passwordResetAuthorized: boolean; recentlyAuthenticated: boolean; firm: store.FirmRow }
  | Response
> {
  const session = await requireFirmSession(request, env);
  if (session instanceof Response) return session;
  const firm = await store.getFirmById(env.DB, session.firmId);
  if (!firm) return jsonResponse(404, { error: "Not found." });
  return { ...session, firm };
}

/**
 * migration 0045 (roadmap #11/#13/#14): requireFirmSessionWithFirm() plus a
 * role check. Billing, account deletion, and member management are
 * Partner-only per the role table this feature shipped with. The mutating
 * roster/CPE/document/checklist/report routes call this function with
 * ("partner", "office_manager") and so lock Staff out of writes entirely —
 * there is no separate per-route Staff-write-gate. Staff keeps read access
 * to those routes only where a route doesn't call this function at all.
 */
async function requireFirmRole(
  request: Request,
  env: Env,
  ...allowedRoles: store.FirmMemberRole[]
): Promise<
  | { firmId: string; sessionId: string; memberId: string; role: store.FirmMemberRole; passwordResetAuthorized: boolean; recentlyAuthenticated: boolean; firm: store.FirmRow }
  | Response
> {
  const session = await requireFirmSessionWithFirm(request, env);
  if (session instanceof Response) return session;
  if (!allowedRoles.includes(session.role)) {
    return jsonResponse(403, { error: "You don't have permission to do that." });
  }
  return session;
}

// ---------------------------------------------------------------------------
// Firm members (2026-08-07, migration 0045, roadmap #11/#13/#14/#51). See
// hazy-cooking-codd.md's role table: Partner/Office Manager can invite and
// manage the team, Staff stays read-only; only a Partner can grant
// Partner/Office Manager access or touch billing; a firm always keeps at
// least one active Partner.
// ---------------------------------------------------------------------------

/** GET /firm/members -- visible to all three roles (same "transparency,
 * not secrecy" posture as every other read in this dashboard); only the
 * write actions below are role-gated. */
async function handleFirmMembersList(request: Request, env: Env): Promise<Response> {
  const session = await requireFirmSessionWithFirm(request, env);
  if (session instanceof Response) return session;
  const members = await store.listFirmMembers(env.DB, session.firmId);
  return jsonResponse(200, {
    members: members.map((m) => ({
      id: m.id,
      email: m.email,
      name: m.name,
      role: m.role,
      invited_at: m.invited_at,
      joined_at: m.joined_at,
      is_primary: m.id === session.firm.primary_member_id,
      is_you: m.id === session.memberId,
    })),
  });
}

/**
 * SEC-50 (SecurityLab 19:56Z, AuditLab CONFIRMED 20:11Z, HIGH): the four
 * team-management handlers (invite, role change, remove, make-primary) ran
 * on a session cookie alone, so a stolen Partner session up to
 * SESSION_TTL_DAYS old could invite its own Partner, make it primary
 * (repointing firms.admin_email), then remove every other member -- the
 * real owner included -- with no self-service way back. Same proof the
 * SEC-48 credential gates take: the current password when the member has
 * one, otherwise a sign-in within store.RECENT_AUTH_WINDOW_MINUTES. Unlike
 * those gates, a password-reset session's one-shot authority is NOT
 * accepted here and NOT spent -- it was issued to set a password, and a
 * reset session is recent anyway. Returns null when the proof holds.
 */
async function requireTeamChangeStepUp(
  env: Env,
  session: { firmId: string; memberId: string; recentlyAuthenticated: boolean },
  currentPassword: string
): Promise<Response | null> {
  const member = await store.getFirmMemberById(env.DB, session.firmId, session.memberId);
  if (!member) {
    return jsonResponse(404, { error: "Not found." });
  }
  if (member.password_hash) {
    const currentOk = await verifyPassword(
      currentPassword,
      {
        algo: member.password_algo ?? undefined,
        salt: member.password_salt ?? undefined,
        iterations: member.password_iterations ?? undefined,
        rounds: member.password_rounds ?? undefined,
        hash: member.password_hash,
      },
      env.PASSWORD_PEPPER
    );
    if (!currentOk) {
      return jsonResponse(400, { error: "Enter your current password to make team changes.", current_password_required: true });
    }
    return null;
  }
  // Recency alone, on purpose. Reset authority covers setting your own
  // password, not changing a colleague's role, so this gate doesn't honour
  // passwordResetAuthorized the way the credential gates do.
  if (!session.recentlyAuthenticated) {
    return passwordlessReauthRequired();
  }
  return null;
}

/**
 * SEC-50: DELETE and the make-primary POST historically sent no body; they
 * now carry { current_password }. An empty or unparseable body reads as no
 * password, which requireTeamChangeStepUp() then refuses on its own terms.
 */
async function readTeamChangePassword(request: Request): Promise<string | Response> {
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return jsonResponse(400, { error: "Request too large." });
  if (!raw) return "";
  try {
    const body = JSON.parse(raw) as Record<string, unknown>;
    return body && typeof body.current_password === "string" ? body.current_password : "";
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }
}

/**
 * POST /firm/members/invite -- body: { email, role, name? }. Partner or
 * Office Manager only; an Office Manager may only invite Staff (granting
 * Office Manager/Partner access is Partner-only). Devin's pricing decision
 * (2026-08-07): a firm on the free plan_tier cannot add a second person at
 * all -- inviting requires a paid tier first, no separate per-member SKU
 * once on one. Reuses the ordinary login-token/verify machinery for
 * acceptance -- see issueAndSendFirmMemberInviteEmail()'s own docstring.
 */
async function handleFirmMemberInvite(request: Request, env: Env): Promise<Response> {
  const session = await requireFirmRole(request, env, "partner", "office_manager");
  if (session instanceof Response) return session;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  // Devin, 2026-08-07: the free INDIVIDUAL product must never gain a
  // multi-person capability, and neither may a FREE firm -- adding a
  // second person requires a paid plan_tier first, matching the existing
  // "want more? upgrade" pattern rather than a new per-member SKU.
  if (session.firm.plan_tier === "free") {
    return jsonResponse(402, {
      error: "Adding team members requires a paid plan. Upgrade to invite your team.",
      pay_now_url: "/firm-dashboard/#account",
    });
  }

  // Same "no self-serve credential path at all for the shared demo
  // account" posture as handleFirmPasswordSet()/handleFirmChangeEmailRequest()/
  // handleFirmAccountDelete() -- an invite creates a real login-capable
  // identity at an address this session fully controls the choice of.
  if (session.firm.demo_locked) {
    return jsonResponse(403, { error: "This is a shared demo account. Inviting team members isn't available for this account." });
  }

  const staleRefusal = await passwordlessStaleRefusal(env, session);
  if (staleRefusal) return staleRefusal;

  let body: Record<string, unknown>;
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) return jsonResponse(400, { error: "Request too large." });
    body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }

  const emailRaw = typeof body.email === "string" ? body.email : "";
  const nameRaw = typeof body.name === "string" ? body.name : null;
  if (hasControlChars(emailRaw) || (nameRaw !== null && hasControlChars(nameRaw))) {
    return jsonResponse(400, { error: "Invalid characters in submission." });
  }
  const email = emailRaw.trim();
  if (!isValidEmail(email)) {
    return jsonResponse(400, { error: "That doesn't look like a valid email address." });
  }

  const roleRaw = typeof body.role === "string" ? body.role : "";
  if (roleRaw !== "partner" && roleRaw !== "office_manager" && roleRaw !== "staff") {
    return jsonResponse(400, { error: "Please choose a valid role." });
  }
  const role = roleRaw as store.FirmMemberRole;

  // Role-hierarchy: matches the "Invite a new Office Manager or Partner"
  // row of the permission table this feature shipped with.
  if (session.role === "office_manager" && role !== "staff") {
    return jsonResponse(403, { error: "Only a Partner can invite an Office Manager or Partner." });
  }

  const name = sanitizeFreeText(nameRaw, MAX_ADMIN_NAME_LEN);

  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  const allowed = await checkRateLimit(env.DB, session.firmId, "firm_member_invite", RATE_LIMIT_FIRM_MEMBER_INVITE);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many invites sent today for this firm. Please try again in 24 hours." });
  }
  // SEC-74: stays below the slot. This reads a global table, so above the slot
  // it is a free oracle for anyone who can invite. The demo firm's refusal above
  // keeps the anonymous session out, not a real firm's.
  if (await store.isEmailBlocklisted(env.DB, email)) {
    return jsonResponse(400, { error: "That address can't be invited right now." });
  }

  const stepUp = await requireTeamChangeStepUp(env, session, typeof body.current_password === "string" ? body.current_password : "");
  if (stepUp) return stepUp;

  // MEMBER-2 (AuditLab, 2026-10-26): findFirmMemberByEmail() is unscoped,
  // and two different answers here ("already on your team" vs "a different
  // firm account") told an inviter whether a named address belonged to some
  // OTHER firm. Same status and text as the blocklist refusal above, so a
  // member here, a member elsewhere and a blocklisted address all read
  // alike -- the posture handleFirmChangeEmailRequest() already takes.
  // The inviter's own roster is on their dashboard, so nothing is lost.
  if (await store.findFirmMemberByEmail(env.DB, email)) {
    return jsonResponse(400, { error: "That address can't be invited right now." });
  }

  const { id: memberId } = await store.createFirmMember(env.DB, {
    firmId: session.firmId,
    email,
    name,
    role,
    invitedByMemberId: session.memberId,
  });

  const inviter = await store.getFirmMemberById(env.DB, session.firmId, session.memberId);
  await issueAndSendFirmMemberInviteEmail(env, session.firmId, memberId, email, session.firm.name, ROLE_LABELS[role], inviter?.name ?? null);

  return jsonResponse(201, { id: memberId, email, name, role, joined_at: null });
}

/**
 * PATCH /firm/members/:id -- body: { role }. Partner-only: granting or
 * removing Office Manager/Partner access is reserved for Partners alone
 * (an Office Manager's power over Staff is limited to REMOVAL below, not
 * role changes). Refuses to demote a firm's last active Partner.
 */
async function handleFirmMemberRoleChange(request: Request, env: Env, memberId: string): Promise<Response> {
  const session = await requireFirmRole(request, env, "partner");
  if (session instanceof Response) return session;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  const staleRefusal = await passwordlessStaleRefusal(env, session);
  if (staleRefusal) return staleRefusal;

  // DEMO-9 (AuditLab, 2026-08-22): /firm/demo-login mints a Partner session
  // with no memberId, so this is reachable by any anonymous demo visitor --
  // same class Task #27 fixed for billing/email/account-deletion, missed
  // here because roster/role changes aren't a data-playground mutation.
  if (session.firm.demo_locked) {
    return jsonResponse(403, { error: "This is a shared demo account. Changing member roles isn't available for this account." });
  }

  const target = await store.getFirmMemberById(env.DB, session.firmId, memberId);
  if (!target || target.firm_id !== session.firmId) {
    return jsonResponse(404, { error: "Not found." });
  }

  let body: Record<string, unknown>;
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) return jsonResponse(400, { error: "Request too large." });
    body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }

  const roleRaw = typeof body.role === "string" ? body.role : "";
  if (roleRaw !== "partner" && roleRaw !== "office_manager" && roleRaw !== "staff") {
    return jsonResponse(400, { error: "Please choose a valid role." });
  }
  const role = roleRaw as store.FirmMemberRole;

  // ROLE-6: firms.admin_email mirrors the primary member, so that address holds
  // the emailed one-click unsubscribe for firm-wide toggles. Keep the primary a
  // Partner, as make-primary requires and remove already protects.
  if (target.id === session.firm.primary_member_id && role !== "partner") {
    return jsonResponse(400, { error: "Transfer primary contact to another Partner before changing this member's role." });
  }

  if (target.role === "partner" && role !== "partner") {
    const activePartners = await store.countActivePartners(env.DB, session.firmId);
    if (activePartners <= 1) {
      return jsonResponse(400, { error: "A firm must always have at least one Partner." });
    }
  }

  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  const allowed = await checkRateLimit(env.DB, session.firmId, "firm_member_role_change", RATE_LIMIT_FIRM_MEMBER_ROLE_CHANGE);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many changes today. Please try again in 24 hours." });
  }

  const stepUp = await requireTeamChangeStepUp(env, session, typeof body.current_password === "string" ? body.current_password : "");
  if (stepUp) return stepUp;

  await store.updateFirmMemberRole(env.DB, session.firmId, memberId, role);
  return jsonResponse(200, { id: memberId, role });
}

/**
 * DELETE /firm/members/:id -- Partner may remove anyone except the firm's
 * last active Partner and except its current primary contact (transfer
 * primary contact to another Partner first -- #51's make-primary). Office
 * Manager may remove Staff only. Soft-delete, and ends every session and
 * outstanding login/invite token the removed member had -- a removed
 * member must not be able to keep using an already-issued cookie or a
 * still-live invite link.
 */
async function handleFirmMemberRemove(request: Request, env: Env, memberId: string): Promise<Response> {
  const session = await requireFirmRole(request, env, "partner", "office_manager");
  if (session instanceof Response) return session;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  const staleRefusal = await passwordlessStaleRefusal(env, session);
  if (staleRefusal) return staleRefusal;

  // DEMO-9 (AuditLab, 2026-08-22): same reachability as
  // handleFirmMemberRoleChange's identical comment above -- this also ends
  // the removed member's sessions and outstanding tokens, permanently
  // altering the shared demo roster for every later visitor.
  if (session.firm.demo_locked) {
    return jsonResponse(403, { error: "This is a shared demo account. Removing team members isn't available for this account." });
  }

  const target = await store.getFirmMemberById(env.DB, session.firmId, memberId);
  if (!target || target.firm_id !== session.firmId) {
    return jsonResponse(404, { error: "Not found." });
  }

  if (session.role === "office_manager" && target.role !== "staff") {
    return jsonResponse(403, { error: "You don't have permission to do that." });
  }

  // AuditLab (2026-08-21, orchestrator-approved, doc-only): this guard is
  // the one thing keeping firms.admin_email and firm_members.email from
  // ever diverging. idx_firms_admin_email_unique is unconditional but
  // idx_firm_members_email_unique is partial (WHERE removed_at IS NULL) --
  // without an ALWAYS-present active primary member, an address freed in
  // the partial member index while still taken in the firms index could
  // let setFirmMemberEmail() apply a change that skips its admin_email
  // mirror (index.ts:2360's independent-failure design), silently
  // diverging the two and locking the firm out of SSO permanently with a
  // misleading "email reassigned" error. Relaxing this guard (e.g. a
  // "remove any member, reassign primary after" refactor) reopens that gap
  // with no test or gate covering it -- keep an active primary member
  // guaranteed at all times, don't allow a gap between removal and
  // reassignment.
  if (target.id === session.firm.primary_member_id) {
    return jsonResponse(400, { error: "Transfer primary contact to another Partner before removing this member." });
  }

  if (target.role === "partner") {
    const activePartners = await store.countActivePartners(env.DB, session.firmId);
    if (activePartners <= 1) {
      return jsonResponse(400, { error: "A firm must always have at least one Partner." });
    }
  }

  const removePassword = await readTeamChangePassword(request);
  if (removePassword instanceof Response) return removePassword;
  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  const allowed = await checkRateLimit(env.DB, session.firmId, "firm_member_remove", RATE_LIMIT_FIRM_MEMBER_REMOVE);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many changes today. Please try again in 24 hours." });
  }

  const stepUp = await requireTeamChangeStepUp(env, session, removePassword);
  if (stepUp) return stepUp;

  await store.removeFirmMember(env.DB, session.firmId, memberId);
  await store.deleteAllSessionsForMember(env.DB, memberId);
  await store.invalidateOutstandingLoginTokensForMember(env.DB, memberId);

  return jsonResponse(200, { ok: true });
}

/**
 * POST /firm/members/:id/make-primary -- roadmap #51, migration 0045.
 * Partner-only. Transfers firm-level billing/email correspondence to a
 * DIFFERENT existing active Partner; the current primary keeps their
 * Partner role (this only moves the pointer, it never removes anyone --
 * see store.setPrimaryMember()'s own docstring).
 */
async function handleFirmMemberMakePrimary(request: Request, env: Env, memberId: string): Promise<Response> {
  const session = await requireFirmRole(request, env, "partner");
  if (session instanceof Response) return session;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  const staleRefusal = await passwordlessStaleRefusal(env, session);
  if (staleRefusal) return staleRefusal;

  // DEMO-9 (AuditLab, 2026-08-22): same reachability as the two sibling
  // handlers above -- this repoints firms.primary_member_id, the exact
  // value every future /firm/demo-login session is minted as.
  if (session.firm.demo_locked) {
    return jsonResponse(403, { error: "This is a shared demo account. Changing the primary contact isn't available for this account." });
  }

  const target = await store.getFirmMemberById(env.DB, session.firmId, memberId);
  if (!target || target.firm_id !== session.firmId) {
    return jsonResponse(404, { error: "Not found." });
  }
  if (target.role !== "partner") {
    return jsonResponse(400, { error: "Only a Partner can become the firm's primary contact." });
  }
  if (target.id === session.firm.primary_member_id) {
    return jsonResponse(200, { ok: true, primary_member_id: target.id });
  }
  // SEC-50: an invited Partner who has never signed in is not yet a person
  // who has shown they hold that address -- and is exactly what a stolen
  // session mints for itself. Primary contact (and with it firms.admin_email)
  // only moves to someone who has actually joined.
  if (!target.joined_at) {
    return jsonResponse(400, { error: "This Partner hasn't accepted their invite yet. They need to sign in once before they can become the primary contact." });
  }

  const primaryPassword = await readTeamChangePassword(request);
  if (primaryPassword instanceof Response) return primaryPassword;
  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  const allowed = await checkRateLimit(env.DB, session.firmId, "firm_member_make_primary", RATE_LIMIT_FIRM_MEMBER_MAKE_PRIMARY);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many changes today. Please try again in 24 hours." });
  }

  const stepUp = await requireTeamChangeStepUp(env, session, primaryPassword);
  if (stepUp) return stepUp;

  const applied = await store.setPrimaryMember(env.DB, session.firmId, memberId);
  if (!applied) {
    return jsonResponse(404, { error: "Not found." });
  }

  return jsonResponse(200, { ok: true, primary_member_id: memberId });
}

/**
 * requireFirmSession() -> getFirmById() -> checkPaidFeatureAccess(), in one
 * call (2026-08-06, Map/Practice Privilege Check pay-gating). Only the two
 * genuinely paid features use this now -- Roster/Calendar/CPE Hours are a
 * standing free tier and just call requireFirmSession() directly, no
 * entitlement check at all. Always 403 (no read/write 402 split anymore --
 * that existed for roster mutations, which are no longer pay-gated; every
 * remaining caller of this wrapper is GET-or-GET-shaped).
 *
 * Solo-free exception (2026-08-09, Individual tier folded into free --
 * Devin's decision, orchestrator 14:25 block): a genuinely solo firm --
 * free tier, active, and never invited a second person -- gets the SAME
 * Map/Practice Privilege Check access a paid tier would, at no cost. This
 * is deliberately an OR bolted onto checkPaidFeatureAccess()'s own result
 * here in the gate WRAPPER, not a rewrite of that function -- tiers.ts's
 * own design principle is "one module owns what a tier IS, the other owns
 * whether this session gets through the gate," and entitlements.ts stays a
 * pure "is this a recognized paid tier" check. "Solo" is measured by
 * firm_members count, not roster/license count -- a real CPA can hold
 * licenses in multiple states, and that shouldn't disqualify a true
 * one-person account. Checked only when the plain tier check already
 * failed, so this never adds a query to the common paid-firm path.
 *
 * Multi-person free-tier trial (2026-08-09, roadmap #153, "usage-boxed
 * trial"): a SECOND, opt-in OR-condition alongside soloFree above, for the
 * other free population -- a 2+-person free firm. Opt-in via
 * `opts.allowMultiPersonFreeTrial` rather than unconditional, because this
 * wrapper is shared by the firm-level (#318) routes too
 * (handleFirmMobilityCoverage/handleFirmMobilityFirmCheck), which must stay
 * fully excluded -- the trial is specifically for the individual-mobility
 * surface (coverage/check/check-batch). `mobilityAccessBasis` on the
 * returned session tells the CALLER which of the three paths let this
 * request through, so handleMobilityCheck() can decide whether to meter
 * this specific call -- the gate wrapper itself never touches
 * mobility_trial_uses; only a successful individual check does (see that
 * function's own docstring for why: check-batch/coverage are deliberately
 * unmetered, that's what "read-only Map" means for this feature).
 */
async function requireFirmSessionAndPaidTier(
  request: Request,
  env: Env,
  opts: { allowMultiPersonFreeTrial?: boolean } = {}
): Promise<
  | {
      firmId: string;
      sessionId: string;
      memberId: string;
      role: store.FirmMemberRole;
      passwordResetAuthorized: boolean;
      recentlyAuthenticated: boolean;
      firm: store.FirmRow;
      mobilityAccessBasis: "paid" | "solo_free" | "trial";
    }
  | Response
> {
  const session = await requireFirmSession(request, env);
  if (session instanceof Response) return session;

  const firm = await store.getFirmById(env.DB, session.firmId);
  if (!firm) return jsonResponse(404, { error: "Not found." });

  const access = checkPaidFeatureAccess(firm);
  let mobilityAccessBasis: "paid" | "solo_free" | "trial" = "paid";
  if (!access.allowed) {
    let passed = false;
    // PR6 (migration 0085, 2026-10-02): the 14-day trial unlocks Map/
    // Practice Privilege Check too ("ALL paid features") -- checked before
    // the solo-free/multi-person-trial branches below since a trialing
    // firm should never fall through to a narrower exception it doesn't
    // need. Reported as basis "paid" (not a new basis value): the trial
    // is a full, unmetered grant, same as a real paid tier, not a usage-
    // boxed allowance like roadmap #153's OWN "trial" basis below.
    if (access.reason === "tier_not_paid" && hasActiveTrial(firm.trial_ends_at)) {
      passed = true;
    } else if (access.reason === "tier_not_paid" && firm.plan_tier === "free") {
      const memberCount = (await store.listFirmMembers(env.DB, firm.id)).length;
      if (memberCount === 1) {
        passed = true;
        mobilityAccessBasis = "solo_free";
      } else if (opts.allowMultiPersonFreeTrial) {
        passed = true;
        mobilityAccessBasis = "trial";
      }
    }
    if (!passed) {
      return jsonResponse(403, {
        error: paidFeatureDenialMessage(access.reason),
        reason: access.reason,
        pay_now_url: "/firm-dashboard/#account",
      });
    }
  }

  return { ...session, firm, mobilityAccessBasis };
}

/**
 * Roadmap #151 ("move the value line", 2026-08-10). Shared 403 for any of
 * the FIVE value-line gates (document storage, multi-channel connect,
 * multi-channel send-time, ...) -- deliberately separate from
 * requireFirmSessionAndPaidTier() above, which is Map/Practice Privilege
 * Check specific with its own different exceptions. Reuses
 * checkPaidFeatureAccess()'s own denial reason/message, so there is no new
 * reason value or copy to maintain for this feature. Returns null when
 * access is allowed (a real paid tier, or a pre-cutover-signup grandfather
 * via hasValueLineAccess()) so callers read as `if (denied) return denied;`.
 */
function valueLineDenialResponse(firm: store.FirmRow): Response | null {
  const access = checkPaidFeatureAccess(firm);
  // PR6 (migration 0085, 2026-10-02): the 14-day trial unlocks every one
  // of these five value-line gates too ("ALL paid features").
  if (access.allowed || isPreCutoverSignup(firm.created_at) || hasActiveTrial(firm.trial_ends_at)) return null;
  return jsonResponse(403, {
    error: paidFeatureDenialMessage(access.reason),
    reason: access.reason,
    pay_now_url: "/firm-dashboard/#account",
  });
}

// ---------------------------------------------------------------------------
// Stripe billing (2026-08-05, paid tiers). No `stripe` npm package -- see
// stripe.ts's own docstring for why this Worker hand-writes its Stripe
// calls the same way it hand-writes SendGrid/Turnstile.
// ---------------------------------------------------------------------------

// referralTierCouponId() / MAX_REFERRAL_TIER moved to tiers.ts (2026-10-07) so
// subscription_sync.ts can re-apply a referrer's reward after a portal switch
// without importing index.ts.

/**
 * POST /firm/billing/checkout -- creates a Stripe Checkout Session for the
 * signed-in firm to convert onto a paid tier from free. Deliberately
 * session-gated only, NOT paid-feature-gated -- requireFirmSessionAndPaidTier()
 * would 403 exactly the free-tier firms this route exists to convert.
 *
 * AuditLab BILL-8 (2026-08-14): a firm with a subscription already on record
 * (firm.stripe_subscription_id set) is refused below -- there is no
 * "change tier" flow yet (Stripe permits multiple active subscriptions per
 * customer, and the webhook's single-valued column would silently overwrite
 * the first while it kept billing). The only way to move tiers today is
 * cancel, wait for customer.subscription.deleted to clear the field, then
 * check out again on the new tier.
 */
async function handleFirmBillingCheckout(request: Request, env: Env): Promise<Response> {
  // migration 0045 (roadmap #11/#13/#14): billing is Partner-only.
  const session = await requireFirmRole(request, env, "partner");
  if (session instanceof Response) return session;

  // CSRF defense-in-depth (2026-08-05) -- see handleFirmLicenseCreate's own comment.
  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  if (!env.STRIPE_SECRET_KEY) {
    return jsonResponse(503, { error: "Billing isn't set up yet. Get in touch and we'll sort it out." });
  }

  // CSRF defense-in-depth -- see readFirmLicenseJsonBody()'s own comment.
  const billingContentType = request.headers.get("content-type") ?? "";
  if (!billingContentType.toLowerCase().startsWith("application/json")) {
    return jsonResponse(400, { error: "Expected a JSON request body." });
  }

  let parsed: unknown;
  try {
    parsed = await request.json();
  } catch {
    return jsonResponse(400, { error: "Invalid request body." });
  }
  const requestedTier =
    typeof parsed === "object" && parsed !== null && typeof (parsed as Record<string, unknown>).tier === "string"
      ? ((parsed as Record<string, unknown>).tier as string)
      : null;
  const tierDef = requestedTier ? firmTierByPlanTier(requestedTier) : null;
  if (!tierDef) {
    return jsonResponse(400, { error: "Unrecognised plan." });
  }
  // PR6 (migration 0085, 2026-10-02): defaults to "annual" so an old/cached
  // client that still posts {tier} with no interval field keeps checking
  // out exactly as it always has.
  const requestedIntervalRaw =
    typeof parsed === "object" && parsed !== null && typeof (parsed as Record<string, unknown>).interval === "string"
      ? ((parsed as Record<string, unknown>).interval as string)
      : "annual";
  if (requestedIntervalRaw !== "annual" && requestedIntervalRaw !== "monthly") {
    return jsonResponse(400, { error: "Unrecognised billing interval." });
  }
  // BILL-22/23 (HomeLab, 2026-10-03): rejected before the price-id lookup
  // below (which already fails closed with a 503) so the error reads as
  // "not offered yet" rather than "something's misconfigured" -- the UI
  // never offers this choice while the flag is off (generate.py's
  // MONTHLY_BILLING_ENABLED/DR_MONTHLY_BILLING_ENABLED), so this only
  // fires for a stale cached page or a direct API call.
  if (requestedIntervalRaw === "monthly" && !MONTHLY_BILLING_ENABLED) {
    return jsonResponse(400, { error: "Monthly billing is coming soon -- please choose Annual for now." });
  }
  const interval: "annual" | "monthly" = requestedIntervalRaw;

  // STALE-68 (AuditLab, 2026-10-21): one of the 7 mutating customer actions
  // (signup, license create, license edit, billing checkout, billing portal,
  // billing cancel, billing resume) and, at the time, the only one of the
  // first 4 that never checked this. The portal (STALE-78) degrades to the
  // no-switching config instead of 503ing; its case is in
  // subscription-sync.spec.ts, not the worker.spec.ts census. Cancel/resume
  // are exempt on purpose -- see handleFirmBillingCancellationToggle's own
  // comment (STALE-81/84). Without it a firm could mint a Stripe Checkout
  // Session -- and start an annual charge -- for a deliverable (reminder
  // sends; see scheduler.ts's 7 checkDataFreshness() passes) that's already
  // paused at the wall. Same catch/503 shape as the other 3 sites.
  try {
    checkDataFreshness(new Date());
  } catch (err) {
    if (err instanceof StaleDataError) {
      return jsonResponse(503, { error: STALE_DATA_CUSTOMER_MESSAGE });
    }
    throw err;
  }

  const firm = await store.getFirmById(env.DB, session.firmId);
  if (!firm) return jsonResponse(404, { error: "Not found." });
  // Adversarial review (2026-08-09, model: opus, /firm/demo-login review):
  // this was a real gap, not a theoretical one -- cancel/resume just below
  // already refuse a demo_locked firm, but checkout itself never did.
  // Completing a real Stripe Checkout Session with metadata.firm_id set to
  // the shared demo account binds a stranger's real card to it. Same
  // posture as every other consequential-action refusal for this account
  // (billing, referral rewards, password/SSO/2FA changes -- see
  // demo_locked's own call sites throughout this file).
  if (firm.demo_locked) {
    return jsonResponse(400, { error: "Billing isn't available on this shared demo account." });
  }

  // AuditLab BILL-8 (LOW-MEDIUM, 2026-08-14): the dashboard only renders
  // these checkout buttons for a firm with no known paid tier (DR_PLAN_TIER_LABELS
  // lookup miss), so this wasn't reachable in normal use -- but nothing
  // server-side stopped a second checkout from a stale tab. Stripe permits
  // multiple active subscriptions per customer, and the webhook's
  // single-valued `stripe_subscription_id` column would silently overwrite
  // the first, leaving it billing with no internal record. Same truthiness
  // check the cancel/resume toggle already uses for "does this firm have a
  // subscription" -- cleared to null only on customer.subscription.deleted
  // (see handleStripeWebhook), so it stays accurate through a
  // cancel-at-period-end that hasn't reached its period end yet.
  if (firm.stripe_subscription_id) {
    return jsonResponse(400, {
      error: selfServePlanChangeEnabled(env)
        ? "You already have an active subscription. Use Manage billing in your dashboard to change plan or billing period."
        : "You already have an active subscription. To change plans, contact support.",
      code: "already_subscribed",
    });
  }

  // Founding Firms (Devin, 2026-10-09): an operator-granted, not-yet-started
  // slot turns this checkout into a 365-day Stripe trial with no card, which
  // Stripe cancels at day 365 if no card is on file. Growth only, annual price
  // (the price a firm that adds a card early would convert onto), and NO
  // referral coupon: Stripe replaces the whole discounts array, so a coupon
  // here would be a second, silent way to change what the firm is charged.
  // The slot is read from D1 here and re-verified against D1 at the webhook;
  // nothing the client sends decides eligibility.
  const foundingGrant = await store.getFoundingFirmGrant(env.DB, firm.id);

  // The firm's LIVE roster count at click-time -- never trusted from the
  // request -- so a client can never buy a cheaper tier than its real
  // headcount qualifies for. There is no staff-count value captured at
  // signup to compare against instead; this is the actual source of truth.
  const seatCount = await store.countFirmLicenses(env.DB, session.firmId);
  const foundingGrowthCap = firmTierByPlanTier(FOUNDING_FIRM_PLAN_TIER)?.seatCap ?? 0;
  // Also requires NO stripe_customer_id: "this firm has never been a Stripe
  // customer" is the backstop that makes a lost grant stamp unable to hand out
  // a second free year (SecurityLab HIGH-1). And a roster above Growth's cap
  // falls through to the ordinary paid checkout (AuditLab FFT-5) -- the trial
  // is Growth-only, so refusing every tier would leave the firm unable to pay.
  const foundingTrial =
    foundingGrant !== null &&
    foundingGrant.trial_started_at === null &&
    !firm.stripe_customer_id &&
    seatCount <= foundingGrowthCap;
  if (foundingTrial && tierDef.planTier !== FOUNDING_FIRM_PLAN_TIER) {
    return jsonResponse(400, { error: "Your Founding Firm plan is Growth. Choose Growth to start it." });
  }
  const checkoutInterval: "annual" | "monthly" = foundingTrial ? "annual" : interval;
  const minimumTier = firmTierForSeatCount(seatCount);
  // PR6 per-seat add-on (2026-10-02, Devin approved 2026-10-02 12:01 MDT):
  // above the top tier's seat cap, checkout is no longer a flat refusal --
  // the top tier itself plus a per-seat add-on line item for every seat
  // beyond its cap. `minimumTier` is null exactly when no tier covers the
  // roster (firmTierForSeatCount()'s own contract), which after this
  // change means "needs the add-on," not "no self-serve plan exists."
  const topTier = FIRM_TIERS[FIRM_TIERS.length - 1];
  if (!topTier) {
    // Unreachable in practice -- FIRM_TIERS is a fixed non-empty literal --
    // but TypeScript can't see that, and failing closed here costs nothing.
    return jsonResponse(503, { error: "Billing isn't set up yet." });
  }
  let extraSeats = 0;
  if (!minimumTier) {
    if (tierDef.planTier !== topTier.planTier) {
      return jsonResponse(400, {
        // Copy only (BILL-55 rider, 2026-10-26): no per-seat rate is offered
        // any more, so this matches /pricing/'s "Need more than 35? Contact
        // us" (i18n.py pricing.card_more_detail) instead of naming one.
        error: `Your roster (${seatCount} staff) is above ${topTier.label}'s ${topTier.seatCap}-staff limit, the largest plan you can start online. Contact us and we'll work out what fits.`,
      });
    }
    extraSeats = seatCount - topTier.seatCap;
  } else if (tierDef.seatCap < minimumTier.seatCap) {
    return jsonResponse(400, {
      error: `Your roster (${seatCount} staff) needs at least the ${minimumTier.label} plan.`,
    });
  }

  const priceId = stripePriceIdForTier(env, tierDef.planTier, checkoutInterval);
  if (!priceId) {
    return jsonResponse(503, { error: "That plan isn't available for checkout yet." });
  }
  let perSeatAddonPriceId: string | null = null;
  if (extraSeats > 0) {
    perSeatAddonPriceId = stripePriceIdForPerSeatAddon(env, interval);
    if (!perSeatAddonPriceId) {
      return jsonResponse(503, { error: "A roster this size can't be checked out online yet. Contact us and we'll work out what fits." });
    }
  }

  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  // AuditLab RL-5 (2026-08-06): sibling cancel/resume toggle below already
  // rate-limits on the authenticated firm ID before touching Stripe; this
  // route hit CreateCheckoutSession with no equivalent guard.
  const billingCheckoutAllowed = await checkRateLimit(env.DB, session.firmId, "firm_billing_checkout", RATE_LIMIT_FIRM_BILLING_CHECKOUT);
  if (!billingCheckoutAllowed) {
    return jsonResponse(429, { error: "Too many attempts. Please try again later." });
  }

  // Roadmap #31 (2026-08-09, referral program): the REFERRED firm's own
  // discount, requested at checkout-session-creation time (not decided
  // client-side -- eligibility is derived entirely from columns the client
  // can't write). referral_reward_applied_at gates the REFERRER's side
  // (webhook), but doubles as this firm's own one-time-use marker too --
  // both sides of one referral relationship resolve together, the moment
  // THIS checkout actually completes (see handleStripeWebhook's own
  // comment). Abandoning checkout here leaves eligibility untouched for a
  // later real attempt. Always tier 1 (10% off) -- the REFERRED firm's own
  // discount doesn't compound, only the referrer's side does (see
  // applyReferralRewardIfEligible()).
  // RETAIN-5 follow-up (Orchestrator ruling, 2026-10-02): referred_by_firm_id
  // alone used to gate this -- but hardDeleteExpiredFirms() nulls it on a
  // surviving referee the moment that referee's referrer is hard-deleted
  // (RETAIN-5's own fix, unavoidable). referral_discount_pending (migration
  // 0084) is set by that same function, ONLY for a referee that hadn't
  // spent this discount yet, specifically so eligibility survives losing
  // the pointer. Either signal is enough; referral_reward_applied_at still
  // gates both the same way (one-time use).
  const referralCouponId =
    referralCheckoutDiscountEligible(firm, env) && env.STRIPE_COUPON_REFERRAL
      ? referralTierCouponId(env.STRIPE_COUPON_REFERRAL, 1)
      : undefined;

  // Mid-trial checkout (Devin, 2026-11-12): charged when the trial ends, not
  // now. See deferredFirstChargeAt() for when it falls back to charging at once.
  const firstChargeAt = deferredFirstChargeAt(firm.trial_ends_at, {
    foundingTrial,
    referralCoupon: !foundingTrial && referralCouponId !== undefined,
  });

  const dashboardBase = `${staticSiteAbsoluteBaseUrl(env)}/firm-dashboard/`;
  try {
    const checkoutSession = await createCheckoutSession(env.STRIPE_SECRET_KEY, {
      priceId,
      successUrl: `${dashboardBase}#account?checkout=${firstChargeAt ? "success_trial" : "success"}`,
      cancelUrl: `${dashboardBase}#account?checkout=cancelled`,
      metadata: {
        firm_id: firm.id,
        target_plan_tier: tierDef.planTier,
        billing_interval: checkoutInterval,
        ...(foundingTrial ? { founding_firm_slot: String(foundingGrant.slot) } : {}),
      },
      customerId: firm.stripe_customer_id ?? undefined,
      customerEmail: firm.stripe_customer_id ? undefined : firm.admin_email,
      couponId: foundingTrial ? undefined : referralCouponId,
      extraLineItem: perSeatAddonPriceId ? { priceId: perSeatAddonPriceId, quantity: extraSeats } : undefined,
      noCardTrialDays: foundingTrial ? FOUNDING_FIRM_TRIAL_DAYS : undefined,
      trialEndSeconds: firstChargeAt ? Math.floor(Date.parse(firstChargeAt) / 1000) : undefined,
      // One hour (Stripe allows 30 min - 24 h): a session minted just before an
      // operator revokes the grant cannot land a day later (AuditLab FFT-1).
      // A deferred session gets the same bound so it cannot be completed after
      // its frozen trial_end has fallen under Stripe's 48h floor (SecurityLab
      // SEC-84; invariant at DEFERRED_CHARGE_MIN_LEAD_MS).
      expiresAtSeconds: foundingTrial
        ? Math.floor(Date.now() / 1000) + 3600
        : firstChargeAt
          ? Math.floor(Date.now() / 1000) + DEFERRED_CHECKOUT_SESSION_TTL_S
          : undefined,
    });
    return jsonResponse(200, { checkout_url: checkoutSession.url });
  } catch (err) {
    if (err instanceof StripeApiError) {
      return jsonResponse(502, { error: "Couldn't start checkout. Please try again." });
    }
    throw err;
  }
}

/**
 * POST /firm/billing/portal -- self-serve plan / billing-period change
 * (Devin, 2026-10-07). Returns a short-lived Stripe Customer Portal URL for
 * the signed-in partner's own Stripe customer; plan switching, monthly<->
 * annual switching, proration, cancel, payment-method update and invoices
 * all happen on Stripe's hosted page, and the result is mirrored back by
 * the customer.subscription.updated webhook (subscription_sync.ts).
 *
 * Partner-only, origin-checked, rate-limited, demo-locked: same gate stack
 * as handleFirmBillingCancellationToggle(). Requires BOTH a stored
 * subscription id and customer id -- a firm with neither has nothing to
 * manage and must use checkout. The portal Configuration is chosen from the
 * firm's LIVE roster count (never client-supplied) so the plan list only
 * contains tiers that still cover it -- see portalConfigurationIdForRoster().
 * 404 while SELF_SERVE_PLAN_CHANGE is not "on" (the route does not
 * exist to a caller until the flag is flipped).
 */
async function handleFirmBillingPortal(request: Request, env: Env): Promise<Response> {
  if (!selfServePlanChangeEnabled(env)) {
    return jsonResponse(404, { error: "Not found." });
  }
  const session = await requireFirmRole(request, env, "partner");
  if (session instanceof Response) return session;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }
  if (!env.STRIPE_SECRET_KEY) {
    return jsonResponse(503, { error: "Billing isn't set up yet. Get in touch and we'll sort it out." });
  }
  const allowed = await checkRateLimit(env.DB, session.firmId, "firm_billing_portal", RATE_LIMIT_FIRM_BILLING_PORTAL);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many attempts. Please try again later." });
  }
  if (session.firm.demo_locked) {
    return jsonResponse(403, { error: "This is a shared demo account. Billing changes aren't available for this account." });
  }
  if (!session.firm.stripe_subscription_id || !session.firm.stripe_customer_id) {
    return jsonResponse(400, { error: "No active subscription to manage." });
  }

  const rosterCount = await store.countFirmLicenses(env.DB, session.firmId);
  try {
    // A subscription carrying the per-seat add-on is two items; the portal
    // cannot switch plans on those, so it gets the no-switching configuration.
    // The add-on is read from the subscription's own items (the same
    // deriveSubscriptionState() the sync uses), NOT inferred from roster size:
    // an over-cap firm with no add-on must still be offered the bigger tier,
    // and an add-on firm whose roster shrank must still get no switching.
    // A subscription Stripe no longer has, or one whose shape is not
    // recognised exactly, also gets the no-switching configuration.
    const snapshot = await fetchStripeSubscription(env.STRIPE_SECRET_KEY, session.firm.stripe_subscription_id);
    const derived = snapshot ? deriveSubscriptionState(env, snapshot.items) : null;
    // Founding Firms: only while the trial is LIVE (the Stripe snapshot says
    // "trialing") the firm gets the dedicated configuration with no plan
    // switching AND no payment-method update. A founding firm that has
    // converted (status "active") is an ordinary customer again (AuditLab
    // FFT-3). Fail closed if that configuration is not provisioned (FFT-6).
    const foundingTrialLive =
      snapshot?.status === "trialing" && (await store.getFoundingFirmGrant(env.DB, session.firmId)) !== null;
    // STALE-78: while the staleness guard has reminders paused, withhold plan
    // switching (a new/larger charge) but keep cancel / invoices / payment
    // method reachable -- not a 503, which would trap the customer.
    const noSwitching = !derived || !derived.ok || derived.addonQuantity > 0 || dataFreshnessInfo(new Date()).stale;
    const configurationId = foundingTrialLive
      ? portalConfigurationIdForFoundingTrial(env)
      : portalConfigurationIdForRoster(env, rosterCount, noSwitching);
    if (!configurationId) {
      return jsonResponse(503, { error: "Billing management isn't available right now. Please try again later." });
    }
    const portal = await createBillingPortalSession(env.STRIPE_SECRET_KEY, {
      customerId: session.firm.stripe_customer_id,
      configurationId,
      returnUrl: `${staticSiteAbsoluteBaseUrl(env)}/firm-dashboard/#account`,
    });
    return jsonResponse(200, { portal_url: portal.url });
  } catch (err) {
    if (err instanceof StripeApiError) {
      return jsonResponse(502, { error: "Couldn't open billing management. Please try again." });
    }
    throw err;
  }
}

/**
 * POST /firm/billing/cancel and POST /firm/billing/resume -- self-serve
 * subscription cancellation (2026-08-05, Devin's decision: build self-serve
 * cancel now; no refunds, access continues to the current period's end).
 * Both call the SAME Stripe toggle (cancel_at_period_end), just opposite
 * values -- see stripe.ts's own comment for why this is a scheduling flag,
 * not an immediate cancellation. Neither touches plan_tier: the firm keeps
 * full access either way until Stripe's own customer.subscription.deleted
 * webhook fires at the real period end (handleStripeWebhook, unchanged).
 *
 * Session-gated only (2026-08-06), NOT paid-feature-gated -- billing
 * self-management isn't a paid FEATURE, a free-tier firm must be able to
 * reach it too (if only to discover it has nothing to cancel, via the
 * plain 400 below for a missing stripe_subscription_id).
 *
 * No checkDataFreshness() here, on purpose (STALE-81/84, 2026-10-25): neither
 * route creates a charge at the stale moment or persists a computed deadline.
 * Resume posts only cancel_at_period_end, so any charge lands at the period
 * end -- the same deferred exposure as every non-cancelling subscription's
 * ordinary renewal, which nothing pauses. And this handler serves /cancel
 * too, so a top-of-handler gate would refuse a customer trying to leave; any
 * future gate must branch on `cancelAtPeriodEnd`.
 */
async function handleFirmBillingCancellationToggle(request: Request, env: Env, cancelAtPeriodEnd: boolean): Promise<Response> {
  // migration 0045 (roadmap #11/#13/#14): billing is Partner-only.
  const session = await requireFirmRole(request, env, "partner");
  if (session instanceof Response) return session;

  // CSRF defense-in-depth (2026-08-05) -- see handleFirmLicenseCreate's own comment.
  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  if (!env.STRIPE_SECRET_KEY) {
    return jsonResponse(503, { error: "Billing isn't set up yet. Get in touch and we'll sort it out." });
  }

  const allowed = await checkRateLimit(env.DB, session.firmId, "firm_billing_cancel", RATE_LIMIT_FIRM_BILLING_CANCEL);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many attempts. Please try again later." });
  }

  // Task #27 follow-up (2026-08-06, reported live): see
  // handleFirmChangeEmailRequest's identical comment -- a demo visitor could
  // otherwise cancel the plan the shared demo account exists to showcase for
  // the next visitor.
  if (session.firm.demo_locked) {
    return jsonResponse(403, {
      error: "This is a shared demo account. Billing changes aren't available for this account.",
    });
  }

  if (!session.firm.stripe_subscription_id) {
    return jsonResponse(400, { error: "No active subscription to update." });
  }

  try {
    const result = await updateSubscriptionCancelAtPeriodEnd(env.STRIPE_SECRET_KEY, session.firm.stripe_subscription_id, cancelAtPeriodEnd);
    await store.updateFirmCancellation(env.DB, session.firmId, {
      cancelAtPeriodEnd: result.cancelAtPeriodEnd,
      currentPeriodEnd: result.currentPeriodEnd,
    });
    return jsonResponse(200, { cancel_at_period_end: result.cancelAtPeriodEnd, current_period_end: result.currentPeriodEnd });
  } catch (err) {
    if (err instanceof StripeApiError) {
      return jsonResponse(502, { error: "Couldn't update your subscription. Please try again." });
    }
    throw err;
  }
}

/**
 * POST /firm/account/delete -- Task #3 (2026-08-06, Devin's decision:
 * soft-deactivate immediately, hard-delete after a 30-day grace period).
 *
 * Session-gated only, NOT entitlement-gated -- same reasoning as
 * handleFirmPasswordSet: deleting the account must work regardless of
 * plan_tier/pilot-expiry state, not just for firms currently entitled to
 * paid features.
 *
 * The exit survey (reason + free-text detail) is entirely OPTIONAL, per
 * the task's own scope -- both may be omitted, and an unrecognised reason
 * value is silently dropped to null rather than 400ing the whole deletion
 * over a cosmetic mismatch (deleting the account is the part that must not
 * fail; the survey is a courtesy on top of it).
 */
async function handleFirmAccountDelete(request: Request, env: Env): Promise<Response> {
  // migration 0045 (roadmap #11/#13/#14): deleting the whole firm is
  // Partner-only -- an Office Manager or Staff member must never be able
  // to delete the account out from under every other member.
  const session = await requireFirmRole(request, env, "partner");
  if (session instanceof Response) return session;

  // CSRF defense-in-depth (2026-08-05) -- see handleFirmLicenseCreate's own comment.
  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  const staleRefusal = await passwordlessStaleRefusal(env, session);
  if (staleRefusal) return staleRefusal;

  const allowed = await checkRateLimit(env.DB, session.firmId, "firm_account_delete", RATE_LIMIT_FIRM_ACCOUNT_DELETE);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many attempts. Please try again later." });
  }

  const contentType = request.headers.get("content-type") ?? "";
  let body: Record<string, unknown> = {};
  if (contentType.toLowerCase().startsWith("application/json")) {
    try {
      const raw = await request.text();
      if (raw.length > 0 && raw.length <= MAX_BODY_BYTES) {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed;
      }
    } catch {
      // A malformed/missing body just means "no survey answer" -- the
      // survey is optional, so this is never a reason to refuse deletion.
    }
  }

  const reasonRaw = typeof body.reason === "string" ? body.reason : null;
  const reason = reasonRaw && DELETION_SURVEY_REASONS.has(reasonRaw) ? reasonRaw : null;
  const detail = sanitizeFreeText(typeof body.detail === "string" ? body.detail : null, MAX_DELETION_SURVEY_DETAIL_LEN);
  const currentPassword = typeof body.current_password === "string" ? body.current_password : "";

  const firm = await store.getFirmById(env.DB, session.firmId);
  if (!firm) {
    return jsonResponse(404, { error: "Not found." });
  }
  // Task #27 follow-up (2026-08-06, reported live): see
  // handleFirmChangeEmailRequest's identical comment -- the shared demo
  // account existing at all depends on nobody being able to delete it out
  // from under the next visitor.
  if (firm.demo_locked) {
    return jsonResponse(403, {
      error: "This is a shared demo account. Account deletion isn't available for this account.",
    });
  }
  if (firm.status === store.FIRM_STATUS_DELETED) {
    // Guards the narrow concurrent-request race: two delete calls close
    // enough together that requireFirmSession() (which only ever sees the
    // status as of ITS OWN read) passed both before either write below
    // committed. A sequential retry never reaches this branch --
    // requireFirmSession() itself already 403s once status has actually
    // flipped, same as any other route on an inactive firm.
    return jsonResponse(200, { ok: true });
  }

  // AuditLab DELETE-1 (HIGH, 2026-08-06): this route used to have ZERO
  // step-up check -- a bare session cookie alone triggered immediate
  // full-firm lockout, an immediate Stripe refund + subscription
  // cancellation, and an eventual irreversible data wipe, with no proof of
  // credential possession required. The demo_locked check above only ever
  // protected the one shared public demo account; every real firm was
  // still exposed. Mirrors handleFirmPasswordSet's own gate exactly (same
  // exemptions: a magic-link-only firm with no password has nothing to
  // verify against, and a session that just redeemed a password-RESET
  // link already proved control of the account's own inbox -- stronger
  // evidence than the password this check would otherwise demand).
  //
  // AuditLab SEC-34 (HIGH, 2026-10-19): this gate read firm.password_hash,
  // which migration 0045 (2026-08-07, one day after DELETE-1 shipped)
  // stopped writing -- a password is now set on the SIGNED-IN MEMBER, not
  // the firm, same as handleFirmPasswordSet's own comment states. For
  // every firm created on or after 0045 (and any firm that never had a
  // password pre-0045), firm.password_hash is NULL, the gate skipped
  // silently, and deletion proceeded on a session cookie alone -- the
  // exact gap DELETE-1 was meant to close, reopened by a column that
  // stopped being written. Fixed by reading the member row, same as the
  // three sibling step-up sites (password set, 2FA enroll, change email).
  // SEC-48: the no-password exemption is gone at all four sites -- a member
  // with no password must instead have signed in recently.
  const member = await store.getFirmMemberById(env.DB, session.firmId, session.memberId);
  if (!member) {
    return jsonResponse(404, { error: "Not found." });
  }
  if (member.password_hash && !session.passwordResetAuthorized) {
    const currentOk = await verifyPassword(
      currentPassword,
      {
        algo: member.password_algo ?? undefined,
        salt: member.password_salt ?? undefined,
        iterations: member.password_iterations ?? undefined,
        rounds: member.password_rounds ?? undefined,
        hash: member.password_hash,
      },
      env.PASSWORD_PEPPER
    );
    if (!currentOk) {
      return jsonResponse(400, { error: "That current password isn't right." });
    }
  } else if (!member.password_hash && !session.passwordResetAuthorized && !session.recentlyAuthenticated) {
    return passwordlessReauthRequired();
  }

  // SEC-47: spend the one-shot reset authority before acting, same as
  // handleFirmPasswordSet does -- one emailed link buys one privileged action.
  if (session.passwordResetAuthorized) {
    await store.clearSessionResetAuthorization(env.DB, session.sessionId);
  }

  await store.requestFirmDeletion(env.DB, session.firmId, { reason, detail });

  // Best-effort from here down -- the account is already, irreversibly (in
  // effect) deactivated by the line above. None of the following may fail
  // the request.
  //
  // Task #32 (2026-08-06, Devin's decision): DELETION gets a prorated
  // refund for the unused remainder of the current billing period, plus an
  // IMMEDIATE Stripe cancellation -- deliberately different from plain
  // "Cancel subscription" (handleFirmBillingCancellationToggle above),
  // which stays no-refund/access-continues-to-period-end. The distinction
  // is access: a plain cancel keeps the firm using the product through
  // what it already paid for, so no refund is owed; deletion cuts access
  // RIGHT NOW, so holding payment for days that can never be used isn't
  // right. Applies regardless of whether the firm had already clicked
  // "Cancel" first -- deleting is what triggers the refund, not a prior
  // cancellation state.
  // AuditLab BILL-5 (HIGH, 2026-08-08): cancellation and refund used to
  // share one try, with cancellation sequenced AFTER the refund -- so any
  // refund failure (an ordinary Stripe 5xx, a network blip, a PaymentIntent
  // already refunded by a prior partial refund/chargeback) aborted before
  // cancelSubscriptionImmediately() ever ran. Access was already gone
  // (status='deleted' above), but the Stripe subscription stayed ACTIVE and
  // billed again next period -- a deleted, inaccessible firm getting
  // charged, discovered by the cardholder as an unauthorized-looking charge
  // rather than a support ticket. Cancel FIRST now: it's idempotent, needs
  // nothing from the refund, and is the operation that actually stops
  // ongoing harm. Each step gets its OWN try/catch so a refund failure can
  // never again prevent cancellation, and refundCents distinguishes
  // "nothing owed" (null) from "a refund was owed but the attempt itself
  // failed" ("failed") -- see buildAccountDeletionNotificationEmail's own
  // docstring for why that distinction is the whole point of this email.
  let refundCents: number | null | "failed" = null;
  // AuditLab BILL-6 (2026-08-20): the original "not separately signaled"
  // posture above reasoned about FREQUENCY (a cancel-only failure is rarer
  // than a refund failure), but the finding was about CONSEQUENCE -- and a
  // cancel-only failure produces the EXACT harm BILL-5 was fixed for: a
  // deleted, inaccessible firm's Stripe subscription stays ACTIVE and bills
  // again next period, discovered by the cardholder as an unauthorized-
  // looking charge. "Rarer" doesn't change what happens when it occurs.
  // Mirrors refundCents's own tri-state so a cancel-only failure is no
  // longer indistinguishable from the common "cancelled clean" case.
  let cancelFailed = false;
  if (env.STRIPE_SECRET_KEY && firm.stripe_subscription_id) {
    try {
      await cancelSubscriptionImmediately(env.STRIPE_SECRET_KEY, firm.stripe_subscription_id);
    } catch {
      // Non-fatal to the deletion itself (access is already gone via
      // status='deleted' above) -- but now signaled via cancelFailed, same
      // reconciliation posture refundCents already established.
      cancelFailed = true;
    }

    try {
      const invoice = await getLatestInvoiceForSubscription(env.STRIPE_SECRET_KEY, firm.stripe_subscription_id);
      if (invoice && invoice.paymentIntentId && invoice.amountPaid > 0) {
        const proratedCents = computeProratedRefundCents(invoice.amountPaid, invoice.periodStart, invoice.periodEnd, new Date());
        if (proratedCents > 0) {
          const refund = await refundPaymentIntent(env.STRIPE_SECRET_KEY, invoice.paymentIntentId, proratedCents);
          await store.recordFirmDeletionRefund(env.DB, session.firmId, proratedCents, refund.refundId);
          refundCents = proratedCents;
        }
      }
    } catch {
      // A refund that was owed but failed -- distinct from "nothing owed"
      // (null). Cancellation above already ran regardless, so ongoing
      // billing harm is stopped either way; this only means the prorated
      // refund itself needs manual reconciliation.
      refundCents = "failed";
    }
  }

  // Roadmap #31 (2026-08-09, referral program). Adversarial review finding
  // (model: opus, requested by Devin -- "ensure there's no exploit"): pay,
  // trigger the referrer's reward via checkout.session.completed, then
  // immediately self-serve delete-and-refund via the block above -- a
  // real, repeatable, near-zero-cost way to extract a real Stripe discount
  // for a referrer with no genuine conversion behind it. Closed here: a
  // firm being deleted that (a) actually got a real refund just now
  // (refundCents is a real number, not null/"failed" -- "nothing owed" or
  // "refund itself failed" both mean no money is actually being returned,
  // so there's nothing to claw the reward back FOR) and (b) had already
  // earned its referrer a real discount (referrer_rewarded_at set, not
  // already reversed) gets that discount removed from the referrer's live
  // subscription. Best-effort, same posture as every other Stripe call in
  // this function -- logged for manual reconciliation on failure, never
  // blocks the deletion itself (already irreversible, in effect, by the
  // requestFirmDeletion() call above).
  if (
    env.STRIPE_SECRET_KEY &&
    typeof refundCents === "number" &&
    refundCents > 0 &&
    firm.referred_by_firm_id &&
    firm.referrer_rewarded_at &&
    !firm.referrer_rewarded_at.startsWith("reversed:")
  ) {
    try {
      const referrer = await store.getFirmById(env.DB, firm.referred_by_firm_id);
      // No active subscription left to remove a discount FROM (referrer
      // cancelled independently) -- the discount is moot either way, mark
      // reversed so this doesn't get retried forever.
      if (referrer?.stripe_subscription_id) {
        await removeCouponFromSubscription(env.STRIPE_SECRET_KEY, referrer.stripe_subscription_id);
      }
      await store.markReferrerRewardReversed(env.DB, session.firmId);
    } catch (err) {
      // Left un-marked (not reversed) on failure -- see
      // store.markReferrerRewardReversed()'s own docstring; this needs a
      // human to check Stripe directly, not a silent "handled."
      console.log(`[referral-reward] reversal failed for deleted firm ${session.firmId}: ${String(err)}`);
    }
  }

  try {
    await store.invalidateOutstandingLoginTokens(env.DB, session.firmId);
  } catch {
    // Non-fatal -- see above.
  }
  try {
    await store.deleteAllSessionsForFirm(env.DB, session.firmId);
  } catch {
    // Non-fatal -- status='deleted' already blocks any surviving session
    // at the very next request regardless.
  }

  if (env.RESEND_API_KEY) {
    try {
      const underCap = await checkAndCountActionSend(env.DB, actionDailySendCap(env));
      if (underCap) {
        const built = buildAccountDeletionNotificationEmail({
          firmName: firm.name,
          adminEmail: firm.admin_email,
          reason,
          detail,
          refundCents,
          cancelFailed,
        });
        await sendEmail(env.RESEND_API_KEY, INTERNAL_NOTIFY_EMAIL, built, env.EMAIL_ALLOWLIST, env.EMAIL_PREVIEW_LOG_BODY);
      }
    } catch {
      // Non-fatal -- see above.
    }
  }

  return jsonResponse(200, { ok: true });
}

/**
 * Roadmap #31 (2026-08-09, referral program). Called from inside
 * handleStripeWebhook()'s checkout.session.completed branch, only once
 * (already inside that event's own recordWebhookEventIfNew() gate) --
 * `checkoutSessionObject` is the RAW, signature-verified event.data.object,
 * never re-fetched or re-trusted from anywhere else.
 *
 * ADVERSARIAL REVIEW FINDING (2026-08-09, model: opus, requested by Devin
 * -- "ensure there's no exploit"): the original version of this function
 * gated the CLAIM itself behind referrer-eligibility (subscription active,
 * not demo-locked). That meant a referred firm whose referrer was NEVER
 * eligible (free tier, demo-locked, since-cancelled) never got claimed at
 * all -- its own `!firm.referral_reward_applied_at` check at checkout-
 * request time (handleFirmBillingCheckout) stayed true FOREVER, so that
 * firm could request the "one-time" coupon on every checkout, forever.
 * Combined with the demo firm's referral link being publicly discoverable
 * (`/firm-login/?demo=1`), that was an indefinitely-reusable public
 * discount code, not a one-time referral bonus.
 *
 * FIX: the claim is now UNCONDITIONAL for any referred firm's first paid
 * checkout -- it IS this firm's own "my one-time referred discount is now
 * spent" marker, and must be set the moment that's true, independent of
 * whether a referrer reward turns out to be possible. The referrer-side
 * reward is a separate, best-effort SIDE EFFECT attempted only after the
 * claim succeeds, gated by:
 *   - The referrer has a live stripe_subscription_id (a referrer who's
 *     since cancelled has nothing to discount) and is not demo_locked
 *     (AuditLab DEMO-4/5's own reasoning, applied proactively -- the
 *     shared public demo account is structurally eligible to be
 *     "referred_by" like any other firm unless explicitly excluded).
 *   - env.STRIPE_COUPON_REFERRAL is configured.
 * A failure here (Stripe API error, referrer ineligible) is logged for
 * manual reconciliation, same "best-effort, human reconciles" posture
 * BILL-5's own refund-failure handling already established elsewhere in
 * this file -- it deliberately does NOT revert the claim, because the
 * claim's real meaning (the referred firm's own discount was spent) stays
 * true regardless of whether the referrer's side succeeded.
 *
 * object.payment_status === "paid" is checked first -- Stripe's own
 * guidance is that checkout.session.completed can fire before an async
 * payment method (e.g. ACH) actually settles; payment_status is the real
 * "did money move" signal. Scoped to this reward block only, never
 * touching the plan-tier flip's own condition one call site up.
 *
 * RACE CLOSED: two genuinely distinct checkout.session.completed events
 * for the same referred firm (a double-clicked checkout producing two
 * real Sessions, not a redelivery of the same event -- the ledger above
 * already handles that) are closed by claiming with an ATOMIC conditional
 * UPDATE (store.claimReferralReward()), not a read-then-write -- only one
 * of two concurrent invocations can win.
 *
 * STILL A KNOWN, ACCEPTED GAP (flagged, not silently ignored): a firm
 * that pays, triggers this reward, then gets a full/near-full refund via
 * self-serve account deletion minutes later keeps the referrer's discount
 * -- closing that requires reversing the reward on refund, which
 * handleFirmAccountDelete() now does (see its own comment) for the
 * COMMON case (refund on deletion); it does not cover every possible
 * later chargeback path Stripe itself might report through a webhook this
 * codebase doesn't yet handle.
 */
/** Whether this firm's next checkout carries the referred firm's one-time 10%
 * coupon (the coupon id itself also needs env.STRIPE_COUPON_REFERRAL). */
function referralCheckoutDiscountEligible(
  firm: Pick<store.FirmRow, "referred_by_firm_id" | "referral_discount_pending" | "referral_reward_applied_at">,
  env: Env
): boolean {
  return Boolean((firm.referred_by_firm_id || firm.referral_discount_pending) && !firm.referral_reward_applied_at && env.STRIPE_COUPON_REFERRAL);
}

async function applyReferralRewardIfEligible(env: Env, referredFirmId: string, checkoutSessionObject: Record<string, unknown>): Promise<void> {
  // Follow-up verification (2026-08-09, model: opus), still true after the
  // 2026-08-11 compounding-tiers change: the REFERRED firm's own discount
  // (this checkout, handleFirmBillingCheckout) is hardcoded to tier 1 (10%
  // off, referralTierCouponId(prefix, 1)), never higher -- only the
  // REFERRER's side below compounds. So a checkout session here is never
  // fully free, and payment_status is always reachable via a real charge.
  // If the referred-firm discount is EVER changed to apply a higher tier
  // (or a 100%-off coupon some other way), Stripe reports a $0 invoice as
  // payment_status "no_payment_required", not "paid" -- that would silently
  // reopen the exact "referred firm never gets claimed, coupon reusable
  // forever" gap this function's own docstring describes fixing. Widen this
  // check to accept "no_payment_required" too if that ever changes.
  //
  // DECIDED 2026-10-09 (SecurityLab MEDIUM-4, AuditLab direction correction):
  // the Founding Firms checkout IS the first fully-free session. The early
  // return below is deliberately KEPT for it: widening would pay a referrer a
  // compounding discount for a $0 signup AND mark the referee's own unspent
  // 10% as spent. What the early return costs a REFERRED founding firm is
  // measured: the referrer is never rewarded, and the referee's 10% becomes
  // unreachable (it can only be applied at checkout-session creation, and the
  // firm now has a subscription). So that case is closed off at the source
  // instead: scripts/founding_firm_grant.py refuses to grant a firm with
  // referred_by_firm_id / referral_discount_pending set. This branch is the
  // defence in depth if one gets through (no reward, nothing spent, flagged by
  // founding-firms.spec.ts).
  if (checkoutSessionObject.payment_status !== "paid") return;

  const firm = await store.getFirmById(env.DB, referredFirmId);
  // RETAIN-10 (SecurityLab, MEDIUM, 2026-10-02): this guard used to require
  // referred_by_firm_id alone, so a firm granted the coupon at checkout via
  // ONLY referral_discount_pending (its referrer was already hard-deleted,
  // migration 0084/RETAIN-5-follow-up) never reached claimReferralReward()
  // here -- referral_reward_applied_at was never set, so the SAME firm's
  // next checkout saw the unclaimed flag again and got the discount a
  // second time, and every time after. Either signal is enough to proceed;
  // claimReferralReward() itself clears referral_discount_pending too.
  if (!firm || (!firm.referred_by_firm_id && !firm.referral_discount_pending) || firm.referral_reward_applied_at) return;

  // Unconditional claim -- this firm's OWN referred-checkout discount was
  // just spent on this real, paid session, regardless of what happens
  // below. Never reverted (see this function's own docstring for why).
  const claimed = await store.claimReferralReward(env.DB, referredFirmId);
  if (!claimed) return; // lost the race to a concurrent invocation, or already applied

  // A referrer that was hard-deleted (referred_by_firm_id null, the claim
  // above ran on referral_discount_pending alone) has nothing left to
  // reward -- the referred firm's own claim is already done; there is no
  // referrer-side reward to even attempt.
  if (!firm.referred_by_firm_id) return;

  if (!env.STRIPE_SECRET_KEY || !env.STRIPE_COUPON_REFERRAL) return;
  const referrer = await store.getFirmById(env.DB, firm.referred_by_firm_id);
  if (!referrer || !referrer.stripe_subscription_id || referrer.demo_locked) return;

  // Compounding tiers (2026-08-11, Devin's spec): this referral is the
  // referrer's (priorRewardCount + 1)th successful one -- tier 1 = 10% off,
  // tier 10 = 100% off, capped there regardless of how many more referrals
  // convert afterward (referralTierCouponId() clamps). countRewardedReferrals()
  // counts referrer_rewarded_at rows, which only include ALREADY-completed
  // rewards -- this one hasn't been marked yet, so no off-by-one here.
  const priorRewardCount = await store.countRewardedReferrals(env.DB, referrer.id);
  const tier = priorRewardCount + 1;
  const couponId = referralTierCouponId(env.STRIPE_COUPON_REFERRAL, tier);

  try {
    await applyCouponToSubscription(env.STRIPE_SECRET_KEY, referrer.stripe_subscription_id, couponId);
    await store.markReferrerRewarded(env.DB, referredFirmId);
  } catch (err) {
    console.log(`[referral-reward] referrer coupon application failed for referrer ${referrer.id} (referred firm ${referredFirmId} already claimed): ${String(err)}`);
  }
}

/**
 * POST /stripe/webhook -- Stripe calls this directly, not a browser. Reads
 * the RAW body before any parsing (signature verification is over the exact
 * bytes Stripe sent, not a re-serialized copy) and rejects with 400 before
 * trusting the body at all if the `Stripe-Signature` header doesn't verify.
 *
 * Idempotent via store.recordWebhookEventIfNew() (migration 0018's
 * stripe_webhook_events ledger) -- Stripe retries any non-2xx delivery, so a
 * redelivered event must be a no-op, not a second plan-tier flip.
 * checkout.session.completed adds store.reclaimWebhookEvent(): a
 * redelivery of a run that threw before marking processed is re-run (SEC-90).
 */
async function handleStripeWebhook(request: Request, env: Env): Promise<Response> {
  if (!env.STRIPE_SECRET_KEY || !env.STRIPE_WEBHOOK_SECRET) {
    // Not configured -- reject rather than silently accepting unverifiable
    // webhook calls. Stripe will retry once configuration lands.
    return jsonResponse(503, { error: "Billing isn't set up yet." });
  }

  const rawBody = await request.text();
  const sigHeader = request.headers.get("Stripe-Signature");
  const verified = await verifyWebhookSignature(rawBody, sigHeader, env.STRIPE_WEBHOOK_SECRET);
  if (!verified) {
    // BILL-68: this exit used to be silent. See noteWebhookSignatureFailure.
    await noteWebhookSignatureFailure(env, sigHeader !== null);
    return jsonResponse(400, { error: "Invalid signature." });
  }

  let event: StripeWebhookEvent;
  try {
    event = JSON.parse(rawBody) as StripeWebhookEvent;
  } catch {
    await noteWebhookDroppedEvent(env, "invalid_payload");
    return jsonResponse(400, { error: "Invalid payload." });
  }
  if (!event.id || !event.type) {
    await noteWebhookDroppedEvent(env, "invalid_event");
    return jsonResponse(400, { error: "Invalid event." });
  }
  // SEC-86 (AuditLab 2026-11-12, HIGH): a valid signature only proves Stripe
  // sent the event, not which MODE it came from. Prod verified 21 test-clock
  // events on 11-12, and checkout.session.completed below writes plan_tier
  // from metadata.firm_id alone, so anyone holding a test key for this
  // account could have granted a paid tier to a named production firm. The
  // event's livemode must equal the mode of the key this deployment uses.
  // Strict boolean match: a missing or non-boolean livemode is rejected, and
  // so is every event when the key's mode can't be told (fail closed). It
  // runs before the idempotency ledger, so a rejected event leaves no row.
  const expectedLivemode = stripeKeyLivemode(env.STRIPE_SECRET_KEY);
  if (expectedLivemode === null || event.livemode !== expectedLivemode) {
    // BILL-69: log + one daily ledger marker; see noteWebhookModeMismatch.
    await noteWebhookModeMismatch(env, event.id, event.type, event.livemode, expectedLivemode);
    return jsonResponse(400, { error: "Event mode doesn't match this deployment." });
  }

  // SEC-92 (SecurityLab 19:00Z/19:17Z, AuditLab 19:05Z, 2026-11-12, LOW): a
  // per-event record of a throw, written where event.id is in scope. The
  // dispatcher's daily row can't say which event was lost or whether the
  // throw preceded the ledger insert; `<event id>:throw` names the event to
  // reconcile against Stripe. `.catch`: a transient D1 error is what usually
  // causes the throw, and the record must not turn the 400 into a 500.
  // Re-throws, so the dispatcher's 400 and its daily row are unchanged.
  try {
    return await processStripeWebhookEvent(env, event);
  } catch (err) {
    await store.recordWebhookEventIfNew(env.DB, `${event.id}:throw`, "stripe_handler_throw", null).catch(() => false);
    throw err;
  }
}

async function processStripeWebhookEvent(env: Env, event: StripeWebhookEvent): Promise<Response> {
  const object = event.data.object as Record<string, unknown>;

  if (event.type === "checkout.session.completed") {
    const metadata = (object.metadata as Record<string, unknown> | undefined) ?? {};
    const firmId = typeof metadata.firm_id === "string" ? metadata.firm_id : null;
    // Adversarial-review-style finding (2026-08-09, Individual-tier
    // scoping pass): this raw metadata value used to be written straight
    // to firms.plan_tier with NO allowlist check at all -- the only
    // validation anywhere in the checkout flow lives in
    // handleFirmBillingCheckout() (via firmTierByPlanTier()), which this
    // webhook never re-runs. A crafted or stale Stripe object (dashboard/
    // API access required -- not customer-reachable) could have written
    // ANY string onto a real firm's plan_tier, including a tier that no
    // longer exists (e.g. the just-removed "individual"). An invalid tier
    // is now treated exactly like a MISSING one -- the whole block below
    // silently no-ops, same as it already did for absent metadata.
    const targetPlanTierRaw = typeof metadata.target_plan_tier === "string" ? metadata.target_plan_tier : null;
    const targetPlanTier = targetPlanTierRaw && firmTierByPlanTier(targetPlanTierRaw) ? targetPlanTierRaw : null;
    if (targetPlanTierRaw && !targetPlanTier) {
      console.log(`[stripe-webhook] rejected unrecognised target_plan_tier "${targetPlanTierRaw}" for firm ${firmId ?? "unknown"}`);
    }
    const customerId = typeof object.customer === "string" ? object.customer : null;
    const subscriptionId = typeof object.subscription === "string" ? object.subscription : null;
    // PR6 (migration 0085, 2026-10-02): same allowlist-not-trust posture as
    // target_plan_tier just above -- an invalid/missing value defaults to
    // "annual" (the cadence every checkout used before this metadata field
    // existed) rather than writing an arbitrary string to the column.
    const billingIntervalRaw = typeof metadata.billing_interval === "string" ? metadata.billing_interval : null;
    const billingInterval: "annual" | "monthly" = billingIntervalRaw === "monthly" ? "monthly" : "annual";

    if (firmId && targetPlanTier && customerId && subscriptionId) {
      // SEC-90 remedy 3: a run that threw after claiming the event left
      // processed_at NULL; the redelivery takes it over and re-runs this body
      // (each step below is re-entrant or guarded on claim === "reclaimed":
      // claimFoundingFirmTrialStart same-sub, the founding-reject short-
      // circuit, and the referral-code reuse, SEC-94).
      const isNew = await store.recordWebhookEventIfNew(env.DB, event.id, event.type, firmId);
      const claim = isNew ? "new" : await store.reclaimWebhookEvent(env.DB, event.id);
      if (claim === "in_flight") {
        console.warn(`[stripe-webhook] ${event.id} for firm ${firmId} is claimed but unfinished and inside the reclaim lease; returning 409 so Stripe retries`);
        return jsonResponse(409, { error: "Event is still being processed." });
      }
      if (claim === "reclaimed") {
        console.error(`[stripe-webhook] SEC-90 reclaim: ${event.id} for firm ${firmId} was claimed but never finished; re-processing`);
        await store.recordWebhookEventIfNew(env.DB, `${event.id}:reclaimed`, "stripe_webhook_reclaimed", firmId).catch(() => false);
      }
      if (claim === "new" || claim === "reclaimed") {
        // Founding Firms (see FOUNDING_FIRMS_DESIGN.md). The slot in metadata is
        // only a marker that this session was minted as a founding trial; WHAT
        // decides is whether this firm has an unstarted grant right now
        // (AuditLab FFT-1: never trust a slot number from session metadata).
        //   claimed  -> record the trial subscription on the grant.
        //   false    -> no live grant: revoked mid-checkout, or a duplicate
        //               session. The subscription is a $0 no-card trial we do
        //               not track, so cancel it, do NOT write the firm's tier,
        //               and alert. Nothing was charged, nothing to refund.
        //   threw    -> keep going and write the tier (the checkout-side
        //               "never a Stripe customer" rule stops a second free
        //               year), but alert. Not left to a retry: a run that
        //               reaches the tier write and finishes marks the event
        //               processed, so no redelivery re-runs it
        //               (SecurityLab HIGH-1).
        //   re-run   -> a SEC-90 reclaim of a run that already stamped: the
        //               claim matches the same subscription id and returns
        //               true, so the re-run never cancels it.
        const foundingMarker = typeof metadata.founding_firm_slot === "string" ? metadata.founding_firm_slot : null;
        let foundingStampError: string | null = null;
        if (foundingMarker && /^[1-5]$/.test(foundingMarker)) {
          let claimed = false;
          try {
            claimed = await store.claimFoundingFirmTrialStart(env.DB, firmId, subscriptionId);
          } catch (err) {
            foundingStampError = `founding trial stamp failed: ${String(err)}`;
            claimed = true; // unknown, not "no grant" -- do not cancel on a D1 error
          }
          // FFT-13 (AuditLab 2026-11-13, LOW): a claim that THREW also reads the
          // rejection row. Otherwise a reclaim whose claim faults (claimed is
          // forced true above) skips this check and writes the paid tier for a
          // sub run 1 already cancelled. Widened, not dropped: a run whose claim
          // returned true (grant legitimately re-created) must not short-circuit.
          // FFT-14 (SecurityLab 2026-11-14, LOW): getWebhookEventType returns null
          // for "no row" but THROWS on a D1 fault. A .catch(() => null) here
          // conflated the two and fell through to the paid-tier write for a sub
          // run 1 may already have cancelled. Both guesses are billing errors
          // (proceed = paid tier on a cancelled sub; treat as rejected = maybe skip
          // a needed cancel), so decline to guess: 409, processed_at stays NULL,
          // and Stripe's redelivery re-runs this after the reclaim lease.
          let rejectionRow: string | null = null;
          if ((!claimed || foundingStampError) && claim === "reclaimed") {
            try {
              rejectionRow = await store.getWebhookEventType(env.DB, `${event.id}:founding:${subscriptionId}`);
            } catch (err) {
              console.error(`[founding-firm] ${event.id}: rejection-row read failed (${String(err)}); returning 409 so Stripe retries`);
              return jsonResponse(409, { error: "Event is still being processed." });
            }
          }
          if ((!claimed || foundingStampError) && claim === "reclaimed" && rejectionRow === "founding_trial:rejected") {
            // Founding-reject re-run (AuditLab 2026-11-13, LOW): run 1 already
            // cancelled (or alerted CANCEL FAILED) and recorded the rejection,
            // then threw at the mark below. Re-cancelling an already-cancelled
            // sub would send a false "CANCEL FAILED -- cancel it by hand" alert.
            // The row is written only AFTER the cancel attempt, so its presence
            // proves the cancel was attempted. Go straight to the mark.
            console.warn(`[founding-firm] ${event.id} reclaim: rejection of ${subscriptionId} already recorded; skipping re-cancel and re-alert`);
            await store.markWebhookEventProcessed(env.DB, event.id);
            return jsonResponse(200, { received: true });
          }
          if (!claimed) {
            let cancelNote = "cancelled in Stripe";
            try {
              if (!env.STRIPE_SECRET_KEY) throw new Error("STRIPE_SECRET_KEY unset");
              await cancelSubscriptionNow(env.STRIPE_SECRET_KEY, subscriptionId);
            } catch (err) {
              cancelNote = `CANCEL FAILED (${String(err)}) -- cancel it by hand in Stripe`;
            }
            // Durable record that does NOT depend on the email pass being
            // approved (SecurityLab 13:25: alertUnsynced is gated by
            // SEND_APPROVED_PASSES "billingSyncAlert", which may be absent live).
            // Read back by scripts/founding_firm_grant.py status.
            await store.recordWebhookEventIfNew(env.DB, `${event.id}:founding:${subscriptionId}`, "founding_trial:rejected", firmId).catch(() => false);
            try {
              await alertUnsynced(
                env,
                event.id,
                firmId,
                subscriptionId,
                `founding trial session completed with no unstarted grant (revoked mid-checkout, or a duplicate session); trial subscription ${cancelNote}; firm's tier NOT changed`
              );
            } catch (err) {
              console.log(`[founding-firm] rejected trial sub ${subscriptionId} for firm ${firmId} (${cancelNote}); alert failed: ${String(err)}`);
            }
            await store.markWebhookEventProcessed(env.DB, event.id);
            return jsonResponse(200, { received: true });
          }
        }
        await store.updateFirmBilling(env.DB, firmId, {
          planTier: targetPlanTier,
          stripeCustomerId: customerId,
          stripeSubscriptionId: subscriptionId,
          billingInterval,
        });
        if (foundingStampError) {
          await store.recordWebhookEventIfNew(env.DB, `${event.id}:founding:${subscriptionId}`, "founding_trial:stamp_failed", firmId).catch(() => false);
          try {
            await alertUnsynced(env, event.id, firmId, subscriptionId, foundingStampError);
          } catch (err) {
            console.log(`[founding-firm] ${foundingStampError}; alert also failed: ${String(err)}`);
          }
        }
        // PR6-B (migration 0086, 2026-10-02): "restored instantly on
        // upgrade" -- the firm is paid now, so reconcileRosterPauseState()
        // unpauses everyone (checkPaidFeatureAccess().allowed short-
        // circuits the whole pause check). Best-effort, same posture as
        // the referral-reward call just below: a failure here is
        // reconcilable at the next dashboard load or cron tick, never a
        // reason to fail this webhook's 200.
        try {
          await store.reconcileRosterPauseState(env.DB, firmId);
        } catch (err) {
          console.log(`[roster-pause-restore] error for firm ${firmId}: ${String(err)}`);
        }
        // Roadmap #31 (2026-08-09, referral program). Best-effort, never
        // fails this webhook's 200 -- the plan-tier flip above is the
        // must-succeed part; a coupon-application failure is manually
        // reconcilable, same "must never block the primary state
        // transition" posture as this file's other best-effort sends.
        try {
          await applyReferralRewardIfEligible(env, firmId, object);
        } catch (err) {
          console.log(`[referral-reward] error for firm ${firmId}: ${String(err)}`);
        }
        // Adversarial review (2026-08-09, model: opus, referral v2): mints
        // THIS firm's own first code here too, not solely in the
        // invoice.created branch below. Stripe does not guarantee event
        // ordering, and invoice.created's own firm lookup depends on
        // stripe_subscription_id, which is written for the first time by
        // updateFirmBilling() just above -- a first invoice.created that
        // happens to be delivered before this event would resolve no firm,
        // silently no-op (idempotency-recorded, never retried), and leave
        // this firm with no referral code until its next renewal, up to a
        // year later. Minting again here is a genuine fix, not a guess:
        // this event is proof the first invoice was already paid. object
        // .invoice is the Checkout Session's own linked invoice id (present
        // once payment succeeds, which it already has by the time this
        // fires) -- used to print the code on that same first invoice. If
        // invoice.created for this exact invoice ALSO lands (before or
        // after), it harmlessly mints once more; the firm has not yet seen
        // the dashboard for a mint this fresh, so nothing user-visible
        // flips underneath them.
        try {
          const thisFirm = await store.getFirmById(env.DB, firmId);
          if (thisFirm && !thisFirm.demo_locked) {
            // SEC-94 (SecurityLab 2026-11-13, MEDIUM): mintReferralCode is the
            // one non-re-entrant step here -- it rotates the code unconditionally.
            // A SEC-90 reclaim re-runs this body after a throw at the final
            // markWebhookEventProcessed, so re-minting would kill the code run 1
            // already printed on the paid invoice (lookup is by current value).
            // Reuse it on a reclaim only; a "new" run is unchanged (an annual
            // firm still rotates at re-subscribe checkout).
            const firstCode = (claim === "reclaimed" && thisFirm.referral_code)
              ? thisFirm.referral_code
              : await store.mintReferralCode(env.DB, firmId);
            const firstInvoiceId = typeof object.invoice === "string" ? object.invoice : null;
            // AuditLab REF-1 (2026-08-09, fixed 2026-08-13): this printed
            // "Refer a firm, get 10% off" on the actual Stripe invoice
            // regardless of whether STRIPE_COUPON_REFERRAL was set -- the
            // two paths that actually APPLY the discount both correctly
            // gate on that var (handleFirmBillingCheckout's referral-reward
            // block and the coupon-request call), so an unset var meant the
            // invoice promised a discount the referrer would silently never
            // receive. Same guard as its sibling paths, applied here too.
            if (firstInvoiceId && env.STRIPE_SECRET_KEY && env.STRIPE_COUPON_REFERRAL) {
              const link = `${staticSiteAbsoluteBaseUrl(env)}/for-firms/?ref=${encodeURIComponent(firstCode)}`;
              await setInvoiceReferralCustomField(env.STRIPE_SECRET_KEY, firstInvoiceId, link);
            }
          }
        } catch (err) {
          console.log(`[referral-code] checkout-time mint/print failed for firm ${firmId}: ${String(err)}`);
        }
        await store.markWebhookEventProcessed(env.DB, event.id);
      }
    }
    return jsonResponse(200, { received: true });
  }

  if (event.type === "customer.subscription.deleted") {
    const subscriptionId = typeof object.id === "string" ? object.id : null;
    if (subscriptionId) {
      // SEC-90 remedy 3, same as checkout.session.completed above: a run that
      // threw before marking processed (findFirm/updateFirmBilling) is re-run
      // by a redelivery after the lease, so a cancelled firm doesn't keep a
      // paid tier. Re-running is idempotent (it writes `free`, looked up by
      // this subscription id).
      const isNew = await store.recordWebhookEventIfNew(env.DB, event.id, event.type, null);
      const claim = isNew ? "new" : await store.reclaimWebhookEvent(env.DB, event.id);
      if (claim === "in_flight") {
        console.warn(`[stripe-webhook] ${event.id} (subscription.deleted) is claimed but unfinished and inside the reclaim lease; returning 409 so Stripe retries`);
        return jsonResponse(409, { error: "Event is still being processed." });
      }
      if (claim === "reclaimed") {
        console.error(`[stripe-webhook] SEC-90 reclaim: ${event.id} (subscription.deleted) was claimed but never finished; re-processing`);
        await store.recordWebhookEventIfNew(env.DB, `${event.id}:reclaimed`, "stripe_webhook_reclaimed", null).catch(() => false);
      }
      if (claim === "new" || claim === "reclaimed") {
        const firm = await store.findFirmByStripeSubscriptionId(env.DB, subscriptionId);
        // A cancellation reverts to `free`, not a hard lockout -- Roster/
        // Calendar/CPE Hours stay fully usable (the free tier has no
        // expiration), Map/Practice Privilege Check lose access the same
        // way they would for a firm that never paid. That's the correct
        // floor for a cancelled subscription.
        if (firm) {
          await store.updateFirmBilling(env.DB, firm.id, {
            planTier: "free",
            stripeCustomerId: firm.stripe_customer_id ?? "",
            stripeSubscriptionId: null,
          });
        }
        await store.markWebhookEventProcessed(env.DB, event.id);
      }
    }
    return jsonResponse(200, { received: true });
  }

  if (event.type === "customer.subscription.updated") {
    // Self-serve plan change (2026-10-07): see subscription_sync.ts. Not
    // gated on recordWebhookEventIfNew -- the sync refetches Stripe's state
    // and is idempotent, so a redelivery (or Stripe's retry after a non-2xx)
    // must re-run it rather than be dropped as "already seen".
    // Observability only (AuditLab BILL-36): record that the event was
    // DELIVERED so enable-sequence step 9 has a ledger row to check. The
    // boolean is deliberately ignored -- never branch on isNew here, or a
    // retry after a failed sync would be skipped. A ledger failure must not
    // fail the webhook.
    await store.recordWebhookEventIfNew(env.DB, event.id, event.type, null).catch(() => false);
    const subscriptionId = typeof object.id === "string" ? object.id : null;
    if (subscriptionId) {
      const prev = (event.data as { previous_attributes?: unknown }).previous_attributes;
      await applySubscriptionUpdatedEvent(
        env,
        event.id,
        subscriptionId,
        `${staticSiteAbsoluteBaseUrl(env)}/firm-dashboard/#account`,
        prev && typeof prev === "object" ? (prev as Record<string, unknown>) : null
      );
    }
    return jsonResponse(200, { received: true });
  }

  if (event.type === "invoice.created") {
    // Referral v2 (2026-08-09): mints a fresh referral code on EVERY paid
    // invoice (first checkout and every renewal), not just once at signup
    // -- fires here, not on checkout.session.completed/invoice.paid,
    // specifically because invoice.created delivers while the invoice is
    // still a DRAFT (Stripe: not attempted/finalized until roughly an hour
    // later), giving a real window to write custom_fields onto it before
    // Stripe finalizes/charges it. Best-effort, never fails this webhook's
    // 200 -- same posture as the referral-reward block above; a failed
    // mint/print here just means this one invoice ships without a code,
    // manually reconcilable, not a state that needs rollback.
    // Adversarial review (2026-08-09, model: opus): `object.subscription`
    // moved to `object.parent.subscription_details.subscription` on newer
    // ("Basil"-era) Stripe API versions -- this codebase already hit the
    // same shape of breakage twice on OTHER endpoints (see
    // updateSubscriptionCancelAtPeriodEnd()/getLatestInvoiceForSubscription()'s
    // own comments in stripe.ts for current_period_end/payment_intent both
    // having moved). No `Stripe-Version` header is pinned anywhere in this
    // codebase, so the account's default version applies here too -- try
    // the new location first, fall back to the old one, so this keeps
    // working regardless of which version is actually live.
    const parentSubscriptionDetails = (object.parent as Record<string, unknown> | undefined)?.subscription_details as
      | Record<string, unknown>
      | undefined;
    const subscriptionId =
      typeof parentSubscriptionDetails?.subscription === "string"
        ? parentSubscriptionDetails.subscription
        : typeof object.subscription === "string"
          ? object.subscription
          : null;
    const invoiceId = typeof object.id === "string" ? object.id : null;
    if (subscriptionId && invoiceId) {
      const isNew = await store.recordWebhookEventIfNew(env.DB, event.id, event.type, null);
      if (isNew) {
        try {
          const firm = await store.findFirmByStripeSubscriptionId(env.DB, subscriptionId);
          if (firm && !firm.demo_locked) {
            // Monthly billing (2026-10-07): a MONTHLY firm gets an invoice every
            // month, so rotating on every invoice would kill its shared link
            // within ~30 days. Reuse the current code while it still has uses
            // left; rotate (fresh 10-use cap) only once exhausted. Annual
            // firms rotate on every invoice exactly as before.
            const reuseCode = firm.billing_interval === "monthly" && !!firm.referral_code && firm.referral_code_uses < 10;
            const code = reuseCode ? (firm.referral_code as string) : await store.mintReferralCode(env.DB, firm.id);
            const link = `${staticSiteAbsoluteBaseUrl(env)}/for-firms/?ref=${encodeURIComponent(code)}`;
            // AuditLab REF-1 (2026-08-09, fixed 2026-08-13): same gate-
            // asymmetry fix as the checkout-time mint above -- see that
            // call site's own comment.
            if (env.STRIPE_SECRET_KEY && env.STRIPE_COUPON_REFERRAL) {
              await setInvoiceReferralCustomField(env.STRIPE_SECRET_KEY, invoiceId, link);
            }
          }
        } catch (err) {
          console.log(`[referral-code] invoice.created mint/print failed for invoice ${invoiceId}: ${String(err)}`);
        }
        await store.markWebhookEventProcessed(env.DB, event.id);
      }
    }
    return jsonResponse(200, { received: true });
  }

  if (event.type === "invoice.payment_failed") {
    // Best-effort record only -- Stripe's own retry/dunning cycle handles
    // the grace period, so this does not revoke access mid-retry. When
    // retries exhaust, what changes access depends on the account's
    // failed-payment setting: "cancel" fires customer.subscription.deleted
    // (handled above); "mark unpaid" moves the subscription to `unpaid`,
    // which customer.subscription.updated revokes (REVOKED_STATUSES in
    // subscription_sync.ts, SEC-83); "leave past_due" changes nothing
    // (SEC-85).
    const isNew = await store.recordWebhookEventIfNew(env.DB, event.id, event.type, null);
    if (isNew) {
      await store.markWebhookEventProcessed(env.DB, event.id);
    }
    return jsonResponse(200, { received: true });
  }

  // Unrecognised event types are acknowledged, not errored -- the webhook
  // endpoint is registered for a fixed set of events, but Stripe's retry
  // behavior treats any non-2xx as "try again forever," so an event this
  // handler doesn't act on must still 200.
  return jsonResponse(200, { received: true });
}

// ---------------------------------------------------------------------------
// FREE-TIER individual sign-in (2026-07-31, migration 0012).
//
// Individuals have had a working free product since day one -- per-state
// signup, escalating 60/30/14/7/3/1-day reminders, 55 jurisdictions,
// bring-your-own dates, and (because dedupe is on `(email, state)`) as many
// licences as they like. What they have never had is a way to SEE any of
// it. Everything below adds only that: sign in, look at your own deadlines,
// sign out. It grants no new capability over the data.
//
// Deliberately magic-link only, with NO password and NO SSO. The firm tier
// has those because a paid work tool with a roster of other people's data
// warrants them; an individual signing in occasionally to read a list does
// not, and every credential we don't store is one we can't leak.
// ---------------------------------------------------------------------------

/**
 * Issues a sign-in token and best-effort emails it. Mirrors
 * issueAndSendFirmLoginLink() exactly, including its "no SENDGRID_API_KEY =>
 * token created, nothing sent, don't crash" convention: the caller's
 * response must never depend on whether delivery worked.
 *
 * AuditLab DROP-2 (MEDIUM, 2026-08-21): a failed send here used to be
 * invisible to BOTH sides -- swallowed exception, discarded boolean, no log,
 * no silent_drop_log row -- on the one path where the customer's ONLY way in
 * is a link that silently never arrives. Logged now, same as
 * issueAndSendFirmLoginLink(). Deliberately NOT silent_drop_log: that table
 * is a per-subscriber-license CURRENT-STATE registry (subscriber_id PRIMARY
 * KEY, state_slug NOT NULL, resolved_at cleared once a later run succeeds)
 * for "this specific license's deadline can't be computed" -- a one-off
 * login-link send has no license or state to key on, and one email address
 * can span several subscriber rows across states/firms, so forcing it into
 * that schema would either pick an arbitrary row or misuse the column.
 *
 * AuditLab DROP-5 (LOW, 2026-08-21): DROP-2's own log lines used to
 * interpolate the raw email address -- the only two production log lines in
 * this Worker that ever emitted a plaintext subscriber address, and an
 * inconsistency with this same commit's firm-side sibling, which logs the
 * opaque firmId instead. Logs the token row's own id now: not a secret (it
 * is not the bearer token itself, does not authenticate anything), but
 * still lets an operator resolve it back to the email with the one DB
 * lookup the firm side's firmId already costs them.
 */
async function issueAndSendSubscriberLoginLink(env: Env, email: string): Promise<void> {
  // Suppression is checked HERE, not at the caller, so no future caller can
  // route around it (2026-07-31, security review: every other send path in
  // this Worker honours suppression -- see scheduler.ts -- and this one
  // originally did not, which meant a person who had unsubscribed from
  // everything could still be mailed indefinitely at a stranger's request).
  if (await store.isPermanentlySuppressed(env.DB, email)) return;
  const { rawToken, id: tokenId } = await store.createSubscriberLoginToken(env.DB, email);
  if (!env.RESEND_API_KEY) return;
  try {
    const underCap = await checkAndCountActionSend(env.DB, actionDailySendCap(env), {
      // SEC-109: subscriber sign-in link (class subscriber) -- may spend the reserved top third of the cap.
      authCritical: "subscriber",
    });
    if (!underCap) return;
    const loginUrl = `${actionBaseUrl(env)}/subscriber/login/verify?token=${encodeURIComponent(rawToken)}`;
    const built = buildSubscriberLoginEmail(loginUrl);
    const ok = await sendEmail(env.RESEND_API_KEY, email, built, env.EMAIL_ALLOWLIST, env.EMAIL_PREVIEW_LOG_BODY);
    if (!ok) console.log(`[subscriber-login-link] send returned false for token ${tokenId}`);
  } catch (err) {
    // Swallow -- same best-effort posture as every other send in this file.
    // Logged rather than truly silent, same DROP-2 fix.
    console.log(`[subscriber-login-link] error for token ${tokenId}: ${String(err)}`);
  }
}

/**
 * POST /subscriber/login -- request a sign-in link. Same hardening pipeline
 * as every other public form here (rate limit -> body cap -> honeypot ->
 * control chars -> email format -> Turnstile).
 *
 * ANTI-ENUMERATION: a link is sent only if that email actually has at least
 * one live subscription, but the RESPONSE is identical either way. Without
 * that, this endpoint would be a clean oracle for "is this person tracking
 * a CPA licence with you" -- and unlike the firm signup path (where an
 * unknown email legitimately creates an account), there is nothing to create
 * here, so the branch would be perfectly observable.
 *
 * It is also why we don't email non-subscribers "you have no account": that
 * turns any address into a target for someone else's sign-in attempts, i.e.
 * a free mail-bombing primitive pointed at strangers.
 *
 * The dead-end this creates (a person with no subscriptions clicks Sign In,
 * gets "check your email", and no email arrives) is handled in the RESPONSE
 * COPY, which always also offers the signup path -- the same fix applied to
 * /firm-login/ after Devin walked into its version of this trap. Fixing it
 * by branching the copy would just reintroduce the oracle.
 */
async function handleSubscriberLoginRequest(
  request: Request,
  env: Env,
  ip: string,
  ctx: ExecutionContext
): Promise<Response> {
  const allowed = await checkRateLimit(env.DB, ip, "subscriber_login", RATE_LIMIT_FIRM_LOGIN);
  if (!allowed) {
    return errorPage(429, "Too many requests from this address. Please try again later.");
  }

  let raw: string;
  try {
    raw = await request.text();
  } catch {
    return errorPage(400, "Something went wrong processing that request.");
  }
  if (raw.length === 0 || raw.length > MAX_BODY_BYTES) {
    return errorPage(400, "Request too large or empty.");
  }

  let form: Record<string, string>;
  try {
    form = Object.fromEntries(new URLSearchParams(raw).entries());
  } catch {
    return errorPage(400, "Something went wrong processing that request.");
  }

  const honeypotValue = form[HONEYPOT_FIELD_NAME];
  if (honeypotValue !== undefined && honeypotValue !== "") {
    return htmlResponse(200, subscriberLoginSentPage(env));
  }

  for (const value of Object.values(form)) {
    if (hasControlChars(value)) {
      return errorPage(400, "Invalid characters in submission.");
    }
  }

  const email = (form.email ?? "").trim();
  if (!isValidEmail(email)) {
    // AuditLab RL-17 (LOW, 2026-12-08): same as RL-16 in handleSubscribe --
    // a typo is a correction, not volume, so refund the slot.
    await releaseRateLimitHit(env.DB, ip, "subscriber_login");
    return errorPage(400, "That doesn't look like a valid email address.");
  }

  const turnstile = await checkTurnstile(form["cf-turnstile-response"], env.TURNSTILE_SECRET_KEY, true);
  if (turnstile === "unavailable") {
    // AuditLab RL-15: our dependency failed, not the caller; refund the slot.
    await releaseRateLimitHit(env.DB, ip, "subscriber_login");
    return errorPage(503, TURNSTILE_UNAVAILABLE_MESSAGE);
  }
  if (turnstile !== "ok") {
    return errorPage(400, TURNSTILE_REJECTED_MESSAGE);
  }

  // PER-RECIPIENT throttle, on top of the per-IP one above (2026-07-31,
  // security review). Per-IP alone does nothing against a distributed
  // attack aimed at one person -- the review demonstrated 12 sends to one
  // victim from 12 IPs. This is the same second bucket
  // handleFirmPasswordLogin() already keys on the account rather than the
  // caller, for the same reason.
  //
  // It also protects the reminders themselves: the daily send cap is GLOBAL
  // and shared with them, so an unthrottled mail-bomb here would exhaust the
  // day's budget and silently stop that day's real renewal reminders.
  // Only send if there's actually something to sign in to. Note this reads
  // through the SAME scoping function the dashboard uses, so "we sent a
  // link" and "you'll see rows" can never disagree.
  //
  // CONFIRMED rows only. A `pending_confirmation` row proves nothing -- it
  // is created by anyone who types an address into the public signup form,
  // so honouring it would turn this route into a mail primitive pointed at
  // any stranger (plant a pending row, then request sign-in links forever).
  // Someone whose rows are all still pending has nothing to look at anyway;
  // their next step is the confirmation email they were already sent.
  const existing = await store.listSubscriberLicenses(env.DB, store.normalizeEmail(email));
  const hasRealAccount = existing.some((r) => r.status !== store.STATUS_PENDING);

  // The per-recipient bucket is consumed ONLY when a send would actually
  // fire (2026-07-31, verification pass). Charging it earlier turned the
  // mail-bomb fix into a silent lockout: an attacker spent the victim's
  // whole hourly allowance from throwaway IPs without a single email being
  // sent, and the victim -- who has no password and no SSO to fall back on
  // -- then got "check your email" and nothing in their inbox, with no way
  // to tell why. Now an attacker aiming at a non-subscriber burns nothing,
  // and aiming at a real subscriber costs them the same sends it caps.
  //
  // Note this check sits AFTER the two reads both branches already perform
  // and gates only the deferred send, so it adds no observable difference
  // between a known and an unknown address.
  //
  // SEC-73: same split as handleFirmLogin() -- a request with no Turnstile
  // token has its own smaller budget, so a script draining it can't stop a
  // request from a browser that solved the challenge.
  const tokenless = !form["cf-turnstile-response"];
  const accountAllowed =
    hasRealAccount &&
    (await checkRateLimit(
      env.DB,
      `account:${store.normalizeEmail(email)}`,
      tokenless ? "subscriber_login_account_tokenless" : "subscriber_login_account",
      tokenless ? RATE_LIMIT_SUBSCRIBER_LOGIN_ACCOUNT_TOKENLESS : RATE_LIMIT_SUBSCRIBER_LOGIN_ACCOUNT
    ));

  if (accountAllowed && hasRealAccount) {
    // ctx.waitUntil, NOT await (2026-07-31, security review): issuing the
    // token writes to D1 and sends an HTTPS request to SendGrid, work the
    // no-such-subscriber branch never does. Awaiting it made the two
    // branches differ by a visible ~100-500ms -- byte-identical bodies over
    // a plainly different response time, which is exactly the timing oracle
    // this repo already had to fix once on the firm password login. Off the
    // response path, both branches return immediately.
    ctx.waitUntil(issueAndSendSubscriberLoginLink(env, email));
  }

  return htmlResponse(200, subscriberLoginSentPage(env));
}

/**
 * POST /subscriber/login/verify -- consumes the token, creates the session,
 * sets the cookie. Routed through ACTION_PAGES like every other emailed
 * link in this Worker, which is what makes it safe against corporate mail
 * scanners that prefetch URLs: the GET only renders a button, and nothing
 * is consumed until that button POSTs.
 */
async function handleSubscriberLoginVerify(env: Env, token: string | null): Promise<Response> {
  if (!token) return errorPage(400, "Missing sign-in link.");
  const result = await store.verifyAndConsumeSubscriberLoginToken(env.DB, token);
  if (!result) {
    return errorPage(
      400,
      "That sign-in link is invalid, expired, or already used. Please request a new one and try again.",
      { href: `${env.STATIC_SITE_BASE_URL || ""}/signin/`, text: "Go to sign-in" }
    );
  }
  // Roadmap #12: the token PROVED control of the new inbox by arriving
  // there at all -- applying the change here, same "intent lives on the
  // token, never on what the redeeming request supplies" rule migration
  // 0022/handleFirmLoginVerify() already established. Re-checks the
  // conflict at REDEMPTION time too (not just request time), since another
  // party could have claimed the address in the interim -- if so, the
  // click still signs the person in (they proved a real inbox), just
  // without the swap applying, same "conflict, not a hard failure" posture
  // handleFirmLoginVerify() uses for updateFirmAdminEmail()'s own race.
  let signInEmail = result.emailNormalized;
  let emailChangeOutcome: "applied" | "conflict" | null = null;
  if (result.purpose === "email_change" && result.pendingNewEmail) {
    // SUBSESS-3: the conflict check lives inside setSubscriberEmail()'s
    // UPDATE, so 0 rows changed IS the conflict branch -- no read-then-write
    // window for a second redemption to land in.
    const changed = await store.setSubscriberEmail(env.DB, result.emailNormalized, result.pendingNewEmail);
    if (changed === 0) {
      emailChangeOutcome = "conflict";
    } else {
      signInEmail = store.normalizeEmail(result.pendingNewEmail);
      emailChangeOutcome = "applied";
      // Any OTHER unused login/email-change link sits in the OLD address's
      // inbox -- burn it now, same reasoning as
      // invalidateOutstandingLoginTokensForMember()'s own comment on the
      // firm side.
      await store.invalidateOutstandingSubscriberEmailChangeTokens(env.DB, result.emailNormalized);
      // SUBSESS-1: the revocation below is keyed on the NEW address, so it
      // can't reach sessions still keyed on the old one. Those now point at
      // an address with no rows, and at whoever re-claims it next. Only on
      // this branch: on "conflict" signInEmail stays the old address and the
      // call below already covers it.
      await store.deleteAllSubscriberSessionsForEmail(env.DB, result.emailNormalized);
    }
  }
  const { rawSessionToken, sessionId } = await store.createSubscriberSession(env.DB, signInEmail);
  // Signing in revokes every other session for this email -- see
  // deleteOtherSubscriberSessions()'s own docstring. This tier has no
  // account screen, so "request a fresh link" IS the sign-out-everywhere
  // control, and it only works if it actually revokes.
  await store.deleteOtherSubscriberSessions(env.DB, signInEmail, sessionId);
  // SUBSESS-2: revoking sessions alone doesn't stop a transfer an attacker
  // already started from a stolen session -- the confirm link sits in THEIR
  // inbox and redeems with no session at all. So a plain sign-in also burns
  // any pending email change for this address, which is what the notice
  // email now tells the real owner to do. Only on a plain sign-in: "applied"
  // already burned the old address's tokens above, and a "conflict"
  // redemption isn't the owner's recovery. A legitimate user who signs in
  // again before confirming has to re-request the change (fail-safe).
  if (emailChangeOutcome === null) {
    await store.invalidateOutstandingSubscriberEmailChangeTokens(env.DB, signInEmail);
  }
  const destinationQuery =
    emailChangeOutcome === "applied" ? "?email_changed=1" : emailChangeOutcome === "conflict" ? "?email_change_failed=conflict" : "";
  return new Response(null, {
    status: 302,
    headers: {
      Location: `${env.STATIC_SITE_BASE_URL || ""}/my/${destinationQuery}`,
      "Set-Cookie": subscriberSessionSetCookieHeader(rawSessionToken, env),
    },
  });
}

/**
 * POST /subscriber/change-email -- roadmap #12. Same shape as
 * handleFirmChangeEmailRequest(): verify-new-address-before-applying, notice
 * to the old address, and a step-up. This tier has no password to re-prove,
 * so its step-up is the passwordless arm of the firm gate (SEC-48): the
 * session must come from a sign-in within RECENT_AUTH_WINDOW_MINUTES. The
 * magic-link sign-in this tier already has is what clears it (SEC-67).
 *
 * Applies to EVERY subscribers row sharing the caller's current email,
 * firm-tracked rows included -- moving where reminders land doesn't
 * remove anyone from a firm's coverage, it only changes the address (see
 * migration 0046's own docstring for the full reasoning).
 */
async function handleSubscriberChangeEmailRequest(request: Request, env: Env): Promise<Response> {
  const session = await requireSubscriberSession(request, env);
  if (session instanceof Response) return session;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  // Before the limiter: a refusal sends no mail, and the bucket is keyed on an
  // email that signing back in doesn't change, so counting refusals would answer
  // the 403's own remedy with a 429 for up to an hour.
  if (!session.recentlyAuthenticated) {
    return passwordlessReauthRequired();
  }

  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("application/json")) {
    return jsonResponse(400, { error: "Expected a JSON request body." });
  }
  let raw: string;
  try {
    raw = await request.text();
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }
  if (raw.length === 0 || raw.length > MAX_BODY_BYTES) {
    return jsonResponse(400, { error: "Request too large or empty." });
  }
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }
  const newEmailRaw = typeof body.new_email === "string" ? body.new_email.trim() : "";
  if (!isValidEmail(newEmailRaw)) {
    return jsonResponse(400, { error: "That doesn't look like a valid email address." });
  }
  if (store.normalizeEmail(newEmailRaw) === session.emailNormalized) {
    return jsonResponse(400, { error: "That's already your email address." });
  }
  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  const allowed = await checkRateLimit(env.DB, session.emailNormalized, "subscriber_change_email", RATE_LIMIT_SUBSCRIBER_CHANGE_EMAIL);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many attempts. Please try again later." });
  }
  // SEC-74: stays below the slot. This reads a global table, so above the slot
  // it is a free oracle for anyone holding a subscriber session.
  if (await store.isEmailBlocklisted(env.DB, newEmailRaw)) {
    return jsonResponse(400, { error: "We're not able to use that address right now." });
  }

  // ENUM-1 fix (AuditLab, 2026-09-19, orchestrator-ruled): this used to
  // return a distinguishable "already in use" 400, an account-existence
  // oracle for ANY address the caller names -- the same shape
  // handleSubscribe()/handleFirmSignup() deliberately avoid pre-auth, and
  // this codebase already wrote down why that matters (see their own
  // comments). Fixed the same way those do: identical generic success,
  // no token created, no email sent to newEmailRaw at all in this branch.
  // Deliberately NOT "create the token and send the confirm email anyway"
  // (the pattern this comment used to justify, and the literal shape of
  // handleFirmSignup()'s "send a login link to the existing owner"): the
  // redemption handler below signs whoever CLICKS the confirm link into
  // THIS caller's own session (result.emailNormalized, the token's
  // identity, not the clicker's) -- safe when the caller genuinely
  // controls newEmailRaw (the intended, common case), but if newEmailRaw
  // is really a stranger's live address, sending them an unsolicited
  // "confirm your email change" link and having them click it would sign
  // an uninvolved third party into THIS caller's account. Silently
  // no-op'ing here means that link is never generated for an address the
  // caller doesn't already control, closing the oracle without opening
  // that cross-account exposure. (The race where newEmailRaw becomes
  // claimed AFTER this check passes, before redemption, is closed by
  // SUBSESS-3: setSubscriberEmail() refuses in-statement at redemption.)
  if (await store.hasAnySubscriberRowForEmail(env.DB, newEmailRaw)) {
    return jsonResponse(200, { ok: true });
  }

  await store.invalidateOutstandingSubscriberEmailChangeTokens(env.DB, session.emailNormalized);
  const { rawToken } = await store.createSubscriberLoginToken(env.DB, session.emailNormalized, "email_change", newEmailRaw);

  if (env.RESEND_API_KEY) {
    try {
      // Notice to the OLD address first -- same ordering fix (and same
      // reasoning) as handleFirmChangeEmailRequest()'s own comment: a
      // starved daily-send budget should drop the (harmless, reversible)
      // confirm email, never the time-sensitive warning.
      const noticeUnderCap = await checkAndCountActionSend(env.DB, actionDailySendCap(env), { authCritical: "subscriber" });
      let noticeSent = false;
      if (noticeUnderCap) {
        const noticeEmail = buildSubscriberEmailChangeRequestedNoticeEmail(newEmailRaw, new Date().toISOString());
        noticeSent = await sendEmail(env.RESEND_API_KEY, session.emailNormalized, noticeEmail, env.EMAIL_ALLOWLIST, env.EMAIL_PREVIEW_LOG_BODY);
      }
      // AuditLab SEC-3 (MEDIUM, 2026-08-09): the ordering above only
      // protected against budget starvation (checkAndCountActionSend's own
      // cap) -- a plain SEND FAILURE (SendGrid returns non-2xx for a
      // suppressed/bounced address, a network error) was indistinguishable
      // from success because the return value was discarded, so the confirm
      // still went out with the victim's warning silently dropped. That's
      // exactly the stolen-session threat this ordering exists to prevent:
      // an attacker changing the address the notice would go to gate the
      // confirm on the notice ACTUALLY having been delivered, not just
      // attempted. Fail-safe: the token is unusable without this confirm
      // link, so skipping it just means the user retries.
      if (noticeSent) {
        const confirmUnderCap = await checkAndCountActionSend(env.DB, actionDailySendCap(env), { authCritical: "subscriber" });
        if (confirmUnderCap) {
          const confirmUrl = `${actionBaseUrl(env)}/subscriber/login/verify?token=${encodeURIComponent(rawToken)}`;
          const confirmEmail = buildSubscriberEmailChangeConfirmEmail(confirmUrl);
          await sendEmail(env.RESEND_API_KEY, newEmailRaw, confirmEmail, env.EMAIL_ALLOWLIST, env.EMAIL_PREVIEW_LOG_BODY);
        }
      }
    } catch {
      // Swallow -- same best-effort posture as every other send in this
      // file. The token already exists in the DB either way.
    }
  }

  return jsonResponse(200, { ok: true });
}

/**
 * POST /subscriber/profile -- roadmap #12. Body: { first_name: string |
 * null }. Sets ONLY first_name -- the subscriber-supplied, cosmetic-only
 * field (migration 0001's own comment) -- never staff_label (the FIRM's
 * own organizational tag for a tracked row) and never anything
 * compliance-relevant (state, license type, deadline), which stay
 * firm-admin-only by construction: this handler has no path to them at
 * all, not just a check that happens to refuse them.
 */
async function handleSubscriberProfileUpdate(request: Request, env: Env): Promise<Response> {
  const session = await requireSubscriberSession(request, env);
  if (session instanceof Response) return session;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  let body: Record<string, unknown>;
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) return jsonResponse(400, { error: "Request too large." });
    body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }

  const firstNameRaw = typeof body.first_name === "string" ? body.first_name : "";
  if (hasControlChars(firstNameRaw)) {
    return jsonResponse(400, { error: "Invalid characters in submission." });
  }
  // Same 60-char cap and empty-means-unset posture as handleSubscribe()'s
  // own first_name field (index.ts's public signup form) -- one cap for
  // the same column, set at signup or edited later.
  const trimmed = firstNameRaw.trim().slice(0, 60);
  const firstName = trimmed.length > 0 ? trimmed : null;

  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  const allowed = await checkRateLimit(env.DB, session.emailNormalized, "subscriber_profile_update", RATE_LIMIT_SUBSCRIBER_PROFILE_UPDATE);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many changes today. Please try again in 24 hours." });
  }

  await store.setSubscriberFirstName(env.DB, session.emailNormalized, firstName);
  return jsonResponse(200, { first_name: firstName });
}

/**
 * PATCH /subscriber/reminder-cadence -- roadmap #12. Body: { thresholds:
 * number[] | null }. The subscriber's OWN override of which of the 6
 * fixed escalation points (60/30/14/7/3/1 days) they personally receive
 * -- null means "use the firm's setting" (or the full default for a
 * free-tier row). Same validation (parseReminderThresholds) as
 * handleReminderCadenceSet()'s firm-level version; applies across every
 * row sharing this email, same reach as the profile/email setters above.
 */
async function handleSubscriberReminderCadenceSet(request: Request, env: Env): Promise<Response> {
  const session = await requireSubscriberSession(request, env);
  if (session instanceof Response) return session;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  let body: Record<string, unknown>;
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) return jsonResponse(400, { error: "Request too large." });
    body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }

  const parsed = body.thresholds === null ? null : parseReminderThresholds(body.thresholds);
  if (body.thresholds !== null && !parsed) {
    return jsonResponse(400, { error: "Please choose at least one valid reminder timing." });
  }

  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  const allowed = await checkRateLimit(env.DB, session.emailNormalized, "subscriber_reminder_cadence", RATE_LIMIT_SUBSCRIBER_REMINDER_CADENCE);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many changes today. Please try again in 24 hours." });
  }

  if (parsed === null) {
    await store.setSubscriberReminderThresholds(env.DB, session.emailNormalized, null);
    return jsonResponse(200, { reminder_thresholds: null });
  }

  await store.setSubscriberReminderThresholds(env.DB, session.emailNormalized, JSON.stringify(parsed));
  return jsonResponse(200, { reminder_thresholds: parsed });
}

/**
 * PATCH /subscriber/notification-mode -- roadmap #24. Body: { mode:
 * "immediate" | "digest" }. The subscriber's OWN delivery-cadence
 * preference -- "immediate" (today's only prior behavior, sent per-
 * threshold as each becomes due) or "digest" (bundled into one weekly
 * email by scheduler.ts's runDigestPass()). Same session/rate-limit/CSRF
 * pipeline and cross-row-write reach as handleSubscriberReminderCadenceSet()
 * above -- this is a per-PERSON preference, not a per-deadline one.
 */
async function handleSubscriberNotificationModeSet(request: Request, env: Env): Promise<Response> {
  const session = await requireSubscriberSession(request, env);
  if (session instanceof Response) return session;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  let body: Record<string, unknown>;
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) return jsonResponse(400, { error: "Request too large." });
    body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }

  if (body.mode !== store.NOTIFICATION_MODE_IMMEDIATE && body.mode !== store.NOTIFICATION_MODE_DIGEST) {
    return jsonResponse(400, { error: "Please choose a valid notification mode." });
  }

  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  const allowed = await checkRateLimit(env.DB, session.emailNormalized, "subscriber_notification_mode", RATE_LIMIT_SUBSCRIBER_NOTIFICATION_MODE);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many changes today. Please try again in 24 hours." });
  }

  await store.setSubscriberNotificationMode(env.DB, session.emailNormalized, body.mode);
  return jsonResponse(200, { notification_mode: body.mode });
}

/** PATCH /subscriber/ptin -- 2026-09-01, federal PTIN reminder opt-in. Body:
 * {enabled: boolean}. Same shape as handleSubscriberNotificationModeSet
 * just above -- a single cross-row-write-by-email preference, no
 * subscriber_id needed since PTIN is a per-PERSON fact, not a per-license
 * one. 404 (via the store call's own changes-count) if this email has no
 * subscriber rows at all to write to -- same "nothing to act on" posture
 * every other cross-row setter here uses. */
async function handleSubscriberPtinSet(request: Request, env: Env): Promise<Response> {
  const session = await requireSubscriberSession(request, env);
  if (session instanceof Response) return session;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  let body: Record<string, unknown>;
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) return jsonResponse(400, { error: "Request too large." });
    body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }

  if (typeof body.enabled !== "boolean") {
    return jsonResponse(400, { error: "Please provide a valid enabled value." });
  }

  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  const allowed = await checkRateLimit(env.DB, session.emailNormalized, "subscriber_ptin_set", RATE_LIMIT_SUBSCRIBER_PTIN_SET);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many changes today. Please try again in 24 hours." });
  }

  const changed = await store.setSubscriberPtinTracking(env.DB, session.emailNormalized, body.enabled);
  if (changed === 0) {
    return jsonResponse(404, { error: "Not found." });
  }
  return jsonResponse(200, { ptin_tracking_enabled: body.enabled, ptin_next_deadline: nextAnnualMonthEnd(new Date(), 12).toISOString().slice(0, 10) });
}

// ---------------------------------------------------------------------------
// SMS reminders (2026-08-09, roadmap #22). Double opt-in, same rigor
// email's own confirm_token flow already has -- see migration 0054's own
// docstring for the TCPA reasoning. Scoped to US numbers (+1...) --
// A2P 10DLC registration and this whole product are US-specific.
// ---------------------------------------------------------------------------

const US_E164_PATTERN = /^\+1\d{10}$/;

/**
 * POST /subscriber/phone/start-verification -- body: { phone_number }.
 * Session-gated (same requireSubscriberSession as every other /my/
 * action). Sends a real SMS at real cost, so rate-limited far tighter
 * than the settings routes above (RATE_LIMIT_SUBSCRIBER_PHONE_VERIFICATION_START).
 * Degrades to a clear "not available yet" error when Twilio isn't
 * configured, rather than a silent no-op or a generic 500.
 */
async function handleSubscriberPhoneStartVerification(request: Request, env: Env): Promise<Response> {
  const session = await requireSubscriberSession(request, env);
  if (session instanceof Response) return session;

  if (!env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN || !env.TWILIO_FROM_NUMBER) {
    return jsonResponse(503, { error: "Text reminders aren't available yet. Please check back soon." });
  }

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  let body: Record<string, unknown>;
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) return jsonResponse(400, { error: "Request too large." });
    body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }

  const phoneNumberRaw = typeof body.phone_number === "string" ? body.phone_number.trim() : "";
  if (!US_E164_PATTERN.test(phoneNumberRaw)) {
    return jsonResponse(400, { error: "Please enter a valid US phone number." });
  }

  // AuditLab SMS-3 (MEDIUM, 2026-08-09): consent was previously a
  // client-only gesture (an unchecked checkbox refused client-side, but
  // never transmitted) -- TCPA requires PRIOR EXPRESS consent with the
  // burden of proof on the sender, and "our JavaScript required a
  // checkbox" is materially weaker than a stored record. Validation
  // authority stays server-side, same rule this codebase already applies
  // elsewhere (ROLE-3's own fix, hours earlier). consent_version is
  // recorded verbatim, whatever the client sends -- the record is the
  // deliverable, not an exact match against a server-known-current value.
  const consentGiven = body.consent === true;
  const consentVersion = typeof body.consent_version === "string" ? body.consent_version.trim() : "";
  if (!consentGiven || !consentVersion) {
    return jsonResponse(400, { error: "Please check the box to confirm you want text reminders." });
  }

  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  const allowed = await checkRateLimit(
    env.DB,
    session.emailNormalized,
    "subscriber_phone_start_verification",
    RATE_LIMIT_SUBSCRIBER_PHONE_VERIFICATION_START
  );
  if (!allowed) {
    return jsonResponse(429, { error: "Too many attempts today. Please try again in 24 hours." });
  }

  // AuditLab SMS-1 (MEDIUM, 2026-08-09): a subscriber whose ONLY licensed
  // state(s) are Guam/CNMI could complete this entire flow -- including a
  // real, working verification text -- and then never receive another
  // message, because runSmsAlertPass()'s quiet-hours check correctly
  // never fires for their timezone against the fixed cron time. Refused
  // upfront, honestly, rather than silently accepting an opt-in that can
  // never be honored. Someone with at least one OTHER licensed state is
  // unaffected -- their SMS still sends for that state's own deadlines.
  const licenses = await store.listSubscriberLicenses(env.DB, session.emailNormalized);
  if (licenses.length > 0 && licenses.every((r) => SMS_UNAVAILABLE_STATE_SLUGS.has(r.state_slug))) {
    return jsonResponse(400, {
      error: "Text reminders aren't available yet for your timezone (Guam/Northern Mariana Islands). You'll still get email reminders.",
    });
  }

  const code = generateVerificationCode();
  await store.createPhoneVerification(env.DB, session.emailNormalized, phoneNumberRaw, await store.hashToken(code), consentVersion, clientIp(request));

  const sent = await sendSms(
    env.TWILIO_ACCOUNT_SID,
    env.TWILIO_AUTH_TOKEN,
    env.TWILIO_FROM_NUMBER,
    phoneNumberRaw,
    `Your Deadline-Radar verification code is ${code}. It expires in ${store.formatTokenTtl(store.PHONE_VERIFICATION_TTL_MINUTES)}.`
  );
  if (!sent) {
    return jsonResponse(502, { error: "Couldn't send the verification text. Please check the number and try again." });
  }

  return jsonResponse(200, { sent: true });
}

/**
 * POST /subscriber/phone/confirm-verification -- body: { code }. On
 * success, marks the number opted in (store.setSubscriberSmsOptedIn()).
 * A wrong/expired/already-used code is indistinguishable to the caller,
 * same no-oracle posture as consumePhoneVerification() itself.
 */
async function handleSubscriberPhoneConfirmVerification(request: Request, env: Env): Promise<Response> {
  const session = await requireSubscriberSession(request, env);
  if (session instanceof Response) return session;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  let body: Record<string, unknown>;
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) return jsonResponse(400, { error: "Request too large." });
    body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }

  const codeRaw = typeof body.code === "string" ? body.code.trim() : "";
  if (!codeRaw) {
    return jsonResponse(400, { error: "Please enter the code we texted you." });
  }

  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  const allowed = await checkRateLimit(
    env.DB,
    session.emailNormalized,
    "subscriber_phone_confirm_verification",
    RATE_LIMIT_SUBSCRIBER_PHONE_VERIFICATION_CONFIRM
  );
  if (!allowed) {
    return jsonResponse(429, { error: "Too many attempts. Please try again later." });
  }

  const consumed = await store.consumePhoneVerification(env.DB, session.emailNormalized, codeRaw);
  if (!consumed) {
    return jsonResponse(400, { error: "That code is incorrect or has expired. Please request a new one." });
  }

  // AuditLab SMS-3: the consent record captured at start-verification time
  // rides through here unchanged -- never re-derived, never defaulted.
  await store.setSubscriberSmsOptedIn(env.DB, session.emailNormalized, consumed.phoneNumber, consumed.consentVersion, consumed.consentIp);
  return jsonResponse(200, { sms_opted_in: true, phone_last4: consumed.phoneNumber.slice(-4) });
}

/** POST /subscriber/phone/opt-out -- self-service STOP-equivalent, same
 * posture as the existing reminder-cadence self-service actions. Keeps
 * phone_number/sms_opted_in_at (store.clearSubscriberSmsOptIn()'s own
 * docstring). */
async function handleSubscriberPhoneOptOut(request: Request, env: Env): Promise<Response> {
  const session = await requireSubscriberSession(request, env);
  if (session instanceof Response) return session;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  const allowed = await checkRateLimit(env.DB, session.emailNormalized, "subscriber_phone_opt_out", RATE_LIMIT_SUBSCRIBER_PHONE_OPT_OUT);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many attempts today. Please try again in 24 hours." });
  }

  await store.clearSubscriberSmsOptIn(env.DB, session.emailNormalized);
  return jsonResponse(200, { sms_opted_in: false });
}

/**
 * POST /sms/inbound -- Twilio's inbound-message webhook (STOP/START/HELP
 * keyword handling). PUBLIC route (Twilio calls it, no subscriber
 * session) -- authenticated instead via Twilio's own X-Twilio-Signature
 * scheme (sms.ts's isValidTwilioSignature()), so an unauthenticated
 * caller can't forge an opt-out/opt-in on someone else's number. Twilio
 * POSTs form-urlencoded, not JSON. Always returns empty TwiML (200) --
 * Twilio expects a valid (if empty) response regardless of outcome, and
 * this endpoint's job is bookkeeping, not a reply message (Twilio's own
 * Advanced Opt-Out already sends the carrier-required confirmation).
 */
async function handleSmsInbound(request: Request, env: Env): Promise<Response> {
  const emptyTwiml = () =>
    new Response(`<?xml version="1.0" encoding="UTF-8"?><Response></Response>`, {
      status: 200,
      headers: { "Content-Type": "text/xml" },
    });

  if (!env.TWILIO_AUTH_TOKEN) return emptyTwiml();

  let raw: string;
  try {
    raw = await request.text();
  } catch {
    return emptyTwiml();
  }
  if (raw.length > MAX_BODY_BYTES) return emptyTwiml();

  const params: Record<string, string> = {};
  for (const [k, v] of new URLSearchParams(raw)) params[k] = v;

  const signature = request.headers.get("X-Twilio-Signature");
  const fullUrl = new URL(request.url).toString();
  const valid = await isValidTwilioSignature(env.TWILIO_AUTH_TOKEN, signature, fullUrl, params);
  if (!valid) return emptyTwiml();

  const from = params.From;
  const bodyText = (params.Body || "").trim().toUpperCase();
  const STOP_KEYWORDS = new Set(["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT"]);
  if (from && STOP_KEYWORDS.has(bodyText)) {
    await store.clearSubscriberSmsOptInByPhoneNumber(env.DB, from);
  }

  return emptyTwiml();
}

// A single Resend/Svix delivery is one event, not a SendGrid-style batch --
// far smaller than the old 5MB batch allowance, but still generous for a
// JSON payload describing one email.
const MAX_EMAIL_EVENTS_BODY_BYTES = 200_000;

interface ResendEmailEventData {
  to?: unknown; // string | string[] -- Resend's own docs show an array
}

interface ResendEmailEvent {
  type?: unknown; // "email.bounced" | "email.complained" | "email.delivery_delayed" | ...
  data?: ResendEmailEventData;
}

function recipientFromResendEventData(data: ResendEmailEventData | undefined): string {
  const to = data?.to;
  if (typeof to === "string") return to.trim();
  if (Array.isArray(to) && typeof to[0] === "string") return to[0].trim();
  return "";
}

/** Suppression-worthy at the address level -- a genuinely permanent
 * failure. Null (log only, never suppress) for everything else, including
 * `email.delivery_delayed` -- Resend's own docs describe that event as a
 * transient delay (e.g. a temporarily full mailbox, greylisting), the
 * same category SendGrid's soft "blocked" bounce was (AuditLab EMAIL-3,
 * 2026-08-09) -- suppressing on it would silence every future reminder to
 * an address over a problem that resolves on its own. Resend's own
 * `email.bounced` event, unlike SendGrid's overloaded one, is only fired
 * for an actual reported bounce (no separate soft-bounce sub-type to
 * mis-classify), so it maps directly to permanent suppression. */
function suppressionReasonForResendEvent(eventType: string): store.PermanentSuppressionReason | null {
  if (eventType === "email.bounced") return "hard_bounced";
  if (eventType === "email.complained") return "spam_complaint";
  return null;
}

/**
 * POST /email/events -- roadmap #55, now Resend's webhook (replaces the
 * old SendGrid Event Webhook; Orchestrator directive 2026-09-23, Devin:
 * "Replace SendGrid completely"). PUBLIC route (Resend calls it, no
 * session) -- authenticated via verifyResendEventSignature() instead,
 * same "signature is the real access control" posture as
 * handleStripeWebhook()/handleSmsInbound() above. Unlike SendGrid, Resend
 * delivers ONE event per POST, not a batch.
 */
async function handleEmailEventsWebhook(request: Request, env: Env): Promise<Response> {
  if (!env.RESEND_WEBHOOK_SECRET) {
    return jsonResponse(503, { error: "Not configured yet." });
  }

  let rawBody: string;
  try {
    rawBody = await request.text();
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }
  if (rawBody.length > MAX_EMAIL_EVENTS_BODY_BYTES) {
    return jsonResponse(400, { error: "Request too large." });
  }

  const svixId = request.headers.get("svix-id");
  const svixTimestamp = request.headers.get("svix-timestamp");
  const svixSignature = request.headers.get("svix-signature");
  const valid = await verifyResendEventSignature(env.RESEND_WEBHOOK_SECRET, svixId, svixTimestamp, svixSignature, rawBody);
  if (!valid) {
    return jsonResponse(400, { error: "Invalid signature." });
  }
  // svixId is guaranteed present once `valid` is true (verifyResendEventSignature
  // fails closed on a null id) -- re-asserted for TypeScript's narrowing, not a
  // real runtime possibility.
  if (!svixId) {
    return jsonResponse(400, { error: "Invalid signature." });
  }

  let raw: ResendEmailEvent;
  try {
    raw = JSON.parse(rawBody) as ResendEmailEvent;
  } catch {
    return jsonResponse(400, { error: "Malformed payload." });
  }

  // `raw?.` because a body of literal `null` parses fine and must not throw.
  const eventType = typeof raw?.type === "string" ? raw.type : "";
  const email = recipientFromResendEventData(raw?.data);
  if (!email || !eventType) {
    return jsonResponse(200, { ok: true }); // nothing usable, but the signature was valid -- not an error
  }

  // AuditLab DELIV-1: ORDER IS LOAD-BEARING. Suppress first, write the svix-id
  // row second, and answer 500 if either D1 call fails so Resend redelivers.
  // With the row written first, a failed suppression was lost for good (the
  // redelivery short-circuited on the dedup). The row therefore exists only
  // once handling succeeded, so READING it first is safe, and necessary
  // (DELIV-2): replaying after the subscriber re-confirmed would otherwise
  // suppress them again.
  try {
    if (await store.hasDeliverabilityEvent(env.DB, svixId)) {
      return jsonResponse(200, { ok: true });
    }
    const suppressionReason = suppressionReasonForResendEvent(eventType);
    if (suppressionReason) {
      await store.suppressByEmail(env.DB, store.normalizeEmail(email), suppressionReason);
    }
    await store.recordDeliverabilityEvent(env.DB, { sgEventId: svixId, email, eventType, reason: null });
  } catch (err) {
    console.error("email_events_d1_failed", svixId, eventType, err instanceof Error ? err.message : String(err));
    return jsonResponse(500, { error: "Something went wrong processing that request." });
  }

  return jsonResponse(200, { ok: true });
}

/** POST /subscriber/logout -- deletes the session row (no-op if there wasn't
 * one) and clears the cookie. Never reports failure; there is no useful
 * "logout failed" state. */
async function handleSubscriberLogout(request: Request, env: Env, ip: string): Promise<Response> {
  // AuditLab SEC-1 (2026-08-07): same fix/reasoning as handleFirmLogout()'s
  // own comment above (IP-keyed, no verified session at this point).
  // AuditLab LOGOUT-1 (2026-08-17): same fix as handleFirmLogout() above --
  // the rate-limit counter is still recorded, but no longer gates the
  // deletion. See that function's comment for the full reasoning.
  //
  // AuditLab cookie/CSRF posture re-verify (2026-08-21): same consistency
  // fix as handleFirmLogout() above -- see that function's comment.
  if (!originAllowed(request, env)) {
    return errorPage(400, "That request couldn't be completed. Please try again from the Deadline-Radar site.");
  }
  await checkRateLimit(env.DB, ip, "subscriber_logout", RATE_LIMIT_LOGOUT);
  const raw = getCookie(request, SUBSCRIBER_SESSION_COOKIE_NAME);
  if (raw) {
    await store.deleteSubscriberSession(env.DB, raw);
  }
  return new Response(null, {
    status: 302,
    headers: {
      Location: `${env.STATIC_SITE_BASE_URL || ""}/`,
      "Set-Cookie": subscriberSessionClearCookieHeader(env),
    },
  });
}

/**
 * The individual counterpart to requireFirmSession(), with the identical
 * "either a principal you can trust, or a Response you return immediately"
 * shape -- a caller that forgets `instanceof Response` fails type-narrowing
 * on `.emailNormalized`, so skipping the check is a compile error rather
 * than a silent auth bypass.
 *
 * Note what it CANNOT return: a firmId. An individual principal has no firm
 * and no way to acquire one, because this reads a different table than
 * verifySession() does.
 */
export async function requireSubscriberSession(
  request: Request,
  env: Env
): Promise<{ emailNormalized: string; sessionId: string; recentlyAuthenticated: boolean } | Response> {
  // Same content-type fix as requireFirmSession() -- see its own comment.
  const raw = getCookie(request, SUBSCRIBER_SESSION_COOKIE_NAME);
  if (!raw) {
    return jsonResponse(401, { error: "You need to sign in to view this." });
  }
  const result = await store.verifySubscriberSession(env.DB, raw);
  if (!result) {
    return jsonResponse(401, { error: "Your session has expired or is invalid. Please sign in again." });
  }
  return result;
}

/** Opportunistic session check -- unlike requireSubscriberSession()/
 * requireFirmSession() above, NEVER returns a 401: a missing or invalid
 * cookie just means null, since the assistant ticket route (the one
 * caller of this) is public/no-session by design and must keep working
 * for a signed-out visitor. Checks the subscriber cookie first, then the
 * firm-dashboard one (a firm member's email isn't on the session row
 * itself, so a real lookup is needed) -- either resolving is enough to
 * skip asking the visitor to type their email again.
 *
 * The shared demo firm (demo_locked) deliberately resolves to null: its
 * session is public and credential-less (handleDemoLogin), so its member
 * row's email is a placeholder that belongs to nobody -- a visitor
 * exploring the demo who asks for a human is a real anonymous visitor,
 * and must be asked for a real reply-to address like any other. */
async function optionalVisitorEmail(request: Request, env: Env): Promise<string | null> {
  const subRaw = getCookie(request, SUBSCRIBER_SESSION_COOKIE_NAME);
  if (subRaw) {
    const subResult = await store.verifySubscriberSession(env.DB, subRaw);
    if (subResult) return subResult.emailNormalized;
  }
  const firmRaw = getCookie(request, FIRM_SESSION_COOKIE_NAME);
  if (firmRaw) {
    const firmResult = await store.verifySession(env.DB, firmRaw);
    if (firmResult) {
      const firm = await store.getFirmById(env.DB, firmResult.firmId);
      if (firm && !firm.demo_locked) {
        const member = await store.getFirmMemberById(env.DB, firmResult.firmId, firmResult.memberId);
        if (member) return member.email;
      }
    }
  }
  return null;
}

/**
 * GET /subscriber/licenses -- every deadline tracked for the signed-in
 * email.
 *
 * Scoped ONLY by session.emailNormalized. There is deliberately no way to
 * ask for someone else's: no id parameter, no email parameter, nothing
 * client-supplied reaches the query at all.
 *
 * `managed_by_firm` is the important field. A staffer added by their firm
 * genuinely has this licence tracked and already receives its reminder
 * emails, so hiding those rows would show them an incomplete picture of
 * their own deadlines -- but the rows belong to the firm's roster, and
 * letting an individual edit or delete one would silently punch a hole in
 * that firm's coverage. So they're shown, flagged, and read-only. The one
 * control they keep is the unsubscribe link already in every reminder
 * email, which is a legal right rather than ours to withhold.
 */
async function handleSubscriberLicensesList(request: Request, env: Env): Promise<Response> {
  const session = await requireSubscriberSession(request, env);
  if (session instanceof Response) return session;

  const rows = await store.listSubscriberLicenses(env.DB, session.emailNormalized);
  const asOf = new Date();
  const items = rows.map((r) => ({
    // Reuses the firm dashboard's own derivations rather than
    // re-implementing them -- one definition of "next deadline" and one of
    // "status" across both tiers, so the two views can never disagree about
    // the same row.
    id: r.id,
    state_slug: r.state_slug,
    state_name: stateNameForSlug(r.state_slug),
    license_type_id: firmLicenseLicenseTypeId(r),
    status: firmLicenseStatus(r),
    next_deadline: firmLicenseNextDeadline(r, asOf),
    deadline_source: r.deadline_source,
    cycle: r.cycle,
    created_at: r.created_at,
    stopped_at: r.stopped_at,
    stop_reason: r.stop_reason,
    managed_by_firm: r.firm_id !== null,
    // CPE-4: needed so /my/'s own CPE progress bar can apply the same
    // cycle-window carryover the firm dashboard's drCpeProgressForSubscriber()
    // does. Firm-entered, but it's a fact about this subscriber's own hours,
    // not internal firm data -- no reason to withhold it from their own page.
    carryover_hours: r.carryover_hours,
    // SMS-5: SMS-1's opt-in refusal only fires when EVERY licensed state is
    // unavailable -- a mixed-state subscriber opts in successfully and gets
    // silent, undisclosed non-delivery for just this row. Per-row so the
    // connected-state panel can name the specific state(s) affected instead
    // of a blanket (and here wrong) "texts are on" implication.
    sms_unavailable: SMS_UNAVAILABLE_STATE_SLUGS.has(r.state_slug),
    // Intentionally ABSENT: unsubscribe_token, confirm_token,
    // renewed_token, cooldown_key, firm_id, staff_label. The tokens are
    // live bearer credentials and must never reach a page; firm_id and
    // staff_label are the firm's internal data about this person, and the
    // boolean above carries everything the UI actually needs from them.
  }));
  items.sort((a, b) => {
    const ad = a.next_deadline;
    const bd = b.next_deadline;
    if (ad === null && bd === null) return 0;
    if (ad === null) return 1;
    if (bd === null) return -1;
    return ad < bd ? -1 : ad > bd ? 1 : 0;
  });
  // Roadmap #12: first_name/reminder_thresholds are PERSON-level (every
  // row sharing this email carries the same value -- see
  // setSubscriberFirstName()/setSubscriberReminderThresholds()'s own
  // "every row sharing this email" reach), so they're surfaced once here
  // rather than per-license, for the self-service profile form to
  // pre-fill. Read from the first row; every row agrees by construction.
  let reminderThresholds: number[] | null = null;
  if (rows[0]?.reminder_thresholds) {
    try {
      const parsed = JSON.parse(rows[0].reminder_thresholds);
      if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((v) => Number.isFinite(v))) reminderThresholds = parsed;
    } catch {
      // Malformed value somehow reached storage -- same fall-through
      // posture as scheduler.ts's own parse.
    }
  }
  // STALE-87 (AuditLab, 2026-10-26): ST-1's freshness signal, on the tier
  // ST-1 never covered -- POST /subscribe refuses this person's next add
  // once data is stale, so their existing next_deadline dates must not be
  // served silently either. /my/ renders the banner from these two fields.
  const freshness = dataFreshnessInfo(asOf);
  return jsonResponse(200, {
    email: session.emailNormalized,
    first_name: rows[0]?.first_name ?? null,
    data_as_of: freshness.as_of_date,
    data_stale: freshness.stale,
    reminder_thresholds: reminderThresholds,
    // Roadmap #24: same "person-level, read from the first row, every row
    // agrees by construction" posture as reminder_thresholds above.
    notification_mode: rows[0]?.notification_mode ?? store.NOTIFICATION_MODE_IMMEDIATE,
    // Roadmap #22: same person-level posture. phone_number is MASKED --
    // last 4 digits only -- never the full number, same "never serialize
    // the sensitive value" posture as Slack/Teams' own webhook URLs.
    phone_last4: maskPhoneLast4(rows[0]?.phone_number ?? null),
    sms_opted_in: (rows[0]?.sms_opted_in ?? 0) !== 0,
    // Oct-1 readiness sweep (2026-09-02): the /my/ page rendered the
    // phone-number form unconditionally while Twilio has never been
    // configured in prod (roadmap #22 is flagged+held: account-creating +
    // money-touching), so every opt-in attempt ended at the start route's
    // honest 503 -- a dead-end form. Tell the page up front so it can show
    // "not available yet" instead of collecting a number it can't verify.
    // Mirrors exactly the guard handleSubscriberPhoneStartVerification uses.
    sms_available: Boolean(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && env.TWILIO_FROM_NUMBER),
    // 2026-09-01: same person-level, read-from-the-first-row posture as
    // notification_mode/phone_last4 above. Always returned regardless of
    // opt-in state so the /my/ page can show "next PTIN deadline: <date>"
    // right next to the toggle even before someone turns it on.
    ptin_tracking_enabled: (rows[0]?.ptin_tracking_enabled ?? 0) !== 0,
    ptin_next_deadline: nextAnnualMonthEnd(asOf, 12).toISOString().slice(0, 10),
    // SMS-5: names, not just flags -- the connected-state panel's caveat
    // reads directly off this rather than re-deriving state names from
    // per-license sms_unavailable itself.
    sms_unavailable_state_names: items.filter((i) => i.sms_unavailable).map((i) => i.state_name),
    licenses: items,
  });
}

/** "+15551234567" -> "1234". null in, null out -- never guessed. */
function maskPhoneLast4(phoneNumber: string | null): string | null {
  if (!phoneNumber || phoneNumber.length < 4) return null;
  return phoneNumber.slice(-4);
}

// ---------------------------------------------------------------------------
// Staff self-service CPE entry (2026-08-05). The "/my/" page used to be
// read-only by design (see build_my_page()'s own docstring in generate.py) --
// this is the first WRITE capability added to it, deliberately narrow: a
// signed-in subscriber may only ever touch cpe_entries rows scoped to their
// OWN subscriber row(s), proven by email match (store.addCpeEntryForSubscriber()),
// never by anything client-supplied. Free individuals (no firm_id) cannot
// have CPE entries at all -- cpe_entries.firm_id is NOT NULL by schema
// (migration 0009) -- so this only ever does anything for firm-tracked staff.
// ---------------------------------------------------------------------------

/** GET /subscriber/cpe -- every non-deleted CPE entry across every
 * subscriber row this signed-in email owns. Empty for a free individual, not
 * an error -- see this section's own comment for why. */
async function handleSubscriberCpeEntriesList(request: Request, env: Env): Promise<Response> {
  const session = await requireSubscriberSession(request, env);
  if (session instanceof Response) return session;

  const rows = await store.listCpeEntriesForSubscriberEmail(env.DB, session.emailNormalized);
  return jsonResponse(200, { entries: rows.map(toCpeEntryJson) });
}

/**
 * POST /subscriber/cpe -- body: subscriber_id (which of the signed-in
 * email's tracked licenses this is for), entry_date, hours, category,
 * description. Validation is deliberately duplicated from handleCpeEntryCreate()
 * rather than shared: the two differ in exactly one place (how ownership is
 * proven -- firm_id vs email), and sharing would mean threading a
 * discriminated-union principal through one function for a handful of
 * identical lines.
 */
async function handleSubscriberCpeEntryCreate(request: Request, env: Env): Promise<Response> {
  const session = await requireSubscriberSession(request, env);
  if (session instanceof Response) return session;

  // CSRF defense-in-depth (2026-08-05) -- see handleFirmLicenseCreate's own comment.
  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  const parsed = await readFirmLicenseJsonBody(request); // generic despite the name -- see that function's own signature
  if (parsed instanceof Response) return parsed;
  const form = stringFieldsOf(parsed);

  for (const value of Object.values(form)) {
    if (hasControlChars(value)) {
      return jsonResponse(400, { error: "Invalid characters in submission." });
    }
  }

  const subscriberId = (form.subscriber_id ?? "").trim();
  if (!subscriberId) {
    return jsonResponse(400, { error: "Please choose a staff member first." });
  }

  const entryDateParsed = parseStrictIsoDate(form.entry_date ?? "");
  if (!entryDateParsed) {
    return jsonResponse(400, { error: "Please enter a valid completion date." });
  }
  const entryDateIso = (form.entry_date ?? "").trim();
  // Same one-UTC-day grace window as handleCpeEntryCreate() -- see that
  // handler's own comment for why a raw `> Date.now()` comparison would
  // wrongly reject a same-day entry from most positive-UTC-offset timezones.
  const now = new Date();
  const utcTodayPlusOneDay = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  if (entryDateParsed.getTime() > utcTodayPlusOneDay) {
    return jsonResponse(400, { error: "Completion date can't be in the future." });
  }

  const hours = parseStrictCpeHours(form.hours ?? "");
  if (hours === null) {
    return jsonResponse(400, { error: `Please enter a valid number of hours (greater than 0, up to ${MAX_CPE_HOURS_PER_ENTRY}).` });
  }

  const categoryRaw = (form.category ?? "general").trim();
  if (!isValidCpeCategory(categoryRaw)) {
    return jsonResponse(400, { error: "Category must be general, ethics, or other." });
  }

  const descriptionRaw = (form.description ?? "").trim();
  const description = descriptionRaw.length > 0 ? sanitizeFreeText(descriptionRaw, MAX_CPE_DESCRIPTION_LEN) : null;

  if (!(await store.subscriberOwnsFirmLine(env.DB, session.emailNormalized, subscriberId))) {
    return jsonResponse(404, { error: "Not found." });
  }

  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  const allowed = await checkRateLimit(env.DB, session.emailNormalized, "subscriber_cpe_create", RATE_LIMIT_SUBSCRIBER_CPE_CREATE);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many entries logged today. Please try again in 24 hours." });
  }

  const created = await store.addCpeEntryForSubscriber(env.DB, session.emailNormalized, {
    subscriberId,
    entryDate: entryDateIso,
    hours,
    category: categoryRaw,
    description,
  });
  if (!created) return jsonResponse(404, { error: "Not found." });

  return jsonResponse(201, toCpeEntryJson(created));
}

/**
 * POST /firm/staff-cpe-reminder -- body: subscriber_id. Admin-triggered
 * nudge (2026-08-05): mints the SAME subscriber magic-link token
 * issueAndSendSubscriberLoginLink() uses, but with copy specific to "log
 * your CPE hours" (buildStaffCpeReminderEmail) naming the firm that asked --
 * same transparency convention as buildFirmStaffAddedEmail(). Response is
 * deliberately honest about WHY nothing sent (suppressed / cap hit / no
 * SendGrid key) rather than a blanket "sent" -- this is an authenticated
 * admin action against their own roster, not a public route, so there is no
 * enumeration risk in telling the truth, and an admin wondering why a
 * staffer never got the email is exactly the confusion this avoids.
 */
async function handleFirmStaffCpeReminder(request: Request, env: Env): Promise<Response> {
  // migration 0045 (roadmap #11/#13/#14): Staff stays read-only on roster
  // actions -- sending a reminder is a write-shaped action even though it
  // doesn't touch the roster row itself.
  const session = await requireFirmRole(request, env, "partner", "office_manager");
  if (session instanceof Response) return session;

  // CSRF defense-in-depth (2026-08-05) -- see handleFirmLicenseCreate's own comment.
  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  const parsed = await readFirmLicenseJsonBody(request);
  if (parsed instanceof Response) return parsed;
  const form = stringFieldsOf(parsed);
  const subscriberId = (form.subscriber_id ?? "").trim();
  if (!subscriberId) return jsonResponse(400, { error: "Please choose a staff member first." });

  const staffRow = await store.getFirmLicense(env.DB, session.firmId, subscriberId);
  if (!staffRow) return jsonResponse(404, { error: "Not found." });

  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  const allowed = await checkRateLimit(env.DB, session.firmId, "firm_staff_cpe_reminder", RATE_LIMIT_FIRM_STAFF_CPE_REMINDER);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many reminders sent today. Please try again in 24 hours." });
  }

  let sent = false;
  let reason: string | null = null;
  // AuditLab DEMO-4 (MEDIUM, 2026-08-07): a demo visitor can set a roster
  // row's email to ANY address and this handler mints and mails a real
  // subscriber login token to it -- an email-arbitrary-third-parties
  // primitive reachable from a password published on our own site,
  // drawing on the shared daily send cap. Gate the SEND, not the request
  // itself -- the demo stays fully interactive, no third party ever hears
  // from us. Same "gate the send, not the edit" line DEMO-3 already draws
  // for the dismiss-endpoint class of finding.
  if (session.firm.demo_locked) {
    reason = "This is a shared demo account -- emails aren't sent from it.";
  } else if (session.firm.is_test_tenant) {
    // migration 0079: same "gate the send" posture as demo_locked above,
    // synthetic operator test tenant -- never demo_locked itself.
    reason = "This is a test tenant -- emails aren't sent from it.";
  } else if (!env.RESEND_API_KEY) {
    reason = "Email sending isn't configured.";
  } else if (await store.isPermanentlySuppressed(env.DB, staffRow.email)) {
    reason = "This person has unsubscribed from all emails, so we can't reach them.";
  } else {
    try {
      const underCap = await checkAndCountActionSend(env.DB, actionDailySendCap(env));
      if (!underCap) {
        reason = "Today's email limit has been reached. Please try again tomorrow.";
        // SEC-78: nothing was sent and nothing was written, so the firm keeps its slot.
        await releaseRateLimitHit(env.DB, session.firmId, "firm_staff_cpe_reminder");
      } else {
        const { rawToken } = await store.createSubscriberLoginToken(env.DB, staffRow.email);
        const loginUrl = `${actionBaseUrl(env)}/subscriber/login/verify?token=${encodeURIComponent(rawToken)}`;
        const built = buildStaffCpeReminderEmail(loginUrl, session.firm.name, stateNameFromSlug(staffRow.state_slug));
        sent = await sendEmail(env.RESEND_API_KEY, staffRow.email, built, env.EMAIL_ALLOWLIST, env.EMAIL_PREVIEW_LOG_BODY);
        if (!sent) reason = "Something went wrong sending the email. Please try again.";
      }
    } catch {
      reason = "Something went wrong sending the email. Please try again.";
    }
  }

  return jsonResponse(200, { sent, reason });
}

// ---------------------------------------------------------------------------
// Firm-dashboard MVP (2026-07-28, step 2/3) -- staff license CRUD,
// /firm/licenses*. EVERY handler below starts with requireFirmSession() as
// its very first line, per that function's own docstring. These are a JSON
// API (the dashboard's own frontend, not a public HTML form) -- request
// bodies are parsed as JSON, not application/x-www-form-urlencoded, and
// responses are JSON, not the errorPage()/htmlPage() HTML this file's public
// routes return. Deliberately do NOT run the honeypot/Turnstile/anonymous-IP
// rate-limit hardening the public /subscribe form needs (see this build's
// task doc: the requester already proved firm ownership via a verified
// session, not an anonymous form submission) -- but DO still validate every
// field (control chars, length, email format, state slug) exactly like
// handleSubscribe() does, and DO still rate-limit staff creation, keyed on
// the firm id rather than an IP (see RATE_LIMIT_FIRM_LICENSE_CREATE's own
// comment).
// ---------------------------------------------------------------------------

const MAX_FIRM_LICENSE_BODY_BYTES = MAX_BODY_BYTES;

/**
 * Reads and JSON-parses a request body for the /firm/licenses* routes,
 * capped at the same size this codebase already enforces on every other
 * request body (MAX_BODY_BYTES) and tolerant of an empty body (treated as
 * `{}`, so a PATCH with nothing to change isn't an error). Returns a
 * ready-to-return error Response on any failure, or the parsed object on
 * success -- same "Response | T" calling convention as resolveDeadlineInput()
 * above, for the same reason (a caller that forgets to check
 * `instanceof Response` fails type-narrowing, not silently misbehaves).
 */
async function readFirmLicenseJsonBody(request: Request): Promise<Record<string, unknown> | Response> {
  // CSRF defense-in-depth (2026-08-05, orchestrator abuse-test pass): this
  // never checked Content-Type, so a cross-site <form enctype="text/plain">
  // posting a JSON-shaped body would be accepted on content alone --
  // text/plain is one of the fetch spec's "simple" content types, meaning a
  // cross-site form submission carrying it never triggers a CORS preflight,
  // unlike a real application/json fetch() would. Requiring the real
  // content type here closes that specific bypass; originAllowed() (added
  // to every caller of this function) is the other, independent layer.
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("application/json")) {
    return jsonResponse(400, { error: "Expected a JSON request body." });
  }
  let raw: string;
  try {
    raw = await request.text();
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }
  if (raw.length > MAX_FIRM_LICENSE_BODY_BYTES) {
    return jsonResponse(400, { error: "Request body too large." });
  }
  if (raw.length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return jsonResponse(400, { error: "Request body must be a JSON object." });
    }
    return parsed as Record<string, unknown>;
  } catch {
    return jsonResponse(400, { error: "Malformed JSON body." });
  }
}

/** Every string-valued field in a parsed JSON body, for the same
 * every-field control-char check handleSubscribe() runs on its form fields. */
function stringFieldsOf(body: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(body)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

const DEADLINE_FIELD_KEYS = ["birth_month", "birth_year", "cohort_group", "parity_number", "license_type_id", "license_expiration_date", "anchor_date", "anchor_year", "term_years", "permit_month", "permit_year", "renewal_month"];

/** The dashboard's clean status vocabulary (loosely mirrors generate.py's
 * illustrative _MOCKUP_STATUS_CLASS terminology -- Confirmed/Pending/Needs
 * attention -- though that's frontend copy for a marketing mockup, not this
 * API's contract to match verbatim). A row stopped for any reason OTHER than
 * STOP_REASON_REMOVED_BY_ADMIN (which listFirmLicenses() already filters out
 * entirely -- see that function's own comment) surfaces as "needs-attention"
 * so the admin notices someone stopped getting reminders unexpectedly,
 * rather than that record silently vanishing from the roster. */
/**
 * HYBRID consent model (2026-07-28): a firm-added staffer is ACTIVE the
 * moment they're added (see store.ts's addPending() `skipConfirmation`) --
 * there is no more "pending" state on this path going forward. "pending" is
 * kept in the return type/mapping only for OLD rows that predate this model
 * (a stale preview record, or a genuine in-flight free-tier row that
 * somehow ended up firm-scoped) so this function degrades sensibly rather
 * than mislabeling them, not because new firm-add rows can produce it.
 * "opted_out" is split out from the old catch-all "needs-attention" bucket
 * specifically so an admin can see, at a glance, who exercised the one-click
 * opt-out this consent model depends on -- a self-serve "renewed but not yet
 * re-armed" row (stop_reason='renewed') is a different situation and stays
 * "needs-attention".
 */
function firmLicenseStatus(row: store.SubscriberRow): "active" | "pending" | "opted_out" | "needs-attention" {
  if (row.status === store.STATUS_CONFIRMED) return "active";
  if (row.status === store.STATUS_PENDING) return "pending";
  if (row.status === store.STATUS_STOPPED && row.stop_reason === "unsubscribed") return "opted_out";
  return "needs-attention";
}

const MAX_RULE_CHANGE_FIELD_LEN = 2000;
const MAX_RULE_CHANGE_SHORT_FIELD_LEN = 200;

/**
 * POST /firm/rule-change/notify -- live request off the Calendar's
 * rule-change badges (2026-08-06): "notify staff in that state." Body:
 * `state_slug`, `jurisdiction`, `summary`, `effective_date_label`,
 * `citation_url` (optional). Every field is content the client already
 * renders publicly in the rule-change modal (DR_RULE_CHANGE_EVENTS, baked
 * into the page at build time) -- there is no separate server-side copy of
 * this data to look up by id, so the client passes the specific event's own
 * fields through rather than duplicating a whole data-sync pipeline for a
 * single admin-triggered action. Treated as untrusted display text
 * regardless (length-capped, control-char-checked) -- the same posture
 * every other admin-supplied string in an email gets, not a new exception.
 *
 * Emails every roster staffer licensed in state_slug who hasn't opted out
 * (firmLicenseStatus() !== "opted_out") -- pending/needs-attention staff
 * still get it, since a rule change isn't about their own deadline status.
 * One click can reach the whole state at once, so the rate limit bounds
 * CLICKS (RATE_LIMIT_FIRM_RULE_CHANGE_NOTIFY's own comment), and each send
 * still goes through the SAME suppression list and daily send cap as any
 * other outbound mail this file sends.
 */
async function handleFirmRuleChangeNotify(request: Request, env: Env): Promise<Response> {
  // migration 0045 (roadmap #11/#13/#14): same reasoning as
  // handleFirmStaffCpeReminder() -- Staff stays read-only.
  const session = await requireFirmRole(request, env, "partner", "office_manager");
  if (session instanceof Response) return session;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  const parsed = await readFirmLicenseJsonBody(request);
  if (parsed instanceof Response) return parsed;
  const form = stringFieldsOf(parsed);

  const stateSlug = (form.state_slug ?? "").trim();
  const jurisdiction = (form.jurisdiction ?? "").trim();
  const summary = (form.summary ?? "").trim();
  const effectiveDateLabel = (form.effective_date_label ?? "").trim();
  const citationUrlRaw = (form.citation_url ?? "").trim();
  // ALERT-3 staff half (AuditLab, 2026-08-26/2026-08-29): forwarded now so
  // the email can say what actually changed instead of always assuming
  // mobility -- same already-public-client-data posture as every other
  // field here, optional so an older cached page (no topic in its inlined
  // event data) still degrades to buildRuleChangeNotificationEmail()'s own
  // generic fallback rather than 400ing.
  const topicRaw = (form.topic ?? "").trim();
  // AuditLab STATUS-3 (2026-10-24): same already-public posture; only ever compared against the
  // enum in buildRuleChangeNotificationEmail(), never rendered, so no length/charset check needed.
  const statusRaw = (form.status ?? "").trim();

  if (!stateSlug || !jurisdiction || !summary || !effectiveDateLabel) {
    return jsonResponse(400, { error: "Missing rule-change details." });
  }
  for (const [value, maxLen] of [
    [stateSlug, MAX_RULE_CHANGE_SHORT_FIELD_LEN],
    [jurisdiction, MAX_RULE_CHANGE_SHORT_FIELD_LEN],
    [summary, MAX_RULE_CHANGE_FIELD_LEN],
    [effectiveDateLabel, MAX_RULE_CHANGE_SHORT_FIELD_LEN],
    [citationUrlRaw, MAX_RULE_CHANGE_FIELD_LEN],
    [topicRaw, MAX_RULE_CHANGE_SHORT_FIELD_LEN],
  ] as const) {
    if (hasControlChars(value) || value.length > maxLen) {
      return jsonResponse(400, { error: "Invalid rule-change details." });
    }
  }
  // Belt-and-suspenders: only ever actually link a citation that looks like
  // a real http(s) URL, never whatever a tampered client sent through as
  // citation_url (mailto:/javascript:/plain text, etc.) -- see button()'s
  // own href handling in emails.ts, which trusts this value verbatim.
  const citationUrl = /^https:\/\//.test(citationUrlRaw) ? citationUrlRaw : null;

  const roster = await store.listFirmLicenses(env.DB, session.firmId);
  const targets = roster.filter(
    (row) => row.state_slug === stateSlug && firmLicenseStatus(row) !== "opted_out"
  );

  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  // SEC-79: a state nobody on the roster holds has nothing to send, so it costs
  // nothing. Checking the slug against the state list wouldn't cover this: a
  // real state the firm has no staff in lands here too.
  if (targets.length > 0) {
    const allowed = await checkRateLimit(env.DB, session.firmId, "firm_rule_change_notify", RATE_LIMIT_FIRM_RULE_CHANGE_NOTIFY);
    if (!allowed) {
      return jsonResponse(429, { error: "Too many notifications sent today. Please try again in 24 hours." });
    }
  }

  // AuditLab DEMO-4 (MEDIUM, 2026-08-07): fans out to every roster staffer
  // in the state -- see handleFirmStaffCpeReminder's own comment for the
  // "gate the send, not the edit" reasoning.
  let sent = 0;
  let skipped = 0;
  if (session.firm.demo_locked) {
    skipped = targets.length;
  } else if (session.firm.is_test_tenant) {
    // migration 0079: same "gate the send" posture as demo_locked above,
    // synthetic operator test tenant -- never demo_locked itself.
    skipped = targets.length;
  } else if (targets.length > 0 && env.RESEND_API_KEY) {
    const stateName = stateNameFromSlug(stateSlug);
    for (const target of targets) {
      if (await store.isPermanentlySuppressed(env.DB, target.email)) {
        skipped++;
        continue;
      }
      const underCap = await checkAndCountActionSend(env.DB, actionDailySendCap(env));
      if (!underCap) {
        skipped += targets.length - sent - skipped;
        // SEC-78: the cap check is per recipient, so it can refuse after earlier
        // recipients got their email. Those deliveries keep the slot paid for.
        if (sent === 0) await releaseRateLimitHit(env.DB, session.firmId, "firm_rule_change_notify");
        break;
      }
      // AuditLab UNSUB-3: built per-recipient (not once for the whole fan-out)
      // because the one-click List-Unsubscribe target is each subscriber's
      // OWN unsubscribe_token -- the same token their renewal reminders use.
      const unsubscribeUrl = `${actionBaseUrl(env)}/unsubscribe?token=${encodeURIComponent(target.unsubscribe_token)}`;
      // topicRaw || undefined -- an empty string must fall through to
      // buildRuleChangeNotificationEmail()'s own default parameter (a bare
      // "" would NOT trigger TS's default-parameter substitution, which
      // only applies to undefined).
      const built = buildRuleChangeNotificationEmail(
        session.firm.name ?? "Your firm",
        jurisdiction,
        stateName,
        summary,
        effectiveDateLabel,
        citationUrl,
        unsubscribeUrl,
        topicRaw || undefined,
        statusRaw
      );
      const ok = await sendEmail(env.RESEND_API_KEY, target.email, built, env.EMAIL_ALLOWLIST, env.EMAIL_PREVIEW_LOG_BODY);
      if (ok) sent++;
      else skipped++;
    }
  } else {
    skipped = targets.length;
  }

  return jsonResponse(200, {
    sent,
    skipped,
    total: targets.length,
    reason: session.firm.demo_locked
      ? "This is a shared demo account -- emails aren't sent from it."
      : session.firm.is_test_tenant
        ? "This is a test tenant -- emails aren't sent from it."
        : !env.RESEND_API_KEY
          ? "Email sending isn't configured."
          : null,
  });
}

/** Shared by every /assistant/* handler below: a `state` query param that
 * doesn't resolve to a real jurisdiction is a 400, never a silent empty
 * result that reads to a caller (or the LLM behind it) as "this state has
 * no data" -- same "unknown slug must be loud" posture MAP-1's own home/
 * target validation already established for the firm-facing mobility
 * route. */
function assistantStateSlugOrError(url: URL): { slug: string } | Response {
  const slug = url.searchParams.get("state") ?? "";
  if (!assistantStateName(slug)) {
    return jsonResponse(400, { error: "Unknown or missing 'state' parameter -- expected a state slug like 'texas' or 'new-york'." });
  }
  return { slug };
}

/** GET /assistant/deadline?state=X&license_type=Y (license_type optional --
 * omit it to get every record DeadlineRadar tracks for that state, e.g.
 * both fl-individual and fl-firm). */
function handleAssistantDeadline(url: URL): Response {
  const stateResult = assistantStateSlugOrError(url);
  if (stateResult instanceof Response) return stateResult;
  const licenseType = url.searchParams.get("license_type") ?? undefined;
  const results = lookupAssistantDeadlines(stateResult.slug, licenseType, new Date());
  if (results.length === 0) {
    return jsonResponse(404, { error: "No matching license-type record for that state." });
  }
  return jsonResponse(200, { records: results });
}

/** GET /assistant/cpe?state=X */
function handleAssistantCpe(url: URL): Response {
  const stateResult = assistantStateSlugOrError(url);
  if (stateResult instanceof Response) return stateResult;
  const result = lookupAssistantCpe(stateResult.slug);
  if (!result) return jsonResponse(404, { error: "No CPE data on file for that state." });
  return jsonResponse(200, result);
}

/** GET /assistant/reinstatement?state=X */
function handleAssistantReinstatement(url: URL): Response {
  const stateResult = assistantStateSlugOrError(url);
  if (stateResult instanceof Response) return stateResult;
  const result = lookupAssistantReinstatement(stateResult.slug);
  if (!result) return jsonResponse(404, { error: "No reinstatement data on file for that state." });
  return jsonResponse(200, result);
}

/** GET /assistant/renewal-fee?state=X */
function handleAssistantRenewalFee(url: URL): Response {
  const stateResult = assistantStateSlugOrError(url);
  if (stateResult instanceof Response) return stateResult;
  const result = lookupAssistantRenewalFee(stateResult.slug);
  if (!result) return jsonResponse(404, { error: "No renewal-fee data on file for that state." });
  return jsonResponse(200, result);
}

/** GET /assistant/mobility?home=X&target=Y&service_type=Z. Reuses the exact
 * evaluateMobility() call the firm-facing /firm/mobility/check route makes
 * (MOBILITY_RULES_BY_SLUG is already built at module load) -- no personal-
 * attestation params accepted here (an assistant caller has no way to know
 * a CPA's own license-standing/equivalence facts), so this always evaluates
 * with licenseInGoodStanding/substantiallyEquivalent at their conservative
 * defaults (false) and says so explicitly in the response -- see
 * buildAssistantMobilityResponse()'s attestation_note. */
function handleAssistantMobility(url: URL): Response {
  const homeSlug = url.searchParams.get("home") ?? "";
  const targetSlug = url.searchParams.get("target") ?? "";
  const serviceTypeRaw = url.searchParams.get("service_type") ?? "";
  const homeStateLabel = assistantStateName(homeSlug);
  const targetStateLabel = assistantStateName(targetSlug);
  if (!homeStateLabel || !targetStateLabel) {
    return jsonResponse(400, { error: "Unknown or missing 'home'/'target' parameter -- expected state slugs like 'texas' or 'new-york'." });
  }
  if (!isValidServiceType(serviceTypeRaw)) {
    return jsonResponse(400, { error: "Missing or invalid 'service_type' parameter." });
  }
  const result = evaluateMobility(
    { homeStateSlug: homeSlug, targetStateSlug: targetSlug, serviceType: serviceTypeRaw, licenseInGoodStanding: false, substantiallyEquivalent: false },
    MOBILITY_RULES_BY_SLUG[targetSlug] ?? null,
    undefined,
    MOBILITY_RULES_BY_SLUG[homeSlug] ?? null
  );
  return jsonResponse(200, buildAssistantMobilityResponse(homeStateLabel, targetStateLabel, serviceTypeRaw, result));
}

/** GET /assistant/rule-changes?state=X -- may legitimately return an empty
 * array (most states have no open rule-change event right now); that's not
 * a 404, it's the honest common case, same posture /rule-changes/ itself
 * already takes for a quiet jurisdiction. */
function handleAssistantRuleChanges(url: URL): Response {
  const stateResult = assistantStateSlugOrError(url);
  if (stateResult instanceof Response) return stateResult;
  return jsonResponse(200, { events: lookupAssistantRuleChanges(stateResult.slug, new Date()) });
}

// Orchestrator's own DeadlineRadar chat-assistant droplet -- deployed,
// adversarially tested (jailbreak/off-topic refusal, cross-firm boundary
// held, no guessing on missing data), re-verified live 2026-08-28. This
// constant is the one place its address is known to this Worker; nothing
// client-facing ever references the droplet host directly, only this
// route (see handleAssistantChat's own docstring for why). Hardcoded the
// same way this file already hardcodes the Stripe/SendGrid/Slack API
// hosts -- a stable address for a specific external service, not
// per-environment config -- rather than a new wrangler var/secret; if
// orchestrator ever redeploys the droplet to a new address, update this
// one line and redeploy, same as any other vendor-endpoint change here.
const ASSISTANT_CHAT_DROPLET_URL = "https://assistant.deadline-radar.com/chat";
// AuditLab ASSIST-1 update (2026-08-28): live-measured successful replies at
// 15.6-15.8s -- only ~4s of headroom against the original 20s budget below,
// meaning any upstream slowdown on the droplet's own happy path would have
// converted today's real successes into false 504 timeouts on this side.
// 25s keeps a real conversational reply generous without leaving a browser
// tab hanging indefinitely if the droplet is genuinely unreachable.
//
// 2026-09-01 update (AuditLab latency watch + ShopLab droplet measurement):
// two nights running, the first cold spawn during another tenant's
// 02:00-04:00 UTC batch window on the shared droplet took 24-33s
// droplet-side. Under the 25s budget that first attempt was ABORTED here
// (while still running on the box), and the visitor only got an answer via
// the single retry below -- the logged 35.0s / 37.1s rows are exactly
// 25,000 + 2,500 + a 7.5-9.6s warm retry, one more slow retry away from a
// user-facing 504. 40s lets a slow-but-live cold reply land on attempt 1
// instead of double-spawning; the >30s latency alert in scheduler.ts is
// deliberately NOT relaxed, so those contended nights stay visible. Worst
// case for a droplet that accepts the connection and then hangs is now
// 40 + 2.5 + 40 = 82.5s before the 504 (was 52.5s); a droplet that is
// actually down still fails fast on connect.
const ASSISTANT_CHAT_TIMEOUT_MS = 40000;
const ASSISTANT_CHAT_MAX_MESSAGE_CHARS = 2000;
// AuditLab ASSIST-1 (HIGH, 2026-08-28): live-measured 1 full success out of
// 10 real questions through this route in the first hour after launch. The
// fault is confirmed droplet-side (same failure reproduces calling the
// droplet directly, bypassing this proxy entirely) -- flagged to
// orchestrator, who owns it, rather than guessed at. This retry is the
// mitigation available on THIS side while that's pending: AuditLab's own
// evidence table shows the exact same question that failed with the
// droplet's own canned apology succeeded ~60s later, and this session's own
// testing found the same question failing then succeeding again after a
// ~5-8s gap -- but ALSO that hammering it with immediate repeats (3s apart)
// made things WORSE (502s, not more apologies). One retry, after a short
// delay, not a loop -- enough to plausibly turn a real fraction of
// failures into successes without piling more load on an already-struggling
// service. Never fabricates or upgrades a real failure into a fake success:
// if the retry ALSO fails, whatever it actually returned is what ships.
const ASSISTANT_CHAT_RETRY_DELAY_MS = 2500;
// The droplet's own literal apology text (verified live, 2026-08-28) for
// when IT fails internally -- a real HTTP 200 with a reply string that
// reads as an answer but isn't one. Distinctive enough not to collide with
// a genuine answer to a real CPA question.
const ASSISTANT_CHAT_FAILURE_SIGNATURE = "something went wrong answering that";

/**
 * POST /assistant/chat (2026-08-28, Devin: embed the chat assistant on the
 * live site). Same-origin proxy to the droplet's own POST /chat -- that
 * endpoint has no CORS headers (confirmed via curl with a real Origin
 * header: no Access-Control-Allow-Origin back), so a browser cannot call it
 * directly without either a CORS fix on the droplet side (outside this
 * repo, ShopLab/orchestrator's infra) or a same-origin proxy here, the
 * exact pattern already used for /assistant/{deadline,cpe,...} -- this is
 * that pattern's mirror image, this Worker calling OUT to the droplet on
 * the browser's behalf instead of the droplet calling IN.
 *
 * Public, no session, by design -- the widget this backs is a site-wide
 * bottom-right bubble any visitor (signed in or not, individual or firm)
 * can use, not a paid-tier-gated feature. originAllowed() still applies
 * (same default every write-shaped route on this site gets); there's no
 * session to protect, but a forged cross-site request would otherwise
 * consume this IP's own rate-limit budget for free.
 */
async function handleAssistantChat(request: Request, env: Env, ip: string): Promise<Response> {
  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please ask from the Deadline-Radar site." });
  }

  // `escalate: true` on every "you didn't get an answer" response below
  // (2026-09-01, the support-ticket walkthrough): the widget offers to
  // hand the question to a human on this flag alone, never by sniffing
  // reply text for apology phrases client-side -- that judgment stays
  // here, next to ASSISTANT_CHAT_FAILURE_SIGNATURE, the one place that
  // already knows what a non-answer looks like. This proxy's OWN
  // rate-limit 429 counts too: from the visitor's side it is the same
  // outcome as the droplet's (no answer, come back later), and the ticket
  // route has its own separate bucket, so offering a human here doesn't
  // hand an abuser anything the ticket route's own limits don't already
  // gate.
  // Kill switch (see env.ts ASSISTANT_CHAT_DISABLED). Checked BEFORE the
  // rate limiter so a visitor who hits a disabled assistant doesn't also
  // burn their chat budget on the way to the ticket form.
  if (env.ASSISTANT_CHAT_DISABLED) {
    return jsonResponse(503, { error: ASSISTANT_CHAT_DISABLED_MESSAGE, escalate: true });
  }
  const allowed = await checkRateLimit(env.DB, ip, "assistant_chat", RATE_LIMIT_ASSISTANT_CHAT);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many questions from this address. Please try again later.", escalate: true });
  }

  let raw: string;
  try {
    raw = await request.text();
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }
  if (raw.length === 0 || raw.length > MAX_BODY_BYTES) {
    return jsonResponse(400, { error: "Request too large or empty." });
  }
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }
  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (!message || message.length > ASSISTANT_CHAT_MAX_MESSAGE_CHARS) {
    return jsonResponse(400, { error: "Message is empty or too long." });
  }
  // Orchestrator (2026-08-28): the droplet's own /chat already keys an
  // in-memory conversation on a client-supplied session_id -- this was
  // never wired through from the browser until the frontend fix that
  // shipped alongside this one. Optional and loosely validated: an absent,
  // non-string, or oversized value just means no continuity for this
  // request (the same stateless behavior this route always had), never a
  // 400 -- a malformed client-generated UUID shouldn't block a real
  // question from getting answered.
  const sessionId =
    typeof body.session_id === "string" && body.session_id.length > 0 && body.session_id.length <= 200
      ? body.session_id
      : undefined;

  // ShopLab (2026-08-28): the Caddy CF-Connecting-IP passthrough fixed
  // earlier today only helps if this Worker actually forwards the real
  // visitor IP on ITS OWN outbound call below -- a Worker's fetch() goes
  // out from Cloudflare egress, which does NOT inherit the inbound
  // CF-Connecting-IP automatically. Without this, every real visitor still
  // arrives at the droplet as this Worker's shared egress IP, collapsing
  // back onto one 5/hour bucket -- exactly the bug believed fixed. `ip` is
  // already the real header value via clientIp() above (falls back to
  // "0.0.0.0" only if Cloudflare's edge somehow didn't set it).
  // AuditLab (2026-08-31, latency-monitoring directive): measures the same
  // thing AuditLab's own curl sweeps measure -- customer-experienced time
  // from "we have a valid question" to "we have an answer to send back",
  // including a retry's delay if one happens, not just one internal
  // fetch(). Logged at every return point below (fire-and-forget, never
  // blocks or fails the response -- logAssistantChatLatency swallows its
  // own errors).
  // AuditLab MON-4 (2026-08-31): status is logged alongside elapsed time so
  // the alert pass can compute p95/max over real successful answers only --
  // the droplet's own ~0.4s 429 fast-reject would otherwise dilute the
  // stat under exactly the load a real degradation would also cause.
  const chatStartedAt = Date.now();
  const attempt1 = await callAssistantDroplet(message, sessionId, ip, env);
  if (attempt1.ok && !attempt1.reply.toLowerCase().includes(ASSISTANT_CHAT_FAILURE_SIGNATURE)) {
    await store.logAssistantChatLatency(env.DB, Date.now() - chatStartedAt, Math.floor(Date.now() / 1000), "success");
    return jsonResponse(200, { reply: attempt1.reply });
  }
  // AuditLab ASSIST-1 root cause (2026-08-28): the droplet has its OWN rate
  // limit, separate from RATE_LIMIT_ASSISTANT_CHAT above -- a 429 from it
  // was being flattened into a generic 502 here, which is what made a real,
  // human-readable "you're rate-limited, try again in ~50 minutes" response
  // look like a mystery instant-fail to both AuditLab and this session's own
  // testing. NEVER retry a 429: the binding constraint is a request BUDGET,
  // so a second call hits the exact same exhausted budget as the first --
  // AuditLab measured this literally happening after the retry shipped (0/4
  // successes, each ~0.2s-fail + the 2.5s delay + 0.2s-fail). Return
  // immediately with whatever the droplet itself said, honestly labeled.
  if (!attempt1.ok && attempt1.rateLimited) {
    await store.logAssistantChatLatency(env.DB, Date.now() - chatStartedAt, Math.floor(Date.now() / 1000), "rate_limited");
    return jsonResponse(429, { error: attempt1.error, escalate: true });
  }
  // SecurityLab nit (LOW, 2026-09-23): same principle as the 429 short-
  // circuit just above -- a missing ASSISTANT_DROPLET_SHARED_SECRET is a
  // deterministic configuration state, not a transient failure, so a
  // second attempt fails identically (status 503 is unique to that guard
  // in callAssistantDroplet() -- every other failure path there returns
  // 502/504/429). Retrying burns the visitor's ASSISTANT_CHAT_RETRY_DELAY_MS
  // wait for an outcome that cannot change, and doubles the
  // [assistant-secret-missing] log line for no diagnostic benefit.
  if (!attempt1.ok && attempt1.status === 503) {
    await store.logAssistantChatLatency(env.DB, Date.now() - chatStartedAt, Math.floor(Date.now() / 1000), "error");
    return jsonResponse(503, { error: attempt1.error, escalate: true });
  }
  // LAT-1 (AuditLab, 2026-09-09): a >40s success used to be explainable
  // only after the fact, by reasoning about the code -- logAssistantChatLatency
  // records just the final elapsed_ms/status, so which attempt actually
  // produced it (and why attempt 1 didn't) was gone the moment the request
  // finished. This is the observable half AuditLab asked for: name attempt
  // 1's own elapsed time and failure reason BEFORE the retry delay, so a
  // future >40s sample is traceable, not just explicable.
  console.log(
    `[assistant-chat] attempt 1 failed after ${Date.now() - chatStartedAt}ms ` +
      `(${attempt1.ok ? "apology-text signature" : `status ${attempt1.status}`}), retrying`
  );
  await new Promise((resolve) => setTimeout(resolve, ASSISTANT_CHAT_RETRY_DELAY_MS));
  const attempt2 = await callAssistantDroplet(message, sessionId, ip, env);
  // Whatever attempt 2 actually returned ships, success or not -- never
  // silently prefer attempt 1's result once a retry has run, and never
  // synthesize anything neither attempt actually said. attempt2 CAN itself
  // be a 429 (e.g. attempt1 failed some other way, and the budget ran out
  // in between) -- surfaced honestly either way, no special-casing needed
  // since we're not retrying again regardless of what attempt2 says.
  // MON-9 (AuditLab, MEDIUM, 2026-10-02): stillFailed must be computed
  // BEFORE the latency log, not after -- the droplet's apology text is a
  // real HTTP 200 (main.current.py returns a plain JSONResponse with no
  // status override), so attempt2.ok alone can't tell a genuine answer
  // from an honest non-answer. The 2026-10-02 outage was logged entirely
  // as "success" at ~1.5-3s, which DROPS p95/max instead of raising it --
  // a total outage made the latency alert strictly less likely to fire,
  // not more. Checked before the log, not after, so the log's own status
  // column reflects reality rather than just the HTTP layer's.
  const stillFailed = attempt2.ok && attempt2.reply.toLowerCase().includes(ASSISTANT_CHAT_FAILURE_SIGNATURE);
  const attempt2Status = !attempt2.ok
    ? (attempt2.rateLimited ? "rate_limited" : "error")
    : stillFailed ? "error" : "success";
  await store.logAssistantChatLatency(env.DB, Date.now() - chatStartedAt, Math.floor(Date.now() / 1000), attempt2Status);
  if (!attempt2.ok) {
    return jsonResponse(attempt2.status, { error: attempt2.error, escalate: true });
  }
  // A retry that came back HTTP 200 but STILL carrying the droplet's own
  // apology text is an honest non-answer, shipped verbatim as always --
  // just flagged, so the widget can offer a human alongside it instead of
  // leaving the visitor with "something went wrong" and no next step.
  return jsonResponse(200, stillFailed ? { reply: attempt2.reply, escalate: true } : { reply: attempt2.reply });
}

type AssistantDropletResult =
  | { ok: true; reply: string }
  | { ok: false; status: number; error: string; rateLimited: boolean };

const ASSISTANT_CHAT_GENERIC_UNAVAILABLE = "The assistant is temporarily unavailable. Please try again shortly.";
const ASSISTANT_CHAT_DISABLED_MESSAGE =
  "The assistant is offline right now. You can still send your question to a person below and we'll reply by email.";
const ASSISTANT_CHAT_TIMED_OUT_MESSAGE = "The assistant took too long to respond. Please try again.";
const ASSISTANT_CHAT_GENERIC_RATE_LIMITED =
  "The assistant is getting a lot of questions right now. Please try again in a little while.";

/** One real call to the droplet -- no retry logic here, that lives in the
 * caller so it can apply the short inter-attempt delay without this
 * function's own timeout accounting getting involved twice. sessionId is
 * optional and forwarded as-is when present -- the droplet's own /chat
 * keys its in-memory conversation map on it; omitting it just means this
 * one call gets no continuity, the same behavior this route always had. */
async function callAssistantDroplet(message: string, sessionId: string | undefined, ip: string, env: Env): Promise<AssistantDropletResult> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), ASSISTANT_CHAT_TIMEOUT_MS);
  try {
    // SecurityLab (2026-08-29, corroborated by AuditLab; re-flagged
    // 2026-09-23 as stale-comments-plus-fail-open): CF-Connecting-IP below
    // is only a trustworthy rate-limit key once the droplet can tell THIS
    // Worker's call apart from a direct, forged one. The droplet side
    // (ShopLab's repo) has ENFORCED this shared secret since 2026-08-30 --
    // it is not optional or inert. Fail LOUD, not open: an unset/rotated
    // secret used to silently omit the header, send the request anyway, and
    // let the droplet's own 401 surface as an unexplained outage with no
    // code-level signal of the cause. Refuse the call instead.
    if (!env.ASSISTANT_DROPLET_SHARED_SECRET) {
      console.log("[assistant-secret-missing] ASSISTANT_DROPLET_SHARED_SECRET is unset -- refusing to call the droplet unauthenticated");
      return { ok: false, status: 503, error: ASSISTANT_CHAT_GENERIC_UNAVAILABLE, rateLimited: false };
    }
    // Forward the real visitor IP to the droplet's own Caddy, which now
    // trusts this header (scoped to DeadlineRadar's site block only) and
    // passes it on as request.client.host for the droplet's per-visitor
    // 5/hour limiter. "0.0.0.0" (clientIp()'s fallback) is deliberately
    // still sent rather than omitted -- an omitted header would make Caddy
    // fall back to seeing this Worker's own shared egress IP again, the
    // exact bug this exists to fix.
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "CF-Connecting-IP": ip,
      "X-Assistant-Shared-Secret": env.ASSISTANT_DROPLET_SHARED_SECRET,
    };
    const resp = await fetch(ASSISTANT_CHAT_DROPLET_URL, {
      method: "POST",
      headers,
      body: JSON.stringify(sessionId ? { message, session_id: sessionId } : { message }),
      signal: controller.signal,
    });
    if (resp.status === 429) {
      // The droplet's own 429 body is a human-readable message (AuditLab's
      // own live evidence: "...It resets in about 50 minutes. If you need
      // an answer sooner, email support@..."), not necessarily the same
      // {reply: "..."} shape a success uses. Try that shape first (in case
      // it IS), then fall back to the raw text, then a generic message --
      // never fail to surface SOMETHING true rather than nothing.
      let message429: string | null = null;
      try {
        const data = (await resp.clone().json()) as { reply?: unknown };
        if (typeof data.reply === "string" && data.reply) message429 = data.reply;
      } catch {
        // Not JSON -- fall through to reading it as plain text below.
      }
      if (!message429) {
        try {
          const text = (await resp.text()).trim();
          if (text) message429 = text;
        } catch {
          // Leave message429 null; the generic fallback below covers it.
        }
      }
      return {
        ok: false,
        status: 429,
        error: message429 || ASSISTANT_CHAT_GENERIC_RATE_LIMITED,
        rateLimited: true,
      };
    }
    // AuditLab ASSIST-7 (2026-09-23): a 401/403 (secret set but wrong or
    // rotated) used to collapse into the same generic 502 as droplet-down,
    // droplet-500, or malformed JSON -- ASSIST-1's shape recurring (429 got
    // its own branch above for the same reason). The 2026-08-29 secret-
    // rotation outage was found by customers, not by operators, because
    // nothing in the logs named the cause. Customer-facing behavior is
    // deliberately unchanged (still the generic message, still 502, never
    // the upstream body) -- only the log line is new.
    if (resp.status === 401 || resp.status === 403) {
      console.log(`[assistant-secret-rejected] droplet returned ${resp.status} -- the shared secret is set but wrong or rotated`);
      return { ok: false, status: 502, error: ASSISTANT_CHAT_GENERIC_UNAVAILABLE, rateLimited: false };
    }
    if (!resp.ok) {
      return { ok: false, status: 502, error: ASSISTANT_CHAT_GENERIC_UNAVAILABLE, rateLimited: false };
    }
    let data: { reply?: unknown };
    try {
      data = (await resp.json()) as { reply?: unknown };
    } catch {
      return { ok: false, status: 502, error: ASSISTANT_CHAT_GENERIC_UNAVAILABLE, rateLimited: false };
    }
    if (typeof data.reply !== "string") {
      return { ok: false, status: 502, error: ASSISTANT_CHAT_GENERIC_UNAVAILABLE, rateLimited: false };
    }
    return { ok: true, reply: data.reply };
  } catch (err) {
    // Oct-1 readiness sweep (2026-09-02): a droplet that is DOWN (connection
    // refused, DNS failure) used to be reported with the timeout's own copy,
    // telling the visitor to "try again" for something that fails in
    // milliseconds and will fail the same way next time. Only the
    // AbortController firing is a timeout; everything else is "unavailable",
    // which is what it is. Both paths still retry once and both end with
    // escalate:true from the caller, so the human route is offered either way.
    const timedOut = err instanceof Error && err.name === "AbortError";
    return {
      ok: false,
      status: timedOut ? 504 : 502,
      error: timedOut ? ASSISTANT_CHAT_TIMED_OUT_MESSAGE : ASSISTANT_CHAT_GENERIC_UNAVAILABLE,
      rateLimited: false,
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

const ASSISTANT_TICKET_MAX_DESCRIPTION_CHARS = 2000;

/**
 * POST /assistant/ticket (2026-09-01, Devin: "Lets scope it. I like the
 * walk the customer through a ticket. Just send it to Support@ and it
 * should go to Raven@."). Chat-native escalation to a human -- the widget
 * offers this both automatically (ASSISTANT_CHAT_FAILURE_SIGNATURE or a
 * 429 from handleAssistantChat) and on-demand ("Talk to a human instead",
 * always available -- the honest way to cover a real-but-undetectable "the
 * model answered but it wasn't actually useful" case, which lives entirely
 * on the droplet side and this repo has no way to see into).
 *
 * Public, no session required -- same posture as handleAssistantChat()
 * above, this is the same public/no-session widget. If a session cookie
 * IS present (subscriber or firm), optionalVisitorEmail() resolves it and
 * the visitor is never asked to type their email; otherwise it's required
 * in the body, since there is no other way to follow up.
 *
 * No new ticket-tracking table -- per Devin's own direction, the email
 * itself IS the ticket. Sent via the SAME best-effort/circuit-breaker
 * pattern as sendSignupNotification() above (checkAndCountActionSend(),
 * the shared action-email daily cap): this is exactly that shape of thing,
 * an internal notification triggered by a public, unauthenticated action,
 * not a customer-facing send with its own independent budget.
 */
async function handleAssistantTicket(request: Request, env: Env, ip: string): Promise<Response> {
  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please ask from the Deadline-Radar site." });
  }

  let raw: string;
  try {
    raw = await request.text();
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }
  if (raw.length === 0 || raw.length > MAX_BODY_BYTES) {
    return jsonResponse(400, { error: "Request too large or empty." });
  }
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }

  const description = typeof body.description === "string" ? body.description.trim() : "";
  if (!description || description.length > ASSISTANT_TICKET_MAX_DESCRIPTION_CHARS) {
    return jsonResponse(400, { error: "Please describe what you need help with." });
  }

  // Never trust a client-supplied "I'm signed in" claim -- resolved from a
  // real session cookie, same posture as every identity resolution in this
  // file (e.g. handleAttestationCreate's own attested_by_name/email).
  // Falls back to the body's email ONLY when no session resolves.
  //
  // Resolved BEFORE the rate-limit check, deliberately: the widget can't
  // see the HttpOnly session cookies (same reason the nav's own Sign In/
  // Dashboard swap has to ask the API), so its walkthrough sends the
  // description first and only asks for an email when THIS route says one
  // is needed (`code: "email_required"`). That first, email-less attempt
  // from a signed-out visitor is a normal step of the flow, not a send --
  // it must not cost them one of their 5/hour. Cheap to allow: with no
  // cookie present optionalVisitorEmail() touches no DB at all, and with
  // one present it costs exactly what any authenticated route's own
  // session check already costs before ITS rate limit.
  let visitorEmail = await optionalVisitorEmail(request, env);
  if (!visitorEmail) {
    const bodyEmail = typeof body.email === "string" ? body.email.trim() : "";
    if (!bodyEmail) {
      return jsonResponse(400, { error: "Please provide an email so we can follow up.", code: "email_required" });
    }
    if (!isValidEmail(bodyEmail)) {
      return jsonResponse(400, { error: "That doesn't look like a valid email address.", code: "email_invalid" });
    }
    visitorEmail = bodyEmail;
  }

  // Counts real send attempts only (everything above is validation that
  // either touched no DB or was the same session check every signed-in
  // route makes), so the bucket means "tickets filed from this address."
  const allowed = await checkRateLimit(env.DB, ip, "assistant_ticket", RATE_LIMIT_ASSISTANT_TICKET);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many requests from this address. Please try again later." });
  }

  const sessionId =
    typeof body.session_id === "string" && body.session_id.length > 0 && body.session_id.length <= 200
      ? body.session_id
      : null;
  const autoTriggered = body.auto_triggered === true;

  if (!env.RESEND_API_KEY) {
    return jsonResponse(503, { error: "We can't send that right now -- please email support@deadline-radar.com directly." });
  }
  const underCap = await checkAndCountActionSend(env.DB, actionDailySendCap(env));
  if (!underCap) {
    return jsonResponse(503, { error: "We can't send that right now -- please email support@deadline-radar.com directly." });
  }
  const built = buildAssistantTicketEmail({ visitorEmail, description, sessionId, autoTriggered });
  const sent = await sendEmail(env.RESEND_API_KEY, INTERNAL_NOTIFY_EMAIL, built, env.EMAIL_ALLOWLIST, env.EMAIL_PREVIEW_LOG_BODY, visitorEmail);
  if (!sent) {
    return jsonResponse(503, { error: "We couldn't send that right now -- please email support@deadline-radar.com directly." });
  }
  return jsonResponse(200, { sent: true });
}

/**
 * Privacy-safe source attribution (Orchestrator directive, 2026-10-02,
 * Devin: "measure what drives traffic and signups"). Two routes:
 *   - POST /api/attr -- a page-load beacon fired by generate.py's
 *     attribution JS. One row per (date, src) in attribution_daily
 *     (migration 0081), incremented -- never one row per visitor. No user-
 *     agent, referrer, or cookie is ever recorded by this path, and
 *     attribution_daily itself holds no IP. The caller's IP is held only
 *     by checkRateLimit()'s own site-wide rate_limit_hits table, under
 *     that table's own site-wide retention (RATE_LIMIT_HITS_RETENTION_
 *     SECONDS = 86_400, purged by the daily cron, store.ts) -- NOT this
 *     route's own rate-limit window (AuditLab ATTR-1, 2026-10-02: the
 *     prior wording conflated the two and understated retention 24x), the
 *     same bookkeeping every other rate-limited route on this Worker
 *     already does; this route doesn't add a new place IP is kept.
 *   - GET /api/attr/summary -- traffic-attribution counts are business
 *     data (Orchestrator ruling, 2026-10-02), not public: gated behind
 *     ATTR_SUMMARY_SECRET (env.ts has the full rationale), same posture as
 *     POST /debug/run-reminder-pass.
 * ATTRIBUTION_SRC_ALLOWLIST (validation.ts) is what keeps `src` a bounded
 * channel tag rather than an open-ended free-text column -- both routes
 * reject anything off it rather than storing it.
 */
async function handleAttrBeacon(request: Request, env: Env, ip: string): Promise<Response> {
  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed." });
  }
  const allowed = await checkRateLimit(env.DB, ip, "attr_beacon", RATE_LIMIT_ATTR_BEACON);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many requests." });
  }
  const parsed = await readFirmLicenseJsonBody(request); // generic despite the name -- see that function's own signature
  if (parsed instanceof Response) return parsed;
  const form = stringFieldsOf(parsed);
  const src = (form.src ?? "").trim();
  if (!ATTRIBUTION_SRC_ALLOWLIST.has(src)) {
    return jsonResponse(400, { error: "Unknown src." });
  }
  const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD, UTC
  try {
    await env.DB.prepare(
      `INSERT INTO attribution_daily (date, src, hit_count) VALUES (?1, ?2, 1)
       ON CONFLICT(date, src) DO UPDATE SET hit_count = hit_count + 1`
    ).bind(today, src).run();
  } catch (err) {
    // A logging failure must never surface as an error to the beacon
    // caller -- same reasoning as /go/mtcpa's own click-log insert -- but
    // Orchestrator (2026-10-02) wants it visible rather than silent. No IP
    // in the log line: `src` is the only input this route accepts, and
    // it's already allow-list-validated above, not raw user text.
    console.error(`[attr-beacon-write-failed] src=${src} err=${String(err)}`);
  }
  return new Response(null, { status: 204 });
}

/** GET /api/attr/summary -- last 90 days, newest first. Bounded by the date
 * filter (not a full-table scan) regardless of how large attribution_daily
 * grows -- at most 90 x allow-list-size rows are ever read. Business data
 * (Orchestrator ruling, 2026-10-02), not public -- see ATTR_SUMMARY_SECRET's
 * own comment (env.ts) for the auth rationale. */
async function handleAttrSummary(request: Request, env: Env, ip: string): Promise<Response> {
  const configuredSecret = env.ATTR_SUMMARY_SECRET;
  const suppliedSecret = request.headers.get("X-Debug-Secret");
  if (!configuredSecret || !suppliedSecret ||
      !constantTimeEqual(new TextEncoder().encode(suppliedSecret), new TextEncoder().encode(configuredSecret))) {
    return errorPage(404, "Not found.");
  }
  const allowed = await checkRateLimit(env.DB, ip, "attr_summary", RATE_LIMIT_ATTR_SUMMARY);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many requests." });
  }
  const cutoff = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const result = await env.DB.prepare(
    `SELECT date, src, hit_count FROM attribution_daily WHERE date >= ?1 ORDER BY date DESC, src ASC`
  ).bind(cutoff).all();
  return jsonResponse(200, { rows: result.results ?? [] });
}

/** GET/POST-act confirm link for a feature-idea "notify me when this ships"
 * opt-in -- signup itself retired alongside the public /roadmap/ voting page
 * (Devin, 2026-10-16), but this handler stays live so an existing confirm
 * link already sitting in someone's inbox from before that change still
 * works (and /unsubscribe/feature-idea stays live for the same reason: any
 * already-confirmed signup still needs a working opt-out if an idea is ever
 * manually marked shipped and notified via store.ts's own functions). */
async function handleRoadmapNotifyConfirm(env: Env, token: string | null): Promise<Response> {
  if (!token) return errorPage(400, "Missing confirmation link.");
  const confirmed = await store.confirmFeatureIdeaNotifySignup(env.DB, token);
  if (!confirmed) return errorPage(404, "That link is invalid or already used.");
  return htmlResponse(
    200,
    htmlPage("Confirmed", "<h1>Done</h1><p>You'll get an email if and when this ships.</p>")
  );
}

/** Reuses deadline.ts's own computeSubscriberDeadline() -- never
 * re-implements the date math, per this build's own instructions. */
function firmLicenseNextDeadline(row: store.SubscriberRow, asOf: Date): string | null {
  if (row.deadline_source === store.DEADLINE_SOURCE_USER) {
    return row.user_deadline;
  }
  let fields: Record<string, string>;
  try {
    fields = JSON.parse(row.deadline_fields || "{}");
  } catch {
    return null;
  }
  const d = computeSubscriberDeadline(row.state_slug, fields, asOf);
  return d ? d.toISOString().slice(0, 10) : null;
}

/** Only the fixed-calendar "multiple records per state" family
 * (deadline.ts's computeSubscriberDeadline license_type_id branch --
 * Florida's odd/even cohort, Georgia's individual-vs-firm, etc.) actually
 * has a license_type_id; California/Texas/Ohio use different per-state
 * fields and "bring your own date" states have none at all -- null in every
 * one of those cases, not an error. */
function firmLicenseLicenseTypeId(row: store.SubscriberRow): string | null {
  try {
    const fields = JSON.parse(row.deadline_fields || "{}") as Record<string, string>;
    return fields.license_type_id ?? null;
  } catch {
    return null;
  }
}

function toFirmLicenseJson(row: store.SubscriberRow, asOf: Date): Record<string, unknown> {
  return {
    id: row.id,
    staff_label: row.staff_label,
    email: row.email,
    state_slug: row.state_slug,
    state_name: stateNameForSlug(row.state_slug),
    license_type_id: firmLicenseLicenseTypeId(row),
    status: firmLicenseStatus(row),
    next_deadline: firmLicenseNextDeadline(row, asOf),
    deadline_source: row.deadline_source,
    cycle: row.cycle,
    // 2026-07-30 (BUILD v2 Phase B) -- surfaces columns this table has always
    // had (created_at since migration 0001, confirmed_at/stopped_at/
    // stop_reason since the HYBRID consent model) for the dashboard's
    // "recent activity" panel. last_edited_at/renewed_at (migration 0017,
    // 2026-08-04) closed the gap this comment used to describe -- PATCH and
    // POST .../renew now stamp real timestamps for those facts instead of
    // the dashboard having nothing to show for an edit or a renewal.
    created_at: row.created_at,
    confirmed_at: row.confirmed_at,
    stopped_at: row.stopped_at,
    stop_reason: row.stop_reason,
    last_edited_at: row.last_edited_at,
    renewed_at: row.renewed_at,
    // Roadmap #7: self-reported, in cents -- see migration 0034's own
    // docstring for why this is never a verified/sourced fact. The
    // dashboard's own client-side roster sum (drRenderStats()) is the
    // rollup; no separate aggregate endpoint needed for it.
    renewal_fee_cents: row.renewal_fee_cents,
    // Roadmap #10: self-reported carryover hours -- see migration 0036's own
    // docstring for why this is never a state-asserted fact.
    carryover_hours: row.carryover_hours,
    // Roadmap #16: office/department tag -- see migration 0037's own docstring.
    office_tag: row.office_tag,
    // Roadmap #68: internal-only note -- see migration 0041's own docstring.
    internal_notes: row.internal_notes,
    // Roadmap #317 Phase 2 Part A: self-reported original licensure date --
    // see migration 0063's own docstring for why this is an informational
    // hint only, never a verified fact.
    license_issue_date: row.license_issue_date,
    // Roadmap #26: self-service snooze the subscriber set themselves from
    // a reminder email -- surfaced so the admin isn't left guessing why
    // someone stopped getting reminders. Read-only from the dashboard's
    // side; only the subscriber's own link (or a renewal) can change it.
    snoozed_until: row.snoozed_until,
    // PR6-B (migration 0086, 2026-10-02): true while this staff member is
    // paused by the over-cap trial-end picker -- no reminders, nothing
    // deleted. See reconcileRosterPauseState()'s own docstring.
    paused: row.paused_at !== null,
  };
}

/**
 * POST /firm/licenses/active-picks -- PR6-B (migration 0086, 2026-10-02).
 * The admin's own explicit "which staff stay active" pick, once an unpaid
 * firm's roster is over its (non-trial) cap past trial end. Partner/Office
 * Manager only -- same role gate as every other roster-wide admin action
 * (handleAdminDigestSet etc.), not Staff (read-only by the role table).
 * Every posted id must already be a real, non-removed row on THIS firm's
 * own roster (ownership enforced here, not trusted from the client) and
 * the count must fit the firm's own cap -- picking more than the cap
 * allows would just leave the same over-cap problem under a different
 * label. Returns the reconciled roster so the dashboard can re-render
 * immediately without a second round trip.
 */
async function handleFirmRosterActivePicks(request: Request, env: Env): Promise<Response> {
  const session = await requireFirmRole(request, env, "partner", "office_manager");
  if (session instanceof Response) return session;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  // Same front-door-gated posture as handleFirmBillingCheckout's own
  // demo_locked refusal -- a mutating, roster-wide action, not read-only.
  if (session.firm.demo_locked) {
    return jsonResponse(400, { error: "This action isn't available on this shared demo account." });
  }

  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("application/json")) {
    return jsonResponse(400, { error: "Expected a JSON request body." });
  }
  let parsed: unknown;
  try {
    parsed = await request.json();
  } catch {
    return jsonResponse(400, { error: "Invalid request body." });
  }
  const idsRaw = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>).active_subscriber_ids : null;
  if (!Array.isArray(idsRaw) || !idsRaw.every((v) => typeof v === "string")) {
    return jsonResponse(400, { error: "active_subscriber_ids must be an array of strings." });
  }
  const requestedIds = idsRaw as string[];

  const roster = await store.listFirmLicenses(env.DB, session.firmId);

  // AuditLab PR6-H (MEDIUM): refuse the pick outright while it isn't
  // meaningful yet (still mid-trial, under cap, or already paid) -- see
  // firmRosterOverCapUnpaidPostTrial()'s own comment for the exact bypass
  // this closes. Checked before ownership/cap below since there's nothing
  // to validate a selection against if there's nothing to choose between.
  if (!store.firmRosterOverCapUnpaidPostTrial(session.firm, computeSeatUsage(roster).people)) {
    return jsonResponse(400, { error: "There's nothing to choose yet -- your roster isn't over your plan's staff limit." });
  }

  const rosterIds = new Set(roster.map((r) => r.id));
  const unknownIds = requestedIds.filter((id) => !rosterIds.has(id));
  if (unknownIds.length > 0) {
    return jsonResponse(400, { error: "One or more selected staff aren't on this firm's roster." });
  }

  const cap = seatCapForFirmTier(session.firm.plan_tier, session.firm.created_at);
  // Seats are people (seat_usage.ts): several lines for one person count once,
  // and firm-entity lines use no seat.
  const requestedSet = new Set(requestedIds);
  if (computeSeatUsage(roster.filter((r) => requestedSet.has(r.id))).people > cap) {
    return jsonResponse(400, { error: `You can keep at most ${cap} staff active on your current plan.` });
  }

  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  // AuditLab RL-5-shaped guard (2026-08-06 precedent) -- see
  // RATE_LIMIT_FIRM_ROSTER_ACTIVE_PICKS's own comment.
  const picksAllowed = await checkRateLimit(env.DB, session.firmId, "firm_roster_active_picks", RATE_LIMIT_FIRM_ROSTER_ACTIVE_PICKS);
  if (!picksAllowed) {
    return jsonResponse(429, { error: "Too many attempts. Please try again later." });
  }

  await store.setRosterActivePicks(env.DB, session.firmId, requestedIds);
  const reconciled = await store.reconcileRosterPauseState(env.DB, session.firmId);
  const asOf = new Date();
  // STALE-87: same freshness fields as GET /firm/licenses, since this
  // response re-serves computed next_deadline dates too.
  const freshness = dataFreshnessInfo(asOf);
  return jsonResponse(200, {
    licenses: reconciled.map((r) => toFirmLicenseJson(r, asOf)),
    data_as_of: freshness.as_of_date,
    data_stale: freshness.stale,
  });
}

/** GET /firm/licenses -- every roster row for the session's firm, sorted by
 * soonest deadline first (a null/uncomputable deadline sorts last -- there's
 * nothing more urgent to show for it). */
async function handleFirmLicensesList(request: Request, env: Env): Promise<Response> {
  const session = await requireFirmSessionWithFirm(request, env);
  if (session instanceof Response) return session;

  // PR6-B (migration 0086, 2026-10-02): reconciles paused_at against the
  // firm's current cap on every real dashboard load, not just at signup/
  // webhook time -- so an admin who logs back in after their trial lapsed
  // sees correct state immediately, without waiting for the nightly cron.
  const rows = await store.reconcileRosterPauseState(env.DB, session.firmId);
  const asOf = new Date();
  const items = rows.map((r) => toFirmLicenseJson(r, asOf));
  // Roadmap #66: "what changed since your last login" -- computed here
  // rather than a separate endpoint since this is already the one call the
  // dashboard makes on every load.
  const previousLoginAt = await store.getPreviousLoginAt(env.DB, session.firmId, session.sessionId);
  // Roadmap #144: computed here (not a separate endpoint) since this is
  // already the one call the dashboard makes on every load. demo_locked
  // firms are never prompted (caught live 2026-08-07, the prompt fired on
  // the shared demo account minutes after #144 shipped): anonymous demo
  // visitors answering NPS would pollute the only real product-feedback
  // signal this survey exists to collect.
  const npsPromptDue = !session.firm.demo_locked && store.shouldPromptNps(session.firm);
  // Referral v2 (2026-08-09): referral_code now comes only from a paid
  // invoice (handleStripeWebhook's invoice.created branch minting it via
  // store.mintReferralCode()) -- read straight off the already-loaded
  // session.firm row rather than a separate store call; a firm with no
  // paid invoice yet simply has a null code, shown as "no active code yet"
  // on the dashboard. Adversarial review finding (2026-08-09, model:
  // opus): the shared public demo account must never expose a shareable
  // referral link at all -- same Account-tab-lockdown posture demo_locked
  // already applies to every other consequential control (see demo_locked
  // in the response below). It also can't meaningfully earn a reward (no
  // real Stripe subscription), so there's nothing useful to show
  // regardless.
  const referralCode = session.firm.demo_locked ? null : session.firm.referral_code;
  const referralCodeUsesRemaining = referralCode ? Math.max(0, 10 - session.firm.referral_code_uses) : 0;
  const referralRewardCount = session.firm.demo_locked ? 0 : await store.countRewardedReferrals(env.DB, session.firmId);
  items.sort((a, b) => {
    const ad = a.next_deadline as string | null;
    const bd = b.next_deadline as string | null;
    if (ad === null && bd === null) return 0;
    if (ad === null) return 1;
    if (bd === null) return -1;
    return ad < bd ? -1 : ad > bd ? 1 : 0;
  });
  // AuditLab ST-1: every date above is derived from the same reference data
  // the write guards (checkDataFreshness()) can refuse to trust -- surface
  // its freshness here too instead of rendering it silently, since the
  // dashboard has no other signal that adding a new staff member could be
  // refused right now. (Not "Mark renewed" -- that route stays unguarded on
  // purpose, see deadline.ts's dataFreshnessInfo() docstring; the dashboard
  // banner still discloses staleness while renew keeps working.)
  const freshness = dataFreshnessInfo(asOf);
  // seat_cap (2026-08-05, Devin's dashboard-polish request #1, tier-aware
  // since the same-day paid-tiers build): the cap was invisible until a firm
  // actually hit it and got a 402 from POST /firm/licenses -- the dashboard
  // had no way to show usage against a limit nobody could see coming.
  // seatCapForFirmTier() is the SAME lookup the create route enforces below,
  // not a second hardcoded number, so the two can never drift apart.
  // Mid-trial checkout (Devin, 2026-11-12): when a plan picked now would be
  // first charged at trial end, the dashboard says so; null means checkout
  // charges at once. Partner-only (only a partner can check out), and only for
  // a firm with no paid tier. Same deferredFirstChargeAt() call as the
  // checkout route. checkout_founding_trial is read on its own, outside the
  // deferral check (AuditLab BILL-63): a founding checkout charges nothing for
  // FOUNDING_FIRM_TRIAL_DAYS, so the dashboard must not fall through to the
  // "starts billing today" line for it, whatever the trial's lead time.
  let checkoutFirstChargeAt: string | null = null;
  let checkoutFoundingTrial = false;
  if (session.role === "partner" && !firmTierByPlanTier(session.firm.plan_tier) && !session.firm.stripe_subscription_id) {
    const referralCoupon = referralCheckoutDiscountEligible(session.firm, env);
    const grant = await store.getFoundingFirmGrant(env.DB, session.firm.id);
    // Same four conditions as handleFirmBillingCheckout's foundingTrial.
    checkoutFoundingTrial =
      grant !== null &&
      grant.trial_started_at === null &&
      !session.firm.stripe_customer_id &&
      (await store.countFirmLicenses(env.DB, session.firm.id)) <= (firmTierByPlanTier(FOUNDING_FIRM_PLAN_TIER)?.seatCap ?? 0);
    checkoutFirstChargeAt = deferredFirstChargeAt(session.firm.trial_ends_at, { foundingTrial: checkoutFoundingTrial, referralCoupon });
  }
  return jsonResponse(200, {
    licenses: items,
    previous_login_at: previousLoginAt,
    nps_prompt_due: npsPromptDue,
    firm_name: session.firm.name ?? null,
    // Task #29 (2026-08-05): the Account tab's email-change form needs to
    // show what it's changing FROM. Safe to include -- this is the
    // session's own firm, the same trust boundary firm_name above already
    // crosses.
    admin_email: session.firm.admin_email,
    data_as_of: freshness.as_of_date,
    data_stale: freshness.stale,
    // PR6 round 2 (migration 0085/0086, 2026-10-02): the 14-day trial lifts
    // the seat cap to TRIAL_SEAT_CAP (35, the top named tier's cap -- not
    // unlimited, see that constant's own comment) for a firm with no paid
    // tier of its own yet (trialLiftsSeatCap() -- a firm that's already
    // subscribed gets ITS tier's own cap, trial or not). Same sentinel the
    // enforcement gate below uses, so the two can never disagree.
    seat_cap: trialLiftsSeatCap(session.firm) ? TRIAL_SEAT_CAP : seatCapForFirmTier(session.firm.plan_tier, session.firm.created_at),
    // Seats used = distinct people, not lines (seat_usage.ts, 2026-10-10): the
    // dashboard compares THIS to seat_cap, never its own roster row count.
    seat_count: computeSeatUsage(rows).people,
    trial_ends_at: session.firm.trial_ends_at,
    checkout_first_charge_at: checkoutFirstChargeAt,
    checkout_founding_trial: checkoutFoundingTrial,
    // PR6-B (migration 0086, 2026-10-02): null until the admin's first
    // explicit roster-pause pick -- the dashboard uses this (plus whether
    // any `items[].paused` is true) to decide whether to show the picker.
    active_staff_choice_at: session.firm.active_staff_choice_at,
    // Roadmap #151 Phase 4 (2026-08-10): the Roster tab's "Coverage
    // overview" rollup (coverage %, at-risk ranking, status summary) is
    // gated for a post-cutover free firm -- computed server-side and sent
    // as one boolean so the client isn't reimplementing date math, and
    // isn't itself a real access boundary (the raw per-license status/
    // next_deadline below is unconditionally sent to every tier, so any
    // client could already recompute the same rollup -- this is a UI
    // convenience gate, matching the spec's own "soft pull" framing, not
    // a hard wall like the other four #151 gates).
    dashboard_synthesis_included: hasValueLineAccess(session.firm),
    // Self-serve cancellation UI (migration 0021) reads these three to
    // decide what the Account tab's billing panel shows -- see
    // handleFirmBillingCancellationToggle()'s own docstring for why
    // cancel_at_period_end never implies a plan_tier change.
    plan_tier: session.firm.plan_tier,
    // AuditLab ROLE-4 (LOW, 2026-08-14): these two were readable by any
    // role including Staff, while the cancel/resume ACTION itself
    // (handleFirmBillingCancellationToggle above) is partner-only --
    // gated the read to match, rather than leaving billing-status fields
    // wider than the action they inform. A non-partner viewer's billing
    // panel falls back to its default "active" rendering; the Cancel/
    // Resume button already 403s for them today regardless of role, so
    // this changes what they're shown, not what they can do.
    cancel_at_period_end: session.role === "partner" ? Boolean(session.firm.cancel_at_period_end) : undefined,
    current_period_end: session.role === "partner" ? session.firm.current_period_end : undefined,
    // AuditLab BILL-66 (2026-11-12): a firm SEC-83 revoked to free keeps its
    // stripe_subscription_id, so checkout 400s already_subscribed and points at
    // Manage billing. The free-tier panel needs to know to render that button.
    // Partner-only, like the two fields above and the portal route itself.
    has_subscription: session.role === "partner" ? Boolean(session.firm.stripe_subscription_id) : undefined,
    // Account-tab lockdown (2026-08-06, reported live against the newly
    // public demo): the frontend needs this to grey out email/password/
    // billing/delete controls up front, rather than letting a demo visitor
    // fill out a form and only find out it's refused on submit.
    demo_locked: Boolean(session.firm.demo_locked),
    // migration 0045 (roadmap #11/#13/#14/#51): the Team panel needs to
    // know the CALLER's own role to decide which invite/manage controls to
    // show -- the backend is the real gate either way (every mutating
    // /firm/members/* route re-checks this itself), but rendering buttons
    // a Staff member can't use anyway is just noise, not defense-in-depth.
    role: session.role,
    member_id: session.memberId,
    // Task #19 (2026-08-06): drives the one-time post-signup feature-
    // request questionnaire prompt -- true until the firm either submits
    // it or explicitly skips it, never shown again after either.
    questionnaire_pending: session.firm.feature_questionnaire_dismissed_at === null,
    // Roadmap #28: drives the guided onboarding checklist panel -- true
    // until the firm explicitly dismisses it (it does NOT auto-dismiss on
    // completion; see migration 0030's own docstring for why).
    //
    // Orchestrator finding (2026-08-27, Oct-1 readiness): the dismissed_at
    // columns are per-firm and set-once, correct for a real firm's one
    // persistent admin/team -- but the shared demo firm isn't that. Once
    // ANY visitor dismisses either panel, it stays dismissed for every
    // later visitor forever (reseedDemoFirmRosterIfBelowFloor()/
    // reconcileDemoFirmRosterDeadlines() don't touch these columns, and
    // shouldn't -- resetting them on a timer would just as easily hide the
    // tour from a visitor mid-way through it). The demo's whole purpose is
    // first impressions for exactly the audience these two features are
    // for, so it's excluded from the dismiss check entirely rather than
    // trying to reset it on some cadence: always pending, every fresh
    // session, for the demo firm specifically. The underlying columns are
    // still written normally on a demo visitor's own skip/finish click
    // (harmless, just never consulted here), so nothing about the dismiss
    // ACTION itself changes, only whether a NEW session re-shows it.
    onboarding_checklist_pending: session.firm.demo_locked ? true : session.firm.onboarding_checklist_dismissed_at === null,
    // Roadmap #30: drives the auto-shown in-app product tour -- true until
    // the firm skips it or finishes the last step, never shown again after
    // either. A voluntary replay from the Account tab is client-side only
    // and never touches this flag. Demo-firm override: see the checklist
    // comment immediately above -- same reasoning, same exception.
    product_tour_pending: session.firm.demo_locked ? true : session.firm.product_tour_dismissed_at === null,
    // Roadmap #6: firm-level (not per-staff) peer-review due date, admin-
    // entered. Null when not tracked yet -- the client shows a "set a date"
    // prompt rather than a deadline in that case.
    peer_review_due_date: session.firm.peer_review_due_date,
    // Roadmap #19: optional reply-to for reminder emails sent to this
    // firm's tracked staff. Null when not set -- reminders keep their
    // existing (no explicit Reply-To) behavior.
    reply_to_email: session.firm.reply_to_email,
    // Roadmap #23: which of the 6 fixed escalation points this firm's
    // tracked staff receive. Null (parsed here, not just passed through)
    // means every threshold -- the client shouldn't have to know that a
    // raw-null column value means "everything" versus re-deriving that
    // itself.
    reminder_thresholds: session.firm.reminder_thresholds ? JSON.parse(session.firm.reminder_thresholds) : null,
    // Roadmap #9/#319: opt-out, defaults true -- see migration 0050's own
    // docstring for why on-by-default is the deliberate call here.
    rule_change_alerts_enabled: session.firm.rule_change_alerts_enabled !== 0,
    // Roadmap #151 Phase 5: same opt-out shape, defaults true -- see
    // migration 0061's own docstring.
    admin_digest_enabled: session.firm.admin_digest_enabled !== 0,
    // Roadmap #20: connection status only -- slack_webhook_url and the
    // encrypted access token are NEVER serialized to the client, same
    // posture as password_hash. team/channel names are just display copy
    // ("Connected to #general in Acme Co"), not secrets.
    slack_connected: session.firm.slack_webhook_url !== null,
    slack_team_name: session.firm.slack_team_name,
    slack_channel_name: session.firm.slack_channel_name,
    // Roadmap #21: same "connection status only, never the URL itself"
    // posture as the Slack fields above.
    teams_connected: session.firm.teams_webhook_url !== null,
    // Roadmap #31: the full shareable link, built server-side (same
    // staticSiteAbsoluteBaseUrl() the billing checkout redirect uses)
    // rather than have the client assemble it from a bare code. Null for
    // a demo_locked session -- see referralCode's own comment above.
    referral_link: referralCode ? `${staticSiteAbsoluteBaseUrl(env)}/for-firms/?ref=${encodeURIComponent(referralCode)}` : null,
    // Referral v2: how many of this code's 10 uses are left -- 0 when
    // referralCode is null (nothing to show a use-count for).
    referral_code_uses_remaining: referralCodeUsesRemaining,
    // Rewarded referrals only (not raw signups) -- see
    // countRewardedReferrals()'s own docstring for why.
    referral_reward_count: referralRewardCount,
  });
}

/** GET /firm/activity -- durable Recent Activity feed (Task #26, migration
 * 0025). Same read-gate as GET /firm/licenses -- a lapsed/pilot-expired firm
 * shouldn't see a working panel here either. Capped at 20 -- the dashboard
 * panel itself only ever renders the newest 6, but a small buffer avoids a
 * pointless re-fetch just because a couple of the newest 6 happen to filter
 * out client-side for some future reason. */
async function handleFirmActivityList(request: Request, env: Env): Promise<Response> {
  const session = await requireFirmSessionWithFirm(request, env);
  if (session instanceof Response) return session;

  const events = await store.listRecentActivity(env.DB, session.firmId, 20);
  return jsonResponse(200, {
    events: events.map((e) => ({
      id: e.id,
      staff_label: e.staff_label,
      email: e.email,
      event_type: e.event_type,
      created_at: e.created_at,
    })),
  });
}

/** GET /firm/audit-trail -- roadmap #8, the full "reasonable process"
 * export: EVERY roster event (activity_log, uncapped, unlike the small
 * Recent Activity panel's own 20-item cap) plus every real reminder-send
 * date (reminder_log, migration 0035), including every colleague's email
 * address. AuditLab ROLE-5 (LOW-MEDIUM, 2026-08-14, Devin's call): this was
 * session-only (any role including Staff), the one firm-wide export left
 * ungated while 29 other handlers already restrict to partner/
 * office_manager -- its own docstring addressed firm-status ("a lapsed
 * firm shouldn't get a working export"), never member role. Gated to match
 * the dominant pattern. Staff names are resolved from the CURRENT roster
 * where possible (a removed staffer's activity_log rows already carry
 * their own snapshot label/email, matching that table's own "outlive the
 * row it describes" design). */
async function handleAuditTrail(request: Request, env: Env): Promise<Response> {
  const session = await requireFirmRole(request, env, "partner", "office_manager");
  if (session instanceof Response) return session;

  const [activity, reminders, licenses, attestations] = await Promise.all([
    store.listActivityLogForFirm(env.DB, session.firmId),
    store.listReminderLogForFirm(env.DB, session.firmId),
    store.listFirmLicenses(env.DB, session.firmId),
    // Roadmap #304 (2026-08-31): the "who reviewed/attested a license's
    // status" third leg of this export, distinct from activity (roster
    // events) and reminders (send dates) above.
    store.listComplianceAttestationsForFirm(env.DB, session.firmId),
  ]);

  const staffById = new Map(licenses.map((l) => [l.id, l.staff_label || l.email]));

  return jsonResponse(200, {
    activity: activity.map((e) => ({
      id: e.id,
      staff_label: e.staff_label,
      email: e.email,
      event_type: e.event_type,
      created_at: e.created_at,
    })),
    reminders: reminders.map((r) => ({
      id: r.id,
      subscriber_id: r.subscriber_id,
      // Falls back to "Removed staff member" for a subscriber this firm no
      // longer has active -- same fallback label drRenderCpeRecent() already
      // uses client-side for the identical situation.
      staff_label: staffById.get(r.subscriber_id) || "Removed staff member",
      threshold_days: r.threshold_days,
      sent_at: r.sent_at,
    })),
    attestations: attestations.map((a) => ({
      id: a.id,
      subscriber_id: a.subscriber_id,
      staff_label: a.staff_label || staffById.get(a.subscriber_id) || "Removed staff member",
      attested_by_name: a.attested_by_name,
      attested_by_email: a.attested_by_email,
      signature_text: a.signature_text,
      statement: a.statement,
      created_at: a.created_at,
    })),
  });
}

const MAX_QUESTIONNAIRE_FEATURES = 20;
const MAX_QUESTIONNAIRE_FEATURE_LEN = 100;
const MAX_QUESTIONNAIRE_OTHER_LEN = 1000;

/** POST /firm/questionnaire -- body: `selected_features` (array of
 * strings), `other_text` (optional). Task #19 (2026-08-06): the post-signup
 * feature-request prompt. Not validated against feature_ideas' exact id
 * list -- this is free-text-adjacent feedback for a human (Devin) to read,
 * not something that grants access to anything, so a loose length/count
 * cap is the right amount of validation, not an exact-match gate that
 * would just break the moment the checkbox list changes. */
async function handleFirmQuestionnaireSubmit(request: Request, env: Env): Promise<Response> {
  // ROLE-2 -- same fix/reasoning as handleNpsResponse() above: this write
  // is firm-wide (not per-member) and the UI doesn't offer it to Staff.
  const session = await requireFirmRole(request, env, "partner", "office_manager");
  if (session instanceof Response) return session;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  // AuditLab DEMO-3 (LOW, 2026-08-06): a demo visitor's submit/dismiss must
  // never persist to the SHARED demo row (one visitor's action degrading
  // the next visitor's experience -- and a demo submit would be fake
  // feature-request data anyway). ok:true, not 403: the visitor's own modal
  // still closes normally for their visit; the write just never lands.
  if (session.firm.demo_locked) {
    return jsonResponse(200, { ok: true });
  }

  const parsed = await readFirmLicenseJsonBody(request);
  if (parsed instanceof Response) return parsed;
  const body = parsed as Record<string, unknown>;

  const rawFeatures = Array.isArray(body.selected_features) ? body.selected_features : [];
  if (rawFeatures.length > MAX_QUESTIONNAIRE_FEATURES) {
    return jsonResponse(400, { error: "Too many selections." });
  }
  const selectedFeatures: string[] = [];
  for (const f of rawFeatures) {
    if (typeof f !== "string" || f.length === 0 || f.length > MAX_QUESTIONNAIRE_FEATURE_LEN || hasControlChars(f)) {
      return jsonResponse(400, { error: "Invalid selection." });
    }
    selectedFeatures.push(f);
  }
  const otherText = sanitizeFreeText(typeof body.other_text === "string" ? body.other_text : null, MAX_QUESTIONNAIRE_OTHER_LEN);

  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  // AuditLab SEC-1 (2026-08-07): was missing on this and 6 sibling
  // endpoints, contradicting the /security/ page's own claim.
  const allowed = await checkRateLimit(env.DB, session.firmId, "firm_questionnaire_submit", RATE_LIMIT_FIRM_DISMISS);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many attempts. Please try again later." });
  }

  await store.submitFeatureQuestionnaire(env.DB, session.firmId, selectedFeatures, otherText);
  return jsonResponse(200, { ok: true });
}

/** POST /firm/questionnaire/dismiss -- skip without answering. Idempotent:
 * a firm that already dismissed (submitted or previously skipped) just
 * gets ok:true again, never an error. */
async function handleFirmQuestionnaireDismiss(request: Request, env: Env): Promise<Response> {
  // ROLE-2 -- same fix/reasoning as handleFirmQuestionnaireSubmit() above.
  const session = await requireFirmRole(request, env, "partner", "office_manager");
  if (session instanceof Response) return session;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  // AuditLab SEC-1 (2026-08-07).
  const allowed = await checkRateLimit(env.DB, session.firmId, "firm_questionnaire_dismiss", RATE_LIMIT_FIRM_DISMISS);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many attempts. Please try again later." });
  }

  // AuditLab DEMO-3 -- see handleFirmQuestionnaireSubmit's own comment.
  if (session.firm.demo_locked) {
    return jsonResponse(200, { ok: true });
  }

  await store.dismissFeatureQuestionnaire(env.DB, session.firmId);
  return jsonResponse(200, { ok: true });
}

/** POST /firm/onboarding-checklist/dismiss -- roadmap #28. Same shape as
 * handleFirmQuestionnaireDismiss just above (idempotent, session-gated). */
async function handleOnboardingChecklistDismiss(request: Request, env: Env): Promise<Response> {
  // ROLE-2 -- was session-only: a Staff account's dismissal permanently
  // suppressed the Partner's own onboarding checklist (a firm-wide flag,
  // not per-member). Same fix as the sibling dismiss handlers above.
  const session = await requireFirmRole(request, env, "partner", "office_manager");
  if (session instanceof Response) return session;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  // AuditLab SEC-1 (2026-08-07).
  const allowed = await checkRateLimit(env.DB, session.firmId, "firm_onboarding_checklist_dismiss", RATE_LIMIT_FIRM_DISMISS);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many attempts. Please try again later." });
  }

  // AuditLab DEMO-3 -- see handleFirmQuestionnaireSubmit's own comment.
  if (session.firm.demo_locked) {
    return jsonResponse(200, { ok: true });
  }

  await store.dismissOnboardingChecklist(env.DB, session.firmId);
  return jsonResponse(200, { ok: true });
}

/** POST /firm/product-tour/dismiss -- roadmap #30. Same shape as
 * handleOnboardingChecklistDismiss just above (idempotent, session-gated). */
async function handleProductTourDismiss(request: Request, env: Env): Promise<Response> {
  // ROLE-2 -- same fix/reasoning as handleOnboardingChecklistDismiss() above.
  const session = await requireFirmRole(request, env, "partner", "office_manager");
  if (session instanceof Response) return session;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  // AuditLab SEC-1 (2026-08-07).
  const allowed = await checkRateLimit(env.DB, session.firmId, "firm_product_tour_dismiss", RATE_LIMIT_FIRM_DISMISS);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many attempts. Please try again later." });
  }

  // AuditLab DEMO-3 -- see handleFirmQuestionnaireSubmit's own comment.
  if (session.firm.demo_locked) {
    return jsonResponse(200, { ok: true });
  }

  await store.dismissProductTour(env.DB, session.firmId);
  return jsonResponse(200, { ok: true });
}

/** PATCH /firm/peer-review -- sets or clears the firm's own next peer-
 * review due date (roadmap #6, migration 0033). Body: { due_date: "YYYY-
 * MM-DD" | null }. Firm-level, not per-staff -- no subscriber id involved.
 * Same strict-ISO-date validation every per-staff deadline field already
 * uses (parseStrictIsoDate), so this can't silently store an unparseable
 * string that would break drDaysUntil()/drFormatDeadline() downstream. */
async function handlePeerReviewSet(request: Request, env: Env): Promise<Response> {
  // migration 0045 (roadmap #11/#13/#14): firm-level setting, same tier as
  // roster mutations -- Staff stays read-only.
  const session = await requireFirmRole(request, env, "partner", "office_manager");
  if (session instanceof Response) return session;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  let body: Record<string, unknown>;
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) return jsonResponse(400, { error: "Request too large." });
    body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }

  const dueDateRaw = typeof body.due_date === "string" ? body.due_date.trim() : "";
  if (body.due_date !== null && !parseStrictIsoDate(dueDateRaw)) {
    return jsonResponse(400, { error: "Please enter a valid date." });
  }

  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  const allowed = await checkRateLimit(env.DB, session.firmId, "firm_peer_review_set", RATE_LIMIT_FIRM_PEER_REVIEW_SET);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many changes today. Please try again in 24 hours." });
  }

  if (body.due_date === null) {
    // AuditLab DEMO-3 class -- see handleFirmQuestionnaireSubmit's own
    // comment. Missed on this and the 4 sibling firm-setting routes below
    // (unlike the nag-dismiss routes, these persist to the SHARED demo
    // firm row, so one demo visitor's change would outlive their session
    // and greet the next visitor). Echo the requested value back rather
    // than a bare ok:true -- the caller's own UI reflects the change for
    // their visit, but nothing lands in the shared row.
    if (session.firm.demo_locked) {
      return jsonResponse(200, { peer_review_due_date: null });
    }
    await store.setPeerReviewDueDate(env.DB, session.firmId, null);
    return jsonResponse(200, { peer_review_due_date: null });
  }

  if (session.firm.demo_locked) {
    return jsonResponse(200, { peer_review_due_date: dueDateRaw });
  }
  await store.setPeerReviewDueDate(env.DB, session.firmId, dueDateRaw);
  return jsonResponse(200, { peer_review_due_date: dueDateRaw });
}

/** PATCH /firm/reply-to -- sets or clears the firm's own reply-to address
 * for reminder emails sent to its tracked staff (roadmap #19, migration
 * 0038). Body: { email: string | null }. Firm-level, same shape as
 * handlePeerReviewSet() above -- deliberately does NOT touch the sending
 * domain/from-address (still noreply@deadline-radar.com, still
 * DeadlineRadar's own CAN-SPAM footer) -- only the Reply-To header on
 * reminders this firm's staff receive. */
async function handleReplyToSet(request: Request, env: Env): Promise<Response> {
  // migration 0045 (roadmap #11/#13/#14): firm-level setting -- Staff
  // stays read-only.
  const session = await requireFirmRole(request, env, "partner", "office_manager");
  if (session instanceof Response) return session;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  let body: Record<string, unknown>;
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) return jsonResponse(400, { error: "Request too large." });
    body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }

  const emailRaw = typeof body.email === "string" ? body.email.trim() : "";
  if (body.email !== null && !isValidEmail(emailRaw)) {
    return jsonResponse(400, { error: "That doesn't look like a valid email address." });
  }

  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  const allowed = await checkRateLimit(env.DB, session.firmId, "firm_reply_to_set", RATE_LIMIT_FIRM_REPLY_TO_SET);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many changes today. Please try again in 24 hours." });
  }

  if (body.email === null) {
    // AuditLab DEMO-3 class -- see handlePeerReviewSet's own comment just
    // above for why this and the other firm-setting routes needed it too.
    if (session.firm.demo_locked) {
      return jsonResponse(200, { reply_to_email: null });
    }
    await store.setReplyToEmail(env.DB, session.firmId, null);
    return jsonResponse(200, { reply_to_email: null });
  }

  if (session.firm.demo_locked) {
    return jsonResponse(200, { reply_to_email: emailRaw });
  }
  await store.setReplyToEmail(env.DB, session.firmId, emailRaw);
  return jsonResponse(200, { reply_to_email: emailRaw });
}

/** PATCH /firm/reminder-cadence -- sets or clears which of the 6 fixed
 * escalation points (roadmap #23, migration 0039) this firm's tracked staff
 * receive. Body: { thresholds: number[] | null }. See migration 0039's own
 * docstring for why this is a subset of a fixed set, not arbitrary values. */
async function handleReminderCadenceSet(request: Request, env: Env): Promise<Response> {
  // migration 0045 (roadmap #11/#13/#14): firm-level setting -- Staff
  // stays read-only, same as handlePeerReviewSet().
  const session = await requireFirmRole(request, env, "partner", "office_manager");
  if (session instanceof Response) return session;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  let body: Record<string, unknown>;
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) return jsonResponse(400, { error: "Request too large." });
    body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }

  const parsed = body.thresholds === null ? null : parseReminderThresholds(body.thresholds);
  if (body.thresholds !== null && !parsed) {
    return jsonResponse(400, { error: "Please choose at least one valid reminder timing." });
  }

  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  const allowed = await checkRateLimit(env.DB, session.firmId, "firm_reminder_cadence_set", RATE_LIMIT_FIRM_REMINDER_CADENCE_SET);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many changes today. Please try again in 24 hours." });
  }

  if (parsed === null) {
    // AuditLab DEMO-3 class -- see handlePeerReviewSet's own comment.
    if (session.firm.demo_locked) {
      return jsonResponse(200, { reminder_thresholds: null });
    }
    await store.setReminderThresholds(env.DB, session.firmId, null);
    return jsonResponse(200, { reminder_thresholds: null });
  }

  if (session.firm.demo_locked) {
    return jsonResponse(200, { reminder_thresholds: parsed });
  }
  const asJson = JSON.stringify(parsed);
  await store.setReminderThresholds(env.DB, session.firmId, asJson);
  return jsonResponse(200, { reminder_thresholds: parsed });
}

/** PATCH /firm/rule-change-alerts -- roadmap #9/#319. Body: { enabled:
 * boolean }. Toggles the opt-out, on-by-default proactive alert setting --
 * see migration 0050's own docstring for why it defaults on. */
async function handleRuleChangeAlertsSet(request: Request, env: Env): Promise<Response> {
  const session = await requireFirmRole(request, env, "partner", "office_manager");
  if (session instanceof Response) return session;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  let body: Record<string, unknown>;
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) return jsonResponse(400, { error: "Request too large." });
    body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }

  if (typeof body.enabled !== "boolean") {
    return jsonResponse(400, { error: "Missing or invalid 'enabled' value." });
  }

  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  const allowed = await checkRateLimit(env.DB, session.firmId, "firm_rule_change_alerts_set", RATE_LIMIT_FIRM_RULE_CHANGE_ALERTS_SET);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many changes today. Please try again in 24 hours." });
  }

  // AuditLab DEMO-3 class -- see handlePeerReviewSet's own comment.
  if (session.firm.demo_locked) {
    return jsonResponse(200, { rule_change_alerts_enabled: body.enabled });
  }
  await store.setFirmRuleChangeAlertsEnabled(env.DB, session.firmId, body.enabled);
  return jsonResponse(200, { rule_change_alerts_enabled: body.enabled });
}

/** PATCH /firm/admin-digest -- roadmap #151 Phase 5. Body: { enabled:
 * boolean }. Toggles the opt-out, on-by-default firm-wide digest setting --
 * see migration 0061's own docstring for why it defaults on. Same shape as
 * handleRuleChangeAlertsSet() above -- always available to toggle
 * regardless of the firm's own #151 entitlement, same as every other
 * account preference in this codebase; the practical effect is simply null
 * for an ungated firm until it becomes eligible (a real paid tier, or the
 * cutover grandfather), since runAdminDigestAlertPass() checks
 * hasValueLineAccess() independently at send time. */
async function handleAdminDigestSet(request: Request, env: Env): Promise<Response> {
  const session = await requireFirmRole(request, env, "partner", "office_manager");
  if (session instanceof Response) return session;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  let body: Record<string, unknown>;
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) return jsonResponse(400, { error: "Request too large." });
    body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }

  if (typeof body.enabled !== "boolean") {
    return jsonResponse(400, { error: "Missing or invalid 'enabled' value." });
  }

  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  const allowed = await checkRateLimit(env.DB, session.firmId, "firm_admin_digest_set", RATE_LIMIT_FIRM_ADMIN_DIGEST_SET);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many changes today. Please try again in 24 hours." });
  }

  // AuditLab DEMO-3 class -- see handlePeerReviewSet's own comment.
  if (session.firm.demo_locked) {
    return jsonResponse(200, { admin_digest_enabled: body.enabled });
  }
  await store.setFirmAdminDigestEnabled(env.DB, session.firmId, body.enabled);
  return jsonResponse(200, { admin_digest_enabled: body.enabled });
}

// ---------------------------------------------------------------------------
// Slack integration (2026-08-08, roadmap #20). "Add to Slack" (incoming-
// webhook scope). Unlike handleOauthStart()/handleOauthCallback() above
// (SSO sign-in, which ESTABLISH identity), this is "connect an integration
// to an ALREADY-authenticated account" -- a firm session is required at
// BOTH the start and callback routes, and store.createOauthState()/
// consumeOauthState() (already provider-agnostic) is reused purely for its
// CSRF/replay protection, not to carry firm identity through the OAuth
// state itself.
// ---------------------------------------------------------------------------

function slackDashboardAccountUrl(env: Env): string {
  return `${env.STATIC_SITE_BASE_URL || ""}/firm-dashboard/#account`;
}

function slackRedirectUri(env: Env): string {
  return `${actionBaseUrl(env)}/firm/integrations/slack/callback`;
}

/** Plain 302 via a Location header, NOT Response.redirect() -- that static
 * method requires an absolute URL and throws on the relative one
 * dashboardUrl can be when STATIC_SITE_BASE_URL is unset (e.g. in tests),
 * same reason every other redirect in this file already uses this shape. */
function redirectTo(location: string): Response {
  return new Response(null, { status: 302, headers: { Location: location, "Cache-Control": "no-store" } });
}

/**
 * GET /firm/integrations/slack/connect -- starts the handshake. Reached via
 * a plain <a href> link from the dashboard (a real top-level navigation,
 * not a fetch) -- same reasoning handleOauthStart() above skips
 * originAllowed(): a forced-navigation CSRF here can only bind an OAuth
 * state to the VICTIM's own browser session (completing it still requires
 * that same session's cookie), never hand a connection to an attacker.
 */
async function handleFirmSlackConnectStart(request: Request, env: Env): Promise<Response> {
  if (!env.SLACK_OAUTH_CLIENT_ID || !env.SLACK_OAUTH_CLIENT_SECRET) {
    return errorPage(404, "Not found.");
  }
  const session = await requireFirmRole(request, env, "partner", "office_manager");
  if (session instanceof Response) return session;

  // Adversarial review (2026-08-09, model: opus, /firm/demo-login review):
  // connecting Slack would store a REAL, attacker-controlled webhook URL
  // (a live bearer credential -- see AuditLab SLACK-1's own comment below)
  // against the shared demo account, letting a stranger receive whatever
  // the demo could be made to post. Same "every consequential action
  // blocked" posture as billing/SSO/2FA already have for this account.
  if (session.firm.demo_locked) {
    return errorPage(400, "Slack isn't available on this shared demo account.");
  }

  // Roadmap #151 Phase 3 (2026-08-10): multi-channel alerts move behind the
  // paid tier for new signups -- existing free firms keep it via the
  // grandfather check. This is defense LAYER 1 (stops new connections);
  // layer 2 is the send-time check in runSlackAlertPass() (scheduler.ts),
  // needed because downgrading after connecting never clears
  // slack_webhook_url on its own.
  if (!hasValueLineAccess(session.firm)) {
    const access = checkPaidFeatureAccess(session.firm);
    return errorPage(403, paidFeatureDenialMessage(access.allowed ? "tier_not_paid" : access.reason), {
      href: "/firm-dashboard/#account",
      text: "See plans",
    });
  }

  const allowed = await checkRateLimit(env.DB, session.firmId, "firm_slack_connect", RATE_LIMIT_FIRM_SLACK_CONNECT);
  if (!allowed) return errorPage(429, "Too many requests today. Please try again in 24 hours.");

  try {
    await store.deleteExpiredOauthStates(env.DB);
  } catch {
    // Housekeeping must never block a connect attempt.
  }

  const { rawState, rawBrowserBinding } = await store.createOauthState(env.DB, "slack");
  const authorizeUrl = buildSlackAuthorizeUrl(env.SLACK_OAUTH_CLIENT_ID, slackRedirectUri(env), rawState);

  return new Response(null, {
    status: 302,
    headers: {
      Location: authorizeUrl,
      "Cache-Control": "no-store",
      "Set-Cookie": oauthHandshakeSetCookieHeader(rawBrowserBinding),
    },
  });
}

/**
 * GET /firm/integrations/slack/callback -- completes the handshake. `state`
 * is consumed BEFORE the code is exchanged, same replay-prevention ordering
 * as handleOauthCallback() above. Every failure path redirects back to the
 * dashboard's Account tab with a `slack_connect_failed` reason rather than a
 * bare error page -- the admin is mid-dashboard-flow, not on a standalone
 * auth page.
 */
async function handleFirmSlackConnectCallback(request: Request, env: Env): Promise<Response> {
  const dashboardUrl = slackDashboardAccountUrl(env);
  if (!env.SLACK_OAUTH_CLIENT_ID || !env.SLACK_OAUTH_CLIENT_SECRET) {
    return errorPage(404, "Not found.");
  }
  const session = await requireFirmRole(request, env, "partner", "office_manager");
  if (session instanceof Response) return session;

  // Defense-in-depth alongside the same check in handleFirmSlackConnectStart
  // above -- this is the step that actually PERSISTS the webhook credential.
  if (session.firm.demo_locked) {
    return redirectTo(`${dashboardUrl}?slack_connect_failed=not_configured`);
  }

  // Roadmap #151 Phase 3 (2026-08-10): defense-in-depth alongside the same
  // check in handleFirmSlackConnectStart above -- this is the step that
  // actually PERSISTS the webhook credential, same "check again at the
  // step that matters" posture the demo_locked check just above already
  // uses for this exact function.
  if (!hasValueLineAccess(session.firm)) {
    return redirectTo(`${dashboardUrl}?slack_connect_failed=paid_plan_required`);
  }

  const url = new URL(request.url);
  if (url.searchParams.get("error")) {
    return redirectTo(`${dashboardUrl}?slack_connect_failed=declined`);
  }
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (!code || !state) {
    return redirectTo(`${dashboardUrl}?slack_connect_failed=invalid`);
  }

  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  const allowed = await checkRateLimit(env.DB, session.firmId, "firm_slack_connect", RATE_LIMIT_FIRM_SLACK_CONNECT);
  if (!allowed) return errorPage(429, "Too many requests today. Please try again in 24 hours.");

  const browserBinding = getCookie(request, OAUTH_HANDSHAKE_COOKIE_NAME);
  const consumed = await store.consumeOauthState(env.DB, state, browserBinding);
  if (!consumed || consumed.provider !== "slack") {
    return redirectTo(`${dashboardUrl}?slack_connect_failed=invalid`);
  }

  const result = await exchangeSlackCode({
    clientId: env.SLACK_OAUTH_CLIENT_ID,
    clientSecret: env.SLACK_OAUTH_CLIENT_SECRET,
    code,
    redirectUri: slackRedirectUri(env),
  });
  if (!result.ok) {
    return redirectTo(`${dashboardUrl}?slack_connect_failed=exchange`);
  }

  // AuditLab SLACK-1 (2026-08-09): the webhook URL is a live bearer
  // credential (possession alone posts to that channel) -- unlike the
  // access token above, there's no safe degraded mode for it, so connect
  // now fails closed if the encryption key isn't configured, same
  // "unconfigured is invisible" posture applied one layer earlier.
  if (!env.TOTP_ENCRYPTION_KEY) {
    return redirectTo(`${dashboardUrl}?slack_connect_failed=not_configured`);
  }
  const webhookEnc = await encryptSecretAesGcm(result.webhookUrl, session.firmId, env.TOTP_ENCRYPTION_KEY);

  // Degrades gracefully -- see SetFirmSlackIntegrationInput's own docstring
  // for why a missing access token only affects disconnect's best-effort
  // revoke, never the core alert-posting feature (which only ever needs
  // the webhook URL above, not this token).
  const accessTokenEnc = await encryptSecretAesGcm(result.accessToken, session.firmId, env.TOTP_ENCRYPTION_KEY);

  await store.setFirmSlackIntegration(env.DB, session.firmId, {
    webhookUrlEncrypted: webhookEnc.ciphertextBase64,
    webhookUrlIv: webhookEnc.ivBase64,
    accessTokenEncrypted: accessTokenEnc.ciphertextBase64,
    accessTokenIv: accessTokenEnc.ivBase64,
    teamName: result.teamName,
    channelName: result.channelName,
  });

  return redirectTo(`${dashboardUrl}?slack_connected=1`);
}

/** POST /firm/integrations/slack/disconnect. Best-effort token revocation
 * before clearing local storage -- see revokeSlackToken()'s own docstring
 * for why disconnect must succeed locally regardless of whether the Slack
 * API call itself succeeds. */
async function handleFirmSlackDisconnect(request: Request, env: Env): Promise<Response> {
  const session = await requireFirmRole(request, env, "partner", "office_manager");
  if (session instanceof Response) return session;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  // Adversarial review (2026-08-09, model: opus, /firm/demo-login review):
  // the shared demo account never has a real Slack connection to begin
  // with (connect is refused above), but this closes the class
  // consistently rather than relying on that alone.
  if (session.firm.demo_locked) {
    return jsonResponse(400, { error: "This isn't available on the shared demo account." });
  }

  const allowed = await checkRateLimit(env.DB, session.firmId, "firm_slack_disconnect", RATE_LIMIT_FIRM_SLACK_DISCONNECT);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many changes today. Please try again in 24 hours." });
  }

  if (session.firm.slack_access_token_encrypted && session.firm.slack_access_token_iv && env.TOTP_ENCRYPTION_KEY) {
    const token = await decryptSecretAesGcm(
      session.firm.slack_access_token_encrypted,
      session.firm.slack_access_token_iv,
      session.firmId,
      env.TOTP_ENCRYPTION_KEY
    );
    if (token) await revokeSlackToken(token);
  }

  await store.clearFirmSlackIntegration(env.DB, session.firmId);
  return jsonResponse(200, { slack_connected: false });
}

/**
 * PATCH /firm/integrations/teams -- roadmap #21. Body: { webhook_url: string
 * | null }. Unlike Slack, there's no OAuth flow -- the firm admin creates a
 * Workflow inside their own Teams client and pastes the resulting URL here
 * (see generate.py's panel copy for the exact manual steps). null clears
 * it, same convention as handleReplyToSet()'s own email field. A value that
 * fails isTeamsWebhookUrl()'s SSRF-guard allowlist is a 400, never a silent
 * no-op or a stored-but-unusable value.
 */
async function handleFirmTeamsWebhookSet(request: Request, env: Env): Promise<Response> {
  const session = await requireFirmRole(request, env, "partner", "office_manager");
  if (session instanceof Response) return session;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  // Adversarial review (2026-08-09, model: opus, /firm/demo-login review):
  // same "real bearer credential, shared public account" reasoning as
  // Slack connect above -- a manually-pasted Teams webhook is just as real
  // a credential as an OAuth one.
  if (session.firm.demo_locked) {
    return jsonResponse(400, { error: "This isn't available on the shared demo account." });
  }

  let body: Record<string, unknown>;
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) return jsonResponse(400, { error: "Request too large." });
    body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }

  const clearing = body.webhook_url === null;

  // Roadmap #151 Phase 3 (2026-08-10): only gates SETTING a real webhook --
  // clearing one (below) is always allowed, same "turning a paid feature
  // off is never itself gated" posture the rest of this codebase uses.
  // Layer 1 of 2 (send-time in runTeamsAlertPass is layer 2, closing the
  // downgrade-after-connect gap) -- see requireFirmSessionAndPaidTier's own
  // docstring for the parallel Map/PPC precedent this mirrors. Both layers
  // are TIER gates: the URL itself is vetted only by isTeamsWebhookUrl()
  // below, never re-checked at send time (SSRF-2 -- see teams.ts).
  const valueLineDenial = clearing ? null : valueLineDenialResponse(session.firm);
  if (valueLineDenial) return valueLineDenial;

  const webhookUrlRaw = typeof body.webhook_url === "string" ? body.webhook_url.trim() : "";
  if (!clearing && !isTeamsWebhookUrl(webhookUrlRaw)) {
    return jsonResponse(400, { error: "That doesn't look like a Teams workflow webhook URL. Please check it and try again." });
  }

  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  const allowed = await checkRateLimit(env.DB, session.firmId, "firm_teams_webhook_set", RATE_LIMIT_FIRM_TEAMS_SET);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many changes today. Please try again in 24 hours." });
  }

  if (clearing) {
    await store.clearFirmTeamsWebhook(env.DB, session.firmId);
    return jsonResponse(200, { teams_connected: false });
  }

  // AuditLab SLACK-1 (extends to Teams, 2026-08-09): this webhook URL is
  // the ONLY credential Teams has at all (no OAuth token) -- fail closed
  // rather than ever storing it plaintext, same posture as Slack's own
  // connect callback now has.
  if (!env.TOTP_ENCRYPTION_KEY) {
    return jsonResponse(503, { error: "Teams integration isn't available right now. Please try again later." });
  }
  const webhookEnc = await encryptSecretAesGcm(webhookUrlRaw, session.firmId, env.TOTP_ENCRYPTION_KEY);
  await store.setFirmTeamsWebhook(env.DB, session.firmId, webhookEnc.ciphertextBase64, webhookEnc.ivBase64);
  return jsonResponse(200, { teams_connected: true });
}

/**
 * POST /firm/nps -- roadmap #144, the 1-question NPS micro-survey. Score
 * must be a whole number 0-10 (standard NPS scale); anything else is
 * rejected rather than silently clamped, since a malformed score would
 * poison real aggregate signal that isn't worth much to begin with without
 * clean data.
 */
async function handleNpsResponse(request: Request, env: Env): Promise<Response> {
  // ROLE-2 (AuditLab, 2026-08-07, orchestrator-approved 2026-08-21): this
  // was session-only, no role check -- a Staff account could burn the
  // firm's 90-day NPS cooldown (firm-wide, not per-member), a write the UI
  // doesn't offer them. Same "partner"/"office_manager" split every other
  // firm-write endpoint uses; Staff keeps read access to everything, this
  // one write moves to admin roles only.
  const session = await requireFirmRole(request, env, "partner", "office_manager");
  if (session instanceof Response) return session;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  let body: Record<string, unknown>;
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) return jsonResponse(400, { error: "Request too large." });
    body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }

  const score = typeof body.score === "number" ? body.score : NaN;
  if (!Number.isInteger(score) || score < 0 || score > 10) {
    return jsonResponse(400, { error: "Please choose a score from 0 to 10." });
  }

  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  const allowed = await checkRateLimit(env.DB, session.firmId, "firm_nps", RATE_LIMIT_FIRM_NPS);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many attempts. Please try again later." });
  }

  // AuditLab DEMO-3 class (2026-08-07): nps_prompt_due already suppresses
  // the PROMPT for demo firms, but a direct POST could still record a demo
  // visitor's score -- the exact data pollution that suppression exists to
  // prevent. Same silent-ok posture as the dismiss endpoints.
  if (session.firm.demo_locked) {
    return jsonResponse(200, { ok: true });
  }

  await store.recordNpsResponse(env.DB, session.firmId, score);
  return jsonResponse(200, { ok: true });
}

/** POST /firm/nps/dismiss -- resets the same cooldown as a real response,
 * without recording a score. See store.shouldPromptNps()'s own docstring. */
async function handleNpsDismiss(request: Request, env: Env): Promise<Response> {
  // ROLE-2 -- same fix and reasoning as handleNpsResponse() above (this
  // resets the identical firm-wide cooldown).
  const session = await requireFirmRole(request, env, "partner", "office_manager");
  if (session instanceof Response) return session;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  const allowed = await checkRateLimit(env.DB, session.firmId, "firm_nps_dismiss", RATE_LIMIT_FIRM_NPS);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many attempts. Please try again later." });
  }

  // AuditLab DEMO-3 class -- see handleNpsResponse's own comment.
  if (session.firm.demo_locked) {
    return jsonResponse(200, { ok: true });
  }

  await store.recordNpsPromptDismissed(env.DB, session.firmId);
  return jsonResponse(200, { ok: true });
}

/**
 * POST /firm/testimonial -- roadmap #312, chained off a promoter-tier NPS
 * score client-side (the frontend only ever offers this after a >=9
 * response -- server-side accepts it independent of that, same
 * trust-the-caller posture as every other write route in this file, since
 * there's no meaningful abuse vector in submitting a private quote).
 * Never auto-published -- see store.recordTestimonial()'s own docstring.
 */
async function handleTestimonialSubmit(request: Request, env: Env): Promise<Response> {
  const session = await requireFirmSessionWithFirm(request, env);
  if (session instanceof Response) return session;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  let body: Record<string, unknown>;
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) return jsonResponse(400, { error: "Request too large." });
    body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }

  const quoteText = sanitizeFreeText(typeof body.quote_text === "string" ? body.quote_text : null, MAX_TESTIMONIAL_LEN);
  if (!quoteText) {
    return jsonResponse(400, { error: "Please enter a quote before submitting." });
  }
  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  const allowed = await checkRateLimit(env.DB, session.firmId, "firm_testimonial", RATE_LIMIT_FIRM_TESTIMONIAL);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many attempts. Please try again later." });
  }

  const canPublish = body.can_publish === true;

  // AuditLab DEMO-3 class -- a demo visitor's "testimonial" is not a real
  // firm's quote; see handleNpsResponse's own comment.
  if (session.firm.demo_locked) {
    return jsonResponse(200, { ok: true });
  }

  await store.recordTestimonial(env.DB, session.firmId, quoteText, canPublish);
  return jsonResponse(200, { ok: true });
}

/** GET /firm/calendar.ics -- static, one-time roster export (2026-08-06,
 * off Devin's live Calendar-feature feedback). Deliberately NOT a live
 * webcal:// subscription -- see ics.ts's own docstring for why that's a
 * separate, deliberately-deferred feature. Same read-gate
 * handleFirmLicensesList uses -- a lapsed/pilot-expired firm shouldn't get a
 * working export either. */
async function handleFirmCalendarIcs(request: Request, env: Env): Promise<Response> {
  const session = await requireFirmSessionWithFirm(request, env);
  if (session instanceof Response) return session;

  const rows = await store.listFirmLicenses(env.DB, session.firmId);
  const asOf = new Date();
  // STALE-87: the worst of the read surfaces -- an exported date lives on in
  // the customer's own calendar after the dashboard banner is gone, so once
  // data is stale each event carries the caveat itself. Events are kept,
  // not withheld: the date is still our best answer, and a missing event
  // reads as "no deadline", which is worse.
  const freshness = dataFreshnessInfo(asOf);
  const staleNote = freshness.stale
    ? `Deadline-Radar's reference data was last verified ${freshness.as_of_date} and is due for re-verification, so this date may be out of date. Confirm it with the state board before relying on it.`
    : undefined;
  const events: IcsEvent[] = [];
  for (const row of rows) {
    // Same filter drLicensesByDate() already applies client-side (opted-out
    // staff and unresolvable deadlines don't get a calendar day) -- just
    // server-side this time, since there's no client JS to filter here.
    if (firmLicenseStatus(row) === "opted_out") continue;
    const nextDeadline = firmLicenseNextDeadline(row, asOf);
    if (!nextDeadline) continue;
    const stateName = stateNameForSlug(row.state_slug) ?? row.state_slug;
    events.push({
      uid: row.id,
      summary: `${row.staff_label || row.email} — ${stateName} license renewal`,
      dateIso: nextDeadline,
      description: staleNote,
    });
  }

  const filenameSlug =
    (session.firm.name ?? "deadlineradar")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "deadlineradar";

  return new Response(buildIcs(events, asOf), {
    status: 200,
    headers: {
      "Content-Type": "text/calendar; charset=utf-8",
      "Content-Disposition": `attachment; filename="deadlineradar-${filenameSlug}.ics"`,
    },
  });
}

type SeatRefusalReason = Exclude<ReturnType<typeof decideAdd>, { ok: true }>["reason"];

/** The 402/400 a refused seat or ceiling check returns. Shared by POST and
 * PATCH /firm/licenses (AuditLab BILL-54) so both say the same thing. */
export function seatRefusalResponse(env: Env, reason: SeatRefusalReason, seatCap: number, planTier: string): Response {
  if (reason === "person_line_ceiling") {
    return jsonResponse(400, {
      error: `One person can have up to ${PER_PERSON_LINE_CEILING} state lines on a roster. If this is a different person, use their own email address.`,
    });
  }
  if (reason === "firm_entity_type_ceiling") {
    return jsonResponse(400, {
      error: `That firm permit or registration is already tracked on ${FIRM_ENTITY_LINES_PER_TYPE} lines. Email us if you need more contacts on it.`,
    });
  }
  if (reason === "firm_entity_ceiling") {
    return jsonResponse(400, {
      error: `A roster can track up to ${FIRM_ENTITY_LINE_CEILING} firm permits or registrations. Email us if your firm needs more.`,
    });
  }
  // "Upgrade to add more" points at /firm-dashboard/#account for a free/pilot
  // firm (that panel's checkout starts a paid subscription). A firm already
  // on a named paid tier below the top one is sent there too while
  // SELF_SERVE_PLAN_CHANGE is on (AuditLab COPY-30: Manage billing switches
  // plans since 2026-10-11); the portal can still withhold switching for an
  // add-on / founding-trial / staleness-paused firm, hence the email
  // fallback in the same sentence. The top tier, or a paid tier with the flag
  // off, has no larger self-serve plan, so it goes to /contact/.
  // AuditLab TIER-4 (2026-10-26): "free/pilot" is keyed on PAID_PLAN_TIERS,
  // not on FIRM_TIERS membership -- the three original manually-set paid
  // tiers (firm/firm_annual/premium) are paid but in no FIRM_TIERS row, and
  // were being told to "Upgrade" from the free-tier panel. They have no
  // self-serve plan to move to, so they take the email branch.
  if (!PAID_PLAN_TIERS.has(planTier)) {
    return jsonResponse(402, {
      error: `Your plan covers up to ${seatCap} staff. Upgrade to add more.`,
      pay_now_url: "/firm-dashboard/#account",
    });
  }
  const paidTier = firmTierByPlanTier(planTier);
  const isTopTier = paidTier?.planTier === FIRM_TIERS[FIRM_TIERS.length - 1]?.planTier;
  if (!paidTier || isTopTier || !selfServePlanChangeEnabled(env)) {
    return jsonResponse(402, {
      error: isTopTier
        ? `Your plan covers up to ${seatCap} staff, our largest plan. Email us if your firm needs more.`
        : `Your plan covers up to ${seatCap} staff. Email us and we'll move you up to a higher tier.`,
      pay_now_url: "/contact/",
    });
  }
  return jsonResponse(402, {
    error: `Your plan covers up to ${seatCap} staff. A partner can switch to a larger plan from Manage billing on the dashboard's Account tab; if a larger plan isn't offered there, email us.`,
    pay_now_url: "/firm-dashboard/#account",
  });
}

/**
 * POST /firm/licenses -- adds a staff member to the firm's roster.
 *
 * HYBRID consent model (2026-07-28, Devin's decision, firm path ONLY):
 * reuses store.addPending() (same row shape/tokens as a free-tier signup)
 * but with `skipConfirmation: true` -- the row is created already
 * `confirmed`/active, reminders start immediately, no pending gate. This is
 * DIFFERENT from handleSubscribe() (the public form), which still calls
 * addPending() WITHOUT that flag and stays double-opt-in, unchanged. What
 * keeps this CAN-SPAM-clean in exchange for skipping confirmation:
 * buildFirmStaffAddedEmail() below (not buildConfirmationEmail()) fires
 * instead, naming the firm and pointing at the SAME unsubscribe token/link
 * every other email already uses -- a firm admin adding someone doesn't
 * grant silent consent, it grants transparent, easily-declinable consent.
 */
async function handleFirmLicenseCreate(request: Request, env: Env): Promise<Response> {
  // migration 0045 (roadmap #11/#13/#14): Staff stays read-only on the
  // roster -- can view coverage, can't add/edit/remove staff.
  const session = await requireFirmRole(request, env, "partner", "office_manager");
  if (session instanceof Response) return session;

  // CSRF defense-in-depth (2026-08-05, orchestrator abuse-test pass):
  // SameSite=Lax is the ONLY barrier on this route today -- originAllowed()
  // already existed (handleFirmPasswordLogin's login-CSRF fix) but had
  // exactly one call site, leaving every actual state-changing endpoint
  // unchecked. A second layer independent of browser SameSite enforcement.
  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }


  const parsed = await readFirmLicenseJsonBody(request);
  if (parsed instanceof Response) return parsed;
  const form = stringFieldsOf(parsed);

  for (const value of Object.values(form)) {
    if (hasControlChars(value)) {
      return jsonResponse(400, { error: "Invalid characters in submission." });
    }
  }

  const email = (form.email ?? "").trim();
  if (!isValidEmail(email)) {
    return jsonResponse(400, { error: "That doesn't look like a valid email address." });
  }

  const stateSlug = (form.state_slug ?? "").trim();
  if (!SUPPORTED_STATE_SLUGS.has(stateSlug)) {
    return jsonResponse(400, { error: "Unsupported or missing state." });
  }

  const staffLabelRaw = (form.staff_label ?? "").trim();
  const staffLabel = staffLabelRaw.length > 0 ? staffLabelRaw.slice(0, MAX_STAFF_LABEL_LEN) : null;

  // Roadmap #16 (2026-08-07): office/department tag, same optional/empty-
  // means-untagged posture as staffLabel above.
  const officeTagRaw = (form.office_tag ?? "").trim();
  const officeTag = officeTagRaw.length > 0 ? officeTagRaw.slice(0, MAX_OFFICE_TAG_LEN) : null;

  // Roadmap #317 Phase 2 Part A (2026-08-12): optional, self-reported --
  // when this person was originally licensed. Same real-calendar-date
  // validation as license_expiration_date above, but must NOT be in the
  // future (a licensure date is necessarily in the past), so it can't reuse
  // resolveDeadlineInput()'s own future-dated checks.
  const licenseIssueDateRaw = (form.license_issue_date ?? "").trim();
  let licenseIssueDate: string | null = null;
  if (licenseIssueDateRaw.length > 0) {
    const parsedIssueDate = parseStrictIsoDate(licenseIssueDateRaw);
    if (!parsedIssueDate || parsedIssueDate.getTime() > Date.now()) {
      return jsonResponse(400, { error: "Please enter a valid license issue date (today or earlier)." });
    }
    licenseIssueDate = licenseIssueDateRaw;
  }

  const resolved = resolveDeadlineInput(stateSlug, form);
  if (resolved instanceof Response) {
    // resolveDeadlineInput() returns an HTML errorPage() Response (shared
    // with the public form) -- re-wrap its message as JSON for this API.
    const text = await resolved.text();
    return jsonResponse(resolved.status, { error: stripHtmlErrorMessage(text) });
  }
  const { deadlineFields, deadlineSource, userDeadline } = resolved;

  try {
    checkDataFreshness(new Date());
  } catch (err) {
    if (err instanceof StaleDataError) {
      return jsonResponse(503, { error: STALE_DATA_CUSTOMER_MESSAGE });
    }
    throw err;
  }

  if (
    deadlineSource === store.DEADLINE_SOURCE_COMPUTED &&
    computeSubscriberDeadline(stateSlug, deadlineFields, new Date()) === null
  ) {
    return jsonResponse(400, { error: "Couldn't compute a deadline from what you gave us -- please check your inputs." });
  }

  // Roadmap #7 (2026-08-07): self-reported, optional. Empty/omitted -> null
  // (not tracked), matching every other optional field on this form.
  const renewalFeeRaw = (form.renewal_fee ?? "").trim();
  let renewalFeeCents: number | null = null;
  if (renewalFeeRaw.length > 0) {
    renewalFeeCents = parseStrictDollarsToCents(renewalFeeRaw);
    if (renewalFeeCents === null) {
      return jsonResponse(400, { error: "Please enter a valid renewal fee." });
    }
  }

  // SEC-70/71: the slot is spent below every refusal a caller can trigger for
  // free, but stays above this dedupe: its 409 says an address exists somewhere
  // in the subscriber base, so it has to stay metered.
  // Per-FIRM daily cap (not per-IP) -- see RATE_LIMIT_FIRM_LICENSE_CREATE's
  // own comment for why checkRateLimit()'s `ip` parameter is deliberately
  // reused here as "the bucket's identity key," bound to the authenticated
  // firm id rather than the caller's network address.
  const allowed = await checkRateLimit(env.DB, session.firmId, "firm_license_create", RATE_LIMIT_FIRM_LICENSE_CREATE);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many staff added today for this firm. Please try again in 24 hours." });
  }

  // Task #7 (2026-08-06): same operator blocklist as the two public signup
  // routes -- see handleSubscribe()'s own comment. The blocklist is about
  // the ADDRESS being blocked, not who's submitting it. SEC-74: stays below
  // the slot. This reads a global table, and the shared demo session reaches
  // this line, so above the slot it is a free oracle.
  if (await store.isEmailBlocklisted(env.DB, email)) {
    return jsonResponse(400, { error: "That address can't be added right now." });
  }

  // Surface a conflict rather than silently creating a second row for an
  // email+state that already has an active or pending record (free-tier or
  // another firm's) -- findActiveOrPending() is the same dedupe check
  // handleSubscribe() uses; this table has no UNIQUE constraint on
  // (email, state_slug) to enforce this at the DB layer, so the application
  // layer is what has to catch it.
  const existing = await store.findActiveOrPending(env.DB, email, stateSlug);
  if (existing) {
    return jsonResponse(409, {
      error: "A subscriber already exists for this email and state (possibly a free-tier signup, or already on a firm's roster).",
    });
  }

  // BILL-1 (2026-08-04) seat cap, reworked 2026-10-10 (Devin, option 2b): the
  // cap counts PEOPLE, not lines -- a second state for someone already on the
  // roster uses no seat, and a firm-entity ("-firm") permit/registration line
  // uses none either. See seat_usage.ts for the identity rule, the two line
  // ceilings and why decideAdd() lives in one pure place. Frozen-at-current
  // grandfathering is unchanged: a firm already AT or OVER the cap keeps every
  // existing row; only an add that would take a NEW person past the cap is
  // refused. The 14-day trial still lifts the cap to TRIAL_SEAT_CAP for a firm
  // with no paid tier (trialLiftsSeatCap()), same constant the dashboard shows.
  const seatCap = trialLiftsSeatCap(session.firm)
    ? TRIAL_SEAT_CAP
    : seatCapForFirmTier(session.firm.plan_tier, session.firm.created_at);
  const seatDecision = decideAdd(
    computeSeatUsage(await store.listFirmLicenses(env.DB, session.firmId)),
    email,
    deadlineFields.license_type_id,
    seatCap
  );
  const refuseAdd = (reason: SeatRefusalReason): Response => seatRefusalResponse(env, reason, seatCap, session.firm.plan_tier);
  if (!seatDecision.ok) return refuseAdd(seatDecision.reason);

  // HYBRID consent model (2026-07-28, Devin's decision, firm path only):
  // admin-added staff go ACTIVE immediately (skipConfirmation) -- no
  // pending-confirmation gap in the firm's coverage. The free-tier
  // /subscribe path above is completely untouched (never passes this flag,
  // still double opt-in). Transparency is what keeps this CAN-SPAM-clean:
  // buildFirmStaffAddedEmail() below, not the confirm email, is sent instead
  // -- states plainly who added them and gives an equally prominent
  // one-click opt-out.
  // Reported directly, 2026-08-05: adding this email onto a DIFFERENT state
  // than one already on the roster goes through cleanly with no signal at
  // all -- both rows count toward the 25-staff cap as if they're distinct
  // people. Deliberately NOT a block: one real CPA licensed in multiple
  // states is legitimately tracked as multiple rows sharing an email (see
  // findOtherFirmRowsByEmail()'s own docstring), so this only ever
  // surfaces a non-blocking warning for the admin to eyeball, never
  // refuses the add.
  const duplicateEmailRows = await store.findOtherFirmRowsByEmail(env.DB, session.firmId, email, "");
  const duplicateEmailWarning =
    duplicateEmailRows.length > 0
      ? `This email is already on your roster for ${duplicateEmailRows
          .map((r) => stateNameFromSlug(r.state_slug))
          .join(", ")}. If this is a different state license for the same person, that's fine -- just double-check it isn't a typo of someone else.`
      : null;

  const record = await store.addPending(env.DB, {
    email,
    stateSlug,
    deadlineFields,
    firstName: null,
    deadlineSource,
    userDeadline,
    firmId: session.firmId,
    staffLabel,
    skipConfirmation: true,
    renewalFeeCents,
    officeTag,
    licenseIssueDate,
  });

  // SecurityLab SEAT-1 (MEDIUM, 2026-10-10): the gate above is read-then-insert,
  // so two concurrent adds can both pass it. Re-read and let seat_usage.ts rule
  // on the row just written (deterministic by created_at, id: exactly one racer
  // survives). The loser undoes its own row through the ordinary removal path
  // before any history reattach, activity log or email, and gets the same 402/400
  // a non-racing add would have. Fails closed: if the re-read itself throws,
  // the add stands (the nightly reconcile and the next gate still see it).
  try {
    const afterRows = await store.listFirmLicenses(env.DB, session.firmId);
    const self = afterRows.find((r) => r.id === record.id);
    if (self) {
      const post = addViolatesAfterInsert(afterRows, self, seatCap);
      if (!post.ok) {
        await store.removeFirmLicense(env.DB, session.firmId, record.id);
        return refuseAdd(post.reason);
      }
    }
  } catch {
    // Non-fatal: see above.
  }

  // AuditLab LC-1 (LOW, 2026-08-04; extended by LC-5/LC-6, 2026-08-21): if
  // this same person was previously removed from this exact state on this
  // firm's roster, their real CPE history, mobility-completion
  // verifications, and uploaded documents are stranded on that now-inert
  // row -- move them here so they count/render/reclaim quota again, same
  // person and same state. Best-effort: a failure here must not roll back
  // the staff-add itself, same posture as the transparency email below.
  try {
    await store.reattachOrphanedSubscriberRecords(env.DB, session.firmId, email, stateSlug, record.id);
  } catch {
    // Non-fatal -- worst case, history stays where it was, exactly the
    // pre-existing (LOW-severity, safe-direction) behavior this improves on.
  }

  // Task #26 (2026-08-06): durable Recent Activity, independent of whether
  // this row is still on the live roster later -- see migration 0025's own
  // docstring for why a live-roster-derived feed can't show a removal.
  // Best-effort, same posture as every other non-critical write in this
  // handler above.
  try {
    await store.logActivity(env.DB, {
      firmId: session.firmId,
      subscriberId: record.id,
      staffLabel: record.staff_label,
      email: record.email,
      eventType: "added",
    });
  } catch {
    // Non-fatal -- the roster add already succeeded regardless.
  }

  // AuditLab DEMO-4 (MEDIUM, 2026-08-07): the sharpest path of the four --
  // no PATCH, no reminder click, just Add Staff with skipConfirmation:
  // true. A demo visitor types any address here and our servers email it
  // in one step. See handleFirmStaffCpeReminder's own comment for the
  // "gate the send, not the edit" reasoning.
  // migration 0079: is_test_tenant gets the same send-gate as demo_locked
  // immediately above -- never demo_locked itself.
  if (env.RESEND_API_KEY && !session.firm.demo_locked && !session.firm.is_test_tenant) {
    try {
      const underCap = await checkAndCountActionSend(env.DB, actionDailySendCap(env));
      if (underCap) {
        const firm = await store.getFirmById(env.DB, session.firmId);
        const unsubscribeUrl = `${actionBaseUrl(env)}/unsubscribe?token=${encodeURIComponent(record.unsubscribe_token)}`;
        // AuditLab COPY-8 (MEDIUM, 2026-08-21, orchestrator-approved): this
        // transparency email states the reminder schedule as a promise, so it
        // has to reflect the firm's OWN narrowed cadence (if any), not the
        // hardcoded full 6-tier default -- same JSON.parse-then-validate
        // shape as index.ts:5817's own read of this column.
        const reminderThresholds = firm?.reminder_thresholds
          ? parseReminderThresholds(JSON.parse(firm.reminder_thresholds))
          : null;
        const built = buildFirmStaffAddedEmail(
          firm?.name || "Your firm",
          stateNameFromSlug(stateSlug),
          unsubscribeUrl,
          reminderThresholds
        );
        await sendEmail(env.RESEND_API_KEY, record.email, built, env.EMAIL_ALLOWLIST, env.EMAIL_PREVIEW_LOG_BODY);
      }
    } catch {
      // Best-effort, same posture as handleSubscribe() -- the record is
      // already stored (and already ACTIVE) regardless of whether this
      // transparency email succeeds; a mail failure must not roll back
      // consent state or silently leave reminders un-started.
    }
  }

  return jsonResponse(201, { ...toFirmLicenseJson(record, new Date()), duplicate_email_warning: duplicateEmailWarning });
}

/** Strips this file's htmlPage() wrapper down to just the inner error
 * message text, for re-wrapping an errorPage() Response's copy as JSON --
 * shared error copy (resolveDeadlineInput()) without shipping HTML tags in a
 * JSON API response. */
function stripHtmlErrorMessage(html: string): string {
  const match = /<p>([\s\S]*?)<\/p>/.exec(html);
  const inner = match?.[1] ?? html;
  return inner.replace(/&mdash;/g, "--").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim();
}

/**
 * PATCH /firm/licenses/:id -- edits staff_label/email/state/deadline fields.
 * Ownership is enforced TWICE: once here (existing lookup, for the 404) and
 * again inside store.updateFirmLicense()'s own WHERE clause -- see that
 * function's docstring for why. Every field is optional (a true partial
 * update): state_slug/deadline fields are only re-resolved (and
 * re-validated, using the SAME resolveDeadlineInput() the create route uses)
 * when the request actually touches state_slug or one of the per-state
 * deadline field keys; otherwise the existing state/deadline fields are left
 * untouched.
 */
async function handleFirmLicensePatch(request: Request, env: Env, id: string): Promise<Response> {
  // migration 0045 (roadmap #11/#13/#14): Staff stays read-only.
  const session = await requireFirmRole(request, env, "partner", "office_manager");
  if (session instanceof Response) return session;

  // CSRF defense-in-depth (2026-08-05) -- see handleFirmLicenseCreate's own comment.
  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  const existing = await store.getFirmLicense(env.DB, session.firmId, id);
  if (!existing) return jsonResponse(404, { error: "Not found." });
  // AuditLab BILL-54 (2026-10-25): getFirmLicense() also returns admin-removed
  // rows, and an email change (resetConfirmation) clears their stop_reason,
  // which put a removed line back on the roster with no seat check. Same
  // answer handleFirmLicenseRenew() gives.
  if (existing.status === store.STATUS_STOPPED && existing.stop_reason === store.STOP_REASON_REMOVED_BY_ADMIN) {
    return jsonResponse(400, {
      error: "This person was removed from the roster. Add them again to start tracking a new cycle.",
    });
  }

  const parsed = await readFirmLicenseJsonBody(request);
  if (parsed instanceof Response) return parsed;
  const form = stringFieldsOf(parsed);

  for (const value of Object.values(form)) {
    if (hasControlChars(value)) {
      return jsonResponse(400, { error: "Invalid characters in submission." });
    }
  }

  let email = existing.email;
  if (typeof parsed.email === "string") {
    const trimmed = parsed.email.trim();
    if (!isValidEmail(trimmed)) {
      return jsonResponse(400, { error: "That doesn't look like a valid email address." });
    }
    email = trimmed;
  }

  let staffLabel = existing.staff_label;
  if (typeof parsed.staff_label === "string") {
    const trimmed = parsed.staff_label.trim();
    staffLabel = trimmed.length > 0 ? trimmed.slice(0, MAX_STAFF_LABEL_LEN) : null;
  }

  // Roadmap #16 (2026-08-07): office/department tag. Same present-but-empty-
  // clears / absent-leaves-untouched semantics as staff_label above -- this
  // is also what the bulk-tag UI relies on, sending only { office_tag } for
  // each selected staffer rather than the full record.
  let officeTag = existing.office_tag;
  if (typeof parsed.office_tag === "string") {
    const trimmed = parsed.office_tag.trim();
    officeTag = trimmed.length > 0 ? trimmed.slice(0, MAX_OFFICE_TAG_LEN) : null;
  }

  // Roadmap #68 (2026-08-07): internal-only note. Same present-but-empty-
  // clears / absent-leaves-untouched partial-update semantics as office_tag
  // above.
  let internalNotes = existing.internal_notes;
  if (typeof parsed.internal_notes === "string") {
    const trimmed = parsed.internal_notes.trim();
    internalNotes = trimmed.length > 0 ? trimmed.slice(0, MAX_INTERNAL_NOTES_LEN) : null;
  }

  // Roadmap #317 Phase 2 Part A (2026-08-12): optional license-issue date.
  // Same present-but-empty-clears / absent-leaves-untouched partial-update
  // semantics as office_tag above, plus the same non-future-date validation
  // handleFirmLicenseCreate() applies.
  let licenseIssueDate = existing.license_issue_date;
  if (typeof parsed.license_issue_date === "string") {
    const trimmed = parsed.license_issue_date.trim();
    if (trimmed.length === 0) {
      licenseIssueDate = null;
    } else {
      const parsedIssueDate = parseStrictIsoDate(trimmed);
      if (!parsedIssueDate || parsedIssueDate.getTime() > Date.now()) {
        return jsonResponse(400, { error: "Please enter a valid license issue date (today or earlier)." });
      }
      licenseIssueDate = trimmed;
    }
  }

  // Roadmap #7 (2026-08-07): self-reported, optional. Present-but-empty
  // explicitly clears it (matches staff_label's own empty-string-clears
  // convention above); absent from the body leaves the existing value
  // untouched, true partial-update semantics.
  let renewalFeeCents = existing.renewal_fee_cents;
  if (typeof parsed.renewal_fee === "string") {
    const trimmed = parsed.renewal_fee.trim();
    if (trimmed.length === 0) {
      renewalFeeCents = null;
    } else {
      const parsedCents = parseStrictDollarsToCents(trimmed);
      if (parsedCents === null) {
        return jsonResponse(400, { error: "Please enter a valid renewal fee." });
      }
      renewalFeeCents = parsedCents;
    }
  }

  // Roadmap #10 (2026-08-07): self-reported, optional. Same present-but-
  // empty-clears / absent-leaves-untouched partial-update semantics as
  // renewal_fee above.
  let carryoverHours = existing.carryover_hours;
  if (typeof parsed.carryover_hours === "string") {
    const trimmed = parsed.carryover_hours.trim();
    if (trimmed.length === 0) {
      carryoverHours = null;
    } else {
      const parsedHours = parseStrictCarryoverHours(trimmed);
      if (parsedHours === null) {
        return jsonResponse(400, { error: "Please enter a valid number of carryover hours." });
      }
      carryoverHours = parsedHours;
    }
  }

  let stateSlug = existing.state_slug;
  let deadlineFields: Record<string, string> = JSON.parse(existing.deadline_fields || "{}");
  let deadlineSource = existing.deadline_source;
  let userDeadline = existing.user_deadline;

  const stateSlugProvided = typeof parsed.state_slug === "string";
  const deadlineFieldsProvided = DEADLINE_FIELD_KEYS.some((k) => typeof parsed[k] === "string");

  if (stateSlugProvided) {
    const trimmed = (parsed.state_slug as string).trim();
    if (!SUPPORTED_STATE_SLUGS.has(trimmed)) {
      return jsonResponse(400, { error: "Unsupported or missing state." });
    }
    stateSlug = trimmed;
  }

  if (stateSlugProvided || deadlineFieldsProvided) {
    const resolved = resolveDeadlineInput(stateSlug, form);
    if (resolved instanceof Response) {
      const text = await resolved.text();
      return jsonResponse(resolved.status, { error: stripHtmlErrorMessage(text) });
    }
    deadlineFields = resolved.deadlineFields;
    deadlineSource = resolved.deadlineSource;
    userDeadline = resolved.userDeadline;

    try {
      checkDataFreshness(new Date());
    } catch (err) {
      if (err instanceof StaleDataError) {
        return jsonResponse(503, { error: STALE_DATA_CUSTOMER_MESSAGE });
      }
      throw err;
    }
    if (
      deadlineSource === store.DEADLINE_SOURCE_COMPUTED &&
      computeSubscriberDeadline(stateSlug, deadlineFields, new Date()) === null
    ) {
      return jsonResponse(400, { error: "Couldn't compute a deadline from what you gave us -- please check your inputs." });
    }
  }

  // Per-FIRM daily cap -- AuditLab F-2, 2026-08-02. This route previously
  // had none at all, unlike POST /firm/licenses (RATE_LIMIT_FIRM_LICENSE_CREATE
  // above): every email change here fires a confirmation email to the NEW
  // address, so an unbounded PATCH is a mail-bomb primitive against any
  // third-party address, from an authenticated session. Spent below every free
  // refusal (SEC-70/71) but above the dedupe, whose 409 is an existence oracle,
  // same placement as the POST handler.
  const patchAllowed = await checkRateLimit(env.DB, session.firmId, "firm_license_patch", RATE_LIMIT_FIRM_LICENSE_PATCH);
  if (!patchAllowed) {
    return jsonResponse(429, { error: "Too many changes today. Please try again in 24 hours." });
  }

  const emailChanged = store.normalizeEmail(email) !== store.normalizeEmail(existing.email);
  const stateChanged = stateSlug !== existing.state_slug;

  // AuditLab BLOCKLIST-1 class fix (2026-08-07): AuditLab's finding named
  // /firm/change-email; grepping for the same defining behavior (a route
  // that accepts a NEW email address without the operator blocklist
  // check) found this second instance -- a roster row's email could be
  // PATCHed onto a blocked address even though CREATE checks it. Only
  // checked when the address is actually changing, so an unrelated field
  // edit on a row whose address was blocklisted AFTER it was added never
  // bricks that edit. SEC-74: stays below the slot, same as create.
  if (emailChanged && (await store.isEmailBlocklisted(env.DB, email))) {
    return jsonResponse(400, { error: "That address can't be added right now." });
  }

  // Same dedupe POST /firm/licenses already enforces (AuditLab F-3,
  // 2026-08-02: PATCH skipped it entirely -- a firm could PATCH a roster
  // row onto an (email, state_slug) that already has a live record,
  // including a free-tier individual's, producing two live rows for the
  // same person/state with no way for the affected person to reconcile
  // them). Only checked when the (email, state_slug) PAIR is actually
  // changing -- re-saving a row's OWN unchanged pair would otherwise
  // "conflict" with itself, since it's already active/confirmed. Excluding
  // this row's own id is extra defensive insurance, not load-bearing today
  // (unreachable when the pair is unchanged, given the condition above).
  if (emailChanged || stateChanged) {
    const conflict = await store.findActiveOrPending(env.DB, email, stateSlug);
    if (conflict && conflict.id !== existing.id) {
      return jsonResponse(409, {
        error: "A subscriber already exists for this email and state (possibly a free-tier signup, or already on a firm's roster).",
      });
    }
  }

  // AuditLab BILL-54 (MEDIUM, 2026-10-25): the seat cap and line ceilings were
  // enforced on POST only. An email or license-type edit can add a person (or
  // turn a no-seat "-firm" line into a seat), and a PAID firm over cap is never
  // reconciled afterwards (firmRosterOverCapUnpaidPostTrial() trusts the add
  // gate), so the edit is judged by decideEdit() with the same cap POST uses.
  // Identity is compared by personKeyForEmail()/license type, not emailChanged.
  const newDeadlineFieldsJson = JSON.stringify(deadlineFields);
  const seatCap = trialLiftsSeatCap(session.firm)
    ? TRIAL_SEAT_CAP
    : seatCapForFirmTier(session.firm.plan_tier, session.firm.created_at);
  const editDecision = decideEdit(
    await store.listFirmLicenses(env.DB, session.firmId),
    existing.id,
    email,
    newDeadlineFieldsJson,
    seatCap
  );
  if (!editDecision.ok) return seatRefusalResponse(env, editDecision.reason, seatCap, session.firm.plan_tier);

  // Same non-blocking warning POST /firm/licenses gives -- see
  // findOtherFirmRowsByEmail()'s own docstring for why this is a warning,
  // not a second dedupe gate. Computed BEFORE the write so the "other"
  // rows reflect current state -- this row's own id is always excluded, so
  // an unrelated field edit (e.g. staff_label) never warns about itself.
  const duplicateEmailRows = await store.findOtherFirmRowsByEmail(env.DB, session.firmId, email, existing.id);
  const duplicateEmailWarning =
    duplicateEmailRows.length > 0
      ? `This email is already on your roster for ${duplicateEmailRows
          .map((r) => stateNameFromSlug(r.state_slug))
          .join(", ")}. If this is a different state license for the same person, that's fine -- just double-check it isn't a typo of someone else.`
      : null;

  const updated = await store.updateFirmLicense(env.DB, session.firmId, id, {
    email,
    staffLabel,
    stateSlug,
    deadlineFields,
    deadlineSource,
    userDeadline,
    renewalFeeCents,
    carryoverHours,
    officeTag,
    internalNotes,
    licenseIssueDate,
    resetConfirmation: emailChanged,
  });
  if (!updated) return jsonResponse(404, { error: "Not found." });

  // SecurityLab SEC-58 (MEDIUM, 2026-11-01): decideEdit() above is
  // read-decide-write, so two concurrent edits that each land the roster
  // exactly on the cap both pass on the same stale read -- and a PAID firm is
  // never reconciled afterwards, so the excess would be permanent. Same remedy
  // as SEAT-1 on the add path: re-read and judge this edit against the roster
  // as it is now (editViolatesAfterUpdate()). The loser restores the line's
  // prior values before any confirm email or activity log and gets the same
  // 402/400 a non-racing edit would have. Fails closed like SEAT-1: if the
  // re-read or restore throws, the edit stands.
  try {
    const afterRows = await store.listFirmLicenses(env.DB, session.firmId);
    const post = editViolatesAfterUpdate(
      afterRows,
      existing.id,
      { email: existing.email, deadline_fields: existing.deadline_fields },
      { email: updated.email, deadline_fields: updated.deadline_fields },
      seatCap
    );
    if (!post.ok && (await store.restoreFirmLicenseAfterLostEdit(env.DB, session.firmId, existing, updated))) {
      return seatRefusalResponse(env, post.reason, seatCap, session.firm.plan_tier);
    }
  } catch {
    // Non-fatal: see above.
  }

  // Editing the delivery address is, in effect, re-consenting a DIFFERENT
  // inbox -- see UpdateFirmLicenseInput.resetConfirmation's own doc. Send
  // that new address its own fresh confirm email, same best-effort posture
  // as every other send in this file.
  // AuditLab DEMO-4 (MEDIUM, 2026-08-07): same "gate the send, not the
  // edit" reasoning as handleFirmLicenseCreate's own comment -- the PATCH
  // (including the email swap itself) still succeeds normally for a demo
  // visitor, only the outbound email to the new address is skipped.
  // migration 0079: is_test_tenant gets the same send-gate as demo_locked
  // immediately above -- never demo_locked itself.
  if (emailChanged && env.RESEND_API_KEY && !session.firm.demo_locked && !session.firm.is_test_tenant) {
    try {
      const underCap = await checkAndCountActionSend(env.DB, actionDailySendCap(env));
      if (underCap) {
        const confirmUrl = `${actionBaseUrl(env)}/confirm?token=${encodeURIComponent(updated.confirm_token)}`;
        const unsubscribeUrl = `${actionBaseUrl(env)}/unsubscribe?token=${encodeURIComponent(updated.unsubscribe_token)}`;
        // AuditLab COPY-8 (MEDIUM, 2026-08-21, orchestrator-approved): this
        // is the firm-side PATCH re-confirm, the one buildConfirmationEmail()
        // call site that CAN fire with a firm cadence already narrowed --
        // see buildFirmStaffAddedEmail's own call site above for the same
        // parse shape.
        //
        // AuditLab COPY-10b (LOW, 2026-08-21, orchestrator-approved): COPY-8
        // resolved only the FIRM's threshold subset, but scheduler.ts's own
        // precedence (default -> firm -> subscriber) has the subscriber's
        // own reminder_thresholds win over the firm's when both are set.
        // `updated` (from store.updateFirmLicense()'s `SELECT * FROM
        // subscribers`) already carries the subscriber's own value here --
        // mirror the scheduler's precedence rather than resolving a
        // narrower one.
        const reminderThresholds = updated.reminder_thresholds
          ? parseReminderThresholds(JSON.parse(updated.reminder_thresholds))
          : session.firm.reminder_thresholds
            ? parseReminderThresholds(JSON.parse(session.firm.reminder_thresholds))
            : null;
        const built = buildConfirmationEmail(
          stateNameFromSlug(updated.state_slug),
          confirmUrl,
          unsubscribeUrl,
          updated.first_name,
          updated.user_deadline ? fmtDate(new Date(`${updated.user_deadline}T00:00:00Z`)) : null,
          reminderThresholds
        );
        await sendEmail(env.RESEND_API_KEY, updated.email, built, env.EMAIL_ALLOWLIST, env.EMAIL_PREVIEW_LOG_BODY);
      }
    } catch {
      // Best-effort -- the record is already updated regardless.
    }
  }

  // Task #26 -- see handleFirmLicenseCreate's own comment on this same call.
  try {
    await store.logActivity(env.DB, {
      firmId: session.firmId,
      subscriberId: updated.id,
      staffLabel: updated.staff_label,
      email: updated.email,
      eventType: "edited",
    });
  } catch {
    // Non-fatal -- the edit already succeeded regardless.
  }

  return jsonResponse(200, { ...toFirmLicenseJson(updated, new Date()), duplicate_email_warning: duplicateEmailWarning });
}

/** DELETE /firm/licenses/:id -- removes a staff member from the roster (see
 * store.STOP_REASON_REMOVED_BY_ADMIN's own comment for why this is a
 * status/stop_reason change, not a SQL row delete, and why that alone is
 * sufficient to also stop any further reminder sends for this record: the
 * reminder cron's allConfirmedActive() only ever reads status='confirmed'
 * rows). */
async function handleFirmLicenseDelete(request: Request, env: Env, id: string): Promise<Response> {
  // migration 0045 (roadmap #11/#13/#14): Staff stays read-only.
  const session = await requireFirmRole(request, env, "partner", "office_manager");
  if (session instanceof Response) return session;

  // CSRF defense-in-depth (2026-08-05) -- see handleFirmLicenseCreate's own comment.
  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  if (!(await store.getFirmLicense(env.DB, session.firmId, id))) {
    return jsonResponse(404, { error: "Not found." });
  }

  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  // Per-FIRM daily cap -- AuditLab S-3, 2026-08-03. No send path here (unlike
  // F-2/RATE_LIMIT_FIRM_LICENSE_PATCH), but still unbounded D1 write
  // amplification with nothing bounding it before this.
  const allowed = await checkRateLimit(env.DB, session.firmId, "firm_license_delete", RATE_LIMIT_FIRM_LICENSE_DELETE);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many changes today. Please try again in 24 hours." });
  }

  const result = await store.removeFirmLicense(env.DB, session.firmId, id);
  if (!result) return jsonResponse(404, { error: "Not found." });

  // Task #26 -- the ONE case this whole feature exists for: removeFirmLicense()
  // soft-deletes (see its own docstring), and listFirmLicenses() then
  // deliberately excludes the row from every future GET /firm/licenses --
  // meaning a live-roster-derived activity feed can never show a removal at
  // all, the exact bug this durable log fixes. staffLabel/email are read
  // from `result` (still populated -- nothing was actually SQL-deleted),
  // not re-fetched.
  try {
    await store.logActivity(env.DB, {
      firmId: session.firmId,
      subscriberId: result.id,
      staffLabel: result.staff_label,
      email: result.email,
      eventType: "removed",
    });
  } catch {
    // Non-fatal -- the removal already succeeded regardless.
  }

  return jsonResponse(200, { id: result.id, status: "removed" });
}

/**
 * POST /firm/licenses/:id/renew -- the dashboard's one-step "Mark renewed"
 * action (Part A #5). Hits the SAME store.ts atomic write
 * (store.applyRenewAndRearm(), via the firm-ownership-scoped
 * store.renewAndRearm() wrapper) that the free-tier email's
 * "I've renewed -- remind me next cycle" CTA uses (handleRenewedNextCycle()
 * above, via store.renewAndRearmByToken()) -- one shared piece of logic, two
 * different authorization/lookup paths, per this build's own instruction not
 * to build two different code paths for the same operation.
 */
async function handleFirmLicenseRenew(request: Request, env: Env, id: string): Promise<Response> {
  // migration 0045 (roadmap #11/#13/#14): Staff stays read-only.
  const session = await requireFirmRole(request, env, "partner", "office_manager");
  if (session instanceof Response) return session;

  // CSRF defense-in-depth (2026-08-05) -- see handleFirmLicenseCreate's own comment.
  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  // Read the row first (ownership-scoped) so a refusal can be given a
  // specific, honest reason -- store.renewAndRearm() itself only ever
  // returns SubscriberRow | null, the same "no distinguishing detail" shape
  // every other store.ts mutation in this file uses.
  const existing = await store.getFirmLicense(env.DB, session.firmId, id);
  if (!existing) return jsonResponse(404, { error: "Not found." });

  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  // Per-FIRM daily cap -- AuditLab S-3, 2026-08-03. Same reasoning as the
  // DELETE handler above: no send path, but unbounded D1 write amplification.
  const renewAllowed = await checkRateLimit(env.DB, session.firmId, "firm_license_renew", RATE_LIMIT_FIRM_LICENSE_RENEW);
  if (!renewAllowed) {
    return jsonResponse(429, { error: "Too many changes today. Please try again in 24 hours." });
  }

  const updated = await store.renewAndRearm(env.DB, session.firmId, id);
  if (!updated) {
    if (existing.stop_reason === store.STOP_REASON_REMOVED_BY_ADMIN) {
      return jsonResponse(400, {
        error: "This person was removed from the roster. Add them again to start tracking a new cycle.",
      });
    }
    if (!existing.confirmed_at) {
      return jsonResponse(400, { error: "This person hasn't confirmed their email yet -- there's nothing to renew." });
    }
    if (existing.deadline_source === store.DEADLINE_SOURCE_USER) {
      return jsonResponse(400, {
        error: "We can't auto-compute this person's next renewal date. Edit their record with the new expiration date once they have it.",
      });
    }
    return jsonResponse(400, { error: "Couldn't renew this record." });
  }

  // Task #26 -- see handleFirmLicenseCreate's own comment on this same call.
  try {
    await store.logActivity(env.DB, {
      firmId: session.firmId,
      subscriberId: updated.id,
      staffLabel: updated.staff_label,
      email: updated.email,
      eventType: "renewed",
    });
  } catch {
    // Non-fatal -- the renewal already succeeded regardless.
  }

  return jsonResponse(200, toFirmLicenseJson(updated, new Date()));
}

// ---------------------------------------------------------------------------
// CPE-hours tracker (2026-07-30, new BUILD v2 phase). Lightweight INTERNAL
// firm visibility only -- NOT an official state-reporting integration (CE
// Broker is the mandated official reporter in several states, e.g. Florida),
// NOT a course marketplace, NOT a provider integration. v1 is admin-only
// (the firm's own session logs entries on a staffer's behalf), but every
// entry already carries entered_by_actor_type/entered_by_firm_session_id so
// a future individual staff login is additive, not a rewrite -- see
// migration 0009's own comment for the full rationale.
//
// Requirement matching (how many hours are required, ethics sub-requirement,
// cycle length) happens entirely CLIENT-SIDE in the dashboard JS, from
// data/cpe_hours.json inlined at build time (generate.py) -- same "static
// reference data inlined once, dynamic per-firm data fetched live" split
// this dashboard already uses everywhere else (e.g. DR_STATES). The worker
// only owns the cpe_entries CRUD below; it has no opinion on what any given
// state requires.
function toCpeEntryJson(row: store.CpeEntryRow): Record<string, unknown> {
  return {
    id: row.id,
    subscriber_id: row.subscriber_id,
    entry_date: row.entry_date,
    hours: row.hours,
    category: row.category,
    description: row.description,
    certificate_document_id: row.certificate_document_id,
    entered_by_actor_type: row.entered_by_actor_type,
    group_id: row.group_id ?? null,
  };
}

/** GET /firm/cpe -- every non-deleted CPE entry across the firm's whole
 * roster. The dashboard rolls this up per staffer client-side (same
 * pattern as GET /firm/licenses's roster-wide fetch). */
async function handleCpeEntriesList(request: Request, env: Env): Promise<Response> {
  const session = await requireFirmSessionWithFirm(request, env);
  if (session instanceof Response) return session;
  const rows = await store.listCpeEntriesForFirm(env.DB, session.firmId);
  return jsonResponse(200, { entries: rows.map(toCpeEntryJson) });
}

function cpeGroupRefusalResponse(reason: store.CpeGroupRefusal): Response {
  if (reason === "different_person") {
    return jsonResponse(400, { error: "A course can only be applied to other states of the same person (same email address)." });
  }
  if (reason === "firm_entity_line") {
    return jsonResponse(400, { error: "Firm permits and registrations don't take CPE hours." });
  }
  if (reason === "too_many") {
    return jsonResponse(400, { error: "Choose each state only once." });
  }
  return jsonResponse(404, { error: "Not found." });
}

/**
 * POST /firm/cpe -- body: `subscriber_id`, `entry_date` (YYYY-MM-DD, must
 * not be in the future -- can't log CPE not yet completed), `hours`
 * (decimal string), `category` (general|ethics|other), `description`
 * (optional). store.addCpeEntry() itself re-confirms subscriber_id belongs
 * to this firm before writing anything (defense-in-depth, not just this
 * handler's own check) -- returns null -> 404 for a subscriber_id belonging
 * to a different firm, same anti-enumeration posture as every other
 * firm-scoped mutation in this file.
 */
async function handleCpeEntryCreate(request: Request, env: Env): Promise<Response> {
  // migration 0045 (roadmap #11/#13/#14): Staff stays read-only.
  const session = await requireFirmRole(request, env, "partner", "office_manager");
  if (session instanceof Response) return session;

  // CSRF defense-in-depth (2026-08-05) -- see handleFirmLicenseCreate's own comment.
  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  const parsed = await readFirmLicenseJsonBody(request); // generic despite the name -- see that function's own signature
  if (parsed instanceof Response) return parsed;
  const form = stringFieldsOf(parsed);

  for (const value of Object.values(form)) {
    if (hasControlChars(value)) {
      return jsonResponse(400, { error: "Invalid characters in submission." });
    }
  }

  const subscriberId = (form.subscriber_id ?? "").trim();
  if (!subscriberId) {
    return jsonResponse(400, { error: "Please choose a staff member first." });
  }

  const entryDateParsed = parseStrictIsoDate(form.entry_date ?? "");
  if (!entryDateParsed) {
    return jsonResponse(400, { error: "Please enter a valid completion date." });
  }
  const entryDateIso = (form.entry_date ?? "").trim();
  // A one-UTC-day grace window, not a raw `> Date.now()` comparison
  // (adversarial review caught this): entryDateParsed is always UTC
  // midnight of the given date, but the Worker runs in UTC while the actual
  // submitter can be in any timezone -- for anyone at a positive UTC offset
  // (most of Europe/Africa/Asia/Pacific), their own local "today" is
  // already UTC's "tomorrow" for part of the day. Without this grace, a
  // completely legitimate same-day entry from those timezones would get
  // wrongly rejected as "in the future." Allowing up to UTC-tomorrow still
  // catches the real abuse case this check exists for (a date dated weeks
  // or months ahead).
  const now = new Date();
  const utcTodayPlusOneDay = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  if (entryDateParsed.getTime() > utcTodayPlusOneDay) {
    return jsonResponse(400, { error: "Completion date can't be in the future." });
  }

  const hours = parseStrictCpeHours(form.hours ?? "");
  if (hours === null) {
    return jsonResponse(400, { error: `Please enter a valid number of hours (greater than 0, up to ${MAX_CPE_HOURS_PER_ENTRY}).` });
  }

  const categoryRaw = (form.category ?? "general").trim();
  if (!isValidCpeCategory(categoryRaw)) {
    return jsonResponse(400, { error: "Category must be general, ethics, or other." });
  }

  const descriptionRaw = (form.description ?? "").trim();
  const description = descriptionRaw.length > 0 ? sanitizeFreeText(descriptionRaw, MAX_CPE_DESCRIPTION_LEN) : null;

  // Roadmap #1/#2 (2026-08-07): optional link to a supporting certificate
  // already uploaded for this SAME subscriber -- re-checked here (not just
  // trusted from the client) so a crafted document_id belonging to a
  // different staff member (or a different firm entirely) can never get
  // silently attached to someone else's CPE entry.
  const documentIdRaw = (form.document_id ?? "").trim();
  let certificateDocumentId: string | null = null;
  if (documentIdRaw) {
    const doc = await store.getDocumentForFirm(env.DB, session.firmId, documentIdRaw);
    if (!doc || doc.subscriber_id !== subscriberId) {
      return jsonResponse(400, { error: "That certificate doesn't belong to this staff member." });
    }
    certificateDocumentId = doc.id;
  }

  // "Log once, apply to the states I pick" (migration 0091, roadmap #344): optional
  // `also` = [{subscriber_id, hours?, category?}] naming OTHER lines of the SAME
  // person. The user chooses the states; nothing here claims a state accepts the
  // course. Who a line belongs to is re-derived server-side (store.addCpeEntryGroup).
  const alsoRaw = (parsed as Record<string, unknown>).also;
  if (alsoRaw !== undefined && alsoRaw !== null) {
    if (!Array.isArray(alsoRaw) || alsoRaw.length === 0 || alsoRaw.length > store.CPE_GROUP_MAX_LINES - 1) {
      return jsonResponse(400, { error: `Choose between 1 and ${store.CPE_GROUP_MAX_LINES - 1} other states for this course.` });
    }
    const targets: store.CpeGroupTarget[] = [{ subscriberId, hours, category: categoryRaw }];
    for (const item of alsoRaw) {
      if (typeof item !== "object" || item === null || typeof (item as Record<string, unknown>).subscriber_id !== "string") {
        return jsonResponse(400, { error: "Each chosen state needs a subscriber_id." });
      }
      const it = item as Record<string, unknown>;
      const itemId = String(it.subscriber_id).trim();
      if (!itemId || hasControlChars(itemId)) return jsonResponse(400, { error: "Invalid characters in submission." });
      let itemHours = hours;
      if (it.hours !== undefined && it.hours !== null) {
        const h = typeof it.hours === "string" ? parseStrictCpeHours(it.hours) : null;
        if (h === null) return jsonResponse(400, { error: `Please enter a valid number of hours (greater than 0, up to ${MAX_CPE_HOURS_PER_ENTRY}).` });
        itemHours = h;
      }
      let itemCategory: store.CpeCategory = categoryRaw;
      if (it.category !== undefined && it.category !== null) {
        if (typeof it.category !== "string" || !isValidCpeCategory(it.category.trim())) {
          return jsonResponse(400, { error: "Category must be general, ethics, or other." });
        }
        itemCategory = it.category.trim() as store.CpeCategory;
      }
      targets.push({ subscriberId: itemId, hours: itemHours, category: itemCategory });
    }
    const groupRefusal = await store.checkCpeGroupTargets(env.DB, session.firmId, targets.map((t) => t.subscriberId));
    if (groupRefusal) return cpeGroupRefusalResponse(groupRefusal);
    // The per-firm daily cap counts every entry written, not every request (AuditLab S-3):
    // one request writing N entries spends N units, checked BEFORE anything is written,
    // and after every refusal the caller can trigger for free (SEC-70/71).
    for (let i = 0; i <= alsoRaw.length; i++) {
      if (!(await checkRateLimit(env.DB, session.firmId, "cpe_entry_create", RATE_LIMIT_CPE_ENTRY_CREATE))) {
        return jsonResponse(429, { error: "Too many CPE entries logged today for this firm. Please try again in 24 hours." });
      }
    }
    const group = await store.addCpeEntryGroup(env.DB, {
      firmId: session.firmId,
      entryDate: entryDateIso,
      description,
      enteredByFirmSessionId: session.sessionId,
      targets,
      primaryCertificateDocumentId: certificateDocumentId,
    });
    if (!group.ok) return cpeGroupRefusalResponse(group.reason);
    const [primary, ...linked] = group.entries;
    return jsonResponse(201, { ...toCpeEntryJson(primary!), linked_entries: linked.map(toCpeEntryJson) });
  }

  if (!(await store.getFirmLicense(env.DB, session.firmId, subscriberId))) {
    return jsonResponse(404, { error: "Not found." });
  }

  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  const allowed = await checkRateLimit(env.DB, session.firmId, "cpe_entry_create", RATE_LIMIT_CPE_ENTRY_CREATE);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many CPE entries logged today for this firm. Please try again in 24 hours." });
  }

  const created = await store.addCpeEntry(env.DB, {
    firmId: session.firmId,
    subscriberId,
    entryDate: entryDateIso,
    hours,
    category: categoryRaw,
    description,
    certificateDocumentId,
    enteredByFirmSessionId: session.sessionId,
    enteredByActorType: "admin",
  });
  if (!created) return jsonResponse(404, { error: "Not found." });

  return jsonResponse(201, toCpeEntryJson(created));
}

/** DELETE /firm/cpe/:id -- soft-delete (see migration 0009's comment for
 * why it's not a real DELETE), firm-scoped. */
async function handleCpeEntryDelete(request: Request, env: Env, id: string): Promise<Response> {
  // migration 0045 (roadmap #11/#13/#14): Staff stays read-only.
  const session = await requireFirmRole(request, env, "partner", "office_manager");
  if (session instanceof Response) return session;

  // CSRF defense-in-depth (2026-08-05) -- see handleFirmLicenseCreate's own comment.
  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  if (!(await store.cpeEntryExistsForFirm(env.DB, session.firmId, id))) {
    return jsonResponse(404, { error: "Not found." });
  }

  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  // Per-FIRM daily cap -- AuditLab S-3, 2026-08-03. Same reasoning as
  // RATE_LIMIT_CPE_ENTRY_CREATE's own comment, applied to the delete side.
  const allowed = await checkRateLimit(env.DB, session.firmId, "cpe_entry_delete", RATE_LIMIT_CPE_ENTRY_DELETE);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many changes today. Please try again in 24 hours." });
  }

  // ?scope=group (migration 0091): remove every linked line of a "log once, apply to
  // several states" entry. Default stays one row. Both are firm-bound in SQL.
  if (new URL(request.url).searchParams.get("scope") === "group") {
    const n = await store.removeCpeEntryGroup(env.DB, session.firmId, id);
    if (n === 0) return jsonResponse(404, { error: "Not found." });
    return jsonResponse(200, { id, status: "removed", removed_count: n });
  }
  const removed = await store.removeCpeEntry(env.DB, session.firmId, id);
  if (!removed) return jsonResponse(404, { error: "Not found." });
  return jsonResponse(200, { id, status: "removed" });
}

// ---------------------------------------------------------------------------
// Document storage (2026-08-07, roadmap #1/#2). D1 (store.ts's `documents`
// table) holds only metadata; env.DOCUMENTS (R2) holds the actual bytes,
// keyed by an opaque r2_key minted here, independent of the D1 row's own id
// -- the two are correlated only through that stored key, never assumed to
// match.
// ---------------------------------------------------------------------------

function toDocumentJson(row: store.DocumentRow): Record<string, unknown> {
  return {
    id: row.id,
    subscriber_id: row.subscriber_id,
    kind: row.kind,
    filename: row.filename,
    content_type: row.content_type,
    size_bytes: row.size_bytes,
    uploaded_at: row.uploaded_at,
  };
}

// Strips path separators/control chars and caps length -- this value is
// echoed back into a Content-Disposition header on download, so it must
// never contain anything that could break out of that header's own quoted
// filename or smuggle a path. Falls back to a generic name if nothing
// printable survives, rather than ever storing/serving an empty filename.
function sanitizeDocumentFilename(raw: string): string {
  const stripped = raw
    .replace(/[\\/]/g, "-")
    .split("")
    .filter((ch) => !hasControlChars(ch))
    .join("")
    .trim()
    .slice(0, 150);
  return stripped.length > 0 ? stripped : "document";
}

// SEC-70/71: uploads are parsed before the rate-limit slot is spent, so a body
// that declares itself far past the file limit is refused without parsing it.
// A chunked body declares nothing and still reaches the platform's own cap.
const UPLOAD_ENVELOPE_BYTES = 64 * 1024;
function uploadBodyTooLarge(request: Request): boolean {
  const declared = Number(request.headers.get("content-length") ?? "0");
  return declared > store.DOCUMENT_MAX_FILE_BYTES + UPLOAD_ENVELOPE_BYTES;
}

/** POST /firm/licenses/:id/documents -- upload a license or CPE certificate
 * for one staff member. multipart/form-data: `file` (the upload) + `kind`
 * ("license" | "cpe"). Ownership of the subscriber is checked up front
 * (existing lookup, 404 if it doesn't belong to this firm) and again inside
 * store.createDocument()'s own WHERE clause, same double-check convention
 * as handleFirmLicensePatch. The R2 write happens BEFORE the D1 insert, and
 * is cleaned up if the D1 insert is ever refused -- an orphaned R2 object
 * with no D1 row is just unreferenced storage; a D1 row pointing at a
 * missing R2 object would break every future download of it. */
async function handleDocumentUpload(request: Request, env: Env, subscriberId: string): Promise<Response> {
  // migration 0045 (roadmap #11/#13/#14): Staff stays read-only.
  const session = await requireFirmRole(request, env, "partner", "office_manager");
  if (session instanceof Response) return session;

  // Roadmap #151 (2026-08-10): document storage moves behind the paid tier
  // for new signups -- migration 0032's own header called free-tier
  // storage a deliberate choice at the time (same reasoning CPE-hour
  // tracking still gets); this reverses that specific call, not silently.
  // A pre-cutover free firm keeps full access via valueLineDenialResponse()'s
  // grandfather check.
  const valueLineDenial = valueLineDenialResponse(session.firm);
  if (valueLineDenial) return valueLineDenial;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  const existing = await store.getFirmLicense(env.DB, session.firmId, subscriberId);
  if (!existing) return jsonResponse(404, { error: "Not found." });

  if (uploadBodyTooLarge(request)) {
    return jsonResponse(400, { error: "That file is too large -- the limit is 2MB." });
  }

  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return jsonResponse(400, { error: "Couldn't read that upload. Please try again." });
  }

  // This version of @cloudflare/workers-types types FormData.get() as
  // always returning `string | null`, missing the real File case entirely
  // -- a real multipart upload DOES hand back a genuine File at runtime, the
  // TYPE just doesn't say so, which makes `instanceof File` fail to type-
  // check (a `string | null` isn't an object type). typeof narrows first
  // (true only for the real File case, false for a plain text field), then
  // the cast through `unknown` is honest about working around the package's
  // gap rather than pretending it's correct.
  const rawFile = formData.get("file");
  if (typeof rawFile !== "object" || rawFile === null) {
    return jsonResponse(400, { error: "No file was attached." });
  }
  const file = rawFile as unknown as File;

  const kindRaw = formData.get("kind");
  const kind =
    typeof kindRaw === "string" && (store.DOCUMENT_KINDS as string[]).includes(kindRaw) ? (kindRaw as store.DocumentKind) : null;
  if (!kind) {
    return jsonResponse(400, { error: "Missing or invalid document kind." });
  }

  if (!store.DOCUMENT_ALLOWED_CONTENT_TYPES.includes(file.type)) {
    return jsonResponse(400, { error: "Only PDF, JPG, or PNG files are supported." });
  }

  if (file.size <= 0 || file.size > store.DOCUMENT_MAX_FILE_BYTES) {
    return jsonResponse(400, { error: "That file is too large -- the limit is 2MB." });
  }

  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  const uploadAllowed = await checkRateLimit(env.DB, session.firmId, "firm_document_upload", RATE_LIMIT_FIRM_DOCUMENT_UPLOAD);
  if (!uploadAllowed) {
    return jsonResponse(429, { error: "Too many uploads today. Please try again in 24 hours." });
  }

  const currentTotal = await store.sumFirmDocumentBytes(env.DB, session.firmId);
  if (currentTotal + file.size > store.DOCUMENT_MAX_FIRM_TOTAL_BYTES) {
    // AuditLab LC-6 residual (LOW, 2026-08-21, orchestrator-approved,
    // option 1 of 3): sumFirmDocumentBytes() sums every non-deleted
    // document firm-wide, including ones belonging to a permanently-
    // removed staff member -- unreachable from any screen (the roster
    // excludes removed rows), so the old copy's "remove an old document"
    // instruction could point at nothing the customer could actually act
    // on. Not fixed by excluding removed-staff bytes from the sum either
    // -- that would silently re-charge the firm the moment they rehire
    // someone via reattachOrphanedSubscriberRecords (LC-5/LC-6), turning
    // a data-accuracy gap into a silent-refusal-on-rehire gap, a worse
    // trade. Honest-copy fix instead: name the real possible cause
    // without promising an action ("removed staff" documents aren't
    // reachable yet -- that's LC-6's deferred option 2) the customer
    // can't currently take.
    return jsonResponse(400, {
      error:
        "Your firm has reached its document storage limit. Some of that space may be held by " +
        "documents belonging to staff no longer on your roster. Remove a document from an active " +
        "staff member to free up space.",
    });
  }

  const filename = sanitizeDocumentFilename(file.name || "document");
  const r2Key = `${session.firmId}/${subscriberId}/${store.newToken()}`;
  const bytes = await file.arrayBuffer();
  await env.DOCUMENTS.put(r2Key, bytes, { httpMetadata: { contentType: file.type } });

  const doc = await store.createDocument(env.DB, {
    firmId: session.firmId,
    subscriberId,
    kind,
    r2Key,
    filename,
    contentType: file.type,
    sizeBytes: file.size,
  });
  if (!doc) {
    await env.DOCUMENTS.delete(r2Key);
    return jsonResponse(404, { error: "Not found." });
  }

  return jsonResponse(201, { document: toDocumentJson(doc) });
}

// Workers' `btoa` only accepts a binary string, and spreading a whole
// 2MB-capped Uint8Array into String.fromCharCode(...) in one call risks
// the engine's argument-count ceiling -- chunking avoids that without
// pulling in a base64 library for one call site.
function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = "";
  const chunkSize = 8192;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

const CPE_EXTRACTION_PROMPT =
  "You are reading a CPE (continuing professional education) completion certificate for a CPA. " +
  'Extract exactly these fields and respond with ONLY a single JSON object, no other text: ' +
  '{"entry_date": "YYYY-MM-DD or null", "hours": "the number of CPE hours completed, or null", ' +
  '"category": "one of \\"ethics\\", \\"general\\", \\"other\\", or null if unclear -- use ' +
  '\\"ethics\\" only if the course is clearly an ethics course", "description": "the course title ' +
  'or provider name, 200 characters or fewer, or null"}. ' +
  "If a field is not clearly and directly stated on the certificate, use null for that field -- " +
  "never guess or calculate a value that isn't written on the document itself.";

/** Calls the Claude API to propose draft CPE-entry fields from an uploaded
 * certificate. Every failure mode -- no key configured (checked by the
 * caller before this is ever invoked), a non-2xx response, a timeout, a
 * response that isn't valid JSON, a response whose JSON doesn't contain
 * the expected shape -- degrades to CPE_EXTRACTION_DRAFT_EMPTY rather than
 * throwing: the certificate is already saved by the time this runs, so a
 * failed extraction must never turn into a failed upload. Never trusts the
 * model's own field types or values directly -- every field is re-run
 * through the EXACT SAME validators (parseStrictIsoDate/parseStrictCpeHours/
 * isValidCpeCategory/sanitizeFreeText) a hand-typed entry goes through, so
 * this function has no more authority over what counts as a valid CPE
 * entry than the manual form does. */
const CPE_EXTRACTION_TIMEOUT_MS = 20_000;

async function extractCpeCertificateFields(apiKey: string, bytes: ArrayBuffer, contentType: string): Promise<CpeExtractionDraft> {
  try {
    const base64 = arrayBufferToBase64(bytes);
    const contentBlock =
      contentType === "application/pdf"
        ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: base64 } }
        : { type: "image", source: { type: "base64", media_type: contentType, data: base64 } };

    // Same AbortController/timeout/never-throws contract as sender.ts/
    // slack.ts/sms.ts/teams.ts's own outbound fetch calls -- a stuck
    // upstream call must not hang the upload response indefinitely. The
    // certificate is already saved by this point, so a timeout here only
    // costs "no auto-fill," never the upload itself.
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), CPE_EXTRACTION_TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "claude-haiku-5-5",
          max_tokens: 300,
          messages: [{ role: "user", content: [contentBlock, { type: "text", text: CPE_EXTRACTION_PROMPT }] }],
        }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeoutId);
    }
    if (!res.ok) return CPE_EXTRACTION_DRAFT_EMPTY;

    const body = (await res.json()) as { content?: Array<{ type: string; text?: string }> };
    const text = body.content?.find((block) => block.type === "text")?.text;
    if (!text) return CPE_EXTRACTION_DRAFT_EMPTY;

    return parseCpeExtractionResponseText(text);
  } catch {
    return CPE_EXTRACTION_DRAFT_EMPTY;
  }
}

/** POST /firm/licenses/:id/documents/extract -- roadmap #96/#157/#115
 * (2026-10-13). Uploads a certificate through the EXACT SAME path as
 * handleDocumentUpload() above (same auth/entitlement/CSRF/file-type/size/
 * quota checks, same R2-then-D1 write order, same 'cpe' kind) -- this
 * endpoint is a strict superset of that one, never a separate storage
 * path -- then, only if ANTHROPIC_API_KEY is configured, asks Claude to
 * propose a draft entry from it. The draft is NEVER written to cpe_entries
 * here; it's returned for the client to pre-fill the SAME editable
 * "Log completed hours" form a hand-typed entry already uses, and the
 * eventual POST /firm/cpe re-validates every field from scratch -- this
 * handler has no authority to create or authoritatively assert a CPE
 * entry, only to save time filling one in that a human still reviews.
 *
 * Dark by default: with ANTHROPIC_API_KEY unset (the deliberate prod
 * default until Devin explicitly authorizes the live per-call spend --
 * guardrail 2/6), the upload still succeeds exactly as it does today and
 * `extraction_available: false` is returned -- nothing about storing the
 * file depends on the key being present. */
async function handleDocumentExtract(request: Request, env: Env, subscriberId: string): Promise<Response> {
  const session = await requireFirmRole(request, env, "partner", "office_manager");
  if (session instanceof Response) return session;

  // Same paid-tier gate as handleDocumentUpload -- see its own comment.
  const valueLineDenial = valueLineDenialResponse(session.firm);
  if (valueLineDenial) return valueLineDenial;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  const existing = await store.getFirmLicense(env.DB, session.firmId, subscriberId);
  if (!existing) return jsonResponse(404, { error: "Not found." });

  if (uploadBodyTooLarge(request)) {
    return jsonResponse(400, { error: "That file is too large -- the limit is 2MB." });
  }

  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return jsonResponse(400, { error: "Couldn't read that upload. Please try again." });
  }

  const rawFile = formData.get("file");
  if (typeof rawFile !== "object" || rawFile === null) {
    return jsonResponse(400, { error: "No file was attached." });
  }
  const file = rawFile as unknown as File;

  if (!store.DOCUMENT_ALLOWED_CONTENT_TYPES.includes(file.type)) {
    return jsonResponse(400, { error: "Only PDF, JPG, or PNG files are supported." });
  }

  if (file.size <= 0 || file.size > store.DOCUMENT_MAX_FILE_BYTES) {
    return jsonResponse(400, { error: "That file is too large -- the limit is 2MB." });
  }

  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  // Both limits apply, checked independently: the plain-upload ceiling
  // (this writes the same R2 object + documents row handleDocumentUpload
  // does) AND the tighter extraction-specific ceiling (this also spends on
  // one real paid API call) -- so this route can't be used to exceed
  // either limit on its own.
  const uploadAllowed = await checkRateLimit(env.DB, session.firmId, "firm_document_upload", RATE_LIMIT_FIRM_DOCUMENT_UPLOAD);
  if (!uploadAllowed) {
    return jsonResponse(429, { error: "Too many uploads today. Please try again in 24 hours." });
  }

  const extractAllowed = await checkRateLimit(env.DB, session.firmId, "firm_document_extract", RATE_LIMIT_FIRM_DOCUMENT_EXTRACT);
  if (!extractAllowed) {
    return jsonResponse(429, { error: "Too many auto-fill attempts today. Please try again in 24 hours, or enter the details manually." });
  }

  const currentTotal = await store.sumFirmDocumentBytes(env.DB, session.firmId);
  if (currentTotal + file.size > store.DOCUMENT_MAX_FIRM_TOTAL_BYTES) {
    return jsonResponse(400, {
      error:
        "Your firm has reached its document storage limit. Some of that space may be held by " +
        "documents belonging to staff no longer on your roster. Remove a document from an active " +
        "staff member to free up space.",
    });
  }

  const filename = sanitizeDocumentFilename(file.name || "document");
  const r2Key = `${session.firmId}/${subscriberId}/${store.newToken()}`;
  const bytes = await file.arrayBuffer();
  await env.DOCUMENTS.put(r2Key, bytes, { httpMetadata: { contentType: file.type } });

  const doc = await store.createDocument(env.DB, {
    firmId: session.firmId,
    subscriberId,
    kind: "cpe",
    r2Key,
    filename,
    contentType: file.type,
    sizeBytes: file.size,
  });
  if (!doc) {
    await env.DOCUMENTS.delete(r2Key);
    return jsonResponse(404, { error: "Not found." });
  }

  // The storage write above is the same DEMO-3 "data-playground mutation"
  // handleDocumentUpload's own allowlist entry already covers (doesn't
  // alter the roster or its permissions, rate-limited). The paid API call
  // below is a DIFFERENT cost profile that allowlist was never about: the
  // shared public demo account has no signup and one firm_id, so its
  // RATE_LIMIT_FIRM_DOCUMENT_EXTRACT bucket is shared across every visitor
  // -- real spend an anonymous visitor could trigger repeatedly, not a
  // roster/permission concern. Demo firms get the exact same response
  // shape as an unconfigured key (upload succeeds, extraction skipped)
  // rather than a separate "not available in demo" message, so a demo
  // visitor can't use this endpoint to probe whether a live key exists.
  if (!env.ANTHROPIC_API_KEY || session.firm.demo_locked) {
    return jsonResponse(201, { document: toDocumentJson(doc), extraction_available: false, draft: null });
  }

  // AuditLab + SecurityLab (ocr-cert-extract review, 2026-10-14): the
  // uploaded file is attacker-controlled content reaching a model, so a
  // crafted certificate can make the model propose arbitrary field values.
  // Blast radius is near-zero ONLY because all of these stay true -- if
  // any one changes later, containment collapses silently, invisibly from
  // the field names alone:
  //   (a) `draft` is never persisted here or anywhere else -- it is
  //       returned, not written;
  //   (b) hours/category/entry_date are re-validated through
  //       parseStrictCpeHours/isValidCpeCategory/parseStrictIsoDate in
  //       parseCpeExtractionResponseText (validation.ts) -- a value that
  //       doesn't cleanly validate is null, never a raw model value;
  //   (c) `description` is sanitizeFreeText'd, which strips control
  //       characters and CSV-formula prefixes but does NOT HTML-escape --
  //       confirmed by SecurityLab execution that `<script>`, an
  //       unquoted-attribute breakout, and bidi/zero-width characters all
  //       survive it verbatim. It is safe ONLY because every current
  //       render sink is safe on its own terms (drEscapeHtml on the CPE
  //       row's innerHTML interpolation, `.value` on the form fields) --
  //       SAFE BECAUSE OF THE SINKS, NOT THE SANITIZER. A certificate is a
  //       delivery path for an attacker-chosen 200-char string into this
  //       field; the day `description` reaches an unescaped sink anywhere
  //       (a PDF/export template, an email, a different innerHTML site),
  //       this feature is the route in;
  //   (d) the client treats the whole draft purely as editable form
  //       pre-fill a human reviews before the real POST /firm/cpe
  //       re-validates everything from scratch.
  // Do not add a path that auto-submits this draft, persists it directly,
  // or renders `description` anywhere that isn't either escaped at the
  // sink or `.value`-assigned.
  const draft = await extractCpeCertificateFields(env.ANTHROPIC_API_KEY, bytes, file.type);
  return jsonResponse(201, { document: toDocumentJson(doc), extraction_available: true, draft });
}

/** GET /firm/licenses/:id/documents -- metadata only (never the bytes) for
 * every non-deleted document attached to one staff member. */
async function handleDocumentList(request: Request, env: Env, subscriberId: string): Promise<Response> {
  const session = await requireFirmSessionWithFirm(request, env);
  if (session instanceof Response) return session;

  // Roadmap #151 (2026-08-10): same gate as handleDocumentUpload -- see its
  // own comment.
  const valueLineDenial = valueLineDenialResponse(session.firm);
  if (valueLineDenial) return valueLineDenial;

  const existing = await store.getFirmLicense(env.DB, session.firmId, subscriberId);
  if (!existing) return jsonResponse(404, { error: "Not found." });

  const documents = await store.listDocumentsForSubscriber(env.DB, session.firmId, subscriberId);
  return jsonResponse(200, { documents: documents.map(toDocumentJson) });
}

/** GET /firm/documents/:id/download -- streams the R2 object. firm_id-bound
 * ownership check (store.getDocumentForFirm) before anything else -- a
 * document id alone is never enough to read it. Content-Disposition:
 * attachment + X-Content-Type-Options: nosniff on every response: a
 * maliciously crafted upload must never be interpretable as inline HTML/JS
 * by a browser, regardless of what content-type made it past the upload
 * allowlist (defense-in-depth, not a substitute for that allowlist). */
async function handleDocumentDownload(request: Request, env: Env, id: string): Promise<Response> {
  const session = await requireFirmSessionWithFirm(request, env);
  if (session instanceof Response) return session;

  // Roadmap #151 (2026-08-10): same gate as handleDocumentUpload -- see its
  // own comment. Checked before the R2 read, not after, matching this
  // file's own "entitlement before any work" convention.
  const valueLineDenial = valueLineDenialResponse(session.firm);
  if (valueLineDenial) return valueLineDenial;

  const doc = await store.getDocumentForFirm(env.DB, session.firmId, id);
  if (!doc) return jsonResponse(404, { error: "Not found." });

  const object = await env.DOCUMENTS.get(doc.r2_key);
  if (!object) return jsonResponse(404, { error: "Not found." });

  const headers = new Headers();
  headers.set("Content-Type", doc.content_type);
  headers.set("Content-Disposition", `attachment; filename="${doc.filename.replace(/"/g, "'")}"`);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Content-Length", String(doc.size_bytes));
  return new Response(object.body, { status: 200, headers });
}

/** DELETE /firm/documents/:id -- soft-deletes the D1 row, then deletes the
 * matching R2 object. Order matters: if the D1 soft-delete succeeds but the
 * R2 delete somehow fails, the object is merely orphaned (unreferenced,
 * harmless) rather than the reverse (a "deleted" document whose bytes a
 * still-live r2_key could somehow still be reached through). */
async function handleDocumentDelete(request: Request, env: Env, id: string): Promise<Response> {
  // migration 0045 (roadmap #11/#13/#14): Staff stays read-only.
  const session = await requireFirmRole(request, env, "partner", "office_manager");
  if (session instanceof Response) return session;

  // Roadmap #151 (2026-08-10): same gate as handleDocumentUpload -- see its
  // own comment.
  const valueLineDenial = valueLineDenialResponse(session.firm);
  if (valueLineDenial) return valueLineDenial;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  if (!(await store.getDocumentForFirm(env.DB, session.firmId, id))) {
    return jsonResponse(404, { error: "Not found." });
  }

  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  // AuditLab SEC-1 (2026-08-07): the original finding -- this endpoint had
  // no rate limit at all, contradicting the /security/ page's own claim.
  const allowed = await checkRateLimit(env.DB, session.firmId, "firm_document_delete", RATE_LIMIT_FIRM_DISMISS);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many attempts. Please try again later." });
  }

  const removed = await store.removeDocument(env.DB, session.firmId, id);
  if (!removed) return jsonResponse(404, { error: "Not found." });

  await env.DOCUMENTS.delete(removed.r2_key);
  return jsonResponse(200, { id, status: "removed" });
}

function toChecklistItemJson(row: store.ChecklistItemRow): Record<string, unknown> {
  return {
    id: row.id,
    subscriber_id: row.subscriber_id,
    label: row.label,
    status: row.status,
    document_id: row.document_id,
    sort_order: row.sort_order,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function toAttestationJson(row: store.ComplianceAttestationRow): Record<string, unknown> {
  return {
    id: row.id,
    subscriber_id: row.subscriber_id,
    staff_label: row.staff_label,
    attested_by_name: row.attested_by_name,
    attested_by_email: row.attested_by_email,
    signature_text: row.signature_text,
    statement: row.statement,
    created_at: row.created_at,
  };
}

/** GET /firm/licenses/:id/checklist -- roadmap #303. Any role may read
 * (matches every other per-license read in this dashboard); the writes
 * below are role-gated. */
async function handleChecklistList(request: Request, env: Env, subscriberId: string): Promise<Response> {
  const session = await requireFirmSessionWithFirm(request, env);
  if (session instanceof Response) return session;

  const valueLineDenial = valueLineDenialResponse(session.firm);
  if (valueLineDenial) return valueLineDenial;

  const existing = await store.getFirmLicense(env.DB, session.firmId, subscriberId);
  if (!existing) return jsonResponse(404, { error: "Not found." });

  const items = await store.listChecklistItemsForSubscriber(env.DB, session.firmId, subscriberId);
  return jsonResponse(200, { items: items.map(toChecklistItemJson) });
}

/** POST /firm/licenses/:id/checklist -- roadmap #303. Body: either
 * {label} for a single custom item, or {template: true} to seed
 * store.CHECKLIST_DEFAULT_TEMPLATE in one call (a firm's usual first
 * action on a fresh checklist -- see that constant's own comment for why
 * it's a generic starting point, not a per-state requirement claim). */
async function handleChecklistItemCreate(request: Request, env: Env, subscriberId: string): Promise<Response> {
  const session = await requireFirmRole(request, env, "partner", "office_manager");
  if (session instanceof Response) return session;

  const valueLineDenial = valueLineDenialResponse(session.firm);
  if (valueLineDenial) return valueLineDenial;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  const existing = await store.getFirmLicense(env.DB, session.firmId, subscriberId);
  if (!existing) return jsonResponse(404, { error: "Not found." });

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(400, { error: "Invalid request body." });
  }
  const b = body as { label?: unknown; template?: unknown };

  const currentCount = await store.countChecklistItems(env.DB, session.firmId, subscriberId);

  const labels: string[] = [];
  if (b.template === true) {
    labels.push(...store.CHECKLIST_DEFAULT_TEMPLATE);
  } else {
    if (typeof b.label !== "string" || !b.label.trim()) {
      return jsonResponse(400, { error: "Missing checklist item label." });
    }
    const label = sanitizeFreeText(b.label, store.CHECKLIST_ITEM_MAX_LABEL_LEN);
    if (!label) return jsonResponse(400, { error: "Missing checklist item label." });
    labels.push(label);
  }

  if (currentCount + labels.length > store.CHECKLIST_MAX_ITEMS_PER_LICENSE) {
    return jsonResponse(400, { error: `A license can have at most ${store.CHECKLIST_MAX_ITEMS_PER_LICENSE} checklist items.` });
  }

  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  const allowed = await checkRateLimit(env.DB, session.firmId, "firm_checklist_write", RATE_LIMIT_FIRM_CHECKLIST_WRITE);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many attempts. Please try again later." });
  }

  const created: store.ChecklistItemRow[] = [];
  for (let i = 0; i < labels.length; i++) {
    const item = await store.createChecklistItem(env.DB, {
      firmId: session.firmId,
      subscriberId,
      label: labels[i] as string,
      sortOrder: currentCount + i,
    });
    // Ownership was already confirmed above (the getFirmLicense lookup) --
    // a null here means store.createChecklistItem's own atomic cap guard
    // fired (a concurrent request landed between this handler's own
    // precheck above and this exact insert), not a missing subscriber.
    // Any items already created in this same request stay created; the
    // precheck above already made the common (non-racing) case correct,
    // this is only reached in the genuine race window.
    if (!item) {
      return jsonResponse(400, { error: `A license can have at most ${store.CHECKLIST_MAX_ITEMS_PER_LICENSE} checklist items.` });
    }
    created.push(item);
  }

  return jsonResponse(201, { items: created.map(toChecklistItemJson) });
}

/** PATCH /firm/checklist/:id -- roadmap #303. Body: any of {status,
 * document_id, label}. document_id is re-validated server-side against the
 * item's own subscriber_id -- see store.updateChecklistItem()'s own
 * comment for why a mismatched link is rejected outright. */
async function handleChecklistItemUpdate(request: Request, env: Env, id: string): Promise<Response> {
  const session = await requireFirmRole(request, env, "partner", "office_manager");
  if (session instanceof Response) return session;

  const valueLineDenial = valueLineDenialResponse(session.firm);
  if (valueLineDenial) return valueLineDenial;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(400, { error: "Invalid request body." });
  }
  const b = body as { status?: unknown; document_id?: unknown; label?: unknown };

  const patch: { status?: store.ChecklistItemStatus; documentId?: string | null; label?: string } = {};

  if (b.status !== undefined) {
    if (typeof b.status !== "string" || !(store.CHECKLIST_ITEM_STATUSES as string[]).includes(b.status)) {
      return jsonResponse(400, { error: "Invalid status." });
    }
    patch.status = b.status as store.ChecklistItemStatus;
  }
  if (b.document_id !== undefined) {
    if (b.document_id !== null && (typeof b.document_id !== "string" || b.document_id.trim() === "")) {
      return jsonResponse(400, { error: "Invalid document_id." });
    }
    patch.documentId = b.document_id as string | null;
  }
  if (b.label !== undefined) {
    if (typeof b.label !== "string" || !b.label.trim()) {
      return jsonResponse(400, { error: "Invalid label." });
    }
    const label = sanitizeFreeText(b.label, store.CHECKLIST_ITEM_MAX_LABEL_LEN);
    if (!label) return jsonResponse(400, { error: "Invalid label." });
    patch.label = label;
  }

  const item = await store.getChecklistItemForFirm(env.DB, session.firmId, id);
  if (!item) return jsonResponse(404, { error: "Not found." });
  if (patch.documentId !== undefined && patch.documentId !== null) {
    const doc = await store.getDocumentForFirm(env.DB, session.firmId, patch.documentId);
    if (!doc || doc.subscriber_id !== item.subscriber_id) return jsonResponse(404, { error: "Not found." });
  }

  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  const allowed = await checkRateLimit(env.DB, session.firmId, "firm_checklist_write", RATE_LIMIT_FIRM_CHECKLIST_WRITE);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many attempts. Please try again later." });
  }

  const updated = await store.updateChecklistItem(env.DB, session.firmId, id, patch);
  if (!updated) return jsonResponse(404, { error: "Not found." });

  return jsonResponse(200, { item: toChecklistItemJson(updated) });
}

/** DELETE /firm/checklist/:id -- roadmap #303. */
async function handleChecklistItemDelete(request: Request, env: Env, id: string): Promise<Response> {
  const session = await requireFirmRole(request, env, "partner", "office_manager");
  if (session instanceof Response) return session;

  const valueLineDenial = valueLineDenialResponse(session.firm);
  if (valueLineDenial) return valueLineDenial;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  if (!(await store.getChecklistItemForFirm(env.DB, session.firmId, id))) {
    return jsonResponse(404, { error: "Not found." });
  }

  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  const allowed = await checkRateLimit(env.DB, session.firmId, "firm_checklist_write", RATE_LIMIT_FIRM_CHECKLIST_WRITE);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many attempts. Please try again later." });
  }

  const removed = await store.removeChecklistItem(env.DB, session.firmId, id);
  if (!removed) return jsonResponse(404, { error: "Not found." });

  return jsonResponse(200, { id, status: "removed" });
}

/** GET /firm/licenses/:id/attestations -- roadmap #304/#306. */
async function handleAttestationList(request: Request, env: Env, subscriberId: string): Promise<Response> {
  const session = await requireFirmSessionWithFirm(request, env);
  if (session instanceof Response) return session;

  const valueLineDenial = valueLineDenialResponse(session.firm);
  if (valueLineDenial) return valueLineDenial;

  const existing = await store.getFirmLicense(env.DB, session.firmId, subscriberId);
  if (!existing) return jsonResponse(404, { error: "Not found." });

  const rows = await store.listComplianceAttestationsForSubscriber(env.DB, session.firmId, subscriberId);
  return jsonResponse(200, { attestations: rows.map(toAttestationJson) });
}

/** POST /firm/licenses/:id/attestations -- roadmap #304/#306. Body:
 * {signature_text}. The typed signature is a ceremony device, not the
 * security boundary -- see migration 0073's own SECURITY NOTE.
 * Partner/office_manager only, same "Staff stays read-only" convention as
 * every other write in this dashboard; a compliance sign-off is exactly
 * the kind of consequential action that convention exists for. */
async function handleAttestationCreate(request: Request, env: Env, subscriberId: string): Promise<Response> {
  const session = await requireFirmRole(request, env, "partner", "office_manager");
  if (session instanceof Response) return session;

  const valueLineDenial = valueLineDenialResponse(session.firm);
  if (valueLineDenial) return valueLineDenial;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  const license = await store.getFirmLicense(env.DB, session.firmId, subscriberId);
  if (!license) return jsonResponse(404, { error: "Not found." });

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(400, { error: "Invalid request body." });
  }
  const b = body as { signature_text?: unknown };
  if (typeof b.signature_text !== "string") {
    return jsonResponse(400, { error: "Missing signature." });
  }
  const signatureText = sanitizeFreeText(b.signature_text, store.ATTESTATION_SIGNATURE_MAX_LEN);
  if (!signatureText || signatureText.length < store.ATTESTATION_SIGNATURE_MIN_LEN) {
    return jsonResponse(400, { error: "Please type your full name to sign." });
  }

  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  const allowed = await checkRateLimit(env.DB, session.firmId, "firm_attestation_create", RATE_LIMIT_FIRM_ATTESTATION_CREATE);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many attempts. Please try again later." });
  }

  const member = await store.getFirmMemberById(env.DB, session.firmId, session.memberId);
  if (!member) return jsonResponse(404, { error: "Not found." });

  // Same "no-op with a real-shaped success response" posture DEMO-3
  // established for handleFirmQuestionnaireSubmit -- deliberately NOT the
  // "genuinely persist" treatment documents/CPE entries get on the shared
  // demo account. Unlike a stray CPE entry, an attestation is a compliance
  // sign-off / diligence artifact by design; letting it accumulate real
  // rows from anonymous demo visitors forever would degrade every future
  // visitor's tour with fake "signed" records in what's supposed to read
  // as a real audit trail. 201, not 403: the visitor's own signing flow
  // still completes normally for their visit -- the write just never
  // lands, and no other visitor is affected.
  if (session.firm.demo_locked) {
    const now = new Date().toISOString();
    return jsonResponse(201, {
      attestation: {
        id: store.newToken(),
        subscriber_id: license.id,
        staff_label: license.staff_label,
        attested_by_name: member.name || member.email,
        attested_by_email: member.email,
        signature_text: signatureText,
        statement: store.ATTESTATION_STATEMENT,
        created_at: now,
      },
    });
  }

  const attestation = await store.createComplianceAttestation(env.DB, {
    firmId: session.firmId,
    subscriber: license,
    attestedByMemberId: member.id,
    attestedByName: member.name || member.email,
    attestedByEmail: member.email,
    signatureText,
  });

  return jsonResponse(201, { attestation: toAttestationJson(attestation) });
}

/** GET /firm/licenses/:id/packet-export -- roadmap #305. Bundles every
 * non-deleted document for one license into a single .zip (application/zip),
 * plus a manifest.txt cover sheet (firm/staff/state, the document list, the
 * checklist status, and the attestation history) for board submission or
 * internal audit. Deliberately a ZIP of the ORIGINAL files rather than a
 * merged single PDF -- re-encoding a JPG/PNG certificate into a PDF risks a
 * quality/fidelity change to a document a board may scrutinize; a zip of
 * exactly what was uploaded, plus a plain-text manifest, is the safer
 * "assembled packet" for this use case. Any role may read (matches
 * handleDocumentDownload's own "Staff can read, not just Partner/Office
 * Manager" convention -- this is a bundle of things Staff can already
 * download individually, not a new grant of access). */
async function handleFirmPacketExport(request: Request, env: Env, subscriberId: string): Promise<Response> {
  const session = await requireFirmSessionWithFirm(request, env);
  if (session instanceof Response) return session;

  const valueLineDenial = valueLineDenialResponse(session.firm);
  if (valueLineDenial) return valueLineDenial;

  const license = await store.getFirmLicense(env.DB, session.firmId, subscriberId);
  if (!license) return jsonResponse(404, { error: "Not found." });

  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  const allowed = await checkRateLimit(env.DB, session.firmId, "firm_packet_export", RATE_LIMIT_FIRM_PACKET_EXPORT);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many attempts. Please try again later." });
  }

  const [documents, checklistItems, attestations] = await Promise.all([
    store.listDocumentsForSubscriber(env.DB, session.firmId, subscriberId),
    store.listChecklistItemsForSubscriber(env.DB, session.firmId, subscriberId),
    store.listComplianceAttestationsForSubscriber(env.DB, session.firmId, subscriberId),
  ]);

  const files: Record<string, Uint8Array> = {};
  let included = 0;
  for (let i = 0; i < documents.length; i++) {
    const doc = documents[i] as store.DocumentRow;
    const object = await env.DOCUMENTS.get(doc.r2_key);
    if (!object) continue; // orphaned r2_key -- skip rather than fail the whole export
    const bytes = new Uint8Array(await object.arrayBuffer());
    // sanitizeDocumentFilename() already stripped path separators from
    // doc.filename at upload time; the numeric prefix here is purely for
    // uniqueness (two documents can share a filename) and readable
    // ordering, not a security requirement of its own.
    files[`documents/${i + 1}-${doc.filename}`] = bytes;
    included++;
  }

  const deadlineFields = (() => {
    try {
      return JSON.parse(license.deadline_fields || "{}") as { license_type_id?: string };
    } catch {
      return {};
    }
  })();

  const checklistLines = checklistItems.map((item) => {
    const mark = item.status === "complete" ? "[x]" : item.status === "not_applicable" ? "[-]" : "[ ]";
    const linked = item.document_id ? documents.find((d) => d.id === item.document_id)?.filename : null;
    return `  ${mark} ${item.label}${linked ? ` (linked: ${linked})` : ""}`;
  });

  const attestationLines = attestations.map(
    (a) => `  ${a.created_at} -- signed by ${a.attested_by_name} (${a.attested_by_email}): "${a.signature_text}"\n      ${a.statement}`
  );

  const manifest = [
    "Deadline-Radar Renewal Packet Export",
    `Firm: ${session.firm.name}`,
    `Staff member: ${license.staff_label || license.email}`,
    `State: ${stateNameForSlug(license.state_slug) || license.state_slug}`,
    `License type: ${deadlineFields.license_type_id || "(not set)"}`,
    `Exported: ${new Date().toISOString()}`,
    "",
    `Documents included (${included} of ${documents.length}):`,
    documents.length > 0
      ? documents.map((d, i) => `  ${i + 1}. ${d.filename} (${d.kind}, uploaded ${d.uploaded_at}, ${d.size_bytes} bytes)`).join("\n")
      : "  (none)",
    "",
    `Checklist status (${checklistItems.length} items):`,
    checklistLines.length > 0 ? checklistLines.join("\n") : "  (no checklist items)",
    "",
    `Compliance attestations (${attestations.length}):`,
    attestationLines.length > 0 ? attestationLines.join("\n") : "  (none)",
    "",
  ].join("\n");

  files["manifest.txt"] = new TextEncoder().encode(manifest);

  const zipBytes = zipSync(files, { level: 6 });
  const zipFilename = sanitizeDocumentFilename(`${license.staff_label || license.email}-renewal-packet.zip`);

  const headers = new Headers();
  headers.set("Content-Type", "application/zip");
  headers.set("Content-Disposition", `attachment; filename="${zipFilename.replace(/"/g, "'")}"`);
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(zipBytes, { status: 200, headers });
}

async function handleConfirm(env: Env, token: string | null): Promise<Response> {
  if (!token) return errorPage(400, "Missing confirmation link.");
  const result = await store.confirmIfPending(env.DB, token);
  if (!result) return errorPage(404, "That confirmation link is invalid or already used.");
  const { subscriber, wasNewlyConfirmed } = result;
  if (wasNewlyConfirmed) {
    await sendSignupNotification(env, "individual", {
      email: subscriber.email,
      stateName: stateNameFromSlug(subscriber.state_slug),
      howHeard: subscriber.how_heard ? (HOW_HEARD_ALLOWLIST.get(subscriber.how_heard) ?? null) : null,
      howHeardDetail: subscriber.how_heard_detail,
    });
  }
  return htmlResponse(
    200,
    htmlPage(
      "Confirmed",
      "<h1>You're all set</h1><p>Your email is confirmed. We'll send a reminder as your renewal " +
        "deadline approaches &mdash; and nothing else. You can unsubscribe instantly from any email " +
        "we send.</p>"
    )
  );
}

async function handleUnsubscribe(env: Env, token: string | null): Promise<Response> {
  if (!token) return errorPage(400, "Missing unsubscribe link.");
  const subscriber = await store.stop(env.DB, token, "unsubscribed");
  if (!subscriber) return errorPage(404, "That link is invalid.");

  // AuditLab UNSUB-1 (2026-08-06, MEDIUM): unsubscribe_token never expires
  // or rotates BY DESIGN (store.stop()'s own docstring) -- corporate email
  // scanners routinely pre-fetch/re-scan a message's links, sometimes more
  // than once, so this route has always been re-visitable indefinitely.
  // That was harmless before the Activity entry + admin-notify email
  // below existed; now a repeat hit must log/send NEITHER, or a single
  // real unsubscribe turns into an unbounded stream of duplicate "Alex
  // unsubscribed" events and emails every time a scanner revisits the
  // link. store.stop() itself already skips the now-redundant DB write.
  if (subscriber.firm_id && !subscriber.alreadyStopped) {
    try {
      await store.logActivity(env.DB, {
        firmId: subscriber.firm_id,
        subscriberId: subscriber.id,
        staffLabel: subscriber.staff_label,
        email: subscriber.email,
        eventType: "opted_out",
      });
    } catch {
      // Non-fatal -- honoring the unsubscribe already happened regardless.
    }

    // Task #10 (2026-08-06): the Recent Activity entry above is passive --
    // an admin only sees it if they happen to open the dashboard. This
    // pushes it instead, same best-effort/never-block-the-real-action
    // posture as every other notification in this file (checked AFTER the
    // stop already committed, wrapped so a send failure can't turn a
    // successful unsubscribe into an error page).
    try {
      if (env.RESEND_API_KEY) {
        const firm = await store.getFirmById(env.DB, subscriber.firm_id);
        if (firm && firm.admin_email) {
          const underCap = await checkAndCountActionSend(env.DB, actionDailySendCap(env));
          if (underCap) {
            const built = buildStaffUnsubscribedNotificationEmail(
              firm.name ?? "your firm",
              subscriber.staff_label,
              subscriber.email,
              stateNameFromSlug(subscriber.state_slug),
              firm.admin_name
            );
            await sendEmail(env.RESEND_API_KEY, firm.admin_email, built, env.EMAIL_ALLOWLIST, env.EMAIL_PREVIEW_LOG_BODY);
          }
        }
      }
    } catch {
      // Non-fatal -- same reasoning as the Activity log write above.
    }
  }

  return htmlResponse(
    200,
    htmlPage("Unsubscribed", "<h1>Done</h1><p>You're unsubscribed, instantly and permanently.</p>")
  );
}

/**
 * Roadmap #34 (2026-08-08). Deliberately separate from handleUnsubscribe()
 * above and its own token -- stopping the drip course must never touch a
 * subscriber's actual renewal-deadline reminders, and vice versa (see
 * store.stopDripCourseByToken()'s own comment). Idempotent, same repeat-
 * visit posture as every other action route here.
 */
async function handleDripCourseUnsubscribe(env: Env, token: string | null): Promise<Response> {
  if (!token) return errorPage(400, "Missing unsubscribe link.");
  const stopped = await store.stopDripCourseByToken(env.DB, token);
  if (!stopped) return errorPage(404, "That link is invalid.");
  return htmlResponse(
    200,
    htmlPage(
      "Unsubscribed",
      "<h1>Done</h1><p>You're unsubscribed from this email series, instantly. Your actual renewal-deadline reminders are unaffected.</p>"
    )
  );
}

/**
 * AuditLab UNSUB-2 (2026-08-10, migration 0062). Backs the two
 * /firm-admin-unsubscribe/(rule-change|digest) action paths -- looks the
 * firm up by admin_unsubscribe_token (never expires or rotates, same as
 * subscribers.unsubscribe_token) and flips exactly ONE of the two
 * independent admin-facing toggles, matching the specific email the
 * recipient actually clicked. Idempotent, same repeat-visit posture as
 * every other action route here -- a second hit just re-confirms an
 * already-off toggle rather than erroring.
 */
async function handleFirmAdminUnsubscribe(env: Env, token: string | null, channel: "rule-change" | "digest"): Promise<Response> {
  if (!token) return errorPage(400, "Missing unsubscribe link.");
  const firm = await store.findFirmByAdminUnsubscribeToken(env.DB, token);
  if (!firm) return errorPage(404, "That link is invalid.");
  if (channel === "rule-change") {
    await store.setFirmRuleChangeAlertsEnabled(env.DB, firm.id, false);
  } else {
    await store.setFirmAdminDigestEnabled(env.DB, firm.id, false);
  }
  const what = channel === "rule-change" ? "rule-change alert emails" : "admin digest emails";
  return htmlResponse(200, htmlPage("Unsubscribed", `<h1>Done</h1><p>${escapeHtml(firm.name)} is unsubscribed from ${what}, instantly. Every other notification channel is unaffected.</p>`));
}

/**
 * AuditLab UNSUB-3 (MEDIUM, 2026-08-12). Backs the digest's own
 * List-Unsubscribe target -- unlike /unsubscribe (which stop()s ONE
 * license row), this switches the whole email back to immediate/per-item
 * delivery via store.digestUnsubscribeByToken(), the correct scope for
 * "stop this recurring digest" rather than "stop tracking me entirely."
 * Idempotent, same repeat-visit posture as every other action route here.
 */
async function handleDigestUnsubscribe(env: Env, token: string | null): Promise<Response> {
  if (!token) return errorPage(400, "Missing unsubscribe link.");
  const result = await store.digestUnsubscribeByToken(env.DB, token);
  if (!result) return errorPage(404, "That link is invalid.");
  return htmlResponse(
    200,
    htmlPage(
      "Digest turned off",
      `<h1>Done</h1><p>You're switched back to individual reminders as each deadline comes due -- ` +
        `no more weekly digest. Every reminder you're tracking is unaffected; manage them any time from ` +
        `<a href="${escapeHtml(staticSiteAbsoluteBaseUrl(env))}/my/">your account</a>.</p>`
    )
  );
}

/**
 * AuditLab UNSUB-4 (LOW/latent, 2026-08-13). Backs buildFeatureIdeaShippedEmail()'s
 * List-Unsubscribe target via store.optOutFeatureIdeaSignupByToken() -- scoped
 * to that one idea's signup row only, never touching a subscriber's actual
 * deadline tracking. Idempotent, same repeat-visit posture as every other
 * action route here.
 */
async function handleFeatureIdeaSignupUnsubscribe(env: Env, token: string | null): Promise<Response> {
  if (!token) return errorPage(400, "Missing unsubscribe link.");
  const result = await store.optOutFeatureIdeaSignupByToken(env.DB, token);
  if (!result) return errorPage(404, "That link is invalid.");
  return htmlResponse(
    200,
    htmlPage(
      "Unsubscribed",
      `<h1>Done</h1><p>You won't get an email when this idea ships. Nothing else about your account ` +
        `is affected.</p>`
    )
  );
}

async function handleRenewed(env: Env, token: string | null): Promise<Response> {
  if (!token) return errorPage(400, "Missing link.");
  const subscriber = await store.stop(env.DB, token, "renewed");
  if (!subscriber) return errorPage(404, "That link is invalid.");

  // Send a stop-confirmation email. Best-effort + isolated, same posture as
  // the confirmation send: only when a key is configured, guarded by the
  // daily circuit breaker, and never allowed to fail the stop itself (the
  // stop already happened above and is what matters).
  //
  // Deliberately NO re-arm offer here (2026-07-28) -- passing `null` instead
  // of a rearmUrl. The re-arm-for-next-cycle choice is now its OWN co-equal
  // CTA in the original reminder email itself (buildReminderEmail's
  // renewedNextCycleUrl / handleRenewedNextCycle() below); anyone reaching
  // THIS follow-up already clicked the OTHER button ("Stop reminders
  // entirely"), so dangling a still-open re-arm offer here would contradict
  // the choice they just made -- exactly the "no email offering a choice
  // that's already been made" rule this build's task called out.
  //
  // AuditLab UNSUB-1 (2026-08-06, same fix applied here too): this route
  // has the identical repeat-visit shape /unsubscribe does -- the token
  // never expires, so a scanner re-fetch would otherwise re-send this
  // confirmation every time. subscriber.alreadyStopped gates it the same way.
  // AuditLab UX-8 (LOW, 2026-08-21): the success copy below used to claim
  // "we've emailed you a confirmation" unconditionally, even though the
  // send above it is gated (SENDGRID_API_KEY unset, the daily cap, a
  // repeat visit) and its failures are swallowed -- four separate ways the
  // claim could be false on the one page that is the customer's only
  // record after permanently stopping reminders. Tracked explicitly now
  // instead of asserted; handleUnsubscribe's identical gated-and-swallowed
  // send already makes no email claim on its own success page, this just
  // extends the same honesty to the one path that hadn't caught up.
  let confirmationEmailSent = false;
  if (env.RESEND_API_KEY && !subscriber.alreadyStopped) {
    try {
      const underCap = await checkAndCountActionSend(env.DB, actionDailySendCap(env));
      if (underCap) {
        const unsubscribeUrl = `${actionBaseUrl(env)}/unsubscribe?token=${encodeURIComponent(subscriber.unsubscribe_token)}`;
        const built = buildStopConfirmationEmail(
          "renewed",
          stateNameFromSlug(subscriber.state_slug),
          null,
          unsubscribeUrl,
          subscriber.first_name
        );
        confirmationEmailSent = await sendEmail(env.RESEND_API_KEY, subscriber.email, built, env.EMAIL_ALLOWLIST, env.EMAIL_PREVIEW_LOG_BODY);
      }
    } catch {
      // Swallow -- the reminders are already stopped; a follow-up email
      // failure must not turn a successful stop into an error page.
      // confirmationEmailSent stays false, so the copy below stays honest.
    }
  }

  const bodyHtml = subscriber.alreadyStopped
    ? "<h1>Already handled</h1><p>You've already stopped these reminders -- there's nothing further " +
      "to do. Want reminders again someday? You're welcome to sign up fresh any time.</p>"
    : confirmationEmailSent
      ? "<h1>Congrats on renewing</h1><p>All reminders for this deadline are stopped, and we've emailed " +
        "you a confirmation. Want reminders again someday? You're welcome to sign up fresh any time.</p>"
      : "<h1>Congrats on renewing</h1><p>All reminders for this deadline are stopped. Want reminders " +
        "again someday? You're welcome to sign up fresh any time.</p>";

  return htmlResponse(200, htmlPage("Nice work", bodyHtml));
}

/**
 * POST /renewed-next-cycle -- the free-tier reminder email's new co-equal
 * "I've renewed -- remind me next cycle" CTA (Part B, 2026-07-28). One
 * atomic stop-this-cycle-AND-rearm-for-next-cycle action
 * (store.renewAndRearmByToken()) using the subscriber's EXISTING
 * renewed_token/unsubscribe_token -- no new token type minted, same
 * GET-render/POST-act prefetch-safe pattern as every other action link here
 * (see ACTION_PAGES["/renewed-next-cycle"] for the GET-render copy).
 *
 * This is deliberately a SEPARATE route/handler from the firm dashboard's
 * POST /firm/licenses/:id/renew (handleFirmLicenseRenew() below) rather than
 * one shared HTTP endpoint -- the two are authorized completely differently
 * (this one by possessing a valid capability-URL token; that one by a
 * verified firm session owning the record) and return different response
 * shapes (an HTML landing page here; JSON there). What they DO share is the
 * one underlying atomic write: both ultimately call store.ts's
 * applyRenewAndRearm() (via renewAndRearmByToken() here, renewAndRearm() with
 * firm-ownership there) -- see that function's own comment for the
 * atomicity reasoning, and for why "one shared store.ts function" was the
 * right place to de-duplicate this, not "one shared HTTP route."
 */
async function handleRenewedNextCycle(env: Env, token: string | null): Promise<Response> {
  if (!token) return errorPage(400, "Missing link.");
  const updated = await store.renewAndRearmByToken(env.DB, token);
  if (!updated) {
    // "Bring your own date" (migration 0005): same tailored refusal as
    // handleRearm() gives -- a real, otherwise-eligible record refused
    // specifically because we can't auto-derive its NEXT date, not a
    // generic "invalid or already used" 404.
    if (await store.isUserDateRenewBlocked(env.DB, token)) {
      return errorPage(
        400,
        "Since we can't automatically know your next renewal date, we can't mark this renewed and " +
          "re-arm it for you. Use \"Stop these reminders entirely\" instead, then sign up again at " +
          "deadline-radar.com once you have your new expiration date -- it takes 10 seconds."
      );
    }
    return errorPage(404, "That link is invalid or already used, or this subscriber wasn't eligible to renew.");
  }
  return htmlResponse(
    200,
    htmlPage(
      "Nice work",
      "<h1>You're all set</h1><p>You're marked as renewed, and we'll remind you again as your next " +
        "renewal deadline approaches. Nothing else to do.</p>"
    )
  );
}

/** GET-render/POST-act action link for roadmap #26 (self-service snooze,
 * migration 0040) -- same shared-token, prefetch-safe pattern as every
 * action link in this file (see ACTION_PAGES["/snooze"] for the GET-render
 * copy). store.snoozeByToken() refuses an unconfirmed or already-stopped
 * row -- the stopped case gets its own tailored message since "nothing to
 * snooze, you already stopped these" is a genuinely different situation
 * than a bad/reused link. */
async function handleSnooze(env: Env, token: string | null): Promise<Response> {
  if (!token) return errorPage(400, "Missing link.");
  const updated = await store.snoozeByToken(env.DB, token, SNOOZE_DAYS);
  if (!updated) {
    return errorPage(
      404,
      "That link is invalid or already used, or this subscriber isn't currently eligible to snooze " +
        "(already stopped, never confirmed, or too close to the actual deadline for any snooze link -- " +
        "even an older one from a prior reminder -- to push it back further)."
    );
  }
  // AuditLab SNOOZE-2 (2026-09-19): store.snoozeByToken() may have clamped
  // the actual pause shorter than SNOOZE_DAYS (never past the point where
  // the final reminder could still fire on or before the deadline) --
  // this page has the real `updated.snoozed_until` it returned, so it
  // states the actual date rather than repeating the fixed day-count as
  // a promise.
  // AuditLab SNOOZE-2 residual (2026-09-20): the clamp lands snoozed_until
  // at deadline-1, and the scheduler skips a subscriber THROUGH that date
  // (`sub.snoozed_until >= todayIso`) -- so the final reminder actually
  // fires ON the deadline day, not the day before it. "on or before" is
  // the accurate claim; "before" alone was falsified by the clamp's own
  // off-by-one, caught by AuditLab re-verifying this fix's own end-to-end
  // test, whose asOf lands on the deadline and whose own comment already
  // said "on or before".
  const resumeDateStr = updated.snoozed_until
    ? new Date(`${updated.snoozed_until}T00:00:00Z`).toLocaleDateString("en-US", {
        timeZone: "UTC",
        month: "long",
        day: "numeric",
      })
    : null;
  // AuditLab (2026-09-26, no live bug -- toLocaleDateString's output alphabet
  // provably can't contain <, > or ": verified hostile input to snoozed_until
  // parses to "Invalid Date" instead). escapeHtml() here is a no-op today;
  // it exists so a future edit (e.g. showing the raw ISO date instead) lands
  // inside a guard rather than replacing one that was never there.
  return htmlResponse(
    200,
    htmlPage(
      "You're all set",
      `<h1>Reminder paused</h1><p>We'll pick this back up${resumeDateStr ? ` on ${escapeHtml(resumeDateStr)}` : ` in ${SNOOZE_DAYS} days`}. ` +
        `You'll still get at least one more reminder on or before your deadline. ` +
        `If you renew before then, use the link in your original reminder email to mark it done early.</p>`
    )
  );
}

async function handleRearm(env: Env, token: string | null): Promise<Response> {
  if (!token) return errorPage(400, "Missing link.");
  const subscriber = await store.rearm(env.DB, token);
  if (!subscriber) {
    // "Bring your own date" (migration 0005): a user-provided-date subscriber
    // is a real, otherwise-eligible record that rearm() deliberately refused
    // (see that function's own comment) -- give them an honest, specific
    // reason rather than the generic "invalid or already used" message.
    if (await store.isUserDateRearmBlocked(env.DB, token)) {
      return errorPage(
        400,
        "Since we can't automatically know your next renewal date, we can't re-arm this reminder " +
          "for you. When you have your new expiration date, just sign up again at " +
          "deadline-radar.com -- it takes 10 seconds."
      );
    }
    return errorPage(404, "That link is invalid or already used, or this subscriber wasn't eligible to re-arm.");
  }
  return htmlResponse(
    200,
    htmlPage("Re-armed", "<h1>You're back in</h1><p>We'll remind you again as your next deadline approaches.</p>")
  );
}

// PREVIEW/STAGING CORS (2026-07-28): companion to firmSessionCookieSameSite()
// above. When env.STATIC_SITE_BASE_URL is set (never in production), the
// dashboard's fetch() calls are genuinely cross-origin (pages.dev site,
// workers.dev API), so the browser (a) sends a CORS preflight OPTIONS ahead
// of any PATCH/DELETE/JSON-body request and (b) requires an explicit,
// exact-origin Access-Control-Allow-Origin (not "*") plus
// Access-Control-Allow-Credentials on every response before it will expose
// the response to JS or send the cookie at all. Origin is always the exact
// preview site (never reflected from the request), matching the same site
// the cookie's SameSite=None already trusts.
function corsHeaders(env: Env): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": env.STATIC_SITE_BASE_URL || "",
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    Vary: "Origin",
  };
}

function withCorsHeaders(response: Response, env: Env): Response {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(corsHeaders(env))) headers.set(k, v);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

// AuditLab S-1, 2026-08-03: neither origin sent any of the 5 standard security
// response headers. GitHub Pages (the static site) can't be fixed from code --
// that side needs a Cloudflare Response Header Transform Rule -- but every
// response from THIS Worker can carry them. Set-if-absent so this never
// overrides a route's own more specific choice (e.g. the token-bearing action
// pages already set their own stricter frame-ancestors CSP + no-referrer).
// The CSP here covers only what this Worker's own HTML actually needs
// (htmlPage()'s inline <style>, no scripts, no external subresource,
// same-origin form posts) -- it says nothing about the static site's pages.
function withSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  const defaults: Record<string, string> = {
    "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    // Orchestrator abuse-test finding (2026-08-05, LOW, latent): every
    // response from this Worker is per-request/per-session (JSON API data
    // or a one-off confirmation/error page) and must never be cached by an
    // intermediary. Not currently exploitable -- Cf-Cache-Status is absent
    // on /api/* today, confirmed via distinct CF-RAYs on repeat calls, so
    // Cloudflare itself isn't caching these -- but nothing on the wire
    // currently SAYS that, so a future Cache Rule change or a corporate/ISP
    // proxy has no signal that a response is per-user. Applied here, the
    // one place that wraps every response this Worker returns -- including
    // the throw path, via fetch()'s outer catch (AuditLab SEC-114).
    "Cache-Control": "private, no-store",
    Vary: "Cookie",
  };
  for (const [k, v] of Object.entries(defaults)) {
    if (!headers.has(k)) headers.set(k, v);
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

async function routeRequest(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);

    // This Worker is bound to the deadline-radar.com/api/* route, so every
    // request arrives with an /api prefix the path checks below don't expect.
    // Strip it once here so "/api/health" -> "/health", "/api/subscribe" ->
    // "/subscribe", etc. Bare paths (used by the unit tests) pass through
    // unchanged, so this stays backward-compatible.
    if (url.pathname === "/api" || url.pathname === "/api/") {
      url.pathname = "/";
    } else if (url.pathname.startsWith("/api/")) {
      url.pathname = url.pathname.slice(4);
    }

    if (url.pathname === "/health") {
      // AuditLab DEPLOY-4 (LOW, 2026-09-26): opaque deployment id only --
      // never a git SHA -- see Env.CF_VERSION_METADATA's own comment for why.
      // MON-10 (AuditLab, 2026-10-02 / Orchestrator directive 2026-10-03): HomeLab's
      // live-age watchdog alerts when this is >= 21, but reads "not exposed" and stays
      // silent until the field exists -- per their contract, a plain JSON number, the
      // WORSE of as_of age and worst single-record age (the exact value
      // checkDataFreshness()'s own runtime guard compares against STALENESS_THRESHOLD_DAYS),
      // not a second, looser computation of our own.
      // MON-12 (AuditLab, 2026-10-03): dataFreshnessInfo() deliberately exports a -1
      // sentinel in age_days (not `stale`) when as_of_date itself is unparseable --
      // ST-3's own fix for failing open. -1 reads as healthy to HomeLab's `>= 21`
      // check ("live age -1d", alert=False) during the exact state where
      // checkDataFreshness() has already paused every signup and send. Omit the key
      // entirely in that case so the field-absence branch handles it instead of a
      // sentinel for "unknown" silently comparing as "fine".
      // MON-13 (AuditLab, 2026-10-03): omitting the age key overloads field-absence
      // with two meanings -- "not shipped yet" (before this field existed) and "the
      // as_of_date is unparseable" (after) -- so HomeLab's watchdog diagnoses a live
      // freshness failure as "AssetLab hasn't exposed the field". Also publishing
      // `stale` (HomeLab's own `live_check()` already reads it independently of the
      // age) gives that failure its own unambiguous signal, leaving absence to mean
      // only "not shipped."
      const freshness = dataFreshnessInfo(new Date());
      const body: { status: string; version: string | null; stale: boolean; worst_record_age_days?: number } = {
        status: "ok",
        version: env.CF_VERSION_METADATA?.id ?? null,
        stale: freshness.stale,
      };
      if (freshness.age_days !== -1) body.worst_record_age_days = freshness.age_days;
      return jsonResponse(200, body);
    }

    // Orchestrator directive (2026-10-05, Devin RED-approved): outreach
    // short links -- see tracked_links.ts for the allowlist, the click log
    // (migration 0089), and the automated-traffic classification. Bound to
    // its own deadline-radar.com/r/* Route (wrangler.toml) so the public
    // URL is https://deadline-radar.com/r/<code>, not nested under /api/.
    if (url.pathname.startsWith("/r/") && url.pathname.length > "/r/".length) {
      return handleTrackedLink(url, request, env, clientIp(request));
    }

    // Orchestrator directive (2026-09-25): MT Society of CPAs eConnect click
    // counter -- see handleMtcpaClick() in tracked_links.ts.
    if (url.pathname === "/go/mtcpa") {
      return handleMtcpaClick(env, clientIp(request));
    }

    const ip = clientIp(request);

    // /firm/licenses*, migration 0008's firm-dashboard JSON API (2026-07-28)
    // -- matched once here, up front, so every HTTP method branch below can
    // reuse the same parsed :id. Every handler these route to still starts
    // with requireFirmSession() as its own first line (see that function's
    // docstring); this parsing step is not itself an auth check.
    const firmLicenseRenewMatch = /^\/firm\/licenses\/([^/]+)\/renew$/.exec(url.pathname);
    const firmLicenseIdMatch = firmLicenseRenewMatch ? null : /^\/firm\/licenses\/([^/]+)$/.exec(url.pathname);

    // /firm/cpe/:id, same up-front-parsing pattern as /firm/licenses/:id
    // above -- 2026-07-30, CPE-hours tracker.
    const cpeEntryIdMatch = /^\/firm\/cpe\/([^/]+)$/.exec(url.pathname);

    // /firm/oauth-identities/:id -- same up-front parsing pattern.
    const oauthIdentityIdMatch = /^\/firm\/oauth-identities\/([^/]+)$/.exec(url.pathname);

    // /firm/mobility/completions/:id -- same up-front parsing pattern.
    // 2026-08-04, practice-privilege completion tracking (migration 0016).
    const mobilityCompletionIdMatch = /^\/firm\/mobility\/completions\/([^/]+)$/.exec(url.pathname);

    // /firm/licenses/:id/documents (upload/list) and /firm/documents/:id
    // (download/delete) -- roadmap #1/#2 (2026-08-07), same up-front
    // parsing pattern as every route above. Structurally distinct from
    // firmLicenseIdMatch/firmLicenseRenewMatch (a trailing /documents or a
    // different path prefix), so no ambiguity between them.
    const subscriberDocumentsMatch = /^\/firm\/licenses\/([^/]+)\/documents$/.exec(url.pathname);
    const documentDownloadMatch = /^\/firm\/documents\/([^/]+)\/download$/.exec(url.pathname);
    const documentIdMatch = /^\/firm\/documents\/([^/]+)$/.exec(url.pathname);
    // Roadmap #96/#157/#115 (2026-10-13): a distinct trailing segment, not
    // ambiguous with subscriberDocumentsMatch above (that one has no
    // trailing /extract).
    const subscriberDocumentsExtractMatch = /^\/firm\/licenses\/([^/]+)\/documents\/extract$/.exec(url.pathname);

    // /firm/licenses/:id/checklist and /firm/checklist/:id -- roadmap #303
    // (2026-08-31), same up-front parsing pattern as the documents routes
    // just above.
    const subscriberChecklistMatch = /^\/firm\/licenses\/([^/]+)\/checklist$/.exec(url.pathname);
    const checklistItemIdMatch = /^\/firm\/checklist\/([^/]+)$/.exec(url.pathname);

    // /firm/licenses/:id/attestations -- roadmap #304/#306 (2026-08-31).
    const subscriberAttestationsMatch = /^\/firm\/licenses\/([^/]+)\/attestations$/.exec(url.pathname);

    // /firm/licenses/:id/packet-export -- roadmap #305 (2026-08-31).
    const subscriberPacketExportMatch = /^\/firm\/licenses\/([^/]+)\/packet-export$/.exec(url.pathname);

    // /firm/sessions/:id -- roadmap #52 (2026-08-07), same up-front parsing pattern.
    const firmSessionIdMatch = /^\/firm\/sessions\/([^/]+)$/.exec(url.pathname);

    // /firm/members/:id/make-primary -- roadmap #51, matched BEFORE
    // firmMemberIdMatch below (same "renew before :id" disambiguation
    // firmLicenseRenewMatch/firmLicenseIdMatch already established) so a
    // POST to this path is never mistaken for a :id route with literal id
    // "make-primary".
    const firmMemberMakePrimaryMatch = /^\/firm\/members\/([^/]+)\/make-primary$/.exec(url.pathname);

    // /firm/members/:id -- migration 0045 (roadmap #11/#13/#14/#51), same
    // up-front parsing pattern. /firm/members/invite is matched separately
    // below (a literal path, not this dynamic :id form).
    const firmMemberIdMatch = firmMemberMakePrimaryMatch ? null : /^\/firm\/members\/([^/]+)$/.exec(url.pathname);

    // GET on an action path renders a confirmation PAGE only -- it never
    // changes state. Email providers (Gmail, corporate filters) automatically
    // GET the links in a message to scan them; if the action fired on GET, a
    // scan could silently stop/unsubscribe/re-arm a subscriber, or consume a
    // one-time link before the human ever clicks it. The state change happens
    // only on the POST below (the button on this page), which scanners don't do.
    if (request.method === "GET") {
      // /assistant/* (2026-08-27) -- read-only lookups for orchestrator's
      // chat-assistant droplet, see assistant.ts's own module docstring for
      // the full design reasoning. One shared rate-limit check up front
      // (not per-route) since all six share one bucket by design.
      if (url.pathname.startsWith("/assistant/")) {
        const allowed = await checkRateLimit(env.DB, ip, "assistant_api", RATE_LIMIT_ASSISTANT_API);
        if (!allowed) {
          return jsonResponse(429, { error: "Too many requests. Please try again later." });
        }
        try {
          if (url.pathname === "/assistant/deadline") return handleAssistantDeadline(url);
          if (url.pathname === "/assistant/cpe") return handleAssistantCpe(url);
          if (url.pathname === "/assistant/reinstatement") return handleAssistantReinstatement(url);
          if (url.pathname === "/assistant/renewal-fee") return handleAssistantRenewalFee(url);
          if (url.pathname === "/assistant/mobility") return handleAssistantMobility(url);
          if (url.pathname === "/assistant/rule-changes") return handleAssistantRuleChanges(url);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (url.pathname === "/attr/summary") {
        try {
          return await handleAttrSummary(request, env, ip);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (url.pathname === "/subscriber/licenses") {
        try {
          return await handleSubscriberLicensesList(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (url.pathname === "/subscriber/cpe") {
        try {
          return await handleSubscriberCpeEntriesList(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (url.pathname === "/firm/licenses") {
        try {
          return await handleFirmLicensesList(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      if (url.pathname === "/firm/calendar.ics") {
        try {
          return await handleFirmCalendarIcs(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      if (url.pathname === "/firm/activity") {
        try {
          return await handleFirmActivityList(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      if (url.pathname === "/firm/audit-trail") {
        try {
          return await handleAuditTrail(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      if (url.pathname === "/firm/oauth-identities") {
        try {
          return await handleOauthIdentitiesList(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      if (url.pathname === "/firm/sessions") {
        try {
          return await handleFirmSessionsList(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      if (url.pathname === "/firm/2fa/status") {
        try {
          return await handleFirm2faStatus(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      if (url.pathname === "/firm/members") {
        try {
          return await handleFirmMembersList(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      if (url.pathname === "/firm/mobility/coverage") {
        try {
          return await handleMobilityCoverage(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      if (url.pathname === "/firm/mobility/firm-coverage") {
        try {
          return await handleFirmMobilityCoverage(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      if (url.pathname === "/firm/cpe") {
        try {
          return await handleCpeEntriesList(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      if (url.pathname === "/firm/mobility/completions") {
        try {
          return await handleMobilityCompletionsList(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      if (subscriberDocumentsMatch) {
        try {
          return await handleDocumentList(request, env, subscriberDocumentsMatch[1] as string);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      if (documentDownloadMatch) {
        try {
          return await handleDocumentDownload(request, env, documentDownloadMatch[1] as string);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      if (subscriberChecklistMatch) {
        try {
          return await handleChecklistList(request, env, subscriberChecklistMatch[1] as string);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      if (subscriberAttestationsMatch) {
        try {
          return await handleAttestationList(request, env, subscriberAttestationsMatch[1] as string);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      if (subscriberPacketExportMatch) {
        try {
          return await handleFirmPacketExport(request, env, subscriberPacketExportMatch[1] as string);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      // SSO (2026-07-30). The provider id is constrained by the pattern
      // itself, and getConfiguredProvider() 404s anything unknown or
      // unconfigured -- so an unregistered provider cannot be reached by
      // guessing a URL.
      const oauthStartMatch = /^\/firm\/auth\/([a-z0-9-]+)\/start$/.exec(url.pathname);
      if (oauthStartMatch) {
        try {
          return await handleOauthStart(env, ip, oauthStartMatch[1] as string);
        } catch {
          return errorPage(400, "Something went wrong processing that request.");
        }
      }
      const oauthCallbackMatch = /^\/firm\/auth\/([a-z0-9-]+)\/callback$/.exec(url.pathname);
      if (oauthCallbackMatch) {
        try {
          return await handleOauthCallback(request, env, ip, oauthCallbackMatch[1] as string);
        } catch {
          return errorPage(400, "Something went wrong processing that request.");
        }
      }

      // Slack integration (2026-08-08, roadmap #20) -- same "connect an
      // integration to an already-authenticated account" shape as the SSO
      // routes above, but session-gated rather than provider-id-in-URL,
      // since there's only ever one provider (Slack) here.
      if (url.pathname === "/firm/integrations/slack/connect") {
        try {
          return await handleFirmSlackConnectStart(request, env);
        } catch {
          return errorPage(400, "Something went wrong processing that request.");
        }
      }
      if (url.pathname === "/firm/integrations/slack/callback") {
        try {
          return await handleFirmSlackConnectCallback(request, env);
        } catch {
          return errorPage(400, "Something went wrong processing that request.");
        }
      }

      if (ACTION_PATHS.has(url.pathname)) {
        const allowed = await checkRateLimit(env.DB, ip, "action", RATE_LIMIT_ACTION);
        if (!allowed) return errorPage(429, "Too many requests. Please try again later.");
        // /firm/demo-login is the one action path with no token to check --
        // see its own ACTION_PAGES comment.
        if (url.pathname === "/firm/demo-login") {
          return await actionConfirmPage(url.pathname, "", env, url.searchParams.get("to"));
        }
        const token = url.searchParams.get("token");
        if (!token) return errorPage(400, "That link is missing its token.");
        return await actionConfirmPage(url.pathname, token, env);
      }
      return errorPage(404, "Not found.");
    }

    if (request.method === "PATCH") {
      if (firmLicenseIdMatch) {
        try {
          return await handleFirmLicensePatch(request, env, firmLicenseIdMatch[1] as string);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      if (checklistItemIdMatch) {
        try {
          return await handleChecklistItemUpdate(request, env, checklistItemIdMatch[1] as string);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      if (url.pathname === "/firm/peer-review") {
        try {
          return await handlePeerReviewSet(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      if (url.pathname === "/firm/reply-to") {
        try {
          return await handleReplyToSet(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      if (url.pathname === "/firm/reminder-cadence") {
        try {
          return await handleReminderCadenceSet(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      if (url.pathname === "/firm/rule-change-alerts") {
        try {
          return await handleRuleChangeAlertsSet(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      if (url.pathname === "/firm/admin-digest") {
        try {
          return await handleAdminDigestSet(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      if (url.pathname === "/firm/integrations/teams") {
        try {
          return await handleFirmTeamsWebhookSet(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      if (firmMemberIdMatch) {
        try {
          return await handleFirmMemberRoleChange(request, env, firmMemberIdMatch[1] as string);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      if (url.pathname === "/subscriber/reminder-cadence") {
        try {
          return await handleSubscriberReminderCadenceSet(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      if (url.pathname === "/subscriber/notification-mode") {
        try {
          return await handleSubscriberNotificationModeSet(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      if (url.pathname === "/subscriber/ptin") {
        try {
          return await handleSubscriberPtinSet(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      return errorPage(404, "Not found.");
    }

    if (request.method === "DELETE") {
      if (oauthIdentityIdMatch) {
        try {
          return await handleOauthIdentityDelete(request, env, oauthIdentityIdMatch[1] as string);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      if (firmLicenseIdMatch) {
        try {
          return await handleFirmLicenseDelete(request, env, firmLicenseIdMatch[1] as string);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      if (cpeEntryIdMatch) {
        try {
          return await handleCpeEntryDelete(request, env, cpeEntryIdMatch[1] as string);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      if (checklistItemIdMatch) {
        try {
          return await handleChecklistItemDelete(request, env, checklistItemIdMatch[1] as string);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      if (mobilityCompletionIdMatch) {
        try {
          return await handleMobilityCompletionDelete(request, env, mobilityCompletionIdMatch[1] as string);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      if (firmSessionIdMatch) {
        try {
          return await handleFirmSessionRevoke(request, env, firmSessionIdMatch[1] as string);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      if (documentIdMatch) {
        try {
          return await handleDocumentDelete(request, env, documentIdMatch[1] as string);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      if (firmMemberIdMatch) {
        try {
          return await handleFirmMemberRemove(request, env, firmMemberIdMatch[1] as string);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      return errorPage(404, "Not found.");
    }

    if (request.method === "POST") {
      if (url.pathname === "/firm/licenses") {
        try {
          return await handleFirmLicenseCreate(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (firmLicenseRenewMatch) {
        try {
          return await handleFirmLicenseRenew(request, env, firmLicenseRenewMatch[1] as string);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (url.pathname === "/firm/cpe") {
        try {
          return await handleCpeEntryCreate(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (url.pathname === "/firm/nps") {
        try {
          return await handleNpsResponse(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      if (url.pathname === "/firm/nps/dismiss") {
        try {
          return await handleNpsDismiss(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      if (url.pathname === "/firm/integrations/slack/disconnect") {
        try {
          return await handleFirmSlackDisconnect(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      if (url.pathname === "/firm/testimonial") {
        try {
          return await handleTestimonialSubmit(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (subscriberDocumentsMatch) {
        try {
          return await handleDocumentUpload(request, env, subscriberDocumentsMatch[1] as string);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (subscriberDocumentsExtractMatch) {
        try {
          return await handleDocumentExtract(request, env, subscriberDocumentsExtractMatch[1] as string);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (subscriberChecklistMatch) {
        try {
          return await handleChecklistItemCreate(request, env, subscriberChecklistMatch[1] as string);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (subscriberAttestationsMatch) {
        try {
          return await handleAttestationCreate(request, env, subscriberAttestationsMatch[1] as string);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (url.pathname === "/firm/mobility/completions") {
        try {
          return await handleMobilityCompletionCreate(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (url.pathname === "/firm/billing/checkout") {
        try {
          return await handleFirmBillingCheckout(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (url.pathname === "/firm/licenses/active-picks") {
        try {
          return await handleFirmRosterActivePicks(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (url.pathname === "/firm/billing/portal") {
        try {
          return await handleFirmBillingPortal(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (url.pathname === "/firm/billing/cancel") {
        try {
          return await handleFirmBillingCancellationToggle(request, env, true);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (url.pathname === "/firm/billing/resume") {
        try {
          return await handleFirmBillingCancellationToggle(request, env, false);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (url.pathname === "/firm/account/delete") {
        try {
          return await handleFirmAccountDelete(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (url.pathname === "/firm/members/invite") {
        try {
          return await handleFirmMemberInvite(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (firmMemberMakePrimaryMatch) {
        try {
          return await handleFirmMemberMakePrimary(request, env, firmMemberMakePrimaryMatch[1] as string);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (url.pathname === "/stripe/webhook") {
        try {
          return await handleStripeWebhook(request, env);
        } catch (err) {
          // 400 rather than the generic 500; Stripe retries either way. A
          // throw after the ledger insert is repaired by that retry only on
          // the paths that reclaim an unfinished event (SEC-90 remedy 3:
          // checkout.session.completed, customer.subscription.deleted), and
          // only after the lease. noteWebhookHandlerThrow logs every throw and
          // leaves a daily stripe_handler_throw row; the per-event
          // `<event id>:throw` row is written inside handleStripeWebhook.
          await noteWebhookHandlerThrow(env, err);
          return jsonResponse(400, { error: "Webhook processing failed." });
        }
      }

      if (url.pathname === "/subscribe") {
        try {
          return await handleSubscribe(request, env, ip);
        } catch {
          return errorPage(400, "Something went wrong processing that request.");
        }
      }

      if (url.pathname === "/newsletter/subscribe") {
        try {
          return await handleNewsletterSubscribe(request, env, ip);
        } catch {
          return errorPage(400, "Something went wrong processing that request.");
        }
      }

      if (url.pathname === "/firm/lead") {
        try {
          return await handleFirmLead(request, env, ip);
        } catch {
          return errorPage(400, "Something went wrong processing that request.");
        }
      }

      if (url.pathname === "/firm/signup") {
        try {
          return await handleFirmSignup(request, env, ip);
        } catch {
          return errorPage(400, "Something went wrong processing that request.");
        }
      }

      if (url.pathname === "/firm/login") {
        try {
          return await handleFirmLogin(request, env, ip, ctx);
        } catch {
          return errorPage(400, "Something went wrong processing that request.");
        }
      }

      if (url.pathname === "/firm/login/password") {
        try {
          return await handleFirmPasswordLogin(request, env, ip);
        } catch {
          return errorPage(400, "Something went wrong processing that request.");
        }
      }

      if (url.pathname === "/firm/2fa/verify") {
        try {
          return await handleFirm2faVerify(request, env, ip);
        } catch {
          return errorPage(400, "Something went wrong processing that request.");
        }
      }

      if (url.pathname === "/firm/password") {
        try {
          return await handleFirmPasswordSet(request, env, ip);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (url.pathname === "/firm/2fa/enroll") {
        try {
          return await handleFirm2faEnroll(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (url.pathname === "/firm/2fa/enroll/confirm") {
        try {
          return await handleFirm2faEnrollConfirm(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (url.pathname === "/firm/2fa/disable") {
        try {
          return await handleFirm2faDisable(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (url.pathname === "/firm/sign-out-other-devices") {
        try {
          return await handleFirmSignOutOtherDevices(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (url.pathname === "/firm/change-email") {
        try {
          return await handleFirmChangeEmailRequest(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (url.pathname === "/firm/mobility/check") {
        try {
          return await handleMobilityCheck(request, env, ip);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (url.pathname === "/firm/mobility/firm-check") {
        try {
          return await handleFirmMobilityFirmCheck(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (url.pathname === "/firm/mobility/check-batch") {
        try {
          return await handleMobilityCheckBatch(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (url.pathname === "/firm/mobility/check-roster") {
        try {
          return await handleMobilityCheckRoster(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (url.pathname === "/firm/logout") {
        try {
          return await handleFirmLogout(request, env, ip);
        } catch {
          return errorPage(400, "Something went wrong processing that request.");
        }
      }

      if (url.pathname === "/subscriber/login") {
        try {
          return await handleSubscriberLoginRequest(request, env, ip, ctx);
        } catch {
          return errorPage(400, "Something went wrong processing that request.");
        }
      }

      if (url.pathname === "/subscriber/logout") {
        try {
          return await handleSubscriberLogout(request, env, ip);
        } catch {
          return errorPage(400, "Something went wrong processing that request.");
        }
      }

      if (url.pathname === "/subscriber/cpe") {
        try {
          return await handleSubscriberCpeEntryCreate(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (url.pathname === "/subscriber/change-email") {
        try {
          return await handleSubscriberChangeEmailRequest(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (url.pathname === "/subscriber/profile") {
        try {
          return await handleSubscriberProfileUpdate(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (url.pathname === "/subscriber/phone/start-verification") {
        try {
          return await handleSubscriberPhoneStartVerification(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      if (url.pathname === "/subscriber/phone/confirm-verification") {
        try {
          return await handleSubscriberPhoneConfirmVerification(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      if (url.pathname === "/subscriber/phone/opt-out") {
        try {
          return await handleSubscriberPhoneOptOut(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }
      if (url.pathname === "/sms/inbound") {
        try {
          return await handleSmsInbound(request, env);
        } catch {
          return new Response(`<?xml version="1.0" encoding="UTF-8"?><Response></Response>`, {
            status: 200,
            headers: { "Content-Type": "text/xml" },
          });
        }
      }
      if (url.pathname === "/email/events") {
        try {
          return await handleEmailEventsWebhook(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (url.pathname === "/firm/staff-cpe-reminder") {
        try {
          return await handleFirmStaffCpeReminder(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (url.pathname === "/firm/rule-change/notify") {
        try {
          return await handleFirmRuleChangeNotify(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (url.pathname === "/firm/questionnaire") {
        try {
          return await handleFirmQuestionnaireSubmit(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (url.pathname === "/firm/questionnaire/dismiss") {
        try {
          return await handleFirmQuestionnaireDismiss(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (url.pathname === "/firm/onboarding-checklist/dismiss") {
        try {
          return await handleOnboardingChecklistDismiss(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (url.pathname === "/firm/product-tour/dismiss") {
        try {
          return await handleProductTourDismiss(request, env);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (url.pathname === "/attr") {
        try {
          return await handleAttrBeacon(request, env, ip);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (url.pathname === "/assistant/chat") {
        try {
          return await handleAssistantChat(request, env, ip);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      if (url.pathname === "/assistant/ticket") {
        try {
          return await handleAssistantTicket(request, env, ip);
        } catch {
          return jsonResponse(400, { error: "Something went wrong processing that request." });
        }
      }

      // SecurityLab RL9 (2026-09-25, LOW-MEDIUM, live -- AuditLab's initial
      // "unreachable, routing-blocked" downgrade was itself wrong and
      // retracted: it probed the bare /debug/... path, which does 404
      // statically, but the real externally-reachable form is
      // /api/debug/run-reminder-pass -- /api is stripped BEFORE this match
      // (index.ts's own fetch() prefix-strip above), so the request reaches
      // this handler same as any other route). Previously gated on
      // env.EMAIL_ALLOWLIST being set -- the SAME inverted coupling
      // AuditLab's LOG-1 (2026-09-12) already fixed for full-body logging:
      // EMAIL_ALLOWLIST is a PREVIEW/STAGING-ONLY recipient restriction
      // (env.ts's own doc comment), not an auth control, so an operator
      // setting it as a safety measure would have silently also exposed
      // this endpoint to any anonymous caller. Decoupled onto its own
      // dedicated shared secret (the same dedicated-secret shape as
      // ASSISTANT_DROPLET_SHARED_SECRET, which this Worker only SENDS -- the
      // droplet does that comparison, ASSIST-CMP-1), compared with
      // constantTimeEqual() (password.ts) -- never `===`, which would reopen a timing side
      // channel a test suite can't catch (that property rests on this
      // comment and code review, not a test). Lets a human tester fire the
      // daily reminder cron on demand rather than waiting for the real
      // 18:00 UTC trigger.
      if (url.pathname === "/debug/run-reminder-pass") {
        const configuredSecret = env.DEBUG_REMINDER_PASS_SECRET;
        const suppliedSecret = request.headers.get("X-Debug-Secret");
        if (!configuredSecret || !suppliedSecret ||
            !constantTimeEqual(new TextEncoder().encode(suppliedSecret), new TextEncoder().encode(configuredSecret))) {
          return errorPage(404, "Not found.");
        }
        const allowed = await checkRateLimit(env.DB, ip, "debug_reminder_pass", RATE_LIMIT_DEBUG_REMINDER_PASS);
        if (!allowed) return errorPage(429, "Too many requests. Please try again later.");
        try {
          const summary = await runReminderPass(env);
          return jsonResponse(200, summary);
        } catch (err) {
          if (err instanceof SchedulerStaleDataError) {
            return jsonResponse(200, { paused: true, reason: "stale_reference_data", message: err.message });
          }
          return errorPage(500, "Reminder pass failed.");
        }
      }

      if (ACTION_PATHS.has(url.pathname)) {
        const allowed = await checkRateLimit(env.DB, ip, "action", RATE_LIMIT_ACTION);
        if (!allowed) return errorPage(429, "Too many requests. Please try again later.");
        // Token from the form body (our confirmation-page button) OR the URL
        // query (RFC 8058 List-Unsubscribe one-click POST, whose body is
        // "List-Unsubscribe=One-Click" and carries no token of its own).
        //
        // The query fallback is NOT allowed for the login routes (2026-07-31,
        // security review): it exists solely for that one-click unsubscribe
        // case, and on a route that hands out a session it just makes the
        // CSRF attack a one-liner -- no body to forge, only a URL. A login
        // token must arrive in the form body, alongside its nonce.
        const csrfRequired = ACTION_CSRF_REQUIRED_PATHS.has(url.pathname);
        let token = csrfRequired ? null : url.searchParams.get("token");
        let formNonce: string | null = null;
        // Only meaningful on /firm/login/verify -- see handleFirmLoginVerify()'s
        // own docstring for why this rides the same one-click form instead of
        // a separate step (2026-08-02, Devin's own feedback: signup never
        // surfaced a way to set a password at all).
        let optionalNewPassword: string | null = null;
        // Only meaningful on /firm/demo-login -- the hidden `to` field
        // actionConfirmPage() renders. Re-validated against
        // DEMO_LOGIN_DESTINATIONS again in handleDemoLogin() itself before
        // use -- never trust a form field's value just because this server
        // rendered it, since it round-trips through the visitor's browser.
        let demoDestination: string | null = null;
        try {
          const raw = await request.text();
          if (raw.length > 0 && raw.length <= MAX_BODY_BYTES) {
            const parsed = new URLSearchParams(raw);
            token = parsed.get("token") ?? token;
            formNonce = parsed.get(ACTION_CSRF_FIELD_NAME);
            optionalNewPassword = parsed.get("new_password");
            demoDestination = parsed.get("to");
          }
        } catch {
          // keep whatever the query gave us
        }
        if (csrfRequired && !actionCsrfOk(request, url.pathname, formNonce)) {
          // Deliberately does NOT consume the login token -- a victim hit by
          // this must still be able to use their own link afterwards.
          //
          // ValueLab pre-outreach walkthrough (2026-08-24, finding #5): this
          // copy is shared across all three ACTION_CSRF_REQUIRED_PATHS, but
          // "open the sign-in link from your email again" is nonsensical for
          // /firm/demo-login -- a demo visitor never received an email or a
          // link to reopen. Branches the one path that has no email/token at
          // all onto its own copy; /firm/login/verify and
          // /subscriber/login/verify are untouched.
          return errorPage(
            400,
            url.pathname === "/firm/demo-login"
              ? "That didn't go through -- please click \"Live Demo\" again to try once more."
              : "That sign-in couldn't be completed. Please open the sign-in link from your email " +
                  "again and use the button on that page."
          );
        }
        try {
          switch (url.pathname) {
            case "/confirm":
              return await handleConfirm(env, token);
            case "/newsletter/confirm":
              return await handleNewsletterConfirm(env, token);
            case "/newsletter/unsubscribe":
              return await handleNewsletterUnsubscribe(env, token);
            case "/unsubscribe":
              return await handleUnsubscribe(env, token);
            case "/unsubscribe/digest":
              return await handleDigestUnsubscribe(env, token);
            case "/unsubscribe/feature-idea":
              return await handleFeatureIdeaSignupUnsubscribe(env, token);
            case "/drip-course/unsubscribe":
              return await handleDripCourseUnsubscribe(env, token);
            case "/firm-admin-unsubscribe/rule-change":
              return await handleFirmAdminUnsubscribe(env, token, "rule-change");
            case "/firm-admin-unsubscribe/digest":
              return await handleFirmAdminUnsubscribe(env, token, "digest");
            case "/renewed":
              return await handleRenewed(env, token);
            case "/renewed-next-cycle":
              return await handleRenewedNextCycle(env, token);
            case "/rearm":
              return await handleRearm(env, token);
            case "/snooze":
              return await handleSnooze(env, token);
            case "/firm/login/verify":
              return await handleFirmLoginVerify(env, token, optionalNewPassword);
            case "/subscriber/login/verify":
              return await handleSubscriberLoginVerify(env, token);
            case "/roadmap/notify-confirm":
              return await handleRoadmapNotifyConfirm(env, token);
            case "/firm/demo-login":
              return await handleDemoLogin(env, ip, demoDestination);
          }
        } catch {
          return errorPage(400, "Something went wrong processing that request.");
        }
      }
    }

    return errorPage(404, "Not found.");
}


// ---------------------------------------------------------------------------
// Auth suite (2026-07-30): password login, password set/change, and SSO.
//
// The emailed magic link is NOT removed. It is demoted in the UI to the
// "no password yet / forgot password" path, and its existing route pair
// (/firm/login -> /firm/login/verify) is untouched. That matters for a
// concrete reason: every firm that existed before this change has NO
// password, so the emailed link is still their only way in. Deleting it
// would have locked out every current customer, including Devin's own
// production firm.
// ---------------------------------------------------------------------------

/**
 * POST /firm/login/password -- email + password.
 *
 * Anti-enumeration is the whole shape of this handler. Every failure path
 * -- no such firm, firm with no password set, wrong password -- returns
 * the SAME generic message, and the no-such-firm branch still burns an
 * equivalent PBKDF2 derivation via dummyVerifyForTiming(). Without that
 * dummy, a wrong email returns in ~5ms while a wrong password takes
 * ~120ms, which turns this form into a firm-directory oracle that
 * cheerfully confirms which accounting firms use the product.
 */
async function handleFirmPasswordLogin(request: Request, env: Env, ip: string): Promise<Response> {
  // LOGIN CSRF (2026-07-31, verification pass): this route ends in
  // Set-Cookie: dr_firm_session, and unlike the magic-link routes it has no
  // GET render to mint a nonce from -- so an attacker could auto-submit
  // their OWN credentials cross-site and silently sign the victim in as
  // themselves. See originAllowed()'s docstring. Checked FIRST, before the
  // rate limit, so a cross-site attempt cannot burn the victim's bucket.
  if (!originAllowed(request, env)) {
    return errorPage(400, "That sign-in couldn't be completed. Please sign in from the Deadline-Radar site.");
  }

  const ipAllowed = await checkRateLimit(env.DB, ip, "firm_password_login", RATE_LIMIT_FIRM_PASSWORD_LOGIN);
  if (!ipAllowed) {
    return errorPage(429, "Too many sign-in attempts from this address. Please try again later.");
  }

  let raw: string;
  try {
    raw = await request.text();
  } catch {
    return errorPage(400, "Something went wrong processing that request.");
  }
  if (raw.length === 0 || raw.length > MAX_BODY_BYTES) {
    return errorPage(400, "Request too large or empty.");
  }

  let form: Record<string, string>;
  try {
    form = Object.fromEntries(new URLSearchParams(raw).entries());
  } catch {
    return errorPage(400, "Something went wrong processing that request.");
  }

  const honeypotValue = form[HONEYPOT_FIELD_NAME];
  if (honeypotValue !== undefined && honeypotValue !== "") {
    return errorPage(400, INVALID_CREDENTIALS_MESSAGE);
  }

  // Deliberately does NOT control-char-check the password itself: a
  // password is never rendered or stored raw, and rejecting on content
  // here would leak that the field reached validation. The email is
  // checked, since it IS echoed into queries and logs.
  const email = (form.admin_email ?? "").trim();
  if (hasControlChars(email) || !isValidEmail(email)) {
    return errorPage(400, INVALID_CREDENTIALS_MESSAGE);
  }
  const password = form.password ?? "";

  // Out-of-range candidates are rejected HERE, before the firm lookup, and
  // still pay the full KDF cost.
  //
  // Both 2026-07-30 security reviews caught this independently, and one
  // reproduced it end to end: verifyPassword() returns early (no
  // derivation) for an empty or over-length password, while the
  // no-such-firm branch runs the full dummy derivation. That INVERTS the
  // timing signal this handler exists to remove -- a firm that exists WITH
  // a password answered in ~12ms, a nonexistent one in ~68ms, making a
  // fast reply a positive existence signal. Response bodies were
  // byte-identical throughout, which is why the original tests passed:
  // they asserted equal bodies, never equal work.
  //
  // Handling length uniformly for every email, before any lookup, means no
  // input shape can produce a branch that skips the derivation.
  if (password.length === 0 || password.length > MAX_PASSWORD_LEN) {
    await dummyVerifyForTiming(env.PASSWORD_PEPPER);
    return errorPage(400, INVALID_CREDENTIALS_MESSAGE);
  }

  // 2026-08-05: this route grants direct access on success (a password
  // check, not a magic-link email), so it deliberately does NOT pass
  // allowMissingToken -- unlike the other 5 verifyTurnstile() call sites
  // that stay permissive (VOTE-1, 2026-08-21: was 5, corrected after
  // handleRoadmapVote's permissive default was found un-re-decided and
  // switched to strict, leaving 6 permissive call sites; one of those,
  // handleRoadmapNotifySignup, was itself removed 2026-10-16 alongside the
  // public roadmap page, leaving 5 -- all still covered by a real "must
  // click a real emailed link" or double-opt-in gate), there is
  // no secondary fallback here. Relaxing it would mean a password-guessing
  // bot no longer needs to solve Turnstile at all, which is a real
  // regression on the one route that grants access directly -- so this
  // stays strict.
  //
  // AuditLab TS-2 (MEDIUM, 2026-08-05): the ORIGINAL copy here said "please
  // try again", which cannot succeed while the blocker stays active and
  // sends an ad-blocked visitor into a retry loop with no way out -- on
  // /firm-login/, the primary paid-firm sign-in path, no less. The fix is
  // not to relax the check (see above) but to point at the fallback that
  // already exists on the SAME page and IS relaxed: the magic-link "Email
  // me a sign-in link instead" option, unaffected by Turnstile since it
  // doesn't grant access directly. ajaxifyForm() shows this text inline on
  // /firm-login/ without navigating away, so that link is already visible
  // right there when this message renders.
  const turnstile = await checkTurnstile(form["cf-turnstile-response"], env.TURNSTILE_SECRET_KEY);
  if (turnstile === "unavailable") {
    // AuditLab RL-15: our dependency failed, not the caller; refund the slot.
    await releaseRateLimitHit(env.DB, ip, "firm_password_login");
    return errorPage(503, TURNSTILE_UNAVAILABLE_MESSAGE);
  }
  if (turnstile !== "ok") {
    return errorPage(
      400,
      "Verification failed. If you use an ad blocker or privacy extension, it may be blocking " +
        "our security check for password sign-in specifically -- use \"Email me a sign-in link " +
        "instead\" below, which doesn't need it."
    );
  }

  // Second bucket, keyed on the ACCOUNT rather than the source IP. Per-IP
  // throttling alone does nothing against a distributed attack aimed at
  // one high-value firm. Keyed on the normalized email so case/whitespace
  // variants share a bucket instead of each getting a fresh allowance.
  const accountAllowed = await checkRateLimit(
    env.DB,
    `account:${store.normalizeEmail(email)}`,
    "firm_password_login_account",
    RATE_LIMIT_FIRM_PASSWORD_LOGIN
  );
  if (!accountAllowed) {
    return errorPage(429, "Too many sign-in attempts for this account. Please try again later.");
  }

  // migration 0045: findFirmMemberByEmail(), not findFirmByAdminEmail() --
  // a password login authenticates a SPECIFIC member, not "the firm."
  const member = await store.findFirmMemberByEmail(env.DB, email);

  if (!member || !member.password_hash) {
    // No account, or an account that has never set a password (SSO-only or
    // magic-link-only). Burn comparable work so this branch is not
    // distinguishable by timing, then fail identically.
    await dummyVerifyForTiming(env.PASSWORD_PEPPER);
    return errorPage(400, INVALID_CREDENTIALS_MESSAGE);
  }

  const ok = await verifyPassword(
    password,
    {
      algo: member.password_algo ?? undefined,
      salt: member.password_salt ?? undefined,
      iterations: member.password_iterations ?? undefined,
      rounds: member.password_rounds ?? undefined,
      hash: member.password_hash,
    },
    env.PASSWORD_PEPPER
  );
  if (!ok) {
    return errorPage(400, INVALID_CREDENTIALS_MESSAGE);
  }

  // Checked AFTER password verification, deliberately -- moving this earlier
  // would let a caller distinguish "wrong password" from "suspended account"
  // by response, handing an attacker free account-status enumeration on top
  // of a correct guess. Once they've proven they hold the real password,
  // revealing suspension is no longer a new leak. (AuditLab F-1, 2026-08-02.)
  const firm = await store.getFirmById(env.DB, member.firm_id);
  if (!firm || firm.status !== "active") {
    return errorPage(403, "This account isn't active. Get in touch and we'll sort it out.");
  }

  // Roadmap #53: gate at the EARLIEST point after credential proof, before
  // ANY side effect (the rehash upgrade below is itself a side effect,
  // though a harmless one) -- mirrors handleFirmLoginVerify()'s own gate
  // placement and the same reasoning migration 0047's docstring gives:
  // this is the "credential proven, TOTP not yet entered" boundary, not
  // just "before createSession()".
  if (member.totp_enrolled_at) {
    const { rawToken } = await store.createFirm2faPendingToken(env.DB, member.id, firm.id, "login", null);
    return new Response(null, {
      status: 302,
      headers: { Location: `${env.STATIC_SITE_BASE_URL || ""}/firm-login/2fa/?pending=${encodeURIComponent(rawToken)}` },
    });
  }

  // Successful login is the only moment the plaintext is legitimately in
  // hand, so it is the only moment an outdated work factor can be upgraded
  // without asking the user to do anything.
  if (
    needsRehash(
      {
        algo: member.password_algo ?? undefined,
        iterations: member.password_iterations ?? undefined,
        rounds: member.password_rounds ?? undefined,
        hash: member.password_hash,
      },
      env.PASSWORD_PEPPER
    )
  ) {
    try {
      await store.setFirmMemberPassword(env.DB, member.id, await hashPassword(password, env.PASSWORD_PEPPER));
    } catch {
      // A failed opportunistic upgrade must never fail the login itself.
    }
  }

  // A brand-new session row per login (never reusing or accepting a
  // caller-supplied identifier) is what makes session fixation impossible
  // here: there is no way to pre-plant a session id and have it become
  // authenticated.
  const { rawSessionToken } = await store.createSession(env.DB, firm.id, member.id);
  await store.markFirmMemberJoined(env.DB, member.id);
  return new Response(null, {
    status: 302,
    headers: {
      Location: `${env.STATIC_SITE_BASE_URL || ""}/firm-dashboard/`,
      "Set-Cookie": firmSessionSetCookieHeader(rawSessionToken, env),
    },
  });
}

// ---------------------------------------------------------------------------
// Mobility / practice-privilege checks (2026-07-30). PAY-GATED -- the first
// premium-only feature in this Worker.
//
// Two properties matter more than anything else here, and both are enforced
// at this layer rather than trusted to the caller:
//   * the entitlement check happens BEFORE any determination is computed,
//     so a non-paying firm never receives a result, not even a cached one;
//   * every response carries the not-legal-advice disclaimer and, where one
//     exists, the citation -- the UI cannot render a determination without
//     them because they arrive in the same payload.
// ---------------------------------------------------------------------------

/** Rules are looked up by slug. Built once at module load rather than per
 * request -- the dataset is static and small. */
const MOBILITY_RULES_BY_SLUG: Record<string, MobilityRuleRow> = Object.create(null);
for (const raw of (mobilityRulesData.records ?? []) as unknown[]) {
  // normalizeRuleRow() coerces every field to a strict tri-state and drops
  // unusable rows. Without it, an OMITTED key in the JSON reads as
  // `undefined`, passes both the `=== null` and `=== false` guards
  // downstream, and yields a green "practice privilege exists" verdict for
  // a row that verified nothing -- reproduced over HTTP in the 2026-07-30
  // review. TypeScript cannot catch this at the JSON boundary.
  const row = normalizeRuleRow(raw);
  if (row) MOBILITY_RULES_BY_SLUG[row.state_slug] = row;
}

/**
 * GET /firm/mobility/coverage -- which states we hold verified rules for.
 *
 * Exists so the UI can be HONEST about coverage up front rather than
 * letting a firm run a check and discover we have nothing. Returns the
 * covered slugs and the dataset's as-of date; deliberately does not return
 * the rules themselves (that is the paid determination).
 *
 * Pay-gated like the check itself: coverage is a product detail, and
 * leaking the shape of the premium dataset to non-subscribers is free
 * competitive intelligence for the incumbents this feature competes with.
 */
async function handleMobilityCoverage(request: Request, env: Env): Promise<Response> {
  // Roadmap #153: unmetered for a multi-person free-tier trial firm, same
  // as check-batch below -- this is "which states we have data for," not a
  // determination, and it's part of what "read-only Map" unlocks.
  const session = await requireFirmSessionAndPaidTier(request, env, { allowMultiPersonFreeTrial: true });
  if (session instanceof Response) return session;

  const covered = Object.values(MOBILITY_RULES_BY_SLUG).map((r) => ({
    state_slug: r.state_slug,
    state: r.state,
    confidence: r.confidence,
    verified_date: r.verified_date,
  }));
  return jsonResponse(200, {
    covered,
    covered_count: covered.length,
    as_of: (mobilityRulesData._meta as Record<string, unknown> | undefined)?.as_of_date ?? null,
    disclaimer: MOBILITY_DISCLAIMER,
  });
}

/** Rules are looked up by slug. Built once at module load, same reasoning
 * as MOBILITY_RULES_BY_SLUG above -- the dataset is static and small.
 * firm_mobility_rules.json is keyed by slug directly (no `records` array
 * wrapper, unlike mobility_rules.json), so this iterates Object.values(). */
const FIRM_MOBILITY_RULES_BY_SLUG: Record<string, FirmMobilityRuleRow> = Object.create(null);
for (const raw of Object.values(firmMobilityRulesData as Record<string, unknown>)) {
  const row = normalizeFirmRuleRow(raw);
  if (row) FIRM_MOBILITY_RULES_BY_SLUG[row.stateSlug] = row;
}

// AuditLab STALE-10 (LOW, 2026-08-21, orchestrator-approved): the actual
// check+send pass lives in scheduler.ts as runMobilityStalenessAlertPass()
// -- check_send_pass_consent_gate_coverage() (preship_gate.py) requires
// every run*Pass dispatched from scheduled() to be DEFINED in scheduler.ts
// with its own requireSendApproval() call inside, same structural
// enforcement every other cron pass already has. See that function's own
// docstring in scheduler.ts for the full mechanism.

/**
 * GET /firm/mobility/firm-coverage -- which states we hold verified
 * FIRM-level (not individual) registration rules for. Same "be honest
 * about coverage before letting a firm run a check" and pay-gating
 * reasoning as handleMobilityCoverage() above -- deliberately a SEPARATE
 * endpoint/dataset rather than folded into that one, since roadmap #318's
 * own framing is "separate from individual mobility... this was a real
 * gap," a structurally different question with its own citations.
 */
async function handleFirmMobilityCoverage(request: Request, env: Env): Promise<Response> {
  const session = await requireFirmSessionAndPaidTier(request, env);
  if (session instanceof Response) return session;

  const rows = Object.values(FIRM_MOBILITY_RULES_BY_SLUG);
  const covered = rows.map((r) => ({
    state_slug: r.stateSlug,
    state: r.state,
    confidence: r.confidence,
    verified_date: r.verifiedDate,
  }));
  const asOf = rows.reduce<string | null>((latest, r) => {
    if (!r.verifiedDate) return latest;
    if (!latest || r.verifiedDate > latest) return r.verifiedDate;
    return latest;
  }, null);
  return jsonResponse(200, {
    covered,
    covered_count: covered.length,
    as_of: asOf,
    disclaimer: MOBILITY_DISCLAIMER,
  });
}

/**
 * POST /firm/password -- set a first password, or change an existing one.
 *
 * Requires a live session. If the firm ALREADY has a password, the current
 * one must be supplied: a session cookie alone must not be enough to
 * silently rotate the credential, or an attacker with a stolen cookie
 * could lock the real owner out permanently. When no password exists yet
 * (the normal case right after a magic-link sign-in), there is nothing to
 * prove and the current-password field is not required.
 */
async function handleFirmPasswordSet(request: Request, env: Env, ip: string): Promise<Response> {
  const session = await requireFirmSession(request, env);
  if (session instanceof Response) return session;

  // CSRF defense-in-depth (2026-08-05) -- see handleFirmLicenseCreate's own comment.
  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  const staleRefusal = await passwordlessStaleRefusal(env, session);
  if (staleRefusal) return staleRefusal;

  // Size-capped like every other JSON route in this file (the others go
  // through readFirmLicenseJsonBody). Flagged in review as the one
  // deviation from that convention.
  //
  // CSRF defense-in-depth -- see readFirmLicenseJsonBody()'s own comment.
  // Especially load-bearing on THIS route: it sets the firm's password.
  const passwordSetContentType = request.headers.get("content-type") ?? "";
  if (!passwordSetContentType.toLowerCase().startsWith("application/json")) {
    return jsonResponse(400, { error: "Expected a JSON request body." });
  }
  let raw: string;
  try {
    raw = await request.text();
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }
  if (raw.length === 0 || raw.length > MAX_BODY_BYTES) {
    return jsonResponse(400, { error: "Request too large or empty." });
  }
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }

  const newPassword = typeof body.new_password === "string" ? body.new_password : "";
  const currentPassword = typeof body.current_password === "string" ? body.current_password : "";

  const strength = validatePasswordStrength(newPassword);
  if (!strength.ok) {
    return jsonResponse(400, { error: strength.error });
  }

  const firm = await store.getFirmById(env.DB, session.firmId);
  if (!firm) {
    return jsonResponse(404, { error: "Not found." });
  }
  // migration 0045: a password is now set on the SIGNED-IN MEMBER, not the
  // firm -- every check below (current-password proof, the hash itself)
  // reads/writes session.memberId's own firm_members row.
  const member = await store.getFirmMemberById(env.DB, session.firmId, session.memberId);
  if (!member) {
    return jsonResponse(404, { error: "Not found." });
  }

  // Task #27 (2026-08-06, Devin's explicit call): unconditional, no
  // exception for a password-RESET-authorized session either. An earlier
  // version of this gate left that path open (redeeming a reset link
  // proves control of the account's registered inbox) -- Devin explicitly
  // didn't want "Forgot password" to work for this account AT ALL, not
  // even for someone who genuinely controls the inbox, so there is no
  // self-serve rotation path left for a demo_locked firm by design.
  // Rotating the password is now an operator action only (ask
  // AssetLab/orchestrator to do it directly), never something reachable
  // from the public site.
  if (firm.demo_locked) {
    return jsonResponse(403, {
      error: "This is a shared demo account. Password changes aren't available for this account.",
    });
  }

  // SEC-107 (SecurityLab LOW, AuditLab CONFIRMED, 2026-11-19): two buckets.
  // The IP bucket alone did not bound current-password guesses against one
  // member, because rotating source addresses resets it. The member bucket
  // does, the same way handleFirm2faVerify() pairs ip with account.
  // SEC-108 (SecurityLab LOW, AuditLab CONFIRMED, 2026-11-19): the second key
  // is session.sessionId, not session.memberId. This handler is an eviction
  // control (deleteOtherSessionsForMember below), and SEC-71's comment on
  // handleFirmSessionRevoke() already says why: a per-member key lets a stolen
  // session drain the budget for the owner it is meant to help. A stolen cookie
  // is one session and cannot mint another without a credential it does not
  // carry, so this still bounds SEC-107's guesses; and a reset-link redemption
  // always arrives on a freshly minted session, so it gets an untouched budget.
  // A firmId key is worse still: one member could spend the whole firm's
  // budget. Both slots are spent here, after every
  // refusal a caller can trigger for free (including the demo_locked 403, which
  // would otherwise let any holder of the shared demo session drain the demo
  // member's budget), and before the credential check and the hash.
  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  const allowed = await checkRateLimit(env.DB, ip, "firm_password_set", RATE_LIMIT_FIRM_PASSWORD_SET);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many attempts. Please try again later." });
  }
  const sessionAllowed = await checkRateLimit(env.DB, session.sessionId, "firm_password_set_session", RATE_LIMIT_FIRM_PASSWORD_SET_SESSION);
  if (!sessionAllowed) {
    return jsonResponse(429, { error: "Too many attempts. Please try again later." });
  }

  // A session minted by redeeming a password-RESET link is exempt from
  // proving the old password (migration 0014). It has to be: the person who
  // clicked "Forgot password" is by definition the person who cannot supply
  // it, so requiring it would leave the reset flow refusing the only user it
  // exists for. The exemption is safe because that session proves control of
  // the account's own inbox -- stronger evidence than the cookie the
  // prove-the-old-password rule guards against -- and it is spent below, so
  // one emailed link authorises exactly one password set. SEC-48: a member
  // setting a FIRST password has none to prove, so needs a recent sign-in.
  if (member.password_hash && !session.passwordResetAuthorized) {
    const currentOk = await verifyPassword(
      currentPassword,
      {
        algo: member.password_algo ?? undefined,
        salt: member.password_salt ?? undefined,
        iterations: member.password_iterations ?? undefined,
        rounds: member.password_rounds ?? undefined,
        hash: member.password_hash,
      },
      env.PASSWORD_PEPPER
    );
    if (!currentOk) {
      return jsonResponse(400, { error: "That current password isn't right." });
    }
  } else if (!member.password_hash && !session.passwordResetAuthorized && !session.recentlyAuthenticated) {
    return passwordlessReauthRequired();
  }

  // PREVENT-1 (AuditLab, 2026-08-20): setFirmMemberPassword() now reports
  // whether a row actually changed. This is the one real-money call site
  // (unlike the two opportunistic-upgrade sites elsewhere, which must
  // never fail the request they're piggybacking on) -- if the member row
  // vanished between the read above and this write, every step after it
  // (ending other sessions, sending the "your password changed" security
  // email) would otherwise proceed on a false premise. Fail loudly instead
  // of silently claiming success for a write that didn't happen.
  const passwordChanged = await store.setFirmMemberPassword(env.DB, member.id, await hashPassword(newPassword, env.PASSWORD_PEPPER));
  if (!passwordChanged) {
    return jsonResponse(404, { error: "Not found." });
  }

  // Changing a password must end every OTHER session. If the reason for
  // the change is that a session was stolen, leaving that session alive
  // makes the change cosmetic -- the attacker just keeps using the cookie
  // they already hold. The caller's own session survives so they aren't
  // logged out of the tab they're sitting in.
  // migration 0045: scoped to THIS member's own other sessions, not every
  // member of the firm -- see deleteOtherSessionsForMember()'s own
  // docstring for why the firm-wide version would be a real bug here.
  const endedSessions = await store.deleteOtherSessionsForMember(env.DB, member.id, session.sessionId);

  // ...and every UNUSED sign-in / reset link (2026-07-31). Same reasoning one
  // step earlier in the chain: an outstanding emailed link is a live bearer
  // credential for this account, so finishing a reset while leaving older
  // links redeemable would make the reset only half-true. Cheap, and it also
  // tidies up the duplicates people generate by clicking "email me a link"
  // several times when the first is slow to arrive.
  await store.invalidateOutstandingLoginTokensForMember(env.DB, member.id);

  // Spend the one-shot reset authority. Left set, it would sit on a 30-day
  // session and allow unlimited future password rewrites without the old
  // password -- exactly what the rule above exists to prevent.
  await store.clearSessionResetAuthorization(env.DB, session.sessionId);

  // Notify the account owner. This is the DETECTION control for the hole
  // the security review found: every firm predating migration 0010 has no
  // password, so the "prove the current password" branch above does not
  // run for them -- meaning a single stolen session cookie can mint a
  // permanent credential AND (via the line above) sign the real owner out
  // everywhere. Without this email the owner sees only one logout, which
  // is indistinguishable from ordinary session expiry.
  //
  // Best-effort and never allowed to fail the request, matching every
  // other send in this file: a mail outage must not leave the user unsure
  // whether their password actually changed.
  //
  // Guarded and capped exactly like issueAndSendFirmLoginLink(): no API key
  // means no send (unconfigured degrades to silence, not an error), and it
  // counts against the same daily circuit breaker. It does NOT bypass the
  // cap: SEC-109 moved it above the non-auth line as an authCritical
  // "firm_session" send, which is still bounded by that class's own daily
  // admission share (sender.ts AUTH_SEND_CLASS_TENTHS). The old reason for
  // keeping notices below the line -- an uncapped notice would let an
  // attacker burn the quota -- assumed the only options were "capped" and
  // "unbounded"; a bounded class answers it.
  if (env.RESEND_API_KEY) {
    try {
      const underCap = await checkAndCountActionSend(env.DB, actionDailySendCap(env), { authCritical: "firm_session" });
      if (underCap) {
        // migration 0045: notifies the MEMBER whose password actually
        // changed, not the firm's primary contact -- a teammate's password
        // change is that teammate's own security event, not necessarily
        // something every other member should be emailed about.
        const built = buildFirmPasswordChangedEmail(firm.name, new Date().toISOString(), member.name);
        await sendEmail(env.RESEND_API_KEY, member.email, built, env.EMAIL_ALLOWLIST, env.EMAIL_PREVIEW_LOG_BODY);
      }
    } catch {
      // Intentionally swallowed -- see above.
    }
  }

  return jsonResponse(200, { ok: true, other_sessions_ended: endedSessions });
}

/**
 * GET /firm/2fa/status -- roadmap #53. Read-only, same shape as
 * handleFirmSessionsList()/handleFirmIdentitiesList() just above: session-
 * gated only, no CSRF/rate-limit needed for a read. Lets the Account tab
 * render "Enable"/"Disable" without guessing from any other endpoint's
 * side data.
 */
async function handleFirm2faStatus(request: Request, env: Env): Promise<Response> {
  const session = await requireFirmSession(request, env);
  if (session instanceof Response) return session;
  const member = await store.getFirmMemberById(env.DB, session.firmId, session.memberId);
  if (!member) {
    return jsonResponse(404, { error: "Not found." });
  }
  const enabled = Boolean(member.totp_enrolled_at);
  const backupCodesRemaining = enabled ? await store.countUnusedFirmMemberBackupCodes(env.DB, member.id) : 0;
  return jsonResponse(200, { enabled, backup_codes_remaining: backupCodesRemaining });
}

/**
 * POST /firm/2fa/enroll -- roadmap #53, enrollment step 1. Generates a fresh
 * secret and returns it (base32 + otpauth:// URI) for the caller to add to
 * an authenticator app. Deliberately persists NOTHING yet -- the secret
 * only becomes real once handleFirm2faEnrollConfirm() proves a code was
 * actually derived from it, so an abandoned enrollment (closed tab, changed
 * mind) leaves no half-enrolled row to clean up. The secret goes back to the
 * client in the clear for display, and ALSO sealed in `enrollment_token`
 * (SEC-48), which is the only place /enroll/confirm reads it from -- so the
 * step-up gate below is a real boundary, not flow control a caller can skip
 * by going straight to confirm with a secret of its own.
 */
async function handleFirm2faEnroll(request: Request, env: Env): Promise<Response> {
  const session = await requireFirmSession(request, env);
  if (session instanceof Response) return session;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  if (!env.TOTP_ENCRYPTION_KEY) {
    return jsonResponse(503, { error: "Two-factor authentication isn't available right now. Please try again later." });
  }

  const staleRefusal = await passwordlessStaleRefusal(env, session);
  if (staleRefusal) return staleRefusal;

  // SEC-70: shape refusals sit above the slot, because this bucket is shared
  // with /enroll/confirm and 8 malformed POSTs would otherwise veto both. The
  // limiter stays above the two D1 reads and the password check below it.
  let raw: string;
  try {
    raw = await request.text();
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }
  if (raw.length > MAX_BODY_BYTES) {
    return jsonResponse(400, { error: "Request too large." });
  }
  let body: Record<string, unknown> = {};
  if (raw.length > 0) {
    try {
      body = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return jsonResponse(400, { error: "Something went wrong processing that request." });
    }
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }

  const allowed = await checkRateLimit(env.DB, session.memberId, "firm_2fa_enroll", RATE_LIMIT_FIRM_2FA_ENROLL);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many attempts. Please try again later." });
  }

  const firm = await store.getFirmById(env.DB, session.firmId);
  const member = await store.getFirmMemberById(env.DB, session.firmId, session.memberId);
  if (!firm || !member) {
    return jsonResponse(404, { error: "Not found." });
  }
  // Same posture as SSO-linking's own demo_locked refusal (Task #27): the
  // shared demo account is used by many people who all need the same
  // sign-in to keep working. Two-factor authentication tying sign-in to
  // ONE person's authenticator app would lock everyone else out of the
  // exact account this exists to let anyone freely try.
  // migration 0079: is_test_tenant gets the same front-door block as
  // demo_locked immediately above -- never demo_locked itself.
  if (firm.demo_locked || firm.is_test_tenant) {
    return jsonResponse(400, { error: "Two-factor authentication isn't available for this shared demo account." });
  }
  if (member.totp_enrolled_at) {
    return jsonResponse(400, { error: "Two-factor authentication is already enabled on this account. Disable it first to re-enroll." });
  }

  // AuditLab 2FA-2 (MEDIUM, 2026-08-07): every other credential-changing
  // action in this file requires step-up (handleFirmPasswordSet,
  // handleFirmChangeEmailRequest's own EMAILCHG-1 fix, account deletion's
  // DELETE-1 fix) -- enrollment was the outlier. Without this, a stolen
  // session enrolls 2FA with an ATTACKER-controlled secret and receives the
  // 8 backup codes in the response, locking the real owner out of their own
  // account with no self-recovery path (disable itself requires a TOTP/
  // backup code the attacker now holds) -- strictly worse than the
  // email-change hijack EMAILCHG-1 already established as worth gating.
  // Mirrors handleFirmChangeEmailRequest's exact gate, including the same
  // two exemptions: skipped when the firm has no password yet (a magic-
  // link-only firm must still be able to use this feature) or the session
  // is passwordResetAuthorized (already proved control of the inbox via a
  // fresh reset link). SEC-48: the no-password case is no longer skipped --
  // it needs a recent sign-in instead (passwordlessReauthRequired).
  const currentPassword = typeof body.current_password === "string" ? body.current_password : "";
  if (member.password_hash && !session.passwordResetAuthorized) {
    const currentOk = await verifyPassword(
      currentPassword,
      {
        algo: member.password_algo ?? undefined,
        salt: member.password_salt ?? undefined,
        iterations: member.password_iterations ?? undefined,
        rounds: member.password_rounds ?? undefined,
        hash: member.password_hash,
      },
      env.PASSWORD_PEPPER
    );
    if (!currentOk) {
      return jsonResponse(400, { error: "That current password isn't right." });
    }
  } else if (!member.password_hash && !session.passwordResetAuthorized && !session.recentlyAuthenticated) {
    return passwordlessReauthRequired();
  }

  // SEC-47: spend the one-shot reset authority, same as handleFirmPasswordSet.
  // /enroll/confirm has no step-up of its own, so this route is the only
  // place the authority can be spent for the 2FA leg.
  if (session.passwordResetAuthorized) {
    await store.clearSessionResetAuthorization(env.DB, session.sessionId);
  }

  const secret = generateTotpSecretBase32();
  const enrollmentToken = await sealEnrollmentSecret(secret, member.id, session.sessionId, env.TOTP_ENCRYPTION_KEY);
  return jsonResponse(200, {
    secret,
    otpauth_uri: buildOtpauthUri(secret, member.email, "Deadline-Radar"),
    enrollment_token: enrollmentToken,
  });
}

/**
 * POST /firm/2fa/enroll/confirm -- roadmap #53, enrollment step 2. Body:
 * enrollment_token (sealed by /enroll for this member and session), code
 * (what the member's app shows for it right now). SEC-48: the secret comes
 * ONLY from the token; a body `secret` is ignored. Verifying a code against
 * a client-supplied secret proves nothing (the client picked the secret), so
 * the token is what makes /enroll's step-up gate cover this write.
 *
 * Refuses outright if the member is already enrolled -- without this, a
 * stolen session could silently swap out a legitimate member's TOTP secret
 * for an attacker-controlled one, which would be a full account takeover
 * masquerading as "re-enrollment." Disabling has its own step-up-gated
 * route (handleFirm2faDisable) for a reason; this must never become a side
 * door around it.
 */
async function handleFirm2faEnrollConfirm(request: Request, env: Env): Promise<Response> {
  const session = await requireFirmSession(request, env);
  if (session instanceof Response) return session;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  if (!env.TOTP_ENCRYPTION_KEY) {
    return jsonResponse(503, { error: "Two-factor authentication isn't available right now. Please try again later." });
  }

  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("application/json")) {
    return jsonResponse(400, { error: "Expected a JSON request body." });
  }
  let raw: string;
  try {
    raw = await request.text();
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }
  if (raw.length === 0 || raw.length > MAX_BODY_BYTES) {
    return jsonResponse(400, { error: "Request too large or empty." });
  }
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }

  const enrollmentToken = typeof body.enrollment_token === "string" ? body.enrollment_token.trim() : "";
  const code = typeof body.code === "string" ? body.code.trim() : "";
  if (!code) {
    return jsonResponse(400, { error: "Enter the 6-digit code from your authenticator app." });
  }
  const secret = enrollmentToken
    ? await openEnrollmentSecret(enrollmentToken, session.memberId, session.sessionId, env.TOTP_ENCRYPTION_KEY)
    : null;
  if (!secret) {
    return jsonResponse(400, { error: "That setup has expired. Please start two-factor setup again." });
  }

  // SEC-68: metered only once the caller holds a real token, which only a
  // session past /enroll's step-up can have. This bucket is the code-guessing
  // bound and is shared with /enroll, so metering any earlier let a stolen
  // stale session fill it with junk posts and veto the owner's enrollment.
  const allowed = await checkRateLimit(env.DB, session.memberId, "firm_2fa_enroll", RATE_LIMIT_FIRM_2FA_ENROLL);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many attempts. Please try again later." });
  }

  const firm = await store.getFirmById(env.DB, session.firmId);
  const member = await store.getFirmMemberById(env.DB, session.firmId, session.memberId);
  if (!firm || !member) {
    return jsonResponse(404, { error: "Not found." });
  }
  // Defense-in-depth: the SAME check handleFirm2faEnroll already makes,
  // repeated here rather than trusted from that earlier call -- a client
  // could otherwise hold a secret from before a firm became demo_locked
  // and confirm it after, same "don't trust an earlier gate alone" posture
  // as this file's own M1 fix for email_change/password purposes.
  // migration 0079: is_test_tenant gets the same front-door block as
  // demo_locked immediately above -- never demo_locked itself.
  if (firm.demo_locked || firm.is_test_tenant) {
    return jsonResponse(400, { error: "Two-factor authentication isn't available for this shared demo account." });
  }
  if (member.totp_enrolled_at) {
    return jsonResponse(400, { error: "Two-factor authentication is already enabled on this account." });
  }

  const matchedCounter = await verifyTotp(secret, code);
  if (matchedCounter === null) {
    return jsonResponse(400, { error: "That code wasn't right. Please try again." });
  }

  const { ciphertextBase64, ivBase64 } = await encryptTotpSecret(secret, member.id, env.TOTP_ENCRYPTION_KEY);
  // AuditLab 2FA-1: seed the replay-prevention floor with the counter that
  // just confirmed enrollment, so that exact code cannot also be replayed
  // against /firm/2fa/verify for the rest of its validity window.
  // 2FA-2 review follow-up: the conditional write is the authority on
  // "not already enrolled" -- the member-row check above is only a
  // fast-path with a friendlier message. A false here means a concurrent
  // confirm won; without this, the loser's differing secret overwrote the
  // winner's and its backup codes stayed live as a second credential.
  const enrolled = await store.setFirmMemberTotpSecret(env.DB, member.id, ciphertextBase64, ivBase64, matchedCounter);
  if (!enrolled) {
    return jsonResponse(400, { error: "Two-factor authentication is already enabled on this account." });
  }
  const backupCodes = generateBackupCodes();
  await store.createFirmMemberBackupCodes(env.DB, member.id, await Promise.all(backupCodes.map(hashBackupCode)));

  // Best-effort security notice, same guarded/capped/never-fails-the-request
  // pattern as handleFirmPasswordSet's own send above.
  if (env.RESEND_API_KEY) {
    try {
      const underCap = await checkAndCountActionSend(env.DB, actionDailySendCap(env), { authCritical: "firm_session" });
      if (underCap) {
        const built = buildFirmTwoFactorChangedEmail(firm.name, true, new Date().toISOString(), member.name);
        await sendEmail(env.RESEND_API_KEY, member.email, built, env.EMAIL_ALLOWLIST, env.EMAIL_PREVIEW_LOG_BODY);
      }
    } catch {
      // Intentionally swallowed -- see above.
    }
  }

  return jsonResponse(200, { ok: true, backup_codes: backupCodes });
}

/**
 * POST /firm/2fa/disable -- roadmap #53. Body: code (a current TOTP code or
 * an unused backup code). Requires fresh proof of the SECOND factor being
 * removed, not just the session cookie or the account password -- the
 * standard step-up bar mainstream providers use for turning 2FA off, and
 * the one that actually matches the threat this feature defends against: a
 * stolen session cookie proves nothing about knowing the password OR
 * holding the authenticator, so a password-only check would not catch
 * exactly the attacker this route needs to stop.
 */
async function handleFirm2faDisable(request: Request, env: Env): Promise<Response> {
  const session = await requireFirmSession(request, env);
  if (session instanceof Response) return session;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("application/json")) {
    return jsonResponse(400, { error: "Expected a JSON request body." });
  }
  let raw: string;
  try {
    raw = await request.text();
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }
  if (raw.length === 0 || raw.length > MAX_BODY_BYTES) {
    return jsonResponse(400, { error: "Request too large or empty." });
  }
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }

  const code = typeof body.code === "string" ? body.code.trim() : "";
  if (!code) {
    return jsonResponse(400, { error: "Enter a current code from your authenticator app, or a backup code." });
  }

  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  const allowed = await checkRateLimit(env.DB, session.memberId, "firm_2fa_disable", RATE_LIMIT_FIRM_2FA_DISABLE);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many attempts. Please try again later." });
  }

  const firm = await store.getFirmById(env.DB, session.firmId);
  const member = await store.getFirmMemberById(env.DB, session.firmId, session.memberId);
  if (!firm || !member || !member.totp_secret_encrypted || !member.totp_secret_iv) {
    return jsonResponse(400, { error: "Two-factor authentication isn't enabled on this account." });
  }
  // Unreachable in practice today (a demo_locked firm can never enroll --
  // see handleFirm2faEnroll's own gate), kept explicit anyway rather than
  // relying on that invariant holding forever across future changes.
  // migration 0079: is_test_tenant gets the same front-door block as
  // demo_locked immediately above -- never demo_locked itself.
  if (firm.demo_locked || firm.is_test_tenant) {
    return jsonResponse(400, { error: "Two-factor authentication isn't available for this shared demo account." });
  }
  if (!env.TOTP_ENCRYPTION_KEY) {
    return jsonResponse(503, { error: "Two-factor authentication isn't available right now. Please try again later." });
  }

  let verified = false;
  if (/^\d{6}$/.test(code)) {
    const secret = await decryptTotpSecret(member.totp_secret_encrypted, member.totp_secret_iv, member.id, env.TOTP_ENCRYPTION_KEY);
    if (secret) {
      const matchedCounter = await verifyTotp(secret, code);
      // AuditLab 2FA-1: same replay floor as the login-gate verify path --
      // clearFirmMemberTotpSecret() below makes this moot for a SUBSEQUENT
      // disable attempt (nothing left to decrypt against), but a
      // concurrent duplicate request racing this exact call is still worth
      // closing, and consistency with the other two verify sites means
      // there is only one rule to reason about, not an exception here.
      // 2FA-2 (2026-08-14): this path previously CHECKED the floor but
      // never ADVANCED it, so a code accepted here could still be replayed
      // at the login gate (and vice versa) inside its validity window.
      // Claiming the timestep closes both the concurrent-duplicate race on
      // this endpoint and the cross-path replay in one move.
      if (matchedCounter !== null) {
        // No caller-side floor pre-check on this route (unlike the login
        // gate, where it saves a write on the hot path): the claim IS the
        // check, and skipping the stale read means the common
        // signed-in-then-immediately-disabling case reaches the claim and
        // gets the accurate error below instead of a generic one.
        verified = await store.claimFirmMemberTotpTimestep(env.DB, member.id, matchedCounter);
        // 2FA-2 review follow-up (UX, not security): a valid code that
        // fails to claim here almost always means the member's own login
        // just consumed it within the same 30s step. "That code wasn't
        // right" reads as a typo they'll retype three times; say what
        // actually happened.
        if (!verified) {
          return jsonResponse(400, { error: "That code was already used to sign in. Wait for your app to show the next code, then try again." });
        }
      }
    }
  } else {
    const codeHash = await hashBackupCode(code);
    verified = await store.consumeFirmMemberBackupCode(env.DB, member.id, codeHash);
  }
  if (!verified) {
    return jsonResponse(400, { error: "That code wasn't right." });
  }

  // PREVENT-1 (AuditLab, 2026-08-20): same "don't proceed on a false
  // premise" reasoning as the password-change handler above -- if the
  // member row vanished between the code check just above and this write,
  // don't send a "2FA disabled" email for a disable that didn't happen.
  const totpCleared = await store.clearFirmMemberTotpSecret(env.DB, member.id);
  if (!totpCleared) {
    return jsonResponse(404, { error: "Not found." });
  }
  await store.deleteFirmMemberBackupCodes(env.DB, member.id);

  if (env.RESEND_API_KEY) {
    try {
      const underCap = await checkAndCountActionSend(env.DB, actionDailySendCap(env), { authCritical: "firm_session" });
      if (underCap) {
        const built = buildFirmTwoFactorChangedEmail(firm.name, false, new Date().toISOString(), member.name);
        await sendEmail(env.RESEND_API_KEY, member.email, built, env.EMAIL_ALLOWLIST, env.EMAIL_PREVIEW_LOG_BODY);
      }
    } catch {
      // Intentionally swallowed -- see above.
    }
  }

  return jsonResponse(200, { ok: true });
}

/**
 * POST /firm/sign-out-other-devices -- Task #18 (2026-08-05). Self-serve
 * version of the same store.deleteOtherSessionsForFirm() sweep a password
 * change already triggers (see handleFirmPasswordSet's own comment) --
 * lets an admin end every OTHER session (e.g. a shared/public computer they
 * forgot to sign out of) WITHOUT having to change their password to do it.
 * The caller's own session survives, same as the password-change sweep.
 *
 * Session-gated only, not entitlement-gated -- ending stray sessions is a
 * security action, not a paid feature, so a lapsed-pilot firm can still use
 * it (matches handleFirmPasswordSet's own gate for the same reason).
 *
 * Rate-limited per SESSION, not per firm (2026-08-05, adversarial review
 * finding). A per-firm key would let a single stolen session burn the
 * firm's whole hourly budget across every IP, 429-ing the real owner's own
 * fresh session out of the exact remedy this route exists to offer them --
 * the attacker's stolen session would still be sitting there, un-ended,
 * while its victim gets "too many attempts." Per-session means every NEW
 * session (i.e. the owner signing back in) always starts with a clean
 * budget, regardless of what an old, possibly-stolen session already spent.
 *
 * This key is a security invariant (SEC-68 ruling A). A stolen session can
 * still spend the member's 2FA bucket, and that is only acceptable because
 * the owner can sign back in, come here, and end that session on a budget
 * the thief can't touch. This and firm_session_revoke are the only limiters
 * in this file keyed on sessionId; don't normalise them to firmId or memberId.
 * sec68-firm-stepup-order.spec.ts pins it.
 */
async function handleFirmSignOutOtherDevices(request: Request, env: Env): Promise<Response> {
  const session = await requireFirmSession(request, env);
  if (session instanceof Response) return session;

  // CSRF defense-in-depth (2026-08-05) -- see handleFirmLicenseCreate's own comment.
  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  const allowed = await checkRateLimit(env.DB, session.sessionId, "firm_signout_other", RATE_LIMIT_FIRM_SIGNOUT_OTHER);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many attempts. Please try again later." });
  }

  // Adversarial review (2026-08-09, model: opus, /firm/demo-login review):
  // real gap, not theoretical. Same "many people all need the same sign-in
  // to keep working" reasoning as 2FA enrollment's own demo_locked refusal
  // -- this route is the inverse of that: it SIGNS OUT every other session
  // on the shared account, which is directly hostile to a demo's whole
  // purpose (many concurrent visitors). It also amplified a resource-
  // exhaustion path: this route's rate limit is keyed per-SESSION (see this
  // function's own docstring on why), and /firm/demo-login made minting a
  // fresh session for this one firm free of any credential/Turnstile check
  // -- so without this gate, that per-session limit reset on every new
  // demo login, letting an anonymous visitor repeatedly burn the real
  // send-email side effect below against the SAME global daily send cap
  // every legitimate reminder and login link shares.
  const signoutFirm = await store.getFirmById(env.DB, session.firmId);
  if (signoutFirm?.demo_locked) {
    return jsonResponse(400, { error: "This isn't available on the shared demo account." });
  }

  // migration 0045: this member's own other sessions only -- see
  // deleteOtherSessionsForMember()'s own docstring for why the firm-wide
  // version would wrongly sign out teammates who did nothing.
  const endedSessions = await store.deleteOtherSessionsForMember(env.DB, session.memberId, session.sessionId);

  // Same reasoning as handleFirmPasswordSet's own token sweep: an
  // outstanding emailed link is a live bearer credential too, so ending
  // every session but leaving a still-redeemable link would only close
  // part of the door. Unconditional, like that precedent (SEC-37): a
  // member whose only session is the caller's still ends 0 sessions, and
  // a pending email_change link would otherwise survive the click.
  await store.invalidateOutstandingLoginTokensForMember(env.DB, session.memberId);

  if (endedSessions > 0) {
    const member = await store.getFirmMemberById(env.DB, session.firmId, session.memberId);
    // Best-effort and never allowed to fail the request -- see
    // handleFirmPasswordSet's own comment on the identical pattern. This is
    // the DETECTION control: if the click that triggered this came from a
    // stolen session rather than the real member, this email is the only
    // signal they ever get. Sent to the MEMBER whose own sessions were
    // ended, not the firm's primary contact.
    if (signoutFirm && member && env.RESEND_API_KEY) {
      try {
        const underCap = await checkAndCountActionSend(env.DB, actionDailySendCap(env), { authCritical: "firm_session" });
        if (underCap) {
          const built = buildFirmSessionsEndedEmail(signoutFirm.name, new Date().toISOString(), endedSessions, member.name);
          await sendEmail(env.RESEND_API_KEY, member.email, built, env.EMAIL_ALLOWLIST, env.EMAIL_PREVIEW_LOG_BODY);
        }
      } catch {
        // Intentionally swallowed -- see above.
      }
    }
  }

  return jsonResponse(200, { ok: true, other_sessions_ended: endedSessions });
}

/**
 * POST /firm/change-email -- Task #29 (2026-08-05). Requests a change to the
 * firm's sign-in email. Deliberately does NOT change anything itself --
 * same "confirm-before-it-takes-effect" pattern as password reset, but
 * stronger here: an unverified instant swap would let a stolen session
 * silently hand the account to an address the attacker controls, with no
 * proof the requester can actually receive mail there at all. Two emails
 * go out: a confirm link to the NEW address (the proof-of-control step;
 * nothing changes until that link is clicked), and a notice to the CURRENT
 * address (the detection control -- see buildFirmEmailChangeRequestedNoticeEmail's
 * own comment for why it can't wait until confirmation).
 *
 * Session-gated only, not entitlement-gated -- same reasoning as password
 * set and sign-out-other-devices: this is account security, not a paid
 * feature.
 */
async function handleFirmChangeEmailRequest(request: Request, env: Env): Promise<Response> {
  const session = await requireFirmSession(request, env);
  if (session instanceof Response) return session;

  // CSRF defense-in-depth (2026-08-05) -- see handleFirmLicenseCreate's own comment.
  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  const staleRefusal = await passwordlessStaleRefusal(env, session);
  if (staleRefusal) return staleRefusal;

  // CSRF defense-in-depth -- see readFirmLicenseJsonBody()'s own comment.
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("application/json")) {
    return jsonResponse(400, { error: "Expected a JSON request body." });
  }
  let raw: string;
  try {
    raw = await request.text();
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }
  if (raw.length === 0 || raw.length > MAX_BODY_BYTES) {
    return jsonResponse(400, { error: "Request too large or empty." });
  }
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }
  const newEmailRaw = typeof body.new_email === "string" ? body.new_email.trim() : "";
  if (!isValidEmail(newEmailRaw)) {
    return jsonResponse(400, { error: "That doesn't look like a valid email address." });
  }
  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  const allowed = await checkRateLimit(env.DB, session.firmId, "firm_change_email", RATE_LIMIT_FIRM_CHANGE_EMAIL);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many attempts. Please try again later." });
  }

  // AuditLab BLOCKLIST-1 (MEDIUM, 2026-08-06): the operator blocklist was
  // enforced on all three SIGNUP paths but not here -- an existing firm
  // could self-serve rotate its account onto an explicitly-blocked
  // address/domain. The control was deliberately designed with no
  // existing-account exemption (see store.isEmailBlocklisted's own
  // comment), so this route skipping it contradicted its own design.
  // SEC-74: stays below the slot. This reads a global table, and the shared
  // demo session reaches this line, so above the slot it is a free oracle.
  if (await store.isEmailBlocklisted(env.DB, newEmailRaw)) {
    return jsonResponse(400, { error: "We're not able to use that address right now." });
  }

  const currentPassword = typeof body.current_password === "string" ? body.current_password : "";

  const firm = await store.getFirmById(env.DB, session.firmId);
  if (!firm) return jsonResponse(404, { error: "Not found." });
  // migration 0045: this route now changes the SIGNED-IN MEMBER's own
  // login email, not the firm's admin_email directly (though the mirror
  // update still applies if they happen to be the primary contact -- see
  // handleFirmLoginVerify()'s own comment on that mirroring).
  const member = await store.getFirmMemberById(env.DB, session.firmId, session.memberId);
  if (!member) return jsonResponse(404, { error: "Not found." });

  // Task #27 follow-up (2026-08-06, reported live): this route, the billing
  // cancellation toggle, and account deletion were the three Account-tab
  // mutations demo_locked never actually covered -- handleFirmPasswordSet
  // and SSO-linking already refuse a demo_locked firm (see their own
  // comments), but a visitor to the now-public demo could still repoint the
  // shared account's own sign-in email, cancel the plan the demo exists to
  // showcase, or delete the account outright. Same message shape as the
  // password-set refusal.
  if (firm.demo_locked) {
    return jsonResponse(403, {
      error: "This is a shared demo account. Email changes aren't available for this account.",
    });
  }

  // AuditLab EMAILCHG-1 (2026-08-05, MEDIUM): a session cookie alone used to
  // be enough to REQUEST an email change, unlike handleFirmPasswordSet's own
  // step-up check for the exact same class of risk (a credential change).
  // The admin_email is the account's recovery channel -- every password-
  // reset and magic-link sign-in resolves through it -- so a session
  // compromise that a password change would correctly still require the
  // OLD password to fix becomes PERMANENT if routed through email-change
  // first: once confirmed, the attacker's address IS the account's login
  // identity, independent of whether the stolen session cookie is ever
  // revoked. Mirrors handleFirmPasswordSet's exact gate: skipped only when
  // the firm has no password yet (a magic-link-only firm must still be able
  // to use this feature) or the session itself is passwordResetAuthorized
  // (already proved control of the current inbox via a fresh reset link).
  // SEC-48: the no-password case is no longer skipped -- it needs a recent
  // sign-in instead (passwordlessReauthRequired).
  if (member.password_hash && !session.passwordResetAuthorized) {
    const currentOk = await verifyPassword(
      currentPassword,
      {
        algo: member.password_algo ?? undefined,
        salt: member.password_salt ?? undefined,
        iterations: member.password_iterations ?? undefined,
        rounds: member.password_rounds ?? undefined,
        hash: member.password_hash,
      },
      env.PASSWORD_PEPPER
    );
    if (!currentOk) {
      return jsonResponse(400, { error: "That current password isn't right." });
    }
  } else if (!member.password_hash && !session.passwordResetAuthorized && !session.recentlyAuthenticated) {
    return passwordlessReauthRequired();
  }

  // Same LOWER(TRIM()) normalization findFirmMemberByEmail()/the migration
  // 0045 unique index use, so this comparison agrees with what the actual
  // constraint will enforce at redemption time.
  if (newEmailRaw.trim().toLowerCase() === member.email.trim().toLowerCase()) {
    return jsonResponse(400, { error: "That's already your email address." });
  }
  // SEC-47: spend the one-shot reset authority, same as handleFirmPasswordSet.
  // Placed above the conflicting-address no-op so that branch spends it too
  // -- it returns the same generic success, so it must cost the same.
  if (session.passwordResetAuthorized) {
    await store.clearSessionResetAuthorization(env.DB, session.sessionId);
  }
  // ENUM-1 fix (AuditLab, 2026-09-19, orchestrator-ruled): Adversarial-
  // review L2 (2026-08-05) found this exact oracle and chose to KEEP it,
  // reasoning that redemption's own "conflict" outcome
  // (updateFirmAdminEmail()) "already confirms the same fact one click
  // later regardless." That reasoning doesn't hold for an adversarial
  // caller: redemption signs whoever CLICKS the confirm link into THIS
  // firm/member (result.firmId/memberId, the token's identity, not the
  // clicker's) -- safe when the caller genuinely controls newEmailRaw
  // (the intended, common case), but if newEmailRaw is really a
  // stranger's live address, "confirming one click later" means an
  // uninvolved third party clicking an unsolicited email ends up signed
  // into THIS caller's firm. "One click later" is a real person's
  // account, not a neutral echo of the same fact back to the prober.
  // Fixed the same way handleSubscribe()/handleFirmSignup() already do:
  // identical generic success, no token created, no email sent to
  // newEmailRaw at all in this branch -- closes the oracle without
  // generating that link for an address the caller doesn't already
  // control. (The race where newEmailRaw becomes claimed AFTER this
  // check passes, before redemption, is DB-closed: migration 0045's
  // partial unique index on LOWER(TRIM(email)) makes setFirmMemberEmail()
  // return false, and redemption fails closed to "conflict".) migration 0045:
  // findFirmMemberByEmail(), checking against every member across every
  // firm, not just each firm's primary.
  const conflicting = await store.findFirmMemberByEmail(env.DB, newEmailRaw);
  if (conflicting) {
    return jsonResponse(200, { ok: true });
  }

  // Only the LATEST requested address should ever be confirmable -- see
  // invalidateOutstandingEmailChangeTokensForMember()'s own comment. Scoped
  // to THIS member -- a teammate's own outstanding email-change request
  // must not be silently invalidated by someone else's request.
  await store.invalidateOutstandingEmailChangeTokensForMember(env.DB, member.id);
  const { rawToken } = await store.createLoginToken(env.DB, session.firmId, "email_change", newEmailRaw, member.id);

  if (env.RESEND_API_KEY) {
    try {
      // Adversarial-review M3 (2026-08-05): the detection notice to the OLD
      // address goes FIRST now, not second. Both sends draw from the same
      // shared daily cap, so at exactly one send of remaining budget the
      // ORIGINAL ordering let the confirm email through and silently
      // dropped the notice -- the change would proceed with zero warning
      // to the real admin if this was a stolen-session request. Sending
      // the notice first means a starved budget instead drops the confirm
      // email, which just delays the (harmless, reversible) change rather
      // than suppressing the (time-sensitive) warning.
      const noticeUnderCap = await checkAndCountActionSend(env.DB, actionDailySendCap(env), { authCritical: "firm_session" });
      let noticeSent = false;
      if (noticeUnderCap) {
        // migration 0045: notice goes to the MEMBER's own current (OLD)
        // address -- the person actually being warned, not necessarily
        // the firm's primary contact.
        const noticeEmail = buildFirmEmailChangeRequestedNoticeEmail(
          firm.name,
          newEmailRaw,
          new Date().toISOString(),
          member.name
        );
        noticeSent = await sendEmail(env.RESEND_API_KEY, member.email, noticeEmail, env.EMAIL_ALLOWLIST, env.EMAIL_PREVIEW_LOG_BODY);
      }
      // AuditLab SEC-3 (MEDIUM, 2026-08-09): the ordering above only
      // protected against budget starvation -- a plain SEND FAILURE
      // (non-2xx from SendGrid, e.g. the old address is on a suppression
      // list, or a network error) was indistinguishable from success
      // because the return value was discarded, so the confirm still went
      // out with the real admin's warning silently dropped. That defeats
      // M3's own threat model: gate the confirm on the notice actually
      // having been delivered, not just attempted. Fail-safe -- the token
      // is unusable without this confirm link, so skipping it just delays
      // the (harmless, reversible) change until retried.
      if (noticeSent) {
        // Independent send, independent cap check -- this is a SECOND real
        // email (to a different address, for a different purpose), not a
        // retry of the first.
        const confirmUnderCap = await checkAndCountActionSend(env.DB, actionDailySendCap(env), { authCritical: "firm_session" });
        if (confirmUnderCap) {
          const confirmUrl = `${actionBaseUrl(env)}/firm/login/verify?token=${encodeURIComponent(rawToken)}`;
          const confirmEmail = buildFirmEmailChangeConfirmEmail(confirmUrl, member.name);
          await sendEmail(env.RESEND_API_KEY, newEmailRaw, confirmEmail, env.EMAIL_ALLOWLIST, env.EMAIL_PREVIEW_LOG_BODY);
        }
      }
    } catch {
      // Intentionally swallowed -- same posture as every other best-effort
      // send in this file. The token already exists in the DB either way;
      // a mail outage must not turn into a confusing error for the request
      // itself, and there is nothing sensitive to protect by failing loud.
    }
  }

  return jsonResponse(200, { ok: true });
}

/**
 * GET /firm/auth/:provider/start -- opens an SSO handshake and redirects.
 *
 * 404s for an unknown or unconfigured provider, so a provider that has no
 * secrets set is genuinely absent rather than a button that errors.
 */
async function handleOauthStart(env: Env, ip: string, providerId: string): Promise<Response> {
  const provider = getConfiguredProvider(env, providerId);
  if (!provider) return errorPage(404, "Not found.");

  const allowed = await checkRateLimit(env.DB, ip, "oauth_start", RATE_LIMIT_OAUTH_START);
  if (!allowed) return errorPage(429, "Too many requests. Please try again later.");

  // Opportunistic cleanup of handshakes nobody ever completed, so the
  // table can't grow without bound from abandoned sign-ins.
  try {
    await store.deleteExpiredOauthStates(env.DB);
  } catch {
    // Housekeeping must never block a sign-in.
  }

  const { rawState, codeVerifier, nonce, rawBrowserBinding } = await store.createOauthState(env.DB, provider.id);
  const redirectUri = buildRedirectUri(actionBaseUrl(env), provider.id);
  const authorizeUrl = await buildAuthorizeUrl({ provider, redirectUri, state: rawState, nonce, codeVerifier });

  return new Response(null, {
    status: 302,
    headers: {
      Location: authorizeUrl,
      // The authorize URL carries a live single-use state; keep it out of
      // any shared cache.
      "Cache-Control": "no-store",
      // Proves same-browser at the callback. `state` alone cannot: an
      // attacker can mint a valid one by calling /start themselves.
      "Set-Cookie": oauthHandshakeSetCookieHeader(rawBrowserBinding),
    },
  });
}

/**
 * GET /firm/auth/:provider/callback -- completes the handshake.
 *
 * Order matters here. `state` is consumed BEFORE the code is exchanged, so
 * a replayed callback URL is rejected without ever spending a network call
 * on the provider, and so a captured URL cannot mint a second session.
 */
async function handleOauthCallback(request: Request, env: Env, ip: string, providerId: string): Promise<Response> {
  const provider = getConfiguredProvider(env, providerId);
  if (!provider) return errorPage(404, "Not found.");

  // Review finding 4c: this was the only unauthenticated auth route with no
  // rate limit. Every request costs a SHA-256 plus a D1 SELECT, and one
  // carrying valid state costs an outbound fetch to the provider -- so it
  // was both a cheap amplification target and a way to burn the provider
  // token-endpoint quota.
  const allowed = await checkRateLimit(env.DB, ip, "oauth_callback", RATE_LIMIT_OAUTH_START);
  if (!allowed) return errorPage(429, "Too many requests. Please try again later.", ssoSigninLink(env));

  const url = new URL(request.url);

  // The user declined consent, or the provider rejected the request. Not
  // an error to surface verbatim -- provider error text echoes request
  // parameters back and would leak configuration into the browser.
  if (url.searchParams.get("error")) {
    return errorPage(400, SSO_FAILED_MESSAGE, ssoSigninLink(env));
  }

  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (!code || !state) return errorPage(400, SSO_FAILED_MESSAGE, ssoSigninLink(env));

  const browserBinding = getCookie(request, OAUTH_HANDSHAKE_COOKIE_NAME);
  const consumed = await store.consumeOauthState(env.DB, state, browserBinding);
  if (!consumed) return errorPage(400, SSO_FAILED_MESSAGE, ssoSigninLink(env));

  // A handshake opened for one provider must not be redeemable at
  // another's callback.
  if (consumed.provider !== provider.id) return errorPage(400, SSO_FAILED_MESSAGE, ssoSigninLink(env));

  const redirectUri = buildRedirectUri(actionBaseUrl(env), provider.id);
  const tokens = await exchangeCodeForTokens({
    provider,
    code,
    redirectUri,
    codeVerifier: consumed.codeVerifier,
  });
  if (!tokens || !tokens.id_token) return errorPage(400, SSO_FAILED_MESSAGE, ssoSigninLink(env));

  const claims = parseAndValidateIdToken({
    idToken: tokens.id_token,
    provider,
    expectedNonce: consumed.nonce,
  });
  if (!claims) return errorPage(400, SSO_FAILED_MESSAGE, ssoSigninLink(env));

  // Already-linked identity: the stable subject resolves the firm
  // directly, and no email is consulted at all.
  const existingIdentity = await store.findOauthIdentity(env.DB, provider.id, claims.sub);
  if (existingIdentity) {
    // SSO must respect suspension too -- previously only checked on the
    // password/magic-link paths (AuditLab F-1, 2026-08-02). A linked
    // provider account is exactly the kind of access a suspension needs to
    // actually revoke.
    const linkedFirm = await store.getFirmById(env.DB, existingIdentity.firm_id);
    if (!linkedFirm || linkedFirm.status !== "active") {
      return errorPage(403, "This account isn't active. Get in touch and we'll sort it out.", ssoContactLink(env));
    }
    // AuditLab SSO-A, 2026-08-03: `sub` alone is a PERMANENT credential --
    // resolving straight to the firm without ever re-checking email meant a
    // Google account that once matched admin_email kept working forever,
    // even after the firm reassigned that address to someone else (a
    // departing employee's linked account, or a deliberate admin change).
    // Re-validate against the firm's CURRENT admin_email on every login,
    // the same way the first-link path validates it once. This does not
    // touch the DB row -- a legitimate admin_email change is expected to
    // require reconnecting SSO, not to silently keep the old link alive.
    if (
      !claims.email ||
      !claims.emailVerified ||
      store.normalizeEmail(claims.email) !== store.normalizeEmail(linkedFirm.admin_email)
    ) {
      return errorPage(403, SSO_EMAIL_REASSIGNED_MESSAGE, ssoSigninLink(env));
    }
    // AuditLab 2FA-3 (MEDIUM, 2026-08-21, orchestrator-approved). Adversarial
    // review of the first version of this fix caught two things, both
    // applied: (1) touchOauthIdentityLogin() is not merely bookkeeping --
    // GET /firm/oauth-identities surfaces last_login_at to the customer as
    // "when was this Google account last used," so silently dropping it for
    // every 2FA-enrolled firm would go permanently stale for exactly the
    // security-conscious accounts most likely to check it. Same SSO-B
    // reasoning as the fresh-link exit below: a detection-relevant signal
    // fires on credential proof, not deferred behind a challenge the caller
    // might never pass. Moved before the gate. (2) createSession() below
    // now gets primaryMemberForIdentity.id EXPLICITLY rather than letting
    // it re-resolve firm.primary_member_id itself a second time -- the
    // review flagged a narrow window where a concurrent primary-member
    // reassignment between this read and that one could seat a session on
    // a DIFFERENT (and possibly non-enrolled) member than the one just
    // checked for totp_enrolled_at. Passing the id makes "member checked"
    // and "member signed in" the same identity by construction.
    //
    // firm_oauth_identities has no member_id column (see the KNOWN SCOPE
    // LIMIT comment below), so this always resolves to the firm's CURRENT
    // primary member -- explicit failure (not a silent fall-through) if
    // the firm somehow has none, rather than trusting createSession()'s own
    // resolve-or-throw to catch it.
    if (!linkedFirm.primary_member_id) {
      return errorPage(403, "This account isn't active. Get in touch and we'll sort it out.", ssoContactLink(env));
    }
    const primaryMemberForIdentity = await store.getFirmMemberById(env.DB, linkedFirm.id, linkedFirm.primary_member_id);
    // AuditLab 2FA-5 (LOW, 2026-08-21, orchestrator-approved): the SAME fix
    // was contradicting itself eight lines apart -- the missing-id case just
    // above fails closed with an explicit 403, but a missing ROW here (the
    // primary member was removed via a race between two admin actions --
    // pre-existing, not introduced by this fix, see the finding for the
    // exact interleaving) used to fall through via `?.`, letting
    // createSession()'s own resolve-or-throw catch it silently instead. On
    // an auth gate the default must be the same in both branches. Mirrors
    // exits B/C, which already have this property (they reuse
    // memberForEmail, non-null by an earlier check).
    if (!primaryMemberForIdentity) {
      return errorPage(403, "This account isn't active. Get in touch and we'll sort it out.", ssoContactLink(env));
    }
    await store.touchOauthIdentityLogin(env.DB, existingIdentity.id, existingIdentity.firm_id, claims.email);
    if (primaryMemberForIdentity.totp_enrolled_at) {
      const { rawToken } = await store.createFirm2faPendingToken(env.DB, primaryMemberForIdentity.id, linkedFirm.id, "login", null);
      return new Response(null, {
        status: 302,
        headers: { Location: `${env.STATIC_SITE_BASE_URL || ""}/firm-login/2fa/?pending=${encodeURIComponent(rawToken)}` },
      });
    }
    const { rawSessionToken } = await store.createSession(env.DB, existingIdentity.firm_id, primaryMemberForIdentity.id);
    return oauthSuccessResponse(env, rawSessionToken);
  }

  // First time this provider account has been seen. Linking it to an
  // existing firm requires a VERIFIED email: an unverified address proves
  // nothing, and honouring it would let anyone who can create an account
  // at a provider with an arbitrary unverified email claim a firm.
  if (!claims.email || !claims.emailVerified) {
    return errorPage(400, SSO_UNVERIFIED_EMAIL_MESSAGE, ssoSigninLink(env));
  }

  // migration 0045: findFirmMemberByEmail(), not findFirmByAdminEmail() --
  // "does an account already exist for this verified email" must find a
  // non-primary member's own address too, not just the firm's primary
  // contact, so the "no account" error below is accurate for them as well.
  // KNOWN SCOPE LIMIT (not fixed in this pass): the OAuth link itself
  // (firm_oauth_identities) still has no member_id column. AuditLab ROLE-1
  // (2026-08-07): that gap meant a non-primary member's Google account
  // would silently mint a session resolved to the firm's PRIMARY member via
  // createSession()'s own default -- a real privilege-escalation path once
  // role-gating went live. Closed below by refusing SSO outright for anyone
  // who isn't the primary member, until true per-member linking exists
  // (still a real follow-up, not silently forgotten).
  const memberForEmail = await store.findFirmMemberByEmail(env.DB, claims.email);
  if (!memberForEmail) {
    // Deliberately NOT auto-creating a firm here. Signup runs a domain
    // gate (checkSignupDomainGate: disposable domains and competitor
    // domains are refused a trial), and minting an account through the
    // SSO callback would route straight around it. SSO connects to an
    // account that already exists; it is not a second signup door.
    return errorPage(400, SSO_NO_ACCOUNT_MESSAGE, ssoSigninLink(env));
  }
  const firm = await store.getFirmById(env.DB, memberForEmail.firm_id);
  if (!firm) {
    return errorPage(400, SSO_NO_ACCOUNT_MESSAGE, ssoSigninLink(env));
  }
  // AuditLab F-1, 2026-08-02: a suspended firm must not be able to LINK a
  // new provider identity to itself, any more than it can log in any other
  // way. `firm` here is fresh (fetched moments ago in this same request),
  // so it covers both branches below (new link, and the concurrent-link
  // race, which re-validates against this same firm.id).
  if (firm.status !== "active") {
    return errorPage(403, "This account isn't active. Get in touch and we'll sort it out.", ssoContactLink(env));
  }
  // Task #27 (2026-08-06, Devin's call): a linked Google identity would let
  // whoever linked it keep signing in without ever needing the shared
  // password again -- silently undoing a password rotation meant to lock
  // out everyone who had the old one. Blocked outright, not worked around.
  if (firm.demo_locked) {
    return errorPage(400, "Sign-in for this shared demo account works with the demo password only.", ssoContactLink(env));
  }

  // AuditLab ROLE-1, 2026-08-07: see SSO_NON_PRIMARY_MEMBER_MESSAGE's own
  // comment. Must fail closed before the identity is ever linked -- the
  // whole point is that a non-primary member's Google account should never
  // get as far as minting a firm session at all.
  if (memberForEmail.id !== firm.primary_member_id) {
    return errorPage(403, SSO_NON_PRIMARY_MEMBER_MESSAGE, ssoSigninLink(env));
  }

  const linked = await store.linkOauthIdentity(env.DB, {
    firmId: firm.id,
    provider: provider.id,
    providerSubject: claims.sub,
    providerEmail: claims.email,
  });
  if (!linked) {
    // The UNIQUE(provider, subject) constraint fired between our lookup
    // and this insert -- i.e. a concurrent callback linked it first. Fall
    // through by re-reading rather than treating it as an error.
    const raced = await store.findOauthIdentity(env.DB, provider.id, claims.sub);
    if (!raced) return errorPage(400, SSO_FAILED_MESSAGE, ssoSigninLink(env));
    // Fail closed if the concurrent winner bound this subject to a
    // DIFFERENT firm than the one we just validated -- reachable only if
    // the provider account's email changed mid-flight, but seating a
    // session on an unvalidated firm is not a thing to reason about at
    // 3am. Review finding 4f.
    if (raced.firm_id !== firm.id) return errorPage(400, SSO_FAILED_MESSAGE, ssoSigninLink(env));
    // AuditLab 2FA-3 (MEDIUM, 2026-08-21, orchestrator-approved): same gate
    // as the fresh-link exit below -- memberForEmail is already confirmed to
    // be this firm's primary member (the ROLE-1 gate above ran before this
    // whole linkOauthIdentity block), and raced.firm_id === firm.id was just
    // confirmed on the line above, so reusing memberForEmail here (no extra
    // fetch) is exactly right.
    if (memberForEmail.totp_enrolled_at) {
      const { rawToken } = await store.createFirm2faPendingToken(env.DB, memberForEmail.id, firm.id, "login", null);
      return new Response(null, {
        status: 302,
        headers: { Location: `${env.STATIC_SITE_BASE_URL || ""}/firm-login/2fa/?pending=${encodeURIComponent(rawToken)}` },
      });
    }
    // Explicit memberId, not left to createSession()'s own re-resolve --
    // same review-flagged reasoning as exit A above.
    const { rawSessionToken } = await store.createSession(env.DB, raced.firm_id, memberForEmail.id);
    return oauthSuccessResponse(env, rawSessionToken);
  }

  // AuditLab SSO-B, 2026-08-03: linking is a durable credential grant
  // (SSO-A) with no detection control, unlike a password change which
  // already emails the owner. Same best-effort/never-fail-the-request
  // pattern as buildFirmPasswordChangedEmail's send above -- a mail outage
  // must not block a legitimate sign-in.
  if (env.RESEND_API_KEY) {
    try {
      const underCap = await checkAndCountActionSend(env.DB, actionDailySendCap(env), { authCritical: "firm_session" });
      if (underCap) {
        const built = buildFirmOauthLinkedEmail(firm.name, provider.displayName, claims.email, new Date().toISOString(), firm.admin_name);
        await sendEmail(env.RESEND_API_KEY, firm.admin_email, built, env.EMAIL_ALLOWLIST, env.EMAIL_PREVIEW_LOG_BODY);
      }
    } catch {
      // Intentionally swallowed -- see above.
    }
  }

  // AuditLab 2FA-3 (MEDIUM, 2026-08-21, orchestrator-approved): gate here,
  // AFTER the link + SSO-B notification above (those already happened --
  // "a new Google account was just linked" is itself the security-relevant
  // signal SSO-B exists to surface, and deferring it behind a TOTP
  // challenge the caller might never pass would mean the ONE detection
  // control on a durable credential grant fires later, or not at all, for
  // exactly the attacker who can't clear 2FA), but BEFORE minting a
  // session -- memberForEmail IS the primary member here (confirmed by the
  // ROLE-1 gate above), same "credential proven, TOTP not yet entered"
  // boundary Roadmap #53 already established on the password/magic-link
  // paths.
  if (memberForEmail.totp_enrolled_at) {
    const { rawToken } = await store.createFirm2faPendingToken(env.DB, memberForEmail.id, firm.id, "login", null);
    return new Response(null, {
      status: 302,
      headers: { Location: `${env.STATIC_SITE_BASE_URL || ""}/firm-login/2fa/?pending=${encodeURIComponent(rawToken)}` },
    });
  }

  // Explicit memberId, not left to createSession()'s own re-resolve -- same
  // review-flagged reasoning as exit A above.
  const { rawSessionToken } = await store.createSession(env.DB, firm.id, memberForEmail.id);
  return oauthSuccessResponse(env, rawSessionToken);
}


/**
 * GET /firm/oauth-identities -- what is currently linked to this firm.
 *
 * Existed as a store function with no route until security review pointed
 * out the consequence: a linked provider account could mint sessions
 * forever, and nobody could even SEE it, let alone remove it. Anyone who
 * controlled the admin mailbox for one window -- a departing office
 * manager, a briefly-compromised inbox -- had a permanent way in that
 * survived password rotation and session termination.
 */
async function handleOauthIdentitiesList(request: Request, env: Env): Promise<Response> {
  const session = await requireFirmSession(request, env);
  if (session instanceof Response) return session;
  const rows = await store.listOauthIdentitiesForFirm(env.DB, session.firmId);
  return jsonResponse(200, {
    identities: rows.map((r) => ({
      id: r.id,
      provider: r.provider,
      provider_email: r.provider_email,
      created_at: r.created_at,
      last_login_at: r.last_login_at,
    })),
  });
}

/**
 * DELETE /firm/oauth-identities/:id -- unlink a provider account.
 *
 * Unconditionally safe: the emailed sign-in link always works for the
 * firm's admin address, so this cannot lock anyone out even if it removes
 * the only linked provider and no password is set.
 *
 * store.unlinkOauthIdentity() binds firm_id in its own WHERE clause, so a
 * session for firm A cannot unlink firm B's identity; a miss returns the
 * same generic 404 as a nonexistent id, matching this file's
 * no-oracle convention.
 *
 * AuditLab ROLE-2 (MEDIUM, 2026-08-07): Partner-only, not just any signed-
 * in role. firm_oauth_identities is firm-scoped, not member-scoped, and
 * ROLE-1's own fix means the only identity that can ever exist here
 * belongs to the firm's PRIMARY member -- before this fix, a Staff or
 * Office Manager session could delete the Partner's own linked sign-in
 * method. Not a lockout (password/magic-link always remain), but it's one
 * member mutating another member's auth configuration, exactly the class
 * of boundary requireFirmRole() exists to close everywhere else.
 */
async function handleOauthIdentityDelete(request: Request, env: Env, id: string): Promise<Response> {
  const session = await requireFirmRole(request, env, "partner");
  if (session instanceof Response) return session;

  // CSRF defense-in-depth (2026-08-05) -- see handleFirmLicenseCreate's own
  // comment. AuditLab CSRF-1 (2026-08-05): missed in the original rollout --
  // its sibling on the same DELETE branch (handleMobilityCompletionDelete)
  // got this check, this one didn't. Unlinking a firm's SSO identity is a
  // real state change with account-access consequences.
  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  // Adversarial review (2026-08-09, model: opus, /firm/demo-login review):
  // SSO LINKING already refuses a demo_locked firm (Task #27) -- unlinking
  // was the missing other half of the same class, letting any visitor
  // mutate the shared demo account's auth configuration.
  if (session.firm.demo_locked) {
    return jsonResponse(400, { error: "This isn't available on the shared demo account." });
  }

  const identities = await store.listOauthIdentitiesForFirm(env.DB, session.firmId);
  if (!identities.some((identity) => identity.id === id)) {
    return jsonResponse(404, { error: "Not found." });
  }

  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  // Per-FIRM daily cap -- AuditLab S-3, 2026-08-03. Same reasoning as
  // RATE_LIMIT_OAUTH_START's own comment (bounds table growth from a
  // compromised/careless session), applied to the unlink side.
  const allowed = await checkRateLimit(env.DB, session.firmId, "oauth_identity_delete", RATE_LIMIT_OAUTH_IDENTITY_DELETE);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many changes today. Please try again in 24 hours." });
  }

  const removed = await store.unlinkOauthIdentity(env.DB, session.firmId, id);
  if (!removed) return jsonResponse(404, { error: "Not found." });
  return jsonResponse(200, { ok: true });
}

/**
 * GET /firm/sessions -- roadmap #52, self-service active-session view.
 * Same shape as handleOauthIdentitiesList just above. is_current lets the
 * frontend mark/skip the caller's own session without a second round trip.
 */
async function handleFirmSessionsList(request: Request, env: Env): Promise<Response> {
  const session = await requireFirmSession(request, env);
  if (session instanceof Response) return session;
  // migration 0045: this member's own sessions only -- see
  // listSessionsForMember()'s own docstring.
  const rows = await store.listSessionsForMember(env.DB, session.memberId);
  return jsonResponse(200, {
    sessions: rows.map((r) => ({
      id: r.id,
      created_at: r.created_at,
      last_seen_at: r.last_seen_at,
      is_current: r.id === session.sessionId,
    })),
  });
}

/**
 * DELETE /firm/sessions/:id -- revoke one specific OTHER session. The
 * caller's own current session is deliberately excluded (400, not a
 * silent no-op) -- ending your own session mid-request is what the
 * existing Log out button already does explicitly; this route is only
 * for the "some other tab/device I don't recognize" case sign-out-other-
 * devices previously made all-or-nothing.
 */
async function handleFirmSessionRevoke(request: Request, env: Env, id: string): Promise<Response> {
  const session = await requireFirmSession(request, env);
  if (session instanceof Response) return session;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  if (id === session.sessionId) {
    return jsonResponse(400, { error: "Use Log out to end your own current session." });
  }

  // SEC-71: keyed per session, like firm_signout_other, because this is an
  // eviction control. A firm-wide key let any member veto it for the whole
  // firm with 10 bogus ids, and a per-member key would still let a stolen
  // session drain it for the owner it is meant to help.
  const allowed = await checkRateLimit(env.DB, session.sessionId, "firm_session_revoke", RATE_LIMIT_FIRM_SESSION_REVOKE);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many attempts. Please try again later." });
  }

  // migration 0045: this member's own sessions only.
  const removed = await store.deleteSessionByIdForMember(env.DB, session.memberId, id);
  if (!removed) return jsonResponse(404, { error: "Not found." });
  return jsonResponse(200, { ok: true });
}


/**
 * POST /firm/mobility/check -- run a determination.
 *
 * Body: { home_state_slug, target_state_slug, service_type,
 *         license_in_good_standing, substantially_equivalent }
 *
 * The two booleans are the practitioner's own attestations. We cannot
 * verify either, and the response wording never implies we did -- see
 * mobility.ts. They are inputs to the determination, not facts we assert.
 */
// Roadmap #153's trial budget (mobility_trial_uses, MOBILITY_TRIAL_QUERY_LIMIT)
// governed the INDIVIDUAL check specifically -- see the 2026-08-10 removal
// note on handleMobilityCheck() below for why that gate is gone entirely
// now. The column/store plumbing (incrementMobilityTrialUse etc.) is left
// in place, just unused by this route -- a bigger cleanup than asked for.

/**
 * 2026-08-10 (Devin, via orchestrator, ValueLab's finding): individual
 * Practice Privilege Check -- one person, one target state -- is now FREE
 * AND UNMETERED for every firm, solo or multi-person, paid or free tier.
 * NASBA's own CPAmobility.org already gives this exact lookup away for
 * free, unlimited, no login; matching that (and holding the line on
 * firm-level registration, #318, which stays paid -- that's the
 * defensible half nobody else gives away) beats trying to charge for
 * something a competitor already gives away. This REPLACES the previous
 * gate entirely: no requireFirmSessionAndPaidTier() paid-tier check, no
 * roadmap #153 trial budget (mobility_trial_uses/MOBILITY_TRIAL_QUERY_LIMIT
 * are gone from this route) -- any authenticated firm session is enough.
 * Firm-level (#318, handleFirmMobilityFirmCheck below) and the roster
 * batch checks (check-batch, check-roster) are UNCHANGED -- this route
 * only.
 */
async function handleMobilityCheck(request: Request, env: Env, ip: string): Promise<Response> {
  const session = await requireFirmSessionWithFirm(request, env);
  if (session instanceof Response) return session;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  let raw: string;
  try {
    raw = await request.text();
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }
  if (raw.length === 0 || raw.length > MAX_BODY_BYTES) {
    return jsonResponse(400, { error: "Request too large or empty." });
  }
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }

  const homeStateSlug = typeof body.home_state_slug === "string" ? body.home_state_slug : "";
  const targetStateSlug = typeof body.target_state_slug === "string" ? body.target_state_slug : "";
  const serviceTypeRaw = typeof body.service_type === "string" ? body.service_type : "";

  // Slugs are validated against the real jurisdiction list, not merely
  // sanitised -- an unknown slug must be a 400, never a silent lookup miss
  // that renders as "not verified" and looks like a data gap. Above the slot
  // (SEC-70/71): these refusals cost the caller nothing.
  if (!stateNameForSlug(homeStateSlug) || !stateNameForSlug(targetStateSlug)) {
    return jsonResponse(400, { error: "Please choose both a home state and a target state." });
  }
  if (!isValidServiceType(serviceTypeRaw)) {
    return jsonResponse(400, { error: "Please choose a service type." });
  }

  // AuditLab MAP-1 (2026-08-07): rate limit is AFTER the entitlement gate
  // (review finding: an unentitled session must not burn a paying firm's
  // budget on 403s) but scope-decided BEFORE the bucket is chosen -- a
  // query for a home state the firm actually has staff in is the firm
  // reviewing its own roster, structurally bounded by the seat cap, and
  // gets the high unmetered ceiling; a query for a state nobody on the
  // roster is in is the harvesting shape and gets the tighter, existing
  // bucket. See getFirmRosterStateSlugs()'s own docstring for why this
  // uses listFirmLicenses()'s exact "on the roster" definition.
  const rosterStates = await store.getFirmRosterStateSlugs(env.DB, session.firmId);
  const isOwnRoster = rosterStates.has(homeStateSlug);
  const allowed = isOwnRoster
    ? await checkRateLimit(env.DB, session.firmId, "mobility_check_unmetered", RATE_LIMIT_MOBILITY_CHECK_UNMETERED)
    : await checkRateLimit(env.DB, session.firmId, "mobility_check", RATE_LIMIT_MOBILITY_CHECK);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many requests. Please try again later." });
  }

  // Roadmap #317 Phase 2 Part A (2026-08-12): optional, same self-attestation
  // trust level as license_in_good_standing/substantially_equivalent above
  // -- never independently verified against a roster row here (the
  // frontend already has this value from its own earlier GET /firm/licenses
  // fetch when a staff member is selected, so no extra DB round-trip is
  // needed), and MobilityInput.licenseIssueDate's own docstring is explicit
  // that this can only ever produce an informational hint, never upgrade a
  // verdict. A malformed value is simply dropped (undefined), never a 400 --
  // this field is optional and non-authoritative on every path that reads it.
  const licenseIssueDateRaw = typeof body.license_issue_date === "string" ? body.license_issue_date : "";
  const licenseIssueDate = parseStrictIsoDate(licenseIssueDateRaw) ? licenseIssueDateRaw : undefined;

  // Roadmap #342 (2026-08-12): optional, same "malformed value silently
  // dropped, never a 400" posture as licenseIssueDate above -- only a
  // handful of states' firm_registration_attest_core split even reads this,
  // so an unset/invalid value just means those states fall through to their
  // honest not_verified branch, not an error for every other state.
  const attestEngagementTypeRaw = typeof body.attest_engagement_type === "string" ? body.attest_engagement_type : "";
  const attestEngagementType = isValidAttestEngagementType(attestEngagementTypeRaw) ? attestEngagementTypeRaw : undefined;

  const result = evaluateMobility(
    {
      homeStateSlug,
      targetStateSlug,
      serviceType: serviceTypeRaw,
      licenseInGoodStanding: body.license_in_good_standing === true,
      substantiallyEquivalent: body.substantially_equivalent === true,
      licenseIssueDate,
      attestEngagementType,
    },
    MOBILITY_RULES_BY_SLUG[targetStateSlug] ?? null,
    // Roadmap #317 Phase 1: `now` left at its default (undefined -> `new
    // Date()`); homeRule is the practitioner's OWN state's row, looked up
    // the same way the target state's row already is just above.
    undefined,
    MOBILITY_RULES_BY_SLUG[homeStateSlug] ?? null
  );

  return jsonResponse(200, {
    home_state: stateNameForSlug(homeStateSlug),
    target_state: stateNameForSlug(targetStateSlug),
    service_type: serviceTypeRaw,
    attest_engagement_type: attestEngagementType ?? null,
    overall: result.overall,
    individual: result.individual,
    firm: result.firm,
    disclaimer: MOBILITY_DISCLAIMER,
  });
}

/**
 * POST /firm/mobility/firm-check -- roadmap #318 (2026-08-09). Runs the
 * FIRM-level (not individual) registration determination -- see
 * firm_mobility.ts's own module docstring for why this is a structurally
 * separate question from handleMobilityCheck() above, not a mode of it.
 *
 * Body: { firm_home_state_slug, target_state_slug, has_physical_office }.
 * `has_physical_office` is the firm's own self-attestation, same posture as
 * the individual check's license/equivalence booleans -- an input to the
 * determination, never a fact we assert. `firm_peer_review_due_date` is
 * DELIBERATELY NOT read from the request body -- it comes from the firm's
 * own stored `peer_review_due_date` (session.firm), server-side, so a
 * client can never claim a peer-review date it doesn't actually have on
 * file with us.
 */
async function handleFirmMobilityFirmCheck(request: Request, env: Env): Promise<Response> {
  // Entitlement BEFORE any work, same reasoning as handleMobilityCheck().
  const session = await requireFirmSessionAndPaidTier(request, env);
  if (session instanceof Response) return session;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  let raw: string;
  try {
    raw = await request.text();
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }
  if (raw.length === 0 || raw.length > MAX_BODY_BYTES) {
    return jsonResponse(400, { error: "Request too large or empty." });
  }
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }

  const firmHomeStateSlug = typeof body.firm_home_state_slug === "string" ? body.firm_home_state_slug : "";
  const targetStateSlug = typeof body.target_state_slug === "string" ? body.target_state_slug : "";

  // Slugs are validated against the real jurisdiction list, not merely
  // sanitised -- an unknown slug must be a 400, never a silent lookup miss
  // that renders as "not verified" and looks like a data gap. Same
  // discipline as handleMobilityCheck()'s own validation.
  if (!stateNameForSlug(firmHomeStateSlug) || !stateNameForSlug(targetStateSlug)) {
    return jsonResponse(400, { error: "Please choose both your firm's home state and a target state." });
  }

  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  const allowed = await checkRateLimit(env.DB, session.firmId, "firm_mobility_check", RATE_LIMIT_FIRM_MOBILITY_CHECK);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many requests. Please try again later." });
  }

  const finding = evaluateFirmMobility(
    {
      firmHomeStateSlug,
      targetStateSlug,
      hasPhysicalOfficeInTargetState: body.has_physical_office === true,
    },
    FIRM_MOBILITY_RULES_BY_SLUG[targetStateSlug] ?? null,
    session.firm.peer_review_due_date
  );

  return jsonResponse(200, {
    firm_home_state: stateNameForSlug(firmHomeStateSlug),
    target_state: stateNameForSlug(targetStateSlug),
    verdict: finding.verdict,
    summary: finding.summary,
    requirements: finding.requirements,
    citation: finding.citation,
    citation_url: finding.citationUrl,
    verified_date: finding.verifiedDate,
    confidence: finding.confidence,
    disclaimer: finding.disclaimer,
  });
}

/**
 * POST /firm/mobility/check-batch (2026-08-03, dashboard Map redesign) --
 * one person against EVERY covered target state in a single call, for the
 * Map tab's per-staff reciprocity view. Reuses evaluateMobility() exactly
 * as handleMobilityCheck() does -- this is a thin fan-out wrapper, never a
 * second implementation of the determination logic itself. Duplicating
 * that logic (even faithfully) in client JS was considered and rejected:
 * mobility.ts's own docstring is explicit that a wrong answer here is real
 * legal exposure, and two copies of a legally load-bearing rule engine is
 * exactly the kind of drift risk this codebase avoids elsewhere (see
 * _mobility_covered_slugs()'s own comment on the same principle).
 *
 * Same pay gate as the single check, PLUS unmetered access for a
 * multi-person free-tier trial firm (roadmap #153) -- `license_in_good_
 * standing`/`substantially_equivalent` are ASSUMED true here, not
 * user-attested per person, so this is deliberately the coarser "read-only
 * Map" view the trial promises, never the thing the 3-query budget meters.
 * See requireFirmSessionAndPaidTier()'s own docstring for why that budget
 * is enforced only in handleMobilityCheck(), not here.
 *
 * `license_in_good_standing` and `substantially_equivalent` are still
 * self-attestations, not data this endpoint reads from the roster -- the
 * caller (the Map tab) is expected to default them to true and disclose
 * that assumption in the UI, since the roster does not store per-person
 * attestations. This endpoint does not bake that default in itself, so a
 * future caller with real per-person attestation data is not stuck with
 * this one's assumption.
 */
async function handleMobilityCheckBatch(request: Request, env: Env): Promise<Response> {
  const session = await requireFirmSessionAndPaidTier(request, env, { allowMultiPersonFreeTrial: true });
  if (session instanceof Response) return session;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  let raw: string;
  try {
    raw = await request.text();
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }
  if (raw.length === 0 || raw.length > MAX_BODY_BYTES) {
    return jsonResponse(400, { error: "Request too large or empty." });
  }
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }

  const homeStateSlug = typeof body.home_state_slug === "string" ? body.home_state_slug : "";
  const serviceTypeRaw = typeof body.service_type === "string" ? body.service_type : "";

  // Above the slot (SEC-70/71): these refusals cost the caller nothing.
  if (!stateNameForSlug(homeStateSlug)) {
    return jsonResponse(400, { error: "Please choose a home state." });
  }
  if (!isValidServiceType(serviceTypeRaw)) {
    return jsonResponse(400, { error: "Please choose a service type." });
  }

  // AuditLab MAP-1 (2026-08-07): same scope-based bucket choice as
  // handleMobilityCheck() above -- see that handler's own comment.
  const rosterStates = await store.getFirmRosterStateSlugs(env.DB, session.firmId);
  const isOwnRoster = rosterStates.has(homeStateSlug);
  const allowed = isOwnRoster
    ? await checkRateLimit(env.DB, session.firmId, "mobility_check_unmetered", RATE_LIMIT_MOBILITY_CHECK_UNMETERED)
    : await checkRateLimit(env.DB, session.firmId, "mobility_check_batch", RATE_LIMIT_MOBILITY_CHECK_BATCH);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many mobility checks this hour. Please try again within the hour." });
  }

  const attestEngagementTypeRaw = typeof body.attest_engagement_type === "string" ? body.attest_engagement_type : "";
  const attestEngagementType = isValidAttestEngagementType(attestEngagementTypeRaw) ? attestEngagementTypeRaw : undefined;

  const input = {
    homeStateSlug,
    serviceType: serviceTypeRaw,
    licenseInGoodStanding: body.license_in_good_standing === true,
    substantiallyEquivalent: body.substantially_equivalent === true,
    attestEngagementType,
  };

  // Roadmap #317 Phase 1: fixed across the whole batch (one home state
  // against every target state), so looked up once rather than per-target.
  const homeRule = MOBILITY_RULES_BY_SLUG[homeStateSlug] ?? null;

  const results = Object.values(MOBILITY_RULES_BY_SLUG).map((rule) => {
    const result = evaluateMobility({ ...input, targetStateSlug: rule.state_slug }, rule, undefined, homeRule);
    return {
      target_state_slug: rule.state_slug,
      target_state: rule.state,
      overall: result.overall,
      individual: result.individual,
      firm: result.firm,
      // 2026-08-04, practice-privilege completion tracking (migration
      // 0016): lets the client compare a stored completion's
      // rule_verified_date snapshot against the CURRENT rule to notice the
      // underlying law has changed since something was marked complete.
      // Not consumed by the Map UI yet -- shipping the field now so that
      // staleness reconciliation is a display-layer follow-up, not another
      // server round-trip to add later.
      rule_verified_date: rule.verified_date,
    };
  });

  return jsonResponse(200, {
    home_state: stateNameForSlug(homeStateSlug),
    service_type: serviceTypeRaw,
    attest_engagement_type: attestEngagementType ?? null,
    results,
    disclaimer: MOBILITY_DISCLAIMER,
  });
}

/**
 * POST /firm/mobility/check-roster (roadmap #320, 2026-08-10) -- the WHOLE
 * ROSTER against ONE target state, the orthogonal axis from
 * handleMobilityCheckBatch() above (one person against every target
 * state). Real customer ask: a checkbox on the feature-request modal every
 * new firm sees ("Run one check across your whole roster at once instead
 * of one staffer/state pair at a time").
 *
 * Body: { target_state_slug, service_type }. No home_state_slug (each
 * roster row supplies its own via subscribers.state_slug) and no
 * per-person license_in_good_standing/substantially_equivalent (no
 * per-person attestation is persisted anywhere today -- see #317 Phase
 * 2's own scoping note on this exact gap) -- both self-attestations are
 * defaulted to true for every person, same precedent
 * handleMobilityCheckBatch() already established for its own Map-tab
 * batch, disclosed in the response so the client can show the assumption
 * rather than imply we verified it.
 *
 * PAID-ONLY, deliberately NO multi-person free-trial access (unlike
 * handleMobilityCheck()'s own allowMultiPersonFreeTrial: true) -- the
 * trial's 3 lifetime queries exist so a firm can SAMPLE the product
 * before paying; a whole-roster batch would let one query return every
 * staffer's determination at once, turning a sample into a full
 * substitute for paying. Same call shape handleMobilityCheckBatch() above
 * already uses for the same reason.
 */
async function handleMobilityCheckRoster(request: Request, env: Env): Promise<Response> {
  const session = await requireFirmSessionAndPaidTier(request, env);
  if (session instanceof Response) return session;

  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  let raw: string;
  try {
    raw = await request.text();
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }
  if (raw.length === 0 || raw.length > MAX_BODY_BYTES) {
    return jsonResponse(400, { error: "Request too large or empty." });
  }
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse(400, { error: "Something went wrong processing that request." });
  }

  const targetStateSlug = typeof body.target_state_slug === "string" ? body.target_state_slug : "";
  const serviceTypeRaw = typeof body.service_type === "string" ? body.service_type : "";

  if (!stateNameForSlug(targetStateSlug)) {
    return jsonResponse(400, { error: "Please choose a target state." });
  }
  if (!isValidServiceType(serviceTypeRaw)) {
    return jsonResponse(400, { error: "Please choose a service type." });
  }
  const attestEngagementTypeRaw = typeof body.attest_engagement_type === "string" ? body.attest_engagement_type : "";
  const attestEngagementType = isValidAttestEngagementType(attestEngagementTypeRaw) ? attestEngagementTypeRaw : undefined;

  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  const allowed = await checkRateLimit(env.DB, session.firmId, "mobility_check_roster", RATE_LIMIT_MOBILITY_CHECK_ROSTER);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many requests. Please try again later." });
  }

  const roster = await store.listFirmLicenses(env.DB, session.firmId);
  const targetRule = MOBILITY_RULES_BY_SLUG[targetStateSlug] ?? null;

  const results = roster.map((r) => {
    const result = evaluateMobility(
      {
        homeStateSlug: r.state_slug,
        targetStateSlug,
        serviceType: serviceTypeRaw,
        licenseInGoodStanding: true,
        substantiallyEquivalent: true,
        attestEngagementType,
      },
      targetRule,
      undefined,
      MOBILITY_RULES_BY_SLUG[r.state_slug] ?? null
    );
    return {
      subscriber_id: r.id,
      staff_label: r.staff_label || r.email,
      home_state: stateNameForSlug(r.state_slug),
      home_state_slug: r.state_slug,
      overall: result.overall,
      individual: result.individual,
      firm: result.firm,
    };
  });

  return jsonResponse(200, {
    target_state: stateNameForSlug(targetStateSlug),
    target_state_slug: targetStateSlug,
    service_type: serviceTypeRaw,
    attest_engagement_type: attestEngagementType ?? null,
    assumed_license_good_standing: true,
    assumed_substantially_equivalent: true,
    // Roadmap #321: downloadable compliance record needs a "date verified"
    // per determination. Every row in this batch shares the SAME target
    // state, so the target rule's own verified_date is one value for the
    // whole response rather than a per-row field (which would just repeat
    // the same date `results.length` times).
    target_rule_verified_date: targetRule?.verified_date ?? null,
    results,
    disclaimer: MOBILITY_DISCLAIMER,
  });
}

function toMobilityCompletionJson(row: store.MobilityCompletionRow): Record<string, unknown> {
  return {
    id: row.id,
    subscriber_id: row.subscriber_id,
    target_state_slug: row.target_state_slug,
    service_type: row.service_type,
    rule_verified_date: row.rule_verified_date,
    completed_at: row.completed_at,
  };
}

/** GET /firm/mobility/completions -- every non-deleted completion across the
 * firm's whole roster. The Map/Practice-Privilege-Check UI cross-references
 * this against each LIVE verdict client-side, same "fetch the firm's rows
 * once, join client-side" pattern GET /firm/cpe already established. */
async function handleMobilityCompletionsList(request: Request, env: Env): Promise<Response> {
  const session = await requireFirmSession(request, env);
  if (session instanceof Response) return session;
  const rows = await store.listMobilityCompletionsForFirm(env.DB, session.firmId);
  return jsonResponse(200, { completions: rows.map(toMobilityCompletionJson) });
}

/**
 * POST /firm/mobility/completions -- body: `subscriber_id`,
 * `target_state_slug`, `service_type`. Records ONLY that this firm marked
 * the combination complete and against what rule version -- see migration
 * 0016's own comment for why this is a deliberately separate signal from
 * evaluateMobility()'s own verdict, never an override of it. No entitlement
 * gate: recording a completion isn't itself a mobility determination (that
 * already happened, live, via the gated /check or /check-batch endpoints
 * this button only ever appears next to), and gating it too would let a
 * firm's pay status silently desync its roster's own completion records
 * from what the UI shows.
 */
async function handleMobilityCompletionCreate(request: Request, env: Env): Promise<Response> {
  // migration 0045 (roadmap #11/#13/#14): Staff stays read-only.
  const session = await requireFirmRole(request, env, "partner", "office_manager");
  if (session instanceof Response) return session;

  // CSRF defense-in-depth (2026-08-05) -- see handleFirmLicenseCreate's own comment.
  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  const parsed = await readFirmLicenseJsonBody(request); // generic despite the name -- see that function's own signature
  if (parsed instanceof Response) return parsed;
  const form = stringFieldsOf(parsed);

  for (const value of Object.values(form)) {
    if (hasControlChars(value)) {
      return jsonResponse(400, { error: "Invalid characters in submission." });
    }
  }

  const subscriberId = (form.subscriber_id ?? "").trim();
  if (!subscriberId) {
    return jsonResponse(400, { error: "Please choose a staff member first." });
  }

  const targetStateSlug = (form.target_state_slug ?? "").trim();
  if (!stateNameForSlug(targetStateSlug)) {
    return jsonResponse(400, { error: "Please choose a target state." });
  }

  const serviceTypeRaw = (form.service_type ?? "").trim();
  if (!isValidServiceType(serviceTypeRaw)) {
    return jsonResponse(400, { error: "Please choose a service type." });
  }

  if (!(await store.getFirmLicense(env.DB, session.firmId, subscriberId))) {
    return jsonResponse(404, { error: "Not found." });
  }

  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  const allowed = await checkRateLimit(env.DB, session.firmId, "mobility_completion_create", RATE_LIMIT_MOBILITY_COMPLETION_CREATE);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many requests today. Please try again in 24 hours." });
  }

  const rule = MOBILITY_RULES_BY_SLUG[targetStateSlug] ?? null;
  const created = await store.addMobilityCompletion(env.DB, {
    firmId: session.firmId,
    subscriberId,
    targetStateSlug,
    serviceType: serviceTypeRaw,
    ruleVerifiedDate: rule?.verified_date ?? null,
    completedByFirmSessionId: session.sessionId,
  });
  if (!created) return jsonResponse(404, { error: "Not found." });

  return jsonResponse(201, toMobilityCompletionJson(created));
}

/** DELETE /firm/mobility/completions/:id -- soft-delete (see migration
 * 0016's comment for why it's not a real DELETE), firm-scoped. Lets a firm
 * un-mark something they completed by mistake. */
async function handleMobilityCompletionDelete(request: Request, env: Env, id: string): Promise<Response> {
  // migration 0045 (roadmap #11/#13/#14): Staff stays read-only.
  const session = await requireFirmRole(request, env, "partner", "office_manager");
  if (session instanceof Response) return session;

  // CSRF defense-in-depth (2026-08-05) -- see handleFirmLicenseCreate's own comment.
  if (!originAllowed(request, env)) {
    return jsonResponse(400, { error: "That request couldn't be completed. Please try again from the Deadline-Radar site." });
  }

  if (!(await store.mobilityCompletionExistsForFirm(env.DB, session.firmId, id))) {
    return jsonResponse(404, { error: "Not found." });
  }

  // SEC-70/71: the slot is spent only after every refusal a caller can trigger
  // for free, and before the first credential check, write or expensive step.
  const allowed = await checkRateLimit(env.DB, session.firmId, "mobility_completion_delete", RATE_LIMIT_MOBILITY_COMPLETION_DELETE);
  if (!allowed) {
    return jsonResponse(429, { error: "Too many requests today. Please try again in 24 hours." });
  }

  const removed = await store.removeMobilityCompletion(env.DB, session.firmId, id);
  if (!removed) return jsonResponse(404, { error: "Not found." });
  return jsonResponse(200, { id, status: "removed" });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // AuditLab SEC-114 (LOW, 2026-12-08): an exception escaping routeRequest()
    // used to skip withSecurityHeaders() entirely, so Cloudflare's own 1101
    // page went out with none of the 7 headers. Catch here, at the outermost
    // point, so the throw path gets a plain 500 error page that is wrapped
    // like every other response. Logged so the underlying throw stays visible.
    try {
      // PREVIEW/STAGING CORS only (see corsHeaders()'s own comment) -- in
      // production env.STATIC_SITE_BASE_URL is unset, so this whole block is
      // skipped and routeRequest() runs exactly as it always has.
      if (env.STATIC_SITE_BASE_URL) {
        if (request.method === "OPTIONS") {
          return withSecurityHeaders(new Response(null, { status: 204, headers: corsHeaders(env) }));
        }
        const response = await routeRequest(request, env, ctx);
        return withSecurityHeaders(withCorsHeaders(response, env));
      }
      return withSecurityHeaders(await routeRequest(request, env, ctx));
    } catch (err) {
      console.log(`[fetch] unhandled error: ${String(err)}`);
      return withSecurityHeaders(errorPage(500, "Something went wrong on our end. Please try again in a moment."));
    }
  },

  /**
   * Daily reminder cron (Phase 3). Fires on the schedule in wrangler.toml's
   * [triggers]. Sends each confirmed subscriber the nearest newly-due
   * escalation reminder (60/30/14/7/3/1 days out). No-ops if sending isn't
   * configured (no SendGrid key) so an accidentally-unset key degrades to
   * "did nothing" rather than erroring. A StaleDataError (reference data too
   * old to schedule off) is caught and logged, not thrown, so a stale-data
   * pause doesn't surface as an unhandled cron failure -- but it DOES mean no
   * reminders go out until the data is re-verified, which is the intended
   * fail-safe (a wrong-date reminder is worse than none).
   */
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    // MON-5 (2026-09-02, Devin-approved): unconditional cron-liveness
    // heartbeat, written FIRST and outside every gate below, so "did the
    // nightly scheduled() tick fire, and when" is a hard D1 fact rather than
    // an inference from whether some conditional pass happened to leave a
    // trace. Its absence is exactly what made the 2026-09-02 latency-alert
    // send failure undiagnosable. Awaited (not waitUntil'd) so it lands
    // before the passes run, and wrapped so a heartbeat write failure can
    // never abort the cron.
    try {
      await store.recordCronHeartbeat(env.DB);
    } catch (err) {
      console.log(`[cron-heartbeat] error: ${String(err)}`);
    }

    // Send-approval presence diagnostic (SecurityLab 2026-10-09): SEND_APPROVED_PASSES
    // is write-only and nothing reads it back. Report which KNOWN passes are
    // approved -- the intersection with a fixed list, never the raw secret and
    // never an unrecognised token -- once per UTC day: a console line (wrangler
    // tail) and one ledger row. Read it with `SELECT id, event_type, received_at
    // FROM stripe_webhook_events WHERE id LIKE 'send_approval_presence:%' ORDER BY
    // received_at DESC LIMIT 3`. The id carries the UTC date and the write is
    // first-write-wins per day (recordWebhookEventIfNew does not update), so a
    // row from before a SEND_APPROVED_PASSES change shows STALE bits until the
    // next 18:00 UTC tick: compare received_at to the time of the change before
    // concluding anything (SecurityLab 13:53, AuditLab FFT-12). Read-only, sends nothing.
    try {
      const approvedNow = approvedKnownPasses(env);
      console.log(`[send-approval] approved known passes: ${approvedNow.length ? approvedNow.join(",") : "(none)"}`);
      const bits = KNOWN_SEND_PASSES.map((n) => `${n}=${approvedNow.includes(n) ? 1 : 0}`).join(",");
      await store.recordWebhookEventIfNew(
        env.DB,
        `send_approval_presence:${new Date().toISOString().slice(0, 10)}`,
        `send_approval_presence:${bits}`,
        null
      );
    } catch (err) {
      console.log(`[send-approval] diagnostic error: ${String(err)}`);
    }

    // STANDING CONSENT-GATE DIRECTIVE (Devin, 2026-08-21): "NOTHING is sent
    // without my consent." Filed after the 2026-08-18 admin-digest incident
    // -- a "HELD pending review" COMMENT with zero code enforcement, which
    // ran on every cron tick for 8 days anyway. Adding cron dispatch #9 (or
    // any brand-new sendViaSendGrid/similar call site)? Call
    // requireSendApproval(env, "<passName>") from scheduler.ts at your
    // pass's own entry point and no-op if it returns false -- see that
    // function's own docstring for the full mechanism. This is a
    // GOING-FORWARD requirement for new passes, not a retroactive gate on
    // the ones dispatched below.
    //
    // Task #3 (2026-08-06): hard-deletes any firm past its 30-day
    // soft-delete grace period. Deliberately NOT inside the
    // SENDGRID_API_KEY gate below -- account deletion must keep working in
    // any environment, configured for email or not; these are unrelated
    // concerns that happened to share one cron trigger.
    ctx.waitUntil(
      (async () => {
        try {
          const deletedFirmIds = await store.hardDeleteExpiredFirms(env.DB, env.DOCUMENTS, new Date());
          if (deletedFirmIds.length > 0) {
            console.log(`[account-deletion-cron] hard-deleted ${deletedFirmIds.length} firm(s): ${deletedFirmIds.join(", ")}`);
          }
        } catch (err) {
          console.log(`[account-deletion-cron] error: ${String(err)}`);
        }
      })()
    );

    // SESS-3 (AuditLab, 2026-09-19, LOW): expired firm_sessions/
    // subscriber_sessions rows were never purged -- not a security gap
    // (expiry is enforced at read time, fails closed), just unbounded
    // table growth. Deliberately NOT inside the SENDGRID_API_KEY gate
    // below -- same "unrelated concern that shares one cron trigger"
    // reasoning as the account-deletion pass just above; a data-retention
    // sweep must keep working whether or not email is configured.
    ctx.waitUntil(
      (async () => {
        try {
          const { firmSessionsDeleted, subscriberSessionsDeleted } = await store.purgeExpiredSessions(env.DB, new Date());
          if (firmSessionsDeleted > 0 || subscriberSessionsDeleted > 0) {
            console.log(`[session-purge-cron] deleted ${firmSessionsDeleted} firm_sessions, ${subscriberSessionsDeleted} subscriber_sessions row(s) past retention`);
          }
        } catch (err) {
          console.log(`[session-purge-cron] error: ${String(err)}`);
        }
      })()
    );

    // RL-9 (AuditLab, 2026-09-26, originated with SecurityLab, LOW): same
    // "unrelated concern that shares one cron trigger" reasoning as the
    // session-purge pass just above -- rate_limit_hits rows for a key that
    // never recurs are otherwise never reclaimed (see
    // purgeStaleRateLimitHits()'s own docstring), and this must keep
    // running whether or not email is configured.
    ctx.waitUntil(
      (async () => {
        try {
          const deleted = await store.purgeStaleRateLimitHits(env.DB, Math.floor(Date.now() / 1000));
          if (deleted > 0) {
            console.log(`[rate-limit-purge-cron] deleted ${deleted} rate_limit_hits row(s) past retention`);
          }
        } catch (err) {
          console.log(`[rate-limit-purge-cron] error: ${String(err)}`);
        }
      })()
    );

    // Orchestrator walkthrough finding (2026-08-24): reseeds the shared
    // demo firm's roster back to its baseline whenever a visitor's
    // exploration has emptied it below DEMO_ROSTER_FLOOR -- see
    // reseedDemoFirmRosterIfBelowFloor()'s own docstring. Deliberately
    // unrelated to email/SendGrid, same "shares a trigger, not a concern"
    // posture as the account-deletion pass just above -- must keep working
    // even in an environment with no SendGrid key configured.
    //
    // AuditLab outside-review DEMO-1/16 (2026-10-01): the shared demo is
    // publicly editable with no reset, so junk and wrong data accumulate
    // indefinitely (a real visitor can type a real wrong state into a CPE
    // course name, or add extra rows -- reseed/reconcile alone only ever
    // touch state_slug/license_type_id/staff_label, never CPE entries or
    // extra rows). resetDemoFirmToCleanState() clears that junk, THEN
    // calls reseedDemoFirmRosterIfBelowFloor()/reconcileDemoFirmRosterDeadlines()
    // itself at its own end (store.ts) -- running those two standalone
    // first, in the same tick, was pure duplicate work (AuditLab's read-
    // count review, 2026-10-02: ~8 of 22 D1 reads were this redundancy).
    // Once daily (0 18 * * *, noon MDT -- NOT overnight, despite the name
    // other comments nearby give it), not per-login -- a full wipe on
    // every demo login would erase a visitor's own just-added exploration
    // mid-session.
    ctx.waitUntil(
      (async () => {
        try {
          const result = await store.resetDemoFirmToCleanState(env.DB);
          console.log(
            `[demo-reset-cron] removed ${result.removedSubscribers} extra subscriber(s), wiped ${result.wipedCpeEntries} cpe_entries row(s), ` +
              `reseeded=${result.reseeded}, rosterReconciled=${result.rosterReconciled}, activityLabelsBackfilled=${result.activityLabelsBackfilled}`
          );
        } catch (err) {
          console.log(`[demo-reset-cron] error: ${String(err)}`);
        }
      })()
    );

    // Roadmap #20 (2026-08-08): the Slack digest's own independent pass,
    // deliberately NOT gated on SENDGRID_API_KEY below -- same "unrelated
    // concern that happens to share one cron trigger" reasoning the
    // account-deletion-cron block above already established. Slack alerts
    // post to a firm's own webhook, nothing to do with email at all, so an
    // unset/misconfigured SendGrid key must never silently stop them.
    // Computes deadlines the same way runReminderPass() does, so it shares
    // that pass's stale-data guard/catch -- not the holiday skip, same
    // reasoning as the other independent passes below (a firm's daily
    // digest cadence doesn't depend on day-count accuracy at the pass
    // level).
    ctx.waitUntil(
      (async () => {
        try {
          const summary = await runSlackAlertPass(env);
          console.log(`[slack-alert-cron] ${JSON.stringify(summary)}`);
        } catch (err) {
          if (err instanceof SchedulerStaleDataError) {
            console.log(`[slack-alert-cron] paused -- stale reference data: ${err.message}`);
            await notifyOperatorOfStaleData(env, err.message);
          } else {
            console.log(`[slack-alert-cron] error: ${String(err)}`);
          }
        }
      })()
    );

    // Roadmap #21 (2026-08-08): same independent-pass shape as the Slack
    // block above, same reasoning for staying outside the SENDGRID_API_KEY
    // gate below -- Teams alerts post to a firm's own webhook, nothing to
    // do with email.
    ctx.waitUntil(
      (async () => {
        try {
          const summary = await runTeamsAlertPass(env);
          console.log(`[teams-alert-cron] ${JSON.stringify(summary)}`);
        } catch (err) {
          if (err instanceof SchedulerStaleDataError) {
            console.log(`[teams-alert-cron] paused -- stale reference data: ${err.message}`);
            await notifyOperatorOfStaleData(env, err.message);
          } else {
            console.log(`[teams-alert-cron] error: ${String(err)}`);
          }
        }
      })()
    );

    // Roadmap #22 (2026-08-09): same independent-pass shape as Slack/Teams
    // above, same reasoning for staying outside the SENDGRID_API_KEY gate
    // below -- SMS alerts go through Twilio, nothing to do with email. The
    // pass itself checks TWILIO_ACCOUNT_SID/TWILIO_AUTH_TOKEN/
    // TWILIO_FROM_NUMBER and no-ops cleanly if unset (runSmsAlertPass's
    // own docstring) -- correct today, since Devin's A2P 10DLC
    // registration hasn't completed yet.
    ctx.waitUntil(
      (async () => {
        try {
          const summary = await runSmsAlertPass(env);
          console.log(`[sms-alert-cron] ${JSON.stringify(summary)}`);
        } catch (err) {
          if (err instanceof SchedulerStaleDataError) {
            console.log(`[sms-alert-cron] paused -- stale reference data: ${err.message}`);
            await notifyOperatorOfStaleData(env, err.message);
          } else {
            console.log(`[sms-alert-cron] error: ${String(err)}`);
          }
        }
      })()
    );

    if (!env.RESEND_API_KEY) return;
    // Roadmap #70: skipped entirely on a recognized US federal holiday --
    // see holidays.ts's own docstring for why this never loses a reminder,
    // only delays that day's newly-due sends by up to 24h.
    // SRC-226 (2026-11-12): this was `return`, which also skipped every pass
    // registered below it (drip, rule-change alerts, digest, newsletter,
    // trial-ending notice/alert, ...). Only the reminder pass skips; the rest
    // run every day. Pinned by test/src228-holiday-skips-only-reminders.spec.ts.
    if (isUsFederalHoliday(new Date())) {
      console.log(`[reminder-cron] skipped -- US federal holiday`);
    } else {
      ctx.waitUntil(
        (async () => {
          try {
            const summary = await runReminderPass(env);
            console.log(`[reminder-cron] ${JSON.stringify(summary)}`);
          } catch (err) {
            if (err instanceof SchedulerStaleDataError) {
              console.log(`[reminder-cron] paused -- stale reference data: ${err.message}`);
              await notifyOperatorOfStaleData(env, err.message);
            } else {
              console.log(`[reminder-cron] error: ${String(err)}`);
            }
          }
        })()
      );
    }

    // Roadmap #34 (2026-08-08): the drip course's own independent pass, same
    // trigger. Deliberately NOT inside the holiday-skip check above -- that
    // guard exists for deadline-urgency accuracy (a reminder's day-count
    // math), which doesn't apply to a fixed days-since-enrollment nurture
    // sequence; skipping it here would just be unnecessary complexity.
    ctx.waitUntil(
      (async () => {
        try {
          const summary = await runDripCoursePass(env);
          console.log(`[drip-course-cron] ${JSON.stringify(summary)}`);
        } catch (err) {
          // AuditLab STALE-3: runDripCoursePass() calls checkDataFreshness()
          // (scheduler.ts) same as the other passes below, but this catch
          // block never had the instanceof branch to recognize a pause as a
          // pause rather than a generic error -- adding it here rather than
          // leaving this the one pass whose stale-data trips look identical
          // to a real bug in the logs.
          if (err instanceof SchedulerStaleDataError) {
            console.log(`[drip-course-cron] paused -- stale reference data: ${err.message}`);
            await notifyOperatorOfStaleData(env, err.message);
          } else {
            console.log(`[drip-course-cron] error: ${String(err)}`);
          }
        }
      })()
    );

    // Roadmap #9/#319 (2026-08-08): same independent-pass shape as the drip
    // course above -- not deadline-urgency-sensitive, so no holiday skip.
    ctx.waitUntil(
      (async () => {
        try {
          const summary = await runRuleChangeAlertPass(env);
          console.log(`[rule-change-alert-cron] ${JSON.stringify(summary)}`);
        } catch (err) {
          console.log(`[rule-change-alert-cron] error: ${String(err)}`);
        }
      })()
    );

    // Roadmap #24 (2026-08-08): the weekly digest's own independent pass,
    // same trigger. Computes deadlines the same way runReminderPass() does,
    // so it shares that pass's stale-data guard/catch -- not the holiday
    // skip, same reasoning as the drip course/rule-change passes above
    // (day-count accuracy doesn't apply to a person's own rolling 7-day
    // window).
    ctx.waitUntil(
      (async () => {
        try {
          const summary = await runDigestPass(env);
          console.log(`[digest-cron] ${JSON.stringify(summary)}`);
        } catch (err) {
          if (err instanceof SchedulerStaleDataError) {
            console.log(`[digest-cron] paused -- stale reference data: ${err.message}`);
            await notifyOperatorOfStaleData(env, err.message);
          } else {
            console.log(`[digest-cron] error: ${String(err)}`);
          }
        }
      })()
    );

    // Roadmap #151 Phase 5 (2026-08-10): same independent-pass shape as
    // rule-change/digest above -- not deadline-urgency-sensitive (a
    // periodic roster bundle, not itself a specific day-count reminder), so
    // no holiday skip.
    //
    // INCIDENT, fixed 2026-08-18: the comment here originally said "HOLD:
    // ships in code but deploy is deliberately held pending Devin's review
    // of buildAdminDigestEmail()'s copy" -- but nothing in the code actually
    // enforced that. The deploy that shipped this comment also updated
    // worker/.last_deploy_commit to include it, and this call ran on every
    // cron tick from then on. AuditLab DEAD-3 (MEDIUM, 2026-08-21) corrected
    // this note's own evidence: firm_admin_digest_notified_thresholds counts
    // staff-threshold inclusions, not emails, so the original "6 real sends"
    // was an upper bound presented as a count. Devin independently confirmed
    // the true figure via SendGrid's own Email Logs (ground truth, not
    // inferred from D1): exactly 4 emails sent, 1+1+1+3 = 6 threshold items
    // across those 4 sends, ALL to Devin's own dogfood/test firm address --
    // "Moose & Raven LLC," Devin's own dogfood/test firm. Zero real customers or
    // external firm admins were affected. This does not make the underlying
    // gap less real -- copy Devin never signed off on still went out
    // unsupervised, a live violation of this project's own "code shipped,
    // deploy held" pattern (and of CLAUDE.md's "a live newsletter send is
    // plan-first" rule), not just a stale comment -- but the blast radius
    // was zero, not six real firm admins. The content itself is accurate
    // and sober (checked before gating this off) -- this is a process gap,
    // not a content defect. Actually short-circuited below now, not just
    // documented, so the same mistake can't recur by relying on a comment
    // alone. Re-enable only after Devin reviews buildAdminDigestEmail()'s
    // copy and gives an explicit go -- then delete this block and restore
    // the real call.
    console.log("[admin-digest-cron] PAUSED pending Devin's copy review (see index.ts incident note, 2026-08-18) -- no send attempted.");

    // AuditLab NEWS-1 (MEDIUM, 2026-08-13, fixed same day): roadmap #124's
    // compliance-news newsletter pass was fully built (content selection,
    // per-recipient unsubscribe, empty-issue refusal, send cap) but never
    // added here -- the one line that makes it run. The live signup form
    // was collecting confirmed double-opt-in subscribers who would never
    // receive anything. Same independent-pass shape as rule-change-alert/
    // digest/admin-digest above (not deadline-urgency-sensitive, so no
    // holiday skip); self-gates to its own monthly cadence internally via
    // newsletter_digest_state, so a daily cron invocation is correct and
    // safe -- see that pass's own docstring. Does not call
    // checkDataFreshness() (its content is rule-change events, not a
    // subscriber's own computed deadline), so no SchedulerStaleDataError
    // branch, same as runRuleChangeAlertPass above.
    ctx.waitUntil(
      (async () => {
        try {
          const summary = await runComplianceNewsletterPass(env);
          console.log(`[compliance-newsletter-cron] ${JSON.stringify(summary)}`);
        } catch (err) {
          console.log(`[compliance-newsletter-cron] error: ${String(err)}`);
        }
      })()
    );

    // AuditLab STALE-10 (LOW, 2026-08-21, orchestrator-approved): mobility
    // rule-data's own pre-expiry warning -- see runMobilityStalenessAlertPass()'s
    // own docstring. Independent pass, no checkDataFreshness() dependency
    // (mobility rules are their own dataset with their own guard), gated
    // behind requireSendApproval() per the standing consent-gate directive
    // since this is a NEW pass added after that directive existed.
    ctx.waitUntil(
      (async () => {
        try {
          await runMobilityStalenessAlertPass(env);
        } catch (err) {
          console.log(`[mobility-staleness-alert-cron] error: ${String(err)}`);
        }
      })()
    );

    // FRESH-3 (AuditLab, 2026-09-12): pre-expiry warning for the three
    // datasets whose 30-day staleness gate HARD-BLOCKS ALL SHIPPING (unlike
    // mobility above, which only degrades one feature's own answer) -- see
    // runGatedDatasetStalenessAlertPass()'s own docstring. Independent
    // pass, no checkDataFreshness() dependency, gated behind
    // requireSendApproval() per the standing consent-gate directive since
    // this is a NEW pass added after that directive existed.
    ctx.waitUntil(
      (async () => {
        try {
          await runGatedDatasetStalenessAlertPass(env);
        } catch (err) {
          console.log(`[gated-dataset-staleness-alert-cron] error: ${String(err)}`);
        }
      })()
    );

    // AuditLab (2026-08-31, Devin's "get to 100%" latency-monitoring
    // directive): see runAssistantLatencyAlertPass()'s own docstring.
    // Independent pass, no checkDataFreshness() dependency, gated behind
    // requireSendApproval() per the standing consent-gate directive since
    // this is a NEW pass added after that directive existed.
    ctx.waitUntil(
      (async () => {
        try {
          await runAssistantLatencyAlertPass(env);
        } catch (err) {
          console.log(`[assistant-latency-alert-cron] error: ${String(err)}`);
        }
      })()
    );

    // MON-9 (AuditLab, MEDIUM, 2026-10-02): see runAssistantErrorBurstAlertPass()'s
    // own docstring -- the complementary alert runAssistantLatencyAlertPass
    // above is structurally blind to (a fast-failure outage). Independent
    // pass, gated behind requireSendApproval() same as every pass above.
    ctx.waitUntil(
      (async () => {
        try {
          await runAssistantErrorBurstAlertPass(env);
        } catch (err) {
          console.log(`[assistant-error-burst-alert-cron] error: ${String(err)}`);
        }
      })()
    );

    // AuditLab BILL-17 (MEDIUM, 2026-09-09): see runStripePriceParityAlertPass()'s
    // own docstring. Independent pass, no checkDataFreshness() dependency.
    // Its alert email is gated behind requireSendApproval() per the standing
    // consent-gate directive; the read-only Stripe check and its log line run
    // every tick regardless (BILL-44).
    ctx.waitUntil(
      (async () => {
        try {
          await runStripePriceParityAlertPass(env);
        } catch (err) {
          console.log(`[stripe-price-parity-cron] error: ${String(err)}`);
        }
      })()
    );

    // PR6-B (migration 0086, 2026-10-02): pure state maintenance, no email,
    // no consent gate -- see runRosterPauseReconciliationPass()'s own
    // docstring for why this needs to run even for a firm that never logs
    // back into the dashboard.
    ctx.waitUntil(
      (async () => {
        try {
          await runRosterPauseReconciliationPass(env);
        } catch (err) {
          console.log(`[roster-pause-reconciliation-cron] error: ${String(err)}`);
        }
      })()
    );

    // PR6-B (migration 0087, 2026-10-02): "banner + email... before day 14
    // and at expiry." Gated behind requireSendApproval() per the standing
    // consent-gate directive since this is a NEW pass added after that
    // directive existed.
    ctx.waitUntil(
      (async () => {
        try {
          await runTrialEndingAlertPass(env);
        } catch (err) {
          console.log(`[trial-ending-alert-cron] error: ${String(err)}`);
        }
      })()
    );

    // TRIAL-3 (Devin OK 2026-10-09, option (a)): the same "before day 14"
    // warning for firms AT OR UNDER the free cap, which the pass above skips on
    // purpose. DARK: requireSendApproval(env, "trialEndingNotice") is not in any
    // approved list until Devin consents to the exact email text.
    ctx.waitUntil(
      (async () => {
        try {
          await runTrialEndingNoticePass(env);
        } catch (err) {
          console.log(`[trial-ending-notice-cron] error: ${String(err)}`);
        }
      })()
    );

  },
};
