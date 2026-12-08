/**
 * AuditLab RL-17 (LOW, 2026-12-08): the RL-16 typo refund, on the 5 sibling
 * routes that carry the same isValidEmail 400. Exactly the new slot is
 * refunded (2 prior hits seeded, so a release-all regression shows), and six
 * typos in a row never reach the volume 429. Control chars keep the charge.
 */
import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fillBucket, slotsUsed } from "./rate-limit-slots";

const BASE = "https://deadline-radar.com";
const SECRET_ENV = { RESEND_API_KEY: "test-key-not-real", TURNSTILE_SECRET_KEY: "test-secret-not-real" };
afterEach(() => vi.restoreAllMocks());

const ROUTES = [
  { path: "/newsletter/subscribe", bucket: "newsletter_subscribe", field: "email", n: 1 },
  { path: "/firm/lead", bucket: "firm_lead", field: "email", n: 2 },
  { path: "/firm/signup", bucket: "firm_signup", field: "admin_email", n: 3 },
  { path: "/firm/login", bucket: "firm_login", field: "admin_email", n: 4 },
  { path: "/subscriber/login", bucket: "subscriber_login", field: "email", n: 5 },
];

async function post(path: string, ip: string, fields: Record<string, string>): Promise<{ status: number; body: string }> {
  const f = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 202 }));
  const worker = (await import("../src/index")).default;
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {}, props: {} } as unknown as ExecutionContext;
  const resp = await worker.fetch(
    new Request(`${BASE}${path}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": ip, origin: BASE },
      body: new URLSearchParams({ hp_website: "", "cf-turnstile-response": "some-token", ...fields }).toString(),
    }),
    { ...env, ...SECRET_ENV } as never,
    ctx
  );
  await Promise.allSettled(pending);
  expect(f).not.toHaveBeenCalled();
  return { status: resp.status, body: await resp.text() };
}

describe("RL-17: sibling-route typo refund", () => {
  for (const r of ROUTES) {
    it(`${r.path}: malformed email -> 400, exactly the new slot refunded`, async () => {
      const ip = `198.18.17.${r.n}`;
      await fillBucket(ip, r.bucket, 2);
      const res = await post(r.path, ip, { [r.field]: "pat@examplefirm" });
      expect(res.status).toBe(400);
      expect(res.body).toContain("valid email address");
      expect(await slotsUsed(ip, r.bucket)).toBe(2);
    });

    it(`${r.path}: six typos never produce the volume 429`, async () => {
      const ip = `198.18.17.${r.n + 10}`;
      for (let i = 0; i < 6; i++) {
        const res = await post(r.path, ip, { [r.field]: "pat@@examplefirm.com" });
        expect(res.status).toBe(400);
      }
      expect(await slotsUsed(ip, r.bucket)).toBe(0);
    });

    it(`${r.path}: control characters keep the charge`, async () => {
      const ip = `198.18.17.${r.n + 20}`;
      await fillBucket(ip, r.bucket, 2);
      const res = await post(r.path, ip, { [r.field]: "pat\u0007@examplefirm.com" });
      expect(res.status).toBe(400);
      expect(await slotsUsed(ip, r.bucket)).toBe(3);
    });
  }
});
