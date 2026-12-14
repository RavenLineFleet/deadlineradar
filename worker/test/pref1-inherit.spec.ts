/** PREF-1: a license row added later keeps the person's cadence and delivery mode. */
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as store from "../src/store";

const add = (email: string, stateSlug: string) =>
  store.addPending(env.DB, { email, stateSlug, deadlineFields: {}, firstName: null, skipConfirmation: true });

describe("PREF-1: person-level preferences reach later rows", () => {
  it("copies digest mode and thresholds, matching the email case-insensitively", async () => {
    await add("pref1@example.com", "colorado");
    await store.setSubscriberNotificationMode(env.DB, "pref1@example.com", store.NOTIFICATION_MODE_DIGEST);
    await store.setSubscriberReminderThresholds(env.DB, "pref1@example.com", "[30]");
    await env.DB.prepare("UPDATE subscribers SET digest_next_send_at = '2030-01-01' WHERE email = 'pref1@example.com'").run();
    const later = await add("Pref1@Example.com", "texas");
    const row = await env.DB.prepare("SELECT notification_mode, reminder_thresholds, digest_next_send_at FROM subscribers WHERE id = ?1").bind(later.id).first();
    expect(row).toEqual({ notification_mode: "digest", reminder_thresholds: "[30]", digest_next_send_at: "2030-01-01" });
  });

  it("leaves a new person on the defaults", async () => {
    const first = await add("pref1-new@example.com", "texas");
    const row = await env.DB.prepare("SELECT notification_mode, reminder_thresholds FROM subscribers WHERE id = ?1").bind(first.id).first();
    expect(row).toEqual({ notification_mode: "immediate", reminder_thresholds: null });
  });
});
