/**
 * Orchestrator walkthrough finding (2026-08-24): `/for-firms/` shows a
 * "not a mockup" screenshot of a populated 5-staff demo roster, but the
 * shared demo firm is deliberately left mutable for visitor exploration
 * (roster add/remove is the one class of mutation `demo_locked` never
 * gates), so it can drift to empty and contradict the marketing page.
 * `store.reseedDemoFirmRosterIfBelowFloor()` is the standing baseline fix,
 * called every day from `scheduled()` -- these tests exercise the
 * store-layer function directly, same level as the other `demo-*.spec.ts`
 * files' own `store.` calls.
 */
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import * as store from "../src/store";

// Same cross-test-pollution reasoning as demo-login.spec.ts's own
// beforeEach: getDemoFirm() is a bare `WHERE demo_locked = 1` with no other
// filter, and storage persists across tests within this file. ALSO deletes
// every subscriber row: findActiveOrPending() (used by the reseed function
// to avoid duplicating an already-present staffer) is scoped by
// (cooldown_key, state_slug), NOT by firm_id -- fine in production (there
// is only ever one demo_locked=1 firm), but this file's fixed baseline
// emails would otherwise collide across different tests' different firm
// ids and make a later test's reseed silently skip members an EARLIER
// test already claimed for its own, unrelated firm.
beforeEach(async () => {
  await env.DB.prepare(`UPDATE firms SET demo_locked = 0 WHERE demo_locked = 1`).run();
  // cpe_entries.subscriber_id REFERENCES subscribers(id) -- must clear
  // first, or deleting subscribers below FK-violates on any test (like
  // resetDemoFirmToCleanState's) that logged a CPE entry in a prior test.
  await env.DB.prepare(`DELETE FROM cpe_entries`).run();
  await env.DB.prepare(`DELETE FROM subscribers`).run();
  await env.DB.prepare(`DELETE FROM activity_log`).run();
});

async function makeDemoFirm(label: string): Promise<string> {
  const { id } = await store.createFirm(env.DB, {
    name: "Demo Roster Reseed Test LLC",
    adminEmail: `${label}-${Date.now()}-${Math.floor(performance.now())}@examplefirm.com`,
  });
  await env.DB.prepare(`UPDATE firms SET demo_locked = 1 WHERE id = ?1`).bind(id).run();
  return id;
}

describe("reseedDemoFirmRosterIfBelowFloor", () => {
  it("no-ops when there is no demo firm at all", async () => {
    const result = await store.reseedDemoFirmRosterIfBelowFloor(env.DB);
    expect(result).toEqual({ seeded: false, count: 0 });
  });

  it("seeds a baseline roster when the demo firm's roster is empty", async () => {
    const firmId = await makeDemoFirm("empty");
    expect(await store.countFirmLicenses(env.DB, firmId)).toBe(0);

    const result = await store.reseedDemoFirmRosterIfBelowFloor(env.DB);

    expect(result.seeded).toBe(true);
    expect(result.count).toBeGreaterThanOrEqual(5);
    const rows = await store.listFirmLicenses(env.DB, firmId);
    expect(rows.length).toBeGreaterThanOrEqual(5);
    // Reinstates the two names the orchestrator's walkthrough found already
    // referenced (as orphaned rows) in this account's own activity_log --
    // see the store function's own docstring for why these two specifically.
    const emails = rows.map((r) => r.email);
    expect(emails).toContain("jordan.mitchell@demo.deadline-radar.com");
    expect(emails).toContain("morgan.patel@demo.deadline-radar.com");
    // Every seeded row must actually be able to compute a real deadline --
    // an unresolvable license_type_id would silently render as "not
    // computed" on the dashboard, the same kind of quiet defect this fix
    // exists to close.
    for (const row of rows) {
      const fields = JSON.parse(row.deadline_fields) as Record<string, string>;
      expect(fields.license_type_id).toBeTruthy();
    }
  });

  // AuditLab outside-review DEMO-13/DEMO-14 (2026-10-01): a fresh seed must
  // give every row a real display name (drRenderRow() shows an em dash
  // otherwise), and never pick a firm/entity-level license type for a
  // person-identity row (a "firm permit" showing CPE progress against a
  // named individual).
  it("every freshly seeded row has a staff_label and never an individual-attached firm license type", async () => {
    await makeDemoFirm("named");
    await store.reseedDemoFirmRosterIfBelowFloor(env.DB);
    const firm = (await env.DB.prepare(`SELECT id FROM firms WHERE demo_locked = 1`).first<{ id: string }>())!;
    const rows = await store.listFirmLicenses(env.DB, firm.id);
    expect(rows.length).toBeGreaterThanOrEqual(5);
    for (const row of rows) {
      expect(row.staff_label).toBeTruthy();
      const fields = JSON.parse(row.deadline_fields) as Record<string, string>;
      expect(fields.license_type_id).not.toMatch(/-firm$/);
    }
  });

  it("does NOT reseed (and does not duplicate) when the roster is already at or above the floor", async () => {
    const firmId = await makeDemoFirm("populated");
    await store.addPending(env.DB, {
      email: "existing.one@demo.deadline-radar.com",
      stateSlug: "illinois",
      deadlineFields: { license_type_id: "il-individual" },
      firstName: "Existing",
      firmId,
      skipConfirmation: true,
    });
    await store.addPending(env.DB, {
      email: "existing.two@demo.deadline-radar.com",
      stateSlug: "georgia",
      deadlineFields: { license_type_id: "ga-individual" },
      firstName: "Existing",
      firmId,
      skipConfirmation: true,
    });
    expect(await store.countFirmLicenses(env.DB, firmId)).toBe(2);

    const result = await store.reseedDemoFirmRosterIfBelowFloor(env.DB);

    expect(result).toEqual({ seeded: false, count: 2 });
    expect(await store.countFirmLicenses(env.DB, firmId)).toBe(2);
  });

  it("only backfills the missing baseline members when SOME staff remain, never duplicates the ones already present", async () => {
    const firmId = await makeDemoFirm("partial");
    // Simulates a visitor removing all but one baseline staffer -- below
    // the floor, so a reseed pass fires, but must not create a second row
    // for the one that's already there.
    await store.addPending(env.DB, {
      email: "jordan.mitchell@demo.deadline-radar.com",
      stateSlug: "illinois",
      deadlineFields: { license_type_id: "il-individual" },
      firstName: "Jordan",
      firmId,
      skipConfirmation: true,
    });
    expect(await store.countFirmLicenses(env.DB, firmId)).toBe(1);

    const result = await store.reseedDemoFirmRosterIfBelowFloor(env.DB);

    expect(result.seeded).toBe(true);
    const rows = await store.listFirmLicenses(env.DB, firmId);
    const jordanRows = rows.filter((r) => r.email === "jordan.mitchell@demo.deadline-radar.com");
    expect(jordanRows.length).toBe(1);
    expect(rows.length).toBeGreaterThanOrEqual(5);
  });

  it("logs an activity_log entry for each newly-seeded staffer, same as a real admin add", async () => {
    const firmId = await makeDemoFirm("activity");
    await store.reseedDemoFirmRosterIfBelowFloor(env.DB);
    const activity = await store.listRecentActivity(env.DB, firmId, 20);
    const addedEmails = activity.filter((a) => a.event_type === "added").map((a) => a.email);
    expect(addedEmails).toContain("jordan.mitchell@demo.deadline-radar.com");
    expect(addedEmails).toContain("morgan.patel@demo.deadline-radar.com");
  });

  it("never leaves a reserved identity with two rows even if its derived target state rotates between calls", async () => {
    // Regression for the identity-vs-(email,state) dedup key change: a lone
    // leftover row for a reserved email, sitting on WHATEVER state it was
    // originally seeded under, must be recognized as "already present" and
    // skipped, not duplicated -- reconcile (tested below), not reseed, is
    // what's supposed to move it to a new state.
    const firmId = await makeDemoFirm("rotation");
    await store.addPending(env.DB, {
      email: "jordan.mitchell@demo.deadline-radar.com",
      stateSlug: "zz-test-legacy-state", // deliberately NOT whatever derivation would pick today
      deadlineFields: { license_type_id: "zz-test-legacy-license" },
      firstName: "Jordan",
      firmId,
      skipConfirmation: true,
    });
    await store.reseedDemoFirmRosterIfBelowFloor(env.DB);
    const rows = await store.listFirmLicenses(env.DB, firmId);
    const jordanRows = rows.filter((r) => r.email === "jordan.mitchell@demo.deadline-radar.com");
    expect(jordanRows.length).toBe(1);
    expect(jordanRows[0]?.state_slug).toBe("zz-test-legacy-state"); // reseed doesn't move it, only reconcile does
  });
});

describe("reconcileDemoFirmRosterDeadlines", () => {
  it("no-ops when there is no demo firm at all", async () => {
    const result = await store.reconcileDemoFirmRosterDeadlines(env.DB);
    expect(result).toEqual({ updated: 0 });
  });

  it("updates a reserved staffer's stale state/license to the current derived pick, preserving other fields untouched", async () => {
    const firmId = await makeDemoFirm("reconcile-stale");
    const original = await store.addPending(env.DB, {
      email: "jordan.mitchell@demo.deadline-radar.com",
      stateSlug: "zz-test-legacy-state",
      deadlineFields: { license_type_id: "zz-test-legacy-license" },
      firstName: "Jordan",
      firmId,
      staffLabel: "Visitor-added label -- must survive reconcile",
      skipConfirmation: true,
    });

    const result = await store.reconcileDemoFirmRosterDeadlines(env.DB);
    expect(result.updated).toBeGreaterThan(0);

    const rows = await store.listFirmLicenses(env.DB, firmId);
    const jordan = rows.find((r) => r.email === "jordan.mitchell@demo.deadline-radar.com");
    expect(jordan).toBeTruthy();
    expect(jordan?.state_slug).not.toBe("zz-test-legacy-state"); // moved to today's derived pick
    const fields = JSON.parse(jordan?.deadline_fields ?? "{}") as Record<string, string>;
    expect(fields.license_type_id).toBeTruthy();
    // Every derived deadline must actually be computable, not just present.
    expect(fields.license_type_id).not.toBe("zz-test-legacy-license");
    // The one thing this function must NOT clobber, unlike updateFirmLicense().
    expect(jordan?.staff_label).toBe("Visitor-added label -- must survive reconcile");
    expect(jordan?.id).toBe(original.id); // same row, updated in place -- not a delete+recreate
  });

  it("is a no-op (updated: 0) when the roster already matches today's derived picks", async () => {
    const firmId = await makeDemoFirm("reconcile-noop");
    await store.reseedDemoFirmRosterIfBelowFloor(env.DB); // seeds with today's derived picks already
    const result = await store.reconcileDemoFirmRosterDeadlines(env.DB);
    expect(result).toEqual({ updated: 0 });
  });

  it("skips a reserved identity that isn't currently on the roster at all -- that's reseed's job, not this one's", async () => {
    const firmId = await makeDemoFirm("reconcile-partial");
    await store.addPending(env.DB, {
      email: "jordan.mitchell@demo.deadline-radar.com",
      stateSlug: "zz-test-legacy-state",
      deadlineFields: { license_type_id: "zz-test-legacy-license" },
      firstName: "Jordan",
      firmId,
      skipConfirmation: true,
    });
    // No row at all for morgan.patel etc. -- reconcile must not crash or
    // fabricate rows for identities it can't find.
    const result = await store.reconcileDemoFirmRosterDeadlines(env.DB);
    expect(result.updated).toBe(1); // only jordan's stale row is there to fix
    const rows = await store.listFirmLicenses(env.DB, firmId);
    expect(rows.length).toBe(1);
  });
});

// AuditLab outside-review DEMO-1/DEMO-16 (2026-10-01): the shared demo is
// publicly editable with no reset, so a real visitor can (and did) type a
// real wrong state into a CPE course name -- not reproducible as a code bug,
// only as accumulated live data, so these tests exercise the CLEANUP
// mechanism rather than the original wrong-state scenario itself.
describe("resetDemoFirmToCleanState", () => {
  it("removes extra staff, wipes every CPE entry, and leaves the 5 reserved identities clean", async () => {
    const firmId = await makeDemoFirm("reset");
    await store.reseedDemoFirmRosterIfBelowFloor(env.DB);
    const seeded = await store.listFirmLicenses(env.DB, firmId);
    const jordan = seeded.find((r) => r.email === "jordan.mitchell@demo.deadline-radar.com")!;

    // Simulate what a visitor actually did: add a junk extra staffer, and
    // log a CPE entry naming a state that has nothing to do with jordan's.
    await store.addPending(env.DB, {
      email: "visitor.added@demo.deadline-radar.com",
      stateSlug: "ohio",
      deadlineFields: { license_type_id: "oh-individual" },
      firstName: "Visitor",
      firmId,
      skipConfirmation: true,
    });
    await store.addCpeEntry(env.DB, {
      firmId,
      subscriberId: jordan.id,
      entryDate: "2026-01-01",
      hours: 4,
      category: "ethics",
      description: "Missouri ethics course",
      enteredByFirmSessionId: null,
      enteredByActorType: "admin",
      certificateDocumentId: null,
    });
    await env.DB.prepare(`UPDATE subscribers SET internal_notes = ?1 WHERE id = ?2`)
      .bind("visitor junk note", jordan.id)
      .run();
    expect(await store.countFirmLicenses(env.DB, firmId)).toBe(6);

    const result = await store.resetDemoFirmToCleanState(env.DB);

    expect(result.removedSubscribers).toBe(1);
    expect(result.wipedCpeEntries).toBeGreaterThanOrEqual(1);
    const rows = await store.listFirmLicenses(env.DB, firmId);
    expect(rows.length).toBe(5);
    expect(rows.map((r) => r.email)).not.toContain("visitor.added@demo.deadline-radar.com");
    const jordanAfter = rows.find((r) => r.email === "jordan.mitchell@demo.deadline-radar.com")!;
    expect(jordanAfter.internal_notes).toBeNull();
    const cpe = await store.listCpeEntriesForFirm(env.DB, firmId);
    const wrongStateEntry = cpe.find((e) => e.description === "Missouri ethics course");
    expect(wrongStateEntry).toBeUndefined();
    // Reseeded with the neutral, state-agnostic entries instead -- never
    // asserting a specific course exists in any state's approved list.
    expect(cpe.length).toBeGreaterThan(0);
    for (const entry of cpe) {
      expect(entry.description).not.toMatch(/Missouri|Maryland|Minnesota/);
    }
  });

  // RETAIN-12 (AuditLab, MED, 2026-12-07): runReminderPass writes
  // silent_drop_log (with an email snapshot) for a demo visitor before the
  // demo_locked send skip, and that table keys on a bare subscriber_id. The
  // demo reset hard-deletes the visitor's subscribers row, so it must erase
  // the whole SUBSCRIBER_SCOPED_NO_FIRM_ID_TABLES registry first, or the
  // snapshot outlives every later purge.
  it("RETAIN-12: erases the visitor's subscriber-scoped registry rows (silent_drop_log's email snapshot included), not a reserved member's", async () => {
    const firmId = await makeDemoFirm("retain12");
    await store.reseedDemoFirmRosterIfBelowFloor(env.DB);
    await store.addPending(env.DB, {
      email: "visitor.retain12@demo.deadline-radar.com",
      stateSlug: "ohio",
      deadlineFields: { license_type_id: "oh-individual" },
      firstName: "Visitor",
      firmId,
      skipConfirmation: true,
    });
    const roster = await store.listFirmLicenses(env.DB, firmId);
    const visitor = roster.find((r) => r.email === "visitor.retain12@demo.deadline-radar.com")!;
    const jordan = roster.find((r) => r.email === "jordan.mitchell@demo.deadline-radar.com")!;
    for (const sub of [visitor, jordan]) {
      await store.logSilentDrop(env.DB, sub.id, sub.email, "ohio", "unknown_state");
      await env.DB.prepare(
        `INSERT INTO reminder_claims (subscriber_id, cycle, threshold_days, claimed_at) VALUES (?1, 1, 30, 0)`
      ).bind(sub.id).run();
      await env.DB.prepare(
        `INSERT INTO sms_notified_thresholds (id, subscriber_id, threshold, notified_at) VALUES (?1, ?2, 30, '2026-12-01')`
      ).bind(`smsnt-${sub.id}`, sub.id).run();
    }

    const result = await store.resetDemoFirmToCleanState(env.DB);
    expect(result.removedSubscribers).toBe(1);

    for (const table of store.SUBSCRIBER_SCOPED_NO_FIRM_ID_TABLES) {
      const gone = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE subscriber_id = ?1`).bind(visitor.id).first<{ n: number }>();
      expect({ table, n: gone!.n }).toEqual({ table, n: 0 });
    }
    const snapshot = await env.DB.prepare(`SELECT COUNT(*) AS n FROM silent_drop_log WHERE email = ?1`)
      .bind("visitor.retain12@demo.deadline-radar.com").first<{ n: number }>();
    expect(snapshot!.n).toBe(0);
    // The reserved member survives the reset, so its rows are its own live data.
    for (const table of ["silent_drop_log", "reminder_claims", "sms_notified_thresholds"]) {
      const kept = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE subscriber_id = ?1`).bind(jordan.id).first<{ n: number }>();
      expect({ table, n: kept!.n }).toEqual({ table, n: 1 });
    }
    // Teardown: sms_notified_thresholds references subscribers(id), so the
    // suite's per-test subscribers cleanup would trip the FK on these.
    for (const table of store.SUBSCRIBER_SCOPED_NO_FIRM_ID_TABLES) {
      await env.DB.prepare(`DELETE FROM ${table} WHERE subscriber_id = ?1`).bind(jordan.id).run();
    }
  });

  it("no-ops cleanly when there is no demo firm at all", async () => {
    const result = await store.resetDemoFirmToCleanState(env.DB);
    expect(result).toEqual({
      removedSubscribers: 0,
      wipedCpeEntries: 0,
      reseeded: false,
      rosterReconciled: 0,
      activityLabelsBackfilled: 0,
    });
  });

  it("backfills a historical activity_log row's staff_label once the subscriber has one", async () => {
    // AuditLab outside-review (2026-10-02, Phase 1 live verify defect #1):
    // a roster row's "added to the roster" event was logged back when the
    // seed had no staffLabel -- activity_log.staff_label is a snapshot, not
    // a live join, so the dashboard kept showing the raw email forever even
    // after the roster itself got a name.
    const firmId = await makeDemoFirm("activity-backfill");
    await store.reseedDemoFirmRosterIfBelowFloor(env.DB);
    const seeded = await store.listFirmLicenses(env.DB, firmId);
    const jordan = seeded.find((r) => r.email === "jordan.mitchell@demo.deadline-radar.com")!;

    // Simulate a historical event logged before staff_label existed.
    await env.DB.prepare(
      `INSERT INTO activity_log (id, firm_id, subscriber_id, staff_label, email, event_type, created_at)
       VALUES ('legacy-event-1', ?1, ?2, NULL, ?3, 'added', '2026-08-01T00:00:00.000Z')`
    )
      .bind(firmId, jordan.id, jordan.email)
      .run();

    const result = await store.resetDemoFirmToCleanState(env.DB);
    expect(result.activityLabelsBackfilled).toBeGreaterThanOrEqual(1);

    const row = await env.DB.prepare(`SELECT staff_label FROM activity_log WHERE id = 'legacy-event-1'`)
      .first<{ staff_label: string | null }>();
    expect(row?.staff_label).toBe("Jordan Mitchell");
  });
});
