/**
 * AuditLab RL-16 (LOW, 2026-12-08): on /subscribe a malformed email or an
 * unsupported state is a typo, not volume, so exactly the new slot is
 * refunded (prior hits kept). Abuse-shaped input (control chars) keeps the
 * charge. Prior hits are seeded so a release-all regression would show.
 */
import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fillBucket, slotsUsed } from "./rate-limit-slots";

const BASE = "https://deadline-radar.com";
const SECRET_ENV = { RESEND_API_KEY: "test-key-not-real", TURNSTILE_SECRET_KEY: "test-secret-not-real" };
afterEach(() => vi.restoreAllMocks());

async function post(ip: string, fields: Record<string, string>): Promise<{ status: number; body: string }> {
  const f = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 202 }));
  const worker = (await import("../src/index")).default;
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {}, props: {} } as unknown as ExecutionContext;
  const resp = await worker.fetch(
    new Request(`${BASE}/subscribe`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": ip, origin: BASE },
      body: new URLSearchParams({ hp_website: "", "cf-turnstile-response": "some-token", ...fields }).toString(),
    }),
    { ...env, ...SECRET_ENV } as never,
    ctx
  );
  await Promise.allSettled(pending);
  // None of these branches may reach Turnstile or send mail.
  expect(f).not.toHaveBeenCalled();
  return { status: resp.status, body: await resp.text() };
}

const good = () => `rl16-${Date.now()}-${Math.random().toString(36).slice(2)}@examplefirm.com`;

describe("RL-16: /subscribe typo refund", () => {
  it("malformed email -> 400, exactly the new slot refunded", async () => {
    const ip = "198.18.16.1";
    await fillBucket(ip, "subscribe", 2);
    const r = await post(ip, { email: "pat@examplefirm", state: "texas" });
    expect(r.status).toBe(400);
    expect(r.body).toContain("valid email address");
    expect(await slotsUsed(ip, "subscribe")).toBe(2);
  });

  it("unsupported state -> 400, exactly the new slot refunded", async () => {
    const ip = "198.18.16.2";
    await fillBucket(ip, "subscribe", 2);
    const r = await post(ip, { email: good(), state: "atlantis" });
    expect(r.status).toBe(400);
    expect(r.body).toContain("Unsupported or missing state");
    expect(await slotsUsed(ip, "subscribe")).toBe(2);
  });

  it("five typos in a row never produce the volume 429", async () => {
    const ip = "198.18.16.3";
    for (let i = 0; i < 6; i++) {
      const r = await post(ip, { email: "pat@@examplefirm.com", state: "texas" });
      expect(r.status).toBe(400);
    }
    expect(await slotsUsed(ip, "subscribe")).toBe(0);
  });

  it("control characters (abuse-shaped) -> 400, charge kept", async () => {
    const ip = "198.18.16.4";
    await fillBucket(ip, "subscribe", 2);
    const r = await post(ip, { email: good(), state: "texas", first_name: "Pat\u0007" });
    expect(r.status).toBe(400);
    expect(await slotsUsed(ip, "subscribe")).toBe(3);
  });
});
