/**
 * Task #3 (2026-08-06): self-serve account deletion (migration 0026).
 * Soft-deactivate immediately (Devin's decision) -- status flips to
 * 'deleted' (requireFirmSession() already denies any non-'active' status,
 * so login/API access stops with no other code change), every still-live
 * subscriber row on the roster is stopped too (so the reminder cron's
 * allConfirmedActive() -- which has no idea what a firm's status is --
 * stops emailing them), and a hard delete follows automatically 30 days
 * later via the daily cron sweep.
 */
import { env, SELF } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import * as store from "../src/store";
import { hashPassword } from "../src/password";

const BASE = "https://deadline-radar.com";

function testExecutionContext(): ExecutionContext {
  return {
    waitUntil() {},
    passThroughOnException() {},
    props: {},
  } as unknown as ExecutionContext;
}

async function workerFetch(request: Request, envOverrides: Record<string, unknown> = {}): Promise<Response> {
  const worker = (await import("../src/index")).default;
  return worker.fetch(request, { ...env, ...envOverrides } as never, testExecutionContext());
}

async function createFirmWithSession(name: string, adminEmail: string): Promise<{ firmId: string; cookie: string }> {
  const firm = await store.createFirm(env.DB, { name, adminEmail });
  const { rawSessionToken } = await store.createSession(env.DB, firm.id);
  return { firmId: firm.id, cookie: `dr_firm_session=${rawSessionToken}` };
}

async function postFirmLicense(cookie: string, body: Record<string, string>): Promise<Response> {
  return SELF.fetch(`${BASE}/firm/licenses`, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.70", Cookie: cookie },
    body: JSON.stringify(body),
  });
}

async function deleteAccount(cookie: string | null, body: Record<string, unknown> = {}): Promise<Response> {
  return SELF.fetch(`${BASE}/firm/account/delete`, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.71", Cookie: cookie ?? "" },
    body: JSON.stringify(body),
  });
}

describe("POST /firm/account/delete", () => {
  it("401s with no session", async () => {
    expect((await deleteAccount(null)).status).toBe(401);
  });

  it("deactivates immediately: status flips, session dies, staff stop receiving reminders", async () => {
    const { firmId, cookie } = await createFirmWithSession("Delete Me LLC", `deleteme-${Date.now()}@example.com`);
    const staff = await postFirmLicense(cookie, {
      staff_label: "Soon Deleted Staffer",
      email: `soondeleted-${Date.now()}@example.com`,
      state_slug: "georgia",
      license_type_id: "ga-individual",
    });
    const { id: staffId } = (await staff.json()) as { id: string };

    const resp = await deleteAccount(cookie, { reason: "no_longer_needed", detail: "Firm closed." });
    expect(resp.status).toBe(200);

    const firm = await store.getFirmById(env.DB, firmId);
    expect(firm?.status).toBe(store.FIRM_STATUS_DELETED);
    expect(firm?.deletion_requested_at).toBeTruthy();
    expect(firm?.deletion_survey_reason).toBe("no_longer_needed");
    expect(firm?.deletion_survey_detail).toBe("Firm closed.");

    // the exact reminder-cron query -- confirms the staffer really is
    // excluded from future sends, not just "looks stopped" in the API shape
    const stillGetsReminders = (await store.allConfirmedActive(env.DB)).some((s) => s.id === staffId);
    expect(stillGetsReminders).toBe(false);

    // the session used to delete the account is itself dead now
    const afterDelete = await SELF.fetch(`${BASE}/firm/licenses`, { headers: { Cookie: cookie } });
    expect(afterDelete.status).toBe(401);
  });

  it("a retried delete after the account is already gone gets a clean 403, not a 500 -- the generic inactive-firm gate already handles it", async () => {
    const { firmId, cookie } = await createFirmWithSession("Double Delete LLC", `doubledelete-${Date.now()}@example.com`);
    const first = await deleteAccount(cookie);
    expect(first.status).toBe(200);

    // requireFirmSession() denies ANY non-'active' firm status before this
    // handler's own body ever runs -- a fresh session on an already-deleted
    // firm hits that generic gate, same as any other route would. The
    // handler's own "already status===deleted" branch exists for the
    // narrower concurrent-request race (two deletes landing close enough
    // together that requireFirmSession() passed both before either write
    // committed), not this sequential case.
    const { rawSessionToken } = await store.createSession(env.DB, firmId);
    const second = await deleteAccount(`dr_firm_session=${rawSessionToken}`);
    expect(second.status).toBe(403);
  });

  it("an unrecognised survey reason is silently dropped to null, not a 400", async () => {
    const { firmId, cookie } = await createFirmWithSession("Bad Reason LLC", `badreason-${Date.now()}@example.com`);
    const resp = await deleteAccount(cookie, { reason: "not_a_real_reason_at_all" });
    expect(resp.status).toBe(200);
    const firm = await store.getFirmById(env.DB, firmId);
    expect(firm?.deletion_survey_reason).toBeNull();
  });

  // AuditLab DELETE-1 (HIGH, 2026-08-06): a session cookie alone used to be
  // sufficient to delete the account -- no proof of credential possession
  // required. Mirrors handleFirmPasswordSet's own step-up gate.
  it("400s a firm WITH a password when current_password is missing or wrong", async () => {
    const email = `deletepwwrong-${Date.now()}@example.com`;
    const { id: firmId } = await store.createFirm(env.DB, { name: "Delete Password Firm", adminEmail: email });
    await store.setFirmPassword(env.DB, firmId, await hashPassword("the-real-password"));
    const { rawSessionToken } = await store.createSession(env.DB, firmId);
    const cookie = `dr_firm_session=${rawSessionToken}`;

    const missing = await deleteAccount(cookie);
    expect(missing.status).toBe(400);
    const wrong = await deleteAccount(cookie, { current_password: "definitely-not-it" });
    expect(wrong.status).toBe(400);

    const firm = await store.getFirmById(env.DB, firmId);
    expect(firm?.status).not.toBe(store.FIRM_STATUS_DELETED);
  });

  // AuditLab SEC-34 (HIGH, 2026-10-19): the test above sets the password
  // the way ONLY `setFirmPassword()` (test-only since migration 0045) does
  // -- it mirrors into the primary member row too, so it cannot tell
  // "gate reads firm.password_hash" apart from "gate reads member.
  // password_hash". Production sets a password on the MEMBER only
  // (setFirmMemberPassword()), leaving firm.password_hash NULL -- this is
  // the discriminating case: it fails against the pre-fix gate (which
  // read the firm row, saw NULL, and skipped the check) and passes
  // against the fix (which reads the member row).
  it("400s a firm whose password was set the PRODUCTION way (member row only, firm.password_hash stays NULL)", async () => {
    const email = `deletepwmemberonly-${Date.now()}@example.com`;
    const { id: firmId, memberId } = await store.createFirm(env.DB, { name: "Delete Member-Only Password Firm", adminEmail: email });
    await store.setFirmMemberPassword(env.DB, memberId, await hashPassword("the-real-password"));
    const firmRow = await store.getFirmById(env.DB, firmId);
    expect(firmRow?.password_hash).toBeNull();
    const { rawSessionToken } = await store.createSession(env.DB, firmId, memberId);
    const cookie = `dr_firm_session=${rawSessionToken}`;

    const missing = await deleteAccount(cookie);
    expect(missing.status).toBe(400);
    const wrong = await deleteAccount(cookie, { current_password: "definitely-not-it" });
    expect(wrong.status).toBe(400);

    const firm = await store.getFirmById(env.DB, firmId);
    expect(firm?.status).not.toBe(store.FIRM_STATUS_DELETED);

    const right = await deleteAccount(cookie, { current_password: "the-real-password" });
    expect(right.status).toBe(200);
    const deletedFirm = await store.getFirmById(env.DB, firmId);
    expect(deletedFirm?.status).toBe(store.FIRM_STATUS_DELETED);
  });

  it("deletes successfully for a firm WITH a password when current_password is correct", async () => {
    const email = `deletepwright-${Date.now()}@example.com`;
    const { id: firmId } = await store.createFirm(env.DB, { name: "Delete Password Right Firm", adminEmail: email });
    await store.setFirmPassword(env.DB, firmId, await hashPassword("the-real-password"));
    const { rawSessionToken } = await store.createSession(env.DB, firmId);
    const cookie = `dr_firm_session=${rawSessionToken}`;

    const resp = await deleteAccount(cookie, { current_password: "the-real-password" });
    expect(resp.status).toBe(200);
    const firm = await store.getFirmById(env.DB, firmId);
    expect(firm?.status).toBe(store.FIRM_STATUS_DELETED);
  });

  it("skips the step-up check for a magic-link-only firm with no password set", async () => {
    // Every OTHER test in this file already exercises this path implicitly
    // (createFirmWithSession() never sets a password) -- this one just
    // says so explicitly, so the exemption itself has a named test rather
    // than being an accidental side effect of every other test's setup.
    const { firmId, cookie } = await createFirmWithSession("No Password Delete LLC", `nopassworddelete-${Date.now()}@example.com`);
    const resp = await deleteAccount(cookie);
    expect(resp.status).toBe(200);
    const firm = await store.getFirmById(env.DB, firmId);
    expect(firm?.status).toBe(store.FIRM_STATUS_DELETED);
  });

  it("the survey is entirely optional -- an empty body still deletes cleanly", async () => {
    const { firmId, cookie } = await createFirmWithSession("No Survey LLC", `nosurvey-${Date.now()}@example.com`);
    const resp = await deleteAccount(cookie);
    expect(resp.status).toBe(200);
    const firm = await store.getFirmById(env.DB, firmId);
    expect(firm?.status).toBe(store.FIRM_STATUS_DELETED);
    expect(firm?.deletion_survey_reason).toBeNull();
    expect(firm?.deletion_survey_detail).toBeNull();
  });

  /** Task #32 (2026-08-06): a real deletion touches Stripe 4 times in
   * sequence -- GET subscription (latest_invoice), GET invoice (payments),
   * POST refund, DELETE subscription. Routes each mocked response by
   * method + URL shape rather than call order, since call order is an
   * implementation detail this test shouldn't be coupled to. */
  function mockStripeSequence(opts: {
    periodStartUnix: number;
    periodEndUnix: number;
    amountPaid: number;
    paymentIntentId: string | null;
  }) {
    return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      const method = typeof input === "string" ? (init?.method ?? "GET") : (input as Request).method;
      if (url.includes("/v1/subscriptions/") && url.includes("latest_invoice") && method !== "DELETE") {
        return new Response(
          JSON.stringify({
            items: { data: [{ current_period_start: opts.periodStartUnix, current_period_end: opts.periodEndUnix }] },
            latest_invoice: { id: "in_test123", amount_paid: opts.amountPaid },
          }),
          { status: 200 }
        );
      }
      if (url.includes("/v1/invoices/")) {
        return new Response(
          JSON.stringify({
            payments: {
              data: opts.paymentIntentId
                ? [{ payment: { type: "payment_intent", payment_intent: opts.paymentIntentId } }]
                : [],
            },
          }),
          { status: 200 }
        );
      }
      if (url.includes("/v1/refunds")) {
        return new Response(JSON.stringify({ id: "re_test123" }), { status: 200 });
      }
      if (url.includes("/v1/subscriptions/") && method === "DELETE") {
        return new Response(JSON.stringify({ status: "canceled" }), { status: 200 });
      }
      throw new Error(`Unexpected Stripe call: ${method} ${url}`);
    });
  }

  it("refunds the prorated unused portion and cancels immediately, for a firm mid-period", async () => {
    const { firmId, cookie } = await createFirmWithSession("Paid Delete LLC", `paiddelete-${Date.now()}@example.com`);
    await env.DB.prepare("UPDATE firms SET plan_tier = 'firm_growth', stripe_subscription_id = ?1 WHERE id = ?2")
      .bind("sub_delete_test", firmId)
      .run();
    const nowUnix = Math.floor(Date.now() / 1000);
    // 10 days used out of a 100-day period -> 90% of $349.00 (34900 cents) unused
    const fetchSpy = mockStripeSequence({
      periodStartUnix: nowUnix - 10 * 86400,
      periodEndUnix: nowUnix + 90 * 86400,
      amountPaid: 34900,
      paymentIntentId: "pi_test123",
    });
    try {
      const resp = await workerFetch(
        new Request(`${BASE}/firm/account/delete`, { method: "POST", headers: { Cookie: cookie } }),
        { STRIPE_SECRET_KEY: "sk_test_x" }
      );
      expect(resp.status).toBe(200);

      const refundCall = fetchSpy.mock.calls.find((c) => (typeof c[0] === "string" ? c[0] : (c[0] as Request).url).includes("/v1/refunds"));
      expect(refundCall).toBeTruthy();
      const [, refundInit] = refundCall as [string, RequestInit];
      expect((refundInit.body as string) ?? "").toContain("payment_intent=pi_test123");
      expect((refundInit.body as string) ?? "").toContain("amount=31410"); // 90% of 34900, rounded

      const deleteCall = fetchSpy.mock.calls.find((c) => {
        const url = typeof c[0] === "string" ? c[0] : (c[0] as Request).url;
        const init = c[1] as RequestInit | undefined;
        return url.includes("/v1/subscriptions/") && init?.method === "DELETE";
      });
      expect(deleteCall).toBeTruthy();

      const firm = await store.getFirmById(env.DB, firmId);
      expect(firm?.status).toBe(store.FIRM_STATUS_DELETED);
      expect(firm?.deletion_refund_cents).toBe(31410);
      expect(firm?.deletion_refund_id).toBe("re_test123");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("still cancels, but issues no refund, when the invoice has no linked payment", async () => {
    const { firmId, cookie } = await createFirmWithSession("No Payment Delete LLC", `nopayment-${Date.now()}@example.com`);
    await env.DB.prepare("UPDATE firms SET stripe_subscription_id = ?1 WHERE id = ?2").bind("sub_nopay_test", firmId).run();
    const nowUnix = Math.floor(Date.now() / 1000);
    const fetchSpy = mockStripeSequence({
      periodStartUnix: nowUnix - 5 * 86400,
      periodEndUnix: nowUnix + 25 * 86400,
      amountPaid: 19900,
      paymentIntentId: null,
    });
    try {
      const resp = await workerFetch(
        new Request(`${BASE}/firm/account/delete`, { method: "POST", headers: { Cookie: cookie } }),
        { STRIPE_SECRET_KEY: "sk_test_x" }
      );
      expect(resp.status).toBe(200);
      const refundCall = fetchSpy.mock.calls.find((c) => (typeof c[0] === "string" ? c[0] : (c[0] as Request).url).includes("/v1/refunds"));
      expect(refundCall).toBeUndefined();

      const firm = await store.getFirmById(env.DB, firmId);
      expect(firm?.deletion_refund_cents).toBeNull();
      expect(firm?.status).toBe(store.FIRM_STATUS_DELETED);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("a Stripe outage during deletion still lets the deletion itself succeed", async () => {
    const { firmId, cookie } = await createFirmWithSession("Stripe Down Delete LLC", `stripedown-${Date.now()}@example.com`);
    await env.DB.prepare("UPDATE firms SET stripe_subscription_id = ?1 WHERE id = ?2").bind("sub_down_test", firmId).run();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network down"));
    try {
      const resp = await workerFetch(
        new Request(`${BASE}/firm/account/delete`, { method: "POST", headers: { Cookie: cookie } }),
        { STRIPE_SECRET_KEY: "sk_test_x" }
      );
      expect(resp.status).toBe(200);
      const firm = await store.getFirmById(env.DB, firmId);
      expect(firm?.status).toBe(store.FIRM_STATUS_DELETED);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe("store.hardDeleteExpiredFirms", () => {
  async function deletedFirm(daysAgo: number): Promise<string> {
    const firm = await store.createFirm(env.DB, { name: "Hard Delete Test LLC", adminEmail: `harddelete-${Date.now()}-${Math.random()}@example.com` });
    await env.DB.prepare("UPDATE firms SET status = ?1, deletion_requested_at = ?2 WHERE id = ?3")
      .bind(store.FIRM_STATUS_DELETED, new Date(Date.now() - daysAgo * 86_400_000).toISOString(), firm.id)
      .run();
    return firm.id;
  }

  it("leaves a firm inside its grace period alone", async () => {
    const firmId = await deletedFirm(10);
    const deleted = await store.hardDeleteExpiredFirms(env.DB, env.DOCUMENTS, new Date());
    expect(deleted).not.toContain(firmId);
    expect(await store.getFirmById(env.DB, firmId)).not.toBeNull();
  });

  it("hard-deletes a firm past its 30-day grace period, and every related row with it", async () => {
    const firmId = await deletedFirm(31);
    const { id: staffId } = await store.addPending(env.DB, {
      email: `harddeletestaff-${Date.now()}@example.com`,
      stateSlug: "georgia",
      deadlineFields: {},
      firstName: null,
      deadlineSource: store.DEADLINE_SOURCE_USER,
      userDeadline: "2027-01-01",
      firmId,
      staffLabel: "Doomed Staffer",
      skipConfirmation: true,
    });
    await store.logActivity(env.DB, { firmId, subscriberId: staffId, staffLabel: "Doomed Staffer", email: "x@example.com", eventType: "added" });

    const deleted = await store.hardDeleteExpiredFirms(env.DB, env.DOCUMENTS, new Date());
    expect(deleted).toContain(firmId);

    expect(await store.getFirmById(env.DB, firmId)).toBeNull();
    const staffRow = await env.DB.prepare("SELECT 1 FROM subscribers WHERE id = ?1").bind(staffId).first();
    expect(staffRow).toBeNull();
    const activityRows = await env.DB.prepare("SELECT 1 FROM activity_log WHERE firm_id = ?1").bind(firmId).first();
    expect(activityRows).toBeNull();
  });

  // AuditLab RETAIN-1 (MEDIUM, 2026-08-07): 5 firm-scoped tables added
  // after this function was last touched (documents,
  // feature_questionnaire_responses, reminder_log, firm_nps_responses,
  // firm_testimonials) were never added to the deletion loop, and no R2
  // object was ever deleted -- a deleted firm's uploaded license/CPE
  // certificates persisted in R2 forever, contradicting the "permanently
  // erased" promise. This proves all five tables AND the R2 object are
  // actually gone, not just that the function runs without error.
  it("hard-deletes all 5 previously-missing tables and the R2 object behind a document row", async () => {
    const firmId = await deletedFirm(31);
    const { id: staffId } = await store.addPending(env.DB, {
      email: `retain1-staff-${Date.now()}@example.com`,
      stateSlug: "georgia",
      deadlineFields: {},
      firstName: null,
      deadlineSource: store.DEADLINE_SOURCE_USER,
      userDeadline: "2027-01-01",
      firmId,
      staffLabel: "Retain1 Staffer",
      skipConfirmation: true,
    });

    const r2Key = `retain1-test/${firmId}/${Date.now()}.pdf`;
    await env.DOCUMENTS.put(r2Key, new Uint8Array([1, 2, 3]));
    await store.createDocument(env.DB, {
      firmId,
      subscriberId: staffId,
      kind: "license",
      r2Key,
      filename: "license.pdf",
      contentType: "application/pdf",
      sizeBytes: 3,
    });
    await store.submitFeatureQuestionnaire(env.DB, firmId, ["API access"], "please");
    await store.logReminderSent(env.DB, firmId, staffId, 30);
    await store.recordNpsResponse(env.DB, firmId, 9);
    await store.recordTestimonial(env.DB, firmId, "Great product", true);

    // Sanity: everything actually landed before deletion runs, so a false
    // PASS below can't be explained by the rows never existing.
    expect(await env.DOCUMENTS.get(r2Key)).not.toBeNull();
    for (const [table] of [
      ["documents"],
      ["feature_questionnaire_responses"],
      ["reminder_log"],
      ["firm_nps_responses"],
      ["firm_testimonials"],
    ] as const) {
      const row = await env.DB.prepare(`SELECT 1 FROM ${table} WHERE firm_id = ?1`).bind(firmId).first();
      expect(row, `expected a ${table} row to exist before deletion`).not.toBeNull();
    }

    await store.hardDeleteExpiredFirms(env.DB, env.DOCUMENTS, new Date());

    expect(await env.DOCUMENTS.get(r2Key)).toBeNull();
    for (const [table] of [
      ["documents"],
      ["feature_questionnaire_responses"],
      ["reminder_log"],
      ["firm_nps_responses"],
      ["firm_testimonials"],
    ] as const) {
      const row = await env.DB.prepare(`SELECT 1 FROM ${table} WHERE firm_id = ?1`).bind(firmId).first();
      expect(row, `expected ${table} to be empty after deletion`).toBeNull();
    }
  });

  // RETAIN-3 (opus adversarial review, 2026-08-31, HIGH): checklist_items
  // and compliance_attestations (migrations 0072/0073) shipped without
  // being added to FIRM_SCOPED_TABLES -- same class of omission as
  // RETAIN-1 above, except this one didn't just leak PII forever, it broke
  // hard-deletion OUTRIGHT: checklist_items has a real `subscriber_id
  // REFERENCES subscribers(id)` FK, so hardDeleteExpiredFirms() threw
  // SQLITE_CONSTRAINT_FOREIGNKEY on the subscribers DELETE and left the
  // firm half-deleted (every other FIRM_SCOPED_TABLES row + R2 objects
  // gone, but the firms/subscribers rows still there) -- and because the
  // whole sweep runs one `for (const firmId of ids)` loop with no
  // per-firm try/catch, that thrown error would have silently stopped
  // every OTHER firm queued behind this one in the same daily cron pass.
  it("RETAIN-3: hard-deletes checklist_items and compliance_attestations, and does not throw on the subscriber_id FK", async () => {
    const firmId = await deletedFirm(31);
    const { id: staffId } = await store.addPending(env.DB, {
      email: `retain3-staff-${Date.now()}@example.com`,
      stateSlug: "georgia",
      deadlineFields: {},
      firstName: null,
      deadlineSource: store.DEADLINE_SOURCE_USER,
      userDeadline: "2027-01-01",
      firmId,
      staffLabel: "Retain3 Staffer",
      skipConfirmation: true,
    });

    const item = await store.createChecklistItem(env.DB, { firmId, subscriberId: staffId, label: "CPE certificate", sortOrder: 0 });
    expect(item).not.toBeNull();
    const licenseRow = await store.getFirmLicense(env.DB, firmId, staffId);
    await store.createComplianceAttestation(env.DB, {
      firmId,
      subscriber: licenseRow!,
      attestedByMemberId: "retain3-member",
      attestedByName: "Retain3 Signer",
      attestedByEmail: "retain3-signer@example.com",
      signatureText: "Retain3 Signer",
    });

    expect(await env.DB.prepare("SELECT 1 FROM checklist_items WHERE firm_id = ?1").bind(firmId).first()).not.toBeNull();
    expect(await env.DB.prepare("SELECT 1 FROM compliance_attestations WHERE firm_id = ?1").bind(firmId).first()).not.toBeNull();

    // The real regression: this used to THROW (FK violation on
    // checklist_items.subscriber_id when the subscribers DELETE ran) and
    // leave the firm half-deleted. A clean, non-throwing return that
    // includes this firm id is the actual proof, not just the two
    // row-count checks below.
    const deleted = await store.hardDeleteExpiredFirms(env.DB, env.DOCUMENTS, new Date());
    expect(deleted).toContain(firmId);
    expect(await store.getFirmById(env.DB, firmId)).toBeNull();

    expect(await env.DB.prepare("SELECT 1 FROM checklist_items WHERE firm_id = ?1").bind(firmId).first()).toBeNull();
    expect(await env.DB.prepare("SELECT 1 FROM compliance_attestations WHERE firm_id = ?1").bind(firmId).first()).toBeNull();
  });

  // RETAIN-2 (AuditLab, 2026-08-21, orchestrator-approved, HIGH): 4 tables
  // that dedup a per-subscriber notification threshold (Slack/Teams/SMS/
  // admin-digest) reference subscribers(id) with no firm_id of their own,
  // no ON DELETE CASCADE, and were never purged -- so the subscribers
  // DELETE below ran with live child rows still pointing at those parents.
  // Also proves firm_member_backup_codes still works after being refactored
  // from a single inline DELETE into the same named-registry pattern
  // (FIRM_MEMBER_SCOPED_NO_FIRM_ID_TABLES) as the 4 new tables.
  it("RETAIN-2: hard-deletes the 4 subscriber-scoped no-firm_id notification-dedup tables, and firm_member_backup_codes still works", async () => {
    const firmId = await deletedFirm(31);
    const { id: staffId } = await store.addPending(env.DB, {
      email: `retain2-staff-${Date.now()}@example.com`,
      stateSlug: "georgia",
      deadlineFields: {},
      firstName: null,
      deadlineSource: store.DEADLINE_SOURCE_USER,
      userDeadline: "2027-01-01",
      firmId,
      staffLabel: "Retain2 Staffer",
      skipConfirmation: true,
    });
    await store.claimSlackThresholdNotification(env.DB, staffId, 30);
    await store.claimTeamsThresholdNotification(env.DB, staffId, 30);
    await store.claimSmsThresholdNotification(env.DB, staffId, 30);
    await store.claimAdminDigestThresholdNotification(env.DB, staffId, 30);
    // SEC-96 (migration 0093): the email reminder claim lease.
    expect(await store.claimReminderThreshold(env.DB, staffId, "[]", 30)).toBe(true);

    // A live firm_members row (not the doomed one) to seed backup codes on,
    // proving the refactored FIRM_MEMBER_SCOPED_NO_FIRM_ID_TABLES loop
    // still reaches it via the same member_id -> firm_members(firm_id)
    // subquery the old inline DELETE used.
    const memberRow = await env.DB.prepare("SELECT id FROM firm_members WHERE firm_id = ?1 LIMIT 1")
      .bind(firmId)
      .first<{ id: string }>();
    await store.createFirmMemberBackupCodes(env.DB, memberRow!.id, ["hash1", "hash2"]);

    // Sanity: everything actually landed before deletion runs.
    for (const table of [
      "firm_slack_notified_thresholds",
      "firm_teams_notified_thresholds",
      "sms_notified_thresholds",
      "firm_admin_digest_notified_thresholds",
      "reminder_claims",
    ] as const) {
      const row = await env.DB.prepare(`SELECT 1 FROM ${table} WHERE subscriber_id = ?1`).bind(staffId).first();
      expect(row, `expected a ${table} row to exist before deletion`).not.toBeNull();
    }
    const backupCodesBefore = await env.DB.prepare("SELECT 1 FROM firm_member_backup_codes WHERE member_id = ?1")
      .bind(memberRow!.id)
      .first();
    expect(backupCodesBefore).not.toBeNull();

    await store.hardDeleteExpiredFirms(env.DB, env.DOCUMENTS, new Date());

    for (const table of [
      "firm_slack_notified_thresholds",
      "firm_teams_notified_thresholds",
      "sms_notified_thresholds",
      "firm_admin_digest_notified_thresholds",
      "reminder_claims",
    ] as const) {
      const row = await env.DB.prepare(`SELECT 1 FROM ${table} WHERE subscriber_id = ?1`).bind(staffId).first();
      expect(row, `expected ${table} to be empty after deletion`).toBeNull();
    }
    const backupCodesAfter = await env.DB.prepare("SELECT 1 FROM firm_member_backup_codes WHERE member_id = ?1")
      .bind(memberRow!.id)
      .first();
    expect(backupCodesAfter).toBeNull();
  });

  // RETAIN-11 (AuditLab, MED, 2026-12-07): phone verifications (plaintext
  // phone_number + consent_ip) and magic-link tokens are keyed by email, not
  // firm_id/subscriber_id, so the purge never reached them. Proves they are
  // erased for the purged firm's staff (incl. a mixed-case stored email), and
  // that the SAME person still on another live firm's roster keeps theirs.
  it("RETAIN-11: erases email-keyed phone verifications and login tokens, but not for an email still on another firm's roster", async () => {
    const firmId = await deletedFirm(31);
    const stamp = `${Date.now()}-${Math.random()}`;
    const goneEmail = `Retain11-Gone-${stamp}@Example.com`;
    const sharedEmail = `retain11-shared-${stamp}@example.com`;
    for (const email of [goneEmail, sharedEmail]) {
      await store.addPending(env.DB, {
        email, stateSlug: "georgia", deadlineFields: {}, firstName: null,
        deadlineSource: store.DEADLINE_SOURCE_USER, userDeadline: "2027-01-01",
        firmId, staffLabel: "Retain11 Staffer", skipConfirmation: true,
      });
    }
    const liveFirm = await store.createFirm(env.DB, { name: "Retain11 Live LLC", adminEmail: `retain11-live-${stamp}@example.com` });
    await store.addPending(env.DB, {
      email: sharedEmail, stateSlug: "georgia", deadlineFields: {}, firstName: null,
      deadlineSource: store.DEADLINE_SOURCE_USER, userDeadline: "2027-01-01",
      firmId: liveFirm.id, staffLabel: "Retain11 Shared", skipConfirmation: true,
    });
    for (const email of [goneEmail, sharedEmail]) {
      await store.createPhoneVerification(env.DB, store.normalizeEmail(email), "+15555550100", "codehash", "v1", "203.0.113.7");
      await store.createSubscriberLoginToken(env.DB, email);
      await store.createSubscriberSession(env.DB, store.normalizeEmail(email));
    }
    const goneSub = await env.DB.prepare("SELECT id FROM subscribers WHERE firm_id = ?1 AND email = ?2").bind(firmId, goneEmail).first<{ id: string }>();
    await store.logSilentDrop(env.DB, goneSub!.id, goneEmail, "georgia", "no_computable_deadline");
    const count = async (table: string, col: string, email: string) =>
      (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${col} = ?1`).bind(store.normalizeEmail(email)).first<{ n: number }>())!.n;
    for (const [table, col] of store.EMAIL_KEYED_SUBSCRIBER_TABLES) {
      expect(await count(table, col, goneEmail), `${table} seeded`).toBeGreaterThan(0);
    }

    expect(await store.hardDeleteExpiredFirms(env.DB, env.DOCUMENTS, new Date())).toContain(firmId);

    for (const [table, col] of store.EMAIL_KEYED_SUBSCRIBER_TABLES) {
      expect(await count(table, col, goneEmail), `${table} erased for the purged roster`).toBe(0);
      expect(await count(table, col, sharedEmail), `${table} kept for an email still on a live roster`).toBeGreaterThan(0);
    }
    expect(await env.DB.prepare("SELECT 1 FROM silent_drop_log WHERE subscriber_id = ?1").bind(goneSub!.id).first(), "silent_drop_log erased").toBeNull();
  });

  // RETAIN-4 (AuditLab, HIGH, 2026-10-02): stripe_webhook_events.firm_id is
  // an enforced FK into firms(id) with no ON DELETE action, and the table
  // is deliberately retained (never deleted) as a raw Stripe idempotency/
  // audit ledger -- but nothing released that FK, so the final `DELETE
  // FROM firms` below threw SQLITE_CONSTRAINT_FOREIGNKEY for any firm that
  // ever had a Stripe event (every paying firm), leaving it half-deleted.
  // Because the sweep was one `for` loop with no per-firm try/catch, that
  // throw also propagated out of the whole function before it could
  // return -- silently stopping every OTHER firm queued behind it in the
  // same pass too (queuedFirmId below, proving the loop isolation fix as
  // a side effect of proving the FK fix, not a separate mocked scenario).
  it("RETAIN-4: a firm with a stripe_webhook_events row deletes cleanly (FK released, row retained), and doesn't block a firm queued behind it", async () => {
    const stripeFirmId = await deletedFirm(31);
    const queuedFirmId = await deletedFirm(31);

    const eventId = `evt_retain4_${Date.now()}`;
    const recorded = await store.recordWebhookEventIfNew(env.DB, eventId, "invoice.paid", stripeFirmId);
    expect(recorded).toBe(true);
    expect(
      await env.DB.prepare("SELECT firm_id FROM stripe_webhook_events WHERE id = ?1").bind(eventId).first<{ firm_id: string | null }>()
    ).toMatchObject({ firm_id: stripeFirmId });

    // The real regression: on the old code, this call threw and never
    // returned at all. Both ids present (not just the first) is the proof
    // the per-firm isolation works too, not just the FK release.
    const deleted = await store.hardDeleteExpiredFirms(env.DB, env.DOCUMENTS, new Date());
    expect(deleted).toContain(stripeFirmId);
    expect(deleted).toContain(queuedFirmId);
    expect(await store.getFirmById(env.DB, stripeFirmId)).toBeNull();
    expect(await store.getFirmById(env.DB, queuedFirmId)).toBeNull();

    // The ledger row survives -- retained, not erased -- but its FK is
    // released: firm_id is NULL, not still pointing at a deleted firm.
    const eventRow = await env.DB.prepare("SELECT firm_id FROM stripe_webhook_events WHERE id = ?1")
      .bind(eventId)
      .first<{ firm_id: string | null }>();
    expect(eventRow).not.toBeNull();
    expect(eventRow!.firm_id).toBeNull();

    // A late redelivery of the SAME event id is still rejected as not-new
    // -- nulling firm_id must not weaken the idempotency guard the ledger
    // exists for (recordWebhookEventIfNew keys on `id`, the PRIMARY KEY).
    const redelivered = await store.recordWebhookEventIfNew(env.DB, eventId, "invoice.paid", null);
    expect(redelivered).toBe(false);
  });

  // RETAIN-5 (AuditLab, MEDIUM, 2026-10-02): same shape as RETAIN-4 above,
  // a different retained row. firms.referred_by_firm_id (migration 0058)
  // is an enforced FK into firms(id) with no ON DELETE action -- so a
  // referrer firm could never be hard-deleted once it had referred
  // anyone, because the REFERRED firm's row (correctly retained -- it's
  // a real, separate customer, not deleted by this pass at all) still
  // points at the referrer's id. The referred firm itself must survive
  // untouched; only the dangling pointer is released.
  it("RETAIN-5: a referrer firm deletes cleanly, and the referred (surviving) firm's pointer is released, not the referred firm", async () => {
    const referrerId = await deletedFirm(31);
    const { id: referredId } = await store.createFirm(env.DB, {
      name: "Referred LLC",
      adminEmail: `retain5-referred-${Date.now()}@example.com`,
      referredByFirmId: referrerId,
    });

    expect(
      await env.DB.prepare("SELECT referred_by_firm_id FROM firms WHERE id = ?1").bind(referredId).first<{ referred_by_firm_id: string | null }>()
    ).toMatchObject({ referred_by_firm_id: referrerId });

    const deleted = await store.hardDeleteExpiredFirms(env.DB, env.DOCUMENTS, new Date());
    expect(deleted).toContain(referrerId);
    expect(await store.getFirmById(env.DB, referrerId)).toBeNull();

    // The referred firm was never past its own grace period -- it must
    // still exist, untouched except for the released pointer.
    const referredAfter = await env.DB.prepare("SELECT status, referred_by_firm_id FROM firms WHERE id = ?1")
      .bind(referredId)
      .first<{ status: string; referred_by_firm_id: string | null }>();
    expect(referredAfter).not.toBeNull();
    expect(referredAfter!.status).not.toBe(store.FIRM_STATUS_DELETED);
    expect(referredAfter!.referred_by_firm_id).toBeNull();
  });

  // RETAIN-6 (SecurityLab, LOW, 2026-10-02): RETAIN-4's per-firm try/catch
  // made a stuck firm's failure permanently quiet -- retried and failed
  // every daily pass, with only the one-line-per-firm log to notice it.
  // Forces a REAL failure (not asserted-away) via a Proxy around a single
  // targeted D1 statement -- the firm's own primary_member_id UPDATE --
  // so the rest of the function runs its genuine code path, including the
  // catch block and the two new summary lines.
  it("RETAIN-6: a stuck firm past the stale-alert threshold produces both a failure-count summary and a stale alert, without blocking a clean firm in the same pass", async () => {
    const stuckFirmId = await deletedFirm(40); // past both the 30-day grace AND the 35-day stale-alert threshold
    const okFirmId = await deletedFirm(31);

    const realPrepare = env.DB.prepare.bind(env.DB);
    const prepareSpy = vi.spyOn(env.DB, "prepare").mockImplementation((sql: string) => {
      const stmt = realPrepare(sql);
      if (!sql.includes("UPDATE firms SET primary_member_id")) return stmt;
      return new Proxy(stmt, {
        get(target, prop, receiver) {
          if (prop !== "bind") return Reflect.get(target, prop, receiver);
          return (...bindArgs: unknown[]) => {
            const bound = Reflect.apply(target.bind, target, bindArgs);
            if (bindArgs[0] !== stuckFirmId) return bound;
            return new Proxy(bound, {
              get(boundTarget, boundProp, boundReceiver) {
                if (boundProp === "run") return () => Promise.reject(new Error("RETAIN-6 test: forced failure"));
                return Reflect.get(boundTarget, boundProp, boundReceiver);
              },
            });
          };
        },
      });
    });

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const deleted = await store.hardDeleteExpiredFirms(env.DB, env.DOCUMENTS, new Date());
    prepareSpy.mockRestore();

    expect(deleted).toContain(okFirmId);
    expect(deleted).not.toContain(stuckFirmId);
    expect(await store.getFirmById(env.DB, stuckFirmId)).not.toBeNull(); // still there, retried next pass

    const lines = logSpy.mock.calls.map((args) => String(args[0]));
    logSpy.mockRestore();

    expect(lines.some((l) => l.startsWith("[hard-delete-firm-failed]") && l.includes(stuckFirmId))).toBe(true);
    expect(lines.some((l) => l.startsWith("[hard-delete-sweep] 1 succeeded, 1 failed") && l.includes(stuckFirmId))).toBe(true);
    expect(lines.some((l) => l.startsWith("[hard-delete-stale-alert]") && l.includes(stuckFirmId))).toBe(true);
  });

  // RETAIN-9 (SecurityLab, LOW, 2026-10-02): the test above only asserts
  // the stale alert FIRES at 40 days -- nothing pinned the 35-day
  // threshold itself, so staleAlertDays could be mutated to 1 (or 30) and
  // the suite would stay green. This is the negative control: a firm that
  // fails the SAME way, but is only 31 days past deletion_requested_at --
  // past the 30-day grace (so it's selected and attempted) but short of
  // the 35-day stale-alert threshold. The sweep-summary line must still
  // fire (it has genuinely failed this pass); the stale-alert line must
  // NOT, or the threshold means nothing.
  it("RETAIN-9: a firm that fails but hasn't reached the 35-day stale threshold gets a sweep-summary line but NOT a stale alert", async () => {
    const recentlyStuckFirmId = await deletedFirm(31); // past the 30-day grace, well short of 35

    const realPrepare = env.DB.prepare.bind(env.DB);
    const prepareSpy = vi.spyOn(env.DB, "prepare").mockImplementation((sql: string) => {
      const stmt = realPrepare(sql);
      if (!sql.includes("UPDATE firms SET primary_member_id")) return stmt;
      return new Proxy(stmt, {
        get(target, prop, receiver) {
          if (prop !== "bind") return Reflect.get(target, prop, receiver);
          return (...bindArgs: unknown[]) => {
            const bound = Reflect.apply(target.bind, target, bindArgs);
            if (bindArgs[0] !== recentlyStuckFirmId) return bound;
            return new Proxy(bound, {
              get(boundTarget, boundProp, boundReceiver) {
                if (boundProp === "run") return () => Promise.reject(new Error("RETAIN-9 test: forced failure"));
                return Reflect.get(boundTarget, boundProp, boundReceiver);
              },
            });
          };
        },
      });
    });

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const deleted = await store.hardDeleteExpiredFirms(env.DB, env.DOCUMENTS, new Date());
    prepareSpy.mockRestore();

    expect(deleted).not.toContain(recentlyStuckFirmId);

    const lines = logSpy.mock.calls.map((args) => String(args[0]));
    logSpy.mockRestore();

    expect(lines.some((l) => l.startsWith("[hard-delete-sweep]") && l.includes(recentlyStuckFirmId))).toBe(true);
    expect(lines.some((l) => l.startsWith("[hard-delete-stale-alert]"))).toBe(false);
  });

  it("never touches a firm that hasn't been deleted at all", async () => {
    const { id: firmId } = await store.createFirm(env.DB, { name: "Untouched LLC", adminEmail: `untouched-${Date.now()}@example.com` });
    const deleted = await store.hardDeleteExpiredFirms(env.DB, env.DOCUMENTS, new Date());
    expect(deleted).not.toContain(firmId);
    expect(await store.getFirmById(env.DB, firmId)).not.toBeNull();
  });
});
