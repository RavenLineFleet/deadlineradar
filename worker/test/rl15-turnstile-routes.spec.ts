/**
 * AuditLab RL-15 (MED, 2026-12-08), route level: every route that charges a
 * limiter before Turnstile must refund exactly ONE slot when OUR dependency
 * fails (503), and keep the charge when the caller's token is refused (400).
 * Prior hits are seeded so a release-all regression would show (AuditLab's
 * STALE-105 test-population note).
 */
import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fillBucket, slotsUsed } from "./rate-limit-slots";

const BASE = "https://deadline-radar.com";
const SECRET_ENV = { RESEND_API_KEY: "test-key-not-real", TURNSTILE_SECRET_KEY: "test-secret-not-real" };
afterEach(() => vi.restoreAllMocks());

type Mode = "down" | "reject";
function mockTurnstile(mode: Mode): void {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
    if (String(input).includes("turnstile")) {
      if (mode === "down") throw new Error("siteverify unreachable");
      return new Response(JSON.stringify({ success: false, "error-codes": ["timeout-or-duplicate"] }), { status: 200 });
    }
    return new Response("{}", { status: 202 });
  });
}

async function post(path: string, ip: string, fields: Record<string, string>): Promise<{ status: number; body: string }> {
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
  return { status: resp.status, body: await resp.text() };
}

const email = () => `rl15-${Date.now()}-${Math.random().toString(36).slice(2)}@examplefirm.com`;
const ROUTES = [
  { path: "/subscribe", bucket: "subscribe", fields: () => ({ email: email(), state: "texas", birth_month: "7" }) },
  { path: "/newsletter/subscribe", bucket: "newsletter_subscribe", fields: () => ({ email: email() }) },
  { path: "/firm/lead", bucket: "firm_lead", fields: () => ({ email: email(), firm_name: "RL-15 LLP", name: "Pat Example", staff_count: "5" }) },
  { path: "/firm/signup", bucket: "firm_signup", fields: () => ({ admin_email: email(), firm_name: "RL-15 LLP", name: "RL-15 LLP" }) },
  { path: "/firm/login", bucket: "firm_login", fields: () => ({ admin_email: email() }) },
  { path: "/subscriber/login", bucket: "subscriber_login", fields: () => ({ email: email() }) },
  { path: "/firm/login/password", bucket: "firm_password_login", fields: () => ({ admin_email: email(), email: email(), password: "not-the-password-123" }) },
];

let seq = 0;
describe.each(ROUTES)("RL-15: $path", (route) => {
  it("siteverify down -> 503, exactly the new slot refunded, prior hits kept", async () => {
    mockTurnstile("down");
    const ip = `198.18.15.${++seq}`;
    await fillBucket(ip, route.bucket, 2);
    const r = await post(route.path, ip, route.fields());
    expect(r.status).toBe(503);
    expect(r.body).toContain("temporarily unavailable");
    expect(await slotsUsed(ip, route.bucket)).toBe(2);
  });

  it("token refused (expired/reused) -> 400, charge kept", async () => {
    mockTurnstile("reject");
    const ip = `198.18.15.${++seq + 100}`;
    await fillBucket(ip, route.bucket, 2);
    const r = await post(route.path, ip, route.fields());
    expect(r.status).toBe(400);
    expect(await slotsUsed(ip, route.bucket)).toBe(3);
  });
});
